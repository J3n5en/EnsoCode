import { NATIVE_PIP_AUTO_KEY } from '@shared/nativePip';
import {
  enterNativeScreenPip,
  exitNativeScreenPip,
  hasNativeScreenPip,
  isNativeScreenPipActive,
  normalizePipAspect,
  subscribeNativeScreenPipState,
} from './screenNativeHost';

export type WebKitPresentationMode = 'inline' | 'fullscreen' | 'picture-in-picture';

export interface WebKitVideoElement extends HTMLVideoElement {
  webkitPresentationMode?: WebKitPresentationMode;
  webkitSupportsPresentationMode?: (mode: WebKitPresentationMode) => boolean;
  webkitSetPresentationMode?: (mode: WebKitPresentationMode) => void;
}

export function isStandardPipSupported(video?: HTMLVideoElement | null): boolean {
  if (typeof document === 'undefined' || document.pictureInPictureEnabled !== true) return false;
  if (video) {
    return typeof video.requestPictureInPicture === 'function';
  }
  return (
    typeof HTMLVideoElement !== 'undefined' &&
    typeof HTMLVideoElement.prototype.requestPictureInPicture === 'function'
  );
}

export function isWebKitPipSupported(video?: HTMLVideoElement | null): boolean {
  if (video) {
    const wk = video as WebKitVideoElement;
    return (
      typeof wk.webkitSetPresentationMode === 'function' &&
      (typeof wk.webkitSupportsPresentationMode !== 'function' ||
        wk.webkitSupportsPresentationMode('picture-in-picture'))
    );
  }
  if (typeof HTMLVideoElement === 'undefined') return false;
  const proto = HTMLVideoElement.prototype as WebKitVideoElement;
  return typeof proto.webkitSetPresentationMode === 'function';
}

export function isSystemPipSupported(video?: HTMLVideoElement | null): boolean {
  return hasNativeScreenPip() || isStandardPipSupported(video) || isWebKitPipSupported(video);
}

export function isVideoInSystemPip(video: HTMLVideoElement | null): boolean {
  if (isNativeScreenPipActive()) return true;
  if (!video) return false;
  if (typeof document !== 'undefined' && document.pictureInPictureElement === video) {
    return true;
  }
  return (video as WebKitVideoElement).webkitPresentationMode === 'picture-in-picture';
}

export async function enterSystemPip(video: HTMLVideoElement): Promise<boolean> {
  if (isVideoInSystemPip(video)) return true;
  if ('disablePictureInPicture' in video) {
    video.disablePictureInPicture = false;
  }
  if (isStandardPipSupported(video)) {
    await video.requestPictureInPicture();
    return true;
  }
  if (isWebKitPipSupported(video)) {
    (video as WebKitVideoElement).webkitSetPresentationMode?.('picture-in-picture');
    return true;
  }
  return false;
}

export async function exitSystemPip(video?: HTMLVideoElement | null): Promise<boolean> {
  if (typeof document !== 'undefined' && document.pictureInPictureElement) {
    if (!video || document.pictureInPictureElement === video) {
      await document.exitPictureInPicture();
      return true;
    }
  }
  if (video) {
    const wk = video as WebKitVideoElement;
    if (wk.webkitPresentationMode === 'picture-in-picture') {
      wk.webkitSetPresentationMode?.('inline');
      return true;
    }
  }
  return false;
}

export type ScreenPipState = 'preparing' | 'ready' | 'active';
export type ScreenPipFailure = 'not-ready' | 'denied' | 'unsupported' | 'failed';

export interface ScreenPip {
  /** 开始备画面；备好后状态变成 ready，之后点一下就能开 */
  prepare(): void;
  /** WebRTC 视频流；null 表示现在走 JPEG */
  setLive(stream: MediaStream | null): void;
  /** 新的 JPEG 帧已解码 */
  drawFrame(): void;
  /** 断线或重连时盖在画面上的字；null 表示画面正常 */
  setNotice(text: string | null): void;
  /** 必须在点击回调里直接调用：请求前不能有 await，否则 iOS 认为不是用户点的 */
  enter(): Promise<ScreenPipFailure | null>;
  exit(): Promise<void>;
  dispose(): void;
}

const PRIME_RETRY_MS = 200;
const HAVE_METADATA = 1;

interface NativePipShell {
  setPipAuto?: (enabled: boolean) => void;
}

/** iOS 同时只留一个小窗：会话画中画设成自动时，切后台会把控屏小窗顶掉，控屏小窗开着时先停用它 */
function setChatAutoPip(enabled: boolean): void {
  try {
    if (localStorage.getItem(NATIVE_PIP_AUTO_KEY) !== 'on') return;
    (window as { __ensoNative?: NativePipShell }).__ensoNative?.setPipAuto?.(enabled);
  } catch {}
}

function failureOf(error: unknown): ScreenPipFailure {
  const name = error instanceof Error || error instanceof DOMException ? error.name : '';
  if (name === 'NotAllowedError') return 'denied';
  if (name === 'NotSupportedError') return 'unsupported';
  if (name === 'InvalidStateError') return 'not-ready';
  return 'failed';
}

/**
 * Android 原生壳的 Activity 系统画中画：直接展示 WebView（兼容 WebCodecs Canvas / WebRTC / JPEG），
 * 无需 `canvas.captureStream()` 或隐藏 `<video>` 元素。
 */
function createNativeScreenPip(options: {
  picture: () => HTMLImageElement | HTMLVideoElement | null;
  aspect?: () => { width: number; height: number } | null;
  onState: (state: ScreenPipState) => void;
}): ScreenPip {
  let prepared = false;
  let active = isNativeScreenPipActive();
  let entering = false;
  let disposed = false;

  const notify = () => {
    if (disposed) return;
    options.onState(active ? 'active' : prepared ? 'ready' : 'preparing');
  };

  const unsubscribe = subscribeNativeScreenPipState((nextActive) => {
    active = nextActive;
    notify();
  });

  const resolveAspect = () => {
    const hinted = options.aspect?.();
    if (hinted && hinted.width > 0 && hinted.height > 0) {
      return normalizePipAspect(hinted.width, hinted.height);
    }
    const picture = options.picture();
    if (!picture) return undefined;
    const isVideo = picture instanceof HTMLVideoElement;
    const width = isVideo ? picture.videoWidth : picture.naturalWidth;
    const height = isVideo ? picture.videoHeight : picture.naturalHeight;
    return normalizePipAspect(width, height);
  };

  return {
    prepare() {
      if (prepared) return;
      prepared = true;
      notify();
    },
    setLive() {},
    drawFrame() {},
    setNotice() {},
    async enter() {
      if (entering) return null;
      if (!prepared) return 'not-ready';
      entering = true;
      let failure: ScreenPipFailure | null = null;
      try {
        const ok = await enterNativeScreenPip(resolveAspect());
        if (ok) active = true;
        else failure = 'failed';
      } catch (error) {
        failure = failureOf(error);
      }
      entering = false;
      if (disposed) {
        if (active) exitNativeScreenPip();
        return null;
      }
      notify();
      return failure;
    },
    async exit() {
      active = false;
      exitNativeScreenPip();
      notify();
    },
    dispose() {
      disposed = true;
      unsubscribe();
      if (active || entering) {
        active = false;
        exitNativeScreenPip();
      }
    },
  };
}

/**
 * 控屏的系统画中画。小窗始终用同一个 video：平时放一张画布流备着，
 * 打开后再换成 WebRTC 流；切换通道只换流，不换元素，小窗不会关。
 */
export function createScreenPip(
  video: HTMLVideoElement,
  options: {
    picture: () => HTMLImageElement | HTMLVideoElement | null;
    aspect?: () => { width: number; height: number } | null;
    onState: (state: ScreenPipState) => void;
  }
): ScreenPip {
  if (hasNativeScreenPip()) {
    return createNativeScreenPip(options);
  }
  const canvas = document.createElement('canvas');
  let still: MediaStream | null = null;
  let live: MediaStream | null = null;
  let notice: string | null = null;
  let chatHeld = false;
  let entering = false;
  let disposed = false;
  let primeTimer: ReturnType<typeof setInterval> | null = null;

  const active = () => isVideoInSystemPip(video);
  const ready = () => video.readyState >= HAVE_METADATA;

  const draw = () => {
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const picture = options.picture();
    const isVideo = picture instanceof HTMLVideoElement;
    const width = isVideo ? picture.videoWidth : (picture?.naturalWidth ?? 0);
    const height = isVideo ? picture.videoHeight : (picture?.naturalHeight ?? 0);
    const hasPicture = picture !== null && width > 0 && height > 0;
    if (hasPicture && (canvas.width !== width || canvas.height !== height)) {
      canvas.width = width;
      canvas.height = height;
    }
    if (hasPicture) {
      ctx.drawImage(picture, 0, 0, canvas.width, canvas.height);
    } else {
      ctx.fillStyle = '#000';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
    }
    if (notice === null) return;
    ctx.fillStyle = 'rgba(0, 0, 0, 0.7)';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = '#fff';
    ctx.font = `${Math.round(canvas.height / 14)}px sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(notice, canvas.width / 2, canvas.height / 2, canvas.width * 0.9);
  };

  const stopPriming = () => {
    if (primeTimer) clearInterval(primeTimer);
    primeTimer = null;
  };

  // 画布流只在画布被画时才出帧，桌面静止就一直没有画面：反复画到 video 收到第一帧
  const prime = () => {
    stopPriming();
    draw();
    if (ready()) return;
    primeTimer = setInterval(() => {
      if (ready()) stopPriming();
      else draw();
    }, PRIME_RETRY_MS);
  };

  const sync = () => {
    if (entering || !still) return;
    const next = active() && live && notice === null ? live : still;
    if (video.srcObject !== next) {
      video.srcObject = next;
      void video.play().catch(() => undefined);
      stopPriming();
      if (next === still) prime();
    }
    options.onState(active() ? 'active' : ready() ? 'ready' : 'preparing');
  };

  const releaseChat = () => {
    if (!chatHeld) return;
    chatHeld = false;
    setChatAutoPip(true);
  };

  const onPipChange = () => {
    if (!active() && !entering) releaseChat();
    sync();
  };
  const pipEvents = [
    'enterpictureinpicture',
    'leavepictureinpicture',
    'webkitpresentationmodechanged',
  ];
  for (const name of pipEvents) video.addEventListener(name, onPipChange);
  video.addEventListener('loadedmetadata', sync);
  window.addEventListener('pagehide', releaseChat);

  return {
    prepare() {
      if (still) return;
      if (typeof canvas.captureStream !== 'function') return;
      canvas.width = 1280;
      canvas.height = 720;
      still = canvas.captureStream();
      sync();
    },
    setLive(stream) {
      if (live === stream) return;
      live = stream;
      sync();
    },
    drawFrame() {
      if (primeTimer || (active() && video.srcObject === still)) draw();
    },
    setNotice(text) {
      if (notice === text) return;
      notice = text;
      sync();
      if (active() && video.srcObject === still) draw();
    },
    async enter() {
      if (entering) return null;
      if (!ready()) return 'not-ready';
      draw();
      void video.play().catch(() => undefined);
      entering = true;
      chatHeld = true;
      setChatAutoPip(false);
      let failure: ScreenPipFailure | null = null;
      try {
        if (!(await enterSystemPip(video))) failure = 'unsupported';
      } catch (error) {
        failure = failureOf(error);
      }
      entering = false;
      if (disposed) {
        void exitSystemPip(video).catch(() => undefined);
        releaseChat();
        return null;
      }
      if (failure || !active()) releaseChat();
      sync();
      return failure;
    },
    async exit() {
      await exitSystemPip(video).catch(() => undefined);
    },
    dispose() {
      disposed = true;
      stopPriming();
      for (const name of pipEvents) video.removeEventListener(name, onPipChange);
      video.removeEventListener('loadedmetadata', sync);
      window.removeEventListener('pagehide', releaseChat);
      void exitSystemPip(video).catch(() => undefined);
      releaseChat();
      video.srcObject = null;
      for (const track of still?.getTracks() ?? []) track.stop();
      still = null;
    },
  };
}
