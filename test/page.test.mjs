import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import vm from "node:vm"
import { fileURLToPath } from "node:url"
import { ARCHIVE_PROMPT_PRESETS, DEFAULT_CONFIG, resolvePolicy, validatePolicy } from "../lib/config.js"

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

function loadPageLogic() {
  const src = fs.readFileSync(path.join(rootDir, "page/app.js"), "utf8")
  const sandbox = { globalThis: {}, console, URL, setTimeout, clearTimeout }
  vm.runInNewContext(src, sandbox)
  return sandbox.globalThis.SessionRolloverPageLogic
}

test("package.json 正确声明 magpie.page 与 providers:list 权限且静态资源完整存在", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, "package.json"), "utf8"))
  assert.equal(pkg.magpie.page.file, "page/index.html")
  assert.equal(pkg.magpie.page.icon, "page/icon.svg")
  assert.equal(pkg.magpie.page.titles.zh, "会话折叠")
  assert.ok(Array.isArray(pkg.magpie.permissions) && pkg.magpie.permissions.includes("providers:list"))
  assert.ok(pkg.files.includes("page"))

  assert.equal(pkg.main, "./page-service.js")
  assert.equal(pkg.magpie.page.service.port, 3491)
  assert.deepEqual(pkg.magpie.options.watermarks, JSON.parse(JSON.stringify(DEFAULT_CONFIG.watermarks)))
  assert.ok(pkg.files.includes("server"))
  for (const rel of ["page/index.html", "page/style.css", "page/app.js", "page/start.js", "page/icon.svg", "page-service.js", "server/page-service.js"]) {
    assert.ok(fs.existsSync(path.join(rootDir, rel)), "缺失配置页文件: " + rel)
  }
})

test("page/app.js 默认值、自动推算水位、预设与后端配置校验保持严格一致", () => {
  const logic = loadPageLogic()
  assert.ok(logic, "应导出纯逻辑校验对象")
  assert.equal(logic.validateMergedPolicy(logic.mergePolicy(logic.DEFAULTS, null)), null)

  // 前端默认水位与后端 DEFAULT_CONFIG.watermarks 必须完全一致
  assert.deepEqual(
    JSON.parse(JSON.stringify(logic.DEFAULTS.watermarks)),
    JSON.parse(JSON.stringify(DEFAULT_CONFIG.watermarks))
  )
  assert.deepEqual(
    JSON.parse(JSON.stringify(logic.DEFAULTS.archive)),
    JSON.parse(JSON.stringify(DEFAULT_CONFIG.archive))
  )
  assert.deepEqual(
    JSON.parse(JSON.stringify(logic.DEFAULTS.compaction)),
    JSON.parse(JSON.stringify(DEFAULT_CONFIG.compaction))
  )
  assert.equal(DEFAULT_CONFIG.compaction.respectCompactEndpoint, false)
  assert.deepEqual(
    JSON.parse(JSON.stringify(logic.ARCHIVE_PROMPT_PRESETS)),
    JSON.parse(JSON.stringify(ARCHIVE_PROMPT_PRESETS)),
    "前后端折叠提示词预设内容必须保持严格一致",
  )
  assert.deepEqual(
    [logic.DEFAULTS.watermarks.triggerTurns, logic.DEFAULTS.watermarks.chunkTurns],
    [18, 15],
  )
  assert.deepEqual(
    [logic.DEFAULTS.watermarks.triggerSteps, logic.DEFAULTS.watermarks.chunkSteps],
    [90, 75],
  )

  // 验证所有内置预设均合法、可反查命中且与后端校验一致
  for (const [name, preset] of Object.entries(logic.PRESETS)) {
    const merged = logic.mergePolicy(logic.DEFAULTS, { enabled: true, watermarks: preset })
    assert.equal(logic.validateMergedPolicy(merged), null, "预设 " + name + " 应合法")
    assert.equal(logic.matchPresetKey(merged.watermarks), name, "预设 " + name + " 应命中高亮状态")
    assert.equal(logic.isAdvancedWatermarksCustomized(merged.watermarks), false, "预设 " + name + " 不应标记为已自定义")
    const backend = resolvePolicy({ enabled: true, watermarks: preset })
    validatePolicy(backend, "preset." + name)
    assert.equal(backend.watermarks.maxTurns, preset.maxTurns)
    assert.equal(backend.watermarks.maxSteps, preset.maxSteps)
  }

  // 验证边界及常见上限自动推算值在前后端均合法
  for (const [maxTurns, maxSteps] of [
    [2, 2],
    [3, 3],
    [5, 10],
    [10, 50],
    [20, 100],
    [25, 120],
    [30, 150],
    [100, 500],
  ]) {
    const derived = logic.deriveWatermarksFromLimits(maxTurns, maxSteps)
    const merged = logic.mergePolicy(logic.DEFAULTS, { enabled: true, watermarks: derived })
    assert.equal(
      logic.validateMergedPolicy(merged),
      null,
      "自动推算上限 " + maxTurns + "/" + maxSteps + " 应合法"
    )
    assert.equal(
      logic.isAdvancedWatermarksCustomized(merged.watermarks),
      false,
      "自动推算上限 " + maxTurns + "/" + maxSteps + " 不应标记为已自定义"
    )
    const backend = resolvePolicy({ enabled: true, watermarks: derived })
    validatePolicy(backend, "derived." + maxTurns + "." + maxSteps)
    assert.equal(backend.watermarks.triggerTurns, derived.triggerTurns)
    assert.equal(backend.watermarks.triggerSteps, derived.triggerSteps)
  }

  // 自定义非预设上限应不命中预设按钮；仅当手动修改高级参数时才显示已自定义徽章
  const customDerived = logic.mergePolicy(logic.DEFAULTS, {
    watermarks: logic.deriveWatermarksFromLimits(25, 120),
  })
  assert.equal(logic.matchPresetKey(customDerived.watermarks), null)
  assert.equal(logic.isAdvancedWatermarksCustomized(customDerived.watermarks), false)

  const customTweaked = logic.mergePolicy(logic.DEFAULTS, {
    watermarks: { triggerTurns: 15 },
  })
  assert.equal(logic.isAdvancedWatermarksCustomized(customTweaked.watermarks), true)

  const customStepMode = logic.mergePolicy(logic.DEFAULTS, {
    watermarks: { stepCountMode: "tool-calls" },
  })
  assert.equal(logic.isAdvancedWatermarksCustomized(customStepMode.watermarks), true)

  // 验证非法水位、清空数字框与非法步数算法被拦截
  const bad = logic.mergePolicy(logic.DEFAULTS, {
    watermarks: { maxTurns: 20, triggerTurns: 16, chunkTurns: 15, keepRecentTurns: 3 },
  })
  assert.equal(logic.getPolicyValidation(bad).field, "wmChunkTurns")

  const tooManyTurns = logic.mergePolicy(logic.DEFAULTS, { watermarks: logic.deriveWatermarksFromLimits(1001, 100) })
  const tooManySteps = logic.mergePolicy(logic.DEFAULTS, { watermarks: logic.deriveWatermarksFromLimits(20, 10001) })
  assert.equal(logic.getPolicyValidation(tooManyTurns).field, "wmMaxTurns")
  assert.equal(logic.getPolicyValidation(tooManySteps).field, "wmMaxSteps")
  assert.equal(logic.validateMergedPolicy(logic.mergePolicy(logic.DEFAULTS, { watermarks: logic.deriveWatermarksFromLimits(1000, 10000) })), null)

  const emptyNum = logic.mergePolicy(logic.DEFAULTS, {
    watermarks: { maxTurns: NaN },
  })
  assert.ok(logic.validateMergedPolicy(emptyNum), "清空数字框 (NaN) 应返回中文错误")

  const badMode = logic.mergePolicy(logic.DEFAULTS, {
    watermarks: { stepCountMode: "unknown-mode" },
  })
  assert.ok(logic.validateMergedPolicy(badMode), "非法 stepCountMode 应返回中文错误")

  const badTriggerVsTarget = logic.mergePolicy(logic.DEFAULTS, {
    mode: "client-compact",
    clientCompact: { targetTokens: 20000, triggerInputTokens: 20000 },
  })
  assert.equal(logic.getPolicyValidation(badTriggerVsTarget).field, "ccTriggerInputTokens", "触发阈值大于等于目标用量应被拦截")

  // F1: 按模式隔离校验——隐藏字段不得阻断当前模式的合法配置
  const ccLowTrigger = logic.mergePolicy(logic.DEFAULTS, {
    mode: "client-compact",
    watermarks: { maxTurns: 20, triggerTurns: 2, keepRecentTurns: 3, maxSteps: 100, triggerSteps: 2, keepRecentSteps: 10, maxArchiveChunks: 99 },
  })
  assert.equal(logic.validateMergedPolicy(ccLowTrigger), null, "client-compact 模式下隐藏的折叠字段不应触发伪校验错误")

  const foldWithHiddenCcError = logic.mergePolicy(logic.DEFAULTS, {
    mode: "fold",
    clientCompact: { targetTokens: 20000, triggerInputTokens: 25000 },
  })
  assert.equal(logic.validateMergedPolicy(foldWithHiddenCcError), null, "fold 模式下隐藏的 clientCompact 字段不应触发伪校验错误")

  // F16: client-compact 模式下 isAdvancedWatermarksCustomized 仅检查可见的触发时机与步数算法
  const ccHiddenArchiveDiff = logic.mergePolicy(logic.DEFAULTS, {
    mode: "client-compact",
    watermarks: { maxArchiveChunks: 12, chunkTurns: 10, keepRecentTurns: 5 },
  })
  assert.equal(logic.isAdvancedWatermarksCustomized(ccHiddenArchiveDiff.watermarks, "client-compact"), false)
  assert.equal(logic.isAdvancedWatermarksCustomized(ccHiddenArchiveDiff.watermarks, "fold"), true)
  const ccVisibleTriggerDiff = logic.mergePolicy(logic.DEFAULTS, {
    mode: "client-compact",
    watermarks: { triggerTurns: 14 },
  })
  assert.equal(logic.isAdvancedWatermarksCustomized(ccVisibleTriggerDiff.watermarks, "client-compact"), true)

  const tooManyArchiveChunks = logic.mergePolicy(logic.DEFAULTS, {
    watermarks: { maxArchiveChunks: 33 },
  })
  assert.equal(logic.getPolicyValidation(tooManyArchiveChunks).field, "wmMaxArchiveChunks", "档案数超 32 应被拦截")

  const tooLargeArchiveBytes = logic.mergePolicy(logic.DEFAULTS, {
    watermarks: { maxArchiveBytes: 4097 * 1024 },
  })
  assert.equal(logic.getPolicyValidation(tooLargeArchiveBytes).field, "wmMaxArchiveKB", "档案体积超 4096 KB 应被拦截")

  assert.deepEqual(Array.from(logic.parseListInput("codex, claude-code\nopencode")), ["codex", "claude-code", "opencode"])
})

test("跨渠道校验能精确定位字段，日志时间适配短格式", () => {
  const logic = loadPageLogic()
  const invalid = logic.getDocumentValidation({
    ...JSON.parse(JSON.stringify(logic.DEFAULTS)),
    providers: { "test-provider": { enabled: true, watermarks: { maxTurns: 0 } } },
  })
  assert.equal(invalid.scope, "test-provider")
  assert.notEqual(invalid.scope, "__global__", "跨渠道校验错误应保留其原作用范围，供定位按钮选择跳转")
  assert.equal(invalid.field, "wmMaxTurns")
  assert.match(invalid.message, /test-provider/)
  assert.ok(logic.formatTimestamp("2026-11-25T12:34:56.000Z").length < 30)
  assert.ok(logic.formatTimestamp("2026-11-25 12:34:56").length < 30)
  assert.equal(logic.formatTimestamp("not a date"), "not a date")
})

test("诊断概览按当前范围取最近请求，并显示实际轮数、步数与折叠结果", () => {
  const logic = loadPageLogic()
  const latestOther = { timestamp: "2026-11-25 19:10:03", report: { provider: "provider-b" } }
  const latestCurrent = {
    timestamp: "2026-11-25 19:10:02",
    report: {
      provider: "provider-a",
      protocol: "responses",
      stepCountMode: "tool-calls",
      folded: true,
      sessionKeyRotated: true,
      generationTag: "g0t2s1",
      metrics: {
        rawVisibleTurns: 18,
        finalVisibleTurns: 4,
        rawSteps: 91,
        finalVisibleSteps: 7,
        archiveChunkCount: 3,
        intraTurnChunkCount: 2,
      },
    },
  }
  const olderCurrent = { timestamp: "2026-11-25 19:09:58", report: { provider: "provider-a" } }
  const entries = [latestOther, latestCurrent, olderCurrent]

  assert.equal(logic.latestDiagnosticEntry(entries, "provider-a"), latestCurrent)
  assert.equal(logic.latestDiagnosticEntry(entries, "__global__"), latestOther)
  assert.equal(logic.latestDiagnosticEntry([], "provider-a"), null)
  assert.deepEqual(
    JSON.parse(JSON.stringify(logic.getDiagnosticOverview(latestCurrent))),
    {
      provider: "provider-a",
      timestamp: "2026-11-25 19:10:02",
      protocol: "responses",
      turns: "18 → 4",
      stepLabel: "工具调用次数",
      steps: "91 → 7",
      folded: "已折叠",
      foldTone: "success",
      foldDetails: "整轮档案块 3 · 轮内步骤档案块 2",
      sessionKey: "已切换",
      generation: "g0t2s1",
    },
  )
})

test("请求仪表使用日志内的上限，旧日志降级为保留比例且缺失计数不伪装为零", () => {
  const logic = loadPageLogic()
  const report = {
    limits: { maxTurns: 20, triggerTurns: 18, maxSteps: 100, triggerSteps: 90 },
    metrics: { rawVisibleTurns: 18, finalVisibleTurns: 4, rawSteps: 248, finalVisibleSteps: 81 },
  }
  const gauge = logic.getDiagnosticGauge(report, "steps")
  assert.equal(gauge.beforeFill, 100)
  assert.equal(gauge.afterFill, 81)
  assert.equal(gauge.percentage, 81)
  assert.equal(gauge.limit, 100)
  assert.equal(gauge.trigger, 90)
  assert.equal(gauge.tone, "normal")
  const legacy = logic.getDiagnosticGauge({ metrics: report.metrics }, "steps")
  assert.equal(legacy.limit, null)
  assert.equal(legacy.percentage, 33)
  assert.equal(logic.getDiagnosticGauge({ metrics: { rawSteps: 0, finalVisibleSteps: 0 } }, "steps").percentage, null)
  assert.equal(logic.getDiagnosticGauge(null, "steps").after, null)
  assert.equal(logic.getDiagnosticGauge({ limits: report.limits, metrics: { rawSteps: 0, finalVisibleSteps: 0 } }, "steps").percentage, 0)
  assert.equal(logic.getDiagnosticGauge({ limits: report.limits, metrics: { rawSteps: 95, finalVisibleSteps: 91 } }, "steps").tone, "warning")
  const over = logic.getDiagnosticGauge({ limits: report.limits, metrics: { rawSteps: 125, finalVisibleSteps: 110 } }, "steps")
  assert.equal(over.tone, "error")
  assert.equal(over.percentage, 110)
  assert.equal(over.afterFill, 100)
})

test("请求对比图按范围与协议口径隔离，最多保留最近十二点且按时间正序展示", () => {
  const logic = loadPageLogic()
  const entries = Array.from({ length: 15 }, (_, index) => ({
    timestamp: "2026-11-25 19:10:" + String(59 - index).padStart(2, "0"),
    report: { provider: "p1", protocol: "responses", stepCountMode: "model-turns", turnCountMode: "logical", metrics: { rawVisibleTurns: 20 - index, finalVisibleTurns: 4, rawSteps: 248 - index, finalVisibleSteps: 81 } },
  }))
  entries.splice(1, 0, { report: { ...entries[0].report, provider: "p2" } })
  entries.splice(2, 0, { report: { ...entries[0].report, stepCountMode: "tool-calls" } })
  entries.splice(3, 0, { report: { ...entries[0].report, protocol: "anthropic" } })
  entries.splice(4, 0, { report: { ...entries[0].report, metrics: {} } })
  const trend = logic.getDiagnosticTrend(entries, "p1", "steps")
  assert.equal(trend.points.length, 12)
  assert.equal(trend.points[0].before, 237)
  assert.equal(trend.points[11].before, 248)
  assert.equal(trend.max, 250)
  assert.ok(trend.points.every((point) => point.provider === "p1"))
  assert.equal(logic.getDiagnosticTrend([], "p1", "turns").points.length, 0)

  // 小奇数峰值应规整为偶数刻度，避免 Y 轴中线出现 0.5 / 1.5 轮小数
  for (const peak of [1, 3, 15]) {
    const smallTrend = logic.getDiagnosticTrend([
      {
        timestamp: "2026-11-25 19:10:00",
        report: { provider: "p1", protocol: "responses", turnCountMode: "logical", metrics: { rawVisibleTurns: peak, finalVisibleTurns: peak } },
      },
    ], "p1", "turns")
    assert.equal(smallTrend.max % 2, 0, "峰值 " + peak + " 的坐标轴上限应为偶数整数")
    assert.ok(smallTrend.max >= peak)
  }

  // 渠道覆盖稀疏差异保存：仅持久化与全局不同的字段，保留全局继承
  const baseDoc = JSON.parse(JSON.stringify(logic.DEFAULTS))
  const enabledOnly = logic.mergePolicy(baseDoc, { enabled: true })
  assert.deepEqual(
    JSON.parse(JSON.stringify(logic.buildSparseProviderOverride(baseDoc, enabledOnly))),
    { enabled: true },
  )
  const customMedia = logic.mergePolicy(baseDoc, { enabled: true, archive: { media: "keep" }, responses: { convertWebSearchOnFold: false } })
  assert.deepEqual(
    JSON.parse(JSON.stringify(logic.buildSparseProviderOverride(baseDoc, customMedia))),
    { enabled: true, archive: { media: "keep" }, responses: { convertWebSearchOnFold: false } },
  )

  const sourceOverride = {
    enabled: true,
    customSourceField: { keep: true },
    customProviderField: { value: "source" },
  }
  const copied = logic.copyProviderPolicy(baseDoc, customMedia, {
    enabled: false,
    watermarks: { customWatermark: "keep" },
    archive: { prompts: { customPromptField: "keep" } },
    customProviderField: { value: "target" },
  }, sourceOverride)
  assert.deepEqual(JSON.parse(JSON.stringify(copied)), {
    enabled: true,
    archive: { media: "keep", prompts: { customPromptField: "keep" } },
    responses: { convertWebSearchOnFold: false },
    watermarks: { customWatermark: "keep" },
    customProviderField: { value: "target" },
    customSourceField: { keep: true },
  })
  assert.deepEqual(
    JSON.parse(JSON.stringify(logic.copyProviderPolicy(baseDoc, customMedia, copied, sourceOverride))),
    JSON.parse(JSON.stringify(copied)),
    "反复复制同一策略应保持幂等",
  )

  // 全局自定义提示词后，单渠道切到英文预设不应串入全局中文自定义文案，且稀疏保存可精确还原
  const customGlobalDoc = logic.mergePolicy(baseDoc, {
    archive: {
      promptPreset: "zh-default",
      prompts: { wholeTurnNote: "全局中文说明" },
    },
  })
  const enProviderPolicy = logic.mergePolicy(customGlobalDoc, { enabled: true, archive: { promptPreset: "en-default" } })
  assert.equal(enProviderPolicy.archive.promptPreset, "en-default")
  assert.equal(enProviderPolicy.archive.prompts.wholeTurnNote, "")
  assert.equal(logic.isArchivePromptsCustomized(enProviderPolicy.archive), false)
  const sparseEn = JSON.parse(JSON.stringify(logic.buildSparseProviderOverride(customGlobalDoc, enProviderPolicy)))
  assert.deepEqual(sparseEn, { enabled: true, archive: { promptPreset: "en-default" } })
  for (const [language, length, preset] of [
    ["zh", "standard", "zh-default"],
    ["zh", "concise", "zh-concise"],
    ["en", "standard", "en-default"],
    ["en", "concise", "en-concise"],
    ["bilingual", "standard", "bilingual"],
  ]) {
    assert.equal(logic.promptPresetKey(language, length), preset, "提示词语言和长度应映射到预设 " + preset)
  }
  assert.deepEqual(
    JSON.parse(JSON.stringify(logic.mergePolicy(customGlobalDoc, sparseEn).archive)),
    JSON.parse(JSON.stringify(enProviderPolicy.archive)),
  )

  const badTagPolicy = logic.mergePolicy(baseDoc, { archive: { prompts: { wholeTurnNote: "包含 </archived_history>" } } })
  const badTagErr = logic.getPolicyValidation(badTagPolicy)
  assert.equal(badTagErr && badTagErr.field, "archiveWholeTurnNote")
  assert.match(badTagErr.message, /不能包含外层归档标签/)
})

test("请求表现按渠道统计成功率、耗时与错误分布，取消和未知结果不进入分母", () => {
  const logic = loadPageLogic()
  const entries = [
    { timestamp: "2026-11-25T11:10:09Z", provider: "p1", outcome: "unknown", durationMs: null, cacheUnknown: true },
    { timestamp: "2026-11-25T11:10:08Z", provider: "p1", outcome: "success", durationMs: 0, cacheReadTokens: 60, cachePromptTokens: 200 },
    { timestamp: "2026-11-25T11:10:07Z", provider: "p1", outcome: "failure", errorCategory: "rate-limit", durationMs: 2000, cacheReadTokens: 20, cachePromptTokens: 100 },
    { timestamp: "2026-11-25T11:10:06Z", provider: "p1", outcome: "canceled", durationMs: 5000 },
    { timestamp: "2026-11-25T11:10:05Z", provider: "p2", outcome: "failure", errorCategory: "auth", durationMs: 1000, cacheReadTokens: 900, cachePromptTokens: 1000 },
  ]
  const summary = logic.summarizeRequestMetrics(entries, "p1")
  assert.equal(summary.total, 4)
  assert.equal(summary.successRate, 50)
  assert.equal(summary.failure, 1)
  assert.equal(summary.canceled, 1)
  assert.equal(summary.unknown, 1)
  assert.equal(summary.durationCount, 3)
  assert.equal(summary.latestMs, null)
  assert.equal(summary.averageMs, 7000 / 3)
  assert.equal(summary.p95Ms, 5000)
  assert.equal(summary.trend[0].durationMs, 5000)
  assert.equal(summary.categories.find((category) => category.key === "rate-limit").count, 1)
  assert.equal(summary.categories.find((category) => category.key === "auth").count, 0)
  assert.equal(summary.cacheReadTokens, 80)
  assert.equal(summary.cachePromptTokens, 300)
  assert.equal(summary.cacheHitRate, 80 / 300 * 100)
  assert.equal(summary.cacheMetricsCount, 2)
  assert.equal(summary.cacheUnknownCount, 1)
  assert.deepEqual(
    JSON.parse(JSON.stringify(logic.getRequestCacheDisplay({ cacheReadTokens: 80, cachePromptTokens: 300 }))),
    { read: "80", hitRate: "26.7%" },
  )
  assert.deepEqual(
    JSON.parse(JSON.stringify(logic.getRequestCacheDisplay({ cacheUnknown: true }))),
    { read: "未报告", hitRate: "未报告" },
  )
  assert.equal(logic.summarizeRequestMetrics(entries, "__global__").failure, 2)
  assert.equal(logic.summarizeRequestMetrics(entries, "__global__").cacheReadTokens, 980)
  assert.equal(logic.summarizeRequestMetrics([], "p1").successRate, null)
  assert.equal(logic.summarizeRequestMetrics([], "p1").cacheReadTokens, null)
  assert.equal(logic.summarizeRequestMetrics([{ provider: "p1", cacheUnknown: true }], "p1").cacheHitRate, null)
  assert.equal(logic.formatRequestTokens(12345), "12,345")
  assert.equal(logic.formatRequestTokens(null), "暂无数据")
  assert.equal(logic.summarizeRequestMetrics([entries[3]], "p1").successRate, null)
  assert.equal(logic.formatRequestDuration(null), "—")
  assert.equal(logic.formatRequestDuration(0), "0 ms")
  assert.equal(logic.formatRequestDuration(1500), "1.5 s")
})

test("请求表现页提供可按渠道查看的缓存读取 Token、命中率和口径说明", () => {
  const html = fs.readFileSync(path.join(rootDir, "page/index.html"), "utf8")
  for (const id of ["requestCacheReadTokens", "requestCacheHitRate", "requestCacheMeter", "requestCacheNote"]) {
    assert.ok(html.includes('id="' + id + '"'), "页面缺少缓存统计元素: " + id)
  }
  assert.match(html, /作用渠道/)
  assert.match(html, /缓存读取 Token/)
})

test("日志页显示按渠道汇总的请求缓存和最近请求明细，并说明不与折叠记录逐条关联", () => {
  const html = fs.readFileSync(path.join(rootDir, "page/index.html"), "utf8")
  for (const id of ["diagnosticsCacheReadTokens", "diagnosticsCacheHitRate", "diagnosticsCacheNote", "diagnosticsCacheDetails", "diagnosticsCacheRows"]) {
    assert.ok(html.includes('id="' + id + '"'), "日志页缺少请求缓存元素: " + id)
  }
  assert.match(html, /Magpie 用量记录/)
  assert.match(html, /不逐条配对/)
  assert.match(html, /仅看上方所选渠道/)
})

test("耗时趋势最多二十个样本，P95 使用全量耗时样本的最近秩且缺失不当作零", () => {
  const logic = loadPageLogic()
  const entries = Array.from({ length: 30 }, (_, index) => ({
    timestamp: "2026-11-25T11:10:" + String(59 - index).padStart(2, "0") + "Z", provider: "p1", outcome: "success", durationMs: index * 1000,
  }))
  const snapshot = JSON.stringify(entries)
  const summary = logic.summarizeRequestMetrics(entries, "p1")
  assert.equal(summary.trend.length, 20)
  assert.equal(summary.trend.at(-1).durationMs, 0)
  assert.equal(summary.p95Ms, 28000)
  assert.equal(summary.averageMs, 14500)
  assert.equal(summary.successRate, 100)
  assert.equal(JSON.stringify(entries), snapshot)
})

test("页面导航默认显示仪表盘，请求表现、配置与日志独立且支持直接链接", () => {
  const logic = loadPageLogic()
  assert.equal(logic.resolvePageView(""), "dashboardPanel")
  assert.equal(logic.resolvePageView("#dashboardPanel"), "dashboardPanel")
  assert.equal(logic.resolvePageView("#settingsPanel"), "settingsPanel")
  assert.equal(logic.resolvePageView("#performancePanel"), "performancePanel")
  assert.equal(logic.resolvePageView("#performanceErrorsView"), "performancePanel")
  assert.equal(logic.resolvePageView("#formFieldset"), "settingsPanel")
  assert.equal(logic.resolvePageView("#diagnosticsPanel"), "diagnosticsPanel")
  assert.equal(logic.resolvePageView("#diagnosticsChart"), "diagnosticsPanel")
  assert.equal(logic.resolvePageView("#unknown"), "dashboardPanel")
  const html = fs.readFileSync(path.join(rootDir, "page/index.html"), "utf8")
  assert.ok(html.includes('href="#dashboardPanel" aria-current="page"'))
  assert.match(html, /id="settingsPanel"[^>]*hidden/)
  assert.match(html, /id="performancePanel"[^>]*hidden/)
  assert.match(html, /id="diagnosticsPanel"[^>]*hidden/)
  assert.ok(html.indexOf('id="providerSelect"') < html.indexOf('id="settingsPanel"'), "渠道选择应在四视图共用区域")
  assert.ok(html.indexOf('id="performancePanel"') < html.indexOf('id="requestPerformancePanel"'), "请求表现图应独立成页")
  assert.ok(html.indexOf('id="requestPerformancePanel"') < html.indexOf('id="diagnosticsPanel"'), "表现图应与历史日志独立")
  assert.ok(html.indexOf('id="diagnosticsChartHeading"') > html.indexOf('id="diagnosticsPanel"'), "历史对比应归入日志视图")
  assert.match(html, /id="performanceErrorsView"[^>]*hidden/)
  assert.ok(html.includes('id="settingsDirtyMark"'), "跨视图仍应提示未保存配置")
  assert.ok(html.includes('id="dashboardSuccessRate"'), "仪表盘应显示当前范围成功率摘要")
  assert.ok(html.includes('id="dashboardLatestDuration"'), "仪表盘应显示最近请求耗时摘要")
})

test("日志每页最多十条，筛选减少样本时页码收敛，空态不产生多余页面", () => {
  const logic = loadPageLogic()
  const rows = Array.from({ length: 25 }, (_, index) => index)
  const first = logic.getDiagnosticPage(rows, 0)
  assert.equal(first.entries.length, 10)
  assert.equal(first.pages, 3)
  assert.equal(first.entries[0], 0)
  assert.equal(logic.getDiagnosticPage(rows, 1).entries[0], 10)
  const last = logic.getDiagnosticPage(rows, 20)
  assert.equal(last.page, 2)
  assert.equal(last.entries.length, 5)
  assert.equal(last.total, 25)
  assert.equal(logic.getDiagnosticPage(rows.slice(0, 3), 2).page, 0)
  assert.equal(logic.getDiagnosticPage([], 1).pages, 1)
  assert.equal(logic.getDiagnosticPage([], 1).entries.length, 0)
})

test("后台服务健康检查只认可本插件服务的健康响应", () => {
  const logic = loadPageLogic()
  assert.equal(logic.isPageServiceHealthy(true, { service: "magpie-session-rollover", version: 1 }), true)
  assert.equal(logic.isPageServiceHealthy(false, { service: "magpie-session-rollover", version: 1 }), false)
  assert.equal(logic.isPageServiceHealthy(true, { service: "other", version: 1 }), false)
  assert.equal(logic.isPageServiceHealthy(true, { service: "magpie-session-rollover", version: 2 }), false)
  assert.equal(logic.isPageServiceHealthy(true, null), false)
  assert.equal(logic.resolvePageServiceRoot("http://127.0.0.1:3491/index.html", null, true), "http://127.0.0.1:3491/")
  assert.equal(logic.resolvePageServiceRoot("http://[::1]:3491/index.html", null, false), "http://127.0.0.1:3491/")
  assert.equal(logic.resolvePageServiceRoot("http://1270.0.1:3491/index.html", null, false), null)
  assert.equal(
    logic.resolvePageServiceRoot("http://magpie.local/plugin/page.html", "http://magpie.local/proxy/service/", false),
    "http://magpie.local/proxy/service/",
  )
  assert.equal(logic.resolvePageServiceRoot("https://magpie.example/plugin/page.html", null, false), null)
  assert.equal(
    logic.resolvePageServiceWakeUrl("http://magpie.local/plugin/page.html", null, false),
    "http://magpie.local/plugin/page.html",
  )
  assert.equal(
    logic.resolvePageServiceWakeUrl("http://magpie.local/plugin/page.html", "http://magpie.local/proxy/service/", false),
    "http://magpie.local/proxy/service/",
  )
  assert.equal(logic.resolvePageServiceTarget("http://127.0.0.1:3491/"), "http://127.0.0.1:3491/index.html")
  assert.equal(logic.resolvePageServiceTarget("https://magpie.example/proxy/service/"), "https://magpie.example/proxy/service/index.html")
  assert.equal(logic.resolvePageServiceTarget("javascript:alert(1)"), null)
  assert.equal(logic.resolvePageServiceTarget(null), null)
})

test("健康检查的挂起请求触发超时并明确返回离线状态", async () => {
  const logic = loadPageLogic()
  let expired = false
  const result = await logic.withTimeout(new Promise(() => {}), 5, () => { expired = true })
  assert.deepEqual(JSON.parse(JSON.stringify(result)), { timedOut: true, value: false })
  assert.equal(expired, true)
})

test("日志筛选组合支持渠道、事件、异常和大小写不敏感搜索", () => {
  const logic = loadPageLogic()
  const entries = [
    { timestamp: "2026-11-26T10:00:00Z", report: { provider: "coding", protocol: "responses", folded: true } },
    { timestamp: "2026-11-26T10:01:00Z", report: { provider: "coding", protocol: "anthropic", failed: true, error: "Gateway timeout" } },
    { timestamp: "2026-11-26T10:02:00Z", report: { provider: "design", protocol: "chat", sessionKeyRotated: true } },
    { timestamp: "2026-11-26T10:03:00Z", report: { provider: "design", protocol: "chat", skipped: true } },
  ]
  const snapshot = JSON.stringify(entries)

  assert.equal(logic.filterDiagnosticEntries(entries, {}).length, 4)
  assert.deepEqual(
    JSON.parse(JSON.stringify(logic.filterDiagnosticEntries(entries, { currentScopeOnly: true, scope: "coding" }))),
    entries.slice(0, 2),
  )
  assert.deepEqual(
    JSON.parse(JSON.stringify(logic.filterDiagnosticEntries(entries, { eventKind: "events" }))),
    [entries[0], entries[2]],
  )
  assert.deepEqual(
    JSON.parse(JSON.stringify(logic.filterDiagnosticEntries(entries, { eventKind: "errors" }))),
    [entries[1]],
  )
  assert.deepEqual(
    JSON.parse(JSON.stringify(logic.filterDiagnosticEntries(entries, { search: "GATEWAY TIMEOUT" }))),
    [entries[1]],
  )
  assert.equal(JSON.stringify(entries), snapshot, "筛选不应修改原始日志数据")
})

test("日志页空状态区分未找到日志文件、无诊断记录和旧服务", () => {
  const logic = loadPageLogic()
  assert.match(logic.getDiagnosticSourceEmptyMessage(0), /找不到 Magpie 日志文件/)
  assert.match(logic.getDiagnosticSourceEmptyMessage(1), /已找到 Magpie 日志文件/)
  assert.match(logic.getDiagnosticSourceEmptyMessage(null), /暂无匹配记录/)
})

test("渠道配置保留下拉选择入口，移除手动输入与添加按钮及其绑定", () => {
  const html = fs.readFileSync(path.join(rootDir, "page/index.html"), "utf8")
  const app = fs.readFileSync(path.join(rootDir, "page/app.js"), "utf8")
  const css = fs.readFileSync(path.join(rootDir, "page/style.css"), "utf8")
  assert.ok(html.includes('id="providerSelect"'), "下拉选择渠道入口应保留")
  assert.ok(html.includes('id="removeProviderBtn"'), "已有渠道配置仍应允许移除")
  assert.ok(html.includes("选择渠道 → 开启策略 → 保存"), "应说明选择渠道后直接配置的路径")
  for (const removed of ["customProviderInput", "addProviderBtn", "manual-provider-row"]) {
    assert.ok(![html, app, css].some((source) => source.includes(removed)), "不应残留手动添加入口或引用：" + removed)
  }
})

test("页面所有下拉框统一使用原生选择控件与系统箭头，不叠加自定义双箭头", () => {
  const html = fs.readFileSync(path.join(rootDir, "page/index.html"), "utf8")
  const css = fs.readFileSync(path.join(rootDir, "page/style.css"), "utf8")
  const selects = Array.from(html.matchAll(/<select\b[^>]*id="([^"]+)"/g), (match) => match[1])
  assert.deepEqual(selects, ["draftRecoverySelect", "providerSelect", "wmStepCountMode", "promptPresetLanguage", "promptPresetLength", "anthTurnMode", "diagnosticsEventFilter"])
  assert.ok(!html.includes('class="chevron"'), "不应再叠加自定义 SVG .chevron 箭头以免 WebView 出现双箭头")
  assert.ok(!html.includes('class="select-wrap"'), "不应残留 .select-wrap 自定义箭头包装")
  assert.match(css, /\.scope-bar > \.scope-select-field\s*\{\s*flex: 1\.4 1 260px;/, "渠道栏的编辑范围字段应保持横向伸展与对齐")
  assert.ok(html.includes('<label for="providerSelect" id="providerSelectLabel">编辑范围</label>'), "编辑范围下拉框应有可见标签")
})

test("page/index.html 包含概念速览、折叠高级微调区及 app.js 引用的全部 DOM 元素 ID", () => {
  const html = fs.readFileSync(path.join(rootDir, "page/index.html"), "utf8")
  const app = fs.readFileSync(path.join(rootDir, "page/app.js"), "utf8")
  const css = fs.readFileSync(path.join(rootDir, "page/style.css"), "utf8")
  const referencedIds = new Set()
  for (const match of app.matchAll(/\$\("([A-Za-z0-9_-]+)"\)/g)) {
    referencedIds.add(match[1])
  }
  assert.ok(referencedIds.size >= 30, "应绑定足够的配置控件 ID")
  for (const id of referencedIds) {
    assert.ok(html.includes('id="' + id + '"'), "page/index.html 缺失元素 id=" + id)
  }
  const logic = loadPageLogic()
  assert.ok(html.includes('class="concept-guide"'), "page/index.html 应包含一轮/一步概念速览卡")
  assert.ok(html.includes('id="wmAdvancedPanel"'), "page/index.html 应将高级水位微调参数默认折叠")
  for (const mode of ["omit-inline", "omit", "keep"]) {
    assert.ok(
      html.includes('name="archiveMediaMode" value="' + mode + '"'),
      "page/index.html 应提供归档媒体策略 " + mode,
    )
  }
  for (const [language, length, preset] of [
    ["zh", "standard", "zh-default"],
    ["zh", "concise", "zh-concise"],
    ["en", "standard", "en-default"],
    ["en", "concise", "en-concise"],
    ["bilingual", "standard", "bilingual"],
  ]) {
    assert.equal(logic.promptPresetKey(language, length), preset, "提示词语言和长度应映射到预设 " + preset)
  }
  assert.ok(css.includes("field-sizing: content"), "提示词输入框应支持随内容自动调整高度")
  const bridgeIdx = html.indexOf('<script src="_magpie/bridge.js"></script>')
  const appIdx = html.indexOf('<script src="start.js"')
  assert.ok(bridgeIdx >= 0, "page/index.html 必须显式引入 _magpie/bridge.js")
  assert.ok(appIdx > bridgeIdx, "page/index.html 必须在启动脚本之前引入 _magpie/bridge.js")
  assert.ok(html.indexOf('id="diagnosticsPanel"') > html.indexOf("</fieldset>"), "日志面板不应因配置加载或校验错误被禁用")
  assert.ok(html.includes('id="diagnosticsOverview"'), "日志面板应有当前范围的最近请求概览")
  assert.ok(html.includes('id="diagnosticsOverviewTurns"'), "概览应显示折叠前后轮数")
  assert.ok(html.includes('id="diagnosticsOverviewSteps"'), "概览应显示折叠前后步数")
  assert.ok(html.includes('id="diagnosticsOverviewFoldDetails"'), "概览应显示整轮与轮内档案块数")
  assert.ok(html.includes('id="diagnosticsLatest"'), "日志页应显示当前范围最近一次请求摘要")
  assert.ok(html.includes('id="serviceHealth"'), "页面应显示后台服务健康状态")
  assert.ok(html.includes('id="serviceHealthLabel"'), "服务健康指示应有可读状态文字")
  assert.ok(html.includes('id="wakeServiceButton"'), "本地服务页面应提供唤醒按钮")
  assert.ok(html.includes('id="diagnosticsLatestTurns"'), "日志页摘要应展示可见轮数")
  assert.ok(html.includes('id="diagnosticsLatestArchives"'), "日志页摘要应展示档案块数量")
  assert.ok(html.includes('id="diagnosticsChartScope"'), "趋势图应标明作用渠道范围")
  assert.ok(html.includes('id="diagnosticsSearch"'), "日志列表应支持关键词搜索")
  assert.ok(html.includes('id="clearDiagnosticsFilters"'), "日志筛选应提供一键清除")
  assert.ok(html.includes('value="errors">仅异常</option>'), "日志事件类别应支持单独筛异常")
  assert.ok(html.includes("不改变最近摘要、趋势或缓存统计"), "应明确日志筛选仅影响日志列表")
  assert.ok(
    html.indexOf('id="diagnosticsLatest"') < html.indexOf('class="diagnostics-filters"') &&
      html.indexOf('class="diagnostics-filters"') < html.indexOf('id="diagnosticsList"') &&
      html.indexOf('id="diagnosticsList"') < html.indexOf('class="compact-details log-trend-details"') &&
      html.indexOf('class="compact-details log-trend-details"') < html.indexOf('class="diagnostics-cache-summary"'),
    "日志摘要、筛选与列表应先于次要趋势和缓存明细展示",
  )
  assert.ok(html.includes('id="providerCopyList"'), "配置页应提供跨渠道复制目标列表")
  assert.ok(html.includes('id="providerCopyDialog"'), "复制覆盖现有配置前应确认")
  assert.ok(html.includes('id="providerCopyDialogPreview"'), "确认前应预览来源策略摘要")
  assert.ok(html.includes('id="providerCopySearch"'), "多个目标渠道应可搜索筛选")
  assert.ok(html.includes('id="providerCopyNoResults"'), "搜索无结果时应提供说明")
  for (const id of ["draftRecovery", "restoreDraftButton", "discardStoredDraftButton", "draftChangesList", "scopeActionDialog", "undoScopeButton"]) {
    assert.ok(html.includes('id="' + id + '"'), "草稿保护应包含 " + id)
  }
  assert.ok(html.includes("恢复默认并关闭"), "安全重置的按钮文案应明确恢复默认策略并关闭折叠")
  assert.ok(app.includes('"beforeunload", guardUnsavedDraft'), "只在有草稿时注册离页保护")
  assert.ok(app.includes('draftStorage.write(value)'), "刷新后应能恢复备份草稿")
  assert.ok(app.includes('btn.setAttribute("aria-pressed"'), "预设按钮应向辅助技术提供选中状态")
  assert.ok(css.includes('input::placeholder'), "占位文字应统一使用明暗主题可读颜色")
  assert.match(css, /input::placeholder,[\s\S]*?color:\s*var\(--placeholder\)/, "占位文字应使用高可读性次级语义色")
  assert.ok(css.includes('color-scheme: light dark'), "页面应声明明暗主题 color-scheme")
  assert.match(css, /:root\[data-theme="dark"\][\s\S]*?--bg:\s*var\(--magpie-bg,/, "暗色模式应提供独立背景与前景色兜底")
  assert.ok(css.includes('@media (prefers-color-scheme: dark)'), "暗色语义色板应支持系统暗色媒体查询回退")
  assert.ok(css.includes('.compact-flow-guide > .example-tag'), "工作流程标签应收缩为内容宽度不被 Grid 拉伸")
  assert.ok(html.includes('class="skip-link"'), "顶部应提供跳至主内容快捷链接")
  assert.ok(html.includes('class="token-preset-bar"'), "客户端原生压缩应提供常用上下文阈值快选按钮")
  assert.ok(html.includes('class="compact-flow-steps"'), "原生压缩工作流程应使用语义化步骤列表")
  assert.ok(html.includes('id="scopeQuickGuide"'), "全局关闭态应提供受限渠道快速选择引导")
  assert.ok(html.includes('id="advancedCustomBadge"'), "高级选项应提供偏离默认状态徽章")
  assert.ok(html.includes('role="radiogroup" aria-label="会话切换策略"'), "会话切换单选组应具备 radiogroup 语义")
  assert.ok(html.indexOf('id="wmMaxTurns"') < html.indexOf('id="clientCompactSettingsPanel"'), "核心轮次上限应位于高级压缩参数之前")
  assert.ok(!app.includes('if (enabled) tokenInput.focus()'), "勾选上下文阈值开关不应强制劫持键盘焦点")
  assert.match(css, /@media \(max-width:\s*599px\)[\s\S]*?font-size:\s*max\(16px,\s*1em\)/, "手机输入框应至少 16px，避免聚焦输入时自动放大页面")
  assert.ok(app.includes("个筛选外选择"), "筛选时应持续提示隐藏的已选渠道")
  assert.ok(app.includes('$("providerCopySelectAll").focus({ preventScroll: true })'), "确认复制后应恢复到可继续操作的复制控件")
  assert.ok(html.includes('aria-describedby="wmMaxStepsHelp"'), "步数口径说明应关联到输入框")
  assert.ok(app.includes('copyProviderPolicy(state.doc, source, state.doc.providers[id], state.doc.providers[state.copySource])'), "复制应保留来源和目标渠道的未知扩展字段")
  assert.ok(css.includes(".provider-copy-panel[hidden]"), "未选渠道来源时应隐藏复制面板")
  assert.ok(css.includes(".provider-copy-option[hidden]"), "搜索隐藏的渠道仍应可通过清除搜索恢复")
  assert.ok(css.includes("#providerCopyDialogPreview"), "复制确认框应展示策略摘要")
  assert.ok(css.includes(".prompt-preset-controls"), "提示词语言和长度选择应形成紧凑分组")
  assert.ok(css.includes(".advanced-subsection"), "高级控制应按任务分组折叠")
  assert.ok(css.includes(".settings-enable"), "会话折叠开关应紧邻限值设置")
  assert.ok(css.includes(".settings-panel .field-help"), "配置字段帮助文本应使用增强后的可读字号")
  assert.ok(css.includes("--muted: var(--magpie-fg-2"), "主题辅助文字应沿用真实 Magpie 次级正文 token")
  assert.ok(html.includes('<meter class="visually-hidden"'), "仪表应保留可访问的原生计量语义")
  assert.ok(html.includes('id="diagnosticsChart"'), "最近请求应有前后计数对比图")
  assert.ok(html.includes('id="diagnosticsChartData"'), "图表应提供可展开的数据表替代")
  for (const id of ["requestPerformancePanel", "requestSuccessRate", "requestErrorBars", "requestLatencyChart", "requestPerformanceData"]) {
    assert.ok(html.includes('id="' + id + '"'), "请求表现面板应包含 " + id)
  }
  assert.ok(css.includes("prefers-reduced-motion: no-preference"), "动效应尊重系统减少动态效果设置")
  assert.ok(css.includes("details::details-content"), "高级选项应在支持的浏览器中平滑展开")
  assert.ok(css.includes(".meter-track > span"), "水位预览的刻度变化应有连续反馈")
  assert.ok(app.includes('setAttribute("aria-busy", "true")'), "保存状态应传达给辅助技术")
  assert.ok(app.includes('rawDetails.className = "diagnostic-raw"'), "原始 JSON 应放入单独折叠区")
  assert.ok(app.includes('new URL("health", root)'), "健康检查应使用解析后的后台服务根路径")
  assert.ok(app.includes("var wakeUrl = resolvePageServiceWakeUrl(pageUrl, configuredService, isServicePage)"), "唤醒请求必须从当前 Magpie 页面或服务地址解析")
  assert.ok(app.includes('fetch(wakeUrl, {'), "唤醒动作应请求 Magpie 页面入口或服务根路径以启动插件宿主")
  assert.ok(app.includes('method: "HEAD"'), "唤醒请求应用 HEAD 避免下载页面正文")
  assert.ok(app.includes('mode: "no-cors"'), "唤醒请求不读取跨域页面内容")
  assert.ok(app.includes('document.visibilityState === "visible"'), "页面隐藏时应暂停健康轮询")
  assert.ok(app.indexOf("checkPageService()") < app.indexOf("await loadAll()"), "健康状态应在配置桥接等待前开始检查")
  assert.ok(app.includes("if (logs.lastUpdated && !logs.loading)"), "日志状态应显示最近成功读取时间")
  assert.ok(app.includes('setAttribute("aria-disabled", String(page.page === 0))'), "分页应保留焦点并用 aria-disabled 表示边界")
  assert.ok(!app.includes('refreshLogsButton").disabled = logs.loading'), "刷新期间不应禁用并移走当前焦点")
  assert.ok(css.includes(".diagnostics-filters .check-card"), "日志筛选卡应有触屏尺寸")
  assert.ok(css.includes(".diagnostics .section-head h2 { font-size: 20px"), "日志页标题层级应高于正文")
  for (const id of ["offlinePreviewBanner", "optEnabledStatePill", "turnTriggerMark", "stepTriggerMark", "archiveBehaviorPanel", "promptLengthDisabledHint", "subBadgeSessionKey", "subBadgeCompaction", "subBadgeCompat", "subBadgeFilters", "jumpToProviderCopyBtn", "resetScopeHint"]) {
    assert.ok(html.includes('id="' + id + '"'), "1C/2A/3A 改造后应包含元素 id=" + id)
  }
  assert.ok(!html.includes('id="resetScopeButton" aria-label='), "重置按钮不应使用固定 aria-label 覆盖动态按钮文字")
  assert.ok(html.includes('id="resetScopeButton" aria-describedby="resetScopeHint"'), "重置按钮应通过 aria-describedby 关联补充说明")
  assert.ok(app.includes("MAX_UNDO_STEPS = 5"), "应提供 5 步安全撤销栈")
  assert.ok(css.includes("min-width: 44px"), "移动端上下文快选按钮应满足 44px 触控目标宽度")
})
