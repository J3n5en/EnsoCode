import type { RemoteScreenEvent } from '@shared/computer/remoteScreen';
import { parseRemoteScreenInputCommand } from '@shared/computer/remoteScreen';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** 1001×1001 的 Windows 桌面，归一化坐标乘 1000 正好是像素；记下 SendInput 真正收到的鼠标事件 */
const os = vi.hoisted(() => ({
  windows: [] as Array<{ hwnd: number; pid: number; title: string; rect: number[] }>,
  processes: new Map<number, string>(),
  mouse: [] as Array<{ at: number; what: string; x: number; y: number }>,
  /** 锁屏时系统不收普通进程的输入 */
  blocked: false,
}));

vi.mock('electron', () => ({
  desktopCapturer: { getSources: async () => [] },
  screen: {
    getAllDisplays: () => [
      { id: 1, bounds: { x: 0, y: 0, width: 1001, height: 1001 }, scaleFactor: 1 },
    ],
    dipToScreenRect: (_window: unknown, rect: unknown) => rect,
  },
  shell: {},
  clipboard: {},
}));
vi.mock('./axWorkerThread?modulePath', () => ({ default: '/tmp/ax-worker.js' }));
vi.mock('koffi', () => {
  const at = (hwnd: number) => os.windows.find((item) => item.hwnd === Number(hwnd));
  const METRICS: Record<number, number> = { 78: 1001, 79: 1001 };
  const fns: Record<string, (...args: never[]) => unknown> = {
    EnumWindows: (cb: (hwnd: number) => number) => {
      for (const { hwnd } of os.windows) cb(hwnd);
      return 1;
    },
    IsWindow: () => 1,
    IsWindowVisible: () => 1,
    GetAncestor: (hwnd: number) => hwnd,
    GetWindowTextLengthW: (hwnd: number) => at(hwnd)?.title.length ?? 0,
    GetWindowTextW: (hwnd: number, buf: Buffer) => buf.write(at(hwnd)?.title ?? '', 'utf16le'),
    GetWindowRect: (hwnd: number, buf: Buffer) => {
      at(hwnd)?.rect.forEach((value, index) => {
        buf.writeInt32LE(value, index * 4);
      });
      return 1;
    },
    GetWindowThreadProcessId: (hwnd: number, buf: Buffer | null) => {
      buf?.writeUInt32LE(at(hwnd)?.pid ?? 0, 0);
      return 1;
    },
    GetForegroundWindow: () => os.windows[0]?.hwnd ?? 0,
    WindowFromPoint: (packed: bigint) => {
      const x = Number(BigInt.asIntN(32, packed));
      const y = Number(BigInt.asIntN(32, packed >> 32n));
      return (
        os.windows.find(({ rect }) => x >= rect[0] && y >= rect[1] && x < rect[2] && y < rect[3])
          ?.hwnd ?? 0
      );
    },
    OpenProcess: (_access: number, _inherit: number, pid: number) => pid,
    QueryFullProcessImageNameW: (pid: number, _flags: number, buf: Buffer, size: Buffer) => {
      const name = os.processes.get(pid) ?? '';
      buf.write(name, 'utf16le');
      size.writeUInt32LE(name.length, 0);
      return 1;
    },
    SendInput: (count: number, buf: Buffer) => {
      if (os.blocked) return 0;
      for (let i = 0; i < count * 40; i += 40) {
        const flags = buf.readUInt32LE(i + 20);
        os.mouse.push({
          at: Date.now(),
          what: flags & 2 ? 'down' : flags & 4 ? 'up' : 'move',
          x: Math.round((buf.readInt32LE(i + 8) * 1000) / 65535),
          y: Math.round((buf.readInt32LE(i + 12) * 1000) / 65535),
        });
      }
      return count;
    },
    GetSystemMetrics: (index: number) => METRICS[index] ?? 0,
  };
  return {
    default: {
      load: (dll: string) => {
        if (dll.startsWith('dwm')) throw new Error('no dwm');
        return { func: (name: string) => fns[name] ?? (() => 0) };
      },
      proto: () => 0,
      pointer: () => 0,
      register: (fn: unknown) => fn,
      unregister: () => {},
    },
  };
});

import type { DesktopBackend } from './backend';
import type { CaptureDriver } from './remoteScreenCapture';
import { RemoteScreenController } from './remoteScreenController';

async function windowsBackend(): Promise<DesktopBackend> {
  const previous = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
  try {
    const { WindowsDesktopBackend } = await import('./win32');
    const backend = new WindowsDesktopBackend();
    await backend.windows();
    return backend;
  } finally {
    if (previous) Object.defineProperty(process, 'platform', previous);
  }
}

async function connect() {
  const backend = await windowsBackend();
  const events: RemoteScreenEvent[] = [];
  const leases = new Set<string>();
  const nothing = async () => undefined;
  const driver: CaptureDriver = {
    start: nothing,
    switchSource: nothing,
    updateOptions: nothing,
    ack: () => {},
    nudge: nothing,
    requestWebRtcOffer: nothing,
    setWebRtcAnswer: nothing,
    addWebRtcIce: nothing,
    confirmWebRtcVideo: () => {},
    downgradeWebRtc: () => {},
    stop: () => {},
    dispose: () => {},
  };
  /** 锁屏服务收到的按键 */
  const lockKeys: unknown[] = [];
  const controller = new RemoteScreenController({
    isLockViewEnabled: () => true,
    isLockInputEnabled: () => true,
    pressLockKey: async (command, stillLocked) => {
      if (stillLocked()) lockKeys.push(command);
      return { sent: stillLocked() };
    },
    isEnabled: () => true,
    getBackend: () => backend,
    acquireForegroundLease: async (owner) => void leases.add(owner),
    releaseForegroundLease: (owner) => void leases.delete(owner),
    checkCapturePermission: async () => true,
    primaryDisplayId: () => '1',
    resolveMediaSourceId: async (source) => source.id,
    createCaptureDriver: () => driver,
    banner: { show: nothing, hide: () => {}, dispose: () => {}, setIgnoreMouseEvents: () => {} },
    idleTimeoutMs: 0,
    windowFitLedgerPath: () => '/nonexistent/ledger.json',
    displayWorkArea: () => null,
  });
  const open = async (sourceId = 'primary') => {
    const started = await controller.start(
      7,
      { sourceId, maxWidth: 1280, maxHeight: 800, fps: 15, quality: 68, preferWebRtc: true },
      { sendFrame: () => {}, sendEvent: (event) => void events.push(event) }
    );
    if (!started.ok) throw new Error(started.error);
    return started.sessionId;
  };
  const sessionId = await open();
  /** 和网页一样逐条发，不等电脑回音 */
  const send = (kind: string, x: number, y: number, extra: object = {}) => {
    const command = parseRemoteScreenInputCommand({ kind, fx: x / 1000, fy: y / 1000, ...extra });
    if (!command) throw new Error(`The computer does not understand ${kind}`);
    return controller.input(7, sessionId, command);
  };
  return { controller, sessionId, send, open, leases, events, lockKeys };
}

const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const NOTEPAD = 100;
const seen = () => os.mouse.map(({ what, x, y }) => [what, x, y]);
const held = () =>
  os.mouse.reduce((down, { what }) => (what === 'move' ? down : what === 'down'), false);

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  os.processes = new Map([
    [5, 'C:/Windows/notepad.exe'],
    [6, 'C:/apps/KeePass.exe'],
  ]);
  os.windows = [{ hwnd: NOTEPAD, pid: 5, title: 'notes.txt', rect: [0, 0, 801, 1001] }];
  os.mouse = [];
  os.blocked = false;
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('dragging with a mouse on a Windows computer', () => {
  it('moves with the button held long before it is released', async () => {
    const pc = await connect();
    const began = Date.now();
    void pc.send('dragStart', 100, 500);
    for (let i = 1; i <= 10; i += 1) {
      await pass(50);
      void pc.send('dragMove', 100 + i * 20, 500);
    }
    await pass(20);
    // 还没松手，选区已经跟到 300
    expect(seen()).toEqual([
      ['move', 100, 500],
      ['down', 100, 500],
      ...Array.from({ length: 10 }, (_, i) => ['move', 120 + i * 20, 500]),
    ]);
    // 每一步都在网页发出后不到 20ms 内到达，没有攒到最后
    for (const [i, { at }] of os.mouse.slice(2).entries()) {
      expect(at - began - (i + 1) * 50).toBeLessThan(20);
    }
    void pc.send('dragEnd', 310, 505);
    await pass(200);
    expect(seen().slice(-2)).toEqual([
      ['move', 310, 505],
      ['up', 310, 505],
    ]);
  });

  it('keeps press, final spot and release in order for a flick, dropping only stale moves', async () => {
    const pc = await connect();
    void pc.send('dragStart', 100, 500);
    for (let i = 1; i <= 40; i += 1) void pc.send('dragMove', 100 + i, 500);
    void pc.send('dragEnd', 150, 500);
    await pass(1_000);
    expect(seen().slice(0, 2)).toEqual([
      ['move', 100, 500],
      ['down', 100, 500],
    ]);
    expect(seen().slice(-2)).toEqual([
      ['move', 150, 500],
      ['up', 150, 500],
    ]);
    expect(os.mouse.length).toBeLessThan(10);
  });

  it('drags a window by its title bar without running away from the pointer', async () => {
    const pc = await connect();
    await pc.controller.switchSource(7, pc.sessionId, `window:${NOTEPAD}`);
    void pc.send('dragStart', 500, 10);
    await pass(100);
    void pc.send('dragMove', 600, 10);
    await pass(100);
    // 窗口跟着走了 80 像素；同一个位置再报一次，电脑上的鼠标不能再走
    os.windows[0].rect = [80, 0, 881, 1001];
    await pass(1_000);
    void pc.send('dragMove', 600, 10);
    await pass(100);
    void pc.send('dragEnd', 600, 10);
    await pass(200);
    expect(os.mouse.at(-1)).toMatchObject({ what: 'up', x: 480, y: 10 });
  });
});

describe('never leaving the button held', () => {
  async function holding() {
    const pc = await connect();
    void pc.send('dragStart', 100, 500);
    await pass(50);
    void pc.send('dragMove', 300, 500);
    await pass(50);
    expect(held()).toBe(true);
    return pc;
  }

  type Pc = Awaited<ReturnType<typeof connect>>;
  it.each<[string, (pc: Pc) => unknown]>([
    ['the viewer leaves', (pc) => pc.controller.disconnectViewer(7)],
    ['the viewer closes remote control', (pc) => pc.controller.stop(7)],
    ['remote control is turned off', (pc) => pc.controller.onEnabledChanged(false)],
    ['EnsoCode quits', (pc) => pc.controller.dispose()],
    ['another viewer takes over', (pc) => pc.open()],
    [
      'the picture switches to another source',
      (pc) => pc.controller.switchSource(7, pc.sessionId, `window:${NOTEPAD}`),
    ],
  ])('releases at once when %s', async (_name, interrupt) => {
    const pc = await holding();
    void interrupt(pc);
    await pass(100);
    expect(os.mouse.at(-1)).toMatchObject({ what: 'up', x: 300, y: 500 });
  });

  it('releases when the link goes silent, and ignores what arrives late', async () => {
    const pc = await holding();
    await pass(2_000);
    expect(held()).toBe(true);
    await pass(2_000);
    expect(os.mouse.at(-1)).toMatchObject({ what: 'up', x: 300, y: 500 });
    const count = os.mouse.length;
    await pc.send('dragMove', 400, 500);
    await pc.send('dragEnd', 400, 500);
    await pass(1_000);
    expect(os.mouse).toHaveLength(count);
  });

  it('releases as soon as Windows takes input again after a lock', async () => {
    const pc = await holding();
    os.blocked = true;
    pc.controller.onScreenLockChanged(true);
    await pass(60_000);
    expect(held()).toBe(true);
    os.blocked = false;
    pc.controller.onScreenLockChanged(false);
    await pass(1_000);
    expect(held()).toBe(false);
    const count = os.mouse.length;
    await pass(5_000);
    expect(os.mouse).toHaveLength(count);
  });

  it('still types the password through the lock service while the release is waiting', async () => {
    const pc = await holding();
    os.blocked = true;
    pc.controller.onScreenLockChanged(true);
    await pass(2_000);
    const password = [
      { kind: 'text', text: 'a' },
      { kind: 'key', key: 'Enter' },
    ] as const;
    for (const key of password) {
      expect(await pc.controller.lockInput(7, pc.sessionId, key)).toMatchObject({ ok: true });
      await pass(700);
    }
    expect(pc.lockKeys).toEqual(password);
    // 锁屏期间送来的拖动作废，解锁后也不补发
    expect(await pc.send('dragStart', 600, 600)).toMatchObject({ code: 'screen-locked' });
    os.blocked = false;
    pc.controller.onScreenLockChanged(false);
    await pass(2_000);
    expect(os.mouse.at(-1)).toMatchObject({ what: 'up', x: 300, y: 500 });
  });

  it('never stays pressed for someone who leaves while the press is being checked', async () => {
    for (let ticks = 0; ticks < 40; ticks += 1) {
      const pc = await connect();
      void pc.send('dragStart', 100, 500);
      for (let i = 0; i < ticks; i += 1) await Promise.resolve();
      pc.controller.disconnectViewer(7);
      await pass(200);
      expect(held(), `left after ${ticks} ticks`).toBe(false);
    }
    // 有的早走、有的晚走：晚走的确实按下过
    expect(os.mouse.some(({ what }) => what === 'down')).toBe(true);
  });

  it('releases a forgotten press before the next click', async () => {
    const pc = await holding();
    void pc.send('tap', 700, 700);
    await pass(200);
    const kinds = os.mouse.map((e) => e.what).filter((what) => what !== 'move');
    expect(kinds).toEqual(['down', 'up', 'down', 'up']);
  });
});

it('neither presses in nor drops onto a password manager', async () => {
  os.windows.unshift({ hwnd: 300, pid: 6, title: 'db.kdbx', rect: [600, 0, 801, 1001] });
  const pc = await connect();
  const refused = pc.send('dragStart', 700, 500);
  await pass(100);
  expect(await refused).toMatchObject({ ok: false, code: 'sensitive-target' });
  expect(os.mouse).toEqual([]);
  void pc.send('dragStart', 100, 500);
  await pass(100);
  void pc.send('dragMove', 500, 500);
  await pass(100);
  void pc.send('dragMove', 700, 500);
  await pass(100);
  void pc.send('dragEnd', 700, 500);
  await pass(200);
  expect(held()).toBe(false);
  expect(Math.max(...os.mouse.map((e) => e.x))).toBeLessThan(600);
});
