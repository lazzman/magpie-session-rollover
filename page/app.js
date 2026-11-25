// Magpie 可视化配置页脚本（纯原生 JS，直接接入 Magpie 宿主页面桥接）
(function () {
  "use strict"

  var GLOBAL_SCOPE = "__global__"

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
    archive: {
      media: "omit-inline",
    },
    compaction: {
      detectClientCompaction: true,
      preserveCompactionItems: true,
      respectCompactEndpoint: true,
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
    maxTurns: "渠道轮次上限 (maxTurns)",
    triggerTurns: "第几轮开始打包 (triggerTurns)",
    chunkTurns: "每次打包最早几轮 (chunkTurns)",
    keepRecentTurns: "末尾保留最近几轮 (keepRecentTurns)",
    maxSteps: "渠道步数上限 (maxSteps)",
    triggerSteps: "第几步开始打包 (triggerSteps)",
    chunkSteps: "每次打包最早几步 (chunkSteps)",
    keepRecentSteps: "末尾保留最近几步 (keepRecentSteps)",
    maxArchiveChunks: "历史档案最多保留几个 (maxArchiveChunks)",
    maxArchiveBytes: "单个档案体积上限 (maxArchiveBytes)",
  }

  function clone(val) {
    return JSON.parse(JSON.stringify(val))
  }

  function isObj(val) {
    return val !== null && typeof val === "object" && !Array.isArray(val)
  }

  function mergePolicy(base, override) {
    var root = isObj(base) ? base : {}
    var ov = isObj(override) ? override : null
    return {
      enabled: ov && typeof ov.enabled === "boolean" ? ov.enabled : (typeof root.enabled === "boolean" ? root.enabled : DEFAULTS.enabled),
      log: ov && typeof ov.log === "boolean" ? ov.log : (typeof root.log === "boolean" ? root.log : DEFAULTS.log),
      protocols: Array.isArray(ov && ov.protocols) ? ov.protocols.slice() : (Array.isArray(root.protocols) ? root.protocols.slice() : DEFAULTS.protocols.slice()),
      agents: Array.isArray(ov && ov.agents) ? ov.agents.slice() : (Array.isArray(root.agents) ? root.agents.slice() : []),
      models: Array.isArray(ov && ov.models) ? ov.models.slice() : (Array.isArray(root.models) ? root.models.slice() : []),
      watermarks: Object.assign({}, DEFAULTS.watermarks, isObj(root.watermarks) ? root.watermarks : {}, isObj(ov && ov.watermarks) ? ov.watermarks : {}),
      archive: Object.assign({}, DEFAULTS.archive, isObj(root.archive) ? root.archive : {}, isObj(ov && ov.archive) ? ov.archive : {}),
      compaction: Object.assign({}, DEFAULTS.compaction, isObj(root.compaction) ? root.compaction : {}, isObj(ov && ov.compaction) ? ov.compaction : {}),
      sessionKey: Object.assign({}, DEFAULTS.sessionKey, isObj(root.sessionKey) ? root.sessionKey : {}, isObj(ov && ov.sessionKey) ? ov.sessionKey : {}),
      responses: Object.assign({}, DEFAULTS.responses, isObj(root.responses) ? root.responses : {}, isObj(ov && ov.responses) ? ov.responses : {}),
      anthropic: Object.assign({}, DEFAULTS.anthropic, isObj(root.anthropic) ? root.anthropic : {}, isObj(ov && ov.anthropic) ? ov.anthropic : {}),
    }
  }

  function isAdvancedWatermarksCustomized(wm) {
    if (!isObj(wm)) return false
    if (!Number.isSafeInteger(wm.maxTurns) || wm.maxTurns < 2) return false
    if (!Number.isSafeInteger(wm.maxSteps) || wm.maxSteps < 2) return false
    var rec = deriveWatermarksFromLimits(wm.maxTurns, wm.maxSteps)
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

  function matchPresetKey(wm) {
    if (!isObj(wm)) return null
    var keys = Object.keys(PRESETS)
    for (var idx = 0; idx < keys.length; idx++) {
      var name = keys[idx]
      var preset = PRESETS[name]
      if (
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

  function validateMergedPolicy(policy) {
    var wm = policy.watermarks
    if (wm.stepCountMode !== "model-turns" && wm.stepCountMode !== "tool-calls") {
      return "步数算法 (stepCountMode) 必须为 model-turns 或 tool-calls"
    }
    var intFields = [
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
    for (var idx = 0; idx < intFields.length; idx++) {
      var key = intFields[idx][0]
      var minVal = intFields[idx][1]
      if (!Number.isSafeInteger(wm[key]) || wm[key] < minVal) {
        return (WM_FIELD_LABELS[key] || ("watermarks." + key)) + " 必须为不小于 " + minVal + " 的整数"
      }
    }
    if (wm.triggerTurns > wm.maxTurns) return "第几轮开始打包 (triggerTurns) 不能大于渠道轮次上限 (maxTurns)"
    if (wm.keepRecentTurns >= wm.triggerTurns) return "末尾保留最近几轮 (keepRecentTurns) 必须小于第几轮开始打包 (triggerTurns)"
    if (wm.chunkTurns > wm.triggerTurns - wm.keepRecentTurns) {
      return "每次打包最早几轮 (chunkTurns) 不能超过「开始打包轮数 - 保留轮数」(" + (wm.triggerTurns - wm.keepRecentTurns) + ")"
    }
    if (wm.triggerSteps > wm.maxSteps) return "第几步开始打包 (triggerSteps) 不能大于渠道步数上限 (maxSteps)"
    if (wm.keepRecentSteps >= wm.triggerSteps) return "末尾保留最近几步 (keepRecentSteps) 必须小于第几步开始打包 (triggerSteps)"
    if (wm.chunkSteps > wm.triggerSteps - wm.keepRecentSteps) {
      return "每次打包最早几步 (chunkSteps) 不能超过「开始打包步数 - 保留步数」(" + (wm.triggerSteps - wm.keepRecentSteps) + ")"
    }
    var archiveMedia = policy.archive && policy.archive.media
    if (archiveMedia !== "omit-inline" && archiveMedia !== "omit" && archiveMedia !== "keep") {
      return "历史档案图片/文件处理策略 (archive.media) 必须为 omit-inline、omit 或 keep"
    }
    if (!Number.isSafeInteger(policy.sessionKey.maxKeyLength) || policy.sessionKey.maxKeyLength < 32 || policy.sessionKey.maxKeyLength > 256) {
      return "会话标识最大长度必须在 32 到 256 之间"
    }
    if (!Number.isSafeInteger(policy.sessionKey.hashLength) || policy.sessionKey.hashLength < 4 || policy.sessionKey.hashLength > 32) {
      return "起点指纹长度必须在 4 到 32 之间"
    }
    if (!Array.isArray(policy.protocols) || policy.protocols.length === 0) {
      return "请至少勾选一种适用协议"
    }
    return null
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

  // 供单元测试直接导入纯逻辑函数
  if (typeof globalThis !== "undefined") {
    globalThis.SessionRolloverPageLogic = {
      DEFAULTS: DEFAULTS,
      PRESETS: PRESETS,
      deriveTurnWatermarks: deriveTurnWatermarks,
      deriveStepWatermarks: deriveStepWatermarks,
      deriveWatermarksFromLimits: deriveWatermarksFromLimits,
      isAdvancedWatermarksCustomized: isAdvancedWatermarksCustomized,
      matchPresetKey: matchPresetKey,
      mergePolicy: mergePolicy,
      validateMergedPolicy: validateMergedPolicy,
      parseListInput: parseListInput,
    }
  }

  if (typeof document === "undefined") return

  var $ = function (id) { return document.getElementById(id) }

  var state = {
    doc: clone(DEFAULTS),
    savedSnapshot: "",
    scope: GLOBAL_SCOPE,
    providers: [],
    dirty: false,
    saving: false,
    validationError: null,
    notice: null,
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

  function setFooterStatus(text) {
    $("footerStatus").textContent = text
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

  function renderProviderSelect() {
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

    select.innerHTML = ""
    var globalOpt = document.createElement("option")
    globalOpt.value = GLOBAL_SCOPE
    globalOpt.textContent = "全局默认（" + (state.doc.enabled ? "已开启" : "已关闭") + "）"
    select.appendChild(globalOpt)

    Array.from(known.values())
      .sort(function (a, b) {
        var aCfg = Object.prototype.hasOwnProperty.call(state.doc.providers, a.id) ? 0 : 1
        var bCfg = Object.prototype.hasOwnProperty.call(state.doc.providers, b.id) ? 0 : 1
        if (aCfg !== bCfg) return aCfg - bCfg
        return a.id.localeCompare(b.id)
      })
      .forEach(function (item) {
        var opt = document.createElement("option")
        opt.value = item.id
        var hasOv = Object.prototype.hasOwnProperty.call(state.doc.providers, item.id)
        var ov = hasOv ? state.doc.providers[item.id] : null
        var tag = hasOv ? (ov && ov.enabled ? " · 独立已启用" : " · 独立已关闭") : ""
        var label = item.name && item.name !== item.id ? item.id + "（" + item.name + "）" : item.id
        opt.textContent = label + tag
        select.appendChild(opt)
      })

    select.value = state.scope
    renderConfiguredChips(known)
  }

  function renderConfiguredChips(known) {
    var wrap = $("configuredChips")
    wrap.innerHTML = ""
    var ids = Object.keys(state.doc.providers)
    if (ids.length === 0) return

    ids.forEach(function (id) {
      var info = known.get(id)
      var ov = state.doc.providers[id]
      var btn = document.createElement("button")
      btn.type = "button"
      btn.className = "chip"
      btn.dataset.active = state.scope === id ? "true" : "false"
      var dot = document.createElement("span")
      dot.className = "chip-dot"
      dot.dataset.on = ov && ov.enabled ? "true" : "false"
      var text = document.createElement("span")
      text.textContent = info && info.name && info.name !== id ? id + " · " + info.name : id
      btn.appendChild(dot)
      btn.appendChild(text)
      btn.addEventListener("click", function () {
        state.scope = id
        state.notice = null
        renderAll()
      })
      wrap.appendChild(btn)
    })
  }

  function renderPresetAndAdvancedState(wm) {
    var matched = matchPresetKey(wm)
    document.querySelectorAll(".preset-btn").forEach(function (btn) {
      btn.dataset.active = matched && btn.dataset.preset === matched ? "true" : "false"
    })
    $("wmCustomBadge").hidden = !isAdvancedWatermarksCustomized(wm)
  }

  function renderWatermarkPreview(policy) {
    var wm = policy.watermarks
    renderPresetAndAdvancedState(wm)

    var isModelTurns = wm.stepCountMode !== "tool-calls"
    $("stepModeHint").textContent = isModelTurns
      ? "AI 一次回复里并行调多个工具只算 1 步，文字回复和归档确认也各算 1 步，与绝大多数渠道的实际拦截口径一致。"
      : "按单条工具调用逐个计步（同一次并发调 5 个工具就算 5 步），普通文字回复不计入步数。"

    var turnsValid =
      Number.isSafeInteger(wm.maxTurns) && wm.maxTurns >= 2 &&
      Number.isSafeInteger(wm.triggerTurns) && wm.triggerTurns >= 2 &&
      Number.isSafeInteger(wm.chunkTurns) && wm.chunkTurns >= 1 &&
      Number.isSafeInteger(wm.keepRecentTurns) && wm.keepRecentTurns >= 1 &&
      wm.triggerTurns <= wm.maxTurns &&
      wm.keepRecentTurns < wm.triggerTurns &&
      wm.chunkTurns <= wm.triggerTurns - wm.keepRecentTurns

    if (turnsValid) {
      var keptAfterFirstFold = wm.triggerTurns - wm.chunkTurns
      var tChunkPct = Math.min(100, (wm.chunkTurns / wm.maxTurns) * 100)
      var tKeepPct = Math.min(100 - tChunkPct, (keptAfterFirstFold / wm.maxTurns) * 100)
      var tBufPct = Math.max(0, Math.min(100 - tChunkPct - tKeepPct, ((wm.maxTurns - wm.triggerTurns) / wm.maxTurns) * 100))
      $("turnBarChunk").style.width = tChunkPct.toFixed(1) + "%"
      $("turnBarKeep").style.width = tKeepPct.toFixed(1) + "%"
      $("turnBarBuffer").style.width = tBufPct.toFixed(1) + "%"
      $("turnMeterText").textContent = "发到第 " + wm.triggerTurns + " 轮自动打包 · 上限 " + wm.maxTurns + " 轮"
      var visibleAfterFirstFold = 1 + keptAfterFirstFold
      var turnKeepDesc = keptAfterFirstFold === wm.keepRecentTurns
        ? ("保留最近 " + keptAfterFirstFold + " 轮原样对话")
        : ("保留最近 " + keptAfterFirstFold + " 轮原样对话（至少保留 " + wm.keepRecentTurns + " 轮）")
      $("previewTurnSummary").textContent =
        "· 按轮次：你发的前 " + (wm.triggerTurns - 1) + " 条消息原样发送；发到第 " + wm.triggerTurns +
        " 轮时，自动把最早的 " + wm.chunkTurns + " 轮打包成 1 条历史档案，" + turnKeepDesc +
        "（上游此时只算 " + visibleAfterFirstFold + " 轮）。"
    } else {
      $("turnBarChunk").style.width = "0%"
      $("turnBarKeep").style.width = "0%"
      $("turnBarBuffer").style.width = "0%"
      $("turnMeterText").textContent = "等待填写有效的轮次上限"
      $("previewTurnSummary").textContent = "· 按轮次：请输入不小于 2 的有效轮次上限，系统会自动推算安全打包时机。"
    }

    var stepsValid =
      Number.isSafeInteger(wm.maxSteps) && wm.maxSteps >= 2 &&
      Number.isSafeInteger(wm.triggerSteps) && wm.triggerSteps >= 2 &&
      Number.isSafeInteger(wm.chunkSteps) && wm.chunkSteps >= 1 &&
      Number.isSafeInteger(wm.keepRecentSteps) && wm.keepRecentSteps >= 0 &&
      wm.triggerSteps <= wm.maxSteps &&
      wm.keepRecentSteps < wm.triggerSteps &&
      wm.chunkSteps <= wm.triggerSteps - wm.keepRecentSteps

    if (stepsValid) {
      var keptStepsAfterFirstFold = wm.triggerSteps - wm.chunkSteps
      var sChunkPct = Math.min(100, (wm.chunkSteps / wm.maxSteps) * 100)
      var sKeepPct = Math.min(100 - sChunkPct, (keptStepsAfterFirstFold / wm.maxSteps) * 100)
      var sBufPct = Math.max(0, Math.min(100 - sChunkPct - sKeepPct, ((wm.maxSteps - wm.triggerSteps) / wm.maxSteps) * 100))
      $("stepBarChunk").style.width = sChunkPct.toFixed(1) + "%"
      $("stepBarKeep").style.width = sKeepPct.toFixed(1) + "%"
      $("stepBarBuffer").style.width = sBufPct.toFixed(1) + "%"
      $("stepMeterText").textContent = isModelTurns
        ? ("AI 执行满 " + wm.triggerSteps + " 步自动打包 · 上限 " + wm.maxSteps + " 步")
        : ("调用满 " + wm.triggerSteps + " 次工具自动打包 · 上限 " + wm.maxSteps + " 次")
      var stepKeepUnit = isModelTurns ? "步" : "次"
      var stepKeepDesc = keptStepsAfterFirstFold === wm.keepRecentSteps
        ? ("保留最近 " + keptStepsAfterFirstFold + " " + stepKeepUnit + "原样上下文")
        : ("保留最近 " + keptStepsAfterFirstFold + " " + stepKeepUnit + "原样上下文（至少保留 " + wm.keepRecentSteps + " " + stepKeepUnit + "）")
      $("previewStepSummary").textContent = isModelTurns
        ? ("· 按步数：AI 累计干满 " + wm.triggerSteps + " 步（调工具或回复）时，自动把最早约 " + wm.chunkSteps +
          " 步的执行记录无损打包，" + stepKeepDesc + "；单轮内触发打包不会多算你的轮次。")
        : ("· 按步数（逐条工具模式）：累计调用满 " + wm.triggerSteps + " 次工具时，自动把最早约 " + wm.chunkSteps +
          " 次记录无损打包，" + stepKeepDesc + "。")
    } else {
      $("stepBarChunk").style.width = "0%"
      $("stepBarKeep").style.width = "0%"
      $("stepBarBuffer").style.width = "0%"
      $("stepMeterText").textContent = "等待填写有效的步数上限"
      $("previewStepSummary").textContent = "· 按步数：请输入不小于 2 的有效步数上限，系统会自动推算安全打包时机。"
    }
  }

  function renderFormFromPolicy(policy) {
    var isGlobal = state.scope === GLOBAL_SCOPE
    var hasOverride = !isGlobal && Object.prototype.hasOwnProperty.call(state.doc.providers, state.scope)

    $("scopeMeta").textContent = isGlobal
      ? "当前编辑：全局默认策略"
      : "当前编辑渠道：" + state.scope + (hasOverride ? "（已启用独立覆盖）" : "（当前继承全局，修改即创建覆盖）")
    $("overrideBadge").textContent = isGlobal ? "全局生效" : (hasOverride ? "独立覆盖" : "继承全局")
    $("removeProviderBtn").hidden = !hasOverride

    $("optEnabled").checked = !!policy.enabled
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
    $("wmMaxArchiveKB").value = Math.round((policy.watermarks.maxArchiveBytes || 0) / 1024)

    var archiveMediaMode = (policy.archive && policy.archive.media) || "omit-inline"
    var archiveMediaInputs = document.querySelectorAll('input[name="archiveMediaMode"]')
    archiveMediaInputs.forEach(function (input) {
      input.checked = input.value === archiveMediaMode
    })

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
    $("respPreserveInclude").checked = !!policy.responses.preserveEncryptedInclude

    $("anthTurnMode").value = policy.anthropic.turnCountMode || "logical"
    $("anthIncludeThinking").checked = !!policy.anthropic.includeThinkingInArchive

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
    var rotateEl = document.querySelector('input[name="rotateMode"]:checked')
    var kbVal = readNumberInput("wmMaxArchiveKB")
    var currentPolicy = getActivePolicy()

    return {
      enabled: $("optEnabled").checked,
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
        maxArchiveBytes: Number.isSafeInteger(kbVal) && kbVal >= 0 ? kbVal * 1024 : -1,
      },
      archive: {
        media: archiveMediaEl ? archiveMediaEl.value : "omit-inline",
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
        convertWebSearchOnFold: currentPolicy.responses.convertWebSearchOnFold !== false,
        preserveEncryptedInclude: $("respPreserveInclude").checked,
      },
      anthropic: {
        turnCountMode: $("anthTurnMode").value,
        includeThinkingInArchive: $("anthIncludeThinking").checked,
      },
    }
  }

  function validateEntireDoc() {
    var rootErr = validateMergedPolicy(mergePolicy(state.doc, null))
    if (rootErr) return "全局配置有误：" + rootErr
    var ids = Object.keys(state.doc.providers)
    for (var idx = 0; idx < ids.length; idx++) {
      var id = ids[idx]
      var err = validateMergedPolicy(mergePolicy(state.doc, state.doc.providers[id]))
      if (err) return "渠道 " + id + " 配置有误：" + err
    }
    return null
  }

  function updateDerivedUi() {
    var serialized = JSON.stringify(state.doc, null, 2)
    $("jsonPreview").textContent = serialized
    state.dirty = serialized !== state.savedSnapshot
    state.validationError = validateEntireDoc()

    var canSave = state.dirty && !state.saving && !state.validationError
    $("saveTopButton").disabled = !canSave
    $("saveBottomButton").disabled = !canSave
    $("resetScopeButton").disabled = state.saving

    if (state.validationError) {
      var activeErr = validateMergedPolicy(getActivePolicy())
      if (activeErr && /(triggerTurns|chunkTurns|keepRecentTurns|triggerSteps|chunkSteps|keepRecentSteps|maxArchiveChunks|maxArchiveBytes|stepCountMode)/.test(activeErr)) {
        $("wmAdvancedPanel").open = true
      }
      showBanner(state.validationError, "error")
      setFooterStatus("存在配置校验错误，修正后可保存")
    } else if (state.notice) {
      showBanner(state.notice.text, state.notice.tone)
      setFooterStatus(state.notice.footer || (state.dirty ? "有未保存更改，点击「保存配置」立即生效" : "配置已同步至 Magpie（保存后对下一条请求立即生效）"))
    } else if (state.dirty) {
      showBanner("", "")
      setFooterStatus("有未保存更改，点击「保存配置」立即生效")
    } else {
      showBanner("", "")
      setFooterStatus("配置已同步至 Magpie（保存后对下一条请求立即生效）")
    }
  }

  function setSaveButtonsBusy(isBusy) {
    [$("saveTopButton"), $("saveBottomButton")].forEach(function (button) {
      button.textContent = isBusy ? "正在保存…" : "保存配置"
      if (isBusy) button.setAttribute("aria-busy", "true")
      else button.removeAttribute("aria-busy")
    })
  }

  function commitFormToDoc() {
    state.notice = null
    var nextPolicy = readFormPolicy()
    if (state.scope === GLOBAL_SCOPE) {
      var providers = state.doc.providers
      var aliases = state.doc.aliases
      state.doc = Object.assign({}, nextPolicy, { providers: providers, aliases: aliases })
    } else {
      state.doc.providers[state.scope] = nextPolicy
    }
    renderProviderSelect()
    renderWatermarkPreview(nextPolicy)
    updateDerivedUi()
  }

  function renderAll() {
    renderProviderSelect()
    renderFormFromPolicy(getActivePolicy())
    updateDerivedUi()
  }

  function syncDerivedTurnsFromInput() {
    var maxTurns = readNumberInput("wmMaxTurns")
    if (!Number.isSafeInteger(maxTurns) || maxTurns < 2) return
    var derived = deriveTurnWatermarks(maxTurns)
    $("wmTriggerTurns").value = derived.triggerTurns
    $("wmChunkTurns").value = derived.chunkTurns
    $("wmKeepRecentTurns").value = derived.keepRecentTurns
  }

  function syncDerivedStepsFromInput() {
    var maxSteps = readNumberInput("wmMaxSteps")
    if (!Number.isSafeInteger(maxSteps) || maxSteps < 2) return
    var derived = deriveStepWatermarks(maxSteps)
    $("wmTriggerSteps").value = derived.triggerSteps
    $("wmChunkSteps").value = derived.chunkSteps
    $("wmKeepRecentSteps").value = derived.keepRecentSteps
  }

  function handleFormInteraction(ev) {
    var target = ev && ev.target
    if (target && (target.id === "providerSelect" || target.id === "customProviderInput")) return
    if (target && target.id === "wmMaxTurns") {
      syncDerivedTurnsFromInput()
    } else if (target && target.id === "wmMaxSteps") {
      syncDerivedStepsFromInput()
    }
    commitFormToDoc()
  }

  function bindEvents() {
    $("providerSelect").addEventListener("change", function (ev) {
      state.scope = ev.target.value
      state.notice = null
      renderAll()
    })

    $("addProviderBtn").addEventListener("click", function () {
      var rawId = $("customProviderInput").value.trim()
      if (!rawId) return
      state.notice = null
      if (!Object.prototype.hasOwnProperty.call(state.doc.providers, rawId)) {
        var next = mergePolicy(state.doc, null)
        next.enabled = true
        state.doc.providers[rawId] = next
      }
      $("customProviderInput").value = ""
      state.scope = rawId
      renderAll()
    })

    $("removeProviderBtn").addEventListener("click", function () {
      if (state.scope === GLOBAL_SCOPE) return
      state.notice = null
      delete state.doc.providers[state.scope]
      state.scope = GLOBAL_SCOPE
      renderAll()
    })

    $("resetScopeButton").addEventListener("click", function () {
      state.notice = null
      if (state.scope === GLOBAL_SCOPE) {
        var providers = state.doc.providers
        var aliases = state.doc.aliases
        state.doc = Object.assign({}, clone(DEFAULTS), { providers: providers, aliases: aliases })
      } else {
        var base = mergePolicy(state.doc, null)
        base.enabled = true
        state.doc.providers[state.scope] = base
      }
      renderAll()
    })

    $("autoDeriveWmBtn").addEventListener("click", function () {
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
      $("wmStepCountMode").value = DEFAULTS.watermarks.stepCountMode
      $("wmMaxArchiveChunks").value = DEFAULTS.watermarks.maxArchiveChunks
      $("wmMaxArchiveKB").value = Math.round(DEFAULTS.watermarks.maxArchiveBytes / 1024)
      commitFormToDoc()
    })

    document.querySelectorAll(".preset-btn").forEach(function (btn) {
      btn.addEventListener("click", function () {
        var preset = PRESETS[btn.dataset.preset]
        if (!preset) return
        $("wmMaxTurns").value = preset.maxTurns
        $("wmTriggerTurns").value = preset.triggerTurns
        $("wmChunkTurns").value = preset.chunkTurns
        $("wmKeepRecentTurns").value = preset.keepRecentTurns
        $("wmMaxSteps").value = preset.maxSteps
        $("wmTriggerSteps").value = preset.triggerSteps
        $("wmChunkSteps").value = preset.chunkSteps
        $("wmKeepRecentSteps").value = preset.keepRecentSteps
        commitFormToDoc()
      })
    })

    $("formFieldset").addEventListener("input", handleFormInteraction)
    $("formFieldset").addEventListener("change", handleFormInteraction)

    $("saveTopButton").addEventListener("click", saveOptions)
    $("saveBottomButton").addEventListener("click", saveOptions)
    $("reloadButton").addEventListener("click", loadAll)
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
      renderProviderSelect()
    } catch (error) {
      console.warn("session-rollover: providers:list unavailable", error)
    }
  }

  async function loadAll() {
    $("formFieldset").disabled = true
    state.notice = null
    setFooterStatus("正在读取插件配置…")
    showBanner("", "")
    try {
      var raw = globalThis.magpie && globalThis.magpie.options
        ? await globalThis.magpie.options.get()
        : clone(DEFAULTS)
      state.doc = normalizeDocument(raw)
      state.savedSnapshot = JSON.stringify(state.doc, null, 2)
      $("formFieldset").disabled = false
      renderAll()
      await loadProviders()
    } catch (error) {
      showBanner("读取 Magpie 配置失败：" + (error && error.message ? error.message : String(error)), "error")
      setFooterStatus("加载失败，可点击右上角「重新加载」")
    }
  }

  async function saveOptions() {
    if (state.saving || state.validationError) return
    if (!globalThis.magpie || !globalThis.magpie.options) {
      state.notice = { text: "请在 Magpie 客户端内打开此页面以保存配置。", tone: "error", footer: "当前处于离线预览模式" }
      updateDerivedUi()
      return
    }
    state.saving = true
    state.notice = null
    setSaveButtonsBusy(true)
    $("saveTopButton").disabled = true
    $("saveBottomButton").disabled = true
    setFooterStatus("正在保存至 Magpie…")
    try {
      var saved = await globalThis.magpie.options.set(clone(state.doc))
      state.doc = normalizeDocument(saved || state.doc)
      state.savedSnapshot = JSON.stringify(state.doc, null, 2)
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
    }
  }

  async function boot() {
    bindEvents()
    try {
      if (globalThis.magpie && globalThis.magpie.ready) {
        var theme = await globalThis.magpie.ready
        applyTheme(theme)
        if (typeof globalThis.magpie.onTheme === "function") {
          globalThis.magpie.onTheme(applyTheme)
        }
      }
      await loadAll()
    } catch (error) {
      showBanner("初始化失败：" + (error && error.message ? error.message : String(error)), "error")
    }
  }

  boot()
})()
