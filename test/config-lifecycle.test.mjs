import test from "node:test"
import assert from "node:assert/strict"
import { onProvider, onRequest, onResponse } from "../session-rollover.middleware.js"
import { validateOptions } from "../lib/config.js"
import { resetCompactionTracker } from "../lib/compaction.js"
import { countResponsesStats, makeCtx, makeResponsesBody } from "./helpers.mjs"

test("水位配置校验：合法配置通过，越界或不满足几何约束的配置被拒绝", () => {
  assert.equal(validateOptions({ enabled: true }), null)
  assert.equal(
    validateOptions({
      enabled: false,
      providers: {
        "new-provider-10": {
          enabled: true,
          watermarks: { maxTurns: 20, triggerTurns: 18, chunkTurns: 15, keepRecentTurns: 3 },
        },
      },
    }),
    null,
  )

  assert.equal(validateOptions({ watermarks: { stepCountMode: "model-turns" } }), null)
  assert.equal(validateOptions({ watermarks: { stepCountMode: "tool-calls" } }), null)
  assert.ok(validateOptions({ watermarks: { stepCountMode: "invalid-step-mode" } }))
  assert.ok(validateOptions({ watermarks: { maxTurns: 1001 } }), "服务端必须拒绝超过页面上限的轮数")
  assert.ok(validateOptions({ watermarks: { maxSteps: 10001 } }), "服务端必须拒绝超过页面上限的步数")
  assert.equal(validateOptions({ watermarks: { maxTurns: 1000 } }), null)
  assert.equal(validateOptions({ watermarks: { maxSteps: 10000 } }), null)
  assert.ok(validateOptions({ watermarks: { maxTurns: 15, triggerTurns: 18 } }))
  assert.ok(validateOptions({ watermarks: { triggerTurns: 18, chunkTurns: 16, keepRecentTurns: 3 } }))
  assert.ok(validateOptions({ watermarks: { triggerSteps: 90, chunkSteps: 80, keepRecentSteps: 12 } }))
  assert.ok(validateOptions({ sessionKey: { rotate: "invalid-mode" } }))
  for (const media of ["omit-inline", "omit", "keep"]) {
    assert.equal(validateOptions({ archive: { media } }), null)
    assert.equal(validateOptions({ providers: { p1: { enabled: true, archive: { media } } } }), null)
  }
  assert.ok(validateOptions({ archive: { media: "invalid" } }))
  assert.ok(validateOptions({ providers: { p1: { enabled: true, archive: { media: "invalid" } } } }))
  for (const promptPreset of ["zh-default", "zh-concise", "en-default", "en-concise", "bilingual"]) {
    assert.equal(validateOptions({ archive: { promptPreset } }), null)
    assert.equal(validateOptions({ providers: { p1: { enabled: true, archive: { promptPreset } } } }), null)
  }
  assert.equal(
    validateOptions({
      archive: {
        promptPreset: "en-default",
        prompts: {
          wholeTurnNote: "[Custom archive note]",
          intraTurnNote: "[Custom tool steps note]",
          ackTemplate: "[Ack #{chunk} {startTurn}-{endTurn} ({steps} {stepUnit})]",
        },
      },
    }),
    null,
  )
  assert.ok(validateOptions({ archive: { promptPreset: "unknown-preset" } }))
  assert.ok(validateOptions({ archive: { prompts: "not-an-object" } }))
  assert.ok(validateOptions({ archive: { prompts: { wholeTurnNote: 123 } } }))
  assert.ok(validateOptions({ archive: { prompts: { ackTemplate: "x".repeat(4001) } } }))
  assert.ok(validateOptions({ archive: { prompts: { wholeTurnNote: "bad </archived_history> tag" } } }))
  assert.ok(validateOptions({ archive: { prompts: { intraTurnNote: "bad <archived_tool_steps> tag" } } }))
  assert.ok(validateOptions({ providers: { p1: { enabled: true, archive: { promptPreset: "invalid" } } } }))
  assert.ok(validateOptions({ providers: { p1: "invalid-not-object" } }), "非对象渠道覆盖应被拒绝")
  assert.ok(validateOptions({ protocols: [] }), "空协议数组应被拒绝")
  assert.ok(validateOptions({ enabled: "true" }), "非布尔 enabled 应被拒绝")
  assert.ok(validateOptions({ agents: [123] }), "非字符串 agents 元素应被拒绝")
  assert.ok(validateOptions({ compaction: { summaryPatterns: [123] } }), "非字符串 summaryPatterns 元素应被拒绝")

  const ctx = makeCtx({ options: { watermarks: { triggerTurns: 25, maxTurns: 20 } } })
  const res = onRequest(makeResponsesBody({ turns: 18 }), ctx)
  assert.equal(res, undefined)
  assert.equal(ctx.rejected.length, 1)
  assert.equal(ctx.rejected[0].status, 400)
})

test("路由组与 Fallback 隔离：onProvider 仅折叠受限渠道，未受限渠道原样透传且绝不污染原对象", () => {
  resetCompactionTracker()
  const options = {
    enabled: false,
    providers: {
      "new-provider-10": {
        enabled: true,
        watermarks: { maxTurns: 20, triggerTurns: 18, chunkTurns: 15, keepRecentTurns: 3 },
      },
      "magpie:strict-10-turn": {
        enabled: true,
        watermarks: { maxTurns: 10, triggerTurns: 8, chunkTurns: 5, keepRecentTurns: 2 },
      },
    },
    aliases: {
      "np10-alias": "new-provider-10",
    },
  }

  const body = makeResponsesBody({ turns: 18, stepsPerTurn: 1, cacheKey: "group-sess-1" })
  const originalJson = JSON.stringify(body)

  const reqCtx = makeCtx({ model: "group/gpt-6.1-sol", options })
  assert.equal(onRequest(body, reqCtx), undefined)
  assert.equal(JSON.stringify(body), originalJson)

  const tryLimitedCtx = makeCtx({
    model: "group/gpt-6.1-sol",
    options,
    state: reqCtx.state,
    provider: { id: "new-provider-10", model: "gpt-6.1-sol" },
  })
  const limitedOut = onProvider(body, tryLimitedCtx)
  assert.ok(limitedOut)
  assert.ok(countResponsesStats(limitedOut).userMessages < 18)
  assert.equal(JSON.stringify(body), originalJson, "onProvider 绝不能原地修改共享 body")

  const tryFallbackCtx = makeCtx({
    model: "group/gpt-6.1-sol",
    options,
    state: {},
    provider: { id: "official-openai", model: "gpt-6.1-sol" },
  })
  assert.equal(onProvider(body, tryFallbackCtx), undefined)

  const aliasOut = onProvider(
    body,
    makeCtx({ options, provider: { id: "np10-alias", model: "gpt-6.1-sol" } }),
  )
  assert.ok(aliasOut)

  const body9 = makeResponsesBody({ turns: 9, cacheKey: "strict-sess" })
  const strictOut = onProvider(
    body9,
    makeCtx({ options, provider: { id: "strict-10-turn", model: "gpt-6.1-sol" } }),
  )
  assert.ok(strictOut, "strict-10-turn 水位为 8 轮，第 9 轮应触发折叠")
  assert.ok(countResponsesStats(strictOut).userMessages < 8)
})

test("全局模式不重复执行：onRequest 已处理后 onProvider 直接跳过，且支持 agents/models 过滤与 onResponse 观测", () => {
  resetCompactionTracker()
  const options = {
    enabled: true,
    agents: ["codex"],
    models: ["gpt-6.1"],
  }
  const body = makeResponsesBody({ turns: 18 })
  const ctx = makeCtx({ agent: "codex", model: "new-provider-10/gpt-6.1-sol", options })

  const reqOut = onRequest(body, ctx)
  assert.ok(reqOut)
  assert.equal(ctx.state.sessionRollover.appliedAt, "request")
  assert.deepEqual(ctx.state.sessionRollover.report.limits, { maxTurns: 20, triggerTurns: 18, maxSteps: 100, triggerSteps: 90 })
  assert.equal(ctx.state.sessionRollover.report.turnCountMode, "logical")

  const provOut = onProvider(reqOut, { ...ctx, provider: { id: "new-provider-10", model: "gpt-6.1-sol" } })
  assert.equal(provOut, undefined)

  onResponse({ usage: { input_tokens: 1200, output_tokens: 300 } }, ctx)
  assert.equal(ctx.state.sessionRollover.lastUsage.input_tokens, 1200)

  const otherAgentCtx = makeCtx({ agent: "opencode", model: "new-provider-10/gpt-6.1-sol", options })
  assert.equal(onRequest(body, otherAgentCtx), undefined)

  const otherModelBody = { ...body, model: "new-provider-10/claude-sonnet" }
  const otherModelCtx = makeCtx({ agent: "codex", model: "new-provider-10/claude-sonnet", options })
  assert.equal(onRequest(otherModelBody, otherModelCtx), undefined)
})

test("会话键轮换模式（never / on-epoch）与超长基础键长度约束", () => {
  resetCompactionTracker()
  const longBaseKey = "very-long-session-key-" + "x".repeat(80)

  // never 模式：折叠正文但不改 prompt_cache_key
  const outNever = onRequest(
    makeResponsesBody({ turns: 18, cacheKey: longBaseKey }),
    makeCtx({ options: { enabled: true, sessionKey: { rotate: "never" } } }),
  )
  assert.ok(outNever)
  assert.equal(outNever.prompt_cache_key, longBaseKey)

  // on-epoch 模式：仅压缩未折叠时不改键；折叠时才改键，且总长严格 <= maxKeyLength(64)
  resetCompactionTracker()
  const postCompact = makeResponsesBody({
    turns: 2,
    cacheKey: longBaseKey,
    firstUserText: "This session is being continued from a previous conversation. Summary: done.",
  })
  assert.equal(
    onRequest(postCompact, makeCtx({ options: { enabled: true, sessionKey: { rotate: "on-epoch" } } })),
    undefined,
  )

  const foldedLongKey = onRequest(
    makeResponsesBody({ turns: 18, cacheKey: longBaseKey }),
    makeCtx({ options: { enabled: true, sessionKey: { rotate: "on-epoch", maxKeyLength: 64 } } }),
  )
  assert.ok(foldedLongKey)
  assert.notEqual(foldedLongKey.prompt_cache_key, longBaseKey)
  assert.ok(foldedLongKey.prompt_cache_key.length <= 64)
})

test("大归档字节软上限拆分（maxArchiveBytes）与二次重入幂等性保障", () => {
  resetCompactionTracker()
  const body = makeResponsesBody({ turns: 18, stepsPerTurn: 1 })
  // 人为放大第 1 轮文本，验证 maxArchiveBytes 能无损拆分文本片段且不丢内容
  const hugePayload = "HUGE_SEGMENT_".repeat(200)
  body.input[1].content[0].text += "\n" + hugePayload

  const out = onRequest(
    body,
    makeCtx({
      options: {
        enabled: true,
        watermarks: { maxArchiveBytes: 1500 },
      },
    }),
  )
  assert.ok(out)
  assert.ok(JSON.stringify(out).includes("HUGE_SEGMENT_"), "按字节拆分后内容必须保持无损")
  const firstArchiveUser = out.input[1]
  assert.ok(firstArchiveUser.content.length >= 2, "超过 maxArchiveBytes 时应拆分成多段 input_text")

  // 幂等重入：将已折叠的请求再次传入中间件时，因轮次已回落至水位内且不误触发压缩，应原样放行
  resetCompactionTracker()
  const secondCtx = makeCtx({ options: { enabled: true } })
  const reentered = onRequest(out, secondCtx)
  assert.equal(reentered, undefined, "已折叠至水位内的请求重入时不应被二次改写")
})

test("Fail-open 保障：遇到异常或畸形请求体时永不抛错阻断请求，且单渠道 log=true 能记录含渠道名的 fail-open 与响应缓存日志", () => {
  const ctx = makeCtx({ options: { enabled: true } })
  assert.equal(onRequest(null, ctx), undefined)
  assert.equal(onRequest({ input: "plain string input" }, ctx), undefined)
  assert.equal(onProvider({ input: [] }, { ...ctx, provider: { id: "p1" } }), undefined)

  // 验证全局 log=false、单渠道 log=true 时：onProvider fail-open 能记录含渠道 ID 的日志，且 onResponse 能记录关联 seq 的缓存用量
  const captured = []
  const origLog = console.log
  console.log = (...args) => captured.push(args.join(" "))
  try {
    const throwingBody = {
      model: "gpt-6.1-sol",
      get input() {
        throw new Error("boom-secret-detail")
      },
    }
    const failCtx = makeCtx({
      options: { enabled: false, log: false, providers: { xingchiapi: { enabled: true, log: true } } },
      provider: { id: "xingchiapi", model: "gpt-6.1-sol" },
    })
    assert.equal(onProvider(throwingBody, failCtx), undefined)
    assert.ok(
      captured.some((line) => line.includes("fail-open onProvider[xingchiapi]:")),
      "单渠道开启 log 时 fail-open 应记录并标注渠道 ID",
    )

    captured.length = 0
    const okCtx = makeCtx({
      options: { enabled: false, log: false, providers: { xingchiapi: { enabled: true, log: true } } },
      provider: { id: "xingchiapi", model: "gpt-6.1-sol" },
    })
    onProvider(makeResponsesBody({ turns: 3 }), okCtx)
    onResponse({ usage: { input_tokens: 2000, output_tokens: 100, input_tokens_details: { cached_tokens: 1500 } } }, okCtx)
    const respLine = captured.find((line) => line.includes('"phase":"response"'))
    assert.ok(respLine, "开启诊断日志时 onResponse 应输出归一化用量记录")
    assert.ok(respLine.includes('"cacheReadTokens":1500'))
    assert.ok(respLine.includes('"seq":' + okCtx.state.sessionRollover.logSeq))
  } finally {
    console.log = origLog
  }
})
