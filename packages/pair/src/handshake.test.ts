import { describe, expect, it, vi } from 'vitest';
import { startHostPairing } from './handshake';

describe('startHostPairing', () => {
  it('用注入的 fetch 向中继登记：自签中继的配对请求也走同一个信任决定', async () => {
    const fetchImpl = vi.fn(
      async () => new Response(JSON.stringify({ state: 'pending' }), { status: 200 })
    );
    const session = await startHostPairing(
      'https://relay.home.arpa/',
      fetchImpl as unknown as typeof fetch
    );
    expect(session.relayUrl).toBe('https://relay.home.arpa');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://relay.home.arpa/v1/pair/request');
    expect(init.method).toBe('POST');
    expect(JSON.parse(String(init.body))).toHaveProperty('publicKey');
  });
});
