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

- 自动拉取本机 Magpie 渠道列表（如 `xingchiapi`），按渠道单独开关与覆盖水位，无需手写 JSON；
- 内置大白话「1 轮 vs 1 步」概念速览与具体示例，主界面只需选择预设或填写「渠道轮次上限 / AI 执行步数上限」两个数字即可自动推算安全折叠时机，并实时展示进度条与中文效果预览；
- 触发阈值、分箱大小、保留条数、步数算法与协议清洗项默认折叠收进高级区，实时校验水位约束，保存后热加载立即生效。

## 安装与启用

### 1. 安装本地插件到 Magpie

```bash
magpie plugin add /Users/lazzman/Downloads/magpie/magpie-middleware-session-rollover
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

### 压缩与会话键分代（`compaction` / `sessionKey`）

| 字段 | 默认值 | 说明 |
| :--- | :---: | :--- |
| `compaction.detectClientCompaction` | `true` | 启用客户端手动/自动压缩检测 |
| `compaction.preserveCompactionItems` | `true` | 原样保留 Codex 加密 `compaction` 屏障 |
| `compaction.respectCompactEndpoint` | `true` | 放行 `/responses/compact` 端点不做折叠 |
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

## 开发与测试

```bash
# 语法检查
npm run check

# 运行全部 Node 单元测试（覆盖 Responses / Anthropic / Chat / 精准计数 / 压缩分代 / 水位 / 配置页 / 沙箱静态检查）
npm test

# 在真实 moejs Go 沙箱中执行模块链接与运行验证（需本机 Go 环境）
npm run test:moejs
```

更详细的算法不变量与架构说明请参阅 [SPEC.md](./SPEC.md)。
