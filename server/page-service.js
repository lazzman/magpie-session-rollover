import { createServer } from "node:http"
import { readFile } from "node:fs/promises"
import { randomBytes } from "node:crypto"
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

export async function startPageService({ port = 3491, readLogs = readDiagnosticLogs, readMetrics = readRequestMetrics } = {}) {
  const token = randomBytes(24).toString("hex")
  let pendingRead
  const server = createServer(async (request, response) => {
    response.setHeader("Cache-Control", "no-store")
    response.setHeader("X-Content-Type-Options", "nosniff")
    response.setHeader("Referrer-Policy", "no-referrer")
    const authority = "127.0.0.1:" + server.address().port
    const origin = "http://" + authority
    const caller = request.headers.origin
    if (![authority, "localhost:" + server.address().port].includes(request.headers.host)) return json(response, 403, { error: "禁止非本机访问。" })
    if (caller && caller !== "null" && caller !== origin && caller !== "http://localhost:" + server.address().port) return json(response, 403, { error: "禁止跨站读取。" })
    let url
    try { url = new URL(request.url, origin) } catch { return json(response, 400, { error: "请求地址无效。" }) }
    if (url.pathname === "/health" && request.method === "GET") {
      response.setHeader("Access-Control-Allow-Origin", caller || origin)
      response.setHeader("Vary", "Origin")
      return json(response, 200, { service: "magpie-session-rollover", version: 1 })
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
      if (request.headers["x-session-rollover-read"] !== token) return json(response, 403, { error: "请从日志面板读取。" })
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
    if (request.method !== "GET") return json(response, 405, { error: "页面服务仅允许读取。" })
    try {
      if (url.pathname === "/" || url.pathname === "/index.html") {
        const source = await readFile(new URL("index.html", pageRoot), "utf8")
        const html = source.replace('<script src="_magpie/bridge.js"></script>', '<meta name="session-rollover-service" content="1"><meta name="session-rollover-token" content="' + token + '">')
        response.setHeader("Content-Type", "text/html; charset=utf-8")
        response.setHeader("Content-Security-Policy", "sandbox allow-scripts; default-src 'none'; script-src 'self' " + origin + "; style-src 'self' " + origin + " 'unsafe-inline'; connect-src 'self' " + origin + "; img-src 'self' " + origin + "; font-src 'self' " + origin)
        return response.end(html)
      }
      const asset = assets.get(url.pathname)
      if (!asset) return json(response, 404, { error: "资源不存在。" })
      response.setHeader("Content-Type", asset[1])
      response.end(await readFile(new URL(asset[0], pageRoot)))
    } catch { json(response, 500, { error: "页面暂时不可用。" }) }
  })
  await new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(port, "127.0.0.1", () => { server.removeListener("error", reject); resolve() })
  })
  return server
}
