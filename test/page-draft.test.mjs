import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import vm from "node:vm"

function loadLogic() {
  const sandbox = { globalThis: {}, console, URL, setTimeout, clearTimeout }
  vm.runInNewContext(fs.readFileSync(new URL("../page/app.js", import.meta.url), "utf8"), sandbox)
  return sandbox.globalThis.SessionRolloverPageLogic
}

function plain(value) {
  return JSON.parse(JSON.stringify(value))
}

test("渠道重置明确关闭折叠，继承全局其余设置并保留扩展字段，不污染其他草稿", () => {
  const logic = loadLogic()
  const doc = plain(logic.DEFAULTS)
  doc.enabled = true
  doc.log = true
  doc.providers = {
    source: { enabled: true, watermarks: { maxTurns: 30, customLimit: "keep" }, archive: { media: "keep" }, customSetting: "keep" },
    other: { enabled: true, models: ["design"] },
  }
  const snapshot = JSON.stringify(doc)
  const reset = plain(logic.resetScopeDraft(doc, "source"))
  assert.deepEqual(reset.providers.source, { enabled: false, watermarks: { customLimit: "keep" }, customSetting: "keep" })
  assert.equal(logic.mergePolicy(reset, reset.providers.source).enabled, false)
  assert.equal(logic.mergePolicy(reset, reset.providers.source).log, true)
  assert.deepEqual(reset.providers.other, doc.providers.other)
  assert.equal(JSON.stringify(doc), snapshot)
  assert.equal(logic.resetScopeDraft(doc, "inherited").providers.inherited.enabled, false)
})

test("全局重置恢复关闭的出厂值，不改变渠道覆盖、别名或其他扩展字段", () => {
  const logic = loadLogic()
  const doc = plain(logic.DEFAULTS)
  doc.enabled = true
  doc.log = true
  doc.providers = { custom: { enabled: true } }
  doc.aliases = { custom: "custom-channel" }
  doc.extension = { retained: true }
  doc.archive.providerExtension = { retained: true }
  doc.compaction.unknownSetting = "retained"
  const reset = plain(logic.resetScopeDraft(doc, "__global__"))
  assert.equal(reset.enabled, false)
  assert.equal(reset.log, false)
  assert.deepEqual(reset.providers, doc.providers)
  assert.deepEqual(reset.aliases, doc.aliases)
  assert.deepEqual(reset.extension, doc.extension)
  assert.deepEqual(reset.archive.providerExtension, doc.archive.providerExtension)
  assert.equal(reset.compaction.unknownSetting, "retained")
  assert.equal(logic.getDocumentValidation(reset), null)
})

test("轮次和步数自动水位独立识别，手动水位不会因切换计数模式而被误判", () => {
  const logic = loadLogic()
  const watermarks = plain(logic.DEFAULTS.watermarks)
  assert.equal(logic.isAutomaticWatermarkGroup(watermarks, "turns"), true)
  assert.equal(logic.isAutomaticWatermarkGroup(watermarks, "steps"), true)
  watermarks.triggerTurns = 16
  watermarks.chunkTurns = 10
  assert.equal(logic.isAutomaticWatermarkGroup(watermarks, "turns"), false)
  assert.equal(logic.isAutomaticWatermarkGroup(watermarks, "steps"), true)
  watermarks.stepCountMode = "tool-calls"
  assert.equal(logic.isAutomaticWatermarkGroup(watermarks, "steps"), true)
  watermarks.chunkSteps = 60
  assert.equal(logic.isAutomaticWatermarkGroup(watermarks, "steps"), false)
  watermarks.maxTurns = null
  assert.equal(logic.isAutomaticWatermarkGroup(watermarks, "turns"), false)
})

test("待保存范围按全局和渠道隔离，覆盖移除可追踪且对象键顺序不产生假更改", () => {
  const logic = loadLogic()
  const saved = { enabled: false, aliases: {}, providers: { channel: { enabled: true, log: false }, removed: { enabled: true } } }
  const doc = { aliases: {}, providers: { channel: { log: false, enabled: true }, added: { enabled: false } }, enabled: false }
  assert.deepEqual(Array.from(logic.getChangedScopes(doc, saved)), ["added", "removed"])
  doc.enabled = true
  assert.deepEqual(Array.from(logic.getChangedScopes(doc, saved)), ["__global__", "added", "removed"])
  assert.deepEqual(Array.from(logic.getChangedScopes(saved, saved)), [])
})

test("恢复草稿保留无效字段供修正，忽略损坏、未知版本和已保存的备份", () => {
  const logic = loadLogic()
  const saved = plain(logic.DEFAULTS)
  const doc = plain(saved)
  doc.providers.channel = { enabled: true, watermarks: { maxTurns: null } }
  const draft = { version: 1, base: JSON.stringify(saved), doc, scope: "channel", updatedAt: "2026-12-11T00:00:00Z" }
  assert.deepEqual(plain(logic.parseStoredDraft(JSON.stringify(draft))), draft)
  assert.equal(logic.parseStoredDraft("not-json"), null)
  assert.equal(logic.parseStoredDraft(null), null)
  assert.equal(logic.parseStoredDraft(JSON.stringify({ ...draft, version: 2 })), null)
  assert.equal(logic.parseStoredDraft(JSON.stringify({ ...draft, base: "broken" })), null)
  assert.equal(logic.parseStoredDraft(JSON.stringify({ ...draft, base: "null" })), null)
  assert.equal(logic.parseStoredDraft(JSON.stringify({ ...draft, base: "{}" })), null)
  assert.equal(logic.parseStoredDraft(JSON.stringify({ ...draft, doc: saved })), null)
})

test("数字错误直接给出中文范围和修正要求，不向用户暴露内部字段名", () => {
  const logic = loadLogic()
  for (const value of [null, 0, 1.5, 1001]) {
    const policy = logic.mergePolicy(logic.DEFAULTS, { watermarks: { maxTurns: value } })
    assert.equal(logic.getPolicyValidation(policy).message, "渠道轮次上限：请输入 2 到 1000 之间的整数")
  }
  for (const [field, value] of [["maxSteps", 10001], ["chunkTurns", 0], ["keepRecentSteps", -1], ["maxArchiveBytes", -1]]) {
    const error = logic.getPolicyValidation(logic.mergePolicy(logic.DEFAULTS, { watermarks: { [field]: value } }))
    assert.ok(error)
    assert.ok(!error.message.includes(field))
    assert.match(error.message, /请输入/)
  }
})

test("概念示例、继承与待保存状态均由当前策略渲染，不再保留固定口径", () => {
  const app = fs.readFileSync(new URL("../page/app.js", import.meta.url), "utf8")
  const html = fs.readFileSync(new URL("../page/index.html", import.meta.url), "utf8")
  for (const id of ["turnConceptTitle", "turnConceptDescription", "stepConceptTitle", "stepConceptDescription", "stepConceptResult"]) {
    assert.ok(html.includes('id="' + id + '"'))
    assert.ok(app.includes('$("' + id + '").textContent'))
  }
  assert.ok(app.includes('policy.anthropic.turnCountMode === "user-messages"'))
  assert.ok(app.includes('wm.stepCountMode !== "tool-calls"'))
  assert.ok(app.includes('changedScopes.includes(item.id) ? " · 待保存"'))
  assert.ok(!app.includes('state.doc.providers[state.scope] = { enabled: true }'))
})

test("主渠道查找保留当前范围，全局风险和高级帮助在窄屏及辅助技术下保持可达", () => {
  const app = fs.readFileSync(new URL("../page/app.js", import.meta.url), "utf8")
  const html = fs.readFileSync(new URL("../page/index.html", import.meta.url), "utf8")
  const css = fs.readFileSync(new URL("../page/style.css", import.meta.url), "utf8")
  assert.ok(html.includes('id="providerSearch"'))
  assert.ok(app.includes('if (!match && item.id !== state.scope) return'))
  assert.ok(app.includes('["独立配置", "继承全局"]'))
  assert.ok(!css.includes('#providerHint,\n'))
  assert.ok(app.includes('全局设置影响所有继承渠道'))
  assert.ok(html.includes('id="footerScope"'))
  assert.ok(app.includes('"保存全部 " + state.changedScopes.length'))
  assert.ok(html.includes('id="discardEditsButton"'))
  assert.ok(app.includes('$("discardEditsButton").addEventListener("click", requestReload)'))
  assert.match(css, /#providerSearch,\s*\.provider-copy-panel input \{ font-size: max\(16px, 1em\)/)
  for (const [field, help] of [["wmStepCountMode", "stepModeHint"], ["wmMaxArchiveChunks", "wmMaxArchiveChunksHelp"], ["wmMaxArchiveKB", "wmMaxArchiveKBHelp"], ...["wmTriggerTurns", "wmChunkTurns", "wmKeepRecentTurns", "wmTriggerSteps", "wmChunkSteps", "wmKeepRecentSteps"].map((field) => [field, field + "Help"])]) {
    assert.match(html, new RegExp('id="' + field + '"[^>]*aria-describedby="' + help + '"'))
    assert.ok(html.includes('id="' + help + '"'))
  }
})
