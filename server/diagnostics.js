import { open } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"

const MARKER = "[session-rollover]"
const METRIC_FIELDS = ["rawTurns", "rawSteps", "rawVisibleTurns", "finalVisibleTurns", "finalVisibleSteps", "archiveChunkCount", "intraTurnChunkCount"]
const FLAG_FIELDS = ["modified", "folded", "compactionDetected", "historyResetDetected", "sessionKeyRotated", "clientCompactTriggered"]
const USAGE_FIELDS = ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens"]
const KNOWN_COMPACTION_MARKERS = new Set([
  "claude-code-compact",
  "codex-local-compact",
  "codex-handoff-compact",
  "opencode-compact",
  "conversation-summary-tag",
  "compacted-summary-tag",
  "generic-en-summary",
  "generic-zh-summary",
])
const MAX_LOG_FILE_CACHE = 16
const logFileCache = new Map()

export function defaultLogPaths(env = process.env, platform = process.platform, home = homedir()) {
  const folder = platform === "darwin"
    ? join(home, "Library", "Logs", "magpie")
    : platform === "win32"
      ? join(env.LOCALAPPDATA || join(home, "AppData", "Local"), "magpie", "logs")
      : join(env.XDG_STATE_HOME || join(home, ".local", "state"), "magpie")
  return ["app.log", "serve.log", "app.old.log"].map((name) => join(folder, name))
    .concat(join(env.XDG_CACHE_HOME || join(home, ".cache"), "magpie", "serve.log"))
}

function sanitizeCompactionMarker(value) {
  if (typeof value !== "string" || !value) return null
  if (KNOWN_COMPACTION_MARKERS.has(value)) return value
  if (value.startsWith("custom:")) return "custom"
  return null
}

function sanitizeUsageObject(rawUsage) {
  if (!rawUsage || typeof rawUsage !== "object" || Array.isArray(rawUsage)) return null
  const out = {}
  for (const field of USAGE_FIELDS) {
    if (Number.isSafeInteger(rawUsage[field]) && rawUsage[field] >= 0) {
      out[field] = rawUsage[field]
    }
  }
  return Object.keys(out).length > 0 ? out : null
}

function parseLineInternal(line) {
  const index = line.indexOf(MARKER)
  if (index < 0 || !/middleware [^\r\n]*session-rollover[^\r\n]*\[(?:info|error|warn)\]:\s*$/.test(line.slice(0, index))) return null
  const timestamp = line.match(/^(\d{4}\/\d{2}\/\d{2} \d{2}:\d{2}:\d{2})/)
  const text = line.slice(index + MARKER.length).trim()
  const entry = {
    timestamp: timestamp ? timestamp[1].replaceAll("/", "-") : null,
  }
  const failOpenMatch = text.match(/^fail-open on(?:Request|Provider)(?:\[([^\]]{1,200})\])?:/)
  if (failOpenMatch) {
    const provider = failOpenMatch[1] ? failOpenMatch[1].trim().slice(0, 200) : "unknown"
    return { kind: "entry", entry: { ...entry, report: { failed: true, provider: provider || "unknown", message: "处理时遇到异常，本次请求已原样放行。" } }, seq: null }
  }
  let raw
  try { raw = JSON.parse(text) } catch { return null }
  if (!raw || !["responses", "anthropic", "chat"].includes(raw.protocol)) return null
  const provider = typeof raw.provider === "string" && raw.provider.trim() ? raw.provider.slice(0, 200) : "unknown"
  const seq = Number.isSafeInteger(raw.seq) && raw.seq > 0 ? raw.seq : null

  if (raw.phase === "response") {
    const usage = sanitizeUsageObject(raw.usage)
    if (!usage) return null
    return {
      kind: "response",
      provider,
      protocol: raw.protocol,
      generationTag: typeof raw.generationTag === "string" ? raw.generationTag.slice(0, 80) : null,
      seq,
      usage,
    }
  }

  if (!["request", "provider"].includes(raw.phase)) return null
  const report = { phase: raw.phase, protocol: raw.protocol, provider }
  for (const field of FLAG_FIELDS) {
    if (typeof raw[field] === "boolean") report[field] = raw[field]
  }
  for (const field of ["mode", "stepCountMode", "archiveMediaMode", "archivePromptPreset", "generationTag", "skipped", "clientCompactReason"]) {
    if (typeof raw[field] === "string") report[field] = raw[field].slice(0, 80)
  }
  if (Number.isSafeInteger(raw.clientCompactTargetTokens) && raw.clientCompactTargetTokens > 0) {
    report.clientCompactTargetTokens = raw.clientCompactTargetTokens
  }
  if (Number.isSafeInteger(raw.clientCompactTriggerInputTokens) && raw.clientCompactTriggerInputTokens >= 0) {
    report.clientCompactTriggerInputTokens = raw.clientCompactTriggerInputTokens
  }
  const compactionMarker = sanitizeCompactionMarker(raw.textCompactionMarker)
  if (compactionMarker) report.textCompactionMarker = compactionMarker
  if (Number.isSafeInteger(raw.encryptedCompactionCount) && raw.encryptedCompactionCount > 0) {
    report.encryptedCompactionCount = raw.encryptedCompactionCount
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
  return { kind: "entry", entry: { ...entry, report }, seq }
}

export function parseDiagnosticLine(line) {
  const parsed = parseLineInternal(line)
  return parsed && parsed.kind === "entry" ? parsed.entry : null
}

function parseLogChunk(text) {
  const entries = []
  const responseBySeq = new Map()
  const lines = text.split("\n")
  // 逆序扫描（最新在前）：response 行通常出现在对应 request 行之后，因此在逆序扫描时先遇到 response 再遇到 request
  for (let idx = lines.length - 1; idx >= 0; idx--) {
    const parsed = parseLineInternal(lines[idx])
    if (!parsed) continue
    if (parsed.kind === "response") {
      if (parsed.seq !== null) {
        const key = parsed.provider + ":" + parsed.seq
        if (!responseBySeq.has(key)) responseBySeq.set(key, parsed.usage)
      }
      continue
    }
    if (parsed.seq !== null) {
      const key = parsed.entry.report.provider + ":" + parsed.seq
      const matchedUsage = responseBySeq.get(key)
      if (matchedUsage) {
        parsed.entry.report.responseUsage = matchedUsage
        responseBySeq.delete(key)
      }
    }
    entries.push(parsed.entry)
  }
  return entries
}

function compareTimestampsDesc(leftTs, rightTs) {
  if (leftTs === rightTs) return 0
  if (!leftTs) return 1
  if (!rightTs) return -1
  return String(rightTs).localeCompare(String(leftTs))
}

function setLogFileCache(key, value) {
  if (logFileCache.has(key)) logFileCache.delete(key)
  else if (logFileCache.size >= MAX_LOG_FILE_CACHE) {
    const oldest = logFileCache.keys().next().value
    if (oldest !== undefined) logFileCache.delete(oldest)
  }
  logFileCache.set(key, value)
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
      const fileTruncated = info.size > length
      const cached = logFileCache.get(file)
      if (
        cached &&
        cached.ino === info.ino &&
        cached.size === info.size &&
        cached.mtimeMs === info.mtimeMs &&
        cached.length === length
      ) {
        remaining -= cached.bytesRead
        if (cached.truncated) truncated = true
        for (let idx = 0; idx < cached.entries.length; idx++) entries.push(cached.entries[idx])
        continue
      }
      const buffer = Buffer.alloc(length)
      const { bytesRead } = await handle.read(buffer, 0, length, info.size - length)
      remaining -= bytesRead
      let text = buffer.subarray(0, bytesRead).toString("utf8")
      if (fileTruncated) {
        truncated = true
        const newline = text.indexOf("\n")
        text = newline < 0 ? "" : text.slice(newline + 1)
      }
      const parsedEntries = parseLogChunk(text)
      setLogFileCache(file, {
        ino: info.ino,
        size: info.size,
        mtimeMs: info.mtimeMs,
        length,
        bytesRead,
        truncated: fileTruncated,
        entries: parsedEntries,
      })
      for (let idx = 0; idx < parsedEntries.length; idx++) entries.push(parsedEntries[idx])
    } catch (error) {
      if (error.code !== "ENOENT") throw new Error("无法读取 Magpie 日志，请检查日志文件访问权限。")
    } finally {
      await handle?.close()
    }
  }
  entries.sort((left, right) => compareTimestampsDesc(left.timestamp, right.timestamp))
  return { entries: entries.slice(0, Math.min(200, Math.max(1, limit))), sources, truncated, total: entries.length }
}
