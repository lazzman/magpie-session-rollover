import test from "node:test"
import assert from "node:assert/strict"
import { onRequest } from "../session-rollover.middleware.js"
import { resetCompactionTracker } from "../lib/compaction.js"
import {
  assertAnthropicValid,
  assertChatValid,
  makeAnthropicBody,
  makeChatBody,
  makeCtx,
} from "./helpers.mjs"

test("Anthropic Messages：整轮折叠保持严格交替、工具闭合与显式保留媒体策略", () => {
  resetCompactionTracker()
  const body = makeAnthropicBody({
    turns: 22,
    stepsPerTurn: 2,
    parallelWidth: 2,
    withThinking: true,
    withImageAtTurn: 3,
    userId: JSON.stringify({
      device_id: "dev-1",
      account_uuid: "acc-1",
      session_id: "sess-anth-01",
    }),
  })

  const ctx = makeCtx({
    protocol: "anthropic",
    agent: "claude-code",
    model: "new-provider-10/claude-sonnet-4-5",
    options: {
      enabled: true,
      archive: { media: "keep" },
      sessionKey: { rotateAnthropicUserId: true },
    },
  })

  const out = onRequest(body, ctx)
  assert.ok(out, "22 轮 Anthropic 会话应触发折叠")
  const stats = assertAnthropicValid(out)
  assert.ok(ctx.state.sessionRollover.report.metrics.finalVisibleTurns < 18)
  assert.ok(stats.toolUses < 90)

  // 验证无损：第 1..22 轮用户输入和工具输出都在
  const serialized = JSON.stringify(out)
  assert.ok(serialized.includes("ANTH_USER_TURN_1:"))
  assert.ok(serialized.includes("ANTH_USER_TURN_22:"))
  assert.ok(serialized.includes("ANTH_TOOL_OUT_1"))
  assert.ok(serialized.includes("ANTH_TOOL_OUT_44"))
  assert.ok(!serialized.includes("sig_secret_1_0"), "归档块中不应泄漏旧 thinking 签名")

  // 显式 keep 策略下验证图片附件原生保留在归档消息中
  const archiveUserMsg = out.messages[0]
  assert.equal(archiveUserMsg.role, "user")
  assert.ok(
    archiveUserMsg.content.some((block) => block.type === "image"),
    "历史图片块应以原生 Anthropic image 形态保留",
  )

  // 验证 JSON 形态 metadata.user_id 的 session_id 已随分代轮换且诊断正确上报 sessionKeyRotated
  const parsedUserId = JSON.parse(out.metadata.user_id)
  assert.equal(parsedUserId.device_id, "dev-1")
  assert.equal(parsedUserId.account_uuid, "acc-1")
  assert.notEqual(parsedUserId.session_id, "sess-anth-01")
  assert.equal(ctx.state.sessionRollover.report.sessionKeyRotated, true, "轮换 metadata.user_id 后 report.sessionKeyRotated 应为 true")
})

test("Anthropic Messages：user-messages 高分代绝不折空当前活跃轮次，且未折叠仅轮换 user_id 不污染原对象", () => {
  resetCompactionTracker()
  const messages = []
  for (let i = 1; i <= 25; i++) {
    messages.push({ role: "user", content: "User turn " + i })
    if (i >= 24) {
      messages.push({ role: "assistant", content: [{ type: "tool_use", id: "t" + i, name: "read", input: {} }] })
      messages.push({ role: "user", content: [{ type: "tool_result", tool_use_id: "t" + i, content: "ok" }] })
    }
    if (i < 25) {
      messages.push({ role: "assistant", content: "Done " + i })
    }
  }
  const out = onRequest(
    { model: "claude-sonnet-4", messages },
    makeCtx({
      protocol: "anthropic",
      options: {
        enabled: true,
        watermarks: { maxTurns: 10, triggerTurns: 9, chunkTurns: 7, keepRecentTurns: 2, maxArchiveChunks: 6 },
        anthropic: { turnCountMode: "user-messages" },
      },
    }),
  )
  assert.ok(out)
  assertAnthropicValid(out)
  assert.equal(out.messages.at(-1).role, "user", "绝不能把当前活跃轮次折空导致以 assistant 结尾")
  assert.ok(JSON.stringify(out.messages.at(-1)).includes("t25") || JSON.stringify(out.messages).includes("User turn 25"))

  // 未折叠仅轮换 metadata.user_id（走浅拷贝快路径 + 遵守 maxKeyLength）
  resetCompactionTracker()
  const compactBody = makeAnthropicBody({
    turns: 2,
    userId: JSON.stringify({ session_id: "very-long-anthropic-session-" + "z".repeat(40) }),
    firstUserText: "This session is being continued from a previous conversation. Summary: ready.",
  })
  const snapshot = JSON.stringify(compactBody)
  const fastCtx = makeCtx({
    protocol: "anthropic",
    options: {
      enabled: true,
      sessionKey: { rotateAnthropicUserId: true, maxKeyLength: 48 },
    },
  })
  const fastOut = onRequest(compactBody, fastCtx)
  assert.ok(fastOut)
  assert.equal(JSON.stringify(compactBody), snapshot, "快路径绝不能原地修改入参或 metadata")
  assert.equal(fastCtx.state.sessionRollover.report.folded, false)
  assert.equal(fastCtx.state.sessionRollover.report.sessionKeyRotated, true)
  assert.ok(JSON.parse(fastOut.metadata.user_id).session_id.length <= 48)
})

test("Anthropic Messages：单轮 90 步工具调用与 user-messages 计数模式均严格维持交替合法性", () => {
  // 1a. 默认 model-turns 精准模式：90 个调用按 3 并发仅为 30 段模型输出（透传），90 段（270 调用）触发轮内折叠
  resetCompactionTracker()
  const body30Batches = makeAnthropicBody({ turns: 1, stepsPerTurn: 90, parallelWidth: 3 })
  assert.equal(
    onRequest(body30Batches, makeCtx({ protocol: "anthropic", options: { enabled: true } })),
    undefined,
    "model-turns 模式下 30 批并发调用不应提前触发折叠",
  )

  const body90Batches = makeAnthropicBody({ turns: 1, stepsPerTurn: 270, parallelWidth: 3 })
  const mtCtx = makeCtx({ protocol: "anthropic", options: { enabled: true } })
  const outModelTurns = onRequest(body90Batches, mtCtx)
  assert.ok(outModelTurns)
  const mtStats = assertAnthropicValid(outModelTurns)
  assert.ok(mtStats.modelTurns < 90, "单轮 90 段折叠后模型输出段数应 < 90，实际 " + mtStats.modelTurns)
  assert.equal(mtStats.modelTurns, mtCtx.state.sessionRollover.report.metrics.finalVisibleSteps)
  assert.ok(JSON.stringify(outModelTurns).includes("ANTH_TOOL_OUT_1"))
  assert.ok(JSON.stringify(outModelTurns).includes("ANTH_TOOL_OUT_270"))

  // 1b. tool-calls 模式：按单个 tool_use 计数，90 个调用直接触发轮内折叠
  resetCompactionTracker()
  const outSteps = onRequest(
    body30Batches,
    makeCtx({
      protocol: "anthropic",
      options: { enabled: true, watermarks: { stepCountMode: "tool-calls" } },
    }),
  )
  assert.ok(outSteps)
  const stepStats = assertAnthropicValid(outSteps)
  assert.ok(stepStats.toolUses < 90, "tool-calls 模式下单轮 90 步折叠后应 < 90，实际 " + stepStats.toolUses)
  assert.ok(JSON.stringify(outSteps).includes("ANTH_TOOL_OUT_1"))
  assert.ok(JSON.stringify(outSteps).includes("ANTH_TOOL_OUT_90"))

  // 2. user-messages 模式下，单轮内 22 组 tool_result user 消息也能被压到 18 条以下
  resetCompactionTracker()
  const bodyUserCount = makeAnthropicBody({ turns: 1, stepsPerTurn: 22, parallelWidth: 1 })
  const outUserCount = onRequest(
    bodyUserCount,
    makeCtx({
      protocol: "anthropic-messages",
      options: {
        enabled: true,
        anthropic: { turnCountMode: "user-messages" },
      },
    }),
  )
  assert.ok(outUserCount)
  const userStats = assertAnthropicValid(outUserCount)
  assert.ok(
    userStats.userMessages < 18,
    "user-messages 模式下总 user 消息数应 < 18，实际 " + userStats.userMessages,
  )
})

test("Anthropic Messages：旧版下划线格式 metadata.user_id 同样支持 session_id 轮换", () => {
  resetCompactionTracker()
  const oldUserId = "user_abc123_account_def456_session_orig789"
  const body = makeAnthropicBody({ turns: 18, userId: oldUserId })
  const out = onRequest(
    body,
    makeCtx({
      protocol: "anthropic",
      options: { enabled: true, sessionKey: { rotateAnthropicUserId: true } },
    }),
  )
  assert.ok(out)
  assert.ok(out.metadata.user_id.startsWith("user_abc123_account_def456_session_orig789:sr-"))
})

test("OpenAI Chat Completions：多轮折叠、并行 tool_calls、旧版 function_call 与多模态兼容", () => {
  resetCompactionTracker()
  const body = makeChatBody({
    turns: 20,
    stepsPerTurn: 3,
    parallelWidth: 2,
    withLegacyFunction: true,
    withImageAtTurn: 2,
    cacheKey: "chat-key-1",
  })

  const ctx = makeCtx({
    protocol: "chat",
    model: "new-provider-10/gpt-4.1",
    options: { enabled: true },
  })
  const out = onRequest(body, ctx)
  assert.ok(out)
  assert.equal(out.messages[0].role, "system", "前置 system 消息必须保持在首位")
  const stats = assertChatValid(out)
  assert.ok(stats.userMessages < 18)
  assert.notEqual(out.prompt_cache_key, "chat-key-1")

  const serialized = JSON.stringify(out)
  assert.ok(serialized.includes("CHAT_USER_TURN_1"))
  assert.ok(serialized.includes("CHAT_USER_TURN_20"))
  assert.ok(serialized.includes("CHAT_LEGACY_OUT_1"))
  assert.ok(serialized.includes("https://example.com/screen.png"))

  // 验证多模态附件保留在归档消息的 content 数组中
  const archiveUser = out.messages[1]
  assert.equal(archiveUser.role, "user")
  assert.ok(Array.isArray(archiveUser.content))
  assert.ok(archiveUser.content.some((part) => part.type === "image_url"))
})

test("OpenAI Chat Completions：纯文本单轮 90 步折叠保持字符串 content 最大兼容性（双口径验证）", () => {
  resetCompactionTracker()
  // 默认 model-turns 模式：90 个调用按 2 并发仅 45 段模型输出（透传），90 段（180 调用）触发折叠
  const body45Batches = makeChatBody({ turns: 1, stepsPerTurn: 90, parallelWidth: 2 })
  assert.equal(
    onRequest(body45Batches, makeCtx({ protocol: "openai-compatible", options: { enabled: true } })),
    undefined,
  )

  const body90Batches = makeChatBody({ turns: 1, stepsPerTurn: 180, parallelWidth: 2 })
  const mtCtx = makeCtx({ protocol: "openai-compatible", options: { enabled: true } })
  const outMt = onRequest(body90Batches, mtCtx)
  assert.ok(outMt)
  const mtStats = assertChatValid(outMt)
  assert.equal(mtStats.userMessages, 1)
  assert.ok(mtStats.modelTurns < 90)
  assert.equal(mtStats.modelTurns, mtCtx.state.sessionRollover.report.metrics.finalVisibleSteps)
  const userMsg = outMt.messages.find((m) => m.role === "user")
  assert.equal(typeof userMsg.content, "string", "无图片附件的 Chat 单轮归档保持 string 形态")

  // tool-calls 模式下 90 个并发工具调用直接触发折叠
  const outTc = onRequest(
    body45Batches,
    makeCtx({
      protocol: "openai-compatible",
      options: { enabled: true, watermarks: { stepCountMode: "tool-calls" } },
    }),
  )
  assert.ok(outTc)
  const tcStats = assertChatValid(outTc)
  assert.equal(tcStats.userMessages, 1)
  assert.ok(tcStats.toolCalls < 90)
})
