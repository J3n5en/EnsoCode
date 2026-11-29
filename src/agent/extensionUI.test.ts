import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { getModel } from '@earendil-works/pi-ai/compat';
import {
  type AgentSession,
  createAgentSession,
  DefaultResourceLoader,
  type ExtensionCommandContext,
  type ExtensionFactory,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from '@earendil-works/pi-coding-agent';
import type { AskRequestInfo } from '@shared/types/agent';
import { afterEach, expect, it, vi } from 'vitest';
import { AskManager, type AskResolution } from './ask';
import { bindExtensionUI } from './extensionUI';

const model = getModel('openai', 'gpt-4o-mini');
if (!model) throw new Error('Test model is not available in the bundled Pi catalog.');

type Probe = (ui: ExtensionCommandContext['ui']) => Promise<unknown>;

const cleanups: Array<() => void> = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0)) cleanup();
});

/** 真实 pi 会话 + 一个注册了 /probe 命令的内联扩展；命令不进模型，处理函数里调 ctx.ui */
async function setup() {
  const root = mkdtempSync(path.join(tmpdir(), 'enso-extension-ui-'));
  const cwd = path.join(root, 'workspace');
  const agentDir = path.join(root, 'agent');
  mkdirSync(cwd, { recursive: true });
  mkdirSync(agentDir, { recursive: true });
  const runtime = await ModelRuntime.create({
    authPath: path.join(agentDir, 'auth.json'),
    modelsPath: path.join(agentDir, 'models.json'),
    refreshOnCreate: false,
  });
  const streamSimple = vi.spyOn(runtime, 'streamSimple');
  let current: Probe = async () => undefined;
  const last: { outcome?: { hasUI: boolean; result: unknown } } = {};
  const probeExtension: ExtensionFactory = (pi) => {
    pi.registerCommand('probe', {
      description: 'Calls ctx.ui',
      handler: async (_args, ctx) => {
        const hasUI = ctx.hasUI;
        last.outcome = { hasUI, result: await current(ctx.ui) };
      },
    });
  };
  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    systemPrompt: 'Extension UI test.',
    extensionFactories: [probeExtension],
  });
  await resourceLoader.reload();
  const { session } = await createAgentSession({
    cwd,
    agentDir,
    modelRuntime: runtime,
    model,
    thinkingLevel: 'off',
    resourceLoader,
    sessionManager: SessionManager.create(cwd, path.join(root, 'sessions')),
    settingsManager: SettingsManager.inMemory({
      retry: { enabled: false },
      compaction: { enabled: false },
    }),
    noTools: 'builtin',
  });
  cleanups.push(() => {
    session.dispose();
    rmSync(root, { recursive: true, force: true });
  });

  const infos: AskRequestInfo[] = [];
  const resolved: { requestId: string; resolution?: AskResolution }[] = [];
  const asks = new AskManager(
    (info) => infos.push(info),
    (requestId, resolution) => resolved.push({ requestId, resolution })
  );
  const state = { open: true };
  const probe = async (fn: Probe): Promise<{ hasUI: boolean; result: unknown }> => {
    current = fn;
    last.outcome = undefined;
    await session.prompt('/probe');
    if (!last.outcome) throw new Error('/probe did not run');
    return last.outcome;
  };
  /** 跑 /probe，等卡片出现后用 answer 收尾 */
  const probeAnswering = async (fn: Probe, answer: (info: AskRequestInfo) => void) => {
    const count = infos.length;
    const run = probe(fn);
    await vi.waitFor(() => expect(infos).toHaveLength(count + 1));
    answer(infos[count]);
    return run;
  };
  return {
    session: session as AgentSession,
    asks,
    infos,
    resolved,
    state,
    streamSimple,
    probe,
    probeAnswering,
    bind: () => bindExtensionUI(session.extensionRunner, asks, () => state.open),
  };
}

it('绑定前 hasUI 为 false、confirm 为 false；绑定后 hasUI 为 true，命令不进模型', async () => {
  const h = await setup();
  expect(await h.probe((ui) => ui.confirm('Delete?', 'x'))).toEqual({
    hasUI: false,
    result: false,
  });
  h.bind();
  const out = await h.probeAnswering(
    (ui) => ui.confirm('Delete?', ''),
    (info) => h.asks.respond(info.requestId, 'Yes')
  );
  expect(out).toEqual({ hasUI: true, result: true });
  expect(h.streamSimple).not.toHaveBeenCalled();
});

it('confirm：卡片是 Yes/No，问题带正文；Yes 为 true、No 为 false', async () => {
  const h = await setup();
  h.bind();
  const yes = await h.probeAnswering(
    (ui) => ui.confirm('Delete branch?', 'feature/x will be removed'),
    (info) => h.asks.respond(info.requestId, 'Yes')
  );
  expect(yes.result).toBe(true);
  expect(h.infos[0]).toMatchObject({
    question: 'Delete branch?\n\nfeature/x will be removed',
    options: ['Yes', 'No'],
    extension: { kind: 'confirm' },
  });
  expect(h.infos[0].recommended).toBeUndefined();
  const no = await h.probeAnswering(
    (ui) => ui.confirm('Delete branch?', ''),
    (info) => h.asks.respond(info.requestId, 'No')
  );
  expect(no.result).toBe(false);
  expect(h.infos[1].question).toBe('Delete branch?');
  expect(h.asks.snapshot()).toEqual([]);
});

it('select：只认逐字一致的选项；非选项与取消都得 undefined', async () => {
  const h = await setup();
  h.bind();
  const pick = (answer: string) =>
    h.probeAnswering(
      (ui) => ui.select('Which env?', ['staging', 'prod']),
      (info) => h.asks.respond(info.requestId, answer)
    );
  expect((await pick('prod')).result).toBe('prod');
  expect(h.infos[0]).toMatchObject({
    options: ['staging', 'prod'],
    extension: { kind: 'select' },
  });
  expect((await pick('qa')).result).toBeUndefined();
  expect((await pick('prod ')).result).toBeUndefined();
  expect((await pick('')).result).toBeUndefined();
  expect(h.asks.snapshot()).toEqual([]);
});

it('select 选项为空、重复、含空串或空白项时直接 undefined，不弹卡', async () => {
  const h = await setup();
  h.bind();
  for (const options of [[], ['a', 'a'], ['a', ''], ['a', '  '], 'a' as unknown as string[]]) {
    expect((await h.probe((ui) => ui.select('Pick', options))).result).toBeUndefined();
  }
  expect(h.infos).toEqual([]);
});

it('input：带占位提示，文本原样返回；空串是取消', async () => {
  const h = await setup();
  h.bind();
  const text = await h.probeAnswering(
    (ui) => ui.input('Commit message', 'fix: …'),
    (info) => h.asks.respond(info.requestId, '  keep spaces ')
  );
  expect(text.result).toBe('  keep spaces ');
  expect(h.infos[0].options).toBeUndefined();
  expect(h.infos[0].extension).toEqual({ kind: 'input', placeholder: 'fix: …' });
  const cancelled = await h.probeAnswering(
    (ui) => ui.input('Commit message'),
    (info) => h.asks.respond(info.requestId, '')
  );
  expect(cancelled.result).toBeUndefined();
  expect(h.infos[1].extension).toEqual({ kind: 'input' });
});

it('opts.timeout 到点按取消收尾，卡片随之撤掉', async () => {
  const h = await setup();
  h.bind();
  const before = Date.now();
  const out = await h.probe((ui) => ui.confirm('Proceed?', '', { timeout: 30 }));
  expect(out.result).toBe(false);
  expect(h.infos[0].expiresAt).toBeGreaterThanOrEqual(before + 30);
  expect(h.resolved).toEqual([{ requestId: h.infos[0].requestId, resolution: { by: 'timeout' } }]);
  expect(h.asks.snapshot()).toEqual([]);
});

it('扩展自己的 signal 中止：undefined，卡片撤掉；已中止的 signal 不弹卡', async () => {
  const h = await setup();
  h.bind();
  const controller = new AbortController();
  const out = await h.probeAnswering(
    (ui) => ui.select('Pick', ['a', 'b'], { signal: controller.signal }),
    () => controller.abort()
  );
  expect(out.result).toBeUndefined();
  expect(h.resolved.map((entry) => entry.requestId)).toEqual([h.infos[0].requestId]);
  expect(h.asks.snapshot()).toEqual([]);
  expect((await h.probe((ui) => ui.input('x', '', { signal: controller.signal }))).result).toBe(
    undefined
  );
  expect(h.infos).toHaveLength(1);
});

it('会话中止（cancelAll）时 confirm 得 false', async () => {
  const h = await setup();
  h.bind();
  const out = await h.probeAnswering(
    (ui) => ui.confirm('Proceed?', ''),
    () => h.asks.cancelAll()
  );
  expect(out.result).toBe(false);
});

it('会话已关时不弹卡；答复到达前关掉也不算数', async () => {
  const h = await setup();
  h.bind();
  h.state.open = false;
  expect((await h.probe((ui) => ui.confirm('Proceed?', ''))).result).toBe(false);
  expect((await h.probe((ui) => ui.select('Pick', ['a']))).result).toBeUndefined();
  expect(h.infos).toEqual([]);
  h.state.open = true;
  const out = await h.probeAnswering(
    (ui) => ui.confirm('Proceed?', ''),
    (info) => {
      h.state.open = false;
      h.asks.respond(info.requestId, 'Yes');
    }
  );
  expect(out.result).toBe(false);
});

it('无人值守：不弹卡，直接按取消答', async () => {
  const h = await setup();
  h.bind();
  h.asks.autoReject = true;
  h.asks.relay = { name: 'Secretary' };
  expect((await h.probe((ui) => ui.confirm('Proceed?', ''))).result).toBe(false);
  expect((await h.probe((ui) => ui.select('Pick', ['a']))).result).toBeUndefined();
  expect((await h.probe((ui) => ui.input('Name'))).result).toBeUndefined();
  expect(h.infos).toEqual([]);
});

it('截止时间过后才到的 Yes 不放行，按超时收尾', async () => {
  const h = await setup();
  h.bind();
  const out = await h.probeAnswering(
    (ui) => ui.confirm('Proceed?', '', { timeout: 60_000 }),
    (info) => {
      vi.spyOn(Date, 'now').mockReturnValue((info.expiresAt ?? 0) + 1);
      h.asks.respond(info.requestId, 'Yes');
    }
  );
  expect(out.result).toBe(false);
  expect(h.resolved.at(-1)?.resolution).toEqual({ by: 'timeout' });
});
