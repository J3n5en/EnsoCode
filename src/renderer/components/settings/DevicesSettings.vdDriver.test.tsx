// @vitest-environment jsdom
import type {
  VirtualDisplayDriverChangeResult,
  VirtualDisplayDriverStatus,
} from '@shared/computer/remoteScreen';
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

const vdDriver = {
  virtualDisplayDriverStatus: vi.fn(async (): Promise<VirtualDisplayDriverStatus> => 'missing'),
  changeVirtualDisplayDriver: vi.fn(
    async (_on: boolean): Promise<VirtualDisplayDriverChangeResult> => ({ ok: true })
  ),
};

async function mount() {
  window.electronAPI = {
    env: { platform: 'win32' },
    remoteScreen: {
      lockServiceStatus: async () => 'unsupported',
      changeLockService: async () => ({ ok: true }),
      ...vdDriver,
    },
    pair: { status: async () => pairStatus, onStatusChanged: () => () => {} },
    computer: {
      capabilities: async () => ({
        ok: true,
        capabilities: {
          platform: 'win32',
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
  vdDriver.virtualDisplayDriverStatus.mockResolvedValue('missing');
  vdDriver.changeVirtualDisplayDriver.mockResolvedValue({ ok: true });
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

describe('设置 → 设备：专属虚拟屏驱动开关', () => {
  it('turns the switch on only after the driver install succeeds, then refreshes status', async () => {
    let finish: (result: VirtualDisplayDriverChangeResult) => void = () => {};
    vdDriver.changeVirtualDisplayDriver.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        })
    );
    await mount();
    const sw = switchOf('phone.remote-screen-vd-driver');
    expect(sw).not.toBeNull();
    expect(sw?.getAttribute('aria-checked')).toBe('false');
    expect(isDisabled(sw)).toBe(false);

    await act(async () => sw?.click());
    expect(vdDriver.changeVirtualDisplayDriver).toHaveBeenLastCalledWith(true);
    expect(isDisabled(sw)).toBe(true);

    vdDriver.virtualDisplayDriverStatus.mockResolvedValue('installed');
    await act(async () => finish({ ok: true }));
    expect(isDisabled(sw)).toBe(false);
    expect(sw?.getAttribute('aria-checked')).toBe('true');
    expect(toast).not.toHaveBeenCalled();
  });

  it('keeps the switch where it was and shows a visible error when turning the driver off fails', async () => {
    vdDriver.virtualDisplayDriverStatus.mockResolvedValue('installed');
    vdDriver.changeVirtualDisplayDriver.mockResolvedValue({ ok: false, reason: 'failed' });
    await mount();
    const sw = switchOf('phone.remote-screen-vd-driver');
    expect(sw?.getAttribute('aria-checked')).toBe('true');

    await act(async () => sw?.click());
    expect(vdDriver.changeVirtualDisplayDriver).toHaveBeenLastCalledWith(false);
    expect(sw?.getAttribute('aria-checked')).toBe('true');
    expect(toast).toHaveBeenCalledTimes(1);
    expect(toast.mock.calls[0][0].title).toContain('无法更改虚拟屏驱动状态');
    expect(toast.mock.calls[0][0].type).toBe('error');
  });

  it.each([
    ['cancelled', 'info', '没有得到管理员授权'],
    ['download-failed', 'error', '无法下载虚拟屏驱动'],
    ['tampered', 'error', '校验未通过'],
    ['extract-failed', 'error', '无法解压虚拟屏驱动安装程序'],
    ['reboot-required', 'error', '需要重启 Windows'],
    ['failed', 'error', '无法更改虚拟屏驱动状态'],
  ] as const)('maps %s to a distinct toast', async (reason, type, text) => {
    vdDriver.changeVirtualDisplayDriver.mockResolvedValue({ ok: false, reason });
    await mount();
    const sw = switchOf('phone.remote-screen-vd-driver');
    await act(async () => sw?.click());
    expect(toast).toHaveBeenCalledTimes(1);
    expect(toast.mock.calls[0][0].type).toBe(type);
    expect(toast.mock.calls[0][0].title).toContain(text);
  });

  it('shows a visible error and re-enables the switch when the change IPC rejects', async () => {
    vdDriver.changeVirtualDisplayDriver.mockRejectedValue(new Error('ipc failed'));
    await mount();
    const sw = switchOf('phone.remote-screen-vd-driver');
    await act(async () => sw?.click());
    expect(toast).toHaveBeenCalledTimes(1);
    expect(toast.mock.calls[0][0].title).toContain('无法更改虚拟屏驱动状态');
    expect(isDisabled(sw)).toBe(false);
  });

  it('refreshes the driver status when the window regains focus', async () => {
    await mount();
    const sw = switchOf('phone.remote-screen-vd-driver');
    expect(sw?.getAttribute('aria-checked')).toBe('false');

    vdDriver.virtualDisplayDriverStatus.mockResolvedValue('installed');
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
    });
    expect(sw?.getAttribute('aria-checked')).toBe('true');
  });
});
