import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createBrowserDirectPeerFactory } from './browserPeer';
import type { DirectPeerFactory } from './peer';

interface FakeStatsCandidate {
  address: string;
  candidateType: string;
}

class FakeChannel {
  readyState = 'connecting';
  binaryType = 'blob';
  bufferedAmount = 0;
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: ArrayBuffer }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(readonly label: string) {}
  send(): void {}
  close(): void {}
}

/** 只模拟本测试关心的面：收到的远端候选、ctrl 通道 open、getStats 选中对 */
class FakePc {
  static instances: FakePc[] = [];
  added: string[] = [];
  channels: FakeChannel[] = [];
  selected: { local: FakeStatsCandidate; remote: FakeStatsCandidate } | null = null;
  onicecandidate = null;
  onconnectionstatechange = null;
  ondatachannel = null;
  connectionState = 'new';
  constructor() {
    FakePc.instances.push(this);
  }
  createDataChannel(label: string): FakeChannel {
    const ch = new FakeChannel(label);
    this.channels.push(ch);
    return ch;
  }
  async createOffer() {
    return { type: 'offer', sdp: 'offer-sdp' };
  }
  async setLocalDescription(): Promise<void> {}
  async setRemoteDescription(): Promise<void> {}
  async addIceCandidate(c: { candidate: string }): Promise<void> {
    this.added.push(c.candidate);
  }
  async getStats(): Promise<Map<string, Record<string, unknown>>> {
    const stats = new Map<string, Record<string, unknown>>();
    if (!this.selected) return stats;
    stats.set('T1', { id: 'T1', type: 'transport', selectedCandidatePairId: 'CP1' });
    stats.set('CP1', {
      id: 'CP1',
      type: 'candidate-pair',
      localCandidateId: 'L1',
      remoteCandidateId: 'R1',
    });
    stats.set('L1', { id: 'L1', type: 'local-candidate', ...this.selected.local });
    stats.set('R1', { id: 'R1', type: 'remote-candidate', ...this.selected.remote });
    return stats;
  }
  close(): void {}
  openCtrl(): void {
    const ctrl = this.channels.find((c) => c.label === 'pair')!;
    ctrl.readyState = 'open';
    ctrl.onopen?.();
  }
}

const cand = (address: string, port: number, type: string, priority = 2122260223) =>
  `candidate:1 1 udp ${priority} ${address} ${port} typ ${type} generation 0`;

const LOCAL = { address: '10.1.2.3', candidateType: 'host' };
const X = { address: '192.168.1.20', candidateType: 'host' };
const Y = { address: '192.168.50.7', candidateType: 'host' };

/** 走 guest 路径建一代：offer → answer → 喂入候选 */
async function startPeer(factory: DirectPeerFactory, candidates: string[]) {
  const peer = factory([])!;
  await peer.createOffer();
  await peer.acceptAnswer('answer-sdp');
  for (const c of candidates) await peer.addIceCandidate({ candidate: c, sdpMid: '0' });
  return { peer, pc: FakePc.instances.at(-1)! };
}

describe('browserPeer 记住上次直连路径并优先检查', () => {
  beforeEach(() => {
    FakePc.instances = [];
    vi.stubGlobal('RTCPeerConnection', FakePc);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('上一代选中的远端地址+类型，在下一代候选里提到最高优先级，其余候选原样', async () => {
    const factory = createBrowserDirectPeerFactory()!;
    const first = await startPeer(factory, [cand(X.address, 50001, 'host')]);
    expect(first.pc.added).toEqual([cand(X.address, 50001, 'host')]);
    first.pc.selected = { local: LOCAL, remote: X };
    first.pc.openCtrl();
    await expect(first.peer.describePath?.()).resolves.toBe(
      'local=host/v4 remote=host/v4 boost=none'
    );
    first.peer.close();

    const second = await startPeer(factory, [
      cand(Y.address, 50100, 'host'),
      cand(X.address, 50200, 'host'),
      cand(X.address, 50300, 'srflx', 1686052607),
    ]);
    expect(second.pc.added).toEqual([
      cand(Y.address, 50100, 'host'),
      cand(X.address, 50200, 'host', 2147483647),
      cand(X.address, 50300, 'srflx', 1686052607),
    ]);
    second.pc.selected = { local: LOCAL, remote: X };
    second.pc.openCtrl();
    await expect(second.peer.describePath?.()).resolves.toBe(
      'local=host/v4 remote=host/v4 boost=hit'
    );
  });

  it('answer 前到达而排队的候选同样提权', async () => {
    const factory = createBrowserDirectPeerFactory()!;
    const first = await startPeer(factory, []);
    first.pc.selected = { local: LOCAL, remote: X };
    first.pc.openCtrl();
    await first.peer.describePath?.();

    const peer = factory([])!;
    await peer.createOffer();
    await peer.addIceCandidate({ candidate: cand(X.address, 50400, 'host'), sdpMid: '0' });
    await peer.acceptAnswer('answer-sdp');
    expect(FakePc.instances[1].added).toEqual([cand(X.address, 50400, 'host', 2147483647)]);
  });

  it('记忆过期（网络换了）：提权的候选没被选中，下一代改记新路径，不丢任何候选', async () => {
    const factory = createBrowserDirectPeerFactory()!;
    const first = await startPeer(factory, []);
    first.pc.selected = { local: LOCAL, remote: X };
    first.pc.openCtrl();
    await first.peer.describePath?.();

    const second = await startPeer(factory, [
      cand(X.address, 50500, 'host'),
      cand(Y.address, 50600, 'host'),
    ]);
    expect(second.pc.added).toEqual([
      cand(X.address, 50500, 'host', 2147483647),
      cand(Y.address, 50600, 'host'),
    ]);
    second.pc.selected = { local: LOCAL, remote: Y };
    second.pc.openCtrl();
    await expect(second.peer.describePath?.()).resolves.toBe(
      'local=host/v4 remote=host/v4 boost=miss'
    );

    const third = await startPeer(factory, [
      cand(X.address, 50700, 'host'),
      cand(Y.address, 50800, 'host'),
    ]);
    expect(third.pc.added).toEqual([
      cand(X.address, 50700, 'host'),
      cand(Y.address, 50800, 'host', 2147483647),
    ]);
  });

  it('首代无记忆：候选原样；未 open 时没有路径摘要', async () => {
    const factory = createBrowserDirectPeerFactory()!;
    const first = await startPeer(factory, [cand('2409:8a00:1:2::10', 51234, 'host')]);
    expect(first.pc.added).toEqual([cand('2409:8a00:1:2::10', 51234, 'host')]);
    await expect(first.peer.describePath?.()).resolves.toBeNull();
  });
});
