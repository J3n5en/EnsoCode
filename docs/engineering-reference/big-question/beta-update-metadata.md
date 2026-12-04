# 内测渠道自更新报 Cannot find latest-mac.yml

## 症状

macOS 内测版用户在设置 → 应用更新里看到 `更新失败：Cannot find latest-mac.yml in the
latest release artifacts (https://github.com/J3n5en/EnsoCode/releases/download/v0.3.15-beta.N/latest-mac.yml): HttpError: 404`。
直觉会指向「beta.yml 没传 mac 的更新元数据」，但去查 Release 产物会发现 `beta-mac.yml` 就在
`v0.3.15-beta.N` 的 assets 里。

## 根因

electron-updater 的 GitHub provider 选版与取文件是两件事：

1. `allowPrerelease = true`（内测渠道）时取 `releases.atom` 第一条，内测 Release 的 tag 带
   `-beta.N`，于是它去读 **`beta-mac.yml`**。
2. 这一步 404 时会**回退读 `latest-mac.yml`**。内测 Release 只带 `beta*.yml`
   （`beta.yml` 由 `latest.yml` 改名而来，`beta-mac.yml` 由双架构 `latest-mac.yml` 合并生成，
   并且 `Assemble update files` 断言 Release 里 `latest*.yml` 数量为 0），所以回退必然再 404。
3. 抛出的错误是**第二次**请求的错误，文件名是 `latest-mac.yml` —— 它根本不可能存在于内测
   Release 里，于是报错文本把排查方向指错，对用户也毫无信息量。

即：CI 产物与渠道接线都是对的（`beta-mac.yml` / `beta.yml` / `beta-linux.yml` 齐全，
`app-update.yml` 只有 provider/owner/repo，渠道靠 `allowPrerelease` 决定）。真正的问题是
**渠道元数据取不到（最新构建刚发布、CDN 或网络中间层回了 404、Release 被重建）时，
应用原样把 electron-updater 的英文异常甩给用户，并且要等满 4 小时的常规周期才会再检查**。

## 修法

- `src/shared/updater/checkError.ts` 按错误码 `ERR_UPDATER_CHANNEL_FILE_NOT_FOUND`
  （以及原文兜底）归类成 `channel-metadata-missing`，只把**标识**过 IPC，文案由渲染层翻译。
- 设置页、更新弹窗、手动检查的 toast 遇到该标识都给可读说明；原始英文错误留在
  `title`（悬停可看），排查时不丢信息。
- `AutoUpdater` 遇到该错误在 5 分钟后补一次检查，连续失败 3 次后回落到常规周期，
  避免长期失效时一直打 GitHub。

## 回归防线

- `src/shared/updater/channel.test.ts` 直接跑真实的 electron-updater `GitHubProvider`：
  「内测 Release 缺 `beta-mac.yml` 时报的是 `latest-mac.yml` 的 404」这条行为被测试钉死，
  以后再看到这个文件名不会再被它带偏。
- `src/shared/updater/checkError.test.ts` 覆盖归类与「别的错误不归类」。
- `AutoUpdater.check.test.ts` 覆盖 errorKind 透传、5 分钟补检查、3 次上限、
  关掉自动更新后不再补查。
- `GeneralSettings.updateCheck.test.tsx` 覆盖可读文案顶掉原文、原文保留在 title。

## 相关代码

- `src/shared/updater/checkError.ts`、`src/shared/updater/channel.ts`
- `src/main/services/updater/AutoUpdater.ts`
- `.github/workflows/beta.yml`（`Assemble update files`：`beta*.yml` 的生成与 `latest*.yml` 断言）
