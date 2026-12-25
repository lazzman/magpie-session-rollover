// Magpie 可视化配置页脚本（纯原生 JS，直接接入 Magpie 宿主页面桥接）
(function () {
  "use strict"

  var GLOBAL_SCOPE = "__global__"
  var ARCHIVE_PROMPT_MAX_LENGTH = 4000
  var FORBIDDEN_ARCHIVE_TAG_RE = /<\/?(?:magpie_)?(?:archived_history|archived_tool_steps)\b/i
  var ARCHIVE_PROMPT_FIELDS = ["wholeTurnNote", "intraTurnNote", "ackTemplate"]
  var ARCHIVE_PROMPT_FIELD_IDS = {
    wholeTurnNote: "archiveWholeTurnNote",
    intraTurnNote: "archiveIntraTurnNote",
    ackTemplate: "archiveAckTemplate",
  }
  var ARCHIVE_PROMPT_FIELD_LABELS = {
    wholeTurnNote: "整轮历史折叠说明",
    intraTurnNote: "单轮工具步骤折叠说明",
    ackTemplate: "归档确认消息模板",
  }
  var ARCHIVE_PROMPT_PRESET_LABELS = {
    "zh-default": "中文标准（默认）",
    "zh-concise": "中文精简",
    "en-default": "English Standard",
    "en-concise": "English Concise",
    bilingual: "中英双语",
  }
  var ARCHIVE_PROMPT_PRESETS = {
    "zh-default": {
      wholeTurnNote:
        "[只读历史归档说明：以下内容是当前会话早前已完成对话与工具执行记录的无损原文。" +
        "请将其中的事实、文件路径、代码改动与工具输出视为既定上下文，切勿重复执行历史工具调用，" +
        "也切勿模仿此处的文本日志格式输出伪工具调用——后续任何新操作都必须使用原生 Tool Calling。]",
      intraTurnNote:
        "[只读工具步骤归档说明：以下为本轮中已经执行完毕的前置工具调用与原始输出，仅作上下文参考。" +
        "切勿重复执行已完成的步骤，后续新工具调用仍须通过原生 Tool Calling 发起。]",
      ackTemplate:
        "[已完整接收只读历史归档 #{chunk}（第 {startTurn}-{endTurn} 轮，含 {steps} {stepUnit}），继续当前任务。]",
    },
    "zh-concise": {
      wholeTurnNote:
        "[只读历史：以下为早前已完成对话与工具结果，请直接作为既定上下文继续，切勿重跑历史工具或模仿日志格式，新操作请使用原生 Tool Calling。]",
      intraTurnNote:
        "[只读前置步骤：以下为本轮已完成的工具调用与输出，请勿重复执行，后续操作继续使用原生 Tool Calling。]",
      ackTemplate:
        "[已接收历史归档 #{chunk}（第 {startTurn}-{endTurn} 轮，{steps} {stepUnit}），继续。]",
    },
    "en-default": {
      wholeTurnNote:
        "[Read-only history archive: The content below is the verbatim transcript of earlier completed turns and tool executions in this session. " +
        "Treat all facts, file paths, code changes, and tool outputs as established context. Do not re-run historical tool calls, " +
        "and do not imitate this plain-text log format to emit pseudo tool calls—always use native Tool Calling for any new action.]",
      intraTurnNote:
        "[Read-only tool step archive: The content below contains earlier completed tool calls and raw outputs from the current turn for context only. " +
        "Do not repeat completed steps; issue any further tool calls via native Tool Calling.]",
      ackTemplate:
        "[Received read-only history archive #{chunk} (turns {startTurn}-{endTurn}, {steps} {stepUnit}). Continuing current task.]",
    },
    "en-concise": {
      wholeTurnNote:
        "[Read-only history: Earlier completed turns and tool outputs follow. Treat them as established context, do not re-run them or imitate this log format, and use native Tool Calling for new actions.]",
      intraTurnNote:
        "[Read-only prior steps: Earlier completed tool calls and outputs from this turn follow. Do not repeat them; use native Tool Calling for new actions.]",
      ackTemplate:
        "[Archive #{chunk} received (turns {startTurn}-{endTurn}, {steps} {stepUnit}). Continuing.]",
    },
    bilingual: {
      wholeTurnNote:
        "[只读历史归档 / Read-only history archive：以下为当前会话早前已完成对话与工具执行记录原文。请视为既定事实，切勿重跑历史工具或模仿日志格式，新操作必须使用原生 Tool Calling。 / Verbatim transcript of earlier completed turns and tool outputs. Treat as established context; do not re-run historical tools or imitate this log format—use native Tool Calling for new actions.]",
      intraTurnNote:
        "[只读工具步骤 / Read-only tool steps：以下为本轮已完成的前置工具调用与输出，切勿重复执行，后续操作继续使用原生 Tool Calling。 / Earlier completed tool calls and outputs from this turn; do not repeat them—use native Tool Calling.]",
      ackTemplate:
        "[已接收历史归档 / Archive #{chunk} received (turns {startTurn}-{endTurn}, {steps} {stepUnit}). 继续当前任务 / Continuing.]",
    },
  }

  function deriveTurnWatermarks(maxTurns) {
    var limit = Math.max(2, Math.floor(Number(maxTurns) || 20))
    var triggerTurns = limit <= 2 ? 2 : Math.max(2, Math.min(limit - 1, Math.round(limit * 0.9)))
    var keepRecentTurns = Math.max(1, Math.min(triggerTurns - 1, Math.min(6, Math.floor((limit + 4) / 7))))
    var chunkTurns = Math.max(1, triggerTurns - keepRecentTurns)
    return {
      maxTurns: limit,
      triggerTurns: triggerTurns,
      chunkTurns: chunkTurns,
      keepRecentTurns: keepRecentTurns,
    }
  }

  function deriveStepWatermarks(maxSteps) {
    var limit = Math.max(2, Math.floor(Number(maxSteps) || 100))
    var triggerSteps = limit <= 2 ? 2 : Math.max(2, Math.min(limit - 1, Math.round(limit * 0.9)))
    var keepRecentSteps = Math.max(0, Math.min(triggerSteps - 1, Math.min(20, Math.round(limit * 0.12))))
    var chunkSteps = Math.max(1, Math.min(triggerSteps - keepRecentSteps, Math.round(limit * 0.75)))
    return {
      maxSteps: limit,
      triggerSteps: triggerSteps,
      chunkSteps: chunkSteps,
      keepRecentSteps: keepRecentSteps,
    }
  }

  function deriveWatermarksFromLimits(maxTurns, maxSteps) {
    return Object.assign({}, deriveTurnWatermarks(maxTurns), deriveStepWatermarks(maxSteps))
  }

  var DEFAULTS = {
    enabled: false,
    mode: "fold",
    log: false,
    protocols: ["responses", "anthropic", "chat"],
    agents: [],
    models: [],
    watermarks: Object.assign(
      { stepCountMode: "model-turns" },
      deriveWatermarksFromLimits(20, 100),
      {
        maxArchiveChunks: 6,
        maxArchiveBytes: 196608,
      }
    ),
    clientCompact: {
      targetTokens: 990000,
      triggerInputTokens: 0,
      retryEverySteps: 4,
      rewriteTurnLimitError: true,
      modelTargetTokens: {},
    },
    archive: {
      media: "omit-inline",
      promptPreset: "zh-default",
      prompts: {
        wholeTurnNote: "",
        intraTurnNote: "",
        ackTemplate: "",
      },
    },
    compaction: {
      detectClientCompaction: true,
      preserveCompactionItems: true,
      respectCompactEndpoint: false,
      trackInMemory: true,
      summaryPatterns: [],
    },
    sessionKey: {
      rotate: "on-epoch-or-compact",
      hashLength: 8,
      maxKeyLength: 64,
      rotatePromptCacheKey: true,
      rotateOnEncryptedCompaction: true,
      rotateAnthropicUserId: false,
    },
    responses: {
      stripServerItemIds: true,
      dropReasoningOnRollover: true,
      dropPreviousResponseId: true,
      convertWebSearchOnFold: true,
      preserveEncryptedInclude: true,
    },
    anthropic: {
      turnCountMode: "logical",
      includeThinkingInArchive: false,
    },
    providers: {},
    aliases: {},
  }

  var PRESETS = {
    standard20: deriveWatermarksFromLimits(20, 100),
    strict10: deriveWatermarksFromLimits(10, 50),
    relaxed30: deriveWatermarksFromLimits(30, 150),
  }

  var WM_FIELD_LABELS = {
    maxTurns: "渠道轮次上限",
    triggerTurns: "开始打包轮数",
    chunkTurns: "每次打包轮数",
    keepRecentTurns: "保留轮数",
    maxSteps: "渠道步数上限",
    triggerSteps: "开始打包步数",
    chunkSteps: "每次打包步数",
    keepRecentSteps: "保留步数",
    maxArchiveChunks: "历史档案数量上限",
    maxArchiveBytes: "单个档案体积上限（KB）",
  }

  function clone(val) {
    return JSON.parse(JSON.stringify(val))
  }

  function isObj(val) {
    return val !== null && typeof val === "object" && !Array.isArray(val)
  }

  function mergeArchiveSection(baseArchive, overrideArchive) {
    var baseObj = isObj(baseArchive) ? baseArchive : {}
    var overrideObj = isObj(overrideArchive) ? overrideArchive : null
    var basePreset = baseObj.promptPreset !== undefined ? baseObj.promptPreset : DEFAULTS.archive.promptPreset
    var overrideHasPreset = Boolean(overrideObj && overrideObj.promptPreset !== undefined)
    var promptPreset = overrideHasPreset ? overrideObj.promptPreset : basePreset
    var switchedPreset = overrideHasPreset && overrideObj.promptPreset !== basePreset
    var basePrompts = !switchedPreset && isObj(baseObj.prompts) ? baseObj.prompts : {}
    var overridePrompts = isObj(overrideObj && overrideObj.prompts) ? overrideObj.prompts : {}
    return {
      media:
        overrideObj && overrideObj.media !== undefined
          ? overrideObj.media
          : baseObj.media !== undefined
            ? baseObj.media
            : DEFAULTS.archive.media,
      promptPreset: promptPreset,
      prompts: {
        wholeTurnNote:
          overridePrompts.wholeTurnNote !== undefined
            ? overridePrompts.wholeTurnNote
            : basePrompts.wholeTurnNote !== undefined
              ? basePrompts.wholeTurnNote
              : DEFAULTS.archive.prompts.wholeTurnNote,
        intraTurnNote:
          overridePrompts.intraTurnNote !== undefined
            ? overridePrompts.intraTurnNote
            : basePrompts.intraTurnNote !== undefined
              ? basePrompts.intraTurnNote
              : DEFAULTS.archive.prompts.intraTurnNote,
        ackTemplate:
          overridePrompts.ackTemplate !== undefined
            ? overridePrompts.ackTemplate
            : basePrompts.ackTemplate !== undefined
              ? basePrompts.ackTemplate
              : DEFAULTS.archive.prompts.ackTemplate,
      },
    }
  }

  function diffArchiveSection(baseArchive, nextArchive) {
    var diff = {}
    var basePreset = baseArchive ? baseArchive.promptPreset : DEFAULTS.archive.promptPreset
    var nextPreset = nextArchive ? nextArchive.promptPreset : DEFAULTS.archive.promptPreset
    if (nextArchive && nextArchive.media !== (baseArchive ? baseArchive.media : undefined)) {
      diff.media = nextArchive.media
    }
    var switchedPreset = nextPreset !== basePreset
    if (switchedPreset) {
      diff.promptPreset = nextPreset
    }
    var basePrompts = switchedPreset ? DEFAULTS.archive.prompts : (isObj(baseArchive && baseArchive.prompts) ? baseArchive.prompts : DEFAULTS.archive.prompts)
    var nextPrompts = isObj(nextArchive && nextArchive.prompts) ? nextArchive.prompts : DEFAULTS.archive.prompts
    var promptDiff = diffSection(basePrompts, nextPrompts)
    if (promptDiff) diff.prompts = promptDiff
    return Object.keys(diff).length > 0 ? diff : null
  }

  function resolveEffectiveArchivePrompts(archive) {
    var presetKey = isObj(archive) && typeof archive.promptPreset === "string" && Object.prototype.hasOwnProperty.call(ARCHIVE_PROMPT_PRESETS, archive.promptPreset)
      ? archive.promptPreset
      : "zh-default"
    var preset = ARCHIVE_PROMPT_PRESETS[presetKey]
    var custom = isObj(archive && archive.prompts) ? archive.prompts : {}
    return {
      preset: presetKey,
      wholeTurnNote: typeof custom.wholeTurnNote === "string" && custom.wholeTurnNote.trim() ? custom.wholeTurnNote : preset.wholeTurnNote,
      intraTurnNote: typeof custom.intraTurnNote === "string" && custom.intraTurnNote.trim() ? custom.intraTurnNote : preset.intraTurnNote,
      ackTemplate: typeof custom.ackTemplate === "string" && custom.ackTemplate.trim() ? custom.ackTemplate : preset.ackTemplate,
    }
  }

  function isArchivePromptsCustomized(archive) {
    if (!isObj(archive) || !isObj(archive.prompts)) return false
    var presetKey = typeof archive.promptPreset === "string" && Object.prototype.hasOwnProperty.call(ARCHIVE_PROMPT_PRESETS, archive.promptPreset)
      ? archive.promptPreset
      : "zh-default"
    var preset = ARCHIVE_PROMPT_PRESETS[presetKey]
    for (var idx = 0; idx < ARCHIVE_PROMPT_FIELDS.length; idx++) {
      var field = ARCHIVE_PROMPT_FIELDS[idx]
      var val = archive.prompts[field]
      if (typeof val === "string" && val.trim() && val !== preset[field]) return true
    }
    return false
  }

  function mergeClientCompactSection(baseCc, overrideCc) {
    var baseObj = isObj(baseCc) ? baseCc : {}
    var overrideObj = isObj(overrideCc) ? overrideCc : null
    var mergedModels = Object.assign(
      {},
      isObj(DEFAULTS.clientCompact.modelTargetTokens) ? DEFAULTS.clientCompact.modelTargetTokens : {},
      isObj(baseObj.modelTargetTokens) ? baseObj.modelTargetTokens : {},
      isObj(overrideObj && overrideObj.modelTargetTokens) ? overrideObj.modelTargetTokens : {}
    )
    return {
      targetTokens:
        overrideObj && overrideObj.targetTokens !== undefined
          ? overrideObj.targetTokens
          : baseObj.targetTokens !== undefined
            ? baseObj.targetTokens
            : DEFAULTS.clientCompact.targetTokens,
      triggerInputTokens:
        overrideObj && overrideObj.triggerInputTokens !== undefined
          ? overrideObj.triggerInputTokens
          : baseObj.triggerInputTokens !== undefined
            ? baseObj.triggerInputTokens
            : DEFAULTS.clientCompact.triggerInputTokens,
      retryEverySteps:
        overrideObj && overrideObj.retryEverySteps !== undefined
          ? overrideObj.retryEverySteps
          : baseObj.retryEverySteps !== undefined
            ? baseObj.retryEverySteps
            : DEFAULTS.clientCompact.retryEverySteps,
      rewriteTurnLimitError:
        overrideObj && typeof overrideObj.rewriteTurnLimitError === "boolean"
          ? overrideObj.rewriteTurnLimitError
          : typeof baseObj.rewriteTurnLimitError === "boolean"
            ? baseObj.rewriteTurnLimitError
            : DEFAULTS.clientCompact.rewriteTurnLimitError,
      modelTargetTokens: mergedModels,
    }
  }

  function diffClientCompactSection(baseCc, nextCc) {
    var diff = {}
    var baseObj = isObj(baseCc) ? baseCc : DEFAULTS.clientCompact
    var nextObj = isObj(nextCc) ? nextCc : DEFAULTS.clientCompact
    if (nextObj.targetTokens !== baseObj.targetTokens) diff.targetTokens = nextObj.targetTokens
    if (nextObj.triggerInputTokens !== baseObj.triggerInputTokens) diff.triggerInputTokens = nextObj.triggerInputTokens
    if (nextObj.retryEverySteps !== baseObj.retryEverySteps) diff.retryEverySteps = nextObj.retryEverySteps
    if (Boolean(nextObj.rewriteTurnLimitError) !== Boolean(baseObj.rewriteTurnLimitError)) {
      diff.rewriteTurnLimitError = Boolean(nextObj.rewriteTurnLimitError)
    }
    var baseModels = isObj(baseObj.modelTargetTokens) ? baseObj.modelTargetTokens : {}
    var nextModels = isObj(nextObj.modelTargetTokens) ? nextObj.modelTargetTokens : {}
    if (configSignature(baseModels) !== configSignature(nextModels)) {
      diff.modelTargetTokens = clone(nextModels)
    }
    return Object.keys(diff).length > 0 ? diff : null
  }

  function mergePolicy(base, override) {
    var root = isObj(base) ? base : {}
    var ov = isObj(override) ? override : null
    return {
      enabled: ov && typeof ov.enabled === "boolean" ? ov.enabled : (typeof root.enabled === "boolean" ? root.enabled : DEFAULTS.enabled),
      mode: ov && typeof ov.mode === "string" ? ov.mode : (typeof root.mode === "string" ? root.mode : DEFAULTS.mode),
      log: ov && typeof ov.log === "boolean" ? ov.log : (typeof root.log === "boolean" ? root.log : DEFAULTS.log),
      protocols: Array.isArray(ov && ov.protocols) ? ov.protocols.slice() : (Array.isArray(root.protocols) ? root.protocols.slice() : DEFAULTS.protocols.slice()),
      agents: Array.isArray(ov && ov.agents) ? ov.agents.slice() : (Array.isArray(root.agents) ? root.agents.slice() : []),
      models: Array.isArray(ov && ov.models) ? ov.models.slice() : (Array.isArray(root.models) ? root.models.slice() : []),
      watermarks: Object.assign({}, DEFAULTS.watermarks, isObj(root.watermarks) ? root.watermarks : {}, isObj(ov && ov.watermarks) ? ov.watermarks : {}),
      clientCompact: mergeClientCompactSection(root.clientCompact, ov && ov.clientCompact),
      archive: mergeArchiveSection(root.archive, ov && ov.archive),
      compaction: Object.assign({}, DEFAULTS.compaction, isObj(root.compaction) ? root.compaction : {}, isObj(ov && ov.compaction) ? ov.compaction : {}),
      sessionKey: Object.assign({}, DEFAULTS.sessionKey, isObj(root.sessionKey) ? root.sessionKey : {}, isObj(ov && ov.sessionKey) ? ov.sessionKey : {}),
      responses: Object.assign({}, DEFAULTS.responses, isObj(root.responses) ? root.responses : {}, isObj(ov && ov.responses) ? ov.responses : {}),
      anthropic: Object.assign({}, DEFAULTS.anthropic, isObj(root.anthropic) ? root.anthropic : {}, isObj(ov && ov.anthropic) ? ov.anthropic : {}),
    }
  }

  function sameStringArray(left, right) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false
    for (var idx = 0; idx < left.length; idx++) {
      if (left[idx] !== right[idx]) return false
    }
    return true
  }

  function diffSection(baseSection, nextSection) {
    var diff = {}
    var keys = Object.keys(nextSection || {})
    for (var idx = 0; idx < keys.length; idx++) {
      var key = keys[idx]
      var nextVal = nextSection[key]
      var baseVal = baseSection ? baseSection[key] : undefined
      if (Array.isArray(nextVal)) {
        if (!sameStringArray(baseVal, nextVal)) diff[key] = nextVal.slice()
      } else if (nextVal !== baseVal) {
        diff[key] = nextVal
      }
    }
    return Object.keys(diff).length > 0 ? diff : null
  }

  function buildSparseProviderOverride(baseDoc, nextPolicy) {
    var base = mergePolicy(baseDoc, null)
    var override = { enabled: Boolean(nextPolicy.enabled) }
    var nextMode = nextPolicy.mode || DEFAULTS.mode
    if (nextMode !== (base.mode || DEFAULTS.mode)) override.mode = nextMode
    if (Boolean(nextPolicy.log) !== Boolean(base.log)) override.log = Boolean(nextPolicy.log)
    if (!sameStringArray(base.protocols, nextPolicy.protocols)) override.protocols = nextPolicy.protocols.slice()
    if (!sameStringArray(base.agents, nextPolicy.agents)) override.agents = nextPolicy.agents.slice()
    if (!sameStringArray(base.models, nextPolicy.models)) override.models = nextPolicy.models.slice()

    var sections = ["watermarks", "compaction", "sessionKey", "responses", "anthropic"]
    for (var idx = 0; idx < sections.length; idx++) {
      var name = sections[idx]
      var changed = diffSection(base[name], nextPolicy[name])
      if (changed) override[name] = changed
    }
    var changedCc = diffClientCompactSection(base.clientCompact, nextPolicy.clientCompact)
    if (changedCc) override.clientCompact = changedCc
    var changedArchive = diffArchiveSection(base.archive, nextPolicy.archive)
    if (changedArchive) override.archive = changedArchive
    return override
  }

  function preserveProviderExtensions(existing, replacement) {
    var shape = {
      enabled: true,
      mode: true,
      log: true,
      protocols: true,
      agents: true,
      models: true,
      watermarks: Object.keys(DEFAULTS.watermarks).reduce(function (fields, key) { fields[key] = true; return fields }, {}),
      clientCompact: {
        targetTokens: true,
        triggerInputTokens: true,
        retryEverySteps: true,
        rewriteTurnLimitError: true,
        modelTargetTokens: true,
      },
      archive: {
        media: true,
        promptPreset: true,
        prompts: { wholeTurnNote: true, intraTurnNote: true, ackTemplate: true },
      },
      compaction: Object.keys(DEFAULTS.compaction).reduce(function (fields, key) { fields[key] = true; return fields }, {}),
      sessionKey: Object.keys(DEFAULTS.sessionKey).reduce(function (fields, key) { fields[key] = true; return fields }, {}),
      responses: Object.keys(DEFAULTS.responses).reduce(function (fields, key) { fields[key] = true; return fields }, {}),
      anthropic: Object.keys(DEFAULTS.anthropic).reduce(function (fields, key) { fields[key] = true; return fields }, {}),
    }
    function merge(oldValue, nextValue, fields) {
      oldValue = isObj(oldValue) ? oldValue : {}
      nextValue = isObj(nextValue) ? nextValue : {}
      var result = {}
      Object.keys(oldValue).forEach(function (key) {
        if (!Object.prototype.hasOwnProperty.call(fields, key)) result[key] = clone(oldValue[key])
        else if (fields[key] !== true && isObj(oldValue[key])) {
          var retained = merge(oldValue[key], nextValue[key], fields[key])
          if (Object.keys(retained).length) result[key] = retained
        }
      })
      Object.keys(nextValue).forEach(function (key) {
        if (fields[key] === undefined && Object.prototype.hasOwnProperty.call(result, key)) return
        result[key] = fields[key] !== undefined && fields[key] !== true && isObj(nextValue[key])
          ? merge(oldValue[key], nextValue[key], fields[key])
          : clone(nextValue[key])
      })
      return result
    }
    return merge(existing, replacement, shape)
  }

  function copyProviderPolicy(baseDoc, sourcePolicy, destinationOverride, sourceOverride) {
    var sparse = buildSparseProviderOverride(baseDoc, sourcePolicy)
    var sourceWithExtensions = preserveProviderExtensions(sourceOverride, sparse)
    return preserveProviderExtensions(destinationOverride, sourceWithExtensions)
  }

  function promptPresetKey(language, length) {
    if (language === "bilingual") return "bilingual"
    return (language === "en" ? "en" : "zh") + (length === "concise" ? "-concise" : "-default")
  }

  function isAutomaticWatermarkGroup(watermarks, kind) {
    var turns = kind === "turns"
    var limit = watermarks[turns ? "maxTurns" : "maxSteps"]
    if (!Number.isSafeInteger(limit) || limit < 2) return false
    var recommended = turns ? deriveTurnWatermarks(limit) : deriveStepWatermarks(limit)
    var fields = turns ? ["triggerTurns", "chunkTurns", "keepRecentTurns"] : ["triggerSteps", "chunkSteps", "keepRecentSteps"]
    return fields.every(function (field) { return watermarks[field] === recommended[field] })
  }

  function configSignature(value) {
    if (Array.isArray(value)) return "[" + value.map(configSignature).join(",") + "]"
    if (!isObj(value)) return JSON.stringify(value)
    return "{" + Object.keys(value).sort().map(function (key) {
      return JSON.stringify(key) + ":" + configSignature(value[key])
    }).join(",") + "}"
  }

  function getChangedScopes(doc, saved) {
    function globalFields(value) {
      var result = Object.assign({}, value)
      delete result.providers
      return result
    }
    var scopes = configSignature(globalFields(doc)) === configSignature(globalFields(saved)) ? [] : [GLOBAL_SCOPE]
    var providers = doc.providers || {}
    var savedProviders = saved.providers || {}
    Array.from(new Set(Object.keys(providers).concat(Object.keys(savedProviders)))).sort().forEach(function (id) {
      if (configSignature(providers[id]) !== configSignature(savedProviders[id])) scopes.push(id)
    })
    return scopes
  }

  function resetScopeDraft(doc, scope) {
    var next = clone(doc)
    if (scope === GLOBAL_SCOPE) {
      return preserveProviderExtensions(next, clone(DEFAULTS))
    }
    next.providers[scope] = preserveProviderExtensions(next.providers[scope], { enabled: false })
    return next
  }

  function parseStoredDraft(raw) {
    try {
      var draft = JSON.parse(raw)
      if (!isObj(draft) || draft.version !== 1 || !isObj(draft.doc) || !isObj(draft.doc.providers) || typeof draft.base !== "string") return null
      if (typeof draft.scope !== "string" || typeof draft.updatedAt !== "string") return null
      var base = JSON.parse(draft.base)
      if (!isObj(base) || !isObj(base.providers) || configSignature(draft.doc) === configSignature(base)) return null
      return draft
    } catch {
      return null
    }
  }

  function isAdvancedWatermarksCustomized(wm, mode) {
    if (!isObj(wm)) return false
    if (!Number.isSafeInteger(wm.maxTurns) || wm.maxTurns < 2) return false
    if (!Number.isSafeInteger(wm.maxSteps) || wm.maxSteps < 2) return false
    var rec = deriveWatermarksFromLimits(wm.maxTurns, wm.maxSteps)
    if (mode === "client-compact") {
      return (
        wm.triggerTurns !== rec.triggerTurns ||
        wm.triggerSteps !== rec.triggerSteps ||
        (wm.stepCountMode || "model-turns") !== DEFAULTS.watermarks.stepCountMode
      )
    }
    return (
      wm.triggerTurns !== rec.triggerTurns ||
      wm.chunkTurns !== rec.chunkTurns ||
      wm.keepRecentTurns !== rec.keepRecentTurns ||
      wm.triggerSteps !== rec.triggerSteps ||
      wm.chunkSteps !== rec.chunkSteps ||
      wm.keepRecentSteps !== rec.keepRecentSteps ||
      (wm.stepCountMode || "model-turns") !== DEFAULTS.watermarks.stepCountMode ||
      wm.maxArchiveChunks !== DEFAULTS.watermarks.maxArchiveChunks ||
      wm.maxArchiveBytes !== DEFAULTS.watermarks.maxArchiveBytes
    )
  }

  function isClientCompactAdvancedCustomized(cc) {
    if (!isObj(cc)) return false
    var modelTargets = isObj(cc.modelTargetTokens) ? cc.modelTargetTokens : {}
    return (
      cc.targetTokens !== DEFAULTS.clientCompact.targetTokens ||
      cc.retryEverySteps !== DEFAULTS.clientCompact.retryEverySteps ||
      (cc.rewriteTurnLimitError !== false) !== DEFAULTS.clientCompact.rewriteTurnLimitError ||
      Object.keys(modelTargets).length > 0
    )
  }

  function matchPresetKey(wm, mode) {
    if (!isObj(wm)) return null
    var isCc = mode === "client-compact"
    var keys = Object.keys(PRESETS)
    for (var idx = 0; idx < keys.length; idx++) {
      var name = keys[idx]
      var preset = PRESETS[name]
      if (isCc) {
        if (
          wm.maxTurns === preset.maxTurns &&
          wm.triggerTurns === preset.triggerTurns &&
          wm.maxSteps === preset.maxSteps &&
          wm.triggerSteps === preset.triggerSteps
        ) {
          return name
        }
      } else if (
        wm.maxTurns === preset.maxTurns &&
        wm.triggerTurns === preset.triggerTurns &&
        wm.chunkTurns === preset.chunkTurns &&
        wm.keepRecentTurns === preset.keepRecentTurns &&
        wm.maxSteps === preset.maxSteps &&
        wm.triggerSteps === preset.triggerSteps &&
        wm.chunkSteps === preset.chunkSteps &&
        wm.keepRecentSteps === preset.keepRecentSteps
      ) {
        return name
      }
    }
    return null
  }

  function getPolicyValidations(policy) {
    var errors = []
    function push(message, field) { errors.push({ message: message, field: field }) }
    if (policy.mode !== undefined && policy.mode !== "fold" && policy.mode !== "client-compact") {
      push("请选择有效的处理模式（历史折叠或客户端原生压缩）", "modeFold")
    }
    var isClientCompact = policy.mode === "client-compact"
    var cc = policy.clientCompact
    if (isClientCompact && cc !== undefined) {
      if (!isObj(cc)) {
        push("客户端压缩配置必须为对象", "ccTargetTokens")
      } else {
        if (!Number.isSafeInteger(cc.targetTokens) || cc.targetTokens < 1000 || cc.targetTokens > 10000000) {
          push("诱发压缩的目标用量：请输入 1000 到 10000000 之间的整数", "ccTargetTokens")
        }
        if (
          cc.triggerInputTokens !== undefined &&
          (!Number.isSafeInteger(cc.triggerInputTokens) ||
            (cc.triggerInputTokens !== 0 && (cc.triggerInputTokens < 1000 || cc.triggerInputTokens > 10000000)))
        ) {
          push("触发上下文阈值：请输入 1000 到 10000000 之间的整数（或取消勾选以关闭）", "ccTriggerInputTokens")
        } else if (
          Number.isSafeInteger(cc.triggerInputTokens) &&
          cc.triggerInputTokens >= 1000 &&
          Number.isSafeInteger(cc.targetTokens) &&
          cc.targetTokens >= 1000 &&
          cc.triggerInputTokens >= cc.targetTokens
        ) {
          push("触发上下文阈值必须小于诱发压缩的目标用量（当前目标为 " + cc.targetTokens.toLocaleString("en-US") + " tokens）", "ccTriggerInputTokens")
        }
        if (!Number.isSafeInteger(cc.retryEverySteps) || cc.retryEverySteps < 1 || cc.retryEverySteps > 100) {
          push("未压缩时补触发间隔：请输入 1 到 100 之间的整数", "ccRetryEverySteps")
        }
        if (cc.modelTargetTokens !== undefined) {
          if (!isObj(cc.modelTargetTokens)) {
            push("按模型覆盖目标用量必须为对象", "ccTargetTokens")
          } else {
            var ccModelKeys = Object.keys(cc.modelTargetTokens)
            for (var ccIdx = 0; ccIdx < ccModelKeys.length; ccIdx++) {
              var ccKey = ccModelKeys[ccIdx]
              var ccVal = cc.modelTargetTokens[ccKey]
              if (!ccKey || !ccKey.trim() || !Number.isSafeInteger(ccVal) || ccVal < 1000 || ccVal > 10000000) {
                push("按模型覆盖目标用量（" + ccKey + "）必须为 1,000 到 10,000,000 之间的整数（可在触发与压缩微调中一键清空）", "ccTargetTokens")
                break
              }
            }
          }
        }
      }
    }
    var wm = policy.watermarks
    if (wm.stepCountMode !== "model-turns" && wm.stepCountMode !== "tool-calls") {
      push("步数算法必须为模型输出段数或工具调用次数", "wmStepCountMode")
    }
    var intFields = isClientCompact
      ? [
          ["maxTurns", 2],
          ["triggerTurns", 2],
          ["maxSteps", 2],
          ["triggerSteps", 2],
        ]
      : [
          ["maxTurns", 2],
          ["triggerTurns", 2],
          ["chunkTurns", 1],
          ["keepRecentTurns", 1],
          ["maxSteps", 2],
          ["triggerSteps", 2],
          ["chunkSteps", 1],
          ["keepRecentSteps", 0],
          ["maxArchiveChunks", 1],
          ["maxArchiveBytes", 0],
        ]
    var wmInvalid = false
    for (var idx = 0; idx < intFields.length; idx++) {
      var key = intFields[idx][0]
      var minVal = intFields[idx][1]
      if (key === "maxTurns" && (!Number.isSafeInteger(wm[key]) || wm[key] < 2 || wm[key] > 1000)) {
        push("渠道轮次上限：请输入 2 到 1000 之间的整数", "wmMaxTurns")
        wmInvalid = true
        continue
      }
      if (key === "maxSteps" && (!Number.isSafeInteger(wm[key]) || wm[key] < 2 || wm[key] > 10000)) {
        push("渠道步数上限：请输入 2 到 10000 之间的整数", "wmMaxSteps")
        wmInvalid = true
        continue
      }
      if (key === "maxArchiveChunks" && (!Number.isSafeInteger(wm[key]) || wm[key] < 1 || wm[key] > 32)) {
        push("历史档案最多保留数量：请输入 1 到 32 之间的整数", "wmMaxArchiveChunks")
        wmInvalid = true
        continue
      }
      if (key === "maxArchiveBytes" && (!Number.isSafeInteger(wm[key]) || wm[key] < 0 || wm[key] > 4096 * 1024)) {
        push("单个档案体积上限：请输入 0 到 4,096 KB 之间的整数", "wmMaxArchiveKB")
        wmInvalid = true
        continue
      }
      if (!Number.isSafeInteger(wm[key]) || wm[key] < minVal) {
        push(WM_FIELD_LABELS[key] + "：请输入不小于 " + minVal + " 的整数", key === "maxArchiveBytes" ? "wmMaxArchiveKB" : "wm" + key[0].toUpperCase() + key.slice(1))
        wmInvalid = true
      }
    }
    if (!wmInvalid) {
      if (wm.triggerTurns > wm.maxTurns) push("开始触发轮数不能大于渠道轮次上限", "wmTriggerTurns")
      if (wm.triggerSteps > wm.maxSteps) push("开始触发步数不能大于渠道步数上限", "wmTriggerSteps")
      if (!isClientCompact) {
        if (wm.keepRecentTurns >= wm.triggerTurns) push("保留轮数必须小于开始触发轮数", "wmKeepRecentTurns")
        if (wm.chunkTurns > wm.triggerTurns - wm.keepRecentTurns) {
          push("每次打包轮数不能超过「开始触发轮数 - 保留轮数」(" + (wm.triggerTurns - wm.keepRecentTurns) + ")", "wmChunkTurns")
        }
        if (wm.keepRecentSteps >= wm.triggerSteps) push("保留步数必须小于开始触发步数", "wmKeepRecentSteps")
        if (wm.chunkSteps > wm.triggerSteps - wm.keepRecentSteps) {
          push("每次打包步数不能超过「开始触发步数 - 保留步数」(" + (wm.triggerSteps - wm.keepRecentSteps) + ")", "wmChunkSteps")
        }
      }
    }
    if (!isClientCompact) {
      var archiveMedia = policy.archive && policy.archive.media
      if (archiveMedia !== "omit-inline" && archiveMedia !== "omit" && archiveMedia !== "keep") {
        push("请选择有效的历史图片与文件处理策略", "archiveMediaDefault")
      }
      var promptPreset = policy.archive && policy.archive.promptPreset
      if (promptPreset !== undefined && !Object.prototype.hasOwnProperty.call(ARCHIVE_PROMPT_PRESETS, promptPreset)) {
        push("请选择有效的折叠提示词预设", "archiveWholeTurnNote")
      }
      var archivePrompts = policy.archive && policy.archive.prompts
      if (archivePrompts !== undefined) {
        if (!isObj(archivePrompts)) {
          push("折叠提示词配置必须为对象", "archiveWholeTurnNote")
        } else {
          for (var promptIdx = 0; promptIdx < ARCHIVE_PROMPT_FIELDS.length; promptIdx++) {
            var promptField = ARCHIVE_PROMPT_FIELDS[promptIdx]
            var promptVal = archivePrompts[promptField]
            if (promptVal === undefined) continue
            var fieldId = ARCHIVE_PROMPT_FIELD_IDS[promptField]
            var fieldLabel = ARCHIVE_PROMPT_FIELD_LABELS[promptField]
            if (typeof promptVal !== "string") {
              push(fieldLabel + "必须为文本", fieldId)
            } else if (promptVal.length > ARCHIVE_PROMPT_MAX_LENGTH) {
              push(fieldLabel + "长度不能超过 " + ARCHIVE_PROMPT_MAX_LENGTH + " 字符", fieldId)
            } else if (FORBIDDEN_ARCHIVE_TAG_RE.test(promptVal)) {
              push(fieldLabel + "不能包含外层归档标签", fieldId)
            }
          }
        }
      }
      if (!Number.isSafeInteger(policy.sessionKey.maxKeyLength) || policy.sessionKey.maxKeyLength < 32 || policy.sessionKey.maxKeyLength > 256) {
        push("会话标识最大长度必须在 32 到 256 之间", "skMaxKeyLength")
      }
      if (!Number.isSafeInteger(policy.sessionKey.hashLength) || policy.sessionKey.hashLength < 4 || policy.sessionKey.hashLength > 32) {
        push("起点指纹长度必须在 4 到 32 之间", "skHashLength")
      }
    }
    if (!Array.isArray(policy.protocols) || policy.protocols.length === 0) {
      push("请至少勾选一种适用协议", "protoResponses")
    }
    return errors
  }

  function getPolicyValidation(policy) {
    var errors = getPolicyValidations(policy)
    return errors.length ? errors[0] : null
  }

  function validateMergedPolicy(policy) {
    var error = getPolicyValidation(policy)
    return error ? error.message : null
  }

  function getDocumentValidation(doc) {
    var scopes = [GLOBAL_SCOPE].concat(Object.keys(doc.providers || {}))
    for (var index = 0; index < scopes.length; index++) {
      var scope = scopes[index]
      var error = getPolicyValidation(mergePolicy(doc, scope === GLOBAL_SCOPE ? null : doc.providers[scope]))
      if (error) return { scope: scope, field: error.field, message: (scope === GLOBAL_SCOPE ? "全局配置有误：" : "渠道 " + scope + " 配置有误：") + error.message }
    }
    return null
  }

  function formatTimestamp(value) {
    var timestamp = typeof value === "string" && /^\d{4}-\d{2}-\d{2} \d{2}:/.test(value) ? value.replace(" ", "T") : value
    var date = timestamp ? new Date(timestamp) : null
    return date && Number.isFinite(date.getTime()) ? date.toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false }) : value || "时间未知"
  }

  function parseListInput(raw) {
    if (typeof raw !== "string") return []
    return raw
      .split(/[\n,，]+/)
      .map(function (item) { return item.trim() })
      .filter(Boolean)
  }

  function parseLineInput(raw) {
    if (typeof raw !== "string") return []
    return raw
      .split(/\r?\n/)
      .map(function (item) { return item.trim() })
      .filter(Boolean)
  }

  function latestDiagnosticEntry(entries, scope) {
    if (!Array.isArray(entries)) return null
    for (var idx = 0; idx < entries.length; idx++) {
      var entry = entries[idx]
      if (!entry || !isObj(entry.report)) continue
      if (scope === GLOBAL_SCOPE || entry.report.provider === scope) return entry
    }
    return null
  }

  function getDiagnosticOverview(entry) {
    if (!entry || !isObj(entry.report)) return null
    var report = entry.report
    var metrics = isObj(report.metrics) ? report.metrics : {}
    function countText(value) {
      return Number.isSafeInteger(value) && value >= 0 ? String(value) : "—"
    }
    return {
      provider: report.provider === "global" ? "全局策略" : (report.provider || "渠道未知"),
      timestamp: entry.timestamp || "时间未知",
      protocol: report.protocol || "—",
      turns: diagnosticMetric(metrics.rawVisibleTurns, metrics.finalVisibleTurns),
      stepLabel: report.stepCountMode === "tool-calls" ? "工具调用次数" : report.stepCountMode === "model-turns" ? "模型输出段数" : "步数",
      steps: diagnosticMetric(metrics.rawSteps, metrics.finalVisibleSteps),
      folded: report.failed ? "异常放行" : typeof report.folded === "boolean" ? (report.folded ? "已折叠" : "未折叠") : "未知",
      foldTone: report.failed ? "error" : report.folded ? "success" : "normal",
      foldDetails: "整轮档案块 " + countText(metrics.archiveChunkCount) + " · 轮内步骤档案块 " + countText(metrics.intraTurnChunkCount),
      sessionKey: report.sessionKeyRotated === true ? "已切换" : report.sessionKeyRotated === false ? "未切换" : "—",
      generation: report.generationTag || "—",
    }
  }

  function getDiagnosticGauge(report, kind) {
    var metrics = isObj(report && report.metrics) ? report.metrics : {}
    var limits = isObj(report && report.limits) ? report.limits : {}
    var before = kind === "turns" ? metrics.rawVisibleTurns : metrics.rawSteps
    var after = kind === "turns" ? metrics.finalVisibleTurns : metrics.finalVisibleSteps
    var limit = kind === "turns" ? limits.maxTurns : limits.maxSteps
    var trigger = kind === "turns" ? limits.triggerTurns : limits.triggerSteps
    var known = Number.isSafeInteger(before) && before >= 0 && Number.isSafeInteger(after) && after >= 0
    var hasLimit = Number.isSafeInteger(limit) && limit > 0
    var scale = hasLimit ? limit : known && before > 0 ? before : null
    var ratio = known && scale ? after / scale : null
    var tone = !known || !hasLimit ? "normal" : after >= limit ? "error" : Number.isSafeInteger(trigger) && after >= trigger ? "warning" : "normal"
    return {
      before: known ? before : null,
      after: known ? after : null,
      limit: hasLimit ? limit : null,
      trigger: hasLimit && Number.isSafeInteger(trigger) && trigger > 0 && trigger <= limit ? trigger : null,
      beforeFill: known && scale ? Math.min(100, before / scale * 100) : 0,
      afterFill: ratio === null ? 0 : Math.min(100, ratio * 100),
      percentage: ratio === null ? null : Math.round(ratio * 100),
      tone: tone,
    }
  }

  function getDiagnosticTrend(entries, scope, kind) {
    var latest = latestDiagnosticEntry(entries, scope)
    if (!latest) return { points: [], max: 1 }
    var report = latest.report
    var points = entries.filter(function (entry) {
      if (!entry || !isObj(entry.report)) return false
      var row = entry.report
      return (scope === GLOBAL_SCOPE || row.provider === scope) && row.protocol === report.protocol &&
        (kind === "turns" ? row.turnCountMode === report.turnCountMode : row.stepCountMode === report.stepCountMode)
    }).map(function (entry) {
      var gauge = getDiagnosticGauge(entry.report, kind)
      return { timestamp: entry.timestamp, provider: entry.report.provider, before: gauge.before, after: gauge.after }
    }).filter(function (point) {
      return point.before !== null && point.after !== null
    }).slice(0, 12).reverse()
    var peak = Math.max.apply(null, [1].concat(points.map(function (point) { return Math.max(point.before, point.after) })))
    var magnitude = Math.pow(10, Math.floor(Math.log10(peak)))
    var max = Math.ceil(peak / (magnitude / 2)) * (magnitude / 2)
    if (max < 2) max = 2
    else if (max % 2 !== 0) max += 1
    return { points: points, max: max }
  }

  function summarizeRequestMetrics(entries, scope) {
    var rows = (Array.isArray(entries) ? entries : []).filter(function (entry) {
      return isObj(entry) && (scope === GLOBAL_SCOPE || entry.provider === scope)
    }).slice().sort(function (left, right) { return String(right.timestamp).localeCompare(String(left.timestamp)) })
    var success = rows.filter(function (entry) { return entry.outcome === "success" }).length
    var failure = rows.filter(function (entry) { return entry.outcome === "failure" }).length
    var canceled = rows.filter(function (entry) { return entry.outcome === "canceled" }).length
    var durations = rows.filter(function (entry) { return Number.isFinite(entry.durationMs) && entry.durationMs >= 0 })
    var sorted = durations.map(function (entry) { return entry.durationMs }).sort(function (left, right) { return left - right })
    var cacheRows = rows.filter(function (entry) {
      return Number.isSafeInteger(entry.cacheReadTokens) && entry.cacheReadTokens >= 0 &&
        Number.isSafeInteger(entry.cachePromptTokens) && entry.cachePromptTokens >= 0
    })
    var cacheReadTokens = cacheRows.length ? cacheRows.reduce(function (total, entry) { return total + entry.cacheReadTokens }, 0) : null
    var cachePromptTokens = cacheRows.length ? cacheRows.reduce(function (total, entry) { return total + entry.cachePromptTokens }, 0) : null
    var categories = [
      ["auth", "认证 / 权限"], ["rate-limit", "限流 / 配额"], ["network", "超时 / 网络"],
      ["upstream", "上游服务"], ["request", "请求错误"], ["other", "其他错误"],
    ].map(function (category) {
      return { key: category[0], label: category[1], count: rows.filter(function (entry) {
        return entry.outcome === "failure" && (entry.errorCategory === category[0] || category[0] === "other" && !["auth", "rate-limit", "network", "upstream", "request"].includes(entry.errorCategory))
      }).length }
    })
    return {
      rows: rows,
      total: rows.length,
      success: success,
      failure: failure,
      canceled: canceled,
      unknown: rows.length - success - failure - canceled,
      successRate: success + failure ? success / (success + failure) * 100 : null,
      cacheReadTokens: cacheReadTokens,
      cachePromptTokens: cachePromptTokens,
      cacheHitRate: cachePromptTokens > 0 ? cacheReadTokens / cachePromptTokens * 100 : null,
      cacheMetricsCount: cacheRows.length,
      cacheUnknownCount: rows.filter(function (entry) { return entry.cacheUnknown === true }).length,
      durationCount: durations.length,
      averageMs: sorted.length ? sorted.reduce(function (total, value) { return total + value }, 0) / sorted.length : null,
      p95Ms: sorted.length ? sorted[Math.ceil(sorted.length * 0.95) - 1] : null,
      latestMs: rows.length && Number.isFinite(rows[0].durationMs) && rows[0].durationMs >= 0 ? rows[0].durationMs : null,
      trend: durations.slice(0, 20).reverse(),
      categories: categories,
    }
  }

  function formatRequestDuration(value) {
    if (!Number.isFinite(value) || value < 0) return "—"
    return value < 1000 ? Math.round(value) + " ms" : (value / 1000).toFixed(1) + " s"
  }

  function formatRequestTokens(value) {
    return Number.isSafeInteger(value) && value >= 0 ? value.toLocaleString("zh-CN") : "暂无数据"
  }

  function getRequestCacheDisplay(entry) {
    var measured = isObj(entry) && Number.isSafeInteger(entry.cacheReadTokens) && entry.cacheReadTokens >= 0 &&
      Number.isSafeInteger(entry.cachePromptTokens) && entry.cachePromptTokens >= 0
    var notReported = isObj(entry) && entry.cacheUnknown === true
    return {
      read: measured ? formatRequestTokens(entry.cacheReadTokens) : notReported ? "未报告" : "—",
      hitRate: measured && entry.cachePromptTokens > 0
        ? (entry.cacheReadTokens / entry.cachePromptTokens * 100).toFixed(1) + "%"
        : notReported ? "未报告" : "—",
    }
  }

  function resolvePageView(hash) {
    var target = String(hash || "").replace(/^#/, "")
    if (target === "settingsPanel" || target === "formFieldset" || target === "sharedScopePanel" || target === "providerSelect") return "settingsPanel"
    if (target === "performancePanel" || target === "performanceErrorsView" || target === "requestLatencyHeading" || target === "requestPerformancePanel") return "performancePanel"
    if (target === "diagnosticsPanel" || target === "diagnosticsChart" || target === "diagnosticsList") return "diagnosticsPanel"
    return "dashboardPanel"
  }

  function getDiagnosticPage(entries, page) {
    var rows = Array.isArray(entries) ? entries : []
    var pages = Math.max(1, Math.ceil(rows.length / 10))
    var current = Number.isInteger(page) ? Math.max(0, Math.min(pages - 1, page)) : 0
    return { entries: rows.slice(current * 10, current * 10 + 10), page: current, pages: pages, total: rows.length }
  }

  function isPageServiceHealthy(responseOk, payload) {
    return responseOk === true && isObj(payload) &&
      payload.service === "magpie-session-rollover" && payload.version === 1
  }

  function withTimeout(promise, timeoutMs, onTimeout) {
    var timer
    var timeout = new Promise(function (resolve) {
      timer = setTimeout(function () {
        try {
          if (typeof onTimeout === "function") onTimeout()
        } finally {
          resolve({ timedOut: true, value: false })
        }
      }, timeoutMs)
    })
    var settled = Promise.resolve(promise).then(
      function (value) { return { timedOut: false, value: value } },
      function () { return { timedOut: false, value: false } },
    )
    return Promise.race([settled, timeout]).finally(function () { clearTimeout(timer) })
  }

  function resolvePageServiceRoot(pageUrl, configuredService, isServicePage) {
    try {
      if (isServicePage) return new URL(".", pageUrl).href
      if (typeof configuredService === "string" && configuredService.trim()) {
        var bridgeUrl = new URL(pageUrl)
        return new URL(".", new URL("index.html", new URL(configuredService, bridgeUrl))).href
      }
      var page = new URL(pageUrl)
      var host = page.hostname.toLowerCase().replace(/^\[|\]$/g, "")
      if (host === "localhost" || host.endsWith(".localhost") || host === "::1" || /^127\./.test(host)) {
        return "http://127.0.0.1:3491/"
      }
    } catch {}
    return null
  }

  function resolvePageServiceWakeUrl(pageUrl, configuredService, isServicePage) {
    if (isServicePage || (typeof configuredService === "string" && configuredService.trim())) {
      return resolvePageServiceRoot(pageUrl, configuredService, isServicePage)
    }
    try {
      return new URL(pageUrl).href
    } catch {
      return null
    }
  }

  function resolvePageServiceTarget(root) {
    if (typeof root !== "string" || !root.trim()) return null
    try {
      var target = new URL("index.html", root)
      if (target.protocol !== "http:" && target.protocol !== "https:") return null
      return target.href
    } catch {
      return null
    }
  }

  var diagnosticSearchCache = typeof WeakMap === "function" ? new WeakMap() : null

  function getDiagnosticSearchText(entry) {
    if (diagnosticSearchCache && isObj(entry)) {
      var cached = diagnosticSearchCache.get(entry)
      if (typeof cached === "string") return cached
    }
    var report = entry.report
    var searchable = [entry.timestamp || "", report.provider || "", report.protocol || "", diagnosticEvent(report), JSON.stringify(report)]
      .join(" ")
      .toLocaleLowerCase()
    if (diagnosticSearchCache && isObj(entry)) {
      diagnosticSearchCache.set(entry, searchable)
    }
    return searchable
  }

  function filterDiagnosticEntries(entries, filters) {
    var options = isObj(filters) ? filters : {}
    var query = typeof options.search === "string" ? options.search.trim().toLocaleLowerCase() : ""
    return (Array.isArray(entries) ? entries : []).filter(function (entry) {
      if (!entry || !isObj(entry.report)) return false
      var report = entry.report
      if (options.currentScopeOnly && options.scope !== GLOBAL_SCOPE && report.provider !== options.scope) return false
      var hasEvent = report.folded || report.sessionKeyRotated || report.compactionDetected || report.historyResetDetected
      if (options.eventKind === "events" && !hasEvent) return false
      if (options.eventKind === "errors" && report.failed !== true) return false
      if (!query) return true
      return getDiagnosticSearchText(entry).indexOf(query) >= 0
    })
  }

  function getDiagnosticSourceEmptyMessage(sourceCount) {
    if (sourceCount === 0) return "找不到 Magpie 日志文件。若诊断日志已开启，请重启 Magpie 后重新发起请求并刷新。"
    if (Number.isSafeInteger(sourceCount) && sourceCount > 0) return "已找到 Magpie 日志文件，但尚未读取到本插件的诊断记录。请确认目标渠道已保存诊断日志设置并发起请求。"
    return "暂无匹配记录。请启用诊断日志并发起请求，或取消筛选后刷新。"
  }

  // 供单元测试直接导入纯逻辑函数
  if (typeof globalThis !== "undefined") {
    globalThis.SessionRolloverPageLogic = {
      DEFAULTS: DEFAULTS,
      PRESETS: PRESETS,
      ARCHIVE_PROMPT_PRESETS: ARCHIVE_PROMPT_PRESETS,
      deriveTurnWatermarks: deriveTurnWatermarks,
      deriveStepWatermarks: deriveStepWatermarks,
      deriveWatermarksFromLimits: deriveWatermarksFromLimits,
      isAdvancedWatermarksCustomized: isAdvancedWatermarksCustomized,
      isArchivePromptsCustomized: isArchivePromptsCustomized,
      resolveEffectiveArchivePrompts: resolveEffectiveArchivePrompts,
      matchPresetKey: matchPresetKey,
      mergePolicy: mergePolicy,
      buildSparseProviderOverride: buildSparseProviderOverride,
      copyProviderPolicy: copyProviderPolicy,
      preserveProviderExtensions: preserveProviderExtensions,
      promptPresetKey: promptPresetKey,
      isAutomaticWatermarkGroup: isAutomaticWatermarkGroup,
      getChangedScopes: getChangedScopes,
      resetScopeDraft: resetScopeDraft,
      parseStoredDraft: parseStoredDraft,
      validateMergedPolicy: validateMergedPolicy,
      getPolicyValidation: getPolicyValidation,
      getDocumentValidation: getDocumentValidation,
      formatTimestamp: formatTimestamp,
      parseListInput: parseListInput,
      latestDiagnosticEntry: latestDiagnosticEntry,
      getDiagnosticOverview: getDiagnosticOverview,
      getDiagnosticGauge: getDiagnosticGauge,
      getDiagnosticTrend: getDiagnosticTrend,
      summarizeRequestMetrics: summarizeRequestMetrics,
      formatRequestTokens: formatRequestTokens,
      getRequestCacheDisplay: getRequestCacheDisplay,
      formatRequestDuration: formatRequestDuration,
      resolvePageView: resolvePageView,
      getDiagnosticPage: getDiagnosticPage,
      isPageServiceHealthy: isPageServiceHealthy,
      withTimeout: withTimeout,
      resolvePageServiceRoot: resolvePageServiceRoot,
      resolvePageServiceWakeUrl: resolvePageServiceWakeUrl,
      resolvePageServiceTarget: resolvePageServiceTarget,
      filterDiagnosticEntries: filterDiagnosticEntries,
      getDiagnosticSourceEmptyMessage: getDiagnosticSourceEmptyMessage,
    }
  }

  if (typeof document === "undefined") return

  var $ = function (id) { return document.getElementById(id) }

  var state = {
    doc: clone(DEFAULTS),
    savedSnapshot: "",
    savedDoc: clone(DEFAULTS),
    changedScopes: [],
    automaticWatermarks: { turns: true, steps: true },
    undoStack: [],
    scopeAction: null,
    recovery: null,
    recoveryOptions: [],
    recoveredDraftId: null,
    recoveredDraftValue: null,
    draftStorageFailed: false,
    draftReadFailed: false,
    draftStoragePending: false,
    scope: GLOBAL_SCOPE,
    providers: [],
    providersLoadFailed: false,
    copyTargets: [],
    copyDialogTargets: [],
    copySource: null,
    dirty: false,
    saving: false,
    loading: false,
    configLoaded: false,
    validationError: null,
    revealValidation: false,
    notice: null,
    view: "dashboardPanel",
    performanceChart: "latency",
    diagnostics: { entries: [], loaded: false, loading: false, error: null, chartKind: "steps", page: 0, lastUpdated: null, sources: null },
    performance: { entries: [], available: false, error: null, truncated: false, stale: false, lastUpdated: null },
    serviceHealth: { status: "checking", pending: null, pollingStarted: false, waking: false },
  }

  var draftStorageKey = "session-rollover-draft:v1:" + location.pathname
  var draftStorage = globalThis.createRolloverDraftStorage(draftStorageKey)
  var draftWriteQueue = Promise.resolve()
  var draftWriteRevision = 0
  var draftPersistTimer = null
  var lastDraftSignature = null
  var unloadGuardActive = false

  function guardUnsavedDraft(event) {
    event.preventDefault()
    event.returnValue = ""
  }

  function schedulePersistDraft(immediate) {
    if (!state.configLoaded || state.recovery) return
    if (immediate || !state.dirty) {
      if (draftPersistTimer !== null) {
        clearTimeout(draftPersistTimer)
        draftPersistTimer = null
      }
      persistDraft()
      return
    }
    if (draftPersistTimer !== null) clearTimeout(draftPersistTimer)
    draftPersistTimer = setTimeout(function () {
      draftPersistTimer = null
      persistDraft()
    }, 500)
  }

  function persistDraft() {
    if (!state.configLoaded || state.recovery) return
    var signature = state.dirty ? JSON.stringify({ base: state.savedSnapshot, doc: state.doc, scope: state.scope }) : null
    if (signature === lastDraftSignature) return
    lastDraftSignature = signature
    var value = signature ? JSON.stringify(Object.assign({ version: 1, updatedAt: new Date().toISOString() }, JSON.parse(signature))) : null
    var recoveredDraftId = state.recoveredDraftId
    var recoveredDraftValue = state.recoveredDraftValue
    var revision = ++draftWriteRevision
    state.draftStoragePending = true
    draftWriteQueue = draftWriteQueue.then(async function () {
      if (revision !== draftWriteRevision) return
      var failed = false
      try {
        if (value) await draftStorage.write(value)
        else await draftStorage.remove()
        if (value && recoveredDraftId) {
          await draftStorage.remove(recoveredDraftId, recoveredDraftValue)
          if (state.recoveredDraftId === recoveredDraftId) {
            state.recoveredDraftId = null
            state.recoveredDraftValue = null
          }
        }
      } catch {
        failed = true
      }
      if (revision === draftWriteRevision) {
        var prevFailed = state.draftStorageFailed
        state.draftStorageFailed = failed
        state.draftStoragePending = false
        if (failed || prevFailed) updateDerivedUi()
      }
    })
  }

  async function readStoredDrafts() {
    try {
      var drafts = await draftStorage.readAll()
      state.recoveryOptions = drafts.map(function (entry) {
        var draft = parseStoredDraft(entry.value)
        return draft ? Object.assign(draft, { storedId: entry.id, storedValue: entry.value }) : null
      }).filter(Boolean)
      state.recovery = state.recoveryOptions[0] || null
      state.draftReadFailed = false
    } catch {
      state.draftReadFailed = true
    }
  }

  function scopeLabel(scope) {
    if (scope === GLOBAL_SCOPE) return "全局默认"
    var provider = state.providers.find(function (item) { return item.id === scope })
    return provider && provider.name !== scope ? scope + "（" + provider.name + "）" : scope
  }

  function renderDraftChanges() {
    state.changedScopes = getChangedScopes(state.doc, state.savedDoc)
    var panel = $("draftChanges")
    panel.hidden = state.view !== "settingsPanel" || !state.changedScopes.length
    $("draftChangesSummary").textContent = state.changedScopes.length + " 个范围待保存"
    var list = $("draftChangesList")
    var nextKey = JSON.stringify(state.changedScopes.map(function (scope) {
      return [scopeLabel(scope), Object.prototype.hasOwnProperty.call(state.doc.providers, scope), state.saving || state.loading]
    }))
    if (list.dataset.renderKey === nextKey) return
    list.dataset.renderKey = nextKey
    list.textContent = ""
    state.changedScopes.forEach(function (scope) {
      var row = document.createElement("li")
      var button = document.createElement("button")
      button.type = "button"
      button.className = "draft-scope-link"
      button.disabled = state.saving || state.loading || Boolean(state.recovery)
      var removed = scope !== GLOBAL_SCOPE && !Object.prototype.hasOwnProperty.call(state.doc.providers, scope)
      button.textContent = scopeLabel(scope) + (removed ? " · 将恢复继承全局" : " · 待保存")
      button.addEventListener("click", function () {
        if (state.saving || state.loading || state.recovery) return
        state.scope = scope
        state.copyTargets = []
        renderAll()
        $("providerSelect").focus()
      })
      row.appendChild(button)
      list.appendChild(row)
    })
  }

  function renderDraftRecovery() {
    var recovery = state.recovery
    $("draftRecovery").hidden = !recovery
    if (!recovery) return
    var baseChanged = configSignature(JSON.parse(recovery.base)) !== configSignature(state.savedDoc)
    $("draftRecoveryDescription").textContent = (draftStorage.kind === "service" ? "本机插件后台在 " : "本标签页在 ") + formatTimestamp(recovery.updatedAt) + " 留有草稿。"
      + (baseChanged ? "Magpie 配置此后已变化，恢复会载入旧草稿，请检查后再保存。" : "恢复后仍需点击保存才会生效。")
      + (draftStorage.kind === "service" ? "临时备份最多保留 24 小时，重启插件后台即清除；也可能来自另一个标签页，恢复会创建独立副本。" : "")
    $("draftRecoveryChoice").hidden = state.recoveryOptions.length < 2
    var select = $("draftRecoverySelect")
    select.textContent = ""
    state.recoveryOptions.forEach(function (draft, index) {
      var option = document.createElement("option")
      option.value = String(index)
      option.textContent = formatTimestamp(draft.updatedAt) + " · " + scopeLabel(draft.scope)
      select.appendChild(option)
    })
    select.value = String(state.recoveryOptions.indexOf(recovery))
    $("restoreDraftButton").disabled = state.saving || state.loading
    $("discardStoredDraftButton").disabled = state.saving || state.loading
    $("draftRecoverySelect").disabled = state.saving || state.loading
  }

  function requestScopeAction(type) {
    if (!state.configLoaded || state.saving || state.loading || state.recovery) return
    if (type === "remove" && (state.scope === GLOBAL_SCOPE || !Object.prototype.hasOwnProperty.call(state.doc.providers, state.scope))) return
    state.scopeAction = { type: type, scope: state.scope }
    var isGlobal = state.scope === GLOBAL_SCOPE
    if (type === "clearModelTargets") {
      $("scopeActionHeading").textContent = "清空按模型目标用量覆盖？"
      $("scopeActionDescription").textContent = "将移除当前范围（" + scopeLabel(state.scope) + "）的按模型前缀覆盖表，统一使用上方诱发压缩目标用量。仅更新草稿，可撤销；保存后才生效。"
      $("scopeActionConfirm").textContent = "清空覆盖"
    } else if (type === "remove") {
      $("scopeActionHeading").textContent = "移除渠道独立设置？"
      $("scopeActionDescription").textContent = scopeLabel(state.scope) + " 将继承全局设置（当前" + (state.doc.enabled ? "开启" : "关闭") + "）。只改草稿，可撤销；保存后才生效。"
      $("scopeActionConfirm").textContent = "移除覆盖"
    } else {
      $("scopeActionHeading").textContent = "恢复安全默认设置？"
      $("scopeActionDescription").textContent = (isGlobal ? "全局设置将恢复出厂默认并关闭策略，已有渠道覆盖不变。" : scopeLabel(state.scope) + " 将关闭防超限策略，其余已知设置恢复继承全局；扩展字段保留。")
        + "当前范围的自定义草稿会被替换，可撤销；保存后才生效。"
      $("scopeActionConfirm").textContent = "恢复并关闭"
    }
    $("scopeActionDialog").returnValue = ""
    $("scopeActionDialog").showModal()
  }

  var MAX_UNDO_STEPS = 5

  function isOfflinePreview() {
    return !(globalThis.magpie && globalThis.magpie.options)
  }

  function renderUndoButton() {
    var btn = $("undoScopeButton")
    if (!btn) return
    var top = state.undoStack.length ? state.undoStack[state.undoStack.length - 1] : null
    btn.hidden = !top
    if (top) {
      btn.textContent = state.undoStack.length > 1 ? top.label + " (" + state.undoStack.length + ")" : top.label
    }
  }

  function pushUndo(label, prevDoc, prevScope, manual) {
    if (!prevDoc) return
    if (configSignature(prevDoc) === configSignature(state.doc) && prevScope === state.scope) return
    state.undoStack.push({ doc: prevDoc, scope: prevScope, label: label, manual: Boolean(manual) })
    if (state.undoStack.length > MAX_UNDO_STEPS) state.undoStack.shift()
    renderUndoButton()
  }

  function clearUndo() {
    state.undoStack = []
    renderUndoButton()
  }

  function applyScopeAction(action) {
    if (!action || action.scope !== state.scope || state.saving || state.loading) return
    var prevDoc = clone(state.doc)
    var prevScope = state.scope
    if (action.type === "clearModelTargets") {
      if (state.scope === GLOBAL_SCOPE) {
        if (isObj(state.doc.clientCompact)) state.doc.clientCompact.modelTargetTokens = {}
      } else if (isObj(state.doc.providers[state.scope]) && isObj(state.doc.providers[state.scope].clientCompact)) {
        state.doc.providers[state.scope].clientCompact.modelTargetTokens = {}
      }
      pushUndo("撤销清空模型覆盖", prevDoc, prevScope)
      state.notice = { text: "已清空当前范围的按模型目标用量覆盖（可撤销）；保存后生效。", tone: "success", footer: "仅更新草稿，保存后才生效" }
      renderAll()
      return
    }
    if (action.type === "reset") {
      state.doc = resetScopeDraft(state.doc, state.scope)
      pushUndo("撤销重置", prevDoc, prevScope)
    } else {
      delete state.doc.providers[state.scope]
      pushUndo("撤销移除覆盖", prevDoc, prevScope)
    }
    state.notice = { text: action.type === "reset" ? "已恢复安全默认并关闭策略，可撤销；保存后生效。" : "已移除独立覆盖的草稿，当前继承全局；可撤销，保存后生效。", tone: "success", footer: "仅更新草稿，保存后才生效" }
    renderAll()
    $("providerSelect").focus()
  }

  function renderPageServiceHealth() {
    var labels = {
      checking: "检查后台服务",
      healthy: "后台服务正常",
      offline: "后台服务未连接",
    }
    var health = state.serviceHealth
    var badge = $("serviceHealth")
    var label = $("serviceHealthLabel")
    var wakeButton = $("wakeServiceButton")
    badge.dataset.state = health.status
    if (health.waking) badge.dataset.state = "checking"
    var labelText = health.waking ? "正在唤醒后台服务" : labels[health.status]
    if (label.textContent !== labelText) label.textContent = labelText
    wakeButton.hidden = health.status !== "offline" && !health.waking
    wakeButton.textContent = health.waking ? "正在唤醒…" : "唤醒服务"
    wakeButton.setAttribute("aria-busy", String(health.waking))
  }

  function setPageServiceHealth(status) {
    state.serviceHealth.status = status
    renderPageServiceHealth()
  }

  function checkPageService(timeoutMs) {
    var health = state.serviceHealth
    if (health.pending) return health.pending
    var pageUrl = location.href
    var configuredService = globalThis.magpie && globalThis.magpie.service
    var isServicePage = Boolean(document.querySelector('meta[name="session-rollover-service"]'))
    var root = resolvePageServiceRoot(
      pageUrl,
      configuredService,
      isServicePage,
    )
    var wakeUrl = resolvePageServiceWakeUrl(pageUrl, configuredService, isServicePage)
    if (!root || !wakeUrl) {
      setPageServiceHealth("offline")
      return Promise.resolve(false)
    }
    var controller = typeof AbortController === "function" ? new AbortController() : null
    var request = (async function () {
      try {
        var requestOptions = {
          cache: "no-store",
        }
        if (controller) requestOptions.signal = controller.signal
        var response = await fetch(new URL("health", root), requestOptions)
        var payload = response.ok ? await response.json() : null
        return isPageServiceHealthy(response.ok, payload)
      } catch {
        return false
      }
    })()
    var pending = withTimeout(request, timeoutMs || 2500, function () {
        if (controller) controller.abort()
        setPageServiceHealth("offline")
    }).then(function (result) {
      if (!result.timedOut) setPageServiceHealth(result.value ? "healthy" : "offline")
      return result.value
    }).finally(function () {
      if (health.pending === pending) health.pending = null
    })
    health.pending = pending
    return pending
  }

  function startPageServiceHealthPolling() {
    var health = state.serviceHealth
    if (health.pollingStarted) return
    health.pollingStarted = true
    globalThis.setInterval(function () {
      if (document.visibilityState === "visible" && !health.waking) checkPageService()
    }, 30000)
    document.addEventListener("visibilitychange", function () {
      if (document.visibilityState === "visible" && !health.waking) checkPageService()
    })
  }

  async function wakePageService() {
    var health = state.serviceHealth
    if (health.waking || state.diagnostics.loading) return
    var pageUrl = location.href
    var configuredService = globalThis.magpie && globalThis.magpie.service
    var isServicePage = Boolean(document.querySelector('meta[name="session-rollover-service"]'))
    var root = resolvePageServiceRoot(
      pageUrl,
      configuredService,
      isServicePage,
    )
    var wakeUrl = resolvePageServiceWakeUrl(pageUrl, configuredService, isServicePage)
    if (!root || !wakeUrl) {
      state.diagnostics.error = "当前 Magpie 页面没有提供后台服务唤醒地址。请关闭并重新打开插件页。"
      renderDiagnostics()
      return
    }
    if (!isServicePage && (state.dirty || state.recovery)) {
      state.diagnostics.error = "当前有未保存的配置草稿，请先保存或放弃草稿后再唤醒后台服务。"
      renderDiagnostics()
      return
    }
    health.waking = true
    health.status = "checking"
    renderPageServiceHealth()
    var controller = typeof AbortController === "function" ? new AbortController() : null
    var timer = setTimeout(function () { if (controller) controller.abort() }, 9000)
    try {
      try {
        await fetch(wakeUrl, {
          cache: "no-store",
          method: "HEAD",
          mode: "no-cors",
          signal: controller ? controller.signal : undefined,
        })
      } catch {}
      if (!isServicePage) {
        var serviceTarget = resolvePageServiceTarget(root)
        if (serviceTarget) {
          var serviceReady = false
          for (var preAttempt = 0; preAttempt < 3; preAttempt++) {
            if (await checkPageService(1200)) {
              serviceReady = true
              break
            }
            if (preAttempt < 2) await new Promise(function (resolve) { setTimeout(resolve, 350) })
          }
          if (!serviceReady) {
            state.diagnostics.error = "后台服务尚未就绪，暂未跳转以免覆盖当前页面。请稍后重试或重新打开插件页。"
            state.performance.stale = state.performance.available
            return
          }
          var navigated = await new Promise(function (resolve) {
            var navTimer = setTimeout(function () { resolve(false) }, 5000)
            try {
              location.replace(serviceTarget)
            } catch {
              clearTimeout(navTimer)
              resolve(false)
            }
          })
          if (!navigated) {
            state.diagnostics.error = "后台服务页面跳转超时。请确认后台服务已恢复后重试，或重新打开插件页。"
            state.performance.stale = state.performance.available
          }
          return
        }
      }
      for (var attempt = 0; attempt < 6; attempt++) {
        if (await checkPageService(1500)) {
          health.waking = false
          renderPageServiceHealth()
          await refreshDiagnostics()
          return
        }
        if (attempt < 5) await new Promise(function (resolve) { setTimeout(resolve, 500) })
      }
      state.diagnostics.error = "未能唤醒后台服务。请重新打开插件页，或重启 Magpie 后重试。"
      state.performance.stale = state.performance.available
    } finally {
      clearTimeout(timer)
      health.waking = false
      if (health.status === "checking") health.status = "offline"
      renderPageServiceHealth()
      renderDiagnostics()
    }
  }

  function applyTheme(theme) {
    if (!theme || typeof theme !== "object") return
    var root = document.documentElement
    root.dataset.theme = theme.dark ? "dark" : "light"
    root.style.colorScheme = theme.dark ? "dark" : "light"
    if (theme.lang) root.lang = theme.lang
    if (isObj(theme.tokens)) {
      Object.keys(theme.tokens).forEach(function (key) {
        root.style.setProperty("--magpie-" + key, theme.tokens[key])
      })
    }
  }

  function showBanner(text, tone) {
    var banner = $("statusBanner")
    if (!text) {
      banner.hidden = true
      banner.textContent = ""
      banner.removeAttribute("data-tone")
      return
    }
    banner.hidden = false
    banner.textContent = text
    if (tone) banner.dataset.tone = tone
    else banner.removeAttribute("data-tone")
  }

  function setFooterStatus(text, tone) {
    var el = $("footerStatus")
    if (el.textContent !== text) el.textContent = text
    if (tone) el.dataset.tone = tone
    else el.removeAttribute("data-tone")
  }

  function announceStatus(text) {
    var el = $("modeAnnouncer")
    if (!el || !text) return
    el.textContent = ""
    el.textContent = text
  }

  function formatTokenCount(n) {
    return Number.isSafeInteger(n) ? n.toLocaleString("en-US") : String(n)
  }

  function isScopeAlreadySafeReset(doc, scope) {
    return configSignature(resetScopeDraft(doc, scope)) === configSignature(doc)
  }

  function normalizeDocument(raw) {
    var src = isObj(raw) ? raw : {}
    var base = mergePolicy(src, null)
    var providers = {}
    if (isObj(src.providers)) {
      Object.keys(src.providers).forEach(function (key) {
        if (isObj(src.providers[key])) {
          providers[key] = clone(src.providers[key])
        }
      })
    }
    return Object.assign({}, base, {
      providers: providers,
      aliases: isObj(src.aliases) ? clone(src.aliases) : {},
    })
  }

  function getActivePolicy() {
    if (state.scope === GLOBAL_SCOPE) {
      return mergePolicy(state.doc, null)
    }
    return mergePolicy(state.doc, state.doc.providers[state.scope] || null)
  }

  function renderPageView() {
    var isSettings = state.view === "settingsPanel"
    document.querySelector(".app-shell").dataset.view = state.view
    ;["dashboardPanel", "performancePanel", "settingsPanel", "diagnosticsPanel"].forEach(function (id) {
      $(id).hidden = state.view !== id
    })
    document.querySelectorAll('.page-nav a').forEach(function (link) {
      if (link.hash === "#" + state.view) link.setAttribute("aria-current", "page")
      else link.removeAttribute("aria-current")
    })
    document.querySelectorAll('[data-settings-only]').forEach(function (element) { element.hidden = !isSettings })
    var knownCount = state.providers.length + Object.keys(state.doc.providers).filter(function (id) {
      return !state.providers.some(function (item) { return item.id === id })
    }).length
    if ($("offlinePreviewBanner")) {
      $("offlinePreviewBanner").hidden = !isSettings || !isOfflinePreview()
    }
    if ($("providerSearchField")) {
      $("providerSearchField").hidden = !isSettings || (knownCount <= 5 && !$("providerSearch").value.trim())
    }
    if ($("scopeQuickGuide")) {
      $("scopeQuickGuide").hidden = !isSettings || state.scope !== GLOBAL_SCOPE || Boolean(state.doc.enabled) || !$("scopeQuickChips").childElementCount
    }
    if ($("providerLoadError")) {
      $("providerLoadError").hidden = !isSettings || !state.providersLoadFailed
    }
    $("providerCopyPanel").hidden = !isSettings || state.scope === GLOBAL_SCOPE
    if ($("jumpToProviderCopyBtn")) {
      $("jumpToProviderCopyBtn").hidden = !isSettings || state.scope === GLOBAL_SCOPE
    }
    $("settingsDirtyMark").hidden = !state.dirty
    $("reloadButton").hidden = !isSettings
    $("pageFooter").hidden = !isSettings && !state.dirty && !state.validationError && !state.undoStack.length
    $("resetScopeButton").hidden = !isSettings || isScopeAlreadySafeReset(state.doc, state.scope)
    $("resetScopeButton").textContent = state.scope === GLOBAL_SCOPE ? "重置全局并关闭" : "重置本渠道并关闭"
    $("discardEditsButton").hidden = !state.dirty
    $("discardEditsButton").textContent = state.changedScopes.length > 1
      ? "放弃全部 " + state.changedScopes.length + " 项草稿"
      : "放弃未保存草稿"
    renderUndoButton()
    $("configuredProvidersPanel").hidden = !isSettings || !Object.keys(state.doc.providers).length
    $("draftChanges").hidden = !isSettings || !state.changedScopes.length
    $("editSettingsLink").hidden = isSettings
    $("removeProviderBtn").hidden = !isSettings || state.scope === GLOBAL_SCOPE || !Object.prototype.hasOwnProperty.call(state.doc.providers, state.scope)
    var hasOverride = Object.prototype.hasOwnProperty.call(state.doc.providers, state.scope)
    var unsaved = state.changedScopes.includes(state.scope) ? " · 待保存" : ""
    var activePolicy = getActivePolicy()
    var modeShortLabel = (activePolicy.mode || "fold") === "client-compact" ? "原生压缩" : "历史折叠"
    var globalModeLabel = (state.doc.mode || "fold") === "client-compact" ? "原生压缩" : "历史折叠"
    $("settingsPanel").dataset.scopeKind = state.scope === GLOBAL_SCOPE ? "global" : "provider"
    $("overrideBadge").textContent = state.scope === GLOBAL_SCOPE ? "全局默认" : hasOverride ? "独立覆盖" : "继承全局"
    if ($("providerSelectLabel")) $("providerSelectLabel").textContent = isSettings ? "编辑范围" : "统计范围"
    $("scopeMeta").textContent = isSettings
      ? state.scope === GLOBAL_SCOPE
        ? "全局默认 · " + globalModeLabel + (state.doc.enabled ? "已开" : "已关") + unsaved
        : (hasOverride ? "独立设置" : "继承全局") + " · " + modeShortLabel + (activePolicy.enabled ? "已开" : "已关") + unsaved
      : state.scope === GLOBAL_SCOPE ? "统计所有渠道的最近请求" : "当前查看：" + state.scope
    $("optEnabledTitle").textContent = state.scope === GLOBAL_SCOPE ? "启用全局默认防超限策略" : "启用本渠道防超限策略"
    $("optEnabledDesc").textContent = state.scope === GLOBAL_SCOPE
      ? "将对所有未单独配置的渠道生效；如仅个别渠道受限，请先在上方切换至该渠道后再开启。"
      : (activePolicy.mode || "fold") === "client-compact"
        ? "发往上游的请求 100% 原样不变；达轮数、步数或上下文阈值时引导客户端主动本地压缩。"
        : "临近渠道上限时自动将早期对话打包成只读档案，最近对话保持原样。"
    $("providerHint").textContent = state.scope === GLOBAL_SCOPE
      ? (knownCount === 0
          ? "选择渠道 → 开启策略 → 保存。全局设置影响所有继承渠道；当前未检测到独立渠道，可直接配置全局默认或在 Magpie 添加渠道后按渠道覆盖。"
          : "选择渠道 → 开启策略 → 保存。全局设置影响所有继承渠道，建议保持关闭仅配置受限渠道。")
      : "仅编辑当前渠道的草稿；保存后生效，其他渠道沿用各自设置。"
  }

  var VIEW_HEADING_IDS = {
    dashboardPanel: "dashboardHeading",
    performancePanel: "performanceHeading",
    settingsPanel: "settingsHeading",
    diagnosticsPanel: "diagnosticsHeading",
  }

  function navigateToView(hash, moveFocus) {
    history.pushState(null, "", hash)
    state.view = resolvePageView(hash)
    if (state.view !== "settingsPanel") state.revealValidation = false
    else if (state.validationError) state.revealValidation = true
    renderPageView()
    if (state.view === "settingsPanel") renderValidation()
    $("pageBody").scrollTop = 0
    if (moveFocus) {
      var heading = $(VIEW_HEADING_IDS[state.view])
      if (heading) heading.focus({ preventScroll: true })
    }
  }

  function navigatePage() {
    state.view = resolvePageView(location.hash)
    if (state.view !== "settingsPanel") state.revealValidation = false
    else if (state.validationError) state.revealValidation = true
    renderPageView()
    if (state.view === "settingsPanel") renderValidation()
    $("pageBody").scrollTop = 0
  }

  function renderPerformanceView() {
    var showErrors = state.performanceChart === "errors"
    $("performanceLatencyView").hidden = showErrors
    $("performanceErrorsView").hidden = !showErrors
    $("showLatencyChart").setAttribute("aria-pressed", String(!showErrors))
    $("showErrorsChart").setAttribute("aria-pressed", String(showErrors))
  }

  var lastProviderSelectKey = ""

  function computeProviderSelectKey() {
    var providerKeys = Object.keys(state.doc.providers).sort()
    var configuredSig = providerKeys.map(function (id) {
      var ov = state.doc.providers[id]
      return id + ":" + (ov && ov.enabled ? "1" : "0")
    }).join(",")
    var knownSig = state.providers.map(function (item) { return item.id + ":" + item.name }).join(",")
    return state.view + "|" + state.scope + "|" + $("providerSearch").value + "|" + (state.doc.enabled ? "1" : "0") + "|" + (state.saving || state.loading ? "1" : "0") + "|" + configuredSig + "|" + knownSig + "|" + getChangedScopes(state.doc, state.savedDoc).join(",")
  }

  function renderProviderSelect(force) {
    var nextKey = computeProviderSelectKey()
    if (!force && nextKey === lastProviderSelectKey) return
    lastProviderSelectKey = nextKey
    var select = $("providerSelect")
    var known = new Map()
    state.providers.forEach(function (item) {
      known.set(item.id, item)
    })
    Object.keys(state.doc.providers).forEach(function (id) {
      if (!known.has(id)) {
        known.set(id, { id: id, name: id, off: false })
      }
    })
    Object.keys(state.savedDoc.providers || {}).concat(state.scope === GLOBAL_SCOPE ? [] : [state.scope]).forEach(function (id) {
      if (!known.has(id)) known.set(id, { id: id, name: id, off: false })
    })
    var changedScopes = getChangedScopes(state.doc, state.savedDoc)

    select.innerHTML = ""
    var globalOpt = document.createElement("option")
    globalOpt.value = GLOBAL_SCOPE
    globalOpt.textContent = state.view === "settingsPanel"
      ? ("全局默认（" + (state.doc.enabled ? "已开启" : "已关闭") + "）" + (changedScopes.includes(GLOBAL_SCOPE) ? " · 待保存" : ""))
      : "全部渠道（聚合统计）"
    select.appendChild(globalOpt)
    var query = $("providerSearch").value.trim().toLocaleLowerCase()
    var groups = ["独立配置", "继承全局"].map(function (label) {
      var group = document.createElement("optgroup")
      group.label = label
      return group
    })
    var matches = 0

    Array.from(known.values())
      .sort(function (a, b) {
        var aCfg = Object.prototype.hasOwnProperty.call(state.doc.providers, a.id) ? 0 : 1
        var bCfg = Object.prototype.hasOwnProperty.call(state.doc.providers, b.id) ? 0 : 1
        if (aCfg !== bCfg) return aCfg - bCfg
        return a.id.localeCompare(b.id)
      })
      .forEach(function (item) {
        var match = !query || (item.id + " " + item.name).toLocaleLowerCase().includes(query)
        if (match) matches++
        if (!match && item.id !== state.scope) return
        var opt = document.createElement("option")
        opt.value = item.id
        opt.dataset.matched = match ? "true" : "false"
        var hasOv = Object.prototype.hasOwnProperty.call(state.doc.providers, item.id)
        var ov = hasOv ? state.doc.providers[item.id] : null
        var enabled = mergePolicy(state.doc, ov).enabled
        var tag = (hasOv ? " · 独立" : " · 继承") + (enabled ? "已启用" : "已关闭")
        var label = item.name && item.name !== item.id ? item.id + "（" + item.name + "）" : item.id
        opt.textContent = label + tag + (changedScopes.includes(item.id) ? " · 待保存" : "") + (!match ? " · 当前选择" : "")
        groups[hasOv ? 0 : 1].appendChild(opt)
      })

    groups.forEach(function (group) {
      if (group.children.length > 0) select.appendChild(group)
    })

    select.value = state.scope
    $("providerSearchStatus").textContent = query ? (matches ? "匹配 " + matches + " 个渠道；按回车直接切换首项" : "无匹配渠道；可清除筛选，当前选择不变") : ""
    if ($("providerSearchField")) {
      $("providerSearchField").hidden = state.view !== "settingsPanel" || (known.size <= 5 && !query)
    }
    renderScopeQuickGuide(known)
    renderConfiguredChips(known)
    renderProviderCopyTargets(known)
  }

  function renderScopeQuickGuide(known) {
    var wrap = $("scopeQuickChips")
    var guide = $("scopeQuickGuide")
    if (!wrap || !guide) return
    wrap.textContent = ""
    var sorted = Array.from(known.values()).sort(function (a, b) {
      var aCfg = Object.prototype.hasOwnProperty.call(state.doc.providers, a.id) ? 0 : 1
      var bCfg = Object.prototype.hasOwnProperty.call(state.doc.providers, b.id) ? 0 : 1
      if (aCfg !== bCfg) return aCfg - bCfg
      return a.id.localeCompare(b.id)
    })
    sorted.slice(0, 6).forEach(function (item) {
      var ov = state.doc.providers[item.id]
      var isOn = Boolean(mergePolicy(state.doc, ov).enabled)
      var btn = document.createElement("button")
      btn.type = "button"
      btn.className = "chip"
      btn.disabled = state.saving || state.loading
      var dot = document.createElement("span")
      dot.className = "chip-dot"
      dot.setAttribute("aria-hidden", "true")
      dot.dataset.on = isOn ? "true" : "false"
      var label = document.createElement("span")
      label.textContent = item.name && item.name !== item.id ? item.id + " · " + item.name : item.id
      btn.appendChild(dot)
      btn.appendChild(label)
      btn.addEventListener("click", function () {
        if (state.scope !== item.id) state.copyTargets = []
        state.scope = item.id
        state.notice = null
        renderAll()
        announceStatus("已切换至渠道 " + scopeLabel(item.id))
      })
      wrap.appendChild(btn)
    })
    guide.hidden = state.view !== "settingsPanel" || state.scope !== GLOBAL_SCOPE || Boolean(state.doc.enabled) || sorted.length === 0
  }

  function renderProviderCopyTargets(known) {
    var list = $("providerCopyList")
    list.textContent = ""
    var ids = Array.from(known.keys()).filter(function (id) { return id !== state.scope }).sort()
    var allowed = new Set(ids)
    state.copyTargets = state.copyTargets.filter(function (id) { return allowed.has(id) })
    ids.forEach(function (id) {
      var label = document.createElement("label")
      label.className = "provider-copy-option"
      var input = document.createElement("input")
      input.type = "checkbox"
      input.value = id
      input.checked = state.copyTargets.includes(id)
      input.disabled = state.saving || state.loading || !state.configLoaded || state.scope === GLOBAL_SCOPE
      var item = known.get(id)
      var text = document.createElement("span")
      var displayName = item && item.name && item.name !== id ? id + "（" + item.name + "）" : id
      text.textContent = displayName
      label.dataset.search = (id + " " + (item && item.name || "")).toLocaleLowerCase()
      label.appendChild(input)
      label.appendChild(text)
      list.appendChild(label)
    })
    filterProviderCopyTargets()
  }

  function filterProviderCopyTargets() {
    var query = $("providerCopySearch").value.trim().toLocaleLowerCase()
    $("providerCopyList").querySelectorAll(".provider-copy-option").forEach(function (item) {
      item.hidden = Boolean(query) && !item.dataset.search.includes(query)
    })
    var hasTargets = Boolean($("providerCopyList").querySelector(".provider-copy-option"))
    var hasVisible = Boolean($("providerCopyList").querySelector(".provider-copy-option:not([hidden])"))
    $("providerCopyList").hidden = !hasVisible
    $("providerCopyNoResults").hidden = hasVisible
    $("providerCopyNoResults").textContent = hasTargets
      ? "没有匹配的渠道；已勾选的隐藏渠道仍会保留在选择中。"
      : "没有其他渠道可供复制。"
    updateProviderCopyControls()
  }

  function updateProviderCopyControls() {
    var checkboxes = Array.from($("providerCopyList").querySelectorAll('input[type="checkbox"]'))
    var selected = checkboxes.filter(function (input) { return input.checked }).length
    var visibleCheckboxes = checkboxes.filter(function (input) { return !input.closest(".provider-copy-option").hidden })
    var selectedVisible = visibleCheckboxes.filter(function (input) { return input.checked }).length
    var selectedHidden = selected - selectedVisible
    var enabled = state.configLoaded && !state.validationError && !state.recovery && state.scope !== GLOBAL_SCOPE && !state.saving && !state.loading && checkboxes.length > 0
    checkboxes.forEach(function (input) { input.disabled = !enabled })
    $("providerCopyCount").textContent = "已选 " + selected + " / " + checkboxes.length + " 个渠道"
      + (selectedHidden ? "（含 " + selectedHidden + " 个筛选外选择）" : "")
    $("providerCopySelectAll").disabled = !enabled || visibleCheckboxes.length === 0 || selectedVisible === visibleCheckboxes.length
    $("providerCopyClear").disabled = !enabled || selected === 0
    $("copyProviderSettingsButton").disabled = !enabled || selected === 0
    $("providerCopySourceNote").textContent = state.scope === GLOBAL_SCOPE
      ? "请先选择一个渠道作为来源；全局默认策略不可直接复制。"
      : "来源：" + ((state.providers.find(function (provider) { return provider.id === state.scope }) || {}).name || state.scope) + "。复制只覆盖所选渠道的当前草稿，保存后才写入 Magpie。"
  }

  function renderConfiguredChips(known) {
    var wrap = $("configuredChips")
    wrap.innerHTML = ""
    var ids = Object.keys(state.doc.providers)
    if (ids.length === 0) return

    ids.forEach(function (id) {
      var info = known.get(id)
      var ov = state.doc.providers[id]
      var mergedOv = mergePolicy(state.doc, ov)
      var isOn = Boolean(mergedOv.enabled)
      var btn = document.createElement("button")
      btn.type = "button"
      btn.disabled = state.saving || state.loading
      btn.className = "chip"
      btn.dataset.active = state.scope === id ? "true" : "false"
      btn.setAttribute("aria-pressed", String(state.scope === id))
      var dot = document.createElement("span")
      dot.className = "chip-dot"
      dot.setAttribute("aria-hidden", "true")
      dot.dataset.on = isOn ? "true" : "false"
      var text = document.createElement("span")
      text.textContent = info && info.name && info.name !== id ? id + " · " + info.name : id
      if (getChangedScopes(state.doc, state.savedDoc).includes(id)) text.textContent += " · 待保存"
      var srStatus = document.createElement("span")
      srStatus.className = "visually-hidden"
      srStatus.textContent = isOn ? "（已启用）" : "（已关闭）"
      btn.appendChild(dot)
      btn.appendChild(text)
      btn.appendChild(srStatus)
      btn.addEventListener("click", function () {
        if (state.scope !== id) state.copyTargets = []
        state.scope = id
        state.notice = null
        renderAll()
      })
      wrap.appendChild(btn)
    })
  }

  function renderPresetAndAdvancedState(policy) {
    var wm = policy.watermarks
    var mode = (policy.mode || "fold") === "client-compact" ? "client-compact" : "fold"
    var isCc = mode === "client-compact"
    var matched = matchPresetKey(wm, mode)
    document.querySelectorAll(".preset-btn[data-preset]").forEach(function (btn) {
      btn.dataset.active = matched && btn.dataset.preset === matched ? "true" : "false"
      btn.setAttribute("aria-pressed", String(Boolean(matched && btn.dataset.preset === matched)))
    })
    var customized = isAdvancedWatermarksCustomized(wm, mode) || (isCc && isClientCompactAdvancedCustomized(policy.clientCompact))
    $("wmCustomBadge").textContent = customized ? "已自定义" : "使用推荐值"
    $("wmCustomBadge").dataset.state = customized ? "custom" : "default"
  }

  function renderAdvancedSubBadges(policy) {
    var isCc = (policy.mode || "fold") === "client-compact"
    var skChanged = !isCc && Boolean(diffSection(DEFAULTS.sessionKey, policy.sessionKey))
    var compChanged = !isCc && Boolean(diffSection(DEFAULTS.compaction, policy.compaction))
    var compatChanged = isCc
      ? ((policy.anthropic && policy.anthropic.turnCountMode || "logical") !== DEFAULTS.anthropic.turnCountMode)
      : (Boolean(diffSection(DEFAULTS.responses, policy.responses)) || Boolean(diffSection(DEFAULTS.anthropic, policy.anthropic)))
    var filtersChanged = (policy.agents || []).length > 0 || (policy.models || []).length > 0
    if ($("subBadgeSessionKey")) $("subBadgeSessionKey").hidden = !skChanged
    if ($("subBadgeCompaction")) $("subBadgeCompaction").hidden = !compChanged
    if ($("subBadgeCompat")) $("subBadgeCompat").hidden = !compatChanged
    if ($("subBadgeFilters")) $("subBadgeFilters").hidden = !filtersChanged
    return skChanged || compChanged || compatChanged || filtersChanged
  }

  function isAdvancedOptionsCustomized(policy) {
    var isCc = (policy.mode || "fold") === "client-compact"
    if ((policy.agents || []).length > 0 || (policy.models || []).length > 0) return true
    if ((policy.anthropic && policy.anthropic.turnCountMode || "logical") !== DEFAULTS.anthropic.turnCountMode) return true
    if (isCc) return false
    var sections = ["sessionKey", "compaction", "responses", "anthropic"]
    for (var i = 0; i < sections.length; i++) {
      var key = sections[i]
      if (diffSection(DEFAULTS[key], policy[key])) return true
    }
    return false
  }

  function setFieldStatusBadges(containerId, isOverridden, isDirty) {
    var host = $(containerId)
    if (!host) return
    host.textContent = ""
    if (isOverridden) {
      var ov = document.createElement("span")
      ov.className = "field-status-badge"
      ov.dataset.kind = "override"
      ov.textContent = "已覆盖"
      host.appendChild(ov)
    }
    if (isDirty) {
      var dt = document.createElement("span")
      dt.className = "field-status-badge"
      dt.dataset.kind = "dirty"
      dt.textContent = "已改"
      host.appendChild(dt)
    }
  }

  function renderScopeFieldBadges(policy) {
    var isProvider = state.scope !== GLOBAL_SCOPE
    var globalBase = mergePolicy(state.doc, null)
    var savedPolicy = state.scope === GLOBAL_SCOPE
      ? mergePolicy(state.savedDoc, null)
      : mergePolicy(state.savedDoc, (state.savedDoc && state.savedDoc.providers && state.savedDoc.providers[state.scope]) || null)
    var curCc = policy.clientCompact || DEFAULTS.clientCompact
    var baseCc = globalBase.clientCompact || DEFAULTS.clientCompact
    var savedCc = savedPolicy.clientCompact || DEFAULTS.clientCompact

    setFieldStatusBadges("badgeEnabled", isProvider && Boolean(policy.enabled) !== Boolean(globalBase.enabled), Boolean(policy.enabled) !== Boolean(savedPolicy.enabled))
    setFieldStatusBadges("badgeMode", isProvider && (policy.mode || "fold") !== (globalBase.mode || "fold"), (policy.mode || "fold") !== (savedPolicy.mode || "fold"))
    setFieldStatusBadges("badgeMaxTurns", isProvider && policy.watermarks.maxTurns !== globalBase.watermarks.maxTurns, policy.watermarks.maxTurns !== savedPolicy.watermarks.maxTurns)
    setFieldStatusBadges("badgeMaxSteps", isProvider && policy.watermarks.maxSteps !== globalBase.watermarks.maxSteps, policy.watermarks.maxSteps !== savedPolicy.watermarks.maxSteps)
    setFieldStatusBadges("badgeTokenTrigger", isProvider && curCc.triggerInputTokens !== baseCc.triggerInputTokens, curCc.triggerInputTokens !== savedCc.triggerInputTokens)
    setFieldStatusBadges(
      "badgeProtocols",
      isProvider && (Boolean(policy.log) !== Boolean(globalBase.log) || !sameStringArray(policy.protocols, globalBase.protocols)),
      Boolean(policy.log) !== Boolean(savedPolicy.log) || !sameStringArray(policy.protocols, savedPolicy.protocols),
    )
  }

  function renderTokenPresetState(cc) {
    var activeVal = Number.isSafeInteger(cc && cc.triggerInputTokens) ? cc.triggerInputTokens : 0
    document.querySelectorAll(".token-preset-btn[data-token-preset]").forEach(function (btn) {
      var matches = activeVal > 0 && Number(btn.dataset.tokenPreset) === activeVal
      btn.setAttribute("aria-pressed", String(matches))
    })
  }

  function renderPolicySummaries(policy) {
    var mode = (policy.mode || "fold") === "client-compact" ? "client-compact" : "fold"
    var isClientCompact = mode === "client-compact"
    var cc = policy.clientCompact || DEFAULTS.clientCompact
    var settingsPanel = $("settingsPanel")
    if (settingsPanel) settingsPanel.dataset.policyEnabled = String(Boolean(policy.enabled))
    if ($("optEnabledStatePill")) {
      $("optEnabledStatePill").dataset.on = String(Boolean(policy.enabled))
      $("optEnabledStatePill").textContent = policy.enabled ? "已开启" : "未开启"
    }
    if ($("preconfigNote")) $("preconfigNote").hidden = Boolean(policy.enabled)
    if ($("wmAdvancedPanel")) $("wmAdvancedPanel").dataset.mode = mode
    document.querySelectorAll("[data-mode-only]").forEach(function (el) {
      el.hidden = el.dataset.modeOnly !== mode
    })
    renderTokenPresetState(cc)
    renderScopeFieldBadges(policy)
    if ($("clientCompactSettingsSummary")) {
      var tokenTriggerText = cc.triggerInputTokens >= 1000 ? " · 满 " + formatTokenCount(cc.triggerInputTokens) + " tokens 触发" : ""
      $("clientCompactSettingsSummary").textContent =
        "高级压缩参数 · 目标 " + formatTokenCount(cc.targetTokens) + " tokens" + tokenTriggerText + " · 每 " + cc.retryEverySteps + " 步补触发"
    }
    var modelTargets = isObj(cc.modelTargetTokens) ? cc.modelTargetTokens : {}
    var modelTargetKeys = Object.keys(modelTargets)
    if ($("ccModelTargetsBar")) {
      $("ccModelTargetsBar").hidden = modelTargetKeys.length === 0
      if (modelTargetKeys.length > 0) {
        $("ccModelTargetsSummary").textContent =
          "当前包含 " + modelTargetKeys.length + " 项按模型前缀覆盖的目标用量（" + modelTargetKeys.slice(0, 4).join("、") + (modelTargetKeys.length > 4 ? " 等" : "") + "）。"
      }
    }
    if ($("wmAdvancedSummaryTitle")) {
      $("wmAdvancedSummaryTitle").textContent = isClientCompact ? "触发与压缩微调" : "触发时机与折叠参数"
    }
    if ($("wmTurnsSubTitle")) {
      $("wmTurnsSubTitle").textContent = isClientCompact ? "轮次触发细节" : "轮次折叠细节"
    }
    if ($("wmStepsSubTitle")) {
      $("wmStepsSubTitle").textContent = isClientCompact ? "步数触发细节" : "步数折叠细节"
    }
    if ($("wmAlgoSubTitle")) {
      $("wmAlgoSubTitle").textContent = isClientCompact ? "步数计数算法" : "步数算法与档案容量"
    }
    if ($("wmTriggerTurnsLabel")) {
      $("wmTriggerTurnsLabel").textContent = isClientCompact ? "第几轮触发客户端压缩" : "第几轮开始打包"
    }
    if ($("wmTriggerStepsLabel")) {
      $("wmTriggerStepsLabel").textContent = isClientCompact ? "第几步触发客户端压缩" : "第几步开始打包"
    }
    if ($("advancedOptionsSummary")) {
      $("advancedOptionsSummary").textContent = isClientCompact
        ? "高级选项：Anthropic 轮次计数与客户端/模型过滤"
        : "高级选项：会话标识、压缩检测、协议兼容与模型过滤"
    }
    var advCustomized = renderAdvancedSubBadges(policy)
    if ($("advancedCustomBadge")) {
      $("advancedCustomBadge").hidden = !advCustomized
    }
    $("protocolsSummary").textContent = "诊断日志与适用协议 · 日志" + (policy.log ? "已开" : "已关") + " · " + policy.protocols.length + " 种协议"
    var mediaLabel = ({ "omit-inline": "省略内联字节（推荐）", omit: "纯文本占位", keep: "完整保留" }[policy.archive.media] || "待选择")
    var mediaShort = ({ "omit-inline": "省略旧图", omit: "纯文本占位", keep: "保留原图" }[policy.archive.media] || "待选择")
    $("archiveSettingsSummary").textContent = "历史图片与附件 · " + mediaLabel
    var promptPreset = (policy.archive && policy.archive.promptPreset) || "zh-default"
    var promptPresetLabel = ARCHIVE_PROMPT_PRESET_LABELS[promptPreset] || promptPreset
    var promptCustomized = isArchivePromptsCustomized(policy.archive)
    var language = promptPreset === "bilingual" ? "bilingual" : promptPreset.indexOf("en-") === 0 ? "en" : "zh"
    $("promptPresetLanguage").value = language
    $("promptPresetLength").value = promptPreset.endsWith("-concise") ? "concise" : "standard"
    $("promptPresetLength").disabled = state.saving || state.loading || language === "bilingual"
    $("promptPresetLanguage").disabled = state.saving || state.loading
    if ($("promptLengthDisabledHint")) {
      $("promptLengthDisabledHint").hidden = language !== "bilingual"
    }
    $("promptSettingsSummary").textContent = "折叠提示词 · " + promptPresetLabel
    $("promptCustomBadge").hidden = !promptCustomized
    $("resetPromptPresetBtn").disabled = !promptCustomized
    var rotateLabel = ({ "on-epoch-or-compact": "折叠或压缩时切换（推荐）", "always-scoped": "按对话开头区分", "on-epoch": "仅折叠时切换", never: "不切换" }[policy.sessionKey.rotate] || "待选择")
    var rotateShort = ({ "on-epoch-or-compact": "折叠或压缩时切换", "always-scoped": "按对话开头区分", "on-epoch": "仅折叠时切换", never: "不切换会话" }[policy.sessionKey.rotate] || "待选择")
    $("sessionSettingsSummary").textContent = "会话切换 · " + rotateLabel
    if ($("archiveBehaviorSummary")) {
      $("archiveBehaviorSummary").textContent = "归档与会话行为 · " + mediaShort + " · " + promptPresetLabel + " · " + rotateShort
    }
  }

  function renderWatermarkPreview(policy) {
    var wm = policy.watermarks
    var isClientCompact = (policy.mode || "fold") === "client-compact"
    var cc = policy.clientCompact || DEFAULTS.clientCompact
    var tokenHint = isClientCompact && cc.triggerInputTokens >= 1000 ? " · 满 " + formatTokenCount(cc.triggerInputTokens) + " tokens" : ""
    $("watermarkPreview").dataset.mode = isClientCompact ? "client-compact" : "fold"
    $("watermarkSummary").textContent = (isClientCompact ? "压缩效果预览" : "触发效果预览") + " · 第 " + wm.triggerTurns + " 轮 / 第 " + wm.triggerSteps + " 步" + tokenHint
    renderPresetAndAdvancedState(policy)

    if ($("legendChunkLabel")) {
      $("legendChunkLabel").textContent = isClientCompact ? "触发前 100% 原样透传" : "自动打包的旧历史"
    }
    if ($("legendKeepLabel")) {
      $("legendKeepLabel").textContent = isClientCompact ? "触发客户端压缩刻度" : "原样保留的最新对话"
    }

    var isModelTurns = wm.stepCountMode !== "tool-calls"
    var advTitle = isClientCompact ? "触发与压缩微调" : "触发时机与折叠参数"
    var stepHelp = $("stepModeHint")
    stepHelp.dataset.baseHelp = stepHelp.dataset.baseHelp || stepHelp.textContent
    stepHelp.textContent = isModelTurns
      ? "按 AI 输出段计数：并行工具合算 1 步，文字回复和归档确认也各算 1 步。"
      : "按工具调用数计数：每次工具调用各算 1 次，普通文字回复不计入。"
    $("wmMaxStepsHelp").textContent = isModelTurns
      ? "范围：2–10,000 步。默认按 AI 输出段计数：并行工具合算 1 步，文字回复也计 1 步。"
      : "范围：2–10,000 次。此模式按工具调用数计：每次工具调用各算 1 次，文字回复不计。"
    $("wmMaxTurnsHelp").textContent = "范围：2–1,000 轮。" + (state.automaticWatermarks.turns ? "按渠道报错填上限；修改后自动推算安全触发时机。" : "已手动微调，修改上限将保留原触发时机；可在「" + advTitle + "」中恢复推荐值。")
    if (!state.automaticWatermarks.steps) $("wmMaxStepsHelp").textContent += " 已手动微调，修改上限保留原触发时机。"
    var countToolResults = policy.anthropic.turnCountMode === "user-messages"
    $("turnConceptTitle").textContent = countToolResults ? "Anthropic 计入工具回传" : "你发 1 条消息"
    $("turnConceptDescription").textContent = countToolResults
      ? "当前 Anthropic 设置也计入工具回传的 user 消息；其他协议仍按真实用户输入计轮。"
      : "你在客户端每发送 1 次提问或指令，就增加 1 轮；工具回传不增加用户对话轮数。"
    $("stepConceptTitle").textContent = isModelTurns ? "AI 输出 1 段" : "调用 1 次工具"
    $("stepConceptDescription").textContent = isModelTurns
      ? "AI 一次输出算 1 步；同一输出并行调用多个工具合算 1 步，文字回复和归档确认也各算 1 步。"
      : "每个工具调用各算 1 次；并行调用多个工具分别计数，普通文字回复和归档确认不计入。"
    $("stepConceptError").textContent = isModelTurns
      ? "常见报错：模型已回复 105 轮（部分渠道把步数也叫“模型回复轮”）。"
      : "适合按工具调用次数限制的渠道；不等同于模型回复段数。"
    $("stepConceptResult").textContent = (countToolResults ? "Anthropic：提问及三次工具回传共 4 条 user 消息 · " : "= 1 轮对话 · ")
      + (isModelTurns ? "4 步执行" : "3 次工具调用（总结不计）")

    var turnsValid = isClientCompact
      ? (
        Number.isSafeInteger(wm.maxTurns) && wm.maxTurns >= 2 && wm.maxTurns <= 1000 &&
        Number.isSafeInteger(wm.triggerTurns) && wm.triggerTurns >= 2 &&
        wm.triggerTurns <= wm.maxTurns
      )
      : (
        Number.isSafeInteger(wm.maxTurns) && wm.maxTurns >= 2 && wm.maxTurns <= 1000 &&
        Number.isSafeInteger(wm.triggerTurns) && wm.triggerTurns >= 2 &&
        Number.isSafeInteger(wm.chunkTurns) && wm.chunkTurns >= 1 &&
        Number.isSafeInteger(wm.keepRecentTurns) && wm.keepRecentTurns >= 1 &&
        wm.triggerTurns <= wm.maxTurns &&
        wm.keepRecentTurns < wm.triggerTurns &&
        wm.chunkTurns <= wm.triggerTurns - wm.keepRecentTurns
      )

    if (turnsValid) {
      var tChunkPct, tKeepPct, tBufPct
      if (isClientCompact) {
        tChunkPct = Math.min(100, ((wm.triggerTurns - 1) / wm.maxTurns) * 100)
        tKeepPct = 0
        tBufPct = Math.max(0, 100 - tChunkPct)
      } else {
        var keptAfterFirstFold = wm.triggerTurns - wm.chunkTurns
        tChunkPct = Math.min(100, (wm.chunkTurns / wm.maxTurns) * 100)
        tKeepPct = Math.min(100 - tChunkPct, (keptAfterFirstFold / wm.maxTurns) * 100)
        tBufPct = Math.max(0, Math.min(100 - tChunkPct - tKeepPct, ((wm.maxTurns - wm.triggerTurns) / wm.maxTurns) * 100))
      }
      $("turnBarChunk").style.width = tChunkPct.toFixed(1) + "%"
      $("turnBarKeep").style.width = tKeepPct.toFixed(1) + "%"
      $("turnBarBuffer").style.width = tBufPct.toFixed(1) + "%"
      if ($("turnTriggerMark")) {
        $("turnTriggerMark").hidden = !isClientCompact
        if (isClientCompact) {
          $("turnTriggerMark").style.left = Math.min(99, Math.max(1, tChunkPct)).toFixed(1) + "%"
        }
      }
      $("turnMeterText").textContent = isClientCompact
        ? ("前 " + (wm.triggerTurns - 1) + " 轮原样透传 · 第 " + wm.triggerTurns + " 轮触发压缩 · 上限 " + wm.maxTurns + " 轮")
        : ("发到第 " + wm.triggerTurns + " 轮自动打包 · 上限 " + wm.maxTurns + " 轮")
      if (isClientCompact) {
        $("previewTurnSummary").textContent =
          "· 按轮次：前 " + (wm.triggerTurns - 1) + " 轮原样透传；达到第 " + wm.triggerTurns +
          " 轮时，仅抬高返回给客户端的用量至 " + formatTokenCount(cc.targetTokens) + " tokens，诱发客户端原生本地压缩（发往上游的请求体 0 篡改）。"
      } else {
        var keptTurnsFold = wm.triggerTurns - wm.chunkTurns
        var visibleAfterFirstFold = 1 + keptTurnsFold
        var turnKeepDesc = keptTurnsFold === wm.keepRecentTurns
          ? ("保留最近 " + keptTurnsFold + " 轮原样对话")
          : ("保留最近 " + keptTurnsFold + " 轮原样对话（至少保留 " + wm.keepRecentTurns + " 轮）")
        $("previewTurnSummary").textContent =
          "· 按轮次：你发的前 " + (wm.triggerTurns - 1) + " 条消息原样发送；发到第 " + wm.triggerTurns +
          " 轮时，自动把最早的 " + wm.chunkTurns + " 轮打包成 1 条历史档案，" + turnKeepDesc +
          "（上游此时只算 " + visibleAfterFirstFold + " 轮）。"
      }
    } else {
      $("turnBarChunk").style.width = "0%"
      $("turnBarKeep").style.width = "0%"
      $("turnBarBuffer").style.width = "0%"
      if ($("turnTriggerMark")) $("turnTriggerMark").hidden = true
      $("turnMeterText").textContent = "等待填写有效的轮次上限"
      $("previewTurnSummary").textContent = "· 按轮次：请输入不小于 2 的有效轮次上限，系统会自动推算安全触发时机。"
    }

    var stepsValid = isClientCompact
      ? (
        Number.isSafeInteger(wm.maxSteps) && wm.maxSteps >= 2 && wm.maxSteps <= 10000 &&
        Number.isSafeInteger(wm.triggerSteps) && wm.triggerSteps >= 2 &&
        wm.triggerSteps <= wm.maxSteps
      )
      : (
        Number.isSafeInteger(wm.maxSteps) && wm.maxSteps >= 2 && wm.maxSteps <= 10000 &&
        Number.isSafeInteger(wm.triggerSteps) && wm.triggerSteps >= 2 &&
        Number.isSafeInteger(wm.chunkSteps) && wm.chunkSteps >= 1 &&
        Number.isSafeInteger(wm.keepRecentSteps) && wm.keepRecentSteps >= 0 &&
        wm.triggerSteps <= wm.maxSteps &&
        wm.keepRecentSteps < wm.triggerSteps &&
        wm.chunkSteps <= wm.triggerSteps - wm.keepRecentSteps
      )

    if (stepsValid) {
      var sChunkPct, sKeepPct, sBufPct
      if (isClientCompact) {
        sChunkPct = Math.min(100, ((wm.triggerSteps - 1) / wm.maxSteps) * 100)
        sKeepPct = 0
        sBufPct = Math.max(0, 100 - sChunkPct)
      } else {
        var keptStepsAfterFirstFold = wm.triggerSteps - wm.chunkSteps
        sChunkPct = Math.min(100, (wm.chunkSteps / wm.maxSteps) * 100)
        sKeepPct = Math.min(100 - sChunkPct, (keptStepsAfterFirstFold / wm.maxSteps) * 100)
        sBufPct = Math.max(0, Math.min(100 - sChunkPct - sKeepPct, ((wm.maxSteps - wm.triggerSteps) / wm.maxSteps) * 100))
      }
      $("stepBarChunk").style.width = sChunkPct.toFixed(1) + "%"
      $("stepBarKeep").style.width = sKeepPct.toFixed(1) + "%"
      $("stepBarBuffer").style.width = sBufPct.toFixed(1) + "%"
      if ($("stepTriggerMark")) {
        $("stepTriggerMark").hidden = !isClientCompact
        if (isClientCompact) {
          $("stepTriggerMark").style.left = Math.min(99, Math.max(1, sChunkPct)).toFixed(1) + "%"
        }
      }
      $("stepMeterText").textContent = isClientCompact
        ? (isModelTurns
          ? ("前 " + (wm.triggerSteps - 1) + " 步原样透传 · 第 " + wm.triggerSteps + " 步触发压缩 · 上限 " + wm.maxSteps + " 步")
          : ("前 " + (wm.triggerSteps - 1) + " 次原样透传 · 第 " + wm.triggerSteps + " 次触发压缩 · 上限 " + wm.maxSteps + " 次"))
        : (isModelTurns
          ? ("AI 执行满 " + wm.triggerSteps + " 步自动打包 · 上限 " + wm.maxSteps + " 步")
          : ("调用满 " + wm.triggerSteps + " 次工具自动打包 · 上限 " + wm.maxSteps + " 次"))
      if (isClientCompact) {
        $("previewStepSummary").textContent = isModelTurns
          ? ("· 按步数：AI 累计满 " + wm.triggerSteps + " 步时，诱发客户端主动压缩；压缩后历史缩回 1–2 轮自动重置。")
          : ("· 按步数（逐条工具模式）：累计调用满 " + wm.triggerSteps + " 次工具时，诱发客户端主动压缩。")
      } else {
        var keptStepsFold = wm.triggerSteps - wm.chunkSteps
        var stepKeepUnit = isModelTurns ? "步" : "次"
        var stepKeepDesc = keptStepsFold === wm.keepRecentSteps
          ? ("保留最近 " + keptStepsFold + " " + stepKeepUnit + "原样上下文")
          : ("保留最近 " + keptStepsFold + " " + stepKeepUnit + "原样上下文（至少保留 " + wm.keepRecentSteps + " " + stepKeepUnit + "）")
        $("previewStepSummary").textContent = isModelTurns
          ? ("· 按步数：AI 累计干满 " + wm.triggerSteps + " 步（调工具或回复）时，自动把最早约 " + wm.chunkSteps +
            " 步的执行记录无损打包，" + stepKeepDesc + "；单轮内触发打包不会多算你的轮次。")
          : ("· 按步数（逐条工具模式）：累计调用满 " + wm.triggerSteps + " 次工具时，自动把最早约 " + wm.chunkSteps +
            " 次记录无损打包，" + stepKeepDesc + "。")
      }
    } else {
      $("stepBarChunk").style.width = "0%"
      $("stepBarKeep").style.width = "0%"
      $("stepBarBuffer").style.width = "0%"
      if ($("stepTriggerMark")) $("stepTriggerMark").hidden = true
      $("stepMeterText").textContent = "等待填写有效的步数上限"
      $("previewStepSummary").textContent = "· 按步数：请输入 2 到 10,000 之间的有效上限，系统会自动推算安全触发时机。"
    }
    if ($("previewTokenSummary")) {
      var showTokenLine = isClientCompact && Number.isSafeInteger(cc.triggerInputTokens) && cc.triggerInputTokens >= 1000
      $("previewTokenSummary").hidden = !showTokenLine
      if (showTokenLine) {
        $("previewTokenSummary").textContent =
          "· 按上下文大小：上游真实输入达 " + formatTokenCount(cc.triggerInputTokens) +
          " tokens 时提前诱发本地压缩（压缩后自动冷却防循环）。"
      }
    }
    $("watermarkSummary").textContent = isClientCompact
      ? ("压缩效果预览 · " +
        (turnsValid ? "第 " + wm.triggerTurns + " 轮" : "轮次待完善") +
        " / " +
        (stepsValid ? (isModelTurns ? "第 " + wm.triggerSteps + " 步" : "第 " + wm.triggerSteps + " 次工具调用") : "步数待完善") +
        tokenHint)
      : ("触发效果预览 · " +
        (turnsValid ? "第 " + wm.triggerTurns + " 轮（留 " + wm.keepRecentTurns + " 轮）" : "轮次待完善") +
        " / " +
        (stepsValid
          ? (isModelTurns ? "第 " + wm.triggerSteps + " 步（留 " + wm.keepRecentSteps + " 步）" : "第 " + wm.triggerSteps + " 次工具调用（留 " + wm.keepRecentSteps + " 次）")
          : "步数待完善"))
  }

  function renderFormFromPolicy(policy) {
    if (Number.isSafeInteger(policy.watermarks.maxTurns) && policy.watermarks.maxTurns >= 2) {
      state.automaticWatermarks.turns = isAutomaticWatermarkGroup(policy.watermarks, "turns")
    }
    if (Number.isSafeInteger(policy.watermarks.maxSteps) && policy.watermarks.maxSteps >= 2) {
      state.automaticWatermarks.steps = isAutomaticWatermarkGroup(policy.watermarks, "steps")
    }

    $("optEnabled").checked = !!policy.enabled
    var modeValue = policy.mode === "client-compact" ? "client-compact" : "fold"
    document.querySelectorAll('input[name="rolloverMode"]').forEach(function (input) {
      input.checked = input.value === modeValue
    })
    var cc = policy.clientCompact || DEFAULTS.clientCompact
    var tokenTriggerEnabled = Number.isSafeInteger(cc.triggerInputTokens) && cc.triggerInputTokens > 0
    $("ccTargetTokens").value = cc.targetTokens
    $("ccEnableTokenTrigger").checked = tokenTriggerEnabled
    var tokenInput = $("ccTriggerInputTokens")
    tokenInput.disabled = !tokenTriggerEnabled
    if (tokenInput.closest(".client-compact-token-input")) {
      tokenInput.closest(".client-compact-token-input").dataset.disabled = String(!tokenTriggerEnabled)
    }
    if ($("tokenPresetLabel")) {
      $("tokenPresetLabel").textContent = tokenTriggerEnabled ? "快选：" : "快选并启用："
    }
    if (tokenTriggerEnabled) {
      tokenInput.value = cc.triggerInputTokens
      tokenInput.dataset.lastValid = String(cc.triggerInputTokens)
    } else {
      tokenInput.value = ""
    }
    $("ccRetryEverySteps").value = cc.retryEverySteps
    $("ccRewriteTurnLimitError").checked = cc.rewriteTurnLimitError !== false
    $("optLog").checked = !!policy.log

    $("protoResponses").checked = policy.protocols.includes("responses")
    $("protoAnthropic").checked = policy.protocols.includes("anthropic")
    $("protoChat").checked = policy.protocols.includes("chat")

    $("wmStepCountMode").value = policy.watermarks.stepCountMode || "model-turns"
    $("wmMaxTurns").value = policy.watermarks.maxTurns
    $("wmTriggerTurns").value = policy.watermarks.triggerTurns
    $("wmChunkTurns").value = policy.watermarks.chunkTurns
    $("wmKeepRecentTurns").value = policy.watermarks.keepRecentTurns
    $("wmMaxSteps").value = policy.watermarks.maxSteps
    $("wmTriggerSteps").value = policy.watermarks.triggerSteps
    $("wmChunkSteps").value = policy.watermarks.chunkSteps
    $("wmKeepRecentSteps").value = policy.watermarks.keepRecentSteps
    $("wmMaxArchiveChunks").value = policy.watermarks.maxArchiveChunks
    var rawMaxArchiveBytes = Number.isSafeInteger(policy.watermarks.maxArchiveBytes) && policy.watermarks.maxArchiveBytes >= 0 ? policy.watermarks.maxArchiveBytes : 0
    var displayMaxArchiveKb = String(Math.round(rawMaxArchiveBytes / 1024))
    var kbInput = $("wmMaxArchiveKB")
    kbInput.value = displayMaxArchiveKb
    kbInput.dataset.rawBytes = String(rawMaxArchiveBytes)
    kbInput.dataset.displayKb = displayMaxArchiveKb

    var archiveMediaMode = (policy.archive && policy.archive.media) || "omit-inline"
    var archiveMediaInputs = document.querySelectorAll('input[name="archiveMediaMode"]')
    archiveMediaInputs.forEach(function (input) {
      input.checked = input.value === archiveMediaMode
    })

    var effectivePrompts = resolveEffectiveArchivePrompts(policy.archive)
    $("promptSettingsPanel").dataset.promptPreset = effectivePrompts.preset
    $("archiveWholeTurnNote").value = effectivePrompts.wholeTurnNote
    $("archiveIntraTurnNote").value = effectivePrompts.intraTurnNote
    $("archiveAckTemplate").value = effectivePrompts.ackTemplate

    var rotateInputs = document.querySelectorAll('input[name="rotateMode"]')
    rotateInputs.forEach(function (input) {
      input.checked = input.value === policy.sessionKey.rotate
    })
    $("skRotatePromptCacheKey").checked = !!policy.sessionKey.rotatePromptCacheKey
    $("skRotateOnEncrypted").checked = !!policy.sessionKey.rotateOnEncryptedCompaction
    $("skRotateAnthropicUserId").checked = !!policy.sessionKey.rotateAnthropicUserId
    $("skMaxKeyLength").value = policy.sessionKey.maxKeyLength
    $("skHashLength").value = policy.sessionKey.hashLength

    $("compDetect").checked = !!policy.compaction.detectClientCompaction
    $("compPreserveBarrier").checked = !!policy.compaction.preserveCompactionItems
    $("compRespectEndpoint").checked = !!policy.compaction.respectCompactEndpoint
    $("compTrackMemory").checked = !!policy.compaction.trackInMemory
    $("compSummaryPatterns").value = (policy.compaction.summaryPatterns || []).join("\n")

    $("respStripIds").checked = !!policy.responses.stripServerItemIds
    $("respDropReasoning").checked = !!policy.responses.dropReasoningOnRollover
    $("respDropPrevId").checked = !!policy.responses.dropPreviousResponseId
    $("respConvertWebSearch").checked = policy.responses.convertWebSearchOnFold !== false
    $("respPreserveInclude").checked = !!policy.responses.preserveEncryptedInclude

    $("anthTurnMode").value = policy.anthropic.turnCountMode || "logical"
    $("anthIncludeThinking").checked = !!policy.anthropic.includeThinkingInArchive

    renderPolicySummaries(policy)

    $("filterAgents").value = (policy.agents || []).join(", ")
    $("filterModels").value = (policy.models || []).join(", ")

    renderWatermarkPreview(policy)
  }

  function readNumberInput(id) {
    var raw = String($(id).value || "").trim()
    if (!raw) return NaN
    return Number(raw)
  }

  function readFormPolicy() {
    var protocols = []
    if ($("protoResponses").checked) protocols.push("responses")
    if ($("protoAnthropic").checked) protocols.push("anthropic")
    if ($("protoChat").checked) protocols.push("chat")

    var archiveMediaEl = document.querySelector('input[name="archiveMediaMode"]:checked')
    var promptPanel = $("promptSettingsPanel")
    var selectedPromptPreset =
      promptPanel && promptPanel.dataset && Object.prototype.hasOwnProperty.call(ARCHIVE_PROMPT_PRESETS, promptPanel.dataset.promptPreset)
        ? promptPanel.dataset.promptPreset
        : "zh-default"
    var activePromptPreset = ARCHIVE_PROMPT_PRESETS[selectedPromptPreset]
    function readPromptOverride(fieldId, presetDefault) {
      var rawVal = String($(fieldId).value || "")
      if (!rawVal.trim() || rawVal === presetDefault) return ""
      return rawVal
    }
    var rotateEl = document.querySelector('input[name="rotateMode"]:checked')
    var kbInput = $("wmMaxArchiveKB")
    var kbRawText = String(kbInput.value || "").trim()
    var kbVal = readNumberInput("wmMaxArchiveKB")
    var resolvedMaxArchiveBytes =
      kbInput.dataset && kbRawText === kbInput.dataset.displayKb && Number.isSafeInteger(Number(kbInput.dataset.rawBytes))
        ? Number(kbInput.dataset.rawBytes)
        : (Number.isSafeInteger(kbVal) && kbVal >= 0 ? kbVal * 1024 : -1)

    var modeEl = document.querySelector('input[name="rolloverMode"]:checked')
    var activeScopeOverride = state.scope === GLOBAL_SCOPE ? null : (state.doc && state.doc.providers ? state.doc.providers[state.scope] : null)
    var existingMerged = mergePolicy(state.doc, activeScopeOverride)
    var existingModelTargets = isObj(existingMerged.clientCompact && existingMerged.clientCompact.modelTargetTokens)
      ? clone(existingMerged.clientCompact.modelTargetTokens)
      : {}

    return {
      enabled: $("optEnabled").checked,
      mode: modeEl ? modeEl.value : "fold",
      log: $("optLog").checked,
      protocols: protocols,
      agents: parseListInput($("filterAgents").value),
      models: parseListInput($("filterModels").value),
      watermarks: {
        stepCountMode: $("wmStepCountMode").value || "model-turns",
        maxTurns: readNumberInput("wmMaxTurns"),
        triggerTurns: readNumberInput("wmTriggerTurns"),
        chunkTurns: readNumberInput("wmChunkTurns"),
        keepRecentTurns: readNumberInput("wmKeepRecentTurns"),
        maxSteps: readNumberInput("wmMaxSteps"),
        triggerSteps: readNumberInput("wmTriggerSteps"),
        chunkSteps: readNumberInput("wmChunkSteps"),
        keepRecentSteps: readNumberInput("wmKeepRecentSteps"),
        maxArchiveChunks: readNumberInput("wmMaxArchiveChunks"),
        maxArchiveBytes: resolvedMaxArchiveBytes,
      },
      clientCompact: {
        targetTokens: readNumberInput("ccTargetTokens"),
        triggerInputTokens: $("ccEnableTokenTrigger").checked ? readNumberInput("ccTriggerInputTokens") : 0,
        retryEverySteps: readNumberInput("ccRetryEverySteps"),
        rewriteTurnLimitError: $("ccRewriteTurnLimitError").checked,
        modelTargetTokens: existingModelTargets,
      },
      archive: {
        media: archiveMediaEl ? archiveMediaEl.value : "omit-inline",
        promptPreset: selectedPromptPreset,
        prompts: {
          wholeTurnNote: readPromptOverride("archiveWholeTurnNote", activePromptPreset.wholeTurnNote),
          intraTurnNote: readPromptOverride("archiveIntraTurnNote", activePromptPreset.intraTurnNote),
          ackTemplate: readPromptOverride("archiveAckTemplate", activePromptPreset.ackTemplate),
        },
      },
      compaction: {
        detectClientCompaction: $("compDetect").checked,
        preserveCompactionItems: $("compPreserveBarrier").checked,
        respectCompactEndpoint: $("compRespectEndpoint").checked,
        trackInMemory: $("compTrackMemory").checked,
        summaryPatterns: parseLineInput($("compSummaryPatterns").value),
      },
      sessionKey: {
        rotate: rotateEl ? rotateEl.value : "on-epoch-or-compact",
        hashLength: readNumberInput("skHashLength"),
        maxKeyLength: readNumberInput("skMaxKeyLength"),
        rotatePromptCacheKey: $("skRotatePromptCacheKey").checked,
        rotateOnEncryptedCompaction: $("skRotateOnEncrypted").checked,
        rotateAnthropicUserId: $("skRotateAnthropicUserId").checked,
      },
      responses: {
        stripServerItemIds: $("respStripIds").checked,
        dropReasoningOnRollover: $("respDropReasoning").checked,
        dropPreviousResponseId: $("respDropPrevId").checked,
        convertWebSearchOnFold: $("respConvertWebSearch").checked,
        preserveEncryptedInclude: $("respPreserveInclude").checked,
      },
      anthropic: {
        turnCountMode: $("anthTurnMode").value,
        includeThinkingInArchive: $("anthIncludeThinking").checked,
      },
    }
  }

  function revealField(field, instant) {
    var opened = []
    for (var parent = field.parentElement; parent; parent = parent.parentElement) {
      if (parent.tagName === "DETAILS") {
        if (instant && !parent.open) {
          parent.classList.add("no-transition")
          opened.push(parent)
        }
        parent.open = true
      }
    }
    if (opened.length && typeof requestAnimationFrame === "function") {
      requestAnimationFrame(function () {
        requestAnimationFrame(function () {
          opened.forEach(function (el) { el.classList.remove("no-transition") })
        })
      })
    }
  }

  function renderValidation() {
    var error = state.validationError
    document.querySelectorAll("[data-field-error]").forEach(function (message) {
      var field = $(message.dataset.fieldError)
      message.hidden = true
      if (!field) return
      field.setAttribute("aria-invalid", "false")
      var descriptions = (field.getAttribute("aria-describedby") || "").split(/\s+/).filter(function (id) { return id && id !== message.id })
      if (descriptions.length) field.setAttribute("aria-describedby", descriptions.join(" "))
      else field.removeAttribute("aria-describedby")
    })
    $("locateErrorButton").hidden = !error
    if (!error || !state.revealValidation) return
    var activeErrors = getPolicyValidations(getActivePolicy())
    var shownFields = new Set()
    activeErrors.forEach(function (item) {
      if (shownFields.has(item.field)) return
      var field = $(item.field)
      if (!field) return
      shownFields.add(item.field)
      var message = $(item.field + "Error")
      if (!message) {
        message = document.createElement("p")
        message.id = item.field + "Error"
        message.className = "field-error"
        message.dataset.fieldError = item.field
        var host = field.closest(".field, .limit-card, .protocol-row, .radio-list") || field.parentElement
        host.appendChild(message)
      }
      message.hidden = false
      message.textContent = item.message
      field.setAttribute("aria-invalid", "true")
      field.setAttribute("aria-describedby", ((field.getAttribute("aria-describedby") || "") + " " + message.id).trim())
      revealField(field)
    })
  }

  function locateValidationError() {
    var error = state.validationError
    if (!error || state.saving || state.loading) return
    var scopeChanged = state.scope !== error.scope
    state.scope = error.scope
    state.revealValidation = true
    if (state.view !== "settingsPanel") {
      navigateToView("#settingsPanel")
    }
    if (scopeChanged) renderAll()
    else updateDerivedUi()
    var field = $(error.field)
    if (field && !field.closest("[hidden]")) {
      revealField(field, true)
      var scrollAndFocus = function () {
        field.scrollIntoView({ block: "center" })
        field.focus({ preventScroll: true })
      }
      if (typeof requestAnimationFrame === "function") requestAnimationFrame(scrollAndFocus)
      else scrollAndFocus()
    } else {
      var fallback = document.querySelector('input[name="rolloverMode"]:checked') || $("providerSelect")
      if (fallback) {
        fallback.scrollIntoView({ block: "center" })
        fallback.focus({ preventScroll: true })
      }
      announceStatus("该报错项在当前模式下隐藏：" + error.message)
    }
  }

  function setConfigBusy() {
    var busy = state.saving || state.loading || Boolean(state.recovery) || state.draftReadFailed
    $("formFieldset").disabled = busy || !state.configLoaded
    $("formFieldset").setAttribute("aria-busy", String(busy))
    $("providerSelect").disabled = busy || !state.configLoaded
    $("providerSearch").disabled = busy || !state.configLoaded
    $("reloadButton").disabled = busy
    $("discardEditsButton").disabled = busy
    $("removeProviderBtn").disabled = busy
    $("resetScopeButton").disabled = busy || !state.configLoaded || isScopeAlreadySafeReset(state.doc, state.scope)
    $("undoScopeButton").disabled = busy || !state.undoStack.length
    document.querySelectorAll("#configuredChips button").forEach(function (button) { button.disabled = busy })
    updateProviderCopyControls()
  }

  function renderJsonPreview() {
    var details = $("jsonPreviewDetails")
    if (!details || !details.open) return
    $("jsonPreview").textContent = JSON.stringify(state.doc, null, 2)
  }

  function updateDerivedUi() {
    renderJsonPreview()
    state.dirty = state.configLoaded && configSignature(state.doc) !== configSignature(state.savedDoc)
    state.validationError = getDocumentValidation(state.doc)
    if (!state.validationError) state.revealValidation = false
    renderDraftChanges()
    renderDraftRecovery()
    var protectDraft = state.dirty || Boolean(state.recovery)
    if (protectDraft !== unloadGuardActive) {
      globalThis[protectDraft ? "addEventListener" : "removeEventListener"]("beforeunload", guardUnsavedDraft)
      unloadGuardActive = protectDraft
    }
    schedulePersistDraft()
    renderProviderSelect()
    $("footerScope").textContent = "当前编辑：" + scopeLabel(state.scope)
    $("retryDraftBackupButton").hidden = !state.draftReadFailed && (!state.draftStorageFailed || !state.dirty)
    $("retryDraftBackupButton").disabled = state.saving || state.loading || Boolean(state.recovery)
    $("retryDraftBackupButton").textContent = state.draftReadFailed ? "重试查找草稿" : "重试备份"

    var offline = isOfflinePreview()
    var canSave = !offline && state.configLoaded && state.dirty && !state.saving && !state.loading && !state.validationError && !state.recovery && !state.draftReadFailed
    $("saveBottomButton").disabled = !canSave
    setSaveButtonsBusy(state.saving)
    setConfigBusy()
    renderValidation()

    if (state.recovery) {
      showBanner(state.notice ? state.notice.text : "", state.notice ? state.notice.tone : "")
      setFooterStatus(state.notice && state.notice.tone === "error" ? state.notice.text : "发现未保存草稿，请先选择恢复或丢弃")
    } else if (state.draftReadFailed) {
      showBanner("未能检查旧草稿。当前配置已载入，请重试查找后再继续编辑。", "error")
      setFooterStatus("草稿恢复检查失败，请重试查找草稿")
    } else if (state.validationError) {
      showBanner("", "")
      setFooterStatus(state.validationError.message, "error")
    } else if (state.saving || state.loading) {
      setFooterStatus(state.saving ? "正在保存，完成前暂不能编辑…" : "正在读取配置，原有草稿会保留至读取成功…")
    } else if (state.dirty && state.draftStorageFailed) {
      showBanner(state.notice ? state.notice.text : "", state.notice ? state.notice.tone : "")
      setFooterStatus("草稿备份失败，请重试或保存后离开")
    } else if (state.notice) {
      showBanner(state.notice.text, state.notice.tone)
      setFooterStatus(state.notice.footer || (offline ? "离线预览模式 · 需在 Magpie 内保存" : state.dirty ? "有未保存更改，点击「保存配置」立即生效" : "已载入 Magpie 当前配置，无需再次保存"))
    } else if (offline) {
      showBanner("", "")
      setFooterStatus(state.dirty ? ("离线预览模式 · " + state.changedScopes.length + " 个范围已修改（需在 Magpie 内保存）") : "离线预览模式 · 仅预览体验，需在 Magpie 内保存")
    } else if (state.dirty) {
      showBanner("", "")
      setFooterStatus(state.changedScopes.length + " 个范围待保存" + (draftStorage.kind === "service" ? " · 已临时备份，刷新可恢复" : " · 已备份至本标签页，刷新可恢复"))
    } else {
      showBanner("", "")
      setFooterStatus("已载入 Magpie 当前配置，无需再次保存")
    }
    renderPageView()
  }

  function setSaveButtonsBusy(isBusy) {
    var button = $("saveBottomButton")
    if (!button) return
    button.textContent = isBusy
      ? "正在保存…"
      : isOfflinePreview()
        ? "仅 Magpie 内可保存"
        : state.changedScopes.length === 1
          ? "保存当前配置"
          : state.changedScopes.length > 1
            ? "保存全部 " + state.changedScopes.length + " 个范围"
            : "保存配置"
    if (isBusy) button.setAttribute("aria-busy", "true")
    else button.removeAttribute("aria-busy")
  }

  function commitFormToDoc(options) {
    if (state.saving || state.loading || !state.configLoaded) return
    if (state.recovery || state.draftReadFailed) return
    var skipManualUndo = Boolean(options && options.skipManualUndo)
    var shouldSnapManualUndo = !skipManualUndo && state.undoStack.length > 0 && !state.undoStack[state.undoStack.length - 1].manual
    var beforeManualDoc = shouldSnapManualUndo ? clone(state.doc) : null
    var beforeManualScope = state.scope
    state.notice = null
    var nextPolicy = readFormPolicy()
    if (state.scope === GLOBAL_SCOPE) {
      var providers = state.doc.providers
      var aliases = state.doc.aliases
      state.doc = Object.assign({}, state.doc, nextPolicy, { providers: providers, aliases: aliases })
    } else {
      state.doc.providers[state.scope] = preserveProviderExtensions(
        state.doc.providers[state.scope],
        buildSparseProviderOverride(state.doc, nextPolicy),
      )
    }
    if (beforeManualDoc) {
      pushUndo("撤销最近编辑", beforeManualDoc, beforeManualScope, true)
    }
    renderProviderSelect()
    renderWatermarkPreview(nextPolicy)
    updateDerivedUi()
    renderPolicySummaries(nextPolicy)
  }

  function renderAll() {
    renderProviderSelect()
    renderFormFromPolicy(getActivePolicy())
    updateDerivedUi()
    renderDiagnostics()
  }

  function diagnosticEvent(report) {
    if (report.failed) return "异常放行"
    if (report.folded) return "历史已折叠"
    if (report.compactionDetected || report.historyResetDetected) return "检测到客户端压缩"
    if (report.sessionKeyRotated) return "会话标识已切换"
    if (report.skipped) return "跳过处理"
    return "原样发送"
  }

  function diagnosticMetric(before, after) {
    return Number.isSafeInteger(before) && Number.isSafeInteger(after) ? before + " → " + after : "—"
  }

  function renderDiagnosticGauge(report, kind) {
    var gauge = getDiagnosticGauge(report, kind)
    var prefix = kind === "turns" ? "diagnosticsTurns" : "diagnosticsSteps"
    var unit = kind === "turns" ? "轮" : "步"
    var mode = kind === "turns"
      ? report && report.turnCountMode === "user-messages" ? "含工具回传消息" : report && report.protocol === "anthropic" && !report.turnCountMode ? "轮数口径未记录" : "用户对话轮数"
      : report && report.stepCountMode === "tool-calls" ? "工具调用次数" : report && report.stepCountMode === "model-turns" ? "模型输出段数" : "步数口径未记录"
    $(prefix + "Gauge").dataset.tone = gauge.tone
    $(prefix + "Before").textContent = gauge.before === null ? "—" : String(gauge.before)
    $(prefix + "After").textContent = gauge.after === null ? "—" : String(gauge.after)
    $(prefix + "ArcBefore").setAttribute("stroke-dasharray", gauge.beforeFill + " 100")
    $(prefix + "ArcAfter").setAttribute("stroke-dasharray", gauge.afterFill + " 100")
    var triggerMark = $(prefix + "Trigger")
    triggerMark.setAttribute("visibility", gauge.trigger ? "visible" : "hidden")
    triggerMark.setAttribute("transform", "rotate(" + (gauge.trigger ? gauge.trigger / gauge.limit * 360 : 0) + " 72 72)")
    $(prefix + "Percent").textContent = gauge.percentage === null ? "—" : gauge.percentage + "%"
    $(prefix + "Caption").textContent = gauge.after === null ? "暂无计数" : gauge.limit ? "折叠后占上限" : "折叠后保留比例"
    $(prefix + "Limit").textContent = gauge.after === null ? "等待最近请求的计数与上限" : mode + (gauge.limit
      ? " · 上限 " + gauge.limit + unit + (gauge.trigger ? " · 触发 " + gauge.trigger + unit : "")
      : " · 旧日志未记录当时上限")
    var meter = $(prefix + "Meter")
    meter.hidden = gauge.percentage === null
    meter.value = gauge.afterFill
    meter.setAttribute("aria-valuetext", gauge.percentage === null ? "暂无计数" : gauge.after + unit + "，" + (gauge.limit ? "占上限 " : "占折叠前 ") + gauge.percentage + "%")
    var change = kind === "turns" ? $("diagnosticsOverviewTurns") : $("diagnosticsOverviewSteps")
    change.textContent = gauge.before === null ? "等待请求记录" : gauge.before > gauge.after
      ? "减少 " + (gauge.before - gauge.after) + unit + "可见计数"
      : gauge.before < gauge.after ? "归档确认增加 " + (gauge.after - gauge.before) + unit + "可见计数" : "本次可见计数不变"
    if (gauge.tone === "error") change.textContent += " · 仍达上限"
    if (gauge.tone === "warning") change.textContent += " · 接近上限"
  }

  function renderDiagnosticChart() {
    var kind = state.diagnostics.chartKind
    var trend = getDiagnosticTrend(state.diagnostics.entries, state.scope, kind)
    var points = trend.points
    $("diagnosticsChartScope").textContent = "范围：" + (state.scope === GLOBAL_SCOPE ? "全部渠道" : state.scope)
    var unit = kind === "turns" ? "轮" : "步"
    $("diagnosticsChartTurns").setAttribute("aria-pressed", String(kind === "turns"))
    $("diagnosticsChartSteps").setAttribute("aria-pressed", String(kind === "steps"))
    $("diagnosticsChartNote").textContent = points.length
      ? "最近 " + points.length + " 次同协议、同计数口径请求 · 不是同一会话的累计值"
      : "暂无可对比的请求 · 启用诊断日志并发起请求后刷新"
    var chart = $("diagnosticsChart")
    chart.textContent = ""
    var namespace = "http://www.w3.org/2000/svg"
    function shape(type, attributes, text) {
      var node = document.createElementNS(namespace, type)
      Object.keys(attributes).forEach(function (name) { node.setAttribute(name, attributes[name]) })
      if (text) node.textContent = text
      chart.appendChild(node)
      return node
    }
    shape("desc", { id: "diagnosticsChartDescription" }, points.length
      ? "按时间从早到晚排列的折叠前后" + (kind === "turns" ? "轮数" : "步数") + "对比。完整数值可展开下方图表数据。"
      : "暂无同口径诊断数据")
    $("diagnosticsChartEmpty").hidden = points.length > 0
    $("diagnosticsChartScale").hidden = points.length === 0
    $("diagnosticsChartMax").textContent = String(trend.max)
    $("diagnosticsChartMid").textContent = String(trend.max / 2)
    ;[8, 88, 168].forEach(function (height) {
      shape("line", { x1: 0, y1: height, x2: 640, y2: height, class: "request-chart-grid" })
    })
    points.forEach(function (point, index) {
      var slot = 640 / points.length
      var width = Math.min(18, slot * 0.28)
      var center = slot * (index + 0.5)
      ;["before", "after"].forEach(function (series, seriesIndex) {
        var height = point[series] / trend.max * 160
        var rect = shape("rect", {
          x: center + (seriesIndex === 0 ? -width - 2 : 2), y: 168 - height,
          width: width, height: height, rx: 2,
          class: series === "before" ? "request-chart-before" : "request-chart-after",
        })
        var title = document.createElementNS(namespace, "title")
        title.textContent = (point.timestamp || "时间未知") + " · " + point.provider + " · " + (series === "before" ? "折叠前 " : "折叠后 ") + point[series] + unit
        rect.appendChild(title)
      })
    })
    $("diagnosticsChartStart").textContent = points.length ? formatTimestamp(points[0].timestamp) : "较早"
    $("diagnosticsChartEnd").textContent = points.length ? formatTimestamp(points[points.length - 1].timestamp) : "最新"
    var data = $("diagnosticsChartData")
    data.textContent = ""
    if (!points.length) {
      data.textContent = "暂无计数数据。启用诊断日志并发起请求后刷新。"
      return
    }
    var table = document.createElement("table")
    var caption = document.createElement("caption")
    caption.textContent = "最近请求的" + (kind === "turns" ? "轮数" : "步数") + "，从早到晚"
    table.appendChild(caption)
    var header = table.createTHead().insertRow()
    ;["时间 / 渠道", "折叠前", "折叠后"].forEach(function (label) {
      var cell = document.createElement("th")
      cell.scope = "col"
      cell.textContent = label
      header.appendChild(cell)
    })
    var body = table.createTBody()
    points.forEach(function (point) {
      var row = body.insertRow()
      ;[formatTimestamp(point.timestamp) + " · " + point.provider, point.before, point.after].forEach(function (value) {
        row.insertCell().textContent = String(value)
      })
    })
    data.appendChild(table)
  }

  var performanceSummaryCache = { entries: null, scope: null, summary: null }

  function getCachedPerformanceSummary() {
    var entries = state.performance.entries
    if (performanceSummaryCache.entries === entries && performanceSummaryCache.scope === state.scope && performanceSummaryCache.summary) {
      return performanceSummaryCache.summary
    }
    var summary = summarizeRequestMetrics(entries, state.scope)
    performanceSummaryCache = { entries: entries, scope: state.scope, summary: summary }
    return summary
  }

  function renderRequestPerformance() {
    var data = state.performance
    var summary = getCachedPerformanceSummary()
    var scoped = state.scope === GLOBAL_SCOPE ? "全部渠道" : state.scope
    var status = data.error || (state.diagnostics.loading ? "正在读取已完成请求…" : data.available
      ? summary.total ? "当前范围 " + summary.total + " 条已结束请求 · " + summary.durationCount + " 条含总耗时" + (data.truncated ? " · 仅读取最近记录" : "")
        : "当前范围暂无已完成请求。发起请求并等待结束后刷新。"
      : "未找到已完成请求记录。请确认 Magpie 已产生用量记录；便携版非标准目录暂不支持。")
    if (!data.available && !state.diagnostics.loading && !data.error && state.diagnostics.error) status = "请求数据服务未连接。请重新打开插件页或点击「刷新数据」重试。"
    $("requestPerformanceStatus").textContent = status + (data.lastUpdated ? " · 最后成功读取 " + formatTimestamp(data.lastUpdated) : "")
    if (data.stale && summary.total) $("requestPerformanceStatus").textContent += " · 刷新失败，正显示上次成功读取的数据"
    var rate = summary.successRate
    $("requestSuccessRate").textContent = rate === null ? "—" : rate.toFixed(1) + "%"
    $("requestSuccessArc").setAttribute("stroke-dasharray", (rate === null ? 0 : rate) + " 100")
    var meter = $("requestSuccessMeter")
    meter.hidden = rate === null
    meter.value = rate === null ? 0 : rate
    meter.setAttribute("aria-valuetext", rate === null ? "暂无已知结果请求" : summary.success + " 次成功，" + summary.failure + " 次失败，成功率 " + rate.toFixed(1) + "%")
    $("requestSuccessCount").textContent = String(summary.success)
    $("requestFailureCount").textContent = String(summary.failure)
    $("dashboardSuccessRate").textContent = rate === null ? "暂无样本" : rate.toFixed(1) + "%"
    $("dashboardLatestDuration").textContent = formatRequestDuration(summary.latestMs)
    $("dashboardSampleCount").textContent = String(summary.total)
    $("requestSuccessNote").textContent = "成功 ÷（成功 + 失败） · 排除 " + summary.canceled + " 次取消、" + summary.unknown + " 次未知结果"
    $("requestLatestDuration").textContent = formatRequestDuration(summary.latestMs)
    $("requestAverageDuration").textContent = formatRequestDuration(summary.averageMs)
    $("requestP95Duration").textContent = formatRequestDuration(summary.p95Ms)
    $("requestCacheReadTokens").textContent = summary.cacheMetricsCount ? formatRequestTokens(summary.cacheReadTokens) : "暂无数据"
    $("requestCacheHitRate").textContent = summary.cacheHitRate === null ? "—" : summary.cacheHitRate.toFixed(1) + "%"
    var cacheMeter = $("requestCacheMeter")
    cacheMeter.hidden = summary.cacheHitRate === null
    cacheMeter.value = summary.cacheHitRate === null ? 0 : summary.cacheHitRate
    cacheMeter.setAttribute("aria-valuetext", summary.cacheHitRate === null
      ? "暂无可计量的缓存命中率"
      : "缓存命中率 " + summary.cacheHitRate.toFixed(1) + "%，缓存读取 " + formatRequestTokens(summary.cacheReadTokens) + " Token")
    var cacheNote
    if (summary.cacheMetricsCount) {
      cacheNote = "命中率 = 读取缓存 Token ÷（输入 + 读取 + 写入 Token）；基于 " + summary.cacheMetricsCount + " / " + summary.total + " 条可计量请求"
      if (summary.cacheMetricsCount < summary.total) cacheNote += " · 其余 " + (summary.total - summary.cacheMetricsCount) + " 条未提供或未报告缓存用量，已排除"
      if (summary.cachePromptTokens === 0) cacheNote += " · 本次提示 Token 总量为 0，暂无法计算百分比"
    } else if (summary.total && summary.cacheUnknownCount) {
      cacheNote = "渠道未报告可计量的缓存用量，不能将缺失值误认为 0% 命中。"
    } else if (summary.total) {
      cacheNote = "请求记录未包含可用的缓存 Token 字段，暂无法计算命中率。"
    } else {
      cacheNote = "暂无请求样本；请求完成后刷新即可查看。"
    }
    $("requestCacheNote").textContent = cacheNote
    $("requestLatencyNote").textContent = "最近 " + summary.trend.length + " 次有耗时记录的请求；均值与 P95 按" + (data.truncated ? "当前读取的 " : "全部 ") + summary.durationCount + " 个耗时样本计算（含失败和取消）。"
    var bars = $("requestErrorBars")
    bars.textContent = ""
    summary.categories.filter(function (category) { return category.count > 0 }).sort(function (left, right) { return right.count - left.count }).forEach(function (category) {
      var item = document.createElement("li")
      var label = document.createElement("span")
      label.textContent = category.label
      var value = document.createElement("span")
      value.className = "request-error-count"
      value.textContent = category.count + " 次 · " + (category.count / summary.failure * 100).toFixed(0) + "%"
      var track = document.createElement("span")
      track.className = "request-error-track"
      track.setAttribute("aria-hidden", "true")
      var fill = document.createElement("span")
      fill.style.width = category.count / summary.failure * 100 + "%"
      track.appendChild(fill)
      item.appendChild(label)
      item.appendChild(value)
      item.appendChild(track)
      bars.appendChild(item)
    })
    $("requestErrorsNote").textContent = summary.failure ? summary.failure + " 次失败 · 按 HTTP 状态与固定错误类型归类" : "按失败请求的类别统计"
    $("requestErrorsEmpty").hidden = summary.failure > 0
    $("requestErrorsEmpty").textContent = summary.total ? "当前样本未记录失败；取消不计为错误。" : "暂无错误分布数据。"
    var chart = $("requestLatencyChart")
    chart.textContent = ""
    var namespace = "http://www.w3.org/2000/svg"
    function shape(type, attributes, text) {
      var node = document.createElementNS(namespace, type)
      Object.keys(attributes).forEach(function (name) { node.setAttribute(name, attributes[name]) })
      if (text) node.textContent = text
      chart.appendChild(node)
      return node
    }
    var points = summary.trend
    shape("desc", { id: "requestLatencyDescription" }, "最近 " + points.length + " 次请求的总耗时，从早到晚。精确值与结果可展开下方数据表。")
    var maximum = Math.max.apply(null, [1000].concat(points.map(function (point) { return point.durationMs })))
    var maxSeconds = maximum / 1000
    var magnitude = Math.pow(10, Math.floor(Math.log10(maxSeconds)))
    var ceiling = Math.ceil(maxSeconds / (magnitude / 2)) * (magnitude / 2) * 1000
    $("requestLatencyMax").textContent = formatRequestDuration(ceiling)
    $("requestLatencyMid").textContent = formatRequestDuration(ceiling / 2)
    $("requestLatencyScale").hidden = !points.length
    $("requestLatencyEmpty").hidden = points.length > 0
    ;[8, 88, 168].forEach(function (height) {
      shape("line", { x1: 0, y1: height, x2: 640, y2: height, class: "request-chart-grid" })
    })
    var coordinates = points.map(function (point, index) {
      return { x: points.length === 1 ? 320 : 8 + index / (points.length - 1) * 624, y: 168 - point.durationMs / ceiling * 160 }
    })
    if (points.length > 1) shape("polyline", { points: coordinates.map(function (point) { return point.x + "," + point.y }).join(" "), class: "request-latency-line" })
    coordinates.forEach(function (coordinate, index) {
      var point = points[index]
      var dot = shape("path", { d: "M " + coordinate.x + " " + coordinate.y + " h 0", class: "request-latency-point", "data-outcome": point.outcome })
      var title = document.createElementNS(namespace, "title")
      title.textContent = point.timestamp + " · " + formatRequestDuration(point.durationMs)
      dot.appendChild(title)
    })
    function timeLabel(point) {
      return point ? formatTimestamp(point.timestamp) : "—"
    }
    $("requestLatencyStart").textContent = timeLabel(points[0])
    $("requestLatencyEnd").textContent = timeLabel(points[points.length - 1])
    var tableHost = $("requestPerformanceData")
    tableHost.textContent = ""
    var rows = summary.rows.slice(0, 20)
    if (!rows.length) {
      tableHost.textContent = "暂无已完成请求记录。"
      return
    }
    var table = document.createElement("table")
    var caption = document.createElement("caption")
    caption.textContent = "当前范围最近 " + rows.length + " 次已结束请求（最新在前），耗时包含完整响应过程"
    table.appendChild(caption)
    var header = table.createTHead().insertRow()
    ;["时间 / 渠道", "总耗时", "结果 / 状态"].forEach(function (label) {
      var cell = document.createElement("th")
      cell.scope = "col"
      cell.textContent = label
      header.appendChild(cell)
    })
    var body = table.createTBody()
    var outcomeLabels = { success: "成功", failure: "失败", canceled: "已取消", unknown: "未知" }
    rows.forEach(function (point) {
      var row = body.insertRow()
      ;[timeLabel(point) + " · " + point.provider, formatRequestDuration(point.durationMs), (outcomeLabels[point.outcome] || "未知") + (point.status ? " / " + point.status : "")].forEach(function (value) {
        row.insertCell().textContent = value
      })
    })
    tableHost.appendChild(table)
  }

  function renderDiagnosticOverview(entry, logs) {
    var overview = getDiagnosticOverview(entry)
    var panel = $("diagnosticsOverview")
    var scopeLabel = state.scope === GLOBAL_SCOPE ? "全部渠道" : state.scope
    panel.dataset.state = logs.error ? overview ? "stale" : "error" : overview ? "ready" : logs.loading ? "loading" : "empty"
    $("diagnosticsOverviewMeta").textContent = overview
      ? "范围：" + scopeLabel + " · 记录：" + overview.provider + " · " + overview.protocol + " · " + formatTimestamp(overview.timestamp)
      : "范围：" + scopeLabel
    $("diagnosticsOverviewNote").textContent = overview
      ? (logs.error ? "读取失败，正显示上次成功获取的记录。" : "") + "计数按插件口径统计最近一次请求体，不是客户端全量累计；本地压缩或未发送的历史不可见。同一渠道有多个会话时，此处显示该渠道最新记录。"
      : logs.loading
        ? "正在读取当前范围的最近请求…"
        : logs.error
          ? "暂时无法读取请求概览，请检查日志连接后刷新。"
          : "当前范围暂无诊断记录。请启用目标渠道的「输出诊断日志」并发起请求。"

    renderDiagnosticGauge(entry && entry.report, "turns")
    renderDiagnosticGauge(entry && entry.report, "steps")
    var folded = $("diagnosticsOverviewFold")
    folded.textContent = overview ? overview.folded : logs.loading ? "读取中" : logs.error ? "连接失败" : "暂无记录"
    if (overview) folded.dataset.tone = overview.foldTone
    else folded.removeAttribute("data-tone")
    $("diagnosticsOverviewFoldDetails").textContent = overview ? overview.foldDetails : "整轮档案块 — · 轮内步骤档案块 —"
    $("diagnosticsOverviewSession").textContent = overview ? overview.sessionKey : "—"
    $("diagnosticsOverviewGeneration").textContent = overview ? overview.generation : "—"
  }

  function renderDiagnosticsLatest(logs) {
    var overview = getDiagnosticOverview(latestDiagnosticEntry(logs.entries, state.scope))
    var scopeLabel = state.scope === GLOBAL_SCOPE ? "全部渠道" : state.scope
    var panel = $("diagnosticsLatest")
    panel.dataset.state = logs.error ? overview ? "stale" : "error" : overview ? "ready" : logs.loading ? "loading" : "empty"
    var event = $("diagnosticsLatestEvent")
    event.textContent = overview ? overview.folded : logs.loading ? "读取中" : logs.error ? "读取失败" : "暂无记录"
    if (overview) event.dataset.tone = overview.foldTone
    else event.removeAttribute("data-tone")
    $("diagnosticsLatestMeta").textContent = overview
      ? "范围：" + scopeLabel + " · 记录渠道：" + overview.provider + " · " + overview.protocol + " · " + formatTimestamp(overview.timestamp)
      : "统计范围：" + scopeLabel
    $("diagnosticsLatestTurns").textContent = overview ? overview.turns : "—"
    $("diagnosticsLatestStepsLabel").textContent = overview ? overview.stepLabel : "执行步数"
    $("diagnosticsLatestSteps").textContent = overview ? overview.steps : "—"
    $("diagnosticsLatestArchives").textContent = overview ? overview.foldDetails : "—"
    $("diagnosticsLatestSession").textContent = overview ? overview.sessionKey + " · " + overview.generation : "—"
    $("diagnosticsLatestNote").textContent = overview
      ? (logs.error ? "读取失败，仍显示上次成功获取的记录。" : "") + "计数按插件看到的请求体统计；同一渠道有多个会话时显示最近一条。摘要不受下方日志筛选影响。"
      : logs.loading
        ? "正在读取当前范围的最近请求…"
        : logs.error
          ? "暂时无法读取最近请求摘要，请检查日志连接后刷新。"
          : "当前范围暂无诊断记录。请开启目标渠道的诊断日志并发起请求。"
  }

  function renderDashboardStatus() {
    var logs = state.diagnostics
    var performance = state.performance
    var messages = []
    var hasError = !!logs.error || !!performance.error || performance.stale
    if (logs.error) messages.push("折叠记录：" + logs.error)
    else if (!logs.loading && !latestDiagnosticEntry(logs.entries, state.scope)) messages.push("暂无折叠记录。请到「配置」开启目标渠道的「输出诊断日志」，保存后发起请求并刷新。")
    if (performance.error || performance.stale) messages.push("请求表现：" + (performance.error || "刷新失败，显示上次数据。"))
    else if (!performance.available && !logs.loading) messages.push("暂无请求表现数据，请等待请求结束后刷新。")
    var updated = []
    if (logs.lastUpdated) updated.push("折叠记录 " + formatTimestamp(logs.lastUpdated))
    if (performance.lastUpdated) updated.push("请求表现 " + formatTimestamp(performance.lastUpdated))
    $("dashboardDataStatus").textContent = (hasError ? "数据刷新失败，以下各项按所示时间显示。" : logs.loading ? "正在刷新，暂保留已有数据。" : "") + messages.join(" ")
    $("dashboardDataStatus").hidden = !$("dashboardDataStatus").textContent
    $("dashboardDataStatus").dataset.tone = hasError ? "error" : "normal"
    $("dashboardUpdatedAt").textContent = updated.length ? "最后成功读取：" + updated.join(" · ") : "尚未成功读取数据"
    $("dashboardPerformanceSummary").dataset.stale = String(performance.stale || !!performance.error)
  }

  function renderDiagnosticCacheSummary() {
    var data = state.performance
    var summary = getCachedPerformanceSummary()
    var scopeLabel = state.scope === GLOBAL_SCOPE ? "全部渠道" : state.scope
    $("diagnosticsCacheScope").textContent = scopeLabel
    $("diagnosticsCacheReadTokens").textContent = summary.cacheMetricsCount ? formatRequestTokens(summary.cacheReadTokens) : "暂无数据"
    $("diagnosticsCacheHitRate").textContent = summary.cacheHitRate === null ? "—" : summary.cacheHitRate.toFixed(1) + "%"

    var note
    if (state.diagnostics.loading) {
      note = "正在读取 Magpie 已完成请求记录…"
    } else if (data.error) {
      note = summary.total ? "用量记录刷新失败，正显示上次成功读取的数据。" : "请求用量读取失败，请到「表现」页刷新数据。"
    } else if (!data.available) {
      note = "未找到 Magpie 已完成请求记录，暂时无法统计缓存。"
    } else if (!summary.total) {
      note = "当前渠道范围暂无已完成请求。"
    } else if (summary.cacheMetricsCount) {
      note = "命中率 = 读取缓存 Token ÷（输入 + 读取 + 写入 Token）；基于 " + summary.cacheMetricsCount + " / " + summary.total + " 条可计量请求。"
      if (summary.cacheMetricsCount < summary.total) note += " 其余 " + (summary.total - summary.cacheMetricsCount) + " 条未提供或未报告缓存用量，已排除。"
      if (summary.cachePromptTokens === 0) note += " 本次提示 Token 总量为 0，暂无法计算百分比。"
    } else if (summary.cacheUnknownCount) {
      note = "当前范围的渠道未报告缓存用量，无法计算命中率；缺失值不会被算成 0%。"
    } else {
      note = "最近请求记录未包含可计算的缓存 Token 字段。"
    }
    note += " 缓存来自 Magpie usage.jsonl，按上方渠道范围汇总，不与下方折叠日志逐条配对。"
    if (data.truncated) note += " 用量样本已截断，只统计最近可读取的记录。"
    if (data.lastUpdated) note += " 最近读取 " + formatTimestamp(data.lastUpdated) + "。"
    $("diagnosticsCacheNote").textContent = note

    var rows = summary.rows.slice(0, 10)
    var details = $("diagnosticsCacheDetails")
    var listHost = $("diagnosticsCacheRows")
    details.hidden = rows.length === 0
    $("diagnosticsCacheDetailsSummary").textContent = "查看最近 " + rows.length + " 条请求缓存明细"
    listHost.textContent = ""
    if (!rows.length) return

    var list = document.createElement("ol")
    list.className = "diagnostics-cache-list"
    list.setAttribute("aria-label", "最近请求缓存明细")
    rows.forEach(function (entry) {
      var item = document.createElement("li")
      var header = document.createElement("div")
      header.className = "diagnostics-cache-record-head"
      var time = document.createElement("time")
      time.textContent = formatTimestamp(entry.timestamp)
      if (entry.timestamp) time.dateTime = entry.timestamp
      var provider = document.createElement("span")
      provider.textContent = entry.provider === "unknown" ? "渠道未知" : entry.provider
      header.appendChild(time)
      header.appendChild(provider)

      var display = getRequestCacheDisplay(entry)
      var values = document.createElement("dl")
      values.className = "diagnostics-cache-record-stats"
      ;[["缓存读取 Token", display.read], ["命中率", display.hitRate]].forEach(function (field) {
        var group = document.createElement("div")
        var term = document.createElement("dt")
        var value = document.createElement("dd")
        term.textContent = field[0]
        value.textContent = field[1]
        group.appendChild(term)
        group.appendChild(value)
        values.appendChild(group)
      })
      item.appendChild(header)
      item.appendChild(values)
      list.appendChild(item)
    })
    listHost.appendChild(list)
  }

  function renderDiagnosticsList() {
    var logs = state.diagnostics
    var list = $("diagnosticsList")
    list.textContent = ""
    var scopeFilter = $("diagnosticsScopeOnly")
    scopeFilter.disabled = state.scope === GLOBAL_SCOPE
    if (scopeFilter.disabled) scopeFilter.checked = false
    var entries = filterDiagnosticEntries(logs.entries, {
      currentScopeOnly: scopeFilter.checked,
      scope: state.scope,
      eventKind: $("diagnosticsEventFilter").value,
      search: $("diagnosticsSearch").value,
    })
    var page = getDiagnosticPage(entries, logs.page)
    logs.page = page.page
    $("logsPagination").hidden = page.pages < 2
    $("previousLogsPage").setAttribute("aria-disabled", String(page.page === 0))
    $("nextLogsPage").setAttribute("aria-disabled", String(page.page >= page.pages - 1))
    $("logsPageLabel").textContent = "第 " + (page.page + 1) + " / " + page.pages + " 页"
    var status = logs.loading ? "正在读取诊断记录…" : logs.error
    if (!status && logs.loaded) {
      status = entries.length
        ? "匹配 " + entries.length + " 条（已载入 " + logs.entries.length + " 条）· 每页 10 条 · " + (logs.truncated ? "仅扫描日志文件尾部" : "已读取可用日志")
        : logs.entries.length === 0
          ? getDiagnosticSourceEmptyMessage(logs.sources)
          : "没有符合当前搜索和筛选条件的记录。请清除筛选或更改关键词。"
    }
    if (logs.lastUpdated && !logs.loading) {
      status += (logs.error ? " · 上次成功读取 " : " · 最后成功读取 ") + formatTimestamp(logs.lastUpdated)
    }
    $("diagnosticsStatus").textContent = status || "点击「刷新数据」读取最近记录。"
    if (logs.error) $("diagnosticsStatus").dataset.tone = "error"
    else $("diagnosticsStatus").removeAttribute("data-tone")
    page.entries.forEach(function (entry) {
      var report = entry.report
      var item = document.createElement("li")
      var details = document.createElement("details")
      details.className = "fold-panel diagnostic-entry"
      var summary = document.createElement("summary")
      var time = document.createElement("time")
      time.textContent = formatTimestamp(entry.timestamp)
      time.title = entry.timestamp || "时间未知"
      if (entry.timestamp) time.dateTime = entry.timestamp.replace(" ", "T")
      var provider = document.createElement("span")
      provider.className = "diagnostic-provider"
      provider.textContent = report.provider === "global" ? "全局" : report.provider
      var event = document.createElement("span")
      event.className = "diagnostic-event"
      event.dataset.tone = report.failed ? "error" : report.folded ? "success" : "normal"
      event.textContent = diagnosticEvent(report)
      summary.appendChild(time)
      summary.appendChild(provider)
      summary.appendChild(event)
      var measured = report.metrics || {}
      var counts = document.createElement("span")
      counts.className = "diagnostic-counts"
      counts.textContent = "轮次 " + diagnosticMetric(measured.rawVisibleTurns, measured.finalVisibleTurns) + " · 步数 " + diagnosticMetric(measured.rawSteps, measured.finalVisibleSteps)
      summary.appendChild(counts)
      var body = document.createElement("div")
      body.className = "fold-body"
      var metrics = document.createElement("dl")
      metrics.className = "diagnostic-metrics"
      var fields = [
        ["协议", report.protocol || "—"],
        ["可见轮次", diagnosticMetric(measured.rawVisibleTurns, measured.finalVisibleTurns)],
        [report.stepCountMode === "tool-calls" ? "工具调用" : "模型输出段", diagnosticMetric(measured.rawSteps, measured.finalVisibleSteps)],
        ["会话切换", report.sessionKeyRotated ? "是" : "否"],
        ["省略旧附件", String(report.archivedMediaOmitted || 0)],
        ["历史分代", report.generationTag || "—"],
      ]
      if (report.textCompactionMarker) {
        fields.push(["压缩识别", report.textCompactionMarker])
      }
      if (Number.isSafeInteger(report.encryptedCompactionCount) && report.encryptedCompactionCount > 0) {
        fields.push(["加密压缩屏障", String(report.encryptedCompactionCount)])
      }
      if (isObj(report.responseUsage) && Number.isSafeInteger(report.responseUsage.cacheReadTokens)) {
        fields.push(["响应缓存读取", formatRequestTokens(report.responseUsage.cacheReadTokens)])
      }
      fields.forEach(function (field) {
        var term = document.createElement("dt")
        var value = document.createElement("dd")
        term.textContent = field[0]
        value.textContent = field[1]
        metrics.appendChild(term)
        metrics.appendChild(value)
      })
      var raw = document.createElement("pre")
      raw.className = "json-box"
      raw.textContent = JSON.stringify(report, null, 2)
      raw.tabIndex = 0
      raw.setAttribute("role", "region")
      raw.setAttribute("aria-label", "原始诊断 JSON")
      var rawDetails = document.createElement("details")
      rawDetails.className = "diagnostic-raw"
      var rawSummary = document.createElement("summary")
      rawSummary.textContent = "查看原始诊断 JSON"
      var rawNote = document.createElement("p")
      rawNote.className = "hint"
      rawNote.textContent = "显示完整诊断记录字段；常用计数已在上方用中文整理。"
      rawDetails.appendChild(rawSummary)
      rawDetails.appendChild(rawNote)
      rawDetails.appendChild(raw)
      body.appendChild(metrics)
      body.appendChild(rawDetails)
      details.appendChild(summary)
      details.appendChild(body)
      item.appendChild(details)
      list.appendChild(item)
    })
  }

  function renderDiagnostics() {
    var logs = state.diagnostics
    $("refreshDiagnosticsButton").setAttribute("aria-busy", String(logs.loading))
    $("refreshDiagnosticsButton").textContent = logs.loading ? "正在读取…" : "刷新数据"
    $("refreshPerformanceButton").setAttribute("aria-busy", String(logs.loading))
    $("refreshPerformanceButton").textContent = logs.loading ? "正在读取…" : "刷新数据"
    $("refreshLogsButton").setAttribute("aria-busy", String(logs.loading))
    $("refreshLogsButton").textContent = logs.loading ? "正在读取…" : "刷新日志"
    $("dashboardPanel").setAttribute("aria-busy", String(logs.loading))
    $("diagnosticsPanel").setAttribute("aria-busy", String(logs.loading))
    renderDiagnosticsLatest(logs)
    renderDiagnosticOverview(latestDiagnosticEntry(logs.entries, state.scope), logs)
    renderDashboardStatus()
    renderDiagnosticChart()
    renderRequestPerformance()
    renderDiagnosticCacheSummary()
    renderPerformanceView()
    renderDiagnosticsList()
  }

  async function refreshDiagnostics() {
    if (state.diagnostics.loading) return
    var token = document.querySelector('meta[name="session-rollover-token"]')
    if (!token) {
      setPageServiceHealth("offline")
      state.diagnostics.error = globalThis.sessionRolloverServiceError || "日志服务未连接。请在 Magpie 中重新打开插件页；若刚升级插件，请重新启用后再试。配置功能仍可正常使用。"
      state.performance.stale = state.performance.available
      renderDiagnostics()
      return
    }
    state.diagnostics.loading = true
    state.diagnostics.error = null
    renderDiagnostics()
    var controller = new AbortController()
    var timer = setTimeout(function () { controller.abort() }, 8000)
    try {
      if (!(await checkPageService())) {
        throw new Error("后台数据服务未连接。重新打开插件页可尝试唤醒服务。")
      }
      var response = await fetch(new URL("api/diagnostics", location.href), { headers: { "X-Session-Rollover-Read": token.content }, signal: controller.signal })
      if (response.status === 403) {
        if (!state.dirty && !state.recovery && !state.diagnostics.reloadingForToken) {
          state.diagnostics.reloadingForToken = true
          location.reload()
          return
        }
        if (state.dirty || state.recovery) {
          throw new Error("后台服务已重启并更新读取凭证。请先保存或放弃未保存的配置草稿，再刷新页面重新连接。")
        }
      }
      if (!response.ok) throw new Error("日志服务返回 " + response.status + "，请重试或重新打开插件页。")
      var result = await response.json()
      if (!isObj(result) || !Array.isArray(result.entries)) throw new Error("日志数据格式不正确，请重新打开插件页。")
      state.diagnostics.entries = result.entries.slice(0, 200)
      state.diagnostics.page = 0
      state.diagnostics.truncated = result.truncated
      state.diagnostics.sources = Number.isSafeInteger(result.sources) && result.sources >= 0 ? result.sources : null
      state.diagnostics.loaded = true
      state.diagnostics.error = typeof result.diagnosticError === "string" ? result.diagnosticError : null
      if (!state.diagnostics.error) state.diagnostics.lastUpdated = new Date().toISOString()
      var performance = isObj(result.performance) ? result.performance : { error: "当前日志服务尚未提供请求表现，请重新启用插件并重开页面。" }
      state.performance = performance.error ? Object.assign({}, state.performance, { error: performance.error, stale: state.performance.available }) : {
        entries: Array.isArray(performance.entries) ? performance.entries.slice(0, 500) : [],
        available: performance.available === true,
        truncated: performance.truncated === true,
        error: null,
        stale: false,
        lastUpdated: performance.available === true ? new Date().toISOString() : null,
      }
    } catch (error) {
      state.diagnostics.error = error.name === "AbortError" ? "日志读取超时，请点击刷新重试。" : error.message
      state.performance.stale = state.performance.available
      if (state.diagnostics.loaded) state.diagnostics.error += " 仍显示上次成功读取的记录。"
    } finally {
      clearTimeout(timer)
      state.diagnostics.loading = false
      renderDiagnostics()
    }
  }

  function syncDerivedTurnsFromInput() {
    if (!state.automaticWatermarks.turns) return
    var maxTurns = readNumberInput("wmMaxTurns")
    if (!Number.isSafeInteger(maxTurns) || maxTurns < 2) return
    var derived = deriveTurnWatermarks(maxTurns)
    $("wmTriggerTurns").value = derived.triggerTurns
    $("wmChunkTurns").value = derived.chunkTurns
    $("wmKeepRecentTurns").value = derived.keepRecentTurns
  }

  function syncDerivedStepsFromInput() {
    if (!state.automaticWatermarks.steps) return
    var maxSteps = readNumberInput("wmMaxSteps")
    if (!Number.isSafeInteger(maxSteps) || maxSteps < 2) return
    var derived = deriveStepWatermarks(maxSteps)
    $("wmTriggerSteps").value = derived.triggerSteps
    $("wmChunkSteps").value = derived.chunkSteps
    $("wmKeepRecentSteps").value = derived.keepRecentSteps
  }

  function handleFormInteraction(ev) {
    if (state.saving || state.loading || state.recovery) return
    var target = ev && ev.target
    if (target && ["providerSelect", "promptPresetLanguage", "promptPresetLength"].includes(target.id)) return
    if (ev && ev.type === "change") state.revealValidation = true
    if (target && target.id === "wmMaxTurns") {
      syncDerivedTurnsFromInput()
    } else if (target && target.id === "wmMaxSteps") {
      syncDerivedStepsFromInput()
    } else if (target && ["wmTriggerTurns", "wmChunkTurns", "wmKeepRecentTurns"].includes(target.id)) {
      state.automaticWatermarks.turns = isAutomaticWatermarkGroup(readFormPolicy().watermarks, "turns")
    } else if (target && ["wmTriggerSteps", "wmChunkSteps", "wmKeepRecentSteps"].includes(target.id)) {
      state.automaticWatermarks.steps = isAutomaticWatermarkGroup(readFormPolicy().watermarks, "steps")
    } else if (target && target.id === "ccTriggerInputTokens") {
      var parsedTok = readNumberInput("ccTriggerInputTokens")
      if (Number.isSafeInteger(parsedTok) && parsedTok >= 1000 && parsedTok <= 10000000) {
        target.dataset.lastValid = String(parsedTok)
      }
    }
    commitFormToDoc()
  }

  function bindEvents() {
    $("providerSearch").addEventListener("input", function () { renderProviderSelect() })
    $("providerSearch").addEventListener("keydown", function (event) {
      if (event.key !== "Enter" || event.isComposing) return
      var select = $("providerSelect")
      var query = $("providerSearch").value.trim().toLocaleLowerCase()
      if (!query) return
      var firstMatch = Array.from(select.options).find(function (opt) {
        return opt.value !== GLOBAL_SCOPE && opt.dataset.matched === "true"
      })
      if (firstMatch) {
        event.preventDefault()
        if (state.scope === firstMatch.value) {
          announceStatus("当前已在渠道 " + scopeLabel(firstMatch.value))
          return
        }
        state.copyTargets = []
        state.scope = firstMatch.value
        state.notice = null
        state.diagnostics.page = 0
        renderAll()
        announceStatus("已切换至渠道 " + scopeLabel(firstMatch.value))
      }
    })
    if ($("jumpToProviderCopyBtn")) {
      $("jumpToProviderCopyBtn").addEventListener("click", function () {
        var panel = $("providerCopyPanel")
        if (!panel || panel.hidden) return
        panel.open = true
        panel.scrollIntoView({ block: "center" })
        var target = $("providerCopySearch") || $("providerCopySelectAll")
        if (target && !target.disabled) target.focus({ preventScroll: true })
      })
    }
    if ($("retryProvidersBtn")) {
      $("retryProvidersBtn").addEventListener("click", function () { loadProviders() })
    }
    if (typeof globalThis.matchMedia === "function" && globalThis.matchMedia("(pointer: fine)").matches) {
      $("providerSearch").placeholder = "按渠道 ID 或名称筛选（按 / 聚焦，回车选中首项）"
    }
    $("retryDraftBackupButton").addEventListener("click", async function () {
      if (state.saving || state.loading || state.recovery) return
      if (state.draftReadFailed) {
        state.loading = true
        updateDerivedUi()
        await readStoredDrafts()
        state.loading = false
        updateDerivedUi()
        return
      }
      lastDraftSignature = undefined
      schedulePersistDraft(true)
      updateDerivedUi()
    })
    $("draftRecoverySelect").addEventListener("change", function (event) {
      state.recovery = state.recoveryOptions[Number(event.target.value)] || state.recovery
      renderDraftRecovery()
    })
    addEventListener("hashchange", navigatePage)
    addEventListener("popstate", navigatePage)
    document.querySelectorAll(".page-nav a, a.diagnostics-link, a[href='#performancePanel']").forEach(function (link) {
      link.addEventListener("click", function (event) {
        event.preventDefault()
        navigateToView(link.hash, true)
      })
    })
    $("providerCopySelectAll").addEventListener("click", function () {
      $("providerCopyList").querySelectorAll('.provider-copy-option:not([hidden]) input[type="checkbox"]').forEach(function (input) { input.checked = true })
      state.copyTargets = Array.from($("providerCopyList").querySelectorAll('input[type="checkbox"]:checked')).map(function (input) { return input.value })
      updateProviderCopyControls()
    })
    $("providerCopyClear").addEventListener("click", function () {
      $("providerCopyList").querySelectorAll('input[type="checkbox"]').forEach(function (input) { input.checked = false })
      state.copyTargets = []
      updateProviderCopyControls()
    })
    $("providerCopyList").addEventListener("change", function () {
      state.copyTargets = Array.from($("providerCopyList").querySelectorAll('input[type="checkbox"]:checked')).map(function (input) { return input.value })
      updateProviderCopyControls()
    })
    $("providerCopySearch").addEventListener("input", filterProviderCopyTargets)
    $("copyProviderSettingsButton").addEventListener("click", function () {
      if (state.saving || state.loading || state.scope === GLOBAL_SCOPE) return
      state.copyDialogTargets = Array.from($("providerCopyList").querySelectorAll('input[type="checkbox"]:checked')).map(function (input) { return input.value })
      if (!state.copyDialogTargets.length) return
      state.copySource = state.scope
      var source = mergePolicy(state.doc, state.doc.providers[state.copySource] || null)
      var sourceName = (state.providers.find(function (item) { return item.id === state.copySource }) || {}).name || state.copySource
      var sourceMode = source.watermarks.stepCountMode === "tool-calls" ? "工具调用数" : "AI 输出段"
      var modeDesc = (source.mode || "fold") === "client-compact"
        ? "客户端原生压缩（目标 " + formatTokenCount(source.clientCompact.targetTokens) + " tokens" + (source.clientCompact.triggerInputTokens >= 1000 ? " / 满 " + formatTokenCount(source.clientCompact.triggerInputTokens) + " tokens 触发" : "") + "）"
        : "历史折叠"
      $("providerCopyDialogPreview").textContent = "来源策略：" + (source.enabled ? "已启用" : "未启用") + " · " + modeDesc + " · " + source.watermarks.maxTurns + " 轮 / " + source.watermarks.maxSteps + " 步 · " + sourceMode + "计数 · " + source.protocols.join("、")
      $("providerCopyDialogTargets").textContent = "来源“" + sourceName + "”将复制到：" + state.copyDialogTargets.map(function (id) {
        var target = state.providers.find(function (item) { return item.id === id })
        return target && target.name && target.name !== id ? id + "（" + target.name + "）" : id
      }).join("、")
      $("providerCopyDialog").returnValue = ""
      $("providerCopyDialog").showModal()
    })
    $("providerCopyDialog").addEventListener("close", function () {
      var dialog = $("providerCopyDialog")
      var result = dialog.returnValue
      dialog.returnValue = ""
      if (result !== "copy" || !state.copySource || state.copySource !== state.scope) {
        state.copyDialogTargets = []
        state.copySource = null
        return
      }
      var source = mergePolicy(state.doc, state.doc.providers[state.copySource] || null)
      var prevDoc = clone(state.doc)
      var prevScope = state.scope
      state.copyDialogTargets.forEach(function (id) {
        state.doc.providers[id] = copyProviderPolicy(state.doc, source, state.doc.providers[id], state.doc.providers[state.copySource])
      })
      pushUndo("撤销批量复制", prevDoc, prevScope)
      var copiedNames = state.copyDialogTargets.map(scopeLabel).join("、")
      state.copyTargets = []
      state.copyDialogTargets = []
      state.copySource = null
      state.notice = { text: "已复制到 " + copiedNames + " 的草稿（可点击「撤销批量复制」回退，或在上方待保存列表切换核对）；保存后生效。", tone: "success", footer: "渠道草稿已更新，尚未保存" }
      renderAll()
      if ($("draftChanges")) $("draftChanges").open = true
      $("providerCopySelectAll").focus({ preventScroll: true })
    })
    $("providerSelect").addEventListener("change", function (ev) {
      if (state.saving || state.loading) return
      if (state.scope !== ev.target.value) state.copyTargets = []
      state.scope = ev.target.value
      state.notice = null
      state.diagnostics.page = 0
      renderAll()
    })

    $("removeProviderBtn").addEventListener("click", function () {
      requestScopeAction("remove")
    })

    $("resetScopeButton").addEventListener("click", function () {
      requestScopeAction("reset")
    })
    $("scopeActionDialog").addEventListener("close", function () {
      var dialog = $("scopeActionDialog")
      var action = state.scopeAction
      state.scopeAction = null
      var result = dialog.returnValue
      dialog.returnValue = ""
      if (!action || result !== "confirm") return
      applyScopeAction(action)
    })
    $("undoScopeButton").addEventListener("click", function () {
      if (!state.undoStack.length || state.saving || state.loading) return
      var entry = state.undoStack.pop()
      state.doc = entry.doc
      state.scope = entry.scope
      state.notice = { text: "已执行「" + entry.label + "」，恢复到操作前的草稿。", tone: "success" }
      renderAll()
      $("providerSelect").focus()
    })
    $("restoreDraftButton").addEventListener("click", function () {
      if (!state.recovery || state.saving || state.loading) return
      state.recoveredDraftId = draftStorage.kind === "service" ? state.recovery.storedId : null
      state.recoveredDraftValue = state.recovery.storedValue
      state.doc = normalizeDocument(state.recovery.doc)
      state.scope = state.recovery.scope
      state.recovery = null
      clearUndo()
      state.revealValidation = Boolean(getDocumentValidation(state.doc))
      state.notice = { text: "已恢复未保存草稿；请检查后保存，尚未写入 Magpie。", tone: "success" }
      navigateToView("#settingsPanel")
      renderAll()
      $("providerSelect").focus()
    })
    $("discardStoredDraftButton").addEventListener("click", async function () {
      if (state.saving || state.loading) return
      var selectedRecovery = state.recovery
      state.loading = true
      updateDerivedUi()
      try {
        var removed = await draftStorage.remove(selectedRecovery && selectedRecovery.storedId, selectedRecovery && selectedRecovery.storedValue)
        if (!removed) {
          await readStoredDrafts()
          state.loading = false
          state.notice = { text: "草稿已在其他页面更新，已保留并重新读取，请重新选择。", tone: "error" }
          updateDerivedUi()
          return
        }
      } catch {
        state.loading = false
        state.notice = { text: "丢弃备份失败，原草稿仍保留，请重试。", tone: "error" }
        updateDerivedUi()
        return
      }
      state.loading = false
      state.recoveryOptions = state.recoveryOptions.filter(function (draft) { return draft !== selectedRecovery })
      state.recovery = state.recoveryOptions[0] || null
      schedulePersistDraft()
      state.notice = { text: "已丢弃旧草稿，继续使用 Magpie 中的配置。", tone: "success" }
      updateDerivedUi()
      $("providerSelect").focus()
    })

    $("autoDeriveWmBtn").addEventListener("click", function () {
      if (state.saving || state.loading || !state.configLoaded) return
      var prevDoc = clone(state.doc)
      var prevScope = state.scope
      var rawTurns = readNumberInput("wmMaxTurns")
      var rawSteps = readNumberInput("wmMaxSteps")
      var safeTurns = Number.isSafeInteger(rawTurns) && rawTurns >= 2 ? rawTurns : DEFAULTS.watermarks.maxTurns
      var safeSteps = Number.isSafeInteger(rawSteps) && rawSteps >= 2 ? rawSteps : DEFAULTS.watermarks.maxSteps
      var derived = deriveWatermarksFromLimits(safeTurns, safeSteps)
      $("wmMaxTurns").value = derived.maxTurns
      $("wmTriggerTurns").value = derived.triggerTurns
      $("wmChunkTurns").value = derived.chunkTurns
      $("wmKeepRecentTurns").value = derived.keepRecentTurns
      $("wmMaxSteps").value = derived.maxSteps
      $("wmTriggerSteps").value = derived.triggerSteps
      $("wmChunkSteps").value = derived.chunkSteps
      $("wmKeepRecentSteps").value = derived.keepRecentSteps
      state.automaticWatermarks = { turns: true, steps: true }
      commitFormToDoc({ skipManualUndo: true })
      if (configSignature(prevDoc) !== configSignature(state.doc)) {
        pushUndo("撤销重算时机", prevDoc, prevScope)
        state.notice = { text: "已按当前上限重算触发与打包比例（步数算法与档案容量保持不变，可撤销）。", tone: "success" }
        updateDerivedUi()
      }
    })

    document.querySelectorAll(".token-preset-btn[data-token-preset]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        if (state.saving || state.loading || !state.configLoaded) return
        var val = Number(btn.dataset.tokenPreset)
        if (!Number.isSafeInteger(val) || val < 1000) return
        var toggle = $("ccEnableTokenTrigger")
        var tokenInput = $("ccTriggerInputTokens")
        toggle.checked = true
        tokenInput.disabled = false
        if (tokenInput.closest(".client-compact-token-input")) {
          tokenInput.closest(".client-compact-token-input").dataset.disabled = "false"
        }
        if ($("tokenPresetLabel")) $("tokenPresetLabel").textContent = "快选："
        tokenInput.value = String(val)
        tokenInput.dataset.lastValid = String(val)
        commitFormToDoc()
        announceStatus("已开启按上下文大小触发，阈值设为 " + formatTokenCount(val) + " tokens")
      })
    })

    document.querySelectorAll(".preset-btn[data-preset]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        if (state.saving || state.loading) return
        var preset = PRESETS[btn.dataset.preset]
        if (!preset) return
        var prevDoc = clone(state.doc)
        var prevScope = state.scope
        $("wmMaxTurns").value = preset.maxTurns
        $("wmTriggerTurns").value = preset.triggerTurns
        $("wmChunkTurns").value = preset.chunkTurns
        $("wmKeepRecentTurns").value = preset.keepRecentTurns
        $("wmMaxSteps").value = preset.maxSteps
        $("wmTriggerSteps").value = preset.triggerSteps
        $("wmChunkSteps").value = preset.chunkSteps
        $("wmKeepRecentSteps").value = preset.keepRecentSteps
        state.automaticWatermarks = { turns: true, steps: true }
        commitFormToDoc({ skipManualUndo: true })
        if (configSignature(prevDoc) !== configSignature(state.doc)) {
          pushUndo("撤销套用预设", prevDoc, prevScope)
          state.notice = { text: "已套用预设（" + preset.maxTurns + " 轮 / " + preset.maxSteps + " 步，可撤销）；保存后生效。", tone: "success" }
          updateDerivedUi()
        }
        announceStatus("已套用预设：上限 " + preset.maxTurns + " 轮 / " + preset.maxSteps + " 步")
      })
    })

    function applyPromptPreset() {
      if (state.saving || state.loading) return
      var key = promptPresetKey($("promptPresetLanguage").value, $("promptPresetLength").value)
      var preset = ARCHIVE_PROMPT_PRESETS[key]
      if (!preset) return
      var prevDoc = clone(state.doc)
      var prevScope = state.scope
      $("promptSettingsPanel").dataset.promptPreset = key
      $("archiveWholeTurnNote").value = preset.wholeTurnNote
      $("archiveIntraTurnNote").value = preset.intraTurnNote
      $("archiveAckTemplate").value = preset.ackTemplate
      commitFormToDoc({ skipManualUndo: true })
      if (configSignature(prevDoc) !== configSignature(state.doc)) {
        pushUndo("撤销提示词更改", prevDoc, prevScope)
        state.notice = { text: "已切换折叠提示词预设（可点击「撤销提示词更改」恢复）；保存后生效。", tone: "success" }
        updateDerivedUi()
      }
    }
    $("promptPresetLanguage").addEventListener("change", applyPromptPreset)
    $("promptPresetLength").addEventListener("change", applyPromptPreset)

    $("resetPromptPresetBtn").addEventListener("click", function () {
      if (state.saving || state.loading) return
      var key = $("promptSettingsPanel").dataset.promptPreset
      var preset = ARCHIVE_PROMPT_PRESETS[key] || ARCHIVE_PROMPT_PRESETS["zh-default"]
      var prevDoc = clone(state.doc)
      var prevScope = state.scope
      $("archiveWholeTurnNote").value = preset.wholeTurnNote
      $("archiveIntraTurnNote").value = preset.intraTurnNote
      $("archiveAckTemplate").value = preset.ackTemplate
      commitFormToDoc({ skipManualUndo: true })
      if (configSignature(prevDoc) !== configSignature(state.doc)) {
        pushUndo("撤销提示词更改", prevDoc, prevScope)
        state.notice = { text: "已恢复预设折叠提示词（可点击「撤销提示词更改」恢复）；保存后生效。", tone: "success" }
        updateDerivedUi()
      }
    })

    $("optEnabled").addEventListener("change", function () {
      if (state.saving || state.loading) return
      announceStatus($("optEnabled").checked ? "已开启当前范围的防超限策略（保存后生效）" : "已关闭当前范围的防超限策略，下方参数作为预配置保留")
    })

    $("formFieldset").addEventListener("input", handleFormInteraction)
    $("formFieldset").addEventListener("change", handleFormInteraction)
    $("formFieldset").addEventListener("focusout", function (event) {
      if (event.target.matches("input, select, textarea") && !state.saving && !state.loading) {
        state.revealValidation = true
        updateDerivedUi()
      }
    })

    $("ccEnableTokenTrigger").addEventListener("change", function () {
      if (state.saving || state.loading) return
      var enabled = $("ccEnableTokenTrigger").checked
      var tokenInput = $("ccTriggerInputTokens")
      tokenInput.disabled = !enabled
      if (tokenInput.closest(".client-compact-token-input")) {
        tokenInput.closest(".client-compact-token-input").dataset.disabled = String(!enabled)
      }
      if ($("tokenPresetLabel")) {
        $("tokenPresetLabel").textContent = enabled ? "快选：" : "快选并启用："
      }
      if (enabled) {
        var curVal = Number(tokenInput.value)
        var validCur = Number.isSafeInteger(curVal) && curVal >= 1000 && curVal <= 10000000
        if (!validCur) {
          tokenInput.value = tokenInput.dataset.lastValid || "20000"
        } else {
          tokenInput.dataset.lastValid = String(curVal)
        }
      } else {
        var prevVal = Number(tokenInput.value)
        if (Number.isSafeInteger(prevVal) && prevVal >= 1000 && prevVal <= 10000000) {
          tokenInput.dataset.lastValid = String(prevVal)
        }
        tokenInput.value = ""
      }
      commitFormToDoc()
      announceStatus(enabled ? "已开启按上下文大小触发，当前阈值 " + formatTokenCount(Number(tokenInput.value)) + " tokens" : "已关闭按上下文大小触发")
    })

    $("ccResetModelTargetsBtn").addEventListener("click", function () {
      requestScopeAction("clearModelTargets")
    })

    document.querySelectorAll('input[name="rolloverMode"]').forEach(function (radio) {
      radio.addEventListener("change", function () {
        if (!radio.checked) return
        var isCc = radio.value === "client-compact"
        if ($("modeAnnouncer")) {
          $("modeAnnouncer").textContent = isCc
            ? "已切换到客户端原生压缩模式，已隐藏历史折叠专属设置并显示上下文大小触发选项。"
            : "已切换到历史折叠模式，已显示历史档案、折叠提示词与会话切换设置。"
        }
      })
    })

    document.addEventListener("keydown", function (event) {
      if ((event.metaKey || event.ctrlKey) && !event.altKey && String(event.key || "").toLowerCase() === "s") {
        if (state.view !== "settingsPanel") return
        event.preventDefault()
        if (state.validationError) {
          locateValidationError()
        } else if (!$("saveBottomButton").disabled) {
          saveOptions()
        } else if (!state.dirty) {
          announceStatus("当前无待保存更改")
        }
        return
      }
      if (event.key === "/" && !event.metaKey && !event.ctrlKey && !event.altKey && !event.isComposing) {
        var activeEl = document.activeElement
        if (activeEl && (activeEl.matches("input, textarea, select") || activeEl.isContentEditable)) return
        if (document.querySelector("dialog[open]")) return
        var searchTarget = state.view === "settingsPanel" ? $("providerSearch") : state.view === "diagnosticsPanel" ? $("diagnosticsSearch") : null
        if (searchTarget && !searchTarget.disabled && !searchTarget.closest("[hidden]")) {
          event.preventDefault()
          searchTarget.focus()
        }
      }
    })

    $("saveBottomButton").addEventListener("click", saveOptions)
    function requestReload() {
      if (state.saving || state.loading) return
      if (!state.dirty) { loadAll(); return }
      var scopesEl = $("discardDraftScopes")
      if (scopesEl) {
        scopesEl.hidden = state.changedScopes.length === 0
        scopesEl.textContent = state.changedScopes.length
          ? "将丢弃以下范围的草稿：" + state.changedScopes.map(scopeLabel).join("、")
          : ""
      }
      $("discardDraftDialog").returnValue = ""
      $("discardDraftDialog").showModal()
    }
    $("reloadButton").addEventListener("click", requestReload)
    $("discardEditsButton").addEventListener("click", requestReload)
    $("discardDraftDialog").addEventListener("close", function () {
      var discard = $("discardDraftDialog").returnValue === "discard"
      $("discardDraftDialog").returnValue = ""
      if (discard) loadAll()
    })
    $("jsonPreviewDetails").addEventListener("toggle", renderJsonPreview)
    $("locateErrorButton").addEventListener("click", locateValidationError)
    $("refreshDiagnosticsButton").addEventListener("click", refreshDiagnostics)
    $("refreshPerformanceButton").addEventListener("click", refreshDiagnostics)
    $("refreshLogsButton").addEventListener("click", refreshDiagnostics)
    $("wakeServiceButton").addEventListener("click", wakePageService)
    ;["diagnosticsScopeOnly", "diagnosticsEventFilter"].forEach(function (id) {
      $(id).addEventListener("change", function () { state.diagnostics.page = 0; renderDiagnosticsList() })
    })
    $("diagnosticsSearch").addEventListener("input", function () { state.diagnostics.page = 0; renderDiagnosticsList() })
    $("clearDiagnosticsFilters").addEventListener("click", function () {
      $("diagnosticsSearch").value = ""
      $("diagnosticsEventFilter").value = "all"
      $("diagnosticsScopeOnly").checked = false
      state.diagnostics.page = 0
      renderDiagnosticsList()
    })
    $("previousLogsPage").addEventListener("click", function () {
      if (this.getAttribute("aria-disabled") === "true") return
      state.diagnostics.page--
      renderDiagnosticsList()
    })
    $("nextLogsPage").addEventListener("click", function () {
      if (this.getAttribute("aria-disabled") === "true") return
      state.diagnostics.page++
      renderDiagnosticsList()
    })
    $("showLatencyChart").addEventListener("click", function () { state.performanceChart = "latency"; renderPerformanceView() })
    $("showErrorsChart").addEventListener("click", function () { state.performanceChart = "errors"; renderPerformanceView() })
    $("diagnosticsChartTurns").addEventListener("click", function () {
      state.diagnostics.chartKind = "turns"
      renderDiagnosticChart()
    })
    $("diagnosticsChartSteps").addEventListener("click", function () {
      state.diagnostics.chartKind = "steps"
      renderDiagnosticChart()
    })
  }

  async function loadProviders() {
    if (!globalThis.magpie || typeof globalThis.magpie.read !== "function") return
    try {
      var res = await globalThis.magpie.read("providers:list")
      var rows = Array.isArray(res) ? res : (res && Array.isArray(res.providers) ? res.providers : [])
      state.providers = rows
        .filter(function (row) { return row && typeof row.id === "string" && row.id.trim() })
        .map(function (row) {
          return {
            id: row.id,
            name: typeof row.name === "string" ? row.name : row.id,
            off: row.off === true || row.enabled === false || row.disabled === true,
          }
        })
      state.providersLoadFailed = false
      renderProviderSelect(true)
      renderPageView()
    } catch (error) {
      state.providersLoadFailed = true
      renderPageView()
      console.warn("session-rollover: providers:list unavailable", error)
    }
  }

  async function loadAll() {
    if (state.saving || state.loading) return
    state.loading = true
    $("saveBottomButton").disabled = true
    setConfigBusy()
    state.notice = null
    setFooterStatus("正在读取插件配置…")
    showBanner("", "")
    try {
      var raw = globalThis.magpie && globalThis.magpie.options
        ? await globalThis.magpie.options.get()
        : clone(DEFAULTS)
      state.doc = normalizeDocument(raw)
      state.savedSnapshot = JSON.stringify(state.doc)
      state.savedDoc = clone(state.doc)
      clearUndo()
      if (!state.configLoaded || state.draftReadFailed) await readStoredDrafts()
      state.configLoaded = true
      state.revealValidation = Boolean(getDocumentValidation(state.doc))
      renderAll()
      await loadProviders()
    } catch (error) {
      state.notice = { text: "读取配置失败，原有草稿未改动：" + (error && error.message ? error.message : String(error)), tone: "error", footer: "加载失败，草稿仍保留，可重新加载重试" }
    } finally {
      state.loading = false
      updateDerivedUi()
    }
  }

  async function saveOptions() {
    if (state.saving || state.loading || !state.configLoaded || state.validationError || state.recovery || state.draftReadFailed) return
    if (!globalThis.magpie || !globalThis.magpie.options) {
      state.notice = { text: "请在 Magpie 客户端内打开此页面以保存配置。", tone: "error", footer: "当前处于离线预览模式" }
      updateDerivedUi()
      return
    }
    state.saving = true
    state.notice = null
    var submitted = clone(state.doc)
    setConfigBusy()
    setSaveButtonsBusy(true)
    $("saveBottomButton").disabled = true
    setFooterStatus("正在保存至 Magpie…")
    try {
      var saved = await globalThis.magpie.options.set(submitted)
      state.doc = normalizeDocument(saved || submitted)
      state.savedSnapshot = JSON.stringify(state.doc)
      state.savedDoc = clone(state.doc)
      clearUndo()
      state.notice = { text: "配置已保存并热加载，下一条匹配请求将立即生效。", tone: "success", footer: "已保存" }
      state.saving = false
      renderAll()
    } catch (error) {
      state.notice = { text: "保存失败：" + (error && error.message ? error.message : String(error)), tone: "error", footer: "保存失败" }
      state.saving = false
      updateDerivedUi()
    } finally {
      state.saving = false
      setSaveButtonsBusy(false)
      updateDerivedUi()
    }
  }

  async function boot() {
    bindEvents()
    navigatePage()
    renderPageServiceHealth()
    checkPageService()
    startPageServiceHealthPolling()
    try {
      if (globalThis.magpie && globalThis.magpie.ready) {
        var theme = await globalThis.magpie.ready
        applyTheme(theme)
        if (typeof globalThis.magpie.onTheme === "function") {
          globalThis.magpie.onTheme(applyTheme)
        }
      }
      await loadAll()
      await refreshDiagnostics()
    } catch (error) {
      showBanner("初始化失败：" + (error && error.message ? error.message : String(error)), "error")
    }
  }

  boot()
})()
