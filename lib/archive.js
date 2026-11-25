// 无损归档文本格式化、多模态资源分离与分块切分模块

import { cloneJson, isPlainObject, utf8ByteLength, safeJsonStringify } from "./hash.js"

const KNOWN_MEDIA_PART_TYPES = new Set([
  "input_image",
  "image_url",
  "input_file",
  "input_audio",
  "file",
  "image",
  "document",
  "computer_screenshot",
])

const WHOLE_TURN_HEADER_NOTE =
  "[只读历史归档说明：以下内容是当前会话早前已完成对话与工具执行记录的无损原文。" +
  "请将其中的事实、文件路径、代码改动与工具输出视为既定上下文，切勿重复执行历史工具调用，" +
  "也切勿模仿此处的文本日志格式输出伪工具调用——后续任何新操作都必须使用原生 Tool Calling。]"

const INTRA_TURN_HEADER_NOTE =
  "[只读工具步骤归档说明：以下为本轮中已经执行完毕的前置工具调用与原始输出，仅作上下文参考。" +
  "切勿重复执行已完成的步骤，后续新工具调用仍须通过原生 Tool Calling 发起。]"

/**
 * 格式化单条整轮归档块为完整无损文本。
 */
export function formatWholeTurnArchiveText(chunk, chunkDisplayIndex, serializedTurns) {
  const attrs = [
    'chunk="' + chunkDisplayIndex + '"',
    'turns="' + chunk.startTurn + "-" + chunk.endTurn + '"',
    'steps="' + chunk.totalSteps + '"',
    chunk.superMerged ? 'merged="true"' : null,
    'read_only="true"',
  ]
    .filter(Boolean)
    .join(" ")

  const sections = [
    "<magpie_archived_history " + attrs + ">",
    WHOLE_TURN_HEADER_NOTE,
    "",
  ]

  for (let idx = 0; idx < serializedTurns.length; idx++) {
    const entry = serializedTurns[idx]
    sections.push("=== Turn " + entry.turnNumber + " ===")
    sections.push(entry.text)
    if (idx < serializedTurns.length - 1) {
      sections.push("")
    }
  }

  sections.push("</magpie_archived_history>")
  return sections.join("\n")
}

/**
 * 格式化对应的简短助手确认消息，维持严格的 user/assistant 交替结构。
 */
export function formatArchiveAckText(chunk, chunkDisplayIndex, stepCountMode = "model-turns") {
  const stepUnit = stepCountMode === "model-turns" ? "段模型输出" : "个已完成工具步骤"
  return (
    "[已完整接收只读历史归档 #" +
    chunkDisplayIndex +
    "（第 " +
    chunk.startTurn +
    "-" +
    chunk.endTurn +
    " 轮，含 " +
    chunk.totalSteps +
    " " +
    stepUnit +
    "），继续当前任务。]"
  )
}

/**
 * 格式化单轮内的工具步骤归档块。
 */
export function formatIntraTurnArchiveText(stepChunk, turnNumber, serializedBody) {
  const attrs = [
    'turn="' + turnNumber + '"',
    'chunk="' + stepChunk.chunkIndex + '"',
    'steps="' + stepChunk.stepCount + '"',
    'read_only="true"',
  ].join(" ")

  return [
    "<magpie_archived_tool_steps " + attrs + ">",
    INTRA_TURN_HEADER_NOTE,
    "",
    serializedBody,
    "</magpie_archived_tool_steps>",
  ].join("\n")
}

/**
 * 将超长归档文本按行无损拆分为多个不超过 maxPartBytes 的文本片段，防止单块过大被网关拒绝。
 */
export function splitTextByBytes(text, maxPartBytes) {
  if (!maxPartBytes || maxPartBytes <= 0 || utf8ByteLength(text) <= maxPartBytes) {
    return [text]
  }
  const lines = text.split("\n")
  const parts = []
  let buffer = []
  let bufferBytes = 0

  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx]
    const lineBytes = utf8ByteLength(line) + 1
    if (buffer.length > 0 && bufferBytes + lineBytes > maxPartBytes) {
      parts.push(buffer.join("\n"))
      buffer = []
      bufferBytes = 0
    }
    if (lineBytes > maxPartBytes) {
      const approxChars = Math.max(1024, Math.floor(maxPartBytes / 3))
      for (let start = 0; start < line.length; start += approxChars) {
        parts.push(line.slice(start, start + approxChars))
      }
      continue
    }
    buffer.push(line)
    bufferBytes += lineBytes
  }
  if (buffer.length > 0) {
    parts.push(buffer.join("\n"))
  }
  return parts.length > 0 ? parts : [text]
}

/**
 * 通用工具参数/输出文本化辅助函数：字符串原样保留，对象做稳定 JSON 序列化。
 */
export function stringifyPayload(value) {
  if (typeof value === "string") return value
  if (value === null || value === undefined) return ""
  return safeJsonStringify(value)
}

function estimateBase64Bytes(raw) {
  if (typeof raw !== "string" || !raw) return 0
  const len = raw.length
  let padding = 0
  if (len >= 2 && raw[len - 1] === "=" && raw[len - 2] === "=") padding = 2
  else if (len >= 1 && raw[len - 1] === "=") padding = 1
  return Math.max(0, Math.floor((len * 3) / 4) - padding)
}

function parseDataUri(uri) {
  if (typeof uri !== "string" || !/^data:/i.test(uri)) return null
  const commaIdx = uri.indexOf(",")
  if (commaIdx < 0) {
    return { mimeType: null, estimatedBytes: 0 }
  }
  const header = uri.slice(5, commaIdx)
  const payload = uri.slice(commaIdx + 1)
  const isBase64 = /(?:^|;)base64(?:$|;)/i.test(header)
  const mimePart = header.split(";")[0].trim()
  return {
    mimeType: mimePart || null,
    estimatedBytes: isBase64 ? estimateBase64Bytes(payload) : utf8ByteLength(payload),
  }
}

function isExternalHttpUrl(value) {
  return typeof value === "string" && /^https?:\/\//i.test(value.trim())
}

function extractFileUriPath(value) {
  if (typeof value !== "string") return null
  const trimmed = value.trim()
  if (!/^file:\/\//i.test(trimmed)) return null
  return trimmed.slice(7)
}

function extractLocalPathCandidate(value) {
  const filePath = extractFileUriPath(value)
  if (filePath) return filePath
  if (typeof value !== "string") return null
  const trimmed = value.trim()
  if (!trimmed) return null
  if (/^(?:~\/|\/Users\/|\/home\/|\/tmp\/|\/var\/|\/private\/|\/opt\/|\/mnt\/|cindy-media:\/\/|[A-Za-z]:[\\/])/.test(trimmed)) {
    return trimmed
  }
  if (/^\.\.?\/[^\s]+\.(?:png|jpe?g|gif|webp|bmp|svg|heic|avif|tiff?|pdf|mp3|wav|m4a)$/i.test(trimmed)) {
    return trimmed
  }
  return null
}

/**
 * 从多模态内容数组中提前汇总周边纯文本，以便媒体分块位于文字之前时也能识别本地路径。
 */
export function collectPlainTextFromParts(content) {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  const pieces = []
  for (let idx = 0; idx < content.length; idx++) {
    const part = content[idx]
    if (typeof part === "string") {
      pieces.push(part)
    } else if (isPlainObject(part) && typeof part.text === "string") {
      pieces.push(part.text)
    }
  }
  return pieces.join("\n")
}

function pickNonEmptyString(candidates) {
  for (let idx = 0; idx < candidates.length; idx++) {
    const item = candidates[idx]
    if (typeof item === "string" && item.trim()) {
      return item.trim()
    }
  }
  return null
}

function formatSizeHint(bytes) {
  if (!bytes || bytes <= 0) return null
  if (bytes < 1024) return "< 1 KB"
  if (bytes < 1024 * 1024) return "约 " + Math.max(1, Math.round(bytes / 1024)) + " KB"
  return "约 " + (bytes / (1024 * 1024)).toFixed(1) + " MB"
}

function mediaKindLabel(kind) {
  if (kind === "image") return "图片"
  if (kind === "document") return "文档"
  if (kind === "audio") return "音频"
  if (kind === "file") return "文件"
  return "附件"
}

/**
 * 判断周边文本是否已包含本地文件路径或宿主机媒体引用。
 */
export function textContainsLocalPath(text) {
  if (typeof text !== "string" || !text) return false
  if (text.indexOf("file://") >= 0 || text.indexOf("cindy-media://") >= 0) return true
  if (/path\s*=\s*["']/.test(text)) return true
  if (/(?:^|[\s"'(\[<:：])(?:~\/|\/Users\/|\/home\/|\/tmp\/|\/var\/|\/private\/|\/opt\/|\/mnt\/|[A-Za-z]:[\\/])/.test(text)) {
    return true
  }
  return /(?:^|[\s"'(\[<:：])(?:\.\.?\/|\/)[^\s"'<>]+\.(?:png|jpe?g|gif|webp|bmp|svg|heic|avif|tiff?|pdf|mp3|wav|m4a)\b/i.test(text)
}

/**
 * 解析 Responses / Anthropic / Chat 多模态分块的元信息与内联字节标记。
 */
export function inspectMediaPart(part) {
  const partType = isPlainObject(part) && typeof part.type === "string" ? part.type : "media"
  let kind = "media"
  if (
    partType === "input_image" ||
    partType === "image_url" ||
    partType === "image" ||
    partType === "computer_screenshot"
  ) {
    kind = "image"
  }
  else if (partType === "document") kind = "document"
  else if (partType === "input_audio") kind = "audio"
  else if (partType === "input_file" || partType === "file") kind = "file"

  const info = {
    kind,
    partType,
    isInlineBytes: false,
    isPlainTextDocument: false,
    plainTextData: null,
    mimeType: null,
    estimatedBytes: 0,
    url: null,
    localPath: null,
    fileId: null,
    filename: null,
  }

  if (!isPlainObject(part)) return info

  const nestedFile = isPlainObject(part.file) ? part.file : null
  const nestedAudio = isPlainObject(part.input_audio) ? part.input_audio : null
  const source = isPlainObject(part.source) ? part.source : null

  info.filename = pickNonEmptyString([
    part.filename,
    nestedFile && nestedFile.filename,
    part.title,
    part.name,
    nestedFile && nestedFile.name,
  ])
  info.localPath = pickNonEmptyString([
    part.path,
    part.file_path,
    nestedFile && nestedFile.path,
    nestedFile && nestedFile.file_path,
  ])
  info.fileId = pickNonEmptyString([
    part.file_id,
    nestedFile && nestedFile.file_id,
    source && source.file_id,
  ])

  const classifyUrlCandidate = (candidate) => {
    if (typeof candidate !== "string" || !candidate.trim()) return
    const trimmed = candidate.trim()
    const dataUri = parseDataUri(trimmed)
    if (dataUri) {
      info.isInlineBytes = true
      if (!info.mimeType && dataUri.mimeType) info.mimeType = dataUri.mimeType
      info.estimatedBytes = Math.max(info.estimatedBytes, dataUri.estimatedBytes)
      return
    }
    if (isExternalHttpUrl(trimmed)) {
      if (!info.url) info.url = trimmed
      return
    }
    const filePath = extractLocalPathCandidate(trimmed)
    if (filePath && !info.localPath) {
      info.localPath = filePath
    }
  }

  if (typeof part.image_url === "string") {
    classifyUrlCandidate(part.image_url)
  } else if (isPlainObject(part.image_url) && typeof part.image_url.url === "string") {
    classifyUrlCandidate(part.image_url.url)
  }

  classifyUrlCandidate(part.file_url)
  classifyUrlCandidate(part.url)
  if (nestedFile) {
    classifyUrlCandidate(nestedFile.file_url)
    classifyUrlCandidate(nestedFile.url)
  }

  const rawFileData = pickNonEmptyString([
    part.file_data,
    nestedFile && nestedFile.file_data,
    nestedFile && nestedFile.data,
  ])
  if (rawFileData) {
    const dataUri = parseDataUri(rawFileData)
    info.isInlineBytes = true
    if (dataUri) {
      if (!info.mimeType && dataUri.mimeType) info.mimeType = dataUri.mimeType
      info.estimatedBytes = Math.max(info.estimatedBytes, dataUri.estimatedBytes)
    } else {
      info.estimatedBytes = Math.max(info.estimatedBytes, estimateBase64Bytes(rawFileData))
    }
  }

  if (kind === "audio") {
    const rawAudioData = pickNonEmptyString([nestedAudio && nestedAudio.data, part.data])
    const audioFormat = pickNonEmptyString([nestedAudio && nestedAudio.format, part.format])
    if (audioFormat && !info.mimeType) {
      info.mimeType = "audio/" + audioFormat
    }
    if (rawAudioData) {
      info.isInlineBytes = true
      info.estimatedBytes = Math.max(info.estimatedBytes, estimateBase64Bytes(rawAudioData))
    }
  }

  if (source) {
    if (typeof source.media_type === "string" && source.media_type && !info.mimeType) {
      info.mimeType = source.media_type
    }
    if (source.type === "base64" && typeof source.data === "string") {
      info.isInlineBytes = true
      info.estimatedBytes = Math.max(info.estimatedBytes, estimateBase64Bytes(source.data))
    } else if (source.type === "url" && typeof source.url === "string") {
      classifyUrlCandidate(source.url)
    } else if (source.type === "text" && typeof source.data === "string") {
      info.isPlainTextDocument = true
      info.plainTextData = source.data
    }
  }

  return info
}

function shouldOmitMediaPart(info, archiveMediaMode) {
  if (archiveMediaMode === "keep") return false
  if (archiveMediaMode === "omit") return true
  if (info.isInlineBytes) return true
  if (info.localPath && !info.url && !info.fileId) return true
  return false
}

function cloneMediaPartForArchive(part, stripCacheControl) {
  const clean = cloneJson(part)
  if (stripCacheControl && isPlainObject(clean)) {
    delete clean.cache_control
  }
  return clean
}

function formatInlineOmittedPlaceholder(info, hasSurroundingPath) {
  const label = mediaKindLabel(info.kind)
  const meta = []
  if (info.mimeType) meta.push(info.mimeType)
  const sizeHint = formatSizeHint(info.estimatedBytes)
  if (sizeHint) meta.push(sizeHint)
  if (info.localPath) meta.push("路径: " + info.localPath)
  if (info.filename) meta.push("文件名: " + info.filename)
  if (info.url) meta.push("外链: " + info.url)
  if (info.fileId) meta.push("file_id=" + info.fileId)
  const metaStr = meta.length > 0 ? "（" + meta.join("，") + "）" : ""
  const hasPath = Boolean(info.localPath) || hasSurroundingPath
  const guidance = hasPath
    ? "本地路径已保留，如需重看请读取路径或请用户重发"
    : "如需重看请参考上下文路径或请用户重发"
  return "[历史" + label + "已省略内联字节" + metaStr + "；" + guidance + "]"
}

/**
 * 按归档多模态策略处理单条媒体分块：决定是否保留原分块并返回归档文本占位说明。
 */
export function processArchivedMediaPart(part, archiveMediaMode = "omit-inline", mediaParts = null, options = null) {
  const mode = archiveMediaMode === "keep" || archiveMediaMode === "omit" ? archiveMediaMode : "omit-inline"
  const stripCacheControl = Boolean(options && options.stripCacheControl)
  const hasSurroundingPath = textContainsLocalPath(options && options.surroundingText)
  const stats = options && isPlainObject(options.stats) ? options.stats : null
  const info = inspectMediaPart(part)
  const label = mediaKindLabel(info.kind)

  if (mode === "keep") {
    if (mediaParts) {
      mediaParts.push(cloneMediaPartForArchive(part, stripCacheControl))
      if (stats) stats.retained += 1
    }
    return "[" + info.partType + " 原始多模态内容已保留在附件分块]"
  }

  if (mode === "omit-inline") {
    if (info.isInlineBytes) {
      if (stats) stats.omitted += 1
      return formatInlineOmittedPlaceholder(info, hasSurroundingPath)
    }
    if (info.localPath && !info.url && !info.fileId) {
      if (stats) stats.omitted += 1
      const pathMeta = ["路径: " + info.localPath]
      if (info.filename) pathMeta.push("文件名: " + info.filename)
      return "[历史" + label + "已转为路径引用（" + pathMeta.join("，") + "）；如需重看请读取本地路径或请用户重发]"
    }
    if (mediaParts) {
      mediaParts.push(cloneMediaPartForArchive(part, stripCacheControl))
      if (stats) stats.retained += 1
    }
    if (info.url) {
      const urlMeta = [info.url]
      if (info.filename) urlMeta.push("文件名: " + info.filename)
      return "[历史" + label + "外链已保留（" + urlMeta.join("，") + "）]"
    }
    if (info.fileId) {
      const idMeta = ["file_id=" + info.fileId]
      if (info.filename) idMeta.push("文件名: " + info.filename)
      return "[历史" + label + "引用已保留（" + idMeta.join("，") + "）]"
    }
    return "[" + info.partType + " 原始多模态内容已保留在附件分块]"
  }

  // mode === "omit"：归档纯文本化，不附带任何多模态附件分块
  if (stats) stats.omitted += 1
  if (info.isPlainTextDocument && info.plainTextData !== null) {
    const title = info.filename ? "（" + info.filename + "）" : ""
    return "[历史文档" + title + "]\n" + info.plainTextData
  }
  if (info.isInlineBytes) {
    return formatInlineOmittedPlaceholder(info, hasSurroundingPath)
  }
  if (info.url) {
    const urlMeta = ["外链: " + info.url]
    if (info.filename) urlMeta.push("文件名: " + info.filename)
    return "[历史" + label + "已省略附件分块（" + urlMeta.join("，") + "）；如需查看请访问外链或请用户重发]"
  }
  if (info.fileId) {
    const idMeta = ["file_id=" + info.fileId]
    if (info.filename) idMeta.push("文件名: " + info.filename)
    return "[历史" + label + "已省略附件分块（" + idMeta.join("，") + "）；如需重看请参考上下文或请用户重发]"
  }
  if (info.localPath) {
    const pathMeta = ["路径: " + info.localPath]
    if (info.filename) pathMeta.push("文件名: " + info.filename)
    return "[历史" + label + "已省略附件分块（" + pathMeta.join("，") + "）；如需重看请读取本地路径或请用户重发]"
  }
  const fallbackMeta = [info.partType]
  if (info.filename) fallbackMeta.push("文件名: " + info.filename)
  return "[历史" + label + "已省略附件分块（" + fallbackMeta.join("，") + "）；如需重看请参考上下文或请用户重发]"
}

function isLikelyMediaPart(node) {
  if (!isPlainObject(node) || typeof node.type !== "string" || !KNOWN_MEDIA_PART_TYPES.has(node.type)) {
    return false
  }
  return (
    node.image_url !== undefined ||
    node.source !== undefined ||
    node.file_data !== undefined ||
    node.file_id !== undefined ||
    node.file_url !== undefined ||
    node.url !== undefined ||
    node.path !== undefined ||
    node.file_path !== undefined ||
    node.input_audio !== undefined ||
    isPlainObject(node.file) ||
    (node.type === "input_audio" && typeof node.data === "string")
  )
}

function estimateNodeArchiveBytes(node, archiveMediaMode, depth) {
  if (depth > 48 || node === null || node === undefined) return 4
  const type = typeof node
  if (type === "string") return utf8ByteLength(node) + 2
  if (type === "number" || type === "boolean") return String(node).length
  if (Array.isArray(node)) {
    let total = 2
    for (let idx = 0; idx < node.length; idx++) {
      total += estimateNodeArchiveBytes(node[idx], archiveMediaMode, depth + 1) + 1
    }
    return total
  }
  if (isPlainObject(node)) {
    if (isLikelyMediaPart(node)) {
      const info = inspectMediaPart(node)
      if (info.isPlainTextDocument && info.plainTextData !== null) {
        return utf8ByteLength(info.plainTextData) + 64
      }
      if (shouldOmitMediaPart(info, archiveMediaMode)) {
        let extra = 0
        if (info.url) extra += utf8ByteLength(info.url)
        if (info.localPath) extra += utf8ByteLength(info.localPath)
        if (info.filename) extra += utf8ByteLength(info.filename)
        if (info.fileId) extra += utf8ByteLength(info.fileId)
        return 160 + extra
      }
    }
    let total = 2
    const keys = Object.keys(node)
    for (let idx = 0; idx < keys.length; idx++) {
      const key = keys[idx]
      total += utf8ByteLength(key) + 4 + estimateNodeArchiveBytes(node[key], archiveMediaMode, depth + 1)
    }
    return total
  }
  return 8
}

/**
 * 估算任意消息/条目在指定归档多模态策略下的归档体积（字节）。
 * 在省略内联字节模式下不将巨型 Base64 计入体积，避免误触发 maxArchiveBytes 提前拆箱。
 */
export function estimateArchiveByteSize(value, archiveMediaMode = "omit-inline") {
  if (archiveMediaMode === "keep") {
    return utf8ByteLength(safeJsonStringify(value))
  }
  return estimateNodeArchiveBytes(value, archiveMediaMode, 0)
}
