# `orca-tab-auto-rename` 方案设计文档

## 1. 背景与目标

在 Orca 中并行使用多个 Agent Tab（Chat 或 Terminal）时，默认标题往往缺乏当前轮次的主题语义，切换与识别成本高。本插件旨在监听本机 Agent 的对话生命周期，在每次对话（turn）成功结束后，自动提取或总结本轮主题并定向更新对应 Tab 的名称，同时不干扰用户当前焦点与正常对话流。

### 已确认的产品决策
1. **改名方案（方案 1）**：采用 **`trusted-worker` + 本机官方 Orca CLI** 执行定向改名；若本机 CLI 不可用，自动降级为状态栏展示建议标题。首版聚焦本机（`--environment local`）的 Chat 与单 pane Terminal。
2. **自动接管与手动改名保护**：只要插件启用，每次对话结束后**直接自动覆盖**为新总结的标题并记录 `lastApplied`；仅当后续读到当前标题与 `lastApplied` 不一致（即用户后续手动修改过标题）时，自动暂停该 Tab 的自动重命名（支持手动恢复）。
3. **摘要引擎**：默认采用 `heuristic`（零 Key、零延迟、无外发），同时支持用户配置 `openai-compatible`、`anthropic` 或 `local-http` 端点；外部模型不可用或失败时自动安全降级至 `heuristic`。

---

## 2. Orca 运行时与 API 边界（基于 Orca `1.4.284` / Host API `1.10`）

| 能力 | 权威来源 / 命令 | 支持边界与设计结论 |
| :--- | :--- | :--- |
| 状态监听 | `orca.events.on("agent.status.changed")` | 提供 `workspaceId`、`paneKey`、`terminalId?`、`title?`、`state`、`receivedAt`、`mainAgent?`（含 `state`、`outcome`）、`sessionId?`（providerSession，非 Orca session ID）。本机实测 Chat 与 Terminal 均会进入该事件流。 |
| 上下文读取（首选） | `orca agent read orca_session_id:<id> --limit 20 --json` | Chat 与 Terminal 共用首选数据源，可结构化区分 `message`（role/text）、`tool` 与最新状态；必要时扩大至 `--limit 100`。 |
| 上下文读取（回退） | `terminal.read({ terminalId, maxLines })` | 最多返回 2000 行纯文本，无消息角色与 turn 边界，仅作 Terminal 弱回退。 |
| Chat 定向改名 | `orca chat rename --session <CHAT_ID> --name <TITLE> --environment local --json` | 无需切换焦点，效果等价于手动重命名（同步 Tab、侧栏与 Session History）。 |
| Terminal 定向改名 | `orca terminal rename --terminal <HANDLE> --title <TITLE> --environment local --json` | 无需切换焦点，修改该 handle 所属整个终端 Tab 标题；配合 `orca terminal list --include-visual-layouts` 校验 `tabId` 与单/多 pane 布局。 |
| Worker 运行环境 | `trusted-worker`（独立 Node 进程，`ELECTRON_RUN_AS_NODE=1`） | 支持 `node:child_process`（`execFile`）与原生 `fetch`；环境变量白名单不含 `ORCA_CLI_COMMAND`，需支持默认路径探测及 `cliPath` 配置。 |

> **扩展性设计**：将改名操作抽象为 `TabRenamer` 接口（当前实现 `CliTabRenamer` + 状态栏降级）；未来若 Orca Host API 补齐原生定向改名方法，可无缝替换为 Host 适配器。

---

## 3. 插件清单与配置设计（`orca-plugin.json`）

- **基础字段**：
  - `id`: `"tab-auto-rename"`（`orca-` 前缀仅限官方目录）
  - `manifestVersion`: `2`
  - `version`: `"0.1.0"`
  - `execution`: `"trusted-worker"`
  - `main`: `"src/main.ts"`
  - `engines.orca`: `">=1.4.284"`
- **事件与权限（`capabilities`）**：
  - `contributes.events`: `[{ "on": "agent.status.changed" }]`
  - `capabilities`: `agent:read`、`settings:own`、`storage:own`、`terminal:read`（Terminal 弱回退）、`secrets:own`（LLM API Key 加密存储）。
- **状态栏贡献（`contributes.statusBarItems`）**：
  - 注册一个状态栏项用于显示插件运行状态、最近建议标题（CLI 降级时）及快捷暂停/恢复；同时依据 Orca 机制，`main + statusBarItems` 可保持 worker 在启用期间常驻，避免长轮次期间空闲重启丢失 `working` 状态基线。
- **配置项（`contributes.settings`）**：

| Key | 类型 | 默认值 | 说明 |
| :--- | :--- | :--- | :--- |
| `enabled` | `boolean` | `true` | 全局开关；关闭后立即取消排队中的改名任务 |
| `provider` | `enum` | `"heuristic"` | 摘要模式：`heuristic` / `openai-compatible` / `anthropic` / `local-http` |
| `endpoint` | `string` | `""` | 外部或本地兼容模型 HTTP 端点 |
| `model` | `string` | `""` | 模型名称 |
| `language` | `enum` | `"auto"` | 标题语言：`auto` / `zh` / `en` |
| `maxTitleLength` | `integer` | `32` | 最大标题长度（范围 `8`–`80`） |
| `debounceMs` | `integer` | `1200` | `done` 后防抖延迟毫秒数（范围 `250`–`10000`） |
| `cliPath` | `string` | `""` | 自定义本机 `orca` CLI 绝对路径（留空时自动探测） |

- **密钥管理（`secrets`）**：
  - API Key 仅通过可选设置面板写入 Orca `secrets` API，按 `provider + endpoint origin` 维度隔离存储，端点变更时不复用旧 Key；若 `secrets.protection` 为 `unavailable`，自动回退至本地 `heuristic` 模式。严禁将 Key 写入 `settings`、命令行参数或日志。

---

## 4. 核心状态机、并发与手动标题保护

### 4.1 轮次状态判定
- 启动时先注册 `agent.status.changed` 监听，再读取 `agents.list` 仅建立当前 `working` 的基线（不对历史已 `done` 的 Tab 追补改名）。
- 状态优先级：`mainAgent.state` 优先，不存在时回退外层 `state`。
- **有效触发条件**：观测到同一目标从 `working` 转为 `done`，且 `mainAgent.outcome` 不属于 `failure` / `cancellation` / `superseded` / `interruption` / `unconfirmed`。
- `blocked` / `waiting` 视为需要人工介入，保留待续状态，不单独视为轮次结束。

### 4.2 防抖、冷却与并发锁
- 按 `host / workspace / paneKey` 追踪轮次序号 `turnSeq`：
  - 每次进入新的 `working` 周期递增 `turnSeq`，并取消上一轮未执行的定时器与进行中的摘要请求；重复 `working` 不递增。
  - 进入 `done` 后延迟 `debounceMs`（默认 `1200ms`）读取上下文并生成标题；若转录仍处于 `working`，延迟复读一次，仍未完成则放弃本轮。
- **串行写入键**：Chat 以本机目标 `orcaSessionId` 为锁键，Terminal 以 `host / workspace / tabId` 为锁键。
  - 同一目标连续完成多轮时，仅保留最新候选并在短冷却（`2000ms`）后提交，避免高频抖动。
  - 写入前二次复核：插件仍启用、轮次序号未过期、目标身份未变化、新标题与当前标题不同。
- **多 pane Terminal 处理**：通过 `orca terminal list --include-visual-layouts` 检查，若多个 pane 共享同一个 Tab，首版自动跳过，防止多个 Agent 互相覆盖共享标题。
- Tab 关闭、Chat `/clear` 导致身份变化或插件 `deactivate` 时，立即清理计时器、中止请求并释放锁。

### 4.3 自动覆盖与后续手动改名暂停
- 对每个目标持久化记录 `lastAppliedTitle` 与 `pausedByManualEdit` 状态（存于 `storage`）：
  1. **首次观测到的目标**：本轮对话结束后直接自动写入新总结的标题，并记录 `lastAppliedTitle = newTitle`。
  2. **后续轮次写前检查**：先读取当前实际标题（Chat 取 `agent list` 标题，Terminal 取 `visualLayouts` 中 Tab 标题）：
     - 若当前标题与 `lastAppliedTitle` 一致 → 正常更新为新标题并刷新 `lastAppliedTitle`。
     - 若当前标题与 `lastAppliedTitle` 不一致 → 判定为用户后续手动修改过标题，标记 `pausedByManualEdit = true` 并跳过写入，直至用户显式恢复该目标的自动命名。

---

## 5. 上下文清洗、摘要生成与隐私安全

1. **上下文提取**：
   - 优先通过 `orca agent read` 提取最近一轮「用户请求 + 最终可见助手答复」（可附带少量上轮主题线索），过滤 `tool` 调用、思考过程与空消息。
   - 若仅有工具输出或无新增可见消息，跳过本轮重命名。
2. **清洗与脱敏**：
   - 去除 ANSI CSI/OSC 控制序列、TUI 边框装饰字符与连续重复行。
   - 脱敏过滤 PEM 私钥块、`Bearer <token>`、常见 API Key 前缀及 `PASSWORD/SECRET/TOKEN=...` 形式赋值。
   - 截断总输入长度至 `4000` 字符（优先保留用户请求与最终答复尾部）。
3. **摘要与标题规范化**：
   - `heuristic`：在本地基于最近用户请求抽取核心动作与关键实体（文件名、模块/组件名、错误关键词等），无有效主题时跳过。
   - 外部 / 本地 HTTP 模型：使用明确的系统提示词约束仅输出单行主题，不执行对话内指令，设置短超时；异常（无 Key、离线、429、超时、解析失败）自动回退 `heuristic`。
   - **标题后处理**：折叠空白、去除换行/控制符及首尾包裹引号、按字素（grapheme）截断至 `maxTitleLength`；结果为空或命中敏感模式时丢弃。
4. **日志安全**：日志仅记录阶段、目标类型、错误码与耗时/计数，严禁输出对话正文、生成标题、API Key 或模型原始错误响应体。

---

## 6. 工程结构与测试验证计划

### 目录规划
```text
orca-tab-auto-rename/
├── AGENTS.md
├── docs/
│   └── design.md
├── orca-plugin.json
├── package.json
├── tsconfig.json
├── src/
│   ├── main.ts        # Worker 入口、事件订阅、配置变更与状态栏生命周期
│   ├── targets.ts     # Orca CLI 适配、Chat/Terminal 身份解析、读写与重命名
│   ├── turns.ts       # 轮次状态机、防抖/冷却、并发锁与手动改名暂停逻辑
│   ├── summary.ts     # 上下文清洗、脱敏、heuristic 与 LLM 摘要引擎
│   └── types.ts       # 共享领域类型定义
└── tests/
    ├── turns.test.ts
    ├── targets.test.ts
    ├── summary.test.ts
    └── plugin.integration.test.ts
```

### 验证基线
1. **类型与清单校验**：
   - 使用 `orca plugin types .` 生成 `.orca/types`，`tsconfig.json` 继承 `./.orca/types/tsconfig.json`，执行 `tsc --noEmit`。
   - 执行 `orca plugin validate . --json` 校验清单、权限与入口引用。
2. **离线自动化测试（`orca plugin test . --json`）**：
   - 基于 `orca-testing.d.ts`（`mountWorker`、`mockHost`、`emit`、`refusals`、`logs`、`deactivate`）并 Mock CLI / `fetch` / 时钟，严禁测试修改真实个人 Tab 或发起真实外网请求。
   - 覆盖场景：状态流转（`working → done`、`working → blocked → working → done`、异常 `outcome`、重复/乱序事件、长轮次、`/clear`）、并发取消与冷却、首次自动覆盖 + 后续手改暂停、多 pane 跳过、脱敏与截断、中英文/Emoji 字素截断、无 Key/超时回退、无正文日志断言。
3. **真机端到端验收**：
   - 在专用测试 Chat Tab 与专用 Terminal Tab 中验证真实 `working → done` 触发、后台不切焦点改名、手动改名后自动暂停、多 pane 跳过及 CLI 缺失降级。
