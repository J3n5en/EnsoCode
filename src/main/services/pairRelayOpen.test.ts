import { describe, expect, it, vi } from 'vitest';
import { openPairRelayWebSocket } from './pairRelayOpen';

describe('openPairRelayWebSocket', () => {
  it('DNS 正常时走域名 socket，不钉 IP', async () => {
    const openNamed = vi.fn(() => ({ kind: 'named' }) as unknown as WebSocket);
    const openPinned = vi.fn(() => ({ kind: 'pinned' }) as unknown as WebSocket);
    const ws = await openPairRelayWebSocket('wss://enso-relay.j3.do/v1/pair/p1?role=host', {
      resolveTarget: async () => ({
        hostname: 'enso-relay.j3.do',
        resolved: { address: '1.2.3.4', family: 4 },
        pin: false,
      }),
      openNamed,
      openPinned,
    });
    expect(ws).toEqual({ kind: 'named' });
    expect(openNamed).toHaveBeenCalledWith('wss://enso-relay.j3.do/v1/pair/p1?role=host', {
      allowSelfSigned: false,
    });
    expect(openPinned).not.toHaveBeenCalled();
  });

  it('DNS 挂了时钉 IP，并把原域名交给 pinned opener（SNI / Host）', async () => {
    const openNamed = vi.fn(() => ({ kind: 'named' }) as unknown as WebSocket);
    const openPinned = vi.fn(() => ({ kind: 'pinned' }) as unknown as WebSocket);
    const ws = await openPairRelayWebSocket('wss://enso-relay.j3.do/v1/pair/p1?role=host', {
      resolveTarget: async () => ({
        hostname: 'enso-relay.j3.do',
        resolved: { address: '1.2.3.4', family: 4 },
        pin: true,
      }),
      openNamed,
      openPinned,
    });
    expect(ws).toEqual({ kind: 'pinned' });
    expect(openPinned).toHaveBeenCalledWith(
      'wss://1.2.3.4/v1/pair/p1?role=host',
      'enso-relay.j3.do',
      '',
      {
        allowSelfSigned: false,
      }
    );
    expect(openNamed).not.toHaveBeenCalled();
  });

  it('被信任的中继地址把信任决定交给域名 opener，钉 IP 时同样带上', async () => {
    const openNamed = vi.fn(() => ({ kind: 'named' }) as unknown as WebSocket);
    const openPinned = vi.fn(() => ({ kind: 'pinned' }) as unknown as WebSocket);
    const deps = {
      selfSignedOrigin: 'https://relay.example.com',
      openNamed,
      openPinned,
    };
    await openPairRelayWebSocket('wss://relay.example.com/v1/pair/p1?role=host', {
      ...deps,
      resolveTarget: async () => ({
        hostname: 'relay.example.com',
        resolved: { address: '1.2.3.4', family: 4 },
        pin: false,
      }),
    });
    expect(openNamed).toHaveBeenCalledWith('wss://relay.example.com/v1/pair/p1?role=host', {
      allowSelfSigned: true,
    });
    await openPairRelayWebSocket('wss://relay.example.com/v1/pair/p1?role=host', {
      ...deps,
      resolveTarget: async () => ({
        hostname: 'relay.example.com',
        resolved: { address: '1.2.3.4', family: 4 },
        pin: true,
      }),
    });
    expect(openPinned).toHaveBeenCalledWith(
      'wss://1.2.3.4/v1/pair/p1?role=host',
      'relay.example.com',
      '',
      {
        allowSelfSigned: true,
      }
    );
  });

  it('信任的是另一个中继地址时，这个地址不跳过证书校验', async () => {
    const openNamed = vi.fn(() => ({ kind: 'named' }) as unknown as WebSocket);
    await openPairRelayWebSocket('wss://enso-relay.j3.do/v1/pair/p1?role=guest', {
      selfSignedOrigin: 'https://relay.example.com',
      openNamed,
      resolveTarget: async () => ({ hostname: 'enso-relay.j3.do', resolved: null, pin: false }),
    });
    expect(openNamed).toHaveBeenCalledWith('wss://enso-relay.j3.do/v1/pair/p1?role=guest', {
      allowSelfSigned: false,
    });
  });
});
