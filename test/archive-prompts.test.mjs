import test from "node:test"
import assert from "node:assert/strict"
import { onProvider, onRequest } from "../session-rollover.middleware.js"
import { ARCHIVE_PROMPT_PRESETS, resolveArchivePrompts } from "../lib/archive.js"
import { resetCompactionTracker, stripBootstrapBoilerplate } from "../lib/compaction.js"
import { makeAnthropicBody, makeChatBody, makeCtx, makeResponsesBody } from "./helpers.mjs"

test("五套内置预设均可生效，且外层归档标签与折叠输出不含 magpie 关键词", () => {
  const cases = [
    ["zh-default", "只读历史归档说明", "只读工具步骤归档说明", "段模型输出"],
    ["zh-concise", "只读历史：", "只读前置步骤：", "段模型输出"],
    ["en-default", "Read-only history archive:", "Read-only tool step archive:", "model turns"],
    ["en-concise", "Read-only history:", "Read-only prior steps:", "model turns"],
    ["bilingual", "只读历史归档 / Read-only history archive", "只读工具步骤 / Read-only tool steps", "model turns"],
  ]

  for (const [preset, wholeMarker, intraMarker, unitMarker] of cases) {
    resetCompactionTracker()
    const turnsBody = makeResponsesBody({ turns: 18, stepsPerTurn: 1, cacheKey: "preset-" + preset })
    const turnsCtx = makeCtx({ options: { enabled: true, archive: { promptPreset: preset } } })
    const turnsOut = onRequest(turnsBody, turnsCtx)
    assert.ok(turnsOut, "预设 " + preset + " 应触发整轮折叠")
    const turnsJson = JSON.stringify(turnsOut.input)
    assert.ok(turnsJson.includes("<archived_history "), "整轮归档应使用 <archived_history>")
    assert.ok(turnsJson.includes("</archived_history>"), "整轮归档应正确闭合")
    assert.ok(!/magpie/i.test(turnsJson), "预设 " + preset + " 整轮折叠输出不应包含 magpie 关键词")
    assert.ok(turnsJson.includes(wholeMarker), "预设 " + preset + " 应包含整轮提示词")
    assert.ok(turnsJson.includes(unitMarker), "预设 " + preset + " 应包含对应语言的步数单位")
    assert.equal(turnsCtx.state.sessionRollover.report.archivePromptPreset, preset)

    const stepsBody = makeResponsesBody({ turns: 1, stepsPerTurn: 95, cacheKey: "steps-" + preset })
    const stepsOut = onRequest(stepsBody, makeCtx({ options: { enabled: true, archive: { promptPreset: preset } } }))
    assert.ok(stepsOut, "预设 " + preset + " 应触发单轮步骤折叠")
    const stepsJson = JSON.stringify(stepsOut.input)
    assert.ok(stepsJson.includes("<archived_tool_steps "), "单轮步骤归档应使用 <archived_tool_steps>")
    assert.ok(stepsJson.includes("</archived_tool_steps>"), "单轮步骤归档应正确闭合")
    assert.ok(!/magpie/i.test(stepsJson), "预设 " + preset + " 步骤折叠输出不应包含 magpie 关键词")
    assert.ok(stepsJson.includes(intraMarker), "预设 " + preset + " 应包含单轮步骤提示词")
  }
})

test("自定义提示词、占位符替换与三协议（Responses / Anthropic / Chat）均生效", () => {
  resetCompactionTracker()
  const customArchive = {
    promptPreset: "en-default",
    prompts: {
      wholeTurnNote: "[CUSTOM_WHOLE_HEADER]",
      intraTurnNote: "[CUSTOM_INTRA_HEADER]",
      ackTemplate: "[ACK chunk={chunk} range={startTurn}..{endTurn} count={steps} {stepUnit}]",
    },
  }

  const respOut = onRequest(
    makeResponsesBody({ turns: 18, stepsPerTurn: 1 }),
    makeCtx({ protocol: "responses", options: { enabled: true, archive: customArchive } }),
  )
  const respJson = JSON.stringify(respOut.input)
  assert.ok(respJson.includes("[CUSTOM_WHOLE_HEADER]"))
  assert.ok(respJson.includes("[ACK chunk=1 range=1..15 count=30 model turns]"))
  assert.ok(!/magpie/i.test(respJson))

  const toolModeOut = onRequest(
    makeResponsesBody({ turns: 18, stepsPerTurn: 1 }),
    makeCtx({
      protocol: "responses",
      options: { enabled: true, watermarks: { stepCountMode: "tool-calls" }, archive: customArchive },
    }),
  )
  assert.ok(JSON.stringify(toolModeOut.input).includes("[ACK chunk=1 range=1..15 count=15 completed tool steps]"))

  const respStepOut = onRequest(
    makeResponsesBody({ turns: 1, stepsPerTurn: 95 }),
    makeCtx({ protocol: "responses", options: { enabled: true, archive: customArchive } }),
  )
  assert.ok(JSON.stringify(respStepOut.input).includes("[CUSTOM_INTRA_HEADER]"))

  const anthOut = onRequest(
    makeAnthropicBody({ turns: 18, stepsPerTurn: 1 }),
    makeCtx({ protocol: "anthropic", options: { enabled: true, archive: customArchive } }),
  )
  const anthJson = JSON.stringify(anthOut.messages)
  assert.ok(anthJson.includes("<archived_history "))
  assert.ok(anthJson.includes("[CUSTOM_WHOLE_HEADER]"))
  assert.ok(anthJson.includes("[ACK chunk=1 range=1..15 count=30 model turns]"))
  assert.ok(!/magpie/i.test(anthJson))

  const chatOut = onRequest(
    makeChatBody({ turns: 18, stepsPerTurn: 1 }),
    makeCtx({ protocol: "chat", options: { enabled: true, archive: customArchive } }),
  )
  const chatJson = JSON.stringify(chatOut.messages)
  assert.ok(chatJson.includes("<archived_history "))
  assert.ok(chatJson.includes("[CUSTOM_WHOLE_HEADER]"))
  assert.ok(chatJson.includes("[ACK chunk=1 range=1..15 count=30 model turns]"))
  assert.ok(!/magpie/i.test(chatJson))
})

test("按渠道覆盖折叠提示词预设：切换预设不继承全局自定义文案，未切换预设继承全局自定义", () => {
  resetCompactionTracker()
  const options = {
    enabled: false,
    archive: {
      promptPreset: "zh-default",
      prompts: {
        wholeTurnNote: "[全局自定义中文头]",
      },
    },
    providers: {
      "inherit-provider": {
        enabled: true,
      },
      "en-provider": {
        enabled: true,
        archive: {
          promptPreset: "en-default",
        },
      },
      "custom-en-provider": {
        enabled: true,
        archive: {
          promptPreset: "en-concise",
          prompts: {
            ackTemplate: "[CUSTOM_EN_ACK #{chunk}]",
          },
        },
      },
    },
  }

  const body = makeResponsesBody({ turns: 18, stepsPerTurn: 1, cacheKey: "prov-prompt-key" })
  const snapshot = JSON.stringify(body)

  const inheritOut = onProvider(body, makeCtx({ options, provider: { id: "inherit-provider", model: "gpt-6.1-sol" } }))
  assert.ok(JSON.stringify(inheritOut.input).includes("[全局自定义中文头]"))

  const enOut = onProvider(body, makeCtx({ options, provider: { id: "en-provider", model: "gpt-6.1-sol" } }))
  const enJson = JSON.stringify(enOut.input)
  assert.ok(enJson.includes(ARCHIVE_PROMPT_PRESETS["en-default"].wholeTurnNote))
  assert.ok(!enJson.includes("[全局自定义中文头]"), "渠道切换预设后不应串入全局中文自定义文案")

  const customEnOut = onProvider(
    body,
    makeCtx({ options, provider: { id: "custom-en-provider", model: "gpt-6.1-sol" } }),
  )
  const customEnJson = JSON.stringify(customEnOut.input)
  assert.ok(customEnJson.includes(ARCHIVE_PROMPT_PRESETS["en-concise"].wholeTurnNote))
  assert.ok(customEnJson.includes("[CUSTOM_EN_ACK #1]"))
  assert.equal(JSON.stringify(body), snapshot, "原始请求体不得被原地修改")
})

test("压缩剥离同时兼容新外层标签与旧版 magpie_archived 标签，留空提示词回退所选预设", () => {
  const stripped = stripBootstrapBoilerplate(
    '<archived_history chunk="1">old</archived_history>' +
      '<archived_tool_steps turn="2">step</archived_tool_steps>' +
      '<magpie_archived_history chunk="1">legacy</magpie_archived_history>' +
      '<magpie_archived_tool_steps turn="1">legacy-step</magpie_archived_tool_steps>' +
      "真正的首轮用户提问",
  )
  assert.equal(stripped, "真正的首轮用户提问")

  const resolved = resolveArchivePrompts({
    promptPreset: "zh-concise",
    prompts: { wholeTurnNote: "   ", intraTurnNote: "", ackTemplate: "" },
  })
  assert.equal(resolved.wholeTurnNote, ARCHIVE_PROMPT_PRESETS["zh-concise"].wholeTurnNote)
  assert.equal(resolved.intraTurnNote, ARCHIVE_PROMPT_PRESETS["zh-concise"].intraTurnNote)
  assert.equal(resolved.ackTemplate, ARCHIVE_PROMPT_PRESETS["zh-concise"].ackTemplate)
})
