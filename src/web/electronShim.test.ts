import { IPC_CHANNELS } from '@shared/types/ipc';
import { describe, expect, it, vi } from 'vitest';
import { encodeRemoteValue } from '../../packages/pair/src/remote';

const invoke = vi.fn(async (_channel: string, _payload: string) => 'true');
const frameHandlers = new Map<string, (payload: string) => void>();
vi.stubGlobal('location', { pathname: '/index.html' });
vi.stubGlobal('addEventListener', vi.fn());
vi.stubGlobal('window', {
  parent: {
    Map,
    __ensoRemote: {
      platform: 'darwin',
      attach: () => ({
        invoke,
        send: vi.fn(),
        on: (channel: string, handler: (payload: string) => void) => {
          frameHandlers.set(channel, handler);
          return () => frameHandlers.delete(channel);
        },
        close: vi.fn(),
      }),
    },
  },
});

const push = (channel: string, args: unknown[]) =>
  frameHandlers.get(channel)?.(JSON.stringify(encodeRemoteValue(args)));

describe('electronShim 设置写入', () => {
  it('会话写回把确认号带给宿主', async () => {
    const { ipcRenderer } = await import('./electronShim');
    const value = { state: { conversations: {}, order: [] } };
    await ipcRenderer.invoke(IPC_CHANNELS.SETTINGS_WRITE_KEY, 'enso-conversations', value, 7);
    const [channel, payload] = invoke.mock.calls.at(-1) ?? [];
    expect(channel).toBe(IPC_CHANNELS.SETTINGS_WRITE_KEY);
    const args = JSON.parse(payload ?? '[]') as unknown[];
    expect(args[0]).toBe('enso-conversations');
    expect(args[2]).toBe(7);
  });

  it('高频大包读取走内容 hash 缓存', async () => {
    const { ipcRenderer } = await import('./electronShim');
    const channels = [
      IPC_CHANNELS.WORKTREE_LIST,
      IPC_CHANNELS.WORKTREE_STATUSES,
      IPC_CHANNELS.EXTENSION_PLUGINS_LIST,
      IPC_CHANNELS.SECRETARY_GET_STATE,
    ] as const;
    for (const ch of channels) {
      invoke.mockResolvedValueOnce(
        JSON.stringify({ __ensoCached: { h: `h-${ch}`, v: [{ id: ch }] } })
      );
      expect(await ipcRenderer.invoke(ch)).toEqual([{ id: ch }]);
      invoke.mockResolvedValueOnce(JSON.stringify({ __ensoCached: { h: `h-${ch}`, same: 1 } }));
      expect(await ipcRenderer.invoke(ch)).toEqual([{ id: ch }]);
      const [, secondPayload] = invoke.mock.calls.at(-1) ?? [];
      expect(JSON.parse(secondPayload ?? '[]')).toEqual([{ __ensoIfNone: `h-${ch}` }]);
    }
  });

  it('CONVERSATIONS_READ 展开压缩包并在缓存 same 命中及写回基线处保持一致', async () => {
    const { ipcRenderer } = await import('./electronShim');
    const { compactRemoteWireResult } = await import('@shared/remoteWireCompact');
    const rawConv = {
      seq: 1,
      value: {
        version: 4,
        state: {
          activeId: 'c1',
          order: ['c1'],
          conversations: {
            c1: {
              id: 'c1',
              projectId: 'p1',
              title: 'Original',
              createdAt: 1,
              messages: [],
              commands: [],
              customEntries: [],
              dispatchMainEvents: {},
              lastSeq: 0,
              spawning: false,
              started: false,
              status: 'idle',
              toolOutputs: {},
              toolStartedAt: {},
              toolDeadlineAt: {},
              toolEnded: {},
              toolTodos: {},
              pendingApprovals: [],
              pendingAsks: [],
              backgroundTasks: [],
              subagents: [],
            },
          },
        },
      },
    };
    const compacted = compactRemoteWireResult(IPC_CHANNELS.CONVERSATIONS_READ, rawConv);
    invoke.mockResolvedValueOnce(JSON.stringify({ __ensoCached: { h: 'h-conv-1', v: compacted } }));
    expect(await ipcRenderer.invoke(IPC_CHANNELS.CONVERSATIONS_READ)).toEqual(rawConv);

    invoke.mockResolvedValueOnce(JSON.stringify({ __ensoCached: { h: 'h-conv-1', same: 1 } }));
    expect(await ipcRenderer.invoke(IPC_CHANNELS.CONVERSATIONS_READ)).toEqual(rawConv);

    // 写回修改单字段时走增量（ops）而非整包覆盖
    invoke.mockResolvedValueOnce('true');
    const nextValue = structuredClone(rawConv.value);
    (nextValue.state.conversations.c1 as Record<string, unknown>).title = 'Updated';
    await ipcRenderer.invoke(IPC_CHANNELS.SETTINGS_WRITE_KEY, 'enso-conversations', nextValue, 1);
    const [, writePayload] = invoke.mock.calls.at(-1) ?? [];
    const writeArgs = JSON.parse(writePayload ?? '[]') as unknown[];
    expect(writeArgs[1]).toMatchObject({
      __ensoWrite: { ops: expect.any(Array) },
    });
  });
});

describe('electronShim 秘书状态', () => {
  it('标题栏配色在浏览器里是空操作，但照样回 { ok: true }，调用方读 .ok 不抛错', async () => {
    const { ipcRenderer } = await import('./electronShim');
    invoke.mockClear();
    const result = await ipcRenderer.invoke(IPC_CHANNELS.WINDOW_SET_TITLE_BAR_APPEARANCE, {
      color: '#ffffff',
      symbolColor: '#000000',
    });
    expect(result).toEqual({ ok: true });
    expect(invoke).not.toHaveBeenCalled();
  });

  it('宿主只发重读通知：shim 走缓存重读，同一秘书的连发合并后再分发整份状态', async () => {
    const { ipcRenderer } = await import('./electronShim');
    const received: unknown[] = [];
    const listener = (_event: unknown, state: unknown) => received.push(state);
    ipcRenderer.on(IPC_CHANNELS.SECRETARY_STATE_CHANGED, listener);
    invoke.mockClear();
    let release: (value: string) => void = () => {};
    invoke.mockImplementationOnce(() => new Promise<string>((resolve) => (release = resolve)));
    invoke.mockResolvedValueOnce(
      JSON.stringify({ __ensoCached: { h: 'h2', v: { secretaryId: 's1', n: 2 } } })
    );
    for (let i = 0; i < 3; i++)
      push(IPC_CHANNELS.SECRETARY_STATE_CHANGED, [{ __ensoReread: 's1' }]);
    release(JSON.stringify({ __ensoCached: { h: 'h1', v: { secretaryId: 's1', n: 1 } } }));
    await vi.waitFor(() => expect(received).toHaveLength(2));
    expect(received).toEqual([
      { secretaryId: 's1', n: 1 },
      { secretaryId: 's1', n: 2 },
    ]);
    expect(invoke.mock.calls.map(([ch, payload]) => [ch, JSON.parse(payload)[0]])).toEqual([
      [IPC_CHANNELS.SECRETARY_GET_STATE, 's1'],
      [IPC_CHANNELS.SECRETARY_GET_STATE, 's1'],
    ]);
    ipcRenderer.removeListener(IPC_CHANNELS.SECRETARY_STATE_CHANGED, listener);
  });

  it('整份状态照旧直接分发', async () => {
    const { ipcRenderer } = await import('./electronShim');
    const received: unknown[] = [];
    const listener = (_event: unknown, state: unknown) => received.push(state);
    ipcRenderer.on(IPC_CHANNELS.SECRETARY_STATE_CHANGED, listener);
    push(IPC_CHANNELS.SECRETARY_STATE_CHANGED, [{ secretaryId: 's1', enabled: true }]);
    expect(received).toEqual([{ secretaryId: 's1', enabled: true }]);
    ipcRenderer.removeListener(IPC_CHANNELS.SECRETARY_STATE_CHANGED, listener);
  });

  it('同时发出的动态流与日程读取合并成一次', async () => {
    const { ipcRenderer } = await import('./electronShim');
    for (const ch of [IPC_CHANNELS.SECRETARY_FEED, IPC_CHANNELS.SECRETARY_SCHEDULES_LIST]) {
      invoke.mockClear();
      invoke.mockResolvedValueOnce(JSON.stringify({ ok: true }));
      const results = await Promise.all([
        ipcRenderer.invoke(ch, { limit: 20 }, 's1'),
        ipcRenderer.invoke(ch, { limit: 20 }, 's1'),
      ]);
      expect(results).toEqual([{ ok: true }, { ok: true }]);
      expect(invoke).toHaveBeenCalledTimes(1);
    }
  });

  it('命中 rpc-hello prefetch 时免发一次 frame.invoke；返回 null 时回落常规 invoke', async () => {
    const { ipcRenderer, remoteBridge } = await import('./electronShim');
    invoke.mockClear();
    const prefetched = { __ensoCached: { h: 'h-pref', v: { theme: 'dark' } } };
    remoteBridge.prefetch = {
      take: vi.fn().mockResolvedValueOnce(prefetched).mockResolvedValueOnce(null),
    };
    const res1 = await ipcRenderer.invoke(IPC_CHANNELS.SETTINGS_READ);
    expect(res1).toEqual({ theme: 'dark' });
    expect(invoke).not.toHaveBeenCalled();

    invoke.mockResolvedValueOnce(
      JSON.stringify({ __ensoCached: { h: 'h-model', v: { models: [] } } })
    );
    const res2 = await ipcRenderer.invoke(IPC_CHANNELS.MODEL_DIRECTORY_GET);
    expect(res2).toEqual({ models: [] });
    expect(invoke).toHaveBeenCalledTimes(1);
    remoteBridge.prefetch = undefined;
  });
});

describe('electronShim 乐观缓存水合与写入门禁', () => {
  it('命中本地持久化读缓存时先同步返回快照并后台校对；未校对前拦截 SETTINGS_WRITE_KEY，校对变化后触发重读回调', async () => {
    const { ipcRenderer, remoteBridge } = await import('./electronShim');
    const reads = (
      window.parent as unknown as { __ensoRemoteReads: Map<string, { h: string; json: string }> }
    ).__ensoRemoteReads;
    const settingsKey = `${IPC_CHANNELS.SETTINGS_READ}\0[]`;
    const convKey = `${IPC_CHANNELS.CONVERSATIONS_READ}\0[]`;
    reads.set(settingsKey, {
      h: 'h-opt-s1',
      json: JSON.stringify({ 'enso-settings': { state: { theme: 'light' }, version: 1 } }),
    });
    reads.set(convKey, {
      h: 'h-opt-c1',
      json: JSON.stringify({ seq: 5, value: { state: { order: ['c1'], conversations: {} } } }),
    });

    let releaseSettings!: (v: string) => void;
    let releaseConv!: (v: string) => void;
    invoke.mockClear();
    invoke.mockImplementation((ch: string) => {
      if (ch === IPC_CHANNELS.SETTINGS_READ) {
        return new Promise<string>((r) => {
          releaseSettings = r;
        });
      }
      if (ch === IPC_CHANNELS.CONVERSATIONS_READ) {
        return new Promise<string>((r) => {
          releaseConv = r;
        });
      }
      return Promise.resolve('true');
    });

    const settingsChanged = vi.fn();
    const convResync = vi.fn();
    ipcRenderer.on(IPC_CHANNELS.SETTINGS_CHANGED, settingsChanged);
    ipcRenderer.on(IPC_CHANNELS.CONVERSATIONS_RESYNC, convResync);

    const onOptimistic = vi.fn();
    const onVerified = vi.fn();
    remoteBridge.optimistic = {
      enabled: true,
      onHydrated: onOptimistic,
      onVerified,
    };

    // 首次读取立刻返回本地持久化快照，不阻塞等网络
    const sRes = await ipcRenderer.invoke(IPC_CHANNELS.SETTINGS_READ);
    expect(sRes).toEqual({ 'enso-settings': { state: { theme: 'light' }, version: 1 } });
    const cRes = await ipcRenderer.invoke(IPC_CHANNELS.CONVERSATIONS_READ);
    // 缓存里的序号可能来自旧启动周期：乐观水合清零，Main 会拒收带它的写回
    expect(cRes).toEqual({ seq: 0, value: { state: { order: ['c1'], conversations: {} } } });
    expect(onOptimistic).toHaveBeenCalled();

    // 后台校对尚未完成前，写回 SETTINGS_WRITE_KEY 必须被门禁拒绝（绝不发给宿主覆盖最新状态）
    const writeCallsBefore = invoke.mock.calls.filter(
      ([ch]) => ch === IPC_CHANNELS.SETTINGS_WRITE_KEY
    ).length;
    const blockedSettings = await ipcRenderer.invoke(
      IPC_CHANNELS.SETTINGS_WRITE_KEY,
      'enso-settings',
      { state: { theme: 'stale' } }
    );
    const blockedConv = await ipcRenderer.invoke(
      IPC_CHANNELS.SETTINGS_WRITE_KEY,
      'enso-conversations',
      { state: { order: [] } },
      5
    );
    expect(blockedSettings).toBe(false);
    expect(blockedConv).toBe(false);
    expect(invoke.mock.calls.filter(([ch]) => ch === IPC_CHANNELS.SETTINGS_WRITE_KEY).length).toBe(
      writeCallsBefore
    );

    // 后台校对：settings 未变（same），conversations 有更新（新 hash）
    releaseSettings(JSON.stringify({ __ensoCached: { h: 'h-opt-s1', same: 1 } }));
    releaseConv(
      JSON.stringify({
        __ensoCached: {
          h: 'h-opt-c2',
          v: { seq: 6, value: { state: { order: ['c1', 'c2'], conversations: {} } } },
        },
      })
    );

    await vi.waitFor(() => expect(onVerified).toHaveBeenCalledTimes(2));
    // settings same → 无需重读；conversations 变了 → 通知渲染层静默 resync
    expect(settingsChanged).not.toHaveBeenCalled();
    expect(convResync).toHaveBeenCalledTimes(1);

    // 渲染层收到 CONVERSATIONS_RESYNC 触发重读时直接消费后台已拉回的新鲜 JSON，不再二次打宿主 RPC
    const convInvokeBeforeResync = invoke.mock.calls.filter(
      ([ch]) => ch === IPC_CHANNELS.CONVERSATIONS_READ
    ).length;
    const resyncedConv = await ipcRenderer.invoke(IPC_CHANNELS.CONVERSATIONS_READ);
    expect(resyncedConv).toEqual({
      seq: 6,
      value: { state: { order: ['c1', 'c2'], conversations: {} } },
    });
    expect(invoke.mock.calls.filter(([ch]) => ch === IPC_CHANNELS.CONVERSATIONS_READ).length).toBe(
      convInvokeBeforeResync
    );

    // 校对完成后，写入门禁放行
    const allowed = await ipcRenderer.invoke(IPC_CHANNELS.SETTINGS_WRITE_KEY, 'enso-settings', {
      state: { theme: 'dark' },
    });
    expect(allowed).toBe(true);
    expect(invoke.mock.calls.filter(([ch]) => ch === IPC_CHANNELS.SETTINGS_WRITE_KEY).length).toBe(
      writeCallsBefore + 1
    );

    ipcRenderer.removeListener(IPC_CHANNELS.SETTINGS_CHANGED, settingsChanged);
    ipcRenderer.removeListener(IPC_CHANNELS.CONVERSATIONS_RESYNC, convResync);
    remoteBridge.optimistic = undefined;
  });

  it('会话表校对没变也整份重读一次：乐观水合清零的确认号换回真实序号', async () => {
    vi.resetModules();
    const { ipcRenderer, remoteBridge } = await import('./electronShim');
    const reads = (
      window.parent as unknown as { __ensoRemoteReads: Map<string, { h: string; json: string }> }
    ).__ensoRemoteReads;
    const cached = { seq: 9, value: { state: { order: ['c1'], conversations: {} } } };
    reads.set(`${IPC_CHANNELS.CONVERSATIONS_READ}\0[]`, {
      h: 'h-same',
      json: JSON.stringify(cached),
    });
    let releaseConv!: (v: string) => void;
    invoke.mockClear();
    invoke.mockImplementation((ch: string) =>
      ch === IPC_CHANNELS.CONVERSATIONS_READ
        ? new Promise<string>((r) => {
            releaseConv = r;
          })
        : Promise.resolve('true')
    );
    const convResync = vi.fn();
    ipcRenderer.on(IPC_CHANNELS.CONVERSATIONS_RESYNC, convResync);
    const onVerified = vi.fn();
    remoteBridge.optimistic = { enabled: true, onVerified };

    expect(await ipcRenderer.invoke(IPC_CHANNELS.CONVERSATIONS_READ)).toEqual({
      ...cached,
      seq: 0,
    });
    releaseConv(JSON.stringify({ __ensoCached: { h: 'h-same', same: 1 } }));
    await vi.waitFor(() =>
      expect(onVerified).toHaveBeenCalledWith(IPC_CHANNELS.CONVERSATIONS_READ, false)
    );
    expect(convResync).toHaveBeenCalledTimes(1);

    const reads0 = invoke.mock.calls.length;
    expect(await ipcRenderer.invoke(IPC_CHANNELS.CONVERSATIONS_READ)).toEqual(cached);
    expect(invoke.mock.calls.length).toBe(reads0);

    ipcRenderer.removeListener(IPC_CHANNELS.CONVERSATIONS_RESYNC, convResync);
    remoteBridge.optimistic = undefined;
  });

  it('会话表乐观校对完成后、resync 重读前触发写回仍走增量而非全量上传', async () => {
    vi.resetModules();
    const { ipcRenderer, remoteBridge } = await import('./electronShim');
    const reads = (
      window.parent as unknown as { __ensoRemoteReads: Map<string, { h: string; json: string }> }
    ).__ensoRemoteReads;
    const filler = 'x'.repeat(2000);
    const cached = {
      seq: 9,
      value: { state: { order: ['c1'], conversations: { c1: { id: 'c1', title: filler } } } },
    };
    reads.set(`${IPC_CHANNELS.CONVERSATIONS_READ}\0[]`, {
      h: 'h-same-write',
      json: JSON.stringify(cached),
    });
    let releaseConv!: (v: string) => void;
    invoke.mockClear();
    invoke.mockImplementation((ch: string) =>
      ch === IPC_CHANNELS.CONVERSATIONS_READ
        ? new Promise<string>((r) => {
            releaseConv = r;
          })
        : Promise.resolve('true')
    );
    const onVerified = vi.fn();
    remoteBridge.optimistic = { enabled: true, onVerified };

    await ipcRenderer.invoke(IPC_CHANNELS.CONVERSATIONS_READ);
    releaseConv(JSON.stringify({ __ensoCached: { h: 'h-same-write', same: 1, seq: 15 } }));
    await vi.waitFor(() =>
      expect(onVerified).toHaveBeenCalledWith(IPC_CHANNELS.CONVERSATIONS_READ, false)
    );

    // 故意在未再次 invoke(CONVERSATIONS_READ) 消费 optimisticFreshJson 前直接写回
    const updated = {
      state: {
        order: ['c1'],
        conversations: { c1: { id: 'c1', title: filler, pinned: true } },
      },
    };
    await ipcRenderer.invoke(IPC_CHANNELS.SETTINGS_WRITE_KEY, 'enso-conversations', updated, 15);
    const writeCall = invoke.mock.calls.find(([ch]) => ch === IPC_CHANNELS.SETTINGS_WRITE_KEY);
    expect(writeCall).toBeDefined();
    const writeArgs = JSON.parse(writeCall![1]) as [
      string,
      { __ensoWrite?: { ops?: unknown[]; v?: unknown } },
    ];
    expect(writeArgs[1].__ensoWrite?.ops).toBeDefined();
    expect(writeArgs[1].__ensoWrite?.v).toBeUndefined();

    remoteBridge.optimistic = undefined;
  });

  it('AGENT_PARENT_HISTORY_TAIL 命中本地缓存时乐观秒出，后台校对有更新再静默派发', async () => {
    vi.resetModules();
    const { PARENT_HISTORY_TAIL_REFRESHED_CHANNEL } = await import('@shared/remoteDelta');
    const { ipcRenderer, remoteBridge } = await import('./electronShim');
    const reads = (
      window.parent as unknown as { __ensoRemoteReads: Map<string, { h: string; json: string }> }
    ).__ensoRemoteReads;
    const req = { conversationId: 'conv-tail-1' };
    const tailKey = `${IPC_CHANNELS.AGENT_PARENT_HISTORY_TAIL}\0${JSON.stringify([req])}`;
    const cachedTail = { ok: true, messages: [{ role: 'assistant', text: 'old' }], baseIndex: 5 };
    const freshTail = {
      ok: true,
      messages: [
        { role: 'assistant', text: 'old' },
        { role: 'assistant', text: 'new' },
      ],
      baseIndex: 5,
    };
    reads.set(tailKey, { h: 'h-tail-old', json: JSON.stringify(cachedTail) });

    let releaseTail!: (v: string) => void;
    invoke.mockClear();
    invoke.mockImplementation((ch: string) =>
      ch === IPC_CHANNELS.AGENT_PARENT_HISTORY_TAIL
        ? new Promise<string>((r) => {
            releaseTail = r;
          })
        : Promise.resolve('null')
    );

    const onRefreshed = vi.fn();
    const onHydrated = vi.fn();
    const onVerified = vi.fn();
    ipcRenderer.on(PARENT_HISTORY_TAIL_REFRESHED_CHANNEL, onRefreshed);
    remoteBridge.optimistic = { enabled: true, onHydrated, onVerified };

    // 1. 尾窗首读立刻返回本地缓存，不等待网络
    const first = await ipcRenderer.invoke(IPC_CHANNELS.AGENT_PARENT_HISTORY_TAIL, req);
    expect(first).toEqual(cachedTail);
    expect(onHydrated).toHaveBeenCalledWith(IPC_CHANNELS.AGENT_PARENT_HISTORY_TAIL);

    // 2. 后台校对返回新尾窗，触发本地静默刷新事件
    releaseTail(JSON.stringify({ __ensoCached: { h: 'h-tail-new', v: freshTail } }));
    await vi.waitFor(() =>
      expect(onVerified).toHaveBeenCalledWith(IPC_CHANNELS.AGENT_PARENT_HISTORY_TAIL, true)
    );
    expect(onRefreshed).toHaveBeenCalledTimes(1);
    expect(onRefreshed.mock.calls[0]?.slice(1)).toEqual(['conv-tail-1', freshTail]);

    // 3. 再次读取命中 same 时不重复派发刷新事件
    onRefreshed.mockClear();
    const second = await ipcRenderer.invoke(IPC_CHANNELS.AGENT_PARENT_HISTORY_TAIL, req);
    expect(second).toEqual(freshTail);
    releaseTail(JSON.stringify({ __ensoCached: { h: 'h-tail-new', same: 1 } }));
    await vi.waitFor(() =>
      expect(onVerified).toHaveBeenCalledWith(IPC_CHANNELS.AGENT_PARENT_HISTORY_TAIL, false)
    );
    expect(onRefreshed).not.toHaveBeenCalled();

    ipcRenderer.removeListener(PARENT_HISTORY_TAIL_REFRESHED_CHANNEL, onRefreshed);
    remoteBridge.optimistic = undefined;
  });
});
