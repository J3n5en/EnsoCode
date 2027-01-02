// 独立远程控屏窗口的页面：挂真实 ScreenLiveView（chrome="window"），remoteScreen / window API 都是假的。
// 假桌面图用画布现画，不读真实屏幕；窗口的 最小化/最大化/关闭 经 IPC 交给 host.ts 的真 BrowserWindow。
// ?mode=main 时改挂真实 App 当主窗口：独立窗口开着（isRemoteScreenOpen=true），主界面应照常可用。
import { createRoot } from 'react-dom/client';
import { markTouchGuideSeen } from '@/components/remoteScreen/touchGuideSeen';

type Listener = (value: never) => void;

const { ipcRenderer } = (
  window as unknown as {
    require(name: string): {
      ipcRenderer: {
        invoke(channel: string, ...args: unknown[]): Promise<unknown>;
        send(channel: string, ...args: unknown[]): void;
        on(channel: string, listener: (event: unknown, value: never) => void): void;
      };
    };
  }
).require('electron');

const platform = new URLSearchParams(location.search).get('platform') ?? 'darwin';

const listeners = new Map<string, Set<Listener>>();
const subscribe = (channel: string) => (callback: Listener) => {
  let set = listeners.get(channel);
  if (!set) {
    set = new Set();
    listeners.set(channel, set);
  }
  set.add(callback);
  return () => set?.delete(callback);
};
const emit = (channel: string, value: unknown) => {
  for (const callback of [...(listeners.get(channel) ?? [])]) callback(value as never);
};
ipcRenderer.on('verify:event', (_event, value) => emit('event', value));
ipcRenderer.on('verify:frame', (_event, value) => emit('frame', value));

/** 假桌面：渐变底 + 两个窗口 + 任务栏，1024×640，够截图看清画面 */
function drawDesktop(): { data: string; width: number; height: number } {
  const canvas = document.createElement('canvas');
  canvas.width = 1024;
  canvas.height = 640;
  const x = canvas.getContext('2d');
  if (!x) return { data: '', width: 1024, height: 640 };
  const sky = x.createLinearGradient(0, 0, 1024, 640);
  sky.addColorStop(0, '#101826');
  sky.addColorStop(0.55, '#243b55');
  sky.addColorStop(1, '#0b1018');
  x.fillStyle = sky;
  x.fillRect(0, 0, 1024, 640);
  x.fillStyle = 'rgba(255,255,255,0.05)';
  x.beginPath();
  x.arc(180, 150, 150, 0, Math.PI * 2);
  x.fill();
  x.beginPath();
  x.arc(880, 520, 210, 0, Math.PI * 2);
  x.fill();
  const windowBox = (
    bx: number,
    by: number,
    bw: number,
    bh: number,
    title: string,
    lines: string[]
  ) => {
    x.fillStyle = 'rgba(12,16,24,0.88)';
    x.strokeStyle = 'rgba(255,255,255,0.14)';
    x.lineWidth = 1;
    x.beginPath();
    x.roundRect(bx, by, bw, bh, 10);
    x.fill();
    x.stroke();
    x.fillStyle = 'rgba(255,255,255,0.10)';
    x.fillRect(bx, by, bw, 30);
    x.fillStyle = 'rgba(255,255,255,0.82)';
    x.font = '600 13px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif';
    x.fillText(title, bx + 12, by + 20);
    x.font = '12px Menlo, monospace';
    x.fillStyle = 'rgba(190,225,255,0.78)';
    for (let i = 0; i < lines.length; i += 1) x.fillText(lines[i], bx + 14, by + 54 + i * 20);
  };
  windowBox(60, 64, 470, 250, 'EnsoCode — main', [
    '$ corepack pnpm dev',
    '  vite ready in 412 ms',
    '  renderer http://localhost:5173',
    '  main out/main/index.js',
  ]);
  windowBox(556, 214, 404, 300, 'Terminal — zsh', [
    'git status --short',
    ' M src/renderer/App.tsx',
    '?? remote-screen-window',
    '$ corepack pnpm typecheck',
  ]);
  x.fillStyle = 'rgba(8,12,18,0.9)';
  x.fillRect(0, 596, 1024, 44);
  x.fillStyle = 'rgba(255,255,255,0.55)';
  for (let i = 0; i < 6; i += 1) {
    x.beginPath();
    x.roundRect(18 + i * 46, 606, 32, 24, 6);
    x.fill();
  }
  return {
    data: canvas.toDataURL('image/jpeg', 0.86).split(',')[1] ?? '',
    width: 1024,
    height: 640,
  };
}

const sessionId = 'verify-session';
const ok = async () => ({ ok: true as const });
const remoteScreen = {
  listSources: async () => ({
    enabled: true,
    platform,
    permissionGranted: true,
    inputEnabled: true,
    displays: [
      {
        kind: 'display',
        id: 'display:1',
        name: 'Built-in Display',
        width: 1024,
        height: 640,
        x: 0,
        y: 0,
        scaleFactor: 2,
        primary: true,
      },
      {
        kind: 'display',
        id: 'display:2',
        name: 'Studio Display',
        width: 2560,
        height: 1440,
        x: 1024,
        y: 0,
        scaleFactor: 2,
        primary: false,
      },
    ],
    windows: [],
  }),
  start: async () => {
    const picture = drawDesktop();
    setTimeout(() => {
      emit('event', {
        kind: 'started',
        sessionId,
        sourceId: 'display:1',
        width: picture.width,
        height: picture.height,
        mode: 'jpeg',
      });
      emit('frame', {
        sessionId,
        seq: 1,
        sourceId: 'display:1',
        mimeType: 'image/jpeg',
        data: picture.data,
        width: picture.width,
        height: picture.height,
        ts: Date.now(),
      });
    }, 40);
    return {
      ok: true as const,
      sessionId,
      sourceId: 'display:1',
      width: 1024,
      height: 640,
    };
  },
  stop: ok,
  switchSource: async (_sid: string, sourceId: string) => ({
    ok: true as const,
    sourceId,
    width: 2560,
    height: 1440,
  }),
  updateOptions: async () => ({
    ok: true as const,
    width: 1024,
    height: 640,
    fps: 30,
    quality: 72,
  }),
  nudge: ok,
  fitWindow: async (_sid: string, opts: { sourceId: string }) => ({
    ok: true as const,
    sourceId: opts.sourceId,
    width: 480,
    height: 820,
    zoomSteps: 0,
  }),
  restoreWindows: ok,
  listApps: async () => ({ ok: true as const, apps: [] }),
  closeWindow: ok,
  ensureVirtualDisplay: async () => ({
    ok: true as const,
    displayId: 99,
    sourceId: 'display:99',
    width: 430,
    height: 932,
  }),
  destroyVirtualDisplay: ok,
  moveWindowToVirtualDisplay: ok,
  ack: () => {},
  signal: ok,
  input: ok,
  tappedInput: async () => ({ editable: false }),
  lockInput: async () => ({ ok: true as const, attemptsRemaining: 2 }),
  lockServiceStatus: async () => 'unsupported',
  changeLockService: async () => ({ ok: false as const, reason: 'unsupported' as const }),
  onFrame: subscribe('frame'),
  onEvent: subscribe('event'),
};

const call = (channel: string) => () => ipcRenderer.invoke('verify:window', channel);
const listen = (channel: string) => (callback: (value: boolean) => void) => {
  ipcRenderer.on(channel, (_event, value) => callback(value as unknown as boolean));
  return () => {};
};
const windowApi = {
  minimize: call('minimize'),
  maximize: call('maximize'),
  close: call('close'),
  isMaximized: () => ipcRenderer.invoke('verify:window', 'isMaximized') as Promise<boolean>,
  isFullScreen: () => ipcRenderer.invoke('verify:window', 'isFullScreen') as Promise<boolean>,
  toggleFullScreen: call('toggleFullScreen'),
  onMaximizedChange: listen('verify:maximized'),
  onFullScreenChange: listen('verify:fullscreen'),
};

/**
 * 主窗口模式：真 App + 假 API。节点层刷新时独立窗口还开着（isRemoteScreenOpen=true），
 * 主界面应当就是平时的 EnsoCode，只有侧栏入口带一个小圆点。
 */
declare global {
  interface Window {
    /** 假 API 收下的调用，host.ts 用来断言「点入口＝聚焦独立窗口」 */
    __verifyCalls: string[];
    __verifySettings: typeof import('@/stores/settings').useSettingsStore;
    __verifyEmbedded: () => void;
  }
}

async function mount(main: boolean): Promise<void> {
  const calls: string[] = [];
  window.__verifyCalls = calls;
  const pending = () => new Promise<never>(() => {});
  const namespace = (overrides: Record<string, unknown> = {}) =>
    new Proxy(overrides, {
      get: (target, key) =>
        key in target
          ? target[key as string]
          : String(key).startsWith('on')
            ? () => () => {}
            : () => pending(),
    });
  const api: Record<string, unknown> = {
    env: { platform, isPackaged: false },
    settings: namespace({
      read: async () => ({
        'enso-settings': { state: { theme: 'dark', uiStyle: 'liquid-glass' } },
      }),
      writeKey: ok,
    }),
    // RemoteApi（浏览器客户端桥）在场：App 才认为是节点层，侧栏才出现远程桌面入口
    remote: {
      isLeader: () => true,
      onLeaderChanged: () => () => {},
      upload: async () => null,
      localImagePrefix: '',
      nativePlatform: platform,
      zoomFactor: () => 1,
    },
    remoteScreen,
    window: namespace({
      ...windowApi,
      setTitleBarAppearance: async () => ({ ok: true }),
      refreshDragRegions: async () => {},
      // 主界面缩放横幅：假 API 不能返回 Promise，否则横幅写成 [object Promise]
      getZoomPercent: () => 100,
      resetZoom: async () => {},
      openRemoteScreen: async () => {
        calls.push('openRemoteScreen');
        return true;
      },
      closeRemoteScreen: async () => {
        calls.push('closeRemoteScreen');
      },
      // 独立窗口已经开着
      isRemoteScreenOpen: async () => true,
      onRemoteScreenClosed: () => () => {},
    }),
  };
  (window as unknown as { electronAPI: unknown }).electronAPI = new Proxy(api, {
    get: (target, key) => {
      if (!(key in target)) target[key as string] = namespace();
      return target[key as string];
    },
  });
  localStorage.clear();
  for (const mode of ['touch', 'trackpad', 'pointer'] as const) markTouchGuideSeen(mode);
  const root = createRoot(document.getElementById('root') as HTMLElement);
  if (!main) {
    const { useSettingsStore } = await import('@/stores/settings');
    window.__verifySettings = useSettingsStore;
    const { RemoteScreenWindowRoot } = await import(
      '@/components/remoteScreen/RemoteScreenWindowRoot'
    );
    root.render(<RemoteScreenWindowRoot />);
    return;
  }
  // App 的模块链在 import 时就会读 window.electronAPI，假 API 必须先就位
  const { default: App } = await import('@/App');
  const { useRemoteScreenStore } = await import('@/stores/remoteScreen');
  const { closeSettings } = await import('@/stores/appView');
  window.__verifyEmbedded = () => {
    closeSettings();
    useRemoteScreenStore.setState({ view: 'expanded' });
  };
  root.render(<App />);
}

void mount(new URLSearchParams(location.search).get('mode') === 'main').catch((error) =>
  console.error(error.stack)
);
