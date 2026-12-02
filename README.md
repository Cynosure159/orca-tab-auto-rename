# orca-tab-auto-rename

Orca 插件：监听本机 Agent Tab（Chat 与单 pane Terminal）的对话生命周期，在每次对话（turn）成功结束后自动总结当前主题并定向更新 Tab 名称，无需切换用户焦点。

---

## 核心特性

- **定向无焦点改名**：基于 Orca `trusted-worker` 与本机官方 Orca CLI，支持 Chat（`orca chat rename`）与单 pane Terminal（`orca terminal rename`）；CLI 不可用时自动降级为状态栏展示建议标题。
- **自动覆盖 + 手动改名保护**：插件启用后自动为完成的轮次命名并记录 `lastAppliedTitle`；若后续检测到你手动修改了某个 Tab 名称，自动暂停该 Tab 的自动命名，可在侧边栏面板中按单个 Tab 精确恢复。
- **零 Key 开箱即用 + 可选模型摘要**：
  - 默认 `heuristic` 模式在本地提取主题，零延迟、零费用、不外发任何对话内容。
  - 可选 `openai-compatible`、`anthropic` 或 `local-http` 模型端点；断网、超时、限流或未配置密钥时自动安全回退至 `heuristic`。
- **隐私与凭据安全**：
  - API Key 通过侧边栏控制面板写入 Orca `secrets`（OS Keyring），按 `provider + endpoint origin` 严格隔离，作用域切换时自动校验防误写。
  - 外发前自动清理 ANSI/TUI 装饰、过滤工具输出与常见凭据（PEM、Bearer、API Key、`SECRET/PASSWORD/TOKEN=...`）并截断至 4000 字符；Terminal 弱回退绝不外发给外部模型。
  - 日志仅记录固定阶段码，严禁输出对话正文、生成标题与密钥。
- **手动触发工作区自动总结重命名**：通过侧边栏 **Workspace** 卡片或命令面板 `Auto-rename current workspace` 一键总结当前工作区并调用原生 `workspace.rename` 改名（纯手动按需触发，不做后台工作区自动监控）。
- **自包含侧边栏控制面板**：兼容隔离与非隔离 frame，支持全局启停、直接配置模型/端点/OS Keyring 凭据、一键重命名当前工作区以及按单个 Tab 恢复手动暂停。

---

## 安装与运行

需要本机 Orca `>=1.4.284`（Host API `1.10`）。

### 开发模式加载

```bash
# 生成本机 Orca 类型定义（开发/类型检查用）
orca plugin types .

# 在 Orca 中加载当前开发目录（首次需批准 trusted-worker 权限）
orca plugin dev load .
```

### 本地安装

```bash
orca plugin install . --approve
```

---

## 配置项说明

在 Orca 设置（Settings → Plugins → **Auto-name agent tabs**）中可调整以下配置：

| 配置项 | 类型 | 默认值 | 说明 |
| :--- | :--- | :--- | :--- |
| `enabled` | `boolean` | `true` | 全局开关；关闭后立即取消排队中的重命名任务 |
| `provider` | `enum` | `"heuristic"` | 摘要引擎：`heuristic` / `openai-compatible` / `anthropic` / `local-http` |
| `endpoint` | `string` | `""` | 外部或本地兼容模型完整 HTTP(S) 端点 |
| `model` | `string` | `""` | 模型名称 |
| `language` | `enum` | `"auto"` | 标题语言：`auto` / `zh` / `en` |
| `maxTitleLength` | `integer` | `32` | 最大标题长度（`8`–`80`，按字素截断） |
| `debounceMs` | `integer` | `1200` | 对话完成后的防抖等待时间（`250`–`10000` ms） |
| `cliPath` | `string` | `""` | 自定义本机 `orca` CLI 绝对路径（留空时自动探测） |

### 配置外部模型与 API Key

1. 打开右侧边栏的 **Auto-name** 面板（或在 Settings → Plugins → **Auto-name agent tabs** 中配置）。
2. 在 **Summary Model** 卡片中选择 `provider`（`openai-compatible` / `anthropic` / `local-http`），填写完整 `endpoint` 与 `model` 并点击 **Save model settings**。
3. 在下方 **API key** 输入框粘贴密钥并点击 **Save key**（密钥仅存于 OS Keyring，切换 `provider` 或 `endpoint` origin 后需重新配置；`local-http` 可选不填 Key）。

### 命令与状态栏

- 状态栏 **Auto-name** 项：显示运行状态或 CLI 降级建议，点击可快速切换启停。
- 命令面板：
  - `Toggle automatic tab naming`：切换全局启停。
  - `Auto-rename current workspace`：手动触发总结当前工作区并更新工作区名称（也可在侧边栏 **Workspace** 卡片点击 **Auto-rename**）。
  - `Resume automatic naming for a paused tab`：仅有一个暂停 Tab 时直接恢复；存在多个暂停 Tab 时请在 **Auto-name** 侧边栏面板中按单个 Tab 恢复。

---

## 开发与验证

```bash
# 安装开发依赖（TypeScript 与 @types/node，无运行时依赖）
npm install

# 生成本机 Orca 类型定义
orca plugin types .

# 类型检查
npm run typecheck

# 清单与权限校验
npm run validate

# 运行离线自动化测试（34 项，完全 Mock，不改动真实 Tab）
npm test
```

> 工程规范与架构详情请参考 [AGENTS.md](./AGENTS.md) 与 [docs/design.md](./docs/design.md)。

---

## 当前已知边界

- 首版仅面向本机（`--environment local`）的 Chat 与单 pane Terminal；多 pane 共享同一 Tab 的 Terminal 会自动跳过以避免抢写。
- 自动化测试全部离线 Mock 运行；首次部署到日常环境前，建议在专用测试 Chat Tab 与 Terminal Tab 中执行一次真机端到端验收。
