import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMdnsCandidateResolver } from './mdnsCandidate';

const uuid = (n: number) => `0f8fad5b-d9cb-469f-a165-${String(n).padStart(12, '0')}.local`;
const host = (address: string, port = 54321) =>
  `candidate:1 1 udp 2113937151 ${address} ${port} typ host generation 0 ufrag abcd network-cost 999`;
const resolves = (...addresses: string[]) => vi.fn(async (_name: string) => addresses);

function setup(
  lookup: (name: string, family: 0 | 4 | 6) => Promise<string[]>,
  cidrs: string[] = ['192.168.1.5/24', '2408:8207:1:2::5/64', 'fe80::1/64']
) {
  const resolver = createMdnsCandidateResolver({
    platform: 'win32',
    lookup,
    localCidrs: () => cidrs,
  });
  if (!resolver) throw new Error('Windows must get a resolver');
  return resolver;
}

describe('mDNS candidates from the phone', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('is only there on Windows', () => {
    const lookup = resolves('192.168.1.20');
    for (const platform of ['darwin', 'linux'] as const) {
      expect(createMdnsCandidateResolver({ platform, lookup })).toBeUndefined();
    }
    expect(createMdnsCandidateResolver({ platform: 'win32', lookup })).toBeDefined();
  });

  it('swaps only the address, for IPv4 and IPv6', async () => {
    for (const address of ['192.168.1.20', 'fd12:3456::7', '2408:8207:1:2::99']) {
      const resolver = setup(resolves(address));
      expect(await resolver(host(uuid(1)))).toMatchObject({
        candidate: host(address),
        outcome: 'resolved',
      });
    }
  });

  it('never looks up anything but a well-formed mDNS host candidate', () => {
    const lookup = resolves('192.168.1.20');
    const resolver = setup(lookup);
    for (const candidate of [
      '',
      'nonsense',
      host('192.168.1.9'),
      host('printer.local'),
      host('intranet.corp.example'),
      host(`${uuid(1)}.evil.example`),
      host(`x${uuid(1)}`),
      host(uuid(1)).replace('typ host', 'typ srflx'),
      `${host('192.168.1.9')}\n${host(uuid(1))}`,
    ]) {
      expect(resolver(candidate)).toBeNull();
    }
    expect(lookup).not.toHaveBeenCalled();
  });

  it('keeps the original when the answer is not on the local network', async () => {
    for (const address of [
      '8.8.8.8',
      '127.0.0.1',
      '0.0.0.0',
      '224.0.0.251',
      '::1',
      'fe80::9',
      '2408:8207:1:3::99',
      '::ffff:8.8.8.8',
      'not-an-address',
    ]) {
      const candidate = host(uuid(1));
      expect(await setup(resolves(address))(candidate)).toMatchObject({
        candidate,
        outcome: 'not-lan',
      });
    }
    // One usable answer among several is enough
    expect(await setup(resolves('fe80::9', '10.0.0.8'))(host(uuid(1)))).toMatchObject({
      candidate: host('10.0.0.8'),
    });
  });

  it('keeps the original when the lookup fails, and asks again next time', async () => {
    const lookup = vi
      .fn<(name: string) => Promise<string[]>>()
      .mockRejectedValueOnce(new Error('ENOTFOUND'))
      .mockResolvedValue(['192.168.1.20']);
    const resolver = setup(lookup);
    const candidate = host(uuid(1));
    expect(await resolver(candidate)).toMatchObject({ candidate, outcome: 'failed' });
    expect(await resolver(candidate)).toMatchObject({ outcome: 'resolved' });
  });

  it('gives up within three seconds when the system never answers', async () => {
    const resolver = setup(() => new Promise(() => {}));
    const candidate = host(uuid(1));
    const result = resolver(candidate);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(await result).toMatchObject({ candidate, outcome: 'timeout' });
  });

  it('does not wait for the address family the name does not have', async () => {
    // What the system does: with both families asked, one missing answer holds up the other
    const only = (family: 4 | 6, address: string) => (_name: string, asked: 0 | 4 | 6) =>
      asked === family ? Promise.resolve([address]) : new Promise<string[]>(() => {});
    const v4 = 'candidate:1 1 udp 2113937151 NAME 5000 typ host';
    const v6 = 'candidate:1 1 udp 2113939711 NAME 5000 typ host';
    for (const [candidate, family, address] of [
      [v4, 4, '192.168.1.20'],
      [v6, 6, 'fd12:3456::7'],
    ] as const) {
      const result = setup(only(family, address))(candidate.replace('NAME', uuid(1)));
      await vi.advanceTimersByTimeAsync(3_000);
      expect(await result).toMatchObject({ candidate: candidate.replace('NAME', address) });
    }
  });

  it('asks once per name, and again only after the answer has aged', async () => {
    const lookup = resolves('192.168.1.20');
    const resolver = setup(lookup);
    const [udp, tcp] = await Promise.all([
      resolver(host(uuid(1), 5000)),
      resolver(host(uuid(1).toUpperCase(), 9)),
    ]);
    expect(udp?.candidate).toBe(host('192.168.1.20', 5000));
    expect(tcp?.candidate).toBe(host('192.168.1.20', 9));
    await resolver(host(uuid(1)));
    expect(lookup).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(120_000);
    await resolver(host(uuid(1)));
    expect(lookup).toHaveBeenCalledTimes(2);
  });

  it('does not let lookups nobody waits for any more hold up the next attempt', async () => {
    const lookup = vi.fn(async (name: string) => {
      if (name !== uuid(9)) await new Promise((resolve) => setTimeout(resolve, 6_000));
      return ['192.168.1.20'];
    });
    const resolver = setup(lookup);
    for (const n of [1, 2, 3, 4]) void resolver(host(uuid(n)));
    await vi.advanceTimersByTimeAsync(8_000);
    const next = resolver(host(uuid(9)));
    await vi.advanceTimersByTimeAsync(0);
    expect(lookup).toHaveBeenLastCalledWith(uuid(9), 4);
    expect(await next).toMatchObject({ outcome: 'resolved' });
  });

  it('stays bounded when a peer floods it with names', async () => {
    let running = 0;
    let peak = 0;
    let asked = 0;
    const answers: Array<() => void> = [];
    const resolver = setup(async () => {
      asked += 1;
      running += 1;
      peak = Math.max(peak, running);
      await new Promise<void>((resolve) => answers.push(resolve));
      running -= 1;
      return ['192.168.1.20'];
    });
    const results = Array.from({ length: 500 }, (_, n) => resolver(host(uuid(n))));
    await vi.advanceTimersByTimeAsync(3_000);
    const outcomes = (await Promise.all(results)).map((r) => r?.outcome);
    expect(outcomes).toContain('busy');
    // A stuck system lookup still holds its thread after we stopped waiting
    expect(running).toBe(peak);
    for (let n = 0; n < 500; n++) {
      answers.shift()?.();
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(peak).toBeLessThanOrEqual(2);
    expect(asked).toBeLessThanOrEqual(16);

    const after = resolver(host(uuid(900)));
    await vi.advanceTimersByTimeAsync(0);
    answers.shift()?.();
    expect(await after).toMatchObject({ outcome: 'resolved' });
  });
});
