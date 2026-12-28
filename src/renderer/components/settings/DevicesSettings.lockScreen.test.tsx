// @vitest-environment jsdom
import type { LockServiceChangeResult, LockServiceStatus } from '@shared/computer/remoteScreen';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { translate } from '../../../shared/i18n';

const store = vi.hoisted(() => ({
  state: {
    remoteScreenEnabled: true,
    remoteScreenLockView: false,
    remoteScreenLockInput: false,
    setRemoteScreenEnabled: vi.fn(),
    setRemoteScreenLockView: vi.fn(),
    setRemoteScreenLockInput: vi.fn(),
  },
}));

const toast = vi.hoisted(() => vi.fn());
vi.mock('@/components/ui/toast', () => ({ addToast: toast }));
vi.mock('@/i18n', () => ({
  useI18n: () => ({
    t: (key: string, params?: Record<string, string | number>) => translate('zh', key, params),
    locale: 'zh',
  }),
}));
vi.mock('@/stores/settings', () => ({
  useSettingsStore: (select: (s: typeof store.state) => unknown) => select(store.state),
}));
vi.mock('@/stores/remoteNodes', () => {
  const state = { nodes: [], secureStorage: true, refresh: async () => {}, bind: () => () => {} };
  return {
    useRemoteNodesStore: Object.assign((select: (s: unknown) => unknown) => select(state), {
      getState: () => state,
    }),
  };
});

import { DevicesSettings } from './DevicesSettings';

let root: Root;
const pairStatus = {
  relayUrl: 'https://relay.example.com',
  allowSelfSigned: false,
  pairing: false,
  devices: [],
  secureStorage: true,
};

const lockService = {
  lockServiceStatus: vi.fn(async (): Promise<LockServiceStatus> => 'unsupported'),
  changeLockService: vi.fn(
    async (_on: boolean): Promise<LockServiceChangeResult> => ({ ok: true })
  ),
};

async function mount(options: { platform?: string; remote?: boolean } = {}) {
  window.electronAPI = {
    env: { platform: options.platform ?? 'darwin' },
    ...(options.remote ? { remote: {} } : {}),
    remoteScreen: lockService,
    pair: { status: async () => pairStatus, onStatusChanged: () => () => {} },
    computer: {
      capabilities: async () => ({
        ok: true,
        capabilities: {
          platform: options.platform ?? 'darwin',
          capture: true,
          input: true,
          ax: true,
          backgroundInput: true,
          clipboard: true,
          capturePermission: 'granted',
          inputPermission: 'granted',
          axPermission: 'granted',
        },
      }),
      openPermissions: async () => ({ ok: true }),
    },
  } as unknown as Window['electronAPI'];
  await act(async () => root.render(<DevicesSettings />));
}

const row = (id: string) => document.querySelector<HTMLElement>(`[data-settings-row="${id}"]`);
const switchOf = (id: string) =>
  row(id)?.querySelector<HTMLElement>('[data-slot="switch"]') ?? null;
const isDisabled = (el: HTMLElement | null) =>
  !el ||
  el.hasAttribute('disabled') ||
  el.getAttribute('aria-disabled') === 'true' ||
  el.hasAttribute('data-disabled');

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.clearAllMocks();
  lockService.lockServiceStatus.mockResolvedValue('unsupported');
  store.state.remoteScreenEnabled = true;
  store.state.remoteScreenLockView = false;
  store.state.remoteScreenLockInput = false;
  document.body.innerHTML = '<div id="root"></div>';
  root = createRoot(document.getElementById('root') as HTMLElement);
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

describe('设置 → 设备：锁屏画面与锁屏输入开关', () => {
  it('shows two off-by-default switches on this Mac; password input waits for the picture switch', async () => {
    await mount();
    const view = switchOf('phone.remote-screen-lock-view');
    const input = switchOf('phone.remote-screen-lock-input');
    expect(view).not.toBeNull();
    expect(input).not.toBeNull();
    expect(view?.getAttribute('aria-checked')).toBe('false');
    expect(input?.getAttribute('aria-checked')).toBe('false');
    expect(isDisabled(input)).toBe(true);
    expect(row('phone.remote-screen-lock-input')?.textContent).toContain('已配对且未锁屏设备');
    expect(row('phone.remote-screen-lock-input')?.textContent).toContain('尝试输入密码');

    await act(async () => view?.click());
    expect(store.state.setRemoteScreenLockView.mock.calls[0]?.[0]).toBe(true);
    expect(store.state.setRemoteScreenLockInput).not.toHaveBeenCalled();
  });

  it('lets password input be turned on once the picture switch is on', async () => {
    store.state.remoteScreenLockView = true;
    await mount();
    const view = switchOf('phone.remote-screen-lock-view');
    const input = switchOf('phone.remote-screen-lock-input');
    expect(view?.getAttribute('aria-checked')).toBe('true');
    expect(isDisabled(input)).toBe(false);
    await act(async () => input?.click());
    expect(store.state.setRemoteScreenLockInput.mock.calls[0]?.[0]).toBe(true);
  });

  it.each([
    ['phone and other remote screens', { platform: 'darwin', remote: true }],
    ['a Windows build without the component', { platform: 'win32' }],
    ['Linux', { platform: 'linux' }],
  ])('does not offer either switch on %s', async (_name, options) => {
    await mount(options);
    expect(row('phone.remote-screen-lock-view')).toBeNull();
    expect(row('phone.remote-screen-lock-input')).toBeNull();
  });

  describe('Windows', () => {
    const windows = async (status: LockServiceStatus) => {
      lockService.lockServiceStatus.mockResolvedValue(status);
      await mount({ platform: 'win32' });
      return switchOf('phone.remote-screen-lock-view');
    };
    const button = (text: string) =>
      [...document.querySelectorAll('button')].find((b) => b.textContent === text);

    it('turns the switch only after Windows has installed or removed the service', async () => {
      let finish: (result: LockServiceChangeResult) => void = () => {};
      lockService.changeLockService.mockImplementation(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          })
      );
      const view = await windows('missing');
      expect(row('phone.remote-screen-lock-view')?.textContent).toContain('Windows 系统增强服务');
      expect(row('phone.remote-screen-lock-view')?.textContent).toContain(
        '轻量的 Windows 系统服务'
      );
      expect(button('重新安装')).toBeUndefined();
      await act(async () => view?.click());
      expect(lockService.changeLockService).toHaveBeenLastCalledWith(true);
      expect(store.state.setRemoteScreenLockView).not.toHaveBeenCalled();
      expect(isDisabled(view)).toBe(true);
      await act(async () => finish({ ok: true }));
      expect(store.state.setRemoteScreenLockView).toHaveBeenLastCalledWith(true);
      expect(toast).not.toHaveBeenCalled();
    });

    it.each([
      ['cancelled', '没有得到管理员授权'],
      ['blocked', 'Windows 拦下了系统增强服务'],
      ['tampered', '对不上'],
      ['failed', '没有装卸成功'],
    ] as const)('keeps the switch where it was when the change is %s', async (reason, text) => {
      lockService.changeLockService.mockResolvedValue({ ok: false, reason });
      store.state.remoteScreenLockView = true;
      const view = await windows('ready');
      await act(async () => view?.click());
      expect(lockService.changeLockService).toHaveBeenLastCalledWith(false);
      expect(store.state.setRemoteScreenLockView).not.toHaveBeenCalled();
      expect(toast.mock.calls[0][0].title).toContain(text);
    });

    it.each([
      ['missing', '没有在运行', '重新安装'],
      ['outdated', '需要更新 Windows 系统增强服务', '立即更新'],
      ['refused', '另一个 Windows 用户', '重新安装'],
      ['busy', '另一个程序', '重新安装'],
      ['untrusted', '没有发送任何按键', '重新安装'],
    ] as const)(
      'explains a %s service and offers to install or update it',
      async (status, text, label) => {
        store.state.remoteScreenLockView = true;
        lockService.changeLockService.mockResolvedValue({ ok: true });
        await windows(status);
        expect(document.body.textContent).toContain(text);
        await act(async () => button(label)?.click());
        expect(lockService.changeLockService).toHaveBeenLastCalledWith(true);
      }
    );

    it('can still be removed after remote screen control was turned off', async () => {
      store.state.remoteScreenEnabled = false;
      expect(isDisabled(await windows('missing'))).toBe(true);
      await act(async () => root.unmount());
      root = createRoot(document.getElementById('root') as HTMLElement);
      store.state.remoteScreenLockView = true;
      expect(isDisabled(await windows('ready'))).toBe(false);
    });
  });
});
