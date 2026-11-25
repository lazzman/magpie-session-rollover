import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import crypto from "node:crypto"
import { fileURLToPath } from "node:url"
import { sha256hex, utf8ByteLength } from "../lib/hash.js"

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

test("纯 JS SHA-256 与 UTF-8 字节计数结果与 Node 原生实现完全一致", () => {
  const samples = [
    "",
    "hello world",
    "当前会话已满 20 轮对话，请新开一个会话继续",
    "emoji 🚀🔥🧪 surrogate pairs 简体中文 1234567890",
    "a".repeat(1024),
  ]
  for (const sample of samples) {
    const expectedHash = crypto.createHash("sha256").update(sample, "utf8").digest("hex")
    assert.equal(sha256hex(sample), expectedHash, "SHA-256 结果不匹配: " + sample.slice(0, 20))
    assert.equal(utf8ByteLength(sample), Buffer.byteLength(sample, "utf8"))
  }
})

test("moejs 沙箱兼容性静态检查：运行时源码零 Node API 与不安全全局依赖", () => {
  const runtimeFiles = [
    "session-rollover.middleware.js",
    ...fs.readdirSync(path.join(rootDir, "lib")).map((name) => path.join("lib", name)),
  ]
  const forbiddenPatterns = [
    { name: "node:* 内置模块导入", re: /from\s+["']node:/ },
    { name: "CommonJS require", re: /\brequire\s*\(/ },
    { name: "Node Buffer 全局对象", re: /\bBuffer\./ },
    { name: "Node process 全局对象", re: /\bprocess\./ },
    { name: "TextEncoder 宿主依赖", re: /\bnew\s+TextEncoder\b/ },
    { name: "Object.hasOwn 较新 API", re: /\bObject\.hasOwn\b/ },
    { name: "正则后行断言", re: /\(\?<[=!]/ },
  ]

  for (const rel of runtimeFiles) {
    const src = fs.readFileSync(path.join(rootDir, rel), "utf8")
    for (const rule of forbiddenPatterns) {
      assert.equal(
        rule.re.test(src),
        false,
        rel + " 包含不兼容 moejs 沙箱的写法: " + rule.name,
      )
    }
  }
})
