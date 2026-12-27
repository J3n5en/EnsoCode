import type {
  RemoteScreenIceServer,
  RemoteScreenNativeCodec,
  RemoteScreenSource,
} from '@shared/computer/remoteScreen';
import { createNativeMediaTransport, type NativeMediaTransport } from './nativeMediaTransport';
import { createNativeScreenStream, type NativeScreenStreamProcess } from './nativeScreenStream';

export interface NativeScreenSessionSink {
  onOffer(sessionId: string, sdp: string, codecs: RemoteScreenNativeCodec[]): void;
  onIce(sessionId: string, candidate: string, sdpMid: string | null): void;
  onDowngrade(sessionId: string, reason: string): void;
  onActive(sessionId: string): void;
  onActivity(sessionId: string): void;
}

export interface NativeOfferRequest {
  sessionId: string;
  source: RemoteScreenSource;
  maxWidth: number;
  maxHeight: number;
  fps: number;
  codecs: RemoteScreenNativeCodec[];
  yuv444?: boolean;
  hybridTiles?: boolean;
  iceServers?: RemoteScreenIceServer[];
}

export function computeNativeBitrateKbps(maxWidth: number, maxHeight: number, fps: number): number {
  const pixels = maxWidth * maxHeight;
  const base =
    pixels >= 5_800_000
      ? 25_000
      : pixels >= 3_000_000
        ? 12_000
        : pixels >= 1_600_000
          ? 6_000
          : 3_000;
  const fpsScale = fps >= 90 ? 1.7 : fps >= 45 ? 1.35 : fps >= 24 ? 1.15 : 1;
  return Math.round(base * fpsScale);
}

export function pickNativeCodec(
  requested: readonly RemoteScreenNativeCodec[],
  yuv444?: boolean
): RemoteScreenNativeCodec {
  if (yuv444 && requested.includes('h264_yuv444')) return 'h264_yuv444';
  if (requested.includes('hevc')) return 'hevc';
  return 'h264';
}

function parseDisplayId(source: RemoteScreenSource): number {
  if (source.kind !== 'display') return 0;
  const raw = source.id.replace(/^display:/, '');
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : 0;
}

export interface NativeScreenSessionManager {
  readonly activeSessionId: string | null;
  requestOffer(req: NativeOfferRequest): Promise<void>;
  setAnswer(sessionId: string, sdp: string): void;
  addIce(sessionId: string, candidate: string, sdpMid?: string | null): void;
  requestKeyframe(sessionId: string): void;
  updateOptions(sessionId: string, maxWidth: number, maxHeight: number, fps: number): void;
  onSourceChanged(sessionId: string, source: RemoteScreenSource): void;
  downgrade(sessionId: string, reason?: string): void;
  stop(): void;
  dispose(): void;
}

export function createNativeScreenSessionManager(
  sink: NativeScreenSessionSink,
  deps?: {
    createStream?: typeof createNativeScreenStream;
    createTransport?: typeof createNativeMediaTransport;
  }
): NativeScreenSessionManager {
  const makeStream = deps?.createStream ?? createNativeScreenStream;
  const makeTransport = deps?.createTransport ?? createNativeMediaTransport;

  let stream: NativeScreenStreamProcess | null = null;
  let transport: NativeMediaTransport | null = null;
  let activeSessionId: string | null = null;
  let activeDisplayId = 0;
  let activeWidth = 1920;
  let activeHeight = 1080;
  let activeFps = 30;
  let activeCodec: RemoteScreenNativeCodec = 'hevc';
  let activeHybridTiles = true;

  const ensureStream = (): NativeScreenStreamProcess => {
    if (stream) return stream;
    stream = makeStream({
      onPacket(packet, raw) {
        if (!transport?.open) return;
        transport.sendPacket(packet, raw);
      },
      onError(message) {
        if (activeSessionId) {
          console.warn(`[remote-screen] native stream error: ${message}`);
        }
      },
      onExit() {
        const sid = activeSessionId;
        if (sid) {
          closeCurrent();
          sink.onDowngrade(sid, 'native-exited');
        }
      },
    });
    return stream;
  };

  const currentStreamConfig = () => ({
    displayId: activeDisplayId,
    width: activeWidth,
    height: activeHeight,
    fps: activeFps,
    bitrateKbps: computeNativeBitrateKbps(activeWidth, activeHeight, activeFps),
    codec: activeCodec,
    hybridTiles: activeHybridTiles,
  });

  const closeCurrent = () => {
    activeSessionId = null;
    try {
      transport?.close();
    } catch {}
    transport = null;
    try {
      stream?.stop();
    } catch {}
  };

  return {
    get activeSessionId() {
      return activeSessionId;
    },
    async requestOffer(req) {
      closeCurrent();
      if (req.source.kind !== 'display') {
        sink.onDowngrade(req.sessionId, 'native-window-unsupported');
        return;
      }
      const proc = ensureStream();
      if (!proc.available) {
        sink.onDowngrade(req.sessionId, 'native-binary-unavailable');
        return;
      }

      activeSessionId = req.sessionId;
      activeDisplayId = parseDisplayId(req.source);
      activeWidth = req.maxWidth;
      activeHeight = req.maxHeight;
      activeFps = req.fps;
      activeCodec = pickNativeCodec(req.codecs, req.yuv444);
      activeHybridTiles = req.hybridTiles !== false;

      const sid = req.sessionId;
      const nextTransport = makeTransport({
        onOffer(sdp, codecs) {
          if (activeSessionId === sid) sink.onOffer(sid, sdp, codecs);
        },
        onIce(candidate, sdpMid) {
          if (activeSessionId === sid) sink.onIce(sid, candidate, sdpMid);
        },
        onOpen() {
          if (activeSessionId !== sid) return;
          const started = proc.start(currentStreamConfig());
          if (!started) {
            closeCurrent();
            sink.onDowngrade(sid, 'native-start-failed');
            return;
          }
          sink.onActive(sid);
        },
        onControl(msg) {
          if (activeSessionId !== sid) return;
          sink.onActivity(sid);
          if (msg.kind === 'keyframe') {
            proc.requestKeyframe();
          } else if (msg.kind === 'prefer-codec' && msg.codec !== activeCodec) {
            activeCodec = msg.codec;
            proc.update(currentStreamConfig());
            proc.requestKeyframe();
          }
        },
        onClosed(reason) {
          if (activeSessionId !== sid) return;
          closeCurrent();
          sink.onDowngrade(sid, reason);
        },
      });
      transport = nextTransport;
      const ok = await nextTransport.startOffer(req.codecs, req.iceServers);
      if (!ok && activeSessionId === sid) {
        closeCurrent();
        sink.onDowngrade(sid, 'native-transport-unavailable');
      }
    },
    setAnswer(sessionId, sdp) {
      if (activeSessionId !== sessionId || !transport) return;
      transport.setAnswer(sdp);
    },
    addIce(sessionId, candidate, sdpMid) {
      if (activeSessionId !== sessionId || !transport) return;
      transport.addIce(candidate, sdpMid);
    },
    requestKeyframe(sessionId) {
      if (activeSessionId !== sessionId || !stream) return;
      stream.requestKeyframe();
    },
    updateOptions(sessionId, maxWidth, maxHeight, fps) {
      if (activeSessionId !== sessionId) return;
      activeWidth = maxWidth;
      activeHeight = maxHeight;
      activeFps = fps;
      if (transport?.open) {
        stream?.update(currentStreamConfig());
      }
    },
    onSourceChanged(sessionId, source) {
      if (activeSessionId !== sessionId) return;
      if (source.kind !== 'display') {
        closeCurrent();
        sink.onDowngrade(sessionId, 'native-window-unsupported');
        return;
      }
      activeDisplayId = parseDisplayId(source);
      if (transport?.open) {
        stream?.update(currentStreamConfig());
        stream?.requestKeyframe();
      }
    },
    downgrade(sessionId, reason = 'client-downgrade') {
      if (activeSessionId !== sessionId) return;
      closeCurrent();
      sink.onDowngrade(sessionId, reason);
    },
    stop() {
      closeCurrent();
    },
    dispose() {
      closeCurrent();
      stream?.dispose();
      stream = null;
    },
  };
}
