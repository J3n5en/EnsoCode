# `.worktreeinclude`：新建 worktree 时带上本地文件

git 新建 worktree 只检出被跟踪的文件。`.env`、`.env.local`、本地证书、本地配置这类被
`.gitignore` 忽略的文件不会跟过去，新 worktree 可能跑不起来，测试也可能缺环境变量。

在仓库根放一份 `.worktreeinclude`，列出要带的文件。EnsoCode 每次新建隔离 worktree 后，
从项目主检出把这些文件复制进去。

```gitignore
# 本地环境变量
.env
.env.local
# 本地证书目录
certs/
# 各个包的本地配置，生产配置除外
packages/*/config.local.json
!packages/api/config.local.json
```

## 什么时候生效

所有由 EnsoCode 新建 worktree 的入口都会复制，它们最终都走 `src/main/services/worktree/service.ts`：

- 在会话里切到新 worktree（输入框的 worktree 选择器、「移到 worktree」）。
- 秘书或派发以 `worktree: true` 新建的会话。
- worktree 目录丢失后的重建。

fork 出的会话共用原会话的 worktree，子会话沿用父会话的目录，都不新建 worktree，所以不复制。
agent 自己在 shell 里执行的 `git worktree add`（例如 arena、interrogate 工作流）不经过
EnsoCode，也不复制。SSH 远程项目不支持 EnsoCode 托管的 worktree，因此也不复制。

复制在依赖播种（node_modules）之后进行。

## 格式

清单使用 gitignore 语法，由 git 自己匹配。与 paseo 的 worktree-include 插件规则相同，
两个工具可以共用同一份文件。

- 每行一个模式。空行和以 `#` 开头的行忽略，行尾空白忽略，支持 CRLF 和 UTF-8 BOM。
- 不含斜杠的模式匹配任意深度，例如 `.env` 匹配 `.env` 和 `apps/web/.env`。
- 以 `/` 开头或中间带斜杠的模式相对仓库根，例如 `/config/dev.json`、`apps/*/.env`。
- 支持 `*`、`?`、`[...]` 和 `**`。
- 以 `/` 结尾的模式匹配目录，复制目录下的全部文件。
- `!` 开头的模式把前面匹配到的文件排除。和 gitignore 一样，父目录整个被匹配后，不能再用 `!` 取回其中的文件。
- 仓库设置了 `core.ignoreCase=true` 时不区分大小写。

## 复制哪些文件

一个文件要同时满足下面两条才会复制：

1. 匹配 `.worktreeinclude`。
2. 在主检出里是未跟踪且被 git 忽略的文件，按 `git ls-files --others --ignored --exclude-standard`
   和 `git check-ignore` 判定。被跟踪的文件永不复制，即使用 `git add -f` 加进来的也一样。

整体被忽略的目录（如 `node_modules/`）只有在清单点名它、或模式写到它内部的路径时才进去找。
例如 `.env` 不会复制 `node_modules/pkg/.env`，`**/.env` 会。

清单从主检出的仓库根读取，复制源也是主检出。项目是仓库的子目录时，同样以仓库根为准。

## 限制与安全边界

- 清单必须是普通文件。符号链接形式的 `.worktreeinclude` 视为不存在。
- 不覆盖新 worktree 里已有的文件或链接。
- 路径不能逃出仓库根，含 `..` 或绝对路径的条目一律跳过。
- 源文件是符号链接时，只有解析后仍在主检出里、且不在任何 `.git` 目录里的才复制，复制的是目标内容。
  指向仓库外、`.git` 内部或嵌套仓库 `.git` 内部的链接跳过。
- 新 worktree 里目标的父目录是符号链接时跳过，不经链接写到别处。
- 保留文件权限位。支持写时复制的文件系统（APFS、btrfs）上用克隆，不额外占空间。
- 上限是 1000 个文件、合计 100 MiB。超过任一上限时整批不复制，只记一条警告，请收窄清单。
- 复制失败不影响 worktree 创建，只记警告。单次 git 调用超过 60 秒按失败处理。
- 没有 `.worktreeinclude` 时不启动 git，只多两次文件检查（项目是仓库子目录时多一次 `git rev-parse`）。

## 怎么看结果

结果写在 Main 进程日志里，以 `[worktree] .worktreeinclude` 开头：复制了几个文件、几个已存在，
以及跳过的文件和原因（`outside-repo`、`unsafe-path`、`not-file`、`error`）。超限和整体失败记为警告。
