// 客户端手动/自动压缩检测、起点指纹提取与会话键分代派生模块

import { isPlainObject, shortHash, sha256hex } from "./hash.js"

const MAX_TRACKED_SESSIONS = 256
const MAX_ORIGINS_PER_SESSION = 16
const MAX_ENCRYPTED_HASH_CACHE = 8

// 有界内存会话追踪表：在同一 moejs 实例跨请求存活时，可捕获任意未知格式的客户端压缩/重置
const sessionTracker = new Map()
// 有界加密压缩负载哈希缓存：避免同代每轮对大型 encrypted_content 重复执行纯 JS SHA-256
const encryptedHashCache = []

// 常见客户端手动/自动压缩后的摘要前缀与特征（Codex / Claude Code / OpenCode / Cline / 通用中文）
const BUILTIN_SUMMARY_MARKERS = [
  { name: "claude-code-compact", test: (text) => /this session is being continued from a previous conversation/i.test(text) },
  { name: "codex-local-compact", test: (text) => /another language model started to solve this problem and produced a summary/i.test(text) },
  { name: "codex-handoff-compact", test: (text) => /the conversation history has been compacted/i.test(text) },
  {
    name: "opencode-compact",
    test: (text) => {
      const match = /<summary>[\s\S]{20,}<\/summary>/i.exec(text)
      if (!match) return false
      const beforeLower = text.slice(0, match.index).toLowerCase()
      const lastDetailsOpen = beforeLower.lastIndexOf("<details")
      const lastDetailsClose = beforeLower.lastIndexOf("</details>")
      if (lastDetailsOpen >= 0 && lastDetailsOpen > lastDetailsClose) return false
      return true
    },
  },
  { name: "conversation-summary-tag", test: (text) => /<conversation_summary[\s>]/i.test(text) },
  { name: "compacted-summary-tag", test: (text) => /<compacted_context[\s>]/i.test(text) },
  { name: "generic-en-summary", test: (text) => /(?:^|\n)(?:##\s*)?(?:conversation summary|summary of previous conversation|compacted conversation history)\b/i.test(text) },
  {
    name: "generic-zh-summary",
    test: (text) =>
      /(?:^|\n)\s*(?:#{1,3}\s*|\[)?(?:以下是(?:之前|此前|前序)对话的摘要|(?:对话|上下文)已压缩(?:[:：，,。\s]|$)|前序会话摘要(?:[:：\]\s]|$))/.test(text),
  },
]

/**
 * 供单元测试重置内存追踪器，确保用例间无状态残留。
 */
export function resetCompactionTracker() {
  sessionTracker.clear()
  encryptedHashCache.length = 0
}

function hashEncryptedSeeds(seeds, hashLen) {
  if (!Array.isArray(seeds) || seeds.length === 0) return ""
  const joined = seeds.join("|")
  for (let idx = 0; idx < encryptedHashCache.length; idx++) {
    const item = encryptedHashCache[idx]
    if (item.hashLen === hashLen && item.joined === joined) {
      return item.hash
    }
  }
  const hash = shortHash(joined, hashLen)
  if (encryptedHashCache.length >= MAX_ENCRYPTED_HASH_CACHE) {
    encryptedHashCache.shift()
  }
  encryptedHashCache.push({ hashLen, joined, hash })
  return hash
}

/**
 * 剥离客户端模板包装块（AGENTS.md、environment_context、permissions 等）及本插件自身归档标签，
 * 确保 originHash 只反映真实对话起点，不受环境模板微调或重入影响。
 */
export function stripBootstrapBoilerplate(rawText) {
  if (typeof rawText !== "string" || !rawText) return ""
  let cleaned = rawText
  cleaned = cleaned.replace(/<(?:magpie_)?archived_history\b[^>]*>[\s\S]*?<\/(?:magpie_)?archived_history>/gi, " ")
  cleaned = cleaned.replace(/<(?:magpie_)?archived_tool_steps\b[^>]*>[\s\S]*?<\/(?:magpie_)?archived_tool_steps>/gi, " ")
  cleaned = cleaned.replace(/<environment_context\b[^>]*>[\s\S]*?<\/environment_context>/gi, " ")
  cleaned = cleaned.replace(/<permissions\s+instructions\b[^>]*>[\s\S]*?<\/permissions\s+instructions>/gi, " ")
  cleaned = cleaned.replace(/<skills_instructions\b[^>]*>[\s\S]*?<\/skills_instructions>/gi, " ")
  cleaned = cleaned.replace(/<user_instructions\b[^>]*>[\s\S]*?<\/user_instructions>/gi, " ")
  cleaned = cleaned.replace(/<collaboration_mode\b[^>]*>[\s\S]*?<\/collaboration_mode>/gi, " ")
  cleaned = cleaned.replace(/<ide_opened_file\b[^>]*>[\s\S]*?<\/ide_opened_file>/gi, " ")
  cleaned = cleaned.replace(/<ide_selection\b[^>]*>[\s\S]*?<\/ide_selection>/gi, " ")
  cleaned = cleaned.replace(/<system-reminder\b[^>]*>[\s\S]*?<\/system-reminder>/gi, " ")
  cleaned = cleaned.replace(/<INSTRUCTIONS\b[^>]*>[\s\S]*?<\/INSTRUCTIONS>/gi, " ")
  cleaned = cleaned.replace(/^\s*#\s*AGENTS\.md instructions[^\n]*\n*/gim, "")
  cleaned = cleaned.replace(/\s+/g, " ").trim()
  return cleaned
}

/**
 * 从用户首轮文本列表中提取稳定的起点文本与短哈希。
 */
export function computeOriginFingerprint(userTexts, hashLength = 8) {
  let substantiveText = ""
  let firstRawText = ""

  if (Array.isArray(userTexts)) {
    for (let idx = 0; idx < userTexts.length; idx++) {
      const candidate = typeof userTexts[idx] === "string" ? userTexts[idx] : ""
      if (!firstRawText && candidate.trim()) {
        firstRawText = candidate.trim()
      }
      const stripped = stripBootstrapBoilerplate(candidate)
      if (stripped) {
        substantiveText = stripped
        break
      }
    }
  }

  const seed = substantiveText || firstRawText || "__empty_conversation__"
  return {
    originSeed: seed.slice(0, 4096),
    originHash: shortHash(seed.slice(0, 4096), hashLength),
  }
}

/**
 * 检测文本中是否带有客户端本地压缩生成的摘要特征。
 */
export function matchTextCompactionMarker(text, customPatterns = []) {
  if (typeof text !== "string" || !text.trim()) return null
  const head = text.slice(0, 8192)
  for (let idx = 0; idx < BUILTIN_SUMMARY_MARKERS.length; idx++) {
    const marker = BUILTIN_SUMMARY_MARKERS[idx]
    if (marker.test(head)) return marker.name
  }
  if (Array.isArray(customPatterns)) {
    for (let idx = 0; idx < customPatterns.length; idx++) {
      const pattern = customPatterns[idx]
      if (typeof pattern !== "string" || !pattern) continue
      if (head.toLowerCase().includes(pattern.toLowerCase())) {
        return "custom:" + pattern
      }
    }
  }
  return null
}

function touchLru(key, value) {
  if (sessionTracker.has(key)) {
    sessionTracker.delete(key)
  } else if (sessionTracker.size >= MAX_TRACKED_SESSIONS) {
    const oldestKey = sessionTracker.keys().next().value
    if (oldestKey !== undefined) sessionTracker.delete(oldestKey)
  }
  sessionTracker.set(key, value)
}

/**
 * 综合分析当前请求的压缩状态与分代指纹：
 * 1. 远端加密 compaction barrier（Codex /responses/compact）
 * 2. 客户端本地文本压缩摘要（Claude Code / Codex / OpenCode 等 /compact）
 * 3. 内存 LRU 观测到的同会话起点跳变（兼容任意自定义客户端的压缩）
 */
export function analyzeCompaction({
  userTexts,
  encryptedCompactionSeeds,
  rawTurnCount,
  baseSessionKey,
  providerScope,
  policy,
}) {
  const hashLen = policy.sessionKey.hashLength
  const { originSeed, originHash } = computeOriginFingerprint(userTexts, hashLen)

  const encryptedSeeds = Array.isArray(encryptedCompactionSeeds) ? encryptedCompactionSeeds : []
  const encryptedCompactionCount = encryptedSeeds.length
  const encryptedCompactionHash =
    encryptedCompactionCount > 0 ? hashEncryptedSeeds(encryptedSeeds, hashLen) : ""

  let textCompactionMarker = null
  if (policy.compaction.detectClientCompaction) {
    textCompactionMarker = matchTextCompactionMarker(originSeed, policy.compaction.summaryPatterns)
    if (!textCompactionMarker && Array.isArray(userTexts) && userTexts.length > 0) {
      textCompactionMarker = matchTextCompactionMarker(userTexts[0], policy.compaction.summaryPatterns)
    }
  }
  const textCompactionDetected = textCompactionMarker !== null

  let historyResetDetected = false
  let trackedCompactGeneration = 0
  if (policy.compaction.detectClientCompaction && policy.compaction.trackInMemory && baseSessionKey) {
    const trackerKey = (providerScope || "global") + "::" + baseSessionKey
    const existing = sessionTracker.get(trackerKey)
    if (!existing) {
      const originGenerations = new Map()
      originGenerations.set(originHash, 0)
      touchLru(trackerKey, {
        firstOriginHash: originHash,
        lastOriginHash: originHash,
        lastEncryptedHash: encryptedCompactionHash,
        maxTurnsSeen: rawTurnCount,
        compactGeneration: 0,
        originGenerations,
      })
    } else {
      const originGenerations = existing.originGenerations instanceof Map ? existing.originGenerations : new Map()
      if (!originGenerations.has(existing.firstOriginHash)) {
        originGenerations.set(existing.firstOriginHash, 0)
      }
      const encryptedChanged =
        encryptedCompactionHash !== "" && existing.lastEncryptedHash !== encryptedCompactionHash
      const knownGen = originGenerations.get(originHash)
      let maxGeneration = existing.compactGeneration
      let activeGeneration = 0

      if (knownGen !== undefined && !encryptedChanged) {
        // 回到已知对话起点（如主会话在标题/侧边辅助请求后恢复）：复用其既有代际，避免乒乓击穿缓存
        activeGeneration = knownGen
      } else {
        maxGeneration += 1
        activeGeneration = maxGeneration
        if (originGenerations.has(originHash)) {
          originGenerations.delete(originHash)
        } else if (originGenerations.size >= MAX_ORIGINS_PER_SESSION) {
          for (const key of originGenerations.keys()) {
            if (key !== existing.firstOriginHash) {
              originGenerations.delete(key)
              break
            }
          }
        }
        originGenerations.set(originHash, activeGeneration)
      }

      if (activeGeneration > 0) {
        historyResetDetected = true
        trackedCompactGeneration = activeGeneration
      }
      touchLru(trackerKey, {
        firstOriginHash: existing.firstOriginHash,
        lastOriginHash: originHash,
        lastEncryptedHash: encryptedCompactionHash || existing.lastEncryptedHash,
        maxTurnsSeen: Math.max(existing.maxTurnsSeen, rawTurnCount),
        compactGeneration: maxGeneration,
        originGenerations,
      })
    }
  }

  return {
    originHash,
    encryptedCompactionCount,
    encryptedCompactionHash,
    textCompactionDetected,
    textCompactionMarker,
    historyResetDetected,
    trackedCompactGeneration,
    compactionDetected:
      encryptedCompactionCount > 0 || textCompactionDetected || historyResetDetected,
  }
}

/**
 * 将基础会话键与分代标签拼接，严格遵守 maxKeyLength 长度上限，防止触发上游校验错误。
 */
export function buildScopedSessionKey(baseKey, scopeTag, generationTag, maxKeyLength = 64) {
  const suffix = ":sr-" + scopeTag + "-" + generationTag
  const direct = baseKey + suffix
  if (direct.length <= maxKeyLength) return direct

  const budget = maxKeyLength - suffix.length
  if (budget >= 8) {
    const prefixHash = sha256hex(baseKey).slice(0, Math.min(16, budget))
    return prefixHash + suffix
  }
  return sha256hex(direct).slice(0, maxKeyLength)
}

/**
 * 根据策略、折叠代际和压缩检测结果，统一计算会话键轮换决策。
 */
export function derivePromptCacheKey({ baseKey, compactionInfo, generationTag, isFolded, policy }) {
  const mode = policy.sessionKey.rotate
  if (mode === "never") {
    return {
      shouldRotate: false,
      rotated: false,
      nextKey: baseKey,
      scopeTag: "",
      crossedBoundary: isFolded || compactionInfo.compactionDetected,
    }
  }

  const encryptedTrigger =
    compactionInfo.encryptedCompactionCount > 0 && policy.sessionKey.rotateOnEncryptedCompaction
  const compactTrigger =
    compactionInfo.textCompactionDetected ||
    compactionInfo.historyResetDetected ||
    encryptedTrigger
  const crossedBoundary = isFolded || compactTrigger

  let shouldRotate = false
  if (mode === "always-scoped") {
    shouldRotate = true
  } else if (mode === "on-epoch") {
    shouldRotate = isFolded
  } else if (mode === "on-epoch-or-compact") {
    shouldRotate = crossedBoundary
  }

  if (!shouldRotate) {
    return {
      shouldRotate: false,
      rotated: false,
      nextKey: baseKey,
      scopeTag: "",
      crossedBoundary,
    }
  }

  let scopeTag = compactionInfo.originHash
  if (compactionInfo.encryptedCompactionCount > 0 && compactionInfo.encryptedCompactionHash) {
    scopeTag = "c" + compactionInfo.encryptedCompactionCount + "-" + compactionInfo.encryptedCompactionHash
  } else if (compactionInfo.trackedCompactGeneration > 0) {
    scopeTag = "r" + compactionInfo.trackedCompactGeneration + "-" + compactionInfo.originHash
  }

  if (typeof baseKey !== "string" || !baseKey || !policy.sessionKey.rotatePromptCacheKey) {
    return {
      shouldRotate: true,
      rotated: false,
      nextKey: baseKey,
      scopeTag,
      crossedBoundary,
    }
  }

  const nextKey = buildScopedSessionKey(
    baseKey,
    scopeTag,
    generationTag,
    policy.sessionKey.maxKeyLength,
  )
  return {
    shouldRotate: true,
    rotated: nextKey !== baseKey,
    nextKey,
    scopeTag,
    crossedBoundary,
  }
}

/**
 * 可选轮换 Anthropic metadata.user_id 中的 session_id 字段，兼容 JSON 形态与旧版下划线形态。
 */
export function rotateAnthropicUserId(rawUserId, scopeTag, generationTag, maxKeyLength = 64) {
  if (typeof rawUserId !== "string" || !rawUserId) return null
  const safeMaxLen = Number.isSafeInteger(maxKeyLength) && maxKeyLength >= 32 ? maxKeyLength : 64
  const trimmed = rawUserId.trim()

  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    try {
      const parsed = JSON.parse(trimmed)
      if (isPlainObject(parsed) && typeof parsed.session_id === "string" && parsed.session_id) {
        parsed.session_id = buildScopedSessionKey(parsed.session_id, scopeTag, generationTag, safeMaxLen)
        return JSON.stringify(parsed)
      }
    } catch {
      return null
    }
  }

  const marker = "_session_"
  const idx = rawUserId.indexOf(marker)
  if (idx >= 0) {
    const prefix = rawUserId.slice(0, idx + marker.length)
    const oldSession = rawUserId.slice(idx + marker.length)
    if (oldSession) {
      return prefix + buildScopedSessionKey(oldSession, scopeTag, generationTag, safeMaxLen)
    }
  }

  return buildScopedSessionKey(rawUserId, scopeTag, generationTag, Math.max(safeMaxLen, 96))
}
