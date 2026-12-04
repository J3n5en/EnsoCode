# 自建中继：iOS 推送（APNs）与 QUIC

本页回答三个问题：

1. 为什么「官方默认中继 + 自签 iOS App」收不到推送。
2. 需要推送时，怎么部署自建中继并开启 APNs，以及怎么排错。
3. 中继的 QUIC 怎么启用，没启用时客户端怎么回落。

中继的基础部署（Cloudflare Worker、Go 单二进制、Docker、HTTPS 反代）见 [`packages/relay/README.zh-CN.md`](../packages/relay/README.zh-CN.md) 和 [`packages/relay-go/README.zh-CN.md`](../packages/relay-go/README.zh-CN.md)。本页只讲推送和 QUIC。

先说结论：iOS App 只适合自用。对外要推送，走 PWA。

## 先看中继的 `/healthz`

```bash
curl -s https://<your-domain>/healthz
```

两种中继返回的字段不一样：

| 字段 | Go 版（`packages/relay-go/server.go:94`） | CF 版（`packages/relay/src/index.ts:76`） |
| --- | --- | --- |
| `ok` | 固定 `true` | 固定 `true` |
| `apns` | APNs 网关初始化成功时为 `true`，否则 `false` | `isApnsConfigured(env)` 的结果 |
| `quic` | 只有 QUIC 监听成功时才出现，值为 `true`。没开 QUIC 时**不出现这个字段** | 固定 `false` |
| `quicPort` | 与 `quic` 同时出现，是进程实际绑定的本地 UDP 端口（`packages/relay-go/quic.go:97`） | 不出现 |
| `alpn` | 与 `quic` 同时出现，固定 `enso-pair/1`（`packages/relay-go/quic.go:20`） | 不出现 |

官方默认中继 `https://enso-relay.j3.do`（`packages/pair/src/relay.ts:3`）是 CF 版，目前返回 `{"ok":true,"quic":false,"apns":false}`。

## 一、官方中继 + 自签 iOS App 为什么收不到推送

iOS App 的推送链路如下：

1. App 向系统申请 APNs device token。
2. 手机把 token 拼成推送端点 `<中继>/v1/push/apns/<prod|sandbox>/<token>?k=<VAPID 公钥指纹>`，交给桌面端。`prod` 还是 `sandbox` 由编译配置决定：Debug 构建是 `sandbox`，其余是 `prod`（`packages/ios-app/App/EnsoPushManager.swift:31`）。
3. 桌面端用 Web Push（VAPID 签名）把密文 POST 到这个端点。
4. 中继用自己那把 APNs key 签 JWT，以 `apns-topic` 发给 Apple。

自签包在第 1 步或第 4 步出问题。下面每一层都单独成立。

### 官方中继本身没开 APNs

官方中继的 `/healthz` 是 `apns:false`。手机开推送前会先查当前中继：只有中继是 `https://` 且 `/healthz` 返回 `apns === true` 时才走原生订阅，否则直接返回 `service-unreachable`（`packages/phone/src/nativeBridge.ts:493`）。

这时开关下方显示：

> 无法连接推送服务，请检查网络或确认当前中继已启用推送。

文案出处是 `packages/phone/src/pushToggle.ts:51`。**只有这一种情况**会出现这句提示。下面几层的失败都不会显示它。

### 未签名 ipa 和巨魔（TrollStore）拿不到 device token

CI 产出的 ipa 是用 `CODE_SIGNING_ALLOWED=NO` 打的未签名包（`.github/workflows/ios-ipa.yml:70`）。工程里虽然声明了 `aps-environment: production`（`packages/ios-app/project.yml:33`），但未签名包里没有嵌入 entitlement，也没有签名团队。

巨魔和 CoreTrust 伪签名能写入任意 entitlement，但 APNs 要的是团队级的推送权限，伪签名给不了。系统不会下发 device token。

App 收到注册失败的回调，或者 12 秒内等不到 token，就返回 `subscribe-failed`（`packages/ios-app/App/EnsoPushManager.swift:47`、`:77`）。开关下方显示「订阅失败，请稍后重试。」（`packages/phone/src/pushToggle.ts:52`）。

### 用自己的开发者账号重签：团队变了

中继签 APNs JWT 用的是中继自己那把 key 和它的 Team ID（Go 版 `RELAY_APNS_KEY_ID` / `RELAY_APNS_TEAM_ID`，CF 版 `APNS_KEY_ID` / `APNS_TEAM_ID`）。一把 APNs key 只能给同一个团队的 App ID 发推送。官方工程固定了 `DEVELOPMENT_TEAM`（`packages/ios-app/project.yml:73`）。

用自己的账号重签后，App 属于你的团队。别的团队的中继替它发推送，Apple 返回 `InvalidProviderToken`。

中继把这类失败转成错误码回给桌面端。Go 版返回 `502` 和 Apple 给的 `reason`。CF 版遇到 Apple 的 `401`/`403` 也返回 `502`（`packages/relay/src/apns.ts:382`）。桌面端只在主进程打一条 `[push] send failed` 警告，订阅保留（`src/main/services/pushNotifier.ts:161`）。手机上看到的是开关开着、收不到推送。

### development profile 给的是 sandbox token

自签常用 development profile。这种 profile 的 `aps-environment` 是 development，系统给的是 sandbox token。Release 构建的 App 却按 `prod` 拼端点，中继就往 Apple 正式环境 `api.push.apple.com` 发，Apple 返回 `BadDeviceToken`。

中继把 `BadDeviceToken` 映射成 `410`（`packages/relay-go/apns.go:449`）。桌面端收到 `404`/`410` 会静默删掉这条订阅（`src/main/services/pushNotifier.ts:157`）。手机每次重连又会重新登记（`packages/phone/src/App.tsx:547`），然后再被删。表现还是开关开着、收不到推送。

### 免费 7 天个人账号没有推送能力

免费 Apple ID 的 Personal Team 不支持 Push Notifications 能力。它签出来的 profile 里没有 `aps-environment`，和巨魔一样拿不到 token。依据是 Apple 开发者文档的「Supported capabilities (iOS)」表，这一条是 Apple 的账号规则，不在本仓库代码里。

### 重签改了 bundle id：topic 对不上

重签工具常把 bundle id 改成你自己的。中继发送时用的 `apns-topic` 是 `RELAY_APNS_TOPIC`（CF 版 `APNS_TOPIC`），默认是官方 App 的 bundle id（`packages/relay-go/apns.go:82`、`packages/relay/src/apns.ts:25`），见 `packages/relay-go/apns.go:426`。

device token 属于新 bundle id，topic 却是旧的，Apple 拒绝这次发送。Apple 对「token 不属于这个 topic」返回 `DeviceTokenNotForTopic`，对 topic 本身无效返回 `BadTopic`。中继把 `DeviceTokenNotForTopic` 映射成 `410`（`packages/relay-go/apns.go:451`），后果和上一节一样，订阅被桌面端静默删掉。

### 结论与替代路径

要推送，二选一：

- **PWA。** 在 iPhone 的 Safari 打开中继地址，「添加到主屏幕」，从主屏幕图标打开后再开推送。PWA 走浏览器标准 Web Push（VAPID），推送服务由 Apple 的浏览器推送提供，和 App 签名无关，官方中继也能用。
- **同团队签名的 TestFlight 内部测试包。** 团队、bundle id、`aps-environment` 都和中继那把 key 一致，才能用这条路径。自己出包时，按下一节自建中继，让中继的 Team ID 和 topic 对上你的签名。

## 二、部署带 APNs 的自建中继

前提：你有付费 Apple Developer 账号，在后台建了一把 APNs Auth Key（`.p8` 文件），并且 iOS App 用同一个团队签名。

### Go 版（`packages/relay-go`）

APNs 配置只读环境变量，没有命令行参数（`packages/relay-go/apns.go:62`）：

| 环境变量 | 必填 | 说明 |
| --- | --- | --- |
| `RELAY_APNS_KEY_ID` | 是 | APNs key 的 Key ID |
| `RELAY_APNS_TEAM_ID` | 是 | 签 App 的团队的 Team ID |
| `RELAY_APNS_KEY_FILE` | 二选一 | `.p8` 文件路径。和 `RELAY_APNS_PRIVATE_KEY` 同时设置时优先用文件 |
| `RELAY_APNS_PRIVATE_KEY` | 二选一 | `.p8` 的 PEM 内容。字面量 `\n` 会被换成换行 |
| `RELAY_APNS_TOPIC` | 否 | App 的 bundle id，默认是官方 App 的 bundle id |
| `RELAY_APNS_PUBLIC_ORIGIN` | 反代时建议 | 中继对外的 origin，例如 `https://<your-domain>`，末尾的 `/` 会被去掉 |
| `RELAY_TRUST_PROXY` | 否 | 是否信任 `X-Forwarded-Proto` / `X-Forwarded-Host`，默认 `true`。接受 `1`/`true`/`yes`/`on` 和 `0`/`false`/`no`/`off` |

私钥必须是 P-256 椭圆曲线密钥，PKCS#8 或 SEC1 格式的 PEM。Apple 下载的 `.p8` 就是 PKCS#8。

只配一部分时的行为（`packages/relay-go/apns.go:62`、`packages/relay-go/main.go:93`）：

- `KEY_ID`、`TEAM_ID`、`KEY_FILE`、`PRIVATE_KEY` 四个都没设置：APNs 不启用，中继正常启动，`/healthz` 是 `apns:false`。
- 设置了其中一部分，但缺 `KEY_ID`、`TEAM_ID`，或者 `KEY_FILE` 和 `PRIVATE_KEY` 都没有：日志打出 `load apns config` 和 `incomplete RELAY_APNS_* config: need KEY_ID, TEAM_ID and KEY_FILE or PRIVATE_KEY`，**进程以退出码 1 退出，中继不会启动**。
- `.p8` 读不到或格式不对：日志打出 `load apns config` 或 `init apns gateway`，进程同样退出。
- 配置正确：日志打出 `apns gateway enabled topic=<topic>`。

`RELAY_APNS_TOPIC`、`RELAY_APNS_PUBLIC_ORIGIN`、`RELAY_TRUST_PROXY` 不参与「是否启用」的判断。

直接运行：

```bash
RELAY_APNS_KEY_ID=<key-id> \
RELAY_APNS_TEAM_ID=<team-id> \
RELAY_APNS_KEY_FILE=/etc/enso-relay/AuthKey.p8 \
RELAY_APNS_TOPIC=<your-bundle-id> \
RELAY_APNS_PUBLIC_ORIGIN=https://<your-domain> \
./enso-relay-linux-amd64
```

Docker：

```bash
docker run -d --name enso-relay --restart unless-stopped \
  -p 8787:8787 \
  -v enso-relay:/data \
  -v /etc/enso-relay/AuthKey.p8:/keys/AuthKey.p8:ro \
  -e RELAY_APNS_KEY_ID=<key-id> \
  -e RELAY_APNS_TEAM_ID=<team-id> \
  -e RELAY_APNS_KEY_FILE=/keys/AuthKey.p8 \
  -e RELAY_APNS_TOPIC=<your-bundle-id> \
  -e RELAY_APNS_PUBLIC_ORIGIN=https://<your-domain> \
  ghcr.io/j3n5en/enso-relay:latest
```

镜像以非 root 用户 `relay`（uid 10001）运行（`packages/relay-go/Dockerfile`）。挂进去的 `.p8` 必须对这个用户可读。

### CF 版（`packages/relay`）

在 `packages/relay` 目录下设置 Worker secret：

```bash
cd packages/relay
npx wrangler secret put APNS_PRIVATE_KEY   # 粘贴 .p8 的完整 PEM
npx wrangler secret put APNS_KEY_ID
npx wrangler secret put APNS_TEAM_ID
npx wrangler secret put APNS_TOPIC         # 可选，默认是官方 App 的 bundle id
```

`isApnsConfigured` 的判定是 `APNS_PRIVATE_KEY`、`APNS_KEY_ID`、`APNS_TEAM_ID` 三个去掉首尾空白后都非空（`packages/relay/src/apns.ts:34`、`:47`）。它不校验 PEM 内容。私钥填错时 `/healthz` 照样是 `apns:true`，要等真正发推送时才失败。`APNS_PRIVATE_KEY` 里的字面量 `\n` 会被换成换行。

CF 版没有 `PUBLIC_ORIGIN` 开关。它校验 VAPID `aud` 时用 `X-Forwarded-Proto` / `X-Forwarded-Host`，没有这两个头就用请求 URL（`packages/relay/src/apns.ts:119`）。

### 验证

```bash
curl -s https://<your-domain>/healthz
```

看到 `"apns":true` 才算开启。字段含义见本页开头的表。

Go 版的 `apns:true` 表示 key 已成功解析。CF 版的 `apns:true` 只表示三个 secret 都有值。两者都不代表 Team ID、topic 和 App 签名对得上。最终以手机真的收到一条推送为准。

### 桌面端和手机端改中继地址

桌面端在 **设置 → 设备 → 中继服务器** 一栏改地址（`src/renderer/components/settings/DevicesSettings.tsx:435`，保存时调 `pair.setRelayUrl`）。手机端不用单独设置，它跟着配对二维码或配对链接里的中继地址走。

注意：改这一栏只影响**之后新建的配对**。`setRelayUrl` 只保存默认地址（`src/main/services/pairHost.ts:548`）。每台已配对设备在配对时记下了当时的中继（`src/main/services/pairHost.ts:604`），之后一直连这个中继（`src/main/services/pairHost.ts:771`）。配对记录存在旧中继的数据库里，换中继后要在设备列表里删掉旧设备，再扫码重新配对。

手机推送端点也按设备记下的中继地址生成（`packages/phone/src/App.tsx:545`）。所以只有重新配对到新中继的设备才会用上新中继的 APNs。

### 排错：订阅成功，推送被 `401` 拒掉

现象：手机上开关开着，没有报错提示，就是收不到推送。

原因：桌面端发推送时，VAPID JWT 的 `aud` 是推送端点的 origin，也就是你填的中继地址，例如 `https://<your-domain>`。Go 中继要求 `aud` 和它算出来的 origin 完全一致，否则返回 `401 {"error":"vapid aud mismatch"}`（`packages/relay-go/apns.go:291`）。

没设置 `RELAY_APNS_PUBLIC_ORIGIN` 时，Go 中继按请求现场推算 origin（`packages/relay-go/apns.go:228`）：

- 协议：进程自己终止 TLS 时是 `https`，否则是 `http`。`RELAY_TRUST_PROXY` 为真时用 `X-Forwarded-Proto` 覆盖。
- 主机：`Host` 头。`RELAY_TRUST_PROXY` 为真时用 `X-Forwarded-Host` 覆盖。

放在反代后面时，中继自己跑的是 HTTP。反代不传 `X-Forwarded-Proto`，或者改写了 `Host`，中继算出的就是 `http://<your-domain>` 或 `http://127.0.0.1:8787`，和 `aud` 对不上。[`packages/relay/README.zh-CN.md`](../packages/relay/README.zh-CN.md#公网-https) 里的 Nginx 示例只传了 `Host`，没传 `X-Forwarded-Proto`，原样照抄就会撞上这个问题。`RELAY_APNS_PUBLIC_ORIGIN` 和 `RELAY_TRUST_PROXY` 是 #709 加的。

这个 `401` 不会被当成订阅失效。桌面端只在 `404`/`410` 时删订阅，其余错误只打 `[push] send failed`（`src/main/services/pushNotifier.ts:156`）。所以手机侧没有任何提示。

识别：

1. 看反代的访问日志。`POST /v1/push/apns/...` 返回 `401`，就是这个问题。
2. 看桌面端主进程日志里的 `[push] send failed`，错误里带 `statusCode: 401` 和 `vapid aud mismatch`。

修复，任选一种：

- 设置 `RELAY_APNS_PUBLIC_ORIGIN=https://<your-domain>`，和桌面端填的中继地址的 origin 完全一致，然后重启中继。这是最直接的修法。
- 让反代传 `X-Forwarded-Proto` 和原始 `Host`，并保持 `RELAY_TRUST_PROXY` 为默认的 `true`。Nginx 加一行 `proxy_set_header X-Forwarded-Proto $scheme;`。

同一个函数还会因为别的原因返回 `401`/`403`，错误信息不同：`vapid jwt expired`（时钟偏差）、`vapid key mismatch`（`403`，端点里的 `?k=` 和桌面端 VAPID 公钥不匹配）等，见 `packages/relay-go/apns.go:245`。

中继自身的其他返回：

| 返回 | 含义 |
| --- | --- |
| `503 {"error":"apns not configured"}` | 中继没启用 APNs（`packages/relay-go/apns.go:317`） |
| `410` | Apple 返回 `410`，或 `BadDeviceToken` / `Unregistered` / `DeviceTokenNotForTopic`。桌面端会删掉订阅 |
| `429` | Apple 限流 |
| `502` 带 `reason` | Apple 的其他拒绝，例如 `InvalidProviderToken`（Team ID 或 key 和 App 不匹配） |

## 三、QUIC

QUIC 是 iOS App 和 Go 中继之间的可选传输，用来减少队头阻塞，并支持 Wi-Fi 和蜂窝网络之间的连接迁移。设计说明见 [`relay-quic-transport.md`](relay-quic-transport.md)。

只有 iOS App 会用 QUIC。手机浏览器和 PWA 没有原生 QUIC 能力，桌面端也只走 WebSocket。CF 版中继不支持 QUIC，`/healthz` 固定 `quic:false`。

### 启用 Go 中继的 QUIC

| 参数 | 环境变量 | 说明 |
| --- | --- | --- |
| `--quic-listen` | `RELAY_QUIC_LISTEN` | QUIC 的 UDP 监听地址，例如 `:443`。留空就不开 QUIC |
| `--quic-tls-cert` | `RELAY_QUIC_TLS_CERT` | QUIC 专用证书。留空时用 `--tls-cert` / `RELAY_TLS_CERT` |
| `--quic-tls-key` | `RELAY_QUIC_TLS_KEY` | QUIC 专用私钥。留空时用 `--tls-key` / `RELAY_TLS_KEY` |

出处：`packages/relay-go/main.go:39`、`:114`。

行为：

- 开了 `--quic-listen` 却找不到证书或私钥：日志打出 `quic requires --quic-tls-cert/--tls-cert and --quic-tls-key/--tls-key`，进程退出。
- 证书加载失败或 UDP 端口监听失败：日志打出 `load quic tls cert` 或 `listen quic`，进程退出。
- 成功：日志打出 `quic listening addr=... alpn=enso-pair/1`，`/healthz` 出现 `"quic":true`、`"quicPort":<端口>`、`"alpn":"enso-pair/1"`。
- QUIC 强制 TLS 1.3（`packages/relay-go/main.go:135`）。证书文件每 30 秒按修改时间检查一次（`packages/relay-go/main.go:230`），续期后不用重启进程。

证书要求：iOS App 按系统信任链校验证书。跳过校验的开关 `allowInsecureSelfSigned` 在 App 里是 `false`（`packages/ios-app/App/EnsoWebShellController.swift:416`）。App 还用中继地址的主机名做 SNI（`packages/ios-app/Sources/EnsoCore/QuicRelayConnection.swift:89`）。所以证书必须是公共 CA 签发、覆盖中继域名的证书，例如 Let's Encrypt。自签证书不行。

反代模式下，HTTP 仍交给反代终止 TLS，只给 QUIC 配证书：

```bash
./enso-relay \
  --listen 127.0.0.1:8787 \
  --quic-listen :443 \
  --quic-tls-cert /etc/letsencrypt/live/<your-domain>/fullchain.pem \
  --quic-tls-key  /etc/letsencrypt/live/<your-domain>/privkey.pem
```

监听 `:443` 需要 root 或 `cap_net_bind_service`。

### 端口和网络要求

- 客户端连的是「中继地址的主机名 + `/healthz` 里的 `quicPort`」（`packages/phone/src/nativeBridge.ts:407` 的 `probeRelayHealth`）。`quicPort` 是进程在本机绑定的端口。对外暴露的 UDP 端口必须和它相同。Docker 映射时用同号端口，例如 `-p 8443:8443/udp` 配 `RELAY_QUIC_LISTEN=:8443`。把外部 `443/udp` 映射到容器内的其他端口，客户端会连错端口。
- 防火墙要放行这个 UDP 端口。
- 中继域名的 DNS 要直接解析到中继所在机器。域名套了只代理 HTTP 的 CDN 时，UDP 到不了中继。
- 本仓库没有给 QUIC 做 UDP 反代的配置，代码也只按上面的方式直连。如果你想让 Nginx、Caddy 或负载均衡器转发这个 UDP 端口，需自行验证。QUIC 握手在 Go 进程里终止，转发只能是 UDP 四层透传，不能在反代上终止 TLS。

### `quic` 不是 `true` 时的回落

iOS App 连接前读 `/healthz`。只有 `quic === true` 且 `quicPort` 是 1 到 65535 的整数时，才尝试 QUIC，否则直接走 WebSocket（`packages/phone/src/nativeBridge.ts:407`）。Go 中继没开 QUIC 时 `/healthz` 里没有 `quic` 字段，效果和 `quic:false` 相同。

尝试 QUIC 时按 Happy Eyeballs 竞速（`packages/phone/src/nativeBridge.ts:188`、`:190`）：

1. 先发起 QUIC。
2. 450ms 内 QUIC 还没连上，就并行发起 WSS，谁先连上用谁，另一条关掉。
3. 1500ms 时 QUIC 仍未就绪，放弃 QUIC，冷却 60 秒，期间只走 WSS（`packages/phone/src/nativeBridge.ts:192`）。

`/healthz` 的探测结果会缓存，成功缓存 5 分钟，失败缓存 15 秒（`packages/phone/src/nativeBridge.ts:181`、`:186`）。

所以 `quic:false` 时功能完全不受影响，聊天、推送、配对都照常，只是少了 QUIC 带来的加速和连接迁移。被运营商封 UDP 时也一样，会自动回落到 WSS。

## 四、自签证书的中继

中继跑在自签证书后面时，客户端默认不信任它，连接直接失败。有两处开关放开这个限制，按运行方式选一：

- **桌面端**：设置 → 设备里的「允许自签证书」开关。
- **无头 host**（`enso-server`）：在 `$ENSO_DATA_DIR/config.toml` 顶层加一行 `relay_self_signed = true`，重启服务生效。启动时它被读成环境变量 `ENSO_RELAY_SELF_SIGNED=1`，手动运行时也可以直接设这个环境变量。每次启动都按它覆盖，删掉这一行（或不设环境变量）重启即恢复严格校验。

这个开关只放宽**你填写的那个中继地址（同一 origin）** 的 TLS 校验（`src/main/services/pairRelayTrust.ts`），且不跟随重定向。没填自定义地址时开关不起作用，默认中继始终严格校验；挂在其他中继上的设备和访客节点、面板 API、npm registry 等其他一切请求也仍走完整证书校验。和本页第三节相反：iOS App 的 QUIC 不支持自签证书，这个开关只管桌面端与无头 host 的 WebSocket/HTTP 连接，要 QUIC 仍需公共 CA 证书。
