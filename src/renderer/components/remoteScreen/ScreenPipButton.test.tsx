// @vitest-environment jsdom
import { NATIVE_PIP_AUTO_KEY } from '@shared/nativePip';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createScreenHarness, skipTouchGuides } from './screenLive.testUtils';

const { toasts, t } = vi.hoisted(() => ({
  toasts: [] as Array<{ title: string; description?: string }>,
  t: (text: string) => text,
}));
vi.mock('@/components/ui/toast', () => ({
  addToast: (toast: { title: string; description?: string }) => toasts.push(toast),
}));

vi.mock('@/i18n', () => ({ useI18n: () => ({ t }) }));

/** 点击授权的有效期，过了就不算用户点的 */
const ACTIVATION_MS = 5_000;
const WEBRTC_OFFER = { kind: 'webrtc-offer', sessionId: 's1', sdp: 'v=0' } as const;

type FakeStream = MediaStream & { label: string };

/**
 * 按 iOS 26.5 模拟器实测写的假 WebKit：
 * 画布流不画就没有帧；没有帧时 play() 一直挂着、画中画请求被拒；换流后要重新等帧。
 */
function installWebKit() {
  const streams = new WeakMap<HTMLMediaElement, FakeStream | null>();
  const readyState = new WeakMap<HTMLMediaElement, number>();
  const plays = new WeakMap<HTMLMediaElement, Array<() => void>>();
  const canvasStreams = new WeakMap<HTMLCanvasElement, FakeStream>();
  const peers: FakePeer[] = [];
  const texts: string[] = [];
  let pipElement: HTMLVideoElement | null = null;
  let activatedAt = Number.NEGATIVE_INFINITY;
  let refuseWith: DOMException | null = null;
  let canvasDelivers = true;

  const deliver = (stream: FakeStream) => {
    for (const video of document.querySelectorAll('video')) {
      if (streams.get(video) !== stream || readyState.get(video) === 4) continue;
      readyState.set(video, 4);
      for (const done of plays.get(video)?.splice(0) ?? []) done();
      video.dispatchEvent(new Event('loadedmetadata'));
      video.dispatchEvent(new Event('playing'));
    }
  };

  class FakePeer {
    ontrack: ((ev: { streams: MediaStream[] }) => void) | null = null;
    oniceconnectionstatechange: (() => void) | null = null;
    iceConnectionState = 'new';
    connectionState = 'new';
    remoteDescription = {};
    constructor() {
      peers.push(this);
    }
    setRemoteDescription = async () => {};
    setLocalDescription = async () => {};
    createAnswer = async () => ({ type: 'answer', sdp: 'v=0' });
    addIceCandidate = async () => {};
    getStats = async () => new Map();
    close() {}
  }
  vi.stubGlobal('RTCPeerConnection', FakePeer);

  const video = HTMLVideoElement.prototype;
  const saved = Object.getOwnPropertyDescriptors(video);
  Object.defineProperties(video, {
    srcObject: {
      configurable: true,
      get(this: HTMLVideoElement) {
        return streams.get(this) ?? null;
      },
      set(this: HTMLVideoElement, next: FakeStream | null) {
        streams.set(this, next);
        readyState.set(this, 0);
      },
    },
    readyState: {
      configurable: true,
      get(this: HTMLVideoElement) {
        return readyState.get(this) ?? 0;
      },
    },
    play: {
      configurable: true,
      value(this: HTMLVideoElement) {
        if (readyState.get(this) === 4) return Promise.resolve();
        return new Promise<void>((resolve) => {
          plays.set(this, [...(plays.get(this) ?? []), resolve]);
        });
      },
    },
    requestPictureInPicture: {
      configurable: true,
      async value(this: HTMLVideoElement) {
        if (this.readyState === 0) throw new DOMException('not ready', 'InvalidStateError');
        if (Date.now() - activatedAt > ACTIVATION_MS) {
          throw new DOMException('no user activation', 'NotAllowedError');
        }
        if (refuseWith) throw refuseWith;
        pipElement = this;
        this.dispatchEvent(new Event('enterpictureinpicture'));
        return {};
      },
    },
  });
  const closeWindow = () => {
    const closed = pipElement;
    pipElement = null;
    closed?.dispatchEvent(new Event('leavepictureinpicture'));
  };
  Object.defineProperties(document, {
    pictureInPictureEnabled: { configurable: true, value: true },
    pictureInPictureElement: { configurable: true, get: () => pipElement },
    exitPictureInPicture: { configurable: true, value: async () => closeWindow() },
  });

  Object.defineProperty(HTMLCanvasElement.prototype, 'captureStream', {
    configurable: true,
    value(this: HTMLCanvasElement) {
      const stream = { label: 'jpeg', getTracks: () => [] } as unknown as FakeStream;
      canvasStreams.set(this, stream);
      return stream;
    },
  });
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (
    this: HTMLCanvasElement
  ) {
    const painted = () => {
      const stream = canvasStreams.get(this);
      if (stream && canvasDelivers) queueMicrotask(() => act(() => deliver(stream)));
    };
    return {
      drawImage: painted,
      fillRect: painted,
      fillText: (text: string) => texts.push(text),
    } as unknown as CanvasRenderingContext2D;
  } as never);

  return {
    /** 小窗里现在放的是哪条流；null 表示没有小窗 */
    window: () => pipElement && (streams.get(pipElement)?.label ?? 'blank'),
    windowHasPicture: () => pipElement?.readyState === 4,
    texts,
    closeWindow: () => act(closeWindow),
    press(button: HTMLElement) {
      activatedAt = Date.now();
      act(() => button.click());
    },
    refuse(name: string) {
      refuseWith = new DOMException('refused', name);
    },
    holdCanvas(held: boolean) {
      canvasDelivers = !held;
    },
    /** WebRTC 接通并出了第一帧 */
    async connectVideo(label: string) {
      const stream = { label, getTracks: () => [] } as unknown as FakeStream;
      await act(async () => {
        peers.at(-1)?.ontrack?.({ streams: [stream] });
        deliver(stream);
      });
    },
    dropVideo() {
      const peer = peers.at(-1);
      if (!peer) return;
      peer.iceConnectionState = 'disconnected';
      act(() => peer.oniceconnectionstatechange?.());
    },
    restore() {
      for (const key of ['srcObject', 'readyState', 'play', 'requestPictureInPicture'] as const) {
        const original = saved[key as keyof typeof saved];
        if (original) Object.defineProperty(video, key, original);
        else delete (video as unknown as Record<string, unknown>)[key];
      }
      for (const key of [
        'pictureInPictureEnabled',
        'pictureInPictureElement',
        'exitPictureInPicture',
      ]) {
        delete (document as unknown as Record<string, unknown>)[key];
      }
      delete (HTMLCanvasElement.prototype as unknown as Record<string, unknown>).captureStream;
    },
  };
}

describe('system picture-in-picture', () => {
  let webkit: ReturnType<typeof installWebKit>;
  let screen: ReturnType<typeof createScreenHarness>;
  const button = () => screen.get('screen-system-pip');
  /** 电脑发来一张 JPEG，并在手机上解码完 */
  const jpegArrives = () => {
    screen.frame({
      sessionId: `s${screen.api.start.mock.calls.length}`,
      seq: 1,
      sourceId: 'display:1',
      width: 1600,
      height: 900,
      mimeType: 'image/jpeg',
      data: 'frame',
      ts: 0,
    });
    act(() => {
      screen.get('screen-jpeg-layer').dispatchEvent(new Event('load'));
    });
  };
  const wait = (ms: number) =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });

  beforeEach(() => {
    vi.useFakeTimers();
    toasts.length = 0;
    localStorage.clear();
    skipTouchGuides();
    webkit = installWebKit();
    screen = createScreenHarness();
  });
  afterEach(() => {
    screen.leave();
    webkit.restore();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
    delete (window as { __ensoNative?: unknown }).__ensoNative;
  });

  it('opens on the first press while the desktop is still and no new JPEG arrives', async () => {
    await screen.enter();
    jpegArrives();
    await wait(8_000);

    webkit.press(button());
    await wait(0);

    expect(webkit.window()).toBe('jpeg');
    expect(webkit.windowHasPicture()).toBe(true);
    expect(toasts).toEqual([]);
  });

  it('asks the system inside the click itself, so the tap still counts', async () => {
    await screen.enter();
    jpegArrives();
    await wait(1_000);
    const request = vi.spyOn(HTMLVideoElement.prototype, 'requestPictureInPicture');

    webkit.press(button());

    expect(request).toHaveBeenCalledTimes(1);
    await wait(0);
  });

  it('says the picture is not ready instead of doing nothing, then works once it is', async () => {
    webkit.holdCanvas(true);
    await screen.enter();
    jpegArrives();
    await wait(1_000);
    expect(button().getAttribute('aria-busy')).toBe('true');

    webkit.press(button());
    await wait(0);
    expect(webkit.window()).toBeNull();
    expect(toasts).toHaveLength(1);

    webkit.holdCanvas(false);
    await wait(1_000);
    expect(button().getAttribute('aria-busy')).toBe('false');
    webkit.press(button());
    await wait(0);
    expect(webkit.window()).toBe('jpeg');
  });

  it.each(['NotAllowedError', 'NotSupportedError', 'UnknownError'])(
    'gives a reason when the system refuses with %s',
    async (name) => {
      await screen.enter();
      jpegArrives();
      await wait(1_000);
      webkit.refuse(name);

      webkit.press(button());
      await wait(0);

      expect(webkit.window()).toBeNull();
      expect(toasts).toHaveLength(1);
      expect(toasts[0]?.description).toBeTruthy();
      expect(button().getAttribute('aria-label')).not.toMatch(/exit/i);
    }
  );

  it('keeps one window with a live picture through WebRTC, a new peer and back to JPEG', async () => {
    await screen.enter();
    jpegArrives();
    await wait(1_000);
    webkit.press(button());
    await wait(0);

    for (const label of ['webrtc-1', 'webrtc-2']) {
      screen.event(WEBRTC_OFFER);
      await wait(0);
      await webkit.connectVideo(label);
      expect(webkit.window()).toBe(label);
      expect(webkit.windowHasPicture()).toBe(true);
    }

    webkit.dropVideo();
    await wait(1_000);
    expect(webkit.window()).toBe('jpeg');
    expect(webkit.windowHasPicture()).toBe(true);
  });

  it('opens straight to the video when WebRTC is already connected', async () => {
    await screen.enter();
    screen.event(WEBRTC_OFFER);
    await wait(0);
    await webkit.connectVideo('webrtc-1');
    await wait(1_000);

    webkit.press(button());
    await wait(0);

    expect(webkit.window()).toBe('webrtc-1');
  });

  it('keeps the window when the toolbars are hidden', async () => {
    await screen.enter();
    jpegArrives();
    await wait(1_000);
    webkit.press(button());
    await wait(0);

    await screen.click('screen-toolbars-hide');
    await wait(1_000);

    expect(webkit.window()).toBe('jpeg');
  });

  it('can be opened again after the system window is closed', async () => {
    await screen.enter();
    jpegArrives();
    await wait(1_000);
    webkit.press(button());
    await wait(0);
    const opened = button().getAttribute('aria-label');

    webkit.closeWindow();
    await wait(1_000);
    expect(button().getAttribute('aria-label')).not.toBe(opened);
    expect(button().getAttribute('aria-busy')).toBe('false');

    webkit.press(button());
    await wait(0);
    expect(webkit.window()).toBe('jpeg');
  });

  it('says the session ended in the window instead of leaving the last picture there', async () => {
    await screen.enter();
    screen.event(WEBRTC_OFFER);
    await wait(0);
    await webkit.connectVideo('webrtc-1');
    await wait(1_000);
    webkit.press(button());
    await wait(0);
    webkit.texts.length = 0;

    screen.event({ kind: 'stopped', sessionId: 's1', reason: 'host-disconnected' });
    await wait(1_000);

    expect(webkit.window()).toBe('jpeg');
    expect(webkit.texts.length).toBeGreaterThan(0);
  });

  it('closes the window when leaving remote screen', async () => {
    await screen.enter();
    jpegArrives();
    await wait(1_000);
    webkit.press(button());
    await wait(0);

    screen.leave();
    await wait(0);

    expect(webkit.window()).toBeNull();
  });

  describe('with the chat window set to open when leaving the app', () => {
    let chatAuto: boolean;
    beforeEach(async () => {
      chatAuto = true;
      localStorage.setItem(NATIVE_PIP_AUTO_KEY, 'on');
      (window as { __ensoNative?: unknown }).__ensoNative = {
        setPipAuto: (enabled: boolean) => {
          chatAuto = enabled;
        },
      };
      await screen.enter();
      jpegArrives();
      await wait(1_000);
    });

    it('holds the chat window back only while the screen window is open', async () => {
      expect(chatAuto).toBe(true);
      webkit.press(button());
      await wait(0);
      expect(chatAuto).toBe(false);
      webkit.closeWindow();
      expect(chatAuto).toBe(true);
    });

    it('gives it back when the system refuses or the user leaves', async () => {
      webkit.press(button());
      await wait(0);
      screen.leave();
      expect(chatAuto).toBe(true);

      await screen.enter();
      jpegArrives();
      await wait(1_000);
      webkit.closeWindow();
      webkit.refuse('NotAllowedError');
      webkit.press(button());
      await wait(0);
      expect(chatAuto).toBe(true);
    });
  });

  it('shows no button where the browser has no system picture-in-picture', async () => {
    Object.defineProperty(document, 'pictureInPictureEnabled', {
      configurable: true,
      value: false,
    });
    await screen.enter();
    expect(screen.find('screen-system-pip')).toBeNull();
  });
});
