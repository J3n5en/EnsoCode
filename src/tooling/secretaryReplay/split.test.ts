import { describe, expect, it } from 'vitest';
import { buildSplit, isSystemSourced, splitOf, stratifiedSample, turnKind } from './split';
import { fakeEvent, fakeTurn } from './testing';

describe('固定切分', () => {
  it('同一 key 永远落在同一侧，与输入顺序和其他样本无关', () => {
    const turns = Array.from({ length: 50 }, (_, i) => fakeTurn({ entryId: `x${i}` }));
    const a = buildSplit(turns);
    const b = buildSplit([...turns].reverse().concat(fakeTurn({ entryId: 'extra' })));
    for (const turn of turns) expect(b.keys[turn.key]).toBe(a.keys[turn.key]);
    expect(splitOf('default:conv:e1')).toBe(splitOf('default:conv:e1'));
  });

  it('大样本下 dev 约占 70%', () => {
    let dev = 0;
    for (let i = 0; i < 4000; i += 1) if (splitOf(`m:c:${i}`) === 'dev') dev += 1;
    expect(dev / 4000).toBeGreaterThan(0.67);
    expect(dev / 4000).toBeLessThan(0.73);
  });

  it('只收系统来源回合：剔除打字、owner 插件与分叉复制', () => {
    const keep = [
      fakeTurn({ origin: 'system' }),
      fakeTurn({ origin: 'plugin-system' }),
      fakeTurn({ origin: 'plugin-owner', role: 'external' }),
    ];
    const drop = [
      fakeTurn({ origin: 'typed' }),
      fakeTurn({ origin: 'channel-user' }),
      fakeTurn({ origin: 'plugin-owner', role: 'owner' }),
      fakeTurn({ origin: 'system', forkDuplicate: true }),
    ];
    expect(keep.every(isSystemSourced)).toBe(true);
    expect(drop.some(isSystemSourced)).toBe(false);
    const split = buildSplit([...keep, ...drop]);
    expect(Object.keys(split.keys).sort()).toEqual(keep.map((t) => t.key).sort());
    expect(split.counts.dev + split.counts.test).toBe(3);
  });
});

describe('分层子集', () => {
  const pool = [
    ...Array.from({ length: 30 }, (_, i) =>
      fakeTurn({ entryId: `gc${i}`, member: ['default', 's-1', 's-2'][i % 3] as string })
    ),
    ...Array.from({ length: 6 }, (_, i) =>
      fakeTurn({ entryId: `f${i}`, member: i < 3 ? 's-1' : 's-2', events: [fakeEvent('failed')] })
    ),
    fakeTurn({ entryId: 'lone', events: [fakeEvent('leftover')] }),
  ];

  it('可复现、不超目标、每个 kind 都有保底、覆盖全部成员', () => {
    const a = stratifiedSample(pool, 12);
    const b = stratifiedSample([...pool].reverse(), 12);
    expect(a.map((t) => t.key)).toEqual(b.map((t) => t.key));
    expect(a).toHaveLength(12);
    const kinds = new Set(a.map(turnKind));
    expect(kinds).toEqual(new Set(['goal-complete', 'failed', 'leftover']));
    expect(new Set(a.map((t) => t.member))).toEqual(new Set(['default', 's-1', 's-2']));
  });

  it('换种子得到不同子集；目标为 0 或空池返回空；目标超过池子时全取', () => {
    const a = stratifiedSample(pool, 12, { seed: 'a' }).map((t) => t.key);
    const b = stratifiedSample(pool, 12, { seed: 'b' }).map((t) => t.key);
    expect(a).not.toEqual(b);
    expect(stratifiedSample(pool, 0)).toEqual([]);
    expect(stratifiedSample([], 5)).toEqual([]);
    expect(stratifiedSample(pool, 999)).toHaveLength(pool.length);
  });

  it('目标小于保底总数时优先保留规模大的 kind', () => {
    const picked = stratifiedSample(pool, 3, { minPerKind: 2 });
    expect(picked).toHaveLength(3);
    expect(picked.filter((t) => turnKind(t) === 'goal-complete')).toHaveLength(2);
  });
});
