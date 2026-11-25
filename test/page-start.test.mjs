import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import vm from "node:vm"

const source = fs.readFileSync(new URL("../page/start.js", import.meta.url), "utf8")

async function startFixture({ service = "", host = "127.0.0.1", onService = false, framed = false } = {}) {
  const scripts = []
  const sent = []
  let listener
  let destination
  const parent = { postMessage: (message) => sent.push(message) }
  const sandbox = {
    URL, Map, Promise, Error, setTimeout, clearTimeout,
    location: { hostname: host, replace: (url) => { destination = url } },
    document: {
      querySelector: () => onService ? {} : null,
      createElement: () => ({}),
      body: { appendChild: (script) => scripts.push(script.src) },
      getElementById: () => ({}),
    },
    addEventListener: (name, callback) => { if (name === "message") listener = callback },
  }
  if (!onService) sandbox.magpie = { ready: Promise.resolve({}), service }
  sandbox.parent = framed ? parent : sandbox
  vm.runInNewContext(source, sandbox)
  await new Promise((resolve) => setImmediate(resolve))
  return { sandbox, scripts, sent, listener, parent, destination }
}

test("启动使用宿主远程转发地址，不把手机端转向自己的回环端口", async () => {
  const remote = await startFixture({ service: "https://magpie.example/plugin/token/_magpie/service/", host: "magpie.example" })
  assert.equal(remote.destination, "https://magpie.example/plugin/token/_magpie/service/index.html")
  const local = await startFixture()
  assert.equal(local.destination, "http://127.0.0.1:3491/index.html")
  const unsupported = await startFixture({ host: "magpie.example" })
  assert.equal(unsupported.destination, undefined)
  assert.deepEqual(unsupported.scripts, ["app.js"])
  assert.match(unsupported.sandbox.sessionRolloverServiceError, /不支持远程/)
})

test("服务页面桥接只接收父窗口消息，错误有界且配置保存仍经宿主", async () => {
  const fixture = await startFixture({ onService: true, framed: true })
  const hello = fixture.sent[0]
  fixture.listener({ source: {}, data: { magpie: 1, id: hello.id, result: { dark: true } } })
  fixture.listener({ source: fixture.parent, data: { magpie: 1, id: hello.id, result: { dark: false } } })
  const theme = await fixture.sandbox.magpie.ready
  assert.equal(theme.dark, false)
  const pending = fixture.sandbox.magpie.options.set({ log: true })
  const save = fixture.sent.at(-1)
  assert.equal(save.method, "options.set")
  assert.equal(save.params.options.log, true)
  fixture.listener({ source: fixture.parent, data: { magpie: 1, id: save.id, error: "保存被拒绝" } })
  await assert.rejects(pending, /保存被拒绝/)
  assert.deepEqual(fixture.scripts, ["app.js"])
})
