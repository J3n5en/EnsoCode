// @vitest-environment jsdom

import type {
  RemoteScreenSignalToHost,
  RemoteScreenStartResult,
  RemoteScreenStopReason,
} from '@shared/computer/remoteScreen';
import { SCREEN_STUN_SERVERS } from '@shared/pair/stunServers';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/i18n', () => ({
  useI18n: () => ({ t: (key: string) => key, locale: 'en' }),
}));
vi.mock('@/components/ui/toast', () => ({ addToast: vi.fn() }));

import { createScreenHarness, openComputer, skipTouchGuides } from './screenLive.testUtils';

class FakePeer {
  static all: FakePeer[] = [];
  iceConnectionState = 'new';
  connectionState = 'new';
  remoteDescription: unknown = null;
  closed = false;
  ontrack: ((ev: unknown) => void) | null = null;
  oniceconnectionstatechange: (() => void) | null = null;
  constructor(readonly config: RTCConfiguration) {
    FakePeer.all.push(this);
  }
  setRemoteDescription = async (desc: unknown) => {
    this.remoteDescription = desc;
  };
  createAnswer = async () => ({ type: 'answer', sdp: 'answer' });
  setLocalDescription = async () => {};
  addIceCandidate = async () => {};
  getStats = async () => new Map();
  close() {
    this.closed = true;
  }
  fail() {
    this.iceConnectionState = 'failed';
    this.oniceconnectionstatechange?.();
  }
}

describe('remote screen recovery', () => {
  let phone: ReturnType<typeof createScreenHarness>;
  let hidden = false;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('RTCPeerConnection', FakePeer);
    vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden);
    HTMLMediaElement.prototype.play = async () => {};
    hidden = false;
    FakePeer.all = [];
    localStorage.clear();
    skipTouchGuides();
    openComputer('mac-a');
    phone = createScreenHarness();
  });
  afterEach(() => {
    phone.leave();
    openComputer(null);
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const view = () => phone.get('remote-screen-live');
  const mode = () => view().dataset.mode;
  const video = () => phone.get('screen-video-layer') as HTMLVideoElement;
  const sent = (kind: RemoteScreenSignalToHost['kind']) =>
    phone.api.signal.mock.calls.map(([signal]) => signal).filter((s) => s.kind === kind);
  /** 一秒一步：act 结束才会渲染，一次走完就看不到中途新排的定时器 */
  const wait = async (ms: number, step = 1_000) => {
    for (let left = ms; left > 0; left -= step) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(Math.min(step, left));
      });
    }
    await phone.settle();
    await phone.settle();
  };
  const show = async (visible: boolean) => {
    hidden = !visible;
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await phone.settle();
  };
  const picture = (sessionId: string, seq: number) => {
    phone.frame({
      sessionId,
      seq,
      sourceId: 'display:1',
      mimeType: 'image/jpeg',
      data: `AAA${seq}`,
      width: 1280,
      height: 720,
      ts: 0,
    });
    act(() => {
      phone.find('screen-jpeg-layer')?.dispatchEvent(new Event('load'));
    });
  };
  const offer = async (sessionId = 's1') => {
    phone.event({ kind: 'webrtc-offer', sessionId, sdp: 'offer' });
    await phone.settle();
    const peer = FakePeer.all.at(-1);
    if (!peer) throw new Error('No peer was created');
    return peer;
  };
  const playVideo = async (sessionId = 's1') => {
    const peer = await offer(sessionId);
    act(() => {
      peer.ontrack?.({ streams: [{}], track: {} });
      video().dispatchEvent(new Event('playing'));
    });
    await phone.settle();
    return peer;
  };
  const stopped = async (reason: RemoteScreenStopReason, sessionId = 's1') => {
    phone.event({ kind: 'stopped', sessionId, reason });
    await phone.settle();
  };
  const tap = async () => {
    const surface = phone.get('screen-surface');
    vi.spyOn(phone.get('screen-stage'), 'getBoundingClientRect').mockReturnValue(
      new DOMRect(0, 0, 1600, 900)
    );
    for (const type of ['pointerdown', 'pointerup']) {
      act(() => {
        const ev = new MouseEvent(type, { bubbles: true, clientX: 800, clientY: 450 });
        surface.dispatchEvent(Object.assign(ev, { pointerId: 1, pointerType: 'touch' }));
      });
    }
    await wait(400);
  };

  it('uses the shared STUN list on the phone and asks the computer to use it too', async () => {
    await phone.enter();
    expect(sent('request-offer')).toEqual([
      {
        kind: 'request-offer',
        sessionId: 's1',
        iceServers: SCREEN_STUN_SERVERS,
        lowLatency: true,
      },
    ]);
    expect((await offer()).config.iceServers).toEqual(SCREEN_STUN_SERVERS);
  });

  describe('going back from pictures to video', () => {
    /** 视频断了、电脑已经知道，此刻停在图片上 */
    async function droppedToPictures() {
      await phone.enter();
      const peer = await playVideo();
      expect(mode()).toBe('webrtc');
      act(() => peer.fail());
      phone.event({ kind: 'webrtc-downgrade', sessionId: 's1', reason: 'ice-failed' });
      await phone.settle();
      expect(mode()).toBe('jpeg');
      phone.api.signal.mockClear();
    }

    it('tries again by itself, and only switches once the first video frame is there', async () => {
      await droppedToPictures();
      await wait(3_000);
      expect(sent('request-offer')).toHaveLength(1);

      const peer = await offer();
      picture('s1', 7);
      expect(mode()).toBe('jpeg');
      expect(phone.api.ack).toHaveBeenLastCalledWith('s1', 7);
      act(() => peer.ontrack?.({ streams: [{}], track: {} }));
      expect(mode()).toBe('jpeg');
      expect(sent('video-playing')).toHaveLength(0);
      await tap();
      expect(phone.inputs.map((c) => c.kind)).toEqual(['tap']);

      act(() => video().dispatchEvent(new Event('loadeddata')));
      act(() => video().dispatchEvent(new Event('playing')));
      expect(mode()).toBe('webrtc');
      expect(sent('video-playing')).toEqual([{ kind: 'video-playing', sessionId: 's1' }]);
      expect(sent('downgrade')).toHaveLength(0);
      expect(phone.api.start).toHaveBeenCalledTimes(1);
    });

    it('tells the computer what it saw when video never showed up', async () => {
      const reasons = () =>
        sent('downgrade').map((s) => (s.kind === 'downgrade' ? s.reason : undefined));
      await phone.enter();
      await wait(9_000);
      expect(reasons()).toEqual(['connect-timeout no-offer']);

      phone.api.signal.mockClear();
      await wait(3_000);
      const peer = await offer();
      HTMLMediaElement.prototype.play = async () => {
        throw new DOMException('', 'NotAllowedError');
      };
      peer.iceConnectionState = 'connected';
      act(() => peer.ontrack?.({ streams: [{}], track: {} }));
      await wait(9_000);
      expect(reasons()).toEqual(['connect-timeout ice-connected play-blocked']);
    });

    it('tells the computer when this phone has no WebRTC at all', async () => {
      vi.stubGlobal('RTCPeerConnection', undefined);
      await phone.enter();
      expect(sent('request-offer')).toHaveLength(0);
      expect(sent('downgrade')).toEqual([
        { kind: 'downgrade', sessionId: 's1', reason: 'no-webrtc' },
      ]);
    });

    it('keeps the pictures and slows down while video cannot get through', async () => {
      await droppedToPictures();
      const requests: number[] = [];
      phone.api.signal.mockImplementation(async (signal) => {
        if (signal.kind === 'request-offer') requests.push(Date.now());
        return { ok: true };
      });
      await wait(1_800_000, 20_000);
      expect(mode()).toBe('jpeg');
      expect(requests.length).toBeGreaterThanOrEqual(4);
      expect(requests.length).toBeLessThanOrEqual(6);
      const gaps = requests.slice(1).map((at, i) => at - requests[i]);
      expect(gaps).toEqual([...gaps].sort((a, b) => a - b));
      expect(phone.api.start).toHaveBeenCalledTimes(1);
    });

    const gaveUp = async () => {
      await droppedToPictures();
      await wait(1_000_000, 50_000);
      phone.api.signal.mockClear();
    };

    it.each<[string, () => void | Promise<void>]>([
      ['the network comes back', () => act(() => void window.dispatchEvent(new Event('online')))],
      ['the phone link goes direct', () => phone.link({ transport: 'direct' })],
      [
        'the phone link is back',
        () => {
          phone.link({ state: 'offline' });
          phone.link({ state: 'online' });
        },
      ],
      [
        'the app is opened again',
        async () => {
          await show(false);
          await show(true);
        },
      ],
      [
        'the user refreshes a stuck picture',
        async () => {
          for (let seq = 1; seq <= 5; seq++) {
            phone.event({
              kind: 'pulse',
              sessionId: 's1',
              mode: 'jpeg',
              jpegSeq: seq,
              videoFrames: 0,
              ts: 0,
            });
            await wait(1_500);
          }
          expect(sent('request-offer')).toHaveLength(0);
          await phone.click('screen-freeze-refresh');
        },
      ],
    ])('tries at once when %s', async (_name, happen) => {
      await gaveUp();
      await happen();
      await phone.settle();
      expect(sent('request-offer')).toHaveLength(1);
    });

    it('does not try in the background or without a link to the computer', async () => {
      await droppedToPictures();
      await show(false);
      await wait(60_000);
      expect(sent('request-offer')).toHaveLength(0);
      phone.link({ state: 'offline' });
      await show(true);
      await wait(60_000);
      expect(sent('request-offer')).toHaveLength(0);
      phone.link({ state: 'online' });
      await phone.settle();
      expect(sent('request-offer')).toHaveLength(1);
    });

    it('starts afresh when the network changes in the middle of an attempt', async () => {
      await droppedToPictures();
      await wait(3_000);
      const stuck = await offer();
      act(() => void window.dispatchEvent(new Event('online')));
      await wait(4_000);
      expect(stuck.closed).toBe(true);
      expect(sent('request-offer')).toHaveLength(2);
      phone.event({ kind: 'webrtc-downgrade', sessionId: 's1', reason: 'network-changed' });
      await playVideo();
      expect(mode()).toBe('webrtc');
      expect(sent('request-offer')).toHaveLength(2);
    });

    it('slows down too when the video keeps coming up and then freezes', async () => {
      await phone.enter();
      let hostFrames = 0;
      for (let s = 0; s < 240; s++) {
        if (sent('request-offer').length > FakePeer.all.length) {
          const peer = await playVideo();
          peer.getStats = async () =>
            new Map([['in', { id: 'in', type: 'inbound-rtp', kind: 'video', framesDecoded: 1 }]]);
        }
        hostFrames += 30;
        phone.event({
          kind: 'pulse',
          sessionId: 's1',
          mode: mode() === 'webrtc' ? 'webrtc' : 'jpeg',
          jpegSeq: 0,
          videoFrames: hostFrames,
          ts: 0,
        });
        await wait(1_000);
      }
      expect(sent('request-offer').length).toBeGreaterThan(2);
      expect(sent('request-offer').length).toBeLessThanOrEqual(7);
    });

    it('ignores what a closed connection still has to say', async () => {
      await droppedToPictures();
      act(() => video().dispatchEvent(new Event('playing')));
      expect(mode()).toBe('jpeg');

      await wait(3_000);
      // The computer answers our earlier downgrade after we already asked again
      phone.event({ kind: 'webrtc-downgrade', sessionId: 's1', reason: 'ice-failed' });
      const old = FakePeer.all[0];
      const peer = await playVideo();
      act(() => old.fail());
      expect(peer.closed).toBe(false);
      expect(mode()).toBe('webrtc');
      expect(sent('request-offer')).toHaveLength(1);
    });
  });

  describe('coming back to the app', () => {
    const leaveFor = async (ms: number) => {
      await show(false);
      phone.link({ state: 'offline' });
      await wait(ms);
    };
    const comeBack = async () => {
      await show(true);
      phone.link({ state: 'online' });
    };

    it('opens the same source with the same options, without a tap', async () => {
      await phone.enter();
      await phone.click('screen-quality-toggle');
      await phone.clickText('screen-quality-picker', '60');
      await phone.click('screen-quality-toggle');
      await phone.click('screen-source-orb');
      await phone.click('app-library-window-window:42');
      await leaveFor(30_000);
      await comeBack();
      await stopped('client-stopped');
      await wait(0);
      expect(phone.api.start).toHaveBeenCalledTimes(2);
      expect(phone.lastStart()).toMatchObject({ sourceId: 'window:42', fps: 60 });
      expect(view().textContent).not.toContain('Reconnect');
      picture('s2', 1);
      expect(phone.api.ack).toHaveBeenLastCalledWith('s2', 1);
    });

    it('waits until the app is in front and linked', async () => {
      await phone.enter();
      await show(false);
      await stopped('client-stopped');
      await wait(60_000);
      expect(phone.api.start).toHaveBeenCalledTimes(1);
      phone.link({ state: 'offline' });
      await show(true);
      await wait(60_000);
      expect(phone.api.start).toHaveBeenCalledTimes(1);
      phone.link({ state: 'online' });
      await wait(0);
      expect(phone.api.start).toHaveBeenCalledTimes(2);
    });

    it.each<RemoteScreenStopReason>(['host-disconnected', 'disabled', 'replaced'])(
      'stays stopped after %s',
      async (reason) => {
        await phone.enter();
        await stopped(reason);
        await show(false);
        await show(true);
        phone.link({ state: 'offline' });
        phone.link({ state: 'online' });
        await wait(60_000);
        expect(phone.api.start).toHaveBeenCalledTimes(1);
        expect(view().textContent).toMatch(/Reconnect|Retry/);
      }
    );

    it('stays closed after the user disconnects, even while it was reconnecting', async () => {
      await phone.enter();
      await show(false);
      await stopped('client-stopped');
      let open: (res: RemoteScreenStartResult) => void = () => {};
      phone.api.start.mockImplementationOnce(() => new Promise((resolve) => (open = resolve)));
      await show(true);
      await wait(0);
      expect(phone.api.start).toHaveBeenCalledTimes(2);
      await phone.click('screen-disconnect');
      open({ ok: true, sessionId: 'late', sourceId: 'display:1', width: 1600, height: 900 });
      await wait(60_000);
      expect(phone.api.stop).toHaveBeenLastCalledWith('late');
      expect(phone.api.start).toHaveBeenCalledTimes(2);
      expect(sent('request-offer')).toHaveLength(1);
    });

    it('gives up for good once the pairing is gone', async () => {
      await phone.enter();
      await show(false);
      await stopped('client-stopped');
      phone.link({ state: 'unauthorized' });
      await show(true);
      await wait(60_000);
      expect(phone.api.start).toHaveBeenCalledTimes(1);
      expect(view().textContent).toContain('Reconnect');
    });

    it('tries a few times, then shows the reason and the button', async () => {
      await phone.enter();
      phone.api.start.mockResolvedValue({
        ok: false,
        code: 'busy',
        error: 'Desktop mouse is busy.',
      });
      await stopped('client-stopped');
      await wait(0);
      expect(view().textContent).not.toContain('Reconnect');
      await wait(300_000);
      expect(phone.api.start).toHaveBeenCalledTimes(5);
      expect(view().textContent).toContain('Another task is using the mouse');
      phone.api.start.mockClear();
      await phone.clickText('remote-screen-live', 'Reconnect');
      expect(phone.api.start).toHaveBeenCalledTimes(1);
    });

    it('does not retry when the computer says no', async () => {
      await phone.enter();
      phone.sources.enabled = false;
      await stopped('client-stopped');
      await wait(60_000);
      expect(phone.api.start).toHaveBeenCalledTimes(1);
      expect(view().textContent).toContain('Remote screen control is off');
    });

    it('opens one session when the app is switched back and forth quickly', async () => {
      await phone.enter();
      const opens: Array<(res: RemoteScreenStartResult) => void> = [];
      phone.api.start.mockImplementation(() => new Promise((resolve) => opens.push(resolve)));
      await stopped('client-stopped');
      for (let n = 0; n < 5; n++) {
        await show(false);
        phone.link({ state: 'offline' });
        await show(true);
        phone.link({ state: 'online' });
        await wait(50);
      }
      expect(opens).toHaveLength(1);
      opens[0]({ ok: true, sessionId: 's2', sourceId: 'display:1', width: 1600, height: 900 });
      await wait(10_000);
      expect(opens).toHaveLength(1);
      await tap();
      expect(phone.api.input.mock.calls.map(([sid]) => sid)).toEqual(['s2']);
    });

    it('starts over when the opening session was dropped because the user left', async () => {
      let open: (res: RemoteScreenStartResult) => void = () => {};
      phone.api.start.mockImplementationOnce(() => new Promise((resolve) => (open = resolve)));
      await phone.enter();
      await leaveFor(10_000);
      await comeBack();
      open({ ok: false, code: 'error', error: 'Remote screen viewer disconnected.' });
      await wait(0);
      expect(phone.api.start).toHaveBeenCalledTimes(2);
      expect(view().textContent).not.toContain('Reconnect');
    });

    it('notices a stop that arrives together with the answer to its own start', async () => {
      let open: (res: RemoteScreenStartResult) => void = () => {};
      phone.api.start.mockImplementationOnce(() => new Promise((resolve) => (open = resolve)));
      await phone.enter();
      open({ ok: true, sessionId: 'gone', sourceId: 'display:1', width: 1600, height: 900 });
      phone.event({ kind: 'stopped', sessionId: 'gone', reason: 'client-stopped' });
      await wait(0);
      expect(phone.api.start).toHaveBeenCalledTimes(2);
      await tap();
      expect(phone.api.input.mock.calls.map(([sid]) => sid)).not.toContain('gone');
    });

    it('still learns that the screen is locked when that arrives before the start answer', async () => {
      let open: (res: RemoteScreenStartResult) => void = () => {};
      phone.api.start.mockImplementationOnce(() => new Promise((resolve) => (open = resolve)));
      await phone.enter();
      phone.event({ kind: 'screen-lock', sessionId: 'mine', locked: true });
      open({ ok: true, sessionId: 'mine', sourceId: 'display:1', width: 1600, height: 900 });
      await phone.settle();
      expect(phone.find('screen-locked-hint')).not.toBeNull();
    });

    it('stops for good when the desktop disconnects it while it is still opening', async () => {
      await phone.enter();
      let open: (res: RemoteScreenStartResult) => void = () => {};
      phone.api.start.mockImplementationOnce(() => new Promise((resolve) => (open = resolve)));
      await stopped('client-stopped');
      await wait(0);
      phone.event({ kind: 'stopped', sessionId: 's2', reason: 'host-disconnected' });
      open({ ok: false, code: 'error', error: 'Remote screen session was cancelled.' });
      await wait(60_000);
      expect(phone.api.start).toHaveBeenCalledTimes(2);
      expect(view().textContent).toContain('Disconnected by the remote computer.');
      expect(view().textContent).toContain('Reconnect');
    });

    it('keeps the session during a link outage, so a disconnect made meanwhile still counts', async () => {
      await phone.enter();
      phone.event({
        kind: 'pulse',
        sessionId: 's1',
        mode: 'jpeg',
        jpegSeq: 0,
        videoFrames: 0,
        ts: 0,
      });
      phone.link({ state: 'offline' });
      await wait(30_000);
      expect(phone.find('screen-freeze-banner')).not.toBeNull();
      phone.link({ state: 'online' });
      await stopped('host-disconnected');
      await wait(60_000);
      expect(phone.api.start).toHaveBeenCalledTimes(1);
      expect(view().textContent).toContain('Disconnected by the remote computer.');
    });

    it('drops late events, pictures and offers of the old session', async () => {
      await phone.enter();
      picture('s1', 500);
      await stopped('client-stopped');
      await wait(0);
      picture('s2', 1);
      expect(phone.api.ack).toHaveBeenLastCalledWith('s2', 1);
      picture('s1', 501);
      expect(phone.get('screen-jpeg-layer').getAttribute('src')).toContain('AAA1');
      phone.event({ kind: 'webrtc-offer', sessionId: 's1', sdp: 'offer' });
      await stopped('host-disconnected', 's1');
      expect(FakePeer.all).toHaveLength(0);
      expect(view().textContent).not.toContain('Reconnect');
      expect(phone.api.start).toHaveBeenCalledTimes(2);
    });

    const finger = (type: 'down' | 'move' | 'up', x: number, id = 1) =>
      act(() => {
        const ev = new MouseEvent(`pointer${type}`, { bubbles: true, clientX: x, clientY: 450 });
        phone
          .get('screen-surface')
          .dispatchEvent(Object.assign(ev, { pointerId: id, pointerType: 'touch' }));
      });
    const useTrackpad = async () => {
      vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(
        new DOMRect(0, 0, 1600, 900)
      );
      await phone.enter();
      await phone.touchMode('trackpad');
    };

    it.each(['the app goes to the background', 'the session ends'])(
      'never sends the last bit of a trackpad move once %s',
      async (left) => {
        await useTrackpad();
        finger('down', 400);
        finger('move', 440);
        finger('move', 480);
        const before = phone.api.input.mock.calls.length;
        expect(before).toBe(1);
        if (left === 'the session ends') await stopped('client-stopped');
        else await show(false);
        await wait(1_000);
        await show(true);
        await wait(3_000);
        finger('move', 700);
        finger('up', 700);
        await wait(1_000);
        expect(phone.api.input.mock.calls.length).toBe(before);
      }
    );

    it('puts the trackpad cursor back when the app is left while waiting for a second finger', async () => {
      await useTrackpad();
      finger('down', 700, 1);
      finger('down', 900, 2);
      finger('move', 500, 1);
      finger('move', 1100, 2);
      finger('up', 500, 1);
      finger('up', 1100, 2);
      await wait(500);
      const cursorX = () => phone.get('screen-virtual-cursor').style.left;
      const before = cursorX();
      finger('down', 400);
      finger('move', 480);
      expect(cursorX()).not.toBe(before);
      await show(false);
      expect(cursorX()).toBe(before);
      await wait(1_000);
      expect(phone.api.input).not.toHaveBeenCalled();
    });

    it('sends nothing while reconnecting, and never replays what was pressed before', async () => {
      await phone.enter();
      let open: (res: RemoteScreenStartResult) => void = () => {};
      phone.api.start.mockImplementationOnce(() => new Promise((resolve) => (open = resolve)));
      // A finger is still down when the app goes away
      act(() => {
        const ev = new MouseEvent('pointerdown', { bubbles: true, clientX: 5, clientY: 5 });
        phone
          .get('screen-surface')
          .dispatchEvent(Object.assign(ev, { pointerId: 1, pointerType: 'touch' }));
      });
      await show(false);
      await stopped('client-stopped');
      await show(true);
      await tap();
      open({ ok: true, sessionId: 's2', sourceId: 'display:1', width: 1600, height: 900 });
      await wait(5_000);
      expect(phone.inputs).toEqual([]);
      await tap();
      expect(phone.inputs.map((c) => c.kind)).toEqual(['tap']);
    });

    it('rebuilds a disconnected WebRTC peer immediately upon returning from iOS background', async () => {
      await phone.enter();
      const peer = await playVideo();
      expect(mode()).toBe('webrtc');

      // iOS 切后台期间底层 ICE 断链
      await show(false);
      peer.iceConnectionState = 'disconnected';
      const offersBefore = sent('request-offer').length;

      // 切回前台时应立刻重建视频流，而不是等冻结看门狗超时
      await show(true);
      expect(sent('request-offer').length).toBeGreaterThan(offersBefore);
    });

    it('rebuilds a WebRTC peer on iOS foreground return when the video track ended even if ICE still reports connected', async () => {
      await phone.enter();
      await playVideo();
      expect(mode()).toBe('webrtc');

      const video = phone.get('screen-video-layer') as HTMLVideoElement;
      Object.defineProperty(video, 'srcObject', {
        configurable: true,
        value: {
          getVideoTracks: () => [{ kind: 'video', readyState: 'ended' }],
        },
      });

      await show(false);
      const offersBefore = sent('request-offer').length;
      await show(true);
      expect(sent('request-offer').length).toBeGreaterThan(offersBefore);
    });

    it('kicks video.play() on enso:foreground even when video.paused is false', async () => {
      await phone.enter();
      await playVideo();
      expect(mode()).toBe('webrtc');

      const video = phone.get('screen-video-layer') as HTMLVideoElement;
      Object.defineProperty(video, 'paused', { configurable: true, value: false });
      const playSpy = vi.spyOn(video, 'play').mockResolvedValue(undefined);

      await act(async () => {
        window.dispatchEvent(new Event('enso:foreground'));
        await Promise.resolve();
      });
      expect(playSpy).toHaveBeenCalledTimes(1);
    });

    it('resets mode back to jpeg on native-downgrade instead of leaving a dead canvas', async () => {
      await phone.enter();
      await act(async () => {
        phone.event({
          kind: 'started',
          sessionId: 's1',
          sourceId: 'display:1',
          width: 1600,
          height: 900,
          mode: 'native' as unknown as 'webrtc',
        });
        await Promise.resolve();
      });
      expect(mode()).toBe('native');

      const offersBefore = sent('request-offer').length;
      await act(async () => {
        phone.event({ kind: 'native-downgrade', sessionId: 's1', reason: 'native-dc-closed' });
        await Promise.resolve();
      });

      expect(mode()).toBe('jpeg');
      expect(sent('request-offer').length).toBeGreaterThan(offersBefore);
    });

    it('deduplicates back-to-back visibilitychange and enso:foreground so a fresh rebuild is not aborted', async () => {
      await phone.enter();
      const peer = await playVideo();
      expect(mode()).toBe('webrtc');

      await show(false);
      peer.iceConnectionState = 'disconnected';
      phone.api.signal.mockClear();

      // iOS 回前台时 visibilitychange 与转发的 enso:foreground 紧挨着到达
      await show(true);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(20);
        window.dispatchEvent(new Event('enso:foreground'));
        await Promise.resolve();
      });

      expect(sent('request-offer')).toHaveLength(1);
      expect(sent('downgrade').map((s) => (s.kind === 'downgrade' ? s.reason : undefined))).toEqual(
        ['resume-stale-webrtc-disconnected']
      );
    });

    it('still resumes on fast enso:background -> enso:foreground cycles', async () => {
      await phone.enter();
      await playVideo();
      expect(mode()).toBe('webrtc');

      const videoEl = phone.get('screen-video-layer') as HTMLVideoElement;
      Object.defineProperty(videoEl, 'paused', { configurable: true, value: false });
      const playSpy = vi.spyOn(videoEl, 'play').mockResolvedValue(undefined);

      await act(async () => {
        window.dispatchEvent(new Event('enso:foreground'));
        await Promise.resolve();
      });
      expect(playSpy).toHaveBeenCalledTimes(1);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(20);
        window.dispatchEvent(new Event('enso:background'));
        window.dispatchEvent(new Event('enso:foreground'));
        await Promise.resolve();
      });
      expect(playSpy).toHaveBeenCalledTimes(2);
    });

    it('ignores a delayed native-downgrade after legacy WebRTC is already active', async () => {
      await phone.enter();
      const peer = await playVideo();
      expect(mode()).toBe('webrtc');
      phone.api.signal.mockClear();

      await act(async () => {
        phone.event({ kind: 'native-downgrade', sessionId: 's1', reason: 'native-dc-closed' });
        await Promise.resolve();
      });

      expect(mode()).toBe('webrtc');
      expect(peer.closed).toBe(false);
      expect(sent('request-offer')).toHaveLength(0);
    });

    it('arms connect timer and keeps retry alive when legacy offer after native-downgrade is dropped in background', async () => {
      await phone.enter();
      picture('s1', 1);
      // 模拟 Native 曾经成功出帧（videoRetry 进入 playing）
      await playVideo();
      await act(async () => {
        phone.event({
          kind: 'started',
          sessionId: 's1',
          sourceId: 'display:1',
          width: 1600,
          height: 900,
          mode: 'native' as unknown as 'webrtc',
        });
        await Promise.resolve();
      });
      expect(mode()).toBe('native');

      // 后台收到 native-downgrade，且后续 legacy request-offer 没收到 webrtc-offer
      await show(false);
      phone.api.signal.mockClear();
      await act(async () => {
        phone.event({ kind: 'native-downgrade', sessionId: 's1', reason: 'native-dc-closed' });
        await Promise.resolve();
      });
      expect(mode()).toBe('jpeg');
      expect(phone.get('screen-native-canvas').className).toContain('hidden');
      expect(phone.get('screen-jpeg-layer').className).not.toContain('opacity-0');

      // 回到前台后必须能重新拉起 WebRTC，而不是因 videoRetry 卡在 playing 永久停在 JPEG
      phone.api.signal.mockClear();
      await show(true);
      expect(sent('request-offer')).toHaveLength(1);
    });
  });
});
