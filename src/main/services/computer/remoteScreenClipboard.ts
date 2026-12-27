import { REMOTE_SCREEN_LIMITS } from '@shared/computer/remoteScreen';

export interface HostClipboardBridge {
  readText(): Promise<string>;
  writeText(text: string): Promise<void>;
  readImagePngBase64?(): Promise<string | null>;
  writeImagePngBase64?(base64: string): Promise<void>;
}

export interface ClipboardSnapshot {
  text?: string;
  imagePngBase64?: string;
  fingerprint: string;
}

export function fingerprintClipboard(text?: string, imagePngBase64?: string): string {
  const sample = imagePngBase64
    ? `img:${imagePngBase64.length}:${imagePngBase64.slice(0, 64)}:${imagePngBase64.slice(-64)}`
    : text
      ? `txt:${text.length}:${text}`
      : 'empty';
  let hash = 2166136261;
  for (let i = 0; i < sample.length; i += 1) {
    hash ^= sample.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return `${sample.slice(0, 4)}:${sample.length}:${(hash >>> 0).toString(16)}`;
}

export async function readHostClipboardSnapshot(
  bridge: HostClipboardBridge
): Promise<ClipboardSnapshot | null> {
  const rawText = (await bridge.readText().catch(() => '')) ?? '';
  const text =
    rawText.length > REMOTE_SCREEN_LIMITS.maxClipboardChars
      ? rawText.slice(0, REMOTE_SCREEN_LIMITS.maxClipboardChars)
      : rawText;
  if (text.length > 0) {
    return { text, fingerprint: fingerprintClipboard(text) };
  }
  const rawImg = (await bridge.readImagePngBase64?.().catch(() => null)) ?? null;
  if (
    rawImg &&
    rawImg.length > 0 &&
    rawImg.length <= REMOTE_SCREEN_LIMITS.maxClipboardImageBase64Chars
  ) {
    return { imagePngBase64: rawImg, fingerprint: fingerprintClipboard(undefined, rawImg) };
  }
  return null;
}

export interface HostClipboardSyncWatcher {
  start(onChange: (snap: { seq: number; text?: string; imagePngBase64?: string }) => void): void;
  stop(): void;
  /** 记录远端刚刚写入宿主剪贴板的内容，防止下一拍轮询把它回声推回观看端 */
  noteRemoteWrite(text?: string, imagePngBase64?: string): void;
}

export function createHostClipboardSyncWatcher(
  bridge: HostClipboardBridge,
  pollMs = 900
): HostClipboardSyncWatcher {
  let timer: ReturnType<typeof setInterval> | null = null;
  let lastFingerprint: string | null = null;
  let initialized = false;
  let polling = false;
  let seq = 0;
  let listener: ((snap: { seq: number; text?: string; imagePngBase64?: string }) => void) | null =
    null;

  const tick = async () => {
    if (polling || !listener) return;
    polling = true;
    try {
      const snap = await readHostClipboardSnapshot(bridge);
      const fp = snap?.fingerprint ?? 'empty';
      if (!initialized) {
        initialized = true;
        lastFingerprint = fp;
        return;
      }
      if (fp === lastFingerprint) return;
      lastFingerprint = fp;
      if (!snap) return;
      seq += 1;
      listener({
        seq,
        ...(snap.text ? { text: snap.text } : {}),
        ...(snap.imagePngBase64 ? { imagePngBase64: snap.imagePngBase64 } : {}),
      });
    } finally {
      polling = false;
    }
  };

  return {
    start(onChange) {
      this.stop();
      listener = onChange;
      initialized = false;
      lastFingerprint = null;
      void tick();
      timer = setInterval(() => void tick(), pollMs);
      timer.unref?.();
    },
    stop() {
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
      listener = null;
      initialized = false;
    },
    noteRemoteWrite(text, imagePngBase64) {
      lastFingerprint = fingerprintClipboard(text, imagePngBase64);
      initialized = true;
    },
  };
}
