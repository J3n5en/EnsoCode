import { EventEmitter } from 'node:events';
import { IPC_CHANNELS } from '@shared/types/ipc';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const handlers = new Map<string, (...args: unknown[]) => unknown>();
const host = vi.hoisted(() => ({
  disconnectViewer: vi.fn(),
  start: vi.fn(async () => ({
    ok: true as const,
    sessionId: 's',
    sourceId: 'display:1',
    width: 10,
    height: 10,
  })),
  stop: vi.fn(),
  switchSource: vi.fn(),
  updateOptions: vi.fn(),
  ack: vi.fn(),
  input: vi.fn(),
  signal: vi.fn(),
  tappedInput: vi.fn(async () => ({ editable: true })),
  onEnabledChanged: vi.fn(),
  dispose: vi.fn(),
  listSources: vi.fn(),
}));

vi.mock('electron', () => ({
  app: { on: vi.fn(), getPath: () => '/tmp/enso-code-test', isReady: () => true },
  ipcMain: {
    handle: (channel: string, handler: (...args: unknown[]) => unknown) => {
      handlers.set(channel, handler);
    },
    on: (channel: string, handler: (...args: unknown[]) => unknown) => {
      handlers.set(channel, handler);
    },
  },
  BrowserWindow: { getAllWindows: () => [] },
}));

vi.mock('../services/computer/remoteScreen', () => ({ remoteScreenHost: host }));
vi.mock('../services/computer/screenLock', () => ({ watchScreenLock: vi.fn() }));
vi.mock('../services/renderers', () => ({ isMainRenderer: () => true }));
vi.mock('./settings', () => ({ setRemoteScreenEnabledListener: vi.fn() }));

import { registerRemoteScreenHandlers } from './remoteScreen';

class Sender extends EventEmitter {
  constructor(readonly id: number) {
    super();
  }
  isDestroyed(): boolean {
    return false;
  }
  send(): void {}
}

describe('remote screen phone link', () => {
  beforeEach(() => {
    handlers.clear();
    host.disconnectViewer.mockClear();
    registerRemoteScreenHandlers();
  });

  it('ends capture a few seconds after the phone link drops, and keeps it if the phone returns first', async () => {
    vi.useFakeTimers();
    const sender = new Sender(42);
    await handlers.get(IPC_CHANNELS.REMOTE_SCREEN_START)?.({ sender }, {});
    sender.emit('suspended');
    await vi.advanceTimersByTimeAsync(4_999);
    expect(host.disconnectViewer).not.toHaveBeenCalled();
    sender.emit('resumed');
    await vi.advanceTimersByTimeAsync(5_000);
    expect(host.disconnectViewer).not.toHaveBeenCalled();

    sender.emit('suspended');
    await vi.advanceTimersByTimeAsync(5_000);
    expect(host.disconnectViewer).toHaveBeenCalledWith(42, true);
    vi.useRealTimers();
  });

  it('hands the relay limit on with new picture options, and refuses a broken one', async () => {
    const update = (opts: unknown) =>
      handlers.get(IPC_CHANNELS.REMOTE_SCREEN_UPDATE_OPTIONS)?.(
        { sender: new Sender(7) },
        's',
        opts
      );
    await update({ fps: 60, relayLimit: { fps: 10, kbps: 4000 } });
    expect(host.updateOptions).toHaveBeenLastCalledWith(
      7,
      's',
      expect.objectContaining({ fps: 60, relayLimit: expect.objectContaining({ fps: 10 }) })
    );
    host.updateOptions.mockClear();
    expect(await update({ fps: 60, relayLimit: 'yes' })).toMatchObject({ ok: false });
    expect(host.updateOptions).not.toHaveBeenCalled();
  });

  it('answers whether the tap hit an input box with a yes or no only', async () => {
    const ask = (sid: unknown) =>
      handlers.get(IPC_CHANNELS.REMOTE_SCREEN_TAPPED_INPUT)?.({ sender: new Sender(7) }, sid);
    expect(await ask('s')).toEqual({ editable: true });
    expect(host.tappedInput).toHaveBeenLastCalledWith(7, 's');
    expect(await ask(undefined)).toEqual({ editable: false });
  });
});
