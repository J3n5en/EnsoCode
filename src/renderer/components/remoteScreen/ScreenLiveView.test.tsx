// @vitest-environment jsdom

import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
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

const { addToast } = vi.hoisted(() => ({ addToast: vi.fn() }));
vi.mock('@/components/ui/toast', () => ({ addToast }));

import { ScreenLiveView } from './ScreenLiveView';
import { skipTouchGuides } from './screenLive.testUtils';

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
  stats: Array<Record<string, unknown>> = [];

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

  async getStats(): Promise<RTCStatsReport> {
    return new Map(this.stats.map((s) => [s.id, s])) as unknown as RTCStatsReport;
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
    readClipboard: vi.fn(async () => ({ ok: true as const, text: 'from mac clipboard' })),
    nudge: vi.fn(async () => ({ ok: true as const })),
    fitWindow: vi.fn(async (_sid: string, opts: { sourceId: string }) => ({
      ok: true as const,
      sourceId: opts.sourceId,
      width: 480,
      height: 820,
      zoomSteps: 2,
    })),
    restoreWindows: vi.fn(async () => ({ ok: true as const })),
    listApps: vi.fn(async () => ({
      ok: true as const,
      apps: [{ name: 'Safari', path: '/Applications/Safari.app', running: false }],
    })),
    launchApp: vi.fn(async () => ({ ok: true as const })),
    closeWindow: vi.fn(async () => ({ ok: true as const })),
    ensureVirtualDisplay: vi.fn(async () => ({
      ok: true as const,
      displayId: 99,
      sourceId: 'display:99',
      width: 430,
      height: 932,
    })),
    destroyVirtualDisplay: vi.fn(async () => ({ ok: true as const })),
    moveWindowToVirtualDisplay: vi.fn(async () => ({ ok: true as const })),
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
    localStorage.clear();
    skipTouchGuides();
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
    vi.useRealTimers();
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

  function chooseTouchMode(mode: 'touch' | 'pointer' | 'trackpad') {
    for (const name of ['touch-toggle', `touch-mode-${mode}`, 'touch-guide-done']) {
      act(() => {
        container.querySelector<HTMLElement>(`[data-enso="screen-${name}"]`)?.click();
      });
    }
  }

  it('shows disabled guidance when host has remoteScreenEnabled off', async () => {
    const mock = makeMockApi({ enabled: false });
    window.electronAPI = {
      env: { platform: 'darwin' },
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
      env: { platform: 'darwin' },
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

  it('shows the remote cursor on the stage every picture layer sits in, and keeps forwarding keys', async () => {
    const mock = makeMockApi();
    window.electronAPI = {
      env: { platform: 'darwin' },
      remoteScreen: mock.api,
    } as unknown as Window['electronAPI'];

    mount();
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const stage = container.querySelector('[data-enso="screen-stage"]') as HTMLElement;
    // 原生硬编画面（#1101）和 WebRTC 都挂在这个 stage 里，cursor 只由 stage 决定
    expect(stage.querySelector('[data-enso="screen-native-canvas"]')).not.toBeNull();
    expect(stage.querySelector('[data-enso="screen-video-layer"]')).not.toBeNull();
    expect(stage.style.cursor).toBe('default');

    act(() => {
      mock.emitEvent({ kind: 'cursor-shape', sessionId: 'sess-1', shape: 'text' });
    });
    expect(stage.style.cursor).toBe('text');

    // 键盘是 window 级监听，不随渲染层（JPEG / canvas / video）变化
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'q', bubbles: true }));
      await Promise.resolve();
    });
    expect(mock.inputs).toContainEqual({ kind: 'text', text: 'q', typed: true });
  });

  it('takes the native WebCodecs route for a display when remote audio is off', async () => {
    const native = globalThis as { VideoDecoder?: unknown };
    const saved = native.VideoDecoder;
    native.VideoDecoder = { isConfigSupported: async () => ({ supported: true }) };
    try {
      const mock = makeMockApi();
      window.electronAPI = {
        env: { platform: 'darwin' },
        remoteScreen: mock.api,
      } as unknown as Window['electronAPI'];
      mount();
      await act(async () => {
        for (let i = 0; i < 6; i += 1) await Promise.resolve();
      });
      expect(mock.signals[0]).toMatchObject({ kind: 'request-native-offer', sessionId: 'sess-1' });
    } finally {
      if (saved === undefined) delete native.VideoDecoder;
      else native.VideoDecoder = saved;
    }
  });

  it('keeps the native route when remote audio is on and WebCodecs is available', async () => {
    const native = globalThis as { VideoDecoder?: unknown };
    const saved = native.VideoDecoder;
    native.VideoDecoder = { isConfigSupported: async () => ({ supported: true }) };
    localStorage.setItem('enso-remote-screen-remote-audio', 'true');
    try {
      const mock = makeMockApi();
      window.electronAPI = {
        env: { platform: 'darwin' },
        remoteScreen: mock.api,
      } as unknown as Window['electronAPI'];
      mount();
      await act(async () => {
        for (let i = 0; i < 6; i += 1) await Promise.resolve();
      });
      // Native 视频与独立音频通道并行，开启声音仍优先走原生 60–90fps 画面
      expect(mock.signals[0]).toMatchObject({
        kind: 'request-native-offer',
        sessionId: 'sess-1',
      });
      expect(mock.signals.some((signal) => signal.kind === 'request-offer')).toBe(false);
    } finally {
      localStorage.removeItem('enso-remote-screen-remote-audio');
      if (saved === undefined) delete native.VideoDecoder;
      else native.VideoDecoder = saved;
    }
  });

  it('leaves the bidirectional clipboard off by default and ignores clipboard pushed by the host', async () => {
    const clip = { local: '', written: [] as string[] };
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        readText: async () => clip.local,
        writeText: async (v: string) => {
          clip.local = v;
          clip.written.push(v);
        },
      },
    });
    try {
      const mock = makeMockApi();
      window.electronAPI = {
        env: { platform: 'darwin' },
        remoteScreen: mock.api,
      } as unknown as Window['electronAPI'];
      mount();
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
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
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      // 默认关：告诉电脑先别推，密码/验证码不会自己跑到另一端
      expect(mock.signals).toContainEqual({
        kind: 'clipboard-sync-toggle',
        sessionId: 'sess-1',
        enabled: false,
      });
      await act(async () => {
        mock.emitEvent({
          kind: 'clipboard-sync',
          sessionId: 'sess-1',
          seq: 1,
          text: 'password-from-host',
        });
        await Promise.resolve();
      });
      expect(clip.written).toEqual([]);
    } finally {
      delete (navigator as { clipboard?: unknown }).clipboard;
    }
  });

  it('still syncs both ways once the bidirectional clipboard is turned on', async () => {
    localStorage.setItem('enso-remote-screen-auto-clipboard', 'true');
    const clip = { local: 'copied on the phone', written: [] as string[] };
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        readText: async () => clip.local,
        writeText: async (v: string) => {
          clip.local = v;
          clip.written.push(v);
        },
      },
    });
    try {
      const mock = makeMockApi();
      window.electronAPI = {
        env: { platform: 'darwin' },
        remoteScreen: mock.api,
      } as unknown as Window['electronAPI'];
      mount();
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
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
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(mock.signals).toContainEqual({
        kind: 'clipboard-sync-toggle',
        sessionId: 'sess-1',
        enabled: true,
      });

      // 收：电脑推来的文本落进本地剪贴板
      await act(async () => {
        mock.emitEvent({
          kind: 'clipboard-sync',
          sessionId: 'sess-1',
          seq: 1,
          text: 'from the host',
        });
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(clip.written).toEqual(['from the host']);
    } finally {
      localStorage.removeItem('enso-remote-screen-auto-clipboard');
      delete (navigator as { clipboard?: unknown }).clipboard;
    }
  });

  it('pushes a fresh local copy back to the host when the clipboard sync is on', async () => {
    localStorage.setItem('enso-remote-screen-auto-clipboard', 'true');
    const clip = { local: 'copied on the phone' };
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        readText: async () => clip.local,
        writeText: async (v: string) => {
          clip.local = v;
        },
      },
    });
    try {
      const mock = makeMockApi();
      window.electronAPI = {
        env: { platform: 'darwin' },
        remoteScreen: mock.api,
      } as unknown as Window['electronAPI'];
      mount();
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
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
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      clip.local = 'new copy on the phone';
      await act(async () => {
        window.dispatchEvent(new Event('focus'));
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(mock.inputs).toContainEqual({
        kind: 'clipboardPaste',
        text: 'new copy on the phone',
        paste: false,
      });
    } finally {
      localStorage.removeItem('enso-remote-screen-auto-clipboard');
      delete (navigator as { clipboard?: unknown }).clipboard;
    }
  });

  it('stays on JPEG when WebRTC does not start playing, and keeps a playing video from idling out', async () => {
    vi.useFakeTimers();
    const mock = makeMockApi();
    window.electronAPI = {
      env: { platform: 'darwin' },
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
      env: { platform: 'darwin' },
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
      env: { platform: 'darwin' },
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
    const cmdBtn = kbBar.querySelector('[data-enso="screen-modifier-cmd"]') as HTMLButtonElement;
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

    // Stream text in real time via live keyboard bridge (no Send button needed)
    const inputEl = kbBar.querySelector('[data-enso="screen-live-input"]') as HTMLInputElement;
    expect(kbBar.querySelector('button[type="submit"]')).toBeNull();
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setter?.call(inputEl, ' hello remote');
      inputEl.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(mock.inputs).toContainEqual({ kind: 'text', text: 'hello remote' });

    // Toggle trackpad mode -> shows virtual cursor
    chooseTouchMode('trackpad');
    expect(container.querySelector('[data-enso="screen-virtual-cursor"]')).not.toBeNull();

    // A short drag on the scroll ball emits a scroll command
    const scrollBall = container.querySelector(
      '[data-enso="screen-scroll-ball"]'
    ) as HTMLButtonElement;
    act(() => {
      scrollBall.dispatchEvent(new MouseEvent('pointerdown', { clientY: 200, bubbles: true }));
      scrollBall.dispatchEvent(new MouseEvent('pointermove', { clientY: 240, bubbles: true }));
      scrollBall.dispatchEvent(new MouseEvent('pointerup', { clientY: 240, bubbles: true }));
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
      // HD is a ceiling: the 1000x700 window only covers 400x280 pixels of this stage
      maxWidth: 400,
      maxHeight: 288,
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
      env: { platform: 'darwin' },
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

  it('supports scale menu Fit/Fill/1:1, freeze watch auto-nudge + manual refresh, and quick-row clipboard', async () => {
    vi.useFakeTimers();
    try {
      const mock = makeMockApi();
      window.electronAPI = {
        env: { platform: 'darwin' },
        remoteScreen: mock.api,
      } as unknown as Window['electronAPI'];

      mount();
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      // Scale menu toggles between fit / fill / 1:1
      const scaleToggle = container.querySelector(
        '[data-enso="screen-scale-toggle"]'
      ) as HTMLButtonElement;
      act(() => scaleToggle.click());
      const fillBtn = container.querySelector(
        '[data-enso="screen-scale-mode-fill"]'
      ) as HTMLButtonElement;
      expect(fillBtn).not.toBeNull();
      act(() => fillBtn.click());
      expect(
        container.querySelector('[data-enso="remote-screen-live"]')?.getAttribute('data-scale-mode')
      ).toBe('fill');

      // Quick row sends shortcut & reads desktop clipboard
      const quickRow = container.querySelector('[data-enso="screen-quick-row"]') as HTMLDivElement;
      expect(quickRow).not.toBeNull();
      const pullBtn = container.querySelector(
        '[data-enso="screen-clipboard-pull"]'
      ) as HTMLButtonElement;
      await act(async () => {
        pullBtn.click();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(mock.api.readClipboard).toHaveBeenCalledWith('sess-1');

      // Freeze watch detects stalled JPEG (host pulses keep arriving every 1.5s ahead of drawn seq) and nudges host
      for (let step = 0; step < 5; step++) {
        act(() => {
          mock.emitEvent({
            kind: 'pulse',
            sessionId: 'sess-1',
            mode: 'jpeg',
            jpegSeq: 5 + step,
            videoFrames: 0,
            ts: Date.now(),
          });
        });
        await act(async () => {
          await vi.advanceTimersByTimeAsync(1_500);
        });
      }
      expect(container.querySelector('[data-enso="screen-freeze-banner"]')).not.toBeNull();
      expect(mock.api.nudge).toHaveBeenCalledWith('sess-1');

      // Manual refresh button calls nudge and clears banner
      const refreshBtn = container.querySelector(
        '[data-enso="screen-freeze-refresh"]'
      ) as HTMLButtonElement;
      const nudgesBefore = mock.api.nudge.mock.calls.length;
      act(() => refreshBtn.click());
      expect(mock.api.nudge.mock.calls.length).toBeGreaterThan(nudgesBefore);
      expect(container.querySelector('[data-enso="screen-freeze-banner"]')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('supports touch inertia scroll mode and Snug App Library window fit / launch actions', async () => {
    const mock = makeMockApi();
    window.electronAPI = {
      env: { platform: 'darwin' },
      remoteScreen: mock.api,
    } as unknown as Window['electronAPI'];

    mount();
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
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

    // Enable touch scroll mode -> single-finger swipe emits scroll instead of drag
    chooseTouchMode('touch');

    act(() => {
      stage.dispatchEvent(
        new MouseEvent('pointerdown', { clientX: 200, clientY: 400, bubbles: true })
      );
      stage.dispatchEvent(
        new MouseEvent('pointermove', { clientX: 200, clientY: 440, bubbles: true })
      );
      stage.dispatchEvent(
        new MouseEvent('pointerup', { clientX: 200, clientY: 440, bubbles: true })
      );
    });
    expect(mock.inputs.some((cmd) => cmd.kind === 'scroll' && cmd.dy > 0)).toBe(true);
    expect(mock.inputs.some((cmd) => cmd.kind.startsWith('drag'))).toBe(false);

    // Open App Library -> fit window & switch to All Apps to launch Safari
    const orb = container.querySelector('[data-enso="screen-source-orb"]') as HTMLButtonElement;
    await act(async () => {
      orb.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    const fitBtn = container.querySelector(
      '[data-enso="app-library-fit-window:42"]'
    ) as HTMLButtonElement;
    expect(fitBtn).not.toBeNull();
    await act(async () => {
      fitBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mock.api.fitWindow).toHaveBeenCalledWith(
      'sess-1',
      expect.objectContaining({ sourceId: 'window:42' })
    );
  });

  it('toggles macOS dedicated virtual display from scale menu and moves windows onto it', async () => {
    const mock = makeMockApi({ virtualDisplaySupported: true });
    window.electronAPI = {
      env: { platform: 'darwin' },
      remoteScreen: mock.api,
    } as unknown as Window['electronAPI'];

    mount();
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const scaleToggle = container.querySelector(
      '[data-enso="screen-scale-toggle"]'
    ) as HTMLButtonElement;
    act(() => scaleToggle.click());

    const vdToggle = container.querySelector(
      '[data-enso="screen-virtual-display-toggle"]'
    ) as HTMLButtonElement;
    expect(vdToggle).not.toBeNull();
    await act(async () => {
      vdToggle.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mock.api.ensureVirtualDisplay).toHaveBeenCalledWith(
      'sess-1',
      expect.objectContaining({
        viewportWidth: expect.any(Number),
        viewportHeight: expect.any(Number),
      })
    );

    // Open source switcher and move Terminal window onto the active virtual display
    const orb = container.querySelector('[data-enso="screen-source-orb"]') as HTMLButtonElement;
    await act(async () => {
      orb.click();
      await Promise.resolve();
    });
    const moveBtn = container.querySelector(
      '[data-enso="screen-move-to-virtual-window:42"]'
    ) as HTMLButtonElement;
    expect(moveBtn).not.toBeNull();
    await act(async () => {
      moveBtn.click();
      await Promise.resolve();
    });
    expect(mock.api.moveWindowToVirtualDisplay).toHaveBeenCalledWith('sess-1', 'window:42');
  });

  async function mountWithVirtualDisplay() {
    vi.useFakeTimers();
    const mock = makeMockApi({ virtualDisplaySupported: true });
    window.electronAPI = {
      env: { platform: 'darwin' },
      remoteScreen: mock.api,
    } as unknown as Window['electronAPI'];
    mount();
    const click = async (name: string) => {
      const el = container.querySelector(`[data-enso="${name}"]`) as HTMLButtonElement;
      await act(async () => {
        el.click();
        await vi.advanceTimersByTimeAsync(0);
      });
    };
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    await click('screen-scale-toggle');
    return { mock, click };
  }

  it('reconnects to the primary display once the virtual display went away with its session', async () => {
    const { mock, click } = await mountWithVirtualDisplay();
    await click('screen-virtual-display-toggle');
    mock.api.start.mockClear();
    // 主机心跳丢失：冻屏看门狗停掉旧会话再重连，专属屏随旧会话一起撤掉
    act(() =>
      mock.emitEvent({
        kind: 'pulse',
        sessionId: 'sess-1',
        mode: 'jpeg',
        jpegSeq: 0,
        videoFrames: 0,
        ts: 0,
      })
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(8_000);
    });
    expect(mock.api.stop).toHaveBeenCalledWith('sess-1');
    expect(mock.api.start).toHaveBeenCalledWith(expect.objectContaining({ sourceId: 'primary' }));
  });

  it('tells the user when the virtual display or a window move fails', async () => {
    addToast.mockClear();
    const { mock, click } = await mountWithVirtualDisplay();
    mock.api.ensureVirtualDisplay.mockResolvedValueOnce({
      ok: false,
      error: 'no display',
    } as never);
    await click('screen-virtual-display-toggle');
    expect(addToast).toHaveBeenLastCalledWith(
      expect.objectContaining({ type: 'error', description: 'no display' })
    );
    await click('screen-virtual-display-toggle');
    await click('screen-source-orb');
    mock.api.moveWindowToVirtualDisplay.mockResolvedValueOnce({
      ok: false,
      error: "Failed to set bounds for window '29990'",
    } as never);
    await click('screen-move-to-virtual-window:42');
    expect(addToast).toHaveBeenLastCalledWith(
      expect.objectContaining({
        type: 'error',
        description: 'The window could not be moved. Refresh the list and retry.',
      })
    );
    await click('screen-source-orb');
    mock.api.moveWindowToVirtualDisplay.mockResolvedValueOnce({
      ok: false,
      error: 'Could not move the window: fullscreen',
      reason: 'fullscreen',
    } as never);
    await click('screen-move-to-virtual-window:42');
    expect(addToast).toHaveBeenLastCalledWith(
      expect.objectContaining({
        description: 'This window is in full screen. Exit full screen, then move it.',
      })
    );
  });

  async function mountLive(overrides: Partial<RemoteScreenSourceList> = {}) {
    const mock = makeMockApi(overrides);
    window.electronAPI = {
      env: { platform: 'darwin' },
      remoteScreen: mock.api,
    } as unknown as Window['electronAPI'];
    mount();
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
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
    return { mock, stage };
  }

  /** jsdom 不排版：按真实 preflight 的级联结果算出画面最终宽度 */
  function paintedWidth(el: HTMLElement, containerWidth: number): number {
    const style = getComputedStyle(el);
    const cap = style.maxWidth.endsWith('%')
      ? (Number.parseFloat(style.maxWidth) / 100) * containerWidth
      : Number.POSITIVE_INFINITY;
    return Math.min(Number.parseFloat(style.width), cap);
  }

  async function mountMeasured() {
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(400);
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(800);
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(
      new DOMRect(0, 0, 400, 800)
    );
    const { mock, stage } = await mountLive();
    const frame = (seq: number, width: number, height: number) =>
      act(() => {
        mock.emitFrame({
          sessionId: 'sess-1',
          seq,
          sourceId: 'display:1',
          mimeType: 'image/jpeg',
          data: 'AAAA',
          width,
          height,
          ts: seq,
        });
        container
          .querySelector('[data-enso="screen-jpeg-layer"]')
          ?.dispatchEvent(new Event('load'));
      });
    frame(1, 1600, 900);
    const zoomBy = (factor: number) =>
      act(() => {
        stage.dispatchEvent(
          new WheelEvent('wheel', {
            clientX: 200,
            clientY: 400,
            deltaY: -Math.log(factor) / 0.004,
            ctrlKey: true,
            bubbles: true,
            cancelable: true,
          })
        );
      });
    return { mock, stage, frame, zoomBy };
  }

  it('really paints the picture at the zoom it reports, for both JPEG and video', async () => {
    const preflight = document.createElement('style');
    preflight.textContent = readFileSync(
      createRequire(import.meta.url).resolve('tailwindcss/preflight.css'),
      'utf8'
    );
    document.head.appendChild(preflight);
    try {
      const { zoomBy } = await mountMeasured();
      const layers = ['screen-jpeg-layer', 'screen-video-layer'].map(
        (name) => container.querySelector(`[data-enso="${name}"]`) as HTMLElement
      );
      for (const el of layers) expect(paintedWidth(el, 400)).toBeCloseTo(400, 3);
      zoomBy(3);
      expect(container.querySelector('[data-enso="screen-zoom-badge"]')?.textContent).toBe('3.0×');
      for (const el of layers) expect(paintedWidth(el, 400)).toBeCloseTo(1200, 3);
    } finally {
      preflight.remove();
    }
  });

  it.each(['fit', 'original'])(
    'keeps the %s picture the same size when the stream resolution changes',
    async (scaleMode) => {
      localStorage.setItem('enso-remote-screen-scale-mode', scaleMode);
      const { frame, zoomBy } = await mountMeasured();
      zoomBy(4);
      const size = () => {
        const { width, height } = getComputedStyle(
          container.querySelector('[data-enso="screen-jpeg-layer"]') as HTMLElement
        );
        return [Number.parseFloat(width), Number.parseFloat(height)];
      };
      const before = size();
      // 编码尺寸对齐到偶数或 16 的倍数，长宽比会差一点
      frame(2, 800, 448);
      const after = size();
      expect(after[0]).toBeCloseTo(before[0], 3);
      expect(after[1]).toBeCloseTo(before[1], 3);
    }
  );

  describe('gestures on an enlarged picture', () => {
    const MODES = ['touch scroll', 'classic drag', 'trackpad'] as const;
    type Mode = (typeof MODES)[number];

    beforeEach(() => {
      vi.useFakeTimers();
    });

    async function mountGestures(mode: Mode, scaleMode = 'fit') {
      localStorage.setItem('enso-remote-screen-touch-scroll', String(mode === 'touch scroll'));
      localStorage.setItem('enso-remote-screen-scale-mode', scaleMode);
      const { mock, stage } = await mountMeasured();
      if (mode === 'trackpad') chooseTouchMode('trackpad');
      const finger = (type: 'down' | 'move' | 'up', id: number, x: number, y: number) =>
        act(() => {
          stage.dispatchEvent(
            new PointerEvent(`pointer${type}`, {
              pointerId: id,
              pointerType: 'touch',
              clientX: x,
              clientY: y,
              bubbles: true,
            })
          );
        });
      const wait = (ms: number) =>
        act(() => {
          vi.advanceTimersByTime(ms);
        });
      const picture = () => {
        const { left, top, width, height } = (
          container.querySelector('[data-enso="screen-jpeg-layer"]') as HTMLElement
        ).style;
        return [left, top, width, height].map(Number.parseFloat);
      };
      const spreadTo4x = () => {
        finger('down', 1, 150, 400);
        finger('down', 2, 250, 400);
        finger('move', 1, 0, 400);
        finger('move', 2, 400, 400);
        finger('up', 1, 0, 400);
        finger('up', 2, 400, 400);
        wait(500);
      };
      const swipe = (dx: number, dy: number, holdFirst = 0) => {
        finger('down', 1, 200, 400);
        wait(holdFirst);
        for (let i = 1; i <= 10; i += 1) {
          finger('move', 1, 200 + (dx * i) / 10, 400 + (dy * i) / 10);
          wait(16);
        }
        wait(200);
        finger('up', 1, 200 + dx, 400 + dy);
        wait(500);
      };
      return { mock, stage, finger, wait, picture, spreadTo4x, swipe };
    }

    /** 同一模式下放大前后应当发出同样的指令；坐标随倍率变，单独核对 */
    const summary = (inputs: readonly RemoteScreenInputCommand[]) => {
      const kinds = [...new Set(inputs.map((cmd) => cmd.kind))];
      const scrolled = inputs.reduce((sum, cmd) => sum + (cmd.kind === 'scroll' ? cmd.dy : 0), 0);
      return { kinds, scrolled };
    };

    it.each(MODES)('sends one finger to the desktop as at 1× in %s mode', async (mode) => {
      const { mock, finger, wait, picture, spreadTo4x, swipe } = await mountGestures(mode);
      const play = () => {
        const seen: ReturnType<typeof summary>[] = [];
        for (const gesture of [
          () => swipe(0, 60),
          () => swipe(60, 60, 600),
          () => {
            finger('down', 1, 200, 400);
            wait(30);
            finger('up', 1, 200, 400);
            wait(500);
          },
          () => {
            finger('down', 1, 200, 400);
            wait(600);
            finger('up', 1, 200, 400);
            wait(500);
          },
        ]) {
          mock.inputs.length = 0;
          gesture();
          expect(mock.inputs).not.toEqual([]);
          seen.push(summary(mock.inputs));
        }
        return seen;
      };
      const atFit = play();
      spreadTo4x();
      const before = picture();
      expect(before[2]).toBeCloseTo(1600, 3);
      expect(play()).toEqual(atFit);
      // 触控板光标走到边上时画面会跟，见 ScreenCursorFollow.test.tsx
      if (mode !== 'trackpad') expect(picture()).toEqual(before);
    });

    it('moves the trackpad cursor equally fast in both directions and at any zoom', async () => {
      const { finger, wait, picture, spreadTo4x } = await mountGestures('trackpad');
      // 画面会跟着光标平移，所以量光标在画面里走了多远
      const cursor = () => {
        const { left, top } = (find('screen-virtual-cursor') as HTMLElement).style;
        const [x, y] = picture();
        return [Number.parseFloat(left) - x, Number.parseFloat(top) - y];
      };
      const travel = (dx: number, dy: number) => {
        const [x, y] = cursor();
        finger('down', 1, 200, 400);
        finger('move', 1, 200 + dx, 400 + dy);
        finger('up', 1, 200 + dx, 400 + dy);
        wait(500);
        const [toX, toY] = cursor();
        return [Math.round(toX - x), Math.round(toY - y)];
      };
      expect(travel(50, 0)).toEqual([70, 0]);
      expect(travel(0, 50)).toEqual([0, 70]);
      spreadTo4x();
      expect(travel(50, 0)).toEqual([70, 0]);
      expect(travel(0, 50)).toEqual([0, 70]);
    });

    it('drags between the points under the finger on an enlarged picture', async () => {
      const { mock, spreadTo4x, swipe } = await mountGestures('classic drag');
      spreadTo4x();
      mock.inputs.length = 0;
      swipe(80, 45);
      expect(mock.inputs[0]).toEqual({
        kind: 'dragStart',
        fx: expect.closeTo(0.5, 5),
        fy: expect.closeTo(0.5, 5),
      });
      expect(mock.inputs.at(-1)).toEqual({
        kind: 'dragEnd',
        fx: expect.closeTo(0.5 + 80 / 1600, 5),
        fy: expect.closeTo(0.5 + 45 / 900, 5),
      });
    });

    it.each(MODES)(
      'moves the picture with two fingers and stays local in %s mode',
      async (mode) => {
        const { mock, finger, wait, picture, spreadTo4x } = await mountGestures(mode);
        spreadTo4x();
        mock.inputs.length = 0;
        const before = picture();
        finger('down', 1, 150, 400);
        finger('down', 2, 250, 400);
        for (let i = 1; i <= 5; i += 1) {
          finger('move', 1, 150 + i * 12, 400 - i * 4);
          finger('move', 2, 250 + i * 12, 400 - i * 4);
          wait(16);
        }
        const after = picture();
        expect(after[0]).toBeCloseTo(before[0] + 60, 3);
        expect(after[1]).toBeCloseTo(before[1] - 20, 3);
        expect(after[2]).toBeCloseTo(before[2], 3);

        // 远远拖过头也只停在边上
        finger('move', 1, 5000, 5000);
        finger('move', 2, 5100, 5000);
        expect(picture()[0]).toBeCloseTo(0, 3);
        expect(picture()[1]).toBeCloseTo(0, 3);
        finger('up', 1, 5000, 5000);
        finger('move', 2, 5000, 4900);
        wait(600);
        finger('up', 2, 5000, 4900);
        wait(500);
        expect(mock.inputs).toEqual([]);

        if (mode === 'trackpad') return;
        finger('down', 1, 160, 90);
        finger('up', 1, 160, 90);
        expect(mock.inputs).toEqual([
          { kind: 'tap', fx: expect.closeTo(0.1, 5), fy: expect.closeTo(0.1, 5) },
        ]);
      }
    );

    it.each(MODES)('sends nothing when the second finger lands late in %s mode', async (mode) => {
      const { mock, finger, wait, picture, spreadTo4x } = await mountGestures(mode);
      spreadTo4x();
      const before = picture();
      // 光标指着电脑上的位置，画面平移时跟着走，所以量它在画面里的位置
      const cursor = () => {
        const el = find('screen-virtual-cursor');
        const [left, top] = picture();
        return (
          el && [Number.parseFloat(el.style.left) - left, Number.parseFloat(el.style.top) - top]
        );
      };
      const cursorBefore = cursor();
      mock.inputs.length = 0;
      finger('down', 1, 150, 400);
      wait(30);
      finger('move', 1, 150, 430);
      wait(30);
      finger('move', 1, 150, 450);
      finger('down', 2, 250, 450);
      finger('move', 1, 150, 470);
      finger('move', 2, 250, 470);
      wait(600);
      expect(picture()[1]).toBeCloseTo(before[1] + 20, 3);
      finger('up', 2, 250, 470);
      finger('move', 1, 100, 300);
      finger('up', 1, 100, 300);
      wait(600);
      expect(mock.inputs).toEqual([]);
      expect(cursor()).toEqual(cursorBefore);
    });

    it('moves the trackpad cursor at once while waiting to see if a second finger lands', async () => {
      const { mock, finger, wait, spreadTo4x } = await mountGestures('trackpad');
      spreadTo4x();
      mock.inputs.length = 0;
      const cursorX = () => Number.parseFloat(find('screen-virtual-cursor')?.style.left ?? '');
      const before = cursorX();
      finger('down', 1, 200, 400);
      wait(16);
      finger('move', 1, 215, 400);
      const first = cursorX();
      expect(first).toBeGreaterThan(before);
      wait(16);
      finger('move', 1, 230, 400);
      expect(cursorX()).toBeGreaterThan(first);
      expect(mock.inputs).toEqual([]);
      wait(100);
      finger('up', 1, 230, 400);
      wait(500);
      finger('down', 1, 200, 400);
      finger('up', 1, 200, 400);
      expect(mock.inputs.map((cmd) => cmd.kind)).toEqual(['move', 'tap']);
      const [move, tap] = mock.inputs as Array<{ fx: number; fy: number }>;
      expect([move.fx, move.fy]).toEqual([tap.fx, tap.fy]);
    });

    it('does not lose a flick that ends before a second finger could land', async () => {
      const { mock, finger, wait, spreadTo4x } = await mountGestures('touch scroll');
      const flick = () => {
        mock.inputs.length = 0;
        finger('down', 1, 200, 400);
        for (let i = 1; i <= 4; i += 1) {
          wait(16);
          finger('move', 1, 200, 400 + i * 20);
        }
        finger('up', 1, 200, 480);
        wait(3000);
        return summary(mock.inputs);
      };
      const atFit = flick();
      expect(atFit.scrolled).toBeGreaterThan(80 * 1.6);
      spreadTo4x();
      // 惯性每帧取整，差几个像素正常
      expect(Math.abs(flick().scrolled - atFit.scrolled)).toBeLessThan(10);
    });

    it.each(['fill', 'original'])('follows the same rules in %s scale mode', async (scaleMode) => {
      const { mock, finger, picture, swipe } = await mountGestures('classic drag', scaleMode);
      const before = picture();
      expect(before[2]).toBeGreaterThan(400);
      swipe(60, 0);
      expect(summary(mock.inputs).kinds).toEqual(['dragStart', 'dragMove', 'dragEnd']);
      expect(picture()).toEqual(before);
      mock.inputs.length = 0;
      finger('down', 1, 150, 400);
      finger('down', 2, 250, 400);
      finger('move', 1, 200, 400);
      finger('move', 2, 300, 400);
      finger('up', 1, 200, 400);
      finger('up', 2, 300, 400);
      expect(picture()[0]).toBeCloseTo(before[0] + 50, 3);
      expect(mock.inputs).toEqual([]);
    });

    it('keeps the picture still when one of three fingers lifts', async () => {
      const { mock, finger, picture, spreadTo4x } = await mountGestures('touch scroll');
      spreadTo4x();
      mock.inputs.length = 0;
      finger('down', 1, 100, 400);
      finger('down', 2, 200, 400);
      finger('down', 3, 380, 500);
      const before = picture();
      finger('up', 1, 100, 400);
      finger('move', 2, 200, 400);
      expect(picture()).toEqual(before);
      finger('move', 2, 210, 400);
      finger('move', 3, 390, 500);
      expect(picture()[0]).toBeCloseTo(before[0] + 10, 3);
      finger('up', 2, 210, 400);
      finger('up', 3, 390, 500);
      expect(mock.inputs).toEqual([]);
    });

    it('still pans with a mouse, which has no second finger', async () => {
      const { mock, stage, picture } = await mountGestures('classic drag', 'fill');
      const before = picture();
      for (const [type, clientX, buttons] of [
        ['pointerdown', 200, 1],
        ['pointermove', 250, 1],
        ['pointerup', 250, 0],
      ] as const) {
        act(() => {
          stage.dispatchEvent(
            new PointerEvent(type, {
              pointerId: 1,
              pointerType: 'mouse',
              buttons,
              clientX,
              clientY: 400,
              bubbles: true,
            })
          );
        });
      }
      expect(picture()[0]).toBeCloseTo(before[0] + 50, 3);
      expect(mock.inputs).toEqual([]);
    });
  });

  it('tells the phone user when the desktop refuses or loses a tap', async () => {
    addToast.mockClear();
    const { mock, stage } = await mountLive();
    const tap = async () => {
      await act(async () => {
        for (const type of ['pointerdown', 'pointerup']) {
          stage.dispatchEvent(new MouseEvent(type, { clientX: 200, clientY: 400, bubbles: true }));
        }
        await Promise.resolve();
      });
    };
    mock.api.input.mockResolvedValue({
      ok: false,
      error: 'Blocked remote input to 1Password',
      code: 'sensitive-target',
    } as never);
    await tap();
    expect(addToast).toHaveBeenLastCalledWith({
      type: 'error',
      title:
        "Password and system security windows can't be controlled remotely. Use the computer directly",
    });
    mock.api.input.mockRejectedValue(new Error('link lost'));
    await tap();
    expect(addToast).toHaveBeenLastCalledWith({
      type: 'error',
      title: "That didn't reach the remote computer. Please try again",
    });
  });

  it('blocks the browser page zoom while Ctrl+wheel zooms the picture', async () => {
    const { stage } = await mountLive();
    const wheel = (init: WheelEventInit) => {
      const ev = new WheelEvent('wheel', {
        clientX: 200,
        clientY: 400,
        deltaY: -100,
        bubbles: true,
        cancelable: true,
        ...init,
      });
      act(() => {
        stage.dispatchEvent(ev);
      });
      return ev;
    };
    expect(wheel({ ctrlKey: true }).defaultPrevented).toBe(true);
    expect(container.querySelector('[data-enso="screen-zoom-badge"]')?.textContent).toBe('1.5×');
  });

  it('clamps Ctrl+wheel zoom at 0.5×–4× and double-click resets to 1:1', async () => {
    const { mock, stage } = await mountLive();
    const wheel = (deltaY: number) =>
      act(() => {
        stage.dispatchEvent(
          new WheelEvent('wheel', {
            clientX: 200,
            clientY: 400,
            deltaY,
            ctrlKey: true,
            bubbles: true,
            cancelable: true,
          })
        );
      });
    const badge = () => container.querySelector('[data-enso="screen-zoom-badge"]');
    wheel(-10_000);
    expect(badge()?.textContent).toBe('4.0×');
    wheel(10_000);
    expect(badge()?.textContent).toBe('0.5×');

    const click = () =>
      act(() => {
        for (const [type, buttons] of [
          ['pointerdown', 1],
          ['pointerup', 0],
        ] as const) {
          stage.dispatchEvent(
            new PointerEvent(type, {
              pointerId: 1,
              pointerType: 'mouse',
              isPrimary: true,
              button: 0,
              buttons,
              clientX: 200,
              clientY: 400,
              bubbles: true,
            })
          );
        }
      });
    click();
    click();
    expect(badge()).toBeNull();
    expect(mock.inputs.some((input) => input.kind === 'doubleTap')).toBe(false);
  });

  async function settle() {
    await act(async () => {
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
    });
  }
  const find = (name: string) =>
    container.querySelector(`[data-enso="${name}"]`) as HTMLButtonElement | null;
  async function press(name: string) {
    act(() => find(name)?.click());
    await settle();
  }

  describe('trackpad moves', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    async function mountTrackpad() {
      const { mock, stage } = await mountLive();
      chooseTouchMode('trackpad');
      const finger = (type: 'down' | 'move' | 'up', x: number) =>
        act(() => {
          stage.dispatchEvent(
            new PointerEvent(`pointer${type}`, {
              pointerId: 1,
              pointerType: 'touch',
              clientX: x,
              clientY: 400,
              bubbles: true,
            })
          );
        });
      const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
      const moves = () =>
        mock.inputs.flatMap((cmd) => (cmd.kind === 'move' ? [Number(cmd.fx.toFixed(6))] : []));
      return { mock, finger, wait, moves };
    }

    it('brings the desktop cursor all the way when the finger stops without lifting', async () => {
      const { mock, finger, wait, moves } = await mountTrackpad();
      finger('down', 100);
      for (let i = 1; i <= 7; i += 1) {
        finger('move', 100 + i * 11);
        await wait(5);
      }
      await wait(100);
      const resting = moves().at(-1);
      finger('up', 177);
      await wait(400);
      finger('down', 100);
      finger('up', 100);
      const tap = mock.inputs.find((cmd) => cmd.kind === 'tap');
      expect(tap).toBeDefined();
      expect(resting).toBeCloseTo((tap as { fx: number }).fx, 6);
    });

    it('sends every screen refresh, so the desktop is at most one refresh behind', async () => {
      const { finger, wait, moves } = await mountTrackpad();
      finger('down', 100);
      for (let i = 1; i <= 12; i += 1) {
        finger('move', 100 + i * 12);
        await wait(16);
      }
      expect(moves()).toHaveLength(12);
    });

    it('does not pile up moves while the desktop is not answering', async () => {
      const { mock, finger, wait, moves } = await mountTrackpad();
      mock.api.input.mockImplementation((_sid: string, cmd: RemoteScreenInputCommand) => {
        mock.inputs.push(cmd);
        return new Promise(() => {}) as never;
      });
      finger('down', 100);
      for (let i = 1; i <= 100; i += 1) {
        finger('move', 100 + i * 2);
        await wait(16);
      }
      await wait(100);
      const sent = moves();
      expect(sent.length).toBeLessThanOrEqual(8 + Math.ceil((92 * 16) / 45) + 1);
      finger('up', 300);
      // 停发时攒着的最后位置，松手时补上
      expect(moves().length).toBeLessThanOrEqual(sent.length + 1);
      expect(moves().at(-1)).toBe(1);
    });

    it('sends the latest position before a key pressed mid-move', async () => {
      const { mock, finger, wait } = await mountTrackpad();
      await press('screen-keyboard-toggle');
      finger('down', 100);
      finger('move', 120);
      await wait(4);
      finger('move', 160);
      mock.inputs.length = 0;
      const esc = [...container.querySelectorAll('button')].find(
        (b) => b.textContent?.trim() === 'Esc'
      ) as HTMLButtonElement;
      act(() => esc.click());
      expect(mock.inputs.map((cmd) => cmd.kind)).toEqual(['move', 'key']);
      await wait(100);
      expect(mock.inputs).toHaveLength(2);
    });
  });

  it('merges fast finger moves into one scroll per frame without losing distance', async () => {
    vi.useFakeTimers();
    try {
      localStorage.setItem('enso-remote-screen-touch-scroll', 'true');
      const { mock, stage } = await mountLive();
      const fire = (type: string, clientY: number) =>
        act(() => {
          stage.dispatchEvent(new MouseEvent(type, { clientX: 200, clientY, bubbles: true }));
        });
      fire('pointerdown', 400);
      for (let i = 1; i <= 20; i += 1) fire('pointermove', 400 + i * 10);
      act(() => {
        vi.advanceTimersByTime(100);
      });
      const scrolls = mock.inputs.filter((cmd) => cmd.kind === 'scroll');
      expect(scrolls.length).toBeGreaterThan(0);
      expect(scrolls.length).toBeLessThanOrEqual(8);
      expect(scrolls.reduce((sum, cmd) => sum + cmd.dy, 0)).toBe(200 * 1.6);
    } finally {
      vi.useRealTimers();
    }
  });

  it('sends the distance a wheel burst collects instead of dropping the rest', async () => {
    vi.useFakeTimers();
    try {
      const { mock, stage } = await mountLive();
      act(() => {
        mock.emitFrame({
          sessionId: 'sess-1',
          seq: 1,
          sourceId: 'display:1',
          mimeType: 'image/jpeg',
          data: 'AAAA',
          width: 1600,
          height: 900,
          ts: 1,
        });
        container
          .querySelector('[data-enso="screen-jpeg-layer"]')
          ?.dispatchEvent(new Event('load'));
      });
      const wheel = (deltaY: number) =>
        act(() => {
          stage.dispatchEvent(
            new WheelEvent('wheel', {
              clientX: 200,
              clientY: 400,
              deltaY,
              bubbles: true,
              cancelable: true,
            })
          );
        });
      for (let i = 0; i < 10; i += 1) wheel(-50);
      act(() => {
        vi.advanceTimersByTime(20);
      });
      const scrolls = mock.inputs.filter((cmd) => cmd.kind === 'scroll');
      expect(scrolls.reduce((sum, cmd) => sum + cmd.dy, 0)).toBe(500);
    } finally {
      vi.useRealTimers();
    }
  });

  it('sends what the finger moved as soon as it lifts, and asks for a fresh frame', async () => {
    vi.useFakeTimers();
    try {
      localStorage.setItem('enso-remote-screen-touch-scroll', 'true');
      const { mock, stage } = await mountLive();
      const fire = (type: string, clientY: number) =>
        act(() => {
          stage.dispatchEvent(new MouseEvent(type, { clientX: 200, clientY, bubbles: true }));
        });
      fire('pointerdown', 400);
      fire('pointermove', 460);
      fire('pointermove', 500);
      const nudges = mock.api.nudge.mock.calls.length;
      fire('pointerup', 500);
      const scrolls = mock.inputs.filter((cmd) => cmd.kind === 'scroll');
      expect(scrolls.reduce((sum, cmd) => sum + cmd.dy, 0)).toBe(100 * 1.6);
      expect(mock.api.nudge.mock.calls.length).toBe(nudges + 1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('offers Fit again after leaving a fitted window, and re-reads window sizes after fitting', async () => {
    const { mock } = await mountLive();
    await press('screen-source-orb');
    const listed = mock.api.listSources.mock.calls.length;
    await press('app-library-fit-window:42');
    expect(mock.api.listSources.mock.calls.length).toBeGreaterThan(listed);
    await press('screen-source-orb');
    expect(find('app-library-fit-window:42')?.textContent).toBe('Restore');

    await press('app-library-display-display:1');
    await press('screen-source-orb');
    await press('app-library-window-window:42');
    await press('screen-source-orb');
    expect(find('app-library-fit-window:42')?.textContent).toBe('Fit');
  });

  it('forgets the fitted window when the session restarts on the same source', async () => {
    const { mock } = await mountLive();
    await press('screen-source-orb');
    await press('app-library-fit-window:42');
    mock.api.start.mockResolvedValue({
      ok: true,
      sessionId: 'sess-2',
      sourceId: 'window:42',
      width: 1000,
      height: 700,
    });
    act(() => {
      mock.emitEvent({ kind: 'stopped', sessionId: 'sess-1', reason: 'error' });
    });
    const reconnect = [...container.querySelectorAll('button')].find(
      (btn) => btn.textContent === 'Reconnect'
    );
    expect(reconnect).toBeDefined();
    act(() => reconnect?.click());
    await settle();
    await press('screen-source-orb');
    expect(find('app-library-fit-window:42')?.textContent).toBe('Fit');
  });

  it('keeps the Restore button when the host could not restore the window', async () => {
    const { mock } = await mountLive();
    await press('screen-source-orb');
    await press('app-library-fit-window:42');
    mock.api.restoreWindows.mockResolvedValue({ ok: false, error: 'busy' } as never);
    await press('screen-source-orb');
    await press('app-library-fit-window:42');
    expect(find('app-library-fit-window:42')?.textContent).toBe('Restore');
  });

  it('keeps the stream as large as the picture on the phone across quality, zoom and stage changes', async () => {
    vi.useFakeTimers();
    const stage = { width: 440, height: 600 };
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(
      () => new DOMRect(0, 0, stage.width, stage.height)
    );
    vi.stubGlobal('devicePixelRatio', 3);
    let resized = () => {};
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(cb: () => void) {
          resized = cb;
        }
        observe() {}
        disconnect() {}
      }
    );
    try {
      localStorage.setItem(
        'enso-remote-screen-quality',
        JSON.stringify({ maxWidth: 1280, maxHeight: 800, fps: 10, quality: 70 })
      );
      const mock = makeMockApi();
      const { video } = await mountLiveVideo(mock);
      const showVideo = async (width: number, height: number) => {
        Object.defineProperty(video, 'videoWidth', { configurable: true, value: width });
        Object.defineProperty(video, 'videoHeight', { configurable: true, value: height });
        await act(async () => {
          video.dispatchEvent(new Event('resize'));
          await vi.advanceTimersByTimeAsync(400);
        });
      };
      const asked = () => {
        const opts = mock.api.updateOptions.mock.lastCall?.[1] as {
          maxWidth: number;
          maxHeight: number;
        };
        return [opts.maxWidth, opts.maxHeight];
      };

      // The desktop window is portrait although the source list still says 1000x700
      await showVideo(507, 743);
      expect(asked()).toEqual([800, 1280]);

      const click = async (name: string) =>
        act(async () => {
          (container.querySelector(`[data-enso="${name}"]`) as HTMLButtonElement).click();
          await vi.advanceTimersByTimeAsync(400);
        });
      await click('screen-quality-toggle');
      await click('screen-preset-ultra');
      expect(asked()).toEqual([1232, 1808]);

      // 5% taller stage: less than the old 12% threshold
      stage.height = 632;
      act(() => resized());
      await act(async () => {
        await vi.advanceTimersByTimeAsync(400);
      });
      expect(asked()).toEqual([1296, 1904]);

      // Rotated phone
      stage.width = 900;
      stage.height = 300;
      act(() => resized());
      await act(async () => {
        await vi.advanceTimersByTimeAsync(400);
      });
      expect(asked()).toEqual([624, 912]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('sizes a reconnect by the source it returns to, not by the first display', async () => {
    vi.useFakeTimers();
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(
      new DOMRect(0, 0, 400, 800)
    );
    const mock = makeMockApi();
    window.electronAPI = {
      env: { platform: 'darwin' },
      remoteScreen: mock.api,
    } as unknown as Window['electronAPI'];
    mount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    act(() => {
      mock.emitEvent({
        kind: 'source-changed',
        sessionId: 'sess-1',
        sourceId: 'window:42',
        width: 1000,
        height: 700,
      });
      mock.emitEvent({
        kind: 'pulse',
        sessionId: 'sess-1',
        mode: 'jpeg',
        jpegSeq: 0,
        videoFrames: 0,
        ts: Date.now(),
      });
    });
    // The host goes silent, so the watchdog reconnects to the same window
    await act(async () => {
      await vi.advanceTimersByTimeAsync(12_000);
    });
    expect(mock.api.start).toHaveBeenLastCalledWith(
      expect.objectContaining({ sourceId: 'window:42', maxWidth: 400, maxHeight: 288 })
    );
  });

  it('hides window fit and close on hosts that do not support them', async () => {
    await mountLive({ platform: 'linux' });
    await press('screen-source-orb');
    expect(find('app-library-window-window:42')).not.toBeNull();
    expect(find('app-library-fit-window:42')).toBeNull();
    expect(find('app-library-close-window:42')).toBeNull();
  });

  function peerStats(framesDecoded: number, remoteType = 'host') {
    return [
      { id: 'in', type: 'inbound-rtp', kind: 'video', framesDecoded },
      { id: 't', type: 'transport', selectedCandidatePairId: 'pair' },
      { id: 'pair', type: 'candidate-pair', localCandidateId: 'l', remoteCandidateId: 'r' },
      { id: 'l', type: 'local-candidate', candidateType: 'host' },
      { id: 'r', type: 'remote-candidate', candidateType: remoteType },
    ];
  }

  async function mountLiveVideo(mock: ReturnType<typeof makeMockApi>) {
    window.electronAPI = {
      env: { platform: 'darwin' },
      remoteScreen: mock.api,
    } as unknown as Window['electronAPI'];
    mount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    await act(async () => {
      mock.emitEvent({ kind: 'webrtc-offer', sessionId: 'sess-1', sdp: 'v=0-offer' });
      await vi.advanceTimersByTimeAsync(0);
    });
    const peer = FakePeerConnection.instances.at(-1) as FakePeerConnection;
    const video = container.querySelector('[data-enso="screen-video-layer"]') as HTMLVideoElement;
    act(() => {
      peer.emitTrack();
      video.dispatchEvent(new Event('playing'));
    });
    return { peer, video };
  }

  const badge = () => container.querySelector('[data-enso="screen-link-badge"]');
  const banner = () => container.querySelector('[data-enso="screen-freeze-banner"]');

  let hostFrames = 0;
  async function pulseSeconds(
    mock: ReturnType<typeof makeMockApi>,
    seconds: number,
    each?: (n: number) => void
  ) {
    for (let n = 1; n <= seconds; n++) {
      each?.(n);
      hostFrames += 30;
      act(() =>
        mock.emitEvent({
          kind: 'pulse',
          sessionId: 'sess-1',
          mode: 'webrtc',
          jpegSeq: 0,
          videoFrames: hostFrames,
          ts: Date.now(),
        })
      );
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_000);
      });
      if (each) expect(banner()).toBeNull();
    }
  }

  it('stays quiet on iOS, where the video element reports 0 total frames while video plays', async () => {
    vi.useFakeTimers();
    const mock = makeMockApi();
    const { peer, video } = await mountLiveVideo(mock);
    video.getVideoPlaybackQuality = () => ({ totalVideoFrames: 0 }) as VideoPlaybackQuality;
    const signalsBefore = mock.signals.length;
    await pulseSeconds(mock, 20, (n) => {
      peer.stats = peerStats(n * 28);
    });
    expect(mock.signals.length).toBe(signalsBefore);
    expect(peer.closed).toBe(false);
  });

  it('rebuilds the video when video decoding really stops', async () => {
    vi.useFakeTimers();
    const mock = makeMockApi();
    const { peer } = await mountLiveVideo(mock);
    peer.stats = peerStats(100);
    const rebuilt = () =>
      mock.signals.some((s) => s.kind === 'downgrade' && s.reason === 'freeze-rebuild');
    await pulseSeconds(mock, 5);
    expect(rebuilt()).toBe(false);
    expect(banner()).toBeNull();
    await pulseSeconds(mock, 9);
    expect(rebuilt()).toBe(true);
  });

  it('does not warn or reconnect when the app comes back from the background', async () => {
    vi.useFakeTimers();
    const mock = makeMockApi();
    const { peer } = await mountLiveVideo(mock);
    await pulseSeconds(mock, 3, (n) => {
      peer.stats = peerStats(n * 28);
    });
    const starts = mock.api.start.mock.calls.length;
    vi.setSystemTime(Date.now() + 60_000);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    expect(banner()).toBeNull();
    expect(peer.closed).toBe(false);
    expect(mock.api.start.mock.calls.length).toBe(starts);
  });

  it('shows whether the video goes direct or through a relay', async () => {
    vi.useFakeTimers();
    const mock = makeMockApi();
    const { peer } = await mountLiveVideo(mock);
    peer.stats = peerStats(10);
    await pulseSeconds(mock, 1);
    expect(badge()?.textContent).toBe('WebRTC · Direct link');
    expect(badge()?.getAttribute('data-route')).toBe('direct');

    peer.stats = peerStats(20, 'relay');
    await pulseSeconds(mock, 1);
    expect(badge()?.textContent).toBe('WebRTC · Via relay');
  });

  it('shows the phone tunnel route while pictures come over the tunnel', async () => {
    const mock = makeMockApi();
    let publish: (status: unknown) => void = () => {};
    window.electronAPI = {
      env: { platform: 'darwin' },
      remoteScreen: mock.api,
      remote: {
        linkStatus: () => ({ state: 'online', transport: 'relay' }),
        onLinkStatus: (cb: (status: unknown) => void) => {
          publish = cb;
          return () => {};
        },
      },
    } as unknown as Window['electronAPI'];
    mount();
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(badge()?.textContent).toBe('Relay · Saver');
    act(() => publish({ state: 'online', transport: 'direct' }));
    expect(badge()?.textContent).toBe('JPEG · Direct link');
    act(() => publish({ state: 'offline', transport: 'direct' }));
    expect(badge()?.textContent).toBe('JPEG');
  });

  it('routes video and audio ontrack streams to separate muted video and dedicated audio elements', async () => {
    const mock = makeMockApi();
    window.electronAPI = {
      env: { platform: 'darwin' },
      remoteScreen: mock.api,
    } as unknown as Window['electronAPI'];

    class FakeMediaStream {
      tracks: Array<{ kind: string }> = [];
      getTracks() {
        return this.tracks;
      }
      addTrack(track: { kind: string }) {
        this.tracks.push(track);
      }
    }
    vi.stubGlobal('MediaStream', FakeMediaStream);
    try {
      mount();
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      await act(async () => {
        mock.emitEvent({ kind: 'webrtc-offer', sessionId: 'sess-1', sdp: 'v=0\r\n' });
        await Promise.resolve();
        await Promise.resolve();
      });
      const peer = FakePeerConnection.instances.at(-1);
      expect(peer).toBeDefined();
      const videoTrack = { kind: 'video' } as unknown as MediaStreamTrack;
      const audioTrack = { kind: 'audio' } as unknown as MediaStreamTrack;
      act(() => {
        peer!.ontrack?.({ streams: [{} as MediaStream], track: videoTrack });
        peer!.ontrack?.({ streams: [{} as MediaStream], track: audioTrack });
      });
      const video = container.querySelector('video') as HTMLVideoElement;
      const audio = container.querySelector(
        'audio[data-enso="screen-audio-layer"]'
      ) as HTMLAudioElement;
      expect(video.muted).toBe(true);
      expect((video.srcObject as unknown as FakeMediaStream).tracks.map((t) => t.kind)).toEqual([
        'video',
      ]);
      expect((audio.srcObject as unknown as FakeMediaStream).tracks.map((t) => t.kind)).toEqual([
        'audio',
      ]);
      expect(audio.muted).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('answers parallel audio-offer and routes its track to the dedicated audio element', async () => {
    localStorage.setItem('enso-remote-screen-remote-audio', 'true');
    const mock = makeMockApi();
    window.electronAPI = {
      env: { platform: 'darwin' },
      remoteScreen: mock.api,
    } as unknown as Window['electronAPI'];

    class FakeMediaStream {
      tracks: Array<{ kind: string }> = [];
      getTracks() {
        return this.tracks;
      }
      addTrack(track: { kind: string }) {
        this.tracks.push(track);
      }
    }
    vi.stubGlobal('MediaStream', FakeMediaStream);
    try {
      mount();
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      await act(async () => {
        mock.emitEvent({ kind: 'audio-offer', sessionId: 'sess-1', sdp: 'v=0\r\nm=audio 9\r\n' });
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(mock.signals).toContainEqual({
        kind: 'audio-answer',
        sessionId: 'sess-1',
        sdp: 'v=0-fake-answer',
      });
      const audioPeer = FakePeerConnection.instances.at(-1);
      const audioTrack = { kind: 'audio' } as unknown as MediaStreamTrack;
      act(() => {
        audioPeer!.ontrack?.({ streams: [{} as MediaStream], track: audioTrack });
      });
      const audio = container.querySelector(
        'audio[data-enso="screen-audio-layer"]'
      ) as HTMLAudioElement;
      expect((audio.srcObject as unknown as FakeMediaStream).tracks.map((t) => t.kind)).toEqual([
        'audio',
      ]);
      expect(audio.muted).toBe(false);
    } finally {
      localStorage.removeItem('enso-remote-screen-remote-audio');
      vi.unstubAllGlobals();
    }
  });

  it('re-applies fitted window state automatically after a background disconnect and reconnect', async () => {
    vi.useFakeTimers();
    const mock = makeMockApi({ platform: 'win32' });
    let nextSessionNum = 1;
    mock.api.start.mockImplementation(async (opts?: { sourceId?: string }) => ({
      ok: true,
      sessionId: `sess-${nextSessionNum++}`,
      sourceId: opts?.sourceId && opts.sourceId !== 'primary' ? opts.sourceId : 'display:1',
      width: 1440,
      height: 900,
    }));
    window.electronAPI = {
      env: { platform: 'darwin' },
      remoteScreen: mock.api,
    } as unknown as Window['electronAPI'];

    mount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    // Windows host now exposes window-fit controls in the source picker
    const sourceOrb = container.querySelector(
      '[data-enso="screen-source-orb"]'
    ) as HTMLButtonElement;
    await act(async () => {
      sourceOrb.click();
      await vi.advanceTimersByTimeAsync(0);
    });
    const fitBtn = container.querySelector(
      '[data-enso="app-library-fit-window:42"]'
    ) as HTMLButtonElement;
    expect(fitBtn).not.toBeNull();
    await act(async () => {
      fitBtn.click();
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(mock.api.fitWindow).toHaveBeenCalledTimes(1);
    expect(mock.api.fitWindow).toHaveBeenLastCalledWith(
      'sess-1',
      expect.objectContaining({ sourceId: 'window:42' })
    );

    // Simulate iOS backgrounding causing a reconnectable stop, then returning to foreground
    act(() => {
      mock.emitEvent({ kind: 'stopped', sessionId: 'sess-1', reason: 'client-stopped' });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(mock.api.start).toHaveBeenLastCalledWith(
      expect.objectContaining({ sourceId: 'window:42' })
    );
    expect(mock.api.fitWindow).toHaveBeenCalledTimes(2);
    expect(mock.api.fitWindow).toHaveBeenLastCalledWith(
      'sess-2',
      expect.objectContaining({ sourceId: 'window:42' })
    );
    await act(async () => {
      sourceOrb.click();
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(container.querySelector('[data-enso="app-library-fit-window:42"]')?.textContent).toBe(
      'Restore'
    );
  });

  it('shows a loading indicator while fitting a window and prompts driver install when Windows SudoVDA is missing', async () => {
    vi.useFakeTimers();
    let resolveFit!: (value: {
      ok: true;
      sourceId: string;
      width: number;
      height: number;
      zoomSteps: number;
    }) => void;
    const mock = makeMockApi({
      platform: 'win32',
      virtualDisplaySupported: false,
      virtualDisplaySetup: 'install-driver',
    });
    mock.api.fitWindow.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveFit = resolve;
        })
    );
    window.electronAPI = {
      env: { platform: 'darwin' },
      remoteScreen: mock.api,
    } as unknown as Window['electronAPI'];

    mount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    // Scale menu shows the Dedicated virtual screen entry with install guidance when SudoVDA is missing
    const scaleBtn = container.querySelector(
      '[data-enso="screen-scale-toggle"]'
    ) as HTMLButtonElement;
    await act(async () => {
      scaleBtn.click();
      await vi.advanceTimersByTimeAsync(0);
    });
    const vdBtn = container.querySelector(
      '[data-enso="screen-virtual-display-toggle"]'
    ) as HTMLButtonElement;
    expect(vdBtn).not.toBeNull();
    addToast.mockClear();
    await act(async () => {
      vdBtn.click();
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(mock.api.ensureVirtualDisplay).not.toHaveBeenCalled();
    expect(addToast).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'info',
        title: 'Dedicated virtual screen',
      })
    );

    // Clicking Fit displays the floating loading indicator until fitWindow resolves
    const sourceOrb = container.querySelector(
      '[data-enso="screen-source-orb"]'
    ) as HTMLButtonElement;
    await act(async () => {
      sourceOrb.click();
      await vi.advanceTimersByTimeAsync(0);
    });
    const fitBtn = container.querySelector(
      '[data-enso="app-library-fit-window:42"]'
    ) as HTMLButtonElement;
    await act(async () => {
      fitBtn.click();
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(container.querySelector('[data-enso="screen-window-fit-loading"]')).not.toBeNull();

    await act(async () => {
      resolveFit({ ok: true, sourceId: 'window:42', width: 480, height: 820, zoomSteps: 0 });
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(container.querySelector('[data-enso="screen-window-fit-loading"]')).toBeNull();
  });

  it('keeps or restores the virtual display on background auto-reconnect and supports creating it from the display strip', async () => {
    vi.useFakeTimers();
    const vdDisplay = {
      id: 'display:99',
      kind: 'display' as const,
      name: 'Display 2',
      width: 430,
      height: 932,
      x: 1920,
      y: 0,
      primary: false,
      scaleFactor: 2,
    };
    const mock = makeMockApi({ virtualDisplaySupported: true });
    let vdAliveOnHost = false;
    mock.api.listSources.mockImplementation(async () => ({
      enabled: true,
      inputEnabled: true,
      permissionGranted: true,
      platform: 'darwin',
      virtualDisplaySupported: true,
      virtualDisplaySourceId: vdAliveOnHost ? 'display:99' : null,
      displays: [
        {
          id: 'display:1',
          kind: 'display' as const,
          name: 'Display 1 (Primary)',
          width: 1920,
          height: 1080,
          x: 0,
          y: 0,
          primary: true,
          scaleFactor: 2,
        },
        ...(vdAliveOnHost ? [vdDisplay] : []),
      ],
      windows: [
        {
          id: 'window:42',
          kind: 'window' as const,
          name: 'Editor',
          app: 'Code',
          width: 1200,
          height: 800,
          x: 100,
          y: 100,
          primary: false as const,
        },
      ],
    }));
    let startSeq = 0;
    mock.api.start.mockImplementation(async (opts?: { sourceId?: string }) => {
      startSeq += 1;
      const sourceId = opts?.sourceId === 'display:99' ? 'display:99' : 'display:1';
      return {
        ok: true as const,
        sessionId: `sess-${startSeq}`,
        sourceId,
        width: sourceId === 'display:99' ? 430 : 1280,
        height: sourceId === 'display:99' ? 932 : 720,
      };
    });
    mock.api.ensureVirtualDisplay.mockImplementation(async () => {
      vdAliveOnHost = true;
      return {
        ok: true as const,
        displayId: 99,
        sourceId: 'display:99',
        width: 430,
        height: 932,
      };
    });
    mock.api.destroyVirtualDisplay.mockImplementation(async () => {
      vdAliveOnHost = false;
      return { ok: true as const };
    });
    window.electronAPI = {
      env: { platform: 'darwin' },
      remoteScreen: mock.api,
    } as unknown as Window['electronAPI'];

    mount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    // Open Displays & Windows and create virtual screen from the display strip
    const sourceOrb = container.querySelector(
      '[data-enso="screen-source-orb"]'
    ) as HTMLButtonElement;
    await act(async () => {
      sourceOrb.click();
      await vi.advanceTimersByTimeAsync(0);
    });
    const addVdBtn = container.querySelector(
      '[data-enso="app-library-virtual-display-add"]'
    ) as HTMLButtonElement;
    expect(addVdBtn).not.toBeNull();
    await act(async () => {
      addVdBtn.click();
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(mock.api.ensureVirtualDisplay).toHaveBeenCalledTimes(1);
    expect(
      container.querySelector('[data-enso="app-library-virtual-display-close"]')
    ).not.toBeNull();

    // Case 1: iOS background -> host suspends stream but keeps virtual display in grace window
    mock.api.start.mockClear();
    mock.api.ensureVirtualDisplay.mockClear();
    act(() => {
      mock.emitEvent({ kind: 'stopped', sessionId: 'sess-1', reason: 'client-stopped' });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(mock.api.start).toHaveBeenCalledWith(
      expect.objectContaining({ sourceId: 'display:99' })
    );
    expect(mock.api.ensureVirtualDisplay).not.toHaveBeenCalled();

    // Case 2: host grace window expired -> virtual display gone on host, auto-reconnect recreates it
    vdAliveOnHost = false;
    mock.api.start.mockClear();
    mock.api.ensureVirtualDisplay.mockClear();
    act(() => {
      mock.emitEvent({ kind: 'stopped', sessionId: 'sess-2', reason: 'client-stopped' });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(mock.api.start).toHaveBeenCalledWith(expect.objectContaining({ sourceId: 'primary' }));
    expect(mock.api.ensureVirtualDisplay).toHaveBeenCalledTimes(1);
  });
});
