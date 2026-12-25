import test from "node:test"
import assert from "node:assert/strict"
import {
  events,
  onEvent,
  onProvider,
  onRequest,
  onResponse,
} from "../session-rollover.middleware.js"
import { DEFAULT_CONFIG, validateOptions } from "../lib/config.js"
import { resetClientCompactCooldown } from "../lib/client-compact.js"
import { parseDiagnosticLine } from "../server/diagnostics.js"

function buildAnthropicConversation(turnCount) {
  const messages = []
  for (let i = 1; i <= turnCount; i++) {
    messages.push({ role: "user", content: [{ type: "text", text: "User turn " + i }] })
    if (i < turnCount) {
      messages.push({ role: "assistant", content: [{ type: "text", text: "Assistant reply " + i }] })
    }
  }
  return { model: "claude-sonnet-4-6", max_tokens: 4096, messages }
}

function buildChatConversation(turnCount) {
  const messages = [{ role: "system", content: "You are helpful." }]
  for (let i = 1; i <= turnCount; i++) {
    messages.push({ role: "user", content: "User turn " + i })
    if (i < turnCount) {
      messages.push({ role: "assistant", content: "Assistant reply " + i })
    }
  }
  return { model: "gpt-6.3-astra", messages }
}

function buildSerialResponsesSteps(stepCount, promptCacheKey = "sess-cc-001") {
  const input = [
    { type: "message", role: "developer", content: [{ type: "input_text", text: "System instructions." }] },
    { type: "message", role: "user", content: [{ type: "input_text", text: "Start long task" }] },
  ]
  for (let i = 1; i <= stepCount; i++) {
    const cid = "call_" + i
    input.push(
      { type: "function_call", call_id: cid, name: "run_cmd", arguments: JSON.stringify({ step: i }) },
      { type: "function_call_output", call_id: cid, output: "ok_" + i },
    )
  }
  return {
    model: "free/gpt-6.3-astra",
    prompt_cache_key: promptCacheKey,
    input,
  }
}

test("client-compact 默认配置、事件白名单与参数校验", () => {
  assert.equal(DEFAULT_CONFIG.mode, "fold")
  assert.equal(DEFAULT_CONFIG.clientCompact.targetTokens, 990000)
  assert.equal(DEFAULT_CONFIG.clientCompact.triggerInputTokens, 0)
  assert.equal(DEFAULT_CONFIG.clientCompact.retryEverySteps, 4)
  assert.equal(DEFAULT_CONFIG.clientCompact.rewriteTurnLimitError, true)
  assert.deepEqual(events, ["response.completed", "response.failed", "message_start", "message_delta", ""])

  assert.equal(validateOptions({ enabled: true, mode: "client-compact" }), null)
  assert.equal(
    validateOptions({
      enabled: false,
      providers: {
        free: {
          enabled: true,
          mode: "client-compact",
          clientCompact: {
            targetTokens: 990000,
            retryEverySteps: 4,
            rewriteTurnLimitError: true,
            modelTargetTokens: { "claude": 195000, "gpt-6": 265000 },
          },
        },
      },
    }),
    null,
  )

  assert.match(validateOptions({ mode: "unknown" }), /mode 无效/)
  assert.match(validateOptions({ clientCompact: { targetTokens: 500 } }), /targetTokens/)
  assert.equal(validateOptions({ clientCompact: { triggerInputTokens: 0 } }), null)
  assert.equal(validateOptions({ clientCompact: { triggerInputTokens: 20000 } }), null)
  assert.match(validateOptions({ clientCompact: { triggerInputTokens: 20 } }), /triggerInputTokens/)
  assert.match(validateOptions({ clientCompact: { retryEverySteps: 0 } }), /retryEverySteps/)
  assert.match(validateOptions({ clientCompact: { modelTargetTokens: { "": 200000 } } }), /不能为空/)
  assert.match(validateOptions({ clientCompact: { modelTargetTokens: { claude: 100 } } }), /1000 到 10000000/)
})

test("Codex Responses：client-compact 零篡改请求体、默认 990000 抬高、无状态冷却与压缩后自动重置", () => {
  const options = {
    enabled: false,
    providers: {
      free: {
        enabled: true,
        mode: "client-compact",
        watermarks: {
          stepCountMode: "model-turns",
          maxTurns: 100,
          triggerTurns: 80,
          chunkTurns: 60,
          maxSteps: 100,
          triggerSteps: 76,
          chunkSteps: 60,
        },
      },
    },
  }

  // 1. 75 步未达水位：请求体原样透传，响应 usage 不抬高
  {
    const body = buildSerialResponsesSteps(75)
    const snapshot = JSON.stringify(body)
    const ctx = {
      protocol: "responses",
      agent: "codex",
      model: "group/gemini-4-neon",
      path: "/v1/responses",
      options,
      state: {},
      provider: { id: "free", model: "gpt-6.3-astra" },
    }
    assert.equal(onRequest(body, ctx), undefined)
    assert.equal(onProvider(body, ctx), undefined)
    assert.equal(JSON.stringify(body), snapshot)

    const ev = {
      type: "response.completed",
      response: { id: "r75", status: "completed", usage: { input_tokens: 45000, output_tokens: 300, total_tokens: 45300 } },
    }
    assert.equal(onEvent(ev, ctx), undefined)
  }

  // 2. 76 步首次达水位：请求体零改写，response.completed 抬高到默认 990000
  {
    const body = buildSerialResponsesSteps(76)
    const snapshot = JSON.stringify(body)
    const ctx = {
      protocol: "responses",
      agent: "codex",
      model: "group/gemini-4-neon",
      path: "/v1/responses",
      options,
      state: {},
      provider: { id: "free", model: "gpt-6.3-astra" },
    }
    assert.equal(onProvider(body, ctx), undefined)
    assert.equal(JSON.stringify(body), snapshot)

    const ev = {
      type: "response.completed",
      response: {
        id: "r76",
        status: "completed",
        usage: {
          input_tokens: 48000,
          input_tokens_details: { cached_tokens: 40000 },
          output_tokens: 500,
          total_tokens: 48500,
        },
      },
    }
    const nextEv = onEvent(ev, ctx)
    assert.ok(nextEv)
    assert.equal(nextEv.response.usage.input_tokens, 990000)
    assert.equal(nextEv.response.usage.output_tokens, 500)
    assert.equal(nextEv.response.usage.total_tokens, 990500)
    assert.equal(nextEv.response.usage.input_tokens_details.cached_tokens, 40000)
    // 原始事件对象未被原地污染
    assert.equal(ev.response.usage.input_tokens, 48000)
  }

  // 3. 无状态冷却：77/78/79 步不刷屏，80 步温和补触发一次
  for (const step of [77, 78, 79]) {
    const body = buildSerialResponsesSteps(step)
    const ctx = {
      protocol: "responses",
      agent: "codex",
      model: "group/gemini-4-neon",
      path: "/v1/responses",
      options,
      state: {},
      provider: { id: "free", model: "gpt-6.3-astra" },
    }
    assert.equal(onProvider(body, ctx), undefined)
    const ev = {
      type: "response.completed",
      response: { id: "r" + step, usage: { input_tokens: 50000, output_tokens: 200, total_tokens: 50200 } },
    }
    assert.equal(onEvent(ev, ctx), undefined, "第 " + step + " 步应处于冷却期不重复抬高")
  }
  {
    const body = buildSerialResponsesSteps(80)
    const ctx = {
      protocol: "responses",
      agent: "codex",
      model: "group/gemini-4-neon",
      path: "/v1/responses",
      options,
      state: {},
      provider: { id: "free", model: "gpt-6.3-astra" },
    }
    onProvider(body, ctx)
    const nextEv = onEvent(
      { type: "response.completed", response: { id: "r80", usage: { input_tokens: 52000, output_tokens: 200, total_tokens: 52200 } } },
      ctx,
    )
    assert.ok(nextEv)
    assert.equal(nextEv.response.usage.input_tokens, 990000)
  }

  // 4. 客户端压缩请求本身（Codex 本地摘要提示词 / compaction_trigger / /compact）绝不抬高 usage
  {
    const compactBody = buildSerialResponsesSteps(76)
    compactBody.input.push({
      type: "message",
      role: "user",
      content: [{ type: "input_text", text: "You are performing a CONTEXT CHECKPOINT COMPACTION. Create a handoff summary for another LLM." }],
    })
    const ctx = {
      protocol: "responses",
      agent: "codex",
      model: "group/gemini-4-neon",
      path: "/v1/responses",
      options,
      state: {},
      provider: { id: "free", model: "gpt-6.3-astra" },
    }
    onProvider(compactBody, ctx)
    assert.equal(
      onEvent(
        { type: "response.completed", response: { id: "rc", usage: { input_tokens: 50000, output_tokens: 1000, total_tokens: 51000 } } },
        ctx,
      ),
      undefined,
    )
  }

  // 5. 压缩完成后客户端历史缩回 1~2 轮，自然重置不抬高
  {
    const afterCompact = {
      model: "free/gpt-6.3-astra",
      prompt_cache_key: "sess-cc-001",
      input: [
        {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "Another language model started to solve this problem and produced a summary...\nProgress: done." }],
        },
        { type: "message", role: "user", content: [{ type: "input_text", text: "Continue next step" }] },
      ],
    }
    const ctx = {
      protocol: "responses",
      agent: "codex",
      model: "group/gemini-4-neon",
      path: "/v1/responses",
      options,
      state: {},
      provider: { id: "free", model: "gpt-6.3-astra" },
    }
    onProvider(afterCompact, ctx)
    assert.equal(
      onEvent(
        { type: "response.completed", response: { id: "r_after", usage: { input_tokens: 3000, output_tokens: 200, total_tokens: 3200 } } },
        ctx,
      ),
      undefined,
    )
  }
})

test("Codex Responses：response.failed 轮次上限错误映射为 context_length_exceeded 与非流式 onResponse 抬高", () => {
  const options = {
    enabled: true,
    mode: "client-compact",
    watermarks: { maxTurns: 100, triggerTurns: 80, chunkTurns: 60, maxSteps: 100, triggerSteps: 76, chunkSteps: 60 },
  }

  // 流内遭遇 100 轮上限报错 -> 映射 code = context_length_exceeded
  const body = buildSerialResponsesSteps(76)
  const ctx = { protocol: "responses", agent: "codex", model: "free/m", path: "/v1/responses", options, state: {} }
  onRequest(body, ctx)

  const failed = {
    type: "response.failed",
    response: {
      id: "rf",
      status: "failed",
      error: {
        code: "server_error",
        message: "free: 当前会话已达 100 轮上限，请新开会话继续（前面已完成对话不受影响）",
      },
    },
  }
  const rewritten = onEvent(failed, ctx)
  assert.ok(rewritten)
  assert.equal(rewritten.response.error.code, "context_length_exceeded")

  // 非流式 onResponse 同样抬高 usage
  const wholeResp = {
    id: "r_whole",
    object: "response",
    usage: { input_tokens: 12000, output_tokens: 400, total_tokens: 12400 },
  }
  const nextWhole = onResponse(wholeResp, ctx)
  assert.ok(nextWhole)
  assert.equal(nextWhole.usage.input_tokens, 990000)
  assert.equal(nextWhole.usage.total_tokens, 990400)
})

test("Anthropic（Claude Code）与 Chat Completions（Pi）三协议 usage 抬高与模型前缀覆盖", () => {
  const options = {
    enabled: true,
    mode: "client-compact",
    watermarks: { maxTurns: 20, triggerTurns: 18, chunkTurns: 15, maxSteps: 100, triggerSteps: 90, chunkSteps: 75 },
    clientCompact: {
      targetTokens: 990000,
      modelTargetTokens: {
        "claude-sonnet": 195000,
      },
    },
  }

  // 1. Anthropic Claude Code：message_start 考虑 cache_read + cache_creation，且 message_delta 不降回
  {
    const body = buildAnthropicConversation(18)
    body.model = "free/claude-sonnet-4-6"
    const ctx = { protocol: "anthropic", agent: "claude", model: body.model, path: "/v1/messages", options, state: {} }
    assert.equal(onRequest(body, ctx), undefined)

    const startEv = {
      type: "message_start",
      message: {
        id: "msg_1",
        usage: { input_tokens: 1000, cache_read_input_tokens: 40000, cache_creation_input_tokens: 5000, output_tokens: 1 },
      },
    }
    const nextStart = onEvent(startEv, ctx)
    assert.ok(nextStart)
    // 150000 + 40000 + 5000 = 195000（命中 claude-sonnet 前缀覆盖）
    assert.equal(nextStart.message.usage.input_tokens, 150000)

    const deltaEv = {
      type: "message_delta",
      delta: { stop_reason: "end_turn" },
      usage: { input_tokens: 1000, output_tokens: 250 },
    }
    const nextDelta = onEvent(deltaEv, ctx)
    assert.ok(nextDelta)
    assert.equal(nextDelta.usage.input_tokens, 150000)
  }

  // 2. Chat Completions（Pi）：使用默认 990000，仅改含 usage 的终态 chunk
  {
    const body = buildChatConversation(18)
    body.model = "free/gemini-4-neon"
    const ctx = { protocol: "chat", agent: "pi", model: body.model, path: "/v1/chat/completions", options, state: {} }
    assert.equal(onRequest(body, ctx), undefined)

    // 普通文本 delta chunk（无 usage）直接放行
    assert.equal(onEvent({ id: "c1", choices: [{ delta: { content: "hi" } }] }, ctx), undefined)

    // 终态 usage chunk 抬高 prompt_tokens 到 990000
    const usageChunk = {
      id: "c1",
      choices: [],
      usage: { prompt_tokens: 30000, completion_tokens: 600, total_tokens: 30600 },
    }
    const nextChunk = onEvent(usageChunk, ctx)
    assert.ok(nextChunk)
    assert.equal(nextChunk.usage.prompt_tokens, 990000)
    assert.equal(nextChunk.usage.total_tokens, 990600)
  }
})

test("路由组 Failover 隔离：Try 1 命中 client-compact 渠道后回退到未配置渠道，绝不误抬 Try 2 usage", () => {
  const options = {
    enabled: false,
    providers: {
      free: {
        enabled: true,
        mode: "client-compact",
        watermarks: { maxTurns: 100, triggerTurns: 80, chunkTurns: 60, maxSteps: 100, triggerSteps: 76, chunkSteps: 60 },
      },
    },
  }

  const body = buildSerialResponsesSteps(76)
  const sharedState = {}

  // Try 1: 命中受限渠道 free，写入 clientCompact 指令
  const ctxTry1 = {
    protocol: "responses",
    agent: "codex",
    model: "group/gemini-4-neon",
    path: "/v1/responses",
    options,
    state: sharedState,
    provider: { id: "free", model: "gpt-6.3-astra" },
  }
  assert.equal(onProvider(body, ctxTry1), undefined)
  assert.equal(sharedState.sessionRollover.clientCompact.shouldInflate, true)

  // Try 2: Failover 到未配置渠道 paid，必须清空上一次 try 的 clientCompact 指令
  const ctxTry2 = {
    protocol: "responses",
    agent: "codex",
    model: "group/gemini-4-neon",
    path: "/v1/responses",
    options,
    state: sharedState,
    provider: { id: "paid-backup", model: "gpt-6.3-astra" },
  }
  assert.equal(onProvider(body, ctxTry2), undefined)
  assert.equal(sharedState.sessionRollover.clientCompact, null)

  const ev = {
    type: "response.completed",
    response: { id: "r_paid", usage: { input_tokens: 45000, output_tokens: 300, total_tokens: 45300 } },
  }
  assert.equal(onEvent(ev, ctxTry2), undefined)
})

test("诊断日志解析器兼容 client-compact 新字段且不泄漏敏感信息", () => {
  const line =
    '2026/12/25 16:30:00 middleware session-rollover [info]: [session-rollover] {"phase":"provider","mode":"client-compact","protocol":"responses","provider":"free","modified":false,"folded":false,"clientCompactTriggered":true,"clientCompactReason":"steps-watermark","clientCompactTargetTokens":990000,"promptCacheKey":"secret-should-drop","metrics":{"rawTurns":1,"rawSteps":76,"rawVisibleTurns":1,"finalVisibleTurns":1,"finalVisibleSteps":76}}'
  const parsed = parseDiagnosticLine(line)
  assert.ok(parsed)
  assert.equal(parsed.report.mode, "client-compact")
  assert.equal(parsed.report.clientCompactTriggered, true)
  assert.equal(parsed.report.clientCompactReason, "steps-watermark")
  assert.equal(parsed.report.clientCompactTargetTokens, 990000)
  assert.equal(parsed.report.promptCacheKey, undefined)
})

test("按上下文大小（triggerInputTokens=20000）提前触发：三协议精准判定、冷却与压缩后防循环", () => {
  resetClientCompactCooldown()
  const options = {
    enabled: false,
    providers: {
      free: {
        enabled: true,
        mode: "client-compact",
        watermarks: { maxTurns: 100, triggerTurns: 80, chunkTurns: 60, maxSteps: 100, triggerSteps: 76, chunkSteps: 60 },
        clientCompact: {
          targetTokens: 990000,
          triggerInputTokens: 20000,
          retryEverySteps: 4,
        },
      },
    },
  }

  // 1. Responses 第 3 步（远低于 76 步水位），输入 19999 -> 不触发；输入 20000 -> 立即触发抬高到 990000
  {
    const body = buildSerialResponsesSteps(3, "sess-tok-1")
    const ctx = {
      protocol: "responses",
      agent: "codex",
      model: "group/gemini-4-neon",
      path: "/v1/responses",
      options,
      state: {},
      provider: { id: "free", model: "gpt-6.3-astra" },
    }
    assert.equal(onProvider(body, ctx), undefined)
    assert.equal(
      onEvent(
        { type: "response.completed", response: { id: "r_low", usage: { input_tokens: 19999, output_tokens: 100, total_tokens: 20099 } } },
        ctx,
      ),
      undefined,
    )

    const nextEv = onEvent(
      { type: "response.completed", response: { id: "r_hit", usage: { input_tokens: 20500, output_tokens: 200, total_tokens: 20700 } } },
      ctx,
    )
    assert.ok(nextEv)
    assert.equal(nextEv.response.usage.input_tokens, 990000)
    assert.equal(nextEv.response.usage.total_tokens, 990200)
  }

  // 2. 若客户端未压缩继续跑第 4/5/6 步，冷却期内不刷屏；第 7 步（7 - 3 = 4）补触发一次
  for (const step of [4, 5, 6]) {
    const body = buildSerialResponsesSteps(step, "sess-tok-1")
    const ctx = {
      protocol: "responses",
      agent: "codex",
      model: "group/gemini-4-neon",
      path: "/v1/responses",
      options,
      state: {},
      provider: { id: "free", model: "gpt-6.3-astra" },
    }
    onProvider(body, ctx)
    assert.equal(
      onEvent(
        { type: "response.completed", response: { id: "r_cool_" + step, usage: { input_tokens: 25000, output_tokens: 100, total_tokens: 25100 } } },
        ctx,
      ),
      undefined,
      "第 " + step + " 步应处于 token 冷却期",
    )
  }
  {
    const body = buildSerialResponsesSteps(7, "sess-tok-1")
    const ctx = {
      protocol: "responses",
      agent: "codex",
      model: "group/gemini-4-neon",
      path: "/v1/responses",
      options,
      state: {},
      provider: { id: "free", model: "gpt-6.3-astra" },
    }
    onProvider(body, ctx)
    const retryEv = onEvent(
      { type: "response.completed", response: { id: "r_retry", usage: { input_tokens: 26000, output_tokens: 100, total_tokens: 26100 } } },
      ctx,
    )
    assert.ok(retryEv)
    assert.equal(retryEv.response.usage.input_tokens, 990000)
  }

  // 3. 刚压缩完的首轮即使基础提示词+摘要仍 >= 20000，justCompacted 无状态保护防止死循环
  {
    const postCompact = {
      model: "free/gpt-6.3-astra",
      prompt_cache_key: "sess-tok-fresh",
      input: [
        {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "Another language model started to solve this problem and produced a summary...\nDone." }],
        },
      ],
    }
    const ctx = {
      protocol: "responses",
      agent: "codex",
      model: "group/gemini-4-neon",
      path: "/v1/responses",
      options,
      state: {},
      provider: { id: "free", model: "gpt-6.3-astra" },
    }
    onProvider(postCompact, ctx)
    assert.equal(
      onEvent(
        { type: "response.completed", response: { id: "r_post", usage: { input_tokens: 22000, output_tokens: 100, total_tokens: 22100 } } },
        ctx,
      ),
      undefined,
    )
  }

  // 4. Anthropic（Claude Code）：input + cache_read + cache_creation = 21000 >= 20000，第 2 轮即触发
  {
    const body = buildAnthropicConversation(2)
    const ctx = {
      protocol: "anthropic",
      agent: "claude",
      model: "claude-sonnet-4-6",
      path: "/v1/messages",
      options: {
        enabled: true,
        mode: "client-compact",
        clientCompact: { targetTokens: 990000, triggerInputTokens: 20000, retryEverySteps: 4 },
      },
      state: {},
    }
    assert.equal(onRequest(body, ctx), undefined)
    const nextStart = onEvent(
      {
        type: "message_start",
        message: {
          id: "m_tok",
          usage: { input_tokens: 1000, cache_read_input_tokens: 18000, cache_creation_input_tokens: 2000, output_tokens: 1 },
        },
      },
      ctx,
    )
    assert.ok(nextStart)
    assert.equal(nextStart.message.usage.input_tokens, 970000)
  }

  // 5. Chat Completions（Pi）非流式 onResponse：prompt_tokens = 20500 >= 20000，第 2 轮即触发
  {
    const body = buildChatConversation(2)
    const ctx = {
      protocol: "chat",
      agent: "pi",
      model: "gpt-6.3-astra",
      path: "/v1/chat/completions",
      options: {
        enabled: true,
        mode: "client-compact",
        clientCompact: { targetTokens: 990000, triggerInputTokens: 20000, retryEverySteps: 4 },
      },
      state: {},
    }
    assert.equal(onRequest(body, ctx), undefined)
    const nextResp = onResponse(
      { id: "chat_tok", usage: { prompt_tokens: 20500, completion_tokens: 300, total_tokens: 20800 } },
      ctx,
    )
    assert.ok(nextResp)
    assert.equal(nextResp.usage.prompt_tokens, 990000)
    assert.equal(nextResp.usage.total_tokens, 990300)
  }
})
