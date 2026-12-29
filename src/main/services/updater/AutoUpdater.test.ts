import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  userData: '',
  sent: [] as Array<{
    restartPending?: boolean;
    status?: string;
    info?: { version: string };
    supersededFrom?: string;
    error?: string;
    errorKind?: string;
    downloadRetryExhausted?: boolean;
    progress?: unknown;
  }>,
  observation: {} as Record<string, unknown>,
  handlers: new Map<string, (...args: unknown[]) => void>(),
  order: [] as string[],
  quitAndInstall: vi.fn(),
  check: vi.fn(),
  download: vi.fn(),
  api: null as null | { autoDownload?: boolean; autoInstallOnAppQuit?: boolean },
  prepare: vi.fn(),
  cancel: vi.fn(),
  needsCheckpoint: true,
  nativeHandlers: new Map<string, () => void>(),
  watchdog: { begin: vi.fn(), step: vi.fn(), cancel: vi.fn() },
  leaveServerMode: vi.fn(),
  showMessageBox: vi.fn(async () => ({ response: 0 })),
  flush: vi.fn(async () => {}),
  preextract: {
    noteDownload: vi.fn(async (_version: string, _installer: string | undefined) => {}),
    noteIdleState: vi.fn(),
    cancel: vi.fn(),
    cleanupStage: vi.fn(async (_reason: string) => {}),
    cleanupOnStartup: vi.fn(async () => {}),
    settleForQuit: vi.fn(async (): Promise<'idle' | 'exited' | 'killed'> => 'idle'),
    attachQuitHold: vi.fn(),
    pendingVersion: vi.fn((): string | null => null),
    isRunning: vi.fn(() => false),
  },
}));
vi.mock('node:fs', async (importActual) => {
  const fs = await importActual<typeof import('node:fs')>();
  m.userData = fs.mkdtempSync(`${(await import('node:os')).tmpdir()}/enso-updater-`);
  return fs;
});
vi.mock('@electron-toolkit/utils', () => ({ is: { dev: false } }));
vi.mock('electron', () => ({
  app: { getPath: () => m.userData, getVersion: () => '0.3.16-beta.50', on: vi.fn() },
  BaseWindow: { getAllWindows: () => [{}], getFocusedWindow: () => null },
  BrowserWindow: { getAllWindows: () => [{}], getFocusedWindow: () => null },
  autoUpdater: {
    on: (event: string, handler: () => void) => m.nativeHandlers.set(event, handler),
  },
  dialog: { showMessageBox: m.showMessageBox },
}));
vi.mock('electron-updater', () => {
  const autoUpdater = {
    on: (event: string, handler: (...args: unknown[]) => void) => m.handlers.set(event, handler),
    quitAndInstall: m.quitAndInstall,
    checkForUpdates: m.check,
    downloadUpdate: m.download,
    autoDownload: true,
    autoInstallOnAppQuit: true,
  };
  m.api = autoUpdater;
  class CancellationToken {
    cancelled = false;
    cancel() {
      this.cancelled = true;
    }
  }
  return { default: { autoUpdater, CancellationToken } };
});
vi.mock('../../ipc/sessionIndex', () => ({
  needsQuitCheckpoint: () => m.needsCheckpoint,
}));
vi.mock('../../ipc/settings', () => ({
  flushSettings: vi.fn(),
  readLocale: () => 'zh',
  writeTrayReenterAfterUpdate: vi.fn(),
}));
vi.mock('../../windows/createAppWindow', () => ({
  sendToAllWindows: (_channel: string, status: { restartPending?: boolean }) => m.sent.push(status),
}));
vi.mock('../exitInterruptHost', () => ({ markExitForUpdate: vi.fn() }));
vi.mock('../appQuitWatchdog', () => ({ quitWatchdog: m.watchdog }));
vi.mock('./idleRestartSnapshot', () => ({ currentIdleRestartObservation: () => m.observation }));
vi.mock('../agentHost', () => ({
  prepareAgentWorkerForQuit: m.prepare,
  cancelAgentQuitCheckpoint: m.cancel,
}));
vi.mock('../../ipc/appRestart', () => ({
  waitWithExitDialog: async (
    exit: string,
    prepare: (onWaiting: (reason: string) => void) => Promise<unknown>
  ) => {
    try {
      return await prepare((reason) => m.order.push(`dialog-open:${exit}:${reason}`));
    } finally {
      m.order.push(`dialog-close:${exit}`);
    }
  },
}));
vi.mock('../appServerMode', () => ({
  flushRendererPersist: () => m.flush(),
  isServerMode: () => false,
  leaveServerMode: m.leaveServerMode,
}));
vi.mock('./updatePreextract', () => ({ updatePreextract: m.preextract }));

import { existsSync, rmSync } from 'node:fs';
import path from 'node:path';
import { autoUpdaterService } from './AutoUpdater';
import { readUpdateRetry, UPDATE_RETRY_FILE, writeUpdateRetry } from './retryBackoff';

autoUpdaterService.init({ on: vi.fn(), once: vi.fn() } as never, false, 'off');
m.handlers.get('update-downloaded')?.({ version: '9.9.9' });

beforeEach(() => {
  // 下载失败记账落在共享的 userData 里：每个用例从干净状态开始
  rmSync(path.join(m.userData, UPDATE_RETRY_FILE), { force: true });
  m.order.length = 0;
  m.quitAndInstall.mockReset().mockImplementation(() => m.order.push('quitAndInstall'));
  m.check.mockReset();
  m.download.mockReset().mockResolvedValue([]);
  m.showMessageBox.mockClear();
  m.sent.length = 0;
  m.observation = {};
  m.cancel.mockReset().mockImplementation(() => m.order.push('cancel'));
  m.preextract.noteDownload.mockClear();
  m.preextract.noteIdleState.mockClear();
  m.preextract.cancel.mockClear();
  m.preextract.cleanupStage.mockClear();
  m.preextract.cleanupOnStartup.mockClear();
  m.preextract.attachQuitHold.mockClear();
  m.preextract.settleForQuit.mockReset().mockResolvedValue('idle');
  m.preextract.pendingVersion.mockReset().mockReturnValue(null);
});

describe('安装更新走优雅重启的安全点', () => {
  it('先等 worker 到安全点（断点与恢复清单落盘），再 quitAndInstall', async () => {
    let release!: (value: string) => void;
    m.prepare.mockReset().mockImplementation((options: { reason: string }) => {
      m.order.push(`prepare:${options.reason}`);
      return new Promise((resolve) => (release = resolve));
    });
    autoUpdaterService.requestRestart();
    await vi.waitFor(() => expect(m.prepare).toHaveBeenCalledOnce());
    expect(m.prepare.mock.calls[0][0].hasRunningSessions()).toBe(true);
    // 要不要等安全点看的是「有回合在跑或有后台命令在跑」，不是只看在跑的回合
    m.needsCheckpoint = false;
    expect(m.prepare.mock.calls[0][0].hasRunningSessions()).toBe(false);
    m.needsCheckpoint = true;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(m.quitAndInstall).not.toHaveBeenCalled();
    release('checkpointed');
    await vi.waitFor(() => expect(m.quitAndInstall).toHaveBeenCalledOnce());
    expect(m.order).toEqual(['prepare:update', 'dialog-close:update', 'quitAndInstall']);
    // 已在退出流程里：再点重启不叠加
    autoUpdaterService.requestRestart();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(m.prepare).toHaveBeenCalledOnce();
  });
});

describe('安装更新的等待弹层', () => {
  it('有命令在跑：开「等完安装更新」弹层；命令结束先关弹层再安装；强制退出（等待按超时结束）同样接着安装', async () => {
    vi.resetModules();
    const { autoUpdaterService: service } = await import('./AutoUpdater');
    service.init({ on: vi.fn(), once: vi.fn() } as never, false, 'off');
    m.handlers.get('update-downloaded')?.({ version: '9.9.9' });
    let release!: (value: string) => void;
    m.prepare.mockReset().mockImplementation(
      (options: { onWaitingForTools: (reason: string) => void }) =>
        new Promise((resolve) => {
          release = resolve;
          options.onWaitingForTools('tool');
        })
    );
    service.requestRestart();
    await vi.waitFor(() => expect(m.order).toEqual(['dialog-open:update:tool']));
    expect(m.quitAndInstall).not.toHaveBeenCalled();
    // 弹层上点「强制退出」→ forceAgentWorkerQuit 让等待以超时结束
    release('timeout');
    await vi.waitFor(() => expect(m.quitAndInstall).toHaveBeenCalledOnce());
    expect(m.order).toEqual(['dialog-open:update:tool', 'dialog-close:update', 'quitAndInstall']);
  });
});

describe('重启更新不等整个回合', () => {
  it('有回合在跑、排队、待答与审批时也直接进安全点，不挂起等回合，不写 interrupted-by-update.json', async () => {
    vi.resetModules();
    const { autoUpdaterService: service } = await import('./AutoUpdater');
    service.init({ on: vi.fn(), once: vi.fn() } as never, false, 'off');
    m.handlers.get('update-downloaded')?.({ version: '9.9.9' });
    m.sent.length = 0;
    m.observation = {
      agentBusy: true,
      queuedCount: 2,
      pendingAskCount: 1,
      pendingApprovalCount: 1,
      windowFocused: true,
    };
    m.prepare.mockReset().mockResolvedValue('checkpointed');
    service.requestRestart();
    await vi.waitFor(() => expect(m.quitAndInstall).toHaveBeenCalledOnce());
    expect(m.prepare).toHaveBeenCalledOnce();
    expect(m.sent.some((status) => 'restartPending' in status)).toBe(false);
    expect(existsSync(path.join(m.userData, 'interrupted-by-update.json'))).toBe(false);
  });
});

describe('下载完成后的自动重启模式', () => {
  const calm = {
    agentBusy: false,
    queuedCount: 0,
    pendingAskCount: 0,
    pendingApprovalCount: 0,
    windowFocused: false,
    userActive: false,
    unsentDraft: false,
  };

  async function downloadedWith(mode: 'off' | 'idle' | 'immediate') {
    vi.resetModules();
    const { autoUpdaterService: service } = await import('./AutoUpdater');
    m.prepare.mockReset().mockResolvedValue('checkpointed');
    service.init({ on: vi.fn(), once: vi.fn() } as never, true, mode);
    m.handlers.get('update-downloaded')?.({ version: '9.9.9' });
    return service;
  }

  it('不等空闲：有 agent 在跑、排队、窗口在前台也装；前台最近有输入先等，输入停了再装', async () => {
    vi.useFakeTimers();
    try {
      m.observation = {
        ...calm,
        agentBusy: true,
        queuedCount: 1,
        windowFocused: true,
        userActive: true,
      };
      await downloadedWith('immediate');
      await vi.advanceTimersByTimeAsync(60_000);
      expect(m.prepare).not.toHaveBeenCalled();
      m.observation = { ...m.observation, userActive: false };
      await vi.advanceTimersByTimeAsync(5_000);
      expect(m.prepare).toHaveBeenCalledOnce();
      expect(m.quitAndInstall).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it('不等空闲：输入框有会丢的草稿时先等', async () => {
    vi.useFakeTimers();
    try {
      m.observation = { ...calm, unsentDraft: true };
      await downloadedWith('immediate');
      await vi.advanceTimersByTimeAsync(60_000);
      expect(m.prepare).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('空闲时：有 agent 在跑不装', async () => {
    vi.useFakeTimers();
    try {
      m.observation = { ...calm, agentBusy: true };
      await downloadedWith('idle');
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(m.prepare).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('关：一直空闲也不装', async () => {
    vi.useFakeTimers();
    try {
      m.observation = calm;
      await downloadedWith('off');
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(m.prepare).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('安装更新途中失败', () => {
  async function downloaded() {
    vi.resetModules();
    const { autoUpdaterService: service } = await import('./AutoUpdater');
    service.init({ on: vi.fn(), once: vi.fn() } as never, false, 'off');
    m.handlers.get('update-downloaded')?.({ version: '9.9.9' });
    m.prepare.mockReset().mockResolvedValue('checkpointed');
    return service;
  }

  it('渲染层落盘一直不回：超时记日志后照常安装，不卡住', async () => {
    const service = await downloaded();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    m.flush.mockImplementationOnce(() => new Promise<void>(() => {}));
    vi.useFakeTimers();
    try {
      const pending = service.requestRestart();
      await vi.advanceTimersByTimeAsync(2_900);
      expect(m.quitAndInstall).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(100);
      expect(m.quitAndInstall).toHaveBeenCalledOnce();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('[updater]'));
      await expect(pending).resolves.toEqual({ ok: true });
    } finally {
      vi.useRealTimers();
      warn.mockRestore();
    }
  });

  it('落盘正常回来：不额外等待，也不记超时日志', async () => {
    const service = await downloaded();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const started = Date.now();
      await expect(service.requestRestart()).resolves.toEqual({ ok: true });
      expect(Date.now() - started).toBeLessThan(1_000);
      expect(m.quitAndInstall).toHaveBeenCalledOnce();
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it('没有已下载的更新：返回失败原因，而不是静默忽略', async () => {
    vi.resetModules();
    const { autoUpdaterService: service } = await import('./AutoUpdater');
    service.init({ on: vi.fn(), once: vi.fn() } as never, false, 'off');
    await expect(service.requestRestart()).resolves.toEqual({
      ok: false,
      reason: 'not-downloaded',
    });
    expect(m.quitAndInstall).not.toHaveBeenCalled();
  });

  it('安装前出错：返回错误信息；重复点击在途时返回 busy', async () => {
    const service = await downloaded();
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    let fail!: (error: Error) => void;
    m.prepare.mockReset().mockImplementation(() => new Promise((_, reject) => (fail = reject)));
    try {
      const pending = service.requestRestart();
      await vi.waitFor(() => expect(m.prepare).toHaveBeenCalledOnce());
      await expect(service.requestRestart()).resolves.toEqual({ ok: false, reason: 'busy' });
      fail(new Error('worker gone'));
      await expect(pending).resolves.toEqual({ ok: false, reason: 'error', error: 'worker gone' });
      expect(m.quitAndInstall).not.toHaveBeenCalled();
    } finally {
      error.mockRestore();
    }
  });

  it('交给 electron-updater 时同步抛错：返回错误，撤掉退出状态，再点能重新安装而不是一直 busy', async () => {
    const service = await downloaded();
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    m.quitAndInstall.mockImplementationOnce(() => {
      throw new Error('installer missing');
    });
    try {
      await expect(service.requestRestart()).resolves.toEqual({
        ok: false,
        reason: 'error',
        error: 'installer missing',
      });
      expect(service.isQuittingForUpdate()).toBe(false);
      await expect(service.requestRestart()).resolves.toEqual({ ok: true });
      expect(m.quitAndInstall).toHaveBeenCalledTimes(2);
    } finally {
      error.mockRestore();
    }
  });

  it('看门狗跟住整个安装；Squirrel 报错（窗口可能已被关掉）时撤掉退出、恢复主窗口并说明原因', async () => {
    vi.resetModules();
    const { autoUpdaterService: service } = await import('./AutoUpdater');
    service.init({ on: vi.fn(), once: vi.fn() } as never, false, 'off');
    m.handlers.get('update-downloaded')?.({ version: '9.9.9' });
    m.prepare.mockReset().mockResolvedValue('checkpointed');
    m.watchdog.begin.mockClear();
    m.watchdog.step.mockClear();
    m.watchdog.cancel.mockClear();
    service.requestRestart();
    await vi.waitFor(() => expect(m.quitAndInstall).toHaveBeenCalledOnce());
    expect(m.watchdog.begin).toHaveBeenCalledWith('update', expect.any(String));
    expect(m.watchdog.step).toHaveBeenCalledWith('等 Squirrel 接手安装');
    m.nativeHandlers.get('before-quit-for-update')?.();
    expect(m.watchdog.step).toHaveBeenLastCalledWith(expect.any(String), { finishing: true });

    m.handlers.get('error')?.(new Error('ShipIt failed'));
    expect(m.order).toContain('cancel');
    expect(m.watchdog.cancel).toHaveBeenCalledOnce();
    expect(service.isQuittingForUpdate()).toBe(false);
    await vi.waitFor(() => expect(m.leaveServerMode).toHaveBeenCalledOnce());
    await vi.waitFor(() =>
      expect(m.showMessageBox).toHaveBeenCalledWith(
        expect.objectContaining({ message: '重启失败：ShipIt failed' })
      )
    );
  });

  it('平时的检查 / 下载错误不动窗口', async () => {
    vi.resetModules();
    const { autoUpdaterService: service } = await import('./AutoUpdater');
    service.init({ on: vi.fn(), once: vi.fn() } as never, false, 'off');
    m.leaveServerMode.mockClear();
    m.watchdog.cancel.mockClear();
    m.handlers.get('error')?.(new Error('net::ERR_INTERNET_DISCONNECTED'));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(m.leaveServerMode).not.toHaveBeenCalled();
    expect(m.watchdog.cancel).not.toHaveBeenCalled();
  });
});

// 内测渠道里最常见的坑：包已经下好躺在硬盘上，用户还没重启装，远端已经发了更高的版本。
// 只装手里的包 → 用户装完还是旧版，得再检查一次才拿到新版，等于更新两遍。
describe('安装前复查远端版本', () => {
  async function downloaded(version: string, autoUpdate = true) {
    vi.resetModules();
    const { autoUpdaterService: service } = await import('./AutoUpdater');
    m.prepare.mockReset().mockResolvedValue('checkpointed');
    service.init({ on: vi.fn(), once: vi.fn() } as never, autoUpdate, 'off');
    m.handlers.get('update-downloaded')?.({ version });
    m.sent.length = 0;
    return service;
  }

  it('已下载 beta.34、远端已到 beta.36：不装 34，直接改成下 36', async () => {
    const service = await downloaded('0.3.16-beta.34');
    m.check.mockResolvedValue({ updateInfo: { version: '0.3.16-beta.36' } });

    await expect(service.requestRestart()).resolves.toEqual({ ok: false, reason: 'superseded' });
    expect(m.quitAndInstall).not.toHaveBeenCalled();
    // 连 agent 安全点都还没进：不该为了装旧包打断在跑的会话
    expect(m.prepare).not.toHaveBeenCalled();
    expect(m.sent.at(-1)).toMatchObject({
      status: 'downloading',
      info: { version: '0.3.16-beta.36' },
      supersededFrom: '0.3.16-beta.34',
    });

    // 36 下好之后再点重启：这次没有更高的版本，正常安装
    m.handlers.get('update-downloaded')?.({ version: '0.3.16-beta.36' });
    await expect(service.requestRestart()).resolves.toEqual({ ok: true });
    expect(m.quitAndInstall).toHaveBeenCalledOnce();
  });

  it('已下载与远端同版本：复查不拦，正常安装', async () => {
    const service = await downloaded('0.3.16-beta.36');
    m.check.mockResolvedValue({ updateInfo: { version: '0.3.16-beta.36' } });
    await expect(service.requestRestart()).resolves.toEqual({ ok: true });
    expect(m.quitAndInstall).toHaveBeenCalledOnce();
    expect(m.sent.some((status) => status.supersededFrom)).toBe(false);
  });

  it('远端更低（回滚场景）：不自动降级，照装手里的', async () => {
    const service = await downloaded('0.3.16-beta.36');
    m.check.mockResolvedValue({ updateInfo: { version: '0.3.16-beta.35' } });
    await expect(service.requestRestart()).resolves.toEqual({ ok: true });
    expect(m.quitAndInstall).toHaveBeenCalledOnce();
  });

  it('远端版本串比较不了：不猜，照装手里的', async () => {
    const service = await downloaded('0.3.16-beta.34');
    m.check.mockResolvedValue({ updateInfo: { version: 'latest-beta' } });
    await expect(service.requestRestart()).resolves.toEqual({ ok: true });
    expect(m.quitAndInstall).toHaveBeenCalledOnce();
  });

  it('复查本身失败（断网）：不挡住用户装已下载的包', async () => {
    const service = await downloaded('0.3.16-beta.34');
    m.check.mockRejectedValue(new Error('net::ERR_INTERNET_DISCONNECTED'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await expect(service.requestRestart()).resolves.toEqual({ ok: true });
      expect(m.quitAndInstall).toHaveBeenCalledOnce();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('[updater]'), expect.anything());
    } finally {
      warn.mockRestore();
    }
  });

  // electron-updater 的 checkForUpdates 失败时先同步发 error 事件、再拒绝（AppUpdater.checkForUpdates）
  function failingCheck(message: string) {
    const error = new Error(message);
    m.handlers.get('error')?.(error, `Cannot check for updates: ${error.stack}`);
    return Promise.reject(error);
  }

  it('复查断网且 electron-updater 先发了 error：不撤掉已下载的包，照装，不报失败', async () => {
    const service = await downloaded('0.3.16-beta.34');
    m.check.mockImplementation(() => failingCheck('net::ERR_INTERNET_DISCONNECTED'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await expect(service.requestRestart()).resolves.toEqual({ ok: true });
      expect(m.quitAndInstall).toHaveBeenCalledOnce();
      expect(m.sent.some((status) => status.status === 'error')).toBe(false);
    } finally {
      warn.mockRestore();
    }
  });

  it('复查超时后照装，检查随后才报错：不当成安装失败，不打断退出、不弹「重启失败」', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const service = await downloaded('0.3.16-beta.34');
      let fail!: () => void;
      m.check.mockImplementation(
        () =>
          new Promise((_, reject) => {
            fail = () => {
              failingCheck('net::ERR_TIMED_OUT').catch(reject);
            };
          })
      );
      const restart = service.requestRestart();
      await vi.advanceTimersByTimeAsync(15_000);
      await expect(restart).resolves.toEqual({ ok: true });
      expect(m.quitAndInstall).toHaveBeenCalledOnce();

      fail();
      await vi.advanceTimersByTimeAsync(0);
      expect(service.isQuittingForUpdate()).toBe(true);
      expect(m.showMessageBox).not.toHaveBeenCalled();
      expect(m.sent.some((status) => status.status === 'error')).toBe(false);
    } finally {
      vi.useRealTimers();
      warn.mockRestore();
    }
  });
  it('自动更新关着（不会自动下载）：撤掉旧包后改成「发现新版本」，等用户点下载', async () => {
    const service = await downloaded('0.3.16-beta.34', false);
    m.check.mockResolvedValue({ updateInfo: { version: '0.3.16-beta.36' } });
    await expect(service.requestRestart()).resolves.toEqual({ ok: false, reason: 'superseded' });
    expect(m.quitAndInstall).not.toHaveBeenCalled();
    expect(m.sent.at(-1)).toMatchObject({
      status: 'available',
      info: { version: '0.3.16-beta.36' },
    });
  });

  it('包下好之后不再定时问远端（内测出新版也不反复换包提示）；点重启更新时仍会复查一次', async () => {
    vi.useFakeTimers();
    try {
      const service = await downloaded('0.3.16-beta.34');
      m.check.mockResolvedValue({ updateInfo: { version: '0.3.16-beta.36' } });
      await vi.advanceTimersByTimeAsync(30 * 60_000);
      await vi.advanceTimersByTimeAsync(4 * 60 * 60_000 + 60_000);
      expect(m.check).not.toHaveBeenCalled();
      expect(m.sent.some((status) => status.supersededFrom)).toBe(false);

      await expect(service.requestRestart()).resolves.toEqual({ ok: false, reason: 'superseded' });
      expect(m.check).toHaveBeenCalledOnce();
      expect(m.quitAndInstall).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('同一个包被复查时重新校验（electron-updater 会再发一次 update-downloaded）：不重置空闲计时、不重发状态', async () => {
    const service = await downloaded('0.3.16-beta.36');
    m.check.mockResolvedValue({ updateInfo: { version: '0.3.16-beta.36' } });
    await service.checkForUpdates();
    const sent = m.sent.length;
    m.handlers.get('update-downloaded')?.({ version: '0.3.16-beta.36' });
    expect(m.sent.length).toBe(sent);
    await expect(service.requestRestart()).resolves.toEqual({ ok: true });
    expect(m.quitAndInstall).toHaveBeenCalledOnce();
  });

  it('重新下载最新版的进度条一直带着目标版本号，不会只剩「发现更新版本 ，正在重新下载」', async () => {
    const service = await downloaded('0.3.16-beta.34');
    m.check.mockResolvedValue({ updateInfo: { version: '0.3.16-beta.36' } });
    await expect(service.requestRestart()).resolves.toEqual({ ok: false, reason: 'superseded' });
    m.handlers.get('download-progress')?.({
      percent: 40,
      bytesPerSecond: 1,
      total: 100,
      transferred: 40,
    });
    expect(m.sent.at(-1)).toMatchObject({
      status: 'downloading',
      info: { version: '0.3.16-beta.36' },
      supersededFrom: '0.3.16-beta.34',
    });
  });

  it('下载进度与改下更高版本时持续带上完整 info（含 releaseNotes），下载中途查 currentStatus 不丢日志', async () => {
    vi.resetModules();
    const { autoUpdaterService: service } = await import('./AutoUpdater');
    service.init({ on: vi.fn(), once: vi.fn() } as never, true, 'off');

    m.handlers.get('update-available')?.({
      version: '0.3.16-beta.57',
      releaseNotes: '## 新功能\n\n- 保留更新日志',
      releaseName: 'Beta 57',
    });
    m.handlers.get('download-progress')?.({
      percent: 12,
      bytesPerSecond: 10,
      total: 100,
      transferred: 12,
    });

    expect(m.sent.at(-1)).toMatchObject({
      status: 'downloading',
      info: {
        version: '0.3.16-beta.57',
        releaseNotes: '## 新功能\n\n- 保留更新日志',
        releaseName: 'Beta 57',
      },
    });
    expect(service.currentStatus()).toMatchObject({
      status: 'downloading',
      info: {
        version: '0.3.16-beta.57',
        releaseNotes: '## 新功能\n\n- 保留更新日志',
      },
    });

    m.handlers.get('update-downloaded')?.({ version: '0.3.16-beta.57' });
    m.check.mockResolvedValue({
      updateInfo: {
        version: '0.3.16-beta.58',
        releaseNotes: '## 修复\n\n- beta 58 notes',
      },
    });
    await expect(service.requestRestart()).resolves.toEqual({ ok: false, reason: 'superseded' });
    expect(m.sent.at(-1)).toMatchObject({
      status: 'downloading',
      supersededFrom: '0.3.16-beta.57',
      info: { version: '0.3.16-beta.58', releaseNotes: '## 修复\n\n- beta 58 notes' },
    });
    m.handlers.get('download-progress')?.({
      percent: 40,
      bytesPerSecond: 10,
      total: 100,
      transferred: 40,
    });
    expect(m.sent.at(-1)).toMatchObject({
      status: 'downloading',
      supersededFrom: '0.3.16-beta.57',
      info: { version: '0.3.16-beta.58', releaseNotes: '## 修复\n\n- beta 58 notes' },
    });
  });

  it('已经在等 agent 安全点准备安装：定时复查不再去问远端，不会在安装途中把手里的包换掉', async () => {
    vi.useFakeTimers();
    try {
      const service = await downloaded('0.3.16-beta.34');
      m.check.mockResolvedValue({ updateInfo: { version: '0.3.16-beta.34' } });
      let release!: (value: string) => void;
      m.prepare.mockReset().mockImplementation(() => new Promise((resolve) => (release = resolve)));
      const pending = service.requestRestart();
      await vi.advanceTimersByTimeAsync(0);
      expect(m.prepare).toHaveBeenCalledOnce();
      expect(m.check).toHaveBeenCalledOnce();

      // 等安全点期间远端发了更高版本，30 分钟复查正好到点
      m.check.mockResolvedValue({ updateInfo: { version: '0.3.16-beta.36' } });
      await vi.advanceTimersByTimeAsync(30 * 60_000);
      expect(m.check).toHaveBeenCalledOnce();
      expect(m.sent.some((status) => status.supersededFrom)).toBe(false);

      release('checkpointed');
      await expect(pending).resolves.toEqual({ ok: true });
      expect(m.quitAndInstall).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it('自动重启：复查远端期间用户开始输入，不在他手下重启', async () => {
    vi.useFakeTimers();
    try {
      const calm = {
        agentBusy: false,
        queuedCount: 0,
        pendingAskCount: 0,
        pendingApprovalCount: 0,
        windowFocused: false,
        userActive: false,
        unsentDraft: false,
      };
      m.observation = calm;
      m.check.mockImplementation(
        () =>
          new Promise((resolve) =>
            setTimeout(() => resolve({ updateInfo: { version: '0.3.16-beta.34' } }), 10_000)
          )
      );
      vi.resetModules();
      const { autoUpdaterService: service } = await import('./AutoUpdater');
      m.prepare.mockReset().mockResolvedValue('checkpointed');
      service.init({ on: vi.fn(), once: vi.fn() } as never, true, 'immediate');
      m.handlers.get('update-downloaded')?.({ version: '0.3.16-beta.34' });
      await vi.advanceTimersByTimeAsync(0);
      expect(m.check).toHaveBeenCalledOnce();

      m.observation = { ...calm, windowFocused: true, userActive: true };
      await vi.advanceTimersByTimeAsync(10_000);
      expect(m.quitAndInstall).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

// 复查一旦在 autoDownload 开着时问远端，electron-updater 就会把同一个包再下一次、
// 关掉旧本地代理换新代理再交给 Squirrel.Mac：前一次还在跑的 ditto 被清掉，报 ENOENT 的假失败。
describe('同一份包不二次交给原生安装器', () => {
  function squirrelArchiverError() {
    return Object.assign(
      new Error(
        'ditto: /Library/Caches/com.j3n5en.enso-code.ShipIt/update.CZ6fqrJ/EnsoCode.app: ' +
          'No such file or directory'
      ),
      { code: 1, domain: 'SQRLZipArchiverErrorDomain' }
    );
  }

  async function downloaded(version: string, autoUpdate = true) {
    vi.resetModules();
    const { autoUpdaterService: service } = await import('./AutoUpdater');
    m.prepare.mockReset().mockResolvedValue('checkpointed');
    service.init({ on: vi.fn(), once: vi.fn() } as never, autoUpdate, 'off');
    m.handlers.get('update-downloaded')?.({ version });
    m.sent.length = 0;
    return service;
  }

  it('交接在途：checkForUpdates 不再问 electron-updater；交接结束（下载失败）后恢复', async () => {
    vi.resetModules();
    const { autoUpdaterService: service } = await import('./AutoUpdater');
    service.init({ on: vi.fn(), once: vi.fn() } as never, true, 'off');
    m.handlers.get('update-available')?.({ version: '0.3.16-beta.57' });
    m.check.mockResolvedValue({ updateInfo: { version: '0.3.16-beta.57' } });

    // 下载还在跑：再问一次远端就要重新下载同一个包、再交接一次
    await expect(service.checkForUpdates()).resolves.toEqual({ ok: true, status: 'available' });
    expect(m.check).not.toHaveBeenCalled();

    // 下载失败：闸门放掉，检查照常
    m.handlers.get('error')?.(new Error('net::ERR_INTERNET_DISCONNECTED'));
    await expect(service.checkForUpdates()).resolves.toEqual({ ok: true, status: 'available' });
    expect(m.check).toHaveBeenCalledOnce();
  });

  it('安装前复查只问版本：期间 autoDownload 关着、结束后恢复，同一版本不重新下载不重新交接', async () => {
    const service = await downloaded('0.3.16-beta.36');
    const seen: unknown[] = [];
    m.check.mockImplementation(async () => {
      seen.push(m.api?.autoDownload);
      return { updateInfo: { version: '0.3.16-beta.36' } };
    });

    await expect(service.requestRestart()).resolves.toEqual({ ok: true });
    expect(seen).toEqual([false]);
    expect(m.api?.autoDownload).toBe(true);
    expect(m.api?.autoInstallOnAppQuit).toBe(true);
    expect(m.download).not.toHaveBeenCalled();
    expect(m.quitAndInstall).toHaveBeenCalledOnce();
  });

  it('复查发现更高版本：恢复 autoDownload 之后才下载最新版', async () => {
    const service = await downloaded('0.3.16-beta.34');
    const seen: unknown[] = [];
    m.check.mockResolvedValue({ updateInfo: { version: '0.3.16-beta.36' } });
    m.download.mockImplementation(() => {
      seen.push(m.api?.autoDownload);
      return Promise.resolve([]);
    });

    await expect(service.requestRestart()).resolves.toEqual({ ok: false, reason: 'superseded' });
    expect(seen).toEqual([true]);
    expect(m.sent.at(-1)).toMatchObject({
      status: 'downloading',
      info: { version: '0.3.16-beta.36' },
      supersededFrom: '0.3.16-beta.34',
    });
  });

  it('复查超时：那次检查还在跑就先不让它自动下载，等它落地才恢复', async () => {
    vi.useFakeTimers();
    try {
      const service = await downloaded('0.3.16-beta.36');
      let releaseCheck!: (value: { updateInfo: { version: string } }) => void;
      m.check.mockImplementation(() => new Promise((resolve) => (releaseCheck = resolve)));

      const pending = service.requestRestart();
      await vi.advanceTimersByTimeAsync(15_000);
      // 超时不该挡住安装
      await expect(pending).resolves.toEqual({ ok: true });
      expect(m.quitAndInstall).toHaveBeenCalledOnce();
      expect(m.api?.autoDownload).toBe(false);

      releaseCheck({ updateInfo: { version: '0.3.16-beta.36' } });
      await vi.advanceTimersByTimeAsync(0);
      expect(m.api?.autoDownload).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('被后续交接取代的 Squirrel 解档错误：只记日志，不报失败也不撤掉手里的包', async () => {
    const service = await downloaded('0.3.16-beta.34');
    m.check.mockResolvedValue({ updateInfo: { version: '0.3.16-beta.36' } });
    m.download.mockImplementation(() => new Promise(() => {}));
    await expect(service.requestRestart()).resolves.toEqual({ ok: false, reason: 'superseded' });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      // 前一次交接的 ditto 在后一次接手时找不到文件：这是陈旧错误，不是安装失败
      m.handlers.get('error')?.(squirrelArchiverError());
      expect(m.sent.some((status) => status.status === 'error')).toBe(false);
      expect(m.showMessageBox).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('[updater]'));

      // 后一次交接成功：状态照常落到已下载
      m.handlers.get('update-downloaded')?.({ version: '0.3.16-beta.36' });
      expect(m.sent.at(-1)).toMatchObject({
        status: 'downloaded',
        info: { version: '0.3.16-beta.36' },
      });
    } finally {
      warn.mockRestore();
    }
  });

  it('没有被取代的 Squirrel 解档错误：照常报错，真失败不会被吞掉', async () => {
    const service = await downloaded('0.3.16-beta.36');
    m.check.mockResolvedValue({ updateInfo: { version: '0.3.16-beta.36' } });
    await expect(service.requestRestart()).resolves.toEqual({ ok: true });
    expect(m.quitAndInstall).toHaveBeenCalledOnce();

    m.handlers.get('error')?.(squirrelArchiverError());
    expect(service.isQuittingForUpdate()).toBe(false);
    await vi.waitFor(() =>
      expect(m.showMessageBox).toHaveBeenCalledWith(
        expect.objectContaining({ message: expect.stringContaining('重启失败') })
      )
    );
  });
});

async function freshService(autoUpdate: boolean) {
  vi.resetModules();
  const { autoUpdaterService: service } = await import('./AutoUpdater');
  service.init({ on: vi.fn(), once: vi.fn() } as never, autoUpdate, 'off');
  return service;
}

function progress(transferred: number) {
  m.handlers.get('download-progress')?.({
    percent: transferred,
    bytesPerSecond: 1,
    total: 100,
    transferred,
  });
}

describe('下载停滞看门狗', () => {
  it('进度停在 2% 满 5 分钟：取消这次下载并报失败', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const service = await freshService(false);
      m.download.mockImplementation(() => new Promise(() => {}));
      void service.downloadUpdate();
      const token = m.download.mock.calls[0][0] as { cancelled: boolean };
      progress(2);
      await vi.advanceTimersByTimeAsync(5 * 60_000 - 1);
      expect(token.cancelled).toBe(false);
      expect(m.sent.some((status) => status.status === 'error')).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(token.cancelled).toBe(true);
      expect(m.sent.at(-1)).toMatchObject({
        status: 'error',
        error: expect.stringContaining('stalled'),
      });
    } finally {
      vi.useRealTimers();
      warn.mockRestore();
    }
  });

  it('慢但一直有进展：不被误杀；之后真停住 5 分钟才取消', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const service = await freshService(false);
      m.download.mockImplementation(() => new Promise(() => {}));
      void service.downloadUpdate();
      const token = m.download.mock.calls[0][0] as { cancelled: boolean };
      progress(10);
      await vi.advanceTimersByTimeAsync(4 * 60_000);
      progress(20);
      await vi.advanceTimersByTimeAsync(4 * 60_000);
      // 同一个字节数重复上报不算进展
      progress(30);
      await vi.advanceTimersByTimeAsync(2 * 60_000);
      progress(30);
      await vi.advanceTimersByTimeAsync(2 * 60_000);
      expect(token.cancelled).toBe(false);
      expect(m.sent.some((status) => status.status === 'error')).toBe(false);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(token.cancelled).toBe(true);
      expect(m.sent.at(-1)).toMatchObject({ status: 'error' });
    } finally {
      vi.useRealTimers();
      warn.mockRestore();
    }
  });

  it('字节已经下完、交给原生安装器期间没有进度：不算停滞', async () => {
    vi.useFakeTimers();
    try {
      const service = await freshService(false);
      m.download.mockImplementation(() => new Promise(() => {}));
      void service.downloadUpdate();
      const token = m.download.mock.calls[0][0] as { cancelled: boolean };
      progress(100);
      await vi.advanceTimersByTimeAsync(30 * 60_000);
      expect(token.cancelled).toBe(false);
      expect(m.sent.some((status) => status.status === 'error')).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('自动下载：拿 electron-updater 给的取消句柄，停滞时取消它', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const token = { cancelled: false, cancel: vi.fn(() => (token.cancelled = true)) };
      let rejectDownload!: (error: Error) => void;
      m.check.mockImplementation(async () => {
        m.handlers.get('update-available')?.({ version: '0.3.16-beta.57' });
        return {
          updateInfo: { version: '0.3.16-beta.57' },
          cancellationToken: token,
          downloadPromise: new Promise((_, reject) => (rejectDownload = reject)),
        };
      });
      await freshService(true);
      await vi.advanceTimersByTimeAsync(3_000);
      expect(m.check).toHaveBeenCalledOnce();
      progress(2);
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect(token.cancel).toHaveBeenCalledOnce();
      expect(m.sent.at(-1)).toMatchObject({ status: 'error' });
      // electron-updater 对取消不发 error，只让下载 promise 拒绝：被接住，不成未处理的 rejection
      rejectDownload(new Error('cancelled'));
      await vi.advanceTimersByTimeAsync(0);
      expect(readUpdateRetry(m.userData)).toMatchObject({
        version: '0.3.16-beta.57',
        failures: 1,
      });
    } finally {
      vi.useRealTimers();
      warn.mockRestore();
    }
  });
});

describe('下载失败退避与上限', () => {
  const version = '0.3.16-beta.57';

  it('连续失败 3 次后不再自动重下这一版，失败状态不被「发现新版本」盖掉；手动重试清零', async () => {
    vi.useFakeTimers();
    try {
      const service = await freshService(true);
      await vi.advanceTimersByTimeAsync(3_000);
      expect(m.check).toHaveBeenCalledOnce();

      m.handlers.get('update-available')?.({ version });
      m.handlers.get('error')?.(new Error('net::ERR_CONNECTION_RESET'));
      expect(m.sent.at(-1)).toMatchObject({ status: 'error' });
      expect(m.sent.at(-1)?.downloadRetryExhausted).toBeUndefined();

      // 1 分钟后自动重试
      await vi.advanceTimersByTimeAsync(60_000 - 1);
      expect(m.check).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(1);
      expect(m.check).toHaveBeenCalledTimes(2);
      m.handlers.get('error')?.(new Error('net::ERR_CONNECTION_RESET'));
      expect(m.sent.at(-1)?.downloadRetryExhausted).toBeUndefined();

      // 再退 10 分钟
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(m.check).toHaveBeenCalledTimes(3);
      m.handlers.get('error')?.(new Error('net::ERR_CONNECTION_RESET'));
      expect(m.sent.at(-1)).toMatchObject({ status: 'error', downloadRetryExhausted: true });

      // 之后的周期检查只看远端有没有更新的版本：还是这一版就不下载、不发状态
      const autoDownloadSeen: unknown[] = [];
      m.check.mockImplementation(async () => {
        autoDownloadSeen.push(m.api?.autoDownload);
        m.handlers.get('update-available')?.({ version });
        return { updateInfo: { version } };
      });
      const sentBefore = m.sent.length;
      await vi.advanceTimersByTimeAsync(6 * 60 * 60_000);
      expect(autoDownloadSeen.length).toBeGreaterThan(0);
      expect(autoDownloadSeen.every((value) => value === false)).toBe(true);
      expect(m.download).not.toHaveBeenCalled();
      expect(m.sent.length).toBe(sentBefore);
      expect(service.currentStatus()).toMatchObject({
        status: 'error',
        downloadRetryExhausted: true,
      });

      // 用户点「重试」：清掉记账，按第一次失败重新计数
      await service.checkForUpdates({ manual: true });
      expect(readUpdateRetry(m.userData)).toBeNull();
      expect(m.sent.at(-1)).toMatchObject({ status: 'available' });
      m.handlers.get('error')?.(new Error('net::ERR_CONNECTION_RESET'));
      expect(m.sent.at(-1)).toMatchObject({ status: 'error' });
      expect(m.sent.at(-1)?.downloadRetryExhausted).toBeUndefined();
      expect(readUpdateRetry(m.userData)).toMatchObject({ version, failures: 1 });

      // 手动点下载同样清零
      await service.downloadUpdate();
      expect(m.download).toHaveBeenCalledOnce();
      expect(readUpdateRetry(m.userData)).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('失败到上限后远端出了更新的版本：自动下载新版', async () => {
    vi.useFakeTimers();
    try {
      writeUpdateRetry(m.userData, { version, failures: 3, nextAttemptAt: Date.now() - 1 });
      m.check.mockImplementation(async () => {
        m.handlers.get('update-available')?.({ version: '0.3.16-beta.58' });
        return { updateInfo: { version: '0.3.16-beta.58' } };
      });
      await freshService(true);
      await vi.advanceTimersByTimeAsync(3_000);
      expect(m.check).toHaveBeenCalledOnce();
      expect(m.download).toHaveBeenCalledOnce();
      expect(readUpdateRetry(m.userData)).toBeNull();
      expect(m.sent.at(-1)).toMatchObject({
        status: 'downloading',
        info: { version: '0.3.16-beta.58' },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('到上限后只问版本的复查（真实库会先发 checking-for-update）：不发「检查中」盖掉已暂停；重启后能看到已暂停，已在显示时不重复广播', async () => {
    vi.useFakeTimers();
    try {
      writeUpdateRetry(m.userData, { version, failures: 3, nextAttemptAt: Date.now() - 1 });
      m.check.mockImplementation(async () => {
        m.handlers.get('checking-for-update')?.();
        m.handlers.get('update-available')?.({ version });
        return { updateInfo: { version } };
      });
      const service = await freshService(true);
      await vi.advanceTimersByTimeAsync(3_000);
      expect(m.check).toHaveBeenCalledOnce();
      expect(m.download).not.toHaveBeenCalled();
      expect(m.sent.some((status) => status.status === 'checking')).toBe(false);
      expect(service.currentStatus()).toMatchObject({
        status: 'error',
        downloadRetryExhausted: true,
      });

      // 下一次周期复查还是这一版：什么都不发（每发一次横幅就会被重新展开）
      const sentBefore = m.sent.length;
      await vi.advanceTimersByTimeAsync(4 * 60 * 60_000);
      expect(m.check).toHaveBeenCalledTimes(2);
      expect(m.sent.length).toBe(sentBefore);
      expect(service.currentStatus()).toMatchObject({ downloadRetryExhausted: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it('退避时间点落盘，重启后照样生效：没到点不检查，到点才重试', async () => {
    vi.useFakeTimers();
    try {
      await freshService(true);
      await vi.advanceTimersByTimeAsync(3_000);
      m.handlers.get('update-available')?.({ version });
      m.handlers.get('error')?.(new Error('net::ERR_CONNECTION_RESET'));
      const record = readUpdateRetry(m.userData);
      expect(record).toMatchObject({ version, failures: 1 });
      expect(record?.nextAttemptAt).toBeGreaterThan(Date.now());

      // 进程退出：旧实例的定时器全没了
      vi.clearAllTimers();
      m.check.mockClear();
      await freshService(true);
      await vi.advanceTimersByTimeAsync(3_000);
      expect(m.check).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync((record?.nextAttemptAt ?? 0) - Date.now());
      expect(m.check).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it('记录的目标版本已不比当前版本新（已经装上了）：作废，启动检查照常', async () => {
    vi.useFakeTimers();
    try {
      writeUpdateRetry(m.userData, {
        version: '0.3.16-beta.50',
        failures: 3,
        nextAttemptAt: Date.now() + 60 * 60_000,
      });
      await freshService(true);
      await vi.advanceTimersByTimeAsync(3_000);
      expect(m.check).toHaveBeenCalledOnce();
      expect(readUpdateRetry(m.userData)).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('原生安装器报错不算下载失败', () => {
  const version = '0.3.16-beta.57';

  it('字节下完、交给 Squirrel 后的报错不记下载失败，也不显示「网络不稳定」', async () => {
    await freshService(false);
    m.handlers.get('update-available')?.({ version });
    // 前两次是真的下载失败：累加计数，但还没到上限
    m.handlers.get('error')?.(new Error('net::ERR_CONNECTION_RESET'));
    m.handlers.get('error')?.(new Error('net::ERR_CONNECTION_RESET'));
    expect(readUpdateRetry(m.userData)).toMatchObject({ version, failures: 2 });

    // 第三次字节下完，交给 Squirrel 后拒装（签名不匹配）
    progress(100);
    m.handlers.get('error')?.(new Error('Code signature at URL did not pass validation'));
    expect(readUpdateRetry(m.userData)).toBeNull();
    expect(m.sent.at(-1)).toMatchObject({ status: 'error' });
    expect(m.sent.at(-1)?.downloadRetryExhausted).toBeUndefined();

    // 反复遇到安装器拒装也不该累加到上限、显示「网络不稳定」
    progress(100);
    m.handlers.get('error')?.(new Error('Code signature at URL did not pass validation'));
    progress(100);
    m.handlers.get('error')?.(new Error('Code signature at URL did not pass validation'));
    expect(readUpdateRetry(m.userData)).toBeNull();
    expect(m.sent.at(-1)?.downloadRetryExhausted).toBeUndefined();
  });
});

describe('运行中时钟回拨不推迟自动检查', () => {
  const version = '0.3.16-beta.57';

  it('失败退避期间时钟回拨 2 小时：到原定退避时间照样自动检查', async () => {
    vi.useFakeTimers();
    try {
      await freshService(true);
      await vi.advanceTimersByTimeAsync(3_000);
      expect(m.check).toHaveBeenCalledOnce();
      m.handlers.get('update-available')?.({ version });
      m.handlers.get('error')?.(new Error('net::ERR_CONNECTION_RESET'));
      expect(readUpdateRetry(m.userData)).toMatchObject({ version, failures: 1 });

      vi.setSystemTime(Date.now() - 2 * 60 * 60_000);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(m.check).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('落盘的重试时间超出退避上限（时钟回拨后重启）：最多等退避上限就自动检查', async () => {
    vi.useFakeTimers();
    try {
      writeUpdateRetry(m.userData, {
        version,
        failures: 1,
        nextAttemptAt: Date.now() + 10 * 60 * 60_000,
      });
      await freshService(true);
      await vi.advanceTimersByTimeAsync(4 * 60 * 60_000 - 1);
      expect(m.check).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(m.check).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('缓存命中交给 Squirrel 解档不误判停滞', () => {
  it('没有 download-progress、解档慢于 5 分钟：看门狗不取消、不报失败', async () => {
    vi.useFakeTimers();
    try {
      const service = await freshService(false);
      m.download.mockImplementation(() => new Promise(() => {}));
      void service.downloadUpdate();
      const token = m.download.mock.calls[0][0] as { cancelled: boolean };
      // 缓存命中：整个过程没有 download-progress，交给 Squirrel 解档拖了很久
      await vi.advanceTimersByTimeAsync(30 * 60_000);
      expect(token.cancelled).toBe(false);
      expect(m.sent.some((status) => status.status === 'error')).toBe(false);
      expect(readUpdateRetry(m.userData)).toBeNull();
      m.handlers.get('update-downloaded')?.({ version: '0.3.16-beta.58' });
      expect(m.sent.at(-1)).toMatchObject({ status: 'downloaded' });
    } finally {
      vi.useRealTimers();
    }
  });
});

// Windows 安装包的「后台预解压」：应用侧只负责什么时候跑、失败怎么退。
// 具体行为在 updatePreextract.test.ts；这里守住五个生命周期钩子都接上了。
describe('Windows 后台预解压的生命周期钩子', () => {
  async function downloaded(downloadedFile?: string) {
    vi.resetModules();
    const { autoUpdaterService: service } = await import('./AutoUpdater');
    m.prepare.mockReset().mockResolvedValue('checkpointed');
    service.init({ on: vi.fn(), once: vi.fn() } as never, true, 'off');
    m.handlers.get('update-downloaded')?.({ version: '9.9.9', downloadedFile });
    return service;
  }

  it('启动初始化：清理过期 stage 并挂上退出兜底', async () => {
    await downloaded();
    expect(m.preextract.cleanupOnStartup).toHaveBeenCalledOnce();
    expect(m.preextract.attachQuitHold).toHaveBeenCalledOnce();
  });

  it('下载完成：把 downloadedFile 交给预解压，并把空闲信号转发过去', async () => {
    vi.resetModules();
    const { autoUpdaterService: service } = await import('./AutoUpdater');
    const windowStub = { on: vi.fn(), once: vi.fn() };
    service.init(windowStub as never, true, 'off');
    m.handlers.get('update-downloaded')?.({
      version: '9.9.9',
      downloadedFile: 'C:\\Users\\me\\AppData\\Local\\enso-code-updater\\EnsoCode-Setup-9.9.9.exe',
    });
    expect(m.preextract.noteDownload).toHaveBeenCalledWith(
      '9.9.9',
      'C:\\Users\\me\\AppData\\Local\\enso-code-updater\\EnsoCode-Setup-9.9.9.exe'
    );
    // 有待跑的版本时，窗口 focus/blur 才会把「用户空闲了吗」送过去
    m.preextract.pendingVersion.mockReturnValue('9.9.9');
    m.observation = { windowFocused: false, userActive: false };
    // 第一个 focus 监听是周期检查，第二个才是转发空闲状态
    const onFocus = windowStub.on.mock.calls.filter(([event]) => event === 'focus').at(-1)?.[1];
    onFocus?.();
    expect(m.preextract.noteIdleState).toHaveBeenCalledWith({
      windowFocused: false,
      userActive: false,
    });
  });

  it('撤掉待重启（远端已更高）：停掉预解压并清掉 stage', async () => {
    const service = await downloaded();
    m.handlers.get('update-downloaded')?.({ version: '0.3.16-beta.34' });
    m.check.mockResolvedValue({ updateInfo: { version: '0.3.16-beta.36' } });
    await expect(service.requestRestart()).resolves.toEqual({ ok: false, reason: 'superseded' });
    expect(m.preextract.cancel).toHaveBeenCalledWith(expect.stringContaining('superseded'));
    expect(m.preextract.cleanupStage).toHaveBeenCalledWith(expect.stringContaining('superseded'));
  });

  it('原生安装器拒装（已下好时收到 error）：停掉预解压并清掉 stage', async () => {
    await downloaded();
    m.handlers.get('update-downloaded')?.({ version: '9.9.9' });
    m.handlers.get('error')?.(new Error('installer rejected the package'));
    expect(m.preextract.cancel).toHaveBeenCalled();
    expect(m.preextract.cleanupStage).toHaveBeenCalled();
  });

  it('退出安装前先等预解压收尾（wait-or-kill），再交给 electron-updater', async () => {
    const service = await downloaded();
    m.preextract.settleForQuit.mockImplementation(async () => {
      m.order.push('settle');
      return 'killed';
    });
    await expect(service.requestRestart()).resolves.toEqual({ ok: true });
    expect(m.order).toEqual(['dialog-close:update', 'settle', 'quitAndInstall']);
  });
});
