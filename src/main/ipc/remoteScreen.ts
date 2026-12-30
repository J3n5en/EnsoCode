import { app, ipcMain } from '@platform';
import {
  parseAppName,
  parseRemoteScreenAck,
  parseRemoteScreenFitWindowOptions,
  parseRemoteScreenInputCommand,
  parseRemoteScreenLockInputCommand,
  parseRemoteScreenSignal,
  parseRemoteScreenStartOptions,
  parseRemoteScreenStreamOptions,
  parseSessionId,
  parseSourceId,
  parseVirtualDisplayEnsureOptions,
  type RemoteScreenEvent,
  type RemoteScreenFrame,
} from '@shared/computer/remoteScreen';
import { IPC_CHANNELS } from '@shared/types/ipc';
import {
  changeVirtualDisplayDriver,
  remoteScreenHost,
  virtualDisplayDriverStatus,
} from '../services/computer/remoteScreen';
import { watchScreenLock } from '../services/computer/screenLock';
import {
  changeLockService,
  lockServiceClient,
  lockServiceStatus,
} from '../services/computer/winLock';
import { remoteSenderById } from '../services/remoteRenderer/senders';
import { isMainRenderer } from '../services/renderers';
import {
  setRemoteScreenEnabledListener,
  setRemoteScreenLockInputListener,
  setRemoteScreenLockViewListener,
} from './settings';

function allowedSender(senderId: number): boolean {
  return isMainRenderer(senderId);
}

const watchedSenders = new Set<number>();

const SUSPEND_GRACE_MS = 5_000;
const suspendTimers = new Map<number, ReturnType<typeof setTimeout>>();

function clearSuspend(senderId: number): void {
  const timer = suspendTimers.get(senderId);
  if (!timer) return;
  clearTimeout(timer);
  suspendTimers.delete(senderId);
}

function watchSenderDestroy(sender: {
  id: number;
  isDestroyed(): boolean;
  once(event: 'destroyed', listener: () => void): unknown;
}): void {
  if (watchedSenders.has(sender.id)) return;
  watchedSenders.add(sender.id);
  sender.once('destroyed', () => {
    clearSuspend(sender.id);
    watchedSenders.delete(sender.id);
    remoteScreenHost.disconnectViewer(sender.id);
  });
  // RendererContents 只声明 destroyed；手机链路的 RemoteSender 另外发出 suspended/resumed
  const onLink = (
    sender as { on?: (event: 'suspended' | 'resumed', listener: () => void) => unknown }
  ).on?.bind(sender);
  onLink?.('suspended', () => {
    if (suspendTimers.has(sender.id)) return;
    const timer = setTimeout(() => {
      suspendTimers.delete(sender.id);
      remoteScreenHost.disconnectViewer(sender.id, true);
    }, SUSPEND_GRACE_MS);
    timer.unref?.();
    suspendTimers.set(sender.id, timer);
  });
  onLink?.('resumed', () => {
    clearSuspend(sender.id);
  });
}

export function registerRemoteScreenHandlers(): void {
  // 后做的先撤：窗口可能先移到虚拟屏再适配，适配记的原位是虚拟屏上的坐标
  void Promise.resolve(remoteScreenHost.recoverFittedWindows?.())
    .catch(() => undefined)
    .then(() => remoteScreenHost.recoverVirtualDisplay?.())
    .catch(() => undefined);
  setRemoteScreenEnabledListener((enabled) => {
    remoteScreenHost.onEnabledChanged(enabled);
  });
  setRemoteScreenLockViewListener((enabled) => {
    lockServiceClient?.keepConnected(enabled);
    remoteScreenHost.onLockViewEnabledChanged(enabled);
  });
  setRemoteScreenLockInputListener(() => remoteScreenHost.onLockInputEnabledChanged());
  const lockWatcher = watchScreenLock((locked) => remoteScreenHost.onScreenLockChanged(locked), {
    shouldPoll: () => remoteScreenHost.getActiveSessionId() !== null,
  });
  app.on('before-quit', () => {
    remoteScreenHost.dispose();
  });

  ipcMain.handle(IPC_CHANNELS.REMOTE_SCREEN_LIST_SOURCES, (event) => {
    if (!allowedSender(event.sender.id)) {
      return {
        enabled: false,
        platform: process.platform,
        permissionGranted: false,
        inputEnabled: false,
        displays: [],
        windows: [],
      };
    }
    return remoteScreenHost.listSources();
  });

  ipcMain.handle(IPC_CHANNELS.REMOTE_SCREEN_START, (event, opts: unknown) => {
    if (!allowedSender(event.sender.id)) {
      return { ok: false as const, code: 'disabled' as const, error: 'Unauthorized sender.' };
    }
    const parsed = parseRemoteScreenStartOptions(opts ?? {});
    if (!parsed) {
      return { ok: false as const, code: 'invalid' as const, error: 'Invalid start options.' };
    }
    const sender = event.sender;
    watchSenderDestroy(sender);
    lockWatcher?.refreshBeforeStart();
    return remoteScreenHost
      .start(sender.id, parsed, {
        sendFrame(frame: RemoteScreenFrame) {
          if (!sender.isDestroyed()) sender.send(IPC_CHANNELS.REMOTE_SCREEN_FRAME, frame);
        },
        sendEvent(ev: RemoteScreenEvent) {
          if (!sender.isDestroyed()) sender.send(IPC_CHANNELS.REMOTE_SCREEN_EVENT, ev);
        },
      })
      .then((res) => {
        if (res.ok) lockWatcher?.syncPolling();
        return res;
      });
  });

  ipcMain.handle(IPC_CHANNELS.REMOTE_SCREEN_STOP, (event, sessionId: unknown) => {
    if (!allowedSender(event.sender.id)) return { ok: true as const };
    const id = sessionId === undefined ? undefined : (parseSessionId(sessionId) ?? undefined);
    remoteScreenHost.stop(event.sender.id, id);
    lockWatcher?.syncPolling();
    return { ok: true as const };
  });

  ipcMain.handle(
    IPC_CHANNELS.REMOTE_SCREEN_SWITCH_SOURCE,
    (event, sessionId: unknown, sourceId: unknown) => {
      if (!allowedSender(event.sender.id)) {
        return { ok: false as const, error: 'Unauthorized sender.' };
      }
      const sid = parseSessionId(sessionId);
      const src = parseSourceId(sourceId);
      if (!sid || !src) return { ok: false as const, error: 'Invalid source switch request.' };
      return remoteScreenHost.switchSource(event.sender.id, sid, src);
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.REMOTE_SCREEN_UPDATE_OPTIONS,
    (event, sessionId: unknown, opts: unknown) => {
      if (!allowedSender(event.sender.id)) {
        return { ok: false as const, error: 'Unauthorized sender.' };
      }
      const sid = parseSessionId(sessionId);
      const parsed = parseRemoteScreenStreamOptions(opts ?? {});
      if (!sid || !parsed) {
        return { ok: false as const, error: 'Invalid quality options.' };
      }
      return remoteScreenHost.updateOptions(event.sender.id, sid, parsed);
    }
  );

  ipcMain.handle(IPC_CHANNELS.REMOTE_SCREEN_CLIPBOARD_READ, (event, sessionId: unknown) => {
    if (!allowedSender(event.sender.id)) {
      return { ok: false as const, error: 'Unauthorized sender.' };
    }
    const sid = parseSessionId(sessionId);
    if (!sid) return { ok: false as const, error: 'Invalid session id.' };
    return remoteScreenHost.readClipboard(event.sender.id, sid);
  });

  ipcMain.handle(IPC_CHANNELS.REMOTE_SCREEN_NUDGE, (event, sessionId: unknown) => {
    if (!allowedSender(event.sender.id)) {
      return { ok: false as const, error: 'Unauthorized sender.' };
    }
    const sid = parseSessionId(sessionId);
    if (!sid) return { ok: false as const, error: 'Invalid session id.' };
    return remoteScreenHost.nudge(event.sender.id, sid);
  });

  ipcMain.handle(
    IPC_CHANNELS.REMOTE_SCREEN_FIT_WINDOW,
    (event, sessionId: unknown, opts: unknown) => {
      if (!allowedSender(event.sender.id)) {
        return { ok: false as const, error: 'Unauthorized sender.' };
      }
      const sid = parseSessionId(sessionId);
      const parsed = parseRemoteScreenFitWindowOptions(opts);
      if (!sid || !parsed) {
        return { ok: false as const, error: 'Invalid window fit options.' };
      }
      return remoteScreenHost.fitWindow(event.sender.id, sid, parsed);
    }
  );

  ipcMain.handle(IPC_CHANNELS.REMOTE_SCREEN_RESTORE_WINDOWS, (event, sessionId: unknown) => {
    if (!allowedSender(event.sender.id)) {
      return { ok: false as const, error: 'Unauthorized sender.' };
    }
    const sid = parseSessionId(sessionId);
    if (!sid) return { ok: false as const, error: 'Invalid session id.' };
    return remoteScreenHost.restoreWindows(event.sender.id, sid);
  });

  ipcMain.handle(IPC_CHANNELS.REMOTE_SCREEN_LIST_APPS, (event) => {
    if (!allowedSender(event.sender.id)) {
      return { ok: false as const, error: 'Unauthorized sender.' };
    }
    return remoteScreenHost.listApps(event.sender.id);
  });

  ipcMain.handle(IPC_CHANNELS.REMOTE_SCREEN_LAUNCH_APP, (event, appName: unknown) => {
    if (!allowedSender(event.sender.id)) {
      return { ok: false as const, error: 'Unauthorized sender.' };
    }
    const parsed = parseAppName(appName);
    if (!parsed) return { ok: false as const, error: 'Invalid application name.' };
    return remoteScreenHost.launchApp(event.sender.id, parsed);
  });

  ipcMain.handle(
    IPC_CHANNELS.REMOTE_SCREEN_CLOSE_WINDOW,
    (event, sessionId: unknown, sourceId: unknown) => {
      if (!allowedSender(event.sender.id)) {
        return { ok: false as const, error: 'Unauthorized sender.' };
      }
      const sid = parseSessionId(sessionId);
      const src = parseSourceId(sourceId);
      if (!sid || !src) return { ok: false as const, error: 'Invalid close window request.' };
      return remoteScreenHost.closeWindow(event.sender.id, sid, src);
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.REMOTE_SCREEN_VIRTUAL_DISPLAY_ENSURE,
    (event, sessionId: unknown, opts: unknown) => {
      if (!allowedSender(event.sender.id)) {
        return { ok: false as const, error: 'Unauthorized sender.' };
      }
      const sid = parseSessionId(sessionId);
      const parsed = parseVirtualDisplayEnsureOptions(opts);
      if (!sid || !parsed) {
        return { ok: false as const, error: 'Invalid virtual display options.' };
      }
      return remoteScreenHost.ensureVirtualDisplay(event.sender.id, sid, parsed);
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.REMOTE_SCREEN_VIRTUAL_DISPLAY_DESTROY,
    (event, sessionId: unknown) => {
      if (!allowedSender(event.sender.id)) {
        return { ok: false as const, error: 'Unauthorized sender.' };
      }
      const sid = parseSessionId(sessionId);
      if (!sid) return { ok: false as const, error: 'Invalid session id.' };
      return remoteScreenHost.destroyVirtualDisplay(event.sender.id, sid);
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.REMOTE_SCREEN_VIRTUAL_DISPLAY_MOVE_WINDOW,
    (event, sessionId: unknown, sourceId: unknown) => {
      if (!allowedSender(event.sender.id)) {
        return { ok: false as const, error: 'Unauthorized sender.' };
      }
      const sid = parseSessionId(sessionId);
      const src = parseSourceId(sourceId);
      if (!sid || !src) return { ok: false as const, error: 'Invalid window source.' };
      return remoteScreenHost.moveWindowToVirtualDisplay(event.sender.id, sid, src);
    }
  );

  ipcMain.on(IPC_CHANNELS.REMOTE_SCREEN_ACK, (event, sessionId: unknown, seq: unknown) => {
    if (!allowedSender(event.sender.id)) return;
    const parsed = parseRemoteScreenAck(sessionId, seq);
    if (!parsed) return;
    remoteScreenHost.ack(event.sender.id, parsed.sessionId, parsed.seq);
  });

  ipcMain.handle(
    IPC_CHANNELS.REMOTE_SCREEN_INPUT,
    (event, sessionId: unknown, command: unknown) => {
      if (!allowedSender(event.sender.id)) {
        return { ok: false as const, error: 'Unauthorized sender.' };
      }
      const sid = parseSessionId(sessionId);
      const parsed = parseRemoteScreenInputCommand(command);
      if (!sid || !parsed) return { ok: false as const, error: 'Invalid input command.' };
      return remoteScreenHost.input(event.sender.id, sid, parsed);
    }
  );

  ipcMain.handle(IPC_CHANNELS.REMOTE_SCREEN_TAPPED_INPUT, (event, sessionId: unknown) => {
    const sid = parseSessionId(sessionId);
    if (!allowedSender(event.sender.id) || !sid) return { editable: false };
    return remoteScreenHost.tappedInput(event.sender.id, sid);
  });
  ipcMain.handle(
    IPC_CHANNELS.REMOTE_SCREEN_LOCK_INPUT,
    (event, sessionId: unknown, command: unknown) => {
      if (!allowedSender(event.sender.id) || !remoteSenderById(event.sender.id)) {
        return {
          ok: false as const,
          code: 'lock-input-dropped' as const,
          error: 'Unauthorized sender.',
        };
      }
      const sid = parseSessionId(sessionId);
      const parsed = parseRemoteScreenLockInputCommand(command);
      if (!sid || !parsed) {
        return {
          ok: false as const,
          code: 'lock-input-dropped' as const,
          error: 'Invalid lock screen key command.',
        };
      }
      return remoteScreenHost.lockInput(event.sender.id, sid, parsed);
    }
  );

  // 装卸锁屏组件会弹 UAC，只认坐在电脑前的人
  const atThisComputer = (senderId: number) =>
    allowedSender(senderId) && !remoteSenderById(senderId);
  ipcMain.handle(IPC_CHANNELS.REMOTE_SCREEN_LOCK_SERVICE_STATUS, (event) =>
    atThisComputer(event.sender.id) ? lockServiceStatus() : 'unsupported'
  );
  ipcMain.handle(IPC_CHANNELS.REMOTE_SCREEN_LOCK_SERVICE_CHANGE, (event, on: unknown) =>
    atThisComputer(event.sender.id) && typeof on === 'boolean'
      ? changeLockService(on)
      : { ok: false as const, reason: 'failed' as const }
  );
  ipcMain.handle(IPC_CHANNELS.REMOTE_SCREEN_VD_DRIVER_STATUS, (event) =>
    atThisComputer(event.sender.id) ? virtualDisplayDriverStatus() : 'unsupported'
  );
  ipcMain.handle(IPC_CHANNELS.REMOTE_SCREEN_VD_DRIVER_CHANGE, (event, on: unknown) =>
    atThisComputer(event.sender.id) && typeof on === 'boolean'
      ? changeVirtualDisplayDriver(on)
      : { ok: false as const, reason: 'failed' as const }
  );

  ipcMain.handle(IPC_CHANNELS.REMOTE_SCREEN_SIGNAL, (event, signal: unknown) => {
    if (!allowedSender(event.sender.id)) {
      return { ok: false as const, error: 'Unauthorized sender.' };
    }
    const parsed = parseRemoteScreenSignal(signal);
    if (!parsed) return { ok: false as const, error: 'Invalid WebRTC signal.' };
    return remoteScreenHost.signal(event.sender.id, parsed);
  });
}
