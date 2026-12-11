import test from "node:test"
import assert from "node:assert/strict"
import { request } from "node:http"
import { randomUUID } from "node:crypto"
import { readFile } from "node:fs/promises"
import { startPageService, createPageServiceManager } from "../server/page-service.js"

async function fixture(context, readLogs, readMetrics = async () => ({ entries: [], available: true }), options = {}) {
  const server = await startPageService({ port: 0, readLogs, readMetrics, ...options })
  context.after(() => { server.closeAllConnections(); return new Promise((resolve) => server.close(resolve)) })
  const base = "http://127.0.0.1:" + server.address().port
  const page = await fetch(base + "/")
  const html = await page.text()
  const token = html.match(/name="session-rollover-token" content="([^"]+)"/)[1]
  return { server, base, html, page, headers: { "X-Session-Rollover-Read": token } }
}

function draftValue(overrides = {}) {
  return JSON.stringify({
    version: 1,
    base: JSON.stringify({ providers: {}, enabled: false }),
    doc: { providers: {}, enabled: true },
    scope: "global",
    updatedAt: "2026-12-11T00:00:00.000Z",
    ...overrides,
  })
}

function draftRequest(service, method = "GET", body, headers = {}, path = "/api/drafts") {
  return fetch(service.base + path, {
    method,
    headers: { ...service.headers, "Content-Type": "application/json", Origin: "null", ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
}

function rawDraftRequest(service, { method = "GET", headers = {}, chunks = [], path = "/api/drafts" } = {}) {
  return new Promise((resolve, reject) => {
    const outgoing = request(service.base, { method, path, headers: { ...service.headers, ...headers } }, (response) => {
      const parts = []
      response.on("data", (chunk) => parts.push(chunk))
      response.on("end", () => resolve({ status: response.statusCode, headers: response.headers, body: Buffer.concat(parts).toString("utf8") }))
      response.on("error", reject)
    })
    outgoing.on("error", reject)
    chunks.forEach((chunk) => outgoing.write(chunk))
    outgoing.end()
  })
}

test("日志服务仅监听回环，合法页面可读取且无缓存或动态文件入口", async (context) => {
  let reads = 0
  const { server, base, headers, page, html } = await fixture(context, async () => { reads++; return { entries: [], total: 0 } })
  assert.equal(server.address().address, "127.0.0.1")
  assert.ok(page.headers.get("content-security-policy").includes("sandbox allow-scripts"))
  assert.ok(!html.includes('<script src="_magpie/bridge.js"></script>'))
  assert.ok(html.includes("start.js"))
  const health = await fetch(base + "/health", { headers: { Origin: "null" } })
  assert.equal(health.status, 200)
  assert.equal(health.headers.get("access-control-allow-origin"), "null")
  assert.equal(health.headers.get("cache-control"), "no-store")
  assert.deepEqual(await health.json(), { service: "magpie-session-rollover", version: 1 })
  const loopbackHealth = await fetch(base + "/health", { headers: { Origin: "http://127.0.0.1:8787" } })
  assert.equal(loopbackHealth.status, 200, "回退宿主页跨端口回环轮询 /health 应放行")
  assert.equal(loopbackHealth.headers.get("access-control-allow-origin"), "http://127.0.0.1:8787")
  assert.equal((await fetch(base + "/health", { headers: { Origin: "https://other.example" } })).status, 403)
  assert.equal((await fetch(base + "/api/diagnostics", { headers: { ...headers, Origin: "http://127.0.0.1:8787" } })).status, 403, "敏感日志接口仍应拒绝跨端口来源")
  const result = await fetch(base + "/api/diagnostics", { headers: { ...headers, Origin: "null" } })
  assert.equal(result.status, 200)
  assert.equal(result.headers.get("access-control-allow-origin"), "null")
  assert.equal(result.headers.get("cache-control"), "no-store")
  assert.equal(reads, 1)
  assert.equal((await fetch(base + "/api/diagnostics")).status, 403)
  assert.equal((await fetch(base + "/api/diagnostics", { headers: { ...headers, Origin: "https://other.example" } })).status, 403)
  assert.equal((await fetch(base + "/api/diagnostics?path=/etc/passwd", { headers })).status, 400)
  assert.equal((await fetch(base + "/api/diagnostics", { method: "POST", headers })).status, 405)
  assert.equal((await fetch(base + "/server/diagnostics.js")).status, 404)
  assert.equal((await fetch(base + "/app.js")).status, 200)
  const wake = await fetch(base + "/index.html", { method: "HEAD" })
  assert.equal(wake.status, 200)
  assert.equal(wake.headers.get("content-type"), "text/html; charset=utf-8")
  assert.equal(wake.body, null)
  assert.equal(reads, 1)
})

test("拒绝重绑定 Host，读取失败不向页面泄漏路径和系统错误", async (context) => {
  const unavailable = async () => { throw new Error("/private/sensitive-path") }
  const { base, headers } = await fixture(context, unavailable, unavailable)
  const failed = await fetch(base + "/api/diagnostics", { headers })
  assert.equal(failed.status, 503)
  assert.ok(!(await failed.text()).includes("sensitive"))
  const status = await new Promise((resolve, reject) => {
    const incoming = request(base, { headers: { Host: "attacker.example" } }, (response) => { response.resume(); resolve(response.statusCode) })
    incoming.on("error", reject)
    incoming.end()
  })
  assert.equal(status, 403)
  const preflight = await fetch(base + "/api/diagnostics", { method: "OPTIONS", headers: { Origin: "null" } })
  assert.equal(preflight.status, 204)
  assert.equal(preflight.headers.get("access-control-allow-methods"), "GET")
})

test("诊断日志与请求表现可独立失败，单个数据源失败不会清空另一个面板", async (context) => {
  const unavailable = async () => { throw new Error("private-value") }
  const logsOnly = await fixture(context, async () => ({ entries: [{ report: { provider: "p1" } }] }), unavailable)
  const logResponse = await fetch(logsOnly.base + "/api/diagnostics", { headers: logsOnly.headers })
  assert.equal(logResponse.status, 200)
  const logData = await logResponse.json()
  assert.equal(logData.entries.length, 1)
  assert.equal(logData.performance.available, false)
  assert.ok(!JSON.stringify(logData).includes("private-value"))
  const metricsOnly = await fixture(context, unavailable, async () => ({ available: true, entries: [{ outcome: "success", durationMs: 0 }] }))
  const metricsResponse = await fetch(metricsOnly.base + "/api/diagnostics", { headers: metricsOnly.headers })
  assert.equal(metricsResponse.status, 200)
  const metricsData = await metricsResponse.json()
  assert.deepEqual(metricsData.entries, [])
  assert.equal(metricsData.performance.entries[0].durationMs, 0)
  assert.ok(metricsData.diagnosticError)
})

test("草稿接口使用相同令牌、Host 和来源限制，支持沙箱预检且页面 CSP 不变", async (context) => {
  const service = await fixture(context)
  assert.equal(service.page.headers.get("content-security-policy"), "sandbox allow-scripts; default-src 'none'; script-src 'self' " + service.base + "; style-src 'self' " + service.base + " 'unsafe-inline'; connect-src 'self' " + service.base + "; img-src 'self' " + service.base + "; font-src 'self' " + service.base)
  for (const method of ["GET", "PUT", "DELETE"]) {
    const body = method === "GET" ? undefined : { id: randomUUID(), value: draftValue() }
    for (const token of [undefined, "bad-token", "x".repeat(service.headers["X-Session-Rollover-Read"].length)]) {
      const response = await draftRequest({ ...service, headers: token === undefined ? {} : { "X-Session-Rollover-Read": token } }, method, body)
      assert.equal(response.status, 403)
      assert.equal(response.headers.get("cache-control"), "no-store")
      await response.arrayBuffer()
    }
    for (const caller of ["https://other.example", "http://127.0.0.1:8787", "http://localhost:8787", "file://"]) {
      const response = await draftRequest(service, method, body, { Origin: caller })
      assert.equal(response.status, 403)
      assert.equal(response.headers.get("access-control-allow-origin"), null)
      await response.arrayBuffer()
    }
    const rebound = await rawDraftRequest(service, { method, headers: { Host: "attacker.example", Origin: "null" }, chunks: method === "GET" ? [] : [JSON.stringify(body)] })
    assert.equal(rebound.status, 403)
    assert.equal(rebound.headers["access-control-allow-origin"], undefined)
  }
  for (const caller of ["null", service.base, service.base.replace("127.0.0.1", "localhost")]) {
    const response = await draftRequest(service, "GET", undefined, { Origin: caller })
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), { drafts: [] })
    assert.equal(response.headers.get("access-control-allow-origin"), caller)
    assert.equal(response.headers.get("vary"), "Origin")
    const preflight = await fetch(service.base + "/api/drafts", { method: "OPTIONS", headers: { Origin: caller, "Access-Control-Request-Method": "PUT", "Access-Control-Request-Headers": "content-type,x-session-rollover-read" } })
    assert.equal(preflight.status, 204)
    assert.equal(await preflight.text(), "")
    assert.equal(preflight.headers.get("access-control-allow-origin"), caller)
    assert.equal(preflight.headers.get("access-control-allow-methods"), "GET, PUT, DELETE")
    assert.equal(preflight.headers.get("access-control-allow-headers"), "Content-Type, X-Session-Rollover-Read")
    assert.equal(preflight.headers.get("cache-control"), "no-store")
  }
  const withoutOrigin = await rawDraftRequest(service)
  assert.equal(withoutOrigin.status, 200)
  assert.equal(withoutOrigin.headers["access-control-allow-origin"], service.base)
  const forbiddenPreflight = await fetch(service.base + "/api/drafts", { method: "OPTIONS", headers: { Origin: "https://other.example" } })
  assert.equal(forbiddenPreflight.status, 403)
  const reboundPreflight = await rawDraftRequest(service, { method: "OPTIONS", headers: { Host: "attacker.example", Origin: "null" } })
  assert.equal(reboundPreflight.status, 403)
  const otherService = await fixture(context)
  const wrongService = await draftRequest(service, "GET", undefined, otherService.headers)
  assert.equal(wrongService.status, 403)
  const asset = await fetch(service.base + "/draft-storage.js", { method: "HEAD" })
  assert.equal(asset.status, 200)
  assert.equal(asset.headers.get("content-type"), "text/javascript; charset=utf-8")
  assert.equal(asset.headers.get("cache-control"), "no-store")
})

test("草稿拒绝查询、不支持的方法和无效 JSON 形状，失败不会暴露输入", async (context) => {
  const service = await fixture(context)
  const id = randomUUID()
  for (const method of ["GET", "PUT", "DELETE", "OPTIONS"]) {
    for (const query of ["?", "?id=private-value"]) {
      const response = await rawDraftRequest(service, { method, path: "/api/drafts" + query })
      assert.equal(response.status, 400)
      assert.ok(!response.body.includes("private-value"))
    }
  }
  for (const method of ["POST", "PATCH", "HEAD"]) {
    const response = await draftRequest(service, method)
    assert.equal(response.status, 405)
    await response.arrayBuffer()
  }
  const invalidBodies = [null, [], "private-value", {}, { value: draftValue() }, ...[null, 123, "short", "x".repeat(81), "../private-value/path", "a".repeat(15) + " ", "中".repeat(16)].map((invalidId) => ({ id: invalidId, value: draftValue() }))]
  for (const method of ["PUT", "DELETE"]) {
    for (const body of invalidBodies) {
      const response = await draftRequest(service, method, body)
      assert.equal(response.status, 400)
      assert.ok(!(await response.text()).includes("private-value"))
    }
  }
  const invalidValues = [
    undefined, null, 123, {}, "private-value", "null", "[]", "{}",
    draftValue({ version: 2 }), draftValue({ version: "1" }),
    ...[null, {}, "private-value", "[]", "{}", '{"providers":[]}', '{"providers":null}'].map((base) => draftValue({ base })),
    ...[null, [], {}, { providers: [] }, { providers: null }].map((doc) => draftValue({ doc })),
    draftValue({ scope: null }), draftValue({ scope: 1 }), draftValue({ scope: undefined }),
    draftValue({ updatedAt: null }), draftValue({ updatedAt: 1 }), draftValue({ updatedAt: undefined }),
  ]
  for (const value of invalidValues) {
    const response = await draftRequest(service, "PUT", { id, value })
    assert.equal(response.status, 400)
    const failure = await response.json()
    assert.deepEqual(Object.keys(failure), ["error"])
    assert.ok(!JSON.stringify(failure).includes("private-value"))
  }
  for (const method of ["PUT", "DELETE"]) {
    for (const body of ["", '{"private-value":']) {
      const response = await rawDraftRequest(service, { method, headers: { Origin: "null", "Content-Type": "application/json" }, chunks: [body] })
      assert.equal(response.status, 400)
      assert.ok(!response.body.includes("private-value"))
    }
  }
  assert.deepEqual(await (await draftRequest(service)).json(), { drafts: [] })
})

test("草稿原样备份无效表单，多标签独立更新并按服务端时间倒序返回", async (context) => {
  let timestamp = Date.parse("2026-12-11T00:00:00.000Z")
  const service = await fixture(context, undefined, undefined, { now: () => timestamp })
  const firstId = randomUUID()
  const secondId = randomUUID()
  const restoredId = randomUUID()
  const firstValue = " \n" + JSON.stringify(JSON.parse(draftValue({ doc: { providers: { channel: { watermarks: { maxTurns: "not-a-number" }, enabled: "unfinished" } }, watermarks: { maxTurns: -1, maxSteps: "" }, unknown: [null, "原样"] }, scope: "missing-channel", updatedAt: "2099-01-01T00:00:00.000Z" })), null, 2) + "\n"
  const firstPut = await draftRequest(service, "PUT", { id: firstId, value: firstValue })
  assert.equal(firstPut.status, 200)
  assert.deepEqual(await firstPut.json(), { ok: true })
  const first = { id: firstId, value: firstValue, updatedAt: new Date(timestamp).toISOString() }
  timestamp += 1000
  const secondValue = draftValue({ updatedAt: "2000-01-01T00:00:00.000Z" })
  assert.equal((await draftRequest(service, "PUT", { id: secondId, value: secondValue })).status, 200)
  const second = { id: secondId, value: secondValue, updatedAt: new Date(timestamp).toISOString() }
  assert.deepEqual(await (await draftRequest(service)).json(), { drafts: [second, first] })
  timestamp += 1000
  const updatedValue = draftValue({ doc: { providers: {}, watermarks: { maxTurns: "" } } })
  assert.equal((await draftRequest(service, "PUT", { id: firstId, value: updatedValue })).status, 200)
  const updatedFirst = { id: firstId, value: updatedValue, updatedAt: new Date(timestamp).toISOString() }
  assert.deepEqual(await (await draftRequest(service)).json(), { drafts: [updatedFirst, second] })
  assert.equal((await draftRequest(service, "PUT", { id: firstId, value: "private-value" })).status, 400)
  assert.equal((await draftRequest(service, "DELETE", {})).status, 400)
  assert.deepEqual(await (await draftRequest(service)).json(), { drafts: [updatedFirst, second] })
  timestamp += 1000
  assert.equal((await draftRequest(service, "PUT", { id: restoredId, value: updatedValue })).status, 200)
  const restored = { id: restoredId, value: updatedValue, updatedAt: new Date(timestamp).toISOString() }
  const removed = await draftRequest(service, "DELETE", { id: firstId })
  assert.equal(removed.status, 200)
  assert.deepEqual(await removed.json(), { ok: true })
  assert.deepEqual(await (await draftRequest(service)).json(), { drafts: [restored, second] })
  assert.equal((await draftRequest(service, "DELETE", { id: firstId })).status, 200)
  assert.equal((await draftRequest(service, "DELETE", { id: randomUUID() })).status, 200)
  assert.deepEqual(await (await draftRequest(service)).json(), { drafts: [restored, second] })
  const equalValue = draftValue({ doc: { providers: {}, enabled: false } })
  assert.equal((await draftRequest(service, "PUT", { id: "a".repeat(16), value: equalValue })).status, 200)
  assert.equal((await draftRequest(service, "PUT", { id: "A_0-".repeat(20), value: equalValue })).status, 200)
})

test("草稿请求限制为 512 KiB，已声明和分块超限均不影响已有备份", async (context) => {
  const service = await fixture(context)
  const id = randomUUID()
  const limit = 512 * 1024
  const value = draftValue({ doc: { providers: {}, note: "草稿" } })
  const initialBody = JSON.stringify({ id, value })
  const exactBody = JSON.stringify({ id, value: value + " ".repeat(limit - Buffer.byteLength(initialBody)) })
  assert.equal(Buffer.byteLength(exactBody), limit)
  const accepted = await rawDraftRequest(service, { method: "PUT", headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(exactBody) }, chunks: [exactBody] })
  assert.equal(accepted.status, 200)
  const originalDrafts = await (await draftRequest(service)).json()
  assert.equal(originalDrafts.drafts[0].value, JSON.parse(exactBody).value)
  for (const method of ["PUT", "DELETE"]) {
    for (const declared of [true, false]) {
      const response = await rawDraftRequest(service, {
        method,
        headers: { Origin: "null", "Content-Type": "application/json", ...(declared ? { "Content-Length": limit + 1 } : { "Transfer-Encoding": "chunked" }) },
        chunks: [exactBody.slice(0, 128), exactBody.slice(128), " "],
      })
      assert.equal(response.status, 413)
      assert.equal(response.headers["cache-control"], "no-store")
      assert.ok(!response.body.includes(id))
    }
  }
  assert.deepEqual(await (await draftRequest(service)).json(), originalDrafts)
})

test("每个服务最多保留 16 个草稿，已满时允许更新及指定删除后的新增", async (context) => {
  let timestamp = Date.parse("2026-12-11T00:00:00.000Z")
  const service = await fixture(context, undefined, undefined, { now: () => timestamp })
  const ids = Array.from({ length: 16 }, () => randomUUID())
  for (const id of ids) {
    timestamp++
    assert.equal((await draftRequest(service, "PUT", { id, value: draftValue() })).status, 200)
  }
  const full = await (await draftRequest(service)).json()
  assert.equal(full.drafts.length, 16)
  const extraId = randomUUID()
  const rejected = await draftRequest(service, "PUT", { id: extraId, value: draftValue() })
  assert.equal(rejected.status, 409)
  assert.equal(rejected.headers.get("cache-control"), "no-store")
  assert.deepEqual(await (await draftRequest(service)).json(), full)
  timestamp++
  const updatedValue = draftValue({ scope: "other-channel" })
  assert.equal((await draftRequest(service, "PUT", { id: ids[0], value: updatedValue })).status, 200)
  const updated = await (await draftRequest(service)).json()
  assert.equal(updated.drafts.length, 16)
  assert.deepEqual(updated.drafts.slice(1), full.drafts.slice(0, -1))
  assert.equal(updated.drafts[0].value, updatedValue)
  assert.equal((await draftRequest(service, "DELETE", { id: ids[1] })).status, 200)
  assert.equal((await draftRequest(service, "PUT", { id: extraId, value: draftValue() })).status, 200)
  const finalDrafts = (await (await draftRequest(service)).json()).drafts
  assert.equal(finalDrafts.length, 16)
  assert.ok(finalDrafts.some((draft) => draft.id === extraId))
  assert.ok(!finalDrafts.some((draft) => draft.id === ids[1]))
})

test("草稿按最后备份的服务端时间在 24 小时到期，读取不续期且过期释放容量", async (context) => {
  const start = Date.parse("2026-12-11T00:00:00.000Z")
  const ttl = 24 * 60 * 60 * 1000
  let timestamp = start
  const service = await fixture(context, undefined, undefined, { now: () => timestamp })
  const ids = Array.from({ length: 16 }, () => randomUUID())
  for (const id of ids) assert.equal((await draftRequest(service, "PUT", { id, value: draftValue({ updatedAt: "2099-01-01T00:00:00.000Z" }) })).status, 200)
  timestamp = start + ttl - 1
  assert.equal((await (await draftRequest(service)).json()).drafts.length, 16)
  assert.equal((await draftRequest(service, "PUT", { id: ids[0], value: draftValue() })).status, 200)
  timestamp = start + ttl
  const newId = randomUUID()
  assert.equal((await draftRequest(service, "PUT", { id: newId, value: draftValue({ updatedAt: "2000-01-01T00:00:00.000Z" }) })).status, 200)
  const active = (await (await draftRequest(service)).json()).drafts
  assert.deepEqual(active.map((draft) => draft.id), [newId, ids[0]])
  timestamp = start + ttl * 2 - 1
  assert.deepEqual((await (await draftRequest(service)).json()).drafts.map((draft) => draft.id), [newId])
  timestamp++
  assert.deepEqual(await (await draftRequest(service)).json(), { drafts: [] })
})

test("条件删除不会误删其他标签页更新后的同 ID 草稿", async (context) => {
  const service = await fixture(context)
  const id = randomUUID()
  const original = draftValue()
  const changed = draftValue({ scope: "another-channel" })
  await draftRequest(service, "PUT", { id, value: original })
  await draftRequest(service, "PUT", { id, value: changed })
  assert.equal((await draftRequest(service, "DELETE", { id, expectedValue: original })).status, 409)
  assert.equal((await (await draftRequest(service)).json()).drafts[0].value, changed)
  assert.equal((await draftRequest(service, "DELETE", { id, expectedValue: 1 })).status, 400)
  assert.equal((await draftRequest(service, "DELETE", { id, expectedValue: changed })).status, 200)
  assert.deepEqual(await (await draftRequest(service)).json(), { drafts: [] })
})

test("草稿仅属当前服务内存，重启为空且异常响应不泄漏内部信息", async (context) => {
  const source = await readFile(new URL("../server/page-service.js", import.meta.url), "utf8")
  assert.ok(!/sessionStorage|localStorage|writeFile|appendFile|options\.set/.test(source))
  const first = await fixture(context)
  assert.equal((await draftRequest(first, "PUT", { id: randomUUID(), value: draftValue() })).status, 200)
  const second = await fixture(context)
  assert.deepEqual(await (await draftRequest(second)).json(), { drafts: [] })
  assert.equal((await (await draftRequest(first)).json()).drafts.length, 1)
  const port = first.server.address().port
  first.server.closeAllConnections()
  await new Promise((resolve) => first.server.close(resolve))
  const restarted = await fixture(context, undefined, undefined, { port })
  assert.deepEqual(await (await draftRequest(restarted)).json(), { drafts: [] })
  assert.notEqual(first.headers["X-Session-Rollover-Read"], restarted.headers["X-Session-Rollover-Read"])
  assert.equal((await draftRequest(restarted, "GET", undefined, first.headers)).status, 403)
  const unavailable = await fixture(context, undefined, undefined, { now: () => { throw new Error("/private/sensitive-path?token=private-value") } })
  for (const method of ["GET", "PUT", "DELETE"]) {
    const response = await draftRequest(unavailable, method, method === "GET" ? undefined : { id: randomUUID(), value: draftValue() })
    assert.equal(response.status, 503)
    assert.equal(response.headers.get("cache-control"), "no-store")
    assert.deepEqual(await response.json(), { error: "草稿备份暂时不可用。" })
  }
})

test("旧宿主退场期间遇到端口占用，待旧宿主释放后新宿主自动接管监听", async (context) => {
  const first = await startPageService({ port: 0, readLogs: async () => ({ entries: [], total: 0 }), readMetrics: async () => ({ entries: [], available: true }) })
  const port = first.address().port
  let firstClosed = false
  const closeFirst = () => {
    if (firstClosed) return Promise.resolve()
    firstClosed = true
    first.closeAllConnections()
    return new Promise((resolve) => first.close(resolve))
  }
  context.after(closeFirst)

  const manager = createPageServiceManager({
    port,
    start: (options) => startPageService({ ...options, readLogs: async () => ({ entries: [], total: 0 }), readMetrics: async () => ({ entries: [], available: true }) }),
    takeoverDelaysMs: [30, 80, 180, 400],
    watchdogMs: 0,
  })
  context.after(() => manager.stop())

  await manager.ensureStarted()
  assert.equal(manager.deferred, true)
  assert.equal(manager.server, null)

  await closeFirst()
  const deadline = Date.now() + 2000
  while (!manager.server && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  assert.ok(manager.server, "旧宿主退出后新宿主应自动接管端口")
  assert.equal(manager.deferred, false)
  const health = await fetch("http://127.0.0.1:" + port + "/health")
  assert.equal(health.status, 200)
  assert.deepEqual(await health.json(), { service: "magpie-session-rollover", version: 1 })
})

test("旧宿主在健康检查瞬间退场时自动重试绑定，若被其他程序占用则立即报错", async () => {
  let attempts = 0
  const fakeServer = { close() {}, closeAllConnections() {} }
  const retrying = createPageServiceManager({
    port: 3491,
    retryDelaysMs: [10, 20],
    watchdogMs: 0,
    start: async () => {
      attempts++
      if (attempts === 1) throw Object.assign(new Error("Failed to start server. Is port 3491 in use?"), { code: "EADDRINUSE" })
      return fakeServer
    },
    probe: async () => ({ ok: false, reachable: false }),
  })
  const started = await retrying.ensureStarted()
  assert.equal(started, fakeServer)
  assert.equal(attempts, 2)
  retrying.stop()

  let conflictAttempts = 0
  const conflicting = createPageServiceManager({
    port: 3491,
    retryDelaysMs: [10, 20],
    watchdogMs: 0,
    start: async () => {
      conflictAttempts++
      throw Object.assign(new Error("Failed to start server. Is port 3491 in use?"), { code: "EADDRINUSE" })
    },
    probe: async () => ({ ok: false, reachable: true }),
  })
  await assert.rejects(() => conflicting.ensureStarted(), /3491/)
  assert.equal(conflictAttempts, 1)
  conflicting.stop()
})

test("插件入口仅导出单个宿主函数，避免宿主误调辅助函数", async () => {
  const entry = await import("../page-service.js")
  assert.deepEqual(Object.keys(entry), ["SessionRolloverPage"])
  const service = await import("../server/page-service.js")
  assert.deepEqual(Object.keys(service), ["createPageServiceManager", "probePageServiceHealth", "startPageService"])
})
