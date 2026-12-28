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
  lockInput: vi.fn(async () => ({ ok: true as const, attemptsRemaining: 2 })),
  signal: vi.fn(),
  tappedInput: vi.fn(async () => ({ editable: true })),
  onEnabledChanged: vi.fn(),
  onLockViewEnabledChanged: vi.fn(),
  onLockInputEnabledChanged: vi.fn(),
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

const vdDriver = vi.hoisted(() => ({
  virtualDisplayDriverStatus: vi.fn(() => 'missing' as const),
  changeVirtualDisplayDriver: vi.fn(async () => ({ ok: true as const })),
}));
vi.mock('../services/computer/remoteScreen', () => ({
  remoteScreenHost: host,
  virtualDisplayDriverStatus: vdDriver.virtualDisplayDriverStatus,
  changeVirtualDisplayDriver: vdDriver.changeVirtualDisplayDriver,
}));
vi.mock('../services/computer/screenLock', () => ({ watchScreenLock: vi.fn() }));
const lockService = vi.hoisted(() => ({
  lockServiceClient: { keepConnected: vi.fn() },
  lockServiceStatus: vi.fn(async () => 'missing' as const),
  changeLockService: vi.fn(async () => ({ ok: true as const })),
}));
vi.mock('../services/computer/winLock', () => lockService);
vi.mock('../services/renderers', () => ({ isMainRenderer: () => true }));
vi.mock('../services/remoteRenderer/senders', () => ({
  remoteSenderById: (id: number) => (id === 77 ? { id } : undefined),
}));
vi.mock('./settings', () => ({
  setRemoteScreenEnabledListener: vi.fn(),
  setRemoteScreenLockViewListener: vi.fn(),
  setRemoteScreenLockInputListener: vi.fn(),
}));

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

  it('only someone sitting at the computer can install or remove the lock screen service', async () => {
    const change = (senderId: number, on: unknown) =>
      handlers.get(IPC_CHANNELS.REMOTE_SCREEN_LOCK_SERVICE_CHANGE)?.(
        { sender: new Sender(senderId) },
        on
      );
    const status = (senderId: number) =>
      handlers.get(IPC_CHANNELS.REMOTE_SCREEN_LOCK_SERVICE_STATUS)?.({
        sender: new Sender(senderId),
      });
    expect(await change(77, true)).toEqual({ ok: false, reason: 'failed' });
    expect(await change(42, 'yes')).toEqual({ ok: false, reason: 'failed' });
    expect(await status(77)).toBe('unsupported');
    expect(lockService.changeLockService).not.toHaveBeenCalled();
    expect(lockService.lockServiceStatus).not.toHaveBeenCalled();
    expect(await change(42, false)).toEqual({ ok: true });
    expect(lockService.changeLockService).toHaveBeenCalledWith(false);
    expect(await status(42)).toBe('missing');
  });

  it('only accepts lock screen keys from a paired remote viewer, never from the local desktop or a broken command', async () => {
    const lockInput = (senderId: number, command: unknown) =>
      handlers.get(IPC_CHANNELS.REMOTE_SCREEN_LOCK_INPUT)?.(
        { sender: new Sender(senderId) },
        's',
        command
      );
    expect(await lockInput(42, { kind: 'text', text: 'a' })).toMatchObject({ ok: false });
    expect(host.lockInput).not.toHaveBeenCalled();

    expect(await lockInput(77, { kind: 'text', text: 'ab' })).toMatchObject({ ok: false });
    expect(host.lockInput).not.toHaveBeenCalled();

    expect(await lockInput(77, { kind: 'text', text: 'a' })).toMatchObject({
      ok: true,
      attemptsRemaining: 2,
    });
    expect(host.lockInput).toHaveBeenCalledWith(77, 's', { kind: 'text', text: 'a' });
  });
});
