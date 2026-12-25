// 顶层无损分代会话折叠编排引擎

import { normalizeProtocol } from "./config.js"
import { analyzeCompaction, derivePromptCacheKey } from "./compaction.js"
import { evaluateClientCompact, isCompactionRequest } from "./client-compact.js"
import { planGenerationalFold } from "./planner.js"
import { applyResponsesPlan, parseResponsesInput } from "./responses.js"
import { applyAnthropicPlan, parseAnthropicMessages } from "./anthropic.js"
import { applyChatPlan, parseChatMessages } from "./chat.js"
import { isPlainObject, shallowCloneWithout } from "./hash.js"

/**
 * 对单个请求体执行完整的「协议解析 → 压缩检测 → 分代规划 → 会话键派生 → 协议重建」流程。
 */
export function runSessionRollover(body, ctx, policy, providerScope = "global") {
  const family = normalizeProtocol(ctx?.protocol)
  if (!family || !isPlainObject(body)) {
    return { modified: false, body, report: null }
  }

  // Codex 远端加密压缩接口 /responses/compact 按配置原样透传，避免破坏上游加密压缩流程
  if (
    family === "responses" &&
    policy.compaction.respectCompactEndpoint &&
    typeof ctx?.path === "string" &&
    /\/compact\/?$/i.test(ctx.path)
  ) {
    return {
      modified: false,
      body,
      report: {
        protocol: family,
        provider: providerScope,
        skipped: "compact-endpoint",
      },
    }
  }

  let parsed = null
  if (family === "responses") {
    parsed = parseResponsesInput(body, policy)
  } else if (family === "anthropic") {
    parsed = parseAnthropicMessages(body, policy)
  } else if (family === "chat") {
    parsed = parseChatMessages(body, policy)
  }

  if (!parsed || parsed.turns.length === 0) {
    return {
      modified: false,
      body,
      report: {
        mode: policy.mode || "fold",
        protocol: family,
        provider: providerScope,
        skipped: "empty-or-string-input",
      },
      clientCompact: null,
    }
  }

  // client-compact 模式：100% 零篡改请求体，仅只读统计轮次/步数并输出响应侧 usage 抬高指令
  if (policy.mode === "client-compact") {
    const modelId = String(ctx?.provider?.model ?? body?.model ?? ctx?.model ?? "")
    const compactionReq = isCompactionRequest(body, ctx, family)
    const statelessCompactionInfo = analyzeCompaction({
      userTexts: parsed.userTexts,
      encryptedCompactionSeeds: parsed.encryptedCompactionSeeds,
      rawTurnCount: parsed.turns.length,
      baseSessionKey: parsed.baseSessionKey,
      providerScope,
      policy: {
        ...policy,
        compaction: {
          ...policy.compaction,
          trackInMemory: false,
        },
      },
    })
    const sessionKey =
      (typeof body.prompt_cache_key === "string" && body.prompt_cache_key.trim()) ||
      parsed.baseSessionKey ||
      statelessCompactionInfo.originHash ||
      ""
    const directive = evaluateClientCompact({
      parsed,
      policy,
      modelId,
      family,
      compactionReq,
      compactionDetected: Boolean(statelessCompactionInfo.compactionDetected),
      sessionKey,
      providerScope,
    })
    const report = {
      mode: "client-compact",
      protocol: family,
      provider: providerScope,
      modified: false,
      folded: false,
      stepCountMode: policy.watermarks.stepCountMode,
      turnCountMode: family === "anthropic" ? policy.anthropic.turnCountMode : "logical",
      limits: {
        maxTurns: policy.watermarks.maxTurns,
        triggerTurns: policy.watermarks.triggerTurns,
        maxSteps: policy.watermarks.maxSteps,
        triggerSteps: policy.watermarks.triggerSteps,
      },
      compactionDetected: Boolean(statelessCompactionInfo.compactionDetected),
      clientCompactTriggered: directive.shouldInflate,
      clientCompactReason: directive.reason,
      clientCompactTargetTokens: directive.targetTokens,
      clientCompactTriggerInputTokens: directive.triggerInputTokens,
      metrics: directive.metrics,
    }
    return {
      modified: false,
      body,
      report,
      clientCompact: directive,
    }
  }

  const compactionInfo = analyzeCompaction({
    userTexts: parsed.userTexts,
    encryptedCompactionSeeds: parsed.encryptedCompactionSeeds,
    rawTurnCount: parsed.turns.length,
    baseSessionKey: parsed.baseSessionKey,
    providerScope,
    policy,
  })

  const plan = planGenerationalFold(parsed.turns, policy.watermarks, {
    fixedPrefixTurns: parsed.fixedPrefixTurns || 0,
    fixedPrefixSteps: parsed.fixedPrefixSteps || 0,
  })
  const keyResult = derivePromptCacheKey({
    baseKey: typeof body.prompt_cache_key === "string" ? body.prompt_cache_key : "",
    compactionInfo,
    generationTag: plan.generationTag,
    isFolded: plan.folded,
    policy,
  })

  let applied = {
    modified: false,
    body,
    mediaStats: { omitted: 0, retained: 0 },
    sessionKeyRotated: keyResult.rotated,
  }

  if (family === "responses") {
    // 仅在 always-scoped 未跨代未压缩时只更新 prompt_cache_key，不清洗 input 内 reasoning
    if (!plan.folded && !keyResult.crossedBoundary && keyResult.rotated) {
      const nextBody = shallowCloneWithout(body, null)
      nextBody.prompt_cache_key = keyResult.nextKey
      applied = {
        modified: true,
        body: nextBody,
        mediaStats: { omitted: 0, retained: 0 },
        sessionKeyRotated: true,
      }
    } else {
      applied = applyResponsesPlan(body, parsed, plan, keyResult, policy)
    }
  } else if (family === "anthropic") {
    applied = applyAnthropicPlan(body, parsed, plan, keyResult, policy)
  } else if (family === "chat") {
    applied = applyChatPlan(body, parsed, plan, keyResult, policy)
  }

  const mediaStats = applied.mediaStats || { omitted: 0, retained: 0 }
  const sessionKeyRotated =
    typeof applied.sessionKeyRotated === "boolean" ? applied.sessionKeyRotated : keyResult.rotated

  const report = {
    mode: policy.mode || "fold",
    protocol: family,
    provider: providerScope,
    modified: applied.modified,
    folded: plan.folded,
    stepCountMode: policy.watermarks.stepCountMode,
    turnCountMode: family === "anthropic" ? policy.anthropic.turnCountMode : "logical",
    limits: {
      maxTurns: policy.watermarks.maxTurns,
      triggerTurns: policy.watermarks.triggerTurns,
      maxSteps: policy.watermarks.maxSteps,
      triggerSteps: policy.watermarks.triggerSteps,
    },
    archiveMediaMode: policy.archive.media,
    archivePromptPreset: policy.archive.promptPreset,
    archivedMediaOmitted: mediaStats.omitted || 0,
    archivedMediaRetained: mediaStats.retained || 0,
    generationTag: plan.generationTag,
    superEpoch: plan.superEpoch,
    turnEpoch: plan.turnEpoch,
    stepEpoch: plan.stepEpoch,
    originHash: compactionInfo.originHash,
    compactionDetected: compactionInfo.compactionDetected,
    encryptedCompactionCount: compactionInfo.encryptedCompactionCount,
    textCompactionMarker: compactionInfo.textCompactionMarker,
    historyResetDetected: compactionInfo.historyResetDetected,
    sessionKeyRotated,
    promptCacheKey: keyResult.rotated ? keyResult.nextKey : body.prompt_cache_key || null,
    metrics: plan.metrics,
  }

  return {
    modified: applied.modified,
    body: applied.body,
    report,
    clientCompact: null,
  }
}
