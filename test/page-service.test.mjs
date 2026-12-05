import test from "node:test"
import assert from "node:assert/strict"
import { request } from "node:http"
import { startPageService, createPageServiceManager } from "../server/page-service.js"

async function fixture(context, readLogs, readMetrics = async () => ({ entries: [], available: true })) {
  const server = await startPageService({ port: 0, readLogs, readMetrics })
  context.after(() => { server.closeAllConnections(); return new Promise((resolve) => server.close(resolve)) })
  const base = "http://127.0.0.1:" + server.address().port
  const page = await fetch(base + "/")
  const html = await page.text()
  const token = html.match(/name="session-rollover-token" content="([^"]+)"/)[1]
  return { server, base, html, page, headers: { "X-Session-Rollover-Read": token } }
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
})
