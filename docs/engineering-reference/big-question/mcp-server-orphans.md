# 应用退出 / 更新后 stdio MCP server 一直活着，旧版 crashpad_handler 也退不掉

## 症状

`ps` 里有 ppid=1 的 `HopperMCPServer`、`npm exec rea-agents mcp`，pgid 是某一代早已退出的 EnsoCode 主进程，
stdin/stdout 的 socket 对端已是 `(none)`；那一代的 `chrome_crashpad_handler` 因为它们继承了异常端口也一直不退。
`worker-exits.log` 里每次退出都是 `code=0`，看不出 worker 被强杀。

## 根因

- SDK 的 `StdioClientTransport` 把 server 放在应用的进程组里，`close()` 先关 stdin 等 2 秒，再只给**直接子进程** SIGTERM。
  HopperMCPServer 之类不理 stdin EOF，只有走到 SIGTERM 这一步才会退；`npx` 外壳下面的真实 server 从来收不到信号。
- worker 的收尾是 server 唯一的退出途径。应用退出 / 安装更新时 Electron 直接结束还在收尾的 utilityProcess，
  SIGTERM 处理函数跑不完，`exit` 照样报 `code=0`（实测）；worker 超时被 SIGKILL、崩溃、应用被强杀同理。没人再回收这些 server。

## 修法

- `src/agent/mcpStdio.ts`：POSIX 上 server 用 `detached` 自立进程组；断开时关 stdin 等 0.5 秒，再对整棵树
  （`signalProcessTree`）SIGTERM、1 秒后 SIGKILL。Windows 仍用 SDK transport。
- worker 把每个 server 的 pid + 启动时间（`ps lstart`）和自己的 pid + 启动时间登记在 `agent/mcp-servers/`；
  Main 在 worker `exit` 时（刚退出的那个 worker 直接算不在，Electron 报 exit 时它可能还在进程表里）和启动 worker 前清扫：
  只结束 pid 与启动时间都对得上、登记者已不在的 server 整棵树，用户自己起的同名进程不会被认成。
- 插件宿主收子进程改成 `killProcessTree`，没 detached 的子进程派生的孙进程（与宿主同组）逐个发信号。

## 回归防线

- `src/agent/mcpStdio.test.ts`（假 server 派生孙进程、登记与撤销、强杀后清扫、pid 复用不误杀、登记者在世不碰）
- `src/pluginHost/host.test.ts`「子进程派生的孙进程在 shutdown 后也退出」
- `src/agent/killTree.test.ts`「ownGroupDescendants」

## Windows 上原来为什么清不掉

上面这套清扫在 Windows 上整段是失效的，三处缺口叠在一起：

1. `createStdioTransport` 在 win32 上直接用 SDK 的 `StdioClientTransport`——没有 detached 进程组，
   也拿不到子进程句柄去登记，所以 `mcp-servers/` 里根本没有 Windows 的登记记录。
2. `startTimes()` 只会跑 `ps -o pid=,lstart=`，Windows 上没有 `ps`，即便有记录也拿不到身份。
3. `sweepOrphanMcpServers()` 开头 `if (process.platform === 'win32') return;`，清扫直接不执行。

结果是：worker 被强杀 / 随应用退出时，SDK 的 `close()` 只对**直接子进程** `TerminateProcess`，
`npx.cmd` / `cmd` 外壳下面真正的 server 留下来，没人再回收。

## Windows 的补法（未在 Windows 真机验证）

没有进程组，但「pid + 启动时间」这套身份判定是跨平台成立的，所以按同样的契约补齐：

- **身份来源**：`startTimesAsync()` 在 win32 上用
  `%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe -NoProfile -NonInteractive -Command`
  查 `Get-CimInstance Win32_Process`，把 `CreationDate.ToFileTimeUtc()` 当身份字符串（与 POSIX 的
  `lstart` 一样只做「相等即同一进程」）。只查关心的 pid，避免全表拉一遍。
- **登记**：`WindowsStdioTransport` 包住 SDK transport（spawn 语义、`npx.cmd` 解析都不动），
  `start()` 之后异步登记 pid 与 owner 的启动时间。它不阻塞连接，查不到就当作没登记。
- **断开**：**先** `taskkill /pid <pid> /T /F`（复用 `killProcessTree` 的 Windows 分支），再
  `inner.close()`。顺序不能反：`/T` 靠父子关系认树，SDK 先把直接子进程杀了，孙进程就认不出来了。
- **清扫**：`sweepOrphanMcpServers()` 去掉 win32 早退；Windows 没有 SIGTERM 语义，首轮一次
  `/T /F` 强杀，宽限复查仍活着再杀一次，然后撤销登记（与 POSIX 同一套判定）。

顺带修的两个时序问题（SDK 行为决定的，真机上才会咬）：SDK 在 `onclose` 之前已经把 `_process`
置空，所以撤销登记不能用「当前 pid」，得记下登记时用的那个；登记是异步落地的，查到启动时间之前
就断开的连接不能再给已经死掉的 pid 写记录。

### 限制与未验证项

- **未在 Windows 真机验证**。CI 只在 Linux 上跑，Windows 分支靠依赖注入的单元测试覆盖
  （`mcpRegistry.test.ts`、`mcpStdio.test.ts` 的 `WindowsStdioTransport` 用例），断言的是
  「登记/撤销/强杀调用的顺序与目标」，不包含真机 `taskkill` 与 PowerShell 结果。
- PowerShell 冷启动约 0.3–1 秒。`startTimesAsync` 只用异步 `execFile`，在 Main 上不阻塞；
  登记本身不 await，所以连接不受影响。但每次清扫会付一次这个成本（只在有登记记录时发生）。
- PowerShell / CIM 不可用时返回空表：清扫什么都不做，而不是去猜哪个进程能杀（宁可漏清不可错杀）。
- spawn 到登记落地之间有个不到一秒的窗口，这期间 worker 被强杀会漏登记、也就漏清扫。
- `taskkill /T` 依赖父子关系：MCP server 如果自己另起进程组 / 服务运行，仍然逃得掉。
