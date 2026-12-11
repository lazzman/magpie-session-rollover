(function () {
  "use strict"

  globalThis.createRolloverDraftStorage = function (key) {
    var token = document.querySelector('meta[name="session-rollover-token"]')
    if (token) {
      var bytes = crypto.getRandomValues(new Uint8Array(16))
      var id = Array.from(bytes, function (value) { return value.toString(16).padStart(2, "0") }).join("")
      async function request(method, body) {
        var response = await fetch(new URL("api/drafts", location.href), {
          method: method,
          cache: "no-store",
          headers: { "X-Session-Rollover-Read": token.content, "Content-Type": "application/json" },
          body: body ? JSON.stringify(body) : undefined,
          signal: AbortSignal.timeout(5000),
        })
        if (!response.ok) {
          var error = new Error("草稿备份服务暂时不可用")
          error.status = response.status
          throw error
        }
        return response.json()
      }
      return {
        kind: "service",
        readAll: async function () { return (await request("GET")).drafts },
        write: function (value) { return request("PUT", { id: id, value: value }) },
        remove: async function (storedId, expectedValue) {
          try {
            await request("DELETE", { id: storedId || id, expectedValue: expectedValue })
            return true
          } catch (error) {
            if (error.status === 409 && typeof expectedValue === "string") return false
            throw error
          }
        },
      }
    }
    return {
      kind: "session",
      readAll: async function () {
        var value = sessionStorage.getItem(key)
        return value ? [{ id: key, value: value }] : []
      },
      write: async function (value) { sessionStorage.setItem(key, value) },
      remove: async function (storedId, expectedValue) {
        if (typeof expectedValue === "string" && sessionStorage.getItem(key) !== expectedValue) return false
        sessionStorage.removeItem(key)
        return true
      },
    }
  }
})()
