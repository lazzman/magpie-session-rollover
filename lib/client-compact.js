// 客户端原生压缩诱发模块（零请求体篡改）
//
// 核心原则：
// 1. 不修改任何发往上游的请求体（onRequest / onProvider 固定返回 undefined）。
// 2. 复用协议解析结果，以无状态步进冷却判定是否达到触发水位，不依赖易受 GC/并发影响的 JS 内存状态。
// 3. 仅在返回给客户端的终态事件/响应（onEvent / onResponse）中临时抬高 usage，
//    诱发 Codex（本地摘要）/ Claude Code / Pi 等 Harness 主动发起标准客户端本地压缩。

import { cloneJson, hasOwn, isPlainObject } from "./hash.js"

// 常见客户端发起本地压缩总结请求时的提示词特征（Codex / Claude Code / Pi / 通用）
const COMPACTION_REQUEST_PATTERNS = [
  /CONTEXT\s+CHECKPOINT\s+COMPACTION/i,
  /Create\s+a\s+handoff\s+summary\s+for\s+another\s+LLM/i,
  /Your\s+task\s+is\s+to\s+create\s+a\s+detailed\s+summary\s+of\s+the\s+conversation\s+so\s+far/i,
  /provide\s+a\s+detailed\s+summary\s+of\s+the\s+conversation/i,
  /The\s+messages\s+above\s+are\s+a\s+conversation\s+to\s+summarize/i,
  /Create\s+a\s+structured\s+context\s+checkpoint\s+summary/i,
  /Summarize\s+the\s+conversation\s+above/i,
  /Update\s+the\s+existing\s+summary/i,
]

// 上游返回会话轮次上限报错时的特征（用于可选 response.failed 兜底映射）
const TURN_LIMIT_ERROR_RE = /轮上限|turn\s+limit|turns\s+limit|max(?:imum)?\s+(?:model\s+)?turns|session_turn_limit_exceeded/i

const MAX_TOKEN_COOLDOWN_ENTRIES = 256
const tokenTriggerCooldown = new Map()

/**
 * 供单元测试重置按上下文大小触发的冷却表。
 */
export function resetClientCompactCooldown() {
  tokenTriggerCooldown.clear()
}

function recordTokenCooldown(key, progressCount) {
  if (!key) return
  if (tokenTriggerCooldown.has(key)) tokenTriggerCooldown.delete(key)
  else if (tokenTriggerCooldown.size >= MAX_TOKEN_COOLDOWN_ENTRIES) {
    const oldest = tokenTriggerCooldown.keys().next().value
    if (oldest !== undefined) tokenTriggerCooldown.delete(oldest)
  }
  tokenTriggerCooldown.set(key, progressCount)
}

function checkTokenThresholdTrigger(directive, actualInputTokens) {
  if (!directive || directive.compactionReq) return false
  const threshold = directive.triggerInputTokens
  if (!Number.isSafeInteger(threshold) || threshold < 1000) return false
  if (!Number.isSafeInteger(actualInputTokens) || actualInputTokens < threshold) return false
  // 刚刚完成一次客户端压缩时（压缩摘要本身可能叠加系统提示词仍高于阈值），等待推进若干步再允许再次按体积触发，防死循环
  if (directive.justCompacted) return false

  const retryEvery = directive.retryEverySteps || 4
  const progress = directive.progressCount || 0
  const key = directive.tokenCooldownKey
  if (key && tokenTriggerCooldown.has(key)) {
    const lastProgress = tokenTriggerCooldown.get(key)
    // progress 回落说明客户端已完成压缩并缩减了历史，允许重新触发
    if (progress >= lastProgress && progress - lastProgress < retryEvery) {
      return false
    }
  }
  return true
}

function nonNegInt(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null
}

function extractTextFromContent(content) {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  const parts = []
  for (let idx = 0; idx < content.length; idx++) {
    const part = content[idx]
    if (typeof part === "string") {
      parts.push(part)
    } else if (isPlainObject(part)) {
      if (typeof part.text === "string") parts.push(part.text)
      else if (typeof part.content === "string") parts.push(part.content)
    }
  }
  return parts.join("\n")
}

function getLastUserText(body, family) {
  if (!isPlainObject(body)) return ""
  if (family === "responses" && Array.isArray(body.input)) {
    for (let idx = body.input.length - 1; idx >= 0; idx--) {
      const item = body.input[idx]
      if (isPlainObject(item) && item.role === "user") {
        return extractTextFromContent(item.content)
      }
    }
    return ""
  }
  if ((family === "anthropic" || family === "chat") && Array.isArray(body.messages)) {
    for (let idx = body.messages.length - 1; idx >= 0; idx--) {
      const msg = body.messages[idx]
      if (isPlainObject(msg) && msg.role === "user") {
        return extractTextFromContent(msg.content)
      }
    }
  }
  return ""
}

/**
 * 判断当前请求本身是否为客户端发起的压缩/摘要请求，避免把压缩响应本身也误抬 usage。
 */
export function isCompactionRequest(body, ctx, family) {
  if (typeof ctx?.path === "string" && /\/compact\/?$/i.test(ctx.path)) {
    return true
  }
  if (family === "responses" && Array.isArray(body?.input)) {
    for (let idx = body.input.length - 1; idx >= 0; idx--) {
      const item = body.input[idx]
      if (isPlainObject(item) && item.type === "compaction_trigger") {
        return true
      }
    }
  }
  const lastUserText = getLastUserText(body, family)
  if (!lastUserText) return false
  for (let idx = 0; idx < COMPACTION_REQUEST_PATTERNS.length; idx++) {
    if (COMPACTION_REQUEST_PATTERNS[idx].test(lastUserText)) {
      return true
    }
  }
  return false
}

/**
 * 按模型前缀（最长匹配优先，兼容 provider/model 写法）解析目标抬高 token 值，未命中回退默认 targetTokens。
 */
export function resolveTargetTokens(clientCompactConfig, modelId) {
  const fallback =
    Number.isSafeInteger(clientCompactConfig?.targetTokens) && clientCompactConfig.targetTokens >= 1000
      ? clientCompactConfig.targetTokens
      : 990000
  const map = clientCompactConfig?.modelTargetTokens
  if (!isPlainObject(map) || typeof modelId !== "string" || !modelId) {
    return fallback
  }

  const lower = modelId.toLowerCase()
  const starts = [0]
  for (let pos = lower.indexOf("/"); pos >= 0; pos = lower.indexOf("/", pos + 1)) {
    starts.push(pos + 1)
  }

  let bestLen = -1
  let bestVal = fallback
  const keys = Object.keys(map)
  for (let idx = 0; idx < keys.length; idx++) {
    const key = keys[idx]
    const val = map[key]
    if (!key || !Number.isSafeInteger(val) || val < 1000) continue
    const lowerKey = key.toLowerCase()
    let matched = false
    for (let startIdx = 0; startIdx < starts.length; startIdx++) {
      if (lower.startsWith(lowerKey, starts[startIdx])) {
        matched = true
        break
      }
    }
    if (matched && lowerKey.length > bestLen) {
      bestLen = lowerKey.length
      bestVal = val
    }
  }
  return bestVal
}

/**
 * 评估 client-compact 模式下本次请求是否需要在响应返回给客户端时抬高 usage。
 * 轮次/步数水位全程无状态计算；上下文大小阈值（triggerInputTokens）在响应侧结合真实输入 token 精准判定。
 */
export function evaluateClientCompact({
  parsed,
  policy,
  modelId,
  family,
  compactionReq = false,
  compactionDetected = false,
  sessionKey = "",
  providerScope = "global",
}) {
  const turns = Array.isArray(parsed?.turns) ? parsed.turns : []
  const fixedPrefixTurns = Math.max(0, parsed?.fixedPrefixTurns || 0)
  const fixedPrefixSteps = Math.max(0, parsed?.fixedPrefixSteps || 0)

  let rawSteps = 0
  let extraUserTurns = 0
  for (let idx = 0; idx < turns.length; idx++) {
    rawSteps += turns[idx].stepCount || 0
    extraUserTurns += turns[idx].extraUserTurns || 0
  }

  const rawTurns = turns.length
  const rawVisibleTurns = fixedPrefixTurns + rawTurns + extraUserTurns
  const rawVisibleSteps = fixedPrefixSteps + rawSteps
  const triggerTurns = policy.watermarks.triggerTurns
  const triggerSteps = policy.watermarks.triggerSteps
  const retryEverySteps =
    Number.isSafeInteger(policy.clientCompact?.retryEverySteps) && policy.clientCompact.retryEverySteps >= 1
      ? policy.clientCompact.retryEverySteps
      : 4
  const targetTokens = resolveTargetTokens(policy.clientCompact, modelId)
  const triggerInputTokens =
    Number.isSafeInteger(policy.clientCompact?.triggerInputTokens) && policy.clientCompact.triggerInputTokens >= 1000
      ? policy.clientCompact.triggerInputTokens
      : 0
  const rewriteTurnLimitError = Boolean(policy.clientCompact?.rewriteTurnLimitError)

  const exceededTurns = rawVisibleTurns >= triggerTurns
  const exceededSteps = rawVisibleSteps >= triggerSteps

  let shouldInflate = false
  let reason = "below-watermark"

  if (compactionReq) {
    reason = "compaction-request"
  } else if (exceededTurns || exceededSteps) {
    const stepHit = exceededSteps && (rawVisibleSteps - triggerSteps) % retryEverySteps === 0
    const lastTurnSteps = rawTurns > 0 ? turns[rawTurns - 1].stepCount || 0 : 0
    const turnHit =
      exceededTurns &&
      (rawVisibleTurns - triggerTurns) % retryEverySteps === 0 &&
      lastTurnSteps % retryEverySteps === 0

    if (stepHit || turnHit) {
      shouldInflate = true
      reason = stepHit ? "steps-watermark" : "turns-watermark"
    } else {
      reason = "cooldown"
    }
  }

  // 统计自本代会话起点（或上次压缩屏障）以来的推进步数，兼顾 model-turns 与 tool-calls 两种口径
  const progressCount = Math.max(rawSteps, Math.max(0, rawTurns - 1))
  const justCompacted = Boolean(compactionDetected && progressCount < retryEverySteps)
  const tokenCooldownKey = sessionKey ? providerScope + ":" + family + ":" + sessionKey : ""

  const metrics = {
    rawTurns,
    rawSteps,
    rawVisibleTurns,
    rawVisibleSteps,
    finalVisibleTurns: rawVisibleTurns,
    finalVisibleSteps: rawVisibleSteps,
    archiveChunkCount: 0,
    intraTurnChunkCount: 0,
  }

  return {
    protocol: family,
    shouldInflate,
    compactionReq,
    reason,
    targetTokens,
    triggerInputTokens,
    retryEverySteps,
    rewriteTurnLimitError,
    justCompacted,
    progressCount,
    tokenCooldownKey,
    metrics,
  }
}

export function isTurnLimitError(errorObj) {
  if (!isPlainObject(errorObj)) return false
  if (errorObj.code === "session_turn_limit_exceeded") return true
  const msg = typeof errorObj.message === "string" ? errorObj.message : ""
  return Boolean(msg && TURN_LIMIT_ERROR_RE.test(msg))
}

function inflateResponsesUsage(usage, targetTokens) {
  const curInput = nonNegInt(usage?.input_tokens) ?? 0
  const curOutput = nonNegInt(usage?.output_tokens) ?? 0
  const nextInput = Math.max(curInput, targetTokens)
  const nextTotal = nextInput + curOutput
  if (curInput >= targetTokens && nonNegInt(usage?.total_tokens) === nextTotal) {
    return null
  }
  const nextUsage = isPlainObject(usage) ? cloneJson(usage) : {}
  nextUsage.input_tokens = nextInput
  nextUsage.output_tokens = curOutput
  nextUsage.total_tokens = nextTotal
  if (isPlainObject(nextUsage.input_tokens_details)) {
    const cached = nonNegInt(nextUsage.input_tokens_details.cached_tokens)
    if (cached !== null && cached > nextInput) {
      nextUsage.input_tokens_details.cached_tokens = nextInput
    }
  }
  return nextUsage
}

function inflateAnthropicUsage(usage, targetTokens, fallbackCacheRead = 0, fallbackCacheCreate = 0) {
  const curInput = nonNegInt(usage?.input_tokens) ?? 0
  const cacheRead = nonNegInt(usage?.cache_read_input_tokens) ?? fallbackCacheRead
  const cacheCreate = nonNegInt(usage?.cache_creation_input_tokens) ?? fallbackCacheCreate
  const effectiveInput = curInput + cacheRead + cacheCreate
  if (effectiveInput >= targetTokens) {
    return null
  }
  const nextUsage = isPlainObject(usage) ? cloneJson(usage) : {}
  nextUsage.input_tokens = Math.max(curInput, targetTokens - cacheRead - cacheCreate)
  return nextUsage
}

function inflateChatUsage(usage, targetTokens) {
  const curPrompt = nonNegInt(usage?.prompt_tokens) ?? 0
  const curCompletion = nonNegInt(usage?.completion_tokens) ?? 0
  const nextPrompt = Math.max(curPrompt, targetTokens)
  const nextTotal = nextPrompt + curCompletion
  if (curPrompt >= targetTokens && nonNegInt(usage?.total_tokens) === nextTotal) {
    return null
  }
  const nextUsage = isPlainObject(usage) ? cloneJson(usage) : {}
  nextUsage.prompt_tokens = nextPrompt
  nextUsage.completion_tokens = curCompletion
  nextUsage.total_tokens = nextTotal
  if (isPlainObject(nextUsage.prompt_tokens_details)) {
    const cached = nonNegInt(nextUsage.prompt_tokens_details.cached_tokens)
    if (cached !== null && cached > nextPrompt) {
      nextUsage.prompt_tokens_details.cached_tokens = nextPrompt
    }
  }
  return nextUsage
}

function getActualInputTokens(family, usage, fallbackCacheRead = 0, fallbackCacheCreate = 0) {
  if (!isPlainObject(usage)) return null
  if (family === "responses") {
    return nonNegInt(usage.input_tokens)
  }
  if (family === "anthropic") {
    const base = nonNegInt(usage.input_tokens)
    const cacheRead = nonNegInt(usage.cache_read_input_tokens) ?? fallbackCacheRead
    const cacheCreate = nonNegInt(usage.cache_creation_input_tokens) ?? fallbackCacheCreate
    if (base === null && cacheRead === 0 && cacheCreate === 0) return null
    return (base ?? 0) + cacheRead + cacheCreate
  }
  if (family === "chat") {
    return nonNegInt(usage.prompt_tokens)
  }
  return null
}

function decideInflate(directive, actualInputTokens) {
  if (directive.shouldInflate) {
    return { trigger: true, reason: directive.reason || "watermark", byTokens: false }
  }
  if (checkTokenThresholdTrigger(directive, actualInputTokens)) {
    return { trigger: true, reason: "input-tokens-watermark", byTokens: true }
  }
  return { trigger: false, reason: null, byTokens: false }
}

/**
 * 在 SSE 流式事件（onEvent）中执行 client-compact 的响应改写：
 * - 达轮次/步数水位或真实输入 token 达到 triggerInputTokens 时抬高终态事件里的 usage；
 * - 可选将 response.failed 中的轮次上限错误映射为 context_length_exceeded 防止 Codex 反复重连。
 */
export function applyClientCompactToEvent(ev, directive) {
  if (!isPlainObject(ev) || !isPlainObject(directive)) {
    return { modified: false, event: ev, action: null }
  }

  const family = directive.protocol

  // 1. 事后兜底：Responses 流内遭遇轮次上限错误时映射为 context_length_exceeded
  if (
    family === "responses" &&
    directive.rewriteTurnLimitError &&
    ev.type === "response.failed" &&
    isPlainObject(ev.response?.error) &&
    ev.response.error.code !== "context_length_exceeded" &&
    isTurnLimitError(ev.response.error)
  ) {
    const nextEv = cloneJson(ev)
    nextEv.response.error.code = "context_length_exceeded"
    return { modified: true, event: nextEv, action: "rewrite-turn-limit-error" }
  }

  const canCheckTokens = !directive.compactionReq && directive.triggerInputTokens >= 1000
  if (!directive.shouldInflate && !canCheckTokens && !directive._triggeredInStream) {
    return { modified: false, event: ev, action: null }
  }

  const targetTokens = directive.targetTokens

  // 2. Responses: response.completed -> response.usage
  if (family === "responses") {
    if (ev.type !== "response.completed" || !isPlainObject(ev.response)) {
      return { modified: false, event: ev, action: null }
    }
    const actualInput = getActualInputTokens("responses", ev.response.usage)
    const decision = decideInflate(directive, actualInput)
    if (!decision.trigger) {
      return { modified: false, event: ev, action: null }
    }
    const nextUsage = inflateResponsesUsage(ev.response.usage, targetTokens)
    if (!nextUsage) {
      return { modified: false, event: ev, action: null }
    }
    if (decision.byTokens) {
      recordTokenCooldown(directive.tokenCooldownKey, directive.progressCount)
    }
    const nextEv = cloneJson(ev)
    nextEv.response.usage = nextUsage
    return {
      modified: true,
      event: nextEv,
      action: "inflate-usage",
      triggerReason: decision.reason,
      actualInputTokens: actualInput,
      inflatedUsage: nextUsage,
    }
  }

  // 3. Anthropic: message_start -> message.usage；若 message_delta 也携带 input_tokens 则同步保底
  if (family === "anthropic") {
    if (ev.type === "message_start" && isPlainObject(ev.message)) {
      const origUsage = ev.message.usage
      directive._anthropicCacheRead = nonNegInt(origUsage?.cache_read_input_tokens) ?? 0
      directive._anthropicCacheCreate = nonNegInt(origUsage?.cache_creation_input_tokens) ?? 0
      const actualInput = getActualInputTokens(
        "anthropic",
        origUsage,
        directive._anthropicCacheRead,
        directive._anthropicCacheCreate,
      )
      const decision = decideInflate(directive, actualInput)
      if (!decision.trigger) {
        return { modified: false, event: ev, action: null }
      }
      const nextUsage = inflateAnthropicUsage(
        origUsage,
        targetTokens,
        directive._anthropicCacheRead,
        directive._anthropicCacheCreate,
      )
      if (!nextUsage) {
        return { modified: false, event: ev, action: null }
      }
      if (decision.byTokens) {
        recordTokenCooldown(directive.tokenCooldownKey, directive.progressCount)
      }
      directive._triggeredInStream = true
      const nextEv = cloneJson(ev)
      nextEv.message.usage = nextUsage
      return {
        modified: true,
        event: nextEv,
        action: "inflate-usage",
        triggerReason: decision.reason,
        actualInputTokens: actualInput,
        inflatedUsage: nextUsage,
      }
    }
    if (ev.type === "message_delta" && isPlainObject(ev.usage) && hasOwn(ev.usage, "input_tokens")) {
      const actualInput = getActualInputTokens(
        "anthropic",
        ev.usage,
        directive._anthropicCacheRead || 0,
        directive._anthropicCacheCreate || 0,
      )
      const shouldFloor =
        Boolean(directive._triggeredInStream) || decideInflate(directive, actualInput).trigger
      if (!shouldFloor) {
        return { modified: false, event: ev, action: null }
      }
      const nextUsage = inflateAnthropicUsage(
        ev.usage,
        targetTokens,
        directive._anthropicCacheRead || 0,
        directive._anthropicCacheCreate || 0,
      )
      if (!nextUsage) {
        return { modified: false, event: ev, action: null }
      }
      if (!directive._triggeredInStream && !directive.shouldInflate) {
        recordTokenCooldown(directive.tokenCooldownKey, directive.progressCount)
        directive._triggeredInStream = true
      }
      const nextEv = cloneJson(ev)
      nextEv.usage = nextUsage
      return {
        modified: true,
        event: nextEv,
        action: "inflate-usage",
        triggerReason: directive.shouldInflate ? directive.reason : "input-tokens-watermark",
        actualInputTokens: actualInput,
        inflatedUsage: nextUsage,
      }
    }
    return { modified: false, event: ev, action: null }
  }

  // 4. OpenAI Chat Completions: 携带 usage 的终态 chunk
  if (family === "chat") {
    if (!isPlainObject(ev.usage)) {
      return { modified: false, event: ev, action: null }
    }
    const actualInput = getActualInputTokens("chat", ev.usage)
    const decision = decideInflate(directive, actualInput)
    if (!decision.trigger) {
      return { modified: false, event: ev, action: null }
    }
    const nextUsage = inflateChatUsage(ev.usage, targetTokens)
    if (!nextUsage) {
      return { modified: false, event: ev, action: null }
    }
    if (decision.byTokens) {
      recordTokenCooldown(directive.tokenCooldownKey, directive.progressCount)
    }
    const nextEv = cloneJson(ev)
    nextEv.usage = nextUsage
    return {
      modified: true,
      event: nextEv,
      action: "inflate-usage",
      triggerReason: decision.reason,
      actualInputTokens: actualInput,
      inflatedUsage: nextUsage,
    }
  }

  return { modified: false, event: ev, action: null }
}

/**
 * 在非流式完整响应（onResponse）中执行 client-compact 的 usage 抬高。
 */
export function applyClientCompactToResponse(body, directive) {
  const canCheckTokens = Boolean(directive && !directive.compactionReq && directive.triggerInputTokens >= 1000)
  if (!isPlainObject(body) || !isPlainObject(directive) || (!directive.shouldInflate && !canCheckTokens)) {
    return { modified: false, body, action: null }
  }

  const family = directive.protocol
  const targetTokens = directive.targetTokens

  if (family === "responses") {
    if (isPlainObject(body.usage)) {
      const actualInput = getActualInputTokens("responses", body.usage)
      const decision = decideInflate(directive, actualInput)
      if (!decision.trigger) return { modified: false, body, action: null }
      const nextUsage = inflateResponsesUsage(body.usage, targetTokens)
      if (!nextUsage) return { modified: false, body, action: null }
      if (decision.byTokens) recordTokenCooldown(directive.tokenCooldownKey, directive.progressCount)
      const nextBody = cloneJson(body)
      nextBody.usage = nextUsage
      return { modified: true, body: nextBody, action: "inflate-usage", triggerReason: decision.reason, actualInputTokens: actualInput, inflatedUsage: nextUsage }
    }
    if (isPlainObject(body.response) && isPlainObject(body.response.usage)) {
      const actualInput = getActualInputTokens("responses", body.response.usage)
      const decision = decideInflate(directive, actualInput)
      if (!decision.trigger) return { modified: false, body, action: null }
      const nextUsage = inflateResponsesUsage(body.response.usage, targetTokens)
      if (!nextUsage) return { modified: false, body, action: null }
      if (decision.byTokens) recordTokenCooldown(directive.tokenCooldownKey, directive.progressCount)
      const nextBody = cloneJson(body)
      nextBody.response.usage = nextUsage
      return { modified: true, body: nextBody, action: "inflate-usage", triggerReason: decision.reason, actualInputTokens: actualInput, inflatedUsage: nextUsage }
    }
    return { modified: false, body, action: null }
  }

  if (family === "anthropic") {
    if (isPlainObject(body.usage)) {
      const actualInput = getActualInputTokens("anthropic", body.usage)
      const decision = decideInflate(directive, actualInput)
      if (!decision.trigger) return { modified: false, body, action: null }
      const nextUsage = inflateAnthropicUsage(body.usage, targetTokens)
      if (!nextUsage) return { modified: false, body, action: null }
      if (decision.byTokens) recordTokenCooldown(directive.tokenCooldownKey, directive.progressCount)
      const nextBody = cloneJson(body)
      nextBody.usage = nextUsage
      return { modified: true, body: nextBody, action: "inflate-usage", triggerReason: decision.reason, actualInputTokens: actualInput, inflatedUsage: nextUsage }
    }
    if (isPlainObject(body.message) && isPlainObject(body.message.usage)) {
      const actualInput = getActualInputTokens("anthropic", body.message.usage)
      const decision = decideInflate(directive, actualInput)
      if (!decision.trigger) return { modified: false, body, action: null }
      const nextUsage = inflateAnthropicUsage(body.message.usage, targetTokens)
      if (!nextUsage) return { modified: false, body, action: null }
      if (decision.byTokens) recordTokenCooldown(directive.tokenCooldownKey, directive.progressCount)
      const nextBody = cloneJson(body)
      nextBody.message.usage = nextUsage
      return { modified: true, body: nextBody, action: "inflate-usage", triggerReason: decision.reason, actualInputTokens: actualInput, inflatedUsage: nextUsage }
    }
    return { modified: false, body, action: null }
  }

  if (family === "chat") {
    if (isPlainObject(body.usage)) {
      const actualInput = getActualInputTokens("chat", body.usage)
      const decision = decideInflate(directive, actualInput)
      if (!decision.trigger) return { modified: false, body, action: null }
      const nextUsage = inflateChatUsage(body.usage, targetTokens)
      if (!nextUsage) return { modified: false, body, action: null }
      if (decision.byTokens) recordTokenCooldown(directive.tokenCooldownKey, directive.progressCount)
      const nextBody = cloneJson(body)
      nextBody.usage = nextUsage
      return { modified: true, body: nextBody, action: "inflate-usage", triggerReason: decision.reason, actualInputTokens: actualInput, inflatedUsage: nextUsage }
    }
    return { modified: false, body, action: null }
  }

  return { modified: false, body, action: null }
}
