// Codex / OpenAI Responses 协议无损分代折叠适配器

import { cloneJson, hasOwn, isPlainObject, safeJsonStringify, shallowCloneWithout } from "./hash.js"
import {
  collectPlainTextFromParts,
  estimateArchiveByteSize,
  formatArchiveAckText,
  formatIntraTurnArchiveText,
  formatWholeTurnArchiveText,
  processArchivedMediaPart,
  splitTextByBytes,
  stringifyPayload,
} from "./archive.js"

const PAIRED_CALL_TYPES = new Set([
  "function_call",
  "custom_tool_call",
  "local_shell_call",
  "apply_patch_call",
  "tool_search_call",
  "computer_call",
])

const PAIRED_OUTPUT_TYPES = new Set([
  "function_call_output",
  "custom_tool_call_output",
  "local_shell_call_output",
  "apply_patch_call_output",
  "tool_search_output",
  "computer_call_output",
])

const SELF_CONTAINED_CALL_TYPES = new Set([
  "mcp_call",
  "web_search_call",
  "file_search_call",
  "code_interpreter_call",
  "image_generation_call",
])

// 可安全剥离服务端签发 item.id 的条目白名单（参考 middleware-codex-history，绝不删 call_id）
const PORTABLE_ID_TYPES = new Set([
  "message",
  "agent_message",
  "function_call",
  "function_call_output",
  "custom_tool_call",
  "custom_tool_call_output",
  "local_shell_call",
  "local_shell_call_output",
  "apply_patch_call",
  "apply_patch_call_output",
  "tool_search_call",
  "tool_search_output",
  "computer_call",
  "computer_call_output",
  "additional_tools",
  "mcp_call",
  "code_interpreter_call",
  "file_search_call",
  "image_generation_call",
])

const MEDIA_PART_TYPES = new Set(["input_image", "image_url", "input_file", "input_audio", "file"])

function isMessageLike(item) {
  return (
    isPlainObject(item) &&
    (item.type === "message" ||
      item.type === "agent_message" ||
      (item.type === undefined && typeof item.role === "string" && item.content !== undefined))
  )
}

function getMessageRole(item) {
  if (!isPlainObject(item)) return ""
  if (item.type === "agent_message") return item.role || "assistant"
  return typeof item.role === "string" ? item.role : ""
}

function isUserItem(item) {
  return isMessageLike(item) && getMessageRole(item) === "user"
}

function isAssistantItem(item) {
  return isMessageLike(item) && getMessageRole(item) === "assistant"
}

function isCompactionBarrierItem(item) {
  return isPlainObject(item) && (item.type === "compaction" || item.type === "compaction_summary")
}

function isReasoningItem(item) {
  return isPlainObject(item) && item.type === "reasoning"
}

function extractTextAndMediaFromContent(content, mediaParts, archiveMediaMode = "omit-inline", mediaStats = null) {
  if (typeof content === "string") return content
  if (isPlainObject(content) && MEDIA_PART_TYPES.has(content.type)) {
    return processArchivedMediaPart(content, archiveMediaMode, mediaParts, { stats: mediaStats })
  }
  if (!Array.isArray(content)) return stringifyPayload(content)

  const surroundingText = collectPlainTextFromParts(content)
  const textPieces = []
  for (let idx = 0; idx < content.length; idx++) {
    const part = content[idx]
    if (typeof part === "string") {
      textPieces.push(part)
      continue
    }
    if (!isPlainObject(part)) continue
    if (part.type === "encrypted_content") continue

    if (
      (part.type === "input_text" || part.type === "output_text" || part.type === "text") &&
      typeof part.text === "string"
    ) {
      textPieces.push(part.text)
    } else if (part.type === "refusal" && typeof part.refusal === "string") {
      textPieces.push("[Refusal] " + part.refusal)
    } else if (MEDIA_PART_TYPES.has(part.type)) {
      textPieces.push(
        processArchivedMediaPart(part, archiveMediaMode, mediaParts, {
          surroundingText,
          stats: mediaStats,
        }),
      )
    } else if (part.type === "computer_screenshot" && archiveMediaMode !== "keep") {
      textPieces.push(
        processArchivedMediaPart(part, archiveMediaMode, null, {
          surroundingText,
          stats: mediaStats,
        }),
      )
    } else if (typeof part.text === "string") {
      textPieces.push(part.text)
    } else {
      textPieces.push(safeJsonStringify(part))
    }
  }
  return textPieces.join("\n")
}

function extractPlainText(item) {
  if (!isPlainObject(item)) return ""
  return collectPlainTextFromParts(item.content)
}

function stripVolatileFields(item) {
  const copy = cloneJson(item)
  if (isPlainObject(copy)) {
    delete copy.id
    delete copy.encrypted_content
    delete copy.internal_chat_message_metadata_passthrough
  }
  return copy
}

/**
 * 将单个 Responses item 无损序列化为归档文本，同时提取多模态附件。
 */
function serializeResponsesItem(item, mediaParts, archiveMediaMode = "omit-inline", mediaStats = null) {
  if (!isPlainObject(item)) return String(item ?? "")

  if (isMessageLike(item)) {
    const role = getMessageRole(item)
    const label =
      role === "user"
        ? "User"
        : role === "assistant"
          ? "Assistant"
          : role === "developer"
            ? "Developer"
            : role === "system"
              ? "System"
              : role || "Message"
    const text = extractTextAndMediaFromContent(item.content, mediaParts, archiveMediaMode, mediaStats)
    return "[" + label + "]\n" + text
  }

  if (isReasoningItem(item)) {
    if (Array.isArray(item.summary) && item.summary.length > 0) {
      const summaries = []
      for (let idx = 0; idx < item.summary.length; idx++) {
        const entry = item.summary[idx]
        if (isPlainObject(entry) && typeof entry.text === "string" && entry.text) {
          summaries.push(entry.text)
        }
      }
      if (summaries.length > 0) {
        return "[Reasoning Summary]\n" + summaries.join("\n")
      }
    }
    return ""
  }

  if (item.type === "function_call") {
    const name = item.name || "unknown"
    const callId = item.call_id ? " (call_id=" + item.call_id + ")" : ""
    return "[Tool Call: " + name + callId + "]\n" + stringifyPayload(item.arguments)
  }

  if (item.type === "function_call_output") {
    const callId = item.call_id ? " (call_id=" + item.call_id + ")" : ""
    const outText = extractTextAndMediaFromContent(item.output, mediaParts, archiveMediaMode, mediaStats)
    return "[Tool Output" + callId + "]\n" + outText
  }

  if (item.type === "custom_tool_call") {
    const name = item.name || "custom_tool"
    const callId = item.call_id ? " (call_id=" + item.call_id + ")" : ""
    return "[Custom Tool Call: " + name + callId + "]\n" + stringifyPayload(item.input)
  }

  if (item.type === "custom_tool_call_output") {
    const callId = item.call_id ? " (call_id=" + item.call_id + ")" : ""
    const outText = extractTextAndMediaFromContent(item.output, mediaParts, archiveMediaMode, mediaStats)
    return "[Custom Tool Output" + callId + "]\n" + outText
  }

  if (item.type === "local_shell_call") {
    const callId = item.call_id ? " (call_id=" + item.call_id + ")" : ""
    return "[Local Shell Call" + callId + "]\n" + stringifyPayload(item.action !== undefined ? item.action : item)
  }

  if (item.type === "local_shell_call_output") {
    const callId = item.call_id ? " (call_id=" + item.call_id + ")" : ""
    const outText = extractTextAndMediaFromContent(item.output, mediaParts, archiveMediaMode, mediaStats)
    return "[Local Shell Output" + callId + "]\n" + outText
  }

  if (item.type === "apply_patch_call") {
    const callId = item.call_id ? " (call_id=" + item.call_id + ")" : ""
    return "[Apply Patch Call" + callId + "]\n" + stringifyPayload(item.operation !== undefined ? item.operation : item)
  }

  if (item.type === "apply_patch_call_output") {
    const callId = item.call_id ? " (call_id=" + item.call_id + ")" : ""
    const outText = extractTextAndMediaFromContent(item.output, mediaParts, archiveMediaMode, mediaStats)
    return "[Apply Patch Output" + callId + "]\n" + outText
  }

  if (item.type === "tool_search_call" || item.type === "tool_search_output") {
    const callId = item.call_id ? " (call_id=" + item.call_id + ")" : ""
    return "[" + item.type + callId + "]\n" + safeJsonStringify(stripVolatileFields(item))
  }

  if (item.type === "computer_call_output") {
    const callId = item.call_id ? " (call_id=" + item.call_id + ")" : ""
    if (archiveMediaMode !== "keep" && isPlainObject(item.output) && item.output.type === "computer_screenshot") {
      const placeholder = processArchivedMediaPart(item.output, archiveMediaMode, null, { stats: mediaStats })
      return "[computer_call_output" + callId + "]\n" + placeholder
    }
    if (archiveMediaMode !== "keep" && Array.isArray(item.output)) {
      const outText = extractTextAndMediaFromContent(item.output, mediaParts, archiveMediaMode, mediaStats)
      return "[computer_call_output" + callId + "]\n" + outText
    }
    return "[computer_call_output" + callId + "]\n" + safeJsonStringify(stripVolatileFields(item))
  }

  if (item.type === "computer_call") {
    const callId = item.call_id ? " (call_id=" + item.call_id + ")" : ""
    return "[" + item.type + callId + "]\n" + safeJsonStringify(stripVolatileFields(item))
  }

  if (SELF_CONTAINED_CALL_TYPES.has(item.type)) {
    return "[" + item.type + "]\n" + safeJsonStringify(stripVolatileFields(item))
  }

  return "[" + (item.type || "item") + "]\n" + safeJsonStringify(stripVolatileFields(item))
}

function serializeItems(items, mediaParts, archiveMediaMode = "omit-inline", mediaStats = null) {
  const lines = []
  for (let idx = 0; idx < items.length; idx++) {
    const text = serializeResponsesItem(items[idx], mediaParts, archiveMediaMode, mediaStats)
    if (text) lines.push(text)
  }
  return lines.join("\n\n")
}

/**
 * 将单轮内部的工具与消息流切分为原子闭合片段，确保并发工具调用对永不被拆散。
 *
 * 计数模式：
 * - model-turns（默认）：按「被 user 或 *_call_output 隔开的连续模型输出段数」精准计步；
 *   同一次模型回复中的 reasoning + assistant 解说 + 并发多工具调用合并计为 1 段，
 *   轮末独立 assistant 回复计为 1 段，连续多条 assistant 消息合并计为 1 段。
 * - tool-calls：按单个工具调用条数计步，独立 assistant 回复不计步。
 */
function segmentTurnBody(bodyItems, stepCountMode = "model-turns", archiveMediaMode = "omit-inline") {
  const isModelTurns = stepCountMode === "model-turns"
  const segments = []
  const openCallIds = new Set()
  let batchItems = []
  let batchToolCalls = 0
  let batchModelTurns = 0
  let inBatchModelRun = false

  // 暂存紧贴工具调用前的连续 reasoning / assistant 条目，确保与同一轮工具调用合算为 1 段模型输出
  let pendingModelItems = []
  let pendingHasAssistant = false

  const flushPendingModel = () => {
    if (pendingModelItems.length === 0) return
    const items = pendingModelItems
    segments.push({
      kind: "text",
      closed: true,
      stepCount: isModelTurns && pendingHasAssistant ? 1 : 0,
      extraUserTurns: 0,
      getByteSize: () => estimateArchiveByteSize(items, archiveMediaMode),
      items,
    })
    pendingModelItems = []
    pendingHasAssistant = false
  }

  const flushBatch = (closed) => {
    if (batchItems.length === 0) return
    const items = batchItems
    const stepCount = isModelTurns ? Math.max(1, batchModelTurns) : Math.max(1, batchToolCalls)
    segments.push({
      kind: closed ? "step_batch" : "open_step",
      closed,
      stepCount,
      extraUserTurns: 0,
      getByteSize: () => estimateArchiveByteSize(items, archiveMediaMode),
      items,
    })
    batchItems = []
    batchToolCalls = 0
    batchModelTurns = 0
    inBatchModelRun = false
  }

  for (let idx = 0; idx < bodyItems.length; idx++) {
    const item = bodyItems[idx]
    const itemType = isPlainObject(item) ? item.type : ""

    if (openCallIds.size > 0) {
      batchItems.push(item)
      if (PAIRED_CALL_TYPES.has(itemType)) {
        batchToolCalls += 1
        if (!inBatchModelRun) {
          batchModelTurns += 1
          inBatchModelRun = true
        }
        if (typeof item.call_id === "string" && item.call_id) {
          openCallIds.add(item.call_id)
        }
      } else if (PAIRED_OUTPUT_TYPES.has(itemType)) {
        inBatchModelRun = false
        if (typeof item.call_id === "string" && item.call_id) {
          openCallIds.delete(item.call_id)
        }
        if (openCallIds.size === 0) {
          flushBatch(true)
        }
      } else if (SELF_CONTAINED_CALL_TYPES.has(itemType)) {
        batchToolCalls += 1
        if (!inBatchModelRun) {
          batchModelTurns += 1
          inBatchModelRun = true
        }
      } else if (isAssistantItem(item)) {
        if (!inBatchModelRun) {
          batchModelTurns += 1
          inBatchModelRun = true
        }
      } else if (!isReasoningItem(item)) {
        inBatchModelRun = false
      }
      continue
    }

    if (PAIRED_CALL_TYPES.has(itemType)) {
      if (pendingModelItems.length > 0) {
        for (let pIdx = 0; pIdx < pendingModelItems.length; pIdx++) {
          batchItems.push(pendingModelItems[pIdx])
        }
        pendingModelItems = []
        pendingHasAssistant = false
      }
      batchItems.push(item)
      batchToolCalls += 1
      if (!inBatchModelRun) {
        batchModelTurns += 1
        inBatchModelRun = true
      }
      if (typeof item.call_id === "string" && item.call_id) {
        openCallIds.add(item.call_id)
      }
      continue
    }

    if (PAIRED_OUTPUT_TYPES.has(itemType)) {
      if (batchItems.length > 0) {
        batchItems.push(item)
        inBatchModelRun = false
        flushBatch(true)
      } else {
        flushPendingModel()
        const singleItem = item
        segments.push({
          kind: "text",
          closed: true,
          stepCount: 0,
          extraUserTurns: 0,
          getByteSize: () => estimateArchiveByteSize(singleItem, archiveMediaMode),
          items: [singleItem],
        })
      }
      continue
    }

    if (batchItems.length > 0) {
      flushBatch(false)
    }

    if (SELF_CONTAINED_CALL_TYPES.has(itemType)) {
      const items = pendingModelItems.length > 0 ? pendingModelItems.concat([item]) : [item]
      pendingModelItems = []
      pendingHasAssistant = false
      segments.push({
        kind: "step_batch",
        closed: true,
        stepCount: 1,
        extraUserTurns: 0,
        getByteSize: () => estimateArchiveByteSize(items, archiveMediaMode),
        items,
      })
      continue
    }

    if (isAssistantItem(item)) {
      pendingModelItems.push(item)
      pendingHasAssistant = true
      continue
    }

    if (isReasoningItem(item)) {
      pendingModelItems.push(item)
      continue
    }

    flushPendingModel()
    const singleItem = item
    segments.push({
      kind: "text",
      closed: true,
      stepCount: 0,
      extraUserTurns: 0,
      getByteSize: () => estimateArchiveByteSize(singleItem, archiveMediaMode),
      items: [singleItem],
    })
  }

  if (batchItems.length > 0) {
    flushBatch(openCallIds.size === 0)
  }
  flushPendingModel()

  return segments
}

/**
 * 解析 Responses body.input，分离前置指令/加密压缩屏障与可折叠逻辑轮次。
 */
export function parseResponsesInput(body, policy) {
  if (!isPlainObject(body) || !Array.isArray(body.input) || body.input.length === 0) {
    return null
  }

  const input = body.input
  const encryptedCompactionSeeds = []
  let lastBarrierIdx = -1

  for (let idx = 0; idx < input.length; idx++) {
    const item = input[idx]
    if (isCompactionBarrierItem(item)) {
      const seed =
        typeof item.encrypted_content === "string" && item.encrypted_content
          ? item.encrypted_content
          : typeof item.id === "string" && item.id
            ? item.id
            : safeJsonStringify(item)
      encryptedCompactionSeeds.push(seed)
      if (policy.compaction.preserveCompactionItems) {
        lastBarrierIdx = idx
      }
    }
  }

  let scanStart = lastBarrierIdx + 1
  while (scanStart < input.length && !isUserItem(input[scanStart])) {
    scanStart += 1
  }

  const fixedPrefix = input.slice(0, scanStart)
  const turns = []
  const userTexts = []

  let currentUserItem = null
  let currentBodyItems = []

  const stepCountMode = policy?.watermarks?.stepCountMode || "model-turns"
  const archiveMediaMode = policy?.archive?.media || "omit-inline"

  let fixedPrefixTurns = 0
  let fixedPrefixSteps = 0
  if (fixedPrefix.length > 0) {
    let prefixBody = []
    const flushPrefixBody = () => {
      if (prefixBody.length === 0) return
      const segs = segmentTurnBody(prefixBody, stepCountMode, archiveMediaMode)
      for (let idx = 0; idx < segs.length; idx++) {
        fixedPrefixSteps += segs[idx].stepCount
      }
      prefixBody = []
    }
    for (let idx = 0; idx < fixedPrefix.length; idx++) {
      const item = fixedPrefix[idx]
      if (isUserItem(item)) {
        flushPrefixBody()
        fixedPrefixTurns += 1
      } else if (
        isAssistantItem(item) ||
        isReasoningItem(item) ||
        PAIRED_CALL_TYPES.has(item?.type) ||
        PAIRED_OUTPUT_TYPES.has(item?.type) ||
        SELF_CONTAINED_CALL_TYPES.has(item?.type)
      ) {
        prefixBody.push(item)
      }
    }
    flushPrefixBody()
  }

  const pushTurn = () => {
    if (!currentUserItem) return
    const turnNumber = turns.length + 1
    const userItemRef = currentUserItem
    const bodyItemsRef = currentBodyItems
    const segments = segmentTurnBody(bodyItemsRef, stepCountMode, archiveMediaMode)
    let stepCount = 0
    for (let idx = 0; idx < segments.length; idx++) {
      stepCount += segments[idx].stepCount
    }
    const userText = extractPlainText(userItemRef)
    userTexts.push(userText)

    turns.push({
      turnNumber,
      stepCount,
      extraUserTurns: 0,
      getByteSize: () => {
        let total = estimateArchiveByteSize(userItemRef, archiveMediaMode)
        for (let idx = 0; idx < segments.length; idx++) {
          const seg = segments[idx]
          if (typeof seg.byteSize !== "number" && typeof seg.getByteSize === "function") {
            seg.byteSize = seg.getByteSize()
          }
          total += seg.byteSize || 0
        }
        return total
      },
      segments,
      raw: {
        userItem: userItemRef,
        bodyItems: bodyItemsRef,
      },
    })
  }

  for (let idx = scanStart; idx < input.length; idx++) {
    const item = input[idx]
    if (isUserItem(item)) {
      pushTurn()
      currentUserItem = item
      currentBodyItems = []
    } else if (currentUserItem) {
      currentBodyItems.push(item)
    }
  }
  pushTurn()

  return {
    fixedPrefix,
    fixedPrefixTurns,
    fixedPrefixSteps,
    turns,
    userTexts,
    encryptedCompactionSeeds,
    baseSessionKey: typeof body.prompt_cache_key === "string" ? body.prompt_cache_key : "",
  }
}

function removeNestedEncryptedParts(value) {
  if (Array.isArray(value)) {
    const out = []
    for (let idx = 0; idx < value.length; idx++) {
      const entry = value[idx]
      if (isPlainObject(entry) && entry.type === "encrypted_content") continue
      out.push(removeNestedEncryptedParts(entry))
    }
    return out
  }
  if (!isPlainObject(value)) return value
  const copy = {}
  const keys = Object.keys(value)
  for (let idx = 0; idx < keys.length; idx++) {
    const key = keys[idx]
    copy[key] = removeNestedEncryptedParts(value[key])
  }
  return copy
}

function portableWebSearchMessage(item) {
  const record = stripVolatileFields(item)
  delete record.type
  return {
    type: "message",
    role: "assistant",
    content: [
      {
        type: "output_text",
        text:
          "[Historical web search activity; read-only record, not a new tool call.]\n" +
          safeJsonStringify(record),
      },
    ],
  }
}

/**
 * 跨会话滚动时对保留条目执行安全清洗（剥离服务端 item.id、历史 reasoning 密文与嵌套加密块）。
 */
function sanitizeRetainedItem(item, policy, folded) {
  if (!isPlainObject(item)) return cloneJson(item)
  if (isCompactionBarrierItem(item)) return cloneJson(item)
  if (isReasoningItem(item) && policy.responses.dropReasoningOnRollover) {
    return null
  }
  if (item.type === "web_search_call" && folded && policy.responses.convertWebSearchOnFold) {
    return portableWebSearchMessage(item)
  }

  const cleaned = removeNestedEncryptedParts(item)
  const isBareMsg =
    cleaned.type === undefined && typeof cleaned.role === "string" && cleaned.content !== undefined
  if (policy.responses.stripServerItemIds && (PORTABLE_ID_TYPES.has(cleaned.type) || isBareMsg)) {
    if (hasOwn(cleaned, "id")) {
      delete cleaned.id
    }
  }
  return cleaned
}

function ensureResponsesUserContentArray(userItem) {
  const copy = cloneJson(userItem)
  if (!copy.type) copy.type = "message"
  if (typeof copy.content === "string") {
    copy.content = [{ type: "input_text", text: copy.content }]
  } else if (Array.isArray(copy.content)) {
    copy.content = copy.content.map((part) =>
      typeof part === "string" ? { type: "input_text", text: part } : part,
    )
  } else {
    copy.content = [{ type: "input_text", text: stringifyPayload(copy.content) }]
  }
  return copy
}

/**
 * 按折叠计划重建完整的 Responses 请求体。
 */
export function applyResponsesPlan(body, parsed, plan, keyResult, policy) {
  const archiveMediaMode = policy?.archive?.media || "omit-inline"
  const mediaStats = { omitted: 0, retained: 0 }
  const didRollover = plan.folded || keyResult.rotated
  if (!didRollover) {
    return { modified: false, body, mediaStats }
  }

  const nextBody = shallowCloneWithout(body, "input")
  const nextInput = []
  const maxPartBytes = policy.watermarks.maxArchiveBytes

  // 1. 保留前置指令和加密 compaction barrier
  for (let idx = 0; idx < parsed.fixedPrefix.length; idx++) {
    const item = parsed.fixedPrefix[idx]
    if (isCompactionBarrierItem(item)) {
      nextInput.push(cloneJson(item))
    } else {
      const sanitized = sanitizeRetainedItem(item, policy, plan.folded)
      if (sanitized !== null) nextInput.push(sanitized)
    }
  }

  // 2. 写入确定性整轮无损归档块（每块固定占 1 轮，0 个工具步）
  for (let idx = 0; idx < plan.archiveChunks.length; idx++) {
    const chunk = plan.archiveChunks[idx]
    const displayIdx = idx + 1
    const mediaParts = []
    const serializedTurns = []

    for (let turnIdx = 0; turnIdx < chunk.turns.length; turnIdx++) {
      const turn = chunk.turns[turnIdx]
      const turnItems = [turn.raw.userItem].concat(turn.raw.bodyItems)
      serializedTurns.push({
        turnNumber: turn.turnNumber,
        text: serializeItems(turnItems, mediaParts, archiveMediaMode, mediaStats),
      })
    }

    const archiveText = formatWholeTurnArchiveText(chunk, displayIdx, serializedTurns, policy.archive)
    const textPieces = splitTextByBytes(archiveText, maxPartBytes)
    const userContent = []
    for (let pieceIdx = 0; pieceIdx < textPieces.length; pieceIdx++) {
      userContent.push({ type: "input_text", text: textPieces[pieceIdx] })
    }
    for (let mediaIdx = 0; mediaIdx < mediaParts.length; mediaIdx++) {
      userContent.push(mediaParts[mediaIdx])
    }

    nextInput.push({
      type: "message",
      role: "user",
      content: userContent,
    })
    nextInput.push({
      type: "message",
      role: "assistant",
      content: [
        {
          type: "output_text",
          text: formatArchiveAckText(chunk, displayIdx, policy.watermarks.stepCountMode, policy.archive),
        },
      ],
    })
  }

  // 3. 写入保留的活跃轮次（含可选单轮内工具步骤归档块）
  for (let idx = 0; idx < plan.retainedTurns.length; idx++) {
    const retained = plan.retainedTurns[idx]
    let userItem = sanitizeRetainedItem(retained.turn.raw.userItem, policy, plan.folded)

    if (retained.foldedStepChunks.length > 0 && userItem) {
      userItem = ensureResponsesUserContentArray(userItem)
      for (let chunkIdx = 0; chunkIdx < retained.foldedStepChunks.length; chunkIdx++) {
        const stepChunk = retained.foldedStepChunks[chunkIdx]
        const stepItems = []
        for (let segIdx = 0; segIdx < stepChunk.segments.length; segIdx++) {
          const segItems = stepChunk.segments[segIdx].items
          for (let itemIdx = 0; itemIdx < segItems.length; itemIdx++) {
            stepItems.push(segItems[itemIdx])
          }
        }
        const mediaParts = []
        const bodyText = serializeItems(stepItems, mediaParts, archiveMediaMode, mediaStats)
        const archiveText = formatIntraTurnArchiveText(stepChunk, retained.turn.turnNumber, bodyText, policy.archive)
        const textPieces = splitTextByBytes(archiveText, maxPartBytes)
        for (let pieceIdx = 0; pieceIdx < textPieces.length; pieceIdx++) {
          userItem.content.push({ type: "input_text", text: textPieces[pieceIdx] })
        }
        for (let mediaIdx = 0; mediaIdx < mediaParts.length; mediaIdx++) {
          userItem.content.push(mediaParts[mediaIdx])
        }
      }
    }

    if (userItem) nextInput.push(userItem)

    for (let segIdx = 0; segIdx < retained.activeSegments.length; segIdx++) {
      const segItems = retained.activeSegments[segIdx].items
      for (let itemIdx = 0; itemIdx < segItems.length; itemIdx++) {
        const sanitized = sanitizeRetainedItem(segItems[itemIdx], policy, plan.folded)
        if (sanitized !== null) nextInput.push(sanitized)
      }
    }
  }

  nextBody.input = nextInput

  // 4. 顶层跨会话字段处理
  if (policy.responses.dropPreviousResponseId) {
    delete nextBody.previous_response_id
    delete nextBody.conversation
  }
  if (!policy.responses.preserveEncryptedInclude && Array.isArray(nextBody.include)) {
    nextBody.include = nextBody.include.filter((entry) => entry !== "reasoning.encrypted_content")
  }
  if (keyResult.rotated) {
    nextBody.prompt_cache_key = keyResult.nextKey
  }

  return { modified: true, body: nextBody, mediaStats }
}
