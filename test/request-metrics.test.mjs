import test from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, writeFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { defaultUsagePath, parseRequestMetric, readRequestMetrics } from "../server/request-metrics.js"

const row = (fields = {}) => JSON.stringify({ t: "2026-11-25T19:10:08+08:00", provider: "p1", status: 200, ms: 1500, ...fields })

test("请求表现仅暴露固定统计字段，不返回账号、会话或错误原文", () => {
  const metric = parseRequestMetric(row({
    status: 400, err: "private-key private-body /private/path", session: "private-session", providerAccount: "private-email", rid: "private-id",
  }))
  assert.deepEqual(metric, {
    timestamp: "2026-11-25T11:10:08.000Z", provider: "p1", status: 400, durationMs: 1500, outcome: "failure", errorCategory: "request",
    cacheReadTokens: null, cachePromptTokens: null, cacheUnknown: false,
  })
  assert.ok(!JSON.stringify(metric).includes("private"))
  for (const line of ["{", "null", "[]", row({ t: "invalid" })]) assert.equal(parseRequestMetric(line), null)
})

test("Magpie 缓存统计按输入、读取、写入 Token 归一，并排除未报告缓存的请求", () => {
  const known = parseRequestMetric(row({ in: 120, cache_read: 80, cache_write: 40 }))
  assert.equal(known.cacheReadTokens, 80)
  assert.equal(known.cachePromptTokens, 240)
  assert.equal(known.cacheUnknown, false)

  const unknown = parseRequestMetric(row({ in: 120, cache_read: 0, cache_write: 0, cache_unknown: true }))
  assert.equal(unknown.cacheReadTokens, null)
  assert.equal(unknown.cachePromptTokens, null)
  assert.equal(unknown.cacheUnknown, true)

  for (const fields of [
    { in: 120, cache_read: 80 },
    { in: -1, cache_read: 80, cache_write: 40 },
    { in: Number.MAX_SAFE_INTEGER, cache_read: 1, cache_write: 0 },
  ]) {
    const metric = parseRequestMetric(row(fields))
    assert.equal(metric.cacheReadTokens, null)
    assert.equal(metric.cachePromptTokens, null)
  }
})

test("成功、失败、取消和未知结果独立判定，2xx 内的流式错误不计为成功", () => {
  assert.equal(parseRequestMetric(row()).outcome, "success")
  assert.equal(parseRequestMetric(row({ status: 200, err: "failed stream" })).outcome, "failure")
  assert.equal(parseRequestMetric(row({ status: 200, stop: "failed" })).outcome, "failure")
  assert.equal(parseRequestMetric(row({ status: 499 })).outcome, "canceled")
  assert.equal(parseRequestMetric(row({ err_type: "agent_canceled", status: 200 })).outcome, "canceled")
  assert.equal(parseRequestMetric(row({ status: 0 })).outcome, "unknown")
  assert.equal(parseRequestMetric(row({ status: 0, err_type: "network_error" })).errorCategory, "network")
  assert.equal(parseRequestMetric(row({ status: 401 })).errorCategory, "auth")
  assert.equal(parseRequestMetric(row({ status: 403 })).errorCategory, "auth")
  assert.equal(parseRequestMetric(row({ status: 429 })).errorCategory, "rate-limit")
  assert.equal(parseRequestMetric(row({ status: 504 })).errorCategory, "network")
  assert.equal(parseRequestMetric(row({ status: 502 })).errorCategory, "upstream")
  assert.equal(parseRequestMetric(row({ ms: 0 })).durationMs, 0)
  for (const duration of [-1, "1500", 1.5, null]) assert.equal(parseRequestMetric(row({ ms: duration })).durationMs, null)
})

test("读取最近已结束请求有容量与条数限制，保留同秒请求并忽略半行", async (context) => {
  const folder = await mkdtemp(join(tmpdir(), "rollover-performance-"))
  context.after(() => rm(folder, { recursive: true, force: true }))
  const file = join(folder, "usage.jsonl")
  const content = "X".repeat(5000) + "\n" + [row({ ms: 1200 }), row({ ms: 1400 }), row({ ms: 2000 }), "{unfinished"].join("\n")
  await writeFile(file, content)
  const result = await readRequestMetrics({ file, maxBytes: 2000, limit: 2 })
  assert.equal(result.available, true)
  assert.equal(result.truncated, true)
  assert.equal(result.total, 3)
  assert.deepEqual(result.entries.map((entry) => entry.durationMs), [2000, 1400])
  const missing = await readRequestMetrics({ file: join(folder, "missing") })
  assert.equal(missing.available, false)
  assert.deepEqual(missing.entries, [])
  await assert.rejects(readRequestMetrics({ file: folder }), (error) => !error.message.includes(folder))
})

test("用量文件固定来自 Magpie 标准配置目录，兼容绝对 XDG 目录", () => {
  assert.equal(defaultUsagePath({}, "/home/user"), "/home/user/.config/magpie/usage.jsonl")
  assert.equal(defaultUsagePath({ XDG_CONFIG_HOME: "/configs" }, "/home/user"), "/configs/magpie/usage.jsonl")
  assert.equal(defaultUsagePath({ XDG_CONFIG_HOME: "relative" }, "/home/user"), "/home/user/.config/magpie/usage.jsonl")
})
