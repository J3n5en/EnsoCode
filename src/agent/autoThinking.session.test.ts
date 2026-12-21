import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type {
  Api,
  AssistantMessage,
  Context,
  Model,
  SimpleStreamOptions,
} from '@earendil-works/pi-ai';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai/utils/event-stream';
import {
  createAgentSession,
  DefaultResourceLoader,
  type InlineExtension,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from '@earendil-works/pi-coding-agent';
import type { SpawnModelConfig, ThinkingLevel } from '@shared/types/agent';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  type AutoThinkingClassifierSource,
  type AutoThinkingLevel,
  type AutoThinkingSessionState,
  createAutoThinkingExtension,
} from './autoThinking';

function assertPrefixHit(prev: CapturedRequest['payload'], next: CapturedRequest['payload']): void {
  expect(next.model).toBe(prev.model);
  expect(next.system).toBe(prev.system);
  expect(JSON.stringify(next.tools)).toBe(JSON.stringify(prev.tools));
  expect(next.messages.length).toBeGreaterThan(prev.messages.length);
  expect(JSON.stringify(next.messages.slice(0, prev.messages.length))).toBe(
    JSON.stringify(prev.messages)
  );
}

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

const TEST_PROVIDER = 'auto-thinking-fixture';
const TEST_MODEL_ID = 'reasoning-model';

const dummyClassifierSource: AutoThinkingClassifierSource = {
  model: {
    settingsProviderId: 'p1',
    modelId: 'fast-judge',
    api: 'openai-completions',
    apiKey: 'test-key',
    baseUrl: 'https://example.test/v1',
  } satisfies SpawnModelConfig,
  timeoutMs: 4000,
};

interface CapturedRequest {
  reasoning: SimpleStreamOptions['reasoning'];
  payload: {
    model: string;
    system: string | undefined;
    tools: Context['tools'];
    messages: Context['messages'];
  };
}

function makeAssistantMessage(
  model: Model<Api>,
  content: AssistantMessage['content'],
  stopReason: AssistantMessage['stopReason']
): AssistantMessage {
  return {
    role: 'assistant',
    content,
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 100,
      output: 20,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 120,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason,
    timestamp: Date.now(),
  };
}

const probeToolExtension: InlineExtension = {
  name: 'probe-tool',
  factory: (pi) => {
    pi.registerTool({
      name: 'probe',
      label: 'probe',
      description: 'Read fixture data',
      parameters: { type: 'object', properties: {} } as never,
      defaultActive: true,
      execute: async () => ({
        content: [{ type: 'text', text: 'probe-ok' }],
        details: undefined,
      }),
    });
  },
};

async function createAutoThinkingSession(options: {
  classifyResults: Array<AutoThinkingLevel | Error>;
  replies: Array<
    (model: Model<Api>) => {
      content: AssistantMessage['content'];
      stopReason: AssistantMessage['stopReason'];
    }
  >;
  initialState?: AutoThinkingSessionState;
}) {
  const root = mkdtempSync(path.join(tmpdir(), 'enso-auto-thinking-cache-'));
  const agentDir = path.join(root, 'agent');
  mkdirSync(agentDir, { recursive: true });

  const runtime = await ModelRuntime.create({
    authPath: path.join(agentDir, 'auth.json'),
    modelsPath: path.join(agentDir, 'models.json'),
    refreshOnCreate: false,
    allowModelNetwork: false,
  });
  runtime.registerProvider(TEST_PROVIDER, {
    api: 'openai-completions',
    apiKey: 'fixture-key',
    baseUrl: 'https://fixture.invalid/v1',
    models: [
      {
        id: TEST_MODEL_ID,
        name: 'Reasoning Fixture',
        reasoning: true,
        input: ['text'],
        contextWindow: 128_000,
        maxTokens: 8192,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        thinkingLevelMap: {
          minimal: 'minimal',
          low: 'low',
          medium: 'medium',
          high: 'high',
          xhigh: 'xhigh',
          max: 'max',
        },
      },
    ],
  });
  const model = runtime.getModels(TEST_PROVIDER).find((m) => m.id === TEST_MODEL_ID);
  if (!model) throw new Error('Fixture reasoning model failed to register');

  const captured: CapturedRequest[] = [];
  let replyIndex = 0;
  vi.spyOn(runtime, 'streamSimple').mockImplementation((reqModel, context, streamOptions) => {
    captured.push({
      reasoning: streamOptions?.reasoning,
      payload: {
        model: reqModel.id,
        system: context.systemPrompt,
        tools: structuredClone(context.tools),
        messages: structuredClone(context.messages),
      },
    });
    const stream = createAssistantMessageEventStream();
    const replyFn = options.replies[replyIndex++];
    const reply = replyFn
      ? replyFn(reqModel)
      : {
          content: [{ type: 'text' as const, text: `reply-${replyIndex}` }],
          stopReason: 'stop' as const,
        };
    const message = makeAssistantMessage(reqModel, reply.content, reply.stopReason);
    stream.push({ type: 'done', reason: message.stopReason as 'stop', message });
    return stream;
  });

  const state: AutoThinkingSessionState = options.initialState ?? {
    mode: 'auto',
    lastResolved: 'medium',
  };
  const resolvedHistory: ThinkingLevel[] = [];
  let classifyIndex = 0;
  const classify = vi.fn(async () => {
    const next = options.classifyResults[classifyIndex++];
    if (next instanceof Error) throw next;
    return next;
  });

  const loader = new DefaultResourceLoader({
    cwd: root,
    agentDir,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    systemPrompt: 'Stable system prompt for cache prefix verification.',
    extensionFactories: [
      probeToolExtension,
      createAutoThinkingExtension({
        getState: () => state,
        getClassifier: () => dummyClassifierSource,
        classify,
        onResolved: (level) => resolvedHistory.push(level),
      }),
    ],
  });
  await loader.reload();

  const { session } = await createAgentSession({
    cwd: root,
    agentDir,
    modelRuntime: runtime,
    model,
    thinkingLevel: state.lastResolved,
    resourceLoader: loader,
    sessionManager: SessionManager.inMemory(),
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

  return { session, captured, classify, state, resolvedHistory };
}

describe('autoThinking cache prefix invariance (real AgentSession)', () => {
  it('单轮多步 tool loop 内不重判、不改档，且工具续跑请求 100% 命中前缀缓存', async () => {
    const { session, captured, classify } = await createAutoThinkingSession({
      classifyResults: ['high', 'low'],
      replies: [
        () => ({
          content: [{ type: 'toolCall', id: 'call_1', name: 'probe', arguments: {} }],
          stopReason: 'toolUse',
        }),
        () => ({
          content: [{ type: 'text', text: 'tool finished' }],
          stopReason: 'stop',
        }),
      ],
    });

    await session.prompt('Run probe and summarize');

    // 工具循环期间绝不能重新跑分类器
    expect(classify).toHaveBeenCalledTimes(1);
    expect(captured).toHaveLength(2);
    expect(captured[0]!.reasoning).toBe('high');
    expect(captured[1]!.reasoning).toBe('high');

    assertPrefixHit(captured[0]!.payload, captured[1]!.payload);
  });

  it('跨用户轮连续变档（low → high → xhigh → low）只改请求参数 reasoning，不破坏前缀缓存', async () => {
    const { session, captured, classify, resolvedHistory } = await createAutoThinkingSession({
      classifyResults: ['low', 'high', 'xhigh', 'low'],
      replies: [],
    });

    await session.prompt('What is 2+2?');
    await session.prompt('Refactor the session router across modules');
    await session.prompt('Find the distributed deadlock root cause');
    await session.prompt('Fix typo in README');

    expect(classify).toHaveBeenCalledTimes(4);
    expect(resolvedHistory).toEqual(['low', 'high', 'xhigh', 'low']);
    expect(captured.map((req) => req.reasoning)).toEqual(['low', 'high', 'xhigh', 'low']);

    for (let i = 1; i < captured.length; i++) {
      assertPrefixHit(captured[i - 1]!.payload, captured[i]!.payload);
    }
  });

  it('连续多轮同档位（含超时回退沿用上轮）不写多余 thinking_level_change 且前缀持续命中', async () => {
    const { session, captured, resolvedHistory } = await createAutoThinkingSession({
      classifyResults: ['high', 'high', new Error('classifier timeout')],
      replies: [],
    });

    await session.prompt('Turn 1 complex task');
    await session.prompt('Turn 2 complex task');
    await session.prompt('Turn 3 timeout fallback');

    expect(resolvedHistory).toEqual(['high', 'high', 'high']);
    expect(captured.map((req) => req.reasoning)).toEqual(['high', 'high', 'high']);

    // 除建会话时的初始 medium 外，只有第 1 轮切到 high 写 1 条记录，第 2/3 轮不追加重复条目
    const thinkingChanges = session.sessionManager
      .getBranch()
      .filter((entry) => entry.type === 'thinking_level_change');
    expect(thinkingChanges.map((entry) => entry.thinkingLevel)).toEqual(['medium', 'high']);

    for (let i = 1; i < captured.length; i++) {
      assertPrefixHit(captured[i - 1]!.payload, captured[i]!.payload);
    }
  });

  it('从 auto 切回固定档位后停止分类调用，切档同样保持前缀 100% 命中', async () => {
    const { session, captured, classify, state } = await createAutoThinkingSession({
      classifyResults: ['low', 'xhigh'],
      replies: [],
    });

    await session.prompt('Quick question');
    expect(classify).toHaveBeenCalledTimes(1);
    expect(captured[0]!.reasoning).toBe('low');

    state.mode = 'fixed';
    state.lastResolved = 'high';
    session.setThinkingLevel('high');

    await session.prompt('Now work with fixed high');
    expect(classify).toHaveBeenCalledTimes(1);
    expect(captured[1]!.reasoning).toBe('high');

    assertPrefixHit(captured[0]!.payload, captured[1]!.payload);
  });

  it('合成消息（source=extension）不触发重判也不改档，真实用户回合照常判定', async () => {
    const { session, captured, classify } = await createAutoThinkingSession({
      classifyResults: ['high'],
      replies: [],
    });

    await session.prompt('<agent-notification>background task finished</agent-notification>', {
      source: 'extension',
    });
    expect(classify).not.toHaveBeenCalled();
    expect(captured[0]!.reasoning).toBe('medium');

    await session.prompt('Refactor the session router across modules');
    expect(classify).toHaveBeenCalledTimes(1);
    expect(captured[1]!.reasoning).toBe('high');
  });
});
