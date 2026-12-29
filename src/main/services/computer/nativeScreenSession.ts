import type {
  RemoteScreenDisplay,
  RemoteScreenIceServer,
  RemoteScreenNativeCodec,
  RemoteScreenRelayLimit,
  RemoteScreenSource,
} from '@shared/computer/remoteScreen';
import {
  createNativeMediaTransport,
  type NativeLinkRoute,
  type NativeMediaTransport,
} from './nativeMediaTransport';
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
  cropRect?: [number, number, number, number] | null;
  maxWidth: number;
  maxHeight: number;
  fps: number;
  codecs: RemoteScreenNativeCodec[];
  yuv444?: boolean;
  hybridTiles?: boolean;
  iceServers?: RemoteScreenIceServer[];
  relayLimit?: RemoteScreenRelayLimit;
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

/**
 * 中继链路上原生硬编没有 BWE 反馈，按 relayLimit 的一半起步：
 * 一上来按 4K 的 25–42.5 Mbps 打满会让 TURN 与 DataChannel 一起积压，
 * 表现就是卡死和花屏（链路积压后只能丢帧，丢弃参考帧就花屏）。
 */
const RELAY_START_FRACTION = 0.5;

export function applyNativeRelayCap(
  kbps: number,
  limit: RemoteScreenRelayLimit | null | undefined,
  route: NativeLinkRoute | null
): number {
  if (route !== 'relay' || !limit || !(limit.kbps > 0)) return kbps;
  return Math.max(1, Math.min(kbps, Math.floor(limit.kbps * RELAY_START_FRACTION)));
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

function parseDisplayBounds(
  source: RemoteScreenSource
): [number, number, number, number] | undefined {
  if (source.kind !== 'display') return undefined;
  const { x, y, width, height } = source;
  if (
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0
  ) {
    return undefined;
  }
  return [Math.round(x), Math.round(y), Math.round(width), Math.round(height)];
}

export interface NativeScreenSessionManager {
  readonly activeSessionId: string | null;
  requestOffer(req: NativeOfferRequest): Promise<void>;
  setAnswer(sessionId: string, sdp: string): void;
  addIce(sessionId: string, candidate: string, sdpMid?: string | null): void;
  requestKeyframe(sessionId: string): void;
  /** 切入 UAC 安全桌面等瞬态场景时仅停推流而不断开 DataChannel/ICE，避免恢复时重握手 */
  pause(sessionId: string): boolean;
  /** 从 pause 状态恢复采集与编码并强制首帧 IDR；通道已断则返回 false 交给上层重建 */
  resume(sessionId: string): boolean;
  updateOptions(
    sessionId: string,
    maxWidth: number,
    maxHeight: number,
    fps: number,
    relayLimit?: RemoteScreenRelayLimit | null
  ): void;
  /** 在当前 Native 整屏流上原地更新裁剪矩形（不重建 DataChannel / 采集流） */
  setCrop(
    sessionId: string,
    display: RemoteScreenDisplay,
    cropRect: [number, number, number, number] | null
  ): boolean;
  /** 清除 Native 裁剪并恢复当前显示器整屏画面 */
  clearCrop(sessionId: string): void;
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
  let activeDisplayBounds: [number, number, number, number] | undefined;
  let activeCropRect: [number, number, number, number] | null = null;
  let activeWidth = 1920;
  let activeHeight = 1080;
  let activeFps = 30;
  let activeCodec: RemoteScreenNativeCodec = 'hevc';
  let activeHybridTiles = true;
  let activeRelayLimit: RemoteScreenRelayLimit | null = null;
  let activeRoute: NativeLinkRoute | null = null;
  let paused = false;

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
    ...(activeDisplayBounds ? { displayBounds: activeDisplayBounds } : {}),
    cropRect: activeCropRect,
    width: activeWidth,
    height: activeHeight,
    fps: activeFps,
    bitrateKbps: applyNativeRelayCap(
      computeNativeBitrateKbps(activeWidth, activeHeight, activeFps),
      activeRelayLimit,
      activeRoute
    ),
    codec: activeCodec,
    hybridTiles: activeHybridTiles,
  });

  /** 链路类型变了要重新下发码率；直连恢复原值，中继压到预算内 */
  const syncRoute = (link: NativeMediaTransport | null, notify: boolean): void => {
    const route = link?.selectedRoute() ?? null;
    if (!route || route === activeRoute) return;
    activeRoute = route;
    if (notify && activeSessionId && !paused) stream?.update(currentStreamConfig());
  };

  const closeCurrent = () => {
    activeSessionId = null;
    activeCropRect = null;
    activeRoute = null;
    paused = false;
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
      activeDisplayBounds = parseDisplayBounds(req.source);
      activeCropRect = req.cropRect ?? null;
      activeWidth = req.maxWidth;
      activeHeight = req.maxHeight;
      activeFps = req.fps;
      activeCodec = pickNativeCodec(req.codecs, req.yuv444);
      activeHybridTiles = req.hybridTiles !== false;
      activeRelayLimit = req.relayLimit ?? null;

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
          // ICE 选中候选人此时通常已就绪，起步码率就按真实链路给，别先打满一轮
          syncRoute(nextTransport, false);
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
          // 观看端每个 ACK 都顺便对一次链路类型：重连后直连/中继互换要能重新生效
          syncRoute(nextTransport, true);
          sink.onActivity(sid);
          if (msg.kind === 'keyframe') {
            if (!paused) proc.requestKeyframe();
          } else if (msg.kind === 'prefer-codec' && msg.codec !== activeCodec) {
            activeCodec = msg.codec;
            if (!paused) {
              proc.update(currentStreamConfig());
              proc.requestKeyframe();
            }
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
      if (activeSessionId !== sessionId || !stream || paused) return;
      stream.requestKeyframe();
    },
    pause(sessionId) {
      if (activeSessionId !== sessionId || !transport?.open) return false;
      if (!paused) {
        paused = true;
        try {
          stream?.stop();
        } catch {}
      }
      return true;
    },
    resume(sessionId) {
      if (activeSessionId !== sessionId || !paused || !transport?.open) return false;
      paused = false;
      const started = stream?.start(currentStreamConfig()) ?? false;
      if (!started) {
        closeCurrent();
        sink.onDowngrade(sessionId, 'native-start-failed');
        return false;
      }
      return true;
    },
    updateOptions(sessionId, maxWidth, maxHeight, fps, relayLimit) {
      if (activeSessionId !== sessionId) return;
      activeWidth = maxWidth;
      activeHeight = maxHeight;
      activeFps = fps;
      if (relayLimit !== undefined) activeRelayLimit = relayLimit;
      if (transport?.open && !paused) {
        stream?.update(currentStreamConfig());
      }
    },
    setCrop(sessionId, display, cropRect) {
      if (activeSessionId !== sessionId) return false;
      activeDisplayId = parseDisplayId(display);
      activeDisplayBounds = parseDisplayBounds(display);
      activeCropRect = cropRect;
      if (transport?.open && !paused) {
        stream?.update(currentStreamConfig());
        stream?.requestKeyframe();
      }
      return true;
    },
    clearCrop(sessionId) {
      if (activeSessionId !== sessionId || activeCropRect === null) return;
      activeCropRect = null;
      if (transport?.open && !paused) {
        stream?.update(currentStreamConfig());
        stream?.requestKeyframe();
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
      activeDisplayBounds = parseDisplayBounds(source);
      activeCropRect = null;
      if (transport?.open && !paused) {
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
