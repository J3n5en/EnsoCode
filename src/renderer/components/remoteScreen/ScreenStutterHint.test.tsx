// @vitest-environment jsdom

import type { RemoteScreenSignalToHost } from '@shared/computer/remoteScreen';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/i18n', () => ({
  useI18n: () => ({ t: (key: string) => key, locale: 'en' }),
}));
vi.mock('@/components/ui/toast', () => ({ addToast: vi.fn() }));

import { createScreenHarness, openComputer, skipTouchGuides } from './screenLive.testUtils';

class FakePeer {
  static last: FakePeer | null = null;
  static traffic: { bytesReceived?: number; framesDecoded?: number } = {};
  iceConnectionState = 'new';
  connectionState = 'new';
  ontrack: ((ev: unknown) => void) | null = null;
  constructor() {
    FakePeer.last = this;
  }
  setRemoteDescription = async () => {};
  createAnswer = async () => ({ type: 'answer', sdp: 'answer' });
  setLocalDescription = async () => {};
  addIceCandidate = async () => {};
  getStats = async () =>
    new Map([['v', { id: 'v', type: 'inbound-rtp', kind: 'video', ...FakePeer.traffic }]]);
  close() {}
}

type FrameCallback = (now: number, frame: Partial<VideoFrameCallbackMetadata>) => void;

describe('stutter hint', () => {
  let phone: ReturnType<typeof createScreenHarness>;
  let hidden = false;
  let callbacks = new Map<number, FrameCallback>();
  let nextHandle = 1;
  /** 电脑那边和手机这边各走到哪一刻；一直往前，不随换流归零 */
  let clock = 0;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('RTCPeerConnection', FakePeer);
    vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden);
    HTMLMediaElement.prototype.play = async () => {};
    callbacks = new Map();
    Object.assign(HTMLVideoElement.prototype, {
      requestVideoFrameCallback: (cb: FrameCallback) => {
        callbacks.set(nextHandle, cb);
        nextHandle += 1;
        return nextHandle - 1;
      },
      cancelVideoFrameCallback: (handle: number) => callbacks.delete(handle),
    });
    hidden = false;
    clock = 0;
    FakePeer.traffic = {};
    localStorage.clear();
    skipTouchGuides();
    openComputer('mac-a');
    phone = createScreenHarness();
    phone.link({ transport: 'direct' });
  });
  afterEach(() => {
    phone.leave();
    openComputer(null);
    Reflect.deleteProperty(HTMLVideoElement.prototype, 'requestVideoFrameCallback');
    Reflect.deleteProperty(HTMLVideoElement.prototype, 'cancelVideoFrameCallback');
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const playVideo = async (sessionId = 's1') => {
    phone.event({ kind: 'webrtc-offer', sessionId, sdp: 'offer' });
    await phone.settle();
    act(() => {
      FakePeer.last?.ontrack?.({ streams: [{}], track: {} });
      phone.get('screen-video-layer').dispatchEvent(new Event('playing'));
    });
    await phone.settle();
  };
  const showFrame = (frame: Partial<VideoFrameCallbackMetadata>) => {
    const waiting = [...callbacks.values()];
    callbacks.clear();
    for (const cb of waiting) cb(0, frame);
  };
  /** 放这么久视频；pauses 为真时网络每半秒停 90 毫秒，bytes 是一帧多大 */
  const watch = async (seconds: number, pauses: boolean, bytes = 4_000) => {
    for (const end = clock + seconds * 1_000; clock < end; clock += 33) {
      const late = pauses && clock % 524 < 33 ? 90 : 0;
      showFrame({ rtpTimestamp: clock * 90, receiveTime: clock + late });
      FakePeer.traffic = {
        bytesReceived: (FakePeer.traffic.bytesReceived ?? 0) + bytes,
        framesDecoded: (FakePeer.traffic.framesDecoded ?? 0) + 1,
      };
      await act(async () => {
        await vi.advanceTimersByTimeAsync(33);
      });
    }
  };
  const pass = async (ms: number) => {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
    await phone.settle();
  };
  const hint = () => phone.find('screen-stutter-hint');
  /** 提示几秒就自己消失，只在最后看一眼会漏掉 */
  const noHintFor = async (seconds: number, pauses: boolean, bytes?: number) => {
    for (let left = seconds; left > 0; left -= 1) {
      await watch(Math.min(1, left), pauses, bytes);
      expect(hint()).toBeNull();
    }
  };
  /** 一直卡到提示出来；它几秒后会自己消失，不能多等 */
  const stutterUntilHint = async () => {
    for (let i = 0; i < 40 && !hint(); i += 1) await watch(0.5, true);
    expect(hint()).not.toBeNull();
  };
  const start = async (sessionId = 's1') => {
    await phone.enter();
    await playVideo(sessionId);
  };
  const show = async (visible: boolean) => {
    hidden = !visible;
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await phone.settle();
  };
  const lastAsked = () =>
    phone.api.signal.mock.calls
      .map(([signal]) => signal as RemoteScreenSignalToHost)
      .filter((s) => s.kind === 'request-offer')
      .at(-1);

  it('offers to turn low latency off, does it in one tap and remembers it', async () => {
    await start();
    await noHintFor(30, false);
    await watch(10, true);
    expect(hint()?.textContent).toContain('Unsteady network, choppy video');

    const button = phone.get('screen-stutter-turn-off');
    const press = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
    act(() => {
      button.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
      button.dispatchEvent(press);
    });
    // The keyboard keeps its focus and the computer sees no touch
    expect(press.defaultPrevented).toBe(true);
    await phone.click('screen-stutter-turn-off');
    expect(hint()).toBeNull();
    expect(phone.inputs).toEqual([]);
    expect(lastAsked()).not.toHaveProperty('lowLatency');
    expect(phone.api.start).toHaveBeenCalledTimes(1);
    await phone.click('screen-quality-toggle');
    expect(phone.get('screen-low-latency').getAttribute('aria-checked')).toBe('false');

    await start();
    expect(lastAsked()).not.toHaveProperty('lowLatency');
  });

  it('does not look at a single frame while low latency is off', async () => {
    localStorage.setItem('enso-remote-screen-low-latency:mac-a', 'false');
    await start();
    expect(callbacks.size).toBe(0);
    await noHintFor(60, true);
  });

  it('goes away by itself, then leaves the user alone for five minutes', async () => {
    await start();
    await stutterUntilHint();
    await pass(7_000);
    expect(hint()).not.toBeNull();
    await pass(1_500);
    expect(hint()).toBeNull();
    expect(callbacks.size).toBe(0);
    await pass(4 * 60_000);
    await noHintFor(30, true);
    await pass(60_000);
    await stutterUntilHint();
  });

  it('stays away for the rest of this visit once closed', async () => {
    await start();
    await stutterUntilHint();
    await phone.click('screen-stutter-dismiss');
    expect(hint()).toBeNull();
    expect(callbacks.size).toBe(0);
    await pass(20 * 60_000);
    await noHintFor(30, true);
    // Closing the hint is not a choice about low latency
    expect(localStorage.getItem('enso-remote-screen-low-latency:mac-a')).toBeNull();
    await start('s2');
    await stutterUntilHint();
  });

  /** 每种都是：快要提示了，中间插一件事，之后不能接着原来的次数算 */
  it.each<[string, () => Promise<void>]>([
    [
      'a new frame rate',
      async () => {
        await phone.click('screen-quality-toggle');
        await phone.clickText('screen-quality-picker', '60');
        await phone.click('screen-quality-toggle');
      },
    ],
    [
      'the low latency switch',
      async () => {
        await phone.click('screen-quality-toggle');
        await phone.click('screen-low-latency');
        await playVideo();
        await phone.click('screen-low-latency');
        await playVideo();
        await phone.click('screen-quality-toggle');
      },
    ],
    [
      'the background',
      async () => {
        await show(false);
        expect(callbacks.size).toBe(0);
        clock += 5_000;
        await show(true);
      },
    ],
    [
      'a lost link',
      async () => {
        phone.link({ state: 'offline' });
        expect(callbacks.size).toBe(0);
        clock += 2_000;
        phone.link({ state: 'online' });
        await phone.settle();
      },
    ],
    [
      'pictures and a rebuilt video',
      async () => {
        phone.event({ kind: 'webrtc-downgrade', sessionId: 's1', reason: 'ice-failed' });
        await phone.settle();
        expect(callbacks.size).toBe(0);
        clock += 2_000;
        await playVideo();
      },
    ],
    [
      'a locked computer',
      async () => {
        phone.event({ kind: 'screen-lock', sessionId: 's1', locked: true });
        await phone.settle();
        expect(callbacks.size).toBe(0);
        clock += 60_000;
        phone.event({ kind: 'screen-lock', sessionId: 's1', locked: false });
        await phone.settle();
        // Unlocking brings a new video
        await playVideo();
      },
    ],
  ])('starts counting afresh after %s', async (_what, happen) => {
    await start();
    await watch(5, false);
    await noHintFor(2.5, true);
    await happen();
    await noHintFor(4.9, true);
    await stutterUntilHint();
  });

  it('takes the hint down when the computer locks or the video falls back to pictures', async () => {
    await start();
    await stutterUntilHint();
    phone.event({ kind: 'screen-lock', sessionId: 's1', locked: true });
    await phone.settle();
    expect(hint()).toBeNull();
    phone.event({ kind: 'screen-lock', sessionId: 's1', locked: false });
    await phone.settle();
    expect(hint()).toBeNull();
  });

  it('stays clear of the window buttons Windows draws over the top right corner', async () => {
    Object.assign(window.electronAPI.remote ?? {}, { nativePlatform: 'win32' });
    await start();
    await stutterUntilHint();
    expect(Number.parseFloat(hint()?.style.top ?? '')).toBeGreaterThanOrEqual(44);
  });

  it('says nothing while whole screens are scrolling by', async () => {
    await start();
    await noHintFor(40, true, 40_000);
    await stutterUntilHint();
  });

  it('waits until an open panel is closed', async () => {
    await start();
    await phone.click('screen-quality-toggle');
    await noHintFor(20, true);
    await phone.click('screen-quality-toggle');
    await watch(2, true);
    expect(hint()).not.toBeNull();
  });

  it('stays quiet in browsers that cannot tell', async () => {
    await start();
    act(() => {
      for (let i = 0; i < 600; i += 1) showFrame({});
    });
    expect(hint()).toBeNull();
    phone.leave();
    Reflect.deleteProperty(HTMLVideoElement.prototype, 'requestVideoFrameCallback');
    await start('s2');
    expect(phone.get('remote-screen-live').dataset.mode).toBe('webrtc');
    expect(hint()).toBeNull();
  });
});
