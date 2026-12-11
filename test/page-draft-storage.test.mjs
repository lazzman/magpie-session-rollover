import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import vm from "node:vm"
import { webcrypto } from "node:crypto"

const source = fs.readFileSync(new URL("../page/draft-storage.js", import.meta.url), "utf8")

function fixture({ service = true, available = true } = {}) {
  const requests = []
  const values = new Map()
  const sandbox = {
    URL, Uint8Array, crypto: webcrypto, AbortSignal,
    location: { href: "https://magpie.example/_magpie/plugin/test/_magpie/service/index.html" },
    document: { querySelector: () => service ? { content: "page-capability" } : null },
    fetch: async (url, options) => {
      requests.push({ url: String(url), ...options })
      return { ok: available, json: async () => options.method === "GET" ? { drafts: [{ id: "old", value: "draft" }] } : { ok: true } }
    },
    sessionStorage: {
      getItem: (key) => values.get(key),
      setItem: (key, value) => values.set(key, value),
      removeItem: (key) => values.delete(key),
    },
  }
  if (service) Object.defineProperty(sandbox, "sessionStorage", { get() { throw new Error("SecurityError") } })
  vm.runInNewContext(source, sandbox)
  return { create: sandbox.createRolloverDraftStorage, requests, values }
}

test("真实 sandbox 禁止浏览器存储时，经鉴权相对地址暂存与读取，不触碰 Magpie options", async () => {
  const { create, requests } = fixture()
  const first = create("key")
  const second = create("key")
  assert.equal(first.kind, "service")
  assert.equal((await first.readAll())[0].value, "draft")
  await first.write("first")
  await second.write("second")
  const firstId = JSON.parse(requests[1].body).id
  const secondId = JSON.parse(requests[2].body).id
  assert.notEqual(firstId, secondId)
  assert.match(firstId, /^[a-f0-9]{32}$/)
  await first.remove()
  await second.remove("selected-old-draft")
  assert.equal(JSON.parse(requests[3].body).id, firstId)
  assert.equal(JSON.parse(requests[4].body).id, "selected-old-draft")
  for (const request of requests) {
    assert.equal(request.url, "https://magpie.example/_magpie/plugin/test/_magpie/service/api/drafts")
    assert.equal(request.headers["X-Session-Rollover-Read"], "page-capability")
    assert.equal(request.cache, "no-store")
    assert.ok(request.signal)
    assert.ok(!request.url.includes("options"))
  }
})

test("备份失败不会伪报写入成功，也不降级到 sandbox 中不可用的存储", async () => {
  const { create } = fixture({ available: false })
  const storage = create("key")
  await assert.rejects(storage.readAll(), /暂时不可用/)
  await assert.rejects(storage.write("draft"), /暂时不可用/)
  await assert.rejects(storage.remove(), /暂时不可用/)
})

test("非服务预览仍使用本标签页会话存储并隔离页面路径", async () => {
  const { create, requests, values } = fixture({ service: false })
  const first = create("path-one")
  const second = create("path-two")
  assert.equal(first.kind, "session")
  assert.deepEqual(Array.from(await first.readAll()), [])
  await first.write("draft")
  assert.equal((await first.readAll())[0].value, "draft")
  assert.deepEqual(Array.from(await second.readAll()), [])
  await first.remove()
  assert.equal(values.size, 0)
  assert.equal(requests.length, 0)
})

function queueFixture(storage) {
  const app = fs.readFileSync(new URL("../page/app.js", import.meta.url), "utf8")
  const begin = app.indexOf("  function persistDraft() {")
  const end = app.indexOf("  async function readStoredDrafts()", begin)
  const state = { configLoaded: true, dirty: true, recovery: null, recoveredDraftId: "original-draft-id", savedSnapshot: "{}", scope: "channel", doc: { value: "first" } }
  const sandbox = { state, draftStorage: storage, draftWriteQueue: Promise.resolve(), draftWriteRevision: 0, lastDraftSignature: null, updateDerivedUi() {} }
  vm.runInNewContext(app.slice(begin, end), sandbox)
  return { state, sandbox, persist: sandbox.persistDraft }
}

test("连续编辑只确认最新备份，旧任务完成不能清除最新待备份状态", async () => {
  let finishFirst
  const writes = []
  const removed = []
  const { state, sandbox, persist } = queueFixture({
    write(value) {
      writes.push(JSON.parse(value).doc.value)
      return writes.length === 1 ? new Promise((resolve) => { finishFirst = resolve }) : Promise.resolve()
    },
    remove: async (id) => removed.push(id),
  })
  persist()
  await new Promise((resolve) => setImmediate(resolve))
  state.doc.value = "intermediate"
  persist()
  state.doc.value = "first"
  persist()
  assert.equal(state.draftStoragePending, true)
  finishFirst()
  await sandbox.draftWriteQueue
  assert.deepEqual(writes, ["first", "first"])
  assert.ok(removed.every((id) => id === "original-draft-id"))
  assert.equal(state.draftStoragePending, false)
  assert.equal(state.draftStorageFailed, false)
})

test("备份失败保留旧恢复记录，显式重试成功后才移除匹配版本", async () => {
  let fail = true
  const removed = []
  const { state, sandbox, persist } = queueFixture({
    write: async () => { if (fail) throw new Error("offline") },
    remove: async (id) => removed.push(id),
  })
  persist()
  await sandbox.draftWriteQueue
  assert.equal(state.draftStorageFailed, true)
  assert.equal(state.draftStoragePending, false)
  assert.deepEqual(removed, [])
  assert.equal(state.recoveredDraftId, "original-draft-id")
  fail = false
  sandbox.lastDraftSignature = undefined
  persist()
  await sandbox.draftWriteQueue
  assert.equal(state.draftStorageFailed, false)
  assert.deepEqual(removed, ["original-draft-id"])
  assert.equal(state.recoveredDraftId, null)
})

test("失败备份后的清空任务不删除恢复源，另一页较新的备份也不会被恢复操作覆盖", async () => {
  const removed = []
  const { state, sandbox, persist } = queueFixture({
    write: async () => { throw new Error("offline") },
    remove: async (id) => { removed.push(id); return true },
  })
  persist()
  await sandbox.draftWriteQueue
  state.dirty = false
  persist()
  await sandbox.draftWriteQueue
  assert.deepEqual(removed, [undefined])
  assert.equal(state.recoveredDraftId, "original-draft-id")
  state.dirty = true
  state.recoveredDraftValue = "old-version"
  sandbox.draftStorage.write = async () => {}
  sandbox.draftStorage.remove = async (id, expectedValue) => {
    assert.equal(id, "original-draft-id")
    assert.equal(expectedValue, "old-version")
    return false
  }
  persist()
  await sandbox.draftWriteQueue
  assert.equal(state.draftStorageFailed, false)
  assert.equal(state.recoveredDraftId, null)
})
