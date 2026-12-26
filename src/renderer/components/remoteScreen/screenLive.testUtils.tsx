import type {
  RemoteScreenDisplay,
  RemoteScreenEvent,
  RemoteScreenFrame,
  RemoteScreenInputCommand,
  RemoteScreenSourceList,
  RemoteScreenStartOptions,
  RemoteScreenStartResult,
  RemoteScreenStreamOptions,
} from '@shared/computer/remoteScreen';
import { REMOTE_LOCAL_IMAGE_PREFIX_KEY } from '@shared/localImage';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { vi } from 'vitest';
import { ScreenLiveView } from './ScreenLiveView';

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
  let emitEvent: (event: RemoteScreenEvent) => void = () => {};
  let emitFrame: (frame: RemoteScreenFrame) => void = () => {};
  let emitLink: (status: { state: string; transport: string }) => void = () => {};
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
    signal: vi.fn(ok),
    input: vi.fn(async (_sid: string, command: RemoteScreenInputCommand) => {
      inputs.push(command);
      return { ok: true as const };
    }),
    onFrame: vi.fn((cb: typeof emitFrame) => {
      emitFrame = cb;
      return () => {};
    }),
    onEvent: vi.fn((cb: typeof emitEvent) => {
      emitEvent = cb;
      return () => {};
    }),
  };
  window.electronAPI = { remoteScreen: api } as unknown as Window['electronAPI'];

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
  return {
    api,
    sources,
    inputs,
    settle,
    find,
    get,
    leave,
    event: (event: RemoteScreenEvent) => act(() => emitEvent(event)),
    frame: (sessionId: string, seq: number) =>
      act(() =>
        emitFrame({
          sessionId,
          seq,
          sourceId: 'display:1',
          mimeType: 'image/jpeg',
          data: 'AAAA',
          width: 1600,
          height: 900,
          ts: 0,
        })
      ),
    /** 从手机壳里打开，手机和电脑之间走这条线路；进入控屏前调用 */
    openInShell(transport: 'relay' | 'direct') {
      let status = { state: 'online', transport: transport as string };
      emitLink = (next) => {
        status = next;
      };
      window.electronAPI = {
        remoteScreen: api,
        remote: {
          linkStatus: () => status,
          onLinkStatus: (cb: typeof emitLink) => {
            emitLink = cb;
            return () => {};
          },
        },
      } as unknown as Window['electronAPI'];
    },
    async link(transport: 'relay' | 'direct', state = 'online') {
      act(() => emitLink({ state, transport }));
      await settle();
    },
    /** 退出控屏后重新进来 */
    async enter() {
      leave();
      container = document.createElement('div');
      document.body.appendChild(container);
      root = createRoot(container);
      act(() =>
        root?.render(
          <ScreenLiveView
            minimized={false}
            onMinimize={() => {}}
            onExpand={() => {}}
            onClose={() => {}}
          />
        )
      );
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
    lastStart(): RemoteScreenStartOptions {
      const call = api.start.mock.lastCall;
      if (!call) throw new Error('The computer was never asked for a stream');
      return call[0];
    },
  };
}
