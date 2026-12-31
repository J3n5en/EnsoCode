import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { IPC_CHANNELS } from '@shared/types/ipc';
import type { WebContents } from 'electron';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const userData = mkdtempSync(path.join(tmpdir(), 'enso-settings-'));
const mocks = vi.hoisted(() => {
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const sends = [vi.fn(), vi.fn()];
  return {
    handlers,
    sends,
    onAppEvent: vi.fn(),
    syncBotModeServices: vi.fn(),
    syncBotDiscussMode: vi.fn(),
    listModels: vi.fn(),
    windows: [] as Array<{
      isDestroyed: () => boolean;
      webContents: { id: number; isDestroyed: () => boolean; send: (channel: string) => void };
    }>,
  };
});

vi.mock('./bots', () => ({
  syncBotModeServices: mocks.syncBotModeServices,
  syncBotDiscussMode: mocks.syncBotDiscussMode,
}));

// scheduleWrite 成功后会动态通知统一模型目录；mock 掉避免动态 import 链
// （modelDirectory → 本模块 → oauthProviders）把无关模块拉进测试的注册表。
vi.mock('../services/modelDirectory', () => ({
  notifyModelDirectorySettingsChanged: () => {},
}));
vi.mock('../services/providerApi', () => ({ listModels: mocks.listModels }));

vi.mock('electron', () => ({
  app: { getPath: () => userData, on: mocks.onAppEvent },
  BrowserWindow: { getAllWindows: () => mocks.windows },
  ipcMain: {
    handle: (channel: string, handler: (...args: unknown[]) => unknown) =>
      mocks.handlers.set(channel, handler),
  },
}));

vi.mock('../services/uiHost', async () =>
  (await import('../../../test/helpers/localUi')).mockUiHost(() => mocks.windows)
);

beforeAll(() => {
  mocks.windows.push(
    {
      isDestroyed: () => false,
      webContents: { id: 1, isDestroyed: () => false, send: mocks.sends[0] },
    },
    {
      isDestroyed: () => false,
      webContents: { id: 2, isDestroyed: () => false, send: mocks.sends[1] },
    }
  );
});

afterAll(async () => {
  const { flushSettings } = await import('./settings');
  flushSettings();
  rmSync(userData, { recursive: true, force: true });
});

describe('settings广播策略', () => {
  it('右键打开配置落盘但不跨设备同步，非法应用配置不能覆盖已保存值', async () => {
    const settings = await import('./settings');
    settings.patchSettingsState('contextMenuOpen', []);
    const fingerprint = settings.settingsFingerprint(settings.readSettings());
    expect(settings.CONFIG_SYNC_COMMIT_FIELDS).not.toContain('contextMenuOpen');
    const config = [{ id: 'vscode', target: 'vscode', enabled: true }];
    expect(settings.patchSettingsState('contextMenuOpen', config)).toMatchObject({
      ok: true,
    });
    expect(
      settings.patchSettingsState('contextMenuOpen', [
        {
          id: 'custom',
          enabled: true,
          target: 'application',
          applicationPath: 'editor.exe --run',
        },
      ])
    ).toMatchObject({ ok: false });
    expect(settings.readContextMenuOpen()).toEqual(config);
    expect(settings.settingsFingerprint(settings.readSettings())).toBe(fingerprint);
    settings.flushSettings();
    expect(
      JSON.parse(readFileSync(path.join(userData, 'settings.json'), 'utf8'))['enso-settings'].state
        .contextMenuOpen
    ).toEqual(config);
  });

  it('文件打开规则允许持久化规范化值，但禁止同步到其他设备', async () => {
    const settings = await import('./settings');
    expect(settings.SETTINGS_STATE_FIELDS).toContain('fileOpenRules');
    expect(settings.CONFIG_SYNC_COMMIT_FIELDS).not.toContain('fileOpenRules');
    const rules = [{ extension: '*.MD', target: 'reveal' }];
    expect(settings.patchSettingsState('fileOpenRules', rules)).toMatchObject({
      ok: true,
      value: [{ extension: '.md', target: 'reveal' }],
    });
    expect(
      settings.patchSettingsState('fileOpenRules', [{ extension: '../md', target: 'system' }])
    ).toMatchObject({ ok: false });
    expect(settings.readSettings()?.['enso-settings']).toMatchObject({
      state: { fileOpenRules: [{ extension: '.md', target: 'reveal' }] },
    });
    const fingerprint = settings.settingsFingerprint(settings.readSettings());
    settings.patchSettingsState('fileOpenRules', [
      {
        extension: 'PDF',
        target: 'application',
        applicationPath: path.join(userData, 'Reader.exe'),
      },
    ]);
    expect(settings.settingsFingerprint(settings.readSettings())).toBe(fingerprint);
    settings.flushSettings();
    expect(
      JSON.parse(readFileSync(path.join(userData, 'settings.json'), 'utf8'))['enso-settings'].state
        .fileOpenRules
    ).toEqual(settings.readFileOpenRules());
  });

  it('Winc 可执行文件路径默认 winc，可持久化且不跨设备同步', async () => {
    const settings = await import('./settings');
    const { wincExecutablePathSetting } = await import('../services/winc');
    expect(settings.SETTINGS_STATE_FIELDS).toContain('wincExecutablePath');
    expect(settings.CONFIG_SYNC_COMMIT_FIELDS).not.toContain('wincExecutablePath');
    const fingerprint = settings.settingsFingerprint(settings.readSettings());
    expect(settings.patchSettingsState('wincExecutablePath', 'relative/winc')).toMatchObject({
      ok: false,
    });
    expect(settings.patchSettingsState('wincExecutablePath', 'winc --wait')).toMatchObject({
      ok: false,
    });
    const portable = 'C:\\Program Files\\Winc\\winc.exe';
    expect(settings.patchSettingsState('wincExecutablePath', portable)).toMatchObject({
      ok: true,
      value: portable,
    });
    expect(wincExecutablePathSetting()).toBe(portable);
    expect(settings.settingsFingerprint(settings.readSettings())).toBe(fingerprint);
    settings.flushSettings();
    expect(
      JSON.parse(readFileSync(path.join(userData, 'settings.json'), 'utf8'))['enso-settings'].state
        .wincExecutablePath
    ).toBe(portable);

    settings.registerSettingsHandlers();
    const writeKey = mocks.handlers.get(IPC_CHANNELS.SETTINGS_WRITE_KEY);
    if (!writeKey) throw new Error('SETTINGS_WRITE_KEY handler missing');
    const [owner] = mocks.windows;
    expect(
      await writeKey({ sender: owner.webContents }, 'enso-settings', {
        state: { wincExecutablePath: 'winc --evil' },
      })
    ).toBe(false);
    expect(wincExecutablePathSetting()).toBe(portable);

    expect(
      await writeKey({ sender: owner.webContents }, 'enso-settings', {
        state: { wincExecutablePath: `  ${portable}  ` },
      })
    ).toBe(true);
    expect(settings.readSettingsState().wincExecutablePath).toBe(portable);

    const reloadedPath = '/opt/Winc/bin/winc';
    writeFileSync(
      path.join(userData, 'settings.json'),
      JSON.stringify({ 'enso-settings': { state: { wincExecutablePath: reloadedPath } } })
    );
    expect(settings.reloadSettingsFromDisk()).toBe(true);
    expect(wincExecutablePathSetting()).toBe(reloadedPath);
    settings.patchSettingsState('wincExecutablePath', 'winc');
    expect(wincExecutablePathSetting()).toBe('winc');
  });

  it('文件树隐藏条目开关默认关闭，随配置同步且写入后 Main 可读', async () => {
    const settings = await import('./settings');
    expect(settings.SETTINGS_STATE_FIELDS).toContain('filesShowHiddenEntries');
    expect(settings.CONFIG_SYNC_COMMIT_FIELDS).toContain('filesShowHiddenEntries');
    expect(settings.readFilesShowHiddenEntries()).toBe(false);
    expect(settings.patchSettingsState('filesShowHiddenEntries', true)).toMatchObject({ ok: true });
    expect(settings.readFilesShowHiddenEntries()).toBe(true);
    expect(settings.patchSettingsState('filesShowHiddenEntries', 'yes')).toMatchObject({
      ok: false,
    });
    expect(settings.patchSettingsState('filesShowHiddenEntries', 1)).toMatchObject({ ok: false });
    expect(settings.readFilesShowHiddenEntries()).toBe(true);
    expect(settings.patchSettingsState('filesShowHiddenEntries', false)).toMatchObject({
      ok: true,
    });
    expect(settings.readFilesShowHiddenEntries()).toBe(false);
    settings.flushSettings();
  });

  it('renderer 持久化入口同样拒绝脏规则，不覆盖上一份本机规则', async () => {
    const settings = await import('./settings');
    settings.registerSettingsHandlers();
    const event = { sender: mocks.windows[0].webContents };
    const writeKey = mocks.handlers.get(IPC_CHANNELS.SETTINGS_WRITE_KEY);
    const write = mocks.handlers.get(IPC_CHANNELS.SETTINGS_WRITE);
    expect(
      await writeKey?.(event, 'enso-settings', {
        state: {
          fileOpenRules: [
            { extension: 'md', target: 'application', applicationPath: '/bin/editor --run' },
          ],
        },
      })
    ).toBe(false);
    expect(
      await write?.(event, {
        'enso-settings': {
          state: { fileOpenRules: [{ extension: 'md', target: 'system', command: 'bad' }] },
        },
      })
    ).toBe(false);
    expect(
      await writeKey?.(event, 'enso-settings', {
        state: { fileOpenRules: [{ extension: 'TXT', target: 'internal' }] },
      })
    ).toBe(true);
    expect(settings.readSettings()?.['enso-settings']).toMatchObject({
      state: { fileOpenRules: [{ extension: '.txt', target: 'internal' }] },
    });
  });

  it('persists local Bot capacity across reload and notifies the scheduler on changes only', async () => {
    const settings = await import('./settings');
    expect(settings.SETTINGS_STATE_FIELDS).toContain('botMaxRunningTurns');
    expect(settings.CONFIG_SYNC_COMMIT_FIELDS).not.toContain('botMaxRunningTurns');
    mocks.syncBotModeServices.mockClear();
    expect(settings.patchSettingsState('botMaxRunningTurns', 2)).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(mocks.syncBotModeServices).toHaveBeenCalledTimes(1));
    settings.flushSettings();
    expect(
      JSON.parse(readFileSync(path.join(userData, 'settings.json'), 'utf8'))['enso-settings'].state
        .botMaxRunningTurns
    ).toBe(2);
    vi.resetModules();
    const reloaded = await import('./settings');
    expect(reloaded.readSettings()?.['enso-settings']).toMatchObject({
      state: { botMaxRunningTurns: 2 },
    });
    reloaded.patchSettingsState('theme', 'dark');
    reloaded.flushSettings();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(mocks.syncBotModeServices).toHaveBeenCalledTimes(1);
  });

  it('后台压缩只接受 enabled 与闭区间 ratio，非法值不覆盖已保存的设置', async () => {
    const settings = await import('./settings');
    expect(settings.SETTINGS_STATE_FIELDS).toContain('backgroundCompaction');
    expect(settings.CONFIG_SYNC_COMMIT_FIELDS).toContain('backgroundCompaction');
    expect(
      settings.patchSettingsState('backgroundCompaction', { enabled: true, ratio: 0.7 })
    ).toMatchObject({ ok: true, value: { enabled: true, ratio: 0.7 } });
    expect(
      settings.patchSettingsState('backgroundCompaction', { enabled: true, ratio: 0.4 })
    ).toMatchObject({ ok: false });
    expect(
      settings.patchSettingsState('backgroundCompaction', { enabled: true, ratio: 0.7, extra: 1 })
    ).toMatchObject({ ok: false });
    expect(settings.readSettings()?.['enso-settings']).toMatchObject({
      state: { backgroundCompaction: { enabled: true, ratio: 0.7 } },
    });
  });

  it('讨论模式开关：本机字段、不参与同步，变化只通知 syncBotDiscussMode', async () => {
    vi.resetModules();
    const settings = await import('./settings');
    expect(settings.SETTINGS_STATE_FIELDS).toContain('botDiscussModeEnabled');
    expect(settings.CONFIG_SYNC_COMMIT_FIELDS).not.toContain('botDiscussModeEnabled');
    mocks.syncBotModeServices.mockClear();
    mocks.syncBotDiscussMode.mockClear();
    expect(settings.patchSettingsState('botDiscussModeEnabled', true)).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(mocks.syncBotDiscussMode).toHaveBeenCalledTimes(1));
    settings.patchSettingsState('botDiscussModeEnabled', true);
    settings.patchSettingsState('theme', 'light');
    settings.flushSettings();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(mocks.syncBotDiscussMode).toHaveBeenCalledTimes(1);
    // 讨论开关不能走 syncBotModeServices：后者关闭时会销毁整套 Bot 服务
    expect(mocks.syncBotModeServices).not.toHaveBeenCalled();
    settings.patchSettingsState('botDiscussModeEnabled', false);
    await vi.waitFor(() => expect(mocks.syncBotDiscussMode).toHaveBeenCalledTimes(2));
    settings.flushSettings();
  });

  it('设置白名单同时保留 canonical editMode 与只读迁移用旧字段', async () => {
    const { CONFIG_SYNC_COMMIT_FIELDS, SETTINGS_STATE_FIELDS } = await import('./settings');
    expect(SETTINGS_STATE_FIELDS).toContain('editMode');
    expect(SETTINGS_STATE_FIELDS).toContain('rtkEnabled');
    expect(SETTINGS_STATE_FIELDS).toContain('hashlineEditEnabled');
    expect(CONFIG_SYNC_COMMIT_FIELDS).toContain('editMode');
    expect(CONFIG_SYNC_COMMIT_FIELDS).not.toContain('hashlineEditEnabled');
  });

  it('秘书开关：本机字段、不参与同步，落盘后可重读', async () => {
    vi.resetModules();
    const settings = await import('./settings');
    expect(settings.SETTINGS_STATE_FIELDS).toContain('secretaryEnabled');
    expect(settings.CONFIG_SYNC_COMMIT_FIELDS).not.toContain('secretaryEnabled');
    expect(settings.patchSettingsState('secretaryEnabled', true)).toMatchObject({ ok: true });
    settings.flushSettings();
    expect(
      JSON.parse(readFileSync(path.join(userData, 'settings.json'), 'utf8'))['enso-settings'].state
        .secretaryEnabled
    ).toBe(true);
    vi.resetModules();
    const reloaded = await import('./settings');
    expect(reloaded.readSettings()?.['enso-settings']).toMatchObject({
      state: { secretaryEnabled: true },
    });
    reloaded.patchSettingsState('secretaryEnabled', false);
    reloaded.flushSettings();
  });

  it('应用日志开关是本机字段，写入即切换 Main 落盘', async () => {
    vi.resetModules();
    const settings = await import('./settings');
    const { isAppLoggingEnabled } = await import('@shared/appLogFile');
    expect(settings.SETTINGS_STATE_FIELDS).toContain('appLoggingEnabled');
    expect(settings.CONFIG_SYNC_COMMIT_FIELDS).not.toContain('appLoggingEnabled');
    expect(isAppLoggingEnabled()).toBe(false);
    expect(settings.patchSettingsState('appLoggingEnabled', true)).toMatchObject({ ok: true });
    expect(isAppLoggingEnabled()).toBe(true);
    expect(settings.patchSettingsState('appLoggingEnabled', false)).toMatchObject({ ok: true });
    expect(isAppLoggingEnabled()).toBe(false);
    settings.flushSettings();
  });

  it('插件日志开关是本机字段，不进配置同步', async () => {
    vi.resetModules();
    const settings = await import('./settings');
    expect(settings.SETTINGS_STATE_FIELDS).toContain('pluginLoggingEnabled');
    expect(settings.CONFIG_SYNC_COMMIT_FIELDS).not.toContain('pluginLoggingEnabled');
    expect(settings.patchSettingsState('pluginLoggingEnabled', true)).toMatchObject({ ok: true });
    expect(settings.patchSettingsState('pluginLoggingEnabled', false)).toMatchObject({ ok: true });
    settings.flushSettings();
  });

  it('秘书开关关掉后落盘为 false，重启重读仍是关', async () => {
    vi.resetModules();
    const settings = await import('./settings');
    settings.patchSettingsState('secretaryEnabled', true);
    expect(settings.patchSettingsState('secretaryEnabled', false)).toMatchObject({ ok: true });
    settings.flushSettings();
    expect(
      JSON.parse(readFileSync(path.join(userData, 'settings.json'), 'utf8'))['enso-settings'].state
        .secretaryEnabled
    ).toBe(false);
    vi.resetModules();
    const { secretaryEnabled } = await import('../services/secretary/enabled');
    expect(secretaryEnabled()).toBe(false);
  });

  it('旧字段写请求收敛到 canonical mode，不形成双状态', async () => {
    const { patchSettingsState, readSettings } = await import('./settings');
    expect(patchSettingsState('hashlineEditEnabled', true)).toMatchObject({
      ok: true,
      value: 'apply_patch',
    });
    const persisted = readSettings()?.['enso-settings'] as
      | { state?: Record<string, unknown> }
      | undefined;
    expect(persisted?.state).toMatchObject({ editMode: 'apply_patch' });
    expect(persisted?.state).not.toHaveProperty('hashlineEditEnabled');
  });

  it('Gateway写广播全部renderer，包含发起窗口', async () => {
    const { patchSettingsState } = await import('./settings');
    const [owner] = mocks.windows;
    const ownerWebContents = owner.webContents as unknown as WebContents;
    expect(patchSettingsState('theme', 'dark', ownerWebContents)).toMatchObject({
      ok: true,
    });
    expect(mocks.sends[0]).toHaveBeenCalledWith(IPC_CHANNELS.SETTINGS_CHANGED);
    expect(mocks.sends[1]).toHaveBeenCalledWith(IPC_CHANNELS.SETTINGS_CHANGED);
  });

  it('普通renderer SETTINGS_WRITE_KEY仍排除sender', async () => {
    const { registerSettingsHandlers } = await import('./settings');
    registerSettingsHandlers();
    const [owner] = mocks.windows;
    mocks.sends[0].mockClear();
    mocks.sends[1].mockClear();
    const handler = mocks.handlers.get(IPC_CHANNELS.SETTINGS_WRITE_KEY);
    if (!handler) throw new Error('SETTINGS_WRITE_KEY handler missing');

    await handler({ sender: owner.webContents }, 'enso-settings', { state: { theme: 'light' } });

    expect(mocks.sends[0]).not.toHaveBeenCalled();
    expect(mocks.sends[1]).toHaveBeenCalledWith(IPC_CHANNELS.SETTINGS_CHANGED);
  });

  it('restores background-added models over a stale renderer snapshot and re-syncs the sender', async () => {
    const settings = await import('./settings');
    settings.registerSettingsHandlers();
    const write = mocks.handlers.get(IPC_CHANNELS.SETTINGS_WRITE_KEY);
    const writeAll = mocks.handlers.get(IPC_CHANNELS.SETTINGS_WRITE);
    const event = { sender: mocks.windows[0].webContents };
    const provider = { id: 'custom', apiKey: 'test', models: [{ id: 'manual' }] };
    const refreshed = {
      ...provider,
      models: [...provider.models, { id: 'new', enabled: false }],
      knownModelIds: ['manual', 'new'],
      modelRefreshStatus: { ok: true, at: 1 },
    };
    try {
      settings.patchSettingsState('providers', [refreshed]);

      mocks.sends[0].mockClear();
      expect(
        await write?.(event, 'enso-settings', {
          state: { theme: 'light', providers: [{ ...provider, name: 'edited' }] },
        })
      ).toBe(true);
      expect(settings.readSettingsState()).toMatchObject({
        theme: 'light',
        providers: [{ ...refreshed, name: 'edited' }],
      });
      expect(mocks.sends[0]).toHaveBeenCalledWith(IPC_CHANNELS.SETTINGS_CHANGED);

      // 已同步过的快照里删掉 new：照删，且不再打扰 sender
      mocks.sends[0].mockClear();
      const deleted = { ...refreshed, name: 'edited', models: provider.models };
      expect(await write?.(event, 'enso-settings', { state: { providers: [deleted] } })).toBe(true);
      expect(settings.readSettingsState().providers).toEqual([deleted]);
      expect(mocks.sends[0]).not.toHaveBeenCalled();

      settings.patchSettingsState('providers', [refreshed]);
      expect(
        await writeAll?.(event, { 'enso-settings': { state: { providers: [provider] } } })
      ).toBe(true);
      expect(settings.readSettingsState().providers).toEqual([refreshed]);
    } finally {
      settings.patchSettingsState('providers', []);
      settings.patchSettingsState('theme', 'dark');
    }
  });

  it('updates active schedules for ordinary writes, sync commits and disk reloads', async () => {
    const settings = await import('./settings');
    const hour = 60 * 60 * 1000;
    const first = {
      id: 'schedule-first',
      name: 'First',
      api: 'openai-completions',
      apiKey: 'test',
      baseUrl: 'https://first.example/v1',
      enabled: true,
      models: [],
    };
    const second = { ...first, id: 'schedule-second', baseUrl: 'https://second.example/v1' };
    const activate = () => vi.advanceTimersByTimeAsync(0);
    const requested = () => mocks.listModels.mock.calls.map(([config]) => config.baseUrl);
    settings.flushSettings();
    vi.useFakeTimers();
    mocks.listModels.mockResolvedValue({ ok: true, models: [] });
    try {
      writeFileSync(
        path.join(userData, 'settings.json'),
        JSON.stringify({
          'enso-settings': {
            version: 18,
            state: {
              providers: [{ ...first, autoFetchModels: true, modelRefreshIntervalHours: 2 }],
            },
          },
        })
      );
      expect(settings.reloadSettingsFromDisk()).toBe(true);
      settings.startProviderModelRefresh();
      await activate();
      expect(requested()).toEqual([first.baseUrl]);
      const saved = { ...first, autoFetchModels: true, modelRefreshIntervalHours: 2 };
      expect(settings.patchSettingsState('providers', [saved, second]).ok).toBe(true);
      await activate();
      expect(requested()).toEqual([first.baseUrl]);
      const enabledSecond = { ...second, autoFetchModels: true };
      expect(settings.patchSettingsState('providers', [saved, enabledSecond]).ok).toBe(true);
      await activate();
      expect(requested()).toEqual([first.baseUrl, second.baseUrl]);

      await vi.advanceTimersByTimeAsync(hour / 2);
      expect(
        settings.commitSettingsTransaction(settings.settingsFingerprint(settings.readSettings()), {
          providers: [{ ...saved, modelRefreshIntervalHours: 3 }, enabledSecond],
        }).ok
      ).toBe(true);
      await vi.advanceTimersByTimeAsync(1.5 * hour);
      expect(requested()).toEqual([first.baseUrl, second.baseUrl, second.baseUrl, second.baseUrl]);

      settings.flushSettings();
      const disk = JSON.parse(readFileSync(path.join(userData, 'settings.json'), 'utf-8'));
      const reloaded = { ...enabledSecond, baseUrl: 'https://reloaded.example/v1' };
      disk['enso-settings'].state.providers = [reloaded];
      writeFileSync(path.join(userData, 'settings.json'), JSON.stringify(disk));
      expect(settings.reloadSettingsFromDisk()).toBe(true);
      await activate();
      expect(requested().at(-1)).toBe(reloaded.baseUrl);
      await vi.advanceTimersByTimeAsync(2 * hour);
      expect(requested().slice(-3)).toEqual([reloaded.baseUrl, reloaded.baseUrl, reloaded.baseUrl]);
    } finally {
      settings.patchSettingsState('providers', []);
      settings.flushSettings();
      vi.useRealTimers();
    }
  });

  it('keeps a model fetch running if the app stays open after before-quit', async () => {
    const settings = await import('./settings');
    const provider = {
      id: 'keep-running',
      api: 'openai-completions',
      apiKey: 'test',
      baseUrl: 'https://keep-running.example/v1',
      enabled: true,
      autoFetchModels: true,
      models: [],
    };
    const response = Promise.withResolvers<{ ok: true; models: [] }>();
    const emit = (name: string) =>
      mocks.onAppEvent.mock.calls.findLast(([event]) => event === name)?.[1]();
    mocks.onAppEvent.mockClear();
    mocks.listModels.mockClear().mockReturnValueOnce(response.promise);
    try {
      settings.registerSettingsHandlers();
      expect(settings.patchSettingsState('providers', [provider]).ok).toBe(true);
      settings.startProviderModelRefresh();
      await vi.waitFor(() => expect(mocks.listModels).toHaveBeenCalledTimes(1));
      const signal = mocks.listModels.mock.calls[0][1];

      emit('before-quit');
      expect(signal.aborted).toBe(false);

      emit('will-quit');
      expect(signal.aborted).toBe(true);
    } finally {
      response.resolve({ ok: true, models: [] });
      settings.patchSettingsState('providers', []);
      settings.flushSettings();
    }
  });

  it('ignores a malformed saved switch while another provider updates and saves fetched models', async () => {
    const settings = await import('./settings');
    const active = {
      id: 'valid-switch',
      api: 'openai-completions',
      apiKey: 'test',
      baseUrl: 'https://active.example/v1',
      enabled: true,
      autoFetchModels: true,
      models: [],
    };
    const malformed = {
      ...active,
      id: 'malformed-switch',
      baseUrl: 'https://malformed.example/v1',
      autoFetchModels: 'true',
    };
    settings.flushSettings();
    vi.useFakeTimers();
    mocks.listModels.mockClear().mockResolvedValue({ ok: true, models: [{ id: 'discovered' }] });
    try {
      writeFileSync(
        path.join(userData, 'settings.json'),
        JSON.stringify({
          'enso-settings': { version: 18, state: { providers: [malformed, active] } },
        })
      );
      expect(settings.reloadSettingsFromDisk()).toBe(true);
      settings.startProviderModelRefresh();
      await vi.advanceTimersByTimeAsync(0);

      expect(mocks.listModels.mock.calls.map(([config]) => config.baseUrl)).toEqual([
        active.baseUrl,
      ]);
      const refreshed = {
        ...active,
        models: [{ id: 'discovered', enabled: false }],
        knownModelIds: ['discovered'],
        modelRefreshStatus: { ok: true, at: Date.now() },
      };
      expect(settings.readSettingsState().providers).toEqual([malformed, refreshed]);
      const edited = { ...refreshed, modelRefreshIntervalHours: 2 };
      expect(settings.patchSettingsState('providers', [malformed, edited]).ok).toBe(true);
      expect(settings.readSettingsState().providers).toEqual([malformed, edited]);
      expect(settings.flushSettings()).toBe(true);
      const persisted = JSON.parse(readFileSync(path.join(userData, 'settings.json'), 'utf8'));
      expect(persisted['enso-settings'].state.providers).toEqual([malformed, edited]);
    } finally {
      settings.patchSettingsState('providers', []);
      settings.flushSettings();
      vi.useRealTimers();
    }
  });

  it('会话写入对远端不再触发整份 settings 重读（主界面走补丁，设置页不消费会话）', async () => {
    const { registerSettingsHandlers } = await import('./settings');
    const { addRemoteSender, RemoteSender } = await import('../services/remoteRenderer/senders');
    registerSettingsHandlers();
    const remote = new RemoteSender('pair-s', 'cid-s', 'main', () => {});
    const remoteSettings = new RemoteSender('pair-s', 'cid-t', 'settings', () => {});
    addRemoteSender(remote);
    addRemoteSender(remoteSettings);
    const mainSends = vi.spyOn(remote, 'send');
    const settingsSends = vi.spyOn(remoteSettings, 'send');
    const handler = mocks.handlers.get(IPC_CHANNELS.SETTINGS_WRITE_KEY);
    if (!handler) throw new Error('SETTINGS_WRITE_KEY handler missing');
    const [owner] = mocks.windows;

    await handler({ sender: owner.webContents }, 'enso-conversations', {
      state: { conversations: { a: { id: 'a', title: 'x' } }, order: ['a'] },
    });
    const mainChannels = mainSends.mock.calls.map(([channel]) => channel);
    expect(mainChannels).not.toContain(IPC_CHANNELS.SETTINGS_CHANGED);
    expect(settingsSends).not.toHaveBeenCalledWith(IPC_CHANNELS.SETTINGS_CHANGED);

    mainSends.mockClear();
    settingsSends.mockClear();
    await handler({ sender: owner.webContents }, 'enso-settings', { state: { theme: 'dark' } });
    expect(mainSends).toHaveBeenCalledWith(IPC_CHANNELS.SETTINGS_CHANGED);
    expect(settingsSends).toHaveBeenCalledWith(IPC_CHANNELS.SETTINGS_CHANGED);
    remote.destroy();
    remoteSettings.destroy();
  });

  it('托盘休眠策略写入不会清掉更新后回托盘标记', async () => {
    const {
      consumeTrayReenterAfterUpdate,
      readTraySleepPolicy,
      writeTrayReenterAfterUpdate,
      writeTraySleepPolicy,
    } = await import('./settings');
    expect(writeTrayReenterAfterUpdate(true)).toBe(true);
    expect(writeTraySleepPolicy('never')).toBe(true);
    expect(readTraySleepPolicy()).toBe('never');
    expect(consumeTrayReenterAfterUpdate()).toBe(true);
    expect(consumeTrayReenterAfterUpdate()).toBe(false);
  });

  it('会话读回带序号，旧确认号的写回不会抹掉 Main 插入的行', async () => {
    const settings = await import('./settings');
    settings.registerSettingsHandlers();
    const write = mocks.handlers.get(IPC_CHANNELS.SETTINGS_WRITE_KEY);
    const read = mocks.handlers.get(IPC_CHANNELS.CONVERSATIONS_READ);
    if (!write || !read) throw new Error('conversations handlers missing');
    const [owner] = mocks.windows;
    const sender = { sender: owner.webContents };
    type Conversations = { state: { conversations: Record<string, unknown>; order: string[] } };

    // 写回要带本次启动周期内的确认号：先读一次拿到起点
    const initial = (await read(sender)) as { seq: number };
    await write(
      sender,
      'enso-conversations',
      { state: { conversations: { a: { id: 'a', title: 'x' } }, order: ['a'] } },
      initial.seq
    );
    const first = (await read(sender)) as { value: Conversations; seq: number };
    expect(first.value.state.conversations).toHaveProperty('a');
    expect(Number.isInteger(first.seq)).toBe(true);

    expect(
      settings.patchConversationsState((state) => {
        state.conversations.m = { id: 'm', title: 'main' };
        state.order.unshift('m');
      })
    ).toBe(true);
    expect(settings.readPersistedConversations().m).toEqual({ id: 'm', title: 'main' });

    await write(sender, 'enso-conversations', first.value, first.seq);
    const second = (await read(sender)) as { value: Conversations; seq: number };
    expect(second.value.state.conversations).toHaveProperty('m');
    expect(second.value.state.conversations).toHaveProperty('a');
  });

  it('整表删除写回被拒并要求重读；明确删除最后一个会话落盘为空；undefined 删除整个键', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const settings = await import('./settings');
    settings.registerSettingsHandlers();
    const write = mocks.handlers.get(IPC_CHANNELS.SETTINGS_WRITE_KEY);
    const read = mocks.handlers.get(IPC_CHANNELS.CONVERSATIONS_READ);
    const remove = mocks.handlers.get(IPC_CHANNELS.CONVERSATIONS_REMOVE);
    if (!write || !read || !remove) throw new Error('conversations handlers missing');
    const [owner] = mocks.windows;
    const sender = { sender: owner.webContents };
    const empty = { state: { conversations: {}, order: [] }, version: 3 };
    const disk = () => {
      settings.flushSettings();
      return JSON.parse(readFileSync(path.join(userData, 'settings.json'), 'utf8'))[
        'enso-conversations'
      ] as { state: { conversations: Record<string, unknown>; order: string[] } } | undefined;
    };

    settings.patchConversationsState((state) => {
      for (const id of Object.keys(state.conversations)) delete state.conversations[id];
      state.conversations.a = { id: 'a', title: 'a' };
      state.order = ['a'];
    });
    const { seq } = (await read(sender)) as { seq: number };

    mocks.sends[0].mockClear();
    await write(sender, 'enso-conversations', empty, seq);
    expect(disk()?.state.conversations).toEqual({ a: { id: 'a', title: 'a' } });
    expect(mocks.sends[0]).toHaveBeenCalledWith(IPC_CHANNELS.CONVERSATIONS_RESYNC);

    const removed = vi.fn();
    settings.onConversationsRemoved(removed);
    expect(await remove(sender, ['a'])).toBe(true);
    expect(removed).toHaveBeenCalledWith(['a']);
    await write(sender, 'enso-conversations', empty, seq);
    expect(disk()?.state).toMatchObject({ conversations: {}, order: [] });

    await write(sender, 'enso-conversations', undefined, seq);
    expect(settings.readSettings()).not.toHaveProperty('enso-conversations');
    expect(disk()).toBeUndefined();
    warn.mockRestore();
  });

  it('阻止息屏开关与休眠策略互不覆盖', async () => {
    const {
      readTrayPreventDisplaySleep,
      readTraySleepPolicy,
      writeTrayPreventDisplaySleep,
      writeTraySleepPolicy,
    } = await import('./settings');
    expect(writeTrayPreventDisplaySleep(true)).toBe(true);
    expect(writeTraySleepPolicy('never')).toBe(true);
    expect(readTrayPreventDisplaySleep()).toBe(true);
    expect(readTraySleepPolicy()).toBe('never');
    expect(writeTrayPreventDisplaySleep(false)).toBe(true);
    expect(readTraySleepPolicy()).toBe('never');
    expect(readTrayPreventDisplaySleep()).toBe(false);
  });

  it('会话表内容没变的写回不重写 settings.json，也不唤醒其他窗口整份重读', async () => {
    const settings = await import('./settings');
    settings.registerSettingsHandlers();
    const write = mocks.handlers.get(IPC_CHANNELS.SETTINGS_WRITE_KEY);
    const read = mocks.handlers.get(IPC_CHANNELS.CONVERSATIONS_READ);
    if (!write || !read) throw new Error('conversations handlers missing');
    const [owner] = mocks.windows;
    const sender = { sender: owner.webContents };
    const file = path.join(userData, 'settings.json');
    const value = (title: string) => ({
      state: { conversations: { k: { id: 'k', title } }, order: ['k'], activeId: 'k' },
      version: 3,
    });

    const { seq } = (await read(sender)) as { seq: number };
    expect(await write(sender, 'enso-conversations', value('keep'), seq)).toBe(true);
    expect(settings.flushSettings()).toBe(true);
    const written = statSync(file).ino;
    mocks.sends[1].mockClear();

    // 同内容的新对象：renderer 每次 partialize 都可能给出新引用
    expect(await write(sender, 'enso-conversations', value('keep'), seq)).toBe(true);
    expect(settings.flushSettings()).toBe(true);
    expect(statSync(file).ino).toBe(written);
    expect(mocks.sends[1]).not.toHaveBeenCalledWith(IPC_CHANNELS.SETTINGS_CHANGED);

    // 真改了照常落盘；设置 store 不消费会话表，其他窗口仍不必整份重读
    expect(await write(sender, 'enso-conversations', value('renamed'), seq)).toBe(true);
    expect(settings.flushSettings()).toBe(true);
    expect(statSync(file).ino).not.toBe(written);
    expect(
      JSON.parse(readFileSync(file, 'utf8'))['enso-conversations'].state.conversations.k
    ).toEqual({ id: 'k', title: 'renamed' });
    expect(mocks.sends[1]).not.toHaveBeenCalledWith(IPC_CHANNELS.SETTINGS_CHANGED);
  });

  it('设置内容没变的写回不重写 settings.json、不广播；变了照常写', async () => {
    const settings = await import('./settings');
    settings.registerSettingsHandlers();
    const write = mocks.handlers.get(IPC_CHANNELS.SETTINGS_WRITE_KEY);
    if (!write) throw new Error('SETTINGS_WRITE_KEY handler missing');
    const [owner] = mocks.windows;
    const sender = { sender: owner.webContents };
    const file = path.join(userData, 'settings.json');
    const current = settings.readSettings()?.['enso-settings'] as { state: object };
    const store = (theme: string) => ({ ...current, state: { ...current.state, theme } });

    expect(await write(sender, 'enso-settings', store('dark'))).toBe(true);
    expect(settings.flushSettings()).toBe(true);
    const written = statSync(file).ino;
    mocks.sends[1].mockClear();

    expect(await write(sender, 'enso-settings', store('dark'))).toBe(true);
    expect(settings.flushSettings()).toBe(true);
    expect(statSync(file).ino).toBe(written);
    expect(mocks.sends[1]).not.toHaveBeenCalled();

    expect(await write(sender, 'enso-settings', store('light'))).toBe(true);
    expect(settings.flushSettings()).toBe(true);
    expect(statSync(file).ino).not.toBe(written);
    expect(mocks.sends[1]).toHaveBeenCalledWith(IPC_CHANNELS.SETTINGS_CHANGED);
  });

  it('带基线版本号并发写 enso-settings：保留桌面新增 provider，拒收 rev=0 乐观旧写并触发重读', async () => {
    const settings = await import('./settings');
    settings.registerSettingsHandlers();
    const read = mocks.handlers.get(IPC_CHANNELS.SETTINGS_READ);
    const write = mocks.handlers.get(IPC_CHANNELS.SETTINGS_WRITE_KEY);
    if (!read || !write) throw new Error('settings handlers missing');
    const desktop = { sender: mocks.windows[0].webContents };
    const peer = { sender: mocks.windows[1].webContents };

    const p1 = { id: 'p1', name: 'OpenAI', apiKey: 'sk-1' };
    const p2 = { id: 'p2', name: 'Anthropic', apiKey: 'sk-2' };
    settings.patchSettingsState('providers', [p1]);
    settings.patchSettingsState('theme', 'light');

    const peerSnap = (await read(peer)) as {
      'enso-settings': { state: Record<string, unknown>; version?: number };
      __ensoSettingsRev: number;
    };
    const peerRev = peerSnap.__ensoSettingsRev;
    expect(typeof peerRev).toBe('number');
    expect(peerRev).toBeGreaterThan(0);

    // 桌面新增 p2
    settings.patchSettingsState('providers', [p1, p2]);

    // 另一端带着旧版本号 rev 写回（仅改了 theme，providers 仍是旧的 [p1]）
    mocks.sends[1].mockClear();
    expect(
      await write(
        peer,
        'enso-settings',
        {
          ...peerSnap['enso-settings'],
          state: { ...peerSnap['enso-settings'].state, theme: 'dark', providers: [p1] },
        },
        peerRev
      )
    ).toBe(true);
    expect(settings.readSettingsState().providers).toEqual([p1, p2]);
    expect(settings.readSettingsState().theme).toBe('dark');
    expect(mocks.sends[1]).toHaveBeenCalledWith(IPC_CHANNELS.SETTINGS_CHANGED);

    // 乐观水合清零版本号（rev=0）的旧写回直接拒收，并通知写回方重读
    mocks.sends[0].mockClear();
    expect(
      await write(
        desktop,
        'enso-settings',
        {
          ...peerSnap['enso-settings'],
          state: { ...peerSnap['enso-settings'].state, theme: 'light', providers: [] },
        },
        0
      )
    ).toBe(true);
    expect(settings.readSettingsState().providers).toEqual([p1, p2]);
    expect(settings.readSettingsState().theme).toBe('dark');
    expect(mocks.sends[0]).toHaveBeenCalledWith(IPC_CHANNELS.SETTINGS_CHANGED);
  });
});

// settings.json 里有 providers 的 apiKey、MCP env 明文；默认 0644 时本机其他用户都能读到
describe.skipIf(process.platform === 'win32')('settings 落盘权限', () => {
  it('落盘后的 settings.json 只有本人可读写（0600）', async () => {
    const settings = await import('./settings');
    expect(settings.patchSettingsState('theme', 'light')).toMatchObject({ ok: true });
    expect(settings.flushSettings()).toBe(true);
    expect(statSync(path.join(userData, 'settings.json')).mode & 0o777).toBe(0o600);
  });

  it('残留的 0644 临时文件再次落盘后收紧为 0600', async () => {
    const settings = await import('./settings');
    const file = path.join(userData, 'settings.json');
    const tmp = `${file}.tmp`;
    writeFileSync(file, '{"stale":true}\n', { mode: 0o644 });
    chmodSync(file, 0o644);
    writeFileSync(tmp, 'leftover', { mode: 0o644 });
    chmodSync(tmp, 0o644);
    expect(statSync(tmp).mode & 0o777).toBe(0o644);
    expect(settings.patchSettingsState('theme', 'dark')).toMatchObject({ ok: true });
    expect(settings.flushSettings()).toBe(true);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });
});

describe('remote screen gate', () => {
  it('a phone cannot turn the gate on through a whole-store write, and every commit tells the session', async () => {
    const settings = await import('./settings');
    settings.registerSettingsHandlers();
    const seen: boolean[] = [];
    settings.setRemoteScreenEnabledListener((enabled) => {
      seen.push(enabled);
    });
    expect(settings.patchSettingsState('remoteScreenEnabled', false).ok).toBe(true);
    settings.flushSettings();
    seen.length = 0;

    const senders = await import('../services/remoteRenderer/senders');
    const sender = new senders.RemoteSender('pair-gate', 'cid-gate', 'main', () => {});
    senders.addRemoteSender(sender);
    const write = mocks.handlers.get(IPC_CHANNELS.SETTINGS_WRITE);
    const current = settings.readSettings() ?? {};
    const store = current['enso-settings'] as { state?: Record<string, unknown> };
    try {
      expect(
        await write?.(
          { sender },
          {
            ...current,
            'enso-settings': {
              ...store,
              state: { ...store?.state, remoteScreenEnabled: true },
            },
          }
        )
      ).toBe(true);
      expect(settings.readSettingsState().remoteScreenEnabled).toBe(false);
      expect(seen).toEqual([]);
    } finally {
      sender.destroy();
    }

    expect(
      await write?.(
        { sender: mocks.windows[0].webContents },
        {
          ...current,
          'enso-settings': {
            ...store,
            state: { ...store?.state, remoteScreenEnabled: true },
          },
        }
      )
    ).toBe(true);
    expect(settings.readSettingsState().remoteScreenEnabled).toBe(true);
    expect(seen).toEqual([true]);

    expect(settings.patchSettingsState('remoteScreenEnabled', false).ok).toBe(true);
    expect(settings.readSettingsState().remoteScreenEnabled).toBe(false);
    expect(seen).toEqual([true, false]);

    settings.flushSettings();
    const file = path.join(userData, 'settings.json');
    const disk = JSON.parse(readFileSync(file, 'utf8')) as {
      'enso-settings': { state: Record<string, unknown> };
    };
    disk['enso-settings'].state.remoteScreenEnabled = true;
    writeFileSync(file, JSON.stringify(disk));
    expect(settings.reloadSettingsFromDisk()).toBe(true);
    expect(settings.readSettingsState().remoteScreenEnabled).toBe(false);
    expect(seen).toEqual([true, false]);

    expect(settings.patchSettingsState('remoteScreenEnabled', true).ok).toBe(true);
    settings.flushSettings();
    const off = JSON.parse(readFileSync(file, 'utf8')) as {
      'enso-settings': { state: Record<string, unknown> };
    };
    off['enso-settings'].state.remoteScreenEnabled = false;
    writeFileSync(file, JSON.stringify(off));
    expect(settings.reloadSettingsFromDisk()).toBe(true);
    expect(settings.readSettingsState().remoteScreenEnabled).toBe(false);
    expect(seen).toEqual([true, false, true, false]);
  });
});

describe('remote screen lock screen switches', () => {
  it('defaults off, only lets this computer turn them on, and input requires picture', async () => {
    const settings = await import('./settings');
    settings.registerSettingsHandlers();
    expect(settings.readSettingsState().remoteScreenLockView).toBeUndefined();
    expect(settings.readSettingsState().remoteScreenLockInput).toBeUndefined();

    expect(settings.patchSettingsState('remoteScreenLockView', true).ok).toBe(true);
    expect(settings.readSettingsState().remoteScreenLockView).toBe(true);
    expect(settings.patchSettingsState('remoteScreenLockInput', true).ok).toBe(true);
    expect(settings.readSettingsState().remoteScreenLockInput).toBe(true);

    expect(settings.patchSettingsState('remoteScreenLockView', false).ok).toBe(true);
    expect(settings.readSettingsState().remoteScreenLockView).toBe(false);
    expect(settings.readSettingsState().remoteScreenLockInput).toBe(false);

    expect(settings.patchSettingsState('remoteScreenLockInput', true).ok).toBe(false);
    expect(settings.readSettingsState().remoteScreenLockInput).toBe(false);

    expect(settings.patchSettingsState('remoteScreenLockView', true).ok).toBe(true);
    expect(settings.patchSettingsState('remoteScreenLockInput', true).ok).toBe(true);
  });

  it('ignores remote attempts to change either lock switch, through whole-store or per-key writes', async () => {
    const settings = await import('./settings');
    settings.registerSettingsHandlers();
    settings.patchSettingsState('remoteScreenEnabled', true);
    settings.patchSettingsState('remoteScreenLockView', false);
    settings.patchSettingsState('remoteScreenLockInput', false);
    const senders = await import('../services/remoteRenderer/senders');
    const sender = new senders.RemoteSender('pair-lock', 'cid-lock', 'main', () => {});
    senders.addRemoteSender(sender);
    const write = mocks.handlers.get(IPC_CHANNELS.SETTINGS_WRITE);
    const writeKey = mocks.handlers.get(IPC_CHANNELS.SETTINGS_WRITE_KEY);
    const current = settings.readSettings() ?? {};
    const store = current['enso-settings'] as { state?: Record<string, unknown> };
    try {
      await write?.(
        { sender },
        {
          ...current,
          'enso-settings': {
            ...store,
            state: {
              ...store?.state,
              remoteScreenLockView: true,
              remoteScreenLockInput: true,
            },
          },
        }
      );
      expect(settings.readSettingsState().remoteScreenLockView).toBe(false);
      expect(settings.readSettingsState().remoteScreenLockInput).toBe(false);

      await writeKey?.(
        { sender },
        'enso-settings',
        {
          ...store,
          state: { ...store?.state, remoteScreenLockView: true, remoteScreenLockInput: true },
        },
        0
      );
      expect(settings.readSettingsState().remoteScreenLockView).toBe(false);
      expect(settings.readSettingsState().remoteScreenLockInput).toBe(false);

      expect(settings.patchSettingsState('remoteScreenLockView', true).ok).toBe(true);
      expect(settings.patchSettingsState('remoteScreenLockInput', true).ok).toBe(true);
      const enabledStore = settings.readSettings()?.['enso-settings'] as {
        state?: Record<string, unknown>;
      };
      await write?.(
        { sender },
        {
          ...current,
          'enso-settings': {
            ...enabledStore,
            state: {
              ...enabledStore.state,
              remoteScreenLockView: false,
              remoteScreenLockInput: false,
            },
          },
        }
      );
      expect(settings.readSettingsState().remoteScreenLockView).toBe(true);
      expect(settings.readSettingsState().remoteScreenLockInput).toBe(true);
    } finally {
      sender.destroy();
    }
  });

  it('does not turn on either lock switch when settings.json is edited and reloaded', async () => {
    const settings = await import('./settings');
    settings.patchSettingsState('remoteScreenLockView', false);
    settings.patchSettingsState('remoteScreenLockInput', false);
    settings.flushSettings();
    const file = path.join(userData, 'settings.json');
    const disk = JSON.parse(readFileSync(file, 'utf8')) as {
      'enso-settings': { state: Record<string, unknown> };
    };
    disk['enso-settings'].state.remoteScreenLockView = true;
    disk['enso-settings'].state.remoteScreenLockInput = true;
    writeFileSync(file, JSON.stringify(disk));
    expect(settings.reloadSettingsFromDisk()).toBe(true);
    expect(settings.readSettingsState().remoteScreenLockView).toBe(false);
    expect(settings.readSettingsState().remoteScreenLockInput).toBe(false);
  });

  it('removing a skill clears its local skill config after settings flush', async () => {
    const settings = await import('./settings');
    const skillDir = path.join(userData, 'skill-config-cleanup');
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(path.join(skillDir, 'SKILL.md'), '# skill');
    settings.patchSettingsState('skills', [
      {
        id: 'cleanup-skill',
        name: 'cleanup-skill',
        description: '',
        path: skillDir,
        source: 'local',
        enabled: true,
      },
    ]);
    const dataDir = path.join(userData, 'agent');
    const { readSkillConfig, writeSkillConfig } = await import('../services/skillConfigStore');
    writeSkillConfig(skillDir, 'CONFIG-CONTENT', dataDir);
    expect(readSkillConfig(skillDir, dataDir)).toBe('CONFIG-CONTENT');
    settings.patchSettingsState('skills', []);
    settings.flushSettings();
    expect(readSkillConfig(skillDir, dataDir)).toBeNull();
  });
});
