import type { AppIconState } from '@shared/appIcon';
import { IPC_CHANNELS } from '@shared/types/ipc';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  handle: vi.fn(),
  broadcast: vi.fn(),
  isMainRenderer: vi.fn((id: number) => id === 1),
  readState: vi.fn((): AppIconState => ({ custom: false, preview: null })),
  set: vi.fn(),
  reset: vi.fn(),
}));

vi.mock('electron', () => ({
  app: { getPath: (name: string) => `/user-data-${name}` },
  ipcMain: { handle: mocks.handle },
}));

vi.mock('../services/renderers', () => ({
  broadcastToRenderers: mocks.broadcast,
  isMainRenderer: mocks.isMainRenderer,
}));

vi.mock('../services/appIcon', () => ({
  readAppIconState: mocks.readState,
  setCustomAppIconFromPath: mocks.set,
  resetCustomAppIcon: mocks.reset,
}));

import { registerAppIconHandlers } from './appIcon';

type Handler = (event: { sender: { id: number } }, ...args: unknown[]) => unknown;

const MAIN = { sender: { id: 1 } };
const OTHER = { sender: { id: 7 } };
const CUSTOM = { custom: true, preview: 'data:image/png;base64,AA==' };

function handler(channel: string): Handler {
  const call = mocks.handle.mock.calls.find(([name]) => name === channel);
  if (!call) throw new Error(`no handler for ${channel}`);
  return call[1];
}

describe('registerAppIconHandlers', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    registerAppIconHandlers();
  });

  it('GET returns the stored state from userData', () => {
    mocks.readState.mockReturnValueOnce(CUSTOM);
    expect(handler(IPC_CHANNELS.APP_ICON_GET)(OTHER)).toEqual(CUSTOM);
    expect(mocks.readState).toHaveBeenCalledWith('/user-data-userData');
  });

  it('SET passes the raw argument to the service and broadcasts on success', () => {
    mocks.set.mockReturnValueOnce({ ok: true, state: CUSTOM });
    expect(handler(IPC_CHANNELS.APP_ICON_SET)(MAIN, '/pics/seal.png')).toEqual({
      ok: true,
      state: CUSTOM,
    });
    expect(mocks.set).toHaveBeenCalledWith('/user-data-userData', '/pics/seal.png');
    expect(mocks.broadcast).toHaveBeenCalledWith(IPC_CHANNELS.APP_ICON_CHANGED);
  });

  it('SET does not broadcast a rejected image', () => {
    mocks.set.mockReturnValueOnce({ ok: false, reason: 'not-found' });
    expect(handler(IPC_CHANNELS.APP_ICON_SET)(MAIN, { path: '/x' })).toEqual({
      ok: false,
      reason: 'not-found',
    });
    expect(mocks.set).toHaveBeenCalledWith('/user-data-userData', { path: '/x' });
    expect(mocks.broadcast).not.toHaveBeenCalled();
  });

  it('RESET clears the icon and broadcasts', () => {
    mocks.reset.mockReturnValueOnce({ ok: true, state: { custom: false, preview: null } });
    expect(handler(IPC_CHANNELS.APP_ICON_RESET)(MAIN)).toEqual({
      ok: true,
      state: { custom: false, preview: null },
    });
    expect(mocks.reset).toHaveBeenCalledWith('/user-data-userData');
    expect(mocks.broadcast).toHaveBeenCalledWith(IPC_CHANNELS.APP_ICON_CHANGED);
  });

  it('rejects SET and RESET from other renderers without touching the icon', () => {
    expect(handler(IPC_CHANNELS.APP_ICON_SET)(OTHER, '/pics/seal.png')).toEqual({
      ok: false,
      reason: 'unsupported-host',
    });
    expect(handler(IPC_CHANNELS.APP_ICON_RESET)(OTHER)).toEqual({
      ok: false,
      reason: 'unsupported-host',
    });
    expect(mocks.set).not.toHaveBeenCalled();
    expect(mocks.reset).not.toHaveBeenCalled();
    expect(mocks.broadcast).not.toHaveBeenCalled();
  });
});
