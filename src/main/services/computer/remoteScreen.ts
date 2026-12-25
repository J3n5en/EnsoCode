import path from 'node:path';
import type { RemoteScreenSource } from '@shared/computer/remoteScreen';
import { app, desktopCapturer, screen } from 'electron';
import { readSettings } from '../../ipc/settings';
import { computerHost } from '../computerHost';
import { createElectronRemoteScreenBanner } from './remoteScreenBanner';
import { createElectronCaptureDriver } from './remoteScreenCapture';
import { RemoteScreenController } from './remoteScreenController';
import { preflightScreenCaptureAccess } from './screenCaptureAccess';
import { findCapturerWindowSource } from './windowSource';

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
  windowFitLedgerPath: () =>
    path.join(app.getPath('userData'), 'computer', 'remote-screen-window-fit.json'),
});
