// OpenAI Chat Completions 协议无损分代折叠适配器

import { cloneJson, isPlainObject, safeJsonStringify, shallowCloneWithout } from "./hash.js"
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

const CHAT_MEDIA_TYPES = new Set(["image_url", "input_audio", "file"])

function extractChatTextAndMedia(content, mediaParts, archiveMediaMode = "omit-inline", mediaStats = null) {
  if (typeof content === "string") return content
  if (content === null || content === undefined) return ""
  if (!Array.isArray(content)) return stringifyPayload(content)

  const surroundingText = collectPlainTextFromParts(content)
  const pieces = []
  for (let idx = 0; idx < content.length; idx++) {
    const part = content[idx]
    if (typeof part === "string") {
      pieces.push(part)
    } else if (isPlainObject(part) && part.type === "text" && typeof part.text === "string") {
      pieces.push(part.text)
    } else if (isPlainObject(part) && CHAT_MEDIA_TYPES.has(part.type)) {
      pieces.push(
        processArchivedMediaPart(part, archiveMediaMode, mediaParts, {
          surroundingText,
          stats: mediaStats,
        }),
      )
    } else {
      pieces.push(safeJsonStringify(part))
    }
  }
  return pieces.join("\n")
}

function serializeChatMessage(msg, mediaParts, archiveMediaMode = "omit-inline", mediaStats = null) {
  if (!isPlainObject(msg)) return ""
  const role = msg.role || "message"

  if (role === "tool") {
    const callId = msg.tool_call_id ? " (tool_call_id=" + msg.tool_call_id + ")" : ""
    const name = msg.name ? " " + msg.name : ""
    return (
      "[Tool Output" +
      name +
      callId +
      "]\n" +
      extractChatTextAndMedia(msg.content, mediaParts, archiveMediaMode, mediaStats)
    )
  }

  if (role === "function") {
    const name = msg.name ? ": " + msg.name : ""
    return (
      "[Function Output" +
      name +
      "]\n" +
      extractChatTextAndMedia(msg.content, mediaParts, archiveMediaMode, mediaStats)
    )
  }

  const lines = []
  const label =
    role === "user"
      ? "User"
      : role === "assistant"
        ? "Assistant"
        : role === "developer"
          ? "Developer"
          : role === "system"
            ? "System"
            : role
  const contentText = extractChatTextAndMedia(msg.content, mediaParts, archiveMediaMode, mediaStats)
  if (contentText) {
    lines.push("[" + label + "]\n" + contentText)
  }

  if (Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
    for (let idx = 0; idx < msg.tool_calls.length; idx++) {
      const call = msg.tool_calls[idx]
      const fnName = call?.function?.name || call?.name || "unknown"
      const callId = call?.id ? " (id=" + call.id + ")" : ""
      const fnArgs = call?.function?.arguments !== undefined ? call.function.arguments : call?.arguments
      lines.push("[Tool Call: " + fnName + callId + "]\n" + stringifyPayload(fnArgs))
    }
  } else if (isPlainObject(msg.function_call)) {
    const fnName = msg.function_call.name || "unknown"
    lines.push("[Function Call: " + fnName + "]\n" + stringifyPayload(msg.function_call.arguments))
  }

  return lines.join("\n\n")
}

function serializeChatMessages(messages, mediaParts, archiveMediaMode = "omit-inline", mediaStats = null) {
  const out = []
  for (let idx = 0; idx < messages.length; idx++) {
    const text = serializeChatMessage(messages[idx], mediaParts, archiveMediaMode, mediaStats)
    if (text) out.push(text)
  }
  return out.join("\n\n")
}

function segmentChatTurnBody(bodyMessages, stepCountMode = "model-turns", archiveMediaMode = "omit-inline") {
  const isModelTurns = stepCountMode === "model-turns"
  const segments = []
  const openToolIds = new Set()
  let expectLegacyFunction = false
  let batchMsgs = []
  let batchToolCalls = 0
  let batchModelTurns = 0
  let inBatchModelRun = false
  let pendingAssistantMsgs = []

  const flushPendingAssistant = () => {
    if (pendingAssistantMsgs.length === 0) return
    const items = pendingAssistantMsgs
    segments.push({
      kind: "text",
      closed: true,
      stepCount: isModelTurns ? 1 : 0,
      extraUserTurns: 0,
      getByteSize: () => estimateArchiveByteSize(items, archiveMediaMode),
      items,
    })
    pendingAssistantMsgs = []
  }

  const flushBatch = (closed) => {
    if (batchMsgs.length === 0) return
    const items = batchMsgs
    const stepCount = isModelTurns ? Math.max(1, batchModelTurns) : Math.max(1, batchToolCalls)
    segments.push({
      kind: closed ? "step_batch" : "open_step",
      closed,
      stepCount,
      extraUserTurns: 0,
      getByteSize: () => estimateArchiveByteSize(items, archiveMediaMode),
      items,
    })
    batchMsgs = []
    batchToolCalls = 0
    batchModelTurns = 0
    inBatchModelRun = false
  }

  for (let idx = 0; idx < bodyMessages.length; idx++) {
    const msg = bodyMessages[idx]
    if (!isPlainObject(msg)) continue

    if (msg.role === "assistant" && Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
      if (openToolIds.size === 0 && !expectLegacyFunction && pendingAssistantMsgs.length > 0) {
        for (let pIdx = 0; pIdx < pendingAssistantMsgs.length; pIdx++) {
          batchMsgs.push(pendingAssistantMsgs[pIdx])
        }
        pendingAssistantMsgs = []
      }
      batchMsgs.push(msg)
      batchToolCalls += msg.tool_calls.length
      if (!inBatchModelRun) {
        batchModelTurns += 1
        inBatchModelRun = true
      }
      for (let callIdx = 0; callIdx < msg.tool_calls.length; callIdx++) {
        const callId = msg.tool_calls[callIdx]?.id
        if (typeof callId === "string" && callId) openToolIds.add(callId)
      }
      continue
    }

    if (msg.role === "assistant" && isPlainObject(msg.function_call)) {
      if (openToolIds.size === 0 && !expectLegacyFunction && pendingAssistantMsgs.length > 0) {
        for (let pIdx = 0; pIdx < pendingAssistantMsgs.length; pIdx++) {
          batchMsgs.push(pendingAssistantMsgs[pIdx])
        }
        pendingAssistantMsgs = []
      }
      batchMsgs.push(msg)
      batchToolCalls += 1
      if (!inBatchModelRun) {
        batchModelTurns += 1
        inBatchModelRun = true
      }
      expectLegacyFunction = true
      continue
    }

    if (msg.role === "tool") {
      if (batchMsgs.length > 0 || openToolIds.size > 0 || expectLegacyFunction) {
        batchMsgs.push(msg)
        inBatchModelRun = false
        if (typeof msg.tool_call_id === "string" && msg.tool_call_id) {
          openToolIds.delete(msg.tool_call_id)
        }
        if (openToolIds.size === 0 && !expectLegacyFunction) {
          flushBatch(true)
        }
      } else {
        flushPendingAssistant()
        const singleMsg = msg
        segments.push({
          kind: "text",
          closed: true,
          stepCount: 0,
          extraUserTurns: 0,
          getByteSize: () => estimateArchiveByteSize(singleMsg, archiveMediaMode),
          items: [singleMsg],
        })
      }
      continue
    }

    if (msg.role === "function") {
      if (batchMsgs.length > 0 || openToolIds.size > 0 || expectLegacyFunction) {
        batchMsgs.push(msg)
        inBatchModelRun = false
        expectLegacyFunction = false
        if (openToolIds.size === 0) {
          flushBatch(true)
        }
      } else {
        flushPendingAssistant()
        const singleMsg = msg
        segments.push({
          kind: "text",
          closed: true,
          stepCount: 0,
          extraUserTurns: 0,
          getByteSize: () => estimateArchiveByteSize(singleMsg, archiveMediaMode),
          items: [singleMsg],
        })
      }
      continue
    }

    if (openToolIds.size > 0 || expectLegacyFunction) {
      batchMsgs.push(msg)
      if (msg.role === "assistant") {
        if (!inBatchModelRun) {
          batchModelTurns += 1
          inBatchModelRun = true
        }
      } else {
        inBatchModelRun = false
      }
      continue
    }

    if (batchMsgs.length > 0) {
      flushBatch(false)
    }

    if (msg.role === "assistant") {
      pendingAssistantMsgs.push(msg)
      continue
    }

    flushPendingAssistant()
    const singleMsg = msg
    segments.push({
      kind: "text",
      closed: true,
      stepCount: 0,
      extraUserTurns: 0,
      getByteSize: () => estimateArchiveByteSize(singleMsg, archiveMediaMode),
      items: [singleMsg],
    })
  }

  if (batchMsgs.length > 0) {
    flushBatch(openToolIds.size === 0 && !expectLegacyFunction)
  }
  flushPendingAssistant()

  return segments
}

/**
 * 解析 OpenAI Chat Completions body.messages，分离前置 system/developer 与逻辑轮次。
 */
export function parseChatMessages(body, policy) {
  if (!isPlainObject(body) || !Array.isArray(body.messages) || body.messages.length === 0) {
    return null
  }

  const stepCountMode = policy?.watermarks?.stepCountMode || "model-turns"
  const archiveMediaMode = policy?.archive?.media || "omit-inline"
  const messages = body.messages
  let scanStart = 0
  while (scanStart < messages.length && messages[scanStart]?.role !== "user") {
    scanStart += 1
  }
  const fixedPrefix = messages.slice(0, scanStart)
  let fixedPrefixSteps = 0
  if (fixedPrefix.length > 0) {
    const prefixSegs = segmentChatTurnBody(fixedPrefix, stepCountMode, archiveMediaMode)
    for (let idx = 0; idx < prefixSegs.length; idx++) {
      fixedPrefixSteps += prefixSegs[idx].stepCount
    }
  }

  const turns = []
  const userTexts = []
  let currentUserMsg = null
  let currentBodyMsgs = []

  const pushTurn = () => {
    if (!currentUserMsg) return
    const turnNumber = turns.length + 1
    const userMsgRef = currentUserMsg
    const bodyMsgsRef = currentBodyMsgs
    const segments = segmentChatTurnBody(bodyMsgsRef, stepCountMode, archiveMediaMode)
    let stepCount = 0
    for (let idx = 0; idx < segments.length; idx++) {
      stepCount += segments[idx].stepCount
    }
    const userText = collectPlainTextFromParts(userMsgRef.content)
    userTexts.push(userText)
    turns.push({
      turnNumber,
      stepCount,
      extraUserTurns: 0,
      getByteSize: () => {
        let total = estimateArchiveByteSize(userMsgRef, archiveMediaMode)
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
        userMessage: userMsgRef,
        bodyMessages: bodyMsgsRef,
      },
    })
  }

  for (let idx = scanStart; idx < messages.length; idx++) {
    const msg = messages[idx]
    if (msg?.role === "user") {
      pushTurn()
      currentUserMsg = msg
      currentBodyMsgs = []
    } else if (currentUserMsg) {
      currentBodyMsgs.push(msg)
    }
  }
  pushTurn()

  return {
    fixedPrefix,
    fixedPrefixTurns: 0,
    fixedPrefixSteps,
    turns,
    userTexts,
    encryptedCompactionSeeds: [],
    baseSessionKey: typeof body.prompt_cache_key === "string" ? body.prompt_cache_key : "",
  }
}

function appendToChatUserMessage(userMsg, textPieces, mediaParts) {
  const copy = cloneJson(userMsg)
  if (typeof copy.content === "string" && mediaParts.length === 0 && textPieces.length === 1) {
    copy.content = copy.content + "\n\n" + textPieces[0]
    return copy
  }

  const parts = []
  if (typeof copy.content === "string") {
    parts.push({ type: "text", text: copy.content })
  } else if (Array.isArray(copy.content)) {
    for (let idx = 0; idx < copy.content.length; idx++) parts.push(copy.content[idx])
  } else if (copy.content !== null && copy.content !== undefined) {
    parts.push({ type: "text", text: stringifyPayload(copy.content) })
  }

  for (let idx = 0; idx < textPieces.length; idx++) {
    parts.push({ type: "text", text: textPieces[idx] })
  }
  for (let idx = 0; idx < mediaParts.length; idx++) {
    parts.push(mediaParts[idx])
  }
  copy.content = parts
  return copy
}

/**
 * 按折叠计划重建 OpenAI Chat Completions 请求体。
 */
export function applyChatPlan(body, parsed, plan, keyResult, policy) {
  const shouldRotateKey =
    keyResult.rotated && typeof body.prompt_cache_key === "string" && body.prompt_cache_key.length > 0

  const archiveMediaMode = policy?.archive?.media || "omit-inline"
  const mediaStats = { omitted: 0, retained: 0 }

  if (!plan.folded && !shouldRotateKey) {
    return { modified: false, body, mediaStats }
  }

  if (!plan.folded) {
    const nextBody = shallowCloneWithout(body, null)
    nextBody.prompt_cache_key = keyResult.nextKey
    return { modified: true, body: nextBody, mediaStats }
  }

  const nextBody = shallowCloneWithout(body, "messages")
  const nextMessages = []
  const maxPartBytes = policy.watermarks.maxArchiveBytes

  for (let idx = 0; idx < parsed.fixedPrefix.length; idx++) {
    nextMessages.push(cloneJson(parsed.fixedPrefix[idx]))
  }

  // 1. 整轮无损归档块（无多模态附件且单块时保留纯字符串，最大化第三方网关兼容性）
  for (let idx = 0; idx < plan.archiveChunks.length; idx++) {
    const chunk = plan.archiveChunks[idx]
    const displayIdx = idx + 1
    const mediaParts = []
    const serializedTurns = []

    for (let turnIdx = 0; turnIdx < chunk.turns.length; turnIdx++) {
      const turn = chunk.turns[turnIdx]
      const allMsgs = [turn.raw.userMessage].concat(turn.raw.bodyMessages)
      serializedTurns.push({
        turnNumber: turn.turnNumber,
        text: serializeChatMessages(allMsgs, mediaParts, archiveMediaMode, mediaStats),
      })
    }

    const archiveText = formatWholeTurnArchiveText(chunk, displayIdx, serializedTurns, policy.archive)
    const textPieces = splitTextByBytes(archiveText, maxPartBytes)
    if (mediaParts.length === 0 && textPieces.length === 1) {
      nextMessages.push({ role: "user", content: textPieces[0] })
    } else {
      const content = []
      for (let pieceIdx = 0; pieceIdx < textPieces.length; pieceIdx++) {
        content.push({ type: "text", text: textPieces[pieceIdx] })
      }
      for (let mediaIdx = 0; mediaIdx < mediaParts.length; mediaIdx++) {
        content.push(mediaParts[mediaIdx])
      }
      nextMessages.push({ role: "user", content })
    }
    nextMessages.push({
      role: "assistant",
      content: formatArchiveAckText(chunk, displayIdx, policy.watermarks.stepCountMode, policy.archive),
    })
  }

  // 2. 保留活跃轮次（含单轮内工具步骤归档）
  for (let idx = 0; idx < plan.retainedTurns.length; idx++) {
    const retained = plan.retainedTurns[idx]
    let userMsg = cloneJson(retained.turn.raw.userMessage)

    if (retained.foldedStepChunks.length > 0) {
      for (let chunkIdx = 0; chunkIdx < retained.foldedStepChunks.length; chunkIdx++) {
        const stepChunk = retained.foldedStepChunks[chunkIdx]
        const stepMsgs = []
        for (let segIdx = 0; segIdx < stepChunk.segments.length; segIdx++) {
          const segItems = stepChunk.segments[segIdx].items
          for (let itemIdx = 0; itemIdx < segItems.length; itemIdx++) {
            stepMsgs.push(segItems[itemIdx])
          }
        }
        const mediaParts = []
        const bodyText = serializeChatMessages(stepMsgs, mediaParts, archiveMediaMode, mediaStats)
        const archiveText = formatIntraTurnArchiveText(stepChunk, retained.turn.turnNumber, bodyText, policy.archive)
        const textPieces = splitTextByBytes(archiveText, maxPartBytes)
        userMsg = appendToChatUserMessage(userMsg, textPieces, mediaParts)
      }
    }

    nextMessages.push(userMsg)

    for (let segIdx = 0; segIdx < retained.activeSegments.length; segIdx++) {
      const segItems = retained.activeSegments[segIdx].items
      for (let itemIdx = 0; itemIdx < segItems.length; itemIdx++) {
        nextMessages.push(cloneJson(segItems[itemIdx]))
      }
    }
  }

  nextBody.messages = nextMessages

  if (shouldRotateKey) {
    nextBody.prompt_cache_key = keyResult.nextKey
  }

  return { modified: true, body: nextBody, mediaStats }
}
