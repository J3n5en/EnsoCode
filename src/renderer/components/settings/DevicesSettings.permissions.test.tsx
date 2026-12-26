// @vitest-environment jsdom
import type { ComputerCapabilities } from '@shared/computer/types';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { translate } from '../../../shared/i18n';

vi.mock('@/i18n', () => {
  const t = (key: string, params?: Record<string, string | number>) => translate('zh', key, params);
  return { useI18n: () => ({ t, locale: 'zh' }) };
});
vi.mock('@/stores/settings', () => ({
  useSettingsStore: (select: (s: unknown) => unknown) =>
    select({ remoteScreenEnabled: true, setRemoteScreenEnabled: () => {} }),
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
let caps: ComputerCapabilities;
const openPermissions = vi.fn(async () => ({ ok: true }));
const capabilities = vi.fn(async () => ({ ok: true as const, capabilities: { ...caps } }));

const hint = () => document.querySelector('[data-enso="remote-screen-permissions"]');
const buttons = () => [...(hint()?.querySelectorAll('button') ?? [])].map((b) => b.textContent);

async function mount(remote = false) {
  const pairStatus = {
    relayUrl: 'https://relay.example.com',
    allowSelfSigned: false,
    pairing: false,
    devices: [],
    secureStorage: true,
  };
  window.electronAPI = {
    ...(remote ? { remote: {} } : {}),
    pair: { status: async () => pairStatus, onStatusChanged: () => () => {} },
    computer: { capabilities, openPermissions },
  } as unknown as Window['electronAPI'];
  await act(async () => root.render(<DevicesSettings />));
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers();
  vi.clearAllMocks();
  caps = {
    platform: 'darwin',
    capture: true,
    input: true,
    ax: true,
    backgroundInput: true,
    clipboard: true,
    capturePermission: 'granted',
    inputPermission: 'granted',
    axPermission: 'granted',
  };
  document.body.innerHTML = '<div id="root"></div>';
  root = createRoot(document.getElementById('root') as HTMLElement);
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('lists only the missing permissions, opens settings on click only, and clears once granted', async () => {
  caps.capturePermission = 'unknown';
  caps.axPermission = 'denied';
  await mount();
  expect(buttons()).toEqual(['打开屏幕录制设置', '打开辅助功能设置']);
  expect(openPermissions).not.toHaveBeenCalled();
  await act(async () => hint()?.querySelectorAll('button')[1].click());
  expect(openPermissions.mock.calls).toEqual([['accessibility']]);

  caps.axPermission = 'granted';
  await act(async () => vi.advanceTimersByTimeAsync(2_000));
  expect(buttons()).toEqual(['打开屏幕录制设置']);
  caps.capturePermission = 'granted';
  await act(async () => vi.advanceTimersByTimeAsync(2_000));
  expect(hint()).toBeNull();
});

it('notices a permission revoked elsewhere when the window regains focus', async () => {
  await mount();
  expect(hint()).toBeNull();
  caps.axPermission = 'denied';
  await act(async () => {
    window.dispatchEvent(new Event('focus'));
  });
  expect(buttons()).toEqual(['打开辅助功能设置']);
});

it.each(['win32', 'linux'])('never mentions Mac permissions on %s', async (platform) => {
  caps = { ...caps, platform, capturePermission: 'unsupported', axPermission: 'unsupported' };
  await mount();
  expect(capabilities).toHaveBeenCalled();
  expect(hint()).toBeNull();
});

it('does not probe the computer from a phone', async () => {
  caps.axPermission = 'denied';
  await mount(true);
  expect(capabilities).not.toHaveBeenCalled();
  expect(hint()).toBeNull();
});
