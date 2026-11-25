import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import vm from "node:vm"
import { fileURLToPath } from "node:url"
import { DEFAULT_CONFIG, resolvePolicy, validatePolicy } from "../lib/config.js"

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

function loadPageLogic() {
  const src = fs.readFileSync(path.join(rootDir, "page/app.js"), "utf8")
  const sandbox = { globalThis: {}, console }
  vm.runInNewContext(src, sandbox)
  return sandbox.globalThis.SessionRolloverPageLogic
}

test("package.json 正确声明 magpie.page 与 providers:list 权限且静态资源完整存在", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, "package.json"), "utf8"))
  assert.equal(pkg.magpie.page.file, "page/index.html")
  assert.equal(pkg.magpie.page.icon, "page/icon.svg")
  assert.equal(pkg.magpie.page.titles.zh, "会话折叠")
  assert.ok(Array.isArray(pkg.magpie.permissions) && pkg.magpie.permissions.includes("providers:list"))
  assert.ok(pkg.files.includes("page"))

  for (const rel of ["page/index.html", "page/style.css", "page/app.js", "page/icon.svg"]) {
    assert.ok(fs.existsSync(path.join(rootDir, rel)), "缺失配置页文件: " + rel)
  }
})

test("page/app.js 默认值、自动推算水位、预设与后端配置校验保持严格一致", () => {
  const logic = loadPageLogic()
  assert.ok(logic, "应导出纯逻辑校验对象")
  assert.equal(logic.validateMergedPolicy(logic.mergePolicy(logic.DEFAULTS, null)), null)

  // 前端默认水位与后端 DEFAULT_CONFIG.watermarks 必须完全一致
  assert.deepEqual(
    JSON.parse(JSON.stringify(logic.DEFAULTS.watermarks)),
    JSON.parse(JSON.stringify(DEFAULT_CONFIG.watermarks))
  )
  assert.deepEqual(
    JSON.parse(JSON.stringify(logic.DEFAULTS.archive)),
    JSON.parse(JSON.stringify(DEFAULT_CONFIG.archive))
  )
  assert.deepEqual(
    [logic.DEFAULTS.watermarks.triggerTurns, logic.DEFAULTS.watermarks.chunkTurns],
    [18, 15],
  )
  assert.deepEqual(
    [logic.DEFAULTS.watermarks.triggerSteps, logic.DEFAULTS.watermarks.chunkSteps],
    [90, 75],
  )

  // 验证所有内置预设均合法、可反查命中且与后端校验一致
  for (const [name, preset] of Object.entries(logic.PRESETS)) {
    const merged = logic.mergePolicy(logic.DEFAULTS, { enabled: true, watermarks: preset })
    assert.equal(logic.validateMergedPolicy(merged), null, "预设 " + name + " 应合法")
    assert.equal(logic.matchPresetKey(merged.watermarks), name, "预设 " + name + " 应命中高亮状态")
    assert.equal(logic.isAdvancedWatermarksCustomized(merged.watermarks), false, "预设 " + name + " 不应标记为已自定义")
    const backend = resolvePolicy({ enabled: true, watermarks: preset })
    validatePolicy(backend, "preset." + name)
    assert.equal(backend.watermarks.maxTurns, preset.maxTurns)
    assert.equal(backend.watermarks.maxSteps, preset.maxSteps)
  }

  // 验证边界及常见上限自动推算值在前后端均合法
  for (const [maxTurns, maxSteps] of [
    [2, 2],
    [3, 3],
    [5, 10],
    [10, 50],
    [20, 100],
    [25, 120],
    [30, 150],
    [100, 500],
  ]) {
    const derived = logic.deriveWatermarksFromLimits(maxTurns, maxSteps)
    const merged = logic.mergePolicy(logic.DEFAULTS, { enabled: true, watermarks: derived })
    assert.equal(
      logic.validateMergedPolicy(merged),
      null,
      "自动推算上限 " + maxTurns + "/" + maxSteps + " 应合法"
    )
    assert.equal(
      logic.isAdvancedWatermarksCustomized(merged.watermarks),
      false,
      "自动推算上限 " + maxTurns + "/" + maxSteps + " 不应标记为已自定义"
    )
    const backend = resolvePolicy({ enabled: true, watermarks: derived })
    validatePolicy(backend, "derived." + maxTurns + "." + maxSteps)
    assert.equal(backend.watermarks.triggerTurns, derived.triggerTurns)
    assert.equal(backend.watermarks.triggerSteps, derived.triggerSteps)
  }

  // 自定义非预设上限应不命中预设按钮；仅当手动修改高级参数时才显示已自定义徽章
  const customDerived = logic.mergePolicy(logic.DEFAULTS, {
    watermarks: logic.deriveWatermarksFromLimits(25, 120),
  })
  assert.equal(logic.matchPresetKey(customDerived.watermarks), null)
  assert.equal(logic.isAdvancedWatermarksCustomized(customDerived.watermarks), false)

  const customTweaked = logic.mergePolicy(logic.DEFAULTS, {
    watermarks: { triggerTurns: 15 },
  })
  assert.equal(logic.isAdvancedWatermarksCustomized(customTweaked.watermarks), true)

  const customStepMode = logic.mergePolicy(logic.DEFAULTS, {
    watermarks: { stepCountMode: "tool-calls" },
  })
  assert.equal(logic.isAdvancedWatermarksCustomized(customStepMode.watermarks), true)

  // 验证非法水位、清空数字框与非法步数算法被拦截
  const bad = logic.mergePolicy(logic.DEFAULTS, {
    watermarks: { maxTurns: 20, triggerTurns: 16, chunkTurns: 15, keepRecentTurns: 3 },
  })
  assert.ok(logic.validateMergedPolicy(bad), "chunkTurns 越界应返回中文错误")

  const emptyNum = logic.mergePolicy(logic.DEFAULTS, {
    watermarks: { maxTurns: NaN },
  })
  assert.ok(logic.validateMergedPolicy(emptyNum), "清空数字框 (NaN) 应返回中文错误")

  const badMode = logic.mergePolicy(logic.DEFAULTS, {
    watermarks: { stepCountMode: "unknown-mode" },
  })
  assert.ok(logic.validateMergedPolicy(badMode), "非法 stepCountMode 应返回中文错误")

  assert.deepEqual(Array.from(logic.parseListInput("codex, claude-code\nopencode")), ["codex", "claude-code", "opencode"])
})

test("渠道配置保留下拉选择入口，移除手动输入与添加按钮及其绑定", () => {
  const html = fs.readFileSync(path.join(rootDir, "page/index.html"), "utf8")
  const app = fs.readFileSync(path.join(rootDir, "page/app.js"), "utf8")
  const css = fs.readFileSync(path.join(rootDir, "page/style.css"), "utf8")
  assert.ok(html.includes('id="providerSelect"'), "下拉选择渠道入口应保留")
  assert.ok(html.includes('id="removeProviderBtn"'), "已有渠道配置仍应允许移除")
  assert.ok(html.includes("从上方选择渠道"), "应说明选择渠道后直接配置的路径")
  for (const removed of ["customProviderInput", "addProviderBtn", "manual-provider-row"]) {
    assert.ok(![html, app, css].some((source) => source.includes(removed)), "不应残留手动添加入口或引用：" + removed)
  }
})

test("页面所有下拉框复用统一容器和箭头，保留原生选择控件", () => {
  const html = fs.readFileSync(path.join(rootDir, "page/index.html"), "utf8")
  const css = fs.readFileSync(path.join(rootDir, "page/style.css"), "utf8")
  const selects = Array.from(html.matchAll(/<select\b[^>]*id="([^"]+)"/g), (match) => match[1])
  const wrappedSelects = Array.from(html.matchAll(
    /<div class="select-wrap">\s*<select\b[^>]*id="([^"]+)"[^>]*>[\s\S]*?<\/select>\s*<svg class="chevron"[^>]*aria-hidden="true"[^>]*>/g,
  ), (match) => match[1])
  assert.deepEqual(selects, ["providerSelect", "wmStepCountMode", "anthTurnMode"])
  assert.deepEqual(wrappedSelects, selects, "所有下拉框应使用相同的装饰箭头而非系统默认外观")
  assert.match(css, /\.scope-bar > \.select-wrap\s*\{\s*flex: 1 1 260px;/, "渠道栏的横向伸展不应影响纵向表单字段的高度")
})

test("page/index.html 包含概念速览、折叠高级微调区及 app.js 引用的全部 DOM 元素 ID", () => {
  const html = fs.readFileSync(path.join(rootDir, "page/index.html"), "utf8")
  const app = fs.readFileSync(path.join(rootDir, "page/app.js"), "utf8")
  const css = fs.readFileSync(path.join(rootDir, "page/style.css"), "utf8")
  const referencedIds = new Set()
  for (const match of app.matchAll(/\$\("([A-Za-z0-9_-]+)"\)/g)) {
    referencedIds.add(match[1])
  }
  assert.ok(referencedIds.size >= 30, "应绑定足够的配置控件 ID")
  for (const id of referencedIds) {
    assert.ok(html.includes('id="' + id + '"'), "page/index.html 缺失元素 id=" + id)
  }
  assert.ok(html.includes('class="concept-guide"'), "page/index.html 应包含一轮/一步概念速览卡")
  assert.ok(html.includes('id="wmAdvancedPanel"'), "page/index.html 应将高级水位微调参数默认折叠")
  for (const mode of ["omit-inline", "omit", "keep"]) {
    assert.ok(
      html.includes('name="archiveMediaMode" value="' + mode + '"'),
      "page/index.html 应提供归档媒体策略 " + mode,
    )
  }
  const bridgeIdx = html.indexOf('<script src="_magpie/bridge.js"></script>')
  const appIdx = html.indexOf('<script src="app.js"')
  assert.ok(bridgeIdx >= 0, "page/index.html 必须显式引入 _magpie/bridge.js")
  assert.ok(appIdx > bridgeIdx, "page/index.html 必须在 app.js 之前引入 _magpie/bridge.js")
  assert.ok(css.includes("prefers-reduced-motion: no-preference"), "动效应尊重系统减少动态效果设置")
  assert.ok(css.includes("details::details-content"), "高级选项应在支持的浏览器中平滑展开")
  assert.ok(css.includes(".meter-track > span"), "水位预览的刻度变化应有连续反馈")
  assert.ok(app.includes('setAttribute("aria-busy", "true")'), "保存状态应传达给辅助技术")
})
