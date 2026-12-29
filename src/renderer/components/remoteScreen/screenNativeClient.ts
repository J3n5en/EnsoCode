import type { RemoteScreenIceServer, RemoteScreenNativeCodec } from '@shared/computer/remoteScreen';
import {
  decodeScreenWirePacket,
  decodeTilePatchBatch,
  encodeNativeCtrlMessage,
  MediaChunkReassembler,
  ScreenWireCodec,
} from '@shared/computer/screenWire';
import { CrispScreenRenderer } from './screenCrispCanvas';
import { NativeVideoDecoder } from './screenWebCodecsDecoder';

export interface NativeScreenClientCallbacks {
  onSendAnswer(sessionId: string, sdp: string): Promise<void>;
  onSendIce(
    sessionId: string,
    candidate: string,
    sdpMid: string | null,
    sdpMLineIndex: number | null
  ): void;
  onFrameRendered(info: {
    width: number;
    height: number;
    codec: string;
    decodedFrames: number;
    bytes: number;
  }): void;
  onFallback(reason: string): void;
}

export interface NativeScreenClient {
  acceptOffer(sessionId: string, sdp: string, iceServers: RemoteScreenIceServer[]): Promise<void>;
  addIce(candidate: RTCIceCandidateInit): void;
  requestKeyframe(): void;
  /** iOS/移动端从后台返回前台时校验链路健康度；若通道仍活则重置硬件解码器并立即要 IDR，返回 false 表示需重建连接 */
  resumeFromBackground(): boolean;
  getPeer(): RTCPeerConnection | null;
  getStatsSnapshot(): {
    frames: number;
    bytes: number;
    codec: string | null;
    size: { width: number; height: number } | null;
    totalDecodeSeconds: number | null;
  };
  close(): void;
}

const CONTEXT_RESTORE_WINDOW_MS = 10_000;
const MAX_CONTEXT_RESTORES_IN_WINDOW = 3;

/**
 * 浏览器观看端原生硬解客户端：
 * - 建立专用 `screen-media` WebRTC DataChannel 接收 ENSV 二进制帧
 * - 走 WebCodecs 硬件解码（HEVC / H.264 / Dual YUV 4:4:4）+ WebGL2 CAS / 4:4:4 / 无损脏块渲染
 * - 通过 DataChannel 上行回传 ACK、关键帧请求与 <50ms HEVC→H.264 自动回退指令
 */
export function createNativeScreenClient(
  getCanvas: () => HTMLCanvasElement | null,
  callbacks: NativeScreenClientCallbacks
): NativeScreenClient {
  let pc: RTCPeerConnection | null = null;
  let dc: RTCDataChannel | null = null;
  let renderer: CrispScreenRenderer | null = null;
  let decoder: NativeVideoDecoder | null = null;
  let pendingIce: RTCIceCandidateInit[] = [];
  let reassembler = new MediaChunkReassembler();
  let decodedFrames = 0;
  let rxBytes = 0;
  let totalDecodeMs = 0;
  let decodeSampleCount = 0;
  const decodeSubmittedAt = new Map<number, number>();
  let activeCodec: string | null = null;
  let activeSize: { width: number; height: number } | null = null;
  let lastAckAt = 0;
  let lastSeq = 0;
  let rxWindowBytes = 0;
  let closed = false;
  let contextRestoreTimes: number[] = [];

  const sendCtrl = (
    msg:
      | { kind: 'ack'; seq: number; renderDelayMs: number; rxKbps: number }
      | { kind: 'keyframe' }
      | { kind: 'prefer-codec'; codec: RemoteScreenNativeCodec }
  ) => {
    if (dc?.readyState !== 'open') return;
    try {
      const encoded = encodeNativeCtrlMessage(msg);
      const copy = new Uint8Array(encoded.byteLength);
      copy.set(encoded);
      dc.send(copy);
    } catch {}
  };

  const ensureRenderer = (): CrispScreenRenderer | null => {
    const canvas = getCanvas();
    if (!canvas) return null;
    if (!renderer) {
      renderer = new CrispScreenRenderer(canvas, {
        onContextRestored: () => {
          if (closed) return;
          const now = performance.now();
          contextRestoreTimes = contextRestoreTimes.filter(
            (ts) => now - ts < CONTEXT_RESTORE_WINDOW_MS
          );
          contextRestoreTimes.push(now);
          if (contextRestoreTimes.length > MAX_CONTEXT_RESTORES_IN_WINDOW) {
            closePeerOnly();
            callbacks.onFallback('native-webgl-context-loop');
            return;
          }
          decoder?.resetForResume();
          sendCtrl({ kind: 'keyframe' });
        },
      });
    }
    return renderer;
  };

  const closePeerOnly = () => {
    pendingIce = [];
    reassembler.reset();
    if (dc) {
      dc.onmessage = null;
      dc.onclose = null;
      dc.onerror = null;
      try {
        dc.close();
      } catch {}
      dc = null;
    }
    if (pc) {
      pc.ondatachannel = null;
      pc.onicecandidate = null;
      pc.oniceconnectionstatechange = null;
      pc.onconnectionstatechange = null;
      try {
        pc.close();
      } catch {}
      pc = null;
    }
    decoder?.reset();
  };

  const recordDecodeLatency = (timestampUs: number | null, renderMs: number) => {
    let latency = renderMs;
    if (timestampUs !== null) {
      const submitted = decodeSubmittedAt.get(timestampUs);
      if (submitted !== undefined) {
        decodeSubmittedAt.delete(timestampUs);
        latency = Math.max(0, performance.now() - submitted);
      }
      if (decodeSubmittedAt.size > 32) {
        const oldest = decodeSubmittedAt.keys().next().value;
        if (oldest !== undefined) decodeSubmittedAt.delete(oldest);
      }
    }
    totalDecodeMs += latency;
    decodeSampleCount += 1;
  };

  const ensureDecoder = (): NativeVideoDecoder => {
    if (decoder) return decoder;
    decoder = new NativeVideoDecoder({
      onFrame(frame, codecLabel) {
        const target = ensureRenderer();
        if (!target) return;
        const t0 = performance.now();
        const width = frame.displayWidth || frame.codedWidth;
        const height = frame.displayHeight || frame.codedHeight;
        if (!target.drawVideoFrame(frame)) return;
        const renderDelayMs = Math.max(0, Math.round(performance.now() - t0));
        recordDecodeLatency(frame.timestamp, renderDelayMs);
        decodedFrames += 1;
        activeCodec = codecLabel;
        activeSize = { width, height };
        callbacks.onFrameRendered({
          width,
          height,
          codec: codecLabel,
          decodedFrames,
          bytes: rxBytes,
        });
        const now = performance.now();
        if (now - lastAckAt >= 200) {
          const dt = Math.max(1, now - lastAckAt);
          const rxKbps = Math.round((rxWindowBytes * 8) / dt);
          rxWindowBytes = 0;
          lastAckAt = now;
          sendCtrl({ kind: 'ack', seq: lastSeq, renderDelayMs, rxKbps });
        }
      },
      onDualYuv444(width, height, main, aux) {
        const target = ensureRenderer();
        if (!target) return;
        const t0 = performance.now();
        if (!target.drawDualYuv444(width, height, main, aux)) return;
        const renderDelayMs = Math.max(0, Math.round(performance.now() - t0));
        recordDecodeLatency(null, renderDelayMs);
        decodedFrames += 1;
        activeCodec = aux ? 'H264 4:4:4' : 'H264';
        activeSize = { width, height };
        callbacks.onFrameRendered({
          width,
          height,
          codec: activeCodec,
          decodedFrames,
          bytes: rxBytes,
        });
        const now = performance.now();
        if (now - lastAckAt >= 200) {
          const dt = Math.max(1, now - lastAckAt);
          const rxKbps = Math.round((rxWindowBytes * 8) / dt);
          rxWindowBytes = 0;
          lastAckAt = now;
          sendCtrl({ kind: 'ack', seq: lastSeq, renderDelayMs, rxKbps });
        }
      },
      onRequestKeyframe() {
        sendCtrl({ kind: 'keyframe' });
      },
      onCodecFallback(_failed, next) {
        sendCtrl({ kind: 'prefer-codec', codec: next });
      },
    });
    return decoder;
  };

  return {
    async acceptOffer(sessionId, sdp, iceServers) {
      closed = false;
      closePeerOnly();
      reassembler = new MediaChunkReassembler();
      decodedFrames = 0;
      rxBytes = 0;
      totalDecodeMs = 0;
      decodeSampleCount = 0;
      decodeSubmittedAt.clear();
      rxWindowBytes = 0;
      lastAckAt = performance.now();
      contextRestoreTimes = [];

      const peer = new RTCPeerConnection({ iceServers });
      pc = peer;

      const fail = (reason: string) => {
        if (pc !== peer || closed) return;
        closePeerOnly();
        callbacks.onFallback(reason);
      };

      peer.onicecandidate = (ev) => {
        if (pc !== peer || !ev.candidate) return;
        callbacks.onSendIce(
          sessionId,
          ev.candidate.candidate,
          ev.candidate.sdpMid ?? null,
          ev.candidate.sdpMLineIndex ?? null
        );
      };

      const checkState = () => {
        if (pc !== peer) return;
        const ice = peer.iceConnectionState;
        const conn = peer.connectionState;
        if (
          ice === 'failed' ||
          conn === 'failed' ||
          ice === 'closed' ||
          conn === 'closed' ||
          ice === 'disconnected' ||
          conn === 'disconnected'
        ) {
          fail(`native-ice-${ice}`);
        }
      };
      peer.oniceconnectionstatechange = checkState;
      peer.onconnectionstatechange = checkState;

      peer.ondatachannel = (ev) => {
        if (pc !== peer || ev.channel.label !== 'screen-media') return;
        const channel = ev.channel;
        dc = channel;
        channel.binaryType = 'arraybuffer';
        channel.onmessage = (msgEv) => {
          if (dc !== channel || closed) return;
          const rawData = msgEv.data;
          const bytes =
            rawData instanceof ArrayBuffer
              ? new Uint8Array(rawData)
              : rawData instanceof Uint8Array
                ? rawData
                : null;
          if (!bytes) return;
          rxBytes += bytes.byteLength;
          rxWindowBytes += bytes.byteLength;
          const full = reassembler.push(bytes);
          if (!full) return;
          const packet = decodeScreenWirePacket(full);
          if (!packet) return;
          lastSeq = packet.seq;
          if (packet.codec === ScreenWireCodec.TilePatchBatch) {
            const batch = decodeTilePatchBatch(packet.payload);
            const target = ensureRenderer();
            if (batch && target) {
              void target.applyTilePatchBatch(batch, packet.width, packet.height);
            }
            return;
          }
          decodeSubmittedAt.set(packet.timestampMs * 1000, performance.now());
          ensureDecoder().decodePacket(packet);
        };
        channel.onclose = () => fail('native-dc-closed');
        channel.onerror = () => fail('native-dc-error');
      };

      try {
        await peer.setRemoteDescription({ type: 'offer', sdp });
        if (pc !== peer) return;
        for (const c of pendingIce.splice(0)) {
          await peer.addIceCandidate(c).catch(() => undefined);
        }
        const answer = await peer.createAnswer();
        await peer.setLocalDescription(answer);
        if (pc !== peer || !answer.sdp) return;
        await callbacks.onSendAnswer(sessionId, answer.sdp);
      } catch {
        fail('native-answer-failed');
      }
    },
    addIce(candidate) {
      if (pc?.remoteDescription) {
        void pc.addIceCandidate(candidate).catch(() => undefined);
      } else {
        pendingIce.push(candidate);
      }
    },
    requestKeyframe() {
      sendCtrl({ kind: 'keyframe' });
    },
    resumeFromBackground() {
      if (closed || !pc || !dc) return false;
      if (renderer?.isContextLost()) return false;
      const ice = pc.iceConnectionState;
      const conn = pc.connectionState;
      const peerHealthy =
        (ice === 'connected' || ice === 'completed') &&
        conn !== 'failed' &&
        conn !== 'closed' &&
        conn !== 'disconnected';
      if (!peerHealthy || dc.readyState !== 'open') return false;
      reassembler = new MediaChunkReassembler();
      decodeSubmittedAt.clear();
      decoder?.resetForResume();
      sendCtrl({ kind: 'keyframe' });
      return true;
    },
    getPeer() {
      return pc;
    },
    getStatsSnapshot() {
      return {
        frames: decodedFrames,
        bytes: rxBytes,
        codec: activeCodec,
        size: activeSize,
        totalDecodeSeconds: decodeSampleCount > 0 ? totalDecodeMs / 1000 : null,
      };
    },
    close() {
      closed = true;
      closePeerOnly();
      contextRestoreTimes = [];
      decoder?.dispose();
      decoder = null;
      renderer?.dispose();
      renderer = null;
    },
  };
}
