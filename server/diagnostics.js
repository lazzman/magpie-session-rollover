import { open } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"

const MARKER = "[session-rollover]"
const METRIC_FIELDS = ["rawTurns", "rawSteps", "rawVisibleTurns", "finalVisibleTurns", "finalVisibleSteps", "archiveChunkCount", "intraTurnChunkCount"]
const FLAG_FIELDS = ["modified", "folded", "compactionDetected", "historyResetDetected", "sessionKeyRotated"]

export function defaultLogPaths(env = process.env, platform = process.platform, home = homedir()) {
  const folder = platform === "darwin"
    ? join(home, "Library", "Logs", "magpie")
    : platform === "win32"
      ? join(env.LOCALAPPDATA || join(home, "AppData", "Local"), "magpie", "logs")
      : join(env.XDG_STATE_HOME || join(home, ".local", "state"), "magpie")
  return ["app.log", "serve.log", "app.old.log"].map((name) => join(folder, name))
    .concat(join(env.XDG_CACHE_HOME || join(home, ".cache"), "magpie", "serve.log"))
}

export function parseDiagnosticLine(line) {
  const index = line.indexOf(MARKER)
  if (index < 0 || !/middleware [^\r\n]*session-rollover[^\r\n]*\[(?:info|error|warn)\]:\s*$/.test(line.slice(0, index))) return null
  const timestamp = line.match(/^(\d{4}\/\d{2}\/\d{2} \d{2}:\d{2}:\d{2})/)
  const text = line.slice(index + MARKER.length).trim()
  const entry = {
    timestamp: timestamp ? timestamp[1].replaceAll("/", "-") : null,
  }
  if (/^fail-open on(?:Request|Provider):/.test(text)) {
    return { ...entry, report: { failed: true, provider: "unknown", message: "处理时遇到异常，本次请求已原样放行。" } }
  }
  let raw
  try { raw = JSON.parse(text) } catch { return null }
  if (!raw || !["request", "provider"].includes(raw.phase) || !["responses", "anthropic", "chat"].includes(raw.protocol)) return null
  const report = { phase: raw.phase, protocol: raw.protocol, provider: typeof raw.provider === "string" ? raw.provider.slice(0, 200) : "unknown" }
  for (const field of FLAG_FIELDS) {
    if (typeof raw[field] === "boolean") report[field] = raw[field]
  }
  for (const field of ["stepCountMode", "archiveMediaMode", "generationTag", "skipped"]) {
    if (typeof raw[field] === "string") report[field] = raw[field].slice(0, 80)
  }
  if (["logical", "user-messages"].includes(raw.turnCountMode)) report.turnCountMode = raw.turnCountMode
  if (raw.limits && typeof raw.limits === "object") {
    report.limits = {}
    for (const field of ["maxTurns", "triggerTurns", "maxSteps", "triggerSteps"]) {
      if (Number.isSafeInteger(raw.limits[field]) && raw.limits[field] > 0) report.limits[field] = raw.limits[field]
    }
  }
  for (const field of ["archivedMediaOmitted", "archivedMediaRetained"]) {
    if (Number.isSafeInteger(raw[field]) && raw[field] >= 0) report[field] = raw[field]
  }
  if (raw.metrics && typeof raw.metrics === "object") {
    report.metrics = {}
    for (const field of METRIC_FIELDS) {
      if (Number.isSafeInteger(raw.metrics[field]) && raw.metrics[field] >= 0) report.metrics[field] = raw.metrics[field]
    }
  }
  return { ...entry, report }
}

export async function readDiagnosticLogs({ paths = defaultLogPaths(), limit = 200, maxBytes = 2 * 1024 * 1024 } = {}) {
  const entries = []
  let remaining = maxBytes
  let sources = 0
  let truncated = false
  for (const file of paths) {
    if (remaining <= 0) { truncated = true; break }
    let handle
    try {
      handle = await open(file, "r")
      const info = await handle.stat()
      if (!info.isFile()) continue
      sources += 1
      const length = Math.min(info.size, remaining, 512 * 1024)
      const buffer = Buffer.alloc(length)
      const { bytesRead } = await handle.read(buffer, 0, length, info.size - length)
      remaining -= bytesRead
      let text = buffer.subarray(0, bytesRead).toString("utf8")
      if (info.size > length) {
        truncated = true
        const newline = text.indexOf("\n")
        text = newline < 0 ? "" : text.slice(newline + 1)
      }
      for (const line of text.split("\n").reverse()) {
        const entry = parseDiagnosticLine(line)
        if (entry) entries.push(entry)
      }
    } catch (error) {
      if (error.code !== "ENOENT") throw new Error("无法读取 Magpie 日志，请检查日志文件访问权限。")
    } finally {
      await handle?.close()
    }
  }
  entries.sort((left, right) => String(right.timestamp).localeCompare(String(left.timestamp)))
  return { entries: entries.slice(0, Math.min(200, Math.max(1, limit))), sources, truncated, total: entries.length }
}
