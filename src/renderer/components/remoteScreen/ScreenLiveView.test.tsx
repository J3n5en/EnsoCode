// @vitest-environment jsdom
import type {
  RemoteScreenEvent,
  RemoteScreenFrame,
  RemoteScreenInputCommand,
  RemoteScreenSignalToHost,
  RemoteScreenSourceList,
} from '@shared/computer/remoteScreen';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/i18n', () => ({
  useI18n: () => ({ t: (key: string) => key, locale: 'en' }),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

import { ScreenLiveView } from './ScreenLiveView';

class FakePeerConnection {
  static instances: FakePeerConnection[] = [];
  iceConnectionState: RTCIceConnectionState = 'new';
  connectionState: RTCPeerConnectionState = 'new';
  remoteDescription: RTCSessionDescriptionInit | null = null;
  localDescription: RTCSessionDescriptionInit | null = null;
  ontrack: ((ev: { streams: MediaStream[]; track: MediaStreamTrack }) => void) | null = null;
  onicecandidate: ((ev: { candidate: RTCIceCandidate | null }) => void) | null = null;
  oniceconnectionstatechange: (() => void) | null = null;
  onconnectionstatechange: (() => void) | null = null;
  addedIce: RTCIceCandidateInit[] = [];
  closed = false;

  constructor(_config?: RTCConfiguration) {
    FakePeerConnection.instances.push(this);
  }

  async setRemoteDescription(desc: RTCSessionDescriptionInit): Promise<void> {
    this.remoteDescription = desc;
  }

  async createAnswer(): Promise<RTCSessionDescriptionInit> {
    return { type: 'answer', sdp: 'v=0-fake-answer' };
  }

  async setLocalDescription(desc: RTCSessionDescriptionInit): Promise<void> {
    this.localDescription = desc;
  }

  async addIceCandidate(candidate: RTCIceCandidateInit): Promise<void> {
    this.addedIce.push(candidate);
  }

  close(): void {
    this.closed = true;
  }

  emitTrack(): void {
    const fakeStream = {} as MediaStream;
    this.ontrack?.({ streams: [fakeStream], track: {} as MediaStreamTrack });
  }

  failIce(): void {
    this.iceConnectionState = 'failed';
    this.connectionState = 'failed';
    this.oniceconnectionstatechange?.();
  }
}

function makeMockApi(overrides: Partial<RemoteScreenSourceList> = {}) {
  let frameListener: ((frame: RemoteScreenFrame) => void) | null = null;
  let eventListener: ((event: RemoteScreenEvent) => void) | null = null;

  const sources: RemoteScreenSourceList = {
    enabled: true,
    platform: 'darwin',
    permissionGranted: true,
    inputEnabled: true,
    displays: [
      {
        kind: 'display',
        id: 'display:1',
        name: 'Display 1 (Primary)',
        width: 1600,
        height: 900,
        x: 0,
        y: 0,
        scaleFactor: 2,
        primary: true,
      },
    ],
    windows: [
      {
        kind: 'window',
        id: 'window:42',
        app: 'Terminal',
        name: 'Terminal — zsh',
        width: 1000,
        height: 700,
        x: 50,
        y: 50,
        primary: false,
      },
    ],
    ...overrides,
  };

  const inputs: RemoteScreenInputCommand[] = [];
  const signals: RemoteScreenSignalToHost[] = [];
  const acks: Array<{ sessionId: string; seq: number }> = [];

  const api = {
    listSources: vi.fn(async () => sources),
    start: vi.fn(async () => ({
      ok: true as const,
      sessionId: 'sess-1',
      sourceId: 'display:1',
      width: 1280,
      height: 720,
    })),
    stop: vi.fn(async () => ({ ok: true as const })),
    switchSource: vi.fn(async (_sid: string, sourceId: string) => ({
      ok: true as const,
      sourceId,
      width: 1000,
      height: 700,
    })),
    updateOptions: vi.fn(async (_sid: string, opts: { fps?: number; quality?: number }) => ({
      ok: true as const,
      width: 2560,
      height: 1600,
      fps: opts.fps ?? 24,
      quality: opts.quality ?? 90,
    })),
    ack: vi.fn((sessionId: string, seq: number) => {
      acks.push({ sessionId, seq });
    }),
    input: vi.fn(async (_sid: string, command: RemoteScreenInputCommand) => {
      inputs.push(command);
      return { ok: true as const };
    }),
    signal: vi.fn(async (sig: RemoteScreenSignalToHost) => {
      signals.push(sig);
      return { ok: true as const };
    }),
    onFrame: vi.fn((cb: (frame: RemoteScreenFrame) => void) => {
      frameListener = cb;
      return () => {
        frameListener = null;
      };
    }),
    onEvent: vi.fn((cb: (event: RemoteScreenEvent) => void) => {
      eventListener = cb;
      return () => {
        eventListener = null;
      };
    }),
  };

  return {
    api,
    inputs,
    signals,
    acks,
    emitFrame: (frame: RemoteScreenFrame) => frameListener?.(frame),
    emitEvent: (ev: RemoteScreenEvent) => eventListener?.(ev),
  };
}

describe('ScreenLiveView', () => {
  let container: HTMLDivElement;
  let root: Root;
  const origRtc = globalThis.RTCPeerConnection;

  beforeEach(() => {
    FakePeerConnection.instances = [];
    (globalThis as unknown as { RTCPeerConnection: unknown }).RTCPeerConnection =
      FakePeerConnection;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    (globalThis as unknown as { RTCPeerConnection: unknown }).RTCPeerConnection = origRtc;
    vi.restoreAllMocks();
  });

  function mount(props: Partial<React.ComponentProps<typeof ScreenLiveView>> = {}) {
    act(() => {
      root.render(
        <ScreenLiveView
          minimized={false}
          onMinimize={() => {}}
          onExpand={() => {}}
          onClose={() => {}}
          {...props}
        />
      );
    });
  }

  it('shows disabled guidance when host has remoteScreenEnabled off', async () => {
    const mock = makeMockApi({ enabled: false });
    window.electronAPI = {
      remoteScreen: mock.api,
    } as unknown as Window['electronAPI'];

    mount();
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(mock.api.start).not.toHaveBeenCalled();
    expect(container.textContent).toContain('Remote screen control is off');
  });

  it('renders JPEG immediately, upgrades to WebRTC video, and falls back to JPEG on ICE failure', async () => {
    const mock = makeMockApi();
    window.electronAPI = {
      remoteScreen: mock.api,
    } as unknown as Window['electronAPI'];

    mount();
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(mock.api.start).toHaveBeenCalledTimes(1);
    expect(mock.signals[0]).toMatchObject({ kind: 'request-offer', sessionId: 'sess-1' });

    // Deliver JPEG base frame
    act(() => {
      mock.emitFrame({
        sessionId: 'sess-1',
        seq: 1,
        sourceId: 'display:1',
        mimeType: 'image/jpeg',
        data: 'AAAA',
        width: 1280,
        height: 720,
        ts: 1000,
      });
    });

    const img = container.querySelector('[data-enso="screen-jpeg-layer"]') as HTMLImageElement;
    expect(img).not.toBeNull();
    expect(img.src).toContain('data:image/jpeg;base64,AAAA');
    act(() => {
      img.dispatchEvent(new Event('load'));
    });
    expect(mock.acks).toEqual([{ sessionId: 'sess-1', seq: 1 }]);

    // Host sends WebRTC offer -> client sends answer & swaps to video ontrack
    await act(async () => {
      mock.emitEvent({ kind: 'webrtc-offer', sessionId: 'sess-1', sdp: 'v=0-offer' });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(mock.signals).toContainEqual({
      kind: 'answer',
      sessionId: 'sess-1',
      sdp: 'v=0-fake-answer',
    });

    const pc = FakePeerConnection.instances[0];
    expect(pc).toBeDefined();
    act(() => {
      pc.emitTrack();
    });

    const rootEl = container.querySelector('[data-enso="remote-screen-live"]');
    expect(rootEl?.getAttribute('data-mode')).toBe('jpeg');
    const video = container.querySelector('[data-enso="screen-video-layer"]') as HTMLVideoElement;
    // display:none 的 video 在真实浏览器里常常不进入 playing，JPEG 就会一直被盖住或永远换不上去
    expect(video.className.split(/\s+/)).not.toContain('hidden');
    expect(img.className).not.toContain('opacity-0');
    act(() => {
      video.dispatchEvent(new Event('playing'));
    });
    expect(rootEl?.getAttribute('data-mode')).toBe('webrtc');
    expect(img.className).toContain('opacity-0');
    expect(video.className.split(/\s+/)).not.toContain('opacity-0');

    // ICE failure -> falls back cleanly to JPEG and notifies host
    act(() => {
      pc.failIce();
    });
    expect(rootEl?.getAttribute('data-mode')).toBe('jpeg');
    expect(mock.signals.at(-1)).toMatchObject({ kind: 'downgrade', sessionId: 'sess-1' });
  });

  it('stays on JPEG when WebRTC does not start playing, and keeps a playing video from idling out', async () => {
    vi.useFakeTimers();
    const mock = makeMockApi();
    window.electronAPI = {
      remoteScreen: mock.api,
    } as unknown as Window['electronAPI'];
    mount();
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => {
      mock.emitEvent({ kind: 'webrtc-offer', sessionId: 'sess-1', sdp: 'v=0-offer' });
      await Promise.resolve();
      await Promise.resolve();
    });
    act(() => {
      FakePeerConnection.instances[0]?.emitTrack();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(8_000);
    });
    expect(
      container.querySelector('[data-enso="remote-screen-live"]')?.getAttribute('data-mode')
    ).toBe('jpeg');
    expect(mock.signals.some((sig) => sig.kind === 'downgrade')).toBe(true);

    await act(async () => {
      mock.emitEvent({ kind: 'webrtc-offer', sessionId: 'sess-1', sdp: 'v=0-offer-2' });
      await Promise.resolve();
      await Promise.resolve();
    });
    const video = container.querySelector('[data-enso="screen-video-layer"]') as HTMLVideoElement;
    act(() => {
      FakePeerConnection.instances.at(-1)?.emitTrack();
      video.dispatchEvent(new Event('playing'));
    });
    const acksBefore = mock.acks.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(mock.acks.length).toBeGreaterThan(acksBefore);
    vi.useRealTimers();
  });

  it('maps a tap with the video size after the shared picture changes shape', async () => {
    const mock = makeMockApi();
    window.electronAPI = {
      remoteScreen: mock.api,
    } as unknown as Window['electronAPI'];
    mount();
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => {
      mock.emitEvent({ kind: 'webrtc-offer', sessionId: 'sess-1', sdp: 'v=0-offer' });
      await Promise.resolve();
    });
    const video = container.querySelector('[data-enso="screen-video-layer"]') as HTMLVideoElement;
    Object.defineProperty(video, 'videoWidth', { configurable: true, get: () => 1280 });
    Object.defineProperty(video, 'videoHeight', { configurable: true, get: () => 720 });
    act(() => {
      FakePeerConnection.instances[0]?.emitTrack();
      video.dispatchEvent(new Event('playing'));
    });
    const stage = container.querySelector('[data-enso="screen-stage"]') as HTMLDivElement;
    vi.spyOn(stage, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 0,
      right: 400,
      bottom: 800,
      width: 400,
      height: 800,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    Object.defineProperty(video, 'videoWidth', { configurable: true, get: () => 800 });
    Object.defineProperty(video, 'videoHeight', { configurable: true, get: () => 600 });
    act(() => {
      video.dispatchEvent(new Event('resize'));
    });
    act(() => {
      stage.dispatchEvent(
        new MouseEvent('pointerdown', { clientX: 200, clientY: 300, bubbles: true })
      );
      stage.dispatchEvent(
        new MouseEvent('pointerup', { clientX: 200, clientY: 300, bubbles: true })
      );
    });
    const tap = mock.inputs.find((command) => command.kind === 'tap');
    expect(tap).toEqual(
      expect.objectContaining({ kind: 'tap', fx: 0.5, fy: expect.closeTo(1 / 6, 2) })
    );
  });

  it('supports letterbox-aware tap, virtual keyboard toolbar, source switching, and PiP mode', async () => {
    const mock = makeMockApi();
    window.electronAPI = {
      remoteScreen: mock.api,
    } as unknown as Window['electronAPI'];

    const onMinimize = vi.fn();
    mount({ onMinimize });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // Mock portrait stage (400x800) displaying 1280x720 (rendered 400x225, y margin = 287.5)
    const stage = container.querySelector('[data-enso="screen-stage"]') as HTMLDivElement;
    vi.spyOn(stage, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 0,
      right: 400,
      bottom: 800,
      width: 400,
      height: 800,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    // Tap center of video area (200, 400) -> normalized (0.5, 0.5)
    act(() => {
      stage.dispatchEvent(
        new MouseEvent('pointerdown', { clientX: 200, clientY: 400, bubbles: true })
      );
      stage.dispatchEvent(
        new MouseEvent('pointerup', { clientX: 200, clientY: 400, bubbles: true })
      );
    });
    expect(mock.inputs[0]).toEqual({ kind: 'tap', fx: 0.5, fy: 0.5 });

    // Open virtual keyboard, toggle Cmd modifier, tap Esc, send text
    const kbToggle = container.querySelector(
      '[data-enso="screen-keyboard-toggle"]'
    ) as HTMLButtonElement;
    act(() => kbToggle.click());
    const kbBar = container.querySelector('[data-enso="screen-keyboard-bar"]') as HTMLDivElement;
    expect(kbBar).not.toBeNull();

    const buttons = [...kbBar.querySelectorAll('button')];
    const cmdBtn = buttons.find((b) => b.textContent === 'Cmd') as HTMLButtonElement;
    const escBtn = buttons.find((b) => b.textContent === 'Esc') as HTMLButtonElement;
    act(() => cmdBtn.click());
    act(() => escBtn.click());
    expect(mock.inputs).toContainEqual({ kind: 'key', key: 'Escape', modifiers: ['cmd'] });

    // Switch source via orb picker
    const orb = container.querySelector('[data-enso="screen-source-orb"]') as HTMLButtonElement;
    await act(async () => {
      orb.click();
      await Promise.resolve();
    });
    const picker = container.querySelector('[data-enso="screen-source-picker"]') as HTMLDivElement;
    expect(picker).not.toBeNull();
    const winBtn = [...picker.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Terminal')
    ) as HTMLButtonElement;
    await act(async () => {
      winBtn.click();
      await Promise.resolve();
    });
    expect(mock.api.switchSource).toHaveBeenCalledWith('sess-1', 'window:42');

    // Minimize button triggers PiP callback
    const minBtn = container.querySelector('[data-enso="screen-minimize"]') as HTMLButtonElement;
    act(() => minBtn.click());
    expect(onMinimize).toHaveBeenCalledTimes(1);

    // Send text via compact keyboard input form
    const inputEl = kbBar.querySelector('input[type="text"]') as HTMLInputElement;
    const formEl = kbBar.querySelector('form') as HTMLFormElement;
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setter?.call(inputEl, 'hello remote');
      inputEl.dispatchEvent(new Event('input', { bubbles: true }));
    });
    act(() => {
      formEl.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(mock.inputs).toContainEqual({ kind: 'text', text: 'hello remote' });

    // Toggle trackpad mode -> shows virtual cursor
    const trackpadToggle = container.querySelector(
      '[data-enso="screen-trackpad-toggle"]'
    ) as HTMLButtonElement;
    act(() => trackpadToggle.click());
    expect(container.querySelector('[data-enso="screen-virtual-cursor"]')).not.toBeNull();

    // Right-edge scroll strip emits scroll command
    const scrollStrip = container.querySelector(
      '[data-enso="screen-scroll-strip"]'
    ) as HTMLDivElement;
    act(() => {
      scrollStrip.dispatchEvent(new MouseEvent('pointerdown', { clientY: 200, bubbles: true }));
      scrollStrip.dispatchEvent(new MouseEvent('pointermove', { clientY: 240, bubbles: true }));
      scrollStrip.dispatchEvent(new MouseEvent('pointerup', { clientY: 240, bubbles: true }));
    });
    expect(mock.inputs.some((cmd) => cmd.kind === 'scroll' && cmd.dy > 0)).toBe(true);

    // Quality picker switches to HD preset live via updateOptions
    const qualityBtn = container.querySelector(
      '[data-enso="screen-quality-toggle"]'
    ) as HTMLButtonElement;
    act(() => qualityBtn.click());
    const hdBtn = container.querySelector('[data-enso="screen-preset-hd"]') as HTMLButtonElement;
    expect(hdBtn).not.toBeNull();
    await act(async () => {
      hdBtn.click();
      await Promise.resolve();
    });
    expect(mock.api.updateOptions).toHaveBeenCalledWith('sess-1', {
      maxWidth: 2560,
      maxHeight: 1600,
      fps: 24,
      quality: 90,
    });
  });

  it('shows desktop-only message without calling start when host reports unsupported or missing handler', async () => {
    const mock = makeMockApi();
    mock.api.listSources.mockResolvedValueOnce({
      supported: false,
      enabled: false,
      platform: 'linux',
      permissionGranted: false,
      inputEnabled: false,
      displays: [],
      windows: [],
    });
    window.electronAPI = {
      remoteScreen: mock.api,
    } as unknown as Window['electronAPI'];

    mount();
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mock.api.start).not.toHaveBeenCalled();
    expect(container.textContent).toContain(
      'Remote screen control is only available on the desktop app.'
    );
  });
});
