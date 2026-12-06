---
name: {{NAME}}
description: {{DESCRIPTION}}
---

# 编写 Enso 插件

用户要新建、修改或修好一个 Enso 插件时按这里做。下面的命令使用应用自带的运行时。保留 `ELECTRON_RUN_AS_NODE=1`。不要调用 `enso-server`，也不要调用系统里的 `node` 或 `pnpm`。

## 作者命令

```bash
{{CLI}} plugin init <目录> [--id <id>] [--ui] [--view]
{{CLI}} plugin validate <目录>
{{CLI}} plugin pack <目录> [--out <zip>]
{{CLI}} plugin testing <目录>
```

`init` 不覆盖已有文件。`--ui` 追加渲染模块 `ui.js`。`--view` 追加侧栏页面 `view.html` 和 `view.js`。

## 写一个插件

1. 选一个不在应用数据目录里的文件夹作为源目录。已安装的副本在用户数据目录的 `extension-plugins/packages/<id>/<安装目录>/`。源目录在 `extension-plugins` 里面，或源目录是它的上级目录时，安装会被拒绝。代码里没有另外指定作者目录。
2. 运行 `plugin init`。不传 `--id` 时，id 取目录名里的小写字母和数字，写成 `enso.plugin.<这一段>`，最长 40。传 `--id` 时必须匹配 `^[a-z][a-z0-9]*(\.[a-z0-9]+)+$`，最长 40。
3. 改生成出来的文件。
4. 运行 `plugin validate`。通过时输出 `通过`。
5. 在插件目录里跑测试。作者命令里的 Electron 二进制保持不变，去掉脚本路径，换成 `--test`。

```bash
ELECTRON_RUN_AS_NODE=1 "<Electron 二进制>" --test
```

6. 打开设置，进入 **工具与扩展**，再进入 **Enso 插件**，点 **从文件夹安装**，选这个源目录。新装的插件是停用的。打开这一行右侧的开关。
7. 展开这一行，打开 **开发模式：目录改动后自动重装**。只有从文件夹安装的插件有这个开关。源目录里的改动停下约 400 毫秒后，应用从来源重装。授权没有变大时直接替换。授权变大时停下，并在这一行显示错误。然后点 **从来源重新安装** 并确认。关掉应用再打开后，开发模式是关的。

## init 写出的文件

- `enso-plugin.json`
- `main.mjs`，里面注册名为 `hello` 的工具
- `skills/<名称>/SKILL.md`
- `jsconfig.json`，其中 `paths.enso-plugin` 指向类型声明
- `enso-testing.mjs` 和它的类型声明 `enso-testing.d.mts`
- `test/main.test.mjs`

`<名称>` 是插件 id 的最后一段。目录名和 frontmatter 里的 `name` 都是这一段。id `enso.example.notes` 得到 `skills/notes/SKILL.md`，其中第一行名称是 `name: notes`。清单的 `contributes.skills` 包含 `skills/notes`。

已有插件要补测试桩时运行 `plugin testing`。它写入 `enso-testing.mjs` 和 `enso-testing.d.mts`。`test/main.test.mjs` 还不存在时也写入示例。

## 清单和权限

`schemaVersion` 固定为 `1`。路径必须留在插件目录内。不能写绝对路径，不能含 `..` 或反斜杠。声明了工具、命令、补全、方法或配置项时必须有 `main`。未知字段只产生警告，`validate` 仍然可以通过。

左列有内容时，`permissions` 必须包含右列。否则 `validate` 失败。

| 清单里有 | 必须申请 |
| --- | --- |
| `contributes.agentTools` 或 `contributes.dynamic.tools` | `agent.tool` |
| `renderer` 或 `contributes.triggers` | `ui.slot` |
| `contributes.views`、`fileViewers` 或 `settingsPage` | `ui.view` |
| 带 `embed` 的 `contributes.views` | `ui.embed` |
| `fs.read` | `fs.read` |
| `fs.write` | `fs.write` |
| `net.domains` | `net.fetch` |
| `mcp.tools` | `mcp.call`，并且 `mcp.tools` 不能为空 |
| `contributes.mcpServers` | `mcp.server` |
| `events`，缺省是通知型 | `agent.observe` |
| `events` 且 `mode` 为 `intercept` | `agent.intercept` |
| `resident` 为 true，或有 `contributes.schedules` | `process.background` |
| `interop.call` | `plugin.call`，并且 `interop.call` 不能为空 |
| `contributes.contactChannels` | `secretary.contact` |
| `contributes.sessionBadges` | `session.badge` |
| `contributes.sessionOpen` | `session.open` |

`skills`、`presets`、`commands`、`configuration`、`methods`、`statusItems`、`agentTypes` 和 `workflows` 出现在清单里时，不因此再要一项权限。

`main.mjs` 导出 `activate(enso)`。`enso.tools.register` 的名字必须和清单里的工具名一致。处理函数返回字符串，或返回 `{ content, details }`。`content` 交给模型。`details` 只给界面。

测试从 `enso-testing.mjs` 引入 `mountMain`，用它调用 `activate`，再用返回对象上的 `tool` 调用工具。测试桩读同目录的 `enso-plugin.json`：清单没声明的权限，调用会以 `PERMISSION_DENIED` 被拒绝；没声明的事件、定时任务和导出，注册时直接抛错。
