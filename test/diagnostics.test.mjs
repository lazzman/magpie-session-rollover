import test from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, writeFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { defaultLogPaths, parseDiagnosticLine, readDiagnosticLogs } from "../server/diagnostics.js"

function logLine(report, time = "2026/11/25 19:00:00") {
  return time + " middleware /plugins/session-rollover [info]: [session-rollover] " + JSON.stringify({ phase: "provider", protocol: "responses", provider: "p1", ...report })
}

test("诊断解析只保留计数和事件，不泄漏缓存键、正文或任意字段", () => {
  const parsed = parseDiagnosticLine(logLine({
    folded: true, promptCacheKey: "private-session-key", originHash: "private-origin", input: "private-body",
    limits: { maxTurns: 20, triggerTurns: 18, maxSteps: 100, triggerSteps: 90, secret: "private-limit" },
    turnCountMode: "logical",
    metrics: { rawSteps: 95, finalVisibleSteps: 20, rawVisibleTurns: 20, finalVisibleTurns: 4, secret: "private-value" },
  }))
  assert.equal(parsed.report.folded, true)
  assert.equal(parsed.timestamp, "2026-11-25 19:00:00")
  assert.deepEqual(parsed.report.metrics, { rawSteps: 95, rawVisibleTurns: 20, finalVisibleTurns: 4, finalVisibleSteps: 20 })
  assert.deepEqual(parsed.report.limits, { maxTurns: 20, triggerTurns: 18, maxSteps: 100, triggerSteps: 90 })
  assert.equal(parsed.report.turnCountMode, "logical")
  const invalidLimits = parseDiagnosticLine(logLine({ limits: { maxSteps: -1, maxTurns: "20", triggerSteps: 0, triggerTurns: 2.5 }, turnCountMode: "invalid" }))
  assert.deepEqual(invalidLimits.report.limits, {})
  assert.equal(invalidLimits.report.turnCountMode, undefined)
  assert.ok(!JSON.stringify(parsed).includes("private"))
  assert.equal(parseDiagnosticLine("unrelated [session-rollover] {}"), null)
  assert.equal(parseDiagnosticLine("middleware plugin [info]: [session-rollover] not-json"), null)
  assert.equal(parseDiagnosticLine(logLine({ protocol: "invalid" })), null)
  assert.equal(parseDiagnosticLine(logLine({}).replace("/plugins/session-rollover", "/plugins/unrelated")), null)
  const failure = parseDiagnosticLine("2026/11/25 19:00:00 middleware session-rollover [info]: [session-rollover] fail-open onRequest: private-key")
  assert.equal(failure.report.failed, true)
  assert.ok(!JSON.stringify(failure).includes("private-key"))

  const providerFailure = parseDiagnosticLine("2026/11/25 19:00:01 middleware session-rollover [info]: [session-rollover] fail-open onProvider[xingchiapi]: private-key")
  assert.equal(providerFailure.report.failed, true)
  assert.equal(providerFailure.report.provider, "xingchiapi")
  assert.ok(!JSON.stringify(providerFailure).includes("private-key"))

  const compactParsed = parseDiagnosticLine(logLine({
    compactionDetected: true,
    textCompactionMarker: "claude-code-compact",
    encryptedCompactionCount: 2,
  }))
  assert.equal(compactParsed.report.textCompactionMarker, "claude-code-compact")
  assert.equal(compactParsed.report.encryptedCompactionCount, 2)

  const customCompactParsed = parseDiagnosticLine(logLine({
    textCompactionMarker: "custom:private-secret-marker",
  }))
  assert.equal(customCompactParsed.report.textCompactionMarker, "custom")
  assert.ok(!JSON.stringify(customCompactParsed).includes("private-secret-marker"))
})

test("日志读取有容量和条数上限，忽略残缺行并保留同秒重复请求", async (context) => {
  const folder = await mkdtemp(join(tmpdir(), "rollover-logs-"))
  context.after(() => rm(folder, { recursive: true, force: true }))
  const file = join(folder, "app.log")
  const newest = logLine({ generationTag: "g0t3s0" }, "2026/11/25 19:00:03")
  await writeFile(file, "X".repeat(4096) + "\n" + [logLine({ generationTag: "g0t1s0" }), logLine({ generationTag: "g0t2s0" }), newest, newest, "middleware [info]: other-plugin"].join("\n"))
  const result = await readDiagnosticLogs({ paths: [file, join(folder, "missing.log")], maxBytes: 2000, limit: 2 })
  assert.equal(result.truncated, true)
  assert.equal(result.sources, 1)
  assert.equal(result.entries.length, 2)
  assert.equal(result.total, 4)
  assert.equal(result.entries[0].report.generationTag, "g0t3s0")
  assert.equal(result.entries[1].report.generationTag, "g0t3s0")
  const missing = await readDiagnosticLogs({ paths: [join(folder, "missing.log")] })
  assert.deepEqual(missing.entries, [])
})

test("无时间戳日志不置顶，且 response 用量日志按 seq 精准关联到对应请求并支持文件变更失效缓存", async (context) => {
  const folder = await mkdtemp(join(tmpdir(), "rollover-logs-corr-"))
  context.after(() => rm(folder, { recursive: true, force: true }))
  const file = join(folder, "app.log")
  const reqLine = logLine({ generationTag: "g0t1s0", seq: 7 }, "2026/11/25 19:00:00")
  const respLine = "2026/11/25 19:00:01 middleware /plugins/session-rollover [info]: [session-rollover] " + JSON.stringify({
    phase: "response",
    protocol: "responses",
    provider: "p1",
    generationTag: "g0t1s0",
    seq: 7,
    usage: { inputTokens: 1200, cacheReadTokens: 900, outputTokens: 80, secret: "private" },
  })
  const noTimeLine = "middleware /plugins/session-rollover [info]: [session-rollover] " + JSON.stringify({
    phase: "provider",
    protocol: "responses",
    provider: "p1",
    generationTag: "g0t0s0",
  })
  await writeFile(file, [noTimeLine, reqLine, respLine].join("\n"))

  const first = await readDiagnosticLogs({ paths: [file] })
  assert.equal(first.entries.length, 2, "response 日志不应作为独立空记录混入列表")
  assert.equal(first.entries[0].timestamp, "2026-11-25 19:00:00", "无时间戳日志应排在有效时间戳之后")
  assert.equal(first.entries[1].timestamp, null)
  assert.deepEqual(first.entries[0].report.responseUsage, { inputTokens: 1200, cacheReadTokens: 900, outputTokens: 80 })
  assert.ok(!JSON.stringify(first).includes("private"))

  // 追加新日志后缓存应自动失效并读到新记录
  const newer = logLine({ generationTag: "g0t2s0", seq: 8 }, "2026/11/25 19:00:05")
  await writeFile(file, [noTimeLine, reqLine, respLine, newer].join("\n"))
  const second = await readDiagnosticLogs({ paths: [file] })
  assert.equal(second.entries[0].report.generationTag, "g0t2s0")
})

test("各系统日志路径按 Magpie 标准目录查找，读取路径不由网页指定", () => {
  assert.equal(defaultLogPaths({}, "darwin", "/home/test")[0], "/home/test/Library/Logs/magpie/app.log")
  assert.equal(defaultLogPaths({ LOCALAPPDATA: "C:/Users/test/AppData/Local" }, "win32", "C:/Users/test")[0], "C:/Users/test/AppData/Local/magpie/logs/app.log")
  assert.equal(defaultLogPaths({ XDG_STATE_HOME: "/state" }, "linux", "/home/test")[0], "/state/magpie/app.log")
  assert.equal(defaultLogPaths({}, "linux", "/home/test")[0], "/home/test/.local/state/magpie/app.log")
})
