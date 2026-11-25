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

function ensureState(ctx) {
  if (!ctx || !isPlainObject(ctx.state)) return null
  if (!isPlainObject(ctx.state.sessionRollover)) {
    ctx.state.sessionRollover = {}
  }
  return ctx.state.sessionRollover
}

function logReport(policy, phase, report) {
  if (!policy || !policy.log || !report) return
  if (typeof console !== "undefined" && typeof console.log === "function") {
    console.log(
      "[session-rollover]",
      JSON.stringify({
        phase,
        ...report,
      }),
    )
  }
}

export function onRequest(body, ctx) {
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
    const modelId = String(body?.model ?? ctx?.model ?? "")
    if (!matchesPolicyScope(policy, ctx, modelId)) {
      return
    }

    const result = runSessionRollover(body, ctx, policy, "global")
    const state = ensureState(ctx)
    if (state) {
      state.appliedAt = "request"
      state.report = result.report
    }
    logReport(policy, "request", result.report)
    return result.modified ? result.body : undefined
  } catch (error) {
    if (ctx?.options?.log && typeof console !== "undefined" && typeof console.log === "function") {
      console.log("[session-rollover] fail-open onRequest:", error && error.message)
    }
    return
  }
}

export function onProvider(body, ctx) {
  try {
    const rawOptions = ctx?.options
    if (validateOptions(rawOptions)) {
      return
    }

    const state = ensureState(ctx)
    if (state && state.appliedAt === "request") {
      return
    }

    const provider = ctx?.provider
    const providerId = typeof provider?.id === "string" ? provider.id : ""
    const scoped = hasProviderPolicies(rawOptions)
    if (scoped && !providerId) {
      return
    }

    const override = scoped ? findProviderOverride(providerId, rawOptions) : null
    const policy = resolvePolicy(rawOptions, override)
    const modelId = String(provider?.model ?? body?.model ?? ctx?.model ?? "")
    const fullModelId = providerId && modelId && !modelId.includes("/") ? providerId + "/" + modelId : modelId

    if (!matchesPolicyScope(policy, ctx, fullModelId) && !matchesPolicyScope(policy, ctx, modelId)) {
      return
    }

    const result = runSessionRollover(body, ctx, policy, providerId || "global")
    if (state) {
      state.appliedAt = "provider"
      state.providerId = providerId || null
      state.report = result.report
    }
    logReport(policy, "provider", result.report)
    return result.modified ? result.body : undefined
  } catch (error) {
    if (ctx?.options?.log && typeof console !== "undefined" && typeof console.log === "function") {
      console.log("[session-rollover] fail-open onProvider:", error && error.message)
    }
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
    }
  } catch {
    return
  }
}
