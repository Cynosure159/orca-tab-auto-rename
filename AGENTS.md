# AGENTS.md

本文件定义了 `orca-tab-auto-rename` 项目的开发背景、Agent/模型分工规则及工程规范。所有参与本项目的 Agent（包括主协调者与子 Agent / Orca Worker）必须遵守以下约定。

---

## 1. 项目概述

- **项目名称**：`orca-tab-auto-rename`
- **项目定位**：Orca 插件
- **核心目标**：监听 Agent Tab 的对话生命周期，在每次对话（turn）结束后，自动总结当前对话主题并更新该对话 Tab 的名称，提升多 Agent 并行工作时的可读性与切换效率。

---

## 2. Agent 与模型分工规则（强制）

在本项目中派发或执行任务时，必须严格按任务类型选择对应的 Agent 与模型：

| 任务类型 | 负责 Agent | 模型配置 | 路由约束 |
| :--- | :--- | :--- | :--- |
| **文档**（README、设计文档、使用指南、变更日志、`AGENTS.md` 等） | `antigravity` | `gemini 4 neon med`（`neon med`） | 默认 |
| **UI 设计与编写**（插件面板、设置界面、样式与交互组件） | `antigravity` | `gemini 4 neon med`（`neon med`） | 默认 |
| **分析**（需求分析、Orca API 可行性调研、方案设计、问题排查） | `codex` | `astra 6.2` | **非 route group** |
| **开发**（插件清单、核心逻辑、配置项、构建脚本实现，不含 UI） | `codex` | `astra 6.2` | **非 route group** |
| **测试**（单元测试、集成测试、Mock 测试、回归验证） | `codex` | `astra 6.2` | **非 route group** |
| **Review**（代码审查、安全性检查、边界条件与 API 合规审查） | `codex` | `astra 6.2` | **非 route group** |

### 执行要求
1. **严格匹配**：任何核心后端/插件逻辑开发、分析、测试、Review 任务均应使用 `codex` 的 `astra 6.2` 模型，且**不得使用 route group**（必须直接指定该非 route group 模型）；文档以及 UI 设计与编写任务使用 `antigravity` 的 `gemini 4 neon med`（`neon med`）。
2. **职责拆分**：若单个需求同时包含核心逻辑代码、UI 与文档编写，应拆分为独立子任务，分别交由对应模型完成。
3. **独立 Review**：核心功能与关键改动在合并或交付前，应安排 `codex`（`astra 6.2`，非 route group）执行独立代码审查。

---

## 3. Orca 插件技术参考与约束

在分析与实现前，必须以本机 Orca 提供的权威类型定义为准，**不得臆测未提供的 Host API**：

- **Host API 类型定义**：`/opt/Orca/resources/plugins/types/orca-host.d.ts`
- **Worker 运行时类型**：`/opt/Orca/resources/plugins/types/orca-worker.d.ts`
- **测试辅助类型**：`/opt/Orca/resources/plugins/types/orca-testing.d.ts`
- **内置插件 Manifest 参考**：`/opt/Orca/resources/plugins/launch/`（`orca-plugin.json`）

### 核心设计关注点
1. **API 能力核实优先**：分析阶段需先确认当前 Orca Host API（及可用能力如 `agent.status.changed`、`terminal.read`、`agents.list`、`agent.listSessions`、`commands.run` 等）对「读取对话上下文」与「重命名指定 Agent Tab」的实际支持边界，明确可行实现路径。
2. **触发时机与防抖**：
   - 监听 Agent 单轮对话完成事件（例如状态从 `working` 转为 `done` / `waiting`）。
   - 对同一 Tab 的高频事件做防抖、节流与并发锁控制，避免重复请求总结或竞态覆盖。
3. **命名规范与容错**：
   - Tab 名称应简洁、可读、单行（去除换行符、控制字符及多余空白，并限制合理最大长度）。
   - 总结或重命名失败时必须安全降级并记录日志，不得阻塞或干扰正常的 Agent 对话流程。
   - 尽量支持用户配置（如是否启用自动重命名、命名语言/长度、是否覆盖手动命名等）。
4. **安全与隐私**：
   - 插件常规配置使用 Orca `settings` API；API Key 等敏感凭据必须使用 Orca `secrets` API 存储，严禁硬编码或写入仓库。
   - 发送用于总结的上下文应做长度截断与必要脱敏，避免泄露敏感凭据。

---

## 4. 开发、测试与提交规范

- **技术栈建议**：优先使用 TypeScript 开发，结合 Orca 官方 `.d.ts` 进行严格类型检查。
- **工程结构**：保持清晰分离——插件清单（`orca-plugin.json`）、源码（`src/`）、测试（`tests/` 或 `src/**/*.test.ts`）、文档（`docs/`、`README.md`）。
- **验证基线**：代码变更完成后，需确保类型检查、构建及自动化测试全部通过。
- **Git 提交**：采用 Conventional Commits 风格（如 `feat:`、`fix:`、`docs:`、`test:`、`refactor:`、`chore:`），尽量保持代码提交与文档提交职责清晰。
