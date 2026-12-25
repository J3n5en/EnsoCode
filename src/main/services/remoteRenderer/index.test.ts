import type { HostToPhone, HostToRemote } from '@enso/pair';
import { IPC_CHANNELS } from '@shared/types/ipc';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => unknown>(),
  desktopMain: null as { id: number } | null,
  headless: false,
  setPairHeadless: vi.fn((active: boolean) => {
    mocks.headless = active;
  }),
  releaseOrphanedHolds: vi.fn(),
}));

vi.mock('@platform', () => ({
  app: {
    getAppPath: () => '/tmp/enso-app',
    getVersion: () => '1.0.0',
    getPath: () => '/tmp',
  },
  images: {},
  ipcMain: { handle: vi.fn() },
}));
vi.mock('../../ipc/agent', () => ({
  getSourceAuthorityRegistry: () => null,
}));
vi.mock('../../ipc/settings', () => ({
  readSettings: () => ({}),
  settingsRevision: () => 1,
  releaseOrphanedHolds: mocks.releaseOrphanedHolds,
}));
vi.mock('../localImageProtocol', () => ({
  handleLocalImageRequest: vi.fn(),
}));
vi.mock('../pairSessionHost', () => ({
  isPairHeadless: () => mocks.headless,
  setPairHeadless: (active: boolean) => mocks.setPairHeadless(active),
}));
vi.mock('../renderers', () => ({
  localMainContents: () => mocks.desktopMain,
}));
vi.mock('../uiHost', () => ({
  localUi: () => null,
}));
vi.mock('./assets', () => ({
  bundleManifest: async () => null,
  downloadEstimate: async () => 0,
  readRendererAsset: async () => ({ status: 404, mime: 'text/plain', body: new Uint8Array() }),
  rendererBuildId: async () => 'build-1',
}));
vi.mock('./ipcRegistry', () => ({
  installIpcRegistry: vi.fn(),
  registeredHandler: (ch: string) => mocks.handlers.get(ch),
  registeredListeners: () => [],
}));

import { handleRemoteCommand, type RemoteLink, remoteLinkDown } from './index';

describe('remoteRenderer rpc-hello 1-RTT prefetch', () => {
  beforeEach(() => {
    mocks.handlers.clear();
    mocks.desktopMain = null;
    mocks.headless = false;
    mocks.setPairHeadless.mockClear();
  });

  it('发送带 prefetch 的 rpc-ready 并在后端并行执行允许的只读查询后推送一帧 rpc-prefetch', async () => {
    mocks.handlers.set(IPC_CHANNELS.SETTINGS_READ, async () => ({
      'enso-settings': { state: { theme: 'dark' } },
    }));
    let releaseSlow!: () => void;
    const slowGate = new Promise<void>((resolve) => {
      releaseSlow = resolve;
    });
    mocks.handlers.set(IPC_CHANNELS.MODEL_DIRECTORY_GET, async () => {
      await slowGate;
      return { providers: [] };
    });
    const windowSpy = vi.fn(async () => 'should-not-run');
    mocks.handlers.set(IPC_CHANNELS.WINDOW_MINIMIZE, windowSpy);

    const sent: HostToPhone[] = [];
    const link: RemoteLink = {
      pairId: 'pair-prefetch',
      gzip: true,
      v2: true,
      send: (frame) => sent.push(frame),
    };

    await handleRemoteCommand(link, {
      type: 'rpc-hello',
      cid: 'cid-1',
      kind: 'main',
      prefetch: [
        { ch: IPC_CHANNELS.SETTINGS_READ, args: [], h: 'nonexistent' },
        { ch: IPC_CHANNELS.MODEL_DIRECTORY_GET, args: [], h: 'nonexistent-2' },
        { ch: IPC_CHANNELS.WINDOW_MINIMIZE, args: [], h: 'bad' },
      ],
    });

    // 核心读（settings:read）先单独发第一帧并带 more: true，不等慢的次级通道
    await vi.waitFor(() => {
      expect(sent.filter((f) => f.type === 'rpc-prefetch')).toHaveLength(1);
    });

    expect(windowSpy).not.toHaveBeenCalled();
    const ready = sent.find((f) => f.type === 'rpc-ready');
    expect(ready).toMatchObject({
      type: 'rpc-ready',
      cid: 'cid-1',
      ok: true,
      prefetch: true,
    });

    const firstBatch = sent.find(
      (f): f is Extract<HostToRemote, { type: 'rpc-prefetch' }> => f.type === 'rpc-prefetch'
    )!;
    expect(firstBatch.more).toBe(true);
    expect(firstBatch.items.map((i) => i.ch)).toEqual([IPC_CHANNELS.SETTINGS_READ]);

    // 放行次级读后发收尾帧（不带 more）
    releaseSlow();
    await vi.waitFor(() => {
      expect(sent.filter((f) => f.type === 'rpc-prefetch')).toHaveLength(2);
    });
    const secondBatch = sent.filter(
      (f): f is Extract<HostToRemote, { type: 'rpc-prefetch' }> => f.type === 'rpc-prefetch'
    )[1]!;
    expect(secondBatch.more).toBeUndefined();
    expect(secondBatch.items.map((i) => i.ch)).toEqual([IPC_CHANNELS.MODEL_DIRECTORY_GET]);

    // 携带匹配 hash 再连一次，回 same: 1
    const firstHash = (firstBatch.items[0].data as { __ensoCached: { h: string } }).__ensoCached.h;
    sent.length = 0;
    await handleRemoteCommand(link, {
      type: 'rpc-hello',
      cid: 'cid-2',
      kind: 'main',
      prefetch: [{ ch: IPC_CHANNELS.SETTINGS_READ, args: [], h: firstHash }],
    });
    await vi.waitFor(() => {
      expect(sent.some((f) => f.type === 'rpc-prefetch')).toBe(true);
    });
    const secondFrame = sent.find(
      (f): f is Extract<HostToRemote, { type: 'rpc-prefetch' }> => f.type === 'rpc-prefetch'
    )!;
    expect(secondFrame.items[0].data).toEqual({
      __ensoCached: { h: firstHash, same: 1 },
    });

    await handleRemoteCommand(link, { type: 'rpc-bye', cid: 'cid-1' });
    await handleRemoteCommand(link, { type: 'rpc-bye', cid: 'cid-2' });
  });

  it('conversations:read 仅 seq 变化时仍命中 same 并附带最新 seq，且大包不阻塞当前会话尾部预取', async () => {
    let seq = 1001;
    const bigNote = 'x'.repeat(40 * 1024);
    mocks.handlers.set(IPC_CHANNELS.SETTINGS_READ, async () => ({
      'enso-settings': { state: { theme: 'dark' } },
    }));
    mocks.handlers.set(IPC_CHANNELS.AGENT_PARENT_HISTORY_TAIL, async () => ({
      ok: true,
      messages: [{ role: 'assistant', text: 'tail' }],
      baseIndex: 10,
    }));
    mocks.handlers.set(IPC_CHANNELS.CONVERSATIONS_READ, async () => ({
      seq,
      value: { state: { conversations: { c1: { id: 'c1', title: bigNote } } } },
    }));
    mocks.handlers.set(IPC_CHANNELS.MODEL_DIRECTORY_GET, async () => ({ providers: [] }));

    const sent: HostToPhone[] = [];
    const link: RemoteLink = {
      pairId: 'pair-conv-split',
      gzip: true,
      v2: true,
      send: (frame) => sent.push(frame),
    };

    await handleRemoteCommand(link, {
      type: 'rpc-hello',
      cid: 'cid-split-1',
      kind: 'main',
      prefetch: [
        { ch: IPC_CHANNELS.SETTINGS_READ, args: [], h: 'miss-1' },
        {
          ch: IPC_CHANNELS.AGENT_PARENT_HISTORY_TAIL,
          args: [{ conversationId: 'c1' }],
          h: 'miss-2',
        },
        { ch: IPC_CHANNELS.CONVERSATIONS_READ, args: [], h: 'miss-3' },
        { ch: IPC_CHANNELS.MODEL_DIRECTORY_GET, args: [], h: 'miss-4' },
      ],
    });

    await vi.waitFor(() => {
      expect(sent.filter((f) => f.type === 'rpc-prefetch')).toHaveLength(3);
    });
    const frames = sent.filter(
      (f): f is Extract<HostToRemote, { type: 'rpc-prefetch' }> => f.type === 'rpc-prefetch'
    );
    // 第 1 帧：settings:read 与当前会话尾部先到达，不等大包 conversations:read
    expect(frames[0].more).toBe(true);
    expect(frames[0].items.map((i) => i.ch)).toEqual([
      IPC_CHANNELS.SETTINGS_READ,
      IPC_CHANNELS.AGENT_PARENT_HISTORY_TAIL,
    ]);
    // 第 2 帧：小包 modelDirectory:get 先于 40KB+ 的 conversations:read 发出
    expect(frames[1].more).toBe(true);
    expect(frames[1].items.map((i) => i.ch)).toEqual([IPC_CHANNELS.MODEL_DIRECTORY_GET]);
    // 第 3 帧：大包 conversations:read 独立成帧放最后
    expect(frames[2].more).toBeUndefined();
    expect(frames[2].items.map((i) => i.ch)).toEqual([IPC_CHANNELS.CONVERSATIONS_READ]);

    const convCached = (frames[2].items[0].data as { __ensoCached: { h: string; seq?: number } })
      .__ensoCached;
    expect(convCached.seq).toBe(1001);

    // 模拟桌面重启导致 seq 变更但会话内容未变：依然命中 same: 1 并带回新 seq
    seq = 9999;
    sent.length = 0;
    await handleRemoteCommand(link, {
      type: 'rpc-hello',
      cid: 'cid-split-2',
      kind: 'main',
      prefetch: [{ ch: IPC_CHANNELS.CONVERSATIONS_READ, args: [], h: convCached.h }],
    });
    await vi.waitFor(() => {
      expect(sent.some((f) => f.type === 'rpc-prefetch')).toBe(true);
    });
    const sameFrame = sent.find(
      (f): f is Extract<HostToRemote, { type: 'rpc-prefetch' }> => f.type === 'rpc-prefetch'
    )!;
    expect(sameFrame.items[0].data).toEqual({
      __ensoCached: { h: convCached.h, same: 1, seq: 9999 },
    });

    await handleRemoteCommand(link, { type: 'rpc-bye', cid: 'cid-split-1' });
    await handleRemoteCommand(link, { type: 'rpc-bye', cid: 'cid-split-2' });
  });

  it('settings:read 仅 __ensoSettingsRev 变化时仍命中 same 并附带最新 settingsRev', async () => {
    let settingsRev = 2001;
    mocks.handlers.set(IPC_CHANNELS.SETTINGS_READ, async () => ({
      'enso-settings': { state: { theme: 'dark' } },
      __ensoSettingsRev: settingsRev,
    }));

    const sent: HostToPhone[] = [];
    const link: RemoteLink = {
      pairId: 'pair-settings-rev',
      gzip: true,
      v2: true,
      send: (frame) => sent.push(frame),
    };

    await handleRemoteCommand(link, {
      type: 'rpc-hello',
      cid: 'cid-srev-1',
      kind: 'main',
      prefetch: [{ ch: IPC_CHANNELS.SETTINGS_READ, args: [], h: 'miss-srev' }],
    });
    await vi.waitFor(() => {
      expect(sent.some((f) => f.type === 'rpc-prefetch')).toBe(true);
    });
    const first = sent.find(
      (f): f is Extract<HostToRemote, { type: 'rpc-prefetch' }> => f.type === 'rpc-prefetch'
    )!;
    const cached = (first.items[0].data as { __ensoCached: { h: string; settingsRev?: number } })
      .__ensoCached;
    expect(cached.settingsRev).toBe(2001);

    settingsRev = 9001;
    sent.length = 0;
    await handleRemoteCommand(link, {
      type: 'rpc-hello',
      cid: 'cid-srev-2',
      kind: 'main',
      prefetch: [{ ch: IPC_CHANNELS.SETTINGS_READ, args: [], h: cached.h }],
    });
    await vi.waitFor(() => {
      expect(sent.some((f) => f.type === 'rpc-prefetch')).toBe(true);
    });
    const second = sent.find(
      (f): f is Extract<HostToRemote, { type: 'rpc-prefetch' }> => f.type === 'rpc-prefetch'
    )!;
    expect(second.items[0].data).toEqual({
      __ensoCached: { h: cached.h, same: 1, settingsRev: 9001 },
    });

    await handleRemoteCommand(link, { type: 'rpc-bye', cid: 'cid-srev-1' });
    await handleRemoteCommand(link, { type: 'rpc-bye', cid: 'cid-srev-2' });
  });

  it('无桌面窗口下断链续连：补发旧 leader=false 之后必须追加权威 leader=true', async () => {
    const sent: HostToPhone[] = [];
    const link: RemoteLink = {
      pairId: 'pair-resume-leader',
      gzip: false,
      v2: false,
      send: (frame) => sent.push(frame),
    };

    // 1. 首次冷接入：成为 leader
    await handleRemoteCommand(link, { type: 'rpc-hello', cid: 'cid-leader', kind: 'main' });
    expect(sent.find((f) => f.type === 'rpc-ready')).toMatchObject({
      type: 'rpc-ready',
      cid: 'cid-leader',
      ok: true,
      resumed: false,
      leader: true,
    });
    expect(mocks.headless).toBe(false);

    // 2. 切后台/断链：挂起 sender，切 headless，并向保留窗口写入 REMOTE_LEADER_CHANGED(false)
    sent.length = 0;
    remoteLinkDown('pair-resume-leader');
    expect(mocks.headless).toBe(true);

    // 3. 回到前台续连（seq=0，尚未应用断链期间的 leader=false）
    await handleRemoteCommand(link, {
      type: 'rpc-hello',
      cid: 'cid-leader',
      kind: 'main',
      seq: 0,
    });
    expect(mocks.headless).toBe(false);

    // 按客户端顺序模拟应用 rpc-ready 与后续按序 rpc-event：最终 leader 必须为 true
    let clientLeader = false;
    const leaderEvents: { seq: number | undefined; value: unknown }[] = [];
    for (const frame of sent) {
      if (frame.type === 'rpc-ready' && frame.ok) {
        clientLeader = frame.leader;
      } else if (frame.type === 'rpc-event' && frame.ch === IPC_CHANNELS.REMOTE_LEADER_CHANGED) {
        const value = Array.isArray(frame.args) ? frame.args[0] : undefined;
        leaderEvents.push({ seq: frame.seq, value });
        clientLeader = value === true;
      }
    }
    expect(leaderEvents.map((e) => e.value)).toEqual([false, true]);
    expect((leaderEvents[1]?.seq ?? 0) > (leaderEvents[0]?.seq ?? 0)).toBe(true);
    expect(clientLeader).toBe(true);

    await handleRemoteCommand(link, { type: 'rpc-bye', cid: 'cid-leader' });
  });

  it('手机页面离开后清它留下的排队编辑态：先切好 headless 泵再放行，否则没人投这条', async () => {
    const link: RemoteLink = { pairId: 'pair-hold', gzip: false, v2: false, send: () => {} };
    await handleRemoteCommand(link, { type: 'rpc-hello', cid: 'cid-hold', kind: 'main' });
    const headlessAtRelease: boolean[] = [];
    mocks.releaseOrphanedHolds.mockImplementation(() => headlessAtRelease.push(mocks.headless));

    await handleRemoteCommand(link, { type: 'rpc-bye', cid: 'cid-hold' });

    expect(headlessAtRelease).toEqual([true]);
    mocks.releaseOrphanedHolds.mockReset();
  });

  it('带 clientMsgId 的 rpc-invoke 跨页面重载（新 cid/id）幂等去重，不重复投递用户消息', async () => {
    const promptSpy = vi.fn(async () => ({ ok: true, delivered: 'turn-1' }));
    mocks.handlers.set(IPC_CHANNELS.AGENT_PROMPT, promptSpy);
    const sent: HostToPhone[] = [];
    const link: RemoteLink = {
      pairId: 'pair-idemp',
      gzip: false,
      v2: false,
      send: (frame) => sent.push(frame),
    };

    // 第一次连接（模拟强杀前发出但手机没收到回执）
    await handleRemoteCommand(link, { type: 'rpc-hello', cid: 'cid-old', kind: 'main' });
    await handleRemoteCommand(link, {
      type: 'rpc-invoke',
      cid: 'cid-old',
      id: 1,
      ch: IPC_CHANNELS.AGENT_PROMPT,
      args: ['sess-1', 'hello'],
      clientMsgId: 'cmsg-1',
    });
    await vi.waitFor(() => {
      expect(sent.some((f) => f.type === 'rpc-result' && f.cid === 'cid-old' && f.id === 1)).toBe(
        true
      );
    });
    expect(promptSpy).toHaveBeenCalledTimes(1);

    // 手机强杀重启后以全新 cid 和 id=1 重发同一 clientMsgId
    await handleRemoteCommand(link, { type: 'rpc-bye', cid: 'cid-old' });
    await handleRemoteCommand(link, { type: 'rpc-hello', cid: 'cid-new', kind: 'main' });
    await handleRemoteCommand(link, {
      type: 'rpc-invoke',
      cid: 'cid-new',
      id: 1,
      ch: IPC_CHANNELS.AGENT_PROMPT,
      args: ['sess-1', 'hello'],
      clientMsgId: 'cmsg-1',
    });
    await vi.waitFor(() => {
      expect(sent.some((f) => f.type === 'rpc-result' && f.cid === 'cid-new' && f.id === 1)).toBe(
        true
      );
    });
    // handler 只执行过一次，但新 cid 照样收到成功的确认结果
    expect(promptSpy).toHaveBeenCalledTimes(1);
    const replayResult = sent.find(
      (f): f is Extract<HostToRemote, { type: 'rpc-result' }> =>
        f.type === 'rpc-result' && f.cid === 'cid-new' && f.id === 1
    );
    expect(replayResult).toMatchObject({ ok: true, data: { ok: true, delivered: 'turn-1' } });
    await handleRemoteCommand(link, { type: 'rpc-bye', cid: 'cid-new' });
  });
});
