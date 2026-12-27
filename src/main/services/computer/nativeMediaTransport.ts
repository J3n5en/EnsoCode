import { isAllowedCandidate, normalizeCandidate } from '@enso/pair';
import type { RemoteScreenIceServer, RemoteScreenNativeCodec } from '@shared/computer/remoteScreen';
import {
  chunkMediaMessage,
  decodeNativeCtrlMessage,
  type NativeViewerCtrlMessage,
  ScreenWireCodec,
  ScreenWireFlags,
  type ScreenWirePacket,
} from '@shared/computer/screenWire';
import { SCREEN_STUN_SERVERS } from '@shared/pair/stunServers';

type NdcModule = typeof import('node-datachannel');
type NdcPeer = import('node-datachannel').PeerConnection;
type NdcChannel = import('node-datachannel').DataChannel;

/**
 * DataChannel 积压超过此字节数时丢弃非关键视频帧，保低延迟不积队列。
 * 2.5K/4K 单张关键帧实测可达 550 KB~1 MB：上限必须大于单张关键帧，
 * 否则每次关键帧一发出去就会立刻把下一张 P 帧顶超限，诱发死循环关键帧风暴。
 */
const MAX_BUFFERED_NON_KEYFRAME_BYTES = 2 * 1024 * 1024;
/** 关键帧允许的缓冲上限 */
const MAX_BUFFERED_KEYFRAME_BYTES = 4 * 1024 * 1024;
/** 等待关键帧期间重申关键帧请求的节流间隔，防单次关键帧被回压丢弃后永久停帧 */
const KEYFRAME_RETRY_MS = 400;

let ndcPromise: Promise<NdcModule | null> | null = null;
async function loadNdc(): Promise<NdcModule | null> {
  ndcPromise ??= import('node-datachannel').catch(() => null);
  return ndcPromise;
}

function toIceServerStrings(servers?: RemoteScreenIceServer[]): string[] {
  const list = servers && servers.length > 0 ? servers : SCREEN_STUN_SERVERS;
  const out: string[] = [];
  for (const entry of list) {
    const urls = Array.isArray(entry.urls) ? entry.urls : [entry.urls];
    for (const url of urls) {
      if (url.startsWith('stun:') || url.startsWith('turn:')) out.push(url);
    }
  }
  return out.length > 0 ? out : ['stun:stun.cloudflare.com:3478'];
}

export interface NativeMediaSessionCallbacks {
  onOffer(sdp: string, codecs: RemoteScreenNativeCodec[]): void;
  onIce(candidate: string, sdpMid: string | null): void;
  onOpen(): void;
  onControl(msg: NativeViewerCtrlMessage): void;
  onClosed(reason: string): void;
}

export interface NativeMediaTransport {
  readonly open: boolean;
  /** 当前 ICE 选中候选人对的链路类型；对尚未连上或读不到时为 null */
  selectedRoute(): NativeLinkRoute | null;
  startOffer(
    codecs: RemoteScreenNativeCodec[],
    iceServers?: RemoteScreenIceServer[]
  ): Promise<boolean>;
  setAnswer(sdp: string): void;
  addIce(candidate: string, sdpMid?: string | null): void;
  sendPacket(packet: ScreenWirePacket, raw: Uint8Array): boolean;
  close(): void;
}

export type NativeLinkRoute = 'direct' | 'relay';

/** 任一端绑定的是 TURN relay 候选人，这条 DataChannel 就走中继 */
export function candidatePairRoute(
  pair: { local: { type: string }; remote: { type: string } } | null | undefined
): NativeLinkRoute | null {
  if (!pair) return null;
  return pair.local.type === 'relay' || pair.remote.type === 'relay' ? 'relay' : 'direct';
}

/**
 * 宿主主进程侧原生视频 P2P DataChannel 传输：
 * 复用已打包验证的 node-datachannel，直接把原生 Rust 硬编产出的 ENSV 二进制帧
 * 以 16 KiB 安全分片推给浏览器 WebCodecs 解码器，不经过任何 Chromium 视频黑盒或 base64 JSON。
 */
export function createNativeMediaTransport(
  callbacks: NativeMediaSessionCallbacks,
  loadModule: () => Promise<NdcModule | null> = loadNdc
): NativeMediaTransport {
  let peer: NdcPeer | null = null;
  let channel: NdcChannel | null = null;
  let isOpen = false;
  let closed = false;
  let msgSeq = 0;
  let waitingForKeyframe = false;
  let lastKeyframeReqAt = 0;

  const requestKeyframeThrottled = () => {
    const now = Date.now();
    if (now - lastKeyframeReqAt < KEYFRAME_RETRY_MS) return;
    lastKeyframeReqAt = now;
    callbacks.onControl({ kind: 'keyframe' });
  };

  const cleanup = (emitReason?: string) => {
    const had = Boolean(peer || channel);
    isOpen = false;
    try {
      channel?.close();
    } catch {}
    try {
      peer?.close();
    } catch {}
    channel = null;
    peer = null;
    if (emitReason && had && !closed) {
      closed = true;
      callbacks.onClosed(emitReason);
    }
  };

  return {
    get open() {
      return isOpen;
    },
    selectedRoute() {
      if (!peer) return null;
      try {
        return candidatePairRoute(peer.getSelectedCandidatePair());
      } catch {
        return null;
      }
    },
    async startOffer(codecs, iceServers) {
      closed = false;
      cleanup();
      const ndc = await loadModule();
      if (!ndc) return false;

      const pc = new ndc.PeerConnection('enso-screen-native', {
        iceServers: toIceServerStrings(iceServers),
      });
      peer = pc;

      let offerSent = false;
      pc.onLocalDescription((sdp, type) => {
        if (peer !== pc || offerSent || type !== 'offer') return;
        offerSent = true;
        callbacks.onOffer(sdp, codecs);
      });

      pc.onLocalCandidate((candidate, mid) => {
        if (peer !== pc || !candidate) return;
        const normalized = normalizeCandidate(candidate);
        if (!isAllowedCandidate(normalized)) return;
        callbacks.onIce(normalized, mid || null);
      });

      pc.onStateChange((state) => {
        if (peer !== pc) return;
        if (state === 'failed' || state === 'disconnected' || state === 'closed') {
          cleanup(`native-ice-${state}`);
        }
      });

      const dc = pc.createDataChannel('screen-media', { unordered: false });
      channel = dc;
      dc.onOpen(() => {
        if (channel !== dc) return;
        isOpen = true;
        waitingForKeyframe = false;
        callbacks.onOpen();
      });
      dc.onMessage((data) => {
        if (channel !== dc) return;
        const bytes =
          typeof data === 'string'
            ? new TextEncoder().encode(data)
            : data instanceof ArrayBuffer
              ? new Uint8Array(data)
              : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
        const msg = decodeNativeCtrlMessage(bytes);
        if (msg) callbacks.onControl(msg);
      });
      dc.onClosed(() => {
        if (channel !== dc) return;
        cleanup('native-dc-closed');
      });
      dc.onError(() => {
        if (channel !== dc) return;
        cleanup('native-dc-error');
      });

      return true;
    },
    setAnswer(sdp) {
      if (!peer) return;
      try {
        peer.setRemoteDescription(sdp, 'answer');
      } catch {
        cleanup('native-answer-failed');
      }
    },
    addIce(candidate, sdpMid) {
      if (!peer || !candidate) return;
      try {
        peer.addRemoteCandidate(candidate, sdpMid ?? '0');
      } catch {}
    },
    sendPacket(packet, raw) {
      if (!isOpen || !channel) return false;
      const isTilePatch = packet.codec === ScreenWireCodec.TilePatchBatch;
      const isKey = (packet.flags & ScreenWireFlags.KEYFRAME) !== 0;
      const buffered = channel.bufferedAmount();

      if (isTilePatch) {
        // 无损脏块不影响视频参考帧链：回压或等关键帧时直接跳过，绝不能误触发 waitingForKeyframe
        if (waitingForKeyframe || buffered + raw.byteLength > MAX_BUFFERED_NON_KEYFRAME_BYTES) {
          return false;
        }
      } else {
        if (waitingForKeyframe && !isKey) {
          requestKeyframeThrottled();
          return false;
        }
        const limit = isKey ? MAX_BUFFERED_KEYFRAME_BYTES : MAX_BUFFERED_NON_KEYFRAME_BYTES;
        if (buffered + raw.byteLength > limit) {
          waitingForKeyframe = true;
          requestKeyframeThrottled();
          return false;
        }
        if (isKey) waitingForKeyframe = false;
      }

      msgSeq = (msgSeq + 1) >>> 0;
      const chunks = chunkMediaMessage(msgSeq, raw);
      try {
        for (const chunk of chunks) {
          if (!channel.sendMessageBinary(Buffer.from(chunk))) {
            if (!isTilePatch) {
              waitingForKeyframe = true;
              requestKeyframeThrottled();
            }
            return false;
          }
        }
        return true;
      } catch {
        if (!isTilePatch) {
          waitingForKeyframe = true;
          requestKeyframeThrottled();
        }
        return false;
      }
    },
    close() {
      closed = true;
      cleanup();
    },
  };
}
