// @vitest-environment jsdom
import type { LockServiceChangeResult, LockServiceStatus } from '@shared/computer/remoteScreen';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { translate } from '../../../shared/i18n';

const store = vi.hoisted(() => ({
  remoteScreenLockView: true,
}));
const toast = vi.hoisted(() => vi.fn());
const remoteFlag = vi.hoisted(() => ({ value: false }));

vi.mock('@/components/ui/toast', () => ({ addToast: toast }));
vi.mock('@/i18n', () => ({
  useI18n: () => ({
    t: (key: string, params?: Record<string, string | number>) => translate('zh', key, params),
    locale: 'zh',
  }),
}));
vi.mock('@/lib/motion', () => ({
  heightVariants: {},
  heightVariantsReduced: {},
  usePrefersReducedMotion: () => true,
}));
vi.mock('@/lib/remoteClient', () => ({
  isRemoteClient: () => remoteFlag.value,
}));
vi.mock('@/stores/settings', () => ({
  useSettingsStore: (select: (s: typeof store) => unknown) => select(store),
}));

import { WinHelperUpgradeBanner } from './WinHelperUpgradeBanner';

let root: Root;

const lockService = {
  lockServiceStatus: vi.fn(async (): Promise<LockServiceStatus> => 'outdated'),
  changeLockService: vi.fn(
    async (_on: boolean): Promise<LockServiceChangeResult> => ({ ok: true })
  ),
};

async function mount(options: { platform?: string; remote?: boolean; enabled?: boolean } = {}) {
  remoteFlag.value = Boolean(options.remote);
  store.remoteScreenLockView = options.enabled ?? true;
  window.electronAPI = {
    env: { platform: options.platform ?? 'win32' },
    remoteScreen: lockService,
  } as unknown as Window['electronAPI'];
  await act(async () => root.render(<WinHelperUpgradeBanner />));
}

const banner = () => document.querySelector<HTMLElement>('[data-enso="win-helper-upgrade-banner"]');
const actionBtn = () =>
  document.querySelector<HTMLButtonElement>('[data-enso="win-helper-upgrade-action"]');
const dismissBtn = () =>
  document.querySelector<HTMLButtonElement>('[data-enso="win-helper-upgrade-dismiss"]');

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.resetAllMocks();
  remoteFlag.value = false;
  store.remoteScreenLockView = true;
  lockService.lockServiceStatus.mockResolvedValue('outdated');
  lockService.changeLockService.mockResolvedValue({ ok: true });
  document.body.innerHTML = '<div id="root"></div>';
  root = createRoot(document.getElementById('root') as HTMLElement);
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

describe('WinHelperUpgradeBanner', () => {
  it('shows upgrade banner on local Windows when helper service is outdated and updates in place', async () => {
    lockService.lockServiceStatus.mockResolvedValueOnce('outdated').mockResolvedValueOnce('ready');
    await mount();

    expect(banner()?.textContent).toContain('Windows 系统增强服务有新版本');
    expect(actionBtn()?.textContent).toContain('立即更新');

    await act(async () => {
      actionBtn()?.click();
    });

    expect(lockService.changeLockService).toHaveBeenCalledWith(true);
    expect(toast).toHaveBeenCalledWith({
      type: 'success',
      title: 'Windows 系统增强服务已更新',
    });
    expect(banner()).toBeNull();
  });

  it('shows failure toast and stays visible when update is cancelled or fails', async () => {
    lockService.changeLockService.mockResolvedValueOnce({ ok: false, reason: 'cancelled' });
    await mount();

    await act(async () => {
      actionBtn()?.click();
    });

    expect(toast.mock.calls[0]?.[0]?.title).toContain('没有得到管理员授权');
    expect(banner()).not.toBeNull();
  });

  it('hides when dismissed', async () => {
    await mount();
    expect(banner()).not.toBeNull();

    await act(async () => {
      dismissBtn()?.click();
    });

    expect(banner()).toBeNull();
  });

  it('refreshes status on window focus', async () => {
    lockService.lockServiceStatus.mockResolvedValueOnce('ready').mockResolvedValueOnce('outdated');
    await mount();
    expect(banner()).toBeNull();

    await act(async () => {
      window.dispatchEvent(new Event('focus'));
    });

    expect(banner()).not.toBeNull();
  });

  it.each([
    ['macOS', { platform: 'darwin' }],
    ['Linux', { platform: 'linux' }],
    ['remote browser client', { platform: 'win32', remote: true }],
    ['setting disabled', { platform: 'win32', enabled: false }],
  ])('does not render on %s', async (_label, options) => {
    await mount(options);
    expect(banner()).toBeNull();
    expect(lockService.lockServiceStatus).not.toHaveBeenCalled();
  });

  it('does not render when service is already ready', async () => {
    lockService.lockServiceStatus.mockResolvedValueOnce('ready');
    await mount();
    expect(banner()).toBeNull();
  });
});
