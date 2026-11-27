import { open } from "node:fs/promises"
import { homedir } from "node:os"
import { isAbsolute, join } from "node:path"

export function defaultUsagePath(env = process.env, home = homedir()) {
  const folder = env.XDG_CONFIG_HOME && isAbsolute(env.XDG_CONFIG_HOME) ? env.XDG_CONFIG_HOME : join(home, ".config")
  return join(folder, "magpie", "usage.jsonl")
}

function nonNegativeTokenCount(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null
}

export function parseRequestMetric(line) {
  let row
  try { row = JSON.parse(line) } catch { return null }
  if (!row || typeof row !== "object" || Array.isArray(row) || typeof row.t !== "string" || !Number.isFinite(Date.parse(row.t))) return null
  const status = Number.isInteger(row.status) && row.status >= 100 && row.status <= 599 ? row.status : null
  const errorType = typeof row.err_type === "string" ? row.err_type.toLowerCase() : ""
  const canceled = status === 499 || ["agent_canceled", "client_canceled", "canceled", "cancelled"].includes(errorType)
  const failed = Boolean(typeof row.err === "string" && row.err.trim()) || ["failed", "error"].includes(row.stop) || Boolean(errorType)
  const outcome = canceled ? "canceled" : failed || (status !== null && (status < 200 || status >= 300))
    ? "failure" : status !== null && status >= 200 && status < 300 ? "success" : "unknown"
  let errorCategory = null
  if (outcome === "failure") {
    errorCategory = status === 401 || status === 403 ? "auth" : status === 429 ? "rate-limit"
      : status === 408 || status === 504 || /timeout|network|connection|transport/.test(errorType) ? "network"
        : status >= 500 ? "upstream" : status >= 400 ? "request" : "other"
  }
  const inputTokens = nonNegativeTokenCount(row.in)
  const cacheRead = nonNegativeTokenCount(row.cache_read)
  const cacheWrite = nonNegativeTokenCount(row.cache_write)
  const cacheUnknown = row.cache_unknown === true
  const cachePromptTotal = inputTokens !== null && cacheRead !== null && cacheWrite !== null && !cacheUnknown
    ? inputTokens + cacheRead + cacheWrite
    : null
  const cacheMetricsAvailable = Number.isSafeInteger(cachePromptTotal)
  return {
    timestamp: new Date(row.t).toISOString(),
    provider: typeof row.provider === "string" && row.provider.trim() ? row.provider.slice(0, 200) : "unknown",
    durationMs: Number.isSafeInteger(row.ms) && row.ms >= 0 ? row.ms : null,
    status,
    outcome,
    errorCategory,
    cacheReadTokens: cacheMetricsAvailable ? cacheRead : null,
    cachePromptTokens: cacheMetricsAvailable ? cachePromptTotal : null,
    cacheUnknown,
  }
}

export async function readRequestMetrics({ file = defaultUsagePath(), limit = 500, maxBytes = 2 * 1024 * 1024 } = {}) {
  let handle
  try {
    handle = await open(file, "r")
    const info = await handle.stat()
    if (!info.isFile()) throw new Error("not-file")
    const length = Math.min(info.size, Math.max(1, Math.min(2 * 1024 * 1024, maxBytes)))
    const buffer = Buffer.alloc(length)
    const { bytesRead } = await handle.read(buffer, 0, length, info.size - length)
    let text = buffer.subarray(0, bytesRead).toString("utf8")
    const truncated = info.size > length
    if (truncated) {
      const newline = text.indexOf("\n")
      text = newline < 0 ? "" : text.slice(newline + 1)
    }
    const entries = text.split("\n").reverse().map(parseRequestMetric).filter(Boolean)
    entries.sort((left, right) => right.timestamp.localeCompare(left.timestamp))
    const count = Math.min(500, Math.max(1, limit))
    return { entries: entries.slice(0, count), total: entries.length, truncated: truncated || entries.length > count, available: true }
  } catch (error) {
    if (error.code === "ENOENT") return { entries: [], total: 0, truncated: false, available: false }
    throw new Error("无法读取 Magpie 已完成请求记录，请检查访问权限。")
  } finally {
    await handle?.close()
  }
}
