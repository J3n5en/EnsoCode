import { describe, expect, it } from 'vitest';
import {
  REMOTE_DELTA_STALE,
  RemoteReadCache,
  RemoteReadClient,
  RemoteWriteBases,
  RemoteWriteClient,
  UpsertDecoder,
  UpsertEncoder,
  writeSeedOf,
} from './remoteDelta';

const hash = (s: string) => {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
  return `${s.length}:${h}`;
};

function writePair() {
  const host = new RemoteWriteBases();
  const client = new RemoteWriteClient();
  const written: unknown[] = [];
  const sent: unknown[] = [];
  const send = async (arg: unknown) => {
    sent.push(arg);
    const { value, commit } = host.resolve('k', structuredClone(arg));
    written.push(value);
    commit();
    return true;
  };
  return { host, client, written, sent, send };
}

describe('远端写入增量', () => {
  it('首写整份，之后只发变化；相同值不发', async () => {
    const { client, written, sent, send } = writePair();
    const big = { conversations: { a: { title: 'x'.repeat(2000), activeMs: 1 } } };
    await client.write('k', big, send);
    const next = { conversations: { a: { title: 'x'.repeat(2000), activeMs: 2 } } };
    await client.write('k', next, send);
    expect(written).toEqual([big, next]);
    expect(JSON.stringify(sent[1]).length).toBeLessThan(200);
    expect(await client.write('k', structuredClone(next), send)).toBe(true);
    expect(sent).toHaveLength(2);
  });

  it('宿主基线不符时报 stale，客户端改发整份', async () => {
    const { host, client, written, send } = writePair();
    const v1 = { a: 'y'.repeat(500), n: 1 };
    await client.write('k', v1, send);
    host.resolve('k', undefined).commit();
    const v2 = { a: 'y'.repeat(500), n: 2 };
    await client.write('k', v2, send);
    expect(written.at(-1)).toEqual(v2);
    expect(() => host.resolve('k', { __ensoWrite: { r: 9, b: 7, ops: [] } })).toThrow(
      REMOTE_DELTA_STALE
    );
  });

  it('写失败不推进基线', async () => {
    const { client, written, send } = writePair();
    const v1 = { a: 'z'.repeat(500), n: 1 };
    await client.write('k', v1, send);
    await expect(
      client.write('k', { ...v1, n: 2 }, async () => {
        throw new Error('boom');
      })
    ).rejects.toThrow('boom');
    await client.write('k', { ...v1, n: 3 }, send);
    expect(written.at(-1)).toEqual({ ...v1, n: 3 });
  });

  it('删除键透传 undefined 并清空基线', async () => {
    const { client, written, send } = writePair();
    await client.write('k', { a: 1 }, send);
    await client.write('k', undefined, send);
    await client.write('k', { a: 1 }, send);
    expect(written).toEqual([{ a: 1 }, undefined, { a: 1 }]);
  });

  it('两端用同一次读取结果做基线：首写也只发变化', async () => {
    const { host, client, written, sent, send } = writePair();
    const read = { state: { rows: 'r'.repeat(5000) }, version: 1 };
    host.seed('k', structuredClone(read));
    client.seed('k', structuredClone(read));
    const next = { state: { rows: 'r'.repeat(5000), activeId: 'a' }, version: 1 };
    await client.write('k', next, send);
    expect(written).toEqual([next]);
    expect(JSON.stringify(sent[0]).length).toBeLessThan(200);
  });

  it('只有宿主没有基线时报 stale，客户端改发整份', async () => {
    const { client, written, send } = writePair();
    const read = { a: 'q'.repeat(500) };
    client.seed('k', read);
    await client.write('k', { ...read, n: 1 }, send);
    expect(written).toEqual([{ ...read, n: 1 }]);
  });

  it('两端基线来自不同的读取（并发读写换序）：报 stale 改发整份，不会套错基线', async () => {
    const { host, client, written, send } = writePair();
    host.seed('k', { a: 'h'.repeat(500), from: 'second' });
    const first = { a: 'h'.repeat(500), from: 'first' };
    client.seed('k', first);
    await client.write('k', { ...first, n: 1 }, send);
    expect(written).toEqual([{ ...first, n: 1 }]);
  });

  it('两端基线内容相同、对象键顺序不同（客户端由缓存加增量拼出）：仍只发变化', async () => {
    const { host, client, written, sent, send } = writePair();
    const rows = { b: { t: 'r'.repeat(3000) }, a: { t: 's'.repeat(3000), n: 1 } };
    host.seed('k', { state: { rows, activeId: 'a' }, version: 1 });
    const reordered = {
      version: 1,
      state: { activeId: 'a', rows: { a: { n: 1, t: rows.a.t }, b: rows.b } },
    };
    client.seed('k', reordered);
    const next = structuredClone(reordered);
    next.state.activeId = 'b';
    await client.write('k', next, send);
    expect(written).toEqual([next]);
    expect(sent).toHaveLength(1);
    expect(JSON.stringify(sent[0]).length).toBeLessThan(200);
  });

  it('会话读取结果映射到会话记录的写入键', () => {
    expect(writeSeedOf('conversations:read', { value: { state: {} }, seq: 3 })).toEqual({
      name: 'enso-conversations',
      value: { state: {} },
    });
    expect(writeSeedOf('conversations:read', { seq: 3 })).toBeNull();
    expect(writeSeedOf('settings:read', { value: 1 })).toBeNull();
  });
});

describe('远端只读结果缓存', () => {
  it('未变返回 same，变化时按客户端已有版本发增量', async () => {
    const host = new RemoteReadCache(hash);
    const client = new RemoteReadClient(new Map());
    const replies: unknown[] = [];
    const read = (value: unknown) =>
      client.read('settings:read', async (ifNone) => {
        const reply = host.respond(value, ifNone);
        replies.push(reply);
        return reply;
      });
    const v1 = { s: 'q'.repeat(3000), n: 1 };
    expect(await read(v1)).toEqual(v1);
    expect(await read(v1)).toEqual(v1);
    expect(replies[1]).toMatchObject({ __ensoCached: { same: 1 } });
    const v2 = { ...v1, n: 2 };
    expect(await read(v2)).toEqual(v2);
    expect(JSON.stringify(replies[2]).length).toBeLessThan(200);
  });

  it('宿主不认识客户端版本时发整份；同时发出的相同读取只请求一次', async () => {
    const client = new RemoteReadClient(new Map());
    let calls = 0;
    const send = async (ifNone: string) => {
      calls++;
      return new RemoteReadCache(hash).respond({ v: 1 }, ifNone);
    };
    const [a, b] = await Promise.all([client.read('x', send), client.read('x', send)]);
    expect(a).toEqual({ v: 1 });
    expect(b).toEqual({ v: 1 });
    expect(a).not.toBe(b);
    expect(calls).toBe(1);
  });

  it('其他读取较多时仍保留旧基线，回来只发增量', () => {
    const host = new RemoteReadCache(hash);
    const v1 = { s: 'q'.repeat(3000), n: 1 };
    const base = host.respond(v1, '').__ensoCached.h;
    for (let i = 0; i < 40; i++) host.respond({ tail: i }, '');
    const reply = host.respond({ ...v1, n: 2 }, base).__ensoCached;
    expect(reply.ops).toBeDefined();
    expect(reply.v).toBeUndefined();
  });
});

describe('流式消息增量', () => {
  const msg = (text: string) => ({ role: 'assistant', content: [{ type: 'text', text }] });

  it('首帧整条，之后发追加；接收端还原', () => {
    const enc = new UpsertEncoder();
    const dec = new UpsertDecoder();
    const base = 'hello '.repeat(20);
    const frames = [base, `${base}a`, `${base}ab`].map((t) => enc.encode('k', msg(t)));
    expect(frames[0].message).toEqual(msg(base));
    expect(frames[2].message).toBeUndefined();
    expect(JSON.stringify(frames[2]).length).toBeLessThan(120);
    expect(frames.map((f) => dec.decode(f.mark, f.message))).toEqual([
      msg(base),
      msg(`${base}a`),
      msg(`${base}ab`),
    ]);
  });

  it('缺基线返回 null；reset 后宿主重发整条', () => {
    const enc = new UpsertEncoder();
    const dec = new UpsertDecoder();
    const base = 'w'.repeat(200);
    enc.encode('k', msg(base));
    const lost = enc.encode('k', msg(`${base}1`));
    expect(dec.decode(lost.mark, lost.message)).toBeNull();
    enc.reset();
    const again = enc.encode('k', msg(`${base}12`));
    expect(dec.decode(again.mark, again.message)).toEqual(msg(`${base}12`));
  });
});

describe('seedLazy 与 respondPrehashed 快路径', () => {
  it('seedLazy 在首次写入前不求值，写入时按规范化顺序产出与 seed 一致的增量', async () => {
    const sent: unknown[] = [];
    const client = new RemoteWriteClient();
    const bases = new RemoteWriteBases();
    const initial = { b: 'x'.repeat(200), a: 1 };
    const reorderedSameKeyOrderDiff = { a: 1, b: 'x'.repeat(200), c: 2 };
    let clientLoads = 0;
    let hostLoads = 0;

    client.seedLazy('enso-conversations', () => {
      clientLoads++;
      return structuredClone(initial);
    });
    bases.seedLazy('enso-conversations', () => {
      hostLoads++;
      return structuredClone({ a: 1, b: 'x'.repeat(200) });
    });

    expect(clientLoads).toBe(0);
    expect(hostLoads).toBe(0);

    await client.write('enso-conversations', reorderedSameKeyOrderDiff, async (arg) => {
      sent.push(arg);
      const { value, commit } = bases.resolve('enso-conversations', arg);
      expect(value).toEqual(reorderedSameKeyOrderDiff);
      commit();
      return true;
    });

    expect(clientLoads).toBe(1);
    expect(hostLoads).toBe(1);
    const mark = (sent[0] as { __ensoWrite: { ops?: unknown[]; v?: unknown } }).__ensoWrite;
    expect(mark.ops).toBeDefined();
    expect(mark.v).toBeUndefined();
  });

  it('respondPrehashed 跳过重复序列化，按 ifNone 返回 same / delta / full', () => {
    const cache = new RemoteReadCache((json) => `h:${json.length}:${json.slice(0, 8)}`);
    const v1 = { a: 1, pad: 'z'.repeat(200) };
    const j1 = JSON.stringify(v1);
    const h1 = `h:${j1.length}:${j1.slice(0, 8)}`;

    expect(
      (
        cache as unknown as {
          respondPrehashed(v: unknown, h: string, chars: number, ifNone: string): unknown;
        }
      ).respondPrehashed(v1, h1, j1.length, '')
    ).toEqual({ __ensoCached: { h: h1, v: v1 } });

    expect(
      (
        cache as unknown as {
          respondPrehashed(v: unknown, h: string, chars: number, ifNone: string): unknown;
        }
      ).respondPrehashed(v1, h1, j1.length, h1)
    ).toEqual({ __ensoCached: { h: h1, same: 1 } });

    const v2 = { a: 2, pad: 'z'.repeat(200) };
    const j2 = JSON.stringify(v2);
    const h2 = `h:${j2.length}:${j2.slice(0, 8)}`;
    const delta = (
      cache as unknown as {
        respondPrehashed(
          v: unknown,
          h: string,
          chars: number,
          ifNone: string
        ): {
          __ensoCached: { h: string; b?: string; ops?: unknown[] };
        };
      }
    ).respondPrehashed(v2, h2, j2.length, h1);
    expect(delta.__ensoCached.h).toBe(h2);
    expect(delta.__ensoCached.b).toBe(h1);
    expect(delta.__ensoCached.ops).toBeDefined();
  });

  it('collectPrefetchItems 按优先级挑选允许的只读缓存并忽略脏条目', async () => {
    const mod = await import('./remoteDelta');
    const store = new Map<string, { h: string; json: string }>([
      ['worktree:list\0[]', { h: 'hw', json: '[]' }],
      ['window:minimize\0[]', { h: 'hbad', json: 'null' }],
      ['conversations:read\0[]', { h: 'hc', json: '{}' }],
      ['settings:read\0[]', { h: 'hs', json: '{}' }],
      ['broken-key', { h: 'hx', json: '{}' }],
      ['settings:read\0{"not":"array"}', { h: 'hy', json: '{}' }],
    ]);
    const collected = (
      mod as unknown as {
        collectPrefetchItems: (
          s: typeof store,
          limit?: number
        ) => { ch: string; args: unknown[]; h: string }[];
      }
    ).collectPrefetchItems(store, 2);
    expect(collected).toEqual([
      { ch: 'settings:read', args: [], h: 'hs' },
      { ch: 'conversations:read', args: [], h: 'hc' },
    ]);

    // 同通道多条历史参数：优先取最近写入（末尾）并按单通道配额截断
    const multi = new Map<string, { h: string; json: string }>([
      ['secretary:get-state\0["old-1"]', { h: 's1', json: '{}' }],
      ['secretary:get-state\0["old-2"]', { h: 's2', json: '{}' }],
      ['secretary:get-state\0["latest"]', { h: 's3', json: '{}' }],
      ['projects:get-icons\0[["a"]]', { h: 'i1', json: '{}' }],
      ['projects:get-icons\0[["b"]]', { h: 'i2', json: '{}' }],
      ['agent:parent-history-tail\0["c1"]', { h: 't1', json: '{}' }],
      ['agent:parent-history-tail\0["c2"]', { h: 't2', json: '{}' }],
      ['agent:parent-history-tail\0["c3"]', { h: 't3', json: '{}' }],
    ]);
    const deduped = (
      mod as unknown as {
        collectPrefetchItems: (
          s: typeof multi,
          limit?: number
        ) => { ch: string; args: unknown[]; h: string }[];
      }
    ).collectPrefetchItems(multi, 16);
    expect(deduped).toEqual([
      { ch: 'agent:parent-history-tail', args: ['c3'], h: 't3' },
      { ch: 'agent:parent-history-tail', args: ['c2'], h: 't2' },
      { ch: 'secretary:get-state', args: ['latest'], h: 's3' },
      { ch: 'projects:get-icons', args: [['b']], h: 'i2' },
    ]);

    // 当前会话尾部优先级高于整份会话表，确保冷启动尾部先可读
    const tailVsConv = new Map<string, { h: string; json: string }>([
      ['conversations:read\0[]', { h: 'hc', json: '{}' }],
      ['agent:parent-history-tail\0[{"conversationId":"c1"}]', { h: 'ht', json: '{}' }],
      ['settings:read\0[]', { h: 'hs', json: '{}' }],
    ]);
    const ordered = (
      mod as unknown as {
        collectPrefetchItems: (
          s: typeof tailVsConv,
          limit?: number
        ) => { ch: string; args: unknown[]; h: string }[];
      }
    ).collectPrefetchItems(tailVsConv, 3);
    expect(ordered.map((item) => item.ch)).toEqual([
      'settings:read',
      'agent:parent-history-tail',
      'conversations:read',
    ]);
  });

  it('RemoteReadClient 命中 same 且附带 seq 时复用缓存正文并注入最新 seq', async () => {
    const store = new Map<string, { h: string; json: string }>([
      [
        'conversations:read\0[]',
        { h: 'h-conv', json: JSON.stringify({ value: { state: { a: 1 } } }) },
      ],
    ]);
    const client = new RemoteReadClient(store);
    const json = await client.readJson('conversations:read\0[]', async (ifNone) => {
      expect(ifNone).toBe('h-conv');
      return { __ensoCached: { h: 'h-conv', same: 1, seq: 98765 } };
    });
    expect(JSON.parse(json)).toEqual({ value: { state: { a: 1 } }, seq: 98765 });
    // 缓存里仍保持不含 seq 的纯净基线，便于下次继续 same/delta
    expect(JSON.parse(store.get('conversations:read\0[]')!.json)).toEqual({
      value: { state: { a: 1 } },
    });
  });

  it('RemoteReadCache.seed 预置旧基线后，首次读取变更可直接走增量 ops 而非全量', () => {
    const cache = new RemoteReadCache((json) => `h:${json.length}`);
    const v1 = { a: 'x'.repeat(200), b: 1 };
    const j1 = JSON.stringify(v1);
    const h1 = `h:${j1.length}`;
    cache.seed(h1, v1, j1.length);

    const v2 = { a: 'x'.repeat(200), b: 22 };
    const j2 = JSON.stringify(v2);
    const h2 = `h:${j2.length}`;
    const reply = cache.respondPrehashed(v2, h2, j2.length, h1);
    expect(reply.__ensoCached.h).toBe(h2);
    expect(reply.__ensoCached.b).toBe(h1);
    expect(reply.__ensoCached.ops).toBeDefined();
    expect('v' in reply.__ensoCached).toBe(false);
  });

  it('RemoteReadCache 超出 maxChars 时按 LRU 淘汰旧条目，最新的大包（基线）仍可作增量底', () => {
    const cache = new RemoteReadCache((json) => `h:${json}`, 1_000);
    const small = { s: 'a'.repeat(400) };
    const smallJson = JSON.stringify(small);
    cache.respondPrehashed(small, `h:${smallJson}`, smallJson.length, '');
    const big = { rows: 'x'.repeat(1_500), n: 1 };
    const bigJson = JSON.stringify(big);
    cache.respondPrehashed(big, `h:${bigJson}`, bigJson.length, '');

    // 超限的大包本身仍在，下次变更走增量
    const big2 = { rows: 'x'.repeat(1_500), n: 2 };
    const big2Json = JSON.stringify(big2);
    const delta = cache.respondPrehashed(big2, `h:${big2Json}`, big2Json.length, `h:${bigJson}`);
    expect(delta.__ensoCached.ops).toBeDefined();
    // 小条目早被挤出：拿它当底只能全量
    const small2 = { s: 'b'.repeat(400) };
    const small2Json = JSON.stringify(small2);
    const evicted = cache.respondPrehashed(
      small2,
      `h:${small2Json}`,
      small2Json.length,
      `h:${smallJson}`
    );
    expect('v' in evicted.__ensoCached).toBe(true);
  });

  it('RemoteReadCache.clear 后旧 hash 不再命中，seed 可重新补回基线', () => {
    const cache = new RemoteReadCache((json) => `h:${json.length}`);
    const v1 = { a: 'x'.repeat(200), b: 1 };
    const j1 = JSON.stringify(v1);
    cache.seed(`h:${j1.length}`, v1, j1.length);
    cache.clear();
    const v2 = { a: 'x'.repeat(200), b: 22 };
    const j2 = JSON.stringify(v2);
    expect(
      'v' in cache.respondPrehashed(v2, `h:${j2.length}`, j2.length, `h:${j1.length}`).__ensoCached
    ).toBe(true);
    cache.clear();
    cache.seed(`h:${j1.length}`, v1, j1.length);
    expect(
      cache.respondPrehashed(v2, `h:${j2.length}`, j2.length, `h:${j1.length}`).__ensoCached.ops
    ).toBeDefined();
  });

  it('RemoteReadClient 在途超期后放行重试，不被挂死的旧请求永久锁死', async () => {
    let now = 1_000;
    const store = new Map<string, { h: string; json: string }>();
    const client = new RemoteReadClient(store, { inflightStaleMs: 5_000, now: () => now });
    let calls = 0;
    let resolveFirst!: (value: unknown) => void;

    const first = client.readJson('agent:parent-history-tail\0["c1"]', () => {
      calls += 1;
      return new Promise((resolve) => {
        resolveFirst = resolve;
      });
    });
    // 5s 内并发调用继续复用同一请求
    now = 3_000;
    const deduped = client.readJson('agent:parent-history-tail\0["c1"]', () => {
      calls += 1;
      return Promise.resolve({ ok: true, messages: ['dup'] });
    });
    expect(calls).toBe(1);
    expect(deduped).toBe(first);

    // 超过 5s 后自动重试或手动重试放行新请求并成功返回
    now = 6_500;
    const retried = await client.readJson('agent:parent-history-tail\0["c1"]', async () => {
      calls += 1;
      return { ok: true, messages: ['fresh'] };
    });
    expect(calls).toBe(2);
    expect(JSON.parse(retried)).toEqual({ ok: true, messages: ['fresh'] });

    // 旧请求即便晚到也不应抛异常或破坏后续去重
    resolveFirst({ ok: true, messages: ['late'] });
    await expect(first).resolves.toBe(JSON.stringify({ ok: true, messages: ['late'] }));
  });
});
