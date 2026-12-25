import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { RemoteScreenSource, SourceRect } from '@shared/computer/remoteScreen';
import { app, desktopCapturer, screen } from 'electron';
import { readSettings } from '../../ipc/settings';
import { computerHost } from '../computerHost';
import { assertWindowOwnerAllowed } from './appAuthorization';
import { createElectronRemoteScreenBanner } from './remoteScreenBanner';
import { createElectronCaptureDriver } from './remoteScreenCapture';
import { RemoteScreenController } from './remoteScreenController';
import { preflightScreenCaptureAccess } from './screenCaptureAccess';
import {
  createFileVirtualDisplayLedger,
  createVirtualDisplayEvacuator,
} from './virtualDisplayEvacuation';
import { createVirtualDisplayManager, type VirtualDisplayManager } from './virtualDisplayManager';
import { loadMacosVirtualDisplayNative } from './virtualDisplayNative';
import { findCapturerWindowSource } from './windowSource';

const execFileAsync = promisify(execFile);

export {
  RemoteScreenController,
  type RemoteScreenControllerDeps,
  type RemoteScreenSink,
} from './remoteScreenController';

function readRemoteScreenEnabled(): boolean {
  const state = (
    readSettings()?.['enso-settings'] as { state?: { remoteScreenEnabled?: boolean } } | undefined
  )?.state;
  return state?.remoteScreenEnabled === true;
}

async function resolveElectronMediaSourceId(source: RemoteScreenSource): Promise<string | null> {
  if (source.kind === 'display') {
    const rawId = source.id.replace(/^display:/, '');
    const sources = await desktopCapturer.getSources({
      types: ['screen'],
      thumbnailSize: { width: 1, height: 1 },
    });
    const matched =
      sources.find((item) => item.display_id === rawId) ??
      sources.find((item) => item.id === rawId || item.id === `screen:${rawId}:0`) ??
      (source.primary ? sources[0] : undefined);
    return matched?.id ?? null;
  }
  const rawId = source.id.replace(/^window:/, '');
  const sources = await desktopCapturer.getSources({
    types: ['window'],
    thumbnailSize: { width: 1, height: 1 },
  });
  const matched = findCapturerWindowSource(sources, rawId);
  return matched?.id ?? (/^\d+$/.test(rawId) ? `window:${rawId}:0` : null);
}

async function setMacosWindowBounds(windowId: string, rect: SourceRect): Promise<boolean> {
  if (process.platform !== 'darwin') return false;
  const backend = computerHost.getBackend();
  const win = (await backend.windows().catch(() => [])).find((item) => item.id === windowId);
  if (!win?.app) return false;
  try {
    const { stdout } = await execFileAsync('/usr/bin/osascript', [
      '-e',
      [
        'on run argv',
        '  set targetApp to item 1 of argv',
        '  set targetTitle to item 2 of argv',
        '  set posX to (item 3 of argv) as integer',
        '  set posY to (item 4 of argv) as integer',
        '  set sizeW to (item 5 of argv) as integer',
        '  set sizeH to (item 6 of argv) as integer',
        '  tell application "System Events"',
        '    if not (exists process targetApp) then return "missing"',
        '    tell process targetApp',
        '      set targetWin to missing value',
        '      if targetTitle is not "" then',
        '        repeat with w in windows',
        '          try',
        '            if (name of w as text) is targetTitle then',
        '              set targetWin to w',
        '              exit repeat',
        '            end if',
        '          end try',
        '        end repeat',
        '      end if',
        '      if targetWin is missing value and (count of windows) > 0 then',
        '        set targetWin to window 1',
        '      end if',
        '      if targetWin is missing value then return "missing"',
        '      set position of targetWin to {posX, posY}',
        '      set size of targetWin to {sizeW, sizeH}',
        '      return "ok"',
        '    end tell',
        '  end tell',
        'end run',
      ].join('\n'),
      win.app,
      win.title ?? '',
      String(Math.round(rect.x)),
      String(Math.round(rect.y)),
      String(Math.round(rect.width)),
      String(Math.round(rect.height)),
    ]);
    return stdout.trim() === 'ok';
  } catch {
    return false;
  }
}

function createHostVirtualDisplayManager(): VirtualDisplayManager | undefined {
  if (process.platform !== 'darwin') return undefined;
  const ledgerPath = join(app.getPath('userData'), 'remote-screen-virtual-display-ledger.json');
  const evacuator = createVirtualDisplayEvacuator({
    listWindows: () => computerHost.getBackend().windows(),
    setWindowBounds: setMacosWindowBounds,
    getPrimaryDisplayBounds: async () => {
      try {
        const b = screen.getPrimaryDisplay().bounds;
        return { x: b.x, y: b.y, width: b.width, height: b.height };
      } catch {
        return { x: 0, y: 0, width: 1440, height: 900 };
      }
    },
    ...createFileVirtualDisplayLedger(ledgerPath),
  });
  return createVirtualDisplayManager({
    loadNative: loadMacosVirtualDisplayNative,
    evacuator,
    getDisplayBounds: async (displayId) => {
      const displays = await computerHost
        .getBackend()
        .displays()
        .catch(() => []);
      const found = displays.find((d) => d.id === String(displayId));
      return found
        ? {
            x: Math.round(found.x),
            y: Math.round(found.y),
            width: Math.round(found.width),
            height: Math.round(found.height),
          }
        : null;
    },
    assertWindowMovable: async (windowId) => {
      const windows = await computerHost
        .getBackend()
        .windows()
        .catch(() => []);
      const win = windows.find((item) => item.id === windowId);
      if (!win) return `Window '${windowId}' not found.`;
      if (win.pid === process.pid) return 'Refusing remote input into EnsoCode.';
      try {
        assertWindowOwnerAllowed({ app: win.app, title: win.title });
        return null;
      } catch (error) {
        return error instanceof Error ? error.message : 'Sensitive target';
      }
    },
  });
}

export const remoteScreenHost = new RemoteScreenController({
  isEnabled: readRemoteScreenEnabled,
  getBackend: () => computerHost.getBackend(),
  acquireForegroundLease: (owner, signal, label) =>
    computerHost.acquireForegroundLease(owner, signal, label),
  releaseForegroundLease: (owner) => computerHost.releaseForegroundLease(owner),
  checkCapturePermission: async () =>
    process.platform === 'darwin' ? preflightScreenCaptureAccess() : true,
  primaryDisplayId: () => {
    try {
      return String(screen.getPrimaryDisplay().id);
    } catch {
      return null;
    }
  },
  resolveMediaSourceId: resolveElectronMediaSourceId,
  createCaptureDriver: createElectronCaptureDriver,
  banner: createElectronRemoteScreenBanner(),
  virtualDisplay: createHostVirtualDisplayManager(),
});
