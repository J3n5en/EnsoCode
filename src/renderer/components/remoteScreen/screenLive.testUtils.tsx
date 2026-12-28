import type {
  RemoteScreenDisplay,
  RemoteScreenEvent,
  RemoteScreenFrame,
  RemoteScreenInputCommand,
  RemoteScreenLockInputResult,
  RemoteScreenSignalToHost,
  RemoteScreenSimpleResult,
  RemoteScreenSourceList,
  RemoteScreenStartOptions,
  RemoteScreenStartResult,
  RemoteScreenStreamOptions,
} from '@shared/computer/remoteScreen';
import type { RemoteScreenPointerMode } from '@shared/computer/screenTouchGesture';
import { REMOTE_LOCAL_IMAGE_PREFIX_KEY } from '@shared/localImage';
import type { RemoteLinkStatus } from '@shared/remoteBridge';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { vi } from 'vitest';
import { ScreenLiveView } from './ScreenLiveView';
import { markTouchGuideSeen } from './touchGuideSeen';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

export function display(n: number): RemoteScreenDisplay {
  return {
    kind: 'display',
    id: `display:${n}`,
    name: `Display ${n}`,
    width: 1600,
    height: 900,
    x: (n - 1) * 1600,
    y: 0,
    scaleFactor: 2,
    primary: n === 1,
  };
}

/** 手机壳里当前打开的是哪台电脑；null 表示不在手机壳里 */
export function openComputer(pairId: string | null): void {
  const scope = globalThis as Record<string, unknown>;
  if (pairId === null) delete scope[REMOTE_LOCAL_IMAGE_PREFIX_KEY];
  else scope[REMOTE_LOCAL_IMAGE_PREFIX_KEY] = `/desk/li/${encodeURIComponent(pairId)}/`;
}

/** 三种触控方式的说明都看过了，进控屏时不会自动弹出来 */
export function skipTouchGuides(): void {
  for (const mode of ['touch', 'trackpad', 'pointer'] as const) markTouchGuideSeen(mode);
}

/** 一台假电脑加一部手机：记下电脑收到的开流、改画质和输入 */
export function createScreenHarness() {
  const sources: RemoteScreenSourceList = {
    enabled: true,
    platform: 'darwin',
    permissionGranted: true,
    inputEnabled: true,
    virtualDisplaySupported: true,
    displays: [display(1), display(2)],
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
  };
  const inputs: RemoteScreenInputCommand[] = [];
  const lockInputs: RemoteScreenInputCommand[] = [];
  let emitEvent: (event: RemoteScreenEvent) => void = () => {};
  let emitFrame: (frame: RemoteScreenFrame) => void = () => {};
  let emitLink: (status: RemoteLinkStatus) => void = () => {};
  let linkStatus = { state: 'online', transport: 'relay' } as RemoteLinkStatus;
  let sessions = 0;
  const switched = async (_sid: string, sourceId: string) => ({
    ok: true as const,
    sourceId: sourceId === 'primary' ? 'display:1' : sourceId,
    width: 1600,
    height: 900,
  });
  const ok = async () => ({ ok: true as const });
  const api = {
    listSources: vi.fn(async () => structuredClone(sources)),
    start: vi.fn(async (opts: RemoteScreenStartOptions): Promise<RemoteScreenStartResult> => {
      sessions += 1;
      return { ...(await switched('', opts.sourceId)), sessionId: `s${sessions}` };
    }),
    stop: vi.fn(ok),
    switchSource: vi.fn(switched),
    updateOptions: vi.fn(async (_sid: string, opts: RemoteScreenStreamOptions) => ({
      ok: true as const,
      width: 1280,
      height: 720,
      fps: opts.fps,
      quality: opts.quality,
    })),
    nudge: vi.fn(ok),
    fitWindow: vi.fn(async (_sid: string, opts: { sourceId: string }) => ({
      ok: true as const,
      sourceId: opts.sourceId,
      width: 480,
      height: 820,
      zoomSteps: 0,
    })),
    restoreWindows: vi.fn(ok),
    listApps: vi.fn(async () => ({ ok: true as const, apps: [] })),
    closeWindow: vi.fn(ok),
    ensureVirtualDisplay: vi.fn(async () => ({
      ok: true as const,
      displayId: 99,
      sourceId: 'display:99',
      width: 430,
      height: 932,
    })),
    ack: vi.fn(),
    signal: vi.fn(
      async (_signal: RemoteScreenSignalToHost): Promise<RemoteScreenSimpleResult> => ({
        ok: true,
      })
    ),
    input: vi.fn(async (_sid: string, command: RemoteScreenInputCommand) => {
      inputs.push(command);
      return { ok: true as const };
    }),
    lockInput: vi.fn(
      async (
        _sid: string,
        command: RemoteScreenInputCommand
      ): Promise<RemoteScreenLockInputResult> => {
        lockInputs.push(command);
        return { ok: true, attemptsRemaining: 2 };
      }
    ),
    onFrame: vi.fn((cb: typeof emitFrame) => {
      emitFrame = cb;
      return () => {};
    }),
    onEvent: vi.fn((cb: typeof emitEvent) => {
      emitEvent = cb;
      return () => {};
    }),
  };
  const remote = {
    linkStatus: () => linkStatus,
    onLinkStatus: (cb: typeof emitLink) => {
      emitLink = cb;
      return () => {};
    },
  };
  let emitMaximized: (value: boolean) => void = () => {};
  let emitFullscreen: (value: boolean) => void = () => {};
  const windowApi = {
    minimize: vi.fn(async () => {}),
    maximize: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
    isMaximized: vi.fn(async () => false),
    isFullScreen: vi.fn(async () => false),
    toggleFullScreen: vi.fn(async () => {}),
    onMaximizedChange: vi.fn((cb: (value: boolean) => void) => {
      emitMaximized = cb;
      return () => {};
    }),
    onFullScreenChange: vi.fn((cb: (value: boolean) => void) => {
      emitFullscreen = cb;
      return () => {};
    }),
    openRemoteScreen: vi.fn(async () => true),
    closeRemoteScreen: vi.fn(async () => {}),
    isRemoteScreenOpen: vi.fn(async () => false),
    onRemoteScreenClosed: vi.fn(() => () => {}),
  };
  window.electronAPI = {
    remoteScreen: api,
    remote,
    window: windowApi,
    env: { platform: 'darwin' },
  } as unknown as Window['electronAPI'];

  let container = document.createElement('div');
  let root: Root | null = null;
  const settle = () =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
  const find = (name: string) => container.querySelector<HTMLElement>(`[data-enso="${name}"]`);
  const get = (name: string) => {
    const el = find(name);
    if (!el) throw new Error(`No [data-enso="${name}"] on screen`);
    return el;
  };
  const leave = () => {
    act(() => root?.unmount());
    root = null;
    container.remove();
  };
  const onMinimize = vi.fn();
  const onClose = vi.fn();
  const onExpand = vi.fn();
  const render = (minimized: boolean, chrome: 'embedded' | 'window' = 'embedded') =>
    act(() =>
      root?.render(
        <ScreenLiveView
          chrome={chrome}
          minimized={minimized}
          onMinimize={onMinimize}
          onExpand={onExpand}
          onClose={onClose}
        />
      )
    );
  return {
    api,
    window: windowApi,
    onMinimize,
    onClose,
    onExpand,
    sources,
    inputs,
    lockInputs,
    settle,
    find,
    get,
    leave,
    event: (event: RemoteScreenEvent) => act(() => emitEvent(event)),
    frame: (frame: RemoteScreenFrame) => act(() => emitFrame(frame)),
    /** 手机到电脑的链路变化 */
    link(patch: Partial<RemoteLinkStatus>) {
      linkStatus = { ...linkStatus, ...patch };
      act(() => emitLink(linkStatus));
    },
    /** 退出控屏后重新进来 */
    async enter() {
      leave();
      container = document.createElement('div');
      document.body.appendChild(container);
      root = createRoot(container);
      render(false);
      await settle();
    },
    /** 独立无边框窗口（顶栏即标题栏） */
    async enterWindow() {
      leave();
      container = document.createElement('div');
      document.body.appendChild(container);
      root = createRoot(container);
      render(false, 'window');
      await settle();
    },
    /** 模拟所在系统窗口的最大化/全屏状态推送 */
    maximized(value: boolean) {
      act(() => emitMaximized(value));
    },
    fullscreen(value: boolean) {
      act(() => emitFullscreen(value));
    },
    /** 收成右下角小窗 */
    async minimize() {
      render(true);
      await settle();
    },
    /** 从小窗展开回全屏 */
    async expand() {
      render(false);
      await settle();
    },
    async click(name: string) {
      act(() => get(name).click());
      await settle();
    },
    async clickText(inside: string, text: string) {
      const button = [...get(inside).querySelectorAll('button')].find(
        (el) => el.textContent?.trim() === text
      );
      if (!button) throw new Error(`No "${text}" button in ${inside}`);
      act(() => button.click());
      await settle();
    },
    /** 从工具栏的「触控方式」换模式，再点「知道了」 */
    async touchMode(mode: RemoteScreenPointerMode) {
      for (const name of ['touch-toggle', `touch-mode-${mode}`, 'touch-guide-done']) {
        act(() => get(`screen-${name}`).click());
        await settle();
      }
    },
    lastStart(): RemoteScreenStartOptions {
      const call = api.start.mock.lastCall;
      if (!call) throw new Error('The computer was never asked for a stream');
      return call[0];
    },
  };
}
