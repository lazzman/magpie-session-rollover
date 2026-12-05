import test from "node:test"
import assert from "node:assert/strict"
import { onRequest } from "../session-rollover.middleware.js"
import { resetCompactionTracker } from "../lib/compaction.js"
import { countResponsesStats, makeCtx, makeResponsesBody } from "./helpers.mjs"

test("Codex Responses：未触及水位（1..17 轮）100% 原样透传", () => {
  resetCompactionTracker()
  for (let turns = 1; turns <= 17; turns++) {
    const body = makeResponsesBody({ turns, stepsPerTurn: 2, withReasoning: true, withServerIds: true })
    const snapshot = JSON.stringify(body)
    const ctx = makeCtx({ options: { enabled: true } })
    const result = onRequest(body, ctx)
    assert.equal(result, undefined, "第 " + turns + " 轮不应修改请求体")
    assert.equal(JSON.stringify(body), snapshot, "原请求体不应被原地改动")
    assert.equal(ctx.state.sessionRollover.report.folded, false)
    assert.equal(ctx.state.sessionRollover.report.sessionKeyRotated, false)
  }
})

test("Codex Responses：多轮连续对话（18..60 轮）始终低于 20 轮上限、100% 无损且同代前缀字节级稳定", () => {
  resetCompactionTracker()
  const epochArchiveSnapshots = new Map()
  const epochKeys = new Map()

  for (let turns = 18; turns <= 60; turns++) {
    const body = makeResponsesBody({ turns, stepsPerTurn: 1, withReasoning: true, withServerIds: true })
    const ctx = makeCtx({ options: { enabled: true } })
    const out = onRequest(body, ctx)
    assert.ok(out, "第 " + turns + " 轮应触发折叠")

    const stats = countResponsesStats(out)
    assert.ok(stats.userMessages < 18, "第 " + turns + " 轮折叠后可见用户轮次应 < 18，实际 " + stats.userMessages)
    assert.equal(
      stats.modelTurns,
      ctx.state.sessionRollover.report.metrics.finalVisibleSteps,
      "第 " + turns + " 轮 model-turns 指标应与实际连续模型输出段数完全一致",
    )
    assert.equal(stats.orphanOutputs.length, 0, "不应产生孤立工具输出")
    assert.equal(stats.unclosedCalls.length, 0, "不应产生未闭合工具调用")
    assert.equal(stats.reasoningItems, 0, "跨代滚动应清除历史 reasoning 密文")

    // 验证 100% 无损：第 1..turns 轮的用户文本与工具输出全部完整保留
    const serialized = JSON.stringify(out)
    for (let checkTurn = 1; checkTurn <= turns; checkTurn++) {
      assert.ok(serialized.includes("USER_TURN_" + checkTurn + ":"), "丢失第 " + checkTurn + " 轮用户输入")
      assert.ok(serialized.includes("TOOL_OUT_" + checkTurn + "_OK"), "丢失第 " + checkTurn + " 轮工具输出")
    }

    // 验证同代内前缀缓存稳定性（归档块字节与 prompt_cache_key 完全一致）
    const report = ctx.state.sessionRollover.report
    const genTag = report.generationTag
    const archivePrefix = JSON.stringify(out.input.slice(0, 1 + report.metrics.archiveChunkCount * 2))
    if (epochArchiveSnapshots.has(genTag)) {
      assert.equal(
        archivePrefix,
        epochArchiveSnapshots.get(genTag),
        "同一分代 " + genTag + " 在第 " + turns + " 轮归档前缀发生漂移",
      )
      assert.equal(out.prompt_cache_key, epochKeys.get(genTag), "同一分代会话键应保持稳定")
    } else {
      epochArchiveSnapshots.set(genTag, archivePrefix)
      epochKeys.set(genTag, out.prompt_cache_key)
    }

    // 验证服务端 item.id 已剥离但 call_id 完整保留
    for (const item of out.input) {
      assert.equal(item.id, undefined, "跨代便携条目不应残留服务端 id")
    }
    assert.ok(out.prompt_cache_key.length <= 64, "prompt_cache_key 不应超过 64 字符")
  }

  // 验证确实产生了多个不碰撞的分代会话键
  const distinctKeys = new Set(epochKeys.values())
  assert.equal(distinctKeys.size, epochKeys.size, "不同分代应生成互不碰撞的会话键")
    assert.ok(distinctKeys.size >= 4, "60 轮对话应至少跨越 4 个整轮分代")
})

test("Codex Responses：maxArchiveChunks=2 和 maxArchiveChunks=1 的超长会话二次合并稳定性", () => {
  for (const maxArchiveChunks of [2, 1]) {
    resetCompactionTracker()
    const seenByGen = new Map()
    for (let turns = 18; turns <= 55; turns++) {
      const body = makeResponsesBody({ turns })
      const ctx = makeCtx({
        options: {
          enabled: true,
          watermarks: { maxArchiveChunks },
        },
      })
      const out = onRequest(body, ctx)
      assert.ok(out)
      const report = ctx.state.sessionRollover.report
      assert.ok(report.metrics.archiveChunkCount <= maxArchiveChunks)
      assert.ok(report.metrics.finalVisibleTurns < 18)

      const prefix = JSON.stringify(out.input.slice(0, 1 + report.metrics.archiveChunkCount * 2))
      if (seenByGen.has(report.generationTag)) {
        assert.equal(prefix, seenByGen.get(report.generationTag))
      } else {
        seenByGen.set(report.generationTag, prefix)
      }
    }
    assert.ok(
      Array.from(seenByGen.keys()).some((tag) => tag.startsWith("g1") || tag.startsWith("g2")),
      "maxArchiveChunks=" + maxArchiveChunks + " 应触发二次合并（superEpoch > 0）",
    )
  }
})

test("Codex Responses：单轮突发 90..200 段模型输出无损分代折叠（精准 model-turns 与 tool-calls 双口径）", () => {
  // 1. 默认 model-turns 精准模式：并行 3 路工具调用每批计 1 段，89 批（267 个调用）不误触，90..200 批精准分代
  resetCompactionTracker()
  const modelTurnSnapshots = new Map()

  // 单次并发 110 个工具调用仅算 1 段模型输出，不应误触发折叠（对齐 xingchiapi 探针结论）
  const wideParallelBody = makeResponsesBody({
    turns: 1,
    stepsPerTurn: 110,
    parallelWidth: 110,
  })
  const wideParallelCtx = makeCtx({ options: { enabled: true } })
  assert.equal(onRequest(wideParallelBody, wideParallelCtx), undefined, "单批并发 110 工具调用仅 1 段模型输出，不应触发折叠")
  assert.equal(wideParallelCtx.state.sessionRollover.report.metrics.rawSteps, 1)

  for (const batches of [89, 90, 95, 144, 145, 190, 200]) {
    const totalCalls = batches * 3
    const body = makeResponsesBody({
      turns: 1,
      stepsPerTurn: totalCalls,
      parallelWidth: 3,
      customToolTypes: true,
      withServerIds: true,
    })
    const ctx = makeCtx({ options: { enabled: true } })
    const out = onRequest(body, ctx)

    if (batches < 90) {
      assert.equal(out, undefined, "89 段模型输出应原样透传")
      continue
    }

    assert.ok(out, batches + " 段模型输出应触发单轮内步骤折叠")
    const stats = countResponsesStats(out)
    assert.equal(stats.userMessages, 1, "单轮内折叠不应膨胀用户轮次")
    assert.ok(stats.modelTurns < 90, batches + " 段折叠后可见模型输出段数应 < 90，实际 " + stats.modelTurns)
    assert.equal(stats.modelTurns, ctx.state.sessionRollover.report.metrics.finalVisibleSteps)
    assert.equal(stats.orphanOutputs.length, 0, "并行工具调用不可被拆散")
    assert.equal(stats.unclosedCalls.length, 0)

    const serialized = JSON.stringify(out)
    assert.ok(serialized.includes("TOOL_OUT_1_OK"), "第 1 步输出必须无损保留")
    assert.ok(serialized.includes("TOOL_OUT_" + totalCalls + "_OK"), "最后一步输出必须无损保留")
    assert.ok(serialized.includes("<archived_tool_steps"), "应包含工具步骤归档标签")
    assert.ok(!/magpie/i.test(serialized), "折叠外层标签和提示词不应包含 magpie 关键词")

    const report = ctx.state.sessionRollover.report
    const userItem = out.input.find((item) => item.role === "user")
    const archivedBlocks = JSON.stringify(userItem.content)
    if (modelTurnSnapshots.has(report.generationTag)) {
      assert.equal(
        archivedBlocks,
        modelTurnSnapshots.get(report.generationTag),
        "单轮内同一步骤分代 " + report.generationTag + " 归档块应字节级稳定",
      )
    } else {
      modelTurnSnapshots.set(report.generationTag, archivedBlocks)
    }
  }

  // 2. tool-calls 口径兼容模式：按单个工具调用条数（含并发展开）计步
  resetCompactionTracker()
  const toolCallSnapshots = new Map()
  for (const steps of [89, 90, 95, 145, 200]) {
    const body = makeResponsesBody({
      turns: 1,
      stepsPerTurn: steps,
      parallelWidth: 3,
      customToolTypes: true,
    })
    const ctx = makeCtx({
      options: { enabled: true, watermarks: { stepCountMode: "tool-calls" } },
    })
    const out = onRequest(body, ctx)
    if (steps < 90) {
      assert.equal(out, undefined, "tool-calls 模式下 89 个调用应透传")
      continue
    }
    assert.ok(out, "tool-calls 模式下 " + steps + " 个调用应触发折叠")
    const stats = countResponsesStats(out)
    assert.ok(stats.toolCalls < 90, "tool-calls 模式折叠后工具调用数应 < 90，实际 " + stats.toolCalls)
    assert.equal(stats.orphanOutputs.length, 0)

    const report = ctx.state.sessionRollover.report
    const userItem = out.input.find((item) => item.role === "user")
    const archivedBlocks = JSON.stringify(userItem.content)
    if (toolCallSnapshots.has(report.generationTag)) {
      assert.equal(archivedBlocks, toolCallSnapshots.get(report.generationTag))
    } else {
      toolCallSnapshots.set(report.generationTag, archivedBlocks)
    }
  }
})

test("Codex Responses：model-turns 模式计入轮末独立回复与归档确认，精准防止高水位下突破 100 段模型上限", () => {
  resetCompactionTracker()
  // 17 轮（前 16 轮各有 4 次串行工具调用 + 1 条轮末 assistant 回复；第 17 轮有 10 次工具调用）
  // 总工具调用仅 16*4 + 10 = 74 个（< 90），但真实模型输出段数为 16*5 + 10 = 90 段（>= 90）
  const body = makeResponsesBody({
    turns: 17,
    stepsPerTurn: 4,
    extraTurnSteps: { 17: 10 },
  })

  // model-turns 精准模式必须及时折叠
  const mtCtx = makeCtx({ options: { enabled: true } })
  const mtOut = onRequest(body, mtCtx)
  assert.ok(mtOut, "真实模型输出已达 90 段，model-turns 模式应触发折叠")
  const mtStats = countResponsesStats(mtOut)
  assert.ok(mtStats.modelTurns < 90, "折叠后连续模型输出段数应 < 90，实际 " + mtStats.modelTurns)
  assert.equal(
    mtStats.modelTurns,
    mtCtx.state.sessionRollover.report.metrics.finalVisibleSteps,
    "规划器计入归档确认回复后的 finalVisibleSteps 应与实际模型输出段数完全相等",
  )

  // tool-calls 模式下仅 66 个工具调用，不会触发
  const tcCtx = makeCtx({
    options: { enabled: true, watermarks: { stepCountMode: "tool-calls" } },
  })
  assert.equal(onRequest(body, tcCtx), undefined, "tool-calls 模式下 74 个工具调用应原样透传")
  assert.equal(tcCtx.state.sessionRollover.report.metrics.rawSteps, 74)
})

test("Codex Responses：未闭合尾步、多模态图片、previous_response_id 与 web_search_call 边界保护", () => {
  resetCompactionTracker()
  const body = makeResponsesBody({
    turns: 1,
    stepsPerTurn: 92,
    openTailCall: true,
    withImageAtTurn: 1,
    withWebSearchAtTurn: 1,
    withPreviousResponseId: true,
  })
  const ctx = makeCtx({ options: { enabled: true } })
  const out = onRequest(body, ctx)
  assert.ok(out)

  const stats = countResponsesStats(out)
  assert.deepEqual(stats.unclosedCalls, ["call_open_tail"], "未闭合尾步应原样保留在末尾")
  assert.equal(stats.orphanOutputs.length, 0)
  assert.equal(out.previous_response_id, undefined, "跨代应移除 previous_response_id")
  assert.equal(out.conversation, undefined, "跨代应移除 conversation")
  assert.deepEqual(out.include, ["reasoning.encrypted_content"], "默认保留 include 字段")

  // 图片附件应保留为原生 input_image part，而不是被转义成 JSON 文本
  const userItem = out.input.find((item) => item.role === "user")
  const hasNativeImage = userItem.content.some((part) => part.type === "input_image")
  assert.equal(hasNativeImage, true, "多模态 input_image 必须以原生结构保留")
})

test("Codex Responses：多轮累计超步数水位（6 轮 × 15 步 = 90 步）触发纯前缀稳定整轮封箱", () => {
  resetCompactionTracker()
  const body6 = makeResponsesBody({ turns: 6, stepsPerTurn: 15 })
  const out6 = onRequest(body6, makeCtx({ options: { enabled: true } }))
  assert.ok(out6)
  const stats6 = countResponsesStats(out6)
  assert.ok(stats6.toolCalls < 90, "6 轮累计 90 步应降到 90 以下，实际 " + stats6.toolCalls)

  // 追加第 7 轮（5 步）后，Chunk #1 应保持字节级完全不变
  const body7 = makeResponsesBody({ turns: 7, stepsPerTurn: 15, extraTurnSteps: { 7: 5 } })
  const out7 = onRequest(body7, makeCtx({ options: { enabled: true } }))
  assert.ok(out7)
  assert.equal(
    JSON.stringify(out6.input.slice(0, 3)),
    JSON.stringify(out7.input.slice(0, 3)),
    "步数触发的整轮归档块应具备纯前缀稳定性",
  )
})

test("Codex Responses：高 maxArchiveChunks 严格收敛不越界，keepRecentSteps=0 步数封箱无前缀漂移且大首轮不卡死", () => {
  // 1. maxArchiveChunks >= triggerTurns - keepRecentTurns 时仍应自动钳制并收敛
  resetCompactionTracker()
  const strictHighChunks = {
    enabled: true,
    watermarks: {
      maxTurns: 10,
      triggerTurns: 9,
      chunkTurns: 7,
      keepRecentTurns: 2,
      maxArchiveChunks: 10,
    },
  }
  for (let turns = 9; turns <= 40; turns++) {
    const out = onRequest(makeResponsesBody({ turns }), makeCtx({ options: strictHighChunks }))
    assert.ok(out, "第 " + turns + " 轮应触发折叠")
    const stats = countResponsesStats(out)
    assert.ok(stats.userMessages < 9, "第 " + turns + " 轮折叠后轮次应严格 < 9，实际 " + stats.userMessages)
  }

  // 2. keepRecentSteps=0 且 chunkSteps=triggerSteps 时，Stage 1b 归档块保持纯前缀不变
  resetCompactionTracker()
  const zeroKeepOpts = {
    enabled: true,
    watermarks: { maxSteps: 50, triggerSteps: 50, chunkSteps: 50, keepRecentSteps: 0 },
  }
  const body2 = makeResponsesBody({ turns: 2, stepsPerTurn: 24, extraTurnSteps: { 2: 25 } })
  const out2 = onRequest(body2, makeCtx({ options: zeroKeepOpts }))
  assert.ok(out2)
  const body3 = makeResponsesBody({ turns: 3, stepsPerTurn: 24, extraTurnSteps: { 2: 25, 3: 1 } })
  const out3 = onRequest(body3, makeCtx({ options: zeroKeepOpts }))
  assert.ok(out3)
  assert.equal(
    JSON.stringify(out2.input.slice(0, 3)),
    JSON.stringify(out3.input.slice(0, 3)),
    "keepRecentSteps=0 时新增第 3 轮不应导致 Chunk #1 边界漂移",
  )

  // 3. 首轮超 maxArchiveBytes 且仅 1 步时，Stage 1b 应向右补足并完成整轮封箱而非卡死
  resetCompactionTracker()
  const bigTurn1Body = makeResponsesBody({
    turns: 7,
    stepsPerTurn: 14,
    extraTurnSteps: { 1: 0 },
  })
  bigTurn1Body.input[1].content[0].text += "\n" + "B".repeat(5000)
  const bigTurn1Ctx = makeCtx({ options: { enabled: true, watermarks: { maxArchiveBytes: 1200 } } })
  const bigTurn1Out = onRequest(bigTurn1Body, bigTurn1Ctx)
  assert.ok(bigTurn1Out)
  assert.ok(bigTurn1Ctx.state.sessionRollover.report.metrics.archiveChunkCount >= 1, "应产生整轮归档块而非卡死在首轮")
  assert.ok(countResponsesStats(bigTurn1Out).modelTurns < 90)

  // 4. 跨代滚动剥离 mcp_call / code_interpreter_call 等服务端 item.id，且屏障前 user 轮次计入可见轮数
  resetCompactionTracker()
  const mcpBody = makeResponsesBody({ turns: 17, withCompaction: "ENC_V1" })
  mcpBody.input.splice(1, 0, {
    type: "message",
    role: "user",
    content: [{ type: "input_text", text: "Pre-barrier bootstrap user" }],
  })
  mcpBody.input.push({
    type: "mcp_call",
    id: "mcpr_server_123",
    server_label: "docs",
    name: "search",
    arguments: "{}",
    output: "ok",
  })
  const mcpCtx = makeCtx({ options: { enabled: true } })
  const mcpOut = onRequest(mcpBody, mcpCtx)
  assert.ok(mcpOut)
  assert.equal(mcpCtx.state.sessionRollover.report.folded, true, "屏障前 1 轮 + 屏障后 17 轮 = 18 轮应触发折叠")
  const retainedMcp = mcpOut.input.find((item) => item.type === "mcp_call")
  assert.ok(retainedMcp)
  assert.equal(retainedMcp.id, undefined, "跨代滚动应剥离 mcp_call 的服务端 id")
})
