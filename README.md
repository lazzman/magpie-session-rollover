# magpie-middleware-session-rollover

面向 **Magpie** 网关的**分代会话折叠中间件**，用于在不触发客户端 `/new`、不破坏 Prompt Cache、不引入额外摘要模型调用的前提下，无感绕过上游渠道的单会话轮次与执行步骤上限（例如 **20 轮对话 / 100 执行步骤**，`session_turn_limit_exceeded`）。历史文字和工具记录无损保留；旧媒体按可配置策略处理。

优先深度适配 **Codex Responses API**，同时原生兼容 **Anthropic Messages** 与 **OpenAI Chat Completions**。

## 核心特性

- **水位内 100% 透明**：未触及 `triggerTurns`（默认 18 轮）和 `triggerSteps`（默认 90 步）时完全原样透传，零改动。
- **正文与工具记录无损折叠**：不触发客户端压缩时，将较早轮次/闭合工具步骤按只读归档格式折叠，保留历史文字、工具调用与输出，并保留最近 `3` 轮及最近活跃工具链作为原生调用锚点。
- **历史媒体按需省量**：默认只对已归档的旧轮次省略 Base64 图片/音频/文件字节，写入占位说明；消息中已有的本地路径、外链和 `file_id` 会保留，最近未折叠轮次的媒体不受影响。可按渠道改为纯文本归档或完整保留媒体。
- **确定性分代（高 Prompt Cache 命中率）**：采用纯前缀决定的增量封箱与超长会话二次合并，同一分代内归档前缀与 `prompt_cache_key` 字节级不变。
- **无缝衔接手动 / 自动压缩**：
  - 支持 Codex 远端加密 `type: "compaction"` 屏障保护与分代轮换；
  - 支持 Claude Code / Codex / OpenCode 等本地文本 `/compact` 自动识别：压缩请求本身先无损折叠防撞墙，压缩完成后自动退回原文并切换全新上游会话键；
  - 支持内存 LRU 起点跳变检测与纯无状态 `always-scoped` 模式，兼容任意未知客户端压缩格式。
- **精确渠道隔离**：通过 `onProvider` 按 `provider` ID 独立生效，兼容 Magpie 路由组（`group/...`）与 Fallback，不影响未受限渠道。
- **真实 `moejs` 沙箱兼容**：零外部依赖、零 Node 内置 API，已通过 `github.com/MoeForge/moejs` 真实链接与执行验证。

## 可视化配置页

插件自带 Magpie 原生配置页（`page/`），安装后可在 Magpie 侧栏「会话折叠」中直接可视化管理：

- 自动拉取本机 Magpie 渠道列表，按渠道单独开关与覆盖水位，无需手写 JSON；
- 选择一个来源渠道后，可将它的当前设置复制到多个渠道。确认后只更新所选渠道的草稿，点击「保存配置」才会生效；
- 通过诊断日志面板查看本插件的折叠、计数与会话切换记录，支持按渠道筛选和展开详情，手机页面经 Magpie 本机服务安全转发；
- 内置大白话「1 轮 vs 1 步」概念速览与具体示例，主界面只需选择预设或填写「渠道轮次上限 / AI 执行步数上限」两个数字即可自动推算安全折叠时机，并实时展示进度条与中文效果预览；
- 触发阈值、分箱大小、保留条数、步数算法与协议清洗项默认折叠收进高级区，实时校验水位约束，保存后热加载立即生效。

## 安装与启用

### 1. 安装插件到 Magpie

```bash
# 从 GitHub 安装
magpie plugin add github:lazzman/magpie-session-rollover

# 或本地开发目录安装
magpie plugin add /path/to/magpie-session-rollover
```

### 2. 按渠道配置水位（推荐）

默认根配置 `enabled: false`，建议仅对存在轮次/步数上限的渠道（例如 `new-provider-10`）开启：

```bash
magpie plugin options magpie-middleware-session-rollover '{
  "enabled": false,
  "log": true,
  "providers": {
    "new-provider-10": {
      "enabled": true,
      "watermarks": {
        "stepCountMode": "model-turns",
        "maxTurns": 20,
        "triggerTurns": 18,
        "chunkTurns": 15,
        "maxSteps": 100,
        "triggerSteps": 90,
        "chunkSteps": 75,
        "keepRecentTurns": 3,
        "keepRecentSteps": 12
      },
      "sessionKey": {
        "rotate": "on-epoch-or-compact"
      }
    }
  }
}'
```

完整多渠道配置样例见 [options.example.json](./options.example.json)。

## 主要配置项说明

### 水位配置（`watermarks`）

| 字段 | 默认值 | 说明 |
| :--- | :---: | :--- |
| `stepCountMode` | `"model-turns"` | 步数计数口径：`"model-turns"`（默认，按被 `user` 或工具输出隔开的连续模型输出段数精准计数，并发工具合算 1 段且计入独立回复与归档确认）；`"tool-calls"`（按单个工具调用条数计数） |
| `maxTurns` | `20` | 渠道单会话轮次硬上限（用于校验） |
| `triggerTurns` | `18` | 触发整轮折叠的可见轮次水位（20 轮上限的 90%） |
| `chunkTurns` | `15` | 每次整轮封箱的最大轮数（需 `<= triggerTurns - keepRecentTurns`） |
| `maxSteps` | `100` | 渠道单会话工具执行步骤硬上限（用于校验） |
| `triggerSteps` | `90` | 触发步骤折叠的可见执行步骤水位（100 步上限的 90%） |
| `chunkSteps` | `75` | 每次步骤封箱的步数目标（需 `<= triggerSteps - keepRecentSteps`） |
| `keepRecentTurns` | `3` | 整轮折叠后尾部至少保留的原生轮次数（防格式漂移） |
| `keepRecentSteps` | `12` | 单轮内步骤折叠后尾部保留的原生步骤参考余量 |
| `maxArchiveChunks` | `6` | 归档块最大数量，达到上限后自动执行二次合并 |
| `maxArchiveBytes` | `196608` | 单归档文本分块字节软上限（默认 192 KB，超长按行无损分块） |

### 历史媒体策略（`archive.media`）

| 值 | 默认 | 行为 |
| :--- | :---: | :--- |
| `omit-inline` | 是 | 省略旧归档中的内联 Base64 媒体字节，保留消息中的路径、外链、`file_id` 并添加说明；纯文本文档与可引用的外链媒体仍可保留。 |
| `omit` | 否 | 历史档案只包含文字和媒体占位，不附带图片/文件分块；能识别的本地路径、URL 和 `file_id` 仍写入说明。 |
| `keep` | 否 | 媒体分块随历史档案完整保留，体积估算也计入原始媒体。 |

该策略只影响被折叠进历史档案的内容；最近保留的对话和未闭合工具步骤继续按原请求保留。可以在全局配置中设置 `archive.media`，也可在 `providers.<provider-id>.archive.media` 中覆盖。

### 折叠提示词与预设（`archive.promptPreset` / `archive.prompts`）

外层固定使用中性标签 `<archived_history ...>` 与 `<archived_tool_steps ...>`（不含 `magpie` 关键词），标签内部的三段说明文案支持多套预设与自定义，并支持按渠道覆盖：

| 预设 ID | 说明 |
| :--- | :--- |
| `zh-default` | 中文标准（默认）：完整说明只读历史语义与原生 Tool Calling 约束 |
| `zh-concise` | 中文精简：更低提示词开销 |
| `en-default` | English Standard：英文完整说明，适合偏英文语境模型或渠道 |
| `en-concise` | English Concise：英文精简说明 |
| `bilingual` | 中英双语：适合中英混用会话 |

- `archive.prompts.wholeTurnNote`：整轮历史归档头部说明（留空沿用当前预设）
- `archive.prompts.intraTurnNote`：单轮工具步骤归档头部说明（留空沿用当前预设）
- `archive.prompts.ackTemplate`：整轮归档对应的助手确认消息模板（支持 `{chunk}`、`{startTurn}`、`{endTurn}`、`{steps}`、`{stepUnit}`；留空沿用当前预设）

### 压缩与会话键分代（`compaction` / `sessionKey`）

| 字段 | 默认值 | 说明 |
| :--- | :---: | :--- |
| `compaction.detectClientCompaction` | `true` | 启用客户端手动/自动压缩检测 |
| `compaction.preserveCompactionItems` | `true` | 原样保留 Codex 加密 `compaction` 屏障 |
| `compaction.respectCompactEndpoint` | `false` | 设为 `true` 时放行 `/responses/compact` 端点不做折叠；默认关闭，超水位时先折叠再压缩防撞限 |
| `compaction.trackInMemory` | `true` | 在同一沙箱实例内通过 LRU 追踪自定义格式压缩 |
| `compaction.summaryPatterns` | `[]` | 自定义客户端压缩摘要关键词列表 |
| `sessionKey.rotate` | `"on-epoch-or-compact"` | 可选 `"always-scoped"` / `"on-epoch-or-compact"` / `"on-epoch"` / `"never"` |
| `sessionKey.maxKeyLength` | `64` | 派生后 `prompt_cache_key` 最大长度（超长自动哈希缩短前缀） |
| `sessionKey.rotateOnEncryptedCompaction` | `true` | 检测到加密 `compaction` 块时是否同步轮换 `prompt_cache_key` |
| `sessionKey.rotateAnthropicUserId` | `false` | 是否同步轮换 Anthropic `metadata.user_id` 中的 `session_id` |

### 协议专项配置（`responses` / `anthropic`）

- `responses.stripServerItemIds`（默认 `true`）：跨代时剥离服务端签发的 `item.id`，保留 `call_id`。
- `responses.dropReasoningOnRollover`（默认 `true`）：跨代滚动时清理历史 `reasoning` 密文。
- `responses.dropPreviousResponseId`（默认 `true`）：跨代滚动时移除 `previous_response_id` 和 `conversation`。
- `responses.preserveEncryptedInclude`（默认 `true`）：保留请求顶层 `include`，避免部分上游拒收 Codex 请求。
- `anthropic.turnCountMode`（默认 `"logical"`）：可选 `"logical"`（按真实用户输入计轮）或 `"user-messages"`（连同 `tool_result` 的 `user` 消息一并计轮）。

## 查看诊断日志

页面分为「仪表盘」「表现」「配置」「日志」四个短页面。配置仍可按渠道覆盖；仪表盘呈现最近一次折叠状态，表现页查看耗时与成功率，日志页查看历史折叠趋势、明细和当前渠道的请求缓存统计。若有未保存配置，切换视图后仍会保留，并在配置标签上提示。

配置页默认只展开常用开关与两个上限，日志/协议、预设、效果预览、旧附件策略和会话切换可按需展开；摘要显示当前选择。重新加载或底部「放弃更改」遇到未保存草稿时会先确认；刷新后可显式恢复临时备份。取消读取或读取失败均保留编辑，保存期间暂时锁定配置编辑和渠道切换，防止旧的保存结果覆盖新编辑。校验错误在对应字段附近显示，页脚「定位错误」会切到出错渠道并展开、聚焦该字段。

- **安全重置与撤销**：「恢复默认并关闭」会先确认，再关闭当前范围的折叠；渠道的其他已知设置恢复继承全局，未知扩展字段保留。移除渠道覆盖会留在当前渠道并显示继承状态。两种操作都可在后续编辑或保存前撤销，只更新草稿。
- **保留手动水位**：轮次和步数分别判断是否采用自动推荐；只要手动微调过对应水位，修改上限就不会覆盖它。点「恢复推荐值」或明确套用预设才重新推算；降低上限造成关系冲突时，按字段提示修正后保存。
- **草稿保护**：渠道选择器、范围说明、固定页脚和待保存列表会标记正在编辑及有改动的范围。真实 Magpie 沙箱禁止浏览器会话存储，因此插件服务会经鉴权在本机内存临时备份草稿；最多保留 16 份、每次请求不超过 512 KiB、24 小时到期，重启后台即清除，不写入配置文件。每个标签页独立写入自己的备份；刷新后显式选择恢复或丢弃，可能看到其他标签页的备份，恢复不会自动应用到那些页面。恢复备份成功后才移除旧记录；保存或丢弃也只清除对应记录。若后台配置已变化，恢复前会警告；备份失败时提供重试入口及离页提示。普通非沙箱预览仍使用本标签页会话存储；备份不是永久保存，请及时点击保存配置。
- **计数与可读性**：概念说明与示例随输出段/工具调用算法切换；预设按钮向辅助技术提供选中状态。手机配置页只保留底部保存入口，收起已配置渠道列表；占位文字按前景/背景生成可读颜色，跟随明暗主题。

恢复后的旧备份仅在新备份成功且原始内容仍匹配时清除；显式丢弃也核对版本，其他页面更新后的记录会保留并重新读取。读取草稿失败时先锁定编辑，可点击「重试查找草稿」，避免误以为没有旧草稿。

仪表盘始终显示最后成功读取时间；刷新失败时保留可用数据并直接提示数据已过期，不把旧数据当成最新状态。空记录的启用指引也直接展示。日志页默认优先显示筛选与记录，「查看最近请求的折叠趋势」可按需展开。

在目标渠道配置中勾选「输出诊断日志」并保存，再发起请求。日志页会读取最近 200 条本插件记录；可按当前渠道和事件筛选，每页最多 10 条。展开一条记录可查看协议、折叠前后计数、媒体省略数量和脱敏诊断 JSON。页面也会按上方渠道选择展示缓存读取 Token、命中率和最近 10 条缓存请求；这些数据来自独立的 `usage.jsonl`，不与折叠诊断记录逐条配对。

请求仪表分别展示轮数与步数的折叠前后实际值，以及折叠后占当时渠道上限的比例；超过上限时保留真实百分比并提示异常，不把数字截断。旧日志缺少当时上限时，改为展示「折叠后保留比例」，不会借用当前编辑中的配置。下方柱状图可切换轮数或步数，对比最近 12 次同协议、同计数口径的请求，也可展开数据表查看精确数值。所选渠道的最近请求不等于某个客户端对话的完整累计记录；本地压缩、未发送历史和同渠道并发会话无法还原或区分。

日志读取通过插件宿主启动的本机只读服务完成（127.0.0.1:3491），不是让浏览器直接读取磁盘。当前 Magpie 会向远程浏览器提供服务转发地址，手机访问时不会连接手机自己的回环端口。升级后若服务未连接，请重新打开或重新启用插件；读取失败不会阻止配置编辑和保存。

折叠诊断服务扫描各平台 Magpie 标准目录中的 app.log、serve.log、app.old.log 和缓存目录中的 serve.log；总读取量最多 2 MB，每文件最多读取末尾 512 KB。仅返回本插件标记的计数与事件字段。保留记录取决于 Magpie 自身的日志轮转；便携版的非标准日志目录暂不支持。

### 请求耗时、成功率、缓存与错误分布

「请求表现」独立读取 Magpie 标准配置目录的 usage.jsonl（默认 ~/.config/magpie，支持绝对路径的 XDG_CONFIG_HOME），最多扫描末尾 2 MB 并展示最近 500 条已结束请求。选择渠道后只统计这批样本内该渠道的数据，不要求开启本插件的诊断日志；全局范围显示全部渠道，不代表当前对话。缓存统计显示读取 Token 与命中率，公式为 `cache_read ÷ (in + cache_read + cache_write)`；未报告缓存用量或记录缺少这些字段时不纳入命中率，且显示为暂无数据而非 0%。读取路径由服务固定，网页不可指定文件。

- **耗时趋势**：展示最近 20 次有耗时记录的完整请求总耗时，不是首字延迟。最近一次、平均值与 P95 单独呈现；平均值和 P95 使用当前范围的全部有效耗时样本，包含失败、取消和已知耗时但结果未知的请求。P95 采用最近秩法，缺失耗时不当作 0。
- **成功率仪表**：成功数 ÷（成功数 + 失败数）。2xx 且未记录错误算成功；即使 HTTP 200，流式错误或终止失败仍计为失败；客户端取消（499 或取消类型）与结果未知不进入分母。样本为空显示未记录，而非 0% 或 100%。
- **错误分布**：失败样本按认证/权限、限流/配额、超时/网络、上游服务、请求错误、其他错误归类；百分比以失败数为分母，取消单独展示。按最终用量记录统计，已恢复的重试不会额外计为失败。

图表支持按渠道联动、展开精确数据表；数据源缺失或读取失败有独立提示，不影响配置操作与另一类日志。新增接口只返回时间、渠道、耗时、HTTP 状态、结果和固定错误类别，不返回错误原文、账号、密钥、会话标识、请求正文或任意文件内容。

## 开发与测试

```bash
# 语法检查
npm run check

# 运行全部 Node 单元测试（覆盖协议适配、多模态归档、配置页、请求表现统计与页面服务隔离）
npm test

# 在真实 moejs Go 沙箱中执行模块链接与运行验证（需本机 Go 环境）
npm run test:moejs
```

更详细的算法不变量与架构说明请参阅 [SPEC.md](./SPEC.md)。
