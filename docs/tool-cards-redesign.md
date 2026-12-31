# EnsoCode UI 组件重设计进度追踪

本文档用于追踪 EnsoCode 中所有工具调用卡片、时间线卡片、选择器/操作条、左右侧边栏与设置页面的重设计进度。

> 设计语言与共享原语规范见 [design-system.md](./design-system.md)（Atelier Triage 方向，含 `ds-tokens-primitives` 与 3 个新旧对比锚点）。

## 交互式组件展示台（Storybook 风格）

运行以下命令启动独立的组件展示台，实时预览每个真实 React 组件在不同状态、深浅色主题、中英文及不同视口宽度下的表现（不影响生产构建）：

```bash
pnpm showcase
```

- 默认地址：`http://127.0.0.1:5179`
- 自定义端口：`ENSO_SHOWCASE_PORT=5180 pnpm showcase`
- 定位单个卡片：`http://127.0.0.1:5179/#story=<Story ID>`

### 液态玻璃默认界面

首次启动或本机尚未保存界面风格时，工作台默认使用液态玻璃。可在「设置 → 外观 → 界面风格」中关闭当前风格，恢复经典界面。已选择的风格会在重启后保留。自定义壁纸和主题壁纸优先于内置渐变。

「设置 → 对话显示」中，开启「回答时折叠工作过程」并将等待设为 0 秒，即可从第一步开始只显示摘要。已设置的延迟和开关值继续生效。展开后可以查看失败原因、图片和每一步输出。

## 进度图例

- `[ ]` 待设计
- `[~]` 进行中
- `[x]` 已完成

## 分类总览

| 分类 | 数量 | 已完成 | 说明 |
| --- | ---: | ---: | --- |
| A. 核心聊天工具行与专有展开视图 | 14 | 14 | `TimelineRow.tsx` 内置工具行、代码/终端/Diff/记忆/子代理/提问视图 |
| B. 结构化工具卡片（ToolCallCards） | 10 | 1 | `ToolCallCard.tsx` + `lib/toolCards/render.ts`（`task_settle` + 秘书/MCP/自定义工具） |
| C. 时间线辅助与插件卡片 | 6 | 2 | 后台任务收尾、排队会话、插件产出、目标续跑、折叠注入 |
| D. Bot 与秘书专属卡片 | 8 | 3 | 秘书提案、待办分拣、Telegram 入站、Bot 注入/委派/记忆审批/例程/产物 |
| E. 输入区、选择器与操作条 | 8 | 3 | 模型选择器、设置页模型选择器、预设/审批选择器、ApprovalBar/AskBar/PlanBar/GoalBar/RetryBar/StatsLine/Composer |
| F. 左侧边栏与右侧边栏 | 7 | 0 | 主侧栏（展开/收起）、秘书侧栏区、NavRail、文件树、会话变更、Git 变更/历史、工作流与终端 |
| G. 设置页面 | 17 | 0 | 设置页整页壳 + 16 个核心设置模块（通用/外观/服务商/虚拟模型/子代理/预设/工具/MCP/Skills/记忆/秘书/用量/设备/快捷键/工作流/插件） |
| **合计** | **70** | **23** | |

---

## A. 核心聊天工具行与专有展开视图

| 进度 | Story ID | 组件 / 工具 | 源码位置 | 现有状态覆盖 | 备注 |
| --- | --- | --- | --- | --- | --- |
| `[x]` | `core-read` | `read`（`ReadFileView` / `ReadImagePreview`） | `src/renderer/components/chat/TimelineRow.tsx`, `ReadFileView.tsx` | running / ok / error / 图片文件预览 | 已统一 2B 文件头部元信息条（文件名 + 行数）与轻量底色 |
| `[x]` | `core-edit` | `edit` / `apply_patch`（`EditDiff` / `fileChanges`） | `src/renderer/components/chat/TimelineRow.tsx`, `EditDiff.tsx` | running / ok / error / 单文件 & 多文件 Diff | 已统一 2B Diff 容器边框、底色与多块分隔线 |
| `[x]` | `core-write` | `write`（`ReadFileView`） | `src/renderer/components/chat/TimelineRow.tsx`, `ReadFileView.tsx` | running / ok / error / 写入内容预览 | 已与 `read` / `edit` 共享 2B 文件卡片视觉语言 |
| `[x]` | `core-bash` | `bash` / `powershell`（`TerminalOutput` + `RtkToolStatsBar` + `ApprovalReviewBar` + `ShellFailureBadge` + `DcgWarningBadge`） | `src/renderer/components/chat/TimelineRow.tsx`, `TerminalOutput.tsx`, `RtkToolStatsBar.tsx`, `ApprovalReviewBar.tsx` | running / ok / error / 后台移交 / RTK / 代审 / 失败分类 / DCG 警告 | 已切换至 2B `EnsoCard variant="rail"` 终端输出结构，保留全部状态条与配色 |
| `[x]` | `core-sandbox` | `exec` / `codemode`（`SandboxOutput`） | `src/renderer/components/chat/TimelineRow.tsx` | running / ok / 嵌套调用摘要 / 嵌套待审批 | 已切换至 2B `EnsoStatusPill` 嵌套调用胶囊与统一终端控制台样式 |
| `[x]` | `core-image-view` | `image_view`（`ToolImagePreview` / `ImageViewPlaceholder`） | `src/renderer/components/chat/ToolImagePreview.tsx` | 成功 / 手动收起占位 / 批量收起菜单 | 已切换至 2B `EnsoCard variant="rail"` 占位条与轻量媒体边框 |
| `[x]` | `core-search-web` | `grep` / `find` / `ls` / `tool_search` / `web_search` / `web_fetch` | `src/renderer/components/chat/TimelineRow.tsx` | running / ok / error / compact 只读样式 | 已对齐 2B 紧凑工具行与语义 token |
| `[x]` | `core-browser` | `browser_*`（导航/点击/快照/截图等） | `src/renderer/components/chat/TimelineRow.tsx` | running / ok / error / 带截图预览 | 已对齐 2B 紧凑工具行与媒体预览边框 |
| `[x]` | `core-todo` | `todo`（`TodoRow` / `TodoList` / `TodoProgress`） | `src/renderer/components/chat/TimelineRow.tsx`, `TodoBar.tsx` | 进行中清单 / 全部完成 / 清空单行 | 已切换至 2B `EnsoCard variant="rail"` + `EnsoStatusPill` |
| `[x]` | `core-plan-goal` | `plan_graph` / `goal_complete` / `goal_blocked` / `goal_wait` | `src/renderer/components/chat/TimelineRow.tsx` | 计划卡片 / 目标完成 / 受阻 / 等待 | 已对齐 2B 语义状态卡片与工具行 |
| `[x]` | `core-ask-user` | `ask_user`（`AskUserResult`） | `src/renderer/components/chat/AskUserResult.tsx` | 等待回答 / 已选预设选项 / 自定义回答 / 超时默认 | 已切换至 2B `EnsoCard variant="rail"` + `EnsoStatusPill` |
| `[x]` | `core-subagent` | `subagent`（`SubagentResult` / `SubagentWaitProgress` / `SubagentNotices`） | `src/renderer/components/chat/SubagentResult.tsx`, `TimelineRow.tsx` | spawn / report / wait / list / error / 通知条 | 已切换至 2B `EnsoStatusPill` + `EnsoDisclosure` 折叠运行信息 |
| `[x]` | `core-memory` | `memory_search` / `memory_read` / `memory_write` / `memory_capture` / `session_search` / `TurnMemoryReceiptRow` | `src/renderer/components/chat/MemorySearchResults.tsx`, `MemoryReceiptRow.tsx` | 检索命中 / 全文读取 / 写入回执 / 轮末记忆变更条 | 已切换至 2B `EnsoCard variant="rail"` + `EnsoDisclosure` + 语义 `text-primary` |
| `[x]` | `core-tool-group` | `ToolGroupRow` / `WorkflowPresetInvocation` | `src/renderer/components/chat/TimelineRow.tsx` | 过程折叠组 / 探索组 / 静默巡检 / 工作流触发卡 | `WorkflowPresetInvocation` 已切换至 2B `EnsoCard variant="rail"`，工作过程折叠组已对齐 |

---

## B. 结构化工具卡片（`ToolCallCard.tsx` + `lib/toolCards/render.ts`）

| 进度 | Story ID | 组件 / 工具 | 源码位置 | 现有状态覆盖 | 备注 |
| --- | --- | --- | --- | --- | --- |
| `[x]` | `card-shell` | 通用卡片壳与块原语（`ToolCallCards` / `NestedCard` / `StatusBadge` / `markdown` / `note` / `error` / `prompt` / `session` / `kv` / `diff` / `list` / `image`） | `src/renderer/components/chat/ToolCallCard.tsx`, `src/renderer/lib/toolCards/types.ts` | 普通态 / framed 秘书边框态 / grouped 折叠态 / 各类状态徽标 | 已切换至 2B `EnsoCard variant="rail"` + `EnsoStatusPill` 底座，保留全部既有功能与钩子 |
| `[ ]` | `card-task-settle` | `task_settle`（后台任务收尾表态） | `src/renderer/lib/toolCards/render.ts` | 单任务 / 多任务 stop & keep 列表 / error | **所有会话通用**的唯一结构化工具卡片 |
| `[ ]` | `card-session-dispatch` | `session_create` / `todo_item_dispatch` / `session_stop` / `session_task_stop` | `src/renderer/lib/toolCards/render.ts` | 创建成功 / 等待确认 / 已停止 / 分组聚合 | 秘书派活与控制会话卡片 |
| `[ ]` | `card-session-send` | `session_send` / `session_answer` / `session_list` / `session_read` | `src/renderer/lib/toolCards/render.ts` | 单条发送 / 连续同名聚合（`cardPeers`）/ 已回答 / 会话阅读 | 跨会话通信与读取卡片 |
| `[ ]` | `card-todo-schedule` | `todo_item_add` / `todo_item_update` / `todo_list` / `schedule_add` / `schedule_remove` | `src/renderer/lib/toolCards/render.ts` | 新增 / 字段变更 Diff / 待办列表 / 日程增删 | 待办与定时规则卡片 |
| `[ ]` | `card-repo-status` | `project_list` / `project_info` / `project_open` / `project_create` / `project_clone` / `repo_status` / `repo_diff` | `src/renderer/lib/toolCards/render.ts` | 项目信息 / Git 状态分栏 / 变更 Diff | 仓库与项目管理卡片 |
| `[ ]` | `card-session-stats` | `session_tasks` / `session_activity` / `session_stats` | `src/renderer/lib/toolCards/render.ts` | 后台任务清单 / 会话活跃度 / 统计汇总 | 监控与统计类卡片 |
| `[ ]` | `card-proposal` | `secretary_profile_propose` / `skill_propose` / `tool_propose` / `session_takeover_propose` | `src/renderer/lib/toolCards/render.ts` | 草案正文 / 等待审批 / 已批准 / 已拒绝 | 常与 `SecretaryProposalRow` 成对出现 |
| `[ ]` | `card-memory-web` | `memory_read` / `memory_search` / `memory_write` / `memory_capture` / `memory_delete` / `session_search` / `history_search` / `web_search` / `web_fetch` / `cleanup_list` / `cleanup_apply` | `src/renderer/lib/toolCards/render.ts` | 搜索结果列表 / 网页摘要 / 清理清单 | 秘书视图下的记忆、搜索与清理卡片 |
| `[ ]` | `card-mcp-custom` | `image_view`（卡片态）/ `my_*` 自定义工具 / `mcp__*` 插件工具 / generic fallback | `src/renderer/lib/toolCards/render.ts` | 看图展开与收起 / MCP 工具调用 / 自定义工具 / 报错兜底 | 开放生态工具的默认呈现标准 |

---

## C. 时间线辅助与插件卡片

| 进度 | Story ID | 组件 / 工具 | 源码位置 | 现有状态覆盖 | 备注 |
| --- | --- | --- | --- | --- | --- |
| `[x]` | `extra-task-wrap-up` | `TaskWrapUpCard` | `src/renderer/components/chat/TaskWrapUpCard.tsx` | 折叠摘要 / 展开任务清单 / 跳转日志按钮 | 已切换至 2B `EnsoCard variant="rail"` + `EnsoStatusPill` |
| `[x]` | `extra-queued-session` | `QueuedSessionCard` | `src/renderer/components/chat/QueuedSessionCard.tsx` | 排队中（位次）/ 启动中 / 启动失败重试 | 已切换至 2B `EnsoCard variant="rail"` + `EnsoStatusPill`，移除硬编码色值 |
| `[ ]` | `extra-plugin-artifacts` | `PluginArtifactsCard` | `src/renderer/plugins/artifactViews.tsx` | 文本/图片/普通文件产出列表 / 预览 / 另存 / 删除 | 插件工具下方挂载的产物卡片 |
| `[ ]` | `—` | `PluginToolCardSlot` | `src/renderer/plugins/slots.tsx` | 插件自定义工具卡片插槽 | 依赖运行时注册插件视图，需定义统一宿主容器规范 |
| `[ ]` | `—` | `GoalContinuationCard` | `src/renderer/components/chat/TimelineRow.tsx` | 目标续跑指令卡 | 内联在 `TimelineRow.tsx`，后续可抽离独立组件 |
| `[ ]` | `—` | `FoldedInjectedCard` | `src/renderer/components/chat/TimelineRow.tsx` | 日程 / 待办 / 触发器 / 状态更新折叠卡 | 秘书系统注入块折叠容器 |

---

## D. Bot 与秘书专属卡片

| 进度 | Story ID | 组件 / 工具 | 源码位置 | 现有状态覆盖 | 备注 |
| --- | --- | --- | --- | --- | --- |
| `[x]` | `extra-secretary-proposal` | `SecretaryProposalRow` | `src/renderer/components/secretary/SecretaryProposalRow.tsx` | pending / approved / rejected / executing / failed | 已切换至 2B `EnsoCard variant="rail"` 决策卡外壳，保留全部 7 类提案交互与钩子 |
| `[ ]` | `—` | `SecretaryTodoTriageSummary` | `src/renderer/components/secretary/SecretaryTodoTriageSummary.tsx` | 批量待办分拣结果汇总 | 依赖秘书 board 批次上下文 |
| `[x]` | `extra-telegram-inbound` | `TelegramInboundCard` | `src/renderer/components/secretary/TelegramInboundCard.tsx` | Telegram / 其他外部渠道入站消息 / 附带图片 | 已切换至 2B `EnsoCard variant="rail"` + `EnsoStatusPill` |
| `[ ]` | `extra-injected-message` | `InjectedMessageCard` | `src/renderer/components/bots/InjectedMessageCard.tsx` | routine / group / delegation-task / delegation-result / retry / check-failed | Bot 侧多种系统注入卡片 |
| `[x]` | `extra-delegation` | `DelegationCard` | `src/renderer/components/bots/DelegationCard.tsx` | queued / running / completed / failed / auto-retry | 已切换至 2B `EnsoCard variant="rail"` + `EnsoStatusPill` + `EnsoDisclosure` |
| `[ ]` | `extra-memory-write-bot` | `MemoryWriteCard` | `src/renderer/components/bots/MemoryWriteCard.tsx` | 待审批记忆写入 / 脱敏标记 / 批准与拒绝 | Bot 写项目/全局记忆审批卡 |
| `[ ]` | `—` | `RoutineCards` | `src/renderer/components/bots/RoutineCards.tsx` | 例程卡片列表与运行态 | 位于 Bot 例程管理面板 |
| `[ ]` | `—` | `ArtifactCards` | `src/renderer/components/bots/ArtifactCards.tsx` | 轮次产出文件卡 + 媒体条 + 预览弹窗 | 依赖 `electronAPI.bots.artifacts` 拉取，待统一产物卡样式 |

---

## E. 输入区、选择器与操作条

| 进度 | Story ID | 组件 / 工具 | 源码位置 | 现有状态覆盖 | 备注 |
| --- | --- | --- | --- | --- | --- |
| `[x]` | `picker-model` | `ModelPicker` | `src/renderer/components/chat/ModelPicker.tsx` | 标准模式 / 紧凑模式 / 搜索 / 置顶 / 虚拟模型 / 思考力度 | 聊天栏触发器已切换至 2B 紧凑样式，完整保留搜索/置顶/分组/思考强度与表单触发器 |
| `[ ]` | `picker-settings-models` | `DefaultModelPicker` / `TitleSummaryPicker` / `SmartCompactPicker` / `ClassifierModelPicker` / `ApprovalReviewerPicker` / `ImageGenerationPicker` | `src/renderer/components/settings/DefaultModelPicker.tsx` 等 | 默认模型 / 功能模型二级选择器 | 统一模型选择器视觉语言 |
| `[ ]` | `picker-preset-approval` | `PresetPicker` / `ApprovalModePicker` | `src/renderer/components/chat/PresetPicker.tsx`, `ApprovalModePicker.tsx` | 预设下拉 / 审批模式盾牌下拉 | Composer 工具栏核心 pill |
| `[x]` | `bar-approval` | `ApprovalBar` | `src/renderer/components/chat/ApprovalBar.tsx` | 单条/多条待审批 / 倒计时 / 允许与拒绝 | 已切换至 2B `EnsoCard variant="rail"` + `EnsoStatusPill`，移除硬编码色值 |
| `[x]` | `bar-ask` | `AskBar` | `src/renderer/components/chat/AskBar.tsx` | 快捷选项 / 默认项 / 自定义输入 | 已切换至 2B `EnsoCard variant="rail"`，与 `AskUserResult` 保持视觉一致 |
| `[ ]` | `bar-plan-goal-retry` | `PlanBar` / `GoalBar` / `RetryBar` / `StatsLine` | `src/renderer/components/chat/PlanBar.tsx`, `GoalBar.tsx`, `RetryBar.tsx`, `StatsLine.tsx` | 计划审阅 / 目标进度 / 重试退避 / 底部状态栏 | 会话级状态条集合 |
| `[ ]` | `—` | `Composer`（输入框与附件/指令补全） | `src/renderer/components/chat/Composer.tsx` | 多行输入 / `@` 引用 / `/` 指令 / 图片附件 / 排队发送 | 依赖完整会话上下文，后续拆出展示壳 |
| `[ ]` | `—` | `ContextInspector` / `TaskBar` / `ReminderBar` | `src/renderer/components/chat/ContextInspector.tsx`, `TaskBar.tsx`, `ReminderBar.tsx` | 上下文用量浮层 / 后台任务条 / 定时提醒条 | 底部状态栏与会话辅助条 |

---

## F. 左侧边栏与右侧边栏

| 进度 | Story ID | 组件 / 工具 | 源码位置 | 现有状态覆盖 | 备注 |
| --- | --- | --- | --- | --- | --- |
| `[ ]` | `sidebar-main` | `Sidebar`（左侧主侧栏） | `src/renderer/components/chat/Sidebar.tsx` | 展开态（项目分组/会话列表/底栏）/ 收起窄轨态 | 主导航视觉核心 |
| `[ ]` | `sidebar-secretary-nav` | `SecretarySidebarSection` / `NavRail` | `src/renderer/components/secretary/SecretarySidebarSection.tsx`, `src/renderer/components/chat/NavRail.tsx` | 秘书侧栏入口 / 对话轮次迷你导航轨 | 左右导航辅助组件 |
| `[ ]` | `sidepanel-files-changes` | `FilesView` / `ChangesView` | `src/renderer/components/sidepanel/FilesView.tsx`, `ChangesView.tsx` | 工作区文件树与搜索 / 本会话变更列表 | 右侧 Dock 核心代码面板 |
| `[ ]` | `sidepanel-git-workflow` | `GitChangesView` / `GitHistoryView` / `WorkflowView` | `src/renderer/components/sidepanel/GitChangesView.tsx`, `GitHistoryView.tsx`, `WorkflowView.tsx` | Git 暂存区 / 提交图谱历史 / 工作流面板 | 右侧 Dock Git 与工作流面板 |
| `[ ]` | `—` | `SidePanel`（右侧 Dock 壳与标签栏） | `src/renderer/components/sidepanel/SidePanel.tsx` | Dockview 标签页 / 固定标签 / 折叠与宽度调整 | 依赖 Dockview 容器布局 |
| `[ ]` | `—` | `TerminalView` / `BrowserView` / `BtwView` / `TaskLogView` | `src/renderer/components/sidepanel/` | 集成终端 / 内置浏览器 / BTW 侧栏 / 任务日志 | 强依赖 PTY / Webview / IPC 流 |
| `[ ]` | `—` | `BotSidebar` / `CollapsedActiveProjectRail` / `WorktreePicker` | `src/renderer/components/bots/BotSidebar.tsx`, `src/renderer/components/chat/` | Bot 侧栏 / 折叠活跃项目轨 / Worktree 切换弹窗 | 侧栏附属交互组件 |

---

## G. 设置页面

| 进度 | Story ID | 组件 / 工具 | 源码位置 | 现有状态覆盖 | 备注 |
| --- | --- | --- | --- | --- | --- |
| `[ ]` | `settings-shell` | `SettingsView`（整页壳与左侧分类导航） | `src/renderer/components/settings/SettingsView.tsx` | 完整设置容器 / 分类导航 / 搜索 / 响应式详情 | 设置页整体布局框架 |
| `[ ]` | `settings-general-appearance` | `GeneralSettings` / `AppearanceSettings` / `ThemeGallery` | `src/renderer/components/settings/GeneralSettings.tsx`, `AppearanceSettings.tsx` | 语言 / 更新通道 / 深浅色与主题画廊 / 字号 | 高频基础设置页 |
| `[ ]` | `settings-providers-models` | `ProvidersSettings` / `VirtualModelsSettings` / `SubagentModelsSettings` | `src/renderer/components/settings/ProvidersSettings.tsx`, `VirtualModelsSettings.tsx`, `SubagentModelsSettings.tsx` | 服务商列表与向导 / 虚拟模型路由 / 子代理模型池 | 模型体系核心配置页 |
| `[ ]` | `settings-presets-tools` | `PresetsSettings` / `BuiltinToolsSettings` / `McpSettings` / `SkillsSettings` | `src/renderer/components/settings/PresetsSettings.tsx` 等 | 预设 / 内置工具 / MCP / Skills 管理 | Agent 能力配置页 |
| `[ ]` | `settings-memory-secretary` | `MemorySettings` / `SecretarySettings` | `src/renderer/components/settings/MemorySettings.tsx`, `SecretarySettings.tsx` | 长期记忆提取与蒸馏 / 秘书配置 | 记忆与秘书专项设置 |
| `[ ]` | `settings-usage-devices-misc` | `UsageSettings` / `DevicesSettings` / `KeybindingsSettings` / `WorkflowsSettings` | `src/renderer/components/settings/UsageSettings.tsx` 等 | 用量图表 / 多设备与控屏 / 快捷键 / 工作流 | 统计与系统配置页 |
| `[ ]` | `—` | `PluginsSettings` / `PluginMarket` | `src/renderer/components/settings/PluginsSettings.tsx`, `PluginMarket.tsx` | 已装插件管理 / 插件市场浏览与批量安装 | 依赖插件市场拉取接口 |
| `[ ]` | `—` | `ConversationSettings` / `TerminalSettings` / `PrivacySettings` / `RuntimeSettings` / `LogsSettings` / `SshSettings` / `InstructionsSettings` / `GitCommitSettings` / `BotSettings` / `ContactsSettings` / `ExperimentalSettings` | `src/renderer/components/settings/` | 其余二级设置页（均可通过 `settings-shell` 侧栏直接点开预览） | 已挂载在 `SettingsView` 内可实时交互 |
