// 真 pi AgentSession + 后台压缩扩展：上下文过了阈值的 ratio 时后台预备摘要，pi 真正压缩时换入或回退同步摘要。
// 摘要请求与对话请求走同一个 mock：按 pi 摘要的系统提示词区分；后台摘要可挂起、失败，观察它的 signal。
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AssistantMessage, Context } from '@earendil-works/pi-ai';
import { getModel } from '@earendil-works/pi-ai/compat';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai/utils/event-stream';
import {
  buildSessionContext,
  createAgentSession,
  DefaultResourceLoader,
  type ExtensionFactory,
  estimateTokens,
  type InlineExtension,
  ModelRuntime,
  prepareCompaction,
  type SessionEntry,
  SessionManager,
  SettingsManager,
} from '@earendil-works/pi-coding-agent';
import type { BackgroundCompaction } from '@shared/backgroundCompaction';
import { afterEach, expect, it, vi } from 'vitest';
import { agyCompactGuardExtension, withAgyCompactGuard } from './agy/compactGuard';
import {
  type BackgroundSummarizer,
  ensoCompactSummarizer,
  piCompactSummarizer,
  withBackgroundCompaction,
} from './backgroundCompact';
import { takeCompactCancel } from './ensoCompact/cancel';
import { ensoCompactInlineExtension } from './ensoCompact/extension';
import { MICROCOMPACT_PLACEHOLDER } from './microcompact';

const model = getModel('openai', 'gpt-4o-mini');
const otherModel = getModel('openai', 'gpt-4o');
if (!model || !otherModel)
  throw new Error('Test models are not available in the bundled Pi catalog.');

const COMPACTION = { enabled: true, reserveTokens: 16_384, keepRecentTokens: 2_000 };
/** 128000 − 16384：pi 自动压缩阈值；0.65 倍约 72550 */
const THRESHOLD = 128_000 - 16_384;
const SUMMARY_PROMPT = 'You are a context summarization assistant';

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  vi.restoreAllMocks();
});

function reply(
  text: string,
  contextTokens: number,
  stopReason: 'stop' | 'error' | 'aborted' = 'stop'
) {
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
    stopReason,
    ...(stopReason !== 'stop' ? { errorMessage: stopReason } : {}),
    timestamp: Date.now(),
  } satisfies AssistantMessage;
}

const user = (text: string) => ({
  role: 'user' as const,
  content: [{ type: 'text' as const, text }],
  timestamp: Date.now(),
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/** 一次摘要请求怎么答：挂到 gate 放行、失败，或直接给文本 */
interface SummaryPlan {
  text?: string;
  fail?: boolean;
  gate?: Promise<void>;
}

interface SummaryCall {
  signal: AbortSignal | undefined;
  /** 请求发出时的分支：后台摘要按它准备 */
  branch: SessionEntry[];
}

type Strategy = 'standard' | 'smart' | 'unwrapped';

function compactExtension(
  strategy: Strategy,
  config: () => BackgroundCompaction,
  summarizer?: BackgroundSummarizer,
  timeoutMs?: number
): InlineExtension {
  if (strategy === 'unwrapped') return agyCompactGuardExtension;
  if (strategy === 'smart') {
    return withBackgroundCompaction(withAgyCompactGuard(ensoCompactInlineExtension), {
      config,
      summarizer: summarizer ?? ensoCompactSummarizer({}),
      timeoutMs,
    });
  }
  return withBackgroundCompaction(agyCompactGuardExtension, {
    config,
    summarizer: summarizer ?? piCompactSummarizer,
    timeoutMs,
  });
}

async function backgroundSession(
  options: {
    strategy?: Strategy;
    summarizer?: BackgroundSummarizer;
    seed?: (manager: SessionManager) => void;
    timeoutMs?: number;
    systemPrompt?: string;
  } = {}
) {
  const root = mkdtempSync(path.join(tmpdir(), 'enso-bg-compact-'));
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
  let manager!: SessionManager;
  /** 下一次对话回复报告的上下文占用 */
  let contextTokens = 1_000;
  const replies: AssistantMessage[] = [];
  const summaryPlans: SummaryPlan[] = [];
  const summaryCalls: SummaryCall[] = [];
  let chatCalls = 0;
  const respond = (
    _model: unknown,
    context: Context,
    requestOptions?: { signal?: AbortSignal }
  ) => {
    const stream = createAssistantMessageEventStream();
    if (!isSummaryRequest(context)) {
      chatCalls += 1;
      // 回复晚于发请求前落下的压缩：pi 按 timestamp <= 压缩时刻跳过旧回复
      const message = {
        ...(replies.shift() ?? reply('ok', contextTokens)),
        timestamp: Date.now() + 1,
      };
      stream.push({ type: 'done', reason: 'stop', message });
      return stream as never;
    }
    const signal = requestOptions?.signal;
    summaryCalls.push({ signal, branch: structuredClone(manager.getBranch()) });
    const plan = summaryPlans.shift() ?? { text: 'SYNC SUMMARY' };
    void (async () => {
      await Promise.race([
        plan.gate,
        new Promise((resolve) => signal?.addEventListener('abort', resolve, { once: true })),
      ]);
      if (signal?.aborted) {
        const error = reply('', 0, 'aborted');
        stream.push({ type: 'error', reason: 'aborted', error });
      } else if (plan.fail) {
        stream.push({ type: 'error', reason: 'error', error: reply('', 0, 'error') });
      } else {
        stream.push({ type: 'done', reason: 'stop', message: reply(plan.text ?? '', 1) });
      }
    })();
    return stream as never;
  };
  vi.spyOn(runtime, 'streamSimple').mockImplementation(respond as never);
  vi.spyOn(runtime, 'stream').mockImplementation(respond as never);
  let config: BackgroundCompaction = { enabled: true, ratio: 0.65, claudeNative: false };
  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    systemPrompt: options.systemPrompt ?? 'background compact test',
    extensionFactories: [
      compactExtension(
        options.strategy ?? 'standard',
        () => config,
        options.summarizer,
        options.timeoutMs
      ),
    ],
  });
  await resourceLoader.reload();
  manager = SessionManager.create(cwd, path.join(root, 'sessions'));
  if (options.seed) options.seed(manager);
  else {
    // 约 10k tokens 的旧前缀；之后一条约 3k tokens 的用户消息越过 keepRecentTokens=2000，
    // 切点落在它这个轮次开头，不切半轮
    manager.appendMessage(user('read the spec'));
    manager.appendMessage(reply('a'.repeat(40_000), 12_000));
    manager.appendMessage(user(`now plan the work: ${'b'.repeat(12_000)}`));
    manager.appendMessage(reply('plan ready', 16_000));
  }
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
      compaction: COMPACTION,
    }),
    noTools: 'builtin',
  });
  cleanups.push(() => {
    session.dispose();
    rmSync(root, { recursive: true, force: true });
  });
  const compactions = () =>
    manager.getBranch().filter((entry): entry is Extract<SessionEntry, { type: 'compaction' }> => {
      return entry.type === 'compaction';
    });
  /** 一轮对话，回复报告给定的上下文占用 */
  const turn = async (text: string, tokens: number) => {
    contextTokens = tokens;
    await session.prompt(text);
    await session.waitForIdle();
  };
  /** 让后台摘要的微任务跑完 */
  const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
  return {
    session,
    manager,
    replies,
    summaryPlans,
    summaryCalls,
    compactions,
    turn,
    settle,
    chatCalls: () => chatCalls,
    setConfig: (next: BackgroundCompaction) => {
      config = next;
    },
    /** 当前上下文的用户消息文本 */
    contextUserTexts: () =>
      buildSessionContext(manager.getEntries(), manager.getLeafId())
        .messages.filter((message) => message.role === 'user')
        .map((message) =>
          typeof message.content === 'string'
            ? message.content
            : message.content.map((block) => (block.type === 'text' ? block.text : '')).join('')
        ),
  };
}

/** pi 原生摘要带固定系统提示词；Enso smart 摘要走 modelRegistry.complete，只有一条摘要指令 */
function isSummaryRequest(context: Context): boolean {
  const texts = [
    context.systemPrompt ?? '',
    ...context.messages.map((message) =>
      typeof message.content === 'string'
        ? message.content
        : message.content.map((block) => (block.type === 'text' ? block.text : '')).join('')
    ),
  ];
  return texts.some(
    (text) =>
      text.startsWith(SUMMARY_PROMPT) ||
      /^(Summarize this coding agent conversation|Summarize segment|Merge these)/.test(text)
  );
}

/** pi 对准备时那条分支会选的切点：换入后压缩条目必须用它 */
function preparedCut(branch: SessionEntry[]): string {
  const preparation = prepareCompaction(branch, COMPACTION);
  if (!preparation) throw new Error('nothing to prepare');
  return preparation.firstKeptEntryId;
}

const AT_RATIO = Math.ceil(THRESHOLD * 0.7);
const OVER = THRESHOLD + 500;

it('a prepared summary replaces only the prefix; entries added after preparation are kept', async () => {
  const h = await backgroundSession();
  h.summaryPlans.push({ text: 'BG SUMMARY' });
  await h.turn('turn A', AT_RATIO);
  await h.settle();
  expect(h.summaryCalls).toHaveLength(1);
  const cut = preparedCut(h.summaryCalls[0].branch);
  // 准备之后又聊了两轮，仍在阈值之下：不再发后台请求。第二轮约 2.5k tokens，
  // 同步压缩此刻会把切点挪到它这里；换入必须仍用准备时的切点
  const late = `after prep 2: ${'c'.repeat(10_000)}`;
  await h.turn('after prep 1', AT_RATIO + 1_000);
  await h.turn(late, AT_RATIO + 2_000);
  expect(h.summaryCalls).toHaveLength(1);
  await h.turn('crossing', OVER);
  // 换入不再调摘要模型
  expect(h.summaryCalls).toHaveLength(1);
  const [compaction] = h.compactions();
  expect(compaction).toMatchObject({ firstKeptEntryId: cut });
  expect(preparedCut(h.manager.getBranch().slice(0, -1))).not.toBe(cut);
  expect(compaction.summary).toContain('BG SUMMARY');
  expect(h.contextUserTexts()).toEqual(
    expect.arrayContaining(['turn A', 'after prep 1', late, 'crossing'])
  );
  expect(h.contextUserTexts()).not.toContain('read the spec');
}, 30_000);

it('a compaction that arrives while the summary is in flight waits for it and adopts it', async () => {
  const h = await backgroundSession();
  const gate = deferred();
  h.summaryPlans.push({ text: 'BG SUMMARY', gate: gate.promise });
  await h.turn('turn A', AT_RATIO);
  setTimeout(gate.resolve, 50);
  await h.turn('crossing', OVER);
  expect(h.summaryCalls).toHaveLength(1);
  expect(h.compactions()[0].summary).toContain('BG SUMMARY');
}, 30_000);

it('several turns over the ratio while one summary is in flight send a single background request', async () => {
  const h = await backgroundSession();
  const gate = deferred();
  h.summaryPlans.push({ text: 'BG SUMMARY', gate: gate.promise });
  await h.turn('turn A', AT_RATIO);
  await h.turn('turn B', AT_RATIO + 1_000);
  await h.turn('turn C', AT_RATIO + 2_000);
  expect(h.summaryCalls).toHaveLength(1);
  gate.resolve();
  await h.settle();
  await h.turn('turn D', AT_RATIO + 3_000);
  expect(h.summaryCalls).toHaveLength(1);
}, 30_000);

it('a rewound branch falls back to the synchronous summary', async () => {
  const h = await backgroundSession();
  h.summaryPlans.push({ text: 'BG SUMMARY' });
  await h.turn('turn A', AT_RATIO);
  await h.settle();
  // 不经 pi 事件直接改分支：只能靠换入时的校验发现
  const plan = h.manager
    .getBranch()
    .find(
      (entry) =>
        entry.type === 'message' &&
        entry.message.role === 'assistant' &&
        JSON.stringify(entry.message.content).includes('plan ready')
    );
  h.manager.branch(plan!.id);
  await h.turn('crossing', OVER);
  expect(h.summaryCalls).toHaveLength(2);
  expect(h.compactions()[0].summary).toContain('SYNC SUMMARY');
}, 30_000);

it.each([
  [
    'branch_summary',
    (manager: SessionManager) => manager.branchWithSummary(manager.getLeafId(), 'side trip'),
  ],
  [
    'model_change',
    (manager: SessionManager) => manager.appendModelChange(model!.provider, model!.id),
  ],
])(
  'a %s entry after the prepared leaf falls back to the synchronous summary',
  async (_kind, append) => {
    const h = await backgroundSession();
    h.summaryPlans.push({ text: 'BG SUMMARY' });
    await h.turn('turn A', AT_RATIO);
    await h.settle();
    append(h.manager);
    await h.turn('crossing', OVER);
    expect(h.compactions()[0].summary).toContain('SYNC SUMMARY');
  },
  30_000
);

it('switching the model aborts the in-flight summary and compacts synchronously', async () => {
  const h = await backgroundSession();
  const gate = deferred();
  h.summaryPlans.push({ text: 'BG SUMMARY', gate: gate.promise });
  await h.turn('turn A', AT_RATIO);
  expect(h.summaryCalls[0].signal?.aborted).toBe(false);
  await h.session.setModel(otherModel!);
  expect(h.summaryCalls[0].signal?.aborted).toBe(true);
  await h.session.setModel(model!);
  await h.turn('crossing', OVER);
  expect(h.compactions()[0].summary).toContain('SYNC SUMMARY');
}, 30_000);

it('navigating the tree aborts the in-flight summary and compacts synchronously', async () => {
  const h = await backgroundSession();
  const gate = deferred();
  h.summaryPlans.push({ text: 'BG SUMMARY', gate: gate.promise });
  await h.turn('turn A', AT_RATIO);
  const leaf = h.manager.getLeafId()!;
  await h.turn('turn B', AT_RATIO - 40_000);
  await h.session.navigateTree(leaf);
  expect(h.summaryCalls[0].signal?.aborted).toBe(true);
  await h.turn('crossing', OVER);
  expect(h.compactions()[0].summary).toContain('SYNC SUMMARY');
}, 30_000);

it('a failed background summary falls back to the synchronous one and is not retried in the same epoch', async () => {
  const h = await backgroundSession();
  h.summaryPlans.push({ fail: true });
  await h.turn('turn A', AT_RATIO);
  await h.settle();
  await h.turn('turn B', AT_RATIO + 1_000);
  await h.turn('turn C', AT_RATIO + 2_000);
  expect(h.summaryCalls).toHaveLength(1);
  await h.turn('crossing', OVER);
  expect(h.summaryCalls).toHaveLength(2);
  expect(h.compactions()[0].summary).toContain('SYNC SUMMARY');
}, 30_000);

it('a prepared summary that would leave the swapped context too large falls back', async () => {
  const h = await backgroundSession();
  h.summaryPlans.push({ text: 'BG SUMMARY' });
  await h.turn('turn A', AT_RATIO);
  await h.settle();
  // 准备之后来了约 100k tokens 的回复：换入后的尾巴超过阈值的八成
  h.replies.push(reply('z'.repeat(400_000), OVER));
  await h.turn('dump the log', OVER);
  expect(h.summaryCalls.length).toBeGreaterThan(1);
  expect(h.compactions()[0].summary).toContain('SYNC SUMMARY');
  expect(h.compactions()[0].summary).not.toContain('BG SUMMARY');
}, 30_000);

/** pi 下一次请求会带上的上下文：压缩条目里带着系统消息（提示词与工具声明） */
function projectedTokens(manager: SessionManager): number {
  return buildSessionContext(manager.getEntries(), manager.getLeafId()).messages.reduce(
    (sum, message) => sum + estimateTokens(message),
    0
  );
}

it('a prepared summary that would leave the request over budget once the system prompt is counted falls back', async () => {
  // 约 50k tokens 的系统提示词。压缩后的请求照样带着它，换入后的预算必须连它一起算
  const h = await backgroundSession({
    systemPrompt: `background compact test\n${'s'.repeat(200_000)}`,
  });
  h.summaryPlans.push({ text: 'BG SUMMARY' });
  await h.turn('turn A', AT_RATIO);
  await h.settle();
  expect(h.summaryCalls).toHaveLength(1);
  // 准备之后来了一条约 45k tokens 的回复，再一轮约 3k tokens 的用户消息越过阈值。
  // 同步压缩会把那条大回复摘掉；换入会把它连同系统提示词一起留下，请求逼近阈值
  h.replies.push(reply('z'.repeat(180_000), AT_RATIO + 1_000));
  await h.turn('dump the log', AT_RATIO + 1_000);
  await h.turn(`wrap up: ${'w'.repeat(12_000)}`, OVER);
  const [compaction] = h.compactions();
  expect(compaction?.summary).toContain('SYNC SUMMARY');
  expect(compaction?.summary).not.toContain('BG SUMMARY');
  expect(projectedTokens(h.manager)).toBeLessThanOrEqual(0.8 * THRESHOLD);
}, 30_000);

it('manual /compact uses the prepared summary, but not when it carries custom instructions', async () => {
  const plain = await backgroundSession();
  plain.summaryPlans.push({ text: 'BG SUMMARY' });
  await plain.turn('turn A', AT_RATIO);
  await plain.settle();
  expect((await plain.session.compact()).summary).toContain('BG SUMMARY');

  const focused = await backgroundSession();
  focused.summaryPlans.push({ text: 'BG SUMMARY' });
  await focused.turn('turn A', AT_RATIO);
  await focused.settle();
  const result = await focused.session.compact('focus on the plan');
  expect(result.summary).toContain('SYNC SUMMARY');
  expect(focused.summaryCalls).toHaveLength(2);
}, 30_000);

it('when switched off it sends no background request and compacts exactly like the unwrapped extension', async () => {
  const run = async (strategy: Strategy) => {
    const h = await backgroundSession({ strategy });
    h.setConfig({ enabled: false, ratio: 0.65, claudeNative: false });
    await h.turn('turn A', AT_RATIO);
    await h.settle();
    const before = h.summaryCalls.length;
    await h.turn('crossing', OVER);
    const [compaction] = h.compactions();
    const branch = h.manager.getBranch();
    return {
      before,
      after: h.summaryCalls.length,
      summary: compaction.summary,
      fromHook: compaction.fromHook,
      tokensBefore: compaction.tokensBefore,
      keptIndex: branch.findIndex((entry) => entry.id === compaction.firstKeptEntryId),
    };
  };
  const off = await run('standard');
  expect(off.before).toBe(0);
  expect(off).toEqual(await run('unwrapped'));
}, 30_000);

it('smart: the prepared Enso summary is adopted with its own cut', async () => {
  const h = await backgroundSession({ strategy: 'smart' });
  h.summaryPlans.push({ text: 'BG SMART SUMMARY' });
  await h.turn('turn A', AT_RATIO);
  await h.settle();
  expect(h.summaryCalls).toHaveLength(1);
  await h.turn('crossing', OVER);
  expect(h.summaryCalls).toHaveLength(1);
  const [compaction] = h.compactions();
  expect(compaction.summary).toContain('BG SMART SUMMARY');
  expect(h.contextUserTexts()).toEqual(expect.arrayContaining(['turn A', 'crossing']));
}, 30_000);

it('smart: a background run that the Enso handler cancels leaves no cancel reason for the user', async () => {
  const h = await backgroundSession({
    strategy: 'smart',
    // 尾巴里是一条约 105k tokens 的回复：压了省不到一成，处理器判 no_saving
    seed: (manager) => {
      manager.appendMessage(user('earlier question'));
      manager.appendMessage(reply('earlier answer', 10_000));
      manager.appendMessage(user('dump the big file'));
      manager.appendMessage(reply('x'.repeat(420_000), 20_000));
    },
  });
  await h.turn('turn A', AT_RATIO);
  await h.settle();
  expect(h.summaryCalls).toHaveLength(0);
  expect(takeCompactCancel(h.manager)).toBeUndefined();
}, 30_000);

const SPEC_PATH = 'docs/spec.md';

/** 被摘要前缀里放一次 read，换入后的压缩条目应带上文件清单 */
function seedReadSpec(manager: SessionManager) {
  manager.appendMessage(user('read the spec'));
  manager.appendMessage({
    ...reply('a'.repeat(40_000), 12_000),
    content: [
      { type: 'toolCall', id: 'read-spec', name: 'read', arguments: { path: SPEC_PATH } },
      { type: 'text', text: 'a'.repeat(40_000) },
    ],
    stopReason: 'toolUse',
  });
  manager.appendMessage({
    role: 'toolResult',
    toolCallId: 'read-spec',
    toolName: 'read',
    content: [{ type: 'text', text: 'spec body' }],
    isError: false,
    timestamp: Date.now(),
  });
  manager.appendMessage(user(`now plan the work: ${'b'.repeat(12_000)}`));
  manager.appendMessage(reply('plan ready', 16_000));
}

function fileLists(details: unknown): { readFiles: unknown; modifiedFiles: unknown } {
  return (details ?? {}) as { readFiles: unknown; modifiedFiles: unknown };
}

function userEntryId(branch: SessionEntry[], text: string): string {
  const entry = branch.find(
    (item) =>
      item.type === 'message' &&
      item.message.role === 'user' &&
      JSON.stringify(item.message.content).includes(text)
  );
  if (!entry) throw new Error(`no user entry containing ${text}`);
  return entry.id;
}

it('standard: a swapped summary is not marked fromHook and the next compaction inherits its file lists', async () => {
  const h = await backgroundSession({ seed: seedReadSpec });
  h.summaryPlans.push({ text: 'BG SUMMARY' });
  await h.turn('turn A', AT_RATIO);
  await h.settle();
  await h.turn('crossing', OVER);
  const [swapped] = h.compactions();
  expect(swapped.summary).toContain('BG SUMMARY');
  expect(swapped.fromHook).not.toBe(true);
  const swappedFiles = fileLists(swapped.details);
  expect(swappedFiles.readFiles).toContain(SPEC_PATH);
  expect(Array.isArray(swappedFiles.modifiedFiles)).toBe(true);

  // 换入后第一条保留消息正好是切点，再压没有可摘要的前缀。补一条超过
  // keepRecentTokens 的用户消息，下一次 pi 压缩才会发生，文件清单只能从
  // 上一条非 fromHook 压缩的 details 继承。
  h.summaryPlans.push({ text: 'NEXT SUMMARY' });
  await h.turn('n'.repeat(20_000), OVER);
  const inherited = h.compactions().at(-1);
  expect(inherited?.id).not.toBe(swapped.id);
  expect(inherited?.summary).toContain('NEXT SUMMARY');
  expect(fileLists(inherited?.details).readFiles).toContain(SPEC_PATH);
}, 30_000);

it('smart: a swapped summary stays fromHook', async () => {
  const h = await backgroundSession({ strategy: 'smart' });
  h.summaryPlans.push({ text: 'BG SMART SUMMARY' });
  await h.turn('turn A', AT_RATIO);
  await h.settle();
  await h.turn('crossing', OVER);
  const [swapped] = h.compactions();
  expect(swapped.summary).toContain('BG SMART SUMMARY');
  expect(swapped.fromHook).toBe(true);
}, 30_000);

it('smart: a background run whose summary request failed is not swapped in; compaction asks the model again', async () => {
  const h = await backgroundSession({ strategy: 'smart' });
  // 后台那次摘要请求失败：Enso 处理器会拼一份只有 Goal/Progress/Files 的确定性兜底
  h.summaryPlans.push({ fail: true });
  await h.turn('turn A', AT_RATIO);
  await h.settle();
  expect(h.summaryCalls).toHaveLength(1);
  await h.turn('crossing', OVER);
  expect(h.summaryCalls).toHaveLength(2);
  expect(h.compactions()[0]?.summary).toContain('SYNC SUMMARY');
}, 30_000);

it('a summarizer that ignores abort still releases the slot on timeout and compacts synchronously', async () => {
  let calls = 0;
  const h = await backgroundSession({
    timeoutMs: 30,
    summarizer: {
      summarize: () => {
        calls += 1;
        return new Promise(() => {});
      },
    },
  });
  await h.turn('turn A', AT_RATIO);
  await new Promise((resolve) => setTimeout(resolve, 80));
  expect(calls).toBe(1);
  await h.turn('still under the threshold', AT_RATIO + 1_000);
  expect(calls).toBe(1);
  const crossing = h.turn('crossing', OVER);
  const outcome = await Promise.race([
    crossing.then(() => 'done' as const),
    new Promise<'hung'>((resolve) => setTimeout(() => resolve('hung'), 3_000)),
  ]);
  expect(outcome).toBe('done');
  expect(calls).toBe(1);
  expect(h.summaryCalls).toHaveLength(1);
  expect(h.compactions()[0]?.summary).toContain('SYNC SUMMARY');
}, 20_000);

it('a context edit of a summarized entry falls back to the synchronous summary', async () => {
  const h = await backgroundSession();
  h.summaryPlans.push({ text: 'BG SUMMARY' });
  await h.turn('turn A', AT_RATIO);
  await h.settle();
  h.manager.appendContextEdit(userEntryId(h.summaryCalls[0].branch, 'read the spec'), null);
  await h.turn('crossing', OVER);
  expect(h.compactions()[0]?.summary).toContain('SYNC SUMMARY');
  expect(h.compactions()[0]?.summary).not.toContain('BG SUMMARY');
}, 30_000);

it('a context edit of an entry kept after the cut still adopts the prepared summary', async () => {
  const h = await backgroundSession();
  h.summaryPlans.push({ text: 'BG SUMMARY' });
  await h.turn('turn A', AT_RATIO);
  await h.settle();
  h.manager.appendContextEdit(userEntryId(h.summaryCalls[0].branch, 'turn A'), null);
  await h.turn('crossing', OVER);
  expect(h.compactions()[0]?.summary).toContain('BG SUMMARY');
}, 30_000);

it('microcompact clearing a summarized tool result still adopts the prepared summary', async () => {
  const h = await backgroundSession({ seed: seedReadSpec });
  h.summaryPlans.push({ text: 'BG SUMMARY' });
  await h.turn('turn A', AT_RATIO);
  await h.settle();
  // microcompact 在轮次结束时把最旧的工具结果换成占位：预备摘要读的是清空前的全文，只多不少
  const read = h.summaryCalls[0].branch.find(
    (entry) => entry.type === 'message' && entry.message.role === 'toolResult'
  );
  h.manager.appendContextEdit(read!.id, {
    content: [{ type: 'text', text: MICROCOMPACT_PLACEHOLDER }],
  });
  await h.turn('crossing', OVER);
  expect(h.summaryCalls).toHaveLength(1);
  expect(h.compactions()[0]?.summary).toContain('BG SUMMARY');
}, 30_000);

it('reloading the session aborts an in-flight background summary', async () => {
  const h = await backgroundSession();
  const gate = deferred();
  h.summaryPlans.push({ text: 'BG SUMMARY', gate: gate.promise });
  await h.turn('turn A', AT_RATIO);
  expect(h.summaryCalls[0]?.signal?.aborted).toBe(false);
  await h.session.reload();
  expect(h.summaryCalls[0]?.signal?.aborted).toBe(true);
  gate.resolve();
}, 30_000);

it('switching off aborts an in-flight background summary when the next turn ends', async () => {
  const h = await backgroundSession();
  const gate = deferred();
  h.summaryPlans.push({ text: 'BG SUMMARY', gate: gate.promise });
  await h.turn('turn A', AT_RATIO);
  expect(h.summaryCalls[0]?.signal?.aborted).toBe(false);
  h.setConfig({ enabled: false, ratio: 0.65, claudeNative: false });
  await h.turn('turn B', AT_RATIO + 1_000);
  expect(h.summaryCalls[0]?.signal?.aborted).toBe(true);
  gate.resolve();
}, 30_000);

it('keeps the wrapped extension name', () => {
  const wrapped = withBackgroundCompaction(agyCompactGuardExtension, {
    config: () => ({ enabled: true, ratio: 0.65, claudeNative: false }),
    summarizer: piCompactSummarizer,
  });
  expect(wrapped.name).toBe(agyCompactGuardExtension.name);
  expect(typeof (wrapped.factory as ExtensionFactory)).toBe('function');
});
