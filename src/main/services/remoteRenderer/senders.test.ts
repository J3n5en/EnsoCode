import { decodeRemoteValue, type HostToRemote } from '@enso/pair';
import { UPSERT_MARK, UpsertDecoder } from '@shared/remoteDelta';
import { OVERVIEW_TAIL_MESSAGES, SNAPSHOT_TAIL_MESSAGES } from '@shared/snapshotTail';
import { describe, expect, it, vi } from 'vitest';
import {
  addRemoteSender,
  primeSecretaryRereads,
  RemoteSender,
  remoteLeaderId,
  remoteSenders,
  SECRETARY_COALESCE_MS,
  SETTINGS_COALESCE_MS,
  STREAM_COALESCE_MS,
  staleRemoteSenders,
} from './senders';

const seqs = (frames: HostToRemote[]) => frames.map((frame) => (frame as { seq?: number }).seq);

function setup(limits?: { maxFrames?: number; maxBytes?: number }) {
  const first: HostToRemote[] = [];
  const sender = new RemoteSender('pair', 'cid', 'main', (frame) => first.push(frame), limits);
  return { sender, first };
}

describe('RemoteSender seq replay', () => {
  it('numbers every frame so the browser can apply them in order', () => {
    const { sender, first } = setup();
    sender.send('a');
    sender.post({ type: 'rpc-result', cid: 'cid', id: 1, ok: true, data: null });
    expect(seqs(first)).toEqual([1, 2]);
  });

  it('replays frames lost on a link the host still thought was alive', () => {
    const { sender } = setup();
    sender.send('a');
    sender.send('b');
    sender.send('c');
    const next: HostToRemote[] = [];
    // 浏览器只收到了 seq 1，其余落进了已死的链路
    expect(sender.resume((frame) => next.push(frame), 1)).toBe(true);
    expect(seqs(next)).toEqual([2, 3]);
  });

  it('续上时先让调用方回 ready 再补发：慢链路上 ready 不排在几 MB 重放后面', () => {
    const { sender } = setup();
    sender.send('a');
    sender.send('b');
    const order: string[] = [];
    const resumed = sender.resume(
      (frame) => order.push(`seq${(frame as { seq?: number }).seq}`),
      0,
      () => order.push('ready')
    );
    expect(resumed).toBe(true);
    expect(order).toEqual(['ready', 'seq1', 'seq2']);
    const rejected: string[] = [];
    expect(
      sender.resume(
        () => {},
        9,
        () => rejected.push('ready')
      )
    ).toBe(false);
    expect(rejected).toEqual([]);
  });

  it('keeps buffering while suspended and replays after the browser position', () => {
    const { sender, first } = setup();
    sender.send('a');
    sender.suspend();
    sender.send('b');
    expect(seqs(first)).toEqual([1]);
    const next: HostToRemote[] = [];
    expect(sender.resume((frame) => next.push(frame), 1)).toBe(true);
    expect(seqs(next)).toEqual([2]);
  });

  it('old browsers without seq still get what was buffered while suspended', () => {
    const { sender } = setup();
    sender.send('a');
    sender.suspend();
    sender.send('b');
    const next: HostToRemote[] = [];
    expect(sender.resume((frame) => next.push(frame))).toBe(true);
    expect(seqs(next)).toEqual([2]);
  });

  it('cannot resume once frames the browser needs were evicted', () => {
    const { sender } = setup({ maxFrames: 2 });
    for (const ch of ['a', 'b', 'c']) sender.send(ch);
    expect(sender.resume(() => {}, 0)).toBe(false);
    expect(sender.resume(() => {}, 1)).toBe(true);
  });

  it('evicts by size too', () => {
    const { sender } = setup({ maxBytes: 200 });
    sender.send('x', 'a'.repeat(150));
    sender.send('y', 'b'.repeat(150));
    expect(sender.resume(() => {}, 0)).toBe(false);
    expect(sender.resume(() => {}, 1)).toBe(true);
  });

  it('rejects a browser that claims frames the host never sent', () => {
    const { sender } = setup();
    sender.send('a');
    expect(sender.resume(() => {}, 5)).toBe(false);
  });
});

describe('RemoteSender request dedupe', () => {
  it('accepts each request id once so resent invokes do not run twice', () => {
    const { sender } = setup();
    expect(sender.accept(1)).toBe(true);
    expect(sender.accept(1)).toBe(false);
    expect(sender.accept(2)).toBe(true);
    expect(sender.accept(undefined)).toBe(true);
    expect(sender.accept(undefined)).toBe(true);
  });
});

describe('staleRemoteSenders', () => {
  it('finds renderers left behind by an earlier page of the same device', () => {
    const make = (pairId: string, cid: string, page?: string) => {
      const sender = new RemoteSender(pairId, cid, 'main', () => {});
      sender.page = page;
      addRemoteSender(sender);
      return sender;
    };
    const old = make('stale-pair', 'old', 'page-1');
    const current = make('stale-pair', 'cur', 'page-2');
    const legacy = make('stale-pair', 'legacy');
    const other = make('stale-other', 'x', 'page-1');
    // 中继每个配对只容一个手机连接：新页面接入后，旧页面的 renderer 不可能还活着
    expect(staleRemoteSenders('stale-pair', 'page-2')).toEqual([old]);
    expect(staleRemoteSenders('stale-pair', undefined)).toEqual([]);
    for (const sender of [old, current, legacy, other]) sender.destroy();
  });
});

describe('RemoteSender streaming coalesce', () => {
  const upsert = (index: number, seq: number, text: string) => ({
    type: 'message-upsert',
    identity: { sessionId: 's1', generation: 'g1' },
    seq,
    index,
    message: { text },
  });
  const events = (frames: HostToRemote[]) =>
    frames.map((frame) => {
      const [event] = decodeRemoteValue<[{ type: string; seq: number }]>(
        (frame as { args: unknown }).args
      );
      return `${event.type}#${event.seq}`;
    });

  it('keeps only the latest body per streaming message and flushes before other events', () => {
    vi.useFakeTimers();
    try {
      const { sender, first } = setup();
      sender.send('agent:event', upsert(0, 1, 'a'));
      sender.send('agent:event', upsert(1, 2, 'b'));
      sender.send('agent:event', upsert(0, 3, 'ab'));
      expect(first).toHaveLength(0);
      // 其它事件不能越过尚未发出的正文：先冲刷，per-session seq 仍递增
      sender.send('agent:event', { type: 'status', identity: { sessionId: 's1' }, seq: 4 });
      expect(events(first)).toEqual(['message-upsert#2', 'message-upsert#3', 'status#4']);

      sender.send('agent:event', upsert(1, 5, 'bc'));
      sender.send('agent:event', upsert(1, 6, 'bcd'));
      vi.advanceTimersByTime(STREAM_COALESCE_MS);
      expect(events(first).slice(3)).toEqual(['message-upsert#6']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('later frames of the same message carry only the delta; the browser rebuilds the body', () => {
    vi.useFakeTimers();
    try {
      const { sender, first } = setup();
      const head = 'streamed text '.repeat(30);
      for (const [seq, text] of [
        [1, head],
        [2, `${head}more`],
        [3, `${head}more!`],
      ] as const) {
        sender.send('agent:event', upsert(0, seq, text));
        vi.advanceTimersByTime(STREAM_COALESCE_MS);
      }
      const raw = first.map((f) => (f as { args: Record<string, unknown>[] }).args[0]);
      expect(raw[0]?.message).toEqual({ text: head });
      expect(raw[2]?.message).toBeUndefined();
      expect(JSON.stringify(raw[2]).length).toBeLessThan(300);
      const decoder = new UpsertDecoder();
      expect(raw.map((e) => decoder.decode(e?.[UPSERT_MARK], e?.message))).toEqual([
        { text: head },
        { text: `${head}more` },
        { text: `${head}more!` },
      ]);

      // 浏览器丢了基线：reset 后下一帧整条
      sender.resetUpserts();
      sender.send('agent:event', upsert(0, 4, `${head}more!?`));
      vi.advanceTimersByTime(STREAM_COALESCE_MS);
      const last = (first.at(-1) as { args: Record<string, unknown>[] }).args[0];
      expect(new UpsertDecoder().decode(last?.[UPSERT_MARK], last?.message)).toEqual({
        text: `${head}more!?`,
      });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('RemoteSender snapshot trimming', () => {
  const message = (i: number) => ({ role: 'user', content: `m${i} ${'x'.repeat(50)}` });
  const snapshot = (count: number, extra: Record<string, unknown> = {}) => ({
    type: 'snapshot',
    partial: true,
    sessionId: 's1',
    sessions: [
      {
        identity: { sessionId: 's1' },
        status: 'idle',
        messages: Array.from({ length: count }, (_, i) => message(i)),
        commands: [],
      },
    ],
    ...extra,
  });
  const delivered = (frames: HostToRemote[]) =>
    frames.map(
      (frame) =>
        decodeRemoteValue<
          [{ sessions: { baseIndex?: number; messages: { content: string }[] }[] }]
        >((frame as { args: unknown }).args)[0]
    );

  it('sends only the recent tail of long histories; older pages load on scroll', () => {
    const { sender, first } = setup();
    sender.send('agent:event', snapshot(SNAPSHOT_TAIL_MESSAGES + 40));
    const [event] = delivered(first);
    const session = event?.sessions[0];
    expect(session?.baseIndex).toBe(40);
    expect(session?.messages).toHaveLength(SNAPSHOT_TAIL_MESSAGES);
    expect(session?.messages[0]?.content.startsWith('m40 ')).toBe(true);
  });

  it('keeps plugin-injected custom messages and their source in the tail and message upserts', () => {
    const { sender, first } = setup();
    const injected = {
      role: 'custom',
      content: [{ type: 'text', text: 'hello there' }],
      pluginSource: { pluginId: 'test.notify', pluginName: 'Notifier' },
    };
    const base = snapshot(SNAPSHOT_TAIL_MESSAGES + 3);
    base.sessions[0]?.messages.push(injected as never);
    sender.send('agent:event', base);
    const [event] = delivered(first);
    expect(event?.sessions[0]?.messages.at(-1)).toEqual(injected);
    sender.send('agent:event', {
      type: 'message-upsert',
      identity: { sessionId: 's1' },
      seq: 9,
      index: 5,
      message: injected,
    });
    sender.send('agent:event', { type: 'status', identity: { sessionId: 's1' }, seq: 10 });
    const upsert = decodeRemoteValue<[{ message: unknown }]>(
      (first.at(-2) as { args: unknown }).args
    )[0];
    expect(upsert?.message).toEqual(injected);
  });

  it('skips the deferred full resume snapshot when its tail matches the one just sent', () => {
    const { sender, first } = setup();
    const full = snapshot(SNAPSHOT_TAIL_MESSAGES + 40, { resumeFull: true });
    const tail = structuredClone(full);
    delete (tail as { resumeFull?: boolean }).resumeFull;
    // worker 的尾窗：baseIndex 紧跟 messages，与裁剪全量后的字段顺序不同
    const { identity, status, messages, commands } = tail.sessions[0] as never as Record<
      string,
      unknown[]
    >;
    tail.sessions[0] = {
      identity,
      status,
      messages: messages.slice(40),
      baseIndex: 40,
      commands,
    } as never;
    sender.send('agent:event', tail);
    sender.send('agent:event', full);
    expect(first).toHaveLength(1);
  });

  it('skips it even when the worker tail window starts elsewhere (raw vs projected budget)', () => {
    const { sender, first } = setup();
    const full = snapshot(SNAPSHOT_TAIL_MESSAGES + 40, { resumeFull: true });
    const tail = structuredClone(full);
    delete (tail as { resumeFull?: boolean }).resumeFull;
    const s0 = tail.sessions[0] as { messages: unknown[]; baseIndex?: number };
    s0.messages = s0.messages.slice(70);
    s0.baseIndex = 70;
    sender.send('agent:event', tail);
    sender.send('agent:event', full);
    expect(first).toHaveLength(1);
  });

  it('still sends the full resume snapshot when it differs, and never dedupes ordinary snapshots', () => {
    const { sender, first } = setup();
    sender.send('agent:event', snapshot(10));
    sender.send('agent:event', snapshot(11, { resumeFull: true }));
    sender.send('agent:event', snapshot(11));
    sender.send('agent:event', snapshot(11));
    expect(first).toHaveLength(4);
  });

  it('全量概览快照每个会话只带最近几条：打开会话时另要定向快照补齐', () => {
    const { sender, first } = setup();
    const overview = snapshot(SNAPSHOT_TAIL_MESSAGES + 40);
    delete (overview as { partial?: boolean }).partial;
    delete (overview as { sessionId?: string }).sessionId;
    sender.send('agent:event', overview);
    const session = delivered(first)[0]?.sessions[0];
    expect(session?.messages).toHaveLength(OVERVIEW_TAIL_MESSAGES);
    expect(session?.baseIndex).toBe(SNAPSHOT_TAIL_MESSAGES + 40 - OVERVIEW_TAIL_MESSAGES);
    expect(session?.messages.at(-1)?.content.startsWith(`m${SNAPSHOT_TAIL_MESSAGES + 39} `)).toBe(
      true
    );
  });

  it('尾窗外工具批次标签不随快照下发；其它自定义条目和尾窗内的标签保留', () => {
    const { sender, first } = setup();
    const count = SNAPSHOT_TAIL_MESSAGES + 40;
    const event = snapshot(count);
    const session = event.sessions[0] as {
      messages: unknown[];
      customEntries?: unknown[];
      toolFileChanges?: Record<string, unknown>;
    };
    session.messages[5] = { role: 'assistant', content: [{ type: 'toolCall', id: 'old' }] };
    session.messages[count - 2] = {
      role: 'assistant',
      content: [{ type: 'toolCall', id: 'recent' }],
    };
    const nudge = { kind: 'task-wrap-up-nudge', count: 1, at: 1 };
    session.customEntries = [
      { kind: 'tool-batch-label', callId: 'old', label: 'old', at: 1 },
      nudge,
      { kind: 'tool-batch-label', callId: 'recent', label: 'recent', at: 2 },
    ];
    session.toolFileChanges = {
      old: [{ path: 'old.ts', oldText: 'a', newText: 'b', type: 'update' }],
      recent: [{ path: 'recent.ts', oldText: 'a', newText: 'b', type: 'update' }],
    };
    sender.send('agent:event', event);
    const out = decodeRemoteValue<
      [{ sessions: { customEntries?: unknown[]; toolFileChanges?: Record<string, unknown> }[] }]
    >((first[0] as { args: unknown }).args)[0];
    expect(out.sessions[0]?.customEntries).toEqual([
      nudge,
      { kind: 'tool-batch-label', callId: 'recent', label: 'recent', at: 2 },
    ]);
    expect(out.sessions[0]?.toolFileChanges).toEqual({
      recent: [{ path: 'recent.ts', oldText: 'a', newText: 'b', type: 'update' }],
    });
  });

  it('全部 toolFileChanges 都落在尾窗之外时，裁剪后完全省略 toolFileChanges（不残留空对象）', () => {
    const { sender, first } = setup();
    const count = SNAPSHOT_TAIL_MESSAGES + 40;
    const event = snapshot(count);
    const session = event.sessions[0] as {
      messages: unknown[];
      toolFileChanges?: Record<string, unknown>;
    };
    session.messages[5] = { role: 'assistant', content: [{ type: 'toolCall', id: 'old-only' }] };
    session.toolFileChanges = {
      'old-only': [{ path: 'old.ts', oldText: 'a', newText: 'b', type: 'update' }],
    };
    sender.send('agent:event', event);
    const out = decodeRemoteValue<[{ sessions: Record<string, unknown>[] }]>(
      (first[0] as { args: unknown }).args
    )[0];
    expect('toolFileChanges' in (out.sessions[0] ?? {})).toBe(false);
  });
});

describe('RemoteSender settings change coalesce', () => {
  it('merges bursts of settings:changed: the renderer rereads the latest state anyway', () => {
    vi.useFakeTimers();
    try {
      const { sender, first } = setup();
      sender.send('settings:changed');
      sender.send('agent:event', { type: 'status', identity: { sessionId: 's1' }, seq: 1 });
      sender.send('settings:changed');
      sender.send('settings:changed');
      const channels = () => first.map((frame) => (frame as { ch?: string }).ch);
      expect(channels()).toEqual(['agent:event']);
      vi.advanceTimersByTime(SETTINGS_COALESCE_MS);
      expect(channels()).toEqual(['agent:event', 'settings:changed']);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('RemoteSender secretary state', () => {
  const state = (secretaryId: string, n: number) => ({ secretaryId, n, board: 'x'.repeat(1000) });
  const decoded = (frames: HostToRemote[]) =>
    frames.map((frame) => [
      (frame as { ch?: string }).ch,
      decodeRemoteValue<unknown[]>((frame as { args: unknown }).args),
    ]);

  it('主界面只收按秘书合并的重读通知，不再每次推整份状态', () => {
    vi.useFakeTimers();
    try {
      const { sender, first } = setup();
      sender.send('secretary:state-changed', state('s1', 1));
      sender.send('secretary:state-changed', state('s2', 1));
      sender.send('secretary:state-changed', state('s1', 2));
      expect(first).toHaveLength(0);
      vi.advanceTimersByTime(SECRETARY_COALESCE_MS);
      expect(decoded(first)).toEqual([
        ['secretary:state-changed', [{ __ensoReread: 's1' }]],
        ['secretary:state-changed', [{ __ensoReread: 's2' }]],
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('设置窗口读不到秘书状态：仍推整份', () => {
    const first: HostToRemote[] = [];
    const sender = new RemoteSender('pair', 'cid', 'settings', (frame) => first.push(frame));
    sender.send('secretary:state-changed', state('s1', 1));
    expect(decoded(first)).toEqual([['secretary:state-changed', [state('s1', 1)]]]);
  });

  it('远端主界面接入/续连时补发各秘书的重读通知，丢掉过的推送借此自愈', () => {
    vi.useFakeTimers();
    try {
      const { sender, first } = setup();
      primeSecretaryRereads(sender, ['default', 's-2']);
      expect(first).toHaveLength(0);
      vi.advanceTimersByTime(SECRETARY_COALESCE_MS);
      expect(decoded(first)).toEqual([
        ['secretary:state-changed', [{ __ensoReread: 'default' }]],
        ['secretary:state-changed', [{ __ensoReread: 's-2' }]],
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('合并窗口内真实的状态推送与 prime 去重：同一秘书只发一次', () => {
    vi.useFakeTimers();
    try {
      const { sender, first } = setup();
      primeSecretaryRereads(sender, ['default']);
      sender.send('secretary:state-changed', state('default', 2));
      vi.advanceTimersByTime(SECRETARY_COALESCE_MS);
      expect(decoded(first)).toEqual([['secretary:state-changed', [{ __ensoReread: 'default' }]]]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('settings 窗口的 prime 不生效（它不是主界面）', () => {
    vi.useFakeTimers();
    try {
      const first: HostToRemote[] = [];
      const sender = new RemoteSender('pair', 'cid', 'settings', (frame) => first.push(frame));
      primeSecretaryRereads(sender, ['default']);
      vi.advanceTimersByTime(SECRETARY_COALESCE_MS);
      // settings kind 会把半成品 { secretaryId } 当整份状态原样推出去——prime 必须跳过它
      expect(first).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('remoteLeaderId', () => {
  it('桌面主窗口活着时不选远端，否则选最早接入的远端主界面', () => {
    for (const stale of remoteSenders()) stale.destroy();
    const settings = new RemoteSender('p1', 'c-settings', 'settings', () => {});
    const earlier = new RemoteSender('p1', 'c-earlier', 'main', () => {});
    const later = new RemoteSender('p1', 'c-later', 'main', () => {});
    addRemoteSender(settings);
    addRemoteSender(later);
    addRemoteSender(earlier);
    try {
      expect(remoteLeaderId(true)).toBeNull();
      expect(remoteLeaderId(false)).toBe(earlier.id);
      earlier.destroy();
      expect(remoteLeaderId(false)).toBe(later.id);
      // 挂起的页面收不到事件，leader 让给还在线的
      later.suspend();
      const online = new RemoteSender('p1', 'c-online', 'main', () => {});
      addRemoteSender(online);
      expect(remoteLeaderId(false)).toBe(online.id);
      online.destroy();
      expect(remoteLeaderId(false)).toBeNull();
      later.destroy();
      expect(remoteLeaderId(false)).toBeNull();
    } finally {
      settings.destroy();
      later.destroy();
      earlier.destroy();
    }
  });
});

describe('RemoteSender rpc-batch', () => {
  it('canBatch 开启时 resume 把多条补发帧合为 rpc-batch，未开启保持逐帧，且保留窗口仍按条推进 seq', () => {
    const sent: HostToRemote[] = [];
    const initial = Object.assign((frame: HostToRemote) => sent.push(frame), {
      canBatch: () => false,
    });
    const sender = new RemoteSender('pair-b', 'cid-b', 'main', initial);
    sender.send('e1', 'a');
    sender.send('e2', 'b');
    sender.post({ type: 'rpc-result', cid: 'cid-b', id: 1, ok: true, data: 'ok' });

    const batched: HostToRemote[] = [];
    const batchDeliver = Object.assign((frame: HostToRemote) => batched.push(frame), {
      canBatch: () => true,
    });
    expect(sender.resume(batchDeliver, 0)).toBe(true);
    expect(batched).toHaveLength(1);
    expect(batched[0]).toMatchObject({
      type: 'rpc-batch',
      frames: [
        { type: 'rpc-event', ch: 'e1', seq: 1 },
        { type: 'rpc-event', ch: 'e2', seq: 2 },
        { type: 'rpc-result', id: 1, seq: 3 },
      ],
    });

    // canBatch 为 false 时回落逐帧，且只补 seq > 2
    const legacy: HostToRemote[] = [];
    expect(sender.resume((frame) => legacy.push(frame), 2)).toBe(true);
    expect(legacy).toHaveLength(1);
    expect((legacy[0] as { seq?: number }).seq).toBe(3);

    sender.destroy();
  });

  it('flushStreaming 在多条流式更新同时冲洗且 canBatch 开启时合为 rpc-batch', () => {
    vi.useFakeTimers();
    try {
      const sent: HostToRemote[] = [];
      const deliver = Object.assign((frame: HostToRemote) => sent.push(frame), {
        canBatch: () => true,
      });
      const sender = new RemoteSender('pair-s', 'cid-s', 'main', deliver);
      sender.send('agent:event', {
        type: 'message-upsert',
        identity: { sessionId: 's1', generation: 'g1' },
        seq: 1,
        index: 0,
        message: { text: 'hello' },
      });
      sender.send('agent:event', {
        type: 'message-upsert',
        identity: { sessionId: 's2', generation: 'g1' },
        seq: 1,
        index: 0,
        message: { text: 'world' },
      });
      vi.advanceTimersByTime(STREAM_COALESCE_MS);
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({
        type: 'rpc-batch',
        frames: [
          { type: 'rpc-event', ch: 'agent:event', seq: 1 },
          { type: 'rpc-event', ch: 'agent:event', seq: 2 },
        ],
      });
      // retained 仍按逐条 seq=1,2 保留，从 seq=1 断点只补 seq=2
      const replay: HostToRemote[] = [];
      expect(sender.resume((frame) => replay.push(frame), 1)).toBe(true);
      expect(seqs(replay)).toEqual([2]);
      sender.destroy();
    } finally {
      vi.useRealTimers();
    }
  });

  it('remote-screen:frame 直发且不占 retained 缓冲，挂起期间直接丢弃', () => {
    const sent: HostToRemote[] = [];
    const sender = new RemoteSender('p1', 'c1', 'main', (frame) => sent.push(frame));

    sender.send('remote-screen:frame', { sessionId: 's1', seq: 1, data: 'AAAA' });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      type: 'rpc-event',
      cid: 'c1',
      ch: 'remote-screen:frame',
    });
    expect('seq' in sent[0]).toBe(false);
    expect(sender.bufferedBytes).toBe(0);

    sender.suspend();
    sender.send('remote-screen:frame', { sessionId: 's1', seq: 2, data: 'BBBB' });
    expect(sent).toHaveLength(1);
    expect(sender.bufferedBytes).toBe(0);

    sender.destroy();
  });

  it('browser:live-frame 不占聊天有序流；断链与续上各通知一次，便于停流和恢复', () => {
    const sent: HostToRemote[] = [];
    const sender = new RemoteSender('p1', 'c1', 'main', (frame) => sent.push(frame));
    const events: string[] = [];
    sender.on('suspended', () => events.push('suspended'));
    sender.on('resumed', () => events.push('resumed'));

    sender.send('browser:live-frame', { tabId: 't1', data: 'AAAA' });
    expect(sent).toHaveLength(1);
    expect('seq' in sent[0]).toBe(false);
    expect(sender.bufferedBytes).toBe(0);

    sender.suspend();
    sender.suspend();
    sender.send('browser:live-frame', { tabId: 't1', data: 'BBBB' });
    expect(sent).toHaveLength(1);
    expect(sender.resume((frame) => sent.push(frame), 0)).toBe(true);
    expect(events).toEqual(['suspended', 'resumed']);
    sender.destroy();
  });
});
