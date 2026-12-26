import type { DirectPeer } from '@enso/pair';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PAIR_STUN_SERVERS } from './pairDirectConfig';

/** 假的 node-datachannel：只记下每次连接用了哪些 STUN，由测试决定它给出什么公网候选 */
const native = vi.hoisted(() => ({
  used: [] as string[][],
  emit: (_candidate: string): void => {},
}));
vi.mock('node-datachannel', () => ({
  PeerConnection: class {
    constructor(_name: string, config: { iceServers: string[] }) {
      native.used.push(config.iceServers);
    }
    onLocalCandidate(cb: (candidate: string, mid: string) => void) {
      native.emit = (candidate) => cb(candidate, '0');
    }
    onStateChange() {}
    onDataChannel() {}
    close() {}
  },
  cleanup: () => {},
}));
vi.mock('@platform', () => ({ app: { on: () => {} } }));
const nics = vi.hoisted(() => ({ address: '192.168.1.10' }));
vi.mock('node:os', () => ({
  default: {
    networkInterfaces: () => ({
      en0: [{ address: nics.address, family: 'IPv4', internal: false }],
    }),
  },
}));

const CLOUDFLARE = 'stun:stun.cloudflare.com:3478';
const V4 = 'a=candidate:2 1 UDP 1686 203.0.113.9 61000 typ srflx raddr 0.0.0.0 rport 0';
const V6 = 'a=candidate:3 1 UDP 1686 2001:db8::9 61000 typ srflx raddr 0.0.0.0 rport 0';
const HOST = 'a=candidate:1 1 UDP 2122 192.168.1.10 51234 typ host';

describe('电脑端隧道的 STUN 选择', () => {
  let connect: () => DirectPeer;

  beforeEach(async () => {
    vi.useFakeTimers();
    vi.resetModules();
    native.used = [];
    nics.address = '192.168.1.10';
    const mod = await import('./pairDirectPeer');
    await mod.preloadDirectPeer();
    connect = () => {
      const peer = mod.mainDirectPeerFactory(PAIR_STUN_SERVERS);
      if (!peer) throw new Error('no peer');
      return peer;
    };
  });
  afterEach(() => vi.useRealTimers());

  /** 走完一次没打通的协商；返回这次用的 STUN */
  function attempt(candidates: string[], ms = 15_000): string {
    const peer = connect();
    native.emit(HOST);
    for (const c of candidates) native.emit(c);
    vi.advanceTimersByTime(ms);
    peer.close();
    const used = native.used.at(-1) ?? [];
    expect(used).toHaveLength(1);
    return used[0];
  }

  it.each([
    ['双栈', [V4, V6]],
    ['只有 IPv4', [V4]],
    ['只有 IPv6', [V6]],
  ])('%s：Cloudflare 给出了公网地址，直连失败多少次都不换', (_name, candidates) => {
    for (let i = 0; i < 5; i++) expect(attempt(candidates)).toBe(CLOUDFLARE);
  });

  it('Cloudflare 没给公网地址：下一次换别家；备用只有 IPv4，两分钟后回到 Cloudflare', () => {
    expect(attempt([])).toBe(CLOUDFLARE);
    const backup = attempt([V4]);
    expect(backup).not.toBe(CLOUDFLARE);
    expect(attempt([V4])).toBe(backup);
    vi.advanceTimersByTime(120_000);
    expect(attempt([V4, V6])).toBe(CLOUDFLARE);
    expect(attempt([V4, V6])).toBe(CLOUDFLARE);
  });

  it('一家都不通：三家轮着试，不会卡在某一家', () => {
    const used = Array.from({ length: 6 }, () => attempt([]));
    expect(new Set(used.slice(0, 3)).size).toBe(3);
    expect(used.slice(3)).toEqual(used.slice(0, 3));
  });

  it('协商很快就被取消，来不及拿到公网地址，不算 STUN 不通', () => {
    expect(attempt([], 300)).toBe(CLOUDFLARE);
    expect(attempt([])).toBe(CLOUDFLARE);
  });

  it('公网地址来得晚：收到后就不再换', () => {
    const peer = connect();
    vi.advanceTimersByTime(8_000);
    native.emit(V4);
    peer.close();
    expect(attempt([V4])).toBe(CLOUDFLARE);
  });

  it('电脑换了网络：立即重新先用 Cloudflare', () => {
    attempt([]);
    expect(attempt([V4])).not.toBe(CLOUDFLARE);
    nics.address = '10.0.0.5';
    expect(attempt([V4])).toBe(CLOUDFLARE);
  });

  it('告诉日志这次用的 STUN；对端给的奇怪地址不会原样写进去', async () => {
    expect(connect().stun).toBe('stun.cloudflare.com');
    const { mainDirectPeerFactory } = await import('./pairDirectPeer');
    for (const url of [
      'stun:203.0.113.7:3478',
      'stun:[2001:db8::1]:3478',
      `stun:a\n${'x'.repeat(99)}.com`,
    ])
      expect(mainDirectPeerFactory([{ urls: [url] }])?.stun).toBe('other');
    expect(mainDirectPeerFactory([])?.stun).toBeUndefined();
  });
});
