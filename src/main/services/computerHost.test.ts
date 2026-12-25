import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  shell: { openExternal: vi.fn(async () => {}) },
  desktopCapturer: { getSources: vi.fn(async () => []) },
  screen: { getAllDisplays: () => [] },
  app: { getName: () => 'EnsoCode', getLocale: () => 'en' },
  globalShortcut: { register: vi.fn(() => true), unregister: vi.fn() },
  BrowserWindow: class {
    setBounds() {}
    setAlwaysOnTop() {}
    setVisibleOnAllWorkspaces() {}
    setIgnoreMouseEvents() {}
    setContentProtection() {}
    showInactive() {}
    hide() {}
    isDestroyed() {
      return false;
    }
    loadURL() {}
  },
  clipboard: { readText: () => '', writeText: () => {} },
  systemPreferences: {
    getMediaAccessStatus: vi.fn(() => 'granted'),
    isTrustedAccessibilityClient: vi.fn(() => true),
  },
  utilityProcess: {
    fork: () => ({
      postMessage: () => {},
      kill: () => true,
      on: () => {},
      once: () => {},
    }),
  },
}));

vi.mock('./computer/axWorkerThread?modulePath', () => ({ default: '/tmp/ax-worker.js' }));

vi.mock('./computer/screenCaptureAccess', () => ({
  requestScreenCaptureAccess: vi.fn(async () => false),
}));

vi.mock('./computer/macPrivacySettings', () => ({
  openMacPrivacySettings: vi.fn(async () => {}),
}));

import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { desktopCapturer, systemPreferences } from 'electron';
import { AppAuthorizer } from './computer/appAuthorization';
import { FakeDesktopBackend } from './computer/fakeBackend';
import { openMacPrivacySettings } from './computer/macPrivacySettings';
import { ComputerOccupancy } from './computer/occupancy';
import { ComputerHost } from './computerHost';

async function withPlatform<T>(platform: NodeJS.Platform, run: () => Promise<T>): Promise<T> {
  const previous = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: platform, configurable: true });
  try {
    return await run();
  } finally {
    if (previous) Object.defineProperty(process, 'platform', previous);
  }
}

describe('ComputerHost', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('run 执行 guest，frames 在同会话后续调用里仍在', async () => {
    const backend = new FakeDesktopBackend();
    const host = new ComputerHost(() => backend);
    await host.invoke('s1', 'run', {
      code: 'const win = await desktop.window("w1"); await win.screenshot();',
    });
    await host.invoke('s1', 'run', {
      code: 'const win = await desktop.window("w1"); await win.click(10, 5);',
    });
    expect(backend.clicks).toHaveLength(1);
    host.close('s1');
    await expect(
      host.invoke('s1', 'run', {
        code: 'const win = await desktop.window("w1"); await win.click(10, 5);',
      })
    ).rejects.toThrow(/screenshot/);
  });

  it('同一 session 跨 invoke 复用 backend，ax ref 仍可点', async () => {
    let created = 0;
    const host = new ComputerHost(() => {
      created += 1;
      return new FakeDesktopBackend();
    });
    const first = await host.invoke('s1', 'run', {
      code: 'const win = await desktop.window("w1"); return await win.ax();',
    });
    expect(String(first.returnValue ?? first.text)).toMatch(/\[ref=e1\]/);
    await expect(
      host.invoke('s1', 'run', {
        code: 'const win = await desktop.window("w1"); const el = await win.ref("e1"); await el.click(); return "ok";',
      })
    ).resolves.toMatchObject({ returnValue: 'ok' });
    expect(created).toBe(1);
  });

  it('同一 session 跨 invoke 保留 JS 堆', async () => {
    const host = new ComputerHost(() => new FakeDesktopBackend());
    await host.invoke('s1', 'run', { code: 'globalThis.mark = 7; return mark' });
    const second = await host.invoke('s1', 'run', { code: 'return globalThis.mark' });
    expect(second.returnValue).toBe(7);
    host.close('s1');
  });

  it('缺 code 拒绝', async () => {
    const host = new ComputerHost(() => new FakeDesktopBackend());
    await expect(host.invoke('s1', 'run', {})).rejects.toThrow(/code/);
  });

  it('打开辅助功能设置不弹阻塞 TCC', async () => {
    await withPlatform('darwin', async () => {
      const host = new ComputerHost(() => new FakeDesktopBackend());
      await host.openPermissionSettings('accessibility');
      expect(systemPreferences.isTrustedAccessibilityClient).not.toHaveBeenCalled();
      expect(openMacPrivacySettings).toHaveBeenCalledWith('accessibility');
    });
  });

  it('打开屏幕录制设置不阻塞在截屏 TCC', async () => {
    await withPlatform('darwin', async () => {
      const host = new ComputerHost(() => new FakeDesktopBackend());
      await host.openPermissionSettings('screen');
      expect(desktopCapturer.getSources).not.toHaveBeenCalled();
      expect(openMacPrivacySettings).toHaveBeenCalledWith('screen');
    });
  });

  it('非 macOS 打开权限设置返回失败且不调用系统设置', async () => {
    await withPlatform('linux', async () => {
      const host = new ComputerHost(() => new FakeDesktopBackend());
      await expect(host.openPermissionSettings('accessibility')).resolves.toMatchObject({
        ok: false,
      });
      await expect(host.openPermissionSettings('screen')).resolves.toMatchObject({ ok: false });
      expect(openMacPrivacySettings).not.toHaveBeenCalled();
      expect(systemPreferences.isTrustedAccessibilityClient).not.toHaveBeenCalled();
      expect(desktopCapturer.getSources).not.toHaveBeenCalled();
    });
  });

  it('非只读占用桌面，Esc 中止等待', async () => {
    const events: string[] = [];
    let esc = () => {};
    const occupancy = new ComputerOccupancy({
      show: () => events.push('show'),
      hide: () => events.push('hide'),
      registerEsc: (handler) => {
        esc = handler;
        return () => {};
      },
      pollMs: 0,
    });
    const host = new ComputerHost(() => new FakeDesktopBackend(), occupancy);
    const pending = host.invoke('s1', 'run', {
      code: 'const w = await desktop.window("w1"); await w.raise(); await wait(8000); return 1',
      timeout: 10,
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    esc();
    await expect(pending).rejects.toThrow(/took over/);
    expect(events).toEqual(['show', 'hide']);
  });

  it('只做截图/后台操作不占用桌面，前台输入时才占用', async () => {
    const events: string[] = [];
    const occupancy = new ComputerOccupancy({
      show: () => events.push('show'),
      hide: () => events.push('hide'),
      registerEsc: () => () => {},
      pollMs: 0,
    });
    const host = new ComputerHost(() => new FakeDesktopBackend(), occupancy);
    await host.invoke('s1', 'run', {
      code: 'const w = await desktop.window("w1"); await w.screenshot(); await w.click(1, 1, { delivery: "background" })',
    });
    expect(events).toEqual([]);
    await host.invoke('s1', 'run', {
      code: 'const w = await desktop.window("w1"); await w.press("Enter")',
    });
    expect(events).toEqual([]);
    await host.invoke('s1', 'run', {
      code: 'const w = await desktop.window("w1"); await w.press("Enter", { delivery: "foreground" })',
    });
    expect(events).toEqual(['show', 'hide']);
  });

  it('read_only 不占用桌面', async () => {
    const events: string[] = [];
    const occupancy = new ComputerOccupancy({
      show: () => events.push('show'),
      hide: () => events.push('hide'),
      registerEsc: () => () => {},
      pollMs: 0,
    });
    const host = new ComputerHost(() => new FakeDesktopBackend(), occupancy);
    await host.invoke('s1', 'run', {
      code: 'return 1',
      read_only: true,
    });
    expect(events).toEqual([]);
  });

  it('worker 发来的 read_only 线格式在 Main 真正生效', async () => {
    const backend = new FakeDesktopBackend();
    const host = new ComputerHost(() => backend);
    await expect(
      host.invoke('s1', 'run', {
        code: 'const win = await desktop.window("w1"); await win.screenshot(); await win.click(1, 1)',
        read_only: true,
        timeout: 5,
      })
    ).rejects.toThrow(/read-only/);
    expect(backend.clicks).toHaveLength(0);
  });

  it('外部 signal 中止正在跑的 run', async () => {
    const host = new ComputerHost(() => new FakeDesktopBackend());
    const controller = new AbortController();
    const pending = host.invoke('s1', 'run', { code: 'await wait(8000)' }, controller.signal);
    setTimeout(() => controller.abort(), 20);
    await expect(pending).rejects.toThrow(/abort/);
  });

  it('同一 session 新 run 先中止并等旧 run 收尾', async () => {
    const host = new ComputerHost(() => new FakeDesktopBackend());
    const first = host.invoke('s1', 'run', { code: 'await wait(8000); return 1' });
    await new Promise((resolve) => setTimeout(resolve, 20));
    const second = host.invoke('s1', 'run', { code: 'return 2' });
    await expect(first).rejects.toThrow(/abort/);
    await expect(second).resolves.toMatchObject({ returnValue: 2 });
  });

  const twoApps = () => {
    const backend = new FakeDesktopBackend();
    backend.windowsList = [
      { ...backend.windowsList[0] },
      { id: 'w2', app: 'Notes', title: 'n', pid: 2, x: 0, y: 0, width: 200, height: 100 },
    ];
    return backend;
  };
  const clickThenWait = (id: string, label: string, ms: number) =>
    `const w = await desktop.window("${id}"); await w.screenshot(); await w.click(1, 1); await wait(${ms}); return "${label}"`;

  it('同一 app 串行：后来的 session 等前一个 run 结束才拿到该 app', async () => {
    const host = new ComputerHost(twoApps);
    const order: string[] = [];
    const a = host
      .invoke('a', 'run', { code: clickThenWait('w1', 'a', 80) })
      .then((r) => order.push(String(r.returnValue)));
    await new Promise((resolve) => setTimeout(resolve, 20));
    const b = host
      .invoke('b', 'run', { code: clickThenWait('w1', 'b', 0) })
      .then((r) => order.push(String(r.returnValue)));
    await Promise.all([a, b]);
    expect(order).toEqual(['a', 'b']);
  });

  it('不同 app 并行；不碰任何 app 的 run 不排队', async () => {
    const host = new ComputerHost(twoApps);
    const order: string[] = [];
    const a = host
      .invoke('a', 'run', { code: clickThenWait('w1', 'a', 120) })
      .then((r) => order.push(String(r.returnValue)));
    await new Promise((resolve) => setTimeout(resolve, 20));
    const b = host
      .invoke('b', 'run', { code: clickThenWait('w2', 'b', 0) })
      .then((r) => order.push(String(r.returnValue)));
    const c = host
      .invoke('c', 'run', { code: 'return "c"' })
      .then((r) => order.push(String(r.returnValue)));
    await Promise.all([a, b, c]);
    expect(order.indexOf('b')).toBeLessThan(order.indexOf('a'));
    expect(order.indexOf('c')).toBeLessThan(order.indexOf('a'));
  });

  it('前台接管全局互斥：不同 app 的前台输入也串行', async () => {
    const host = new ComputerHost(twoApps);
    const order: string[] = [];
    const fg = (id: string, label: string, ms: number) =>
      `const w = await desktop.window("${id}"); await w.press("a", { delivery: "foreground" }); await wait(${ms}); return "${label}"`;
    const a = host
      .invoke('a', 'run', { code: fg('w1', 'a', 80) })
      .then((r) => order.push(String(r.returnValue)));
    await new Promise((resolve) => setTimeout(resolve, 20));
    const b = host
      .invoke('b', 'run', { code: fg('w2', 'b', 0) })
      .then((r) => order.push(String(r.returnValue)));
    await Promise.all([a, b]);
    expect(order).toEqual(['a', 'b']);
  });

  // 审计发现：macOS 后台打字循环不响应中止，run 被中止后 guest 立即返回、租约随即释放，
  // 另一会话拿到同一 app 的租约后两边的输入交错
  it('被中止的 run 还有动作在执行时，同一 app 的租约等它结束才交给别的会话', async () => {
    const backend = new FakeDesktopBackend();
    const longStarted = Promise.withResolvers<void>();
    const longTyping = Promise.withResolvers<void>();
    const typed: string[] = [];
    backend.typeText = async (_target, text) => {
      typed.push(`${text}:start`);
      if (text === 'long') {
        longStarted.resolve();
        await longTyping.promise;
      }
      typed.push(`${text}:end`);
    };
    const host = new ComputerHost(() => backend, undefined, { leaseWaitMs: 2_000 });
    const controller = new AbortController();
    const a = host.invoke(
      'a',
      'run',
      { code: 'const w = await desktop.window("w1"); await w.type("long")' },
      controller.signal
    );
    await longStarted.promise;
    controller.abort();
    await expect(a).rejects.toThrow(/abort/);
    const b = host.invoke('b', 'run', {
      code: 'const w = await desktop.window("w1"); await w.type("short")',
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    longTyping.resolve();
    await b;
    expect(typed).toEqual(['long:start', 'long:end', 'short:start', 'short:end']);
  });

  it('等租约超时给出明确错误并带上 app 名', async () => {
    const host = new ComputerHost(twoApps, undefined, { leaseWaitMs: 30 });
    const a = host.invoke('a', 'run', { code: clickThenWait('w1', 'a', 300) });
    await new Promise((resolve) => setTimeout(resolve, 20));
    await expect(host.invoke('b', 'run', { code: clickThenWait('w1', 'b', 0) })).rejects.toThrow(
      /another session is using Safari/i
    );
    await a;
  });

  it('后台操作某个窗口时通知预览（画中画）跟随该窗口，run 结束通知收起；前台接管不触发', async () => {
    const events: string[] = [];
    const host = new ComputerHost(twoApps, undefined, {
      feedback: {
        pointer: () => {},
        activity: (input) => events.push(`show ${input.windowId} ${input.app} ${input.pid}`),
        runEnd: () => events.push('end'),
      },
    });
    await host.invoke('s1', 'run', {
      code: 'const w = await desktop.window("w2"); await w.type("x"); await w.press("return")',
    });
    expect(events).toEqual(['show w2 Notes 2', 'show w2 Notes 2', 'end']);
    events.length = 0;
    await host.invoke('s1', 'run', {
      code: 'const w = await desktop.window("w2"); await w.type("x", { delivery: "foreground" })',
    });
    expect(events).toEqual(['end']);
  });

  it('后台点击的指针反馈带上落点在目标窗口里的比例，并标出目标是否被别的窗口盖住', async () => {
    const points: Array<Record<string, unknown>> = [];
    const host = new ComputerHost(twoApps, undefined, {
      feedback: { pointer: (input) => points.push(input) },
    });
    // w1 在最上层且与 w2 重叠：点 w2 时用户看到的是 w1
    await host.invoke('s1', 'run', {
      code: 'const w = await desktop.window("w2"); await w.screenshot(); await w.click(50, 25)',
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(points).toEqual([
      expect.objectContaining({ windowId: 'w2', exposed: false, fx: 0.5, fy: 0.5, pid: 2 }),
    ]);
  });

  it('app 授权被拒：动作不投递，错误回给模型', async () => {
    const backend = new FakeDesktopBackend();
    const file = path.join(mkdtempSync(path.join(tmpdir(), 'enso-host-')), 'apps.json');
    const prompts: string[] = [];
    const host = new ComputerHost(() => backend, undefined, {
      authorizer: new AppAuthorizer({
        file,
        prompt: async (app) => {
          prompts.push(app.bundleId);
          return 'deny';
        },
      }),
    });
    await expect(
      host.invoke('s1', 'run', {
        code: 'const w = await desktop.window("w1"); await w.screenshot(); await w.click(1, 1)',
      })
    ).rejects.toThrow(/not allowed computer control of Safari/);
    expect(backend.clicks).toHaveLength(0);
    expect(prompts).toEqual(['test.safari']);
    // 截图与 AX 读取不需要授权
    await expect(
      host.invoke('s1', 'run', {
        code: 'const w = await desktop.window("w1"); await w.screenshot(); return 1',
      })
    ).resolves.toMatchObject({ returnValue: 1 });
  });

  it('desktop 级前台输入同样要授权实际收到输入的 app，并锁住它', async () => {
    const backend = new FakeDesktopBackend();
    const file = path.join(mkdtempSync(path.join(tmpdir(), 'enso-host-')), 'apps.json');
    const prompts: string[] = [];
    const host = new ComputerHost(() => backend, undefined, {
      authorizer: new AppAuthorizer({
        file,
        prompt: async (app) => {
          prompts.push(app.bundleId);
          return 'deny';
        },
      }),
    });
    await expect(
      host.invoke('s1', 'run', {
        code: 'await desktop.press("cmd+v", { delivery: "foreground" })',
      })
    ).rejects.toThrow(/not allowed computer control of Safari/);
    expect(prompts).toEqual(['test.safari']);
    expect(backend.inputs).toEqual([]);
  });

  it('desktop 级前台输入无法判断目标 app 时拒绝，而不是放行', async () => {
    const backend = new FakeDesktopBackend();
    backend.desktopInputApp = null;
    const host = new ComputerHost(() => backend);
    await expect(
      host.invoke('s1', 'run', {
        code: 'await desktop.type("x", { delivery: "foreground" })',
      })
    ).rejects.toThrow(/which app/);
    expect(backend.inputs).toEqual([]);
  });

  it('拿不到 app 身份的窗口与 AX 写操作仍按窗口/全局加锁', async () => {
    const backend = new FakeDesktopBackend();
    backend.appIdentities = false;
    const host = new ComputerHost(() => backend, undefined, { leaseWaitMs: 30 });
    const a = host.invoke('a', 'run', {
      code: 'const w = await desktop.window("w1"); await w.screenshot(); await w.click(1, 1); await wait(200)',
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    await expect(
      host.invoke('b', 'run', {
        code: 'const w = await desktop.window("w1"); await w.screenshot(); await w.click(1, 1)',
      })
    ).rejects.toThrow(/another session/i);
    await a;
  });

  it('始终允许后名单可列出与撤销', async () => {
    const file = path.join(mkdtempSync(path.join(tmpdir(), 'enso-host-')), 'apps.json');
    const host = new ComputerHost(() => new FakeDesktopBackend(), undefined, {
      authorizer: new AppAuthorizer({ file, prompt: async () => 'always' }),
    });
    await host.invoke('s1', 'run', {
      code: 'const w = await desktop.window("w1"); await w.screenshot(); await w.click(1, 1)',
    });
    expect(host.allowedApps().map((app) => app.bundleId)).toEqual(['test.safari']);
    expect(host.revokeApp('test.safari')).toBe(true);
    expect(host.allowedApps()).toEqual([]);
  });

  it('closeAll 收尾后端的合成焦点', async () => {
    const backend = new FakeDesktopBackend();
    const host = new ComputerHost(() => backend);
    await host.invoke('s1', 'run', { code: 'return 1' });
    host.closeAll();
    expect(backend.releasedAll).toBeGreaterThan(0);
  });

  it('closeAll 中止所有 run 并释放 VM', async () => {
    const host = new ComputerHost(() => new FakeDesktopBackend());
    await host.invoke('s1', 'run', { code: 'globalThis.mark = 1' });
    const pending = host.invoke('s2', 'run', { code: 'await wait(8000)' });
    await new Promise((resolve) => setTimeout(resolve, 20));
    host.closeAll();
    await expect(pending).rejects.toThrow(/abort/);
    const after = await host.invoke('s1', 'run', { code: 'return typeof globalThis.mark' });
    expect(after.returnValue).toBe('undefined');
  });

  it('同 session 连续三次调用：前两次被中止，只有最后一次执行', async () => {
    const host = new ComputerHost(() => new FakeDesktopBackend());
    const first = host.invoke('s1', 'run', { code: 'await wait(8000); return 1' });
    await new Promise((resolve) => setTimeout(resolve, 20));
    const second = host.invoke('s1', 'run', { code: 'return 2' });
    const third = host.invoke('s1', 'run', { code: 'return 3' });
    await expect(first).rejects.toThrow(/abort/);
    await expect(second).rejects.toThrow(/abort/);
    await expect(third).resolves.toMatchObject({ returnValue: 3 });
  });

  describe('macOS 系统设置按普通 app 授权，认证代理仍不可操作', () => {
    const click =
      'const w = await desktop.window("w1"); await w.screenshot(); await w.click(1, 1); await w.type("x")';
    const settings = {
      bundleId: 'com.apple.systempreferences',
      path: '/System/Applications/System Settings.app',
    };
    function setup(
      app: { name: string; bundleId: string; path: string },
      options: { answer?: 'once' | 'deny'; allowAll?: boolean } = {}
    ) {
      const backend = new FakeDesktopBackend();
      backend.windowsList = [
        { ...backend.windowsList[0], app: app.name, title: app.name, pid: 77 },
      ];
      backend.appForTarget = async () => ({ ...app, pid: 77 });
      const prompts: string[] = [];
      const host = new ComputerHost(() => backend, undefined, {
        authorizer: new AppAuthorizer({
          file: path.join(mkdtempSync(path.join(tmpdir(), 'enso-host-')), 'apps.json'),
          allowAll: () => options.allowAll === true,
          prompt: async (target) => {
            prompts.push(target.bundleId);
            return options.answer ?? 'deny';
          },
        }),
      });
      return { backend, prompts, run: () => host.invoke('s1', 'run', { code: click }) };
    }

    it.each(['System Settings', '系统设置'])('用户允许后可以点击和输入：%s', async (name) => {
      const { backend, prompts, run } = setup({ ...settings, name }, { answer: 'once' });
      await run();
      expect(prompts).toEqual(['com.apple.systempreferences']);
      expect(backend.clicks).toHaveLength(1);
      expect(backend.inputs).toHaveLength(1);
    });

    it('没允许时先询问，拒绝就不操作；开了「允许所有应用」则不询问', async () => {
      const denied = setup({ ...settings, name: 'System Settings' });
      await expect(denied.run()).rejects.toThrow(/not allowed computer control of System Settings/);
      expect(denied.prompts).toEqual(['com.apple.systempreferences']);
      expect(denied.backend.clicks).toEqual([]);

      const all = setup({ ...settings, name: 'System Settings' }, { allowAll: true });
      await all.run();
      expect(all.prompts).toEqual([]);
      expect(all.backend.clicks).toHaveLength(1);
    });

    it('SecurityAgent 授权框：开了「允许所有应用」也拒绝，且不询问', async () => {
      const agent = setup(
        {
          name: 'SecurityAgent',
          bundleId: 'com.apple.SecurityAgent',
          path: '/System/Library/Frameworks/Security.framework/Versions/A/MachServices/SecurityAgent.bundle',
        },
        { allowAll: true }
      );
      await expect(agent.run()).rejects.toThrow(/Blocked computer control of SecurityAgent/);
      expect(agent.prompts).toEqual([]);
      expect(agent.backend.clicks).toEqual([]);
    });
  });

  describe('Windows 后端（没有 app 身份）同样执行敏感目标黑名单', () => {
    function windowsBackend(app: string, title = app) {
      const backend = new FakeDesktopBackend();
      Object.assign(backend, {
        appIdentities: false,
        appForTarget: undefined,
        appForRef: undefined,
        appForDesktopInput: undefined,
      });
      backend.windowsList = [{ ...backend.windowsList[0], app, title, focused: true }];
      return backend;
    }
    const run = (backend: FakeDesktopBackend, code: string) =>
      new ComputerHost(() => backend).invoke('s1', 'run', { code });

    it.each(['KeePass', 'CredentialUIBroker', 'credwiz'])('按进程名拦窗口输入：%s', async (app) => {
      const backend = windowsBackend(app);
      await expect(
        run(backend, 'const w = await desktop.window("w1"); await w.type("x")')
      ).rejects.toThrow(/Blocked computer control/);
      expect(backend.inputs).toEqual([]);
    });

    it('拦 AX 元素写入：从窗口查到的 ref 与 desktop 级 ref', async () => {
      const backend = windowsBackend('KeePass');
      const setValue = vi.spyOn(backend, 'axSetValue');
      const code =
        'const w = await desktop.window("w1"); const [b] = await w.find({ role: "button" }); await b.setValue("x")';
      await expect(run(backend, code)).rejects.toThrow(/Blocked computer control/);

      Object.assign(backend, {
        targetForRef: () => 'desktop',
        axNode: async (ref: string) => ({ ref, role: 'AXTextField', pid: 1 }),
      });
      backend.windowsList = [{ ...backend.windowsList[0], pid: 1 }];
      await expect(run(backend, code)).rejects.toThrow(/Blocked computer control/);
      expect(setValue).not.toHaveBeenCalled();
    });

    it('拦 desktop 级真实键鼠：打字看前台窗口，点击看落点窗口', async () => {
      const backend = windowsBackend('KeePass');
      await expect(
        run(backend, 'await desktop.type("x", { delivery: "foreground" })')
      ).rejects.toThrow(/Blocked computer control/);
      await expect(
        run(
          backend,
          'await desktop.screenshot(); await desktop.click(5, 5, { delivery: "foreground" })'
        )
      ).rejects.toThrow(/Blocked computer control/);
      expect(backend.inputs).toEqual([]);
      expect(backend.clicks).toEqual([]);
    });

    it('普通 app 不受影响', async () => {
      const backend = windowsBackend('notepad', 'Passwords - Notepad');
      await run(backend, 'const w = await desktop.window("w1"); await w.type("x")');
      await run(backend, 'await desktop.type("x", { delivery: "foreground" })');
      expect(backend.inputs).toHaveLength(2);
    });
  });

  it('排队中的 run 遇到 close 不再执行', async () => {
    const backend = new FakeDesktopBackend();
    const host = new ComputerHost(() => backend);
    const first = host.invoke('s1', 'run', {
      code: 'const w = await desktop.window("w1"); await w.screenshot(); await wait(8000)',
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    const queued = host.invoke('s1', 'run', {
      code: 'const w = await desktop.window("w1"); await w.screenshot(); await w.click(1, 1)',
    });
    host.close('s1');
    await expect(first).rejects.toThrow(/abort/);
    await expect(queued).rejects.toThrow(/abort|closed/);
    expect(backend.clicks).toHaveLength(0);
  });
});
