# 本机配置 CLI（`enso config`）

让脚本或 AI 在 EnsoCode 运行时直接改设置，改完立即生效，不用点设置页，也不用重启。

CLI 不碰 `settings.json`：设置的权威副本在 Main 进程内存里，外部直接改文件会被下一次写盘覆盖。CLI 把请求发给运行中的 Main，由 Main 走设置页同一条写入路径。

## 命令

```bash
enso config get <key>              # 输出该键的 JSON 值
enso config set <key> <value>      # value 按 JSON 解析（15、true、"dark"），解析失败按字符串处理
enso config list [prefix]          # 列出全部设置键与当前值；prefix 带点号时只看该子树
enso config reload                 # 运行中的应用丢弃内存副本、重新读盘并广播
enso config help                   # 人类可读帮助（也可用 enso --help / enso config -h），应用未运行也能打印
enso config help --json            # 机器可读 schema（别名 enso config schema），需应用在运行
```

选项：`--data-dir <dir>` 指定 userData（也可用环境变量 `ENSO_USER_DATA_DIR`）；`--dev` 连接开发版（`enso-code-dev`）。
macOS 在应用菜单安装 `enso`（Install 'enso' Command in PATH），Windows 安装包把它放进 PATH。`config`、`trigger`、`plugin`、`help`、`-h`、`--help` 进入 CLI，并用应用自带运行时（`ELECTRON_RUN_AS_NODE=1`）；其它参数打开文件夹。名为 `config` 等的文件夹要写成 `enso ./config`。Linux 没有这条 shim，用内置 enso-config skill 给出的命令，或 `ELECTRON_RUN_AS_NODE=1 <应用二进制> <path>/resources/cli/enso-cli.mjs ...`。在仓库里仍然可以 `node scripts/enso-cli.mjs ...`。

返回值都是 JSON。成功为 `{ "ok": true, ... }`，失败为 `{ "ok": false, "error": "..." }`，退出码非 0。

## 机器可读 help（给 LLM）

`enso config help --json` 向运行中的 Main 发送只读请求 `{ action: "schema" }`，CLI 只负责拼上命令清单并格式化输出：

- `commands`：每个命令的 `name`、`usage`、`args`、`description`、`examples`；`options` 为全局选项。
- `keys`：由 Main 遍历 `SETTINGS_STATE_FIELDS` 与当前 settings state 生成（不含任何值），每项 `{ path, type, writable, requiresRestart, secret }`。数组元素以 `<id>`（或 `<index>`）占位，如 `providers.<id>.name`；最深 4 段；未写入 state 的字段 `type` 为 `unknown`。`writable` 与 `set` 的拒绝规则一致。
- `blacklist`：密钥键名正则与说明、路径/命令规则、`writeDeniedFields`、`entryLevelDeniedFields`、`readDeniedFields` 和被拒的非设置操作清单。
- `notes`：热生效说明、需重启键及原因、socket/token 机制、键格式。

应用未运行时 `help --json` 退出码 1，并提示需要先启动 EnsoCode。

## 键格式

键 = `<设置字段>[.<子键>...]`，第一段必须是 Main 登记过的设置字段（`SETTINGS_STATE_FIELDS`）。遇到数组时，下一段按元素 `id` 定位，找不到再按下标。

```bash
enso config set theme dark
enso config set terminalFontSize 15
enso config set chatTypography.body.size 15
enso config set proxyMode custom
enso config set customProxyUrl http://127.0.0.1:7890
enso config set providers.<id>.autoFetchModels true
enso config set defaultModel '{"providerId":"<id>","modelId":"gpt-5"}'
enso config set mcpServers.<id>.callTimeoutSec 120
enso config set subagentModelsEnabled true
enso config set memoryDistillEnabled true
enso config set memoryReconcileEnabled true   # 写入新记忆后自动复核矛盾；每轮最多 20 次模型调用
enso config set memoryDistillWindowMinutes 0   # 0/2/5/10/30；0 = 会话结束立即提炼，不聚合
enso config get providers.<id>            # apiKey、Authorization 等显示为 ***
```

写入时会检查类型：键已有值时，新值的 JSON 类型必须一致（对象类型的键可以写 `null`）。`proxyMode`、`customProxyUrl`、`language`、`memoryDistillWindowMinutes` 另有取值校验。数组只能改已有元素，不能通过子键追加。

`memoryDistillWindowMinutes`（缺省 5）热生效：会话结束后等这么多分钟，窗口内同项目的会话合并成一次提炼；已在排队的待办仍按排队时的到期时间出队。它只影响本机记忆库的队列，不参与配置同步。

## 黑名单

除了下面这些，其余设置键都能读写。

| 类别 | 规则 | get / list | set |
| --- | --- | --- | --- |
| 密钥和凭据 | 任一段键名匹配 `apiKey`、`api_key`、`secret`、`password`、`credential`、`authorization`、`cookie`、`*token`，或键名就是 `env`（MCP 环境变量）。例如 `providers.<id>.apiKey`、`providers.<id>.headers.Authorization`、`mcpServers.<id>.env`。名字含 `secret` 字样但不是密钥的字段（`secretaryEnabled`、`secretaryContextGenerationsEnabled`）在 `fieldPolicy.ts` 登记为 `not-secret` 豁免 | `get` 返回 `{ ok: false, hidden: true }`；`list` 和父对象中显示为 `***` | 拒绝 |
| 文件路径 | `worktreeRoot`、`backgroundImagePath`、`backgroundFolderPath`，以及任一段是 `path`、`dir`、`root`、`cwd` 或以 `Path`、`Dir`、`Root` 结尾的键 | 可读 | 拒绝 |
| 执行命令 | `terminalShell`、`windowsLocalShell`、`fileOpenRules`、`contextMenuOpen`、`agy`（整个对象，含 `binaryPath` 与 `skipPermissions`）、`remoteScreenEnabled`（只能在桌面设置里打开远程屏幕）、`remoteScreenLockView` 与 `remoteScreenLockInput`（只能在桌面设置里打开锁屏画面和锁屏输入），以及任一段是 `command` 或 `args` 的键（例如 MCP 的启动命令） | 可读 | 拒绝 |
| 本机文件配对标记 | `gitCommitPromptCustomized`：自定义 Git Commit 提示词正文存在 `<userData>/git-commit-prompt.txt`，由设置页经专用 IPC 写入 / 删除，标记必须与文件同步 | 可读 | 拒绝，只能在设置页编辑或恢复默认 |
| 技能 / 指令装卸 | 整体替换或增删 `skills`、`instructions` 的条目 | 可读 | 拒绝；条目内的字段（如 `skills.<id>.enabled`）可以写 |
| 供应商端点 | `providers.<id>.api`、`providers.<id>.baseUrl`、`providers.<id>.headers`、`providers.<id>.proxy` 及其子键：它们决定服务商请求发往哪里、经哪个出口发送（订阅条目同样适用），改了会让自动拉取立刻带着 key 请求新地址或新代理 | 可读（密钥仍显示为 `***`，`proxy.url` 里的账密显示为 `***@`） | 拒绝，只能在设置页改 |
| 项目数据 | `projects`、`projectGroups`，由 Main 权威投影维护 | 拒绝 | 拒绝 |
| 未登记字段 | 第一段不是设置字段 | 拒绝 | 拒绝 |

整体写入父对象时，只要原值或新值里含有上述密钥、路径、命令键，也会被拒绝。例如 `set providers.<id> {...}` 会冲掉 `apiKey`，所以不允许，只能改叶子键。

记忆远程向量化不单独保存凭据：它通过 `memoryEmbeddingRemoteProviderId` 引用 provider，并使用该 provider 的 `apiKey`。这个 `apiKey` 已在黑名单内；`memoryEmbeddingRemoteProviderId` 只是引用，可以写。

密钥只能在设置页里修改。

## 热生效与需重启

`set` 调用 Main 的 `patchSettingsState`，和设置页写入走同一条路径：

1. 更新 Main 内存里的权威副本，并防抖原子落盘；
2. 向所有窗口广播 `SETTINGS_CHANGED`，renderer 重读后生效；
3. 把模型目录、web 搜索、审批、压缩、重试、工具开关等配置推给 agent worker，同时同步记忆、托盘快捷键和界面语言；
4. 写 `proxyMode` 或 `customProxyUrl` 后，再调用设置页使用的代理应用逻辑（会话代理、进程环境、worker 环境）。

`memoryReconcileEnabled` 只控制写入新记忆后是否自动复核，写入后立即生效；设置页的「立即复核」不受它限制。它是普通布尔开关，不是密钥、路径或执行入口，也不在启动时一次性读取，所以在 `fieldPolicy.ts` 登记为 `default`。

`memoryDispatchRecallEnabled`（缺省关）控制秘书派发会话时是否按任务内容检索本机记忆库并把相关经验注入首条 prompt。写入后立即生效（在派发时读取）；注入失败或超时静默降级，不阻塞派发。它只作用于本机记忆库，不参与配置同步；同样是普通布尔开关，在 `fieldPolicy.ts` 登记为 `default`。

`memoryDeepDreamEnabled`（布尔，缺省 `false`）控制自动睡眠整理是否启用多轮工具调用与只读代码核对的深度 Agentic Dream 模式（开启后按独立的 24 小时 / 10 个待整理会话节律触发；手动触发不受此开关限制）。只接受布尔值，热生效，无需重启，不参与配置同步。

`memoryDistillReasoning`（`null` / `"off"` / `minimal` / `low` / `medium` / `high` / `xhigh` / `max`，缺省 `null`）控制记忆整理模型（睡眠整理、深度整理与智能浓缩迁移）的推理深度；`null` 表示跟随模型默认，`"off"` 表示显式关闭推理。热生效，无需重启，不参与配置同步。

秘书的「完全放行时信任这个插件」不在 `settings.json` 里，CLI 读不到也写不了：它存在秘书档案 `profile.json` 的 `trustedPluginIds`（插件 id 列表，缺省或空表示一个都不信任），只能在「设置 → 秘书 → 插件」里勾，秘书自己的配置提案也改不了。`set trustedPluginIds …` 按未登记字段拒绝，所以 `fieldPolicy.ts` 里没有它。打开后，只要秘书会话是「完全放行」档，这个插件的非只读工具就不再逐次确认，不论这一轮由谁触发（owner 本人、会话回传、触发器、定时，或群成员等外部消息）；受保护动作底线照常生效（打开「受保护动作确认」时，`telegram_reply` 这类外发工具仍按底线弹卡）。改动在秘书会话空闲后重建时生效，正在跑的一轮沿用旧名单。

部分设置本来就只对新会话生效，例如 `subagentModels`、`subagentAllowedModes`、`editMode`、`rtkEnabled`。CLI 写入后，它们的行为与在设置页修改一致。

`providers.<id>.autoFetchModels` 接受布尔值，默认关闭，仅在当前设备生效。开启这条已启用的 API Key 供应商时，或在保留此设置的情况下启动应用时，会立即拉取该供应商的模型。关闭开关会停止这条供应商的定时拉取，并取消该条正在进行的自动拉取。自动拉取只追加从未见过的模型，新模型默认禁用；用户删掉的模型不会再被加回。

`providers.<id>.modelRefreshIntervalHours` 设置这条 API Key 供应商在本机自动拉取模型的间隔，接受 1–168 的整数，单位为小时，默认 1。关闭自动拉取时也可以修改。修改已开启条目的间隔时，该条目从保存时重新计时，在途请求继续。每条供应商的开关和间隔均无需重启。

`longCacheRetention`（布尔，默认 `false`）打开后，会话请求（主会话、子代理、coworker、秘书、插件 agent.run）对 Anthropic Messages 接口的模型使用 1 小时 prompt cache，其余接口和标题等一次性辅助请求仍用默认 5 分钟；从下一次请求起生效，无需重启。

`networkResilience`（布尔，默认 `false`）打开后，模型请求在收到 429 时按凭据降低并发，256 KiB 及以上的请求以及刚在 HTTP/2 上失败的站点改走 HTTP/1.1。关闭时请求路径与未提供这项时相同。只接受布尔值，下一次请求起生效，无需重启，不参与配置同步。

`continuousMemoryTrigger`（对象，默认 `{"mode":"ratio","ratio":0.5,"tokens":81000}`）是压缩策略为「持续记忆」时主动压缩的触发点，按估算源 token（字符数 / 4，不含系统提示和工具 schema）计。`mode` 为 `ratio` 时阈值是会话模型上下文窗口 × `ratio`，`ratio` 取 (0, 1) 开区间；窗口未知或 `mode` 为 `calibrated` 时用 `tokens`（正整数）。三个字段必须齐全，不合法的写入会被拒绝。用户在 pi 的 `settings.json`（`<userData>/agent/pi-agent/settings.json` 或项目 `.pi/settings.json`）的 `observational-memory` 里写过任一 `compactAfterTokens*` 键时，以那边为准，这个设置不生效。新会话立即生效，已打开的会话在下一轮结束时生效，无需重启；参与配置同步。每次压缩开始时 `agent/compaction.log` 记一行 `compact-start`，写明来源（`continuous-memory` / `threshold` / `overflow` / `manual`）和当时生效的阈值。

`backgroundCompaction`（对象，默认 `{"enabled":false,"ratio":0.65,"claudeNative":false}`）是后台压缩。`enabled` 只接受布尔值，`ratio` 是自动压缩阈值（窗口减去预留）的比例，闭区间 [0.5, 0.9]。`enabled` 与 `ratio` 必须齐全，缺这两个字段、越界或多余键都会被拒绝。后台压缩默认关。打开后，上下文用到这个比例时在后台准备摘要；真正压缩时这段对话没被改动就换入，否则照常压缩。`claudeNative` 只接受布尔值，可以省略，省略时为 `false`，后台压缩关闭时它无效。它打开时，直连 Anthropic 官方 API 且受支持的 Claude 模型改由 API 生成带签名的压缩块，之后发给同一模型的请求用它替换被摘要的消息。已打开的对话在下一轮结束时生效，无需重启，参与配置同步。只在压缩策略为标准或智能压缩时使用。

`agy`（对象，`added` 布尔、`binaryPath` 字符串、`skipPermissions` 布尔，默认 false、空路径和 false）是本机 Antigravity CLI 是否已添加、路径和跳过权限开关。`added` 为 false 时 agy cli 不出现在服务商和模型清单里；缺 `added` 的旧对象按已添加处理。路径和执行类设置，CLI 不可写，只在设置页改。

`recentModels` 是模型选择器「最近使用」列表：`{ providerId, modelId }` 数组，最近的在前，最多 10 条且不重复；不符合的整体写入会被拒绝。它只存 id，不是密钥、路径或执行入口，热生效，不参与配置同步（引用本机 provider id）。

`quoteSelectionButton`（布尔，默认 `true`）控制会话里选中文字时是否浮出「引用」按钮，只接受布尔值，热生效，无需重启。

`autoCollapseOldTurns`（布尔，默认 `false`）与 `autoCollapseOldTurnsHours`（整数，默认 `24`，可选 `1`、`6`、`24`、`72`、`168`、`720`，单位小时）控制打开会话时是否默认折叠早于时限的旧轮次。只接受布尔值与上述整数；热生效，无需重启，参与配置同步。关闭开关即完全保持原有行为；缺时间戳、不可折叠和正在运行的最新轮次不折叠，手动展开/收起的轮次优先。

`planApprovalFullText`（布尔，默认 `false`）控制计划待审批时是否直接展示计划全文而不是可折叠、限高的审批框。只接受布尔值，热生效，无需重启，参与配置同步。关闭开关即完全保持原有审批框行为；开启后批准、修改意见、放弃等审批操作照常可用，其它审批不受影响。

`filesShowHiddenEntries`（布尔，默认 `false`）控制文件树与文件搜索是否放开硬编码的默认忽略清单和点前缀过滤。关闭时保持原有行为；开启后点文件、点目录以及 `node_modules`、`dist`、`build` 等目录都会显示并可搜索，`.gitignore` 仍然生效，只有 `.git` 始终隐藏。只接受布尔值，热生效，无需重启，参与配置同步。

`learnButtonEnabled`（布尔，默认 `true`）控制会话 composer 工具行是否显示「复盘」按钮，只接受布尔值，热生效，无需重启。

`reminderBarVisible`（布尔，默认 `true`）控制输入框上方的提醒条是否显示，只接受布尔值，热生效，无需重启。关掉只隐藏这条 UI：提醒本身照常到点触发，仍可在设置 → 提醒里新建、暂停或立即运行。

`pastedTextFileMinChars`（整数，默认 `50000`，范围 1000–100000）是输入框把粘贴的长文本存成 txt 附件的字符门槛，超出范围或非整数的写入会被拒绝。热生效，无需重启，参与配置同步。

`composerToolbar`（对象，默认 `{"order":["preset","worktree","plan-mode","approval-mode","model","learn","add-image"],"pinned":["preset","worktree","approval-mode","model"]}`）控制 composer 工具行按钮的排列与 pin 状态。`order` 按这个顺序渲染 popover 和工具行。合法按钮 id：`preset`、`worktree`、`plan-mode`、`approval-mode`、`model`、`learn`、`add-image`。`order` 还可含最多 5 个不重复的弹性空白。编辑器插入 `spacer` 和 `spacer-2` 到 `spacer-5`。其它 `spacer-` 加数字的 key 也能通过校验。工具行把它们渲染成把后续元素推到右边的空白。`pinned` 只接受按钮 id，列出直接显示在工具行里的按钮，其余折叠进「更多」popover。未知 id 或重复会被拒绝。热生效，无需重启。

`gitCommitModel`（`{ providerId, modelId }` 或 `null`，默认 `null`）是 Git 提交面板「AI 生成」使用的模型，只存 id，热生效（下一次点击生成时读取），参与配置同步（导入时按 provider 映射到本机条目）。提示词正文不进 `settings.json`，见上表 `gitCommitPromptCustomized`。

`pluginLoggingEnabled`（布尔，缺省 `false`）控制是否记录插件控制台输出与运行日志。关闭时不采集、不进缓冲、不写盘，启动失败和崩溃等错误状态仍然显示。只接受布尔值，热生效，无需重启插件或应用，不参与配置同步。

`appLoggingEnabled`（布尔，缺省 `false`）控制是否记录应用日志：`agent/logs/main.log`、`agent/logs/agent.log`、`agent/worker-exits.log`、`agent/compaction.log`、`agent/interrupted-turns.log`、`agent/turn-failures.log`（轮次失败：会话 id、模型、轮次号、错误文本与堆栈）、`agent/provider-failures.log`（模型服务商请求失败：数字状态码与脱敏后的响应体摘要，摘要截断 2KB）、`agent/approval-decisions.log`（每条审批收尾一行：会话 id、工具名、审批类别、判定结果，以及这一次是代审模型、真人还是无人值守下的自动拒绝批的；不写命令原文与参数）。关闭时这些文件不写盘，console 照常输出到 stdout/stderr；重启恢复等功能性文件（`interrupted-turns.json`、后台任务输出）照常写，已有日志不删除，仍可在设置 → 日志查看和导出。

`worker-crash.json` 与上面两类不同，它由 agent worker 在致命异常时同步落盘，专门给 Main 在 worker 退出时读取，**不受这个开关控制**，且内容（消息与堆栈）写盘前必过脱敏。Main 读到与自身 pid 匹配的记录后不会删除它，而是改名为 `worker-crash.reported.json` 留档：同一份现场下次崩溃时被覆盖，磁盘上恒为一份；这次退出的原因同时强制写入 `agent/worker-exits.log`（同样不受开关控制）。因此关掉日志不会丢掉崩溃现场，而被覆盖的是上一次崩溃的记录。

所有落盘日志在写入前统一脱敏（API Key、`Authorization`、URL 里的凭据与 query 一律不进磁盘）。

`secretaryContextGenerationsEnabled`（布尔，缺省 `false`）是「实验功能 → 秘书」下的上下文分代开关：开启后秘书家会话在上下文超过阈值时自动执行静默 flush 并就地换代；关闭后停止触发新换代（退回单文件追加 + pi 原生压缩），已有旧代历史依然完整可读、可检索。热生效，无需重启，仅限本机，不参与配置同步。因字段名含 `secret` 子串，在 `fieldPolicy.ts` 登记为 `not-secret` 豁免。

`toolBatchLabelEnabled`（布尔，缺省 `false`）控制每批工具调用完成后是否生成一句话标签并显示在时间线折叠工具组头部。模型走 `toolBatchLabelModel`，不再读 `titleSummaryModel`。只接受布尔值，热生效（下一次工具批次完成时读取），无需重启，参与配置同步。

`toolBatchLabelModel`（`{ providerId, modelId }` 或 `null`，默认 `null`）是工具批次标签使用的模型。`null` 跟随全局默认，再回退到当前会话模型。热生效，参与配置同步。

`intentPredictionModel`（`{ providerId, modelId }` 或 `null`，默认 `null`）是输入框意图预测使用的模型。`null` 跟随全局默认，再回退到当前会话模型。不读 `titleSummaryModel`。热生效，参与配置同步。

`disabledBuiltinSkills`（字符串数组，缺省 `[]`）记录在「设置 → Skills」中停用的通用内置 skill id（如 `"builtin:enso-config"`）。只接受不重复的已知内置 skill id，热生效（斜杠菜单立即更新，新会话生效），无需重启，不参与配置同步。

以下键由更新器在启动时读取，设置页修改时还会另外调用专用 IPC，只改设置不会生效：

- `autoUpdate`、`autoRestartForUpdate`（`off` / `idle` / `immediate`）、`updateChannel`

对这些键执行 `set` 会返回 `{ "ok": false, "requiresRestart": true, "reason": "..." }`，并且不会写入。请在设置页切换，或重启应用。

## 安全边界

- **只监听本机**：macOS 和 Linux 使用 Unix domain socket `<userData>/cli/cli.sock`，目录权限 0700，socket 权限 0600；Windows 使用按 userData 区分的命名管道 `\\.\pipe\enso-code-cli-<hash>`。不开任何 TCP 端口。
- **token**：每次启动生成 32 字节随机 token，写入 `<userData>/cli-token`（0600）。每个请求都必须带 token，Main 用常量时间比较，校验失败一律返回 `unauthorized`。
- **只做 config 与 trigger**：socket 只接受 `cmd: "config"`（get/set/list/reload/schema）和 `cmd: "trigger"`（秘书本机触发器管理），不提供插件安装、会话读写或执行命令。
- **密钥不出 Main**：所有读路径都会递归脱敏，密钥类键名的值替换为 `***`。
- **请求上限**：单个连接超过 1 MiB 会被断开。
- **退出清理**：应用退出（`before-quit`）时关闭监听，并删除 socket 文件和 `cli-token`。

## 新增设置项时必须同步

`SETTINGS_STATE_FIELDS` 里的每个字段都必须在 `src/main/services/configCli/fieldPolicy.ts` 的 `CLI_FIELD_POLICY` 登记一个字段级策略，漏登记 `pnpm typecheck` 失败。`policy.ts` 的黑名单和需重启清单都从它派生。新增或修改字段时逐条检查：

1. **自动出现**：新字段会自动出现在 `enso config list` 与 `enso config help --json` 的 `keys` 里（从 state 生成），`writable` / `secret` / `requiresRestart` 按 `fieldPolicy.ts` 登记与 `policy.ts` 的键名规则计算。
2. **密钥 / 路径 / 执行类**：键名不被 `SECRET_NAME`、`PATH_OR_EXEC_NAME` 命中但实际存放凭据、文件路径或可执行入口时，登记为 `read-only`（或调整正则）；项目/会话数据登记为 `hidden`；条目增删等同安装卸载的登记为 `entries-read-only`；名字含 `secret` 但不是密钥的登记为 `not-secret`；其余登记为 `default`。
3. **启动时读入**：只在启动时读取、或设置页另走专用 IPC 才生效的字段，登记为 `{ restart: '<原因>' }`。
4. **取值校验**：有枚举或格式约束的字段，在 `validateField` 中补校验。
5. **单测**：在 `src/main/services/configCli/server.test.ts` 补一条断言，新字段可被 `set` 并生效，或按上述规则被拒（`schema` 中对应 `writable` / `secret` / `requiresRestart` 正确）。
6. **文档**：本文黑名单表或「热生效与需重启」列表随之更新；`policy.test.ts` 校验这两处与 `CLI_FIELD_POLICY` 一致，漏改测试失败。

## 秘书本机触发器（`enso trigger`）

让本机脚本、监听程序或编码会话 AI 直接为指定秘书创建、配置并测试仅限 `127.0.0.1` 的 HTTP POST + WebSocket 唤醒通道，不需要手动点设置页：

```bash
enso trigger help                                         # 离线打印用法与 HTTP/WS 协议
enso trigger list [--secretary <id|name>]                 # 列出触发器与本机监听状态（不含 token）
enso trigger create --name "微信售后群" \
  [--secretary 瑞花] \
  [--instruction "收到售后消息后核对订单并汇总"] \
  [--coalesce-ms 3000]                                    # 创建并自动启监听，返回 URL 与一次性 token
enso trigger update <triggerId> --enabled false           # 启停、改名、改说明或改合并窗口
enso trigger rotate-token <triggerId>                     # 重置并返回新 token
enso trigger remove <triggerId>                           # 删除触发器与加密 token
enso trigger port 17654                                   # 修改 127.0.0.1 监听端口（1024-65535 或 0）
enso trigger test <triggerId> [--text "测试"]              # 立刻入队一条测试事件验证唤醒
```

- `--secretary` 支持填秘书 id（如 `default`）或名字（如 `瑞花`，大小写不敏感）；本机只有一个秘书时可省略。
- 创建触发器后即可通过 `POST http://127.0.0.1:<port>/v1/triggers/<id>`（带 `Authorization: Bearer <token>`）或 `ws://127.0.0.1:<port>/v1/triggers/<id>/ws` 推送事件，自动走秘书 `outbox` 队列完成 `eventId` 幂等去重、防抖合并与失败重投。
- 秘书自身也在工具白名单中拥有 `trigger_list`、`trigger_create`、`trigger_update`、`trigger_remove`、`trigger_rotate_token`、`trigger_test`（同事消息降权回合禁止写操作），可直接由用户在对话中指挥配置。
