import type { PairStatus } from '@shared/types';
import type { RemoteNodeStatus } from '@shared/types/nodes';
import { parseHTML } from 'linkedom';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const harness = vi.hoisted(() => ({
  t: (key: string, params?: Record<string, string | number>) =>
    key.replace(/\{\{(\w+)\}\}/g, (match, token: string) =>
      params?.[token] === undefined ? match : String(params[token])
    ),
  devices: [] as PairStatus['devices'],
  nodes: [] as RemoteNodeStatus[],
  secureStorage: true,
  refresh: vi.fn(async () => {}),
  bind: vi.fn(() => () => {}),
  revoke: vi.fn(async () => {}),
  removeNode: vi.fn(async () => ({ ok: true })),
}));

function pairStatus(): PairStatus {
  return {
    relayUrl: 'https://relay.example.com',
    allowSelfSigned: false,
    pairing: false,
    devices: harness.devices,
    secureStorage: harness.secureStorage,
  };
}

vi.mock('@/i18n', () => ({ useI18n: () => ({ t: harness.t }) }));
vi.mock('@/stores/settings', () => {
  const state = () => ({
    remoteScreenEnabled: false,
    setRemoteScreenEnabled: vi.fn(),
  });
  return {
    useSettingsStore: Object.assign((select: (s: unknown) => unknown) => select(state()), {
      getState: state,
    }),
  };
});
vi.mock('@/stores/remoteNodes', () => {
  const state = () => ({
    nodes: harness.nodes,
    secureStorage: harness.secureStorage,
    refresh: harness.refresh,
    bind: harness.bind,
  });
  return {
    useRemoteNodesStore: Object.assign((select: (state: unknown) => unknown) => select(state()), {
      getState: state,
    }),
  };
});
vi.mock('@/components/chat/ConfirmDialog', () => ({
  ConfirmDialog: ({
    open,
    title,
    description,
    confirmLabel,
    cancelLabel,
    onConfirm,
    onOpenChange,
  }: {
    open: boolean;
    title: string;
    description?: string;
    confirmLabel: string;
    cancelLabel?: string;
    onConfirm: () => void;
    onOpenChange: (open: boolean) => void;
  }) =>
    open ? (
      <div data-confirm-dialog="">
        <h2>{title}</h2>
        <p data-confirm-description="">{description}</p>
        <button type="button" data-confirm-cancel="" onClick={() => onOpenChange(false)}>
          {cancelLabel ?? 'Cancel'}
        </button>
        <button
          type="button"
          data-confirm-accept=""
          onClick={() => {
            onConfirm();
            onOpenChange(false);
          }}
        >
          {confirmLabel}
        </button>
      </div>
    ) : null,
}));

import { DevicesSettings } from './DevicesSettings';

let root: Root;
let container: HTMLElement;

const device = (pairId: string, deviceName: string): PairStatus['devices'][number] => ({
  pairId,
  deviceName,
  pairedAt: 1,
  connected: false,
  phoneOnline: false,
});

const node = (nodeId: string, label: string): RemoteNodeStatus => ({
  nodeId,
  label,
  relayUrl: 'https://relay.example.com',
  pairedAt: 1,
  connected: false,
  hostOnline: false,
});

const confirmDialog = () => container.querySelector('[data-confirm-dialog]');
const rowButtons = (title: string) => [
  ...container.querySelectorAll<HTMLButtonElement>(`button[title="${title}"]`),
];
const accept = () =>
  container.querySelector<HTMLButtonElement>('[data-confirm-accept]') as HTMLButtonElement;
const cancel = () =>
  container.querySelector<HTMLButtonElement>('[data-confirm-cancel]') as HTMLButtonElement;

async function mount() {
  await act(async () => root.render(<DevicesSettings />));
}

beforeEach(() => {
  vi.clearAllMocks();
  harness.devices = [device('pair-alpha', 'Phone Alpha'), device('pair-beta', 'Phone Beta')];
  harness.nodes = [node('node-alpha', 'Studio Mac'), node('node-beta', 'Office PC')];
  const dom = parseHTML('<html><body><div id="root"></div></body></html>');
  vi.stubGlobal('window', dom.window);
  vi.stubGlobal('document', dom.document);
  vi.stubGlobal('HTMLElement', dom.window.HTMLElement);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  Object.assign(dom.window, {
    electronAPI: {
      pair: {
        status: async () => pairStatus(),
        onStatusChanged: () => () => {},
        revoke: harness.revoke,
        rename: async () => ({ ok: true }),
        setRelayUrl: async () => pairStatus(),
        setRelayTrust: async () => pairStatus(),
      },
      computer: { capabilities: async () => ({ ok: false, error: 'unavailable' }) },
      nodes: {
        remove: harness.removeNode,
        rename: async () => ({ ok: true }),
      },
    },
  });
  container = dom.document.getElementById('root') as unknown as HTMLElement;
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

describe('设置 → 设备：撤销配对需二次确认', () => {
  it('点撤销先弹确认框，写明是哪台设备，此时还没撤销', async () => {
    await mount();
    expect(confirmDialog()).toBeNull();
    expect(rowButtons('Revoke pairing')).toHaveLength(2);

    await act(async () => rowButtons('Revoke pairing')[1].click());

    expect(harness.revoke).not.toHaveBeenCalled();
    const dialog = confirmDialog();
    expect(dialog?.querySelector('h2')?.textContent).toBe('Revoke pairing?');
    expect(dialog?.querySelector('[data-confirm-description]')?.textContent).toContain(
      '"Phone Beta"'
    );
    expect(dialog?.querySelector('[data-confirm-accept]')?.textContent).toBe('Revoke pairing');
    expect(dialog?.querySelector('[data-confirm-cancel]')?.textContent).toBe('Cancel');
  });

  it('取消后不撤销，那台设备仍在列表里，确认框关闭', async () => {
    await mount();
    await act(async () => rowButtons('Revoke pairing')[0].click());
    await act(async () => cancel().click());

    expect(harness.revoke).not.toHaveBeenCalled();
    expect(confirmDialog()).toBeNull();
    expect(container.textContent).toContain('Phone Alpha');
    expect(container.textContent).toContain('Phone Beta');
  });

  it('确认后才撤销，撤的是点中的那台设备而不是第一台，弹窗关闭', async () => {
    await mount();
    await act(async () => rowButtons('Revoke pairing')[1].click());
    await act(async () => accept().click());

    expect(harness.revoke).toHaveBeenCalledTimes(1);
    expect(harness.revoke).toHaveBeenCalledWith('pair-beta');
    expect(confirmDialog()).toBeNull();
  });
});

describe('设置 → 设备：断开节点需二次确认', () => {
  it('点断开先弹确认框，写明是哪个节点，此时还没断开', async () => {
    await mount();
    expect(confirmDialog()).toBeNull();
    expect(rowButtons('Disconnect')).toHaveLength(2);

    await act(async () => rowButtons('Disconnect')[1].click());

    expect(harness.removeNode).not.toHaveBeenCalled();
    const dialog = confirmDialog();
    expect(dialog?.querySelector('h2')?.textContent).toBe('Disconnect from this node?');
    expect(dialog?.querySelector('[data-confirm-description]')?.textContent).toContain(
      '"Office PC"'
    );
    expect(dialog?.querySelector('[data-confirm-accept]')?.textContent).toBe('Disconnect');
  });

  it('取消后不断开，那个节点仍在列表里，确认框关闭', async () => {
    await mount();
    await act(async () => rowButtons('Disconnect')[0].click());
    await act(async () => cancel().click());

    expect(harness.removeNode).not.toHaveBeenCalled();
    expect(harness.refresh).not.toHaveBeenCalled();
    expect(confirmDialog()).toBeNull();
    expect(container.textContent).toContain('Studio Mac');
    expect(container.textContent).toContain('Office PC');
  });

  it('确认后才断开，断的是点中的那个节点而不是第一个，并按结果刷新节点列表', async () => {
    await mount();
    await act(async () => rowButtons('Disconnect')[1].click());
    await act(async () => accept().click());

    expect(harness.removeNode).toHaveBeenCalledTimes(1);
    expect(harness.removeNode).toHaveBeenCalledWith('node-beta');
    expect(harness.refresh).toHaveBeenCalledTimes(1);
    expect(confirmDialog()).toBeNull();
  });
});
