import { claimPairing, type PairedDevice, parsePairUri, toBase64Url } from '@enso/pair';
import { hasNativeQrScan, requestNativeQrScan } from '../nativeBridge';
import { createQrScanner } from '../qr';
import { isPairPayload, takeInviteFromUrl } from './pairInvite';

export { isPairPayload, takeInviteFromUrl };

/**
 * 纯 DOM 配对视图（零 React / Tailwind 依赖）：
 * 支持扫码直达（#pk=）、原生 iOS 扫码、浏览器摄像头扫码（BarcodeDetector + 懒加载 jsQR）和手动粘贴配对码。
 */

export interface PairViewOptions {
  doc?: Document;
  autoInvite?: string | null;
  notice?: string | null;
  onPaired(device: PairedDevice): void;
  onCancel?: () => void;
  claim?: typeof claimPairing;
  nativeScan?: () => Promise<string | null>;
  isNative?: () => boolean;
  getUserMedia?: (constraints: MediaStreamConstraints) => Promise<MediaStream>;
  scannerFactory?: typeof createQrScanner;
  isSecureContext?: () => boolean;
}

const STYLE = `
.pv-root{--pv-bg:#fff;--pv-fg:#18181b;--pv-muted:#f4f4f5;--pv-muted-fg:#71717a;--pv-border:#e4e4e7;--pv-primary:#18181b;--pv-primary-fg:#fafafa;--pv-danger:#dc2626;--pv-warn-bg:rgba(245,158,11,.1);--pv-warn-bd:rgba(245,158,11,.32);--pv-warn-fg:#b45309;
position:fixed;inset:0;z-index:40;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:18px;
padding:calc(24px + var(--enso-inset-top, env(safe-area-inset-top, 0px))) calc(24px + var(--enso-inset-right, env(safe-area-inset-right, 0px))) calc(24px + var(--enso-inset-bottom, env(safe-area-inset-bottom, 0px))) calc(24px + var(--enso-inset-left, env(safe-area-inset-left, 0px)));
background:var(--pv-bg);color:var(--pv-fg);font:14px/1.5 -apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;box-sizing:border-box;overflow-y:auto}
@media (prefers-color-scheme:dark){.pv-root{--pv-bg:#252529;--pv-fg:#fafafa;--pv-muted:#3f3f46;--pv-muted-fg:#a1a1aa;--pv-border:#3f3f46;--pv-primary:#fafafa;--pv-primary-fg:#18181b;--pv-danger:#f87171;--pv-warn-fg:#fcd34d}}
.pv-head{display:flex;flex-direction:column;align-items:center;gap:6px;text-align:center;max-width:360px}
.pv-mark{width:44px;height:44px;margin-bottom:6px;border-radius:13px;display:flex;align-items:center;justify-content:center;background:var(--pv-muted);border:1px solid var(--pv-border);color:var(--pv-fg)}
.pv-title{margin:0;font-size:18px;font-weight:600}
.pv-desc{margin:0;font-size:13px;color:var(--pv-muted-fg)}
.pv-notice{margin:8px 0 0;padding:8px 12px;border-radius:8px;border:1px solid var(--pv-warn-bd);background:var(--pv-warn-bg);color:var(--pv-warn-fg);font-size:12px;text-align:left}
.pv-box{width:100%;max-width:360px;display:flex;flex-direction:column;gap:10px}
.pv-row{display:flex;align-items:center;gap:8px;width:100%;max-width:360px}
.pv-input{flex:1;min-width:0;height:38px;box-sizing:border-box;padding:0 10px;border-radius:8px;border:1px solid var(--pv-border);background:var(--pv-bg);color:var(--pv-fg);font:12px/1.4 ui-monospace,SFMono-Regular,Menlo,monospace;outline:none}
.pv-input:focus{border-color:var(--pv-fg)}
.pv-btn{height:38px;padding:0 14px;border-radius:8px;border:1px solid var(--pv-border);background:transparent;color:var(--pv-fg);font:14px/1 -apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;font-weight:500;display:inline-flex;align-items:center;justify-content:center;gap:6px;cursor:pointer;box-sizing:border-box;-webkit-tap-highlight-color:transparent}
.pv-btn.pv-primary{background:var(--pv-primary);color:var(--pv-primary-fg);border-color:transparent}
.pv-btn.pv-ghost{border-color:transparent;color:var(--pv-muted-fg)}
.pv-btn:disabled{opacity:.5;cursor:default}
.pv-video{width:100%;aspect-ratio:1/1;border-radius:10px;background:#000;object-fit:cover}
.pv-err{margin:0;max-width:360px;text-align:center;font-size:12px;color:var(--pv-danger)}
`;

const ENSO_MARK_SVG =
  '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round"><path d="M18.36 6.64a9 9 0 1 1-12.73 0"/><path d="M12 2.5v1.5"/></svg>';
const CAMERA_SVG =
  '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3l-2.5-3z"/><circle cx="12" cy="13" r="3"/></svg>';

export function mountPairView(opts: PairViewOptions): { unmount(): void } {
  const doc = opts.doc ?? document;
  if (!doc.getElementById('pv-style')) {
    const style = doc.createElement('style');
    style.id = 'pv-style';
    style.textContent = STYLE;
    doc.head.append(style);
  }

  let busy = false;
  let disposed = false;
  let stream: MediaStream | null = null;
  let raf = 0;

  const root = doc.createElement('div');
  root.className = 'pv-root';

  const head = doc.createElement('div');
  head.className = 'pv-head';
  const mark = doc.createElement('span');
  mark.className = 'pv-mark';
  mark.setAttribute('aria-hidden', 'true');
  mark.innerHTML = ENSO_MARK_SVG;
  const title = doc.createElement('h1');
  title.className = 'pv-title';
  title.textContent = '连接到 EnsoCode';
  const desc = doc.createElement('p');
  desc.className = 'pv-desc';
  desc.textContent = '在桌面端「设置 → 手机」生成配对码，扫码或粘贴。';
  head.append(mark, title, desc);

  if (opts.notice) {
    const noticeEl = doc.createElement('p');
    noticeEl.className = 'pv-notice';
    noticeEl.setAttribute('role', 'status');
    noticeEl.textContent = opts.notice;
    head.append(noticeEl);
  }

  const scanBox = doc.createElement('div');
  scanBox.className = 'pv-box';

  const scanBtn = doc.createElement('button');
  scanBtn.type = 'button';
  scanBtn.className = 'pv-btn pv-primary';
  scanBtn.innerHTML = `${CAMERA_SVG}<span>扫描二维码</span>`;

  const row = doc.createElement('div');
  row.className = 'pv-row';
  const input = doc.createElement('input');
  input.className = 'pv-input';
  input.placeholder = 'enso://pair?relay=…';
  input.setAttribute('autocapitalize', 'off');
  input.setAttribute('autocorrect', 'off');
  input.spellcheck = false;

  const pairBtn = doc.createElement('button');
  pairBtn.type = 'button';
  pairBtn.className = 'pv-btn';
  pairBtn.textContent = '配对';
  pairBtn.disabled = true;
  row.append(input, pairBtn);

  const errEl = doc.createElement('p');
  errEl.className = 'pv-err';
  errEl.hidden = true;

  const setError = (msg: string | null) => {
    errEl.textContent = msg ?? '';
    errEl.hidden = !msg;
  };

  const syncButtons = () => {
    pairBtn.disabled = busy || !input.value.trim();
    pairBtn.textContent = busy ? '配对中…' : '配对';
    scanBtn.disabled = busy;
  };

  const stopScan = () => {
    cancelAnimationFrame(raf);
    raf = 0;
    for (const track of stream?.getTracks() ?? []) track.stop();
    stream = null;
    scanBox.replaceChildren(scanBtn);
  };

  const pair = async (raw: string) => {
    if (busy || disposed) return;
    busy = true;
    setError(null);
    syncButtons();
    try {
      const invite = parsePairUri(raw);
      const deviceName = /iPhone|iPad|Android/i.exec(navigator.userAgent)?.[0] ?? 'Phone';
      const claim = opts.claim ?? claimPairing;
      const result = await claim(invite.relay, invite.publicKey, deviceName);
      if (disposed) return;
      opts.onPaired({
        pairId: result.pairId,
        token: result.deviceToken,
        contentKey: toBase64Url(result.contentKey),
        deviceName,
        relayUrl: invite.relay,
        pairedAt: Date.now(),
      });
    } catch (e) {
      if (!disposed) setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (!disposed) {
        busy = false;
        syncButtons();
      }
    }
  };

  const startScan = async () => {
    setError(null);
    const native = (opts.isNative ?? hasNativeQrScan)();
    if (native) {
      try {
        const scanned = await (opts.nativeScan ?? requestNativeQrScan)();
        if (disposed || !scanned) return;
        if (isPairPayload(scanned)) void pair(scanned);
        else setError('未识别到有效的 EnsoCode 配对二维码');
        return;
      } catch {
        // 原生扫码不可用时自动退回 getUserMedia
      }
    }
    try {
      const getMedia = opts.getUserMedia ?? ((c) => navigator.mediaDevices.getUserMedia(c));
      stream = await getMedia({ video: { facingMode: 'environment' } });
    } catch (e) {
      const secure = (opts.isSecureContext ?? (() => window.isSecureContext))();
      setError(
        !secure
          ? '扫码需要 HTTPS 环境，请改用粘贴配对码'
          : e instanceof DOMException && e.name === 'NotAllowedError'
            ? '摄像头权限被拒绝，请在浏览器设置中允许后重试'
            : '无法访问摄像头，请粘贴配对码'
      );
      return;
    }
    if (disposed) {
      stopScan();
      return;
    }
    const video = doc.createElement('video');
    video.className = 'pv-video';
    video.playsInline = true;
    video.muted = true;
    video.srcObject = stream;
    const cancelScanBtn = doc.createElement('button');
    cancelScanBtn.type = 'button';
    cancelScanBtn.className = 'pv-btn';
    cancelScanBtn.textContent = '取消扫码';
    cancelScanBtn.addEventListener('click', stopScan);
    scanBox.replaceChildren(video, cancelScanBtn);
    try {
      await video.play();
      const scanner = await (opts.scannerFactory ?? createQrScanner)();
      const tick = async () => {
        if (disposed || !stream) return;
        try {
          const value = await scanner.scan(video);
          if (value && isPairPayload(value)) {
            stopScan();
            void pair(value);
            return;
          }
        } catch {}
        raf = requestAnimationFrame(() => void tick());
      };
      await tick();
    } catch {
      if (!disposed) {
        stopScan();
        setError('无法开始预览，请粘贴配对码');
      }
    }
  };

  scanBtn.addEventListener('click', () => void startScan());
  input.addEventListener('input', syncButtons);
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.isComposing && input.value.trim()) {
      event.preventDefault();
      void pair(input.value.trim());
    }
  });
  pairBtn.addEventListener('click', () => {
    if (input.value.trim()) void pair(input.value.trim());
  });

  scanBox.append(scanBtn);
  root.append(head, scanBox, row, errEl);

  if (opts.onCancel) {
    const cancelBtn = doc.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'pv-btn pv-ghost pv-box';
    cancelBtn.textContent = '返回';
    cancelBtn.addEventListener('click', () => {
      stopScan();
      opts.onCancel?.();
    });
    root.append(cancelBtn);
  }

  doc.body.append(root);

  if (opts.autoInvite) void pair(opts.autoInvite);

  return {
    unmount() {
      disposed = true;
      stopScan();
      root.remove();
    },
  };
}
