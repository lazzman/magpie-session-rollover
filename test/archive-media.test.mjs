import test from "node:test"
import assert from "node:assert/strict"
import { onProvider, onRequest } from "../session-rollover.middleware.js"
import { processArchivedMediaPart, estimateArchiveByteSize, splitTextByBytes } from "../lib/archive.js"
import { resetCompactionTracker } from "../lib/compaction.js"
import {
  assertAnthropicValid,
  assertChatValid,
  makeAnthropicBody,
  makeChatBody,
  makeCtx,
  makeResponsesBody,
} from "./helpers.mjs"

function archiveMessage(body, marker) {
  return body.input.find((item) => item.role === "user" && JSON.stringify(item.content).includes(marker))
}

test("Responses 默认省略归档内联媒体并保留路径/外链/文件引用，最近轮次原样保留", () => {
  resetCompactionTracker()
  const hugeBase64 = "A".repeat(320 * 1024)
  const localPath = "/Users/dev/screenshots/build-error.png"
  const externalUrl = "https://cdn.example.com/design.png"
  const body = makeResponsesBody({ turns: 18, cacheKey: "archive-media-default" })
  const users = body.input.filter((item) => item.role === "user")
  users[0].content[0].text += ' <image path="' + localPath + '"></image>'
  users[0].content.push(
    { type: "input_image", image_url: "data:image/png;base64," + hugeBase64 },
    { type: "input_image", image_url: externalUrl },
    { type: "input_file", file_id: "file_report_42", filename: "report.pdf" },
    { type: "input_file", filename: "inline-report.pdf", file_data: "data:application/pdf;charset=utf-8;base64," + hugeBase64 },
    { type: "input_audio", input_audio: { data: hugeBase64, format: "wav" } },
    { type: "input_image", image_url: "file:///Users/dev/screenshots/local-only.png" },
  )
  const firstUserIndex = body.input.indexOf(users[0])
  body.input.splice(
    firstUserIndex + 1,
    0,
    { type: "computer_call", call_id: "computer_1", action: { type: "screenshot" } },
    {
      type: "computer_call_output",
      call_id: "computer_1",
      output: { type: "computer_screenshot", image_url: "data:image/png;base64,COMPUTER_SCREENSHOT_BYTES" },
    },
  )
  users.at(-1).content.push({
    type: "input_image",
    image_url: "data:image/png;base64,RECENT_IMAGE_BYTES",
  })

  const ctx = makeCtx({ options: { enabled: true } })
  const out = onRequest(body, ctx)
  assert.ok(out)
  const archive = archiveMessage(out, "<archived_history")
  assert.ok(archive)
  const archived = JSON.stringify(archive)
  assert.equal(ctx.state.sessionRollover.report.archiveMediaMode, "omit-inline")
  assert.equal(ctx.state.sessionRollover.report.archivedMediaOmitted, 5)
  assert.equal(ctx.state.sessionRollover.report.archivedMediaRetained, 2)
  assert.equal(ctx.state.sessionRollover.report.metrics.archiveChunkCount, 1, "默认省略的旧媒体字节不应导致提早拆箱")
  assert.ok(!archived.includes(hugeBase64.slice(0, 64)), "归档不能包含内联图片字节")
  assert.ok(!archived.includes("COMPUTER_SCREENSHOT_BYTES"), "归档不能包含 computer_screenshot 的内联字节")
  assert.ok(archived.includes("历史图片已省略内联字节"))
  assert.ok(archived.includes("历史文件已省略内联字节"))
  assert.ok(archived.includes("历史音频已省略内联字节"))
  assert.ok(archived.includes(localPath), "文字中的本地路径应保留")
  assert.ok(archived.includes("local-only.png"), "file:// 路径应转为可读路径引用")
  assert.ok(archive.content.some((part) => part.type === "input_image" && part.image_url === externalUrl))
  assert.ok(archive.content.some((part) => part.type === "input_file" && part.file_id === "file_report_42"))

  const lastUser = out.input.filter((item) => item.role === "user").at(-1)
  assert.ok(
    lastUser.content.some((part) => part.image_url === "data:image/png;base64,RECENT_IMAGE_BYTES"),
    "最近保留轮次中的图片应原样保留",
  )
  assert.ok(
    estimateArchiveByteSize({ type: "input_image", image_url: "data:image/png;base64," + hugeBase64 }) < 1024,
    "omit-inline 体积估算不应把 Base64 算入归档",
  )
  assert.ok(
    estimateArchiveByteSize({ type: "input_image", image_url: "data:image/png;base64," + hugeBase64 }, "keep") > 320 * 1024,
    "keep 模式体积估算应包含原图数据",
  )

  const keepCtx = makeCtx({ options: { enabled: true, archive: { media: "keep" } } })
  const keepOut = onRequest(body, keepCtx)
  assert.ok(keepOut)
  assert.ok(keepCtx.state.sessionRollover.report.metrics.archiveChunkCount > 1, "keep 模式计入媒体字节后应按体积拆箱")

  const computerStats = { omitted: 0, retained: 0 }
  const screenshotPlaceholder = processArchivedMediaPart(
    { type: "computer_screenshot", image_url: "data:image/png;base64,SCREENSHOT_BYTES" },
    "omit-inline",
    null,
    { stats: computerStats },
  )
  assert.ok(screenshotPlaceholder.includes("历史图片已省略内联字节"))
  assert.deepEqual(computerStats, { omitted: 1, retained: 0 })

  // mediaParts=null 时遇到外链 computer_screenshot 应如实标注为文本引用并计入 omitted，而非宣称附件已保留
  const urlScreenStats = { omitted: 0, retained: 0 }
  const urlScreenText = processArchivedMediaPart(
    { type: "computer_screenshot", image_url: "https://cdn.example.com/screen.png" },
    "omit-inline",
    null,
    { stats: urlScreenStats },
  )
  assert.ok(urlScreenText.includes("已转为外链引用"))
  assert.ok(urlScreenText.includes("https://cdn.example.com/screen.png"))
  assert.deepEqual(urlScreenStats, { omitted: 1, retained: 0 })

  // splitTextByBytes 切分超长单行时严守 maxPartBytes 且绝不撕裂 UTF-16 代理对
  const emojiLine = "a".repeat(1023) + "🚀" + "中".repeat(500)
  const splitParts = splitTextByBytes(emojiLine, 1024)
  assert.equal(splitParts.join(""), emojiLine, "拆分重组必须 100% 无损")
  for (const part of splitParts) {
    assert.ok(Buffer.byteLength(part, "utf8") <= 1024, "每段字节数不应超过上限")
    const tailCode = part.charCodeAt(part.length - 1)
    assert.ok(!(tailCode >= 0xd800 && tailCode <= 0xdbff), "段尾绝不能出现孤立高代理字符")
    const headCode = part.charCodeAt(0)
    assert.ok(!(headCode >= 0xdc00 && headCode <= 0xdfff), "段首绝不能出现孤立低代理字符")
  }
})

test("Anthropic 与 Chat 默认省略历史内联字节，保留路径/外链并保留最近轮次图片", () => {
  resetCompactionTracker()
  const anthropic = makeAnthropicBody({ turns: 18 })
  const anthropicUsers = anthropic.messages.filter((message) => message.role === "user")
  anthropicUsers[0].content[0].text += " 本地截图：/tmp/anthropic-screen.png"
  anthropicUsers[0].content.push(
    { type: "image", source: { type: "base64", media_type: "image/png", data: "ANTHROPIC_OLD_IMAGE_BYTES" } },
    { type: "image", source: { type: "url", url: "https://example.com/anthropic.png" } },
    {
      type: "document",
      title: "notes.txt",
      source: { type: "text", media_type: "text/plain", data: "ANTHROPIC_PLAIN_TEXT_DOCUMENT" },
    },
  )
  anthropicUsers.at(-1).content.push({
    type: "image",
    source: { type: "base64", media_type: "image/png", data: "ANTHROPIC_RECENT_IMAGE_BYTES" },
  })

  const anthropicCtx = makeCtx({ protocol: "anthropic", options: { enabled: true } })
  const anthropicOut = onRequest(anthropic, anthropicCtx)
  assertAnthropicValid(anthropicOut)
  const anthropicArchive = anthropicOut.messages[0]
  const anthropicArchiveText = JSON.stringify(anthropicArchive)
  assert.ok(anthropicArchiveText.includes("历史图片已省略内联字节"))
  assert.ok(anthropicArchiveText.includes("/tmp/anthropic-screen.png"))
  assert.ok(!anthropicArchiveText.includes("ANTHROPIC_OLD_IMAGE_BYTES"))
  assert.ok(anthropicArchive.content.some((block) => block.type === "image" && block.source.type === "url"))
  assert.ok(anthropicArchive.content.some((block) => block.type === "document" && block.source.data === "ANTHROPIC_PLAIN_TEXT_DOCUMENT"))
  assert.ok(JSON.stringify(anthropicOut.messages.at(-1)).includes("ANTHROPIC_RECENT_IMAGE_BYTES"))

  resetCompactionTracker()
  const anthropicOmitCtx = makeCtx({
    protocol: "anthropic",
    options: { enabled: true, archive: { media: "omit" } },
  })
  const anthropicOmitOut = onRequest(anthropic, anthropicOmitCtx)
  assertAnthropicValid(anthropicOmitOut)
  assert.ok(anthropicOmitOut.messages[0].content.every((block) => block.type === "text"))
  assert.ok(JSON.stringify(anthropicOmitOut.messages[0]).includes("ANTHROPIC_PLAIN_TEXT_DOCUMENT"))
  assert.ok(JSON.stringify(anthropicOmitOut.messages[0]).includes("https://example.com/anthropic.png"))

  const chat = makeChatBody({ turns: 18 })
  const chatUsers = chat.messages.filter((message) => message.role === "user")
  chatUsers[0].content = [
    { type: "text", text: "本地截图：/Users/dev/chat-screen.png" },
    { type: "image_url", image_url: { url: "data:image/jpeg;base64,CHAT_OLD_IMAGE_BYTES" } },
    { type: "image_url", image_url: { url: "https://example.com/chat.png" } },
  ]
  chatUsers.at(-1).content = [
    { type: "text", text: "CHAT_USER_TURN_18" },
    { type: "image_url", image_url: { url: "data:image/png;base64,CHAT_RECENT_IMAGE_BYTES" } },
  ]

  const chatCtx = makeCtx({ protocol: "chat", options: { enabled: true } })
  const chatOut = onRequest(chat, chatCtx)
  assertChatValid(chatOut)
  const chatArchive = chatOut.messages.find(
    (message) => message.role === "user" && JSON.stringify(message.content).includes("<archived_history"),
  )
  const chatArchiveText = JSON.stringify(chatArchive)
  assert.ok(chatArchiveText.includes("历史图片已省略内联字节"))
  assert.ok(chatArchiveText.includes("/Users/dev/chat-screen.png"))
  assert.ok(!chatArchiveText.includes("CHAT_OLD_IMAGE_BYTES"))
  assert.ok(chatArchive.content.some((part) => part.type === "image_url" && part.image_url.url === "https://example.com/chat.png"))
  assert.ok(JSON.stringify(chatOut.messages.at(-1)).includes("CHAT_RECENT_IMAGE_BYTES"))
})

test("omit/keep 与 provider.archive.media 覆盖按配置生效", () => {
  resetCompactionTracker()
  const makeMediaRequest = () => {
    const body = makeResponsesBody({ turns: 18, cacheKey: "archive-media-modes" })
    const firstUser = body.input.find((item) => item.role === "user")
    firstUser.content.push(
      { type: "input_image", image_url: "data:image/png;base64,INLINE_MODE_BYTES" },
      { type: "input_image", image_url: "https://example.com/mode.png" },
    )
    return body
  }

  const omitCtx = makeCtx({ options: { enabled: true, archive: { media: "omit" } } })
  const omitOut = onRequest(makeMediaRequest(), omitCtx)
  const omitArchive = archiveMessage(omitOut, "<archived_history")
  assert.equal(omitCtx.state.sessionRollover.report.archivedMediaRetained, 0)
  assert.ok(omitArchive.content.every((part) => part.type === "input_text"))
  assert.ok(JSON.stringify(omitArchive).includes("https://example.com/mode.png"))

  const keepCtx = makeCtx({ options: { enabled: true, archive: { media: "keep" } } })
  const keepOut = onRequest(makeMediaRequest(), keepCtx)
  const keepArchive = archiveMessage(keepOut, "<archived_history")
  assert.equal(keepCtx.state.sessionRollover.report.archivedMediaOmitted, 0)
  assert.ok(JSON.stringify(keepArchive).includes("INLINE_MODE_BYTES"))
  assert.ok(keepArchive.content.some((part) => part.type === "input_image" && part.image_url === "https://example.com/mode.png"))

  const options = {
    enabled: false,
    archive: { media: "omit-inline" },
    providers: { "media-keep-provider": { enabled: true, archive: { media: "keep" } } },
  }
  const providerCtx = makeCtx({
    options,
    provider: { id: "media-keep-provider", model: "gpt-6.1-sol" },
  })
  const providerOut = onProvider(makeMediaRequest(), providerCtx)
  assert.ok(providerOut)
  assert.equal(providerCtx.state.sessionRollover.report.archiveMediaMode, "keep")
  assert.ok(JSON.stringify(archiveMessage(providerOut, "<archived_history")).includes("INLINE_MODE_BYTES"))

  const chatOptions = {
    enabled: false,
    archive: { media: "omit-inline" },
    providers: { "media-chat-provider": { enabled: true, archive: { media: "keep" } } },
  }
  const chatBody = makeChatBody({ turns: 18 })
  const firstChatUser = chatBody.messages.find((message) => message.role === "user")
  firstChatUser.content = [
    { type: "text", text: "CHAT_PROVIDER_INLINE_MEDIA" },
    { type: "image_url", image_url: { url: "data:image/png;base64,CHAT_PROVIDER_INLINE_BYTES" } },
  ]
  const chatProviderCtx = makeCtx({
    protocol: "chat",
    options: chatOptions,
    provider: { id: "media-chat-provider", model: "gpt-4.1" },
  })
  const chatProviderOut = onProvider(chatBody, chatProviderCtx)
  assert.ok(chatProviderOut)
  assert.equal(chatProviderCtx.state.sessionRollover.report.archiveMediaMode, "keep")
  assert.ok(JSON.stringify(chatProviderOut).includes("CHAT_PROVIDER_INLINE_BYTES"))
})
