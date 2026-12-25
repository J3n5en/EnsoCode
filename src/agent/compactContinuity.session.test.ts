// 真 pi AgentSession + 压缩连续性扩展（按 supervisor 的接法挂 CompactGate 与 ToolOutputBudget）：
// 只替换模型流，压缩触发、落盘、重开都走 pi 原逻辑。
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AssistantMessage, Context } from '@earendil-works/pi-ai';
import { getModel } from '@earendil-works/pi-ai/compat';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai/utils/event-stream';
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  type SessionEntry,
  SessionManager,
  SettingsManager,
} from '@earendil-works/pi-coding-agent';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { compactContinuityExtension } from './compactContinuity';
import { CompactGate } from './compactGate';
import { ToolOutputBudget } from './toolOutputBudget';

const model = getModel('openai', 'gpt-4o-mini');
if (!model) throw new Error('Test model is not available in the bundled Pi catalog.');
const WINDOW = 128_000;
const RESERVE = 16_384;
const OVER = WINDOW - RESERVE + 500;

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  vi.restoreAllMocks();
});

function reply(text: string, tokens: number, stopReason: 'stop' | 'error' = 'stop') {
  return {
    role: 'assistant',
    content: [{ type: 'text', text }],
    api: model!.api,
    provider: model!.provider,
    model: model!.id,
    usage: {
      input: Math.max(0, tokens - 10),
      output: tokens > 0 ? 10 : 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: tokens,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason,
    ...(stopReason === 'error' ? { errorMessage: '529 overloaded' } : {}),
    timestamp: Date.now() + 1,
  } satisfies AssistantMessage;
}

const textOfContext = (context: Context) =>
  context.messages
    .map((m) =>
      typeof m.content === 'string'
        ? m.content
        : m.content.map((b) => (b.type === 'text' ? b.text : '')).join('')
    )
    .join('\n');

function workspace() {
  const root = mkdtempSync(path.join(tmpdir(), 'enso-continuity-session-'));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(path.join(root, 'workspace'), { recursive: true });
  mkdirSync(path.join(root, 'agent'), { recursive: true });
  return root;
}

async function openSession(root: string, options: { reserveTokens?: number; file?: string } = {}) {
  const cwd = path.join(root, 'workspace');
  const agentDir = path.join(root, 'agent');
  const artifacts = path.join(root, 'artifacts');
  const budget = new ToolOutputBudget({ rootDir: artifacts });
  const runtime = await ModelRuntime.create({
    authPath: path.join(agentDir, 'auth.json'),
    modelsPath: path.join(agentDir, 'models.json'),
    refreshOnCreate: false,
  });
  vi.spyOn(runtime, 'hasConfiguredAuth').mockReturnValue(true);
  vi.spyOn(runtime, 'checkAuth').mockResolvedValue({ type: 'api_key' });
  let tokens = 1_000;
  let summary: () => AssistantMessage = () => reply('## Goal\nship it', 1);
  const requests: string[] = [];
  const summaryPrompts: string[] = [];
  const respond = (_model: unknown, context: Context) => {
    const stream = createAssistantMessageEventStream();
    const all = `${context.systemPrompt ?? ''}\n${textOfContext(context)}`;
    if (all.includes('You are a context summarization assistant')) {
      summaryPrompts.push(all);
      const message = summary();
      if (message.stopReason === 'error')
        stream.push({ type: 'error', reason: 'error', error: message });
      else stream.push({ type: 'done', reason: 'stop', message });
      return stream as never;
    }
    requests.push(textOfContext(context));
    stream.push({ type: 'done', reason: 'stop', message: reply('ok', tokens) });
    return stream as never;
  };
  vi.spyOn(runtime, 'streamSimple').mockImplementation(respond as never);
  vi.spyOn(runtime, 'stream').mockImplementation(respond as never);
  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    systemPrompt: 'continuity test',
    extensionFactories: [
      compactContinuityExtension({ artifactStore: () => budget, gate: new CompactGate() }),
    ],
  });
  await resourceLoader.reload();
  const manager = options.file
    ? SessionManager.open(options.file, path.join(root, 'sessions'))
    : SessionManager.create(cwd, path.join(root, 'sessions'));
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
      compaction: {
        enabled: true,
        reserveTokens: options.reserveTokens ?? RESERVE,
        keepRecentTokens: 2_000,
      },
    }),
    noTools: 'builtin',
  });
  cleanups.push(() => session.dispose());
  return {
    session,
    manager,
    budget,
    requests,
    summaryPrompts,
    archives: () => {
      try {
        return readdirSync(artifacts);
      } catch {
        return [];
      }
    },
    answerSummary: (next: () => AssistantMessage) => {
      summary = next;
    },
    compactions: () =>
      manager
        .getBranch()
        .filter((e): e is Extract<SessionEntry, { type: 'compaction' }> => e.type === 'compaction'),
    turn: async (text: string, used: number) => {
      tokens = used;
      await session.prompt(text);
      await session.waitForIdle();
    },
  };
}

const long = (label: string) => `${label} ${'x'.repeat(12_000)}`;

describe('compactContinuity 接在真实会话上', () => {
  it('会话每次重新涨到阈值都会压缩，不会只压第一次', async () => {
    const h = await openSession(workspace());
    for (let round = 1; round <= 3; round++) {
      await h.turn(long(`round ${round} a`), 20_000);
      await h.turn(long(`round ${round} b`), 60_000);
      await h.turn(long(`round ${round} c`), OVER);
      expect(h.compactions()).toHaveLength(round);
    }
  }, 30_000);

  it('压缩确实腾出了空间：之后重新涨满照常再压，不用等到真溢出', async () => {
    const h = await openSession(workspace());
    await h.turn(long('a'), 20_000);
    await h.turn(long('b'), OVER);
    expect(h.compactions()).toHaveLength(1);
    // 压到 10 万（底部大多是系统提示与工具声明）又慢慢涨回来
    await h.turn(long('c'), 100_000);
    await h.turn(long('d'), 106_000);
    await h.turn(long('e'), OVER);
    expect(h.compactions()).toHaveLength(2);
  }, 30_000);

  it('刚压完就贴进一大段：这不是压不动，下次触线照常压', async () => {
    const h = await openSession(workspace());
    await h.turn(long('a'), 20_000);
    await h.turn(long('b'), OVER);
    await h.turn(`paste ${'p'.repeat(360_000)}`, OVER + 4_000);
    expect(h.compactions()).toHaveLength(2);
  }, 30_000);

  it('压了也降不下来：不再每轮重复压缩，剩余空间用掉一半时再试一次', async () => {
    for (const [reserveTokens, floor] of [
      [RESERVE, OVER],
      [65_536, 70_000],
    ]) {
      const h = await openSession(workspace(), { reserveTokens });
      for (let i = 0; i < 6; i++) await h.turn(long(`t${i}`), floor);
      const settled = h.compactions().length;
      expect(settled).toBeLessThanOrEqual(2);
      await h.turn(long('grown'), WINDOW - 2_000);
      expect(h.compactions()).toHaveLength(settled + 1);
    }
  }, 30_000);

  it('用户把 reserveTokens 调大后，按该阈值压缩，不被 85% 门槛拦下', async () => {
    const h = await openSession(workspace(), { reserveTokens: 65_536 });
    await h.turn(long('a'), 20_000);
    await h.turn(long('b'), WINDOW - 65_536 + 500);
    expect(h.compactions()).toHaveLength(1);
  }, 30_000);

  it('一次摘要请求失败后，下一轮仍会再压，且不多留归档', async () => {
    const h = await openSession(workspace());
    await h.turn(long('a'), 20_000);
    h.answerSummary(() => reply('', 0, 'error'));
    await h.turn(long('b'), OVER);
    expect(h.compactions()).toHaveLength(0);
    h.answerSummary(() => reply('## Goal\nship it', 1));
    await h.turn(long('c'), OVER);
    expect(h.compactions()).toHaveLength(1);
    expect(h.archives()).toHaveLength(1);
  }, 30_000);

  it('重开会话后模型仍看到补回的约束与归档指针', async () => {
    const root = workspace();
    const h = await openSession(root);
    await h.turn(`MUST NOT push to main\n${long('a')}`, 20_000);
    await h.turn(long('b'), OVER);
    await h.turn('next', 10_000);
    expect(h.requests.at(-1)).toContain('MUST NOT push to main');
    const before = h.compactions()[0].summary;
    expect(before).toContain('enso-artifact://compact-archive-');
    h.session.dispose();

    const again = await openSession(root, { file: h.manager.getSessionFile() });
    await again.turn('after restart', 10_000);
    expect(again.compactions()[0].summary).toBe(before);
    expect(again.requests.at(-1)).toContain('MUST NOT push to main');
    expect(again.requests.at(-1)).toContain('enso-artifact://compact-archive-');
  }, 30_000);

  it('第二次压缩的指针指向新归档，即使模型把旧归档段落抄了过来', async () => {
    const h = await openSession(workspace());
    await h.turn(long('first-part'), 20_000);
    await h.turn(long('b'), OVER);
    const first = h.compactions()[0].summary;
    h.answerSummary(() => reply(`${first}\n- carried over`, 1));
    await h.turn(long('second-part'), 20_000);
    await h.turn(long('c'), 60_000);
    await h.turn(long('d'), OVER);
    const second = h.compactions()[1].summary;
    const uris = [...second.matchAll(/enso-artifact:\/\/compact-archive-[\w.-]*\w/g)].map(
      (m) => m[0]
    );
    expect(uris.some((uri) => h.budget.read(uri)?.includes('second-part'))).toBe(true);
  }, 30_000);

  it('切点落在一轮中间时，归档含该轮已被压掉的前半段', async () => {
    const h = await openSession(workspace());
    h.manager.appendMessage({ role: 'user', content: 'one long task', timestamp: Date.now() });
    for (const step of ['step-one', 'step-two', 'step-three']) {
      h.manager.appendMessage(reply(long(step), 20_000));
    }
    await h.session.compact();
    const uri = h
      .compactions()[0]
      .summary.match(/enso-artifact:\/\/compact-archive-[\w.-]*\w/)?.[0];
    expect(uri && h.budget.read(uri)).toContain('step-one');
  }, 30_000);

  it('压缩后用户另起话题：提示以最新消息为准，不催模型回到旧任务', async () => {
    const h = await openSession(workspace());
    await h.turn(long('old task'), 20_000);
    await h.turn(long('old task again'), OVER);
    expect(h.compactions()).toHaveLength(1);
    await h.turn('换个话题：解释一下 TCP 握手', 10_000);
    const [, hint] = h.requests.at(-1)!.split('换个话题：解释一下 TCP 握手');
    expect(hint).toContain('Follow the latest user message');
    expect(hint).not.toContain('Continue the active unfinished task');
    expect(hint).toContain('enso-artifact://compact-archive-');
  }, 30_000);

  it('重开后先手动压缩：摘要模型拿到的旧摘要含补回的约束', async () => {
    const root = workspace();
    const first = await openSession(root);
    await first.turn(`MUST NOT push to main\n${long('a')}`, 20_000);
    await first.turn(long('b'), OVER);
    for (const text of ['c', 'd', 'e']) await first.turn(long(text), 60_000);
    first.session.dispose();
    const again = await openSession(root, { file: first.manager.getSessionFile() });
    await again.session.compact();
    expect(again.summaryPrompts.at(-1)).toContain('MUST NOT push to main');
  }, 30_000);
});
