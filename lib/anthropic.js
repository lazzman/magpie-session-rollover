// Anthropic Messages 协议无损分代折叠适配器（严格维护 user/assistant 交替与 tool_use/tool_result 闭合）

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
import { rotateAnthropicUserId } from "./compaction.js"

const ANTHROPIC_MEDIA_TYPES = new Set(["image", "document"])

function getBlocks(content) {
  if (Array.isArray(content)) return content
  if (typeof content === "string") return [{ type: "text", text: content }]
  return []
}

function hasToolResultBlock(message) {
  if (!isPlainObject(message) || message.role !== "user" || !Array.isArray(message.content)) {
    return false
  }
  for (let idx = 0; idx < message.content.length; idx++) {
    const block = message.content[idx]
    if (isPlainObject(block) && block.type === "tool_result") return true
  }
  return false
}

function getToolUseIds(message) {
  const ids = []
  if (!isPlainObject(message) || message.role !== "assistant" || !Array.isArray(message.content)) {
    return ids
  }
  for (let idx = 0; idx < message.content.length; idx++) {
    const block = message.content[idx]
    if (isPlainObject(block) && block.type === "tool_use" && typeof block.id === "string") {
      ids.push(block.id)
    }
  }
  return ids
}

function getToolResultIds(message) {
  const ids = []
  if (!isPlainObject(message) || message.role !== "user" || !Array.isArray(message.content)) {
    return ids
  }
  for (let idx = 0; idx < message.content.length; idx++) {
    const block = message.content[idx]
    if (isPlainObject(block) && block.type === "tool_result" && typeof block.tool_use_id === "string") {
      ids.push(block.tool_use_id)
    }
  }
  return ids
}

function extractUserPlainText(message) {
  if (!isPlainObject(message)) return ""
  if (typeof message.content === "string") return message.content
  if (!Array.isArray(message.content)) return ""
  const pieces = []
  for (let idx = 0; idx < message.content.length; idx++) {
    const block = message.content[idx]
    if (typeof block === "string") {
      pieces.push(block)
    } else if (isPlainObject(block) && block.type === "text" && typeof block.text === "string") {
      pieces.push(block.text)
    }
  }
  return pieces.join("\n")
}

function serializeAnthropicBlocks(
  blocks,
  roleLabel,
  mediaParts,
  includeThinking,
  archiveMediaMode = "omit-inline",
  mediaStats = null,
) {
  const surroundingText = collectPlainTextFromParts(blocks)
  const lines = []
  for (let idx = 0; idx < blocks.length; idx++) {
    const block = blocks[idx]
    if (typeof block === "string") {
      lines.push("[" + roleLabel + "]\n" + block)
      continue
    }
    if (!isPlainObject(block)) continue

    if (block.type === "text") {
      lines.push("[" + roleLabel + "]\n" + (block.text ?? ""))
    } else if (block.type === "thinking") {
      if (includeThinking && typeof block.thinking === "string" && block.thinking) {
        lines.push("[Thinking]\n" + block.thinking)
      }
    } else if (block.type === "redacted_thinking") {
      // 密文思考块绝不写入归档文本
    } else if (block.type === "tool_use") {
      const name = block.name || "unknown"
      const callId = block.id ? " (id=" + block.id + ")" : ""
      lines.push("[Tool Call: " + name + callId + "]\n" + stringifyPayload(block.input))
    } else if (block.type === "tool_result") {
      const callId = block.tool_use_id ? " (tool_use_id=" + block.tool_use_id + ")" : ""
      const errTag = block.is_error ? " [ERROR]" : ""
      let contentText = ""
      if (typeof block.content === "string") {
        contentText = block.content
      } else if (Array.isArray(block.content)) {
        const subSurroundingText = collectPlainTextFromParts(block.content) || surroundingText
        const subLines = []
        for (let subIdx = 0; subIdx < block.content.length; subIdx++) {
          const sub = block.content[subIdx]
          if (isPlainObject(sub) && sub.type === "text") {
            subLines.push(sub.text ?? "")
          } else if (isPlainObject(sub) && ANTHROPIC_MEDIA_TYPES.has(sub.type)) {
            subLines.push(
              processArchivedMediaPart(sub, archiveMediaMode, mediaParts, {
                stripCacheControl: true,
                surroundingText: subSurroundingText,
                stats: mediaStats,
              }),
            )
          } else {
            subLines.push(safeJsonStringify(sub))
          }
        }
        contentText = subLines.join("\n")
      } else {
        contentText = stringifyPayload(block.content)
      }
      lines.push("[Tool Output" + callId + errTag + "]\n" + contentText)
    } else if (ANTHROPIC_MEDIA_TYPES.has(block.type)) {
      const mediaText = processArchivedMediaPart(block, archiveMediaMode, mediaParts, {
        stripCacheControl: true,
        surroundingText,
        stats: mediaStats,
      })
      lines.push("[" + roleLabel + "] " + mediaText)
    } else {
      lines.push("[" + (block.type || roleLabel) + "]\n" + safeJsonStringify(block))
    }
  }
  return lines.join("\n\n")
}

function serializeAnthropicMessages(
  messages,
  mediaParts,
  includeThinking,
  archiveMediaMode = "omit-inline",
  mediaStats = null,
) {
  const parts = []
  for (let idx = 0; idx < messages.length; idx++) {
    const msg = messages[idx]
    const roleLabel = msg.role === "assistant" ? "Assistant" : "User"
    const text = serializeAnthropicBlocks(
      getBlocks(msg.content),
      roleLabel,
      mediaParts,
      includeThinking,
      archiveMediaMode,
      mediaStats,
    )
    if (text) parts.push(text)
  }
  return parts.join("\n\n")
}

/**
 * 将单个 Anthropic 轮次中的后续消息流切分为闭合的工具批次与纯文本段。
 */
function segmentAnthropicTurnBody(
  bodyMessages,
  countUserMessages,
  stepCountMode = "model-turns",
  archiveMediaMode = "omit-inline",
) {
  const isModelTurns = stepCountMode === "model-turns"
  const segments = []
  const openIds = new Set()
  let batchMsgs = []
  let batchToolCalls = 0
  let batchModelTurns = 0
  let inBatchModelRun = false
  let batchExtraUsers = 0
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
      extraUserTurns: countUserMessages ? batchExtraUsers : 0,
      getByteSize: () => estimateArchiveByteSize(items, archiveMediaMode),
      items,
    })
    batchMsgs = []
    batchToolCalls = 0
    batchModelTurns = 0
    inBatchModelRun = false
    batchExtraUsers = 0
  }

  for (let idx = 0; idx < bodyMessages.length; idx++) {
    const msg = bodyMessages[idx]
    const useIds = getToolUseIds(msg)
    const resultIds = getToolResultIds(msg)

    if (useIds.length > 0) {
      if (openIds.size === 0 && pendingAssistantMsgs.length > 0) {
        for (let pIdx = 0; pIdx < pendingAssistantMsgs.length; pIdx++) {
          batchMsgs.push(pendingAssistantMsgs[pIdx])
        }
        pendingAssistantMsgs = []
      }
      batchMsgs.push(msg)
      batchToolCalls += useIds.length
      if (!inBatchModelRun) {
        batchModelTurns += 1
        inBatchModelRun = true
      }
      for (let idIdx = 0; idIdx < useIds.length; idIdx++) {
        openIds.add(useIds[idIdx])
      }
      continue
    }

    if (resultIds.length > 0) {
      if (batchMsgs.length > 0 || openIds.size > 0) {
        batchMsgs.push(msg)
        inBatchModelRun = false
        if (msg.role === "user") batchExtraUsers += 1
        for (let idIdx = 0; idIdx < resultIds.length; idIdx++) {
          openIds.delete(resultIds[idIdx])
        }
        if (openIds.size === 0) {
          flushBatch(true)
        }
      } else {
        flushPendingAssistant()
        const singleMsg = msg
        segments.push({
          kind: "text",
          closed: true,
          stepCount: 0,
          extraUserTurns: countUserMessages && singleMsg.role === "user" ? 1 : 0,
          getByteSize: () => estimateArchiveByteSize(singleMsg, archiveMediaMode),
          items: [singleMsg],
        })
      }
      continue
    }

    if (openIds.size > 0) {
      batchMsgs.push(msg)
      if (msg.role === "assistant") {
        if (!inBatchModelRun) {
          batchModelTurns += 1
          inBatchModelRun = true
        }
      } else {
        inBatchModelRun = false
        if (msg.role === "user") batchExtraUsers += 1
      }
      continue
    }

    if (msg?.role === "assistant") {
      pendingAssistantMsgs.push(msg)
      continue
    }

    flushPendingAssistant()
    const singleMsg = msg
    segments.push({
      kind: "text",
      closed: true,
      stepCount: 0,
      extraUserTurns: countUserMessages && singleMsg?.role === "user" ? 1 : 0,
      getByteSize: () => estimateArchiveByteSize(singleMsg, archiveMediaMode),
      items: [singleMsg],
    })
  }

  if (batchMsgs.length > 0) {
    flushBatch(openIds.size === 0)
  }
  flushPendingAssistant()

  return segments
}

/**
 * 解析 Anthropic body.messages，按逻辑用户轮次分组（tool_result user 消息归属当前轮次）。
 */
export function parseAnthropicMessages(body, policy) {
  if (!isPlainObject(body) || !Array.isArray(body.messages) || body.messages.length === 0) {
    return null
  }

  const messages = body.messages
  const countUserMessages = policy.anthropic.turnCountMode === "user-messages"
  const stepCountMode = policy?.watermarks?.stepCountMode || "model-turns"
  const archiveMediaMode = policy?.archive?.media || "omit-inline"

  let scanStart = 0
  while (scanStart < messages.length && messages[scanStart]?.role !== "user") {
    scanStart += 1
  }
  const fixedPrefix = messages.slice(0, scanStart)
  let fixedPrefixSteps = 0
  if (fixedPrefix.length > 0) {
    const prefixSegs = segmentAnthropicTurnBody(fixedPrefix, countUserMessages, stepCountMode, archiveMediaMode)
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
    const segments = segmentAnthropicTurnBody(bodyMsgsRef, countUserMessages, stepCountMode, archiveMediaMode)
    let stepCount = 0
    let extraUserTurns = 0
    for (let idx = 0; idx < segments.length; idx++) {
      stepCount += segments[idx].stepCount
      extraUserTurns += segments[idx].extraUserTurns
    }
    const userText = extractUserPlainText(userMsgRef)
    userTexts.push(userText)
    turns.push({
      turnNumber,
      stepCount,
      extraUserTurns,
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
    const isToolContinuation = currentUserMsg !== null && hasToolResultBlock(msg)
    if (msg?.role === "user" && !isToolContinuation) {
      pushTurn()
      currentUserMsg = msg
      currentBodyMsgs = []
    } else if (currentUserMsg) {
      currentBodyMsgs.push(msg)
    }
  }
  pushTurn()

  let baseSessionKey = typeof body.prompt_cache_key === "string" ? body.prompt_cache_key : ""
  if (!baseSessionKey && isPlainObject(body.metadata) && typeof body.metadata.user_id === "string") {
    baseSessionKey = body.metadata.user_id
  }

  return {
    fixedPrefix,
    fixedPrefixTurns: 0,
    fixedPrefixSteps,
    turns,
    userTexts,
    encryptedCompactionSeeds: [],
    baseSessionKey,
  }
}

function ensureAnthropicContentArray(message) {
  const copy = cloneJson(message)
  if (typeof copy.content === "string") {
    copy.content = [{ type: "text", text: copy.content }]
  } else if (Array.isArray(copy.content)) {
    copy.content = copy.content.map((block) =>
      typeof block === "string" ? { type: "text", text: block } : block,
    )
  } else {
    copy.content = [{ type: "text", text: stringifyPayload(copy.content) }]
  }
  return copy
}

/**
 * 保证最终 Anthropic messages 满足严格的 user/assistant 交替约束。
 */
function mergeAdjacentSameRole(messages) {
  if (messages.length <= 1) return messages
  const merged = []
  for (let idx = 0; idx < messages.length; idx++) {
    const current = messages[idx]
    if (merged.length > 0 && merged[merged.length - 1].role === current.role) {
      const prev = ensureAnthropicContentArray(merged[merged.length - 1])
      const curr = ensureAnthropicContentArray(current)
      prev.content = prev.content.concat(curr.content)
      merged[merged.length - 1] = prev
    } else {
      merged.push(current)
    }
  }
  return merged
}

/**
 * 按折叠计划重建 Anthropic Messages 请求体。
 */
export function applyAnthropicPlan(body, parsed, plan, keyResult, policy) {
  const shouldRotateAnthropicId =
    policy.sessionKey.rotateAnthropicUserId &&
    keyResult.shouldRotate &&
    isPlainObject(body.metadata) &&
    typeof body.metadata.user_id === "string" &&
    body.metadata.user_id.length > 0

  const shouldUpdatePromptCacheKey =
    keyResult.rotated && typeof body.prompt_cache_key === "string" && body.prompt_cache_key.length > 0

  const archiveMediaMode = policy?.archive?.media || "omit-inline"
  const mediaStats = { omitted: 0, retained: 0 }

  let nextUserId = null
  if (shouldRotateAnthropicId && keyResult.scopeTag) {
    nextUserId = rotateAnthropicUserId(
      body.metadata.user_id,
      keyResult.scopeTag,
      plan.generationTag,
      policy.sessionKey.maxKeyLength,
    )
  }
  const userIdRotated = Boolean(nextUserId && nextUserId !== body.metadata.user_id)
  const sessionKeyRotated = shouldUpdatePromptCacheKey || userIdRotated

  if (!plan.folded && !sessionKeyRotated) {
    return { modified: false, body, mediaStats, sessionKeyRotated: false }
  }

  // 未折叠且仅轮换会话标识时，浅拷贝顶层与 metadata，避免整包深拷贝全部 messages
  if (!plan.folded) {
    const nextBody = shallowCloneWithout(body, null)
    if (shouldUpdatePromptCacheKey) {
      nextBody.prompt_cache_key = keyResult.nextKey
    }
    if (userIdRotated) {
      nextBody.metadata = { ...body.metadata, user_id: nextUserId }
    }
    return { modified: true, body: nextBody, mediaStats, sessionKeyRotated }
  }

  const nextBody = shallowCloneWithout(body, "messages")
  const nextMessages = []
  const maxPartBytes = policy.watermarks.maxArchiveBytes
  const includeThinking = policy.anthropic.includeThinkingInArchive

  for (let idx = 0; idx < parsed.fixedPrefix.length; idx++) {
    nextMessages.push(cloneJson(parsed.fixedPrefix[idx]))
  }

  // 1. 整轮无损归档块（严格 user + assistant 配对）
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
        text: serializeAnthropicMessages(allMsgs, mediaParts, includeThinking, archiveMediaMode, mediaStats),
      })
    }

    const archiveText = formatWholeTurnArchiveText(chunk, displayIdx, serializedTurns, policy.archive)
    const textPieces = splitTextByBytes(archiveText, maxPartBytes)
    const userContent = []
    for (let pieceIdx = 0; pieceIdx < textPieces.length; pieceIdx++) {
      userContent.push({ type: "text", text: textPieces[pieceIdx] })
    }
    for (let mediaIdx = 0; mediaIdx < mediaParts.length; mediaIdx++) {
      userContent.push(mediaParts[mediaIdx])
    }

    nextMessages.push({ role: "user", content: userContent })
    nextMessages.push({
      role: "assistant",
      content: [{ type: "text", text: formatArchiveAckText(chunk, displayIdx, policy.watermarks.stepCountMode, policy.archive) }],
    })
  }

  // 2. 保留活跃轮次（含单轮内工具步骤归档）
  for (let idx = 0; idx < plan.retainedTurns.length; idx++) {
    const retained = plan.retainedTurns[idx]
    let userMsg = cloneJson(retained.turn.raw.userMessage)

    if (retained.foldedStepChunks.length > 0) {
      userMsg = ensureAnthropicContentArray(userMsg)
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
        const bodyText = serializeAnthropicMessages(stepMsgs, mediaParts, includeThinking, archiveMediaMode, mediaStats)
        const archiveText = formatIntraTurnArchiveText(stepChunk, retained.turn.turnNumber, bodyText, policy.archive)
        const textPieces = splitTextByBytes(archiveText, maxPartBytes)
        for (let pieceIdx = 0; pieceIdx < textPieces.length; pieceIdx++) {
          userMsg.content.push({ type: "text", text: textPieces[pieceIdx] })
        }
        for (let mediaIdx = 0; mediaIdx < mediaParts.length; mediaIdx++) {
          userMsg.content.push(mediaParts[mediaIdx])
        }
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

  nextBody.messages = mergeAdjacentSameRole(nextMessages)

  if (shouldUpdatePromptCacheKey) {
    nextBody.prompt_cache_key = keyResult.nextKey
  }
  if (userIdRotated) {
    nextBody.metadata = { ...body.metadata, user_id: nextUserId }
  }

  return { modified: true, body: nextBody, mediaStats, sessionKeyRotated }
}
