// 真 pi AgentSession + Enso 压缩扩展：会话持续高于阈值、钩子判 no_saving 时，pi 每轮开跑前和跑完后都会再发起自动压缩。
// supervisor 把钩子留下的取消原因当「压缩失败」toast 弹出：这里按 compaction_end 取走原因，数用户会看到几条。
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import { getModel } from '@earendil-works/pi-ai/compat';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai/utils/event-stream';
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from '@earendil-works/pi-coding-agent';
import { afterEach, expect, it, vi } from 'vitest';
import { type CompactCancel, takeCompactCancel } from './cancel';
import { ensoCompactInlineExtension } from './extension';

const model = getModel('openai', 'gpt-4o-mini');
if (!model) throw new Error('Test model is not available in the bundled Pi catalog.');

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  vi.restoreAllMocks();
});

function reply(text: string, contextTokens: number, error?: string): AssistantMessage {
  return {
    role: 'assistant',
    content: [{ type: 'text', text }],
    api: model!.api,
    provider: model!.provider,
    model: model!.id,
    usage: {
      input: Math.max(0, contextTokens - 10),
      output: 10,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: contextTokens,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: error ? 'error' : 'stop',
    ...(error ? { errorMessage: error } : {}),
    timestamp: Date.now(),
  };
}

const user = (text: string) => ({
  role: 'user' as const,
  content: [{ type: 'text' as const, text }],
  timestamp: Date.now(),
});

/**
 * 128k 窗口（阈值 128000 − 16384）。最近一条 assistant 正文约 105k tokens 且落在 pi 保留的尾巴里，
 * 压完只省不到一成 → 钩子判 no_saving。之后每轮回复占用 +200，一直停在阈值之上。
 */
async function stuckSession() {
  const root = mkdtempSync(path.join(tmpdir(), 'enso-compact-hold-'));
  const cwd = path.join(root, 'workspace');
  const agentDir = path.join(root, 'agent');
  mkdirSync(cwd, { recursive: true });
  mkdirSync(agentDir, { recursive: true });
  const runtime = await ModelRuntime.create({
    authPath: path.join(agentDir, 'auth.json'),
    modelsPath: path.join(agentDir, 'models.json'),
    refreshOnCreate: false,
  });
  vi.spyOn(runtime, 'hasConfiguredAuth').mockReturnValue(true);
  vi.spyOn(runtime, 'checkAuth').mockResolvedValue({ type: 'api_key' });
  let contextTokens = 115_000;
  /** 下一次对话请求的回复；缺省是占用 +200 的短回复 */
  const replies: AssistantMessage[] = [];
  let chatCalls = 0;
  vi.spyOn(runtime, 'streamSimple').mockImplementation(() => {
    chatCalls += 1;
    contextTokens += 200;
    // 回复晚于发请求前落下的压缩：pi 按 timestamp <= 压缩时刻跳过旧回复，同一毫秒会被误跳
    const message = {
      ...(replies.shift() ?? reply('ok', contextTokens)),
      timestamp: Date.now() + 1,
    };
    const stream = createAssistantMessageEventStream();
    stream.push(
      message.stopReason === 'error'
        ? { type: 'error', reason: 'error', error: message }
        : { type: 'done', reason: 'stop', message }
    );
    return stream as never;
  });
  let summaryCalls = 0;
  vi.spyOn(runtime, 'stream').mockImplementation(() => {
    summaryCalls += 1;
    const stream = createAssistantMessageEventStream();
    stream.push({ type: 'done', reason: 'stop', message: reply('SUMMARY', 1) });
    return stream as never;
  });
  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    systemPrompt: 'compact hold test',
    extensionFactories: [ensoCompactInlineExtension],
  });
  await resourceLoader.reload();
  const manager = SessionManager.create(cwd, path.join(root, 'sessions'));
  manager.appendMessage(user('earlier question'));
  // 之前的回复也在阈值之上：回退后能重新报，只能是因为检查点不在分支上了
  manager.appendMessage(reply('earlier answer', 112_000));
  manager.appendMessage(user('dump the big file'));
  manager.appendMessage(reply('x'.repeat(420_000), contextTokens));
  const { session } = await createAgentSession({
    cwd,
    agentDir,
    modelRuntime: runtime,
    model: model!,
    thinkingLevel: 'off',
    resourceLoader,
    sessionManager: manager,
    settingsManager: SettingsManager.inMemory({
      retry: { enabled: false },
      compaction: { enabled: true, reserveTokens: 16_384, keepRecentTokens: 20_000 },
    }),
    noTools: 'builtin',
  });
  cleanups.push(() => {
    session.dispose();
    rmSync(root, { recursive: true, force: true });
  });
  const starts: string[] = [];
  /** 每次 compaction_end 时 supervisor 会取走并弹 toast 的取消原因 */
  const reported: CompactCancel[] = [];
  const ends: Array<{ reason: string; aborted: boolean; errorMessage?: string }> = [];
  session.subscribe((event) => {
    if (event.type === 'compaction_start') starts.push(event.reason);
    if (event.type === 'compaction_end') {
      ends.push(event);
      const cancel = takeCompactCancel(manager);
      if (cancel) reported.push(cancel);
    }
  });
  const compactions = () => manager.getEntries().filter((entry) => entry.type === 'compaction');
  return {
    session,
    manager,
    replies,
    starts,
    ends,
    reported,
    compactions,
    chatCalls: () => chatCalls,
    summaryCalls: () => summaryCalls,
    grow: (tokens: number) => {
      contextTokens += tokens;
    },
  };
}

async function chat(session: Awaited<ReturnType<typeof stuckSession>>['session'], count: number) {
  for (let i = 0; i < count; i++) await session.prompt(`turn ${i}`);
  await session.waitForIdle();
}

it('a session stuck above the threshold reports the failed compaction once, not on every check', async () => {
  const { session, starts, reported, compactions, summaryCalls } = await stuckSession();
  await chat(session, 5);
  // pi 没有冷却：每轮开跑前、跑完后各发起一次阈值压缩
  expect(starts).toEqual(Array(10).fill('threshold'));
  // 取消本身不调摘要模型，也没有落任何压缩
  expect(summaryCalls()).toBe(0);
  expect(compactions()).toEqual([]);
  // 切点和尾巴都没变，结论不会变：只报一次
  expect(reported).toEqual([expect.objectContaining({ reason: 'no_saving' })]);
}, 30_000);

it('a stuck session that becomes compressible compacts at the next check', async () => {
  const { session, replies, ends, reported, compactions, grow } = await stuckSession();
  await chat(session, 2);
  expect(reported).toHaveLength(1);
  // 新增约 5k tokens：切点仍在那条大消息上，但它之后的尾巴超出发送预算，钩子改选更靠后的切点，这次压得动
  grow(1_000);
  replies.push(reply('y'.repeat(20_000), 116_800));
  await chat(session, 1);
  expect(compactions()).toHaveLength(1);
  expect(ends.at(-1)).toMatchObject({ reason: 'threshold', aborted: false });
  expect(reported).toHaveLength(1);
  // 压成之后重新计：又一次卡在阈值之上压不动时，用户会再看到一条
  replies.push(reply('w'.repeat(420_000), 118_000));
  await chat(session, 1);
  expect(reported).toEqual([
    expect.objectContaining({ reason: 'no_saving' }),
    expect.objectContaining({ reason: 'no_saving' }),
  ]);
}, 30_000);

it('manual compaction still runs and reports normally while threshold cancels are kept quiet', async () => {
  const { session, reported, compactions, summaryCalls } = await stuckSession();
  await chat(session, 2);
  expect(reported).toHaveLength(1);
  const result = await session.compact();
  expect(result.summary).toBeTruthy();
  expect(compactions()).toHaveLength(1);
  expect(summaryCalls()).toBeGreaterThan(0);
}, 30_000);

it('a context overflow while threshold cancels are kept quiet still compacts and retries the turn', async () => {
  const { session, replies, ends, reported, compactions, chatCalls } = await stuckSession();
  await chat(session, 2);
  expect(reported).toHaveLength(1);
  const before = chatCalls();
  // 用户贴了约 15k tokens：pi 的切点不动，请求撞上窗口硬上限
  replies.push(reply('', 0, 'prompt is too long: 140000 tokens > 128000 maximum'));
  await session.prompt(`please read this: ${'z'.repeat(60_000)}`);
  await session.waitForIdle();
  expect(ends.at(-1)).toMatchObject({ reason: 'overflow', aborted: false });
  expect(compactions()).toHaveLength(1);
  // 压完重试了这一轮，最后一条是正常回复而不是溢出错误
  expect(chatCalls()).toBe(before + 2);
  const last = session.messages.filter((message) => message.role === 'assistant').at(-1);
  expect(last).toMatchObject({ stopReason: 'stop' });
}, 30_000);

it('an overflow that cannot be compacted is reported even while threshold cancels are kept quiet', async () => {
  const { session, replies, ends, reported } = await stuckSession();
  await chat(session, 2);
  expect(reported).toHaveLength(1);
  replies.push(reply('', 0, 'prompt is too long: 130000 tokens > 128000 maximum'));
  await session.prompt('one more thing');
  await session.waitForIdle();
  expect(ends.at(-1)).toMatchObject({ reason: 'overflow', aborted: true });
  expect(reported).toHaveLength(2);
}, 30_000);

it('after the context drops below the threshold, the next stuck stretch reports again', async () => {
  const { session, replies, reported } = await stuckSession();
  await chat(session, 2);
  expect(reported).toHaveLength(1);
  // 一轮回复的占用回到阈值以下（例如用户切了个轻量任务、提供方缓存口径变化），这段卡顿已经结束
  replies.push(reply('ok', 60_000));
  await chat(session, 1);
  expect(reported).toHaveLength(1);
  // 再次停在阈值之上压不动：这是新的一段，用户要重新看到一条
  await chat(session, 2);
  expect(reported).toEqual([
    expect.objectContaining({ reason: 'no_saving' }),
    expect.objectContaining({ reason: 'no_saving' }),
  ]);
}, 30_000);

it('after a rewind past the reported check, the next stuck stretch reports again', async () => {
  const { session, manager, reported } = await stuckSession();
  await chat(session, 2);
  expect(reported).toHaveLength(1);
  // 回退到那条大回复：之后的轮次都不在当前分支上了
  const big = manager
    .getBranch()
    .find(
      (entry) =>
        entry.type === 'message' &&
        entry.message.role === 'assistant' &&
        JSON.stringify(entry.message.content).length > 400_000
    );
  manager.branch(big!.id);
  await chat(session, 1);
  expect(reported).toHaveLength(2);
}, 30_000);

it('after switching to a model with another window, the next stuck stretch reports again', async () => {
  const { session, reported } = await stuckSession();
  await chat(session, 2);
  expect(reported).toHaveLength(1);
  await session.setModel({ ...model!, contextWindow: 125_000 });
  await chat(session, 1);
  expect(reported).toHaveLength(2);
  expect(reported[1]).toMatchObject({ contextWindow: 125_000 });
}, 30_000);
