import { REMOTE_SCREEN_LIMITS } from '@shared/computer/remoteScreen';
import { tryReadNativeClipboard, tryWriteNativeClipboard } from './screenNativeHost';

export interface LocalClipboardContent {
  text?: string;
  imagePngBase64?: string;
  fingerprint: string;
}

export function clipboardContentFingerprint(text?: string, imagePngBase64?: string): string {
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

export function base64ToUint8Array(base64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function uint8ArrayToBase64(bytes: Uint8Array): string {
  let binary = '';
  const step = 0x6000;
  for (let i = 0; i < bytes.byteLength; i += step) {
    const slice = bytes.subarray(i, Math.min(bytes.byteLength, i + step));
    for (let j = 0; j < slice.byteLength; j += 1) {
      binary += String.fromCharCode(slice[j]);
    }
  }
  return btoa(binary);
}

export interface ClipboardSyncGate {
  /** 远端刚写进本地剪贴板；窗口内读回来的任何东西都是它的回声 */
  noteRemoteApplied(fingerprint: string): void;
  /** 本地内容已经推给远端，重复获焦不再推 */
  notePushed(fingerprint: string): void;
  /** 这次本地剪贴板要不要推回远端 */
  shouldPush(fingerprint: string): boolean;
}

/**
 * 两端各写各的剪贴板时，靠指纹判断是不是自己刚收到的内容。系统会重编码图片，
 * 收到时和读回来的字节可能不同，所以写入后短时间内一律不推，写成功再把真实
 * 内容的指纹记下来，之后它永远不会被推回去。
 */
export function createClipboardSyncGate(
  options: { windowMs?: number; now?: () => number } = {}
): ClipboardSyncGate {
  const windowMs = options.windowMs ?? 1_500;
  const now = options.now ?? Date.now;
  let known: string | null = null;
  let holdUntil = 0;
  return {
    noteRemoteApplied(fingerprint) {
      known = fingerprint;
      holdUntil = now() + windowMs;
    },
    notePushed(fingerprint) {
      known = fingerprint;
    },
    shouldPush(fingerprint) {
      if (fingerprint === known) return false;
      return now() >= holdUntil;
    },
  };
}

/** 读取本地剪贴板（优先原生静默桥接，再回退浏览器 Clipboard API；优先 PNG 图片，其次纯文本） */
export async function readLocalClipboardContent(): Promise<LocalClipboardContent | null> {
  const native = await tryReadNativeClipboard();
  if (native.handled) {
    if (native.payload?.imagePngBase64) {
      return {
        imagePngBase64: native.payload.imagePngBase64,
        fingerprint: clipboardContentFingerprint(undefined, native.payload.imagePngBase64),
      };
    }
    if (native.payload?.text) {
      return {
        text: native.payload.text,
        fingerprint: clipboardContentFingerprint(native.payload.text),
      };
    }
    return null;
  }
  const cb = typeof navigator !== 'undefined' ? navigator.clipboard : undefined;
  if (!cb) return null;
  if (typeof cb.read === 'function') {
    try {
      const items = await cb.read();
      for (const item of items) {
        if (item.types.includes('image/png')) {
          const blob = await item.getType('image/png');
          const buf = new Uint8Array(await blob.arrayBuffer());
          const b64 = uint8ArrayToBase64(buf);
          if (b64.length > 0 && b64.length <= REMOTE_SCREEN_LIMITS.maxClipboardImageBase64Chars) {
            return {
              imagePngBase64: b64,
              fingerprint: clipboardContentFingerprint(undefined, b64),
            };
          }
        }
      }
    } catch {}
  }
  if (typeof cb.readText === 'function') {
    try {
      const raw = await cb.readText();
      const text =
        raw.length > REMOTE_SCREEN_LIMITS.maxClipboardChars
          ? raw.slice(0, REMOTE_SCREEN_LIMITS.maxClipboardChars)
          : raw;
      if (text.length > 0) {
        return { text, fingerprint: clipboardContentFingerprint(text) };
      }
    } catch {}
  }
  return null;
}

/** 写入本地剪贴板（优先原生静默桥接，再回退浏览器 Clipboard API；支持文本与 PNG 图片） */
export async function writeLocalClipboardContent(payload: {
  text?: string;
  imagePngBase64?: string;
}): Promise<boolean> {
  if (await tryWriteNativeClipboard(payload)) {
    return true;
  }
  const cb = typeof navigator !== 'undefined' ? navigator.clipboard : undefined;
  if (!cb) return false;
  if (
    payload.imagePngBase64 &&
    typeof cb.write === 'function' &&
    typeof ClipboardItem !== 'undefined'
  ) {
    try {
      const bytes = base64ToUint8Array(payload.imagePngBase64);
      const blob = new Blob([bytes], { type: 'image/png' });
      await cb.write([new ClipboardItem({ 'image/png': blob })]);
      return true;
    } catch {}
  }
  if (payload.text && typeof cb.writeText === 'function') {
    try {
      await cb.writeText(payload.text);
      return true;
    } catch {}
  }
  return false;
}
