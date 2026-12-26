# EnsoCode iOS App（原生 QUIC + WKWebView 壳）

将 `packages/phone`（完整版壳）封装为 iOS 原生应用，并在连接支持 QUIC 的自建 Go 中继（`packages/relay-go --quic-listen :443`）时通过 Apple 原生 **Network.framework（`NWProtocolQUIC`）** 提供：

- **多独立双向流**：`control (0x00)` + `ctrl (0x01)` + `bulk (0x02)`，彻底消除大包与小 RPC 之间的传输层队头阻塞；
- **0-RTT 与 Wi-Fi ↔ 5G 连接迁移**：由 iOS Network.framework 原生支持；
- **Happy Eyeballs 自动回落**：QUIC 450ms 未就绪时并行拉起 WSS 竞速，1500ms 仍未就绪则放弃 QUIC；连接 Cloudflare Workers 中继、未开 QUIC 的中继或被运营商封锁 UDP 时无感切回 WSS；
- **嵌入式本地 HTTP 代理（`LocalWebServer`）**：将 App Bundle 内的前端静态资源托管在 `http://127.0.0.1:<port>`，并缓存/代理 `/desk/*` 加密隧道资源，在 WKWebView 缺少 Service Worker 时完整运行 Desk 完整版；
- **原生 AVFoundation 二维码扫码**与系统持久存储（不再受 iOS Safari 7 天未访问清理影响）。

## 本地构建与运行

```bash
# 1. 构建前端并同步到 packages/ios-app/WebApp，同时生成 Xcode 工程
bash packages/ios-app/scripts/sync-web.sh

# 2. 跑 Swift 核心库单测（EnsoCore）
(cd packages/ios-app && swift test)

# 3. 检查通知点击与按钮的系统回调（Mac Catalyst，不需要模拟器）
bash packages/ios-app/scripts/verify-notification-delegate.sh

# 4. 打开 Xcode 运行到模拟器或真机
open packages/ios-app/EnsoCode.xcodeproj
```

或使用命令行编译 iOS 模拟器包：

```bash
xcodebuild -project packages/ios-app/EnsoCode.xcodeproj \
  -scheme EnsoCode \
  -destination 'generic/platform=iOS Simulator' \
  CODE_SIGNING_ALLOWED=NO \
  build
```

## CI 产物

main 上的 ipa 由 Beta 工作流产出：它经 workflow_call 复用 `iOS IPA` 工作流（`.github/workflows/ios-ipa.yml`），把 `EnsoCode-<内测版本>-ios-<版本>-<构建号>-unsigned.ipa` 作为内测 Release 的 asset 与桌面安装包一起发布。PR 改到 iOS 相关路径时，`iOS IPA` 仍会单独构建检查；需要时也可以手动触发它，产出 `EnsoCode-<版本>-<构建号>-<短sha>-unsigned.ipa` artifact。它是未签名的 ipa，不能直接安装，需要自行重签（AltStore、Sideloadly 或企业证书等）。

## 自签包收不到推送

iOS App 只适合自用。自签或巨魔安装的包配官方默认中继收不到推送，原因有好几层：

- 官方中继没开 APNs（`/healthz` 返回 `apns:false`）。
- 未签名包和巨魔伪签名拿不到 device token。
- 重签换了团队，会触发 `InvalidProviderToken`。
- development profile 给的是 sandbox token，会触发 `BadDeviceToken`。
- 免费个人账号没有推送能力。
- 改了 bundle id，topic 对不上。

要推送，用 PWA（Safari 添加到主屏幕，走 Web Push，与签名无关），或者用同团队签名的 TestFlight 包配自建中继。每一层的代码依据、自建中继的 APNs 配置和 QUIC 启用方法见 [`docs/self-host-relay.md`](../../docs/self-host-relay.md)。
