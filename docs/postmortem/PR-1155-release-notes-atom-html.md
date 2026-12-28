# PR-1155: Release notes 弹窗收到 Atom HTML 而非 markdown

- **PR**: #1155
- **Date**: 2026-12-29
- **Subsystem**: updater

## Root Cause

electron-updater 的 GitHubProvider（`node_modules/electron-updater/out/providers/GitHubProvider.js:150-151,205-210`）从 GitHub `releases.atom` 的 `<content>` 取 release notes，拿到的是 GitHub 渲染后的 HTML；`src/shared/updater/notesParse.ts` 只按行匹配 markdown 的 `^## `，对 HTML 返回 null，`ReleaseNotesDialog` 于是整段回退 ReactMarkdown，把内测版本说明、iOS ipa 说明和默认 h2 原样显示。

## Non-obvious Trap

同一个版本的 REST release body 是 markdown、Atom feed 却是 HTML，用 release body 当 fixture 的测试测不出这个分叉。GitHub 渲染 HTML 时会把 `#1149` 自动链接成粉色 anchor，看起来像样式问题，实际是输入格式假设错误；修复必须同时接受 Atom HTML 与 markdown body，才能保住历史数据。

## Invariant / Fence Test Added

- Invariant: 分组更新日志解析必须同时接受 Atom HTML 与 markdown，样板段落只进构建信息折叠区，PR 号不混进正文
- Fence: `src/shared/updater/notesParse.test.ts` (`pnpm exec vitest run src/shared/updater/notesParse.test.ts`)、`src/renderer/components/app/ReleaseNotesDialog.test.tsx`
