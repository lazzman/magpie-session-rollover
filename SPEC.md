# 技术规格说明（SPEC）

## 1. 背景与设计目标

部分上游渠道会对单个会话施加硬性上限（例如最多 **20 轮对话**、**100 个执行步骤**），超限后直接返回类似 `400 session_turn_limit_exceeded` 的不可重试错误，迫使 Codex / Claude Code 等客户端执行 `/new` 中断对话。

本插件（`magpie-middleware-session-rollover`）在 Magpie 网关的同步 `moejs` 中间件层实现「**无损文本/执行记录分代折叠 + 压缩感知分代轮换**」：

1. **职责边界清晰**：何时压缩文字与执行记录由客户端（手动 `/compact` 或自动压缩）决定；默认只省略已归档旧轮次的内联多模态字节，保留可读路径/外链/文件标识及占位说明。策略可按渠道改为完整保留媒体。整个过程不增加模型调用与网络往返。
2. **最大化 Prompt Cache 命中率**：拒绝逐轮漂移的滑动窗口，采用严格只依赖前缀的**确定性增量分代封箱**，同一分代内归档前缀与会话键字节级不变。
3. **无感配合客户端手动/自动压缩**：支持 Codex 远端加密 `compaction` 屏障、本地文本 `/compact` 摘要，以及未知自定义格式的会话重置识别，压缩完成后自动切出满血新会话键。
4. **精准渠道隔离与 Fail-Open**：支持按 `provider` / 路由组 / Fallback 精确启用，未命中渠道完全原样透传；任何未预期异常均 fail-open，绝不阻断模型请求。

---

## 2. 确定性无损分代折叠算法

### 2.1 输入规约

各协议适配器将请求拆分为三段：

1. **固定前缀（`fixedPrefix`）**：前置 `system` / `developer` 指令；在 Codex Responses 中还包含最后一个加密 `compaction` 屏障及其之前的全部条目。固定前缀永不参与折叠。
2. **逻辑轮次流（`turns`）**：每个逻辑轮次由起始 `user` 消息和内部若干原子片段（`segments`）组成：
   - `text`：普通文本/解说/开发指令消息；在默认 `stepCountMode = "model-turns"` 精准计数模式下，连续的独立 `assistant` 回复合并计为 `stepCount = 1`（开发指令等非模型消息仍为 `0`），在 `tool-calls` 模式下为 `0`。
   - `step_batch`：闭合的工具调用批次（支持顺序与并发工具调用，确保所有 `call_id` / `tool_use_id` / `tool_call_id` 完整配对，`closed = true`）；在 `model-turns` 模式下按批次内被工具输出隔开的连续模型输出段数计数（紧贴前置的 `reasoning` + `assistant` 解说 + 并发多工具调用合并计为 `1` 段），在 `tool-calls` 模式下按工具调用条数计数。
   - `open_step`：尾端尚未收到输出的未闭合工具调用（`closed = false`，永不折叠）。
3. **压缩指纹输入**：用户首轮文本序列、加密 `compaction` 负载列表与基础会话键。

### 2.2 阶段 1：整轮确定性分代封箱

当 `visibleTurns < triggerTurns` 且 `visibleSteps < triggerSteps` 时，请求 **100% 原样透传**（代际标签 `g0t0s0`）。

当触及水位后，按以下确定性规则从左向右封箱：

1. **整轮轮次触发（`archiveChunks.length + remainingTurns >= triggerTurns`）**：
   - 槽位 `k = archiveChunks.length` 的封箱轮数上限为：
     `slotLimit(k) = max(1, min(chunkTurns, triggerTurns - keepRecentTurns - k))`
   - 由于触发时必有 `remainingTurns >= triggerTurns - k >= slotLimit(k) + keepRecentTurns`，封箱边界 **完全独立于尾部总轮数 `N`**，保证同一分代内所有后续轮次产生字节级一致的归档前缀。
   - 若配置了 `maxArchiveBytes > 0`，在至少封入 1 轮的前提下按字节软上限提前截断，该截断同样只依赖前缀。
2. **二次合并（Super-Epoch Merge）**：
   - 当归档块数量达到 `maxArchiveChunks` 且仍超出水位时：
     - 若 `archiveChunks.length >= 2`，将已有全部归档块合并为 1 个超代归档块，`superEpoch += 1`；
     - 若 `maxArchiveChunks === 1`，先封出新块再与现有归档块合并，`superEpoch += 1`。
   - 从而保证即使无限轮对话不压缩，可见轮次也永远严格低于 `triggerTurns`。
3. **步数触发的整轮封箱（`visibleSteps >= triggerSteps`）**：
   - 整轮归档块在 `model-turns` 模式下附带 1 条 `assistant` 确认回复，因此规划器将每个归档块按 `archiveChunkStepCost = 1` 精确计入 `visibleSteps`（`tool-calls` 模式下为 `0`）。
   - 从 `cursor` 向右累加 `turn.stepCount`，在累计值不超过 `chunkSteps` 的前提下找到边界轮 `boundaryIdx`；仅当被封整轮的总步数严格大于 `archiveChunkStepCost` 时才执行整轮封箱，否则交由阶段 2 折叠单轮内工具步骤。该切分点只依赖前缀步数分布，同样满足前缀缓存不变性。

### 2.3 阶段 2：单轮内闭合步骤分代封箱

当单轮突发大量工具调用（如单轮 80~200 步，或 Anthropic `user-messages` 模式下单轮含 20+ 条 `tool_result` 消息）时：

- 保留该轮原始 `user` 提示词不动；
- 按前缀方向封入完整闭合的 `step_batch` 直到达到 `chunkSteps`（或 `chunkTurns`），并将只读归档文本 `<archived_tool_steps>`（及提取出的多模态附件）追加到该轮 `user` 消息的内容块尾部；
- 该设计在 Responses、Anthropic、Chat 三种协议下均满足：
  - **不增加任何额外用户轮次**；
  - **不破坏严格的 `user / assistant` 角色交替**；
  - **按 `archive.media` 策略保留、转成占位或仅省略内联字节的多模态附件**；
  - **绝不拆散并行工具调用对，绝不触碰未闭合尾步**。

### 2.4 代际标签与无碰撞性

规划器输出三元组代际标签 `g{superEpoch}t{turnEpoch}s{stepEpoch}`（例如 `g0t1s0`、`g0t0s1`、`g1t2s0`），确保整轮折叠、轮内步骤折叠与二次合并之间的每一次结构跃迁都拥有互不碰撞的代际标识。

---

## 3. 手动/自动压缩分代机制

客户端压缩在三个阶段与本插件协同：

1. **压缩触发前夕**：本地摘要请求本身携带的文字与执行记录经过无损折叠后以低轮次发往上游，避免在压缩前夕先撞 `session_turn_limit_exceeded`；内联媒体则遵循 `archive.media`（默认省略历史 Base64 字节）。
2. **压缩完成后的识别（三重互补信号）**：
   - **信号 1（Codex 远端加密压缩）**：检测 `input` 中 `type === "compaction"` / `compaction_summary` 条目；将其作为不可折叠屏障原样保留，并对全部密文负载做 SHA-256 短哈希，生成 `c{count}-{hash}` 作用域。`/responses/compact` 端点默认按水位折叠防撞限，按需可通过 `compaction.respectCompactEndpoint: true` 原样放行。
   - **信号 2（本地文本压缩摘要）**：剥离 `<environment_context>`、`# AGENTS.md instructions`、`<permissions instructions>` 等客户端引导模板噪声后，对首条实质性 `user` 消息匹配内置摘要特征（Claude Code、Codex、OpenCode、通用中英文摘要）及用户自定义 `compaction.summaryPatterns`。
   - **信号 3（有界内存 LRU 追踪）**：当同一 `moejs` 实例跨请求存活时，按 `(providerScope, baseSessionKey)` 维护最多 256 条会话起点记录；即使客户端使用未知自定义格式重写首轮摘要，只要 `originHash` 发生跳变即递增重置代数 `r{gen}-{originHash}`。
3. **纯无状态兜底模式**：将 `sessionKey.rotate` 设为 `"always-scoped"` 后，从首轮起会话键即绑定 `originHash`，即使不依赖内存态或关键词匹配，任何客户端压缩/重写首轮都会自动获得全新上游会话键；且未跨代未压缩时不会清洗 `reasoning`。

---

## 4. 协议适配细节

| 协议族 | 归档表现形式 | 工具配对保护 | 跨代清洗与特有能力 |
| :--- | :--- | :--- | :--- |
| **Codex Responses** (`responses` / `openai-responses`) | `user(input_text + 原生媒体)` + `assistant(output_text 确认)` | `function_call*`、`custom_tool_call*`、`local_shell_call*`、`apply_patch_call*`、`tool_search_*`、`computer_call*` 完整闭合批次 | 跨代剥离服务端 `item.id`（保留 `call_id`）、清理历史 `reasoning` 与嵌套 `encrypted_content`、移除 `previous_response_id`/`conversation`、保留 `compaction` 屏障与 `include` |
| **Anthropic Messages** (`anthropic` / `anthropic-messages`) | `user(text + 原生 image/document)` + `assistant(text 确认)` | 严格保证 `tool_use` 与紧随 `tool_result` 闭合，合并兜底确保 `user/assistant` 严格交替 | 归档时丢弃 `thinking.signature` 与 `redacted_thinking`；支持 `logical` / `user-messages` 两种轮次计数口径；可选轮换 `metadata.user_id`（兼容 JSON 与旧版下划线格式） |
| **OpenAI Chat** (`chat` / `chat-completions` / `openai-chat` / `openai-compatible`) | 无附件单段保留 `string`，含媒体或超字节分块转 `content` 数组 | 完整闭合 `assistant.tool_calls` + 全部 `role: "tool"`，并兼容旧版 `function_call` + `role: "function"` | 保留前置 `system`/`developer`，同步轮换 `prompt_cache_key` |

---

## 4.1 历史媒体策略（`archive.media`）

策略仅作用于被折叠的历史轮次或工具步骤，不改写最近保留的原始消息：

- `omit-inline`（默认）：省略 Base64 / data URI 等内联字节；本地路径转为文字引用，外链 URL 与 `file_id` 保留为原生引用，所有省略操作添加可读占位。若原消息文本已带本地路径，则该文本原样留在历史记录中。纯文本文档内容不当作二进制省略。
- `omit`：归档内容纯文本化，不附带原生图片/文件分块；可识别的路径、URL、`file_id` 写入占位，纯文本文档内容以内联文字保留。
- `keep`：原生媒体块与内联字节随归档保留，并按原始大小计入分箱估算。

归档容量估算遵循相同策略：`omit-inline` / `omit` 不把即将省略的媒体 Base64 计入 `maxArchiveBytes`，避免单张旧图导致过早拆箱；`keep` 按原始请求体估算。若媒体以宿主专有结构传入但不能识别为可省略类型，插件会保留原内容而不是冒险丢弃。

可在全局设置 `archive.media`，并在 `providers.<provider-id>.archive.media` 覆盖。归档媒体处理会在报告中计数为 `archivedMediaOmitted` / `archivedMediaRetained`。

## 5. 水位配置几何约束

为确保任何配置下折叠都能严格收敛且保留原生格式锚点，`validateOptions` 强制校验以下约束：

- `2 <= triggerTurns <= maxTurns`
- `1 <= keepRecentTurns < triggerTurns`
- `1 <= chunkTurns <= triggerTurns - keepRecentTurns`
- `watermarks.stepCountMode` 必须为 `"model-turns"`（默认）或 `"tool-calls"`
- `2 <= triggerSteps <= maxSteps`
- `0 <= keepRecentSteps < triggerSteps`
- `1 <= chunkSteps <= triggerSteps - keepRecentSteps`
- `sessionKey.maxKeyLength` 范围 `[32, 256]`（默认 `64`），超长原始会话键会自动哈希压缩前缀保证总长不越界。

---

## 6. 已知能力边界

本插件运行在 Magpie 的同步 `moejs` 中间件层，能够完整改写请求体与会话键（`prompt_cache_key` / `metadata.user_id`），但 **`moejs` 中间件本身不修改 HTTP 请求头，也无法拦截上游 400 响应做当次原地重发**。

如果实测发现某个渠道 **无视请求体和 `prompt_cache_key`、仅凭 HTTP 请求头（如 `session_id` / `x-codex-turn-state`）做服务端会话计数**，后续可在本插件引擎之上直接复用 `lib/engine.js`，外包一层仅监听 `127.0.0.1` 的轻量中继或自定义 Provider 宿主完成请求头同步轮换与 400 原地重试。
