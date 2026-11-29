import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ExtensionPluginManifest } from '@shared/extensionPlugins/manifest';
import { projectSessionBadges } from '@shared/extensionPlugins/sessionBadges';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type GateDeps, PluginHostGate } from './gate';
import { SessionBadgeBoard } from './sessionBadges';
import { SessionMetadataStore } from './sessionMetadata';

const manifest = (
  permissions: ExtensionPluginManifest['permissions']
): ExtensionPluginManifest => ({
  schemaVersion: 1,
  id: 'a.b',
  name: 'A',
  version: '1',
  description: '',
  main: 'main.js',
  permissions,
  fs: { read: [], write: [] },
  net: { domains: [] },
  mcp: { tools: [] },
  resident: false,
  env: [],
  interop: { call: [] },
  contributes: {
    agentTools: [],
    commands: [],
    views: [],
    fileViewers: [],
    statusItems: [],
    triggers: [],
    skills: [],
    mcpServers: [],
    workflows: [],
    methods: [],
    configuration: [],
    presets: [],
    agentTypes: [],
    events: [],
    schedules: [],
    themes: [],
    exports: [],
    sessionBadges: [{ id: 'pr', title: 'PR' }],
    dynamic: { tools: 0, commands: 0 },
  },
});

const session = (id: string) => ({ id, title: id, updatedAt: 0, state: 'idle' as const });

let root: string;
let permissions: ExtensionPluginManifest['permissions'];
let board: SessionBadgeBoard;
let gate: PluginHostGate;
let now = 1000;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'badge-gate-'));
  permissions = ['session.badge', 'session.metadata'];
  board = new SessionBadgeBoard();
  now = 1000;
  const metadata = new SessionMetadataStore(root);
  const deps: GateDeps = {
    manifest: (id) => (id === 'a.b' ? manifest(permissions) : null),
    fetch: vi.fn(),
    notify: () => true,
    composer: vi.fn(),
    config: () => ({}),
    mcpTools: vi.fn(),
    mcpCall: vi.fn(),
    now: () => now,
    sessions: {
      list: (origin) => (origin.startsWith('s1') ? [session('s1'), session('s2')] : []),
      listAll: () => [session('s1'), session('s2'), session('other-project')],
    },
    sessionBadges: (pluginId, updates) => board.apply(pluginId, updates),
    sessionMetadata: metadata,
  };
  gate = new PluginHostGate(deps);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const call = (sessionId = 's1::cw-1') =>
  gate.invocations.create({ pluginId: 'a.b', sessionId, projectRoot: null, gesture: false });
const badges = () =>
  projectSessionBadges(board.view, (id) => (id === 'a.b' ? manifest(permissions) : null));
const set = (sessionId: string, inv?: string) =>
  gate.handle(
    'a.b',
    'session.setBadges',
    { updates: [{ sessionId, id: 'pr', badge: { count: 2 } }] },
    inv
  );

describe('session.setBadges', () => {
  it('发起会话（含子会话）不需要读会话权限', async () => {
    await expect(set('s1', call())).resolves.toBeNull();
    expect(Object.keys(badges())).toEqual(['s1']);
  });

  it('没有 session.badge 时拒绝', async () => {
    permissions = ['session.metadata'];
    await expect(set('s1', call())).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
  });

  it('别的会话要在可见范围里，否则整批 NOT_FOUND', async () => {
    await expect(set('s2', call())).rejects.toMatchObject({ code: 'NOT_FOUND' });
    permissions = ['session.badge', 'session.read'];
    await expect(set('s2', call())).resolves.toBeNull();
    await expect(set('other-project', call())).rejects.toMatchObject({ code: 'NOT_FOUND' });
    // 常驻进程不在调用里：只有 readAll 能挂
    await expect(set('s2')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    permissions = ['session.badge', 'session.readAll'];
    await expect(set('other-project')).resolves.toBeNull();
    expect(Object.keys(badges()).sort()).toEqual(['other-project', 's2']);
  });

  it('清掉不看范围', async () => {
    await set('s1', call());
    await expect(
      gate.handle(
        'a.b',
        'session.setBadges',
        { updates: [{ sessionId: 's1', id: 'pr', badge: null }] },
        undefined
      )
    ).resolves.toBeNull();
    expect(badges()).toEqual({});
  });

  it('坏入参报 INVALID_ARGS，和侧栏事件共用每秒 20 次', async () => {
    await expect(
      gate.handle(
        'a.b',
        'session.setBadges',
        { updates: [{ sessionId: 's1', id: 'nope', badge: null }] },
        call()
      )
    ).rejects.toMatchObject({ code: 'INVALID_ARGS' });
    for (let i = 0; i < 20; i += 1) await set('s1', call());
    await expect(set('s1', call())).rejects.toMatchObject({ code: 'RATE_LIMITED' });
    now += 1001;
    await expect(set('s1', call())).resolves.toBeNull();
  });
});

describe('SessionBadgeBoard', () => {
  const badge = { count: 1, tone: 'neutral' as const };
  it('每插件最多 500 个会话，超出整批拒绝且不改动', () => {
    const updates = Array.from({ length: 50 }, (_, i) => ({ sessionId: `s${i}`, id: 'pr', badge }));
    for (let batch = 0; batch < 10; batch += 1)
      expect(
        board.apply(
          'a.b',
          updates.map((u) => ({ ...u, sessionId: `${u.sessionId}-${batch}` }))
        ).ok
      ).toBe(true);
    const over = board.apply('a.b', [{ sessionId: 'new', id: 'pr', badge }]);
    expect(over).toMatchObject({ ok: false });
    expect(board.view.get('a.b')?.has('new')).toBe(false);
    expect(
      board.apply('a.b', [{ sessionId: 's0-0', id: 'pr', badge: { ...badge, count: 9 } }]).ok
    ).toBe(true);
    expect(board.apply('other.plugin', [{ sessionId: 'new', id: 'pr', badge }]).ok).toBe(true);
  });

  it('内容没变不算变化；清插件、删会话', () => {
    expect(board.apply('a.b', [{ sessionId: 's1', id: 'pr', badge }])).toEqual({
      ok: true,
      changed: true,
    });
    expect(board.apply('a.b', [{ sessionId: 's1', id: 'pr', badge }])).toEqual({
      ok: true,
      changed: false,
    });
    expect(board.apply('a.b', [{ sessionId: 's9', id: 'pr', badge: null }])).toEqual({
      ok: true,
      changed: false,
    });
    board.apply('c.d', [
      { sessionId: 's1', id: 'pr', badge },
      { sessionId: 's2', id: 'pr', badge },
    ]);
    expect(board.forgetSession('s1')).toBe(true);
    expect([...board.view.keys()]).toEqual(['c.d']);
    expect(board.clearPlugin('c.d')).toBe(true);
    expect(board.view.size).toBe(0);
  });
});

describe('会话元数据接口', () => {
  const meta = (api: 'session.getMetadata' | 'session.setMetadata', args: object, inv?: string) =>
    gate.handle('a.b', api, args, inv);

  it('读写发起会话，list 只列本插件', async () => {
    await expect(
      meta('session.setMetadata', { sessionId: 's1', value: { n: 1 } }, call())
    ).resolves.toBeNull();
    await expect(meta('session.getMetadata', { sessionId: 's1::cw-1' }, call())).resolves.toEqual({
      n: 1,
    });
    await expect(gate.handle('a.b', 'session.listMetadata', {}, undefined)).resolves.toEqual({
      s1: { n: 1 },
    });
  });

  it('没有 session.metadata 时拒绝', async () => {
    permissions = ['session.badge'];
    await expect(meta('session.getMetadata', { sessionId: 's1' }, call())).rejects.toMatchObject({
      code: 'PERMISSION_DENIED',
    });
    await expect(gate.handle('a.b', 'session.listMetadata', {}, undefined)).rejects.toMatchObject({
      code: 'PERMISSION_DENIED',
    });
  });

  it('不可见会话 NOT_FOUND，删除不看范围，缺 value 与超限分别报错', async () => {
    await expect(meta('session.getMetadata', { sessionId: 's2' }, call())).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    await expect(meta('session.setMetadata', { sessionId: 's2', value: 1 })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    await expect(meta('session.setMetadata', { sessionId: 's2', value: null })).resolves.toBeNull();
    await expect(meta('session.setMetadata', { sessionId: 's1' }, call())).rejects.toMatchObject({
      code: 'INVALID_ARGS',
    });
    await expect(
      meta('session.setMetadata', { sessionId: 's1', value: 'x'.repeat(9000) }, call())
    ).rejects.toMatchObject({ code: 'TOO_LARGE' });
    await expect(meta('session.getMetadata', { sessionId: 7 }, call())).rejects.toMatchObject({
      code: 'INVALID_ARGS',
    });
  });

  it('写入限速每秒 20 次，读取不限', async () => {
    for (let i = 0; i < 20; i += 1)
      await meta('session.setMetadata', { sessionId: 's1', value: i }, call());
    await expect(
      meta('session.setMetadata', { sessionId: 's1', value: 99 }, call())
    ).rejects.toMatchObject({ code: 'RATE_LIMITED' });
    await expect(meta('session.getMetadata', { sessionId: 's1' }, call())).resolves.toBe(19);
    now += 1001;
    await expect(
      meta('session.setMetadata', { sessionId: 's1', value: 99 }, call())
    ).resolves.toBeNull();
  });
});
