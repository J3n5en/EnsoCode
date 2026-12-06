---
name: enso-plugin
description: >
  Build, fix, test and pack EnsoCode plugins (enso-plugin.json + main.mjs, optional ui.js renderer
  module and sidebar views). Use when asked to create or change an Enso plugin, add an agent tool,
  command, sidebar page, renderer slot, session event, schedule, status item or configuration to one,
  or debug why a plugin fails to validate, install, load or run.
  编写、修复、测试和打包 EnsoCode 插件。
---

# EnsoCode 插件

这里是写插件的流程、清单与权限的对应关系、每个入口的最小写法和最常踩的坑。完整契约在 [`docs/plugins.md`](../../../docs/plugins.md)：写某项贡献或调某个 `enso.*` 接口前先读它那一节；类型以 [`types/enso-plugin.d.ts`](../../../types/enso-plugin.d.ts) 为准。三者不一致时以文档和类型为准，并顺手修这里。

## 流程

```bash
enso-server plugin init hello --id com.example.hello   # 加 --ui / --view 生成渲染模块、侧栏页面
cd hello
npx -p typescript tsc -p jsconfig.json   # 类型检查 jsconfig include 里的源码
node --test                             # 跑 test/ 下的测试
enso-server plugin validate .           # 清单校验，并确认 main / renderer 文件存在
enso-server plugin pack .               # 确定性 zip，输出 sha256
enso-server plugin install . --yes      # 新装默认停用
enso-server plugin enable com.example.hello
enso-server plugin dev com.example.hello    # 目录改动后自动重装
enso-server plugin logs com.example.hello   # 内存里最近 500 条：console、stdout/stderr、异常、进程起停；--file 看日志文件
```

- `init` 不覆盖已有文件，生成 `enso-plugin.json`、带一个 `hello` 工具的 `main.mjs`、`jsconfig.json`、`enso-testing.mjs`、`enso-testing.d.mts` 和 `test/main.test.mjs`。`--ui` 加 `ui.js`，`--view` 加 `view.html` + `view.js` 和它调用的 `renderer.handle` 方法。已有插件补测试桩用 `enso-server plugin testing <目录>`，它写入 `enso-testing.mjs` 和 `enso-testing.d.mts`。
- `jsconfig.json` 的 `paths.enso-plugin` 指向 EnsoCode 仓库里的 `types/enso-plugin.d.ts`。`init` 在仓库外找不到这份声明时会提示，按实际位置手改。不要复制声明文件。
- 开发模式下授权扩大时不会自动重装，用 `enso-server plugin reload <id>` 走确认。已装插件的更新扩大了授权，要 `enso-server plugin approve <id>` 才切到新版。
- 桌面端在 设置 → 插件 里安装目录、开关开发模式、看日志。
- 交付前至少跑通 tsc、`node --test`、`validate`。测试桩按清单拒绝未声明的事件、定时任务和导出，并按权限拒绝 `enso.*` 调用。清单 schema、路径、域名仍由 `validate` 和真宿主负责。

## 清单要点

- `id` 反向域名 `^[a-z][a-z0-9]*(\.[a-z0-9]+)+$`，最长 40；同 id 再装按更新处理。`schemaVersion` 固定 `1`。
- 所有路径都是插件目录内的相对路径：不能是绝对路径、不能含 `..` 或反斜杠。
- 声明了工具、命令、补全、方法或配置项就必须有 `main`。
- 未知字段只警告不报错，拼错字段名不会让安装失败，但也不会生效。看 `validate` 的警告。
- 升级时权限、文件范围、域名、MCP 工具、透传变量、可调用插件、拦截事件变多，改成常驻或新带 `renderer`，都算授权扩大。

### 贡献与权限

声明了左列就必须申请右列，否则拒绝安装。

| 清单里有 | 必须申请 |
| --- | --- |
| `contributes.agentTools` | `agent.tool` |
| `renderer`、`contributes.triggers` | `ui.slot` |
| `contributes.views`、`fileViewers` | `ui.view` |
| `fs.read` / `fs.write` | `fs.read` / `fs.write` |
| `net.domains` | `net.fetch` |
| `mcp.tools` | `mcp.call`（反过来申请了也必须填） |
| `contributes.mcpServers` | `mcp.server` |
| `events` 通知型 / `mode: "intercept"` | `agent.observe` / `agent.intercept` |
| `resident: true`、`contributes.schedules` | `process.background` |
| `interop.call` | `plugin.call`（反过来申请了也必须填） |
| `contributes.contactChannels` | `secretary.contact` |

只在调用时检查的权限：`ui.notify`、`composer.draft`、`ui.clipboard`、`ui.openExternal`、`agent.inject`（`agent.injectTrusted`）、`session.read` / `session.readAll` / `session.focus` / `session.create`、`agent.run`。`commands`、`statusItems`、`configuration`、`methods`、`exports`、`skills`、`presets`、`agentTypes`、`workflows`、`themes` 不需要权限。

## 最小插件

`activate(enso)` 在插件进程启动时调用。工具处理函数 `handler(args, ctx)` 返回字符串或 `{ content, details? }`：`content` 给模型，`details` 只给界面。模型看到的工具名是 `plugin_<id 里的 . 换成 ->__<name>`。

```json enso-plugin.json
{
  "schemaVersion": 1,
  "id": "com.example.hello",
  "name": "Hello",
  "version": "0.1.0",
  "description": "Say hello",
  "main": "main.mjs",
  "permissions": ["agent.tool"],
  "contributes": {
    "agentTools": [
      {
        "name": "hello",
        "description": "Greet someone by name",
        "parameters": { "type": "object", "properties": { "name": { "type": "string" } } },
        "readOnly": true
      }
    ]
  }
}
```

```js
// main.mjs
/** @param {import('enso-plugin').EnsoMain} enso */
export function activate(enso) {
  enso.tools.register('hello', async (args, ctx) => {
    await ctx.progress('looking up the name');
    const name = typeof args.name === 'string' && args.name ? args.name : 'world';
    return { content: `hello ${name}`, details: { name } };
  });
}
```

`mountMain(activate, options?)` 用假的 `enso` 调起 `activate`。清单用 `options.manifest`，否则读 `enso-testing.mjs` 旁边的 `enso-plugin.json`。返回 `tool`、`command`、`fire`、`schedule`、`method`、`exported`、`turnEnd`。宿主调用记在 `calls` 里，返回值由 `host['<api>']` 提供。没声明的权限会以 `PERMISSION_DENIED` 拒绝。多个插件的拦截用 `fire(mounts, event, data)`。细节和仿真边界见 `docs/plugins.md` 的「测试插件」。

```js
// test/main.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mountMain } from '../enso-testing.mjs';
import { activate } from '../main.mjs';

test('hello 带名字', async () => {
  const plugin = await mountMain(activate);
  const result = await plugin.tool('hello', { name: 'Enso' });
  assert.deepEqual(result, { content: 'hello Enso', details: { name: 'Enso' } });
});
```

## `main.mjs`

- `ctx`：`sessionId`（可能为 `null`）、`projectRoot`、`agent`（子代理或 coworker 发起时的来源）、`invocationId`、`signal`（取消或超时时 abort）、`progress(text)`（只在工具里有效）。
- 注册：`tools.register`、`commands.register`、`renderer.handle`、`events.on`、`schedules.register`、`triggers.register`、`exports.handle`。每个都返回取消函数。`events.on` 和 `schedules.register` 只接受清单里声明过的名字；清单外的工具和命令要带 `meta`，并在 `contributes.dynamic` 里给上限。
- 非常驻插件空闲 5 分钟退出，下次调用再拉起。内存里的状态会丢，要持久化就写 `enso.dataDir`（`node:fs` + `path.join(enso.dataDir, ...)`）。
- 可以导出 `deactivate()`：停用、卸载、升级或退出时调用，最多等 3 秒。
- 进程不继承 Enso 的环境变量，额外需要的写进清单 `env`。`main` 是完整的 Node 进程，权限只约束它经 `enso.*` 申请的能力。
- 处理器抛出的错误把 `code` 和 `message` 回传给调用方。给用户看的预期错误加 `expected: true`，例如 `throw Object.assign(new Error('未登录'), { code: 'NOT_LOGGED_IN', expected: true })`，日志按 `info` 记。
- 配置项写在 `contributes.configuration`，用户在设置页或 `enso-server plugin config <id>` 里填，插件用 `enso.config.get()` 读。密钥字段用 `secret: true`，不要自己存 token。

### 会话事件、定时任务与状态项

通知型事件只投递给正在运行的进程，非常驻插件没在运行时事件直接丢掉。要可靠收到 `agent_end` 这类事件就设 `resident: true`。状态项要先在 `statusItems` 里声明，`ui.status.update` 不需要权限。

```json enso-plugin.json
{
  "schemaVersion": 1,
  "id": "com.example.replies",
  "name": "Replies",
  "version": "0.1.0",
  "main": "main.mjs",
  "resident": true,
  "permissions": ["agent.observe", "process.background", "ui.notify"],
  "contributes": {
    "events": [{ "event": "agent_end" }],
    "schedules": [{ "id": "remind", "intervalSeconds": 3600 }],
    "statusItems": [{ "id": "last", "text": "-" }],
    "commands": [{ "id": "reset", "title": "Reset reply length" }]
  }
}
```

```js
// main.mjs
/** @param {import('enso-plugin').EnsoMain} enso */
export function activate(enso) {
  enso.events.on('agent_end', async (data) => {
    await enso.ui.status.update('last', { text: `${data.text.length} chars`, tone: 'accent' });
  });
  enso.schedules.register('remind', async () => {
    await enso.ui.notify('Replies', 'hourly reminder');
  });
  enso.commands.register('reset', async () => {
    await enso.ui.status.update('last', { text: '-', tone: 'neutral' });
  });
}
```

```js
// test/main.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mountMain } from '../enso-testing.mjs';
import { activate } from '../main.mjs';

test('回复结束时更新状态项，定时任务发通知', async () => {
  const plugin = await mountMain(activate);
  await plugin.fire('agent_end', { text: 'abc' });
  await plugin.schedule('remind');
  assert.deepEqual(plugin.calls, [
    { api: 'ui.status.update', args: ['last', { text: '3 chars', tone: 'accent' }] },
    { api: 'ui.notify', args: ['Replies', 'hourly reminder'] },
  ]);
});
```

## 侧栏页面

`views` 里的 `.html` 跑在 `sandbox="allow-scripts"` 的 iframe 里，和主界面不同源，不能加载外部资源，没有 `alert` / `confirm`。页面里用相对路径引用的 `<script src>`、样式和图片在打开时内联进页面，所以页面逻辑放进同目录的 `.js`，并加进 `jsconfig.json` 的 `include`。脚本里的 `import` 不会被解析，需要多个模块就先打包成单文件。

页面通过 `window.enso` 调 `main.mjs`：`enso.call(method, args)` 对应 `renderer.handle`，`enso.on(name, listener)` 收 `enso.ui.view.emit` 推来的事件，`enso.storage` 存页面状态。从页面发起的调用算用户操作，可以改草稿。

```json enso-plugin.json
{
  "schemaVersion": 1,
  "id": "com.example.greeter",
  "name": "Greeter",
  "version": "0.1.0",
  "main": "main.mjs",
  "permissions": ["ui.view"],
  "contributes": {
    "views": [{ "id": "greeter", "title": "Greeter", "entry": "view.html" }]
  }
}
```

```js
// main.mjs
/** @param {import('enso-plugin').EnsoMain} enso */
export function activate(enso) {
  enso.renderer.handle('greet', async (name, ctx) => {
    const text = `hello ${typeof name === 'string' && name ? name : 'world'}`;
    await enso.ui.view.emit('greeted', { text, sessionId: ctx.sessionId });
    return text;
  });
}
```

```html
<!-- view.html -->
<!doctype html>
<html>
  <head><meta charset="utf-8" /></head>
  <body>
    <input id="name" />
    <button id="greet">Greet</button>
    <p id="out"></p>
    <script src="view.js"></script>
  </body>
</html>
```

`window.enso` 没有全局类型声明，先转成 `any` 再标成 `EnsoView`，之后的调用照样有类型检查。

```js
// view.js
/** @type {import('enso-plugin').EnsoView} */
const enso = /** @type {any} */ (window).enso;
const input = /** @type {HTMLInputElement} */ (document.getElementById('name'));
const out = /** @type {HTMLElement} */ (document.getElementById('out'));

input.value = enso.storage.get('name') ?? '';
document.getElementById('greet')?.addEventListener('click', async () => {
  enso.storage.set('name', input.value);
  out.textContent = String(await enso.call('greet', input.value));
});
enso.on('greeted', (data) => console.log('pushed by main.mjs', data));
```

```js
// test/main.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mountMain } from '../enso-testing.mjs';
import { activate } from '../main.mjs';

test('greet 返回问候并推给侧栏页面', async () => {
  const plugin = await mountMain(activate);
  assert.equal(await plugin.method('greet', 'Enso'), 'hello Enso');
  assert.deepEqual(plugin.calls, [
    { api: 'ui.view.emit', args: ['greeted', { text: 'hello Enso', sessionId: 'test-session' }] },
  ]);
});
```

## 渲染模块 `ui.js`

`ui.js` 在主界面里运行，和 Enso 自己的界面同权，设置页会标成「受信任界面」。只需要独立面板时优先用侧栏页面。挂点见 `docs/plugins.md` 的「挂点」表，其他 `slot` 注册时直接报错。

- 宿主把源码放进 blob 再 `import()`，相对 `import` 解析不到。入口必须是单文件，用 esbuild 打包：`esbuild src/ui.tsx --bundle --format=esm --platform=browser --outfile=ui.js`。
- 不要用 Tailwind 类名，用 CSS 变量跟随主题，如 `var(--border)`、`var(--muted-foreground)`、`var(--primary)`。
- `enso.dispatch('plugin.call', { method, args })` 调 `renderer.handle`，默认 2 秒超时。耗时的方法在 `contributes.methods` 里声明 `timeoutMs`（最长 120000）。

```json enso-plugin.json
{
  "schemaVersion": 1,
  "id": "com.example.stamp",
  "name": "Stamp",
  "version": "0.1.0",
  "main": "main.mjs",
  "renderer": "ui.js",
  "permissions": ["ui.slot", "composer.draft"],
  "contributes": {
    "methods": [{ "name": "stamp", "timeoutMs": 10000 }]
  }
}
```

```js
// ui.js
/** @param {import('enso-plugin').EnsoUi} enso */
export function onLoad(enso) {
  const { React } = enso;
  return enso.slots.register({
    slot: 'composer.right',
    component: ({ busy }) =>
      React.createElement(
        'button',
        { disabled: busy, onClick: () => enso.dispatch('plugin.call', { method: 'stamp' }) },
        'Stamp'
      ),
  });
}
```

```js
// main.mjs
/** @param {import('enso-plugin').EnsoMain} enso */
export function activate(enso) {
  // 按钮点击带用户手势，30 秒内可以改草稿
  enso.renderer.handle('stamp', async () =>
    enso.composer.insertText({ text: new Date().toISOString() })
  );
}
```

## 打包与依赖

- 安装只复制目录，不跑 `npm install`，也不编译。依赖由作者打包进插件：把 `main.mjs` 和依赖用 esbuild 打成单文件最干净；只能原样带 `node_modules` 时，确认里面没有 `.node` 原生模块，并且不要用 `pack`（它排除 `node_modules`），直接安装目录或自己打 zip。
- 插件包最多 5000 个文件、合计 200MB，依赖多时文件数通常先到上限。`pack` 还排除隐藏文件、`test/`、zip、`enso-testing.mjs`、`enso-testing.d.mts` 和 `jsconfig.json`。

## 常见坑

- 工具名 `^[a-z][a-z0-9_]*$` 且不含 `__`，`parameters` 必须是 `type: "object"` 的 JSON Schema。`readOnly: true` 只给真的不改任何东西的工具。
- 草稿、剪贴板、外链只能在用户操作触发的调用里用（命令、按钮、补全、侧栏页面，30 秒手势）。Agent 工具里没有手势，会报 `GESTURE_REQUIRED`。
- `fs.readText` / `writeText` 相对当前会话的项目根，不是插件目录，也不是 `dataDir`。
- `jsconfig.json` 的 `types` 是 `[]`，所以 `node:` 模块没有类型。要用就在插件目录装 `@types/node`，把 `types` 改成 `["node"]`。
- 测试桩的 `enso` 对齐 `EnsoMain`（另有 `session.focusSubagent` 和 `session.openChildRun`）。未声明的事件、定时任务、导出和权限会失败。它不模拟手势、路径、域名、熔断和子会话拦截预算。
- 界面发起的调用每插件每秒最多 10 次，连续失败 5 次熔断 30 秒（`CIRCUIT_OPEN`）。10 分钟内崩溃 3 次自动停用（`crashed`），先看 `enso-server plugin logs <id>`，修好后重新启用。

## 维护这个 skill

`src/server/pluginSkill.test.ts` 锁住这里的代码块：同一标题下的块写进一个临时插件目录，清单过 `validate`，`.js` / `.mjs` 用 `init` 生成的 jsconfig 跑 tsc，`test/` 下的块用 `node --test` 跑。js 块第一行写 `// <路径>`，html 块写 `<!-- <路径> -->`，json 块把路径写在语言后面（```` ```json enso-plugin.json ````）。没有路径的 js、html、json 块会让测试失败。文中出现的 `enso-server plugin` 子命令和参数也必须在 `PLUGIN_USAGE` 里。改完跑 `pnpm vitest run src/server/pluginSkill.test.ts`。
