import test from "node:test"
import assert from "node:assert/strict"
import { onRequest } from "../session-rollover.middleware.js"
import { resetCompactionTracker } from "../lib/compaction.js"
import { countResponsesStats, makeAnthropicBody, makeCtx, makeResponsesBody } from "./helpers.mjs"

test("Codex 远端加密压缩：完整保留 compaction barrier 并自动轮换会话键分代", () => {
  resetCompactionTracker()

  // 1. /responses/compact 默认随水位折叠防撞限；显式开启 respectCompactEndpoint 时原样放行
  const compactReq = makeResponsesBody({ turns: 18 })
  const compactCtx = makeCtx({ path: "/v1/responses/compact", options: { enabled: true } })
  const compactOut = onRequest(compactReq, compactCtx)
  assert.ok(compactOut, "默认不放行 /responses/compact，超水位时应先折叠防止撞上限")
  assert.equal(compactCtx.state.sessionRollover.report.folded, true)
  assert.ok(countResponsesStats(compactOut).userMessages < 18)

  const respectCtx = makeCtx({
    path: "/v1/responses/compact",
    options: { enabled: true, compaction: { respectCompactEndpoint: true } },
  })
  assert.equal(onRequest(compactReq, respectCtx), undefined)
  assert.equal(respectCtx.state.sessionRollover.report.skipped, "compact-endpoint")

  // 2. 压缩后首轮：仅 1 轮，但带有加密 compaction 块 → 不折叠，自动轮换 prompt_cache_key
  const postCompact1 = makeResponsesBody({
    turns: 1,
    withCompaction: "ENC_COMPACT_PAYLOAD_V1",
    cacheKey: "codex-sess-001",
  })
  const ctx1 = makeCtx({ options: { enabled: true } })
  const out1 = onRequest(postCompact1, ctx1)
  assert.ok(out1, "检测到加密压缩块后应轮换会话键")
  assert.equal(ctx1.state.sessionRollover.report.folded, false)
  assert.equal(ctx1.state.sessionRollover.report.compactionDetected, true)
  assert.equal(ctx1.state.sessionRollover.report.encryptedCompactionCount, 1)
  assert.notEqual(out1.prompt_cache_key, "codex-sess-001")
  assert.equal(countResponsesStats(out1).compactionItems, 1, "加密 compaction 块必须原样保留")

  // 3. 压缩后第 2 轮：相同 compaction 块 → 保持完全一致的新会话键（命中 Prompt Cache）
  const postCompact2 = makeResponsesBody({
    turns: 2,
    withCompaction: "ENC_COMPACT_PAYLOAD_V1",
    cacheKey: "codex-sess-001",
  })
  const out2 = onRequest(postCompact2, makeCtx({ options: { enabled: true } }))
  assert.equal(out2.prompt_cache_key, out1.prompt_cache_key, "压缩后同代对话会话键必须稳定")

  // 4. 压缩后又聊了 18 轮 → compaction 块依然留在最前面，后续 18 轮正常折叠
  const postCompact17 = makeResponsesBody({
    turns: 18,
    withCompaction: "ENC_COMPACT_PAYLOAD_V1",
    cacheKey: "codex-sess-001",
  })
  const ctx17 = makeCtx({ options: { enabled: true } })
  const out17 = onRequest(postCompact17, ctx17)
  assert.ok(out17)
  assert.equal(ctx17.state.sessionRollover.report.folded, true)
  assert.equal(out17.input[1].type, "compaction", "compaction barrier 必须保留在归档块之前")
  assert.equal(out17.input[1].encrypted_content, "ENC_COMPACT_PAYLOAD_V1")
  assert.ok(countResponsesStats(out17).userMessages < 18)
  assert.notEqual(out17.prompt_cache_key, out1.prompt_cache_key)

  // 5. 触发第二次压缩（新增第 2 个加密块）→ 再次自动切新会话键
  const postSecondCompact = makeResponsesBody({
    turns: 1,
    withCompaction: ["ENC_COMPACT_PAYLOAD_V1", "ENC_COMPACT_PAYLOAD_V2"],
    cacheKey: "codex-sess-001",
  })
  const outSecond = onRequest(postSecondCompact, makeCtx({ options: { enabled: true } }))
  assert.notEqual(outSecond.prompt_cache_key, out1.prompt_cache_key)
  assert.notEqual(outSecond.prompt_cache_key, out17.prompt_cache_key)
  assert.equal(countResponsesStats(outSecond).compactionItems, 2)
})

test("客户端本地文本压缩（/compact）：压缩前无损折叠防撞墙，压缩后自动退回原文并切换满血新会话键", () => {
  resetCompactionTracker()
  const baseKey = "session-local-compact-01"

  // 压缩前第 18 轮（包括客户端发起摘要请求本身）：触发无损折叠
  const preCompact = makeResponsesBody({
    turns: 18,
    cacheKey: baseKey,
    firstUserText: "帮我把支付模块拆分成独立服务",
  })
  const ctxPre = makeCtx({ options: { enabled: true } })
  const outPre = onRequest(preCompact, ctxPre)
  assert.ok(outPre)
  assert.equal(ctxPre.state.sessionRollover.report.folded, true)
  const keyBeforeCompact = outPre.prompt_cache_key

  // 客户端执行完手动 /compact，发来 2 轮新历史（第 1 条为压缩摘要）
  const postCompact = makeResponsesBody({
    turns: 2,
    cacheKey: baseKey,
    firstUserText:
      "This session is being continued from a previous conversation that ran out of context. " +
      "Summary: We refactored payments into services/payment.ts.",
  })
  const ctxPost = makeCtx({ options: { enabled: true } })
  const outPost = onRequest(postCompact, ctxPost)
  assert.ok(outPost, "压缩后虽仅 2 轮，但必须轮换会话键以免回到已满的旧会话")
  assert.equal(ctxPost.state.sessionRollover.report.folded, false, "压缩后仅 2 轮不应折叠正文")
  assert.equal(ctxPost.state.sessionRollover.report.textCompactionMarker, "claude-code-compact")
  assert.notEqual(outPost.prompt_cache_key, baseKey, "绝不能退回已用满的原始 baseKey")
  assert.notEqual(outPost.prompt_cache_key, keyBeforeCompact, "应开启全新会话分代")

  // 压缩后第 3 轮保持同一会话键
  const postCompactTurn3 = makeResponsesBody({
    turns: 3,
    cacheKey: baseKey,
    firstUserText:
      "This session is being continued from a previous conversation that ran out of context. " +
      "Summary: We refactored payments into services/payment.ts.",
  })
  const outTurn3 = onRequest(postCompactTurn3, makeCtx({ options: { enabled: true } }))
  assert.equal(outTurn3.prompt_cache_key, outPost.prompt_cache_key)

  // 二次手动 /compact（摘要内容变化）→ 再次切出全新会话键
  const secondCompact = makeResponsesBody({
    turns: 2,
    cacheKey: baseKey,
    firstUserText:
      "This session is being continued from a previous conversation that ran out of context. " +
      "Summary v2: Finished tests and error handling.",
  })
  const outSecond = onRequest(secondCompact, makeCtx({ options: { enabled: true } }))
  assert.notEqual(outSecond.prompt_cache_key, outPost.prompt_cache_key)
})

test("未知自定义格式的客户端压缩：内存追踪与 always-scoped 无状态模式均可可靠识别", () => {
  // 1. 内存追踪模式（on-epoch-or-compact + trackInMemory: true）
  resetCompactionTracker()
  const baseKey = "custom-client-key"
  onRequest(
    makeResponsesBody({ turns: 10, cacheKey: baseKey, firstUserText: "最初的问题 A" }),
    makeCtx({ options: { enabled: true } }),
  )
  // 模拟未知格式客户端突然把历史压缩成一句自定义摘要
  const ctxReset = makeCtx({ options: { enabled: true } })
  const outReset = onRequest(
    makeResponsesBody({ turns: 2, cacheKey: baseKey, firstUserText: "自定义精简上下文：已完成步骤 1-10" }),
    ctxReset,
  )
  assert.ok(outReset)
  assert.equal(ctxReset.state.sessionRollover.report.historyResetDetected, true)
  assert.notEqual(outReset.prompt_cache_key, baseKey)

  // 2. 纯无状态 always-scoped 模式（关闭内存追踪也同样生效，且未跨代时不丢弃 reasoning）
  resetCompactionTracker()
  const statelessOpts = {
    enabled: true,
    compaction: { trackInMemory: false, detectClientCompaction: false },
    sessionKey: { rotate: "always-scoped" },
  }
  const turn3 = makeResponsesBody({
    turns: 3,
    stepsPerTurn: 1,
    withReasoning: true,
    cacheKey: baseKey,
    firstUserText: "问题一",
  })
  const outA = onRequest(turn3, makeCtx({ options: statelessOpts }))
  assert.ok(outA)
  assert.equal(countResponsesStats(outA).reasoningItems, 3, "always-scoped 未跨代不应清除 reasoning")

  const afterUnknownCompact = makeResponsesBody({
    turns: 2,
    cacheKey: baseKey,
    firstUserText: "压缩后的全新起点文本",
  })
  const outB = onRequest(afterUnknownCompact, makeCtx({ options: statelessOpts }))
  assert.notEqual(outA.prompt_cache_key, outB.prompt_cache_key, "always-scoped 纯无状态即可随起点变化切新会话")
})

test("Codex 模板噪声免疫：<environment_context> 日期变动不会误判压缩或导致 originHash 漂移", () => {
  resetCompactionTracker()
  const opts = { enabled: true, sessionKey: { rotate: "always-scoped" } }

  const day1 = makeResponsesBody({
    turns: 2,
    withBootstrap: true,
    bootstrapDate: "2026-11-25",
    firstUserText: "请修复缓存键稳定性问题",
  })
  const day2 = makeResponsesBody({
    turns: 3,
    withBootstrap: true,
    bootstrapDate: "2026-11-26",
    firstUserText: "请修复缓存键稳定性问题",
  })

  const ctx1 = makeCtx({ options: opts })
  const ctx2 = makeCtx({ options: opts })
  const out1 = onRequest(day1, ctx1)
  const out2 = onRequest(day2, ctx2)

  assert.equal(ctx1.state.sessionRollover.report.originHash, ctx2.state.sessionRollover.report.originHash)
  assert.equal(out1.prompt_cache_key, out2.prompt_cache_key)
  assert.equal(ctx2.state.sessionRollover.report.historyResetDetected, false)
})

test("自定义摘要特征匹配（compaction.summaryPatterns）同样适用于 Anthropic 协议", () => {
  resetCompactionTracker()
  const body = makeAnthropicBody({
    turns: 2,
    cacheKey: "anth-sess-9",
    firstUserText: "[INTERNAL_HANDOFF_V3] 之前已经完成了数据库迁移。",
  })
  const ctx = makeCtx({
    protocol: "anthropic",
    options: {
      enabled: true,
      compaction: { summaryPatterns: ["[INTERNAL_HANDOFF_V3]"] },
    },
  })
  const out = onRequest(body, ctx)
  assert.ok(out)
  assert.equal(ctx.state.sessionRollover.report.textCompactionMarker, "custom:[INTERNAL_HANDOFF_V3]")
  assert.notEqual(out.prompt_cache_key, "anth-sess-9")
})

test("防误判与抗乒乓：辅助请求复用会话键不击穿主会话缓存，HTML <details><summary> 与普通中文不误判压缩", () => {
  resetCompactionTracker()
  const baseKey = "shared-sess-key-01"
  const opts = { enabled: true }

  // 1. 主会话 -> 辅助请求（如标题生成）-> 回到主会话：主会话保持原键不被误升代
  const mainTurn1 = makeResponsesBody({ turns: 3, cacheKey: baseKey, firstUserText: "帮我重构订单服务" })
  assert.equal(onRequest(mainTurn1, makeCtx({ options: opts })), undefined)

  const auxReq = makeResponsesBody({ turns: 1, cacheKey: baseKey, firstUserText: "Generate a 4-word title" })
  const auxCtx = makeCtx({ options: opts })
  const auxOut = onRequest(auxReq, auxCtx)
  assert.ok(auxOut, "辅助请求自身走隔离代际")

  const mainTurn2 = makeResponsesBody({ turns: 4, cacheKey: baseKey, firstUserText: "帮我重构订单服务" })
  const backCtx = makeCtx({ options: opts })
  const backOut = onRequest(mainTurn2, backCtx)
  assert.equal(backOut, undefined, "回到已知主会话起点时不应误判为历史重置或击穿 Prompt Cache")
  assert.equal(backCtx.state.sessionRollover.report.historyResetDetected, false)

  // 2. 首轮含 HTML <details><summary>（>= 20 字）及普通中文讨论“对话已压缩”不应误判为压缩摘要
  resetCompactionTracker()
  const htmlBody = makeResponsesBody({
    turns: 2,
    cacheKey: "html-sess",
    firstUserText: "请修复这个组件：\n<details><summary>Click here to expand advanced configuration details</summary><p>body</p></details>",
  })
  const htmlCtx = makeCtx({ options: opts })
  assert.equal(onRequest(htmlBody, htmlCtx), undefined)
  assert.equal(htmlCtx.state.sessionRollover.report.compactionDetected, false)

  const proseBody = makeResponsesBody({
    turns: 2,
    cacheKey: "prose-sess",
    firstUserText: "请帮我写一段对话已压缩时的友好提示文案",
  })
  const proseCtx = makeCtx({ options: opts })
  assert.equal(onRequest(proseBody, proseCtx), undefined)
  assert.equal(proseCtx.state.sessionRollover.report.compactionDetected, false)

  // 3. 真实的 OpenCode <summary> 与行首中文摘要仍可准确识别
  const realOpenCode = makeResponsesBody({
    turns: 2,
    cacheKey: "oc-sess",
    firstUserText: "<summary>Completed API migration and updated all unit tests across modules.</summary>",
  })
  const ocCtx = makeCtx({ options: opts })
  assert.ok(onRequest(realOpenCode, ocCtx))
  assert.equal(ocCtx.state.sessionRollover.report.textCompactionMarker, "opencode-compact")

  const realZh = makeResponsesBody({
    turns: 2,
    cacheKey: "zh-sess",
    firstUserText: "对话已压缩：已完成数据库迁移并验证通过。",
  })
  const zhCtx = makeCtx({ options: opts })
  assert.ok(onRequest(realZh, zhCtx))
  assert.equal(zhCtx.state.sessionRollover.report.textCompactionMarker, "generic-zh-summary")
})
