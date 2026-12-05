// Magpie 无损分代会话折叠中间件入口（运行于 moejs 同步沙箱）
//
// 生命周期约定：
// - 若 options.providers 非空：onRequest 直接放行，由 onProvider 按每个尝试渠道的策略独立决定，
//   从而完整兼容路由组（group/...）与 Fallback，绝不影响未受限渠道。
// - 若 options.providers 为空：在 onRequest 按全局策略执行，onProvider 跳过避免重复处理。
// - 全程 fail-open：遇到未预期异常绝不阻断客户端正常请求。

import {
  findProviderOverride,
  hasProviderPolicies,
  matchesPolicyScope,
  resolvePolicy,
  validateOptions,
} from "./lib/config.js"
import { isPlainObject } from "./lib/hash.js"
import { runSessionRollover } from "./lib/engine.js"

let nextLogSeq = 0

function ensureState(ctx) {
  if (!ctx || !isPlainObject(ctx.state)) return null
  if (!isPlainObject(ctx.state.sessionRollover)) {
    ctx.state.sessionRollover = {}
  }
  return ctx.state.sessionRollover
}

function nonNegInt(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null
}

function normalizeUsageMetrics(usage) {
  if (!isPlainObject(usage)) return null
  const inputTokens = nonNegInt(usage.input_tokens ?? usage.prompt_tokens)
  const outputTokens = nonNegInt(usage.output_tokens ?? usage.completion_tokens)
  const cacheReadTokens = nonNegInt(
    usage.cache_read_input_tokens ??
      usage.input_tokens_details?.cached_tokens ??
      usage.prompt_tokens_details?.cached_tokens,
  )
  const cacheWriteTokens = nonNegInt(usage.cache_creation_input_tokens)
  const out = {}
  if (inputTokens !== null) out.inputTokens = inputTokens
  if (outputTokens !== null) out.outputTokens = outputTokens
  if (cacheReadTokens !== null) out.cacheReadTokens = cacheReadTokens
  if (cacheWriteTokens !== null) out.cacheWriteTokens = cacheWriteTokens
  return Object.keys(out).length > 0 ? out : null
}

function logReport(policy, phase, report, seq = null) {
  if (!policy || !policy.log || !report) return
  if (typeof console !== "undefined" && typeof console.log === "function") {
    const payload = {
      phase,
      ...report,
    }
    if (seq !== null) payload.seq = seq
    console.log("[session-rollover]", JSON.stringify(payload))
  }
}

function logFailOpen(shouldLog, hookName, providerId, error) {
  if (!shouldLog) return
  if (typeof console !== "undefined" && typeof console.log === "function") {
    const safeProvider =
      typeof providerId === "string" && providerId
        ? "[" + providerId.replace(/[\r\n\]]/g, "").slice(0, 200) + "]"
        : ""
    console.log("[session-rollover] fail-open " + hookName + safeProvider + ":", error && error.message)
  }
}

export function onRequest(body, ctx) {
  let resolvedPolicy = null
  try {
    const rawOptions = ctx?.options
    const optionErr = validateOptions(rawOptions)
    if (optionErr) {
      if (typeof ctx?.reject === "function") {
        ctx.reject(400, "session-rollover: " + optionErr)
      }
      return
    }

    // 配置了按 provider 维度的策略时，推迟到 onProvider 精确按实际路由渠道执行
    if (hasProviderPolicies(rawOptions)) {
      return
    }

    const policy = resolvePolicy(rawOptions, null)
    resolvedPolicy = policy
    const modelId = String(body?.model ?? ctx?.model ?? "")
    if (!matchesPolicyScope(policy, ctx, modelId)) {
      return
    }

    const result = runSessionRollover(body, ctx, policy, "global")
    const seq = policy.log && result.report ? ++nextLogSeq : null
    const state = ensureState(ctx)
    if (state) {
      state.appliedAt = "request"
      state.log = Boolean(policy.log)
      state.logSeq = seq
      state.report = result.report
    }
    logReport(policy, "request", result.report, seq)
    return result.modified ? result.body : undefined
  } catch (error) {
    logFailOpen(resolvedPolicy ? resolvedPolicy.log : Boolean(ctx?.options?.log), "onRequest", "", error)
    return
  }
}

export function onProvider(body, ctx) {
  let resolvedPolicy = null
  let currentProviderId = ""
  try {
    const rawOptions = ctx?.options
    const provider = ctx?.provider
    const providerId = typeof provider?.id === "string" ? provider.id : ""
    currentProviderId = providerId

    if (validateOptions(rawOptions)) {
      return
    }

    const state = ensureState(ctx)
    if (state && state.appliedAt === "request") {
      return
    }

    const scoped = hasProviderPolicies(rawOptions)
    if (scoped && !providerId) {
      return
    }

    const override = scoped ? findProviderOverride(providerId, rawOptions) : null
    const policy = resolvePolicy(rawOptions, override)
    resolvedPolicy = policy
    const modelId = String(provider?.model ?? body?.model ?? ctx?.model ?? "")
    const fullModelId = providerId && modelId && !modelId.includes("/") ? providerId + "/" + modelId : modelId

    if (!matchesPolicyScope(policy, ctx, fullModelId) && !matchesPolicyScope(policy, ctx, modelId)) {
      return
    }

    const result = runSessionRollover(body, ctx, policy, providerId || "global")
    const seq = policy.log && result.report ? ++nextLogSeq : null
    if (state) {
      state.appliedAt = "provider"
      state.providerId = providerId || null
      state.log = Boolean(policy.log)
      state.logSeq = seq
      state.report = result.report
    }
    logReport(policy, "provider", result.report, seq)
    return result.modified ? result.body : undefined
  } catch (error) {
    logFailOpen(
      resolvedPolicy ? resolvedPolicy.log : Boolean(ctx?.options?.log),
      "onProvider",
      currentProviderId,
      error,
    )
    return
  }
}

export function onResponse(body, ctx) {
  try {
    const state = ctx?.state?.sessionRollover
    if (!state || !state.report) return
    const usage = body?.usage ?? body?.response?.usage ?? body?.message?.usage
    if (isPlainObject(usage)) {
      state.lastUsage = usage
      if (state.log && typeof console !== "undefined" && typeof console.log === "function") {
        const normalized = normalizeUsageMetrics(usage)
        if (normalized) {
          console.log(
            "[session-rollover]",
            JSON.stringify({
              phase: "response",
              protocol: state.report.protocol,
              provider: state.report.provider,
              generationTag: state.report.generationTag,
              seq: state.logSeq ?? null,
              usage: normalized,
            }),
          )
        }
      }
    }
  } catch {
    return
  }
}
