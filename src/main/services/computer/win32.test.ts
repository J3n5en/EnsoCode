import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  desktopCapturer: { getSources: vi.fn(async () => []) },
  screen: {},
  shell: {},
  clipboard: {},
}));
vi.mock('./axWorkerThread?modulePath', () => ({ default: '/tmp/ax-worker.js' }));

interface FakeWindow {
  pid: number;
  title: string;
  owner?: number;
  /** 不可见于 windows()：最小化 */
  iconic?: boolean;
  rect: [number, number, number, number];
}

/** 按 z 序从前到后 */
const os = vi.hoisted(() => ({
  windows: new Map<number, FakeWindow>(),
  processes: new Map<number, string>(),
  foreground: 0,
  sent: 0,
}));

vi.mock('koffi', () => {
  const at = (hwnd: number) => os.windows.get(Number(hwnd));
  const fns: Record<string, (...args: never[]) => unknown> = {
    EnumWindows: (cb: (hwnd: number) => number) => {
      for (const hwnd of os.windows.keys()) cb(hwnd);
      return 1;
    },
    IsWindow: (hwnd: number) => (at(hwnd) ? 1 : 0),
    IsWindowVisible: () => 1,
    IsIconic: (hwnd: number) => (at(hwnd)?.iconic ? 1 : 0),
    GetWindow: (hwnd: number) => at(hwnd)?.owner ?? 0,
    GetAncestor: (hwnd: number, flag: number) =>
      flag === 3 ? (at(hwnd)?.owner ?? hwnd) : at(hwnd) ? hwnd : 0,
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
    GetForegroundWindow: () => os.foreground,
    WindowFromPoint: (packed: bigint) => {
      const x = Number(BigInt.asIntN(32, packed));
      const y = Number(BigInt.asIntN(32, packed >> 32n));
      for (const [hwnd, { rect, iconic }] of os.windows) {
        if (!iconic && x >= rect[0] && y >= rect[1] && x < rect[2] && y < rect[3]) return hwnd;
      }
      return 0;
    },
    OpenProcess: (_access: number, _inherit: number, pid: number) =>
      os.processes.has(pid) ? pid : 0,
    QueryFullProcessImageNameW: (pid: number, _flags: number, buf: Buffer, size: Buffer) => {
      const name = os.processes.get(pid) ?? '';
      buf.write(name, 'utf16le');
      size.writeUInt32LE(name.length, 0);
      return 1;
    },
    SendInput: (count: number) => {
      os.sent += count;
      return count;
    },
    GetSystemMetrics: () => 1000,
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

const element = vi.hoisted(() => ({
  node: {} as Record<string, unknown>,
  writes: [] as string[],
  onFocused: undefined as (() => void) | undefined,
}));
vi.mock('./axWorkerClient', () => ({
  spawnAxWorker: () => undefined,
  createAxWorkerClient: () => ({
    call: async (request: { op: string }) => {
      if (['perform', 'setValue', 'focus'].includes(request.op)) {
        element.writes.push(request.op);
        return undefined;
      }
      if (request.op === 'focused') element.onFocused?.();
      const node = { ref: 'ax-1-1', ...element.node };
      return request.op === 'query' ? [node] : node;
    },
  }),
}));

import type { WindowsDesktopBackend as Backend } from './win32';

const FG = { delivery: 'foreground' } as const;
const MY_APP = 100;
const DIALOG = 200;

async function backend(): Promise<Backend> {
  const previous = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
  try {
    const { WindowsDesktopBackend } = await import('./win32');
    const created = new WindowsDesktopBackend();
    await created.windows();
    return created;
  } finally {
    if (previous) Object.defineProperty(process, 'platform', previous);
  }
}

describe('Windows：输入前按真正收到输入的窗口判断敏感目标', () => {
  beforeEach(() => {
    os.windows.clear();
    os.processes.clear();
    os.processes.set(5, 'C:/apps/myapp.exe');
    os.windows.set(MY_APP, { pid: 5, title: 'My App', rect: [0, 0, 400, 400] });
    os.foreground = MY_APP;
    os.sent = 0;
    element.node = { role: 'AXTextField', pid: 5 };
    element.writes = [];
    element.onFocused = undefined;
  });

  /** 凭据框归 My App 所有、排在它前面，windows() 不会列出 */
  function openCredentialDialog() {
    os.processes.set(6, 'C:/Windows/System32/CredentialUIBroker.exe');
    os.windows = new Map([
      [DIALOG, { pid: 6, title: '', owner: MY_APP, rect: [100, 100, 300, 300] }],
      ...os.windows,
    ]);
    os.foreground = DIALOG;
  }

  it('没列进窗口表的凭据框在最前：打字、按键、点击、拖入都不发送，窗口目标也一样', async () => {
    const desktop = await backend();
    openCredentialDialog();
    expect((await desktop.windows()).map((item) => item.title)).toEqual(['My App']);
    for (const act of [
      () => desktop.typeText('desktop', 'x', FG),
      () => desktop.typeText(String(MY_APP), 'x', FG),
      () => desktop.keyChord('desktop', ['ctrl', 'v'], FG),
      () => desktop.click('desktop', 150, 150, FG),
      () => desktop.scroll('desktop', 150, 150, 0, 10, FG),
      () =>
        desktop.drag(
          'desktop',
          [
            { x: 10, y: 10 },
            { x: 150, y: 150 },
          ],
          FG
        ),
    ]) {
      await expect(act()).rejects.toThrow(/Blocked computer control/);
    }
    expect(os.sent).toBe(0);
    // 落点不在凭据框上：照常点击
    await desktop.click('desktop', 10, 10, FG);
    expect(os.sent).toBeGreaterThan(0);
  });

  it('打字前的焦点探测期间弹出凭据框：文字不发送', async () => {
    const desktop = await backend();
    element.onFocused = openCredentialDialog;
    await expect(desktop.typeText(String(MY_APP), 'secret', FG)).rejects.toThrow(
      /Blocked computer control/
    );
    expect(os.sent).toBe(0);
  });

  it('普通 app 的打字、点击不受影响，副屏负坐标也能认出窗口', async () => {
    const desktop = await backend();
    os.processes.set(7, 'C:/apps/KeePass.exe');
    os.windows.set(300, { pid: 7, title: 'db.kdbx', rect: [-500, -300, -100, -10] });
    await desktop.typeText('desktop', 'x', FG);
    await desktop.click('desktop', 10, 10, FG);
    expect(os.sent).toBeGreaterThan(0);
    await expect(desktop.click('desktop', -200, -100, FG)).rejects.toThrow(
      /Blocked computer control of KeePass/
    );
  });

  it('最小化的密码管理器：之前拿到的元素不可写', async () => {
    const desktop = await backend();
    os.processes.set(7, 'C:/apps/KeePass.exe');
    os.windows.set(300, { pid: 7, title: 'db.kdbx', rect: [0, 0, 400, 400] });
    element.node = { role: 'AXTextField', pid: 7 };
    const [field] = await desktop.axQuery('300', {});
    Object.assign(os.windows.get(300) ?? {}, { iconic: true });
    expect((await desktop.windows()).map((item) => item.title)).toEqual(['My App']);
    await expect(desktop.axSetValue(field.ref, 'x')).rejects.toThrow(/Blocked computer control/);
    const focused = await desktop.axFocused();
    await expect(desktop.axPerform(String(focused?.ref), 'press')).rejects.toThrow(
      /Blocked computer control/
    );
    await expect(desktop.axClick(field.ref)).rejects.toThrow(/Blocked computer control/);
    await expect(desktop.axFocus(field.ref)).rejects.toThrow(/Blocked computer control/);
    expect(element.writes).toEqual([]);
  });

  it('同进程两个窗口：凭据管理器里的元素被拦，文件夹窗口里的照常', async () => {
    const desktop = await backend();
    os.processes.set(9, 'C:/Windows/explorer.exe');
    os.windows.set(400, { pid: 9, title: 'Documents', rect: [0, 0, 200, 100] });
    os.windows.set(401, { pid: 9, title: 'Credential Manager', rect: [300, 0, 500, 100] });
    element.node = {
      role: 'AXButton',
      pid: 9,
      bounds: { x: 350, y: 20, width: 40, height: 20 },
    };
    const inVault = await desktop.axElementAt(360, 30);
    await expect(desktop.axPerform(String(inVault?.ref), 'press')).rejects.toThrow(
      /Blocked computer control/
    );
    expect(element.writes).toEqual([]);

    element.node = { ...element.node, bounds: { x: 10, y: 20, width: 40, height: 20 } };
    const inFolder = await desktop.axElementAt(20, 30);
    await desktop.axPerform(String(inFolder?.ref), 'press');
    // 最小化后元素没有大小：不能拿 (0, 0) 处的文件夹窗口当它的窗口
    Object.assign(os.windows.get(401) ?? {}, {
      iconic: true,
      rect: [-32000, -32000, -31800, -31900],
    });
    element.node = { ...element.node, bounds: { x: 0, y: 0, width: 0, height: 0 } };
    const minimized = await desktop.axFocused();
    await expect(desktop.axPerform(String(minimized?.ref), 'press')).rejects.toThrow(
      /Blocked computer control/
    );
    // 已知来自哪个窗口的元素不看同进程的其它窗口
    const [listed] = await desktop.axQuery('400', {});
    await desktop.axPerform(listed.ref, 'press');
    expect(element.writes).toEqual(['perform', 'perform']);
  });

  it('窗口已知但读不到进程名：和键鼠输入一样按标题判断', async () => {
    const desktop = await backend();
    os.windows.set(500, { pid: 8, title: 'Admin Tool', rect: [0, 0, 400, 400] });
    os.windows.set(501, { pid: 8, title: 'Windows Security', rect: [0, 0, 400, 400] });
    element.node = { role: 'AXTextField', pid: 8 };
    const [ordinary] = await desktop.axQuery('500', {});
    await desktop.axSetValue(ordinary.ref, 'x');
    expect(element.writes).toEqual(['setValue']);
    const [security] = await desktop.axQuery('501', {});
    await expect(desktop.axSetValue(security.ref, 'x')).rejects.toThrow(/Blocked computer control/);
    expect(element.writes).toEqual(['setValue']);
  });

  it('认不出元素属于哪个进程：不写', async () => {
    const desktop = await backend();
    element.node = { role: 'AXTextField', pid: 777 };
    const focused = await desktop.axFocused();
    await expect(desktop.axSetValue(String(focused?.ref), 'x')).rejects.toMatchObject({
      code: 'app-unknown',
    });
    expect(element.writes).toEqual([]);
  });
});
