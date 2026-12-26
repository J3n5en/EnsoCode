// @vitest-environment jsdom

import {
  REMOTE_SCREEN_RELAY_LIMIT,
  type RemoteScreenStartResult,
} from '@shared/computer/remoteScreen';
import { translate } from '@shared/i18n';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/i18n', () => ({
  useI18n: () => ({
    t: (key: string, params?: Record<string, string | number>) => translate('zh', key, params),
    locale: 'zh',
  }),
}));
vi.mock('@/components/ui/toast', () => ({ addToast: vi.fn() }));

import { createScreenHarness, openComputer, skipTouchGuides } from './screenLive.testUtils';

const SAVED_KEY = 'enso-remote-screen-quality:mac-a';
const SAVED = { maxWidth: 3840, maxHeight: 2160, fps: 60, quality: 92 };
const SAVER = REMOTE_SCREEN_RELAY_LIMIT;

describe('remote screen over the relay', () => {
  let phone: ReturnType<typeof createScreenHarness>;

  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
    skipTouchGuides();
    localStorage.setItem(SAVED_KEY, JSON.stringify(SAVED));
    openComputer('mac-a');
    phone = createScreenHarness();
    phone.link({ transport: 'relay' });
  });
  afterEach(() => {
    phone.leave();
    openComputer(null);
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const badge = () => phone.get('screen-link-badge').textContent;
  const lastOptions = () => phone.api.updateOptions.mock.lastCall?.[1];
  /** 电脑当前按什么条件发 */
  const inForce = () => lastOptions() ?? phone.lastStart();
  const pick = async (text: string) => {
    await phone.click('screen-quality-toggle');
    await phone.clickText('screen-quality-picker', text);
    await phone.click('screen-quality-toggle');
  };
  const note = async () => {
    await phone.click('screen-quality-toggle');
    const text = phone.find('screen-relay-note')?.textContent;
    await phone.click('screen-quality-toggle');
    return text;
  };

  it('asks for the limit with the remembered choice untouched, and says so', async () => {
    await phone.enter();
    expect(inForce()).toMatchObject({ ...SAVED, relayLimit: SAVER });
    expect(badge()).toBe('中继 · 省流');
    expect(await note()).toContain('1080p、10 帧，平均 4 Mbps');
    expect(JSON.parse(localStorage.getItem(SAVED_KEY) ?? '')).toEqual(SAVED);
  });

  it('allows more only for what is turned up by hand, and only until the next connection', async () => {
    await phone.enter();
    await pick('30');
    expect(lastOptions()).toMatchObject({ fps: 30, relayLimit: { ...SAVER, fps: 30, kbps: 8000 } });
    expect(badge()).toBe('中继 · 高画质');
    expect(await note()).toContain('1080p、30 帧，平均 8 Mbps');

    phone.leave();
    phone.api.updateOptions.mockClear();
    await phone.enter();
    expect(inForce()).toMatchObject({ fps: 30, relayLimit: SAVER });
    expect(badge()).toBe('中继 · 省流');
  });

  it('counts choosing the remembered value again as turning it up', async () => {
    await phone.enter();
    await pick('4K');
    expect(lastOptions()?.relayLimit).toEqual({
      ...SAVER,
      maxWidth: 3840,
      maxHeight: 2160,
      kbps: 8000,
    });
  });

  it('stays on the default limit when the picture is turned down', async () => {
    await phone.enter();
    await pick('8');
    expect(lastOptions()).toMatchObject({ fps: 8, relayLimit: SAVER });
    expect(badge()).toBe('中继 · 省流');
    expect(await note()).toContain('8 帧');
  });

  it('follows the line back and forth and never saves the limit', async () => {
    await phone.enter();
    await pick('60');
    const saved = localStorage.getItem(SAVED_KEY);

    phone.link({ transport: 'direct', state: 'online' });
    await phone.settle();
    expect(lastOptions()).toMatchObject(SAVED);
    expect(lastOptions()).not.toHaveProperty('relayLimit');
    expect(badge()).toBe('JPEG · 直连');
    expect(await note()).toBeUndefined();

    phone.link({ transport: 'relay', state: 'online' });
    await phone.settle();
    expect(lastOptions()).toMatchObject({ ...SAVED, relayLimit: SAVER });
    expect(localStorage.getItem(SAVED_KEY)).toBe(saved);
    expect(saved).not.toMatch(/relay|kbps/);
  });

  it('does not repeat itself while only the delay changes or the line is briefly down', async () => {
    await phone.enter();
    phone.link({ transport: 'relay', state: 'online' });
    await phone.settle();
    const calls = phone.api.updateOptions.mock.calls.length;
    phone.link({ transport: 'relay', state: 'offline' });
    await phone.settle();
    phone.link({ transport: 'relay', state: 'online' });
    await phone.settle();
    expect(phone.api.updateOptions.mock.calls.length).toBe(calls);
  });

  it('tries again when the limit is lost along with the direct link', async () => {
    phone.link({ transport: 'direct' });
    await phone.enter();
    phone.api.updateOptions.mockRejectedValueOnce(new Error('link lost'));
    phone.link({ transport: 'relay', state: 'online' });
    await phone.settle();
    expect(phone.api.updateOptions).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(phone.api.updateOptions).toHaveBeenCalledTimes(2);
    expect(lastOptions()?.relayLimit).toEqual(SAVER);
  });

  it('tries again when a pick made on the relay does not get through', async () => {
    await phone.enter();
    await pick('60');
    phone.api.updateOptions.mockRejectedValueOnce(new Error('link lost'));
    await pick('8');
    const calls = phone.api.updateOptions.mock.calls.length;
    await vi.advanceTimersByTimeAsync(3_000);
    expect(phone.api.updateOptions).toHaveBeenCalledTimes(calls + 1);
    expect(lastOptions()).toMatchObject({ fps: 8, relayLimit: SAVER });
  });

  it('applies the limit when the line changes while the computer is opening the stream', async () => {
    phone.link({ transport: 'direct' });
    let open = () => {};
    phone.api.start.mockImplementationOnce(async (): Promise<RemoteScreenStartResult> => {
      await new Promise<void>((resolve) => {
        open = resolve;
      });
      return { ok: true, sessionId: 's1', sourceId: 'display:1', width: 1600, height: 900 };
    });
    await phone.enter();
    expect(phone.lastStart()).not.toHaveProperty('relayLimit');
    phone.link({ transport: 'relay', state: 'online' });
    await phone.settle();
    open();
    await phone.settle();
    expect(lastOptions()?.relayLimit).toEqual(SAVER);
  });

  it('shows a first picture that arrives before the computer has answered', async () => {
    phone.api.start.mockImplementationOnce(async (): Promise<RemoteScreenStartResult> => {
      phone.frame({
        sessionId: 's1',
        seq: 1,
        sourceId: 'display:1',
        mimeType: 'image/jpeg',
        data: 'AAAA',
        width: 1600,
        height: 900,
        ts: 0,
      });
      return { ok: true, sessionId: 's1', sourceId: 'display:1', width: 1600, height: 900 };
    });
    await phone.enter();
    expect(phone.get('screen-jpeg-layer').getAttribute('data-frame-seq')).toBe('1');
  });

  it('keeps a still picture connected while someone can see it, not after they leave', async () => {
    let hidden = false;
    vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden);
    await phone.enter();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(phone.api.ack.mock.calls.length).toBe(2);
    hidden = true;
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(phone.api.ack.mock.calls.length).toBe(2);
    hidden = false;
    document.dispatchEvent(new Event('visibilitychange'));
    expect(phone.api.ack.mock.calls.length).toBe(3);
  });

  it('holds pictures sent during a video attempt, then hands the choice back on a direct link', async () => {
    class Peer {
      iceConnectionState = 'new';
      connectionState = 'new';
      remoteDescription: unknown = null;
      setRemoteDescription = async (desc: unknown) => {
        this.remoteDescription = desc;
      };
      createAnswer = async () => ({ type: 'answer', sdp: 'answer' });
      setLocalDescription = async () => {};
      addIceCandidate = async () => {};
      getStats = async () => new Map();
      close() {}
    }
    vi.stubGlobal('RTCPeerConnection', Peer);
    HTMLMediaElement.prototype.play = async () => {};
    await phone.enter();
    phone.event({ kind: 'webrtc-offer', sessionId: 's1', sdp: 'offer' });
    await phone.settle();
    expect(badge()).toBe('中继 · 省流');
    expect(inForce()).toMatchObject({ ...SAVED, relayLimit: SAVER });

    phone.link({ transport: 'direct', state: 'online' });
    await phone.settle();
    phone.event({ kind: 'webrtc-offer', sessionId: 's1', sdp: 'offer' });
    await phone.settle();
    act(() => {
      phone.get('screen-video-layer').dispatchEvent(new Event('playing'));
    });
    await phone.settle();
    expect(phone.get('remote-screen-live').dataset.mode).toBe('webrtc');
    expect(lastOptions()).toMatchObject(SAVED);
    expect(lastOptions()).not.toHaveProperty('relayLimit');
    expect(badge()).toContain('WebRTC');
    expect(JSON.parse(localStorage.getItem(SAVED_KEY) ?? '')).toEqual(SAVED);
    vi.unstubAllGlobals();
  });

  it('says nothing about a limit outside the phone app', async () => {
    window.electronAPI = {
      env: { platform: 'darwin' },
      remoteScreen: phone.api,
    } as unknown as Window['electronAPI'];
    await phone.enter();
    expect(phone.lastStart()).not.toHaveProperty('relayLimit');
    expect(badge()).toBe('JPEG');
  });
});
