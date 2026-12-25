import { randomUUID } from 'node:crypto';
import {
  fitAspectSize,
  mapNormalizedToSourcePoint,
  type NormalizedStartOptions,
  REMOTE_SCREEN_DEFAULTS,
  type RemoteScreenDisplay,
  type RemoteScreenEvent,
  type RemoteScreenFrame,
  type RemoteScreenInputCommand,
  type RemoteScreenSignalToHost,
  type RemoteScreenSimpleResult,
  type RemoteScreenSource,
  type RemoteScreenSourceList,
  type RemoteScreenStartResult,
  type RemoteScreenStopReason,
  type RemoteScreenSwitchResult,
  type RemoteScreenWindow,
  type SourceRect,
} from '@shared/computer/remoteScreen';
import type { DesktopBackend } from './backend';
import type { RemoteScreenBanner } from './remoteScreenBanner';
import type {
  CaptureDriver,
  CaptureDriverCallbacks,
  CaptureFramePayload,
  CaptureSignalPayload,
} from './remoteScreenCapture';

const SOURCE_RECT_CACHE_MS = 500;
const FOREGROUND_LEASE_LABEL = 'remote screen control';

export interface RemoteScreenSink {
  sendFrame(frame: RemoteScreenFrame): void;
  sendEvent(event: RemoteScreenEvent): void;
}

export interface RemoteScreenControllerDeps {
  isEnabled: () => boolean;
  getBackend: () => DesktopBackend;
  acquireForegroundLease: (owner: string, signal: AbortSignal, label: string) => Promise<void>;
  releaseForegroundLease: (owner: string) => void;
  checkCapturePermission: () => Promise<boolean>;
  primaryDisplayId: () => string | null;
  resolveMediaSourceId: (source: RemoteScreenSource) => Promise<string | null>;
  createCaptureDriver: (callbacks: CaptureDriverCallbacks) => CaptureDriver;
  banner: RemoteScreenBanner;
  idleTimeoutMs?: number;
  now?: () => number;
}

interface ActiveSession {
  sessionId: string;
  viewerId: number;
  leaseOwner: string;
  leaseAbort: AbortController;
  source: RemoteScreenSource;
  rect: SourceRect;
  rectUpdatedAt: number;
  opts: NormalizedStartOptions;
  sink: RemoteScreenSink;
  mode: 'jpeg' | 'webrtc';
  inputTail: Promise<void>;
  idleTimer: ReturnType<typeof setTimeout> | undefined;
}

export class RemoteScreenController {
  private active: ActiveSession | null = null;
  private driver: CaptureDriver | null = null;
  private readonly idleTimeoutMs: number;
  private readonly now: () => number;

  constructor(private readonly deps: RemoteScreenControllerDeps) {
    this.idleTimeoutMs = deps.idleTimeoutMs ?? REMOTE_SCREEN_DEFAULTS.idleTimeoutMs;
    this.now = deps.now ?? Date.now;
  }

  private ensureDriver(): CaptureDriver {
    this.driver ??= this.deps.createCaptureDriver({
      onFrame: (frame) => this.handleDriverFrame(frame),
      onSignal: (signal) => this.handleDriverSignal(signal),
    });
    return this.driver;
  }

  async listSources(): Promise<RemoteScreenSourceList> {
    const enabled = this.deps.isEnabled();
    const backend = this.deps.getBackend();
    const [caps, rawDisplays, rawWindows, preflightOk] = await Promise.all([
      backend.capabilities(),
      backend.displays().catch(() => []),
      backend.windows().catch(() => []),
      this.deps.checkCapturePermission().catch(() => false),
    ]);
    const permissionGranted =
      preflightOk ||
      caps.capturePermission === 'granted' ||
      (caps.platform !== 'darwin' && caps.capture);
    const primaryId = this.deps.primaryDisplayId() ?? rawDisplays[0]?.id ?? null;

    const displays: RemoteScreenDisplay[] = rawDisplays.map((display, index) => ({
      kind: 'display',
      id: `display:${display.id}`,
      name:
        display.id === primaryId || (primaryId === null && index === 0)
          ? `Display ${index + 1} (Primary)`
          : `Display ${index + 1}`,
      width: Math.max(1, Math.round(display.width)),
      height: Math.max(1, Math.round(display.height)),
      x: Math.round(display.x),
      y: Math.round(display.y),
      scaleFactor: display.scaleFactor ?? 1,
      primary: display.id === primaryId || (primaryId === null && index === 0),
    }));

    const windows: RemoteScreenWindow[] = rawWindows
      .filter((win) => win.width >= 40 && win.height >= 40)
      .slice(0, 40)
      .map((win) => ({
        kind: 'window',
        id: `window:${win.id}`,
        app: win.app,
        name: win.title ? `${win.app} — ${win.title}` : win.app,
        width: Math.round(win.width),
        height: Math.round(win.height),
        x: Math.round(win.x),
        y: Math.round(win.y),
        primary: false,
        ...(win.focused ? { focused: true } : {}),
      }));

    return {
      enabled,
      platform: caps.platform,
      permissionGranted,
      inputEnabled: caps.input,
      displays,
      windows,
    };
  }

  private async resolveSource(sourceId: string): Promise<RemoteScreenSource | null> {
    const list = await this.listSources();
    if (sourceId === 'primary' || sourceId === 'desktop') {
      return list.displays.find((d) => d.primary) ?? list.displays[0] ?? null;
    }
    const displayMatch = list.displays.find(
      (d) => d.id === sourceId || d.id === `display:${sourceId}`
    );
    if (displayMatch) return displayMatch;
    const windowMatch = list.windows.find(
      (w) => w.id === sourceId || w.id === `window:${sourceId}`
    );
    return windowMatch ?? null;
  }

  async start(
    viewerId: number,
    opts: NormalizedStartOptions,
    sink: RemoteScreenSink
  ): Promise<RemoteScreenStartResult> {
    if (!this.deps.isEnabled()) {
      return {
        ok: false,
        code: 'disabled',
        error: 'Remote screen control is disabled on the desktop host.',
      };
    }

    const list = await this.listSources();
    if (!list.permissionGranted) {
      return {
        ok: false,
        code: 'permission-denied',
        error: 'Screen Recording permission is required on the desktop host.',
      };
    }

    const source =
      opts.sourceId === 'primary' || opts.sourceId === 'desktop'
        ? (list.displays.find((d) => d.primary) ?? list.displays[0] ?? null)
        : (list.displays.find(
            (d) => d.id === opts.sourceId || d.id === `display:${opts.sourceId}`
          ) ??
          list.windows.find((w) => w.id === opts.sourceId || w.id === `window:${opts.sourceId}`) ??
          null);

    if (!source) {
      return {
        ok: false,
        code: 'source-not-found',
        error: `Screen source '${opts.sourceId}' not found.`,
      };
    }

    const mediaSourceId = await this.deps.resolveMediaSourceId(source);
    if (!mediaSourceId) {
      return {
        ok: false,
        code: 'source-not-found',
        error: `Unable to resolve capture stream for '${source.id}'.`,
      };
    }

    if (this.active) {
      this.teardownActive('replaced');
    }

    const sessionId = randomUUID();
    const leaseOwner = `remote-screen:${sessionId}`;
    const leaseAbort = new AbortController();

    try {
      await this.deps.acquireForegroundLease(leaseOwner, leaseAbort.signal, FOREGROUND_LEASE_LABEL);
    } catch (error) {
      return {
        ok: false,
        code: 'busy',
        error: error instanceof Error ? error.message : 'Desktop mouse and keyboard are busy.',
      };
    }

    const scaled = fitAspectSize(source.width, source.height, opts.maxWidth, opts.maxHeight);
    const session: ActiveSession = {
      sessionId,
      viewerId,
      leaseOwner,
      leaseAbort,
      source,
      rect: { x: source.x, y: source.y, width: source.width, height: source.height },
      rectUpdatedAt: this.now(),
      opts,
      sink,
      mode: 'jpeg',
      inputTail: Promise.resolve(),
      idleTimer: undefined,
    };
    this.active = session;
    this.resetIdleTimer(session);

    try {
      const driver = this.ensureDriver();
      await driver.start({
        sessionId,
        mediaSourceId,
        maxWidth: opts.maxWidth,
        maxHeight: opts.maxHeight,
        fps: opts.fps,
        quality: opts.quality,
      });
    } catch (error) {
      if (this.active === session) {
        this.teardownActive('error', error instanceof Error ? error.message : String(error), false);
      }
      return {
        ok: false,
        code: 'error',
        error: error instanceof Error ? error.message : String(error),
      };
    }

    if (this.active !== session) {
      return { ok: false, code: 'error', error: 'Remote screen session was cancelled.' };
    }

    this.deps.banner.show(() => {
      if (this.active?.sessionId === sessionId) {
        this.teardownActive('host-disconnected');
      }
    });

    sink.sendEvent({
      kind: 'started',
      sessionId,
      sourceId: source.id,
      width: scaled.width,
      height: scaled.height,
      mode: 'jpeg',
    });

    return {
      ok: true,
      sessionId,
      sourceId: source.id,
      width: scaled.width,
      height: scaled.height,
    };
  }

  async switchSource(
    viewerId: number,
    sessionId: string,
    sourceId: string
  ): Promise<RemoteScreenSwitchResult> {
    const session = this.active;
    if (!session || session.viewerId !== viewerId || session.sessionId !== sessionId) {
      return { ok: false, error: 'No matching active remote screen session.' };
    }
    if (!this.deps.isEnabled()) {
      this.teardownActive('disabled');
      return { ok: false, error: 'Remote screen control is disabled.' };
    }
    const source = await this.resolveSource(sourceId);
    if (!source) {
      return { ok: false, error: `Screen source '${sourceId}' not found.` };
    }
    const mediaSourceId = await this.deps.resolveMediaSourceId(source);
    if (!mediaSourceId) {
      return { ok: false, error: `Unable to resolve capture stream for '${source.id}'.` };
    }
    try {
      await this.ensureDriver().switchSource(
        mediaSourceId,
        session.opts.maxWidth,
        session.opts.maxHeight
      );
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
    if (this.active !== session) {
      return { ok: false, error: 'Session closed during source switch.' };
    }
    session.source = source;
    session.rect = { x: source.x, y: source.y, width: source.width, height: source.height };
    session.rectUpdatedAt = this.now();
    this.resetIdleTimer(session);
    const scaled = fitAspectSize(
      source.width,
      source.height,
      session.opts.maxWidth,
      session.opts.maxHeight
    );
    session.sink.sendEvent({
      kind: 'source-changed',
      sessionId,
      sourceId: source.id,
      width: scaled.width,
      height: scaled.height,
    });
    return {
      ok: true,
      sourceId: source.id,
      width: scaled.width,
      height: scaled.height,
    };
  }

  ack(viewerId: number, sessionId: string, seq: number): void {
    const session = this.active;
    if (!session || session.viewerId !== viewerId || session.sessionId !== sessionId) return;
    this.resetIdleTimer(session);
    this.driver?.ack(sessionId, seq);
  }

  async signal(
    viewerId: number,
    signal: RemoteScreenSignalToHost
  ): Promise<RemoteScreenSimpleResult> {
    const session = this.active;
    if (!session || session.viewerId !== viewerId || session.sessionId !== signal.sessionId) {
      return { ok: false, error: 'No matching active remote screen session.' };
    }
    if (!this.deps.isEnabled()) {
      this.teardownActive('disabled');
      return { ok: false, error: 'Remote screen control is disabled.' };
    }
    this.resetIdleTimer(session);
    const driver = this.ensureDriver();
    try {
      switch (signal.kind) {
        case 'request-offer':
          await driver.requestWebRtcOffer(signal.sessionId, signal.iceServers);
          return { ok: true };
        case 'answer':
          await driver.setWebRtcAnswer(signal.sessionId, signal.sdp);
          return { ok: true };
        case 'ice':
          await driver.addWebRtcIce(
            signal.sessionId,
            signal.candidate,
            signal.sdpMid,
            signal.sdpMLineIndex
          );
          return { ok: true };
        case 'downgrade':
          session.mode = 'jpeg';
          driver.downgradeWebRtc(signal.sessionId, signal.reason);
          return { ok: true };
      }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  async input(
    viewerId: number,
    sessionId: string,
    command: RemoteScreenInputCommand
  ): Promise<RemoteScreenSimpleResult> {
    const session = this.active;
    if (!session || session.viewerId !== viewerId || session.sessionId !== sessionId) {
      return { ok: false, error: 'No matching active remote screen session.' };
    }
    if (!this.deps.isEnabled()) {
      this.teardownActive('disabled');
      return { ok: false, error: 'Remote screen control is disabled.' };
    }
    this.resetIdleTimer(session);

    let outcome: RemoteScreenSimpleResult = { ok: true };
    const run = session.inputTail.then(async () => {
      if (this.active !== session) {
        outcome = { ok: false, error: 'Session closed.' };
        return;
      }
      try {
        await this.dispatchInput(session, command);
      } catch (error) {
        outcome = { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
    });
    session.inputTail = run.catch(() => undefined);
    await run;
    return outcome;
  }

  private async refreshSourceRect(session: ActiveSession): Promise<SourceRect> {
    if (this.now() - session.rectUpdatedAt < SOURCE_RECT_CACHE_MS) {
      return session.rect;
    }
    const backend = this.deps.getBackend();
    if (session.source.kind === 'window') {
      const rawId = session.source.id.replace(/^window:/, '');
      const win = (await backend.windows().catch(() => [])).find((w) => w.id === rawId);
      if (win && win.width > 0 && win.height > 0) {
        session.rect = {
          x: Math.round(win.x),
          y: Math.round(win.y),
          width: Math.round(win.width),
          height: Math.round(win.height),
        };
      }
    } else {
      const rawId = session.source.id.replace(/^display:/, '');
      const display = (await backend.displays().catch(() => [])).find((d) => d.id === rawId);
      if (display && display.width > 0 && display.height > 0) {
        session.rect = {
          x: Math.round(display.x),
          y: Math.round(display.y),
          width: Math.round(display.width),
          height: Math.round(display.height),
        };
      }
    }
    session.rectUpdatedAt = this.now();
    return session.rect;
  }

  private async dispatchInput(
    session: ActiveSession,
    command: RemoteScreenInputCommand
  ): Promise<void> {
    const backend = this.deps.getBackend();
    const target =
      session.source.kind === 'window' ? session.source.id.replace(/^window:/, '') : 'desktop';
    const foreground = { delivery: 'foreground' as const };

    switch (command.kind) {
      case 'move': {
        const rect = await this.refreshSourceRect(session);
        const pt = mapNormalizedToSourcePoint(command.fx, command.fy, rect);
        await backend.move(target, pt.x, pt.y, foreground);
        return;
      }
      case 'tap': {
        const rect = await this.refreshSourceRect(session);
        const pt = mapNormalizedToSourcePoint(command.fx, command.fy, rect);
        await backend.click(target, pt.x, pt.y, {
          ...foreground,
          button: 'left',
          count: 1,
          modifiers: command.modifiers,
        });
        return;
      }
      case 'doubleTap': {
        const rect = await this.refreshSourceRect(session);
        const pt = mapNormalizedToSourcePoint(command.fx, command.fy, rect);
        await backend.click(target, pt.x, pt.y, {
          ...foreground,
          button: 'left',
          count: 2,
          modifiers: command.modifiers,
        });
        return;
      }
      case 'rightClick': {
        const rect = await this.refreshSourceRect(session);
        const pt = mapNormalizedToSourcePoint(command.fx, command.fy, rect);
        await backend.click(target, pt.x, pt.y, {
          ...foreground,
          button: 'right',
          count: 1,
          modifiers: command.modifiers,
        });
        return;
      }
      case 'drag': {
        const rect = await this.refreshSourceRect(session);
        const rawPoints =
          command.points && command.points.length >= 2
            ? command.points
            : [
                { fx: command.fromFx, fy: command.fromFy },
                { fx: command.toFx, fy: command.toFy },
              ];
        const points = rawPoints.map((p) => mapNormalizedToSourcePoint(p.fx, p.fy, rect));
        await backend.drag(target, points, foreground);
        return;
      }
      case 'scroll': {
        const rect = await this.refreshSourceRect(session);
        const pt = mapNormalizedToSourcePoint(command.fx, command.fy, rect);
        await backend.scroll(target, pt.x, pt.y, command.dx, command.dy, foreground);
        return;
      }
      case 'text': {
        await backend.typeText(target, command.text, foreground);
        return;
      }
      case 'key': {
        const keys = [...(command.modifiers ?? []), command.key];
        await backend.keyChord(target, keys, foreground);
        return;
      }
    }
  }

  stop(viewerId: number, sessionId?: string): void {
    const session = this.active;
    if (!session || session.viewerId !== viewerId) return;
    if (sessionId && session.sessionId !== sessionId) return;
    this.teardownActive('client-stopped');
  }

  disconnectViewer(viewerId: number): void {
    if (this.active?.viewerId !== viewerId) return;
    this.teardownActive('client-stopped', undefined, false);
  }

  onEnabledChanged(enabled: boolean): void {
    if (!enabled && this.active) {
      this.teardownActive('disabled');
    }
  }

  getActiveSessionId(): string | null {
    return this.active?.sessionId ?? null;
  }

  dispose(): void {
    if (this.active) {
      this.teardownActive('host-disconnected', undefined, false);
    }
    this.driver?.dispose();
    this.driver = null;
    this.deps.banner.dispose();
  }

  private resetIdleTimer(session: ActiveSession): void {
    if (session.idleTimer) clearTimeout(session.idleTimer);
    if (this.idleTimeoutMs <= 0) return;
    session.idleTimer = setTimeout(() => {
      if (this.active === session) {
        this.teardownActive('idle');
      }
    }, this.idleTimeoutMs);
    session.idleTimer.unref?.();
  }

  private teardownActive(
    reason: RemoteScreenStopReason,
    detail?: string,
    notifyClient = true
  ): void {
    const session = this.active;
    if (!session) return;
    this.active = null;
    if (session.idleTimer) {
      clearTimeout(session.idleTimer);
      session.idleTimer = undefined;
    }
    session.leaseAbort.abort();
    this.driver?.stop();
    this.deps.banner.hide();
    this.deps.releaseForegroundLease(session.leaseOwner);
    if (notifyClient) {
      session.sink.sendEvent({
        kind: 'stopped',
        sessionId: session.sessionId,
        reason,
        ...(detail ? { detail } : {}),
      });
    }
  }

  private handleDriverFrame(frame: CaptureFramePayload): void {
    const session = this.active;
    if (!session || session.sessionId !== frame.sessionId) return;
    session.sink.sendFrame({
      sessionId: frame.sessionId,
      seq: frame.seq,
      sourceId: session.source.id,
      mimeType: 'image/jpeg',
      data: frame.data,
      width: frame.width,
      height: frame.height,
      ts: frame.ts,
    });
  }

  private handleDriverSignal(signal: CaptureSignalPayload): void {
    const session = this.active;
    if (!session || session.sessionId !== signal.sessionId) return;
    switch (signal.kind) {
      case 'webrtc-offer':
        session.sink.sendEvent({
          kind: 'webrtc-offer',
          sessionId: signal.sessionId,
          sdp: signal.sdp,
        });
        return;
      case 'webrtc-ice':
        session.sink.sendEvent({
          kind: 'webrtc-ice',
          sessionId: signal.sessionId,
          candidate: signal.candidate,
          sdpMid: signal.sdpMid,
          sdpMLineIndex: signal.sdpMLineIndex,
        });
        return;
      case 'webrtc-connected':
        session.mode = 'webrtc';
        this.resetIdleTimer(session);
        return;
      case 'webrtc-downgrade':
        session.mode = 'jpeg';
        session.sink.sendEvent({
          kind: 'webrtc-downgrade',
          sessionId: signal.sessionId,
          reason: signal.reason,
        });
        return;
      case 'stream-ended':
        this.teardownActive('error', signal.reason);
        return;
      case 'error':
        session.sink.sendEvent({
          kind: 'error',
          sessionId: signal.sessionId,
          code: signal.code,
          message: signal.message,
        });
        return;
    }
  }
}
