import type { DirectCandidate, IceServerEntry } from '../protocol';
import type { DirectChannelKind, DirectPeer, DirectPeerFactory } from './peer';

/** 浏览器 / Electron renderer 侧的 DirectPeer：包一层 RTCPeerConnection，只做 DataChannel */

/** 上一代直连选中的远端候选。桌面每代新建 PeerConnection 端口必变，只按地址+类型认 */
interface RemotePath {
  address: string;
  type: string;
}

/**
 * libwebrtc 在没有可写候选对时按优先级每 ~60ms 才检查一对新候选；桌面多网卡时唯一通的那对
 * 可能排到第 k 个。把上次选中的远端候选提到最高优先级让它先查；记忆过期至多白查一对
 */
const TOP_PRIORITY = 2147483647;
const CANDIDATE_RE = /^(candidate:\S+ \d+ \S+ )\d+( (\S+) \d+ typ (\S+))/;

export function createBrowserDirectPeerFactory(): DirectPeerFactory | null {
  if (typeof RTCPeerConnection === 'undefined') return null;
  const memory: { last: RemotePath | null } = { last: null };
  return (iceServers) => createBrowserPeer(iceServers, memory);
}

function createBrowserPeer(
  iceServers: IceServerEntry[],
  memory: { last: RemotePath | null }
): DirectPeer {
  const pc = new RTCPeerConnection({ iceServers, iceTransportPolicy: 'all' });
  let dc: RTCDataChannel | null = null;
  let bulkDc: RTCDataChannel | null = null;
  let closed = false;
  let closeEmitted = false;
  let remoteSet = false;
  let boosted: RemotePath | null = null;
  let path: Promise<string | null> = Promise.resolve(null);
  const queuedCandidates: DirectCandidate[] = [];
  const iceCbs: ((c: DirectCandidate) => void)[] = [];
  const openCbs: (() => void)[] = [];
  const messageCbs: ((b: Uint8Array, channel?: DirectChannelKind) => void)[] = [];
  const closeCbs: (() => void)[] = [];

  const emitClose = (): void => {
    if (closed || closeEmitted) return;
    closeEmitted = true;
    for (const cb of closeCbs) cb();
  };

  const boost = (c: DirectCandidate): DirectCandidate => {
    const m = CANDIDATE_RE.exec(c.candidate);
    const last = memory.last;
    if (!m || !last || m[3].toLowerCase() !== last.address || m[4] !== last.type) return c;
    boosted = last;
    return { ...c, candidate: c.candidate.replace(CANDIDATE_RE, `$1${TOP_PRIORITY}$2`) };
  };

  const readPath = async (): Promise<string | null> => {
    try {
      const stats = await pc.getStats();
      let local: Record<string, unknown> = {};
      let remote: Record<string, unknown> = {};
      stats.forEach((s: Record<string, unknown>) => {
        if (s.type !== 'transport' || !s.selectedCandidatePairId) return;
        const pair = stats.get(String(s.selectedCandidatePairId)) as
          | Record<string, unknown>
          | undefined;
        local = stats.get(String(pair?.localCandidateId)) ?? local;
        remote = stats.get(String(pair?.remoteCandidateId)) ?? remote;
      });
      const address = String(remote.address ?? '').toLowerCase();
      const type = String(remote.candidateType ?? '');
      if (!address || !type) return null;
      memory.last = { address, type };
      const hit = boosted?.address === address && boosted.type === type;
      const family = (s: Record<string, unknown>) =>
        String(s.address).includes(':') ? 'v6' : 'v4';
      return `local=${String(local.candidateType)}/${family(local)} remote=${type}/${family(remote)} boost=${boosted ? (hit ? 'hit' : 'miss') : 'none'}`;
    } catch {
      return null;
    }
  };

  const attach = (channel: RTCDataChannel, kind: DirectChannelKind): void => {
    if (kind === 'bulk') bulkDc = channel;
    else dc = channel;
    channel.binaryType = 'arraybuffer';
    channel.onopen = () => {
      if (closed || kind !== 'ctrl') return;
      path = readPath();
      for (const cb of openCbs) cb();
    };
    channel.onmessage = (event) => {
      if (closed) return;
      const data = event.data as ArrayBuffer | string;
      const bytes =
        typeof data === 'string' ? new TextEncoder().encode(data) : new Uint8Array(data);
      for (const cb of messageCbs) cb(bytes, kind);
    };
    if (kind === 'ctrl') {
      channel.onclose = emitClose;
      channel.onerror = emitClose;
    } else {
      channel.onclose = () => {
        if (bulkDc === channel) bulkDc = null;
      };
      channel.onerror = () => {
        if (bulkDc === channel) bulkDc = null;
      };
    }
  };

  pc.onicecandidate = (event) => {
    if (closed || !event.candidate?.candidate) return;
    for (const cb of iceCbs) {
      cb({ candidate: event.candidate.candidate, sdpMid: event.candidate.sdpMid });
    }
  };
  pc.onconnectionstatechange = () => {
    const s = pc.connectionState;
    if (s === 'disconnected' || s === 'failed' || s === 'closed') emitClose();
  };
  pc.ondatachannel = (event) => {
    if (!closed) attach(event.channel, event.channel.label === 'pair-bulk' ? 'bulk' : 'ctrl');
  };

  const flushCandidates = async (): Promise<void> => {
    remoteSet = true;
    for (const c of queuedCandidates.splice(0)) {
      try {
        await pc.addIceCandidate(c);
      } catch {}
    }
  };

  return {
    async createOffer() {
      attach(pc.createDataChannel('pair', { ordered: true }), 'ctrl');
      attach(pc.createDataChannel('pair-bulk', { ordered: true }), 'bulk');
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      return offer.sdp ?? '';
    },
    async acceptOffer(sdp) {
      await pc.setRemoteDescription({ type: 'offer', sdp });
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      await flushCandidates();
      return answer.sdp ?? '';
    },
    async acceptAnswer(sdp) {
      await pc.setRemoteDescription({ type: 'answer', sdp });
      await flushCandidates();
    },
    async addIceCandidate(c) {
      const candidate = boost(c);
      // 候选可能先于 answer 到达：远端描述未设前先排队
      if (!remoteSet) {
        queuedCandidates.push(candidate);
        return;
      }
      await pc.addIceCandidate(candidate);
    },
    describePath: () => path,
    onIceCandidate(cb) {
      iceCbs.push(cb);
      return () => void iceCbs.splice(iceCbs.indexOf(cb), 1);
    },
    onOpen(cb) {
      openCbs.push(cb);
      return () => void openCbs.splice(openCbs.indexOf(cb), 1);
    },
    onMessage(cb) {
      messageCbs.push(cb);
      return () => void messageCbs.splice(messageCbs.indexOf(cb), 1);
    },
    onClose(cb) {
      closeCbs.push(cb);
      return () => void closeCbs.splice(closeCbs.indexOf(cb), 1);
    },
    send(bytes) {
      if (closed || dc?.readyState !== 'open') return false;
      if (dc.bufferedAmount > 1_048_576) return false;
      try {
        dc.send(bytes.slice().buffer as ArrayBuffer);
        return true;
      } catch {
        return false;
      }
    },
    sendBulk(bytes) {
      if (closed || bulkDc?.readyState !== 'open') return false;
      if (bulkDc.bufferedAmount > 1_048_576) return false;
      try {
        bulkDc.send(bytes.slice().buffer as ArrayBuffer);
        return true;
      } catch {
        return false;
      }
    },
    buffered: () => (dc && !closed ? dc.bufferedAmount : 0),
    bufferedBulk: () => (bulkDc && !closed ? bulkDc.bufferedAmount : 0),
    isBulkOpen: () => !closed && bulkDc?.readyState === 'open',
    close() {
      if (closed) return;
      closed = true;
      try {
        bulkDc?.close();
      } catch {}
      try {
        dc?.close();
      } catch {}
      try {
        pc.close();
      } catch {}
    },
  };
}
