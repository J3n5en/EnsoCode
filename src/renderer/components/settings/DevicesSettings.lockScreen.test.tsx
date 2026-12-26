// @vitest-environment jsdom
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

async function mount(options: { platform?: string; remote?: boolean } = {}) {
  window.electronAPI = {
    env: { platform: options.platform ?? 'darwin' },
    ...(options.remote ? { remote: {} } : {}),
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
    expect(row('phone.remote-screen-lock-input')?.textContent).toContain('已配对且未锁手机');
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
    ['Windows', { platform: 'win32' }],
    ['Linux', { platform: 'linux' }],
  ])('does not offer either switch on %s', async (_name, options) => {
    await mount(options);
    expect(row('phone.remote-screen-lock-view')).toBeNull();
    expect(row('phone.remote-screen-lock-input')).toBeNull();
  });
});
