import AVFoundation
import EnsoCore
import Foundation
import SwiftUI
import UIKit
import WebKit

/// 负责协调：
/// - 本机嵌入式 `LocalWebServer`（托管打包进 App 的 `WebApp` 静态文件 + `/desk/*` 加密隧道代理）
/// - `WKWebView` 与 `window.__ensoNative` 原生 JS 桥接
/// - `QuicRelayConnection` 多连接管理（iOS 原生 `NWProtocolQUIC` 多流 + 自动网络迁流）
/// - 原生 AVFoundation 二维码扫码与前后台生命周期唤醒
@MainActor
final class EnsoWebShellController: NSObject, ObservableObject {
    /// 固定本地回环端口，确保每次冷启动 WKWebView 的 origin (`http://127.0.0.1:49321`) 恒定，
    /// localStorage（配对设备列表）与 IndexedDB（离线快照/reads 缓存）可跨重启持久化保留。
    private static let defaultLocalPort: UInt16 = 49321

    @Published var isShowingScanner = false
    @Published var startupError: String?
    @Published var isImmersiveRemoteScreen = false

    let webView: WKWebView
    private let bridgeHandler = WeakScriptMessageHandler()
    private var server: LocalWebServer?
    /// 串行：连着两次切前台（Face ID、控制中心）时重建不能交叠，否则会漏监听或换端口（换 origin 丢 localStorage）
    private let serverMaintenanceQueue = DispatchQueue(label: "com.ensocode.webshell.server", qos: .userInitiated)
    private var quicConnections: [String: QuicRelayConnection] = [:]
    private var wsConnections: [String: HedgedRelayWebSocket] = [:]
    private var pendingDeskFetches: [String: (LocalProxyAsset) -> Void] = [:]
    private var activeShareIds: Set<String> = []
    private var deskFetchSeq: UInt64 = 0
    private var pendingScanCallbackId: String?
    private var backgroundedAt: Date?
    private var started = false
    private var webPageLoaded = false
    private var pendingNotificationSessionId: String?
    private var pendingSecretaryId: String?
    /// 按连接 id 微批聚合高频下行二进制帧，降低跨桥 callAsyncJavaScript 频次并保证 FIFO 顺序
    private var pendingBinaryBatches: [String: [String]] = [:]
    private var pendingBinaryBytes: [String: Int] = [:]
    private var binaryFlushScheduled: Set<String> = []
    private var pendingWsBinaryBatches: [String: [String]] = [:]
    private var pendingWsBinaryBytes: [String: Int] = [:]
    private var wsBinaryFlushScheduled: Set<String> = []
    private static let binaryBatchMaxFrames = 16
    private static let binaryBatchMaxChars = 256 * 1024

    override init() {
        // 确保 iOS 侧边静音键开启时 WKWebView 中的远端电脑声音也能正常外放，且不打断其他音频
        try? AVAudioSession.sharedInstance().setCategory(
            .playback,
            mode: .default,
            options: [.mixWithOthers]
        )

        let config = WKWebViewConfiguration()
        config.allowsInlineMediaPlayback = true
        config.allowsPictureInPictureMediaPlayback = true
        config.mediaTypesRequiringUserActionForPlayback = []
        config.defaultWebpagePreferences.allowsContentJavaScript = true
        // 保持持久数据存储（IndexedDB / Cache API / localStorage），不受 iOS Safari 7 天清理影响
        config.websiteDataStore = .default()

        let ucc = WKUserContentController()
        let bootstrapScript = WKUserScript(
            source: Self.nativeBridgeBootstrapJS,
            injectionTime: .atDocumentStart,
            forMainFrameOnly: false
        )
        ucc.addUserScript(bootstrapScript)
        config.userContentController = ucc

        let wv = WKWebView(frame: .zero, configuration: config)
        wv.scrollView.bounces = false
        wv.scrollView.contentInsetAdjustmentBehavior = .never
        wv.isOpaque = false
        wv.backgroundColor = .systemBackground
        wv.hideFormInputAccessoryView()
        #if DEBUG
        if #available(iOS 16.4, *) {
            wv.isInspectable = true
        }
        #endif
        self.webView = wv
        super.init()
        wv.navigationDelegate = self
        wv.uiDelegate = self

        bridgeHandler.target = self
        ucc.add(bridgeHandler, name: "ensoNative")

        EnsoPushManager.shared.configure(
            onOpenSession: { [weak self] sessionId in
                self?.openSessionFromNotification(sessionId)
            },
            onWakeWebShell: { [weak self] in
                self?.wakeForBackgroundAction()
            }
        )

        PendingSystemActionCoordinator.shared.setDeliveryHandler { [weak self] action in
            Task { @MainActor [weak self] in
                self?.deliverSystemAction(action)
            }
        }

        let pip = EnsoPiPController.shared
        pip.onStatusChange = { [weak self] status in
            self?.publishPiPStatus(status)
        }
        pip.onRestoreSession = { [weak self] sessionId in
            guard let sessionId, !sessionId.isEmpty else { return }
            self?.openSessionFromNotification(sessionId)
        }

        NotificationCenter.default.addObserver(
            self,
            selector: #selector(appDidBecomeActive),
            name: UIApplication.didBecomeActiveNotification,
            object: nil
        )
        NotificationCenter.default.addObserver(
            self,
            selector: #selector(appWillResignActive),
            name: UIApplication.willResignActiveNotification,
            object: nil
        )
        NotificationCenter.default.addObserver(
            self,
            selector: #selector(appDidEnterBackground),
            name: UIApplication.didEnterBackgroundNotification,
            object: nil
        )
    }

    deinit {
        NotificationCenter.default.removeObserver(self)
        PendingSystemActionCoordinator.shared.setDeliveryHandler(nil)
        PendingSystemActionCoordinator.shared.markWebUnloaded()
        server?.stop()
    }

    var pipSourceView: UIView {
        EnsoPiPController.shared.sourceView
    }

    func attachPiPViewIfNeeded() {
        EnsoPiPController.shared.attach(sourceView: pipSourceView)
    }

    private func publishPiPStatus(_ status: EnsoPiPStatusPayload) {
        guard let data = try? JSONEncoder().encode(status),
              let json = String(data: data, encoding: .utf8)
        else { return }
        evalJS("window.__ensoNativeInternal?.onPipState(\(json));")
    }

    func startIfNeeded() {
        guard !started else { return }
        started = true

        guard let webRoot = Bundle.main.url(forResource: "WebApp", withExtension: nil) else {
            startupError = "缺少内嵌 WebApp 资源，请先运行 packages/ios-app/scripts/sync-web.sh 构建前端。"
            return
        }
        let cachesDir = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first!
            .appendingPathComponent("EnsoDeskCache", isDirectory: true)

        let localServer = LocalWebServer(webRoot: webRoot, cacheRoot: cachesDir)
        localServer.shareInbox = ShareInboxStore.shared
        ShareInboxStore.shared.pruneStale()
        localServer.deskAssetFetcher = { [weak self] tunnelPath, completion in
            Task { @MainActor [weak self] in
                self?.requestDeskAssetFromWebView(path: tunnelPath, completion: completion)
            }
        }
        do {
            _ = try localServer.start(preferredPort: Self.defaultLocalPort)
            self.server = localServer
            var initialURL = localServer.baseURL
            if pendingSecretaryId != nil || pendingNotificationSessionId != nil {
                var comps = URLComponents(url: initialURL, resolvingAgainstBaseURL: false)
                var items = comps?.queryItems ?? []
                if let secId = pendingSecretaryId {
                    items.append(URLQueryItem(name: "secretary", value: secId))
                    pendingSecretaryId = nil
                } else if let sid = pendingNotificationSessionId {
                    items.append(URLQueryItem(name: "session", value: sid))
                    pendingNotificationSessionId = nil
                }
                comps?.queryItems = items
                if let url = comps?.url {
                    initialURL = url
                }
            }
            webView.load(URLRequest(url: initialURL))
        } catch {
            startupError = "启动本地 Web 容器失败：\(error.localizedDescription)"
        }
    }

    /// 支持 Universal Link / `enso://` 深链直达配对、指定会话、指定秘书、App Intent 或 Share Extension 交接
    func handleIncomingURL(_ url: URL) {
        if let shareId = ShareInboxStore.parseShareId(from: url) {
            handleShareInboxHandoff(shareId: shareId)
            return
        }
        if let intent = PendingAppIntent.fromDeepLinkURL(url) {
            PendingSystemActionCoordinator.shared.enqueueIntent(intent)
            return
        }
        if url.scheme == "enso", url.host == "open" {
            if let comps = URLComponents(url: url, resolvingAgainstBaseURL: false) {
                if let secretaryId = comps.queryItems?.first(where: { $0.name == "secretary" })?.value,
                   !secretaryId.isEmpty
                {
                    openSecretaryFromWidget(secretaryId)
                    return
                }
                if let sessionId = comps.queryItems?.first(where: { $0.name == "session" })?.value,
                   !sessionId.isEmpty
                {
                    openSessionFromNotification(sessionId)
                    return
                }
            }
            return
        }
        guard let base = server?.baseURL else { return }
        if url.scheme == "enso" || url.fragment?.contains("pk=") == true {
            var comps = URLComponents(url: base, resolvingAgainstBaseURL: false)
            comps?.fragment = url.fragment ?? url.query
            if let target = comps?.url {
                webView.load(URLRequest(url: target))
            }
        }
    }

    func completeQrScan(with payload: String?) {
        isShowingScanner = false
        guard let cbId = pendingScanCallbackId else { return }
        pendingScanCallbackId = nil
        if let payload, let encoded = Self.jsStringLiteral(payload) {
            evalJS("window.__ensoNativeInternal?.resolveScan(\(Self.jsStringLiteral(cbId) ?? "\"\""), \(encoded));")
        } else {
            evalJS("window.__ensoNativeInternal?.resolveScan(\(Self.jsStringLiteral(cbId) ?? "\"\""), null);")
        }
    }

    @objc private func appDidBecomeActive() {
        // 立刻通知前端启动 QUIC/WebRTC 探活与重连（0ms 延迟），不再等待本地回环端口探活/重启完成
        // （后者耗时 ~200-300ms，晚发 enso:foreground 会绕过去重窗口并拖慢断链恢复）。
        let bgDuration = backgroundedAt.map { Date().timeIntervalSince($0) } ?? 0
        backgroundedAt = nil
        EnsoPiPController.shared.handleDidBecomeActive()
        EnsoPushManager.shared.clearBadge()
        evalJS("window.dispatchEvent(new Event('enso:foreground'));")
        handOffPendingShares()

        // iOS 长时间挂起后台可能回收或冻结监听端口（NWListener 仍可能假报 ready）：
        // 在后台串行队列并行执行回环探活与必要时的重建，避免阻塞主线程或网络恢复。
        if let server {
            serverMaintenanceQueue.async { [server] in
                let needRestart = !server.isRunning || bgDuration >= 10 || !server.probeListening()
                if needRestart {
                    _ = try? server.ensureRunning(forceRestart: true)
                }
            }
        }
    }

    @objc private func appWillResignActive() {
        EnsoPiPController.shared.handleWillResignActive()
    }

    func openSessionFromNotification(_ sessionId: String) {
        guard let sidLit = Self.jsStringLiteral(sessionId) else { return }
        if webPageLoaded {
            // 页面已挂载：仅派发切会话事件，不再 webView.load 重载页面打断已建立的 QUIC/WebRTC 连接
            evalJS("window.dispatchEvent(new CustomEvent('enso:open-session', { detail: { sessionId: \(sidLit) } }));")
            return
        }
        // 冷启动页面尚未加载完成：先暂存，didFinish 后立即派发；同时附带 query 参数兜底
        pendingNotificationSessionId = sessionId
        if let url = webView.url, url.path == "/" || url.path == "/index.html" {
            var comps = URLComponents(url: url, resolvingAgainstBaseURL: false)
            var items = comps?.queryItems ?? []
            items.removeAll { $0.name == "session" }
            items.append(URLQueryItem(name: "session", value: sessionId))
            comps?.queryItems = items
            if let target = comps?.url {
                webView.load(URLRequest(url: target))
            }
        }
    }

    func openSecretaryFromWidget(_ secretaryId: String) {
        guard let idLit = Self.jsStringLiteral(secretaryId) else { return }
        if webPageLoaded {
            evalJS("window.dispatchEvent(new CustomEvent('enso:open-secretary', { detail: { secretaryId: \(idLit) } }));")
            return
        }
        pendingSecretaryId = secretaryId
        if let url = webView.url, url.path == "/" || url.path == "/index.html" {
            var comps = URLComponents(url: url, resolvingAgainstBaseURL: false)
            var items = comps?.queryItems ?? []
            items.removeAll { $0.name == "secretary" }
            items.append(URLQueryItem(name: "secretary", value: secretaryId))
            comps?.queryItems = items
            if let target = comps?.url {
                pendingSecretaryId = nil
                webView.load(URLRequest(url: target))
            }
        }
    }

    @objc private func appDidEnterBackground() {
        backgroundedAt = Date()
        // 不能伪造 persisted=false 的 pagehide，否则前端会误以为页面卸载而向桌面发 rpc-bye，
        // 导致切回前台后宿主拒绝续连（resumed=false）并强制重载整个 iframe。
        // 画中画进行中或开启自动画中画时同样只发 enso:background，保持连接继续驱动 PiP 窗口刷新。
        evalJS("window.dispatchEvent(new Event('enso:background'));")
    }

    private func requestDeskAssetFromWebView(path: String, completion: @escaping (LocalProxyAsset) -> Void) {
        deskFetchSeq += 1
        let reqId = "d-\(deskFetchSeq)"
        pendingDeskFetches[reqId] = completion

        // 25s 超时保护，防止代理挂死
        DispatchQueue.main.asyncAfter(deadline: .now() + 25) { [weak self] in
            if let pending = self?.pendingDeskFetches.removeValue(forKey: reqId) {
                pending(LocalProxyAsset(status: 504, mime: "text/plain", body: Data("desk fetch timeout".utf8)))
            }
        }

        guard let idLit = Self.jsStringLiteral(reqId),
              let pathLit = Self.jsStringLiteral(path)
        else {
            pendingDeskFetches.removeValue(forKey: reqId)?(
                LocalProxyAsset(status: 400, mime: "text/plain", body: Data())
            )
            return
        }
        evalJS("if (typeof window.__ensoDeskNativeFetch === 'function') { window.__ensoDeskNativeFetch(\(idLit), \(pathLit)); } else { window.__ensoNative?.replyDeskAsset(\(idLit), 503, 'text/plain', ''); }")
    }

    private func wakeForBackgroundAction() {
        startIfNeeded()
        if let server {
            serverMaintenanceQueue.async { [server] in
                if !server.isRunning || !server.probeListening() {
                    _ = try? server.ensureRunning(forceRestart: true)
                }
            }
        }
    }

    private func handleShareInboxHandoff(shareId: String) {
        guard !activeShareIds.contains(shareId),
              let item = ShareInboxStore.shared.load(id: shareId)
        else { return }
        activeShareIds.insert(shareId)
        PendingSystemActionCoordinator.shared.enqueueShareHandoff(item: item) { [weak self] result in
            // 没放进输入框的留在收件箱，下次回到前台再投
            if result.ok { ShareInboxStore.shared.remove(id: item.id) }
            Task { @MainActor in self?.activeShareIds.remove(shareId) }
        }
    }

    /// 分享扩展没能拉起主 App，或上次没投递成功的内容
    private func handOffPendingShares() {
        for id in ShareInboxStore.shared.listItemIds() { handleShareInboxHandoff(shareId: id) }
    }

    private func deliverSystemAction(_ action: NativeSystemAction) {
        guard let json = action.wireJSONString() else {
            _ = PendingSystemActionCoordinator.shared.acknowledge(
                id: action.id,
                ok: false,
                error: "encode-failed"
            )
            return
        }
        evalJS("window.__ensoNativeInternal?.onSystemAction(\(json));")
    }

    private func evalJS(_ script: String) {
        webView.evaluateJavaScript(script, completionHandler: nil)
    }

    private static func jsStringLiteral(_ value: String) -> String? {
        guard let data = try? JSONSerialization.data(withJSONObject: [value], options: []),
              let arr = String(data: data, encoding: .utf8),
              arr.count >= 2
        else { return nil }
        return String(arr.dropFirst().dropLast())
    }

    /// 在文档加载前注入 `window.__ensoNative`，与 `packages/phone/src/nativeBridge.ts` 协议严格对齐。
    private static let nativeBridgeBootstrapJS: String = """
    (() => {
      if (window.__ensoNative) return;
      const post = (msg) => window.webkit?.messageHandlers?.ensoNative?.postMessage(msg);
      let openCb = null, controlCb = null, binaryCb = null, binaryBatchCb = null, closeCb = null, diagCb = null;
      let wsOpenCb = null, wsTextCb = null, wsBinaryCb = null, wsBinaryBatchCb = null, wsCloseCb = null, wsDiagCb = null;
      const scanResolvers = new Map();
      let scanSeq = 0;
      const pushResolvers = new Map();
      let pushSeq = 0;
      let pipStateCb = null, lastPipState = null;
      let systemActionCb = null;
      const pendingSystemActions = [];

      window.__ensoNativeInternal = {
        onOpen: (id) => { try { openCb && openCb(id); } catch {} },
        onControl: (id, text) => { try { controlCb && controlCb(id, text); } catch {} },
        onBinary: (id, b64) => { try { binaryCb && binaryCb(id, b64); } catch {} },
        onBinaryBatch: (id, frames) => {
          try {
            if (binaryBatchCb) {
              binaryBatchCb(id, frames);
            } else if (binaryCb && Array.isArray(frames)) {
              for (let i = 0; i < frames.length; i += 1) binaryCb(id, frames[i]);
            }
          } catch {}
        },
        onClose: (id, code, reason) => { try { closeCb && closeCb(id, code, reason); } catch {} },
        onDiag: (id, detail) => { try { diagCb && diagCb(id, detail); } catch {} },
        onWsOpen: (id) => { try { wsOpenCb && wsOpenCb(id); } catch {} },
        onWsText: (id, text) => { try { wsTextCb && wsTextCb(id, text); } catch {} },
        onWsBinary: (id, b64) => { try { wsBinaryCb && wsBinaryCb(id, b64); } catch {} },
        onWsBinaryBatch: (id, frames) => {
          try {
            if (wsBinaryBatchCb) {
              wsBinaryBatchCb(id, frames);
            } else if (wsBinaryCb && Array.isArray(frames)) {
              for (let i = 0; i < frames.length; i += 1) wsBinaryCb(id, frames[i]);
            }
          } catch {}
        },
        onWsClose: (id, code, reason) => { try { wsCloseCb && wsCloseCb(id, code, reason); } catch {} },
        onWsDiag: (id, detail) => { try { wsDiagCb && wsDiagCb(id, detail); } catch {} },
        resolveScan: (cbId, value) => {
          const fn = scanResolvers.get(cbId);
          scanResolvers.delete(cbId);
          if (fn) fn(value);
        },
        resolvePush: (cbId, result) => {
          const fn = pushResolvers.get(cbId);
          pushResolvers.delete(cbId);
          if (fn) fn(result);
        },
        onPipState: (state) => {
          lastPipState = state;
          try { pipStateCb && pipStateCb(state); } catch {}
        },
        onSystemAction: (action) => {
          if (systemActionCb) {
            try { systemActionCb(action); } catch {}
          } else {
            pendingSystemActions.push(action);
            if (pendingSystemActions.length > 32) pendingSystemActions.shift();
          }
        },
      };

      window.__ensoNative = {
        platform: 'ios',
        quic: true,
        hedgedWs: true,
        deskProxy: true,
        push: true,
        liveActivity: true,
        widgets: true,
        pip: true,
        remoteScreen: true,
        systemActions: true,
        openQuic: (params) => post({ type: 'quic-open', params }),
        sendQuicText: (id, text) => post({ type: 'quic-send-text', id, text }),
        sendQuicBinary: (id, lane, base64) => post({ type: 'quic-send-binary', id, lane, base64 }),
        closeQuic: (id, code, reason) => post({ type: 'quic-close', id, code: code ?? 1000, reason: reason ?? '' }),
        onQuicOpen: (cb) => { openCb = cb; },
        onQuicControl: (cb) => { controlCb = cb; },
        onQuicBinary: (cb) => { binaryCb = cb; },
        onQuicBinaryBatch: (cb) => { binaryBatchCb = cb; },
        onQuicClose: (cb) => { closeCb = cb; },
        onQuicDiag: (cb) => { diagCb = cb; },
        openWs: (params) => post({ type: 'ws-open', params }),
        sendWsText: (id, text) => post({ type: 'ws-send-text', id, text }),
        sendWsBinary: (id, base64) => post({ type: 'ws-send-binary', id, base64 }),
        closeWs: (id, code, reason) => post({ type: 'ws-close', id, code: code ?? 1000, reason: reason ?? '' }),
        onWsOpen: (cb) => { wsOpenCb = cb; },
        onWsText: (cb) => { wsTextCb = cb; },
        onWsBinary: (cb) => { wsBinaryCb = cb; },
        onWsBinaryBatch: (cb) => { wsBinaryBatchCb = cb; },
        onWsClose: (cb) => { wsCloseCb = cb; },
        onWsDiag: (cb) => { wsDiagCb = cb; },
        scanQr: () => new Promise((resolve) => {
          const cbId = 's-' + (++scanSeq);
          scanResolvers.set(cbId, resolve);
          post({ type: 'scan-qr', cbId });
        }),
        subscribePush: (vapidPublicKey, gatewayOrigin) => new Promise((resolve) => {
          const cbId = 'p-' + (++pushSeq);
          pushResolvers.set(cbId, resolve);
          post({ type: 'push-subscribe', cbId, vapidPublicKey, gatewayOrigin });
        }),
        unsubscribePush: () => {
          post({ type: 'push-unsubscribe' });
        },
        updateWidgetState: (snapshot) => {
          post({ type: 'widget-update', snapshot });
        },
        saveWidgetAvatar: (fileName, base64) => {
          post({ type: 'widget-avatar-save', fileName: String(fileName || ''), base64: String(base64 || '') });
        },
        startPip: () => post({ type: 'pip-start' }),
        stopPip: () => post({ type: 'pip-stop' }),
        setRemoteScreenActive: (active, opts) => post({
          type: 'remote-screen-active',
          active: Boolean(active),
          opts: opts && typeof opts === 'object' ? opts : null,
        }),
        setPipAuto: (enabled) => post({ type: 'pip-set-auto', enabled: Boolean(enabled) }),
        setPipAspect: (aspect) => post({ type: 'pip-set-aspect', aspect: String(aspect || 'portrait') }),
        updatePipState: (snapshot) => post({ type: 'pip-update', snapshot }),
        onPipState: (cb) => {
          pipStateCb = cb;
          if (lastPipState && cb) { try { cb(lastPipState); } catch {} }
        },
        onSystemAction: (cb) => {
          systemActionCb = cb;
          if (cb && pendingSystemActions.length > 0) {
            const batch = pendingSystemActions.splice(0, pendingSystemActions.length);
            for (let i = 0; i < batch.length; i += 1) {
              try { cb(batch[i]); } catch {}
            }
          }
        },
        ackSystemAction: (id, ok, error) => post({
          type: 'system-action-ack',
          id: String(id || ''),
          ok: Boolean(ok),
          error: typeof error === 'string' && error ? error : null,
        }),
        replyDeskAsset: (reqId, status, mime, bodyBase64) => post({
          type: 'desk-asset-reply',
          reqId,
          status,
          mime,
          bodyBase64,
        }),
      };
    })();
    """
}

extension EnsoWebShellController: WKScriptMessageHandler {
    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let body = message.body as? [String: Any],
              let type = body["type"] as? String
        else { return }

        switch type {
        case "quic-open":
            guard let params = body["params"] as? [String: Any],
                  let id = params["id"] as? String
            else { return }
            guard let host = params["host"] as? String,
                  let portNum = (params["port"] as? NSNumber)?.intValue,
                  let port = UInt16(exactly: portNum),
                  let pairId = params["pairId"] as? String,
                  let role = params["role"] as? String,
                  let token = params["token"] as? String
            else {
                if let idLit = Self.jsStringLiteral(id) {
                    evalJS("window.__ensoNativeInternal?.onClose(\(idLit), 1006, \"bad-params\");")
                }
                return
            }
            let alpn = (params["alpn"] as? String) ?? QuicFrameCodec.alpn
            let relayEpoch = params["relayEpoch"] as? String
            let sinceRelaySeq = (params["sinceRelaySeq"] as? NSNumber)?.uint64Value
            let hello = EnsoQuicHello(
                pairId: pairId,
                role: role,
                token: token,
                relayEpoch: relayEpoch,
                sinceRelaySeq: sinceRelaySeq
            )
            let cfg = EnsoQuicConfig(
                id: id,
                host: host,
                port: port,
                alpn: alpn,
                hello: hello,
                allowInsecureSelfSigned: false
            )
            let conn = QuicRelayConnection(config: cfg, delegate: self)
            quicConnections[id]?.close()
            quicConnections[id] = conn
            conn.start()

        case "quic-send-text":
            guard let id = body["id"] as? String,
                  let text = body["text"] as? String
            else { return }
            quicConnections[id]?.sendControlText(text)

        case "quic-send-binary":
            guard let id = body["id"] as? String,
                  let laneStr = body["lane"] as? String,
                  let b64 = body["base64"] as? String,
                  let data = Data(base64Encoded: b64)
            else { return }
            let lane: EnsoQuicLane = laneStr == "bulk" ? .bulk : .ctrl
            quicConnections[id]?.sendBinary(data, lane: lane)

        case "quic-close":
            guard let id = body["id"] as? String else { return }
            let code = (body["code"] as? Int) ?? 1000
            let reason = (body["reason"] as? String) ?? ""
            if let conn = quicConnections.removeValue(forKey: id) {
                conn.close(code: code, reason: reason)
            }

        case "ws-open":
            guard let params = body["params"] as? [String: Any],
                  let id = params["id"] as? String
            else { return }
            guard let url = params["url"] as? String, !url.isEmpty else {
                if let idLit = Self.jsStringLiteral(id) {
                    evalJS("window.__ensoNativeInternal?.onWsClose(\(idLit), 1006, \"bad-params\");")
                }
                return
            }
            let staggerMs = (params["staggerMs"] as? NSNumber)?.doubleValue
            let deadlineMs = (params["deadlineMs"] as? NSNumber)?.doubleValue
            let dialConfig = HedgedDialConfig(
                staggerInterval: staggerMs.map { $0 / 1000.0 } ?? HedgedDialConfig.default.staggerInterval,
                overallDeadline: deadlineMs.map { $0 / 1000.0 } ?? HedgedDialConfig.default.overallDeadline
            )
            let conn = HedgedRelayWebSocket(id: id, urlString: url, config: dialConfig, delegate: self)
            wsConnections[id]?.close()
            wsConnections[id] = conn
            conn.start()

        case "ws-send-text":
            guard let id = body["id"] as? String,
                  let text = body["text"] as? String
            else { return }
            wsConnections[id]?.sendText(text)

        case "ws-send-binary":
            guard let id = body["id"] as? String,
                  let b64 = body["base64"] as? String,
                  let data = Data(base64Encoded: b64)
            else { return }
            wsConnections[id]?.sendBinary(data)

        case "ws-close":
            guard let id = body["id"] as? String else { return }
            let code = (body["code"] as? Int) ?? 1000
            let reason = (body["reason"] as? String) ?? ""
            if let conn = wsConnections.removeValue(forKey: id) {
                conn.close(code: code, reason: reason)
            }

        case "scan-qr":
            guard let cbId = body["cbId"] as? String else { return }
            pendingScanCallbackId = cbId
            isShowingScanner = true

        case "push-subscribe":
            guard let cbId = body["cbId"] as? String,
                  let vapidPublicKey = body["vapidPublicKey"] as? String,
                  let gatewayOrigin = body["gatewayOrigin"] as? String
            else { return }
            Task { @MainActor [weak self] in
                let result = await EnsoPushManager.shared.subscribe(
                    vapidPublicKey: vapidPublicKey,
                    gatewayOrigin: gatewayOrigin
                )
                guard let self,
                      let cbLit = Self.jsStringLiteral(cbId),
                      let data = try? JSONSerialization.data(withJSONObject: result, options: []),
                      let json = String(data: data, encoding: .utf8)
                else { return }
                self.evalJS("window.__ensoNativeInternal?.resolvePush(\(cbLit), \(json));")
            }

        case "push-unsubscribe":
            EnsoPushManager.shared.clearBadge()

        case "widget-update":
            guard let snapshot = body["snapshot"] as? [String: Any] else { return }
            EnsoWidgetBridge.shared.update(from: snapshot)

        case "widget-avatar-save":
            guard let fileName = body["fileName"] as? String,
                  let base64 = body["base64"] as? String
            else { return }
            EnsoWidgetBridge.shared.saveAvatar(fileName: fileName, base64: base64)

        case "pip-start":
            EnsoPiPController.shared.start()

        case "pip-stop":
            EnsoPiPController.shared.stop()

        case "remote-screen-active":
            let active = (body["active"] as? Bool) ?? false
            let opts = body["opts"] as? [String: Any]
            let immersive = active && ((opts?["immersive"] as? Bool) ?? false)
            let keepScreenOn = active && ((opts?["keepScreenOn"] as? Bool) ?? true)
            isImmersiveRemoteScreen = immersive
            UIApplication.shared.isIdleTimerDisabled = keepScreenOn

        case "pip-set-auto":
            EnsoPiPController.shared.setAutoStart((body["enabled"] as? Bool) ?? false)

        case "pip-set-aspect":
            let raw = body["aspect"] as? String
            EnsoPiPController.shared.setAspect(EnsoPiPAspect(rawOrDefault: raw))

        case "pip-update":
            guard let raw = body["snapshot"] as? [String: Any],
                  JSONSerialization.isValidJSONObject(raw),
                  let data = try? JSONSerialization.data(withJSONObject: raw, options: []),
                  let snapshot = try? JSONDecoder().decode(EnsoPiPSnapshot.self, from: data)
            else { return }
            EnsoPiPController.shared.update(snapshot: snapshot)

        case "desk-asset-reply":
            guard let reqId = body["reqId"] as? String,
                  let status = body["status"] as? Int,
                  let mime = body["mime"] as? String,
                  let b64 = body["bodyBase64"] as? String
            else { return }
            let data = Data(base64Encoded: b64) ?? Data()
            pendingDeskFetches.removeValue(forKey: reqId)?(
                LocalProxyAsset(status: status, mime: mime, body: data)
            )

        case "system-action-ack":
            guard let id = body["id"] as? String, !id.isEmpty else { return }
            let ok = (body["ok"] as? Bool) ?? false
            let error = body["error"] as? String
            _ = PendingSystemActionCoordinator.shared.acknowledge(id: id, ok: ok, error: error)

        default:
            break
        }
    }
}

extension EnsoWebShellController: QuicRelayConnectionDelegate {
    private func flushBinaryBatchOnMain(for id: String) {
        binaryFlushScheduled.remove(id)
        guard let frames = pendingBinaryBatches.removeValue(forKey: id), !frames.isEmpty else {
            pendingBinaryBytes.removeValue(forKey: id)
            return
        }
        pendingBinaryBytes.removeValue(forKey: id)
        // callAsyncJavaScript 通过结构化 arguments 传参，避免大段 Base64 拼入 JS 源码反复编译转义
        webView.callAsyncJavaScript(
            "window.__ensoNativeInternal?.onBinaryBatch(id, frames);",
            arguments: ["id": id, "frames": frames],
            in: nil,
            in: .page,
            completionHandler: nil
        )
    }

    nonisolated func quicConnectionDidOpen(_ id: String) {
        DispatchQueue.main.async { [weak self] in
            guard let self, let idLit = Self.jsStringLiteral(id) else { return }
            self.evalJS("window.__ensoNativeInternal?.onOpen(\(idLit));")
        }
    }

    nonisolated func quicConnection(_ id: String, didReceiveControlText text: String) {
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.flushBinaryBatchOnMain(for: id)
            guard let idLit = Self.jsStringLiteral(id),
                  let textLit = Self.jsStringLiteral(text)
            else { return }
            self.evalJS("window.__ensoNativeInternal?.onControl(\(idLit), \(textLit));")
        }
    }

    nonisolated func quicConnection(_ id: String, didReceiveBinaryFrame data: Data, lane: EnsoQuicLane) {
        let b64 = data.base64EncodedString()
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            var list = self.pendingBinaryBatches[id] ?? []
            list.append(b64)
            self.pendingBinaryBatches[id] = list
            let totalChars = (self.pendingBinaryBytes[id] ?? 0) + b64.count
            self.pendingBinaryBytes[id] = totalChars
            if list.count >= Self.binaryBatchMaxFrames || totalChars >= Self.binaryBatchMaxChars {
                self.flushBinaryBatchOnMain(for: id)
                return
            }
            if !self.binaryFlushScheduled.contains(id) {
                self.binaryFlushScheduled.insert(id)
                DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(4)) { [weak self] in
                    self?.flushBinaryBatchOnMain(for: id)
                }
            }
        }
    }

    nonisolated func quicConnection(_ id: String, didCloseWithCode code: Int, reason: String) {
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.flushBinaryBatchOnMain(for: id)
            self.quicConnections.removeValue(forKey: id)
            guard let idLit = Self.jsStringLiteral(id),
                  let reasonLit = Self.jsStringLiteral(reason)
            else { return }
            self.evalJS("window.__ensoNativeInternal?.onClose(\(idLit), \(code), \(reasonLit));")
        }
    }

    nonisolated func quicConnection(_ id: String, didUpdateDiagnostic detail: String) {
        DispatchQueue.main.async { [weak self] in
            guard let self,
                  let idLit = Self.jsStringLiteral(id),
                  let detailLit = Self.jsStringLiteral(detail)
            else { return }
            self.evalJS("window.__ensoNativeInternal?.onDiag(\(idLit), \(detailLit));")
        }
    }
}

extension EnsoWebShellController: HedgedRelayWebSocketDelegate {
    private func flushWsBinaryBatchOnMain(for id: String) {
        wsBinaryFlushScheduled.remove(id)
        guard let frames = pendingWsBinaryBatches.removeValue(forKey: id), !frames.isEmpty else {
            pendingWsBinaryBytes.removeValue(forKey: id)
            return
        }
        pendingWsBinaryBytes.removeValue(forKey: id)
        webView.callAsyncJavaScript(
            "window.__ensoNativeInternal?.onWsBinaryBatch(id, frames);",
            arguments: ["id": id, "frames": frames],
            in: nil,
            in: .page,
            completionHandler: nil
        )
    }

    nonisolated func hedgedWebSocketDidOpen(_ id: String) {
        DispatchQueue.main.async { [weak self] in
            guard let self, let idLit = Self.jsStringLiteral(id) else { return }
            self.evalJS("window.__ensoNativeInternal?.onWsOpen(\(idLit));")
        }
    }

    nonisolated func hedgedWebSocket(_ id: String, didReceiveText text: String) {
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.flushWsBinaryBatchOnMain(for: id)
            guard let idLit = Self.jsStringLiteral(id),
                  let textLit = Self.jsStringLiteral(text)
            else { return }
            self.evalJS("window.__ensoNativeInternal?.onWsText(\(idLit), \(textLit));")
        }
    }

    nonisolated func hedgedWebSocket(_ id: String, didReceiveBinary data: Data) {
        let b64 = data.base64EncodedString()
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            var list = self.pendingWsBinaryBatches[id] ?? []
            list.append(b64)
            self.pendingWsBinaryBatches[id] = list
            let totalChars = (self.pendingWsBinaryBytes[id] ?? 0) + b64.count
            self.pendingWsBinaryBytes[id] = totalChars
            if list.count >= Self.binaryBatchMaxFrames || totalChars >= Self.binaryBatchMaxChars {
                self.flushWsBinaryBatchOnMain(for: id)
                return
            }
            if !self.wsBinaryFlushScheduled.contains(id) {
                self.wsBinaryFlushScheduled.insert(id)
                DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(4)) { [weak self] in
                    self?.flushWsBinaryBatchOnMain(for: id)
                }
            }
        }
    }

    nonisolated func hedgedWebSocket(_ id: String, didCloseWithCode code: Int, reason: String) {
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.flushWsBinaryBatchOnMain(for: id)
            self.wsConnections.removeValue(forKey: id)
            guard let idLit = Self.jsStringLiteral(id),
                  let reasonLit = Self.jsStringLiteral(reason)
            else { return }
            self.evalJS("window.__ensoNativeInternal?.onWsClose(\(idLit), \(code), \(reasonLit));")
        }
    }

    nonisolated func hedgedWebSocket(_ id: String, didUpdateDiagnostic detail: String) {
        DispatchQueue.main.async { [weak self] in
            guard let self,
                  let idLit = Self.jsStringLiteral(id),
                  let detailLit = Self.jsStringLiteral(detail)
            else { return }
            self.evalJS("window.__ensoNativeInternal?.onWsDiag(\(idLit), \(detailLit));")
        }
    }
}

extension EnsoWebShellController: WKNavigationDelegate, WKUIDelegate {
    private func isLocalAppURL(_ url: URL) -> Bool {
        guard let host = url.host?.lowercased() else { return true }
        return host == "127.0.0.1" || host == "localhost"
    }

    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationAction: WKNavigationAction,
        decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
    ) {
        guard let url = navigationAction.request.url else {
            decisionHandler(.allow)
            return
        }
        let scheme = url.scheme?.lowercased() ?? ""
        if (scheme == "http" || scheme == "https") && !isLocalAppURL(url) {
            if navigationAction.targetFrame?.isMainFrame != false {
                UIApplication.shared.open(url)
                decisionHandler(.cancel)
                return
            }
        }
        decisionHandler(.allow)
    }

    func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
        webPageLoaded = false
        PendingSystemActionCoordinator.shared.markWebUnloaded()
    }

    func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
        // 换了文档：上一页的连接再没有人收也没有人关（浏览器 WebSocket 会随页面自动关闭），留着会让桌面以为手机仍在线
        let stale = wsConnections
        wsConnections.removeAll()
        for conn in stale.values {
            conn.close(code: 1001, reason: "page-unloaded")
        }
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        webPageLoaded = true
        PendingSystemActionCoordinator.shared.markWebReady()
        // 页面（重）加载后补发一次画中画状态，前端 onPipState 可立即拿到 supported/active/auto
        publishPiPStatus(EnsoPiPController.shared.status)
        if let secId = pendingSecretaryId {
            // 若当前页是 / 且即将自动跳转到 /desk，保留 pendingSecretaryId 到 /desk 加载完毕后再派发
            let path = webView.url?.path ?? ""
            if path == "/desk" || path == "/desk.html" {
                pendingSecretaryId = nil
                if let idLit = Self.jsStringLiteral(secId) {
                    evalJS("window.dispatchEvent(new CustomEvent('enso:open-secretary', { detail: { secretaryId: \(idLit) } }));")
                }
            }
        }
        if let sid = pendingNotificationSessionId {
            pendingNotificationSessionId = nil
            if let sidLit = Self.jsStringLiteral(sid) {
                evalJS("window.dispatchEvent(new CustomEvent('enso:open-session', { detail: { sessionId: \(sidLit) } }));")
            }
        }
    }

    func webView(
        _ webView: WKWebView,
        createWebViewWith configuration: WKWebViewConfiguration,
        for navigationAction: WKNavigationAction,
        windowFeatures: WKWindowFeatures
    ) -> WKWebView? {
        if let url = navigationAction.request.url {
            if isLocalAppURL(url) {
                webView.load(navigationAction.request)
            } else {
                UIApplication.shared.open(url)
            }
        }
        return nil
    }

    func webView(
        _ webView: WKWebView,
        runJavaScriptAlertPanelWithMessage message: String,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping () -> Void
    ) {
        guard let presenter = Self.topViewController() else {
            completionHandler()
            return
        }
        let alert = UIAlertController(title: nil, message: message, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "确定", style: .default) { _ in completionHandler() })
        presenter.present(alert, animated: true)
    }

    func webView(
        _ webView: WKWebView,
        runJavaScriptConfirmPanelWithMessage message: String,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping (Bool) -> Void
    ) {
        guard let presenter = Self.topViewController() else {
            completionHandler(false)
            return
        }
        let alert = UIAlertController(title: nil, message: message, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "取消", style: .cancel) { _ in completionHandler(false) })
        alert.addAction(UIAlertAction(title: "确定", style: .default) { _ in completionHandler(true) })
        presenter.present(alert, animated: true)
    }

    func webView(
        _ webView: WKWebView,
        runJavaScriptTextInputPanelWithPrompt prompt: String,
        defaultText: String?,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping (String?) -> Void
    ) {
        guard let presenter = Self.topViewController() else {
            completionHandler(nil)
            return
        }
        let alert = UIAlertController(title: nil, message: prompt, preferredStyle: .alert)
        alert.addTextField { $0.text = defaultText }
        alert.addAction(UIAlertAction(title: "取消", style: .cancel) { _ in completionHandler(nil) })
        alert.addAction(UIAlertAction(title: "确定", style: .default) { _ in
            completionHandler(alert.textFields?.first?.text)
        })
        presenter.present(alert, animated: true)
    }

    private static func topViewController() -> UIViewController? {
        let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
        let keyWindow = scenes.flatMap(\.windows).first(where: \.isKeyWindow) ?? scenes.first?.windows.first
        var top = keyWindow?.rootViewController
        while let presented = top?.presentedViewController {
            top = presented
        }
        return top
    }
}

private final class WeakScriptMessageHandler: NSObject, WKScriptMessageHandler {
    weak var target: WKScriptMessageHandler?
    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        target?.userContentController(userContentController, didReceive: message)
    }
}
