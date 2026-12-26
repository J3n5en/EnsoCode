import { REMOTE_SCREEN_LIMITS } from '@shared/computer/remoteScreen';
import { describe, expect, it } from 'vitest';
import { SCREEN_STUN_SERVERS, STUN_SERVERS } from './stunServers';

describe('SCREEN_STUN_SERVERS', () => {
  const urls = SCREEN_STUN_SERVERS.flatMap((server) => server.urls);

  it('沿用隧道的全部 STUN，每个来自不同服务商，不含 TURN', () => {
    expect(SCREEN_STUN_SERVERS).toEqual(expect.arrayContaining(STUN_SERVERS));
    const providers = urls.map((url) => url.split(':')[1]?.split('.').slice(-2).join('.'));
    expect(new Set(providers).size).toBe(urls.length);
    expect(urls.every((url) => url.startsWith('stun:'))).toBe(true);
  });

  it('有 IPv6 的不止一家，数量不超过控屏协议上限', () => {
    const withIpv6 = ['stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302'];
    expect(urls).toEqual(expect.arrayContaining(withIpv6));
    expect(SCREEN_STUN_SERVERS.length).toBeLessThanOrEqual(REMOTE_SCREEN_LIMITS.maxIceServers);
  });
});
