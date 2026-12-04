import type { DirectCandidate, IceServerEntry } from '../protocol';
import type { DirectChannelKind, DirectPeer, DirectPeerFactory } from './peer';

/** 浏览器 / Electron renderer 侧的 DirectPeer：包一层 RTCPeerConnection，只做 DataChannel */

/**
 * libwebrtc 在没有可写候选对时按优先级每 ~60ms 才检查一对新候选；桌面多网卡时唯一通的那对
 * 可能排到第 k 个。把上次选中的远端地址提到最高优先级让它先查；记忆过期至多白查一对。
 * 桌面每代新建 PeerConnection 端口必变，只按地址认；不认类型：选中的可能是 prflx（桌面的检查先到），
 * 信令里不会有 typ prflx，但同地址的 host/srflx 会来
 */
const TOP_PRIORITY = 2147483647;
const CANDIDATE_RE = /^(candidate:\S+ \d+ \S+ )\d+( (\S+) \d+ typ )/;

type Stat = Record<string, unknown>;
const addressOf = (s: Stat): string => String(s.address ?? s.ip ?? '').toLowerCase();
const familyOf = (s: Stat): string => (addressOf(s).includes(':') ? 'v6' : 'v4');

export function createBrowserDirectPeerFactory(): DirectPeerFactory | null {
  if (typeof RTCPeerConnection === 'undefined') return null;
  const memory: { last: string | null } = { last: null };
  return (iceServers) => createBrowserPeer(iceServers, memory);
}

function createBrowserPeer(
  iceServers: IceServerEntry[],
  memory: { last: string | null }
): DirectPeer {
  const pc = new RTCPeerConnection({ iceServers, iceTransportPolicy: 'all' });
  let dc: RTCDataChannel | null = null;
  let bulkDc: RTCDataChannel | null = null;
  let closed = false;
  let closeEmitted = false;
  let remoteSet = false;
  let boosted: string | null = null;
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
    if (!m || !last || m[3].toLowerCase() !== last) return c;
    boosted = last;
    return { ...c, candidate: c.candidate.replace(CANDIDATE_RE, `$1${TOP_PRIORITY}$2`) };
  };

  const readPath = async (): Promise<string | null> => {
    try {
      const stats = await pc.getStats();
      const all: Stat[] = [];
      stats.forEach((s: Stat) => {
        all.push(s);
      });
      const pairId = all.find(
        (s) => s.type === 'transport' && s.selectedCandidatePairId
      )?.selectedCandidatePairId;
      // WebKit 等未必给 selectedCandidatePairId：退到已提名且成功、或标了 selected 的候选对
      const pair: Stat | undefined = pairId
        ? stats.get(String(pairId))
        : all.find(
            (s) =>
              s.type === 'candidate-pair' &&
              ((s.nominated === true && s.state === 'succeeded') || s.selected === true)
          );
      const local: Stat = stats.get(String(pair?.localCandidateId)) ?? {};
      const remote: Stat = stats.get(String(pair?.remoteCandidateId)) ?? {};
      const address = addressOf(remote);
      if (!address) return null;
      memory.last = address;
      const hit = boosted === null ? 'none' : boosted === address ? 'hit' : 'miss';
      return `local=${String(local.candidateType)}/${familyOf(local)} remote=${String(remote.candidateType)}/${familyOf(remote)} boost=${hit}`;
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
