import { createServer } from "node:http"
import { readFile, stat } from "node:fs/promises"
import { randomBytes, timingSafeEqual } from "node:crypto"
import { readDiagnosticLogs } from "./diagnostics.js"
import { readRequestMetrics } from "./request-metrics.js"

const pageRoot = new URL("../page/", import.meta.url)
const assets = new Map([
  ["/app.js", ["app.js", "text/javascript; charset=utf-8"]],
  ["/start.js", ["start.js", "text/javascript; charset=utf-8"]],
  ["/style.css", ["style.css", "text/css; charset=utf-8"]],
  ["/icon.svg", ["icon.svg", "image/svg+xml"]],
])

function json(response, status, value) {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" })
  response.end(JSON.stringify(value))
}

function isLoopbackOrigin(caller) {
  if (typeof caller !== "string" || !caller) return false
  try {
    const parsed = new URL(caller)
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "")
    return host === "127.0.0.1" || host === "localhost" || host === "::1" || host.endsWith(".localhost")
  } catch {
    return false
  }
}

function isValidToken(provided, expectedBuf) {
  if (typeof provided !== "string" || !provided) return false
  const providedBuf = Buffer.from(provided, "utf8")
  if (providedBuf.length !== expectedBuf.length) return false
  return timingSafeEqual(providedBuf, expectedBuf)
}

export async function startPageService({ port = 3491, readLogs = readDiagnosticLogs, readMetrics = readRequestMetrics } = {}) {
  const token = randomBytes(24).toString("hex")
  const tokenBuf = Buffer.from(token, "utf8")
  let boundPort = port
  let pendingRead
  const staticCache = new Map()

  async function readCachedStatic(filename, transform = null) {
    const fileUrl = new URL(filename, pageRoot)
    const info = await stat(fileUrl)
    const cached = staticCache.get(filename)
    if (cached && cached.size === info.size && cached.mtimeMs === info.mtimeMs) {
      return cached.body
    }
    const raw = transform ? transform(await readFile(fileUrl, "utf8")) : await readFile(fileUrl)
    staticCache.set(filename, { size: info.size, mtimeMs: info.mtimeMs, body: raw })
    return raw
  }

  const server = createServer(async (request, response) => {
    response.setHeader("Cache-Control", "no-store")
    response.setHeader("X-Content-Type-Options", "nosniff")
    response.setHeader("Referrer-Policy", "no-referrer")
    const activePort = server.address()?.port ?? boundPort
    const authority = "127.0.0.1:" + activePort
    const origin = "http://" + authority
    const localhostOrigin = "http://localhost:" + activePort
    const caller = request.headers.origin
    if (![authority, "localhost:" + activePort].includes(request.headers.host)) return json(response, 403, { error: "禁止非本机访问。" })
    let url
    try { url = new URL(request.url, origin) } catch { return json(response, 400, { error: "请求地址无效。" }) }
    const sameServiceOrigin = !caller || caller === "null" || caller === origin || caller === localhostOrigin
    if (url.pathname === "/health" && request.method === "GET") {
      if (!sameServiceOrigin && !isLoopbackOrigin(caller)) return json(response, 403, { error: "禁止跨站读取。" })
      response.setHeader("Access-Control-Allow-Origin", caller || origin)
      response.setHeader("Vary", "Origin")
      return json(response, 200, { service: "magpie-session-rollover", version: 1 })
    }
    if (!sameServiceOrigin) return json(response, 403, { error: "禁止跨站读取。" })
    if (url.pathname === "/api/diagnostics") {
      response.setHeader("Access-Control-Allow-Origin", caller || origin)
      response.setHeader("Vary", "Origin")
      if (request.method === "OPTIONS") {
        response.setHeader("Access-Control-Allow-Methods", "GET")
        response.setHeader("Access-Control-Allow-Headers", "X-Session-Rollover-Read")
        response.writeHead(204)
        return response.end()
      }
      if (request.method !== "GET") return json(response, 405, { error: "日志接口仅允许读取。" })
      if (!isValidToken(request.headers["x-session-rollover-read"], tokenBuf)) return json(response, 403, { error: "请从日志面板读取。" })
      if (url.search) return json(response, 400, { error: "日志接口不接受文件路径或查询参数。" })
      try {
        if (!pendingRead) pendingRead = Promise.allSettled([Promise.resolve().then(readLogs), Promise.resolve().then(readMetrics)]).then(([logs, metrics]) => {
          if (logs.status === "rejected" && metrics.status === "rejected") throw new Error("unavailable")
          return {
            ...(logs.status === "fulfilled" ? logs.value : { entries: [], total: 0, diagnosticError: "诊断日志读取失败；请求表现仍可查看。" }),
            performance: metrics.status === "fulfilled" ? metrics.value : { entries: [], available: false, error: "已完成请求记录读取失败；折叠日志仍可查看。" },
          }
        }).finally(() => { pendingRead = undefined })
        return json(response, 200, await pendingRead)
      } catch { return json(response, 503, { error: "日志读取失败，请检查 Magpie 日志文件的访问权限。" }) }
    }
    if (request.method !== "GET" && request.method !== "HEAD") return json(response, 405, { error: "页面服务仅允许读取。" })
    try {
      if (url.pathname === "/" || url.pathname === "/index.html") {
        const html = await readCachedStatic("index.html", (source) =>
          source.replace('<script src="_magpie/bridge.js"></script>', '<meta name="session-rollover-service" content="1"><meta name="session-rollover-token" content="' + token + '">'),
        )
        response.setHeader("Content-Type", "text/html; charset=utf-8")
        response.setHeader("Content-Security-Policy", "sandbox allow-scripts; default-src 'none'; script-src 'self' " + origin + "; style-src 'self' " + origin + " 'unsafe-inline'; connect-src 'self' " + origin + "; img-src 'self' " + origin + "; font-src 'self' " + origin)
        if (request.method === "HEAD") return response.end()
        return response.end(html)
      }
      const asset = assets.get(url.pathname)
      if (!asset) return json(response, 404, { error: "资源不存在。" })
      response.setHeader("Content-Type", asset[1])
      if (request.method === "HEAD") return response.end()
      response.end(await readCachedStatic(asset[0]))
    } catch { json(response, 500, { error: "页面暂时不可用。" }) }
  })
  server.keepAliveTimeout = 2000
  await new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(port, "127.0.0.1", () => {
      server.removeListener("error", reject)
      boundPort = server.address()?.port ?? port
      resolve()
    })
  })
  return server
}

function isAddrInUseError(error) {
  return error?.code === "EADDRINUSE" || /EADDRINUSE|port\s+\d+\s+in use|address already in use/i.test(String(error?.message || ""))
}

export async function probePageServiceHealth(port = 3491, timeoutMs = 1000) {
  try {
    const response = await fetch("http://127.0.0.1:" + port + "/health", {
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    })
    let health = null
    try { health = await response.json() } catch {}
    return {
      ok: response.ok && health?.service === "magpie-session-rollover" && health?.version === 1,
      reachable: true,
    }
  } catch {
    return { ok: false, reachable: false }
  }
}

export function createPageServiceManager({
  port = 3491,
  start = startPageService,
  probe = probePageServiceHealth,
  retryDelaysMs = [150, 400, 900],
  takeoverDelaysMs = [300, 800, 2000, 5000],
  watchdogMs = 10000,
} = {}) {
  let server = null
  let deferred = false
  let pending = null
  let takeoverInFlight = false
  let closed = false
  let lifecycleHooked = false
  const retryTimers = new Set()
  let watchdog = null

  function clearBackgroundTimers() {
    for (const timer of retryTimers) clearTimeout(timer)
    retryTimers.clear()
    if (watchdog) {
      clearInterval(watchdog)
      watchdog = null
    }
  }

  function closeServer() {
    const owned = server
    server = null
    if (!owned) return
    try { owned.closeAllConnections?.() } catch {}
    try { owned.close() } catch {}
  }

  function onProcessExit() {
    closed = true
    clearBackgroundTimers()
    closeServer()
  }

  function attachLifecycle() {
    if (lifecycleHooked) return
    lifecycleHooked = true
    process.once("exit", onProcessExit)
  }

  function detachLifecycle() {
    if (!lifecycleHooked) return
    lifecycleHooked = false
    process.removeListener("exit", onProcessExit)
  }

  async function tryTakeover() {
    if (closed || server || takeoverInFlight) return Boolean(server)
    takeoverInFlight = true
    try {
      const startedServer = await start({ port })
      if (closed) {
        try { startedServer.closeAllConnections?.() } catch {}
        try { startedServer.close() } catch {}
        return false
      }
      server = startedServer
      deferred = false
      clearBackgroundTimers()
      attachLifecycle()
      return true
    } catch {
      return false
    } finally {
      takeoverInFlight = false
    }
  }

  function scheduleTakeover() {
    if (closed || server) return
    clearBackgroundTimers()
    for (const delay of takeoverDelaysMs) {
      const timer = setTimeout(() => {
        retryTimers.delete(timer)
        tryTakeover().catch(() => {})
      }, delay)
      timer.unref?.()
      retryTimers.add(timer)
    }
    if (watchdogMs > 0) {
      watchdog = setInterval(() => {
        if (closed || server) {
          clearBackgroundTimers()
          return
        }
        tryTakeover().catch(() => {})
      }, watchdogMs)
      watchdog.unref?.()
    }
  }

  async function startWithHandover() {
    let lastError
    for (let attempt = 0; attempt <= retryDelaysMs.length; attempt++) {
      if (closed) return null
      try {
        const startedServer = await start({ port })
        if (closed) {
          try { startedServer.closeAllConnections?.() } catch {}
          try { startedServer.close() } catch {}
          return null
        }
        server = startedServer
        deferred = false
        clearBackgroundTimers()
        attachLifecycle()
        return server
      } catch (error) {
        lastError = error
        if (!isAddrInUseError(error)) throw error
        const health = await probe(port)
        if (health.ok) {
          deferred = true
          scheduleTakeover()
          return null
        }
        if (health.reachable) throw error
        if (attempt < retryDelaysMs.length) {
          await new Promise((resolve) => setTimeout(resolve, retryDelaysMs[attempt]))
        }
      }
    }
    throw lastError
  }

  return {
    async ensureStarted() {
      if (server) return server
      if (deferred) {
        tryTakeover().catch(() => {})
        return null
      }
      if (!pending) {
        pending = startWithHandover().finally(() => { pending = null })
      }
      return pending
    },
    get server() { return server },
    get deferred() { return deferred },
    stop() {
      closed = true
      deferred = false
      clearBackgroundTimers()
      detachLifecycle()
      closeServer()
    },
  }
}
