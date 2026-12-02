import { afterEach, describe, expect, it, vi } from 'vitest';
import { backoffDelay, revokePairing } from './relay';

describe('backoffDelay', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('首次重连不等待', () => {
    expect(backoffDelay(0)).toBe(0);
    expect(backoffDelay(-1)).toBe(0);
  });

  it('之后按 1s、2s、4s 指数退避，带抖动、上限 30s', () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    expect(backoffDelay(1)).toBe(1_000);
    expect(backoffDelay(2)).toBe(2_000);
    expect(backoffDelay(3)).toBe(4_000);
    expect(backoffDelay(10)).toBe(30_000);
  });
});

describe('revokePairing', () => {
  it('用注入的 fetch 发 DELETE 到该中继，默认实现走全局 fetch', async () => {
    const fetchImpl = vi.fn(async () => new Response(null, { status: 204 }));
    await revokePairing(
      'https://relay.home.arpa/',
      'p 1',
      'tok',
      fetchImpl as unknown as typeof fetch
    );
    expect(fetchImpl).toHaveBeenCalledWith('https://relay.home.arpa/v1/pair/p%201?token=tok', {
      method: 'DELETE',
    });
  });
});
