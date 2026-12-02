(function () {
  "use strict"

  function connectBridge() {
    var pending = new Map()
    var themed = []
    var nextId = 0
    function call(method, params) {
      return new Promise(function (resolve, reject) {
        var id = "session-rollover:" + ++nextId
        var timer = setTimeout(function () { pending.delete(id); reject(new Error("Magpie 页面连接超时，请重新打开插件页。")) }, 10000)
        pending.set(id, { resolve: resolve, reject: reject, timer: timer })
        parent.postMessage({ magpie: 1, id: id, method: method, params: params }, "*")
      })
    }
    var api = {
      theme: null,
      onTheme: function (callback) { themed.push(callback) },
      read: function (name, params) { return call("read", { name: name, params: params }) },
      options: {
        get: function () { return call("options.get") },
        set: function (options) { return call("options.set", { options: options }) },
      },
    }
    addEventListener("message", function (event) {
      if (event.source !== parent || !event.data || event.data.magpie !== 1) return
      var message = event.data
      if (message.event === "theme" && message.data) {
        api.theme = message.data
        themed.forEach(function (callback) { callback(message.data) })
        return
      }
      var request = pending.get(message.id)
      if (!request) return
      clearTimeout(request.timer)
      pending.delete(message.id)
      if (message.error) request.reject(new Error(String(message.error)))
      else request.resolve(message.result)
    })
    api.ready = call("hello").then(function (theme) { api.theme = theme; return theme })
    return api
  }

  var appLoaded = false

  function loadApp() {
    if (appLoaded) return
    appLoaded = true
    var script = document.createElement("script")
    script.src = "app.js"
    script.onerror = function () {
      var status = document.getElementById("serviceHealthLabel")
      if (status) status.textContent = "页面脚本加载失败"
      var badge = document.getElementById("serviceHealth")
      if (badge) badge.dataset.state = "offline"
      var footer = document.getElementById("footerStatus")
      if (footer) footer.textContent = "页面脚本加载失败，请重新打开插件页。"
    }
    document.body.appendChild(script)
  }

  function waitFor(promise, timeoutMs, message) {
    return new Promise(function (resolve, reject) {
      var timer = setTimeout(function () { reject(new Error(message)) }, timeoutMs)
      Promise.resolve(promise).then(
        function (value) { clearTimeout(timer); resolve(value) },
        function (error) { clearTimeout(timer); reject(error) },
      )
    })
  }

  async function start() {
    var onService = Boolean(document.querySelector('meta[name="session-rollover-service"]'))
    if (onService) {
      if (!globalThis.magpie && parent !== globalThis) globalThis.magpie = connectBridge()
      loadApp()
      return
    }
    if (!globalThis.magpie || !globalThis.magpie.ready) { loadApp(); return }
    try {
      await waitFor(globalThis.magpie.ready, 5000, "Magpie 页面桥接连接超时。")
      var base = globalThis.magpie.service
      if (!base) {
        var host = location.hostname.toLowerCase().replace(/^\[|\]$/g, "")
        if (host && host !== "localhost" && !host.endsWith(".localhost") && host !== "::1" && !/^127\./.test(host)) throw new Error("当前 Magpie 不支持远程日志服务，请升级后重开插件页。")
        base = "http://127.0.0.1:3491/"
      }
      var target = new URL("index.html", base)
      if (!["http:", "https:"].includes(target.protocol)) throw new Error("日志服务地址无效。")
      setTimeout(function () {
        globalThis.sessionRolloverServiceError = "后台服务页面跳转超时，已回退加载当前页面。"
        loadApp()
      }, 5000)
      location.replace(target.href)
    } catch (error) {
      globalThis.sessionRolloverServiceError = error.message
      loadApp()
    }
  }

  start()
})()
