import { join } from 'node:path';
import type { RemoteScreenSource } from '@shared/computer/remoteScreen';
import { app, BrowserWindow, ClipboardItem, clipboard, desktopCapturer, screen } from 'electron';
import { readSettings } from '../../ipc/settings';
import { computerHost } from '../computerHost';
import { setRemoteScreenAwake } from '../pairHost';
import { assertWindowOwnerAllowed } from './appAuthorization';
import { createMdnsCandidateResolver } from './mdnsCandidate';
import { createElectronRemoteScreenBanner } from './remoteScreenBanner';
import { createElectronCaptureDriver } from './remoteScreenCapture';
import { RemoteScreenController } from './remoteScreenController';
import { getPlatformCursorShapeReader } from './remoteScreenCursor';
import { createElectronLockPreview } from './remoteScreenLockPreview';
import {
  createPlatformDisplayModeController,
  createPlatformPowerController,
  type PrivacyScreenController,
} from './remoteScreenPrivacy';
import { createPrivacyCurtains } from './remoteScreenPrivacyCurtains';
import { preflightScreenCaptureAccess } from './screenCaptureAccess';
import {
  createFileVirtualDisplayLedger,
  createVirtualDisplayEvacuator,
} from './virtualDisplayEvacuation';
import { createVirtualDisplayManager, type VirtualDisplayManager } from './virtualDisplayManager';
import { loadMacosVirtualDisplayNative, type VirtualDisplayNative } from './virtualDisplayNative';
import { placeWindow } from './windowMover';
import { findCapturerDisplaySource, findCapturerWindowSource } from './windowSource';
import { hasLockService, lockServiceClient } from './winLock';
import { isWinSecureDesktopActive } from './winSecureDesktop';
import { isSudoVdaDriverInstalled, loadWinVirtualDisplayNative } from './winVirtualDisplayNative';
import {
  createWinVirtualDisplaySetup,
  type WinVirtualDisplaySetup,
} from './winVirtualDisplaySetup';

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

function readRemoteScreenLockViewEnabled(): boolean {
  const state = (
    readSettings()?.['enso-settings'] as { state?: { remoteScreenLockView?: boolean } } | undefined
  )?.state;
  return state?.remoteScreenLockView === true;
}

function readRemoteScreenLockInputEnabled(): boolean {
  const state = (
    readSettings()?.['enso-settings'] as { state?: { remoteScreenLockInput?: boolean } } | undefined
  )?.state;
  return state?.remoteScreenLockInput === true;
}

const DISPLAY_MEDIA_RESOLVE_ATTEMPTS = 8;
const DISPLAY_MEDIA_RESOLVE_DELAY_MS = 150;

async function resolveElectronMediaSourceId(source: RemoteScreenSource): Promise<string | null> {
  if (source.kind === 'display') {
    const rawId = source.id.replace(/^display:/, '');
    for (let attempt = 0; attempt < DISPLAY_MEDIA_RESOLVE_ATTEMPTS; attempt += 1) {
      const sources = await desktopCapturer.getSources({
        types: ['screen'],
        thumbnailSize: { width: 1, height: 1 },
      });
      let allDisplayIds: string[] | undefined;
      try {
        allDisplayIds = screen.getAllDisplays().map((d) => String(d.id));
      } catch {
        allDisplayIds = undefined;
      }
      const matched = findCapturerDisplaySource(sources, rawId, {
        allDisplayIds,
        primary: source.primary,
      });
      if (matched) return matched.id;
      if (attempt + 1 < DISPLAY_MEDIA_RESOLVE_ATTEMPTS) {
        await new Promise((resolve) => setTimeout(resolve, DISPLAY_MEDIA_RESOLVE_DELAY_MS));
      }
    }
    return null;
  }
  const rawId = source.id.replace(/^window:/, '');
  const sources = await desktopCapturer.getSources({
    types: ['window'],
    thumbnailSize: { width: 1, height: 1 },
  });
  const matched = findCapturerWindowSource(sources, rawId);
  return matched?.id ?? (/^\d+$/.test(rawId) ? `window:${rawId}:0` : null);
}

function electronRectToHostSpace(rect: { x: number; y: number; width: number; height: number }): {
  x: number;
  y: number;
  width: number;
  height: number;
} {
  const resolved = process.platform === 'win32' ? screen.dipToScreenRect(null, rect) : rect;
  return {
    x: Math.round(resolved.x),
    y: Math.round(resolved.y),
    width: Math.round(resolved.width),
    height: Math.round(resolved.height),
  };
}

function resolveElectronDisplayBounds(
  displayId: string
): { x: number; y: number; width: number; height: number } | null {
  try {
    const rawId = displayId.replace(/^display:/, '');
    const found = screen.getAllDisplays().find((d) => String(d.id) === rawId);
    return found ? electronRectToHostSpace(found.bounds) : null;
  } catch {
    return null;
  }
}

function createHostVirtualDisplayManager(): VirtualDisplayManager | undefined {
  if (process.platform !== 'darwin' && process.platform !== 'win32') return undefined;
  const listWindows = () => computerHost.getBackend().windows();
  const evacuator = createVirtualDisplayEvacuator({
    listWindows,
    setWindowBounds: (windowId, rect) => placeWindow(computerHost.getBackend(), windowId, rect),
    listDisplayBounds: () => computerHost.getBackend().displays(),
    getPrimaryDisplayBounds: async () => {
      try {
        return electronRectToHostSpace(screen.getPrimaryDisplay().bounds);
      } catch {
        return { x: 0, y: 0, width: 1440, height: 900 };
      }
    },
    ...createFileVirtualDisplayLedger(() =>
      join(app.getPath('userData'), 'remote-screen-virtual-display-ledger.json')
    ),
  });
  // Windows SudoVDA 绑定须缓存为单例，避免每次 listSources 都重复注册 koffi FFI 并开关设备句柄
  let winNativePromise: Promise<VirtualDisplayNative | null> | null = null;
  const loadNative =
    process.platform === 'darwin'
      ? loadMacosVirtualDisplayNative
      : () => {
          if (!winNativePromise) {
            winNativePromise = loadWinVirtualDisplayNative({
              getOnlineDisplayIds: () => {
                try {
                  return screen.getAllDisplays().map((d) => d.id);
                } catch {
                  return [];
                }
              },
              getDisplayBounds: (displayId) => resolveElectronDisplayBounds(String(displayId)),
            }).then((loaded) => {
              if (!loaded) winNativePromise = null;
              return loaded;
            });
          }
          return winNativePromise;
        };
  return createVirtualDisplayManager({
    loadNative,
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

function createElectronPrivacyScreenController(): PrivacyScreenController {
  return createPrivacyCurtains({
    displays: () =>
      screen.getAllDisplays().map((d) => ({
        id: String(d.id),
        bounds: {
          x: Math.round(d.bounds.x),
          y: Math.round(d.bounds.y),
          width: Math.round(d.bounds.width),
          height: Math.round(d.bounds.height),
        },
      })),
    createCurtain({ bounds }) {
      const win = new BrowserWindow({
        x: bounds.x,
        y: bounds.y,
        width: bounds.width,
        height: bounds.height,
        frame: false,
        transparent: false,
        backgroundColor: '#000000',
        skipTaskbar: true,
        focusable: false,
        resizable: false,
        movable: false,
        hasShadow: false,
        enableLargerThanScreen: true,
        show: false,
        webPreferences: {
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
        },
      });
      // 关键：把防窥黑屏窗排除出系统录屏采集，物理屏幕全黑防旁人偷看，远控端照常看到桌面
      win.setContentProtection(true);
      win.setIgnoreMouseEvents(true);
      win.setAlwaysOnTop(true, 'screen-saver');
      win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
      void win.loadURL(
        'data:text/html;charset=utf-8,' +
          encodeURIComponent(
            '<!doctype html><html><body style="margin:0;background:#000;color:#444;font-family:system-ui;display:flex;align-items:flex-end;justify-content:center;height:100vh;padding-bottom:24px;user-select:none"><span>EnsoCode Privacy Screen Active</span></body></html>'
          )
      );
      win.showInactive();
      return win;
    },
    // 显示器热插拔或分辨率变化（包括本功能的临时切换）都要跟着重铺，否则会露出桌面
    onDisplaysChanged(callback) {
      screen.on('display-added', callback);
      screen.on('display-removed', callback);
      screen.on('display-metrics-changed', callback);
      return () => {
        screen.off('display-added', callback);
        screen.off('display-removed', callback);
        screen.off('display-metrics-changed', callback);
      };
    },
  });
}

const lockService = lockServiceClient;
let winVdSetup: WinVirtualDisplaySetup | null | undefined;
function getWinVirtualDisplaySetup(): WinVirtualDisplaySetup {
  winVdSetup ??= createWinVirtualDisplaySetup({
    cacheDir: join(app.getPath('userData'), 'computer', 'sudovda'),
    isDriverReady: isSudoVdaDriverInstalled,
  });
  return winVdSetup;
}

export function virtualDisplayDriverStatus() {
  return getWinVirtualDisplaySetup().status();
}

export function changeVirtualDisplayDriver(on: boolean) {
  return getWinVirtualDisplaySetup().change(on);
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
  readCursorShape: getPlatformCursorShapeReader(),
  clipboardBridge: {
    readText: () => clipboard.readText(),
    writeText: (text) => clipboard.writeText(text),
    readImagePngBase64: async () => {
      const items = await clipboard.read();
      for (const item of items) {
        if (item.types.includes('image/png')) {
          const blob = await item.getType('image/png');
          const buf = Buffer.from(await blob.arrayBuffer());
          return buf.length > 0 ? buf.toString('base64') : null;
        }
      }
      return null;
    },
    writeImagePngBase64: async (base64) => {
      const buf = Buffer.from(base64, 'base64');
      if (buf.length === 0) return;
      await clipboard.write([
        new ClipboardItem({ 'image/png': new Blob([buf], { type: 'image/png' }) }),
      ]);
    },
  },
  resolveMdnsCandidate: createMdnsCandidateResolver(),
  banner: createElectronRemoteScreenBanner(),
  privacyScreen: createElectronPrivacyScreenController(),
  power: createPlatformPowerController(),
  displayMode: createPlatformDisplayModeController(resolveElectronDisplayBounds),
  windowFitLedgerPath: () =>
    join(app.getPath('userData'), 'computer', 'remote-screen-window-fit.json'),
  displayWorkArea: (displayId) => {
    const found = screen.getAllDisplays().find((display) => String(display.id) === displayId);
    return found ? electronRectToHostSpace(found.workArea) : null;
  },
  virtualDisplay: createHostVirtualDisplayManager(),
  virtualDisplaySetup: () =>
    process.platform === 'win32' && process.arch === 'x64' ? 'install-driver' : undefined,
  keepDisplayAwake: (on) => setRemoteScreenAwake(on),
  isLockViewEnabled: readRemoteScreenLockViewEnabled,
  isLockInputEnabled: readRemoteScreenLockInputEnabled,
  lockInputLedgerPath: () =>
    join(app.getPath('userData'), 'computer', 'remote-screen-lock-input.json'),
  ...(process.platform === 'darwin'
    ? { createLockPreview: createElectronLockPreview, lockViewSetup: () => 'turn-on' as const }
    : {}),
  ...(lockService
    ? {
        createLockPreview: () => lockService.createPreview(),
        lockViewSetup: () => (hasLockService() ? ('turn-on-approve' as const) : undefined),
        pressLockKey: (command, stillLocked) => lockService.press(command, stillLocked),
        isSecureDesktopActive: isWinSecureDesktopActive,
        createSecureDesktopPreview: () => lockService.createSecureDesktopPreview(),
      }
    : {}),
});

if (readRemoteScreenLockViewEnabled()) lockService?.keepConnected(true);
