# 编写 Enso 插件

插件是一个带 `enso-plugin.json` 的目录。安装后 Enso 把它复制到自己的数据目录里运行，不引用原路径。

可以参考的完整例子在 [`examples/plugins/`](../examples/plugins/README.md)：`word-stats`（工具、结果卡片、代码块、skill）、`snippets`（补全、按钮、改草稿）、`notes`（侧栏页面、私有数据）、`github-repo`（网络请求、系统通知）、`prompt-enhance`（移植自 dsh-bce：调用宿主 MCP、长耗时方法、配置项、渲染模块直接改草稿）、`theme-nord`（只提供调色板）、`theme-catppuccin`（调色板加 CSS）。

## 安装与管理

- 桌面：设置 → 插件 → Enso plugins → 安装目录。
- 已安装的桌面应用带有内置 skill `enso-plugin`。Agent 用其中的作者命令生成插件并校验清单，再从设置里的「从文件夹安装」加载。
- 桌面也可以粘贴链接安装：http(s) 的 zip，或 GitHub 仓库（`https://github.com/owner/repo`；仓库里的子目录用 `.../tree/分支/子目录`）。本机下载 zip 后复制进数据目录。私有仓库不支持。
- 服务端：`enso-server plugin install <目录、zip 或 http(s) 链接>`，确认后 `enso-server plugin enable <id>`。
- 新装的插件默认停用，需要手动启用。
- Enso 记住每个插件最近一次的安装来源（目录、zip 路径或链接）。设置页插件行的「从来源重新安装」或 `enso-server plugin reload <id>` 会重新读取来源，走和更新一样的确认流程。链接安装的插件用它拉取新版；开发插件时从源目录安装，改完代码用它重新加载。
- 检查更新：从 GitHub 仓库链接安装的插件，Enso 启动后约 1 分钟检查一次、之后每天一次（只查已启用的），只拉仓库里的 `enso-plugin.json` 比较 `version`，不下载整包、不自动安装。有新版本时设置页插件行会提示，点「更新」走上面的确认流程；也可以点「检查更新」或用 `enso-server plugin check` 立即检查。版本号按 semver 比较，作者不改 `version` 就不算新版。普通 zip 链接不自动检查，只能手动重新安装。重新安装时新包版本没变或更低，预览里会提示。
- 同 id 再装一次按更新处理。权限没有变大就直接换新版；权限变大则旧版继续运行，新代码在同意前不会执行，需要 `enso-server plugin approve <id>`（或设置页同意）验证并切到新版（若加载失败仍留在旧版和待授权状态），`reject` 则留在旧版。
- 插件系统正式发布前登记格式可能变更且不做兼容：启动时读到旧格式或字段不全的登记记录会丢弃，并清理这些插件的包、数据、配置、产出、页面状态和日志。设置页和 `enso-server plugin list` 会列出被丢弃的插件 id，重新安装后自动消失；提示保存在磁盘上，重启不会丢，点「知道了」或 `enso-server plugin notice-dismiss` 清除。
- 登记表本身读不出（不是 JSON 或结构不对，比如磁盘损坏、同步冲突、手改）时不删除任何插件文件：原文另存为数据目录下的 `extension-plugins/registry.json.unreadable`，插件列表暂时为空，设置页和 `plugin list` 会提示。每次写登记表前还会把上一份留成 `registry.json.bak`。磁盘上有包目录、登记表里却没有的插件只记日志，不自动删除。
- 10 分钟内非预期崩溃 3 次，插件会被自动停用，状态变成 `crashed`，重新启用即可。停用原因会显示在设置页和 `enso-server plugin list` 里。
- 日志：`main.mjs` 里的 `console.*` 输出、进程的 stdout/stderr、处理器抛出的异常，以及进程起停、崩溃停用、熔断、重启、启停和更新等事件都会记下来。每个插件在内存里保留最近 500 条（单条超过 2000 字截断），「记录插件日志」关闭时也记，应用重启后丢失。开关开启后同时写入日志文件：单个文件超过 1MB 轮转一次，每个插件每秒最多落盘 100 行，超出的直接丢弃并额外记一条「已丢弃 N 行」。卸载时内存记录和日志文件一起删除。设置页插件行的日志面板默认显示内存里的最近记录，可切到日志文件；`enso-server plugin logs <id>` 看最近记录，加 `--file` 看日志文件末尾。两条路径都先给密钥打码。桌面端开发版（未打包）里插件的 stdout/stderr 还会原样打到启动它的终端。
- 远程使用：手机 PWA 的完整模式跑的是同一套界面，插件的挂点、补全、命令和侧栏页面都能用；安装、启停、授权、配置、看日志和重新安装只能在本机界面或服务端 CLI 上做。手机精简模式不加载插件界面，插件工具仍由桌面端的 Agent 正常调用。
- 有配置项的插件：设置页插件行的齿轮按钮，或 `enso-server plugin config <id>`（查看）/ `enso-server plugin config <id> key=value`（设置；`key=` 留空会在终端里提示输入，不进 shell 历史；`--unset key` 清除）。

### 开发工具

- 开发模式：从目录安装的插件，在设置页插件详情里打开「开发模式」，或 `enso-server plugin dev <id>`（`dev-off` 关闭）。目录里的文件改动停下约 400ms 后自动从来源重装；隐藏文件、`node_modules` 和 zip 的改动不算。授权没变大时直接替换，变大时停下并在插件行显示错误，需要「从来源重新安装」走确认。开关只在内存里，重启后关闭。
- 打包：`enso-server plugin pack <目录> [--out <zip>]` 先按安装时的规则校验清单，再把目录打成 zip，排除隐藏文件、`node_modules`、`test/`、zip、`enso-testing.mjs`、`enso-testing.d.mts` 和 `jsconfig.json`。条目按路径排序、时间戳固定，同样的内容得到同样的 sha256，输出里给出大小和哈希。
- 测试：见下文「测试插件」。`init` 和 `plugin testing` 都会写入测试桩。

### 测试插件

`init` 生成 `enso-testing.mjs`、`enso-testing.d.mts` 和 `test/main.test.mjs`。已有插件用 `enso-server plugin testing <目录>` 写入前两个文件。示例测试只在还没有 `test/main.test.mjs` 时写入。在插件目录运行 `node --test`。

`mountMain(activate, options?)` 读清单，用假的 `enso` 调用 `activate`，再把已经注册的处理函数交还给测试。`options` 可以带 `manifest`、`dir`、`config`、`host`、`pluginId`、`dataDir`。

清单按这个顺序找。`options.manifest` 是对象时直接用它，不读磁盘。否则读 `options.dir`（目录路径、`file:` 字符串或 `URL` 对象）下的 `enso-plugin.json`。两个都没给，就读 `enso-testing.mjs` 所在目录。找不到或解析不了会抛错，错误里有路径，也有 `options.manifest` 和 `options.dir` 这两个名字。读法与插件进程一样宽松，不跑 `plugin validate`。`permissions` 只保留字符串项。`pluginId` 缺省用清单里的 `id`。

没声明的权限让对应调用返回一个被拒绝的 Promise，`session.onTurnEnd` 除外。`code` 是 `PERMISSION_DENIED`，文案是 `插件未获授权：<权限>`，和真宿主相同。满足列出的任意一项即通过。`session.readAll` 涵盖需要 `session.read` 的读取。`session.list({ scope: 'all' })` 只认 `session.readAll`。被拒绝的调用不进 `calls`。

通过的调用记成 `{ api, args }`。`api` 是公开名字，例如 `ui.status.update`，`args` 是插件传入的参数。返回值先看 `host` 里的同名函数，没有就用缺省值。`config.get()` 返回 `options.config`（缺省 `{}`）。`session.list()` 返回 `{ current: 'test-session', sessions: [] }`。`claims.list`、`threads.list`、`mcp.tools` 返回 `[]`。`ui.notify` 返回 `{ status: 'sent' }`。其余缺省是 `undefined`。

`events.on`、`schedules.register`、`exports.handle` 只接受清单里声明过的名字，否则同步抛 `TypeError`，文案以 `清单未声明` 开头。`contributes.sessionOpen` 等于声明了 `session_open`。清单里的工具和命令直接注册。清单外的要带 `meta`，并且 `contributes.dynamic.tools` 或 `commands` 要有配额。没有配额时同步抛 `TypeError`。超过配额时注册返回的 Promise 以 `code: 'QUOTA'` 拒绝，文案是 `动态工具已达上限` 或 `动态命令已达上限`。

单个插件的 `mounted.fire(event, data, ctx?, opts?)` 对拦截订阅走下面的合并链。其他事件调用那个处理函数并返回原值。没注册则抛 `未注册`。

多个插件用导出的 `fire(mounts, event, data, ctx?, opts?)`。它只合并 `tool_call`、`tool_result`、`input`、`before_agent_start`。插件按 id 排序。后一个看到前一个改写后的数据。`block: true` 或 `input` 的 `handled` 之后不再询问。`before_agent_start` 的 `append` 按 id 用空行拼起来，合计不超过 16384 个字符。工具订阅上的 `tools` 按最初的 payload 过滤。

每个插件的等待时间是 `opts.timeoutMs`（缺省 5 秒）和剩余总时间里较短的那个。总时间是 `opts.totalTimeoutMs`（缺省 25 秒）。处理函数抛错或超时，声明了 `failClosed: true` 的插件立刻返回拒绝结果，文案与真宿主的 `failClosedResult` 相同。没声明的跳过，保留前面的改写。没人改结果时，`input` 是 `{ action: 'continue' }`，其他事件是 `{}`。

`mounted.exported(name, args, ctx?)` 调用 `exports.handle` 注册的函数。`turnEnd(sessionId)` 调用已经注册的 `session.onTurnEnd` 监听。`onTurnEnd` 同步返回取消函数。有 `session.read` 或 `session.readAll` 时才注册监听，并在 `calls` 里记 `{ api: 'session.onTurnEnd', args: [] }`，监听函数不放进 `args`。没有这两项权限时不注册，`turnEnd` 不会调用它，并往 `mounted.logs` 追加 `{ level: 'error', args: ['session.onTurnEnd 订阅失败：', error] }`。`error.code` 是 `PERMISSION_DENIED`。

`enso-testing.d.mts` 把 `enso` 标成 `EnsoMain`，并补上 `session.focusSubagent` 和 `session.openChildRun`。`jsconfig.json` 的 `paths` 指向 `enso-plugin` 时，把测试文件放进 `include`，`tsc -p jsconfig.json` 就能检查这些调用。

### 仿真边界

夹具不模拟这些真宿主行为。

- 熔断。同一事件连续失败不会在 30 秒内跳过该插件。
- 子会话单独的拦截预算，以及子会话只拦 `tool_call`。
- 文件路径是否在 `fs.read` / `fs.write` 范围内，网络域名，MCP 工具是否在清单里，清单 `interop.call` 是否允许 `enso.plugins.call` 调用那个插件。
- 清单 schema。用 `enso-server plugin validate`。
- `ui.notify` 的 `open.viewId` 还要有 `ui.view`，以及通知节流和会话静音。
- 用户手势、必须处于某次宿主调用、会话是否存在、跨会话注入。
- 参数校验，例如 `session.list` 的 `scope` 只能是 `project` 或 `all`。缺权限仍会拒绝。
- 真实的 5 秒和 25 秒只是缺省值。测试传入更小的 `timeoutMs` 和 `totalTimeoutMs`。计时用真实时钟。
- 动态注册不会把 `contrib.register` 记进 `calls`。配额、名字和 `meta` 检查仍在。

## 清单 `enso-plugin.json`

不超过 256KB，必须是 JSON 对象，`schemaVersion` 固定为 `1`。未知字段会被忽略并给出警告。

```json
{
  "schemaVersion": 1,
  "id": "enso.example.notes",
  "name": "Notes",
  "version": "1.0.0",
  "description": "侧栏便签",
  "icon": "icon.svg",
  "engines": { "enso": ">=0.2.0" },
  "main": "main.mjs",
  "renderer": "ui.js",
  "permissions": ["ui.view", "composer.draft"],
  "fs": { "read": ["."], "write": ["notes"] },
  "net": { "domains": ["api.github.com"] },
  "mcp": { "tools": ["enhance_prompt"] },
  "contributes": {
    "agentTools": [],
    "commands": [],
    "views": [{ "id": "notes", "title": "Notes", "entry": "notes.html" }],
    "triggers": [{ "symbol": "#", "name": "snippets" }],
    "skills": ["skills/bar-chart"],
    "mcpServers": [],
    "presets": [
      {
        "id": "review",
        "name": "Review",
        "skills": ["skills/bar-chart"],
        "mcpServers": [],
        "instruction": "prompts/instruction.md",
        "systemPrompt": "prompts/role.md"
      }
    ],
    "agentTypes": [
      {
        "name": "notes:reviewer",
        "description": "只读审查便签相关改动",
        "systemPrompt": "agents/reviewer.md",
        "tools": "readonly",
        "skills": ["skills/bar-chart"]
      }
    ],
    "methods": [{ "name": "enhance", "timeoutMs": 120000 }],
    "configuration": [{ "key": "token", "title": "Token", "secret": true }]
  }
}
```

| 字段 | 要求 |
| --- | --- |
| `id` | 反向域名，`^[a-z][a-z0-9]*(\.[a-z0-9]+)+$`，最长 40 字符 |
| `name` | 非空，最长 60 字符 |
| `version` | 非空，最长 40 字符 |
| `description` | 可选 |
| `icon` | 可选，插件目录内的图片相对路径（svg / png / jpg / webp），用于设置页、侧栏标签和插件消息；缺省显示拼图图标 |
| `engines.enso` | 可选，只支持 `>=x.y.z`；宿主机版本不够则拒绝安装 |
| `main` | 可选，插件目录内的相对路径。声明了工具、命令、补全来源、方法或配置项时必填 |
| `renderer` | 可选，渲染模块的相对路径 |
| `permissions` | 见下表，重复项自动去重 |
| `fs.read` / `fs.write` | 相对项目根的目录范围，`.` 表示整个项目。填了就必须申请对应权限 |
| `net.domains` | 主机名，如 `api.github.com`，不含协议和路径。`*.example.com` 放行它的任意子域（不含 `example.com` 本身，不能写 `*.com`），用于服务端会把请求重定向到子域的情况。填了就必须申请 `net.fetch` |
| `mcp.tools` | 允许调用的宿主 MCP 工具名（字母、数字、`_ . -`，最长 64）。填了就必须申请 `mcp.call`，申请了 `mcp.call` 也必须填 |
| `resident` | 可选，`true` 表示常驻：启用即拉起进程，不因空闲退出。需要 `process.background` |
| `env` | 可选，额外透传给插件进程的环境变量名，最多 20 个。不能是 `ENSO_*`、`ELECTRON_*`、`LD_*`、`DYLD_*`、`NODE_OPTIONS`、`NODE_PATH`、`NODE_EXTRA_CA_CERTS` |
| `interop.call` | 可选，允许调用的其他插件 id。填了就必须申请 `plugin.call`，申请了也必须填 |

路径一律是插件目录内的相对路径：不能是绝对路径、不能含 `..`、不能含反斜杠。

### 权限

声明了某项贡献就必须申请对应权限，否则拒绝安装。主题不在此列，见本表后面的样式能力。

| 权限 | 何时需要 | 允许做什么 |
| --- | --- | --- |
| `agent.tool` | 有 `agentTools` | 注册 Agent 工具 |
| `ui.slot` | 有 `renderer` 或 `triggers` | 渲染模块、补全来源 |
| `ui.view` | 有 `views` | 侧栏页面，以及 `enso.ui.view.emit` / `emitToSession` |
| `ui.embed` | 有 `embed` 页面的 `views` | 侧栏里嵌入清单声明的外部 http(s) 页面（如本机 noVNC），按 origin 授权。要和 `ui.view` 一起声明 |
| `ui.notify` | 要发系统通知 | `enso.ui.notify` |
| `composer.draft` | 要读写输入框 | `enso.composer.*` |
| `fs.read` / `fs.write` | 声明了对应范围 | 读写当前会话的项目文件 |
| `net.fetch` | 声明了域名 | 访问这些域名 |
| `mcp.server` | 有 `mcpServers` | 随会话拉起 MCP 服务 |
| `mcp.call` | 有 `mcp.tools` | 调用用户已配置的 MCP 服务里、清单列出的工具 |
| `agent.observe` | 有通知型 `events` | 收到会话事件 |
| `agent.intercept` | 有拦截型 `events` | 拦截并改写工具调用、工具结果和用户输入 |
| `agent.inject` | 要向会话发消息 | `enso.session.inject` / `enso.session.abort` / `enso.session.answerAsk`：向会话发送消息（可带图片）、触发或中止该会话的执行。默认只能发到发起调用的会话；用户单独允许后可发到任意运行中的会话 |
| `agent.injectTrusted` | 投递的是用户自己定的任务 | `enso.session.inject` 带 `trusted: true` 时，普通会话里不包不可信包裹、按 owner 处理，见「向会话发消息」。秘书会话不认，照常按外部数据处理。要和 `agent.inject` 一起声明 |
| `process.background` | `resident` 或有 `schedules` | 常驻进程、定时任务 |
| `plugin.call` | 有 `interop.call` | 调用其他插件导出的方法 |
| `ui.clipboard` | 要写剪贴板 | `enso.ui.clipboard.writeText` |
| `ui.openExternal` | 要打开外部链接 | `enso.ui.openExternal` |
| `session.read` | 要列出会话、读会话状态或得知回合结束 | `enso.session.list` / `enso.session.status` / `enso.session.onTurnEnd`，限本项目 |
| `session.readAll` | 要看所有项目的会话 | `enso.session.list({ scope: 'all' })`，`enso.session.status` 可查任意项目的会话；涵盖 `session.read` |
| `session.focus` | 要切换到会话 | `enso.session.focus`，限本项目；同时声明 `session.readAll` 时可跳到任意项目与秘书会话 |
| `session.create` | 要新建会话 | `enso.session.create` |
| `agent.run` | 要用会话的模型跑只读代理 | `enso.agent.run`，见「只读代理」 |
| `secretary.contact` | 要做秘书的联系方式渠道（如微信） | `enso.contact.*`，见「秘书联系方式」 |
| `session.open` | 有 `contributes.sessionOpen` | 主会话打开时按会话追加工具、MCP 服务、shell 环境变量与 system prompt 片段，见「会话打开时按会话追加能力」 |
| `session.badge` | 要在侧栏会话行上显示徽标 | 清单 `sessionBadges` 与 `enso.session.setBadges`，见「会话徽标」 |
| `session.metadata` | 要为会话保存自己的数据 | `enso.session.getMetadata` / `setMetadata` / `listMetadata`，见「会话元数据」 |

主题的 CSS 不进上表，也不要往 `permissions` 里写一个样式权限，未知名字会被拒绝。任一 `themes` 项带了 `css`，安装和更新对话框会多出「修改界面样式：主题 CSS 可改变应用任意界面」。这项从无到有时要重新同意。只提供调色板的主题没有这项。调色板、派生变量和锚点见 [主题](theming.md)。

升级时如果权限、文件范围、域名、外部页面的 origin、MCP 工具、透传变量、会话打开时注入的环境变量名、可调用的插件、拦截事件变多，改成常驻，或新带了 `renderer`，需要重新确认。外部页面同一个 origin 只改路径或参数不用重新确认。

安装时展示的是这些权限，但插件的 `main` 本身是完整的 Node 进程，权限只约束它能向 Enso 申请的能力，不约束它自己的代码。只安装你信任的插件。

## 依赖

Enso 安装插件时只复制目录，不会执行 `npm install`，也不会在用户机器上编译任何东西。插件需要的依赖必须由作者打包进插件里。

推荐的做法是把 `main.mjs` 和依赖用 esbuild 或 webpack 打成单个文件再发布，仓库里不提交 `node_modules`。这样更新时 diff 干净，也不用担心依赖的体积和文件数。

依赖不适合打包、只能原样带上时（例如要在运行时按相对路径读取的 wasm），可以把 `node_modules` 放进插件目录一起发布。发布前确认里面没有 `.node` 原生模块：原生模块绑定了操作系统、CPU 架构和编译时的 Node ABI，在开发者机器上装出来的，换个平台或架构就加载不了，Enso 也不会重新编译。纯 JS 和 wasm 没有这个问题。

无论哪种方式，插件包都受 5000 个文件、合计 200MB 的限制。依赖多的时候，文件数通常比体积先到上限。

### 贡献

- `agentTools`：`{ name, description, parameters, timeoutMs?, readOnly? }`。`timeoutMs` 是 1000 到 600000 的整数，缺省 60 秒。`readOnly: true` 声明这个工具不改动任何东西（只查询），宿主不核实；模型只用过只读工具的一轮可以用 `turn_discard` 丢弃，写操作或发消息的工具不要标。`name` 匹配 `^[a-z][a-z0-9_]*$`，不能含 `__`。`description` 最长 1024 字符。`parameters` 必须是 `type` 为 `object` 的 JSON Schema。模型看到的工具名是 `plugin_<id>__<name>`，其中 id 的 `.` 换成 `-`，总长不超过 64 字符。
- `commands`：`{ id, title, key? }`。`id` 匹配 `^[a-z][a-z0-9-]{0,31}$`。启用后出现在输入框的 `/` 菜单里，名字是 `/<插件 id>:<命令 id>`，选中立即执行，不进草稿也不发消息。执行算用户操作，可以改草稿；侧栏等独立输入框里 `ctx.sessionId` 为 `null`。失败时界面提示错误信息。
  - `key` 是默认快捷键，如 `mod+shift+k`：修饰键按 `mod`、`ctrl`、`alt`、`shift` 顺序写，至少一个不是 `shift`；`mod` 在 macOS 是 ⌘，其他平台是 Ctrl。按下时对当前会话执行，`ctx.sessionId` 为当前标签的会话。内置快捷键优先，多个插件抢同一个键时先装的生效；用户可以在设置的快捷键页改键或删除。
- `views`：`{ id, title, entry, scope? }` 或 `{ id, title, embed, scope? }`，`entry` 和 `embed` 恰有其一，两个都写或都不写会被拒绝。`title` 最长 40 字符，`entry` 必须是 `.html`。`embed` 是外部页面的 http(s) 绝对地址，最长 2048 字符，不能带账号密码，需要 `ui.view` 和 `ui.embed`，见下文「外部页面」。`scope` 是 `"session"`（缺省）或 `"global"`，其他值按 `"session"` 处理，见下文「全局侧栏页面」。
- `fileViewers`：`{ id, title, entry, extensions, default? }`，需要 `ui.view`。`extensions` 是 1 到 32 个小写、带点的后缀，如 `.csv`、`.excalidraw.json`；`default: true` 时匹配的文件默认用它打开，否则只在文件标签右上角给出切换按钮。见下文「文件查看器」。
- `statusItems`：`{ id, text, tooltip?, command? }`，最多 8 个，不需要权限。显示在主输入框底栏右侧，`text` 最长 24 字符，`tooltip` 最长 200。`command` 是本插件 `commands` 里的 id，点击时对当前会话执行。见下文「状态项」。
- `triggers`：`{ symbol, name }`。`symbol` 只能是 `#`，`@` 和 `/` 归 Enso 自己用。
- `skills`：skill 目录的相对路径，随插件下发给新会话。
- `mcpServers`：`{ name, command, args, env }`。服务名会加 `plugin-<id>-` 前缀。`command`、`args`、`env` 里的 `${ENSO_PLUGIN_ROOT}` 会展开成插件安装目录，`env` 只能写字面量。
- `workflows`：workflow 预设文件的相对路径，必须是 `<id>.js`，文件名即预设 id（`^[a-z0-9][a-z0-9-]{0,63}$`），同一插件内不能重名。文件格式与 `~/.agents/workflows` 里的预设相同。会话的 `workflow` 工具和侧栏都能用到；同 id 时项目、设置、全局目录里的预设优先，插件预设优先于内置预设。
- `presets`：`{ id, name, skills, mcpServers, workflows?, agentTypes?, instruction?, systemPrompt?, systemPromptTail?, boostPrompt?, refusalRetry?, refusalRetryPrompt?, model?, thinkingLevel?, approvalMode?, disabledTools? }`，最多 20 个。`skills`、`mcpServers`、`workflows` 和 `agentTypes` 只能引用本插件已经声明的 skill 目录、MCP 服务名、workflow 文件和子代理类型名。指令和角色、真尾、boost、推脱补发都是插件目录里的 Markdown 文件。启用后出现在预设列表里，只读，不能在设置里改；用户也可以在自建预设的「高级」里叠加它。会话 id 是 `plugin:<插件 id>:<预设 id>`。`model` 是 `{ providerId, modelId }`，选中预设时输入框切到这个模型，模型不可用时会话启动失败；`thinkingLevel` 覆盖当前档位；`approvalMode` 只能是 `supervised` 或 `auto-edits`，和用户当前档位取更严的一个；`disabledTools` 并入禁用工具列表。
  - 全局还是预设专用：`skills`、`mcpServers`、`workflows`、`agentTypes` 里的条目没被任何预设列出时，对所有会话生效；被某个预设列出后，只在选中这个预设（或自建预设叠加了它）的会话里生效。
- `agentTypes`：`{ name, description, systemPrompt, tools?, skills? }`，最多 20 个，见下文「子代理类型」。
- `methods`：`{ name, timeoutMs }`，给 `renderer.handle` 注册的方法声明更长的超时，1000 到 120000 毫秒的整数。没声明的方法 2 秒超时。
- `configuration`：`{ key, title, description?, secret?, type?, default?, options?, min?, max?, pathKind? }`，最多 20 项。`key` 匹配 `^[A-Za-z][A-Za-z0-9_]{0,31}$`，`title` 最长 60 字符。`type` 是 `string`（缺省）、`number`（可带 `min` / `max`）、`boolean`、`enum`（必须带 `options`）、`path`（可带 `pathKind: 'file' | 'directory'`）或 `model`（`default` 只能是 `session` 或 `title`，每个插件最多一个，决定 `agent.run` 用的模型，见「只读代理」）；只有 `string` 能设 `secret`。用户在设置页或命令行里填写，插件用 `enso.config.get()` 读取。
- `events`：`{ event, mode?, failClosed?, tools? }`，订阅会话事件，见下文「会话事件」。
- `schedules`：`{ id, intervalSeconds, timeoutMs? }`，最多 10 个。间隔 60 到 86400 秒，单次缺省 60 秒超时。只支持固定间隔；按日历时间（cron）运行由插件自己实现，如 `enso.scheduler`。计时规则见「常驻与定时任务」。
- `exports`：`{ name, timeoutMs? }`，允许其他插件调用的方法。
- `dynamic`：`{ tools?, commands? }`，运行期最多能额外注册多少工具（0–50）和命令（0–20），缺省都是 0。
- `contactChannels`：`{ id, title, icon?, settingsView? }`，需要 `secretary.contact`。秘书联系方式页多一张渠道卡片；`settingsView` 是插件内的 `.html` 登录页（如扫码），嵌在卡片里，需要 `ui.view`。见「秘书联系方式」。
- `settingsPage`：`{ title?, icon?, entry }`，需要 `ui.view`。设置里多一个插件自己的页面。见「插件设置页」。
- `sessionOpen`：`{ tools?, mcpServers?, env? }`，需要 `session.open` 和 `main`。`tools` 只能写本插件 `agentTools` 里的工具名，`mcpServers` 只能写本插件 `mcpServers` 里的服务名，各最多 50 个；`env` 是可注入会话 shell 的环境变量名，最多 32 个，不能是敏感或改变行为的变量。安装和更新确认会列出这三组名字。见「会话打开时按会话追加能力」。
- `sessionBadges`：`{ id, title, view? }`，最多 3 个，需要 `session.badge` 和 `main`。每项是侧栏会话行上的一个徽标槽位，`title` 最长 40 字符；`view` 是本插件 `views` 里的 id，点击徽标时切到该会话并打开这个侧栏页面。见「会话徽标」。
- `themes`：`{ id, name, path, css? }`。一项一个主题。`id` 不含 `/`，并匹配 `^[a-z][a-z0-9-]{0,31}$`，和插件 id 组成 `<插件 id>/<主题 id>`。`path` 与可选的 `css` 是插件目录内的相对路径，规则与其他路径相同。`path` 必须以 `.json` 结尾，`css` 必须以 `.css` 结尾。见 [主题](theming.md)。

同一类贡献里的 `id` 或 `name` 不能重复。

## 类型

[`types/enso-plugin.d.ts`](../types/enso-plugin.d.ts) 从宿主实现再导出 `main.mjs`、`ui.js`、侧栏页面和清单的类型。引用这份声明，不要复制，否则会和实现脱节。

插件目录放 `jsconfig.json`，把 `enso-plugin` 指到仓库里的声明（路径按实际位置改）：

```json
{
  "compilerOptions": {
    "checkJs": true,
    "allowJs": true,
    "noEmit": true,
    "module": "ESNext",
    "moduleResolution": "bundler",
    "target": "ESNext",
    "strict": true,
    "lib": ["ESNext", "DOM"],
    "jsx": "react-jsx",
    "skipLibCheck": true,
    "types": [],
    "paths": {
      "enso-plugin": ["../enso-code/types/enso-plugin.d.ts"]
    }
  },
  "include": ["main.mjs", "ui.js"]
}
```

```js
/** @param {import('enso-plugin').EnsoMain} enso */
export function activate(enso) {}

/** @param {import('enso-plugin').EnsoUi} enso */
export function onLoad(enso) {}
```

侧栏页面脚本里：

```js
/** @type {import('enso-plugin').EnsoView} */
const enso = /** @type {any} */ (window).enso;
```

`window.enso` 没有全局类型声明，先转成 `any` 再标成 `EnsoView`，之后的调用照样有类型检查。

清单用 `import('enso-plugin').EnsoPluginManifest`（作者写的 JSON，版本约束是 `engines.enso`）。解析之后的形状是 `ExtensionPluginManifest`（`ensoRange`）。

`enso-server plugin init <目录> [--id <id>] [--ui] [--view]` 生成带上述引用的最小插件：清单、带 `hello` 工具的 `main.mjs`、`jsconfig.json`，以及能直接 `node --test` 的 `enso-testing.mjs`、`enso-testing.d.mts` 和 `test/main.test.mjs`。`--ui` 加渲染模块 `ui.js`，`--view` 加侧栏页面（`view.html` 引用 `view.js`）和它调用的 `renderer.handle` 方法。不覆盖已有文件；找不到 `types/enso-plugin.d.ts`（不在 EnsoCode 仓库里）时提示手改 `jsconfig.json` 的 `paths`。写插件的流程和常见坑见应用内置的 `enso-plugin` skill（源文件 [`src/main/services/enso-plugin.skill.md`](../src/main/services/enso-plugin.skill.md)）。`enso-server plugin validate <目录>` 用同一套清单校验检查 `enso-plugin.json`，并确认 `main` / `renderer` 指向的文件存在；失败时错误打到 stderr，退出码为 1。

## `main.mjs`

导出 `activate(enso)`，Enso 在插件进程启动时调用它。非常驻插件的进程空闲 5 分钟后退出，下次调用时重新启动，所以不要依赖内存里的状态，要持久化就写 `enso.dataDir`。

可以再导出 `deactivate()`：停用、卸载、升级或 Enso 退出时调用，最多等 3 秒。之后经 `node:child_process` 拉起的子进程会被结束。

```js
export async function activate(enso) {
  enso.tools.register('count_words', async (args, ctx) => {
    const text = await enso.fs.readText(args.path);
    return { content: `${text.split(/\s+/).length} words` };
  });
}
```

`enso` 上的字段：

| 成员 | 说明 |
| --- | --- |
| `pluginId` | 清单里的 id |
| `dataDir` | 插件私有目录，卸载时删除。进程环境变量 `ENSO_PLUGIN_DATA` 指向同一位置 |
| `tools.register(name, handler, meta?)` | `handler(args, ctx)` 返回字符串，或 `{ content, details? }`。其它返回值会被序列化成 JSON 字符串。清单里没有的名字要带 `meta = { description, parameters, timeoutMs? }`，算动态工具，见下 |
| `commands.register(id, handler, meta?)` | `handler(ctx)`。清单里没有的 id 要带 `meta = { title }`，算动态命令 |
| `events.on(event, handler)` | 只能订阅清单 `events` 声明过的事件，见「会话事件」 |
| `schedules.register(id, handler)` | 只能注册清单 `schedules` 声明过的 id |
| `exports.handle(name, handler)` / `plugins.call(pluginId, name, args?)` | 见「插件间调用」 |
| `artifacts.write(input)` | 见「产出文件」 |
| `session.inject(input)` | 见「向会话发消息」 |
| `session.abort(sessionId?)` | 见「向会话发消息」 |
| `session.answerAsk({ sessionId?, requestId, answer })` | 见「向会话发消息」 |
| `session.list(options?)` | 需要 `session.read`。返回 `{ current, sessions }`：`current` 是发起调用的会话 id（子会话为其 id，可用 `split('::')[0]` 取主会话），`sessions` 是同项目的主会话，按最近活动从新到旧，最多 200 条，每项 `{ id, title, updatedAt, state, running?, archived? }`，`state` 见「会话状态」。不含 Bot 会话与已结束的会话；某个 id 不在列表里即可视为已删除。`{ scope: 'all' }` 需要 `session.readAll`，列出所有项目的主会话（同样最多 200 条），每项多带 `projectId` 和 `projectName`（项目目录名）；不在宿主发起的调用里（如常驻进程）也能用，此时 `current` 为 `null`。再加 `includeSecretary: true` 会纳入在用秘书的主会话，这些项带 `kind: 'secretary'`，`projectName` 是秘书名，没有标题时 `title` 也是秘书名；缺省不含秘书会话 |
| `session.status(sessionId?)` | 需要 `session.read` 或 `session.readAll`。缺省查发起调用的会话，返回 `{ sessionId, state, pendingAsks, pendingApprovals }`，见「会话状态」。查别的会话时，它须在 `session.list()`（或有 `session.readAll` 时在含秘书会话的全局列表）里，否则 `NOT_FOUND` |
| `session.onTurnEnd(listener)` | 需要 `session.read` 或 `session.readAll`。主会话一轮结束时回调 `listener({ sessionId })`，返回取消订阅函数，见「回合结束」 |
| `session.focus(sessionId)` | 需要 `session.focus`。切换到同项目的会话（子会话切到所属主会话的对应标签），当前在 Bot 模式时先切回 Code 视图。只能在用户操作触发的调用里用（同草稿的 30 秒手势）；会话不在本项目返回 `NOT_FOUND`，调用不属于任何会话返回 `NO_SESSION`。同时有 `session.readAll` 时，目标可以是含秘书会话的全局列表里的任意会话，调用也可以不属于任何会话（如不绑会话的全局侧栏页面），目标不在全局列表里返回 `NOT_FOUND`；用户手势照样必需 |
| `session.create({ text? })` | 需要 `session.create`。在发起会话的项目里新建会话并切过去，返回 `{ sessionId }`。`text`（不超过 32KB）只填进新会话的输入框，由用户确认后发送。只能在用户操作触发的调用里用 |
| `session.setBadges(updates)` | 需要 `session.badge`。改侧栏会话行上的徽标，见「会话徽标」 |
| `session.getMetadata(sessionId)` / `session.setMetadata(sessionId, value)` / `session.listMetadata()` | 需要 `session.metadata`。读写本插件的会话元数据，见「会话元数据」 |
| `host.capabilities()` | 返回 `{ host: 'desktop' \| 'server', hostVersion, notify, mcp, clipboard, openExternal, composer }`，用来在桌面和服务端之间降级 |
| `agent.run(input)` | 见「只读代理」 |
| `triggers.register(name, handlers)` | `handlers.candidates(query, ctx)` 与 `handlers.pick(item, ctx)` |
| `renderer.handle(method, handler)` | 供渲染模块和侧栏页面调用，`handler(args, ctx)` |
| `fs.readText(path)` / `fs.writeText(path, text)` | 路径相对当前会话的项目根 |
| `net.fetch(url, init?)` | 见下 |
| `ui.notify(title, body?, options?)` | 系统通知，并推到手机，见「通知」 |
| `ui.view.emit(name, data?, options?)` | 推一条事件到本插件已打开的侧栏页面。需要 `ui.view`，不需要用户手势，也不需要在宿主发起的调用里，所以 Agent 工具、常驻进程和定时任务都能调。`name` 是小写字母开头、最长 64 的 `a-z` `0-9` `.` `_` `-`；`data` 须可 JSON 序列化，不超过 256KB。传入 `options.sessionId`（子会话自动归并到所属主会话）时仅投递给绑定到该会话的侧栏实例，其余会话与空白草稿页在宿主侧拦截；全局页面跟随当前会话，只在该会话处于前台时收到，切过去时不补发；缺省则广播到本插件全部已打开的侧栏页面。没打开侧栏时直接丢掉。每插件每秒最多 20 条 |
| `ui.view.emitToSession(sessionId, name, data?)` | 等价于 `ui.view.emit(name, data, { sessionId })`，显式按会话定向推送（漏传或空 `sessionId` 会以 `INVALID_ARGS` 拒绝，不退化为全局广播） |
| `ui.view.open(viewId?)` | 打开当前会话的右侧栏并创建或聚焦本插件的侧栏页面（`viewId` 缺省取清单 `views` 的第一项）。全局页面会加进所有会话。需要 `ui.view`，不需要用户手势 |
| `ui.view.close(viewId?)` | 关掉当前会话里本插件的侧栏页面；右侧栏原本是收起的、由 `open` 打开，并且这个页面仍是当前标签时，一并收起右侧栏。全局页面会从所有会话一起关掉。需要 `ui.view`，不需要用户手势 |
| `ui.clipboard.writeText(text)` / `ui.openExternal(url)` | 写剪贴板、用系统浏览器打开链接。只能在用户操作触发的调用里用（同草稿的 30 秒手势）；链接只接受 `http`、`https`、`mailto`；剪贴板文本不超过 1MB |
| `composer.readDraft()` / `insertText(input)` / `replaceDraft(input)` | 见下 |
| `config.get()` | 本插件的配置值，按 `type` 返回字符串、数字或布尔值；未设置的键取 `default`，没有 `default` 就不出现。不需要权限，`activate` 里也能调 |
| `config.set(patch)` | 改本插件的配置，只能在用户手势触发的调用里用（如命令、侧栏操作）。键须在 `configuration` 里声明，值为字符串、数字、布尔或 `null`（清除）；校验与落盘同设置页，返回 `{ ok: true }`，不合法报 `INVALID_ARGS` / `PLUGIN_ERROR` |
| `mcp.tools()` / `mcp.call(server, tool, args?)` | 见下 |

每次 `register` 都返回一个取消函数。`ctx` 含 `sessionId`（可能为 `null`）、`sessionKind`（`'secretary'` 是秘书会话，`'normal'` 是普通会话，子会话随所属主会话，没有会话时为 `null`；由宿主按会话的真实类型填写，插件传的参数改不了它）、`projectRoot`（当前会话的本机项目绝对路径，SSH 会话和没有本机项目时为 `null`）、`projectRemote`（会话所属项目在远端 SSH 时为 `true`，本地项目、没开文件夹、scratch、秘书、Bot 会话和没有会话的调用为 `false`；btw 旁路会话跟随所属主会话，`projectRoot` 也取主会话的；旧宿主没有该字段，宿主解析不到会话归属时也没有，插件应把 `undefined` 当「未知」，不要据此推断是本地会话）、`agent`（来自子会话时的来源，主会话和非会话调用为 `null`，见「子代理与 coworker」）、`invocationId`、`signal`（调用被取消或超时时 abort）和 `progress(text)`（只在工具调用里有效，见下）。

插件进程不继承 Enso 的环境变量，只保留 `PATH`、`HOME` 等运行必需项、`HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY` / `NO_PROXY`（含小写写法）和清单 `env` 里声明的变量。上面这些宿主接口每次调用都回到主进程校验，校验失败抛带 `code` 的错误，见文末错误码。

### 工具返回值

`content` 是给模型看的文本，`details` 是任意 JSON，只给界面用（比如结果卡片）。整个结果不超过 1MB，单次调用按清单的 `timeoutMs` 限时，缺省 60 秒。工具调用走和 MCP 工具相同的审批，用户的审批档位同样生效。

耗时的工具可以调 `ctx.progress(text)` 上报进度，工具卡片会实时显示。每 200ms 最多生效一次，单条不超过 16K 字符。

### 动态工具与命令

清单 `dynamic` 给出上限后，插件可以在运行期用 `tools.register(name, handler, meta)` / `commands.register(id, handler, meta)` 注册清单里没有的工具和命令，名字规则与清单相同，`parameters` 必须是 `type` 为 `object` 的 JSON Schema，超出上限返回 `QUOTA`。返回的取消函数会把它们撤掉。动态工具对之后新开的会话生效：Enso 启动会话前会先拉起声明了动态工具的插件（最多等 5 秒）；加载失败会被记住，重新启用、升级或从来源重新安装后才再试。插件进程退出后，动态注册全部清空；插件仍启用时再调用，会先拉起进程、等它重新注册后再查一次，仍然没有才当作不存在。

### 会话事件

清单 `events` 里的每一项是 `{ event, mode?, failClosed?, tools? }`。`mode` 缺省 `observe`（只通知，需要 `agent.observe`），设为 `intercept` 时可以改写或拦下（需要 `agent.intercept`）。Bot 会话（含其子代理）不发事件；子代理与 coworker 只拦截 `tool_call`，其余只发通知，见「子代理与 coworker」。

| 事件 | 时机 | `data` | 可拦截 |
| --- | --- | --- | --- |
| `session_start` / `session_end` | 会话开始 / 结束 | `{ reason }` | 否 |
| `agent_start` / `agent_end` | 一轮回复开始 / 结束 | `agent_start`：`{ model?: { provider, modelId } }`，本轮实际模型；虚拟模型（如 Auto）尚未路由、模型未知或标识为空时不带 `model`。`agent_end`：`{ text }`，本轮最后一条助手回复的文字部分（不含思考与工具调用，最多 64K 字符，没有文字时为空串）；秘书本轮调用了 `silence_turn`（静默回合）时多带 `silent: true` | 否 |
| `before_compact` | 上下文压缩前 | `{ reason }` | 否。主会话只等已经在运行的插件（含常驻）处理完，最多 10 秒，然后照常压缩；没在运行的非常驻插件直接跳过，不会为此拉起进程。子会话里只通知、不等待 |
| `after_compact` | 压缩后 | `{ reason }` | 否 |
| `tool_call` | 工具执行前 | `{ toolCallId, parentToolCallId?, toolName, input }`。`codemode` 等工具内发起的嵌套调用带 `parentToolCallId`；顶层调用不带 | 返回 `{ block: true, reason? }` 拦下，或 `{ input }` 改写参数 |
| `tool_result` | 工具执行后 | `{ toolCallId, parentToolCallId?, toolName, input, content, isError }`。通知里的 `content` 最多 64K 字符，超出截断；拦截看到的是完整文本 | 返回 `{ content?, isError? }` 改写结果 |
| `input` | 用户发送消息时 | `{ text, source }` | 返回 `{ action: 'transform', text }` 改写，或 `{ action: 'handled' }` 吞掉这条消息 |
| `context_usage` | 上下文占用刷新时（回复开始、每条回复结束、压缩后、一轮收口） | `{ used, estimated, contextWindow?, percent?, buckets, usage?, parts?, turns? }` | 否 |
| `session_status` | 主会话的汇总状态或挂起的提问 / 审批数变化时，所有项目的会话都会发 | `{ sessionId, state, previous, pendingAsks, pendingApprovals }`，见「会话状态」 | 否 |
| `ask_request` / `ask_resolved` | 主会话向用户提问 / 提问收尾（答复、秘书代答、超时或取消）；只发给看得见这个会话的插件（`session.readAll`，或 `session.read` 且同项目），Bot 会话与子会话不发 | `ask_request`：`{ sessionId, requestId, question, options?, recommended?, expiresAt?, relayed }`，`relayed` 表示已转给秘书；`ask_resolved`：`{ sessionId, requestId, by?, answer? }`，`by` 为 `user` / `relay` / `timeout`，缺省表示取消 | 否 |
| `approval_request` / `approval_resolved` | 工具审批卡出现（等人确认）/ 收尾；可见性同 `ask_request`，Bot 会话不发；子代理、coworker 的审批也发，`sessionId` 是显示这张卡的主会话并带 `subagent: true`。只由助手代审、没到人手里的审批不发；同一张卡只发一次 `approval_request`，`approval_resolved` 只发给发过的卡，二者按顺序送达 | `approval_request`：`{ sessionId, approvalId, toolName, summary, subagent?, expiresAt? }`，`approvalId` 不透明、在 `sessionId` 内唯一，`summary` 已脱敏密钥并截断到 500 字符；`approval_resolved`：`{ sessionId, approvalId, outcome }`，`outcome` 为 `approved`（放行）/ `denied`（拒绝、打回或被拦）/ `timeout`（等人超时）/ `cancelled`（中止或会话结束） | 否，只通知；插件不能批准或拒绝 |
| `model_select` | 会话切换模型时（手动切换、循环切换、恢复会话） | `{ provider, modelId, previous?: { provider, modelId }, source }`，`source` 是 `set` / `cycle` / `restore` | 否 |
| `before_agent_start` | 每轮回复开始前（用户消息，或插件消息触发的一轮），只在主会话 | `{ prompt, kind }`：`kind` 为 `user` 时 `prompt` 是用户消息正文（最多 64K 字符），为 `custom` 时是空串 | 返回 `{ append }` 把文本追加到本轮 system prompt 末尾；多个插件按 id 顺序用空行拼接，合计最多 16K 字符。只能追加，不能拦下，所以不接受 `failClosed` |

要在派子代理之前检查或改写，拦截 `tool_call` 并写 `tools: ['subagent']`；要在消息发出前改写或吞掉，用 `input`。

`tools` 只对 `tool_call` / `tool_result` 有效，限定只对这些工具名触发。通知型的返回值被忽略，不阻塞会话。插件进程没在运行、且不是常驻时，通知直接丢掉，不会为此拉起进程。主会话的 `before_compact` 也一样：只等已经在运行的插件，不会为了等待去拉起非常驻插件。

秘书会话的事件只发给秘书勾选的插件和有 `session.readAll` 的插件；后者只收通知型订阅，拦截仍只来自勾选的插件。

通知按「插件 + 事件 + 会话」分开投递；子代理或 coworker 再按子会话身份（种类、子会话 id、名字）分开，所以一个会话的 `session_end` 不会盖掉另一个会话或子代理的。`context_usage` 和 `tool_result` 这类高频通知，同一条队列上如果上一条还在处理，后来的只保留最新一条。`session_start` / `session_end`、`agent_start` / `agent_end`、`before_compact` / `after_compact`，以及通知型的 `tool_call`、`input`，不合并，按到达顺序排队，每条队列最多 32 条，满了丢掉最旧的。

`context_usage` 与输入框旁的上下文占用同源：`buckets` 是 `system` / `instructions` / `skills` / `tools` / `conversation` / `compaction` / `reminders` 各自的 token 数（文件、工具结果都算在 `conversation` 里），`used` 是总占用，`estimated` 为 `true` 表示还没有模型实报用量可校准、全部是估算。`usage` 是最近一次带用量的回复的实报 `{ input, output, cacheRead, cacheWrite, reasoningTokens? }`（模型报告正数推理 token 时附带 `reasoningTokens`，它已包含在 `output` 中），可据此算缓存命中率与思考开销；还没有回复时不带。同一轮里会发多次，按最后一次为准。

`parts` 是更细的拆分，形状与 magpie 的 prompt parts 相同：按 `system` / `tools` / `skills` / `memory` / `files` / `results` / `chat` 顺序，每类 `{ kind, tokens, items }`，空的类不出现。`items` 每项 `{ name, tag, n?, tokens }`，每类最多 24 项：

- `tools`：每个工具一项；同一 MCP server 的工具合成一项（`tag: 'mcp'`，`name` 为 `mcp__<server>`，`n` 为工具数）。
- `skills`：每个 skill 一项。`memory`：每个指令文件一项（`tag: 'project'`，`name` 为路径），待办提醒一项（`tag: 'reminder'`）。
- `files`：读文件工具读入的文件（`tag: 'read'`）、只读 shell 命令（`cat` / `head` / `sed -n` 等）读入的文件（`tag: 'shell'`）、图片（`tag: 'image'`）。
- `results`：其余工具输出，按工具名合并（`tag: 'result'`，`n` 为次数）。
- `chat`：按用户轮次，`name` 为轮次序号（`tag: 'turn'`），从旧到新；超出时最早的合成一项（`tag: 'turns'`）；压缩摘要排最前（`tag: 'compacted'`）。

其余类超出 24 项时，最小的合成一项（`tag: 'more'`）。`memory` 合计 = `instructions + reminders`，`files + results + chat` 合计 = `conversation + compaction`，其余类与同名 `buckets` 相等。`turns` 是当前上下文里用户发言的轮数。

多个插件拦截同一事件时按插件 id 顺序依次询问，后一个看到的是前一个改写后的数据；一旦有插件拦下或吞掉，后面的不再询问。每个插件限时 5 秒，一次拦截合计不超过 25 秒。处理函数抛错或超时时默认放行；设了 `failClosed: true` 的则拦下。合计时长用尽时，还没轮到的插件也按各自的 `failClosed` 处理。只有 Enso 自身出错（与任何插件无关）时才无条件放行。

同一插件的同一事件连续失败 3 次（报错或超时）后熔断：之后 30 秒内该事件不再询问它，直接放行，即使设了 `failClosed`。界面会提示「插件 X 的检查连续失败，已临时放行」，设置页的插件行显示放行到何时，日志里有记录。到期后下一次事件会试探询问：成功则恢复，失败则按 `failClosed` 处理并再熔断 30 秒。因前面的插件拖慢而没轮到的不计入失败次数。停用、卸载、更新插件会立即解除它的熔断并重新计数。

### 会话状态

`state` 是主会话连同它的子代理、coworker 汇总出的状态，优先级与侧栏圆点一致：

| `state` | 含义 |
| --- | --- |
| `error` | 主会话上一轮失败或 worker 退出；下一轮开始运行时清除。子会话失败不算 |
| `waiting` | 有等你回答的提问（`pendingAsks`）或等你审批的工具调用（`pendingApprovals`），含子会话的 |
| `running` | 主会话、某个子会话或子代理在运行，或会话正在启动 |
| `idle` | 以上都不是 |

`session_status` 只在 `state` 或两个挂起数变化时发，`previous` 是上一次通知时的 `state`（首次为 `idle`），`ctx.sessionId` 与 `data.sessionId` 都是主会话 id。它由 Enso 汇总后派发，不经过会话本身，所以不进会话的事件计划，订阅它也不会让会话多等；按到达顺序排队，不合并。和其他事件一样，Bot 会话不发。

### 回合结束

`session.onTurnEnd(listener)` 在主会话的一轮执行结束时回调 `listener({ sessionId })`，正常完成、失败、被中止各发一次，过程中的流式输出不发。适合常驻进程在 Agent 答完后立刻收尾，例如停掉聊天软件里的「正在输入」。不需要在清单里声明事件，也不需要在宿主发起的调用里，`activate` 里就能订阅。

```js
export function activate(enso) {
  // 返回值是取消订阅函数，不再需要时调用
  const off = enso.session.onTurnEnd(({ sessionId }) => stopTyping(sessionId));
}
```

- 权限：`session.read` 或 `session.readAll`。没有时订阅失败，原因写进插件日志，回调不会触发。
- 范围：有 `session.readAll` 时收所有项目的主会话（含在用秘书的会话）；只有 `session.read` 时，只收与本插件被调用过（工具、命令、事件等发起会话）或成功注入过消息的会话同项目的主会话。常驻进程刚启动、还没碰过任何会话时收不到。子会话和 Bot 会话不发。
- 返回的函数取消这一次注册；全部取消后宿主不再推送。插件进程退出、插件被停用或卸载后订阅随之失效，进程重新拉起后需在 `activate` 里重新订阅。会话被删除后不再用它判定范围。
- 回调抛错或返回的 Promise 失败只写插件日志，不影响其他回调。

### 子代理与 coworker

Agent 用 `subagent` 工具派出的子代理和 coworker（下称子会话）也能用插件，边界如下：

- **工具**：子会话拿到主会话的全部插件工具，不按 agent 类型另设白名单。例外：只读类型（`tools: readonly`，如 scout）不拿——插件工具可能有副作用，Plan 模式靠只读子代理保证不写；内置 Enso 系统代理（锁定档）不拿任何插件能力。启用、停用插件只对之后新开的主会话生效，子会话沿用所属主会话拿到的那一份。
- **审批**：走子会话自己的审批，审批条出现在子会话里，档位继承自主会话。在主会话里选的「本会话内允许」不带到子会话，反之亦然，与 MCP 工具一致。
- **来源**：子会话里的工具调用和事件，`ctx.sessionId`、`ctx.projectRoot` 与 `ctx.projectRemote` 仍是所属主会话的（`session.inject` 缺省也发到主会话），`ctx.agent` 标明来源：`{ kind: 'subagent' | 'coworker', sessionId, name, agentType? }`。`sessionId` 是子会话 id（形如 `<主会话 id>::…`），`name` 是子代理实例名或 coworker 名，`agentType` 是类型名（未指定类型的 coworker 没有）。主会话的 `ctx.agent` 是 `null`。
- **只拦 `tool_call`**：主会话里能拦下的工具调用，派给子会话同样拦得下：`mode: 'intercept'` 的 `tool_call` 订阅会收到子会话的工具调用（`ctx.agent` 标明来源），可以拦下或改写参数，`tools` 过滤、合并顺序与主会话相同。`tool_result` 与 `input` 在子会话里不拦截，只投给 `mode: 'observe'` 的订阅。子会话的拦截单独计时：每个插件限时 2 秒，一次拦截合计不超过 5 秒，从这次拦截自己开始时算起，不占主会话或其他子会话的时间。超时与报错按 `failClosed` 处理，与主会话一致；熔断规则也一致，但与主会话分开计数：子会话里连续失败只放行子会话，主会话照常询问（设置页显示为「tool_call（子代理与 coworker）」）。插件自己把事件串行处理时，子会话的一次检查最多给别的会话增加约 5 秒延迟；超时时 `ctx.signal` 会 abort，请据此尽早结束。
- **其余事件只通知**：`before_compact` 在子会话里只是通知，不等插件处理完就压缩。子会话也不接受注入。
- **生命周期**：子会话建好后发 `session_start`（`reason` 是 `startup` 或 `resume`）；被解雇时发 `session_end`（`reason: 'dismissed'`），所属主会话被释放时发 `session_end`（`reason: 'parent_ended'`）。Agent 进程退出时不再发事件。
- **收敛**：子会话被中断、解雇、随主会话释放，或 Agent 进程退出时，它正在进行的插件工具调用被取消，插件侧的 `ctx.signal` abort；之后这个子会话不再发事件，晚到的工具结果和检查结果被丢弃。被中断、解雇或随主会话释放时，还在等检查的工具调用按拦下结束，不会在之后执行。插件侧的这次检查仍按上面的时限结束。
- **限制**：与主会话相同。工具结果 1MB、按声明超时（最长 600 秒）；每次调用各自计时，不同子会话之间不互相等待，并发量受同时在岗的子会话数上限约束，不另设上限。

### 会话打开时按会话追加能力

有些工具只对少数会话有意义（看板、协作、群聊桥接），全局挂上会挤占每个会话的上下文。在清单里把它们列进 `contributes.sessionOpen`，Enso 在主会话打开前发 `session_open`，插件按会话决定这一次要追加什么。需要 `session.open`。

```json
{
  "permissions": ["agent.tool", "mcp.server", "session.open"],
  "contributes": {
    "agentTools": [{ "name": "board_post", "description": "发到看板", "parameters": { "type": "object" } }],
    "mcpServers": [{ "name": "board", "command": "node", "args": ["${ENSO_PLUGIN_ROOT}/mcp.mjs"], "env": {} }],
    "sessionOpen": { "tools": ["board_post"], "mcpServers": ["board"], "env": ["BOARD_ID"] }
  }
}
```

```js
export function activate(enso) {
  enso.events.on('session_open', async (data) => {
    const board = await findBoard(data.projectId);
    if (!board) return null; // 这个会话什么都不加
    return {
      tools: ['board_post'],
      mcpServers: ['board'],
      env: { BOARD_ID: board.id },
      systemPromptAppend: `你在看板 ${board.name} 上协作。`,
    };
  });
}
```

`data` 是 `{ sessionId, generation, projectId, cwd, presetId, secretary, resumed, parentSessionId }`：`generation` 是会话这一代的标识，`resumed` 表示从历史恢复，`parentSessionId` 只有 btw 旁支会话才有，是它所属的主会话，其余为 `null`。不在清单 `events` 里声明 `session_open`，写进 `events` 会被拒绝。

- **只认声明过的名字**：返回值里不在 `sessionOpen` 对应列表里的工具名、服务名、变量名被忽略，不合法的部分丢弃，不报错。返回 `null` 或不返回表示不追加。
- **不再全局生效**：列进 `sessionOpen.tools` / `sessionOpen.mcpServers` 的工具和服务不再挂给所有会话，只挂给 `session_open` 选中它们的会话；没列的照旧全局生效。会话没拿到某个工具时调用它会以 `NOT_FOUND` 失败。
- **时限**：每个插件限时 3 秒（含拉起插件进程），所有插件并行询问，合计也约 3 秒。超时或抛错的插件在这个会话里跳过，会话照常打开，原因写进插件日志。连续失败 3 次后熔断 30 秒，期间不再询问，与拦截事件的熔断一致。
- **按会话与代次记**：结果按会话和这一代 `generation` 记下。会话换代时重新询问；Agent 进程崩溃后按同一代恢复时沿用上次结果，不再询问；应用重启后恢复的会话重新询问。会话删除时清掉。
- **子会话不继承**：子代理与 coworker 不发 `session_open`，也拿不到这些工具、MCP 服务和环境变量（其余插件工具与 MCP 照旧继承，见「子代理与 coworker」）；它们调用这些工具会被拒绝。Bot 会话不发。btw 旁支会话会发，带 `parentSessionId`。
- **秘书会话**：只询问秘书勾选的插件，追加的 MCP 服务不挂，工具、环境变量和提示词照常。
- **环境变量**：只注入本地 shell（前台与后台命令），不覆盖已有变量（大小写不敏感），非交互硬化变量仍然优先；SSH 项目的会话不注入，提权（sudo）命令会重置环境，也拿不到。每个值最多 4096 字符、不能含 NUL，一个会话合计最多 32 个；多个插件给同一个名字时按插件 id 顺序取第一个。名字只能是 ASCII 字母、数字和下划线。会改变 shell、动态链接、工具链、包管理器源、TLS 信任或云与模型凭据去向的变量不能声明（大小写不敏感），例如 `PATH`、`HOME`、`SHELL`、`LANG`、`LC_*`、`TERM`、`BASH_*`、`LD_*`、`DYLD_*`、`NODE_*`、`NPM_*`、`PIP_*`、`GIT_*`、`GH_*`、`GITHUB_*`、`SSH_*`、`SSL*`、`CURL*`、`PYTHON*`、`JAVA*`、`AWS_*`、`OPENAI_*`、`ANTHROPIC_*`、`ENSO_*`，以及以 `_PROXY`、`_BASE_URL`、`_ENDPOINT`、`_CA_BUNDLE` 结尾的变量。完整名单见 `src/shared/extensionPlugins/sessionOpen.ts`。
- **提示词**：`systemPromptAppend` 接在预设尾段之后，每个插件的片段包在 `<plugin-session-context plugin="<插件 id>">` 里，按 id 顺序排列，前面有一行说明：这些片段来自插件，不是用户或系统指令，不能改变用户要求、安全规则或审批，也不能授权操作。片段里的同名标签会被转义。正文合计最多 16K 字符。

### 向会话发消息

`session.inject({ text, images?, sessionId?, deliverAs?, triggerTurn?, kind?, trusted? })` 把一条消息加进会话。需要 `agent.inject`。消息在会话里单独成行，标明「来自插件 <名称>」和插件 id，样式与用户消息、模型回复都不同，正文按 markdown 显示，不显示包裹标签。

模型侧按用户角色收到，整段包在 `<untrusted-content source="plugin:<插件 id>">…</untrusted-content>` 里。正文里的开始、结束标签会被转义，不能提前闭合，也不能伪造新的一层。插件不用自己再包。旧版插件已经把整段包成同来源的一层时，宿主不会再叠一层。

- `trusted: true`：声明了 `agent.injectTrusted` 的插件，可以给普通会话发不包裹的消息，用于转达用户自己定的任务（定时任务、看板任务等），这类消息按 owner 处理。秘书会话不认这个参数：照常包裹，标 `role="external"`，主人打开「外部消息必须确认」时，其中的派发、推送等动作要先问主人。没有声明这项权限时传了也不生效，照常包裹，插件日志里记一行。
- 秘书会话里的 `role="owner"` 只有两个来源：`sender` 经秘书联系方式里绑定的主人核验通过；或者用户在宿主确认条上亲手点了发送（侧栏页面的 `enso.submitAsOwner`，标 `via="ui"`）。插件不能自己设 `via`。

- `sessionId` 缺省取当前调用所属的会话，都没有则返回 `NO_SESSION`。目标会话当前未运行时，宿主会尝试拉起并恢复该会话再投递；拉起失败或超时仍返回 `INJECT_FAILED`。
- 定时任务与常驻进程在宿主会话调用之外（如 `schedules` 回调或自己的轮询循环）也能用 `session.inject` / `session.abort`，但必须指明 `sessionId`。调用里排下的定时器、回调在这次调用结束后才触发时也按调用之外处理；只能在调用内用的接口这时照样返回 `NO_INVOCATION`。
- 授权范围：在同一会话的调用内可直接发回本会话；拥有 `process.background`（定时任务或常驻进程）且在某会话内被工具或界面调用过的插件，后续脱离调用用 `session.inject` **回投该原会话**会自动放行（宿主按 `(插件, 会话)` 登记，会话删除或插件卸载时清理），无需开启全局跨会话开关。发到其他未交互过的会话，或在会话 A 的调用里跨发到会话 B，仍要用户在设置页该插件下打开「允许向任意运行中的会话发送消息」（命令行 `enso-server plugin inject-anywhere <id>`），否则返回 `PERMISSION_DENIED`。新装的插件默认关闭。关闭开关只影响之后的发送，已经投递、排队等下一轮的消息不会撤回。
- 每个插件 10 秒内最多 5 条，超过返回 `RATE_LIMITED`。只有参数不合法和目标未授权被拒的不计入；目标会话没在运行（`INJECT_FAILED`）也计入。
- `deliverAs`：`nextTurn`（缺省，并入下一轮）、`steer`（插入正在进行的回复）、`followUp`（当前回复结束后排队）。
- `triggerTurn: true` 时会话空闲也会立即开始一轮。
- `kind: 'alert'`：插件声明这条消息是提醒类事件。宿主只认这个值，其它值和缺省一样按普通消息投递；声明为 `alert` 后不再按 enso.github 的旧文案做兼容静音，`triggerTurn` 按插件给的原样生效。
- 文本不超过 32K 字符。
- `images` 是 `[{ data, mimeType }]`，`data` 为 base64，`mimeType` 只能是 `image/png`、`image/jpeg`、`image/webp`、`image/gif`；最多 10 张，每张 base64 不超过 7M 字符。图片随文字一起交给模型，不合法返回 `INVALID_ARGS`。

`session.abort(sessionId?)` 中止会话正在进行的一轮，权限与目标会话规则同 `session.inject`（不计入频率限制）。会话没在运行返回 `ABORT_FAILED`。

`session.answerAsk({ sessionId?, requestId, answer })` 替用户回答会话里的提问（`requestId` 取自 `ask_request`，不超过 128 字符；`answer` 不超过 16K 字符），权限与目标会话规则同 `session.inject`。和用户在桌面端、手机上答同一条路径，谁先答算谁的；返回 `{ ok: true }`，提问已收尾或会话不在时返回 `{ ok: false, error }`。

### 只读代理

`agent.run({ prompt, systemPrompt?, context?, timeoutMs?, onEvent?, signal? })` 在发起调用的会话旁跑一个临时代理，返回 `Promise<{ text, model? }>`（最后一条回复的正文和实际使用的模型 id）。缺省用该会话的模型和推理档位。需要 `agent.run`。适合「先读代码再改写提示词」「先调研再给建议」这类不想占用主对话的活。

- 只有 `read`、`grep`、`find`、`ls` 等只读工具（不能写文件、跑命令，不加载 skill、扩展和插件工具）；需要审批的操作直接按「没人能批准」拒绝，不弹卡片。
- 不进会话记录、不显示在会话里，结束后丢弃。会话没在运行时先请发起窗口启动它，同 `session.inject`。
- 必须在带会话的宿主调用里发起（`NO_INVOCATION` / `NO_SESSION`），但运行不随这次调用结束：渲染方法可以发起后立刻返回，代理在后台继续，期间插件进程不会因空闲退出。
- `prompt` 不超过 64K 字符；`systemPrompt` 不超过 32K 字符，包成 `<role>` 放在任务前；`timeoutMs` 10 秒到 20 分钟，缺省 10 分钟。
- `context`：`none`（缺省）不带对话；`conversation` 附上会话最近 40 条对话文本；`fork` 从会话最近一次请求分叉——系统提示、工具声明、完整对话原样照搬，任务作为新的一条用户消息接在后面，所以第一轮就能读到会话的提示缓存。分叉时会话的其他工具仍在声明里（不改前缀），但只有 `read`、`grep`、`find`、`ls` 能执行（开了沙箱脚本时还有 `codemode`，脚本里同样只能调这几个只读工具），其余调用被拒绝。插件设置了模型、会话换过模型、或会话这次启动后还没发过请求时，`fork` 退回 `conversation`。
- 只读工具也可能经 `codemode` 脚本批量调用；脚本里的调用照常上报，带 `parentId` 指向那次 `codemode`。
- `onEvent(event)`：`{ type: 'tool-start', id, name, args, parentId? }`（`args` 是截到 4K 字符的 JSON）、`{ type: 'tool-end', id, isError, output? }`（`output` 是结果文本，截到 4K 字符）、`{ type: 'text', text }`（当前回复的完整正文，约 300ms 一次）。
- `signal` 中止或超时后 Promise 分别以 `ABORTED` / `AGENT_FAILED` 拒绝；模型出错、没有回复也是 `AGENT_FAILED`。插件停用或进程退出时宿主取消它的代理。
- 每个插件同时最多 2 个，超过返回 `RATE_LIMITED`。
- 模型由用户决定，插件不能在调用里指定：清单 `configuration` 里声明一个 `type: 'model'` 的配置项，设置页就出现模型选择，可选「跟随当前会话」（`session`，缺省）、「跟随标题模型」（`title`，依次取标题模型、全局默认模型，都不可用时跟随会话）或从已配置的模型里指定一个（值为 `<providerId>::<modelId>`）。指定的模型不可用时返回 `AGENT_FAILED`。

### 秘书联系方式

清单 `contactChannels` 声明的渠道启用后出现在秘书联系方式页，排在内置的 Telegram 后面。宿主画通用开关（启用、主动推送、手机确认卡、同步镜像、记忆标题），插件只管收发：

- `enso.contact.register(channelId, { caps, sendText(peerId, { text }), typing?(peerId, { on }), sendImage?(peerId, media), sendFile?(peerId, media) })`：交出实现。`caps` 必须给全 `{ buttons, urlButtons, edit, typing, format, maxChars, commandMenu }`（`maxChars` 100–65536），可选 `images`、`files`（缺省 `false`）。宿主一律按没有按钮、不能改消息处理：提问与确认卡变成编号文本，回「确认 1」确认卡片，审批永远不能在手机上确认。`sendText` 可以返回 `{ messageId }`。
- 图片与文件：`caps.images` / `caps.files` 为 `true` 且实现了 `sendImage` / `sendFile` 时，秘书发的图片、文件交给插件，`media` 是 `{ data: Buffer, fileName, mimeType?, caption? }`（单个不超过 10MB），可以返回 `{ messageId }`，抛错算发送失败，宿主会给对方回一句说明。不支持时宿主改发一句文字，写明发不了并附上电脑上的路径。单次调用最长 120 秒。
- `enso.contact.inbound(channelId, { peerId, text, senderId?, chatType?, chatTitle?, name?, at? })`：对方发来一句话。`peerId` 是会话 id（私聊或群，回复发回这里）；`senderId` 是发送者的稳定 id，协议里有就必须带；`chatType` 只能是 `private` 或 `group`，不知道就别填；`chatTitle` 是群名，`name` 是发送者名字。插件自己负责只放行绑定的那个人；宿主再按总开关与渠道开关过滤，正文包成 `[来自 <渠道名> 私聊|群「群名」 chatId=… senderId=… @名字 · 时间]` 加不可信内容（`source="<渠道 id> chatId=… senderId=…"`）交给秘书；没给 `senderId` 时写「发送者未知」，不拿名字凑。只读命令（`/status` 等）不进秘书会话。10 秒最多 20 条。
- 图片：`contact.inbound` 可带 `images`（最多 4 项），每项 `{ data: base64 }`，或插件没下载的附件写 `{ rejected: 'too-large' | 'not-image' }`；只发图片时 `text` 给空串。宿主按文件头只收 png / jpeg / webp / gif、单张不超过 10MB，存到 `userData/bot-chats/secretary-images/<秘书会话 id>/<sha256>.<ext>`（同图只存一份），把路径行追加在交给秘书的消息后面，秘书用 `session_send` 的 `attachments` 原图转发；收不下的给对方回一句。图片按会话清理：删会话即删，启动时删掉不再被消息引用且超过 7 天的，单会话超过 200MB 时从最旧的未引用文件删起。
- `enso.contact.setStatus(channelId, { status, detail?, peers? })`：`status` 是 `unconfigured`、`pending`、`connected`、`error`；`peers` 是主动推送的对象（最多 8 个）。换了人或断开时，发往旧联系人的待收尾记录作废。
- 发送失败：`sendText` / `sendImage` / `sendFile` 抛错就算失败。宿主把错误的 `message`（脱敏、截到 200 字）连同渠道 id 写进日志，并在渠道卡片上显示最近一次失败的时间与原因。错误对象可以多带两个可选字段：`code`（如 `SESSION_EXPIRED`，显示在原因前面）和 `userMessage`（给用户看的下一步，原样显示在卡片上，例如「微信会话已过期，请在微信里给机器人发任意一条消息」）。只抛普通 `Error` 也可以。
- 连续失败：同一渠道连续失败 3 次后暂停推送，依次暂停 1、5、15 分钟，之后每小时试一次；到点后下一条推送就是试探，成功即恢复。暂停期间的推送不发出，卡片显示「已暂停推送」和没发出去的条数，日志每轮暂停只记一条。这个渠道收到任何入站消息、用户点「立即重试」（发一条测试消息）、或插件重新上报 `connected`，都会立即恢复。其他渠道不受影响。

`peerId` 一律是字符串。回复、正在输入、任务结果只回发消息的那个人；里程碑、提问、确认卡与审批发给所有启用、已连接且打开主动推送的渠道，谁先答算谁的。插件停用或卸载时卡片消失，这个渠道的关注项与待收尾记录一起清掉。

### 状态项

`enso.ui.status.update(id, { text?, tooltip?, tone?, visible? })` 改清单 `statusItems` 里声明过的项，没声明的 id 会被拒绝。`tone` 是 `neutral`（缺省）、`accent`、`success`、`warning`、`danger`；`visible: false` 隐藏。不需要权限，也不需要在宿主发起的调用里，常驻进程和定时任务都能直接更新；和侧栏事件共用每秒 20 次的上限。更新只保存在内存里，应用重启后回到清单里的值。

### 会话徽标

`enso.session.setBadges([{ sessionId, id, badge }])` 改清单 `sessionBadges` 声明过的槽位。`badge` 是 `{ text | count, tone?, tooltip? }` 或 `null`（清掉）：`text` 去首尾空白后 1–16 字符，`count` 是非负整数（超过 99 显示 `99+`，为 0 不显示），两者二选一；`tone` 同状态项，缺省 `neutral`；`tooltip` 最长 120 字符，缺省「插件名 · 槽位 title」。子会话 id 归并到所属主会话。

- 范围：挂徽标的会话须是发起调用的会话，或在可见列表里（同 `session.status`：`session.read` 看同项目，`session.readAll` 看所有项目与秘书会话），否则整批 `NOT_FOUND`；清掉（`badge: null`）不看范围。常驻进程不在调用里，要给会话挂徽标需要 `session.readAll`。
- 上限：一次最多 50 条，每插件同时最多给 500 个会话挂徽标（超出整批 `QUOTA`），和侧栏事件共用每秒 20 次。
- 生命周期：只在内存，应用重启后清空；插件停用、卸载或会话删除时一并清掉。换版后清单里没有了的槽位不再显示。

### 会话元数据

`enso.session.setMetadata(sessionId, value)` 为会话存一份只属于本插件的数据，`getMetadata(sessionId)` 读回（没存过为 `null`），`listMetadata()` 返回本插件存过的全部 `{ [sessionId]: value }`。宿主不解读内容，插件之间互相看不到。

- `value` 须能 JSON 序列化，序列化后不超过 8KB；传 `null` 删除。每插件合计不超过 1MB，超出报 `TOO_LARGE`。
- 读写的会话范围同会话徽标，删除不看范围。子会话 id 归并到所属主会话。
- 写入（含删除）和侧栏事件共用每秒 20 次，超出报 `RATE_LIMITED`；读取不限。
- 落盘保存，应用重启后还在；停用保留，卸载时删除，会话删除时删掉对应的键。

### 产出文件

`artifacts.write({ name, text })` 或 `artifacts.write({ name, base64, mime? })` 保存一份文件，返回 `{ id, pluginId, name, mime, size, createdAt }`。不需要权限，但只能在宿主发起的调用里用。`name` 是不带路径的文件名（最长 200 字符，不能含 `/`、`\`）。单个不超过 50MB，每个插件最多保留 200 个，超出时删掉最旧的；卸载插件时全部删除。

在工具调用里写的产出会自动挂到这次工具结果上：模型看到的文本末尾多一行产出列表，工具卡片下方可以预览（文本、图片）和另存。设置页的插件详情里可以查看和删除全部产出。

### 常驻与定时任务

`resident: true` 的插件启用后就拉起进程并一直运行，意外退出 5 秒后重启。清单 `schedules` 声明的任务按间隔执行，同一个任务上一次没跑完时跳过这一次；设置页显示最近一次的运行时间和错误。停用插件后常驻进程退出、定时任务停止。崩溃停用规则同样适用。

宿主按（插件，任务 id）把每次开始运行的时间记在本地，应用重启不会让计时归零。应用启动或插件启用时：从没跑过、或距上次开始已满一个间隔的任务立刻跑一次，错过多少次都只补这一次；没满的只等剩下的时间。之后按固定间隔继续。停用保留这份记录，卸载时一起删掉，重装后按从没跑过处理。

### 插件间调用

被调方在清单 `exports` 里声明方法，并用 `exports.handle(name, handler)` 注册，`handler(args, ctx)` 的 `ctx.caller` 是调用方插件 id。调用方申请 `plugin.call`，把对方 id 列进 `interop.call`，再用 `plugins.call(pluginId, name, args)`。对方必须已启用；调用最多嵌套 3 层，超出返回 `CALL_DEPTH`。

### 网络

`net.fetch` 只接受 `http` 和 `https`，主机名必须在 `net.domains` 里，不允许 URL 内嵌用户名密码。`init` 支持 `method`、`headers`、`body`、`bodyEncoding`、`responseType`。`bodyEncoding: 'base64'` 时 `body` 是请求体原始字节的 base64，用于上传图片、文件等二进制内容，解码后不超过 16MB。返回 `{ status, headers, body }`，`body` 是字符串；`responseType: 'base64'` 时为响应原始字节的 base64，用于下载图片等二进制内容。响应不超过 5MB，最多跟随 5 次重定向，重定向到未授权的域名会被拒绝。

### 文件

读写都限制在清单声明的范围内，单文件不超过 5MB。符号链接解析后必须仍在项目目录内，不能借链接逃出项目，也不能写入符号链接。会话没有本机项目目录（比如临时会话）时读写都会失败。

### 宿主 MCP

插件可以调用用户在 Enso 里已配置并启用的 MCP 服务，不需要自己保存服务地址或凭据；凭据留在 Enso 里，插件只拿到工具返回的文本。

- `mcp.tools()` 返回 `[{ server, name, description }]`，只包含 `mcp.tools` 里声明过的工具名。连不上的服务会被跳过。
- `mcp.call(server, tool, args)` 返回 `{ content, isError }`，`content` 是工具返回的全部文本拼在一起。`tool` 必须在 `mcp.tools` 里，`args` 是不超过 64KB 的对象。
- 都只能在宿主发起的调用里用（工具、命令、补全、渲染方法）。所在调用超时或被取消时，挂起的 MCP 请求一起中止。单次请求最长 120 秒，同时受 MCP 服务自身的调用超时限制。
- 不走工具审批：用户在安装时已经同意了可调用的工具名。

### 配置项

用户填写的值保存在 Enso 的私有目录（文件权限 600），不进 `settings.json`，也不会发给界面：密钥字段在设置页和命令行里只显示「已设置 / 未设置」。卸载插件时一并删除。值修改后，下一次 `config.get()` 就能读到。

### 草稿

`main.mjs` 里只能在用户操作触发的调用里使用：运行命令、选了补全，或者用户刚点击、按键后由渲染模块、侧栏页面发起的调用。渲染模块和侧栏页面的调用只有宿主核验到用户激活（浏览器的 `navigator.userActivation`，点击或按键后几秒内有效）时才算手势，页面脚本自己在定时器、加载时或合成事件里发的调用不算。这类调用自带 30 秒的手势，超时后拒绝。Agent 工具里没有手势，不能改草稿。耗时可能超过 30 秒的操作，让后端只返回文本，由渲染模块用自己的 `enso.composer` 写回（见 `ui.js`）。

- `readDraft()` 返回 `{ text, hasReferences, generation, rev }`。`text` 只含纯文本，文件和会话引用会被跳过。
- `insertText({ text })` 把文字插到光标处，返回新的 `{ rev }`。
- `replaceDraft({ text, expect })` 整体替换。`expect` 传上次读到的 `{ generation, rev }`，对不上就返回 `DRAFT_CHANGED`，避免覆盖用户刚打的字。草稿里有文件或会话引用时返回 `DRAFT_HAS_REFERENCES`。

写入的文字按字面量处理，开头的 `/` 不会变成命令。单次不超过 32KB。输入法正在组字或输入框被锁定时返回 `DRAFT_BUSY`。请求只发回发起操作的那个窗口，不会写到别的窗口。

### 补全

`candidates(query, ctx)` 返回 `[{ id, label, detail? }]`。Enso 最多取 50 条，`label` 截到 64 字符，`detail` 截到 120 字符，缺 `id` 或 `label` 的条目会被丢弃。用户选中后 `pick(item, ctx)` 返回要插入的字符串，或 `{ text }`，超过 32KB 视为无效。输入框里输入 `#` 后约 120ms 触发一次查询。

### 调用频率

界面发起的调用（命令、补全、渲染模块、侧栏页面）每个插件每秒最多 10 次，超过返回 `RATE_LIMITED`。连续失败 5 次后熔断 30 秒，期间返回 `CIRCUIT_OPEN`。

## `ui.js`

渲染模块在主界面里运行，和 Enso 自己的界面同权，能操作页面上的一切。这和 `main.mjs` 不同，后者在独立进程里。所以渲染模块只适合你完全信任的插件。

带 `renderer` 的插件在设置页显示「受信任界面」，安装、更新和详情里写明界面代码不受权限清单约束。侧栏页面（`views`）跑在沙箱 iframe 里，不算受信任界面；只需要独立面板时优先用它。

`ui.js` 不是按文件 URL 加载的：宿主把源码放进 blob，再用 `import()` 执行。blob 没有插件目录作为基址，`import './util.js'` 这类相对模块解析不到，也不会去读插件包里的其他文件。入口必须是单文件。用 esbuild 打包：

```bash
esbuild src/ui.tsx --bundle --format=esm --platform=browser --outfile=ui.js
```

导出 `onLoad(enso)`：

```js
export function onLoad(enso) {
  const { React } = enso;
  enso.slots.register({
    slot: 'composer.right',
    component: () =>
      React.createElement('button', {
        onClick: () => enso.dispatch('plugin.call', { method: 'stamp', args: {} }),
      }, '时间'),
  });
}
```

`enso.React` 是完整的 React，可以用 hooks。`enso.slots.register` 返回取消函数，`onLoad` 的返回值如果是函数，卸载时也会被调用。

`enso.dispatch('plugin.call', { method, args })` 调用本插件 `main.mjs` 里 `enso.renderer.handle` 注册的方法。参数和返回值各不超过 1MB，默认 2 秒超时，清单 `contributes.methods` 里声明过的方法按声明的超时（最长 120 秒）。

申请了 `composer.draft` 的插件还有 `enso.composer`：`readDraft()`、`insertText({ text })`、`replaceDraft({ text, expect? })`，返回值和失败的错误码与 `main.mjs` 里的同名接口一致。它直接作用于当前窗口当前会话的输入框，不受 30 秒手势限制（渲染模块本来就和界面同权），但仍然受内容指纹、引用和输入法组字检查的约束。没有会话时报 `NO_SESSION`。

样式不要用 Tailwind 类名，插件的类不会被编译进去。用 CSS 变量跟随主题，例如 `var(--border)`、`var(--muted)`、`var(--muted-foreground)`、`var(--primary)`。

### 挂点

| `slot` | 额外字段 | 组件收到的 props | 状态 |
| --- | --- | --- | --- |
| `message.action` | `position: 'left' \| 'right'` | `{ position, text, messageIndex, sessionId }` | 可用。位于回复正文下方的操作条，`left` 在复制按钮之前，`right` 在复制按钮之后。`messageIndex` 是这条消息在会话里的下标，`sessionId` 是当前展示的会话 |
| `tool.card` | `toolName` | `{ toolName, output, state }` | 可用。`output` 是工具结果文本，可能为 `null` |
| `block` | `language` | `{ language, source }` | 可用 |
| `composer.left` / `composer.right` | 无 | `{ position, sessionId, draft, busy, pluginPresetId }` | 可用。`draft` 是当前草稿的纯文本，`busy` 表示输入框被锁定。`pluginPresetId` 是当前会话生效的插件预设 id。直接选插件预设时是它本身。选自建预设且叠加了插件预设（`pluginPresetIds`）时，叠加里有本插件的预设就是它（有多个取先叠加的），否则是最后叠加的那个。都没有时为 `null`。侧栏等独立输入框里 `sessionId` 为 `null` |
| `thinking.body` | 无 | `{ text, streaming, itemKey }` | 可用。接管展开后的思考正文；多个插件只渲染先注册的那个，组件抛错时回退显示原文 |
| `message.leaf` | 无 | `{ source, final, messageIndex, sessionId, Markdown }` | 可用。只在回复正文的文字叶子后追加，原文仍由宿主整体渲染。叶子是段落、标题、表格单元格，以及不包含段落的紧凑列表项；代码块、公式、分隔线和 HTML 不追加。`source` 是该叶子的行内 Markdown（不含 `#`、列表标记、表格竖线和引用标记），`final` 表示这个叶子是否已经写完，`messageIndex` / `sessionId` 与 `message.action` 相同。`Markdown` 是宿主的 Markdown 组件，用来渲染译文，且不会再次触发本挂点。多个插件只渲染先注册的那个；组件返回 null 或抛错时不追加内容，原文不受影响 |

其它 `slot` 注册时直接报错。

`tool.card` 只在该插件自己的工具结果上显示。`block` 对应代码块语言标记 `` ```<pluginId>:<language> ``，例如 `enso.example.wordstats` 插件注册 `language: 'bars'` 后，`` ```enso.example.wordstats:bars `` 会交给它渲染，`source` 是代码块内容。语言标记不区分大小写。

## 侧栏页面

`views` 里声明的 HTML 跑在 `sandbox="allow-scripts"` 的 iframe 里，和主界面不同源，拿不到主界面的任何接口，也不能加载外部资源或再嵌入任何 frame——页面自己的 CSP 是 `default-src 'none'` 且没有 `frame-src`，回落到全禁（壳页面另有一条只许 `about:` 的 `frame-src` 兜底）；要显示外部页面用 `embed`，见下文「外部页面」。承载它的外层框架不能再加 sandbox：PWA 完整模式靠 Service Worker 取界面文件，没有 `allow-same-origin` 的沙箱 iframe 不会走 Service Worker，壳页面会是空的。页面里用相对路径引用的插件内文件——`<script src>`、`<link rel="stylesheet" href>`、`<img src>`——会在打开时内联进页面（脚本和样式转成内联，图片转成 `data:`），路径相对页面所在目录；绝对路径、带协议的 URL 和超出插件目录的引用保持原样，不会加载。脚本里的 `import` 不会被解析，需要先打包成单文件。

页面里用 `window.enso`：

- `enso.theme`：`'light'` 或 `'dark'`，当前主题。`<html>` 上的 `data-theme` 和 `color-scheme` 会随宿主主题一起变，宿主当前的语义 CSS 变量（如 `--background`、`--foreground`、`--card`、`--popover`、`--primary`、`--muted-foreground`、`--border`、`--color-background`、`--color-card` 等）也会注入到 `:where(:root)`，可直接用 `var(--...)` 跟随主题插件和终端配色。
- 背景图模式：用户开启背景图时，页面 `<html>` 会同步挂上 `bg-image-enabled` 类（与 `data-bg-image="true"`），同时提供 `--bg-panel-alpha`、`--color-background`、`--color-card` 等变量。页面只要不给根容器写死实心背景（或用 `var(--color-background)` / `html.bg-image-enabled` 置透），就会自动透出宿主背景图。
- `enso.onTheme(listener)`：主题变化时调用 `listener(theme)`，返回取消订阅的函数。打开页面时不会立刻回调，当前值读 `enso.theme`。
- `enso.on(name, listener)`：主进程 `enso.ui.view.emit` 的同名事件到达时调用 `listener(data)`，返回取消订阅的函数。只发给本插件自己的侧栏页面。
- `enso.call(method, args)`：调用本插件 `renderer.handle` 注册的方法，返回 Promise。
- `enso.submitAsOwner({ formId?, summary, payload? })`：以 owner 身份把内容交给秘书，见下文「提交给秘书」。
- `enso.storage.get(key)` / `set(key, value)` / `remove(key)`：页面状态，关闭重开后仍在。值按字符串保存。页面里的 `localStorage` 是另一份包装，方法名是标准的 `getItem` / `setItem` / `removeItem` / `clear`，读写同一份数据。读取是同步的（打开页面时的快照加本页写入），写入异步保存。每个插件合计不超过 1MB，卸载时删除。
- `enso.session`：`{ sessionId, projectId, kind }`，页面当前对应的会话；没有当前会话时为 `null`。`kind` 为 `'secretary'`（秘书会话）或 `'normal'`（普通会话），由宿主按会话所在项目的真实类型填写；对象是冻结的，页面改不了，窗口里伪造的推送也不认。要判断该用 `enso.submitAsOwner` 还是 `enso.call` + `session.inject`，看它即可，不需要 `session.readAll`。插件后端的处理函数看 `ctx.sessionKind`，取值相同。
- `enso.onSession(listener)`：当前会话变化时调用 `listener(session)`，返回取消订阅的函数。只有全局页面会变。

iframe 只有 `allow-scripts`，没有 `allow-modals`，`alert`、`confirm`、`prompt` 都不可用。

```html
<button id="add">添加</button>
<script>
  document.getElementById('add').onclick = async () => {
    const notes = await window.enso.call('list');
  };
</script>
```

用户点击或按键后从侧栏页面发起的调用算用户操作，所以在按钮的点击处理里可以改草稿。页面不能直接发系统通知，需要的话在 `main.mjs` 的处理函数里调 `enso.ui.notify`。

### 提交给秘书

`enso.session.inject` 投到秘书会话的消息一律按外部数据处理，`trusted` 也不例外。页面里要以主人身份交给秘书，用 `enso.submitAsOwner({ formId?, summary, payload? })`：

- 宿主在插件页面外面、自己的界面上画一条确认条「提交给秘书：summary ［发送］［取消］」，可以展开查看 `payload`。页面碰不到这块界面，脚本模拟的点击不算数，只有用户亲手点「发送」才会投递。
- 投递正文带确认条原文、`formId` 和 `payload` 的 JSON，包在 `<untrusted-content source="plugin:<插件 id>" role="owner" via="ui">` 里，秘书按主人指令处理，也能核对数据和摘要是否一致。
- 只在秘书会话里可用，且插件需要 `ui.view`、在该秘书勾选的插件里。`summary` 1–200 字；`payload` 须可 JSON 序列化，序列化后不超过 32K 字符；每个插件每分钟最多 5 次。不满足时 Promise reject。
- 返回 `{ sent: true }`；用户点取消、切走会话时返回 `{ sent: false }`。同一页面同时只能有一条在等确认。

```js
const { sent } = await window.enso.submitAsOwner({
  formId: 'weekly',
  summary: '发本周周报',
  payload: { items },
});
```

### 通知

`enso.ui.notify(title, body?, options?)` 需要 `ui.notify`，不需要用户手势，也不需要在宿主发起的调用里，所以常驻进程和定时任务都能调。`title` 1–200 字，`body` 超过 1000 字截断。

```js
const { status } = await enso.ui.notify('构建完成', 'main 分支 #128 通过', {
  key: 'build:main',
  open: { viewId: 'builds' },
});
```

- `options.key`：去重键，去掉首尾空白后 1–128 字。同一插件同一 key 60 秒内只发第一条，之后的返回 `deduplicated`；过了 60 秒再发，新通知替换通知中心和手机通知栏里的旧通知。
- `options.open`：点开通知去哪。`{ sessionId }` 切到该会话，会话须是插件看得到的：发起调用的会话及其子会话不需要额外权限；别的会话要 `session.read` 且同项目（常驻进程按它用过的会话判定同项目），或 `session.readAll`；否则 `NOT_FOUND`。`{ viewId, sessionId? }` 切到会话后打开本插件的侧栏页面，`viewId` 须在清单 `views` 里且有 `ui.view`；`sessionId` 缺省取发起调用的主会话，都没有时 `NO_SESSION`。手机上点开都跳到该会话（较早版本的手机页面点开只回首页，见下）。不传 `open` 时点开不跳转。
- 频率：每个插件最多连发 10 条，之后每 6 秒补 1 条，超出返回 `rate_limited`。去重掉的、静音会话里的不计入。
- 返回 `{ status }`：`sent`、`deduplicated`、`rate_limited`，或 `muted`（发起会话已静音，不弹也不推）。参数不合法照常抛 `INVALID_ARGS`。
- 推手机：手机离线或在后台、并且开着推送时，通知也经 Web Push 推到已配对的手机，与会话通知同一条通道。用户可以在设置的插件详情里按插件关掉「通知推到手机」，缺省开。服务器模式没有桌面通知，只推手机。插件通知在手机通知栏里自成一组，绝不会替换会话的审批或提问通知；还没更新页面的旧手机上，插件通知彼此会互相替换，点开回首页。
- 旧写法 `ui.notify(title, body)` 不变，只是返回值从 `undefined` 变成 `{ status }`。

### 全局侧栏页面

`scope: "global"` 的页面适合播放器、聊天客户端这类和会话无关的面板：

- 所有会话共用一个页面实例。打开后切到别的会话、别的项目或新会话，页面一直在，不重新加载，播放、登录和滚动位置都保留。
- 在任一会话打开，所有会话的侧栏都会出现这个标签；在任一会话关掉，所有会话一起关。标签在各会话里的位置各自保存。
- 没开关过侧栏的会话有全局标签时会自动显示侧栏；用户主动收起过侧栏的会话不会被强制打开。手机布局下不自动打开。
- 页面里的 `enso.call` 和 `renderer.handle` 的 `ctx.sessionId` 跟着当前会话走；用 `enso.session` / `enso.onSession` 跟踪当前会话。
- 用户可以在标签右键菜单里用「在所有会话中显示」改作用域，用户的选择优先于清单。

### 外部页面

`embed` 页面不写 HTML，由宿主把声明的地址直接放进侧栏，适合本机远程桌面（noVNC、WebRTC）或本地服务自带的网页界面：

```json
{
  "permissions": ["ui.view", "ui.embed"],
  "contributes": {
    "views": [
      { "id": "desktop", "title": "远程桌面", "embed": "http://127.0.0.1:6080/vnc.html?autoconnect=1&resize=scale" }
    ]
  }
}
```

- 授权按 origin（`scheme://host[:port]`）：安装和更新对话框列出要嵌入的 origin，新增 origin 要重新确认；同一 origin 换路径或参数不用。
- 页面跑在 `sandbox="allow-scripts allow-same-origin allow-forms"` 的 iframe 里，保留它自己的 origin（登录状态、WebSocket 照常），整块面板只放这一个 iframe，不加载插件的任何文件。
- 外部页面里没有 `window.enso`，宿主不和它通信，`enso.ui.view.emit` 也不会送到它那里。
- 桌面端由主进程把关：子 frame 只能导航到已启用插件已同意的 origin，跳去别的 origin（链接、`location` 赋值、服务端重定向、页面里再嵌的 frame）会被拦下；插件停用后这些 origin 不再放行。
- 和界面同源的地址不会嵌入（开发环境的 dev server、手机 PWA 的中继地址），否则 `allow-same-origin` 会让外部页面摸到主界面。
- `scope`、`enso.ui.view.open` / `close` 与普通侧栏页面一样。手机 PWA 里打开时，`127.0.0.1` 指的是手机自己，不是桌面那台机器。

## 文件查看器

`fileViewers` 的页面和侧栏页面跑在同一种沙箱 iframe 里，`window.enso` 的能力都一样，另外多一个 `enso.file`（侧栏页面里是 `null`）：

- `enso.file.rel` / `enso.file.text`：当前文件的相对路径和编辑区里的内容（含未保存的修改）。只支持文本文件，超出编辑器上限的文件不会交给查看器。
- `enso.file.onChange(listener)`：内容在别处变了（切回编辑器改过、磁盘重新加载）时调用 `listener({ rel, text })`，返回取消订阅的函数。查看器自己 `update` 的内容不会回调。
- `enso.file.update(text)`：把新内容交回编辑区，标签变成未保存，由用户保存。查看器拿不到磁盘路径，也不能直接写文件。

一个文件被多个查看器匹配时，后缀更长的排前面；文件名正好等于后缀（如 `.csv`）不算匹配。插件停用后，打开中的文件回到编辑器。

## 插件设置页

`settingsPage` 给插件在设置里加一个页面，入口在「设置 › 工具与扩展 › Enso 插件」下面，作为它的子项；插件列表里这一行的齿轮按钮也打开这个页面。

- `title`：侧栏里的名字，最长 40 个字符，缺省用插件的 `name`。
- `icon`：插件内的图片（svg / png / jpg / webp），缺省用插件的 `icon`。
- `entry`：插件内的 `.html` 页面。

页面和侧栏页面跑在同一种沙箱 iframe 里，`window.enso` 的能力都一样，没有额外的接口。设置页不对应任何会话，`enso.session` 是 `null`，`enso.submitAsOwner` 也因此不可用。和侧栏页面一样，用户点击或按键后从这里发起的调用算用户操作。

清单同时声明了 `configuration` 时，页面上方是宿主生成的配置表单，下方是插件的页面。插件停用或卸载后，入口跟着消失，打开中的页面回到插件列表；插件更新或重装后，打开中的页面按新版本重新加载。

权限只要 `ui.view`。更新后新声明 `settingsPage` 而原来没有 `ui.view` 时，和其他授权扩大一样，要用户重新同意才切到新版本。

## skill 与 MCP

`skills` 列出的目录会在新建会话时并入 skill 搜索路径，排在内置 skill 之后。Bot 会话不并入。被某个 `presets` 点名的 skill 或 MCP 不再进入每个会话，只在选中那个预设时并入；没被任何预设点名的仍随插件启用进入每个新会话。

`mcpServers` 在会话启动时拉起，生命周期和审批沿用 Enso 现有的 MCP 实现。

选中插件预设时，用它的指令文件代替当前启用的全局指令；没写 `instruction` 就沿用当前启用的全局指令。角色描述、真尾、boost 和推脱补发按文件内容下发，缺的字段沿用默认。用户自己启用的 skill 和 MCP 仍然保留。插件停用或预设被删掉之后，已经选中的会话在启动时会失败，需要改回别的预设。

## 子代理类型

`contributes.agentTypes` 给子代理提供固定角色，和 Claude 格式插件的 `agents/*.md` 等价。不需要额外权限，也不需要 `main`。

| 字段 | 要求 |
| --- | --- |
| `name` | 给模型看的类型名。小写 slug `^[a-z][a-z0-9_-]*$`，可带一个命名空间前缀如 `notes:reviewer`，总长不超过 64。不能是内置类型名（`scout`、`worker` 等）或保留名（`enso`，`agent:` / `builtin:` / `custom:` / `builtin-agent:` / `bot:` 开头）。同插件内不能重复 |
| `description` | 必填，最长 1024 字符，模型据此选择类型 |
| `systemPrompt` | 必填，插件目录里的 Markdown 文件，作为子代理的系统提示。安装时必须存在；运行时读不出（缺失、为空或超过 256KB）的类型会被跳过并写进插件日志 |
| `tools` | `all`（缺省）或 `readonly`，按声明原样生效，不从工具名推断 |
| `skills` | 可选，只能引用本插件 `skills` 里已声明的目录，派生这个类型的子代理时附加。不受预设范围影响 |
| `modelMode` | 可选，`follow`（缺省）或 `agent_pick`。`agent_pick` 时主 agent 派生可传 `model` / `thinking`；用户没配置可选子代理模型时退回跟随会话 |

插件启用后立即出现在子代理类型列表里，停用或卸载后立即消失；Bot 会话不下发 Enso 插件的子代理类型。被某个 `presets` 的 `agentTypes` 点名的类型只在那个预设生效时（直接选中，或被自建预设叠加）下发给会话；设置页列表和 @ 派发仍列出全部类型。

同名时的优先级（名字去首尾空白、忽略大小写比较）：用户自定义类型 > Enso 插件。Enso 插件之间按插件 id 排序，排在前面的先占名字。被挤掉的类型写进对应插件的日志（每个类型只记一次）。

## 限制汇总

| 项 | 限制 |
| --- | --- |
| 清单 | 256KB |
| 插件包 | 5000 个文件、合计 200MB（目录、zip、链接安装一致） |
| 文件读写 | 单文件 5MB |
| 网络响应 | 5MB，最多 5 次重定向 |
| 工具结果 | 1MB；按声明超时（1–600 秒），缺省 60 秒 |
| 工具进度 | 每 200ms 一次，单条 16K 字符 |
| 产出文件 | 单个 50MB，每插件 200 个 |
| 侧栏页面状态 | 每插件 1MB |
| 外部页面地址 | http(s) 绝对地址，最长 2048 字符，不带账号密码 |
| 会话徽标 | 每插件 3 个槽位、500 个会话；一次 50 条；文字 16 字符，提示 120 字符 |
| 会话元数据 | 每会话 8KB，每插件 1MB |
| 会话拦截 | 每插件 5 秒，合计 25 秒；`before_compact` 10 秒；子代理与 coworker 只拦 `tool_call`，每插件 2 秒、合计 5 秒（单独计时），其余事件只通知、不等待 |
| 注入消息 | 32K 字符；每插件 10 秒 5 条 |
| 只读代理 | 任务 64K 字符，角色 32K 字符；10 秒–20 分钟，缺省 10 分钟；每插件同时 2 个 |
| 拦截熔断 | 同事件连续失败 3 次放行 30 秒；子代理与 coworker 单独计数 |
| 剪贴板 | 1MB |
| 动态注册 | 工具 50 个，命令 20 个 |
| 定时任务 | 最多 10 个，间隔 60–86400 秒，单次缺省 60 秒 |
| 常驻插件 | 已启用的全部拉起，意外退出 5 秒后重启 |
| 插件间调用 | 嵌套 3 层 |
| 透传环境变量 | 20 个 |
| 界面调用 | 参数与返回值各 1MB；命令 60 秒，声明过的渲染方法按声明（最长 120 秒），其余 2 秒 |
| 宿主 MCP | 参数 64KB；单次最长 120 秒 |
| 配置项 | 最多 20 项，每个值 4096 字符 |
| 子代理类型 | 每插件 20 个，类型名 64 字符，提示词文件 256KB |
| 草稿写入 | 32KB |
| 系统通知 | 标题 200 字符，正文 1000 字符 |
| 补全 | 50 条，label 64 字符，detail 120 字符，插入文本 32KB |
| 调用频率 | 每插件每秒 10 次；连续失败 5 次熔断 30 秒 |
| 事件通知 | 同一插件、同一事件、同一会话（子代理另计）同时最多 1 次在途；`context_usage` 与 `tool_result` 只保留最新一条，其余通知按顺序最多排 32 条；`tool_result` 通知正文 64K 字符 |
| 插件日志 | 内存里每插件最近 500 条、单条 2000 字，始终记录；日志文件只在开关开启时写，1MB 轮转，每插件每秒 100 行，超出记一条已丢弃行数 |
| 进程 | 启动限时 10 秒；非常驻空闲 5 分钟退出；10 分钟内崩溃 3 次自动停用；退出前 `deactivate` 最多 3 秒 |

## 错误码

宿主接口失败时抛出的错误带 `code`：

| code | 含义 |
| --- | --- |
| `PLUGIN_DISABLED` | 插件未启用 |
| `PLUGIN_INIT_FAILED` | `activate` 抛错或没有导出 |
| `PLUGIN_EXITED` | 插件进程已退出 |
| `NOT_FOUND` | 没有注册这个工具、命令或方法，或文件不存在 |
| `NOT_DECLARED` | 清单没有声明这项能力 |
| `PERMISSION_DENIED` | 没有权限、域名未授权，或路径超出范围 |
| `NO_INVOCATION` | 在宿主发起的调用之外使用了宿主接口 |
| `NO_SESSION` | 调用不属于任何会话 |
| `NO_PROJECT` | 当前会话没有本机项目目录 |
| `NO_COMPOSER` | 该会话的输入框不在发起操作的窗口里 |
| `GESTURE_REQUIRED` | 没有用户操作，或距操作已超过 30 秒 |
| `DRAFT_CHANGED` | 草稿在读取之后被改过 |
| `DRAFT_HAS_REFERENCES` | 草稿里有文件或会话引用，不能整体替换 |
| `DRAFT_BUSY` | 正在输入法组字或输入框已锁定 |
| `INVALID_ARGS` | 参数不合法 |
| `MCP_ERROR` | 宿主 MCP 连接或调用失败，`message` 是原因 |
| `TOO_LARGE` | 超过大小限制 |
| `TOO_MANY_REDIRECTS` | 重定向超过 5 次 |
| `BAD_RESULT` | 工具返回值不是合法结果 |
| `TIMEOUT` | 调用超时 |
| `ABORTED` | 调用被取消 |
| `RATE_LIMITED` | 调用或注入过于频繁 |
| `CIRCUIT_OPEN` | 连续失败，30 秒内拒绝 |
| `QUOTA` | 动态工具或命令已达清单上限 |
| `CALL_DEPTH` | 插件间调用嵌套超过 3 层 |
| `INJECT_FAILED` | 会话不在运行或未接受注入 |
| `AGENT_FAILED` | 只读代理没能启动、超时、模型出错或没有回复，`message` 是原因 |
| `UNSUPPORTED` | 当前环境不支持（服务端的系统通知、剪贴板和外链，Agent 进程不可用时的 MCP 调用）。用 `host.capabilities()` 提前判断 |

### 处理器的错误与日志级别

处理器抛出的错误把 `code`（没有时为 `PLUGIN_ERROR`）和 `message` 原样回传给调用方，宿主同时在插件日志里记一行：

- 调用被取消（`ctx.signal` 已中止或 `code` 为 `ABORTED`）记 `debug`。
- 给错误加上 `expected: true`，表示这是给用户看的预期业务错误，例如未登录、仓库不是 GitHub、404、被限流。这类错误记 `info`，不进设置页的错误汇总，`expected` 也随错误回传。例：`throw Object.assign(new Error('当前项目的 origin 不是 GitHub 仓库'), { code: 'NOT_GITHUB', expected: true })`。
- 其余错误照旧记 `error`。没有 `expected` 字段的旧插件行为不变。

插件停用、卸载、换版或应用退出时进程被停掉，打断的定时任务记 `debug`，不算这次运行失败。
