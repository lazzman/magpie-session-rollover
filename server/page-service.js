import { createServer } from "node:http"
import { readFile, stat } from "node:fs/promises"
import { randomBytes, timingSafeEqual } from "node:crypto"
import { readDiagnosticLogs } from "./diagnostics.js"
import { readRequestMetrics } from "./request-metrics.js"

const pageRoot = new URL("../page/", import.meta.url)
const assets = new Map([
  ["/app.js", ["app.js", "text/javascript; charset=utf-8"]],
  ["/draft-storage.js", ["draft-storage.js", "text/javascript; charset=utf-8"]],
  ["/start.js", ["start.js", "text/javascript; charset=utf-8"]],
  ["/style.css", ["style.css", "text/css; charset=utf-8"]],
  ["/icon.svg", ["icon.svg", "image/svg+xml"]],
])
const draftBodyLimit = 512 * 1024
const draftLimit = 16
const draftTtlMs = 24 * 60 * 60 * 1000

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

function isDraftObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function isValidDraftValue(value) {
  if (typeof value !== "string") return false
  try {
    const draft = JSON.parse(value)
    if (!isDraftObject(draft) || draft.version !== 1 || typeof draft.base !== "string" || !isDraftObject(draft.doc) || !isDraftObject(draft.doc.providers)) return false
    if (typeof draft.scope !== "string" || typeof draft.updatedAt !== "string") return false
    const base = JSON.parse(draft.base)
    return isDraftObject(base) && isDraftObject(base.providers)
  } catch {
    return false
  }
}

function readDraftBody(request) {
  return new Promise((resolve, reject) => {
    request.once("error", reject)
    if (Number(request.headers["content-length"]) > draftBodyLimit) {
      request.resume()
      reject(Object.assign(new Error("Draft body too large"), { status: 413 }))
      return
    }
    let size = 0
    const chunks = []
    request.on("data", (chunk) => {
      if (size > draftBodyLimit) return
      size += chunk.length
      if (size > draftBodyLimit) {
        chunks.length = 0
        reject(Object.assign(new Error("Draft body too large"), { status: 413 }))
      } else {
        chunks.push(chunk)
      }
    })
    request.once("end", () => {
      if (size > draftBodyLimit) return
      try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))) }
      catch { reject(Object.assign(new Error("Invalid draft body"), { status: 400 })) }
    })
  })
}

export async function startPageService({ port = 3491, readLogs = readDiagnosticLogs, readMetrics = readRequestMetrics, now = Date.now } = {}) {
  const token = randomBytes(24).toString("hex")
  const tokenBuf = Buffer.from(token, "utf8")
  let boundPort = port
  let pendingRead
  const staticCache = new Map()
  const drafts = new Map()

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
    if (url.pathname === "/api/drafts") {
      response.setHeader("Access-Control-Allow-Origin", caller || origin)
      response.setHeader("Vary", "Origin")
      if (request.method === "OPTIONS") {
        if (request.url.includes("?")) return json(response, 400, { error: "草稿接口不接受查询参数。" })
        response.setHeader("Access-Control-Allow-Methods", "GET, PUT, DELETE")
        response.setHeader("Access-Control-Allow-Headers", "Content-Type, X-Session-Rollover-Read")
        response.writeHead(204)
        return response.end()
      }
      if (!["GET", "PUT", "DELETE"].includes(request.method)) return json(response, 405, { error: "草稿接口仅允许读取、备份或移除指定草稿。" })
      if (!isValidToken(request.headers["x-session-rollover-read"], tokenBuf)) return json(response, 403, { error: "请从配置面板访问草稿。" })
      if (request.url.includes("?")) return json(response, 400, { error: "草稿接口不接受查询参数。" })
      try {
        const body = request.method === "GET" ? null : await readDraftBody(request)
        if (request.method !== "GET" && (!isDraftObject(body) || typeof body.id !== "string" || !/^[a-zA-Z0-9_-]{16,80}$/.test(body.id))) return json(response, 400, { error: "草稿标识无效。" })
        if (request.method === "PUT" && !isValidDraftValue(body.value)) return json(response, 400, { error: "草稿备份格式无效。" })
        const timestamp = now()
        for (const [id, draft] of drafts) {
          if (Date.parse(draft.updatedAt) <= timestamp - draftTtlMs) drafts.delete(id)
        }
        if (request.method === "GET") return json(response, 200, { drafts: Array.from(drafts.values()).reverse().sort((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt)) })
        if (request.method === "DELETE") {
          if (body.expectedValue !== undefined && typeof body.expectedValue !== "string") return json(response, 400, { error: "草稿版本无效。" })
          if (drafts.has(body.id) && body.expectedValue !== undefined && drafts.get(body.id).value !== body.expectedValue) return json(response, 409, { error: "草稿已在其他页面更新，请重新读取后操作。" })
          drafts.delete(body.id)
          return json(response, 200, { ok: true })
        }
        if (!drafts.has(body.id) && drafts.size >= draftLimit) return json(response, 409, { error: "草稿备份已达上限，请先移除不需要的草稿。" })
        const draft = { id: body.id, value: body.value, updatedAt: new Date(timestamp).toISOString() }
        drafts.delete(body.id)
        drafts.set(body.id, draft)
        return json(response, 200, { ok: true })
      } catch (error) {
        if (error?.status === 413) return json(response, 413, { error: "草稿请求不能超过 512 KiB。" })
        if (error?.status === 400) return json(response, 400, { error: "草稿请求格式无效。" })
        return json(response, 503, { error: "草稿备份暂时不可用。" })
      }
    }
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
  server.once("close", () => drafts.clear())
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
