package com.ensocode.app.web

import android.webkit.JavascriptInterface

data class NativeBridgeCapabilities(
    val quic: Boolean,
    val hedgedWs: Boolean,
    val keepAlive: Boolean,
    val localNotify: Boolean,
)

/**
 * Single JSON-envelope `@JavascriptInterface` bridge exposed to WebView as `window.__ensoAndroidBridge`.
 */
class EnsoNativeBridge(
    private val onMessage: (rawJson: String) -> Unit,
) {
    @JavascriptInterface
    fun postMessage(rawJson: String) {
        onMessage(rawJson)
    }

    companion object {
        const val JS_OBJECT_NAME = "__ensoAndroidBridge"

        /**
         * Dispatches cancelable `enso:back-pressed` to top `window` first so top-level overlays
         * (Device Drawer / Pair View) intercept before iframes; only falls back to `#frames iframe`
         * when `!window.__deskBoot`.
         */
        val BACK_PRESSED_DISPATCH_JS: String = """
(() => {
  let prevented = false;
  const fire = (win) => {
    try {
      const ev = new CustomEvent('enso:back-pressed', { cancelable: true });
      win.dispatchEvent(ev);
      if (ev.defaultPrevented) prevented = true;
    } catch {}
  };
  fire(window);
  if (!prevented && !window.__deskBoot) {
    const frames = document.querySelectorAll('#frames iframe');
    for (let i = frames.length - 1; i >= 0 && !prevented; i -= 1) {
      const cw = frames[i] && frames[i].contentWindow;
      if (cw) fire(cw);
    }
  }
  return prevented ? 'prevented' : 'unhandled';
})();
        """.trimIndent()

        /**
         * Injects `window.__ensoNative` and `window.__ensoNativeInternal` at document start.
         * Protocol matches `packages/phone/src/nativeBridge.ts` and `src/renderer/components/remoteScreen/screenNativeHost.ts`.
         */
        fun buildBootstrapJavaScript(caps: NativeBridgeCapabilities): String = """
(() => {
  try {
    if (window.top && window.top !== window && window.top.__ensoNative) {
      window.__ensoNative = window.top.__ensoNative;
      return;
    }
  } catch {}
  if (window.__ensoNative) return;

  const post = (msg) => {
    try {
      window.$JS_OBJECT_NAME && window.$JS_OBJECT_NAME.postMessage(JSON.stringify(msg));
    } catch {}
  };

  let openCb = null, controlCb = null, binaryCb = null, binaryBatchCb = null, closeCb = null, diagCb = null;
  let wsOpenCb = null, wsTextCb = null, wsBinaryCb = null, wsBinaryBatchCb = null, wsCloseCb = null, wsDiagCb = null;
  let pipStateCb = null, lastPipState = null;
  let screenPipStateCb = null, lastScreenPipActive = null;
  let nativePointerCb = null, nativeKeyCb = null;
  let appUpdateProgressCb = null, lastAppUpdateProgress = null;
  let systemActionCb = null;
  const pendingSystemActions = [];

  const pendingPromises = new Map();
  let reqSeq = 0;
  const requestAsync = (type, payload) => new Promise((resolve) => {
    const cbId = 'cb-' + (++reqSeq);
    pendingPromises.set(cbId, resolve);
    post(Object.assign({ type, cbId }, payload || {}));
  });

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
    resolveAsync: (cbId, value) => {
      const fn = pendingPromises.get(cbId);
      pendingPromises.delete(cbId);
      if (fn) { try { fn(value); } catch {} }
    },
    onPipState: (state) => {
      lastPipState = state;
      try { pipStateCb && pipStateCb(state); } catch {}
    },
    onScreenPipState: (active) => {
      lastScreenPipActive = Boolean(active);
      try { screenPipStateCb && screenPipStateCb(Boolean(active)); } catch {}
    },
    onNativePointer: (ev) => {
      try { nativePointerCb && nativePointerCb(ev); } catch {}
    },
    onNativeKey: (ev) => {
      try { nativeKeyCb && nativeKeyCb(ev); } catch {}
    },
    onAppUpdateProgress: (state) => {
      lastAppUpdateProgress = state;
      try { appUpdateProgressCb && appUpdateProgressCb(state); } catch {}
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
    platform: 'android',
    quic: ${caps.quic},
    hedgedWs: ${caps.hedgedWs},
    deskProxy: true,
    push: false,
    liveActivity: false,
    widgets: true,
    pip: false,
    systemActions: true,
    chrome: true,
    keepAlive: ${caps.keepAlive},
    localNotify: ${caps.localNotify},
    remoteScreen: true,
    appUpdate: true,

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

    replyDeskAsset: (reqId, status, mime, bodyBase64) => post({
      type: 'desk-asset-reply',
      reqId,
      status,
      mime,
      bodyBase64,
    }),

    scanQr: () => requestAsync('scan-qr'),

    setSystemBarStyle: (style) => post({ type: 'system-bar-style', style: style || {} }),

    setKeepAlive: (enabled) => post({ type: 'keep-alive-set', enabled: Boolean(enabled) }),
    getKeepAliveStatus: () => requestAsync('keep-alive-status'),
    requestIgnoreBatteryOptimizations: () => post({ type: 'battery-ignore-request' }),

    postLocalNotification: (payload) => post({ type: 'local-notify-post', payload: payload || {} }),
    clearLocalNotifications: (sessionId) => post({ type: 'local-notify-clear', sessionId: sessionId ?? null }),
    getNotificationPermission: () => requestAsync('local-notify-permission'),
    requestNotificationPermission: () => requestAsync('local-notify-request-permission'),

    updateWidgetState: (snapshot) => post({ type: 'widget-update', snapshot }),
    saveWidgetAvatar: (fileName, base64) => post({
      type: 'widget-avatar-save',
      fileName: String(fileName || ''),
      base64: String(base64 || ''),
    }),

    startPip: () => post({ type: 'pip-start' }),
    stopPip: () => post({ type: 'pip-stop' }),
    setPipAuto: (enabled) => post({ type: 'pip-set-auto', enabled: Boolean(enabled) }),
    setPipAspect: (aspect) => post({ type: 'pip-set-aspect', aspect: String(aspect || 'portrait') }),
    updatePipState: (snapshot) => post({ type: 'pip-update', snapshot }),
    onPipState: (cb) => {
      pipStateCb = cb;
      if (lastPipState && cb) { try { cb(lastPipState); } catch {} }
    },

    setScreenOrientation: (mode) => post({ type: 'screen-orientation', mode: String(mode || 'auto') }),
    setRemoteScreenActive: (active, opts) => post({
      type: 'remote-screen-active',
      active: Boolean(active),
      opts: opts || {},
    }),
    enterScreenPip: (aspect) => requestAsync('screen-pip-enter', { aspect: aspect || null }),
    exitScreenPip: () => post({ type: 'screen-pip-exit' }),
    onScreenPipState: (cb) => {
      screenPipStateCb = cb;
      if (lastScreenPipActive !== null && cb) { try { cb(lastScreenPipActive); } catch {} }
    },
    readClipboard: () => requestAsync('clipboard-read'),
    writeClipboard: (payload) => requestAsync('clipboard-write', { payload: payload || {} }),
    onNativePointer: (cb) => { nativePointerCb = cb; },
    onNativeKey: (cb) => { nativeKeyCb = cb; },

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

    getAppVersion: () => requestAsync('app-version-get'),
    setUpdateChannel: (channel) => post({ type: 'app-update-channel', channel: String(channel || 'stable') }),
    checkAppUpdate: () => requestAsync('app-update-check'),
    downloadAndInstallUpdate: (opts) => requestAsync('app-update-install', { opts: opts || {} }),
    onAppUpdateProgress: (cb) => {
      appUpdateProgressCb = cb;
      if (lastAppUpdateProgress && cb) { try { cb(lastAppUpdateProgress); } catch {} }
    },
  };
})();
        """.trimIndent()
    }
}
