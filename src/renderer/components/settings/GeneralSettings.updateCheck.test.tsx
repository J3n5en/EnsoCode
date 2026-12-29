import { translate } from '@shared/i18n';
import type { UpdateCheckResult } from '@shared/types/updater';
import { MotionGlobalConfig } from 'framer-motion';
import { parseHTML } from 'linkedom';
import { act, type ComponentProps, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GeneralSettings } from './GeneralSettings';

const harness = vi.hoisted(() => ({
  check: vi.fn<() => Promise<UpdateCheckResult | undefined>>(),
  quitAndInstall: vi.fn(),
  toast: vi.fn(),
}));

vi.mock('@/i18n', () => ({
  useI18n: () => ({
    t: (key: string, params?: Record<string, string | number>) => translate('zh', key, params),
    tNode: (key: string) => translate('zh', key),
    locale: 'zh',
  }),
}));
vi.mock('@/components/ui/toast', () => ({ addToast: harness.toast }));
vi.mock('@/stores/settings', () => ({
  useSettingsStore: (select: (state: Record<string, unknown>) => unknown) =>
    select({
      language: 'zh',
      setLanguage: vi.fn(),
      autoUpdate: true,
      setAutoUpdate: vi.fn(),
      autoRestartForUpdate: 'off',
      setAutoRestartForUpdate: vi.fn(),
      updateChannel: 'stable',
      setUpdateChannel: vi.fn(),
      notifyMainAgentOnly: false,
      setNotifyMainAgentOnly: vi.fn(),
      proxyMode: 'system',
      customProxyUrl: '',
      setProxyMode: vi.fn(),
      setCustomProxyUrl: vi.fn(),
      customCaCertPath: '',
      setCustomCaCertPath: vi.fn(),
    }),
}));
vi.mock('@/components/ui/spinner', () => ({
  Spinner: () => <span role="status" aria-label="Loading" />,
}));
vi.mock('@/components/ui/button', () => ({
  Button: ({
    variant: _variant,
    size: _size,
    ...props
  }: ComponentProps<'button'> & { variant?: string; size?: string }) => (
    <button type="button" {...props} />
  ),
}));
vi.mock('@/components/ui/switch', () => ({
  Switch: ({ checked, ...props }: { checked?: boolean }) => (
    <button type="button" role="switch" aria-checked={checked === true} {...props} />
  ),
}));
vi.mock('@/components/ui/select', () => ({
  Select: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  SelectTrigger: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  SelectValue: () => null,
  SelectPopup: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  SelectItem: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock('@/components/ui/alert-dialog', () => {
  const Wrap = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  return {
    AlertDialog: ({ open, children }: { open: boolean; children?: ReactNode }) =>
      open ? <div role="alertdialog">{children}</div> : null,
    AlertDialogClose: ({ children }: { children?: ReactNode }) => (
      <button type="button">{children}</button>
    ),
    AlertDialogDescription: Wrap,
    AlertDialogFooter: Wrap,
    AlertDialogHeader: Wrap,
    AlertDialogPopup: Wrap,
    AlertDialogTitle: Wrap,
  };
});
vi.mock('./ConfigSyncSettings', () => ({
  ConfigSyncSettings: () => <div data-testid="config-sync" />,
}));
vi.mock('./FileOpeningSettings', () => ({ FileOpeningSettings: () => null }));
vi.mock('@/stores/sessions', () => ({
  useSessionsStore: (select?: (state: Record<string, unknown>) => unknown) =>
    select ? select({}) : {},
}));

let root: Root;
let container: HTMLElement;

const checkButton = () =>
  [...container.querySelectorAll('button')].find((button) =>
    /检查更新|检查中/.test(button.textContent ?? '')
  );

beforeEach(async () => {
  MotionGlobalConfig.skipAnimations = true;
  vi.clearAllMocks();
  harness.check.mockResolvedValue({ ok: true, status: 'up-to-date' });
  const dom = parseHTML('<html><body><div id="root"></div></body></html>');
  vi.stubGlobal('window', dom.window);
  vi.stubGlobal('document', dom.document);
  vi.stubGlobal('navigator', { language: 'zh-CN', userAgent: 'node' });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  Object.assign(dom.window, {
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    electronAPI: {
      env: { platform: 'win32' },
      updater: {
        getState: async () => ({ host: 'desktop', status: null }),
        onStatus: () => () => {},
        checkForUpdates: harness.check,
        downloadUpdate: vi.fn(),
        quitAndInstall: harness.quitAndInstall,
        setAutoUpdateEnabled: vi.fn(),
        setAutoRestartMode: vi.fn(),
        setChannel: vi.fn(),
        restart: vi.fn(),
      },
      caCert: { status: async () => null, apply: vi.fn() },
      proxy: { apply: vi.fn() },
      dialog: { selectFile: vi.fn() },
    },
  });
  container = dom.document.getElementById('root') as unknown as HTMLElement;
  root = createRoot(container);
  await act(async () => root.render(<GeneralSettings />));
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

describe('检查更新按钮有进行中状态和结果提示', () => {
  it('点击后变成检查中并禁用，带上 Spinner', async () => {
    let release!: (result: UpdateCheckResult) => void;
    harness.check.mockImplementation(() => new Promise((resolve) => (release = resolve)));
    const button = checkButton();
    expect(button?.textContent).toContain('检查更新');
    expect(button?.hasAttribute('disabled')).toBe(false);

    await act(async () => button?.click());
    const pending = checkButton();
    expect(pending?.textContent).toContain('检查中…');
    expect(pending?.hasAttribute('disabled')).toBe(true);
    expect(pending?.querySelector('[role="status"]')).not.toBeNull();
    expect(harness.toast).not.toHaveBeenCalled();

    await act(async () => release({ ok: true, status: 'up-to-date' }));
    expect(checkButton()?.textContent).toContain('检查更新');
    expect(checkButton()?.hasAttribute('disabled')).toBe(false);
  });

  it.each([
    [
      { ok: true, status: 'up-to-date' },
      { type: 'success', title: '已是最新' },
    ],
    [
      { ok: true, status: 'available' },
      { type: 'info', title: '发现新版本' },
    ],
    [
      { ok: true, status: 'downloaded' },
      { type: 'success', title: '更新已下载可重启安装' },
    ],
    [
      { ok: true, status: 'unsupported' },
      { type: 'warning', title: '当前平台不支持自动更新' },
    ],
    [
      { ok: false, error: '网络连接失败' },
      { type: 'error', title: '检查失败：网络连接失败' },
    ],
  ] as const)('结果 %j 弹出对应提示', async (result, toast) => {
    harness.check.mockResolvedValue(result);
    await act(async () => checkButton()?.click());
    expect(harness.toast).toHaveBeenCalledWith(expect.objectContaining(toast));
  });
});

/** 渠道元数据取不到（最新构建还在发布、内测 Release 只带 beta*.yml）时别再甩英文原文 */
describe('取不到更新元数据时给可读说明', () => {
  const RAW =
    'Cannot find latest-mac.yml in the latest release artifacts (https://github.com/J3n5en/EnsoCode/releases/download/v0.3.15-beta.519/latest-mac.yml): HttpError: 404';

  const renderWithStatus = async (status: unknown) => {
    await act(async () => root.unmount());
    const api = (window as unknown as { electronAPI: Record<string, unknown> }).electronAPI;
    api.updater = {
      ...(api.updater as object),
      getState: async () => ({ host: 'desktop', status }),
    };
    root = createRoot(container);
    await act(async () => root.render(<GeneralSettings />));
  };

  it('自动检查报渠道元数据缺失：中文说明顶掉英文原文，原文留在 title 里', async () => {
    await renderWithStatus({ status: 'error', error: RAW, errorKind: 'channel-metadata-missing' });
    expect(container.textContent).toContain('暂时取不到更新信息');
    expect(container.textContent).not.toContain('Cannot find latest-mac.yml');
    const original = [...container.querySelectorAll('span[title]')].find((span) =>
      (span.getAttribute('title') ?? '').includes('Cannot find latest-mac.yml')
    );
    expect(original).toBeTruthy();
  });

  it('手动检查失败也走可读说明', async () => {
    harness.check.mockResolvedValue({
      ok: false,
      error: RAW,
      errorKind: 'channel-metadata-missing',
    });
    await act(async () => checkButton()?.click());
    expect(harness.toast).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'error',
        title: expect.stringContaining('暂时取不到更新信息'),
      })
    );
  });

  it('下载反复失败、自动重试已停：说明是网络问题，按钮换成「重试」并走手动检查', async () => {
    await renderWithStatus({
      status: 'error',
      error: 'net::ERR_CONNECTION_RESET',
      downloadRetryExhausted: true,
    });
    expect(container.textContent).toContain('网络连接不稳定：更新包反复下载失败，已暂停自动重试');
    const retry = [...container.querySelectorAll('button')].find(
      (button) => button.textContent === '重试'
    );
    expect(retry).toBeTruthy();
    expect(checkButton()).toBeUndefined();
    await act(async () => retry?.click());
    expect(harness.check).toHaveBeenCalledOnce();
  });

  it('别的错误仍然展示原文，不做无依据的归类', async () => {
    await renderWithStatus({ status: 'error', error: 'net::ERR_INTERNET_DISCONNECTED' });
    expect(container.textContent).toContain('更新失败：net::ERR_INTERNET_DISCONNECTED');
  });

  it('下载中仍保留「更新日志」按钮（无论从发现新版进入还是下载中途打开设置）', async () => {
    const notesButton = () =>
      [...container.querySelectorAll('button')].find((b) => b.textContent === '更新日志');

    await renderWithStatus({
      status: 'downloading',
      info: { version: '9.9.9', releaseNotes: 'Release notes body' },
      progress: { percent: 25, bytesPerSecond: 0, total: 100, transferred: 25 },
    });
    expect(container.textContent).toContain('正在下载更新… 25%');
    expect(notesButton()).toBeDefined();

    let pushStatus: ((status: unknown) => void) | undefined;
    await act(async () => root.unmount());
    const api = (window as unknown as { electronAPI: Record<string, unknown> }).electronAPI;
    api.updater = {
      ...(api.updater as object),
      getState: async () => ({ host: 'desktop', status: null }),
      onStatus: (listener: (status: unknown) => void) => {
        pushStatus = listener;
        return () => {};
      },
    };
    root = createRoot(container);
    await act(async () => root.render(<GeneralSettings />));

    await act(async () =>
      pushStatus?.({
        status: 'available',
        info: { version: '9.9.9', releaseNotes: 'Release notes body' },
      })
    );
    expect(notesButton()).toBeDefined();

    await act(async () =>
      pushStatus?.({
        status: 'downloading',
        progress: { percent: 30, bytesPerSecond: 0, total: 100, transferred: 30 },
      })
    );
    expect(notesButton()).toBeDefined();
  });
});

/** 远程界面（PWA / 手机 / 桌面节点层）与本机一样能给宿主更新；连桌面宿主时安装前先确认 */
describe('远程客户端的更新小节', () => {
  const renderRemote = async (getState: () => Promise<unknown>) => {
    await act(async () => root.unmount());
    const api = (window as unknown as { electronAPI: Record<string, unknown> }).electronAPI;
    api.remote = {};
    api.updater = { ...(api.updater as object), getState };
    root = createRoot(container);
    await act(async () => root.render(<GeneralSettings />));
  };

  const restartButton = (scope: ParentNode = container) =>
    [...scope.querySelectorAll('button')].find((b) => b.textContent === '重启更新');
  const confirmDialog = () => container.querySelector('[role="alertdialog"]');
  const downloaded = { status: 'downloaded', info: { version: '9.9.9' } };

  it('连桌面宿主：能检查更新，开关可用，配置迁移仍不显示', async () => {
    await renderRemote(async () => ({ host: 'desktop', status: null }));
    await act(async () => checkButton()?.click());
    expect(harness.check).toHaveBeenCalledTimes(1);
    const autoUpdateSwitch = container.querySelector(
      '[data-settings-row="general.automatic-updates"] [role="switch"]'
    );
    expect(autoUpdateSwitch?.hasAttribute('disabled')).toBe(false);
    expect(container.querySelector('[data-testid="config-sync"]')).toBeNull();
  });

  it('连桌面宿主：重启更新先弹确认，确认后才安装', async () => {
    await renderRemote(async () => ({ host: 'desktop', status: downloaded }));
    await act(async () => restartButton()?.click());
    expect(harness.quitAndInstall).not.toHaveBeenCalled();
    expect(confirmDialog()?.textContent).toContain(
      '宿主电脑上的 EnsoCode 会重启，正在运行的会话可能被打断，连接会短暂断开'
    );
    await act(async () => restartButton(confirmDialog() as ParentNode)?.click());
    expect(harness.quitAndInstall).toHaveBeenCalledTimes(1);
  });

  it('连无界面服务端：照常检查更新，重启更新不额外确认', async () => {
    await renderRemote(async () => ({ host: 'server', status: null, mode: 'npm' }));
    await act(async () => checkButton()?.click());
    expect(harness.check).toHaveBeenCalledTimes(1);
    await renderRemote(async () => ({ host: 'server', status: downloaded, mode: 'npm' }));
    await act(async () => restartButton()?.click());
    expect(confirmDialog()).toBeNull();
    expect(harness.quitAndInstall).toHaveBeenCalledTimes(1);
  });
});
