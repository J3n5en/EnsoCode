// 真 pi AgentSession + 真 pi-ai Anthropic 请求构造：fetch 换成假的 Anthropic 端点，看线上真正发出的请求体。
// 后台压缩对 Claude 直连模型改用原生压缩，换入后下一次请求把摘要换成签名块；任何失败都回落通用摘要。
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Api, AssistantMessage, Model } from '@earendil-works/pi-ai';
import { getModel } from '@earendil-works/pi-ai/compat';
import {
  type AgentSession,
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  type SessionEntry,
  SessionManager,
  SettingsManager,
} from '@earendil-works/pi-coding-agent';
import type { BackgroundCompaction } from '@shared/backgroundCompaction';
import { afterEach, expect, it, vi } from 'vitest';
import { agyCompactGuardExtension } from './agy/compactGuard';
import { piCompactSummarizer, withBackgroundCompaction } from './backgroundCompact';
import {
  COMPACT_BETA,
  claudeNativeCompactionExtension,
  claudeNativeSessionRequest,
  claudeNativeSummarizer,
  type LastRequest,
  REJECTED_ENTRY,
} from './claudeNativeCompaction';

type Json = Record<string, unknown>;

const catalogModel = getModel('anthropic', 'claude-opus-5-5');
const catalogOther = getModel('anthropic', 'claude-sonnet-5-5');
if (!catalogModel || !catalogOther) throw new Error('Claude models missing from the Pi catalog.');
// 窗口缩到 128k，好用少量 token 越过阈值
const model = { ...catalogModel, contextWindow: 128_000 } as Model<Api>;
const otherModel = { ...catalogOther, contextWindow: 128_000 } as Model<Api>;
const proxyModel = { ...model, baseUrl: 'https://openrouter.ai/api' } as Model<Api>;

const COMPACTION = { enabled: true, reserveTokens: 16_384, keepRecentTokens: 2_000 };
const THRESHOLD = 128_000 - 16_384;
const AT_RATIO = Math.ceil(THRESHOLD * 0.7);
const OVER = THRESHOLD + 500;
const SUMMARY_PROMPT = 'You are a context summarization assistant';
const ON: BackgroundCompaction = { enabled: true, ratio: 0.65, claudeNative: true };

/** API 返回的块：带一个未知字段，回放时必须原样带回 */
const BLOCK = {
  type: 'compaction',
  content: 'NATIVE SUMMARY of the spec and the plan',
  signature: 'sig-abc123',
  future_field: { kept: true },
};

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function sse(events: Json[]): Response {
  const text = events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
  return new Response(text.join(''), {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

let messageSeq = 0;
function messageStart(inputTokens: number): Json {
  return {
    type: 'message_start',
    message: {
      id: `msg_${++messageSeq}`,
      type: 'message',
      role: 'assistant',
      model: model.id,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: inputTokens, output_tokens: 1 },
    },
  };
}

function textReply(text: string, contextTokens: number): Response {
  return sse([
    messageStart(Math.max(0, contextTokens - 10)),
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 10 } },
    { type: 'message_stop' },
  ]);
}

const ITERATIONS = [{ type: 'compaction', input_tokens: 70_000, output_tokens: 1_200 }];

function compactionReply(blocks: unknown[], stopReason = 'compaction'): Response {
  return sse([
    messageStart(0),
    { type: 'ping' },
    ...blocks.flatMap((block, index) => [
      { type: 'content_block_start', index, content_block: block },
      { type: 'content_block_stop', index },
    ]),
    {
      type: 'message_delta',
      delta: { stop_reason: stopReason },
      usage: { output_tokens: 0, iterations: ITERATIONS },
    },
    { type: 'message_stop' },
  ]);
}

function apiError(status: number, type: string, message: string): Response {
  return new Response(JSON.stringify({ type: 'error', error: { type, message } }), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

type Responder = (signal: AbortSignal | undefined) => Response | Promise<Response>;

/** native：本 PR 的接线；main：合入前的接线，只有 #959 的后台压缩，没有原生压缩的摘要器、回放扩展与流包装 */
type Wiring = 'native' | 'main';

const hang: Responder = (signal) =>
  new Promise((_, reject) => {
    const fail = () => reject(new DOMException('aborted', 'AbortError'));
    if (signal?.aborted) fail();
    signal?.addEventListener('abort', fail, { once: true });
  });

interface Wire {
  body: Json;
  beta: string[];
}

function assistant(text: string, contextTokens: number): AssistantMessage {
  return {
    role: 'assistant',
    content: [{ type: 'text', text }],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: contextTokens - 10,
      output: 10,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: contextTokens,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: 'stop',
    timestamp: Date.now(),
  };
}

const user = (text: string) => ({
  role: 'user' as const,
  content: [{ type: 'text' as const, text }],
  timestamp: Date.now(),
});

/** 假 Anthropic 端点：压缩请求、通用摘要请求、会话请求分开答 */
function fakeAnthropic() {
  const wire: Wire[] = [];
  const compactionPlans: Responder[] = [];
  const chatPlans: Responder[] = [];
  let contextTokens = 1_000;
  let replies = 0;
  const fetch = vi.fn(async (_input: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as Json;
    const beta = new Headers(init?.headers).get('anthropic-beta');
    wire.push({ body, beta: beta ? beta.split(',').map((item) => item.trim()) : [] });
    const signal = init?.signal ?? undefined;
    if (body.compaction) {
      return (compactionPlans.shift() ?? (() => compactionReply([BLOCK])))(signal);
    }
    if (JSON.stringify(body.system ?? '').includes(SUMMARY_PROMPT)) {
      return textReply('FALLBACK SUMMARY', 100);
    }
    const plan = chatPlans.shift();
    return plan ? plan(signal) : textReply(`reply ${++replies}`, contextTokens);
  });
  return {
    fetch,
    wire,
    compactionPlans,
    chatPlans,
    setContextTokens: (tokens: number) => {
      contextTokens = tokens;
    },
    compactionRequests: () => wire.filter((request) => request.body.compaction),
    chatRequests: () =>
      wire.filter(
        (request) =>
          !request.body.compaction &&
          !JSON.stringify(request.body.system ?? '').includes(SUMMARY_PROMPT)
      ),
    summaryRequests: () =>
      wire.filter((request) => JSON.stringify(request.body.system ?? '').includes(SUMMARY_PROMPT)),
  };
}

async function openSession(
  root: string,
  manager: SessionManager,
  options: {
    model: Model<Api>;
    config: () => BackgroundCompaction;
    timeoutMs?: number;
    wiring: Wiring;
  }
) {
  const cwd = path.join(root, 'workspace');
  const agentDir = path.join(root, 'agent');
  const runtime = await ModelRuntime.create({
    authPath: path.join(agentDir, 'auth.json'),
    modelsPath: path.join(agentDir, 'models.json'),
    refreshOnCreate: false,
  });
  vi.spyOn(runtime, 'hasConfiguredAuth').mockReturnValue(true);
  vi.spyOn(runtime, 'checkAuth').mockResolvedValue({ type: 'api_key' });
  let last: LastRequest | undefined;
  let session!: AgentSession;
  const native = options.wiring === 'native';
  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    systemPrompt: 'claude native compaction test',
    extensionFactories: native
      ? [
          withBackgroundCompaction(agyCompactGuardExtension, {
            config: options.config,
            summarizer: claudeNativeSummarizer(piCompactSummarizer, {
              config: options.config,
              lastRequest: () => last,
              runInPrivacyScope: (work) => work(),
              timeoutMs: options.timeoutMs,
            }),
          }),
          claudeNativeCompactionExtension(options.config),
        ]
      : [
          withBackgroundCompaction(agyCompactGuardExtension, {
            config: options.config,
            summarizer: piCompactSummarizer,
          }),
        ],
  });
  await resourceLoader.reload();
  ({ session } = await createAgentSession({
    cwd,
    agentDir,
    modelRuntime: runtime,
    model: options.model,
    thinkingLevel: 'off',
    resourceLoader,
    sessionManager: manager,
    settingsManager: SettingsManager.inMemory({
      retry: { enabled: false },
      compaction: COMPACTION,
    }),
    noTools: 'builtin',
  }));
  cleanups.push(() => session.dispose());
  if (!native) return session;
  // 与 supervisor 的流包装同口径：记下上一次会话请求（forkBase），带块的请求走原生回放包装
  const stream = session.agent.streamFunction;
  session.agent.streamFunction = (requestModel, context, requestOptions) => {
    const request = claudeNativeSessionRequest(
      options.config(),
      requestModel,
      manager,
      requestOptions
    );
    if (request.options?.sessionId === session.sessionId) {
      last = {
        model: requestModel,
        messages: [...context.messages],
        options: request.options,
        stream: (m, c, o) => stream.call(session.agent, m, c, o),
        selection: { provider: session.model!.provider, id: session.model!.id },
      };
    }
    return request.send(() => stream.call(session.agent, requestModel, context, request.options));
  };
  session.subscribe((event) => {
    if (event.type === 'message_end' && event.message.role === 'assistant' && last && !last.reply)
      last.reply = event.message as AssistantMessage;
  });
  return session;
}

async function nativeSession(
  options: {
    model?: Model<Api>;
    config?: BackgroundCompaction;
    timeoutMs?: number;
    wiring?: Wiring;
  } = {}
) {
  vi.stubEnv('ANTHROPIC_API_KEY', 'test-key-not-real');
  const server = fakeAnthropic();
  vi.stubGlobal('fetch', server.fetch);
  const firstMessageSeq = messageSeq;
  const root = mkdtempSync(path.join(tmpdir(), 'enso-claude-native-'));
  mkdirSync(path.join(root, 'workspace'), { recursive: true });
  mkdirSync(path.join(root, 'agent'), { recursive: true });
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  let config = options.config ?? ON;
  const settings = {
    model: options.model ?? model,
    config: () => config,
    timeoutMs: options.timeoutMs,
    wiring: options.wiring ?? 'native',
  };
  const manager = SessionManager.create(path.join(root, 'workspace'), path.join(root, 'sessions'));
  manager.appendMessage(user('read the spec'));
  manager.appendMessage(assistant('a'.repeat(40_000), 12_000));
  manager.appendMessage(user(`now plan the work: ${'b'.repeat(12_000)}`));
  manager.appendMessage(assistant('plan ready', 16_000));
  let session = await openSession(root, manager, settings);
  const turn = async (text: string, tokens: number) => {
    server.setContextTokens(tokens);
    await session.prompt(text);
    await session.waitForIdle();
  };
  const compactions = () =>
    session.sessionManager
      .getBranch()
      .filter(
        (entry): entry is Extract<SessionEntry, { type: 'compaction' }> =>
          entry.type === 'compaction'
      );
  return {
    server,
    turn,
    compactions,
    session: () => session,
    /** 线上请求；抹掉每次运行都不同的临时目录与假端点的回复 id，两次运行才能逐条比 */
    normalizedWire: (): unknown[] =>
      JSON.parse(
        JSON.stringify(server.wire)
          .replaceAll(root, '<root>')
          .replace(/msg_(\d+)/g, (_, seq: string) => `msg_${Number(seq) - firstMessageSeq}`)
      ),
    /** 会话条目的形状：类型序列，压缩条目的内容与切点位置（条目 id 每次运行都不同） */
    entryShape: () => {
      const branch = session.sessionManager.getBranch();
      return {
        types: branch.map((entry) =>
          entry.type === 'custom' ? `custom:${entry.customType}` : entry.type
        ),
        compactions: compactions().map((entry) => ({
          summary: entry.summary,
          tokensBefore: entry.tokensBefore,
          details: entry.details,
          usage: entry.usage,
          fromHook: entry.fromHook,
          kept: branch.findIndex((item) => item.id === entry.firstKeptEntryId),
        })),
      };
    },
    settle: () => new Promise((resolve) => setTimeout(resolve, 30)),
    setConfig: (next: BackgroundCompaction) => {
      config = next;
    },
    /** 同一会话文件重新打开：只靠落盘的条目 */
    reopen: async () => {
      const file = session.sessionManager.getSessionFile();
      if (!file) throw new Error('session was not persisted');
      session.dispose();
      session = await openSession(
        root,
        SessionManager.open(file, path.join(root, 'sessions')),
        settings
      );
    },
  };
}

const texts = (message: unknown): string[] => {
  const content = (message as { content?: unknown }).content;
  if (typeof content === 'string') return [content];
  return Array.isArray(content)
    ? content.flatMap((block) =>
        typeof (block as Json).text === 'string' ? [(block as Json).text as string] : []
      )
    : [];
};
const allTexts = (body: Json) => (body.messages as unknown[]).flatMap(texts).join('\n');

/** 准备一次原生摘要，再越过阈值让 pi 压缩换入 */
async function compactNatively(h: Awaited<ReturnType<typeof nativeSession>>) {
  await h.turn('turn A', AT_RATIO);
  await h.settle();
  await h.turn('crossing', OVER);
}

it('generates the summary with a compaction request that replays the last session request', async () => {
  const h = await nativeSession();
  await h.turn('turn A', AT_RATIO);
  await h.settle();
  const [compaction] = h.server.compactionRequests();
  const lastChat = h.server.chatRequests().at(-1)!;
  expect(compaction.body.compaction).toEqual({ type: 'summarize' });
  // 与上一次会话请求同一份 messages / system / tools / thinking
  expect(compaction.body.messages).toEqual(lastChat.body.messages);
  expect(compaction.body.system).toEqual(lastChat.body.system);
  expect(compaction.body.thinking).toEqual(lastChat.body.thinking);
  expect(compaction.body.model).toBe(model.id);
  // 会话请求走 message threads；压缩请求不能带 thread
  expect(lastChat.body).toHaveProperty('thread');
  expect(compaction.body).not.toHaveProperty('thread');
  expect(compaction.body).not.toHaveProperty('stop_sequences');
  // 原有 beta 仍在（会话 threads beta 只随会话 id 出现），追加 compact beta
  const sessionBetas = lastChat.beta.filter((beta) => !beta.startsWith('message-threads'));
  expect(sessionBetas.length).toBeGreaterThan(0);
  expect(compaction.beta).toEqual(expect.arrayContaining([...sessionBetas, COMPACT_BETA]));
  // 不带会话 id：没有 threads beta，也不会起 cache warmer
  expect(compaction.beta.some((beta) => beta.startsWith('message-threads'))).toBe(false);
  expect(h.server.summaryRequests()).toHaveLength(0);
}, 30_000);

it('swaps in the native block: the next session request starts with the exact block', async () => {
  const h = await nativeSession();
  await compactNatively(h);
  const [entry] = h.compactions();
  expect(entry.summary).toBe(BLOCK.content);
  expect(entry.details).toMatchObject({ claudeNative: { model: model.id, block: BLOCK } });
  // 压缩的计费只在 usage.iterations 里：记进压缩条目，按模型单价算钱
  expect(entry.usage).toMatchObject({
    input: 70_000,
    output: 1_200,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 71_200,
  });
  expect(entry.usage?.cost.total).toBeCloseTo(
    (70_000 * model.cost.input + 1_200 * model.cost.output) / 1_000_000
  );
  expect(h.server.summaryRequests()).toHaveLength(0);
  // 切点是 turn A 的回复：它及之后原样保留
  expect(entry.firstKeptEntryId).toBe(
    h
      .session()
      .sessionManager.getBranch()
      .find(
        (item) =>
          item.type === 'message' &&
          item.message.role === 'assistant' &&
          texts(item.message).join('') === 'reply 1'
      )?.id
  );

  await h.turn('after', 2_000);
  const after = h.server.chatRequests().at(-1)!;
  const [first, ...rest] = after.body.messages as Json[];
  expect(first).toEqual({ role: 'assistant', content: [BLOCK] });
  expect(JSON.stringify((first.content as unknown[])[0])).toBe(JSON.stringify(BLOCK));
  expect(allTexts(after.body)).not.toContain('read the spec');
  expect(allTexts(after.body)).not.toContain('turn A');
  expect(allTexts(after.body)).not.toContain(BLOCK.content);
  const tail = rest.filter((message) => message.role !== 'system');
  expect(tail[0]).toEqual({ role: 'assistant', content: [{ type: 'text', text: 'reply 1' }] });
  expect(tail.map((message) => texts(message).join(''))).toEqual([
    'reply 1',
    'crossing',
    'reply 2',
    'after',
  ]);
  expect(after.beta).toContain(COMPACT_BETA);
  expect(after.beta.length).toBeGreaterThan(1);
  expect(h.server.chatRequests().at(-2)!.body).toHaveProperty('thread');
  expect(after.body).not.toHaveProperty('thread');
}, 30_000);

it('a second native compaction replays the first block inside its own request', async () => {
  const h = await nativeSession();
  await compactNatively(h);
  const second = { ...BLOCK, content: 'SECOND SUMMARY', signature: 'sig-2' };
  h.server.compactionPlans.push(() => compactionReply([second]));
  // 压缩后的尾巴得够长，pi 才有可摘要的前缀
  await h.turn(`turn B: ${'c'.repeat(12_000)}`, AT_RATIO);
  await h.settle();
  const request = h.server.compactionRequests()[1];
  expect((request.body.messages as Json[])[0]).toEqual({ role: 'assistant', content: [BLOCK] });
  await h.turn('crossing again', OVER);
  expect(h.compactions().at(-1)?.summary).toBe('SECOND SUMMARY');
  await h.turn('after', 2_000);
  const after = h.server.chatRequests().at(-1)!;
  expect((after.body.messages as Json[])[0]).toEqual({ role: 'assistant', content: [second] });
}, 30_000);

// pi 1.11 起新增的 Claude Opus/Sonnet 5.6：直连时也应走原生压缩，不能静默退回普通摘要
it.each(['claude-opus-5-6', 'claude-sonnet-5-6'] as const)(
  '%s 直连走原生压缩，不退回普通摘要',
  async (id) => {
    const catalog = getModel('anthropic', id);
    expect(catalog).toBeDefined();
    const h = await nativeSession({
      model: { ...catalog!, contextWindow: 128_000 } as Model<Api>,
    });
    await compactNatively(h);
    expect(h.server.compactionRequests().length).toBeGreaterThan(0);
    const [entry] = h.compactions();
    expect(entry.details).toMatchObject({ claudeNative: { model: id, block: BLOCK } });
    expect(h.server.summaryRequests()).toHaveLength(0);
    await h.turn('after', 2_000);
    expect((h.server.chatRequests().at(-1)!.body.messages as Json[])[0]).toEqual({
      role: 'assistant',
      content: [BLOCK],
    });
  },
  30_000
);

it('another model, or the same model behind a proxy base URL, gets the plain text summary', async () => {
  const h = await nativeSession();
  await compactNatively(h);
  await h.session().setModel(otherModel);
  await h.turn('on sonnet', 2_000);
  const onOther = h.server.chatRequests().at(-1)!;
  expect(texts((onOther.body.messages as Json[])[0]).join('')).toContain(BLOCK.content);
  expect(JSON.stringify(onOther.body)).not.toContain('sig-abc123');
  expect(onOther.beta).not.toContain(COMPACT_BETA);
  // 换回原模型：块又回来
  await h.session().setModel(model);
  await h.turn('back on opus', 2_000);
  expect((h.server.chatRequests().at(-1)!.body.messages as Json[])[0]).toEqual({
    role: 'assistant',
    content: [BLOCK],
  });

  const proxied = await nativeSession({ model: proxyModel });
  await compactNatively(proxied);
  expect(proxied.server.compactionRequests()).toHaveLength(0);
  expect(proxied.compactions()[0].summary).toContain('FALLBACK SUMMARY');
  await proxied.turn('after', 2_000);
  const plain = proxied.server.chatRequests().at(-1)!;
  expect(texts((plain.body.messages as Json[])[0]).join('')).toContain('FALLBACK SUMMARY');
  expect(plain.beta).not.toContain(COMPACT_BETA);
}, 60_000);

it.each([
  ['a 400 error', () => apiError(400, 'invalid_request_error', 'compaction is not supported')],
  [
    'a 529 that stays unavailable',
    () => apiError(529, 'overloaded_error', 'compaction_unavailable'),
  ],
  ['another stop reason', () => compactionReply([], 'max_tokens')],
  ['a block without a signature', () => compactionReply([{ type: 'compaction', content: 'x' }])],
  ['no block (a proxy dropped it)', () => compactionReply([{ type: 'text', text: 'hi' }])],
  ['two blocks', () => compactionReply([BLOCK, { ...BLOCK, signature: 'other' }])],
  ['a timeout', null],
] as const)(
  '%s falls back to the generic summary',
  async (_case, respond) => {
    const h = await nativeSession({ timeoutMs: respond ? undefined : 100 });
    for (let i = 0; i < 5; i++) h.server.compactionPlans.push(respond ?? hang);
    await compactNatively(h);
    expect(h.server.compactionRequests().length).toBeGreaterThan(0);
    const [entry] = h.compactions();
    expect(entry.summary).toContain('FALLBACK SUMMARY');
    expect(entry.details).not.toHaveProperty('claudeNative');
    await h.turn('after', 2_000);
    const after = h.server.chatRequests().at(-1)!;
    expect(texts((after.body.messages as Json[])[0]).join('')).toContain('FALLBACK SUMMARY');
    expect(after.beta).not.toContain(COMPACT_BETA);
  },
  30_000
);

it('a rejected replay is resent transparently as text, and stays text afterwards and after reopening', async () => {
  const h = await nativeSession();
  await compactNatively(h);
  h.server.chatPlans.push(() =>
    apiError(400, 'invalid_request_error', 'compaction_signature_invalid: signature mismatch')
  );
  const before = h.server.chatRequests().length;
  await h.turn('after', 2_000);
  // 被拒的一次加重发的一次，不多发
  const sent = h.server.chatRequests().slice(before);
  expect(sent).toHaveLength(2);
  const [rejected, resent] = sent;
  expect((rejected.body.messages as Json[])[0]).toEqual({ role: 'assistant', content: [BLOCK] });
  expect(texts((resent.body.messages as Json[])[0]).join('')).toContain(BLOCK.content);
  expect(resent.beta).not.toContain(COMPACT_BETA);
  const lastMessage = h.session().messages.at(-1) as AssistantMessage;
  expect(lastMessage.stopReason).toBe('stop');
  expect(texts(lastMessage).join('')).toMatch(/^reply /);
  const marker = h
    .session()
    .sessionManager.getEntries()
    .find((entry) => entry.type === 'custom' && entry.customType === REJECTED_ENTRY);
  expect(marker).toMatchObject({ data: { compactionId: h.compactions()[0].id } });

  await h.turn('again', 2_000);
  expect(h.server.chatRequests().at(-1)!.beta).not.toContain(COMPACT_BETA);
  await h.reopen();
  await h.turn('after reopen', 2_000);
  const reopened = h.server.chatRequests().at(-1)!;
  expect(texts((reopened.body.messages as Json[])[0]).join('')).toContain(BLOCK.content);
  expect(reopened.beta).not.toContain(COMPACT_BETA);
}, 30_000);

it('the block survives reopening the session', async () => {
  const h = await nativeSession();
  await compactNatively(h);
  await h.reopen();
  await h.turn('after reopen', 2_000);
  const after = h.server.chatRequests().at(-1)!;
  expect((after.body.messages as Json[])[0]).toEqual({ role: 'assistant', content: [BLOCK] });
  expect(after.beta).toContain(COMPACT_BETA);
}, 30_000);

it.each([
  ['the sub-option is off', { enabled: true, ratio: 0.65, claudeNative: false }],
  ['background compaction is off', { enabled: false, ratio: 0.65, claudeNative: true }],
] as const)(
  'when %s nothing native is sent or rewritten',
  async (_case, config) => {
    const h = await nativeSession({ config });
    await compactNatively(h);
    expect(h.server.compactionRequests()).toHaveLength(0);
    expect(h.compactions()[0].summary).toContain('FALLBACK SUMMARY');
    expect(h.compactions()[0].details).not.toHaveProperty('claudeNative');
    await h.turn('after', 2_000);
    expect(h.server.wire.some((request) => request.beta.includes(COMPACT_BETA))).toBe(false);
  },
  30_000
);

it.each([
  ['the sub-option is off', { enabled: true, ratio: 0.65, claudeNative: false }],
  ['background compaction is off', { enabled: false, ratio: 0.65, claudeNative: true }],
] as const)(
  'when %s every request and every entry are the same as without native compaction',
  async (_case, config) => {
    const run = async (wiring: Wiring) => {
      const h = await nativeSession({ config, wiring });
      await compactNatively(h);
      await h.turn('after', 2_000);
      return { wire: h.normalizedWire(), entries: h.entryShape() };
    };
    const main = await run('main');
    // 越过阈值压缩过一次，压缩后还发过会话请求：比的是整条链路
    expect(main.entries.compactions).toHaveLength(1);
    expect(main.wire.length).toBeGreaterThanOrEqual(4);
    expect(await run('native')).toEqual(main);
  },
  60_000
);

it('turning the sub-option off after a native compaction stops replaying the block', async () => {
  const h = await nativeSession();
  await compactNatively(h);
  h.setConfig({ enabled: true, ratio: 0.65, claudeNative: false });
  await h.turn('after', 2_000);
  const after = h.server.chatRequests().at(-1)!;
  expect(texts((after.body.messages as Json[])[0]).join('')).toContain(BLOCK.content);
  expect(after.beta).not.toContain(COMPACT_BETA);
}, 30_000);
