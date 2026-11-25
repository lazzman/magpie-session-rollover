// 测试辅助工具：构造真实的 Codex Responses / Anthropic / Chat 多轮多步请求体并校验协议合法性

import assert from "node:assert/strict"

export function makeCtx(overrides = {}) {
  const rejected = []
  return {
    protocol: "responses",
    agent: "codex",
    model: "new-provider-10/gpt-6.1-sol",
    path: "/v1/responses",
    options: { enabled: true },
    state: {},
    rejected,
    reject(status, message) {
      rejected.push({ status, message })
    },
    ...overrides,
  }
}

export function makeResponsesBody({
  turns = 1,
  stepsPerTurn = 0,
  parallelWidth = 1,
  cacheKey = "11111111-2222-3333-4444-555555555555",
  withReasoning = false,
  withServerIds = false,
  withCompaction = null,
  withImageAtTurn = 0,
  withWebSearchAtTurn = 0,
  withPreviousResponseId = false,
  withBootstrap = false,
  bootstrapDate = "2026-11-25",
  openTailCall = false,
  customToolTypes = false,
  firstUserText = null,
  extraTurnSteps = {},
} = {}) {
  const input = [
    {
      type: "message",
      role: "developer",
      content: [{ type: "input_text", text: "You are a helpful coding assistant." }],
    },
  ]

  if (withCompaction) {
    const compactions = Array.isArray(withCompaction) ? withCompaction : [withCompaction]
    for (let idx = 0; idx < compactions.length; idx++) {
      input.push({
        type: "compaction",
        id: "cmp_" + (idx + 1),
        encrypted_content: compactions[idx],
      })
    }
  }

  let globalStep = 0
  for (let turn = 1; turn <= turns; turn++) {
    let userText =
      turn === 1 && firstUserText !== null
        ? firstUserText
        : "USER_TURN_" + turn + ": 请处理任务步骤 #" + turn
    if (turn === 1 && withBootstrap) {
      userText =
        "# AGENTS.md instructions\n<INSTRUCTIONS>Always answer in 简体中文</INSTRUCTIONS>" +
        "<environment_context><current_date>" +
        bootstrapDate +
        "</current_date><cwd>/repo</cwd></environment_context>\n" +
        userText
    }

    const userContent = [{ type: "input_text", text: userText }]
    if (withImageAtTurn === turn) {
      userContent.push({
        type: "input_image",
        image_url: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwC",
      })
    }

    const userMsg = {
      type: "message",
      role: "user",
      content: userContent,
    }
    if (withServerIds) userMsg.id = "msg_u_" + turn
    input.push(userMsg)

    const turnSteps =
      extraTurnSteps[turn] !== undefined ? extraTurnSteps[turn] : stepsPerTurn

    if (withWebSearchAtTurn === turn) {
      input.push({
        type: "web_search_call",
        id: "ws_" + turn,
        status: "completed",
        action: { type: "search", query: "magpie middleware spec" },
      })
    }

    let emitted = 0
    while (emitted < turnSteps) {
      if (withReasoning) {
        input.push({
          type: "reasoning",
          id: "rs_" + turn + "_" + emitted,
          summary: [{ type: "summary_text", text: "思考第 " + turn + " 轮第 " + emitted + " 步" }],
          encrypted_content: "gAAAAAB_secret_reasoning_" + turn + "_" + emitted,
        })
      }

      const width = Math.min(parallelWidth, turnSteps - emitted)
      const batchCalls = []
      for (let lane = 0; lane < width; lane++) {
        globalStep += 1
        emitted += 1
        const callId = "call_t" + turn + "_s" + globalStep
        const kindMod = customToolTypes ? globalStep % 4 : 0
        if (kindMod === 1) {
          const call = {
            type: "custom_tool_call",
            call_id: callId,
            name: "apply_patch",
            input: "*** Begin Patch\nfile_" + globalStep + ".js\n*** End Patch",
          }
          if (withServerIds) call.id = "ctc_" + globalStep
          input.push(call)
          batchCalls.push({ kind: "custom_tool_call_output", callId, step: globalStep })
        } else if (kindMod === 2) {
          const call = {
            type: "local_shell_call",
            call_id: callId,
            action: { command: ["echo", "step_" + globalStep] },
          }
          if (withServerIds) call.id = "lsc_" + globalStep
          input.push(call)
          batchCalls.push({ kind: "local_shell_call_output", callId, step: globalStep })
        } else if (kindMod === 3) {
          const call = {
            type: "apply_patch_call",
            call_id: callId,
            operation: { type: "update_file", path: "src/f" + globalStep + ".js" },
          }
          if (withServerIds) call.id = "apc_" + globalStep
          input.push(call)
          batchCalls.push({ kind: "apply_patch_call_output", callId, step: globalStep })
        } else {
          const call = {
            type: "function_call",
            call_id: callId,
            name: "exec_command",
            arguments: JSON.stringify({ cmd: "run_step_" + globalStep }),
          }
          if (withServerIds) call.id = "fc_" + globalStep
          input.push(call)
          batchCalls.push({ kind: "function_call_output", callId, step: globalStep })
        }
      }

      for (let idx = 0; idx < batchCalls.length; idx++) {
        const entry = batchCalls[idx]
        const output = {
          type: entry.kind,
          call_id: entry.callId,
          output: "TOOL_OUT_" + entry.step + "_OK",
        }
        if (withServerIds) output.id = "out_" + entry.step
        input.push(output)
      }
    }

    if (openTailCall && turn === turns) {
      input.push({
        type: "function_call",
        call_id: "call_open_tail",
        name: "exec_command",
        arguments: '{"cmd":"still_running"}',
      })
    } else if (turn < turns) {
      const assistantMsg = {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: "ASSISTANT_TURN_" + turn + ": 已完成第 " + turn + " 轮。" }],
      }
      if (withServerIds) assistantMsg.id = "msg_a_" + turn
      input.push(assistantMsg)
    }
  }

  const body = {
    model: "new-provider-10/gpt-6.1-sol",
    instructions: "Follow repository guidelines.",
    input,
    include: ["reasoning.encrypted_content"],
  }
  if (cacheKey) body.prompt_cache_key = cacheKey
  if (withPreviousResponseId) {
    body.previous_response_id = "resp_prev_12345"
    body.conversation = "conv_old_999"
  }
  return body
}

export function countResponsesStats(body) {
  let userMessages = 0
  let toolCalls = 0
  let modelTurns = 0
  let inModelRun = false
  let reasoningItems = 0
  let compactionItems = 0
  const openCalls = new Set()
  const orphanOutputs = []
  const callTypes = new Set([
    "function_call",
    "custom_tool_call",
    "local_shell_call",
    "apply_patch_call",
    "tool_search_call",
    "computer_call",
  ])
  const selfContainedTypes = new Set(["web_search_call", "file_search_call", "code_interpreter_call"])
  const outputTypes = new Set([
    "function_call_output",
    "custom_tool_call_output",
    "local_shell_call_output",
    "apply_patch_call_output",
    "tool_search_output",
    "computer_call_output",
  ])

  for (const item of body.input || []) {
    const isMsg = item.type === "message" || !item.type
    if (isMsg && item.role === "user") {
      userMessages += 1
      inModelRun = false
    } else if (isMsg && item.role === "assistant") {
      if (!inModelRun) {
        modelTurns += 1
        inModelRun = true
      }
    } else if (item.type === "reasoning") {
      reasoningItems += 1
    } else if (item.type === "compaction") {
      compactionItems += 1
      inModelRun = false
    } else if (callTypes.has(item.type)) {
      toolCalls += 1
      if (!inModelRun) {
        modelTurns += 1
        inModelRun = true
      }
      if (item.call_id) openCalls.add(item.call_id)
    } else if (selfContainedTypes.has(item.type)) {
      toolCalls += 1
      if (!inModelRun) {
        modelTurns += 1
      }
      inModelRun = false
    } else if (outputTypes.has(item.type)) {
      inModelRun = false
      if (item.call_id && openCalls.has(item.call_id)) {
        openCalls.delete(item.call_id)
      } else {
        orphanOutputs.push(item.call_id)
      }
    } else {
      inModelRun = false
    }
  }
  return {
    userMessages,
    toolCalls,
    modelTurns,
    reasoningItems,
    compactionItems,
    unclosedCalls: Array.from(openCalls),
    orphanOutputs,
  }
}

export function makeAnthropicBody({
  turns = 1,
  stepsPerTurn = 0,
  parallelWidth = 1,
  withThinking = false,
  withImageAtTurn = 0,
  userId = "",
  cacheKey = "",
  firstUserText = null,
} = {}) {
  const messages = []
  let globalStep = 0

  for (let turn = 1; turn <= turns; turn++) {
    const userText =
      turn === 1 && firstUserText !== null
        ? firstUserText
        : "ANTH_USER_TURN_" + turn + ": 执行需求 #" + turn
    const content = [{ type: "text", text: userText }]
    if (withImageAtTurn === turn) {
      content.push({
        type: "image",
        source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo=" },
      })
    }
    messages.push({ role: "user", content })

    let emitted = 0
    while (emitted < stepsPerTurn) {
      const width = Math.min(parallelWidth, stepsPerTurn - emitted)
      const assistantBlocks = []
      if (withThinking) {
        assistantBlocks.push({
          type: "thinking",
          thinking: "内部推理_" + turn + "_" + emitted,
          signature: "sig_secret_" + turn + "_" + emitted,
        })
      }
      const resultBlocks = []
      for (let lane = 0; lane < width; lane++) {
        globalStep += 1
        emitted += 1
        const id = "toolu_" + turn + "_" + globalStep
        assistantBlocks.push({
          type: "tool_use",
          id,
          name: "bash",
          input: { command: "echo anth_step_" + globalStep },
        })
        resultBlocks.push({
          type: "tool_result",
          tool_use_id: id,
          content: "ANTH_TOOL_OUT_" + globalStep,
        })
      }
      messages.push({ role: "assistant", content: assistantBlocks })
      messages.push({ role: "user", content: resultBlocks })
    }

    if (turn < turns) {
      messages.push({
        role: "assistant",
        content: [{ type: "text", text: "ANTH_ASSISTANT_TURN_" + turn + ": 已完成。" }],
      })
    }
  }

  const body = {
    model: "claude-sonnet-4-5",
    system: "You are Claude Code.",
    messages,
  }
  if (userId) body.metadata = { user_id: userId }
  if (cacheKey) body.prompt_cache_key = cacheKey
  return body
}

export function assertAnthropicValid(body) {
  const messages = body.messages
  assert.ok(Array.isArray(messages) && messages.length > 0, "messages 不能为空")
  assert.equal(messages[0].role, "user", "首条消息必须为 user")
  for (let idx = 1; idx < messages.length; idx++) {
    assert.notEqual(
      messages[idx].role,
      messages[idx - 1].role,
      "第 " + idx + " 条消息破坏了 user/assistant 严格交替",
    )
  }

  let toolUses = 0
  let userMessages = 0
  let modelTurns = 0
  for (let idx = 0; idx < messages.length; idx++) {
    const msg = messages[idx]
    if (msg.role === "user") userMessages += 1
    if (msg.role === "assistant") modelTurns += 1
    if (msg.role === "assistant" && Array.isArray(msg.content)) {
      const useIds = msg.content.filter((b) => b.type === "tool_use").map((b) => b.id)
      toolUses += useIds.length
      if (useIds.length > 0) {
        const next = messages[idx + 1]
        assert.ok(next && next.role === "user", "tool_use 必须紧跟 user(tool_result)")
        const resIds = (Array.isArray(next.content) ? next.content : [])
          .filter((b) => b.type === "tool_result")
          .map((b) => b.tool_use_id)
        for (const id of useIds) {
          assert.ok(resIds.includes(id), "缺失对应的 tool_result: " + id)
        }
      }
    }
    if (msg.role === "user" && Array.isArray(msg.content)) {
      const resIds = msg.content.filter((b) => b.type === "tool_result").map((b) => b.tool_use_id)
      if (resIds.length > 0) {
        const prev = messages[idx - 1]
        assert.ok(prev && prev.role === "assistant", "发现孤立的 tool_result")
        const useIds = (Array.isArray(prev.content) ? prev.content : [])
          .filter((b) => b.type === "tool_use")
          .map((b) => b.id)
        for (const id of resIds) {
          assert.ok(useIds.includes(id), "孤立 tool_result 未匹配 tool_use: " + id)
        }
      }
    }
  }
  return { toolUses, userMessages, modelTurns }
}

export function makeChatBody({
  turns = 1,
  stepsPerTurn = 0,
  parallelWidth = 1,
  withLegacyFunction = false,
  withImageAtTurn = 0,
  cacheKey = "chat-session-001",
} = {}) {
  const messages = [{ role: "system", content: "You are a coding assistant." }]
  let globalStep = 0

  for (let turn = 1; turn <= turns; turn++) {
    if (withImageAtTurn === turn) {
      messages.push({
        role: "user",
        content: [
          { type: "text", text: "CHAT_USER_TURN_" + turn },
          { type: "image_url", image_url: { url: "https://example.com/screen.png" } },
        ],
      })
    } else {
      messages.push({ role: "user", content: "CHAT_USER_TURN_" + turn })
    }

    let emitted = 0
    while (emitted < stepsPerTurn) {
      if (withLegacyFunction && emitted === 0) {
        globalStep += 1
        emitted += 1
        messages.push({
          role: "assistant",
          content: null,
          function_call: { name: "legacy_tool", arguments: JSON.stringify({ step: globalStep }) },
        })
        messages.push({
          role: "function",
          name: "legacy_tool",
          content: "CHAT_LEGACY_OUT_" + globalStep,
        })
        continue
      }

      const width = Math.min(parallelWidth, stepsPerTurn - emitted)
      const toolCalls = []
      const toolOutputs = []
      for (let lane = 0; lane < width; lane++) {
        globalStep += 1
        emitted += 1
        const id = "chat_call_" + turn + "_" + globalStep
        toolCalls.push({
          id,
          type: "function",
          function: { name: "run_cmd", arguments: JSON.stringify({ step: globalStep }) },
        })
        toolOutputs.push({
          role: "tool",
          tool_call_id: id,
          content: "CHAT_TOOL_OUT_" + globalStep,
        })
      }
      messages.push({ role: "assistant", content: null, tool_calls: toolCalls })
      for (const out of toolOutputs) messages.push(out)
    }

    if (turn < turns) {
      messages.push({ role: "assistant", content: "CHAT_ASSISTANT_TURN_" + turn })
    }
  }

  const body = { model: "gpt-4.1", messages }
  if (cacheKey) body.prompt_cache_key = cacheKey
  return body
}

export function assertChatValid(body) {
  let userMessages = 0
  let toolCalls = 0
  let modelTurns = 0
  let inModelRun = false
  const openIds = new Set()
  for (const msg of body.messages || []) {
    if (msg.role === "assistant") {
      if (!inModelRun) {
        modelTurns += 1
        inModelRun = true
      }
    } else {
      inModelRun = false
    }
    if (msg.role === "user") userMessages += 1
    if (msg.role === "assistant" && Array.isArray(msg.tool_calls)) {
      toolCalls += msg.tool_calls.length
      for (const call of msg.tool_calls) openIds.add(call.id)
    }
    if (msg.role === "assistant" && msg.function_call) {
      toolCalls += 1
    }
    if (msg.role === "tool") {
      assert.ok(openIds.has(msg.tool_call_id), "Chat 出现孤立 tool_call_id: " + msg.tool_call_id)
      openIds.delete(msg.tool_call_id)
    }
  }
  assert.equal(openIds.size, 0, "Chat 存在未闭合 tool_calls: " + Array.from(openIds).join(","))
  return { userMessages, toolCalls, modelTurns }
}
