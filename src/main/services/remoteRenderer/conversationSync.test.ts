import { applyConversationsPatch, diffConversations } from '@shared/conversationsPatch';
import { IPC_CHANNELS } from '@shared/types/ipc';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { resyncConversationsState } from '../../../renderer/stores/sessions/remotePatch';

interface FakePeer {
  id: number;
  kind: 'main';
  sent: Array<Record<string, unknown>>;
  signals: string[];
  send: (channel: string, payload?: unknown) => void;
}

const peers = vi.hoisted(() => ({ local: null as unknown, remote: [] as unknown[] }));

vi.mock('../renderers', () => ({ localMainContents: () => peers.local }));
vi.mock('./senders', () => ({ remoteSenders: () => peers.remote }));

await import('./conversationSync');

let nextId = 1;
function peer(): FakePeer {
  const sent: Array<Record<string, unknown>> = [];
  const signals: string[] = [];
  return {
    id: nextId++,
    kind: 'main',
    sent,
    signals,
    send: (channel, payload) => {
      if (channel === IPC_CHANNELS.CONVERSATIONS_PATCH)
        sent.push(payload as Record<string, unknown>);
      else signals.push(channel);
    },
  };
}

type Row = Record<string, unknown>;
interface Blob {
  state: { conversations: Record<string, Row>; order: string[]; activeId: string | null };
  version: number;
}

const row = (id: string, extra: Row = {}): Row => ({ id, projectId: 'p', title: id, ...extra });
const blob = (conversations: Record<string, Row>, order: string[]): Blob => ({
  state: { conversations, order, activeId: order[0] ?? null },
  version: 3,
});
const insert = (id: string, order: string[]) => ({
  upserts: { [id]: { set: row(id), unset: [] } },
  removes: [],
  order,
});

let sync: typeof import('./conversationSync');
/** 本次加载的启动序号：读回拿到它，没确认过后续补丁的写回就带它 */
let boot = 0;

beforeEach(async () => {
  peers.local = null;
  peers.remote = [];
  vi.resetModules();
  sync = await import('./conversationSync');
  boot = sync.conversationsPatchSeq();
});

describe('会话账本', () => {
  it('远端读设置时去掉会话表：远端单独用 conversations:read 取，整份设置不必重复带上', () => {
    const key = sync.CONVERSATIONS_KEY;
    const settings = { 'enso-settings': { state: { a: 1 } }, [key]: { state: {} } };
    expect(sync.withoutConversations(settings)).toEqual({ 'enso-settings': { state: { a: 1 } } });
    expect(settings[key]).toBeDefined();
    expect(sync.withoutConversations(null)).toBeNull();
  });

  it('单主界面写回时 activeId 与 version 随写回落盘', () => {
    const desktop = peer();
    peers.local = desktop;
    const disk = blob({ a: row('a'), b: row('b') }, ['a', 'b']);
    sync.readConversationsFor(desktop, disk);
    const value = { ...disk, state: { ...disk.state, activeId: 'b' } };
    const merged = sync.mergeConversationsWrite(desktop, disk, value, boot) as Blob;
    expect(merged.state.activeId).toBe('b');

    const solo = peer();
    peers.local = solo;
    const first = sync.mergeConversationsWrite(solo, undefined, value, boot) as Blob;
    expect(first.version).toBe(3);
    expect(first.state.activeId).toBe('b');
  });

  it('多主界面时远端写回不改磁盘上的 activeId', () => {
    const desktop = peer();
    const phone = peer();
    peers.local = desktop;
    peers.remote = [phone];
    const disk = blob({ a: row('a'), b: row('b') }, ['a', 'b']);
    sync.readConversationsFor(phone, disk);
    const value = { ...disk, state: { ...disk.state, activeId: 'b' } };
    const merged = sync.mergeConversationsWrite(phone, disk, value, boot) as Blob;
    expect(merged.state.activeId).toBe('a');
  });

  it('Main 插入的行不会被 renderer 的旧值写回抹掉', () => {
    const desktop = peer();
    peers.local = desktop;
    const disk = blob({ a: row('a') }, ['a']);
    expect(sync.readConversationsFor(desktop, disk)).toEqual({ value: disk, seq: boot });

    const inserted = sync.applyMainConversationsPatch(disk, insert('m', ['m', 'a']));
    expect(desktop.sent).toEqual([{ ...insert('m', ['m', 'a']), seq: boot + 1 }]);

    expect(sync.mergeConversationsWrite(desktop, inserted, disk, boot)).toEqual(inserted);
  });

  it('先回放已确认的补丁再求差量，renderer 的删除才会落到磁盘', () => {
    const desktop = peer();
    peers.local = desktop;
    const disk = blob({ a: row('a') }, ['a']);
    sync.readConversationsFor(desktop, disk);
    const inserted = sync.applyMainConversationsPatch(disk, insert('m', ['m', 'a']));
    const acked = (desktop.sent[0] as { seq: number }).seq;

    const merged = sync.mergeConversationsWrite(desktop, inserted, disk, acked) as Blob;
    expect(merged.state.conversations).toEqual({ a: row('a') });
    expect(merged.state.order).toEqual(['a']);
  });

  it('两个主界面并发写入的结果与单端顺序写入一致', () => {
    const desktop = peer();
    const browser = peer();
    peers.local = desktop;
    peers.remote = [browser];
    const disk = blob({ a: row('a') }, ['a']);
    sync.readConversationsFor(desktop, disk);
    sync.readConversationsFor(browser, disk);
    const desktopValue = blob({ a: row('a'), d: row('d') }, ['d', 'a']);
    const browserValue = blob({ a: row('a'), r: row('r') }, ['r', 'a']);

    const afterDesktop = sync.mergeConversationsWrite(desktop, disk, desktopValue, boot);
    const afterBrowser = sync.mergeConversationsWrite(browser, afterDesktop, browserValue, boot);

    const sequential = applyConversationsPatch(
      applyConversationsPatch(disk, diffConversations(disk, desktopValue)),
      diffConversations(disk, browserValue)
    );
    expect(afterBrowser).toEqual(sequential);
    expect(Object.keys((afterBrowser as Blob).state.conversations).sort()).toEqual(['a', 'd', 'r']);
  });

  it('单主界面时只合并差量，Main 期间插入的行保留', () => {
    const desktop = peer();
    peers.local = desktop;
    const disk = blob({ a: row('a') }, ['a']);
    sync.readConversationsFor(desktop, disk);
    const inserted = sync.applyMainConversationsPatch(disk, insert('m', ['m', 'a']));

    const merged = sync.mergeConversationsWrite(
      desktop,
      inserted,
      blob({ a: row('a', { pinned: true }) }, ['a']),
      boot
    ) as Blob;
    expect(merged.state.conversations.m).toEqual(row('m'));
    expect(merged.state.conversations.a.pinned).toBe(true);
    expect(merged.state.order).toEqual(['m', 'a']);
  });

  it('conversations:read 重置账本，未确认的补丁不再回放', () => {
    const desktop = peer();
    peers.local = desktop;
    const disk = blob({ a: row('a') }, ['a']);
    sync.readConversationsFor(desktop, disk);
    const inserted = sync.applyMainConversationsPatch(disk, insert('m', ['m', 'a']));

    const reread = sync.readConversationsFor(desktop, inserted);
    expect(reread).toEqual({ value: inserted, seq: boot + 1 });

    const second = sync.applyMainConversationsPatch(inserted, insert('n', ['n', 'm', 'a']));
    expect(sync.mergeConversationsWrite(desktop, second, inserted, reread.seq)).toEqual(second);
  });

  it('settings:read 只在账本缺失时建账，不重置已有账本', () => {
    const desktop = peer();
    peers.local = desktop;
    const disk = blob({ a: row('a') }, ['a']);
    sync.readConversationsFor(desktop, disk);
    const inserted = sync.applyMainConversationsPatch(disk, insert('m', ['m', 'a']));

    sync.noteConversationsRead(desktop, inserted);
    const merged = sync.mergeConversationsWrite(desktop, inserted, disk, boot) as Blob;
    expect(merged.state.conversations.m).toEqual(row('m'));
  });

  it('写回合并后通知监听者，取消订阅后不再通知', () => {
    const desktop = peer();
    peers.local = desktop;
    const disk = blob({ a: row('a') }, ['a']);
    sync.readConversationsFor(desktop, disk);
    const seen: unknown[] = [];
    const off = sync.onConversationsMerged((patch) => seen.push(patch));

    const pinned = blob({ a: row('a', { pinned: true }) }, ['a']);
    sync.mergeConversationsWrite(desktop, disk, pinned, boot);
    expect(seen).toEqual([diffConversations(disk, pinned)]);

    off();
    sync.mergeConversationsWrite(desktop, pinned, disk, boot);
    expect(seen).toHaveLength(1);
  });

  it('多 renderer 时空写入不清空磁盘会话表，并要求写回方重读', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const desktop = peer();
    const browser = peer();
    peers.local = desktop;
    peers.remote = [browser];
    const disk = blob({ a: row('a') }, ['a']);
    sync.readConversationsFor(desktop, disk);
    sync.noteConversationsRead(browser, disk);

    const merged = sync.mergeConversationsWrite(browser, disk, blob({}, []), boot);

    expect(merged).toBe(disk);
    expect(desktop.sent).toEqual([]);
    expect(desktop.signals).toEqual([]);
    expect(browser.signals).toEqual([IPC_CHANNELS.CONVERSATIONS_RESYNC]);
    expect(String(warn.mock.calls[0]?.[0])).toContain('拒绝整表删除写入');
    warn.mockRestore();
  });

  it('P2：空表加 1 行的写回删光磁盘其余会话时同样拒收', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const desktop = peer();
    const browser = peer();
    peers.local = desktop;
    peers.remote = [browser];
    const disk = blob({ a: row('a'), b: row('b'), c: row('c') }, ['a', 'b', 'c']);
    sync.readConversationsFor(desktop, disk);
    sync.readConversationsFor(browser, disk);
    const seen: unknown[] = [];
    const off = sync.onConversationsMerged((patch) => seen.push(patch));

    const merged = sync.mergeConversationsWrite(browser, disk, blob({ x: row('x') }, ['x']), boot);
    off();

    expect(merged).toBe(disk);
    expect(desktop.sent).toEqual([]);
    expect(seen).toEqual([]);
    expect(browser.signals).toEqual([IPC_CHANNELS.CONVERSATIONS_RESYNC]);

    // 重读后基线是磁盘值，同一行再写回只追加 x
    sync.readConversationsFor(browser, disk);
    const resynced = blob({ a: row('a'), b: row('b'), c: row('c'), x: row('x') }, [
      'x',
      'a',
      'b',
      'c',
    ]);
    const after = sync.mergeConversationsWrite(browser, disk, resynced, boot) as Blob;
    expect(Object.keys(after.state.conversations).sort()).toEqual(['a', 'b', 'c', 'x']);
    warn.mockRestore();
  });

  it('结构不合法的写回拒收', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const desktop = peer();
    peers.local = desktop;
    const disk = blob({ a: row('a') }, ['a']);
    sync.readConversationsFor(desktop, disk);

    expect(sync.mergeConversationsWrite(desktop, disk, { version: 3 }, 0)).toBe(disk);
    expect(sync.mergeConversationsWrite(desktop, disk, 'oops', 0)).toBe(disk);
    expect(sync.mergeConversationsWrite(desktop, disk, { state: { conversations: {} } }, 0)).toBe(
      disk
    );
    expect(desktop.signals).toHaveLength(3);
    warn.mockRestore();
  });

  it('只删部分会话的写回照常合并', () => {
    const desktop = peer();
    peers.local = desktop;
    const disk = blob({ a: row('a'), b: row('b') }, ['a', 'b']);
    sync.readConversationsFor(desktop, disk);

    const merged = sync.mergeConversationsWrite(desktop, disk, blob({ b: row('b') }, ['b']), boot);
    expect((merged as Blob).state.order).toEqual(['b']);
    expect(desktop.signals).toEqual([]);
  });

  it('P1：Main 先按 id 删掉最后一个会话，随后的空表写回落盘为空且无幽灵行', () => {
    const desktop = peer();
    peers.local = desktop;
    const disk = blob({ a: row('a') }, ['a']);
    sync.readConversationsFor(desktop, disk);

    const removed = sync.applyMainConversationsPatch(disk, { upserts: {}, removes: ['a'] });
    const merged = sync.mergeConversationsWrite(desktop, removed, blob({}, []), boot) as Blob;

    expect(merged.state.conversations).toEqual({});
    expect(merged.state.order).toEqual([]);
    expect(desktop.signals).toEqual([]);
  });

  it('P3：空基线下 Main 插入未确认、settings 重读后写回，两行都保留', () => {
    const desktop = peer();
    peers.local = desktop;
    const empty = blob({}, []);
    sync.noteConversationsRead(desktop, empty);
    const inserted = sync.applyMainConversationsPatch(empty, insert('m', ['m']));

    sync.noteConversationsRead(desktop, inserted);
    const merged = sync.mergeConversationsWrite(
      desktop,
      inserted,
      blob({ r: row('r') }, ['r']),
      boot
    ) as Blob;

    expect(merged.state.order).toEqual(['m', 'r']);
    expect(Object.keys(merged.state.conversations).sort()).toEqual(['m', 'r']);
  });

  it('写入 undefined 删除整个键', () => {
    const desktop = peer();
    peers.local = desktop;
    const disk = blob({ a: row('a') }, ['a']);
    sync.readConversationsFor(desktop, disk);

    expect(sync.mergeConversationsWrite(desktop, disk, undefined, 0)).toBeUndefined();
    expect(desktop.signals).toEqual([]);
  });
});

describe('远端旧缓存回写已清除的 goal', () => {
  const goal = { text: 'ship it', status: 'active', autoTurns: 0, noProgressRuns: 0 };

  it('iframe 重建用旧缓存乐观水合、校对后 resync 再写回：Main 已清掉的 goal 不会回到磁盘', () => {
    const desktop = peer();
    const remote = peer();
    peers.local = desktop;
    peers.remote = [remote];
    const created = blob({ c1: row('c1', { driver: 'main', goal }) }, ['c1']);
    // 远端页面整份读过一次：页面缓存里留着这份带 goal 的会话表
    const cachedRead = sync.readConversationsFor(remote, created);

    // goal_complete 被接受：Main 清掉 goal 并推补丁；远端 iframe 正在重建，没收到
    const cleared = sync.applyMainConversationsPatch(created, {
      upserts: { c1: { set: {}, unset: ['goal'] } },
      removes: [],
    });
    expect((cleared as Blob).state.conversations.c1).not.toHaveProperty('goal');

    // 重建后先用缓存水合，后台校对读到新值，触发 resync 重读并对齐内存
    const memory = { ...(cachedRead.value as Blob).state };
    const verified = sync.readConversationsFor(remote, cleared);
    const resynced = resyncConversationsState(memory, verified.value);

    // 远端随后任何一次写回都带着它的内存
    const pushed = desktop.sent.length;
    const written = sync.mergeConversationsWrite(
      remote,
      cleared,
      { state: resynced, version: 3 },
      verified.seq
    ) as Blob;

    expect(written.state.conversations.c1).not.toHaveProperty('goal');
    expect(desktop.sent.slice(pushed).some((patch) => JSON.stringify(patch).includes('goal'))).toBe(
      false
    );
  });

  it('派出会话的 goal 只认 Main：写回里的 goal 差量丢弃，并给写回方推回磁盘值', () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const desktop = peer();
    const remote = peer();
    peers.local = desktop;
    peers.remote = [remote];
    const disk = blob({ c1: row('c1', { driver: 'main' }), d: row('d') }, ['c1', 'd']);
    const { seq } = sync.readConversationsFor(remote, disk);

    // 旧内存：派出会话带着已清掉的 goal，同时改了标题；普通会话也设了 goal
    const stale = blob(
      { c1: row('c1', { driver: 'main', goal, title: 'renamed' }), d: row('d', { goal }) },
      ['c1', 'd']
    );
    const written = sync.mergeConversationsWrite(remote, disk, stale, seq) as Blob;

    expect(written.state.conversations.c1).not.toHaveProperty('goal');
    expect(written.state.conversations.c1.title).toBe('renamed');
    expect(written.state.conversations.d.goal).toEqual(goal);
    expect(remote.sent).toEqual([
      { upserts: { c1: { set: {}, unset: ['goal'] } }, removes: [], seq: boot + 1 },
    ]);
    expect(desktop.sent).toHaveLength(1);
    expect(JSON.stringify(desktop.sent[0].upserts)).not.toContain('"c1":{"set":{"goal"');
    expect(String(info.mock.calls[0]?.[0])).toContain(`sender=${remote.id}`);
    expect(String(info.mock.calls[0]?.[0])).toContain('ids=c1');

    // 写回方应用并确认纠正补丁后，内存与磁盘一致，再写回不再带 goal 差量，也不再记日志
    info.mockClear();
    const corrected = blob(
      { c1: row('c1', { driver: 'main', title: 'renamed' }), d: row('d', { goal }) },
      ['c1', 'd']
    );
    const again = sync.mergeConversationsWrite(remote, written, corrected, boot + 1) as Blob;
    expect(again.state.conversations.c1).not.toHaveProperty('goal');
    expect(again).toEqual(written);
    expect(info).not.toHaveBeenCalled();
    info.mockRestore();
  });

  it('派出会话行上 Main 设的 goal 不会被写回删掉，写回方被推回磁盘上的 goal', () => {
    vi.spyOn(console, 'info').mockImplementation(() => {});
    const remote = peer();
    peers.remote = [remote];
    const disk = blob({ c1: row('c1', { driver: 'main', goal }) }, ['c1']);
    const { seq } = sync.readConversationsFor(remote, disk);
    const written = sync.mergeConversationsWrite(
      remote,
      disk,
      blob({ c1: row('c1', { driver: 'main' }) }, ['c1']),
      seq
    ) as Blob;
    expect(written.state.conversations.c1.goal).toEqual(goal);
    expect(remote.sent).toEqual([
      { upserts: { c1: { set: { goal }, unset: [] } }, removes: [], seq: boot + 1 },
    ]);
    vi.restoreAllMocks();
  });

  it('写回改了派出会话的排队条数时记一条 info，带 sender 与序号', () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const remote = peer();
    peers.remote = [remote];
    const disk = blob({ c1: row('c1', { driver: 'main' }) }, ['c1']);
    const { seq } = sync.readConversationsFor(remote, disk);
    const queued = [{ id: 'q1', text: 'next' }];
    const written = sync.mergeConversationsWrite(
      remote,
      disk,
      blob({ c1: row('c1', { driver: 'main', queuedMessages: queued }) }, ['c1']),
      seq
    ) as Blob;
    expect(written.state.conversations.c1.queuedMessages).toEqual(queued);
    expect(info).toHaveBeenCalledTimes(1);
    expect(String(info.mock.calls[0]?.[0])).toMatch(
      new RegExp(`sender=${remote.id} ack=${seq} seq=${seq} id=c1 0→1`)
    );
    info.mockRestore();
  });
});

describe('补丁序号带启动周期', () => {
  const disk = blob({ a: row('a') }, ['a']);
  const renamed = blob({ a: row('a', { title: 'renamed' }) }, ['a']);

  it.each([
    ['旧周期或乐观水合清零的确认号', () => 0],
    ['低于本次启动起点的确认号', () => boot - 1],
    ['大于已发出最大序号的确认号', () => boot + 1],
  ])('%s的写回拒收，磁盘不动并要求整份重读', (_label, ack) => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const remote = peer();
    const desktop = peer();
    peers.local = desktop;
    peers.remote = [remote];
    sync.readConversationsFor(remote, disk);

    expect(sync.mergeConversationsWrite(remote, disk, renamed, ack())).toBe(disk);
    expect(remote.signals).toEqual([IPC_CHANNELS.CONVERSATIONS_RESYNC]);
    expect(desktop.sent).toEqual([]);
    expect(String(info.mock.calls[0]?.[0])).toContain(`sender=${remote.id} ack=${ack()}`);
    info.mockRestore();
  });

  it('Main 重启后序号接着变大：远端拿着上个周期的高确认号也不会丢新补丁，旧确认号的写回被拒', async () => {
    const remote = peer();
    peers.remote = [remote];
    for (let i = 0; i < 5; i++) {
      sync.applyMainConversationsPatch(disk, insert(`m${i}`, [`m${i}`, 'a']));
    }
    const lastOfOldBoot = (remote.sent.at(-1) as { seq: number }).seq;

    vi.useFakeTimers({ now: Date.now() + 1 });
    vi.resetModules();
    const restarted = await import('./conversationSync');
    vi.useRealTimers();
    const fresh = peer();
    peers.remote = [fresh];
    restarted.applyMainConversationsPatch(disk, insert('n', ['n', 'a']));
    expect((fresh.sent[0] as { seq: number }).seq).toBeGreaterThan(lastOfOldBoot);

    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    expect(restarted.mergeConversationsWrite(fresh, disk, renamed, lastOfOldBoot)).toBe(disk);
    expect(fresh.signals).toEqual([IPC_CHANNELS.CONVERSATIONS_RESYNC]);
    info.mockRestore();
  });

  it('未确认补丁累积超过 200 条时清空账本并触发 CONVERSATIONS_RESYNC', () => {
    const remote = peer();
    peers.remote = [remote];
    const base = blob({ a: row('a') }, ['a']);
    sync.readConversationsFor(remote, base);
    let current: unknown = base;
    for (let i = 0; i < 201; i++) {
      current = sync.applyMainConversationsPatch(current, insert(`m${i}`, [`m${i}`, 'a']));
    }
    expect(remote.sent).toHaveLength(200);
    expect(remote.signals).toEqual([IPC_CHANNELS.CONVERSATIONS_RESYNC]);
  });

  it('账本溢出后、重读之前的旧写回拒收：不会把未送达的 Main 补丁当成本端删除', () => {
    const remote = peer();
    peers.remote = [remote];
    const base = blob({ a: row('a') }, ['a']);
    sync.readConversationsFor(remote, base);
    let current: unknown = base;
    for (let i = 0; i < 201; i++) {
      current = sync.applyMainConversationsPatch(current, insert(`m${i}`, [`m${i}`, 'a']));
    }
    const acked = (remote.sent.at(-1) as { seq: number }).seq;
    // 远端应用完收到的 200 条后写回，但它从没见过第 201 条（m200）
    const remoteView = applyConversationsPatch(base, {
      upserts: Object.fromEntries(
        Array.from({ length: 200 }, (_, i) => [`m${i}`, { set: row(`m${i}`), unset: [] }])
      ),
      removes: [],
    });
    remote.signals.length = 0;
    const merged = sync.mergeConversationsWrite(remote, current, remoteView, acked) as Blob;
    expect(merged.state.conversations.m200).toEqual(row('m200'));
    expect(remote.signals).toEqual([IPC_CHANNELS.CONVERSATIONS_RESYNC]);

    // 重读后账本恢复，正常写回照常合并
    sync.readConversationsFor(remote, current);
    const seq = sync.conversationsPatchSeq();
    const edited = applyConversationsPatch(current, {
      upserts: { a: { set: { title: 'A2' }, unset: [] } },
      removes: [],
    });
    const after = sync.mergeConversationsWrite(remote, current, edited, seq) as Blob;
    expect(after.state.conversations.a?.title).toBe('A2');
    expect(after.state.conversations.m200).toEqual(row('m200'));
  });
});
