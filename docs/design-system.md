# EnsoCode Design System（Compact Rail Craft · 2B 定稿方向）

本规范定义了 EnsoCode 聊天卡片、选择器、侧边栏与设置页的统一视觉与交互语言，服务于 [tool-cards-redesign.md](./tool-cards-redesign.md) 中的 70 项组件重设计。

## 0. 铁律：功能 100% 保真（Feature Parity First）

- **只升级视觉与结构原语，严禁削弱或删减任何既有功能**。
- 重设计任何组件（如 `ModelPicker`、`ToolCallCard`、`SecretaryProposalRow`、`Sidebar`、`SettingsView`）时，必须完整保留原有全部交互能力、状态分支、搜索/置顶/分组、快捷键、OAuth/元数据提示、错误处理、无障碍与 `data-enso` 测试钩子。
- 禁止以「界面更简洁」为由隐藏或删掉现有高频功能；信息降噪必须通过层级排版（eyebrow / 次级色 / 折叠展开）实现，而不是砍功能。

---

在展示台实时预览全部 Token、原语与 3 个锚点组件的新旧对比：

```bash
pnpm showcase
# 打开 http://127.0.0.1:5179/#story=ds-tokens-primitives
```

---

## 1. 三档信息形态（Card Morphologies）

所有时间线条目按「信息密度 × 是否需要用户决策」归入三档，不再每个组件各造一套壳：

| 形态 | 适用场景 | 容器特征 | 默认展开 |
| --- | --- | --- | --- |
| **Inline Row（低噪单行）** | 只读、高频、无需决策（`read` / `grep` / `find` / `ls` / 工具折叠组） | 无外框，单行 `min-h-7`，左状态点 + 工具名 + 单行截断摘要 + 右耗时 | 收起 |
| **Structured Rail Card（结构化轨道卡）** | 含代码/Diff/终端/列表/看图等结构化详情（`bash` / `edit` / `apply_patch` / `task_settle` / 秘书工具卡） | `EnsoCard variant="rail"`：左侧 2px 极细语义色条 + mono eyebrow 元信息 + 可折叠内容区 | 直播/看图展开，历史收起 |
| **Action Rail Card（紧凑决策卡）** | 需要用户审阅、批准、拒绝或继续（`SecretaryProposalRow` / `ApprovalBar` / `AskBar` / `MemoryWriteCard` / `QueuedSessionCard` / Artifact 审批卡） | `EnsoCard variant="rail"`：单层紧凑排布，左侧 2px 状态色条 + eyebrow 元信息 + 右侧幽灵次动作 & 高对比主按钮（含 `⌘↵` 快捷键），避免硬横线和笨重图标方框 | 展开 |

---

## 2. 表面、边框与圆角层级（Surface & Elevation）

**硬性规则**：所有颜色必须来自 [src/shared/theme/](../src/shared/theme/) 派生的语义变量，禁止在业务组件里硬编码 `#hex`、`text-orange-600`、`bg-green-500/5` 等散落色值；深浅色及全部内置主题必须可读。

| 层级 | 背景 Token | 边框 Token | 圆角 | 用途 |
| --- | --- | --- | --- | --- |
| 画布底 | `bg-background` | — | — | 主聊天区、展示台背景 |
| 一级轨道卡 | `bg-card` | `border-border/65`（hover `border-border`） | `rounded-xl` | 结构化卡、决策卡、浮层面板 |
| 左侧语义色条 | `ACCENT_RAIL_CLASSES[tone]` | — | `rounded-full`（宽 `2px`，`inset-y-2 left-1.5`） | 表达卡片运行/待确认/成功/错误状态 |
| 嵌套子块 / 终端 | `bg-muted/30` | `border-t border-border/50` | 与外卡贴合（`flush`） | 卡片内代码块、终端、参数表、底栏 |
| 按钮 / 键帽 | `ghost` / `outline` / `bg-foreground text-background` | `border-border/70` | `rounded-lg` / `rounded` | 幽灵次动作、高对比主按钮、`EnsoKbd` |

- **禁止套娃边框**：二级内容区使用背景色差（`bg-muted/30`）或单条极轻分隔线（`border-t border-border/50`），不叠双层实线边框。
- **去笨重 chrome**：不用带外框的大方格图标底框，不在标题旁堆叠多个厚灰底 tag；元信息统一收进顶部 `eyebrow`（`font-mono text-[10.5px] text-muted-foreground/80`）。

---

## 3. 统一状态语法（Status Grammar）

全部组件共用 `EnsoStatusPill`（[src/renderer/components/ui/enso-card.tsx](../src/renderer/components/ui/enso-card.tsx)）：

| 状态 | 语义色 Token | 典型文案 |
| --- | --- | --- |
| `neutral` | `bg-muted text-muted-foreground` | `v10` / 已收起 / 元信息 |
| `running` | `bg-info/12 text-info`（带呼吸点） | 执行中 / 生成中 |
| `pending` | `bg-warning/15 text-warning` | 等待确认 / 排队中 |
| `ok` | `bg-success/15 text-success` | 已完成 / 已批准 / 放行 |
| `warning` | `bg-warning/15 text-warning` | DCG 警告 / 需注意 |
| `error` | `bg-destructive/15 text-destructive` | 失败 / 已拒绝 |

---

## 4. 排版与数字规范（Typography）

- **Eyebrow 元信息**：`font-mono text-[10.5px] leading-none text-muted-foreground/80`（`·` 分隔）。
- **卡片标题**：`text-[13px] font-medium tracking-[-0.01em] text-foreground`（单行截断 `truncate`）。
- **卡片摘要 / 副标题**：`text-[12px] leading-relaxed text-muted-foreground/85`（最多 2 行 `line-clamp-2`）。
- **单行工具行**：`text-[13px]`，路径与命令使用 `font-mono text-[12px]`。
- **耗时 / Token / 行数 / 版本号**：一律 `font-mono tabular-nums text-[11px]`，防止数字跳动。

---

## 5. 交互、悬停与底栏约定（Interaction & Footer）

- **紧凑操作按钮（`EnsoIconButton`）**：统一 `h-7 rounded-lg text-[11.5px]` + `active:scale-[0.98]`；辅助图标用 `variant="ghost"`，次级操作用 `variant="outline"`，主确认动作用 `variant="primary"`（高对比 `bg-foreground text-background`）并可附 `EnsoKbd`（如 `⌘↵`）。
- **单层优先，底栏按需**：简短决策卡直接把动作放头部右侧保持紧凑；含长内容或多步状态说明时再追加柔和浅底 `EnsoCardFooter`（`bg-muted/30`），避免无意义的生硬横线切分。
- **悬停显隐兼容触屏**：桌面端用 `opacity-0 group-hover:opacity-100`，触屏必须补 `[@media(hover:none)]:opacity-100`。
- **不新增多余入口**：优先优化既有界面结构，不为重设计凭空新增顶层按钮或菜单。

## 5.5 动效与零卡顿规范（Motion & Performance）

- **统一缓动与时长**：展开使用减速曲线 `ease-[cubic-bezier(0.22,1,0.36,1)]`（`200ms`），收起更利落 `ease-out`（`150ms`），按钮按压微反馈 `active:scale-[0.97]`（`150ms`）。
- **零隐藏 DOM 膨胀**：所有卡片折叠区统一使用 `EnsoDisclosure`——未展开时不挂载子节点，展开时首帧挂载并走 GPU 友好的 CSS Grid `0fr → 1fr` + `opacity` + `-4px → 0` 微位移，收起动画结束后自动卸载，避免长对话里挂几百份隐藏 DOM 拖慢帧率。
- **严禁触发主线程重排的 JS 高度动画**：只动画 `grid-template-rows / opacity / transform / color / border-color`，并一律附带 `motion-reduce:transition-none` 尊重系统减弱动效设置。

---

## 6. 视口与断点规则

- `Chat 680px`：主聊天列默认宽度，所有卡片必须 `w-full min-w-0`，内部长路径/命令 `truncate` 或 `break-all`。
- `Wide 920px` / `Full 100%`：侧边栏面板、Diff 审阅、设置页。
- `Mobile 390px`：头部操作按钮允许 `flex-wrap`，底栏在窄屏自动换行且保证触摸热区不低于 `36px`。

---

## 7. 共享原语 API（[src/renderer/components/ui/enso-card.tsx](../src/renderer/components/ui/enso-card.tsx)）

- `EnsoCard`：`variant?: 'rail' | 'card' | 'subtle'`、`accent?: EnsoStatusTone`
- `EnsoCardHeader`：`hasRail`、`eyebrow`、`icon`、`title`、`badge`、`subtitle`、`actions`、`expandable`、`expanded`、`onToggle`
- `EnsoCardBody`：`divider`、`flush`
- `EnsoCardFooter`：`status`、`actions`
- `EnsoStatusPill`：`tone`、`label`、`dot`
- `EnsoIconButton`：`variant?: 'ghost' | 'outline' | 'primary'`
- `EnsoKbd`：快捷键微缩键帽

---

## 8. 框架改写顺序与单组件验收标准（DoD）

按底层到表层的顺序分阶段推进，避免返工：
0. **Phase 0 — Atelier Triage 主外壳与色板体系（已完成）**：[builtinThemes.ts](../src/shared/theme/builtinThemes.ts) & [derive.ts](../src/shared/theme/derive.ts) & [shared.css](../src/renderer/styles/shared.css)（默认 `enso` 主题切换为 Atelier Triage 纸白桌布 `#f3f3f2` / 幽深石墨 `#0d0f0e` 与 Pine 松针绿 `#277850` / `#389e68` 强调色，`--sunken` 与主工作面形成清晰色差）；[App.tsx](../src/renderer/App.tsx)（拆除桌面 Code 视图通栏 TitleBar，主对话区与右侧面板距窗口上沿 8px、12px 圆角各自独立浮起，移除 `HeaderSessionTabs`，桌面顶栏图标统一 `26px` 圆角按钮）；[WindowChrome.tsx](../src/renderer/components/app/WindowChrome.tsx) & [CoworkerTabs.tsx](../src/renderer/components/chat/CoworkerTabs.tsx) & [WorkspaceBadge.tsx](../src/renderer/components/chat/WorkspaceBadge.tsx)（44px 编辑式 `sheet-header`：状态点 + `project /` 标题 + 等宽分支胶囊 + 分段同事切换条）；[Sidebar.tsx](../src/renderer/components/chat/Sidebar.tsx) & [GroupChips.tsx](../src/renderer/components/chat/GroupChips.tsx)（44px `sidebar-top` 含一键 `状态 | 项目` 分段切换 + 全宽浮起新建按钮 + 浮起胶囊分组条 + `attn-jump` 提醒条 + 选中行浮感卡）；[SecretarySidebarSection.tsx](../src/renderer/components/secretary/SecretarySidebarSection.tsx)（浮起秘书卡）；[SidePanel.tsx](../src/renderer/components/sidepanel/SidePanel.tsx) & [sidePanelTabShell.tsx](../src/renderer/components/sidepanel/sidePanelTabShell.tsx)（12px 浮起面板 + 44px 顶栏 + 8px 圆角胶囊 tab）；[Composer.tsx](../src/renderer/components/chat/Composer.tsx)（`bg-sunken` 20px 圆角输入壳 + Pine 圆形发送钮）；[ApprovalBar.tsx](../src/renderer/components/chat/ApprovalBar.tsx)（1px 渐变发丝边卡片 + Pine 主确认钮）；[TimelineRow.tsx](../src/renderer/components/chat/TimelineRow.tsx)（15px 非对称圆角用户气泡）；[ShellFooter.tsx](../src/renderer/components/app/ShellFooter.tsx)（全局 26px 静默底栏，显示项目/分支、快捷终端与 `bg-success` 上下文水位条）。
1. **Phase 1 — 工具卡片底座**：`ToolCallCard.tsx`（含 `task_settle` 与全部结构化工具卡）+ `TimelineRow.tsx` 核心工具行（`bash` / `edit` / `apply_patch` / `read` / `write` / `todo` / `goal_*` / `ask_user` / `subagent` / `memory_*`）。
2. **Phase 2 — 决策审批与时间线卡片**：`SecretaryProposalRow`、`ApprovalBar`、`AskBar`、`PlanBar`、`GoalBar`、`TaskWrapUpCard`、`QueuedSessionCard`、`MemoryWriteCard`、`DelegationCard`、`TelegramInboundCard`、`InjectedMessageCard`、`PluginArtifactsCard`。
3. **Phase 3 — 选择器与输入区**：`ModelPicker`（保留全部置顶/最近/虚拟模型/分组/OAuth/思考力度）、`PresetPicker`、`ApprovalModePicker`、`Composer`、`StatsLine`。
4. **Phase 4 — 左右侧边栏与设置页**：`Sidebar`、`SidePanel` 各视图、`SettingsView` 与各设置页。

每个组件改造完成必须满足：
- [ ] 使用 `EnsoCard` / 主题语义变量，无新增硬编码色值
- [ ] 100% 保留原有功能、交互、快捷键与 `data-enso` 测试钩子
- [ ] 通过既有单测 + `pnpm typecheck` + `pnpm lint` + `ShowcaseApp.test.tsx`
- [ ] 在 `pnpm showcase` 检查浅色/深色与 `Chat / Wide / Mobile` 视口，并更新 [tool-cards-redesign.md](./tool-cards-redesign.md) 进度与 Story `status: 'done'`
