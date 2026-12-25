// 配置解析、水位校验与渠道匹配模块

import { hasOwn, isPlainObject } from "./hash.js"
import {
  ARCHIVE_PROMPT_MAX_LENGTH,
  ARCHIVE_PROMPT_PRESETS,
  ARCHIVE_PROMPT_PRESET_IDS,
  FORBIDDEN_ARCHIVE_TAG_RE,
} from "./archive.js"

export const SUPPORTED_PROTOCOLS = ["responses", "anthropic", "chat"]
export const SUPPORTED_MODES = ["fold", "client-compact"]
export const ROTATE_MODES = ["always-scoped", "on-epoch-or-compact", "on-epoch", "never"]
export const ANTHROPIC_TURN_MODES = ["logical", "user-messages"]
export const STEP_COUNT_MODES = ["model-turns", "tool-calls"]
export const ARCHIVE_MEDIA_MODES = ["omit-inline", "omit", "keep"]
export const ARCHIVE_PROMPT_FIELDS = ["wholeTurnNote", "intraTurnNote", "ackTemplate"]
export { ARCHIVE_PROMPT_PRESETS, ARCHIVE_PROMPT_PRESET_IDS }

export const DEFAULT_CONFIG = Object.freeze({
  enabled: false,
  mode: "fold",
  log: false,
  protocols: ["responses", "anthropic", "chat"],
  agents: [],
  models: [],
  watermarks: Object.freeze({
    stepCountMode: "model-turns",
    maxTurns: 20,
    triggerTurns: 18,
    chunkTurns: 15,
    maxSteps: 100,
    triggerSteps: 90,
    chunkSteps: 75,
    keepRecentTurns: 3,
    keepRecentSteps: 12,
    maxArchiveChunks: 6,
    maxArchiveBytes: 196608,
  }),
  clientCompact: Object.freeze({
    targetTokens: 990000,
    triggerInputTokens: 0,
    retryEverySteps: 4,
    rewriteTurnLimitError: true,
    modelTargetTokens: Object.freeze({}),
  }),
  archive: Object.freeze({
    media: "omit-inline",
    promptPreset: "zh-default",
    prompts: Object.freeze({
      wholeTurnNote: "",
      intraTurnNote: "",
      ackTemplate: "",
    }),
  }),
  compaction: Object.freeze({
    detectClientCompaction: true,
    preserveCompactionItems: true,
    respectCompactEndpoint: false,
    trackInMemory: true,
    summaryPatterns: [],
  }),
  sessionKey: Object.freeze({
    rotate: "on-epoch-or-compact",
    hashLength: 8,
    maxKeyLength: 64,
    rotatePromptCacheKey: true,
    rotateOnEncryptedCompaction: true,
    rotateAnthropicUserId: false,
  }),
  responses: Object.freeze({
    stripServerItemIds: true,
    dropReasoningOnRollover: true,
    dropPreviousResponseId: true,
    convertWebSearchOnFold: true,
    preserveEncryptedInclude: true,
  }),
  anthropic: Object.freeze({
    turnCountMode: "logical",
    includeThinkingInArchive: false,
  }),
})

/**
 * 将 Magpie 传入的 protocol 名称归一为标准协议族。
 */
export function normalizeProtocol(protocol) {
  if (typeof protocol !== "string") return null
  const lower = protocol.toLowerCase()
  if (lower === "responses" || lower === "openai-responses") return "responses"
  if (lower === "anthropic" || lower === "anthropic-messages") return "anthropic"
  if (
    lower === "chat" ||
    lower === "chat-completions" ||
    lower === "openai-chat" ||
    lower === "openai-compatible"
  ) {
    return "chat"
  }
  return null
}

/**
 * 判断根配置是否声明了按 provider 维度的规则。
 */
export function hasProviderPolicies(rawOptions) {
  return isPlainObject(rawOptions?.providers) && Object.keys(rawOptions.providers).length > 0
}

/**
 * 解析 provider 别名，返回归一化后的 provider ID。
 */
export function resolveProviderId(providerId, rawOptions) {
  if (typeof providerId !== "string" || !providerId) return ""
  const aliases = isPlainObject(rawOptions?.aliases) ? rawOptions.aliases : null
  if (aliases && hasOwn(aliases, providerId) && typeof aliases[providerId] === "string" && aliases[providerId]) {
    return aliases[providerId]
  }
  return providerId
}

/**
 * 查找命中指定 provider 的局部覆盖配置（同时兼容裸 ID 与 "magpie:<id>" 写法）。
 */
export function findProviderOverride(providerId, rawOptions) {
  if (!hasProviderPolicies(rawOptions) || typeof providerId !== "string" || !providerId) {
    return null
  }
  const canonical = resolveProviderId(providerId, rawOptions)
  const providers = rawOptions.providers
  if (hasOwn(providers, canonical) && isPlainObject(providers[canonical])) {
    return providers[canonical]
  }
  const prefixed = "magpie:" + canonical
  if (hasOwn(providers, prefixed) && isPlainObject(providers[prefixed])) {
    return providers[prefixed]
  }
  if (canonical !== providerId && hasOwn(providers, providerId) && isPlainObject(providers[providerId])) {
    return providers[providerId]
  }
  return null
}

function mergeSection(defaults, base, override) {
  return {
    ...defaults,
    ...(isPlainObject(base) ? base : {}),
    ...(isPlainObject(override) ? override : {}),
  }
}

function mergeArchiveSection(defaults, base, override) {
  const baseObj = isPlainObject(base) ? base : {}
  const overrideObj = isPlainObject(override) ? override : null
  const basePreset = baseObj.promptPreset !== undefined ? baseObj.promptPreset : defaults.promptPreset
  const overrideHasPreset = Boolean(overrideObj && overrideObj.promptPreset !== undefined)
  const promptPreset = overrideHasPreset ? overrideObj.promptPreset : basePreset
  const switchedPreset = overrideHasPreset && overrideObj.promptPreset !== basePreset
  const basePrompts = !switchedPreset && isPlainObject(baseObj.prompts) ? baseObj.prompts : {}
  const overridePrompts = isPlainObject(overrideObj?.prompts) ? overrideObj.prompts : {}

  return {
    media:
      overrideObj && overrideObj.media !== undefined
        ? overrideObj.media
        : baseObj.media !== undefined
          ? baseObj.media
          : defaults.media,
    promptPreset,
    prompts: {
      wholeTurnNote:
        overridePrompts.wholeTurnNote !== undefined
          ? overridePrompts.wholeTurnNote
          : basePrompts.wholeTurnNote !== undefined
            ? basePrompts.wholeTurnNote
            : defaults.prompts.wholeTurnNote,
      intraTurnNote:
        overridePrompts.intraTurnNote !== undefined
          ? overridePrompts.intraTurnNote
          : basePrompts.intraTurnNote !== undefined
            ? basePrompts.intraTurnNote
            : defaults.prompts.intraTurnNote,
      ackTemplate:
        overridePrompts.ackTemplate !== undefined
          ? overridePrompts.ackTemplate
          : basePrompts.ackTemplate !== undefined
            ? basePrompts.ackTemplate
            : defaults.prompts.ackTemplate,
    },
  }
}

function mergeClientCompactSection(defaults, base, override) {
  const baseObj = isPlainObject(base) ? base : {}
  const overrideObj = isPlainObject(override) ? override : null
  const mergedModels = {
    ...(isPlainObject(defaults.modelTargetTokens) ? defaults.modelTargetTokens : {}),
    ...(isPlainObject(baseObj.modelTargetTokens) ? baseObj.modelTargetTokens : {}),
    ...(isPlainObject(overrideObj?.modelTargetTokens) ? overrideObj.modelTargetTokens : {}),
  }
  return {
    targetTokens:
      overrideObj && overrideObj.targetTokens !== undefined
        ? overrideObj.targetTokens
        : baseObj.targetTokens !== undefined
          ? baseObj.targetTokens
          : defaults.targetTokens,
    triggerInputTokens:
      overrideObj && overrideObj.triggerInputTokens !== undefined
        ? overrideObj.triggerInputTokens
        : baseObj.triggerInputTokens !== undefined
          ? baseObj.triggerInputTokens
          : defaults.triggerInputTokens,
    retryEverySteps:
      overrideObj && overrideObj.retryEverySteps !== undefined
        ? overrideObj.retryEverySteps
        : baseObj.retryEverySteps !== undefined
          ? baseObj.retryEverySteps
          : defaults.retryEverySteps,
    rewriteTurnLimitError:
      overrideObj && typeof overrideObj.rewriteTurnLimitError === "boolean"
        ? overrideObj.rewriteTurnLimitError
        : typeof baseObj.rewriteTurnLimitError === "boolean"
          ? baseObj.rewriteTurnLimitError
          : defaults.rewriteTurnLimitError,
    modelTargetTokens: mergedModels,
  }
}

/**
 * 合并默认配置、根配置和单渠道覆盖配置，生成完整有效的运行时策略对象。
 */
export function resolvePolicy(rawOptions, providerOverride = null) {
  const base = isPlainObject(rawOptions) ? rawOptions : {}
  const override = isPlainObject(providerOverride) ? providerOverride : null

  const enabled =
    override && typeof override.enabled === "boolean"
      ? override.enabled
      : typeof base.enabled === "boolean"
        ? base.enabled
        : DEFAULT_CONFIG.enabled

  const mode =
    override && typeof override.mode === "string"
      ? override.mode
      : typeof base.mode === "string"
        ? base.mode
        : DEFAULT_CONFIG.mode

  const log =
    override && typeof override.log === "boolean"
      ? override.log
      : typeof base.log === "boolean"
        ? base.log
        : DEFAULT_CONFIG.log

  const protocols = Array.isArray(override?.protocols)
    ? override.protocols.slice()
    : Array.isArray(base.protocols)
      ? base.protocols.slice()
      : DEFAULT_CONFIG.protocols.slice()

  const agents = Array.isArray(override?.agents)
    ? override.agents.slice()
    : Array.isArray(base.agents)
      ? base.agents.slice()
      : []

  const models = Array.isArray(override?.models)
    ? override.models.slice()
    : Array.isArray(base.models)
      ? base.models.slice()
      : []

  const watermarks = mergeSection(DEFAULT_CONFIG.watermarks, base.watermarks, override?.watermarks)
  const clientCompact = mergeClientCompactSection(DEFAULT_CONFIG.clientCompact, base.clientCompact, override?.clientCompact)
  const archive = mergeArchiveSection(DEFAULT_CONFIG.archive, base.archive, override?.archive)
  const compaction = mergeSection(DEFAULT_CONFIG.compaction, base.compaction, override?.compaction)
  const sessionKey = mergeSection(DEFAULT_CONFIG.sessionKey, base.sessionKey, override?.sessionKey)
  const responses = mergeSection(DEFAULT_CONFIG.responses, base.responses, override?.responses)
  const anthropic = mergeSection(DEFAULT_CONFIG.anthropic, base.anthropic, override?.anthropic)

  return {
    enabled,
    mode,
    log,
    protocols,
    agents,
    models,
    watermarks,
    clientCompact,
    archive,
    compaction: {
      ...compaction,
      summaryPatterns: Array.isArray(compaction.summaryPatterns) ? compaction.summaryPatterns.slice() : [],
    },
    sessionKey,
    responses,
    anthropic,
  }
}

function isPositiveInt(value) {
  return Number.isSafeInteger(value) && value >= 1
}

function isNonNegativeInt(value) {
  return Number.isSafeInteger(value) && value >= 0
}

/**
 * 校验单份策略（根配置或某个 provider 覆盖配置）的合法性，返回错误信息或 null。
 */
export function validatePolicy(policy, scope = "options") {
  if (!isPlainObject(policy)) return scope + " 必须为对象"

  if (policy.enabled !== undefined && typeof policy.enabled !== "boolean") {
    return scope + ".enabled 必须为布尔值"
  }
  if (policy.mode !== undefined && !SUPPORTED_MODES.includes(policy.mode)) {
    return scope + ".mode 无效: " + String(policy.mode)
  }
  if (policy.log !== undefined && typeof policy.log !== "boolean") {
    return scope + ".log 必须为布尔值"
  }

  if (policy.protocols !== undefined) {
    if (!Array.isArray(policy.protocols)) return scope + ".protocols 必须为数组"
    if (policy.protocols.length === 0) return scope + ".protocols 至少包含一种协议"
    for (let idx = 0; idx < policy.protocols.length; idx++) {
      if (!SUPPORTED_PROTOCOLS.includes(policy.protocols[idx])) {
        return scope + ".protocols 包含不支持的协议: " + String(policy.protocols[idx])
      }
    }
  }

  if (policy.agents !== undefined) {
    if (!Array.isArray(policy.agents)) return scope + ".agents 必须为字符串数组"
    for (let idx = 0; idx < policy.agents.length; idx++) {
      if (typeof policy.agents[idx] !== "string") return scope + ".agents 元素必须为字符串"
    }
  }

  if (policy.models !== undefined) {
    if (!Array.isArray(policy.models)) return scope + ".models 必须为字符串数组"
    for (let idx = 0; idx < policy.models.length; idx++) {
      if (typeof policy.models[idx] !== "string") return scope + ".models 元素必须为字符串"
    }
  }

  const wm = policy.watermarks
  if (wm !== undefined) {
    if (!isPlainObject(wm)) return scope + ".watermarks 必须为对象"
    if (wm.maxTurns !== undefined && (!isPositiveInt(wm.maxTurns) || wm.maxTurns < 2 || wm.maxTurns > 1000)) {
      return scope + ".watermarks.maxTurns 必须为 2 到 1000 之间的整数"
    }
    if (wm.triggerTurns !== undefined && (!isPositiveInt(wm.triggerTurns) || wm.triggerTurns < 2)) {
      return scope + ".watermarks.triggerTurns 必须为不小于 2 的整数"
    }
    if (wm.chunkTurns !== undefined && !isPositiveInt(wm.chunkTurns)) return scope + ".watermarks.chunkTurns 必须为正整数"
    if (wm.maxSteps !== undefined && (!isPositiveInt(wm.maxSteps) || wm.maxSteps < 2 || wm.maxSteps > 10000)) {
      return scope + ".watermarks.maxSteps 必须为 2 到 10000 之间的整数"
    }
    if (wm.triggerSteps !== undefined && (!isPositiveInt(wm.triggerSteps) || wm.triggerSteps < 2)) {
      return scope + ".watermarks.triggerSteps 必须为不小于 2 的整数"
    }
    if (wm.chunkSteps !== undefined && !isPositiveInt(wm.chunkSteps)) return scope + ".watermarks.chunkSteps 必须为正整数"
    if (wm.keepRecentTurns !== undefined && !isPositiveInt(wm.keepRecentTurns)) return scope + ".watermarks.keepRecentTurns 必须为正整数"
    if (wm.keepRecentSteps !== undefined && !isNonNegativeInt(wm.keepRecentSteps)) return scope + ".watermarks.keepRecentSteps 必须为非负整数"
    if (wm.maxArchiveChunks !== undefined && !isPositiveInt(wm.maxArchiveChunks)) return scope + ".watermarks.maxArchiveChunks 必须为正整数"
    if (wm.maxArchiveBytes !== undefined && !isNonNegativeInt(wm.maxArchiveBytes)) return scope + ".watermarks.maxArchiveBytes 必须为非负整数"
    if (wm.stepCountMode !== undefined && !STEP_COUNT_MODES.includes(wm.stepCountMode)) {
      return scope + ".watermarks.stepCountMode 无效: " + String(wm.stepCountMode)
    }

    // 校验合并后的水位几何约束，保证每次封箱必然严格缩减轮次/步数并保留活跃锚点
    const merged = { ...DEFAULT_CONFIG.watermarks, ...wm }
    if (merged.triggerTurns > merged.maxTurns) {
      return scope + ".watermarks.triggerTurns 不能大于 maxTurns"
    }
    if (merged.keepRecentTurns >= merged.triggerTurns) {
      return scope + ".watermarks.keepRecentTurns 必须小于 triggerTurns"
    }
    if (merged.chunkTurns > merged.triggerTurns - merged.keepRecentTurns) {
      return scope + ".watermarks.chunkTurns 不能超过 triggerTurns - keepRecentTurns"
    }
    if (merged.triggerSteps > merged.maxSteps) {
      return scope + ".watermarks.triggerSteps 不能大于 maxSteps"
    }
    if (merged.keepRecentSteps >= merged.triggerSteps) {
      return scope + ".watermarks.keepRecentSteps 必须小于 triggerSteps"
    }
    if (merged.chunkSteps > merged.triggerSteps - merged.keepRecentSteps) {
      return scope + ".watermarks.chunkSteps 不能超过 triggerSteps - keepRecentSteps"
    }
  }

  const cc = policy.clientCompact
  if (cc !== undefined) {
    if (!isPlainObject(cc)) return scope + ".clientCompact 必须为对象"
    if (
      cc.targetTokens !== undefined &&
      (!Number.isSafeInteger(cc.targetTokens) || cc.targetTokens < 1000 || cc.targetTokens > 10000000)
    ) {
      return scope + ".clientCompact.targetTokens 必须为 1000 到 10000000 之间的整数"
    }
    if (
      cc.triggerInputTokens !== undefined &&
      (!Number.isSafeInteger(cc.triggerInputTokens) ||
        (cc.triggerInputTokens !== 0 && (cc.triggerInputTokens < 1000 || cc.triggerInputTokens > 10000000)))
    ) {
      return scope + ".clientCompact.triggerInputTokens 必须为 0（关闭）或 1000 到 10000000 之间的整数"
    }
    if (
      cc.retryEverySteps !== undefined &&
      (!Number.isSafeInteger(cc.retryEverySteps) || cc.retryEverySteps < 1 || cc.retryEverySteps > 100)
    ) {
      return scope + ".clientCompact.retryEverySteps 必须为 1 到 100 之间的整数"
    }
    if (cc.rewriteTurnLimitError !== undefined && typeof cc.rewriteTurnLimitError !== "boolean") {
      return scope + ".clientCompact.rewriteTurnLimitError 必须为布尔值"
    }
    if (cc.modelTargetTokens !== undefined) {
      if (!isPlainObject(cc.modelTargetTokens)) {
        return scope + ".clientCompact.modelTargetTokens 必须为对象"
      }
      const modelKeys = Object.keys(cc.modelTargetTokens)
      for (let idx = 0; idx < modelKeys.length; idx++) {
        const key = modelKeys[idx]
        const val = cc.modelTargetTokens[key]
        if (!key || !key.trim()) {
          return scope + ".clientCompact.modelTargetTokens 模型前缀不能为空"
        }
        if (!Number.isSafeInteger(val) || val < 1000 || val > 10000000) {
          return scope + ".clientCompact.modelTargetTokens." + key + " 必须为 1000 到 10000000 之间的整数"
        }
      }
    }
  }

  const archive = policy.archive
  if (archive !== undefined) {
    if (!isPlainObject(archive)) return scope + ".archive 必须为对象"
    if (archive.media !== undefined && !ARCHIVE_MEDIA_MODES.includes(archive.media)) {
      return scope + ".archive.media 无效: " + String(archive.media)
    }
    if (archive.promptPreset !== undefined && !ARCHIVE_PROMPT_PRESET_IDS.includes(archive.promptPreset)) {
      return scope + ".archive.promptPreset 无效: " + String(archive.promptPreset)
    }
    if (archive.prompts !== undefined) {
      if (!isPlainObject(archive.prompts)) return scope + ".archive.prompts 必须为对象"
      for (let idx = 0; idx < ARCHIVE_PROMPT_FIELDS.length; idx++) {
        const field = ARCHIVE_PROMPT_FIELDS[idx]
        const value = archive.prompts[field]
        if (value === undefined) continue
        if (typeof value !== "string") {
          return scope + ".archive.prompts." + field + " 必须为字符串"
        }
        if (value.length > ARCHIVE_PROMPT_MAX_LENGTH) {
          return scope + ".archive.prompts." + field + " 长度不能超过 " + ARCHIVE_PROMPT_MAX_LENGTH + " 字符"
        }
        if (FORBIDDEN_ARCHIVE_TAG_RE.test(value)) {
          return scope + ".archive.prompts." + field + " 不能包含外层归档标签"
        }
      }
    }
  }

  const sk = policy.sessionKey
  if (sk !== undefined) {
    if (!isPlainObject(sk)) return scope + ".sessionKey 必须为对象"
    if (sk.rotate !== undefined && !ROTATE_MODES.includes(sk.rotate)) {
      return scope + ".sessionKey.rotate 无效: " + String(sk.rotate)
    }
    if (sk.hashLength !== undefined && (!Number.isSafeInteger(sk.hashLength) || sk.hashLength < 4 || sk.hashLength > 32)) {
      return scope + ".sessionKey.hashLength 必须为 4 到 32 之间的整数"
    }
    if (sk.maxKeyLength !== undefined && (!Number.isSafeInteger(sk.maxKeyLength) || sk.maxKeyLength < 32 || sk.maxKeyLength > 256)) {
      return scope + ".sessionKey.maxKeyLength 必须为 32 到 256 之间的整数"
    }
  }

  const comp = policy.compaction
  if (comp !== undefined) {
    if (!isPlainObject(comp)) return scope + ".compaction 必须为对象"
    if (comp.summaryPatterns !== undefined) {
      if (!Array.isArray(comp.summaryPatterns)) {
        return scope + ".compaction.summaryPatterns 必须为字符串数组"
      }
      for (let idx = 0; idx < comp.summaryPatterns.length; idx++) {
        if (typeof comp.summaryPatterns[idx] !== "string") {
          return scope + ".compaction.summaryPatterns 元素必须为字符串"
        }
      }
    }
  }

  if (policy.responses !== undefined && !isPlainObject(policy.responses)) {
    return scope + ".responses 必须为对象"
  }

  const anth = policy.anthropic
  if (anth !== undefined) {
    if (!isPlainObject(anth)) return scope + ".anthropic 必须为对象"
    if (anth.turnCountMode !== undefined && !ANTHROPIC_TURN_MODES.includes(anth.turnCountMode)) {
      return scope + ".anthropic.turnCountMode 无效: " + String(anth.turnCountMode)
    }
  }

  return null
}

/**
 * 校验完整插件 options（含 providers 映射）。
 */
export function validateOptions(rawOptions) {
  if (rawOptions === undefined || rawOptions === null) return null
  if (!isPlainObject(rawOptions)) return "options 必须为对象"
  const rootErr = validatePolicy(rawOptions, "options")
  if (rootErr) return rootErr

  if (rawOptions.providers !== undefined) {
    if (!isPlainObject(rawOptions.providers)) return "options.providers 必须为对象"
    const providerKeys = Object.keys(rawOptions.providers)
    for (let idx = 0; idx < providerKeys.length; idx++) {
      const key = providerKeys[idx]
      const override = rawOptions.providers[key]
      if (!isPlainObject(override)) {
        return "options.providers." + key + " 必须为对象"
      }
      const overrideErr = validatePolicy(override, "options.providers." + key)
      if (overrideErr) return overrideErr
      const merged = resolvePolicy(rawOptions, override)
      const err = validatePolicy(merged, "options.providers." + key)
      if (err) return err
    }
  }

  if (rawOptions.aliases !== undefined && !isPlainObject(rawOptions.aliases)) {
    return "options.aliases 必须为对象"
  }

  return null
}

/**
 * 前缀匹配模型名：兼容完整 provider/model 与去掉任意前缀段后的裸模型名。
 */
export function matchesModel(modelId, modelPrefixes) {
  if (!Array.isArray(modelPrefixes) || modelPrefixes.length === 0) return true
  if (typeof modelId !== "string" || !modelId) return false
  const lower = modelId.toLowerCase()
  const starts = [0]
  for (let pos = lower.indexOf("/"); pos >= 0; pos = lower.indexOf("/", pos + 1)) {
    starts.push(pos + 1)
  }
  for (let idx = 0; idx < modelPrefixes.length; idx++) {
    const prefix = modelPrefixes[idx]
    if (typeof prefix !== "string" || !prefix) continue
    const lowerPrefix = prefix.toLowerCase()
    for (let startIdx = 0; startIdx < starts.length; startIdx++) {
      if (lower.startsWith(lowerPrefix, starts[startIdx])) return true
    }
  }
  return false
}

/**
 * 判断策略是否适用于当前请求的协议、agent 和模型。
 */
export function matchesPolicyScope(policy, ctx, modelId) {
  if (!policy || !policy.enabled) return false
  const family = normalizeProtocol(ctx?.protocol)
  if (!family || !policy.protocols.includes(family)) return false
  if (Array.isArray(policy.agents) && policy.agents.length > 0) {
    if (!policy.agents.includes(ctx?.agent)) return false
  }
  if (Array.isArray(policy.models) && policy.models.length > 0) {
    if (!matchesModel(modelId, policy.models)) return false
  }
  return true
}
