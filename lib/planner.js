// 确定性无损分代折叠规划器
//
// 核心不变量：
// 1. 仅在达到 triggerTurns / triggerSteps 水位时才触发折叠，水位以内 100% 原样透传。
// 2. 整轮封箱与轮内工具步封箱的切分点严格只依赖前缀内容，不随尾部新增消息漂移，
//    从而在每个分代（Epoch）内部保持字节级一致的前缀，最大化 Prompt Cache 命中率。
// 3. 归档块数量超过 maxArchiveChunks 时自动二次合并，保证无限长会话永不突破轮次上限。
// 4. 绝不拆散未闭合或并发的工具调用对（由协议适配器将闭合批次打包为原子 segment）。

function resolveByteSize(node) {
  if (!node) return 0
  if (typeof node.byteSize === "number") return node.byteSize
  if (typeof node.getByteSize === "function") {
    node.byteSize = node.getByteSize()
    return node.byteSize
  }
  return 0
}

function createChunkFromTurns(turnsList, chunkId, trackBytes = false) {
  let totalSteps = 0
  let totalBytes = 0
  for (let idx = 0; idx < turnsList.length; idx++) {
    totalSteps += turnsList[idx].stepCount
    if (trackBytes || typeof turnsList[idx].byteSize === "number") {
      totalBytes += resolveByteSize(turnsList[idx])
    }
  }
  return {
    chunkId,
    turns: turnsList.slice(),
    startTurn: turnsList[0].turnNumber,
    endTurn: turnsList[turnsList.length - 1].turnNumber,
    totalSteps,
    totalBytes,
    superMerged: false,
  }
}

function mergeArchiveChunks(chunks, chunkId) {
  const mergedTurns = []
  let totalSteps = 0
  let totalBytes = 0
  for (let idx = 0; idx < chunks.length; idx++) {
    const chunk = chunks[idx]
    for (let turnIdx = 0; turnIdx < chunk.turns.length; turnIdx++) {
      mergedTurns.push(chunk.turns[turnIdx])
    }
    totalSteps += chunk.totalSteps
    totalBytes += chunk.totalBytes
  }
  return {
    chunkId,
    turns: mergedTurns,
    startTurn: mergedTurns[0].turnNumber,
    endTurn: mergedTurns[mergedTurns.length - 1].turnNumber,
    totalSteps,
    totalBytes,
    superMerged: true,
  }
}

/**
 * 计算按字节软上限截断的整轮封箱数量（至少封 1 轮，且严格只依赖前缀）。
 */
function applyByteSoftCap(turns, startIdx, desiredCount, maxArchiveBytes) {
  if (!maxArchiveBytes || maxArchiveBytes <= 0 || desiredCount <= 1) {
    return desiredCount
  }
  let accBytes = 0
  let taken = 0
  for (let offset = 0; offset < desiredCount; offset++) {
    const turnBytes = resolveByteSize(turns[startIdx + offset])
    if (taken >= 1 && accBytes + turnBytes > maxArchiveBytes) {
      break
    }
    accBytes += turnBytes
    taken += 1
  }
  return Math.max(1, taken)
}

/**
 * 计算当前活跃轮次（cursor 之后）的可见统计量。
 */
function measureRemaining(turns, cursor, activeTurnStates) {
  let remainingSteps = 0
  let remainingExtraUserTurns = 0
  for (let idx = cursor; idx < turns.length; idx++) {
    const state = activeTurnStates ? activeTurnStates[idx - cursor] : null
    if (state) {
      remainingSteps += state.remainingSteps
      remainingExtraUserTurns += state.remainingExtraUserTurns
    } else {
      remainingSteps += turns[idx].stepCount
      remainingExtraUserTurns += turns[idx].extraUserTurns || 0
    }
  }
  return {
    remainingTurns: turns.length - cursor,
    remainingSteps,
    remainingExtraUserTurns,
  }
}

/**
 * 对单个活跃轮次的可折叠闭合片段按前缀封箱，返回是否成功封出一段。
 * mode: "steps" | "user-messages"
 */
function foldSingleTurnBatch(turnState, targetBudget, maxArchiveBytes, mode, requireFullBudget) {
  const segments = turnState.activeSegments
  if (!segments || segments.length === 0) return false

  // 先定位未闭合边界前的最后一个可折叠锚点，避免将轮末独立助手回复计入轮内可折叠容量
  let lastAnchorIdx = -1
  for (let idx = 0; idx < segments.length; idx++) {
    const seg = segments[idx]
    if (!seg.closed) break
    const isAnchor =
      mode === "user-messages" ? (seg.extraUserTurns || 0) > 0 : seg.kind === "step_batch"
    if (isAnchor) {
      lastAnchorIdx = idx
    }
  }
  if (lastAnchorIdx < 0) return false

  let totalClosedSteps = 0
  let totalClosedExtraUsers = 0
  for (let idx = 0; idx <= lastAnchorIdx; idx++) {
    totalClosedSteps += segments[idx].stepCount
    totalClosedExtraUsers += segments[idx].extraUserTurns || 0
  }

  const totalMetric = mode === "user-messages" ? totalClosedExtraUsers : totalClosedSteps
  if (totalMetric <= 0) return false
  if (requireFullBudget && totalMetric < targetBudget) return false

  const picked = []
  let accSteps = 0
  let accExtraUsers = 0
  let accBytes = 0
  let cutEnd = 0

  for (let idx = 0; idx <= lastAnchorIdx; idx++) {
    const seg = segments[idx]

    const segMetric = mode === "user-messages" ? (seg.extraUserTurns || 0) : seg.stepCount
    const curMetric = mode === "user-messages" ? accExtraUsers : accSteps
    const segBytes = maxArchiveBytes > 0 ? resolveByteSize(seg) : 0

    // 已经达到字节软上限且至少包含一个可折叠步段时提前截断（纯前缀决定）
    if (maxArchiveBytes > 0 && curMetric > 0 && accBytes + segBytes > maxArchiveBytes) {
      break
    }

    picked.push(seg)
    accSteps += seg.stepCount
    accExtraUsers += seg.extraUserTurns || 0
    accBytes += segBytes
    cutEnd = idx + 1

    const nextMetric = mode === "user-messages" ? accExtraUsers : accSteps
    if (nextMetric >= targetBudget) {
      break
    }
  }

  const foldedMetric = mode === "user-messages" ? accExtraUsers : accSteps
  if (foldedMetric <= 0 || cutEnd === 0) return false

  // 去掉尾部非工具批次段（将其留回原生活跃区，避免把紧贴后续工具调用的解说或轮末助手回复提前吸走）
  while (picked.length > 0) {
    const lastSeg = picked[picked.length - 1]
    const keepTrailing =
      mode === "user-messages" ? (lastSeg.extraUserTurns || 0) === 0 : lastSeg.kind !== "step_batch"
    if (keepTrailing) {
      picked.pop()
      cutEnd -= 1
    } else {
      break
    }
  }

  if (picked.length === 0) return false

  accSteps = 0
  accExtraUsers = 0
  for (let idx = 0; idx < picked.length; idx++) {
    accSteps += picked[idx].stepCount
    accExtraUsers += picked[idx].extraUserTurns || 0
  }
  const chunkIndex = turnState.foldedStepChunks.length + 1
  turnState.foldedStepChunks.push({
    chunkIndex,
    segments: picked,
    stepCount: accSteps,
    extraUserTurns: accExtraUsers,
  })
  turnState.activeSegments = segments.slice(cutEnd)
  turnState.remainingSteps -= accSteps
  turnState.remainingExtraUserTurns -= accExtraUsers
  return true
}

/**
 * 为已按协议切分好的逻辑轮次列表生成确定性无损分代折叠计划。
 *
 * 每个 turn 结构约定：
 * {
 *   turnNumber: number,        // 1-based（屏障之后）
 *   stepCount: number,         // 本轮工具步骤总数
 *   extraUserTurns: number,    // 仅 Anthropic user-messages 模式下非零
 *   byteSize: number,          // 本轮估算 UTF-8 字节数
 *   segments: Array<{
 *     kind: "text" | "step_batch" | "open_step",
 *     closed: boolean,
 *     stepCount: number,
 *     extraUserTurns?: number,
 *     byteSize: number,
 *     items: Array<any>,
 *   }>,
 *   raw: any,
 * }
 */
export function planGenerationalFold(turns, watermarks, options = null) {
  const {
    stepCountMode = "model-turns",
    triggerTurns,
    chunkTurns,
    triggerSteps,
    chunkSteps,
    keepRecentTurns,
    keepRecentSteps = 0,
    maxArchiveChunks,
    maxArchiveBytes,
  } = watermarks
  const fixedPrefixTurns = Math.max(0, options?.fixedPrefixTurns || 0)
  const fixedPrefixSteps = Math.max(0, options?.fixedPrefixSteps || 0)
  const archiveChunkStepCost = stepCountMode === "model-turns" ? 1 : 0
  const trackBytes = maxArchiveBytes > 0

  const totalRawTurns = turns.length
  const initialStats = measureRemaining(turns, 0, null)
  const initialVisibleTurns = fixedPrefixTurns + initialStats.remainingTurns + initialStats.remainingExtraUserTurns
  const initialVisibleSteps = fixedPrefixSteps + initialStats.remainingSteps

  // 未触及任何水位时直接原样透传
  if (initialVisibleTurns < triggerTurns && initialVisibleSteps < triggerSteps) {
    return {
      folded: false,
      archiveChunks: [],
      retainedTurns: turns.map((turn) => ({
        turn,
        foldedStepChunks: [],
        activeSegments: turn.segments,
        remainingSteps: turn.stepCount,
        remainingExtraUserTurns: turn.extraUserTurns || 0,
      })),
      superEpoch: 0,
      turnEpoch: 0,
      stepEpoch: 0,
      generationTag: "g0t0s0",
      metrics: {
        stepCountMode,
        rawTurns: totalRawTurns,
        rawSteps: initialVisibleSteps,
        rawVisibleTurns: initialVisibleTurns,
        finalVisibleTurns: initialVisibleTurns,
        finalVisibleSteps: initialVisibleSteps,
        archiveChunkCount: 0,
        intraTurnChunkCount: 0,
      },
    }
  }

  // 有效归档块上限：确保 archiveChunks + keepRecentTurns + fixedPrefixTurns 严格低于 triggerTurns，防止高配置值下无法收敛
  const maxSafeArchiveSlots = Math.max(1, triggerTurns - keepRecentTurns - fixedPrefixTurns - 1)
  const effectiveMaxArchiveChunks = Math.max(1, Math.min(maxArchiveChunks, maxSafeArchiveSlots))
  // 步数整轮封箱单块预算：即使 keepRecentSteps=0 也至少为尾部保留 1 步，确保封箱边界纯前缀稳定
  const effectiveChunkSteps = Math.max(1, Math.min(chunkSteps, triggerSteps - Math.max(1, keepRecentSteps)))

  let archiveChunks = []
  let cursor = 0
  let superEpoch = 0
  let turnEpoch = 0
  let nextChunkId = 1

  const appendArchiveChunk = (chunkTurnsList) => {
    const newChunk = createChunkFromTurns(chunkTurnsList, nextChunkId++, trackBytes)
    if (archiveChunks.length >= effectiveMaxArchiveChunks) {
      if (effectiveMaxArchiveChunks === 1 && archiveChunks.length === 1) {
        archiveChunks = [mergeArchiveChunks([archiveChunks[0], newChunk], nextChunkId++)]
        superEpoch += 1
        return
      }
      archiveChunks = [mergeArchiveChunks(archiveChunks, nextChunkId++)]
      superEpoch += 1
    }
    archiveChunks.push(newChunk)
  }

  // ==================== 阶段 1：整轮确定性分代封箱 ====================
  const maxStage1Iters = totalRawTurns * 2 + 8
  for (let iter = 0; iter < maxStage1Iters; iter++) {
    const stats = measureRemaining(turns, cursor, null)
    const visibleWholeTurns = fixedPrefixTurns + archiveChunks.length + stats.remainingTurns
    const visibleTotalTurns = visibleWholeTurns + stats.remainingExtraUserTurns
    const visibleSteps = fixedPrefixSteps + archiveChunks.length * archiveChunkStepCost + stats.remainingSteps

    const wholeTurnOverflow = visibleWholeTurns >= triggerTurns
    const stepOverflow = visibleSteps >= triggerSteps
    const extraUserOverflow = !wholeTurnOverflow && visibleTotalTurns >= triggerTurns

    if (!wholeTurnOverflow && !stepOverflow && !extraUserOverflow) {
      break
    }

    // 若归档块已满且归档块数量 >= 2，先执行二次合并释放轮次/步数槽位
    if (archiveChunks.length >= effectiveMaxArchiveChunks && archiveChunks.length >= 2) {
      archiveChunks = [mergeArchiveChunks(archiveChunks, nextChunkId++)]
      superEpoch += 1
      continue
    }

    // 1a. 整轮数量触发：严格按槽位确定性大小封箱，永远不依赖尾部剩余长度
    if (wholeTurnOverflow) {
      const slotIndex = archiveChunks.length
      const slotLimit = Math.max(1, Math.min(chunkTurns, triggerTurns - keepRecentTurns - fixedPrefixTurns - slotIndex))
      const availableForWhole = stats.remainingTurns - keepRecentTurns
      if (availableForWhole < 1) {
        if (archiveChunks.length >= 2) {
          archiveChunks = [mergeArchiveChunks(archiveChunks, nextChunkId++)]
          superEpoch += 1
          continue
        }
        break
      }
      const desired = Math.min(slotLimit, availableForWhole)
      const takeCount = applyByteSoftCap(turns, cursor, desired, maxArchiveBytes)
      appendArchiveChunk(turns.slice(cursor, cursor + takeCount))
      cursor += takeCount
      turnEpoch += 1
      continue
    }

    // 1b. 步骤数触发的整轮封箱：按 effectiveChunkSteps 纯前缀切分，避免受尾部长度影响
    if (stepOverflow) {
      let accSteps = 0
      let boundaryIdx = cursor
      while (boundaryIdx < turns.length) {
        const nextSteps = accSteps + turns[boundaryIdx].stepCount
        if (nextSteps > effectiveChunkSteps) {
          break
        }
        accSteps = nextSteps
        boundaryIdx += 1
        if (accSteps >= effectiveChunkSteps) {
          break
        }
      }

      if (boundaryIdx >= turns.length && archiveChunks.length >= 2 && archiveChunkStepCost > 0) {
        archiveChunks = [mergeArchiveChunks(archiveChunks, nextChunkId++)]
        superEpoch += 1
        continue
      }

      if (boundaryIdx > cursor && accSteps > 0) {
        const desired = Math.min(boundaryIdx - cursor, turns.length - cursor - 1)
        if (desired >= 1) {
          let takeCount = applyByteSoftCap(turns, cursor, desired, maxArchiveBytes)
          let takenSteps = 0
          for (let idx = 0; idx < takeCount; idx++) {
            takenSteps += turns[cursor + idx].stepCount
          }
          // 若首轮本身超过 maxArchiveBytes 且步数不大于单块确认成本，向右补足至严格降步（仍严格由前缀决定）
          while (takeCount < desired && takenSteps <= archiveChunkStepCost) {
            takenSteps += turns[cursor + takeCount].stepCount
            takeCount += 1
          }
          if (takenSteps > archiveChunkStepCost) {
            appendArchiveChunk(turns.slice(cursor, cursor + takeCount))
            cursor += takeCount
            turnEpoch += 1
            continue
          }
        }
      }
      // 第一个活跃轮次本身就达到/超过 effectiveChunkSteps，或前面轮次无法净减少步数 → 交由阶段 2 处理
      break
    }

    // 1c. Anthropic user-messages 模式触发的整轮封箱（严格保护尾部活跃轮次）
    if (extraUserOverflow) {
      const slotIndex = archiveChunks.length
      const slotUserLimit = Math.max(1, Math.min(chunkTurns, triggerTurns - keepRecentTurns - fixedPrefixTurns - slotIndex))
      const availableForWhole = stats.remainingTurns - keepRecentTurns
      if (availableForWhole < 1) {
        if (archiveChunks.length >= 2) {
          archiveChunks = [mergeArchiveChunks(archiveChunks, nextChunkId++)]
          superEpoch += 1
          continue
        }
        break
      }

      let accUserMsgs = 0
      let boundaryIdx = cursor
      const maxEndIdx = cursor + availableForWhole
      while (boundaryIdx < maxEndIdx) {
        const turnUserMsgs = 1 + (turns[boundaryIdx].extraUserTurns || 0)
        if (accUserMsgs + turnUserMsgs > slotUserLimit) {
          break
        }
        accUserMsgs += turnUserMsgs
        boundaryIdx += 1
      }

      if (boundaryIdx > cursor && accUserMsgs > 1) {
        const desired = boundaryIdx - cursor
        let takeCount = applyByteSoftCap(turns, cursor, desired, maxArchiveBytes)
        let takenUserMsgs = 0
        for (let idx = 0; idx < takeCount; idx++) {
          takenUserMsgs += 1 + (turns[cursor + idx].extraUserTurns || 0)
        }
        while (takeCount < desired && takenUserMsgs <= 1) {
          takenUserMsgs += 1 + (turns[cursor + takeCount].extraUserTurns || 0)
          takeCount += 1
        }
        if (takenUserMsgs > 1) {
          appendArchiveChunk(turns.slice(cursor, cursor + takeCount))
          cursor += takeCount
          turnEpoch += 1
          continue
        }
      }
      break
    }
  }

  // ==================== 阶段 2：单轮内闭合工具步骤分代封箱 ====================
  const retainedTurns = turns.slice(cursor).map((turn) => ({
    turn,
    foldedStepChunks: [],
    activeSegments: turn.segments.slice(),
    remainingSteps: turn.stepCount,
    remainingExtraUserTurns: turn.extraUserTurns || 0,
  }))

  let stepEpoch = 0
  const maxStage2Iters = 256
  for (let iter = 0; iter < maxStage2Iters; iter++) {
    const stats = measureRemaining(turns, cursor, retainedTurns)
    const visibleTurns = fixedPrefixTurns + archiveChunks.length + stats.remainingTurns + stats.remainingExtraUserTurns
    const visibleSteps = fixedPrefixSteps + archiveChunks.length * archiveChunkStepCost + stats.remainingSteps

    const needSteps = visibleSteps >= triggerSteps
    const needUserMsgs = !needSteps && visibleTurns >= triggerTurns && stats.remainingExtraUserTurns > 0
    if (!needSteps && !needUserMsgs) {
      break
    }

    const mode = needSteps ? "steps" : "user-messages"
    const targetBudget = needSteps ? chunkSteps : Math.max(1, chunkTurns)
    let progressed = false

    // 第一遍：优先寻找第一个自身闭合容量 >= targetBudget 的轮次（严格前缀不变）
    for (let idx = 0; idx < retainedTurns.length; idx++) {
      if (foldSingleTurnBatch(retainedTurns[idx], targetBudget, maxArchiveBytes, mode, true)) {
        stepEpoch += 1
        progressed = true
        break
      }
    }
    if (progressed) continue

    // 第二遍：若没有任何单个轮次单独达到 targetBudget，从最靠前含闭合步骤的轮次开始折叠，同时尽量保留 keepRecentSteps
    const pass2Budget =
      mode === "steps"
        ? Math.max(
            1,
            Math.min(
              targetBudget,
              Math.max(visibleSteps - triggerSteps + 1, stats.remainingSteps - keepRecentSteps),
            ),
          )
        : targetBudget
    for (let idx = 0; idx < retainedTurns.length; idx++) {
      if (foldSingleTurnBatch(retainedTurns[idx], pass2Budget, maxArchiveBytes, mode, false)) {
        stepEpoch += 1
        progressed = true
        break
      }
    }
    if (!progressed) {
      break
    }
  }

  const finalStats = measureRemaining(turns, cursor, retainedTurns)
  const finalVisibleTurns =
    fixedPrefixTurns + archiveChunks.length + finalStats.remainingTurns + finalStats.remainingExtraUserTurns
  const finalVisibleSteps = fixedPrefixSteps + archiveChunks.length * archiveChunkStepCost + finalStats.remainingSteps

  let intraTurnChunkCount = 0
  for (let idx = 0; idx < retainedTurns.length; idx++) {
    intraTurnChunkCount += retainedTurns[idx].foldedStepChunks.length
  }

  const folded = archiveChunks.length > 0 || intraTurnChunkCount > 0
  const generationTag = "g" + superEpoch + "t" + turnEpoch + "s" + stepEpoch

  return {
    folded,
    archiveChunks,
    retainedTurns,
    superEpoch,
    turnEpoch,
    stepEpoch,
    generationTag,
    metrics: {
      stepCountMode,
      rawTurns: totalRawTurns,
      rawSteps: initialVisibleSteps,
      rawVisibleTurns: initialVisibleTurns,
      finalVisibleTurns,
      finalVisibleSteps,
      archiveChunkCount: archiveChunks.length,
      intraTurnChunkCount,
    },
  }
}
