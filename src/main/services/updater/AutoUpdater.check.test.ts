// 手动检查更新必须把结果交回调用方：有更新、已是最新、已下载、失败都不能再吞掉。
import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  version: '0.3.15-beta.319',
  handlers: new Map<string, (...args: unknown[]) => void>(),
  check: vi.fn(),
  sent: [] as Array<Record<string, unknown>>,
}));

vi.mock('@electron-toolkit/utils', () => ({ is: { dev: false } }));
vi.mock('electron', () => ({
  app: {
    getPath: () => '/tmp/enso-updater-check',
    getVersion: () => m.version,
    on: vi.fn(),
  },
  BaseWindow: { getAllWindows: () => [{}], getFocusedWindow: () => null },
  BrowserWindow: { getAllWindows: () => [{}], getFocusedWindow: () => null },
  autoUpdater: { on: vi.fn() },
  dialog: { showMessageBox: vi.fn() },
}));
vi.mock('electron-updater', () => {
  class CancellationToken {
    cancelled = false;
    cancel() {
      this.cancelled = true;
    }
  }
  return {
    default: {
      CancellationToken,
      autoUpdater: {
        on: (event: string, handler: (...args: unknown[]) => void) =>
          m.handlers.set(event, handler),
        checkForUpdates: () => m.check(),
        downloadUpdate: vi.fn(),
        quitAndInstall: vi.fn(),
      },
    },
  };
});
vi.mock('../../ipc/sessionIndex', () => ({ needsQuitCheckpoint: () => false }));
vi.mock('../../ipc/settings', () => ({
  flushSettings: vi.fn(),
  readLocale: () => 'zh',
  writeTrayReenterAfterUpdate: vi.fn(),
}));
vi.mock('../../windows/createAppWindow', () => ({
  sendToAllWindows: (_channel: string, status: Record<string, unknown>) => m.sent.push(status),
}));
vi.mock('../exitInterruptHost', () => ({ markExitForUpdate: vi.fn() }));
vi.mock('../appQuitWatchdog', () => ({
  quitWatchdog: { begin: vi.fn(), step: vi.fn(), cancel: vi.fn() },
}));
vi.mock('./idleRestartSnapshot', () => ({ currentIdleRestartObservation: () => ({}) }));
vi.mock('../agentHost', () => ({
  prepareAgentWorkerForQuit: vi.fn(),
  cancelAgentQuitCheckpoint: vi.fn(),
}));
vi.mock('../../ipc/appRestart', () => ({ waitWithExitDialog: vi.fn() }));
vi.mock('../appServerMode', () => ({
  flushRendererPersist: async () => {},
  isServerMode: () => false,
  leaveServerMode: vi.fn(),
}));

async function fresh(autoUpdate = false) {
  vi.resetModules();
  const { autoUpdaterService } = await import('./AutoUpdater');
  autoUpdaterService.init({ on: vi.fn(), once: vi.fn() } as never, autoUpdate, 'off');
  return autoUpdaterService;
}

/** electron-updater 取不到渠道 yml 时抛的错：Beta 渠道最终指向回退的 latest-mac.yml */
function channelFileMissing(): Error & { code: string } {
  return Object.assign(
    new Error(
      'Cannot find latest-mac.yml in the latest release artifacts (https://github.com/J3n5en/EnsoCode/releases/download/v0.3.15-beta.519/latest-mac.yml): HttpError: 404'
    ),
    { code: 'ERR_UPDATER_CHANNEL_FILE_NOT_FOUND' }
  );
}

beforeEach(() => {
  m.version = '0.3.15-beta.319';
  m.handlers.clear();
  m.check.mockReset();
  m.sent.length = 0;
  Object.defineProperty(process, 'resourcesPath', { value: '', configurable: true });
});

describe('手动检查更新把结果交回调用方', () => {
  it('查到更高版本（含更高的 beta）返回 available', async () => {
    m.check.mockResolvedValue({ updateInfo: { version: '0.3.15-beta.331' } });
    const service = await fresh();
    await expect(service.checkForUpdates()).resolves.toEqual({ ok: true, status: 'available' });
  });

  it('没有更高版本、没有结果时返回 up-to-date', async () => {
    m.check.mockResolvedValue({ updateInfo: { version: '0.3.15-beta.319' } });
    const same = await fresh();
    await expect(same.checkForUpdates()).resolves.toEqual({ ok: true, status: 'up-to-date' });

    m.check.mockResolvedValue(null);
    const none = await fresh();
    await expect(none.checkForUpdates()).resolves.toEqual({ ok: true, status: 'up-to-date' });
  });

  it('已经下载好的更新不再空返回，而是 downloaded', async () => {
    const service = await fresh();
    m.handlers.get('update-downloaded')?.({ version: '0.3.15-beta.331' });
    await expect(service.checkForUpdates()).resolves.toEqual({ ok: true, status: 'downloaded' });
    expect(m.check).not.toHaveBeenCalled();
  });

  it('检查抛错时返回 ok:false，错误非空且不含密钥、超长被截断', async () => {
    const secret = `feed failed https://user:s3cret@updates.example/app sk-${'a'.repeat(24)} ${'x'.repeat(400)}`;
    m.check.mockRejectedValue(new Error(secret));
    const service = await fresh();
    const result = await service.checkForUpdates();
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.length).toBeGreaterThan(0);
    expect(result.error).not.toContain('s3cret');
    expect(result.error).not.toContain('sk-');
    expect(result.error.length).toBeLessThanOrEqual(201);
  });

  it('取不到渠道元数据时把原因一起交回渲染层（否则只能给用户看英文原文）', async () => {
    m.check.mockRejectedValue(channelFileMissing());
    const service = await fresh();
    const result = await service.checkForUpdates();
    expect(result).toMatchObject({ ok: false, errorKind: 'channel-metadata-missing' });
    if (result.ok) return;
    // 原始错误还要留着：排查时要能看到是哪个 URL 404
    expect(result.error).toContain('Cannot find latest-mac.yml');
  });

  it('别的检查错误不归类，仍然原样交回', async () => {
    m.check.mockRejectedValue(new Error('net::ERR_INTERNET_DISCONNECTED'));
    const service = await fresh();
    const result = await service.checkForUpdates();
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errorKind).toBeUndefined();
    expect(result.error).toContain('ERR_INTERNET_DISCONNECTED');
  });
});

describe('渠道元数据 404 的自动重试', () => {
  it('状态带上 errorKind，并在 5 分钟后自动补一次检查', async () => {
    vi.useFakeTimers();
    try {
      m.check.mockResolvedValue(null);
      await fresh(true);
      // 启动后 3 秒的首次检查先跑完，之后只数重试带来的那一轮
      await vi.advanceTimersByTimeAsync(3_000);
      const before = m.check.mock.calls.length;

      m.handlers.get('error')?.(channelFileMissing());
      expect(m.sent.at(-1)).toMatchObject({
        status: 'error',
        errorKind: 'channel-metadata-missing',
      });
      expect(m.check.mock.calls.length).toBe(before);

      await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect(m.check.mock.calls.length).toBe(before + 1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('连续失败最多补 3 次，之后回落到常规周期，不无限打 GitHub', async () => {
    vi.useFakeTimers();
    try {
      const error = channelFileMissing();
      m.check.mockImplementation(async () => {
        // 真实链路里 electron-updater 既 reject 又 emit('error')
        m.handlers.get('error')?.(error);
        throw error;
      });
      await fresh(true);
      await vi.advanceTimersByTimeAsync(3_000);
      const afterFirst = m.check.mock.calls.length;

      await vi.advanceTimersByTimeAsync(5 * 60_000);
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect(m.check.mock.calls.length).toBe(afterFirst + 3);

      await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect(m.check.mock.calls.length).toBe(afterFirst + 3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('关掉自动更新时不再补检查', async () => {
    vi.useFakeTimers();
    try {
      m.check.mockResolvedValue(null);
      const service = await fresh(true);
      await vi.advanceTimersByTimeAsync(3_000);
      const before = m.check.mock.calls.length;

      m.handlers.get('error')?.(channelFileMissing());
      service.setAutoUpdateEnabled(false);
      await vi.advanceTimersByTimeAsync(60 * 60_000);
      expect(m.check.mock.calls.length).toBe(before);
    } finally {
      vi.useRealTimers();
    }
  });
});
