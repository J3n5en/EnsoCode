import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { ModelRuntime } from '@earendil-works/pi-coding-agent';
import type { AgentWorkerEvent } from '@shared/types/agent';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SilentTurnKind } from './silentTurn';

const mocks = vi.hoisted(() => ({
  sessions: [] as Array<Record<string, unknown>>,
  managers: [] as Array<Record<string, unknown>>,
  mcpToolsFor: vi.fn(),
  createAgentSession: vi.fn(),
  recoveryCallbacks: [] as Array<(kind: SilentTurnKind) => void>,
}));

vi.mock('./sessionAdapter', async (importOriginal) => {
  const original = await importOriginal<typeof import('./sessionAdapter')>();
  return {
    ...original,
    silentTurnRecoveryExtension(onRecovery: (kind: SilentTurnKind) => void) {
      mocks.recoveryCallbacks.push(onRecovery);
      return original.silentTurnRecoveryExtension(onRecovery);
    },
  };
});

vi.mock('./cursor/loadProvider', () => ({
  CURSOR_PROVIDER_ID: 'cursor',
  loadCursorProvider: vi.fn(async () => undefined),
}));

vi.mock('./mcp', () => ({
  McpManager: class {
    toolsFor = mocks.mcpToolsFor;
    closeAll = vi.fn(async () => undefined);
  },
}));

vi.mock('@earendil-works/pi-coding-agent', async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>();
  class Loader {
    constructor(readonly options: { extensionFactories?: Array<{ name?: string }> }) {}
    async reload() {}
    getSkills() {
      return { skills: [] };
    }
    getPrompts() {
      return { prompts: [] };
    }
  }
  const manager = () => {
    const branch: unknown[] = [];
    const value = {
      getBranch: vi.fn(() => branch),
      appendCustomEntry: vi.fn((customType: string, data: unknown) => {
        branch.push({ type: 'custom', customType, data });
        return `entry-${branch.length}`;
      }),
      buildSessionContext: vi.fn(() => ({ messages: [] })),
    };
    mocks.managers.push(value);
    return value;
  };
  const runtime = {
    models: new Map<string, Record<string, unknown>>(),
    registerProvider(providerId: string, config: { models?: Record<string, unknown>[] }) {
      for (const model of config.models ?? []) {
        this.models.set(`${providerId}/${model.id}`, { ...model, provider: providerId });
      }
    },
    getModel(providerId: string, modelId: string) {
      return this.models.get(`${providerId}/${modelId}`);
    },
    getModels() {
      return [...this.models.values()];
    },
    resolveModel: vi
      .fn<ModelRuntime['resolveModel']>()
      .mockRejectedValue(new Error('Unexpected virtual model routing in ordinary-runtime fixture')),
    getAuth: vi.fn<ModelRuntime['getAuth']>().mockResolvedValue(undefined),
    getProvider(providerId: string) {
      if (![...this.models.keys()].some((key) => key.startsWith(`${providerId}/`)))
        return undefined;
      return { id: providerId, models: [], stream: vi.fn(), streamSimple: vi.fn() };
    },
    registerNativeProvider: vi.fn(),
    refresh: vi.fn(async () => ({ aborted: false, errors: new Map() })),
    completeSimple: vi.fn(async () => ({ content: [] })),
  };
  return {
    ...original,
    DefaultResourceLoader: Loader,
    ModelRuntime: { create: vi.fn(async () => runtime) },
    SessionManager: { create: vi.fn(manager), open: vi.fn(manager), inMemory: vi.fn(manager) },
    createAgentSession: mocks.createAgentSession,
  };
});

import { SessionSupervisor, SILENT_FIRST_RETRY_DELAY_MS } from './supervisor';

const parent = {
  sessionId: 'parent',
  generation: '11111111-1111-4111-8111-111111111111',
};
const model = {
  api: 'openai-completions' as const,
  baseUrl: 'https://example.test/v1',
  apiKey: 'secret',
  modelId: 'model',
  settingsProviderId: 'settings-provider',
};

function session(options: Record<string, unknown>) {
  const listeners = new Set<(event: { type: string; [key: string]: unknown }) => void>();
  const agentState = {
    messages: [] as unknown[],
    get systemPrompt() {
      const extra = this.messages.flatMap((message) =>
        typeof message === 'object' &&
        message !== null &&
        'role' in message &&
        message.role === 'system' &&
        'content' in message &&
        typeof message.content === 'string'
          ? [message.content]
          : []
      );
      return ['base system', ...extra].join('\n\n');
    },
  };
  const agent = {
    state: agentState,
    continue: vi.fn(async () => {
      agent.promptAtContinue = agentState.systemPrompt;
    }),
    promptAtContinue: undefined as string | undefined,
  };
  const value = {
    model: options.model,
    resourceLoader: options.resourceLoader,
    sessionManager: options.sessionManager,
    sessionFile: `/tmp/session-${mocks.sessions.length}.jsonl`,
    agent,
    get messages() {
      return agentState.messages;
    },
    set messages(next: unknown[]) {
      agentState.messages = next;
    },
    subscribe: vi.fn((listener: (event: { type: string; [key: string]: unknown }) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    }),
    emit(event: { type: string; [key: string]: unknown }) {
      for (const listener of listeners) listener(event);
    },
    prompt: vi.fn(
      async (_text: string, options?: { preflightResult?: (disposition: string) => void }) => {
        options?.preflightResult?.('started');
      }
    ),
    steer: vi.fn(async () => undefined),
    getFollowUpMessages: () => [],
    abort: vi.fn(async () => undefined),
    compact: vi.fn(async () => undefined),
    dispose: vi.fn(),
    setThinkingLevel: vi.fn(),
    activeTools: ((options.customTools as Array<{ name: string }> | undefined) ?? []).map(
      (tool) => tool.name
    ),
    getActiveToolNames(this: { activeTools: string[] }) {
      return [...this.activeTools];
    },
    setActiveToolsByName: vi.fn(function (this: { activeTools: string[] }, names: string[]) {
      this.activeTools = [...names];
    }),
    navigateTree: vi.fn(async () => ({ cancelled: false })),
    isStreaming: false,
    isIdle: true,
    isRetrying: false,
    settingsManager: {
      getRetrySettings: () => ({
        enabled: true,
        maxRetries: 3,
        baseDelayMs: 2000,
        maxAgentDelayMs: 60_000,
      }),
      getRetryEnabled: () => true,
    },
  };
  mocks.sessions.push(value);
  return value;
}

async function settle(): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setImmediate(resolve);
  await promise;
}

async function waitFor(events: AgentWorkerEvent[], type: AgentWorkerEvent['type']): Promise<void> {
  for (let i = 0; i < 20; i++) {
    if (events.some((event) => event.type === type)) return;
    await settle();
  }
  throw new Error(`timed out waiting for ${type}`);
}

describe('SessionSupervisor terminal turn handling', () => {
  let sessionDir = '';

  beforeEach(() => {
    mocks.sessions.length = 0;
    mocks.managers.length = 0;
    mocks.recoveryCallbacks.length = 0;
    mocks.createAgentSession.mockReset();
    mocks.mcpToolsFor.mockReset().mockResolvedValue([]);
    sessionDir = mkdtempSync(path.join(tmpdir(), 'enso-silent-'));
    mocks.createAgentSession.mockImplementation(async (options: Record<string, unknown>) => ({
      session: session(options),
    }));
  });

  afterEach(() => {
    rmSync(sessionDir, { recursive: true, force: true });
  });

  async function spawn(): Promise<{
    events: AgentWorkerEvent[];
    supervisor: SessionSupervisor;
    parentSession: ReturnType<typeof session>;
  }> {
    const events: AgentWorkerEvent[] = [];
    const supervisor = new SessionSupervisor({
      emit: (event) => events.push(event),
      agentDir: '/tmp/agent',
      sessionDir,
    });
    supervisor.handleCommand({
      type: 'spawn-parent',
      identity: parent,
      cwd: '/workspace',
      model,
    });
    await waitFor(events, 'parent-ready');
    return { events, supervisor, parentSession: mocks.sessions[0] as ReturnType<typeof session> };
  }

  it('有正文或 toolCall 的轮次不触发恢复', async () => {
    const { events, supervisor, parentSession } = await spawn();
    parentSession.emit({ type: 'agent_start' });
    await settle();
    parentSession.messages.push({
      role: 'assistant',
      content: [{ type: 'text', text: 'done' }],
    });
    parentSession.emit({ type: 'agent_end', willRetry: false });
    parentSession.emit({ type: 'agent_settled' });
    await settle();
    expect(parentSession.agent.continue).not.toHaveBeenCalled();
    expect(events.some((event) => event.type === 'turn-completed')).toBe(true);

    await supervisor.shutdown();
  });

  it('手动重试由SDK结算：agent_end不人工收口，唯一agent_settled后idle', async () => {
    const { events, supervisor, parentSession } = await spawn();
    Object.assign(mocks.managers[0]!, {
      buildSessionProjection: vi.fn(() => ({ entries: [] })),
    });
    parentSession.messages.push({ role: 'user', content: [{ type: 'text', text: 'hi' }] });
    const finish = Promise.withResolvers<void>();
    const run = vi.fn(async () => {
      parentSession.emit({ type: 'agent_start' });
      parentSession.messages.push({ role: 'assistant', content: [{ type: 'text', text: 'ok' }] });
      parentSession.emit({ type: 'agent_end', willRetry: false });
      await finish.promise;
      parentSession.emit({ type: 'agent_settled' });
    });
    Object.assign(parentSession, { _startRun: run, _prepareRun: vi.fn() });

    supervisor.handleCommand({ type: 'retry', identity: parent });
    await settle();
    expect(events.filter((event) => event.type === 'turn-completed')).toHaveLength(0);
    finish.resolve();
    await waitFor(events, 'turn-completed');
    expect(run).toHaveBeenCalledTimes(1);
    expect(parentSession.agent.continue).not.toHaveBeenCalled();
    expect(events.filter((event) => event.type === 'turn-completed')).toHaveLength(1);
    expect(events.filter((event) => event.type === 'status').at(-1)).toMatchObject({
      status: 'idle',
    });

    await supervisor.shutdown();
  });

  it.each([true, false])(
    'resume prompt（%s）：空闲时先把未完成的 assistant 移出上下文再 prompt；普通 prompt 不动',
    async (resume) => {
      const { supervisor, parentSession } = await spawn();
      const order: string[] = [];
      const unfinished = { role: 'assistant', content: [], stopReason: 'aborted' };
      parentSession.messages.push(
        { role: 'user', content: [{ type: 'text', text: 'hi' }] },
        unfinished
      );
      Object.assign(mocks.managers[0]!, {
        buildSessionProjection: vi.fn(() => ({
          entries: parentSession.messages.map((message, index) => ({
            sourceEntry: { type: 'message', id: `m${index}`, message },
            messages: [message],
          })),
        })),
        appendContextEdit: vi.fn((targetId: string) => {
          order.push(`edit:${targetId}`);
          parentSession.messages.pop();
        }),
      });
      Object.assign(parentSession, { refreshContext: vi.fn() });
      parentSession.prompt.mockImplementation(async () => {
        order.push('prompt');
      });
      supervisor.handleCommand({
        type: 'prompt',
        identity: parent,
        text: '<delegation-retry id="d">continue</delegation-retry>',
        deliveryId: 'd',
        ...(resume ? { resume: true as const } : {}),
      });
      for (let i = 0; i < 10 && !order.includes('prompt'); i++) await settle();
      expect(order).toEqual(resume ? ['edit:m1', 'prompt'] : ['prompt']);
      await supervisor.shutdown();
    }
  );

  it('compaction/branch summary等非idle状态拒绝retry，不编辑上下文，回执 busy', async () => {
    const { events, supervisor, parentSession } = await spawn();
    const projection = vi.fn(() => ({ entries: [] }));
    Object.assign(mocks.managers[0]!, { buildSessionProjection: projection });
    parentSession.isIdle = false;
    supervisor.handleCommand({ type: 'retry', identity: parent });
    await waitFor(events, 'retry-skipped');
    expect(projection).not.toHaveBeenCalled();
    expect(parentSession.agent.continue).not.toHaveBeenCalled();
    expect(events.filter((event) => event.type === 'retry-skipped')).toEqual([
      { type: 'retry-skipped', identity: parent, seq: expect.any(Number), reason: 'busy' },
    ]);
    await supervisor.shutdown();
  });

  it('最后一条仍是已完成的 assistant（没有可重试的）：回执 nothing-to-retry，不续跑', async () => {
    const { events, supervisor, parentSession } = await spawn();
    Object.assign(mocks.managers[0]!, { buildSessionProjection: vi.fn(() => ({ entries: [] })) });
    parentSession.messages.push(
      { role: 'user', content: [{ type: 'text', text: 'hi' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'done' }], stopReason: 'stop' }
    );
    const run = vi.fn(async () => undefined);
    Object.assign(parentSession, { _runAgentPrompt: run });
    supervisor.handleCommand({ type: 'retry', identity: parent });
    await waitFor(events, 'retry-skipped');
    expect(run).not.toHaveBeenCalled();
    expect(events.filter((event) => event.type === 'retry-skipped')).toEqual([
      {
        type: 'retry-skipped',
        identity: parent,
        seq: expect.any(Number),
        reason: 'nothing-to-retry',
      },
    ]);
    expect(events.some((event) => event.type === 'status' && event.status === 'running')).toBe(
      false
    );
    await supervisor.shutdown();
  });

  it.each([
    ['aborted', ['edit:m1', 'continue']],
    ['stop', []],
  ] as const)(
    'unfinishedOnly retry：最后的 assistant 为 %s 时只移除未完成的再续跑',
    async (stopReason, expected) => {
      const { events, supervisor, parentSession } = await spawn();
      const order: string[] = [];
      parentSession.messages.push(
        { role: 'user', content: [{ type: 'text', text: 'hi' }] },
        { role: 'assistant', content: [{ type: 'text', text: 'x' }], stopReason }
      );
      Object.assign(mocks.managers[0]!, {
        buildSessionProjection: vi.fn(() => ({
          entries: parentSession.messages.map((message, index) => ({
            sourceEntry: { type: 'message', id: `m${index}`, message },
            messages: [message],
          })),
        })),
        appendContextEdit: vi.fn((targetId: string) => {
          order.push(`edit:${targetId}`);
          parentSession.messages.pop();
        }),
      });
      Object.assign(parentSession, {
        refreshContext: vi.fn(),
        _startRun: vi.fn(async () => {
          order.push('continue');
        }),
        _prepareRun: vi.fn(),
      });
      supervisor.handleCommand({ type: 'retry', identity: parent, unfinishedOnly: true });
      if (expected.length === 0) await waitFor(events, 'retry-skipped');
      else for (let i = 0; i < 10 && !order.includes('continue'); i++) await settle();
      expect(order).toEqual(expected);
      await supervisor.shutdown();
    }
  );

  it('unfinishedOnly retry：父会话崩溃时截断的在途 toolUse 补崩溃桩结果再续跑', async () => {
    const { supervisor, parentSession } = await spawn();
    const appended: unknown[] = [];
    let continued = false;
    const toolAssistant = {
      role: 'assistant',
      content: [{ type: 'toolCall', id: 'tc-crash', name: 'bash', arguments: {} }],
      stopReason: 'toolUse',
    };
    parentSession.messages.push(
      { role: 'user', content: [{ type: 'text', text: 'run build' }] },
      toolAssistant
    );
    Object.assign(mocks.managers[0]!, {
      appendMessage: vi.fn((message: Record<string, unknown>) => {
        appended.push(message);
        parentSession.messages.push(message);
      }),
      buildSessionProjection: vi.fn(() => ({
        entries: parentSession.messages.map((message, index) => ({
          sourceEntry: { type: 'message', id: `m${index}`, message },
          messages: [message],
        })),
      })),
      appendContextEdit: vi.fn(),
    });
    Object.assign(parentSession, {
      refreshContext: vi.fn(),
      _startRun: vi.fn(async () => {
        continued = true;
      }),
      _prepareRun: vi.fn(),
    });

    supervisor.handleCommand({ type: 'retry', identity: parent, unfinishedOnly: true });
    for (let i = 0; i < 10 && !continued; i++) await settle();

    expect(continued).toBe(true);
    expect(appended).toHaveLength(1);
    expect(appended[0]).toMatchObject({
      role: 'toolResult',
      toolCallId: 'tc-crash',
      toolName: 'bash',
      isError: true,
    });
    expect(JSON.stringify(appended[0])).toContain('result is unknown due to crash');
    await supervisor.shutdown();
  });

  it('会话已不在 worker 时 retry 按 parent-rejected 回流，不静默丢弃', async () => {
    const { events, supervisor } = await spawn();
    const ghost = { sessionId: 'ghost', generation: '22222222-2222-4222-8222-222222222222' };
    supervisor.handleCommand({ type: 'retry', identity: ghost });
    await waitFor(events, 'parent-rejected');
    expect(events.find((event) => event.type === 'parent-rejected')).toMatchObject({
      identity: ghost,
    });
    await supervisor.shutdown();
  });

  // 会话被驱逐后 renderer 仍认为 started：rewind 静默丢弃时 renderer 的回退锁永远等不到 rewind-done
  it('会话已不在 worker 时 rewind 按 parent-rejected 回流，不静默丢弃', async () => {
    const { events, supervisor } = await spawn();
    const ghost = { sessionId: 'ghost', generation: '22222222-2222-4222-8222-222222222222' };
    supervisor.handleCommand({ type: 'rewind', identity: ghost, entryId: 'e1' });
    await waitFor(events, 'parent-rejected');
    expect(events.find((event) => event.type === 'parent-rejected')).toMatchObject({
      identity: ghost,
    });
    await supervisor.shutdown();
  });

  it('手动重试再遇限流：由 SDK 重试并在最终失败时收口', async () => {
    const { events, supervisor, parentSession } = await spawn();
    Object.assign(mocks.managers[0]!, {
      buildSessionProjection: vi.fn(() => ({
        entries: parentSession.messages.map((message, index) => ({
          sourceEntry: { type: 'message', id: `m${index}`, message },
          messages: [message],
        })),
      })),
    });
    parentSession.messages.push({ role: 'user', content: [{ type: 'text', text: 'hi' }] });
    Object.assign(parentSession, {
      _prepareRun: vi.fn(),
      _startRun: vi.fn(async () => {
        parentSession.emit({ type: 'agent_start' });
        parentSession.messages.push({
          role: 'assistant',
          content: [],
          stopReason: 'error',
          errorMessage: '429 rate limited',
        });
        parentSession.emit({ type: 'agent_end', willRetry: false });
        parentSession.emit({ type: 'agent_settled' });
      }),
    });

    supervisor.handleCommand({ type: 'retry', identity: parent });
    await waitFor(events, 'turn-failed');
    expect(events.find((event) => event.type === 'turn-failed')).toMatchObject({
      error: '429 rate limited',
    });
    expect(events.filter((event) => event.type === 'status').at(-1)).toMatchObject({
      status: 'failed',
    });
    expect(events.some((event) => event.type === 'messages-truncated')).toBe(false);

    await supervisor.shutdown();
  });

  it('回合内自动重试用尽后仍是瞬态错误：turn-failed 标 retryExhausted；未重试或非瞬态错误不标', async () => {
    const { events, supervisor, parentSession } = await spawn();
    const failTurn = async (retried: boolean, finalError: string) => {
      parentSession.emit({ type: 'agent_start' });
      if (retried) {
        parentSession.messages.push({
          role: 'assistant',
          content: [],
          stopReason: 'error',
          errorMessage: 'Connection error.',
        });
        parentSession.emit({ type: 'agent_end', willRetry: true });
        parentSession.emit({
          type: 'auto_retry_start',
          attempt: 1,
          maxAttempts: 1,
          delayMs: 10,
          errorMessage: 'Connection error.',
        });
        await settle();
      }
      parentSession.messages.push({
        role: 'assistant',
        content: [],
        stopReason: 'error',
        errorMessage: finalError,
      });
      parentSession.emit({ type: 'agent_end', willRetry: false });
      parentSession.emit({ type: 'agent_settled' });
      await settle();
      return events.filter((event) => event.type === 'turn-failed').at(-1);
    };
    expect(await failTurn(true, 'socket hang up')).toMatchObject({ retryExhausted: true });
    expect(await failTurn(false, 'socket hang up')).not.toHaveProperty('retryExhausted');
    expect(await failTurn(true, '401 invalid api key')).not.toHaveProperty('retryExhausted');
    for (const error of [
      '429 insufficient_quota',
      '429 Monthly usage limit reached',
      '503 billing quota exceeded',
      'subscription_sharing_usage_limit_exceeded',
    ])
      expect(await failTurn(true, error)).not.toHaveProperty('retryExhausted');
    expect(events.filter((event) => event.type === 'turn-failed')).toHaveLength(7);
    await supervisor.shutdown();
  });

  it('agent_end 后 pi 续跑（排队消息/扩展续跑）：等 agent_settled 才收口，全程同一轮', async () => {
    const { events, supervisor, parentSession } = await spawn();
    parentSession.emit({ type: 'agent_start' });
    parentSession.messages.push({ role: 'assistant', content: [{ type: 'text', text: 'a' }] });
    parentSession.emit({ type: 'agent_end', willRetry: false });
    await settle();
    expect(events.some((event) => event.type === 'turn-completed')).toBe(false);
    expect(events.filter((event) => event.type === 'status').at(-1)).toMatchObject({
      status: 'running',
    });

    parentSession.emit({ type: 'agent_start' });
    parentSession.messages.push({ role: 'assistant', content: [{ type: 'text', text: 'b' }] });
    parentSession.emit({ type: 'agent_end', willRetry: false });
    parentSession.emit({ type: 'agent_settled' });
    await settle();
    const statuses = events.filter((event) => event.type === 'status').map((e) => e.status);
    expect(statuses.slice(statuses.indexOf('running'))).toEqual(['running', 'running', 'idle']);
    expect(events.filter((event) => event.type === 'turn-completed')).toHaveLength(1);

    await supervisor.shutdown();
  });

  it('上下文溢出错误后 pi 压缩并续跑成功：不先报失败', async () => {
    const { events, supervisor, parentSession } = await spawn();
    parentSession.emit({ type: 'agent_start' });
    parentSession.messages.push({
      role: 'assistant',
      content: [],
      stopReason: 'error',
      errorMessage: 'prompt is too long: context length exceeded',
    });
    parentSession.emit({ type: 'agent_end', willRetry: false });
    await settle();
    expect(events.some((event) => event.type === 'turn-failed')).toBe(false);

    parentSession.messages.length = 0;
    parentSession.messages.push({ role: 'assistant', content: [{ type: 'text', text: 'ok' }] });
    parentSession.emit({ type: 'agent_start' });
    parentSession.emit({ type: 'agent_end', willRetry: false });
    parentSession.emit({ type: 'agent_settled' });
    await settle();
    expect(events.some((event) => event.type === 'turn-failed')).toBe(false);
    expect(events.filter((event) => event.type === 'turn-completed')).toHaveLength(1);

    await supervisor.shutdown();
  });

  it('对已换代的会话再发 abort 是幂等终态：只留 debug，不打 error', async () => {
    const { supervisor } = await spawn();
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const debug = vi.spyOn(console, 'debug').mockImplementation(() => {});
    try {
      supervisor.handleCommand({
        type: 'abort',
        identity: { ...parent, generation: '33333333-3333-4333-8333-333333333333' },
      });
      await settle();
      expect(error).not.toHaveBeenCalled();
      expect(debug.mock.calls.flat().join(' ')).toContain('stale session generation');
    } finally {
      error.mockRestore();
      debug.mockRestore();
    }
    await supervisor.shutdown();
  });

  it('用户中断：agent_end/agent_settled 回流只收一次轮次终态（renderer 靠它清中断标记）', async () => {
    const { events, supervisor, parentSession } = await spawn();
    parentSession.emit({ type: 'agent_start' });
    await settle();
    supervisor.handleCommand({ type: 'abort', identity: parent });
    await settle();
    parentSession.messages.push({ role: 'assistant', content: [], stopReason: 'aborted' });
    parentSession.emit({ type: 'agent_end', willRetry: false });
    parentSession.emit({ type: 'agent_settled' });
    await settle();
    const terminal = events.filter(
      (event) => event.type === 'turn-completed' || event.type === 'turn-failed'
    );
    expect(terminal).toHaveLength(1);

    await supervisor.shutdown();
  });

  it('用户中断的轮次收口带 aborted：只读本地中断标记的其他窗口据此不泵队列；下一轮不沿用', async () => {
    const { events, supervisor, parentSession } = await spawn();
    parentSession.emit({ type: 'agent_start' });
    await settle();
    supervisor.handleCommand({ type: 'abort', identity: parent });
    await settle();
    parentSession.messages.push({ role: 'assistant', content: [], stopReason: 'aborted' });
    parentSession.emit({ type: 'agent_end', willRetry: false });
    parentSession.emit({ type: 'agent_settled' });
    await settle();

    parentSession.emit({ type: 'agent_start' });
    parentSession.messages.push({ role: 'assistant', content: [{ type: 'text', text: 'ok' }] });
    parentSession.emit({ type: 'agent_end', willRetry: false });
    parentSession.emit({ type: 'agent_settled' });
    await settle();

    const completed = events.filter((event) => event.type === 'turn-completed');
    expect(completed).toHaveLength(2);
    expect(completed[0]).toMatchObject({ aborted: true });
    expect(completed[1]).not.toHaveProperty('aborted');

    await supervisor.shutdown();
  });

  it('重试倒计时中中断：已按失败收口，随后的 agent_settled 不再补发完成', async () => {
    const { events, supervisor, parentSession } = await spawn();
    parentSession.emit({ type: 'agent_start' });
    parentSession.messages.push({ role: 'assistant', content: [], stopReason: 'error' });
    parentSession.emit({ type: 'agent_end', willRetry: true });
    parentSession.emit({
      type: 'auto_retry_start',
      attempt: 1,
      maxAttempts: 3,
      delayMs: 1000,
      errorMessage: '503',
    });
    parentSession.isRetrying = true;
    await settle();
    supervisor.handleCommand({ type: 'abort', identity: parent });
    await settle();
    parentSession.emit({ type: 'auto_retry_end', success: false, attempt: 1 });
    parentSession.emit({ type: 'agent_settled' });
    await settle();
    expect(events.filter((event) => event.type === 'turn-failed')).toHaveLength(1);
    expect(events.some((event) => event.type === 'turn-completed')).toBe(false);

    await supervisor.shutdown();
  });

  it('长缓存开关实时作用于会话请求：只补 Anthropic Messages，下一次请求生效', async () => {
    const seen: Array<{ api: string; cacheRetention?: string }> = [];
    mocks.createAgentSession.mockImplementationOnce(async (options: Record<string, unknown>) => {
      const value = session(options);
      Object.assign(value.agent, {
        streamFunction: (m: { api: string }, _c: unknown, o?: { cacheRetention?: string }) => {
          seen.push({ api: m.api, cacheRetention: o?.cacheRetention });
          return undefined;
        },
      });
      return { session: value };
    });
    const { supervisor, parentSession } = await spawn();
    const stream = (
      parentSession.agent as unknown as {
        streamFunction: (m: unknown, c: unknown, o: unknown) => unknown;
      }
    ).streamFunction;
    const request = (api: string) =>
      stream({ api, id: 'm', provider: 'p' }, { messages: [] }, { sessionId: 'parent' });
    request('anthropic-messages');
    supervisor.handleCommand({ type: 'set-long-cache-retention', enabled: true });
    request('anthropic-messages');
    request('openai-completions');
    supervisor.handleCommand({ type: 'set-long-cache-retention', enabled: false });
    request('anthropic-messages');
    expect(seen).toEqual([
      { api: 'anthropic-messages', cacheRetention: undefined },
      { api: 'anthropic-messages', cacheRetention: 'long' },
      { api: 'openai-completions', cacheRetention: undefined },
      { api: 'anthropic-messages', cacheRetention: undefined },
    ]);
    await supervisor.shutdown();
  });

  it('长缓存不作用于 btw / botDelegationTask / 秘书无人值守会话 / 子代理，且释放后注销', async () => {
    const { shouldUseLongCacheForSession } = await import('./longCacheRetention');
    type SessionWithId = ReturnType<typeof session> & { sessionId: string };
    const seen = new Map<string, Array<string | undefined>>();
    let seq = 0;
    mocks.createAgentSession.mockImplementation(async (options: Record<string, unknown>) => {
      const value = Object.assign(session(options), { sessionId: `pi-cache-${++seq}` });
      const bucket: Array<string | undefined> = [];
      seen.set(value.sessionId, bucket);
      Object.assign(value.agent, {
        streamFunction: (_m: { api: string }, _c: unknown, o?: { cacheRetention?: string }) => {
          bucket.push(o?.cacheRetention);
          return undefined;
        },
      });
      return { session: value };
    });

    const events: AgentWorkerEvent[] = [];
    const supervisor = new SessionSupervisor({
      emit: (event) => events.push(event),
      agentDir: '/tmp/agent',
      sessionDir,
    });
    supervisor.handleCommand({ type: 'set-long-cache-retention', enabled: true });

    const cases: Array<{
      id: string;
      extra: Partial<
        Extract<Parameters<SessionSupervisor['handleCommand']>[0], { type: 'spawn-parent' }>
      >;
      expected: 'long' | undefined;
    }> = [
      { id: 'main', extra: {}, expected: 'long' },
      { id: 'sec', extra: { secretaryMode: true }, expected: 'long' },
      { id: 'btw', extra: { longCacheEligible: false }, expected: undefined },
      { id: 'delegation', extra: { botMode: true, botDelegationTask: true }, expected: undefined },
      { id: 'unattended', extra: { askRelay: { name: 'Ada' } }, expected: undefined },
    ];

    const spawned: Array<{ id: string; expected: 'long' | undefined; session: SessionWithId }> = [];
    for (const item of cases) {
      const before = mocks.sessions.length;
      supervisor.handleCommand({
        type: 'spawn-parent',
        identity: { sessionId: item.id, generation: `gen-${item.id}` },
        cwd: '/workspace',
        model,
        ...item.extra,
      });
      await vi.waitFor(() => expect(mocks.sessions.length).toBeGreaterThan(before));
      spawned.push({
        id: item.id,
        expected: item.expected,
        session: mocks.sessions[before] as SessionWithId,
      });
    }

    for (const item of spawned) {
      const stream = (
        item.session.agent as unknown as {
          streamFunction: (m: unknown, c: unknown, o: unknown) => unknown;
        }
      ).streamFunction;
      stream(
        { api: 'anthropic-messages', id: 'm', provider: 'p' },
        { messages: [] },
        { sessionId: item.session.sessionId }
      );
      expect(seen.get(item.session.sessionId)).toEqual([item.expected]);
      expect(shouldUseLongCacheForSession(item.session.sessionId, true)).toBe(
        item.expected === 'long'
      );
    }

    // 通过主会话的 subagent 工具拉起子代理：不走长缓存（agent 与 runtime 均不命中）
    const mainManaged = (
      supervisor as unknown as {
        sessions: Map<
          string,
          {
            factory: { createChildSession: (opts: unknown) => Promise<{ session: SessionWithId }> };
            gate: unknown;
          }
        >;
      }
    ).sessions.get('main');
    expect(mainManaged).toBeDefined();
    const { session: childSession } = await mainManaged!.factory.createChildSession({
      gate: mainManaged!.gate,
      ephemeral: true,
    });
    (
      childSession.agent as unknown as {
        streamFunction: (m: unknown, c: unknown, o: unknown) => unknown;
      }
    ).streamFunction(
      { api: 'anthropic-messages', id: 'm', provider: 'p' },
      { messages: [] },
      { sessionId: childSession.sessionId }
    );
    expect(seen.get(childSession.sessionId)).toEqual([undefined]);
    expect(shouldUseLongCacheForSession(childSession.sessionId, true)).toBe(false);

    const mainPiSessionId = spawned[0]!.session.sessionId;
    await supervisor.shutdown();
    expect(shouldUseLongCacheForSession(mainPiSessionId, true)).toBe(false);
  });

  it('自动重试上限实时覆盖会话的 pi 重试设置；无限重试的 turn-retry 以 0 下发', async () => {
    const { events, supervisor, parentSession } = await spawn();
    const retry = parentSession.settingsManager;
    expect(retry.getRetrySettings()).toMatchObject({ enabled: true, maxRetries: 3 });
    supervisor.handleCommand({ type: 'set-auto-retry-limit', limit: -1 });
    expect(retry.getRetrySettings()).toEqual({
      enabled: true,
      maxRetries: Number.POSITIVE_INFINITY,
      baseDelayMs: 2000,
      maxAgentDelayMs: 60_000,
    });
    supervisor.handleCommand({ type: 'set-auto-retry-limit', limit: 0 });
    expect(retry.getRetrySettings()).toMatchObject({ enabled: false, maxRetries: 0 });
    expect(retry.getRetryEnabled()).toBe(false);

    parentSession.emit({ type: 'agent_start' });
    parentSession.emit({
      type: 'auto_retry_start',
      attempt: 4,
      maxAttempts: Number.POSITIVE_INFINITY,
      delayMs: 1000,
      errorMessage: '503',
    });
    await settle();
    expect(events.filter((event) => event.type === 'turn-retry').at(-1)).toMatchObject({
      attempt: 4,
      maxAttempts: 0,
    });

    await supervisor.shutdown();
  });

  describe('瞬态自动重试首重静默', () => {
    it('第 1 次自动重试在 15s 内结束时不向 UI 推送 turn-retry', async () => {
      const { events, supervisor, parentSession } = await spawn();
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        parentSession.emit({ type: 'agent_start' });
        parentSession.emit({ type: 'agent_end', willRetry: true });
        parentSession.emit({
          type: 'auto_retry_start',
          attempt: 1,
          maxAttempts: 3,
          delayMs: 2000,
          errorMessage: '503 Service Unavailable',
        });

        expect(events.filter((event) => event.type === 'turn-retry')).toHaveLength(0);
        await vi.advanceTimersByTimeAsync(SILENT_FIRST_RETRY_DELAY_MS - 1);
        expect(events.filter((event) => event.type === 'turn-retry')).toHaveLength(0);

        parentSession.emit({ type: 'auto_retry_end', success: true, attempt: 1 });
        await vi.advanceTimersByTimeAsync(SILENT_FIRST_RETRY_DELAY_MS);
        expect(events.filter((event) => event.type === 'turn-retry')).toHaveLength(0);
      } finally {
        vi.useRealTimers();
      }
      await supervisor.shutdown();
    });

    it('第 1 次自动重试超过 15s 仍未结束时补发 turn-retry（即使已发出重试 agent_start）', async () => {
      const { events, supervisor, parentSession } = await spawn();
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        parentSession.emit({ type: 'agent_start' });
        parentSession.emit({ type: 'agent_end', willRetry: true });
        parentSession.emit({
          type: 'auto_retry_start',
          attempt: 1,
          maxAttempts: 3,
          delayMs: 2000,
          errorMessage: '503 Service Unavailable',
        });
        // 退避结束重新发起请求，但上游仍未返回（尚未 auto_retry_end）
        await vi.advanceTimersByTimeAsync(2000);
        parentSession.emit({ type: 'agent_start' });
        expect(events.filter((event) => event.type === 'turn-retry')).toHaveLength(0);

        await vi.advanceTimersByTimeAsync(SILENT_FIRST_RETRY_DELAY_MS - 2000);
        expect(events.filter((event) => event.type === 'turn-retry')).toEqual([
          expect.objectContaining({
            type: 'turn-retry',
            attempt: 1,
            maxAttempts: 3,
            // 2s 退避已被静默窗口吃完，条仍出现，倒计时不再从原始 delay 重数
            delayMs: 0,
            error: '503 Service Unavailable',
          }),
        ]);
      } finally {
        vi.useRealTimers();
      }
      await supervisor.shutdown();
    });

    it('进入第 2 次重试时立即展示 turn-retry，并取消第 1 次的静默定时器', async () => {
      const { events, supervisor, parentSession } = await spawn();
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        parentSession.emit({ type: 'agent_start' });
        parentSession.emit({ type: 'agent_end', willRetry: true });
        parentSession.emit({
          type: 'auto_retry_start',
          attempt: 1,
          maxAttempts: 3,
          delayMs: 2000,
          errorMessage: '503 first',
        });
        expect(events.filter((event) => event.type === 'turn-retry')).toHaveLength(0);

        await vi.advanceTimersByTimeAsync(3000);
        parentSession.emit({
          type: 'auto_retry_start',
          attempt: 2,
          maxAttempts: 3,
          delayMs: 4000,
          errorMessage: '503 second',
        });
        const retries = events.filter((event) => event.type === 'turn-retry');
        expect(retries).toHaveLength(1);
        expect(retries[0]).toMatchObject({
          attempt: 2,
          maxAttempts: 3,
          delayMs: 4000,
          error: '503 second',
        });

        await vi.advanceTimersByTimeAsync(SILENT_FIRST_RETRY_DELAY_MS);
        expect(events.filter((event) => event.type === 'turn-retry')).toHaveLength(1);
      } finally {
        vi.useRealTimers();
      }
      await supervisor.shutdown();
    });

    it('首重静默期间被中断：保留原始错误按失败收口，超时后不再补发过期 turn-retry', async () => {
      const { events, supervisor, parentSession } = await spawn();
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        parentSession.emit({ type: 'agent_start' });
        parentSession.emit({ type: 'agent_end', willRetry: true });
        parentSession.emit({
          type: 'auto_retry_start',
          attempt: 1,
          maxAttempts: 3,
          delayMs: 2000,
          errorMessage: '503 transient',
        });
        parentSession.isRetrying = true;

        supervisor.handleCommand({ type: 'abort', identity: parent });
        expect(events.filter((event) => event.type === 'turn-failed')).toEqual([
          expect.objectContaining({
            type: 'turn-failed',
            aborted: true,
            error: '503 transient',
          }),
        ]);

        await vi.advanceTimersByTimeAsync(SILENT_FIRST_RETRY_DELAY_MS + 1000);
        expect(events.filter((event) => event.type === 'turn-retry')).toHaveLength(0);
      } finally {
        vi.useRealTimers();
      }
      await supervisor.shutdown();
    });

    it('第 1 次自动重试已产出助手正文后，静默窗口结束也不再补发 turn-retry', async () => {
      const { events, supervisor, parentSession } = await spawn();
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        parentSession.emit({ type: 'agent_start' });
        parentSession.emit({ type: 'agent_end', willRetry: true });
        parentSession.emit({
          type: 'auto_retry_start',
          attempt: 1,
          maxAttempts: 3,
          delayMs: 2000,
          errorMessage: '503 Service Unavailable',
        });
        await vi.advanceTimersByTimeAsync(2000);
        parentSession.emit({ type: 'agent_start' });
        const assistant = (text: string) => ({
          role: 'assistant',
          content: [{ type: 'text', text }],
          stopReason: 'stop',
        });
        parentSession.emit({ type: 'message_start', message: assistant('') });
        parentSession.emit({ type: 'message_update', message: assistant('partial') });
        await vi.advanceTimersByTimeAsync(13_000);
        expect(events.filter((event) => event.type === 'turn-retry')).toHaveLength(0);
      } finally {
        vi.useRealTimers();
      }
      await supervisor.shutdown();
    });

    it('首重静默窗口晚于退避时，补发的 turn-retry 携带剩余延迟', async () => {
      const { events, supervisor, parentSession } = await spawn();
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        parentSession.emit({ type: 'agent_start' });
        parentSession.emit({ type: 'agent_end', willRetry: true });
        parentSession.emit({
          type: 'auto_retry_start',
          attempt: 1,
          maxAttempts: 3,
          delayMs: 30_000,
          errorMessage: '503 Service Unavailable',
        });
        await vi.advanceTimersByTimeAsync(SILENT_FIRST_RETRY_DELAY_MS);
        expect(events.filter((event) => event.type === 'turn-retry')).toEqual([
          expect.objectContaining({
            type: 'turn-retry',
            attempt: 1,
            maxAttempts: 3,
            delayMs: 30_000 - SILENT_FIRST_RETRY_DELAY_MS,
            error: '503 Service Unavailable',
          }),
        ]);
      } finally {
        vi.useRealTimers();
      }
      await supervisor.shutdown();
    });

    it('第 1 次自动重试只流出思考、超过 15s 也不再补发 turn-retry', async () => {
      const { events, supervisor, parentSession } = await spawn();
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        parentSession.emit({ type: 'agent_start' });
        parentSession.emit({ type: 'agent_end', willRetry: true });
        parentSession.emit({
          type: 'auto_retry_start',
          attempt: 1,
          maxAttempts: 3,
          delayMs: 2000,
          errorMessage: '503 Service Unavailable',
        });
        await vi.advanceTimersByTimeAsync(2000);
        parentSession.emit({ type: 'agent_start' });
        const thinking = (text: string) => ({
          role: 'assistant',
          content: [{ type: 'thinking', thinking: text }],
          stopReason: 'stop',
        });
        parentSession.emit({ type: 'message_start', message: thinking('') });
        parentSession.emit({ type: 'message_update', message: thinking('先想一下') });
        await vi.advanceTimersByTimeAsync(13_000);
        expect(events.filter((event) => event.type === 'turn-retry')).toHaveLength(0);
      } finally {
        vi.useRealTimers();
      }
      await supervisor.shutdown();
    });

    it('首重静默条已经补发后，助手正文到达时再补一条 status:running 清条', async () => {
      const { events, supervisor, parentSession } = await spawn();
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        parentSession.emit({ type: 'agent_start' });
        parentSession.emit({ type: 'agent_end', willRetry: true });
        parentSession.emit({
          type: 'auto_retry_start',
          attempt: 1,
          maxAttempts: 3,
          delayMs: 2000,
          errorMessage: '503 Service Unavailable',
        });
        await vi.advanceTimersByTimeAsync(2000);
        parentSession.emit({ type: 'agent_start' });
        await vi.advanceTimersByTimeAsync(SILENT_FIRST_RETRY_DELAY_MS - 2000);
        const retryAt = events.reduce(
          (found, event, index) => (event.type === 'turn-retry' ? index : found),
          -1
        );
        expect(events[retryAt]).toMatchObject({
          type: 'turn-retry',
          attempt: 1,
          maxAttempts: 3,
          delayMs: 0,
          error: '503 Service Unavailable',
        });
        expect(events.slice(retryAt + 1).some((event) => event.type === 'status')).toBe(false);

        parentSession.emit({
          type: 'message_update',
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: '恢复了' }],
            stopReason: 'stop',
          },
        });
        expect(events.slice(retryAt + 1).filter((event) => event.type === 'status')).toEqual([
          expect.objectContaining({ type: 'status', status: 'running' }),
        ]);
      } finally {
        vi.useRealTimers();
      }
      await supervisor.shutdown();
    });
  });

  it('willRetry 与终态错误优先，不走空轮次恢复', async () => {
    const { events, supervisor, parentSession } = await spawn();
    parentSession.emit({ type: 'agent_start' });
    await settle();
    parentSession.messages.push({ role: 'assistant', content: [], stopReason: 'error' });
    parentSession.emit({ type: 'agent_end', willRetry: true });
    await settle();
    expect(parentSession.agent.continue).not.toHaveBeenCalled();
    expect(events.some((event) => event.type === 'turn-completed')).toBe(false);
    expect(events.some((event) => event.type === 'turn-failed')).toBe(false);

    parentSession.messages.push({
      role: 'assistant',
      content: [],
      stopReason: 'error',
      errorMessage: 'down',
    });
    parentSession.emit({ type: 'agent_end', willRetry: false });
    parentSession.emit({ type: 'agent_settled' });
    await settle();
    await settle();
    expect(parentSession.agent.continue).not.toHaveBeenCalled();
    expect(events.some((event) => event.type === 'turn-failed')).toBe(true);

    await supervisor.shutdown();
  });

  it('已注册恢复 hook，工具后恢复仍为空时失败而非完成', async () => {
    const { events, supervisor, parentSession } = await spawn();
    const loader = parentSession.resourceLoader as {
      options: { extensionFactories: Array<{ name?: string }> };
    };
    expect(
      loader.options.extensionFactories.some((item) => item.name === 'silent-turn-recovery')
    ).toBe(true);
    expect(mocks.recoveryCallbacks).toHaveLength(1);
    parentSession.emit({ type: 'agent_start' });
    mocks.recoveryCallbacks[0]!('post-tool');
    parentSession.messages.push(
      { role: 'user', content: [{ type: 'text', text: 'go' }] },
      { role: 'toolResult', content: [{ type: 'text', text: 'done' }] },
      { role: 'assistant', content: [] },
      { role: 'assistant', content: [] }
    );
    parentSession.emit({ type: 'agent_end', willRetry: false });
    parentSession.emit({ type: 'agent_settled' });
    await settle();
    expect(events.some((event) => event.type === 'turn-failed')).toBe(true);
    expect(events.some((event) => event.type === 'turn-completed')).toBe(false);
    expect(parentSession.agent.continue).not.toHaveBeenCalled();
    await supervisor.shutdown();
  });

  it('worker 退出时中止在跑的会话：pi 据中断信号杀掉 bash 进程组，不留孤儿进程', async () => {
    const { supervisor, parentSession } = await spawn();
    parentSession.emit({ type: 'agent_start' });
    parentSession.isStreaming = true;
    await settle();
    parentSession.abort.mockImplementation(() => new Promise<undefined>(() => {}));
    await supervisor.shutdown();
    expect(parentSession.abort).toHaveBeenCalledTimes(1);
  });

  it('流式增量合并下发：窗口内只发首帧与末帧，其他事件前先补发最新正文', async () => {
    const { events, supervisor, parentSession } = await spawn();
    const assistant = (text: string) => ({
      role: 'assistant',
      content: [{ type: 'text', text }],
      stopReason: 'stop',
    });
    const upserts = () =>
      events.flatMap((event) =>
        event.type === 'message-upsert' && event.message.role === 'assistant'
          ? [event.message.content.map((part) => ('text' in part ? part.text : '')).join('')]
          : []
      );
    parentSession.emit({ type: 'agent_start' });
    parentSession.emit({ type: 'message_start', message: assistant('') });
    for (const text of ['a', 'ab', 'abc', 'abcd']) {
      parentSession.emit({ type: 'message_update', message: assistant(text) });
    }
    expect(upserts()).toEqual(['', 'a']);
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(upserts()).toEqual(['', 'a', 'abcd']);

    parentSession.emit({ type: 'message_update', message: assistant('abcde') });
    parentSession.emit({ type: 'message_update', message: assistant('abcdef') });
    parentSession.emit({ type: 'tool_execution_start', toolCallId: 't1' });
    const order = events.map((event) => event.type);
    expect(upserts().at(-1)).toBe('abcdef');
    expect(order.lastIndexOf('message-upsert')).toBeLessThan(order.lastIndexOf('tool-output'));

    parentSession.emit({ type: 'message_end', message: assistant('abcdefg') });
    expect(upserts().at(-1)).toBe('abcdefg');
    await supervisor.shutdown();
  });

  it('静默收口的一轮：idle 状态事件就带 silent，renderer 据此不亮未读；正常一轮不带', async () => {
    const { events, supervisor, parentSession } = await spawn();
    const turn = (messages: Array<Record<string, unknown>>) => {
      parentSession.emit({ type: 'agent_start' });
      for (const message of messages) {
        parentSession.messages.push(message);
        parentSession.emit({ type: 'message_start', message });
        parentSession.emit({ type: 'message_end', message });
      }
      parentSession.emit({ type: 'agent_end', willRetry: false });
      parentSession.emit({ type: 'agent_settled' });
    };
    const lastIdle = () =>
      events.filter((event) => event.type === 'status' && event.status === 'idle').at(-1);

    turn([
      {
        role: 'user',
        content: [{ type: 'text', text: '<agent-notification>task done</agent-notification>' }],
      },
      {
        role: 'assistant',
        content: [{ type: 'toolCall', id: 'd1', name: 'turn_discard', arguments: {} }],
        stopReason: 'toolUse',
      },
      {
        role: 'toolResult',
        toolCallId: 'd1',
        toolName: 'turn_discard',
        isError: false,
        content: [],
      },
    ]);
    await waitFor(events, 'turn-completed');
    expect(lastIdle()).toMatchObject({ silent: true });
    expect(events.filter((event) => event.type === 'turn-completed').at(-1)).toMatchObject({
      silent: true,
    });

    turn([
      { role: 'user', content: [{ type: 'text', text: '帮我看看' }] },
      { role: 'assistant', content: [{ type: 'text', text: '好了' }], stopReason: 'stop' },
    ]);
    await settle();
    expect(lastIdle()).not.toHaveProperty('silent');
    await supervisor.shutdown();
  });

  describe('前台中止后的子代理完成通知', () => {
    const notified = (parentSession: ReturnType<typeof session>, text: string) =>
      parentSession.prompt.mock.calls.filter((call: unknown[]) => String(call[0]).includes(text));
    const until = async (predicate: () => boolean) => {
      for (let i = 0; i < 100 && !predicate(); i++) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    };
    const abortSettlesAsError = (parentSession: ReturnType<typeof session>) => {
      parentSession.messages.push({
        role: 'assistant',
        content: [],
        stopReason: 'error',
        errorMessage: 'This operation was aborted',
      });
      parentSession.emit({ type: 'agent_end', willRetry: false });
      parentSession.emit({ type: 'agent_settled' });
    };
    const notify = (supervisor: SessionSupervisor, text: string) =>
      supervisor.handleCommand({ type: 'agent-notify', identity: parent, text, urgent: false });

    it('中止后 pi 仍在收尾时到达的通知，收尾结束后自动投递且只投一次', async () => {
      const { supervisor, parentSession } = await spawn();
      parentSession.emit({ type: 'agent_start' });
      supervisor.handleCommand({ type: 'abort', identity: parent });
      parentSession.prompt.mockRejectedValueOnce(new Error('Agent is already processing.'));
      notify(supervisor, 'run-fast finished');
      await until(() => notified(parentSession, 'run-fast finished').length === 1);
      expect(notified(parentSession, 'run-fast finished')).toHaveLength(1);

      abortSettlesAsError(parentSession);
      await until(() => notified(parentSession, 'run-fast finished').length > 1);
      await new Promise((resolve) => setTimeout(resolve, 400));
      expect(notified(parentSession, 'run-fast finished')).toHaveLength(2);
      await supervisor.shutdown();
    });

    it('中止收口为失败后，再完成的子代理通知直接唤起一轮', async () => {
      const { events, supervisor, parentSession } = await spawn();
      parentSession.emit({ type: 'agent_start' });
      supervisor.handleCommand({ type: 'abort', identity: parent });
      abortSettlesAsError(parentSession);
      await settle();
      expect(events.filter((event) => event.type === 'status').at(-1)).toMatchObject({
        status: 'failed',
      });

      notify(supervisor, 'run-bg finished');
      await until(() => notified(parentSession, 'run-bg finished').length > 0);
      await new Promise((resolve) => setTimeout(resolve, 400));
      expect(notified(parentSession, 'run-bg finished')).toHaveLength(1);
      await supervisor.shutdown();
    });
  });
});
