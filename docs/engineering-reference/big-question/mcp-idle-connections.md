# 无任务时 MCP 子进程常驻 590 MB：空闲回收在跑，但「使用中」恒为真

## 症状

应用开着没任务时内存 1.5 GB，其中 590 MB 是 MCP / 工具子进程常驻：chrome-devtools-mcp 约
200 MB、Netcatty 约 131 MB、`python server.py` 63.7 MB、三个 conhost、agent worker
166.9 MB。CPU 只有 0.1%，所以不是算力问题。对照物：插件宿主（`enso-plugin-shared`）有
5 分钟 idle 卸载，同样场景只占 93.6 MB。

## 根因

空闲回收本身是有的（`McpManager.sweepIdleStdio`，60 秒扫一次），问题是**「使用中」的判定口径**：

```text
SessionSupervisor.hasActiveSessionReferences = 有活着的会话配置了这个 server
mcpHotplug.refs                               = 会话 spawn 时写入，只在会话结束时删除
```

于是只要聊天窗口开着（也就是正常使用状态），每个 enabled 的非按需 server 从应用启动那一刻
被连上之后就永远算「在用」，`sweepIdleStdio` 一次也不会关它，连接保活到 worker 退出。
TTL 本身还取了 15 分钟，比插件宿主的 5 分钟更宽松，即便判定正确也偏慢。

## 修法

- `MCP_STDIO_IDLE_TTL_MS` 15 分钟 → 5 分钟，与插件宿主的 `DEFAULT_IDLE_MS` 同量级。
  没有抽公共常量：插件宿主那两处是模块私有常量，为复用去导出它等于连参照物一起改，
  反而多一个真相源；MCP 侧保留自己的常量，注释里指回插件宿主的值。
- `lastUsedAt` 的刷新点 = 真正会用到这条连接的时机：建连，以及每次 `connectionFor` 命中
  （`toolsFor` / `pluginTools` / `resolve` 都在列工具）与每次工具调用前后。列工具算使用，
  因为那一轮确实要用它；`plugin-mcp-list` 只在插件真的发起 MCP 请求时才来问 worker，
  没有周期性轮询会白刷新它。
- 「使用中」只看正在跑轮次的会话（`SessionSupervisor.sessionInTurn`：SDK `isStreaming`
  或 `status === 'running'`）。在途 tool call 由 `McpManager.inFlightCalls` 自己挡，
  两者都不成立才允许回收；只配置了服务器、空闲着的会话不再拦。
- 回收后不新写一套重连：复用既有 `reconnect`（工具调用命中 `not connected` → 重连 → 重试一次），
  所以会话里已下发的工具闭包依然可用，只是空闲后的第一次调用要付一次重连成本。

## 回归防线

- `src/agent/mcp.test.ts`：默认 TTL 到期即回收、有活跃引用不回收、调用工具刷新 lastUsedAt、
  http/sse 不参与 stdio 清扫。
- `src/agent/supervisor.agentDispatch.test.ts`：只有正在跑轮次的会话算活跃引用；空闲打开的
  会话和空闲的秘书会话都放行。

## 教训

「缺一个引用计数 / 缺一个回收」这种判断很容易把「功能不存在」和「判定恒真」混为一谈。
这里的回收代码一直在跑，坏的是它的输入。排查这类守卫先问一句：**这个条件什么时候为假？**
如果答案是不可能，那不是配置问题，是口径问题。
