import { describe, expect, it } from 'vitest';
import { parseExtensionPluginManifest } from './manifest';
import {
  parseBadgeUpdates,
  projectSessionBadges,
  type SessionBadge,
  type SessionBadgeManifest,
} from './sessionBadges';

const slots = [
  { id: 'pr', title: 'PR', view: 'panel' },
  { id: 'ci', title: 'CI' },
];

const errorOf = (raw: unknown) => {
  const result = parseBadgeUpdates(slots, raw);
  return result.ok ? null : result.error;
};

describe('parseBadgeUpdates', () => {
  it('收 text、count 与 null，tone 缺省 neutral，子会话归并到主会话', () => {
    expect(
      parseBadgeUpdates(slots, [
        { sessionId: 's1', id: 'pr', badge: { text: '  #12 ', tooltip: 'open' } },
        { sessionId: 's2::cw-1', id: 'ci', badge: { count: 3, tone: 'danger' } },
        { sessionId: 's3', id: 'pr', badge: null },
      ])
    ).toEqual({
      ok: true,
      updates: [
        { sessionId: 's1', id: 'pr', badge: { text: '#12', tone: 'neutral', tooltip: 'open' } },
        { sessionId: 's2', id: 'ci', badge: { count: 3, tone: 'danger' } },
        { sessionId: 's3', id: 'pr', badge: null },
      ],
    });
  });

  it('拒绝未声明的槽位、坏会话 id 与缺 badge', () => {
    expect(errorOf([{ sessionId: 's1', id: 'other', badge: null }])).toMatch('updates[0]');
    expect(errorOf([{ sessionId: '', id: 'pr', badge: null }])).not.toBeNull();
    expect(errorOf([{ sessionId: '::x', id: 'pr', badge: null }])).not.toBeNull();
    expect(errorOf([{ sessionId: 'x'.repeat(257), id: 'pr', badge: null }])).not.toBeNull();
    expect(errorOf([{ sessionId: 's1', id: 'pr' }])).not.toBeNull();
    expect(errorOf([{ sessionId: 's1', id: 'pr', badge: null, extra: 1 }])).not.toBeNull();
    expect(errorOf({ sessionId: 's1', id: 'pr', badge: null })).not.toBeNull();
  });

  it('text 与 count 二选一，长度与取值越界整批拒绝', () => {
    const one = (badge: unknown) => errorOf([{ sessionId: 's1', id: 'pr', badge }]);
    expect(one({ text: 'a', count: 1 })).not.toBeNull();
    expect(one({ tone: 'accent' })).not.toBeNull();
    expect(one({ text: '   ' })).not.toBeNull();
    expect(one({ text: 'x'.repeat(17) })).not.toBeNull();
    expect(one({ text: ` ${'x'.repeat(16)} ` })).toBeNull();
    expect(one({ count: -1 })).not.toBeNull();
    expect(one({ count: 1.5 })).not.toBeNull();
    expect(one({ count: '3' })).not.toBeNull();
    expect(one({ count: 0 })).toBeNull();
    expect(one({ text: 'a', tone: 'pink' })).not.toBeNull();
    expect(one({ text: 'a', tooltip: 'x'.repeat(121) })).not.toBeNull();
    expect(one({ text: 'a', color: 'red' })).not.toBeNull();
  });

  it('一次最多 50 条', () => {
    const update = { sessionId: 's1', id: 'pr', badge: null };
    expect(errorOf(Array.from({ length: 50 }, () => update))).toBeNull();
    expect(errorOf(Array.from({ length: 51 }, () => update))).not.toBeNull();
  });
});

describe('projectSessionBadges', () => {
  const manifest = (patch: Partial<SessionBadgeManifest> = {}): SessionBadgeManifest => ({
    name: 'Hub',
    permissions: ['session.badge'],
    contributes: { views: [{ id: 'panel', title: 'PR 面板' }], sessionBadges: slots },
    ...patch,
  });
  const board = (entries: [string, string, string, SessionBadge][]) => {
    const out = new Map<string, Map<string, Map<string, SessionBadge>>>();
    for (const [pluginId, sessionId, slotId, badge] of entries) {
      const sessions = out.get(pluginId) ?? new Map();
      out.set(pluginId, sessions);
      const bySlot = sessions.get(sessionId) ?? new Map();
      sessions.set(sessionId, bySlot);
      bySlot.set(slotId, badge);
    }
    return out;
  };

  it('按插件 id、再按清单槽位排序；count 超过 99 显示 99+，tooltip 缺省插件名与槽位名', () => {
    const snapshot = projectSessionBadges(
      board([
        ['z.plugin', 's1', 'ci', { text: 'red', tone: 'danger' }],
        ['a.plugin', 's1', 'ci', { count: 120, tone: 'warning', tooltip: '120 个失败' }],
        ['a.plugin', 's1', 'pr', { count: 5, tone: 'neutral' }],
      ]),
      () => manifest()
    );
    expect(snapshot).toEqual({
      s1: [
        {
          pluginId: 'a.plugin',
          id: 'pr',
          text: '5',
          tone: 'neutral',
          tooltip: 'Hub · PR',
          viewId: 'panel',
          viewTitle: 'PR 面板',
        },
        { pluginId: 'a.plugin', id: 'ci', text: '99+', tone: 'warning', tooltip: '120 个失败' },
        { pluginId: 'z.plugin', id: 'ci', text: 'red', tone: 'danger', tooltip: 'Hub · CI' },
      ],
    });
  });

  it('丢掉未启用、失去权限、槽位已删的插件，count 为 0 不显示', () => {
    const entries = board([
      ['off.plugin', 's1', 'pr', { text: 'x', tone: 'neutral' }],
      ['noperm.plugin', 's1', 'pr', { text: 'x', tone: 'neutral' }],
      ['shrunk.plugin', 's1', 'pr', { text: 'x', tone: 'neutral' }],
      ['shrunk.plugin', 's2', 'ci', { text: 'kept', tone: 'neutral' }],
      ['zero.plugin', 's3', 'pr', { count: 0, tone: 'neutral' }],
    ]);
    const snapshot = projectSessionBadges(entries, (id) => {
      if (id === 'off.plugin') return null;
      if (id === 'noperm.plugin') return manifest({ permissions: [] });
      if (id === 'shrunk.plugin')
        return manifest({ contributes: { views: [], sessionBadges: [{ id: 'ci', title: 'CI' }] } });
      return manifest();
    });
    expect(snapshot).toEqual({
      s2: [
        { pluginId: 'shrunk.plugin', id: 'ci', text: 'kept', tone: 'neutral', tooltip: 'Hub · CI' },
      ],
    });
  });

  it('会话 id 为 __proto__ 时也是普通键', () => {
    const snapshot = projectSessionBadges(
      board([['a.plugin', '__proto__', 'ci', { text: 'x', tone: 'neutral' }]]),
      () => manifest()
    );
    expect(Object.keys(snapshot)).toEqual(['__proto__']);
    expect(Object.getPrototypeOf(snapshot)).toBe(Object.prototype);
  });
});

describe('清单 sessionBadges', () => {
  const raw = (patch: Record<string, unknown> = {}, contributes: Record<string, unknown> = {}) => ({
    schemaVersion: 1,
    id: 'example.hub',
    name: 'Hub',
    version: '1.0.0',
    main: 'main.mjs',
    permissions: ['session.badge', 'ui.view'],
    ...patch,
    contributes: {
      views: [{ id: 'panel', title: 'Panel', entry: 'panel.html' }],
      sessionBadges: [
        { id: 'pr', title: ' PR ', view: 'panel' },
        { id: 'ci', title: 'CI' },
      ],
      ...contributes,
    },
  });
  const parse = (value: unknown) => parseExtensionPluginManifest(value, '0.2.12');
  const errors = (value: unknown) => {
    const result = parse(value);
    return result.ok ? [] : result.errors;
  };

  it('解析槽位，没声明时不出现这个键', () => {
    const result = parse(raw());
    if (!result.ok) throw new Error(result.errors.join('; '));
    expect(result.manifest.contributes.sessionBadges).toEqual([
      { id: 'pr', title: 'PR', view: 'panel' },
      { id: 'ci', title: 'CI' },
    ]);
    const bare = parse(raw({}, { sessionBadges: [] }));
    if (!bare.ok) throw new Error(bare.errors.join('; '));
    expect('sessionBadges' in bare.manifest.contributes).toBe(false);
  });

  it('最多 3 个槽位，view 必须是已声明的侧栏页面，id 不能重复', () => {
    const four = [1, 2, 3, 4].map((n) => ({ id: `s${n}`, title: `S${n}` }));
    expect(errors(raw({}, { sessionBadges: four })).join()).toMatch('sessionBadges 最多 3 个');
    expect(errors(raw({}, { sessionBadges: [{ id: 'pr', title: 'PR', view: 'nope' }] }))).toContain(
      '会话徽标不合法'
    );
    expect(errors(raw({}, { sessionBadges: [{ id: 'pr', title: 'x'.repeat(41) }] }))).toContain(
      '会话徽标不合法'
    );
    expect(
      errors(
        raw(
          {},
          {
            sessionBadges: [
              { id: 'pr', title: 'A' },
              { id: 'pr', title: 'B' },
            ],
          }
        )
      ).join()
    ).toMatch('会话徽标 重复');
  });

  it('需要 session.badge 权限和 main', () => {
    expect(errors(raw({ permissions: ['ui.view'] })).join()).toMatch('需要权限 session.badge');
    expect(errors(raw({ main: undefined })).join()).toMatch('sessionBadges 需要 main');
  });

  it('session.metadata 是可声明的权限', () => {
    expect(parse(raw({ permissions: ['session.badge', 'session.metadata', 'ui.view'] })).ok).toBe(
      true
    );
  });
});
