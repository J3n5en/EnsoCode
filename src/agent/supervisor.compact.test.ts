import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { AGENT_COMPACTION_LOG, AGENT_TURN_FAILURES_LOG } from '@shared/agentWorkerExit';
import { setAppLoggingEnabled } from '@shared/appLogFile';
import type { AgentWorkerEvent } from '@shared/types/agent';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  sessions: [] as Array<Record<string, unknown>>,
  managers: [] as Array<Record<string, unknown>>,
  mcpToolsFor: vi.fn(),
  createAgentSession: vi.fn(),
  loaderOptions: [] as Array<Record<string, unknown>>,
}));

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
    constructor(options: Record<string, unknown>) {
      mocks.loaderOptions.push(options);
    }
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

import { CheckpointManager } from './checkpoint/manager';
import { recordContinuousMemoryTrigger } from './continuousMemory/triggerRecord';
import { recordCompactCancel } from './ensoCompact/cancel';
import { SessionSupervisor, shouldCompactAfterModelSwitch } from './supervisor';

setAppLoggingEnabled(true);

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
  const value = {
    model: options.model,
    resourceLoader: options.resourceLoader,
    sessionManager: options.sessionManager,
    messages: [] as unknown[],
    sessionFile: `/tmp/session-${mocks.sessions.length}.jsonl`,
    subscribe: vi.fn((listener) => {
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
    isRetrying: false,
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

describe('SessionSupervisor compact failure', () => {
  beforeEach(() => {
    mocks.sessions.length = 0;
    mocks.managers.length = 0;
    mocks.createAgentSession.mockReset();
    rmSync(path.join(tmpdir(), 'enso-compact-sessions'), { recursive: true, force: true });
    mocks.mcpToolsFor.mockReset().mockResolvedValue([]);
    mocks.createAgentSession.mockImplementation(async (options: Record<string, unknown>) => ({
      session: session(options),
    }));
  });

  it('装载层压缩策略互斥：同一会话只挂一个 compact 扩展', async () => {
    const names = async (command: Record<string, unknown>) => {
      mocks.loaderOptions.length = 0;
      const events: AgentWorkerEvent[] = [];
      const supervisor = new SessionSupervisor({
        emit: (event) => events.push(event),
        agentDir: '/tmp/agent',
        sessionDir: mkdtempSync(path.join(tmpdir(), 'enso-compact-')),
      });
      supervisor.handleCommand({
        type: 'spawn-parent',
        identity: parent,
        cwd: '/workspace',
        model,
        ...command,
      } as never);
      await waitFor(events, 'parent-ready');
      await supervisor.shutdown();
      const factories = mocks.loaderOptions[0]?.extensionFactories as Array<{ name: string }>;
      return factories
        .map((factory) => factory.name)
        .filter((name) =>
          ['enso-compact', 'enso-codex-compact', 'enso-continuous-memory'].includes(name)
        );
    };
    expect(await names({ compactStrategy: 'continuous-memory' })).toEqual([
      'enso-continuous-memory',
    ]);
    expect(await names({ compactStrategy: 'smart' })).toEqual(['enso-compact']);
    expect(await names({ compactStrategy: 'codex-native' })).toEqual(['enso-codex-compact']);
    expect(await names({ smartCompactEnabled: true })).toEqual(['enso-compact']);
    expect(await names({ compactStrategy: 'standard', smartCompactEnabled: true })).toEqual([]);
    expect(await names({})).toEqual([]);
  });

  it('父会话装配 working-state 扩展，并把 todo 的 goal/note 写进会话 custom entry', async () => {
    mocks.loaderOptions.length = 0;
    mocks.managers.length = 0;
    mocks.createAgentSession.mockClear();
    const events: AgentWorkerEvent[] = [];
    const supervisor = new SessionSupervisor({
      emit: (event) => events.push(event),
      agentDir: '/tmp/agent',
      sessionDir: mkdtempSync(path.join(tmpdir(), 'enso-working-state-')),
    });
    supervisor.handleCommand({
      type: 'spawn-parent',
      identity: parent,
      cwd: '/workspace',
      model,
    } as never);
    await waitFor(events, 'parent-ready');

    const factories = mocks.loaderOptions[0]?.extensionFactories as Array<{ name: string }>;
    expect(factories.map((factory) => factory.name)).toContain('working-state');

    const customTools = mocks.createAgentSession.mock.calls[0]?.[0]?.customTools as
      | Array<{ name: string; execute: (...args: unknown[]) => Promise<unknown> }>
      | undefined;
    const todo = customTools?.find((tool) => tool.name === 'todo');
    expect(todo).toBeTruthy();
    await todo!.execute(
      'call-1',
      {
        todos: [{ content: 'ship', status: 'in_progress' }],
        goal: 'working state sidecar',
        note: 'wired through supervisor',
      },
      undefined,
      undefined,
      undefined
    );
    const manager = mocks.managers.at(-1) as { appendCustomEntry: ReturnType<typeof vi.fn> };
    expect(manager.appendCustomEntry).toHaveBeenCalledWith(
      'enso-working-state',
      expect.objectContaining({
        goal: 'working state sidecar',
        note: 'wired through supervisor',
      })
    );
    await supervisor.shutdown();
  });

  it('后台压缩只包 standard 与 smart 的压缩扩展，开关随设置命令实时生效', async () => {
    const COMPACT = [
      'agy-compact-guard',
      'enso-compact',
      'enso-codex-compact',
      'enso-continuous-memory',
    ];
    const open = async (command: Record<string, unknown>) => {
      mocks.loaderOptions.length = 0;
      const events: AgentWorkerEvent[] = [];
      const supervisor = new SessionSupervisor({
        emit: (event) => events.push(event),
        agentDir: '/tmp/agent',
        sessionDir: mkdtempSync(path.join(tmpdir(), 'enso-compact-')),
      });
      supervisor.handleCommand({
        type: 'spawn-parent',
        identity: parent,
        cwd: '/workspace',
        model,
        ...command,
      } as never);
      await waitFor(events, 'parent-ready');
      const factories = mocks.loaderOptions[0]?.extensionFactories as Array<{
        name: string;
        factory: (pi: Record<string, unknown>) => void;
      }>;
      const extension = factories.find((factory) => COMPACT.includes(factory.name));
      const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
      extension?.factory({
        on: (name: string, fn: unknown) => handlers.set(name, fn as never),
        registerTool: () => undefined,
      });
      const names = factories.map((factory) => factory.name);
      return { supervisor, handlers, names };
    };
    for (const strategy of ['codex-native', 'continuous-memory']) {
      const { supervisor, handlers, names } = await open({ compactStrategy: strategy });
      // 后台压缩在包裹层挂 session_tree 丢弃预备摘要；这两种策略不包，也不装原生压缩回放
      expect(handlers.has('session_tree')).toBe(false);
      expect(names).not.toContain('claude-native-compaction');
      await supervisor.shutdown();
    }
    for (const strategy of ['standard', 'smart']) {
      const { supervisor, handlers, names } = await open({ compactStrategy: strategy });
      expect(names).toContain('claude-native-compaction');
      const getContextUsage = vi.fn(() => undefined);
      const ctx = { model: { provider: 'openai', id: 'gpt' }, getContextUsage };
      // 默认关闭：一轮结束不看用量
      handlers.get('turn_end')?.({}, ctx);
      expect(getContextUsage).not.toHaveBeenCalled();
      supervisor.handleCommand({
        type: 'set-background-compaction',
        settings: { enabled: true, ratio: 0.7, claudeNative: false },
      });
      handlers.get('turn_end')?.({}, ctx);
      expect(getContextUsage).toHaveBeenCalledTimes(1);
      await supervisor.shutdown();
    }
  });

  it('已打开会话切换摘要模型后，下一次压缩读取最新模型', async () => {
    const events: AgentWorkerEvent[] = [];
    const supervisor = new SessionSupervisor({
      emit: (event) => events.push(event),
      agentDir: '/tmp/agent',
      sessionDir: mkdtempSync(path.join(tmpdir(), 'enso-compact-')),
    });
    supervisor.handleCommand({
      type: 'spawn-parent',
      identity: parent,
      cwd: '/workspace',
      model,
      compactStrategy: 'smart',
      smartCompactSummaryModel: { ...model, modelId: 'old-summary' },
    });
    await waitFor(events, 'parent-ready');
    const factories = mocks.loaderOptions.at(-1)?.extensionFactories as
      | Array<{ name: string; factory: (pi: { on: (name: string, fn: unknown) => void }) => void }>
      | undefined;
    let handler: ((event: unknown, ctx: unknown) => Promise<unknown>) | undefined;
    factories
      ?.find((factory) => factory.name === 'enso-compact')
      ?.factory({
        on: (name, fn) => {
          if (name === 'session_before_compact') handler = fn as typeof handler;
        },
      });
    const find = vi.fn(() => undefined);
    const compactEvent = {
      branchEntries: [{ id: '1' }, { id: '2' }, { id: '3' }],
      signal: new AbortController().signal,
      preparation: {},
    };
    const ctx = {
      modelRegistry: { find },
      sessionManager: { getBranch: () => [] },
    };
    await handler?.(compactEvent, ctx);
    expect(find).toHaveBeenLastCalledWith(expect.any(String), 'old-summary');

    supervisor.handleCommand({
      type: 'set-compact-route',
      model: { ...model, modelId: 'latest-summary' },
      mode: 'fast',
    });
    await handler?.(compactEvent, ctx);
    expect(find).toHaveBeenLastCalledWith(expect.any(String), 'latest-summary');

    supervisor.handleCommand({ type: 'set-compact-route' });
    find.mockClear();
    await handler?.(compactEvent, ctx);
    expect(find).not.toHaveBeenCalled();
    await supervisor.shutdown();
  });

  it('compaction_end 已带错误时不再因 compact() 抛错重复上报', async () => {
    const events: AgentWorkerEvent[] = [];
    const supervisor = new SessionSupervisor({
      emit: (event) => events.push(event),
      agentDir: '/tmp/agent',
      sessionDir: mkdtempSync(path.join(tmpdir(), 'enso-compact-')),
    });
    supervisor.handleCommand({
      type: 'spawn-parent',
      identity: parent,
      cwd: '/workspace',
      model,
    });
    await waitFor(events, 'parent-ready');
    const parentSession = mocks.sessions[0] as ReturnType<typeof session>;
    parentSession.compact.mockImplementation(async () => {
      parentSession.emit({ type: 'compaction_start' });
      parentSession.emit({
        type: 'compaction_end',
        errorMessage: 'Nothing to compact (session too small)',
      });
      throw new Error('Compaction failed: Nothing to compact (session too small)');
    });

    supervisor.handleCommand({ type: 'compact', identity: parent });
    await settle();
    await settle();

    const ends = events.filter((event) => event.type === 'compaction' && event.state === 'end');
    expect(ends).toEqual([
      expect.objectContaining({
        type: 'compaction',
        state: 'end',
        error: 'Nothing to compact (session too small)',
      }),
    ]);
    await supervisor.shutdown();
  });

  it('被中断取消的压缩按放弃收口：不报错，也不钉「已压缩」锚点', async () => {
    const events: AgentWorkerEvent[] = [];
    const supervisor = new SessionSupervisor({
      emit: (event) => events.push(event),
      agentDir: '/tmp/agent',
      sessionDir: mkdtempSync(path.join(tmpdir(), 'enso-compact-')),
    });
    supervisor.handleCommand({
      type: 'spawn-parent',
      identity: parent,
      cwd: '/workspace',
      model,
    });
    await waitFor(events, 'parent-ready');
    const parentSession = mocks.sessions[0] as ReturnType<typeof session>;
    parentSession.compact.mockImplementation(async () => {
      parentSession.emit({ type: 'compaction_start' });
      // pi 被 abort 取消的压缩：aborted=true 且不带 errorMessage
      parentSession.emit({ type: 'compaction_end', aborted: true });
      throw new Error('Compaction cancelled');
    });

    supervisor.handleCommand({ type: 'compact', identity: parent });
    await settle();
    await settle();

    const ends = events.filter((event) => event.type === 'compaction' && event.state === 'end');
    expect(ends).toEqual([
      expect.objectContaining({ type: 'compaction', state: 'end', abandoned: true }),
    ]);
    expect(ends[0]).not.toHaveProperty('error');
    supervisor.handleCommand({ type: 'snapshot' });
    await settle();
    const snapshot = events.findLast((event) => event.type === 'snapshot');
    expect(JSON.stringify(snapshot ?? {})).not.toContain('compactionNoticeAt');
    await supervisor.shutdown();
  });

  it('压缩钩子主动取消时上报原因码并写入压缩日志', async () => {
    const events: AgentWorkerEvent[] = [];
    const dataDir = mkdtempSync(path.join(tmpdir(), 'enso-compact-data-'));
    const supervisor = new SessionSupervisor({
      emit: (event) => events.push(event),
      agentDir: '/tmp/agent',
      sessionDir: mkdtempSync(path.join(tmpdir(), 'enso-compact-')),
      dataDir,
    });
    supervisor.handleCommand({
      type: 'spawn-parent',
      identity: parent,
      cwd: '/workspace',
      model,
    });
    await waitFor(events, 'parent-ready');
    const parentSession = mocks.sessions[0] as ReturnType<typeof session>;
    parentSession.compact.mockImplementation(async () => {
      parentSession.emit({ type: 'compaction_start' });
      recordCompactCancel(
        parentSession.sessionManager as object,
        {
          reason: 'uncompressible',
          budget: 111_616,
          estimatedAfter: 130_000,
          tokensBefore: 140_000,
        },
        { trigger: 'manual', branch: [], threshold: 0 }
      );
      parentSession.emit({ type: 'compaction_end', aborted: true });
      throw new Error('Compaction cancelled');
    });

    supervisor.handleCommand({ type: 'compact', identity: parent });
    await settle();
    await settle();

    const ends = events.filter((event) => event.type === 'compaction' && event.state === 'end');
    expect(ends).toHaveLength(1);
    expect(ends[0]).not.toHaveProperty('abandoned');
    expect(ends[0]).toEqual(
      expect.objectContaining({ error: expect.stringContaining('uncompressible') })
    );
    const log = readFileSync(path.join(dataDir, AGENT_COMPACTION_LOG), 'utf8');
    expect(log).toContain('parent');
    expect(log).toContain('uncompressible');
    expect(log).toContain('111616');
    await supervisor.shutdown();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('压缩开始时把来源与生效阈值写进压缩日志：持续记忆触发与 pi 阈值分开记', async () => {
    const events: AgentWorkerEvent[] = [];
    const dataDir = mkdtempSync(path.join(tmpdir(), 'enso-compact-data-'));
    const supervisor = new SessionSupervisor({
      emit: (event) => events.push(event),
      agentDir: '/tmp/agent',
      sessionDir: mkdtempSync(path.join(tmpdir(), 'enso-compact-')),
      dataDir,
    });
    supervisor.handleCommand({ type: 'spawn-parent', identity: parent, cwd: '/workspace', model });
    await waitFor(events, 'parent-ready');
    const parentSession = mocks.sessions[0] as ReturnType<typeof session>;
    Object.assign(parentSession, {
      model: { id: 'model', contextWindow: 1_000_000 },
      getContextUsage: () => ({ tokens: 201_047, contextWindow: 1_000_000, percent: 20 }),
      settingsManager: { getCompactionSettings: () => ({ reserveTokens: 16_384 }) },
    });

    recordContinuousMemoryTrigger(parentSession.sessionManager as object, {
      estimatedTokens: 500_100,
      threshold: 500_000,
      mode: 'ratio',
      contextWindow: 1_000_000,
      userConfig: false,
    });
    parentSession.emit({ type: 'compaction_start', reason: 'manual' });
    parentSession.emit({ type: 'compaction_end', aborted: true });
    parentSession.emit({ type: 'compaction_start', reason: 'threshold' });
    parentSession.emit({ type: 'compaction_end', aborted: true });
    parentSession.emit({ type: 'compaction_start', reason: 'manual' });
    parentSession.emit({ type: 'compaction_end', aborted: true });
    await settle();

    const starts = readFileSync(path.join(dataDir, AGENT_COMPACTION_LOG), 'utf8')
      .split('\n')
      .filter((line) => line.includes('compact-start session=parent'))
      .map((line) => JSON.parse(line.slice(line.indexOf('{'))));
    expect(starts).toEqual([
      expect.objectContaining({
        source: 'continuous-memory',
        threshold: 500_000,
        estimatedTokens: 500_100,
        mode: 'ratio',
        contextTokens: 201_047,
      }),
      expect.objectContaining({
        source: 'threshold',
        contextWindow: 1_000_000,
        reserveTokens: 16_384,
        threshold: 983_616,
      }),
      expect.objectContaining({ source: 'manual' }),
    ]);
    await supervisor.shutdown();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('compact() 直接抛错且未发 compaction_end 时仍上报一次', async () => {
    const events: AgentWorkerEvent[] = [];
    const supervisor = new SessionSupervisor({
      emit: (event) => events.push(event),
      agentDir: '/tmp/agent',
      sessionDir: mkdtempSync(path.join(tmpdir(), 'enso-compact-')),
    });
    supervisor.handleCommand({
      type: 'spawn-parent',
      identity: parent,
      cwd: '/workspace',
      model,
    });
    await waitFor(events, 'parent-ready');
    const parentSession = mocks.sessions[0] as ReturnType<typeof session>;
    parentSession.compact.mockRejectedValue(new Error('compact unavailable'));

    supervisor.handleCommand({ type: 'compact', identity: parent });
    await settle();
    await settle();

    const ends = events.filter((event) => event.type === 'compaction' && event.state === 'end');
    expect(ends).toEqual([
      expect.objectContaining({
        type: 'compaction',
        state: 'end',
        error: 'compact unavailable',
      }),
    ]);
    await supervisor.shutdown();
  });

  it('失败轮后回退：状态回到 idle 并清错误', async () => {
    const events: AgentWorkerEvent[] = [];
    const supervisor = new SessionSupervisor({
      emit: (event) => events.push(event),
      agentDir: '/tmp/agent',
      sessionDir: mkdtempSync(path.join(tmpdir(), 'enso-rewind-')),
    });
    supervisor.handleCommand({
      type: 'spawn-parent',
      identity: parent,
      cwd: '/workspace',
      model,
    });
    await waitFor(events, 'parent-ready');
    const parentSession = mocks.sessions[0] as ReturnType<typeof session>;
    const failedUser = { role: 'user', content: [{ type: 'text', text: 'boom' }] };
    parentSession.emit({ type: 'agent_start' });
    parentSession.messages = [
      failedUser,
      { role: 'assistant', content: [], stopReason: 'error', errorMessage: '500 upstream' },
    ];
    parentSession.emit({ type: 'agent_end', willRetry: false });
    parentSession.emit({ type: 'agent_settled' });
    await waitFor(events, 'turn-failed');
    (mocks.managers[0] as { getBranch: () => unknown[] }).getBranch().push({
      type: 'message',
      message: failedUser,
      id: 'entry-user-1',
      timestamp: 1,
    });
    parentSession.navigateTree = vi.fn(async () => {
      parentSession.messages = [];
      return { cancelled: false, editorText: 'boom' };
    });

    events.length = 0;
    supervisor.handleCommand({ type: 'rewind', identity: parent, userIndexFromEnd: 0 });
    await waitFor(events, 'rewind-done');

    // 失败轮已被回退掉：状态回到 idle 并清掉错误，界面不再残留红错与「重试」
    const statusIndex = events.findIndex((event) => event.type === 'status');
    expect(events[statusIndex]).toMatchObject({ type: 'status', status: 'idle' });
    expect(events[statusIndex]).not.toHaveProperty('error');
    expect(statusIndex).toBeLessThan(events.findIndex((event) => event.type === 'rewind-done'));
    await supervisor.shutdown();
  });

  it('rewind 在 navigateTree 完成前先 truncated，且不逐条 upsert 前缀', async () => {
    const events: AgentWorkerEvent[] = [];
    const supervisor = new SessionSupervisor({
      emit: (event) => events.push(event),
      agentDir: '/tmp/agent',
      sessionDir: mkdtempSync(path.join(tmpdir(), 'enso-rewind-')),
    });
    supervisor.handleCommand({
      type: 'spawn-parent',
      identity: parent,
      cwd: '/workspace',
      model,
    });
    await waitFor(events, 'parent-ready');
    const parentSession = mocks.sessions[0] as ReturnType<typeof session>;

    const user = (text: string) => ({
      role: 'user',
      content: [{ type: 'text', text }],
    });
    const assistant = (text: string) => ({
      role: 'assistant',
      content: [{ type: 'text', text }],
    });
    parentSession.emit({ type: 'message_start', message: user('one') });
    parentSession.emit({ type: 'message_start', message: assistant('a') });
    parentSession.emit({ type: 'message_start', message: user('two') });
    parentSession.emit({ type: 'message_start', message: assistant('b') });

    (mocks.managers[0] as { getBranch: () => unknown[] }).getBranch().push(
      {
        type: 'message',
        message: user('one'),
        id: 'entry-user-1',
        timestamp: 1,
      },
      {
        type: 'message',
        message: user('two'),
        id: 'entry-user-2',
        timestamp: 2,
      }
    );

    let release!: (value: { cancelled: boolean; editorText: string }) => void;
    const pending = new Promise<{ cancelled: boolean; editorText: string }>((resolve) => {
      release = resolve;
    });
    parentSession.navigateTree = vi.fn(async () => {
      parentSession.messages = [user('one'), assistant('a')];
      return pending;
    });

    events.length = 0;
    supervisor.handleCommand({
      type: 'rewind',
      identity: parent,
      userIndexFromEnd: 0,
    });
    await settle();

    expect(events.some((event) => event.type === 'messages-truncated')).toBe(true);
    expect(events.find((event) => event.type === 'messages-truncated')).toMatchObject({
      length: 2,
    });
    expect(events.some((event) => event.type === 'rewind-done')).toBe(false);

    release({ cancelled: false, editorText: 'two' });
    await settle();
    await settle();

    expect(parentSession.navigateTree).toHaveBeenCalledWith('entry-user-2');
    expect(events.filter((event) => event.type === 'message-upsert')).toEqual([]);
    expect(events).toContainEqual(
      expect.objectContaining({ type: 'rewind-done', editorText: 'two' })
    );

    await supervisor.shutdown();
  });

  it('rewind 按持久化 ID 定位，缺失目标绝不回退上一轮或恢复文件', async () => {
    const events: AgentWorkerEvent[] = [];
    const dir = mkdtempSync(path.join(tmpdir(), 'enso-rewind-anchor-'));
    const supervisor = new SessionSupervisor({
      emit: (event) => events.push(event),
      agentDir: '/tmp/agent',
      sessionDir: dir,
    });
    const restore = vi
      .spyOn(CheckpointManager.prototype, 'restoreForEntry')
      .mockResolvedValue(true);
    try {
      supervisor.handleCommand({
        type: 'spawn-parent',
        identity: parent,
        cwd: '/workspace',
        model,
      });
      await waitFor(events, 'parent-ready');
      const live = mocks.sessions[0] as ReturnType<typeof session>;
      const user = (text: string) => ({ role: 'user', content: [{ type: 'text', text }] });
      const branch = (mocks.managers[0] as { getBranch: () => unknown[] }).getBranch();
      for (const id of ['execute', 'continue', 'later']) {
        const message = user(id);
        live.emit({ type: 'message_start', message: { ...message, entryId: id } });
        branch.push({ type: 'message', id, message, timestamp: 1 });
      }
      live.emit({ type: 'message_start', message: user('not persisted') });
      events.length = 0;
      supervisor.handleCommand({
        type: 'rewind',
        identity: parent,
        entryId: 'undelivered',
        restoreFiles: true,
      });
      await settle();
      expect(live.navigateTree).not.toHaveBeenCalled();
      expect(restore).not.toHaveBeenCalled();
      expect(events.some((event) => event.type === 'messages-truncated')).toBe(false);
      expect(events).toContainEqual(
        expect.objectContaining({ type: 'rewind-done', filesRestored: false })
      );
      expect(events).toContainEqual(expect.objectContaining({ type: 'snapshot', partial: true }));
      supervisor.handleCommand({
        type: 'rewind',
        identity: parent,
        entryId: 'continue',
        restoreFiles: true,
      });
      await settle();
      expect(live.navigateTree).toHaveBeenCalledWith('continue');
      expect(restore).toHaveBeenCalledWith('continue', 1);
      expect(events).toContainEqual(
        expect.objectContaining({ type: 'messages-truncated', length: 1 })
      );
    } finally {
      restore.mockRestore();
      await supervisor.shutdown();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rewind 后不把 LLM 短上下文再 truncated 掉前缀', async () => {
    const events: AgentWorkerEvent[] = [];
    const supervisor = new SessionSupervisor({
      emit: (event) => events.push(event),
      agentDir: '/tmp/agent',
      sessionDir: mkdtempSync(path.join(tmpdir(), 'enso-rewind-llm-')),
    });
    supervisor.handleCommand({
      type: 'spawn-parent',
      identity: parent,
      cwd: '/workspace',
      model,
    });
    await waitFor(events, 'parent-ready');
    const parentSession = mocks.sessions[0] as ReturnType<typeof session>;
    const user = (text: string) => ({
      role: 'user',
      content: [{ type: 'text', text }],
    });
    const assistant = (text: string) => ({
      role: 'assistant',
      content: [{ type: 'text', text }],
    });
    parentSession.emit({ type: 'message_start', message: user('keep') });
    parentSession.emit({ type: 'message_start', message: assistant('computer-use') });
    parentSession.emit({ type: 'message_start', message: user('commit') });
    parentSession.emit({ type: 'message_start', message: assistant('ok') });
    parentSession.emit({ type: 'message_start', message: user('edit-readme') });
    parentSession.emit({ type: 'message_start', message: assistant('done') });
    (mocks.managers[0] as { getBranch: () => unknown[] }).getBranch().push(
      {
        type: 'message',
        message: user('keep'),
        id: 'entry-user-1',
        timestamp: 1,
      },
      {
        type: 'message',
        message: user('commit'),
        id: 'entry-user-2',
        timestamp: 2,
      },
      {
        type: 'message',
        message: user('edit-readme'),
        id: 'entry-user-3',
        timestamp: 3,
      }
    );
    parentSession.navigateTree = vi.fn(async () => {
      parentSession.messages = [user('commit'), assistant('ok')];
      return { cancelled: false, editorText: 'edit-readme' };
    });
    events.length = 0;
    supervisor.handleCommand({
      type: 'rewind',
      identity: parent,
      userIndexFromEnd: 0,
    });
    await settle();
    await settle();
    const truncated = events.filter((event) => event.type === 'messages-truncated');
    expect(truncated).toEqual([expect.objectContaining({ type: 'messages-truncated', length: 4 })]);
    expect(events.filter((event) => event.type === 'message-upsert')).toEqual([]);
    await supervisor.shutdown();
  });

  it('文件还原不阻塞 rewind-done 草稿', async () => {
    const events: AgentWorkerEvent[] = [];
    const supervisor = new SessionSupervisor({
      emit: (event) => events.push(event),
      agentDir: '/tmp/agent',
      sessionDir: mkdtempSync(path.join(tmpdir(), 'enso-rewind-files-')),
    });
    supervisor.handleCommand({
      type: 'spawn-parent',
      identity: parent,
      cwd: '/workspace',
      model,
    });
    await waitFor(events, 'parent-ready');
    const parentSession = mocks.sessions[0] as ReturnType<typeof session>;
    const user = (text: string) => ({
      role: 'user',
      content: [{ type: 'text', text }],
    });
    parentSession.emit({ type: 'message_start', message: user('one') });
    parentSession.emit({ type: 'message_start', message: user('two') });
    (mocks.managers[0] as { getBranch: () => unknown[] }).getBranch().push(
      {
        type: 'message',
        message: user('one'),
        id: 'entry-user-1',
        timestamp: 1,
      },
      {
        type: 'message',
        message: user('two'),
        id: 'entry-user-2',
        timestamp: 2,
      }
    );

    let releaseRestore!: (value: boolean) => void;
    const restorePending = new Promise<boolean>((resolve) => {
      releaseRestore = resolve;
    });
    const restore = vi
      .spyOn(CheckpointManager.prototype, 'restoreForEntry')
      .mockReturnValue(restorePending);
    parentSession.navigateTree = vi.fn(async () => {
      parentSession.messages = [user('one')];
      return { cancelled: false, editorText: 'two' };
    });

    events.length = 0;
    supervisor.handleCommand({
      type: 'rewind',
      identity: parent,
      userIndexFromEnd: 0,
      restoreFiles: true,
    });
    await settle();

    expect(events).toContainEqual(
      expect.objectContaining({ type: 'rewind-done', editorText: 'two' })
    );
    expect(events.some((event) => event.type === 'rewind-done' && 'filesRestored' in event)).toBe(
      false
    );

    releaseRestore(true);
    await settle();
    expect(events).toContainEqual(
      expect.objectContaining({ type: 'rewind-done', filesRestored: true })
    );

    restore.mockRestore();
    await supervisor.shutdown();
  });
});

describe('shouldCompactAfterModelSwitch', () => {
  const settings = { enabled: true, reserveTokens: 32_768 };

  it('换到更小窗口且已有上下文吃掉预留时要压缩', () => {
    expect(
      shouldCompactAfterModelSwitch({ tokens: 250_000, contextWindow: 272_000 }, settings)
    ).toBe(true);
  });

  it('还留得下预留、压缩关着、或还没有用量时不压', () => {
    expect(
      shouldCompactAfterModelSwitch({ tokens: 200_000, contextWindow: 272_000 }, settings)
    ).toBe(false);
    expect(
      shouldCompactAfterModelSwitch(
        { tokens: 250_000, contextWindow: 272_000 },
        { enabled: false, reserveTokens: 32_768 }
      )
    ).toBe(false);
    expect(shouldCompactAfterModelSwitch({ tokens: null, contextWindow: 272_000 }, settings)).toBe(
      false
    );
    expect(shouldCompactAfterModelSwitch(undefined, settings)).toBe(false);
  });
});

describe('SessionSupervisor failTurn compaction cleanup', () => {
  beforeEach(() => {
    mocks.sessions.length = 0;
    mocks.managers.length = 0;
    mocks.createAgentSession.mockReset();
    rmSync(path.join(tmpdir(), 'enso-compact-sessions'), { recursive: true, force: true });
    mocks.mcpToolsFor.mockReset().mockResolvedValue([]);
    mocks.createAgentSession.mockImplementation(async (options: Record<string, unknown>) => ({
      session: session(options),
    }));
  });

  /**
   * 模拟 pi 终态错误轮：agent_settled 会用 session.messages 重建投影（reconcileMessages），
   * 故把终态错误 assistant 塞进 session.messages，transcript 才保留它，
   * lastAssistant.stopReason==='error' 才会走 failTurn（而非误报 turn-completed）。
   */
  function failTurnViaAgentEnd(parentSession: ReturnType<typeof session>): void {
    parentSession.messages.push({
      role: 'assistant',
      content: [],
      stopReason: 'error',
      errorMessage: 'model down',
    });
    parentSession.emit({ type: 'agent_end', willRetry: false });
    parentSession.emit({ type: 'agent_settled' });
  }

  it('忙碌中 compact 进入 queued 后轮次失败：emit compaction end（无 error）并清掉 queued', async () => {
    const events: AgentWorkerEvent[] = [];
    const supervisor = new SessionSupervisor({
      emit: (event) => events.push(event),
      agentDir: '/tmp/agent',
      sessionDir: mkdtempSync(path.join(tmpdir(), 'enso-compact-')),
    });
    supervisor.handleCommand({
      type: 'spawn-parent',
      identity: parent,
      cwd: '/workspace',
      model,
    });
    await waitFor(events, 'parent-ready');
    const parentSession = mocks.sessions[0] as ReturnType<typeof session>;

    // 进入 running
    parentSession.emit({ type: 'agent_start' });
    await settle();

    // 忙碌中 compact 排队（不打断当前轮次）
    supervisor.handleCommand({ type: 'compact', identity: parent });
    await settle();
    expect(events.some((event) => event.type === 'compaction' && event.state === 'queued')).toBe(
      true
    );

    // 轮次失败：终态错误 assistant + agent_end(willRetry=false) 走 failTurn
    failTurnViaAgentEnd(parentSession);
    await settle();
    await settle();
    expect(events.some((event) => event.type === 'turn-failed')).toBe(true);
    expect(events.some((event) => event.type === 'status' && event.status === 'failed')).toBe(true);

    // 失败应清掉 queued：emit compaction end，且不带 error（避免假「压缩失败」toast）
    const ends = events.filter((event) => event.type === 'compaction' && event.state === 'end');
    expect(ends).toHaveLength(1);
    expect(ends[0]).toEqual(expect.objectContaining({ type: 'compaction', state: 'end' }));
    expect(ends[0]).not.toHaveProperty('error');
    // 放弃排队压缩：end 必须带 abandoned 标记，供投影区分「真正压完」与「放弃」，避免被当成成功而重钉锚点
    expect(ends[0]).toEqual(expect.objectContaining({ abandoned: true }));

    await supervisor.shutdown();
  });

  it('failTurn 后快照投影不再卡 compaction=queued', async () => {
    const events: AgentWorkerEvent[] = [];
    const supervisor = new SessionSupervisor({
      emit: (event) => events.push(event),
      agentDir: '/tmp/agent',
      sessionDir: mkdtempSync(path.join(tmpdir(), 'enso-compact-')),
    });
    supervisor.handleCommand({
      type: 'spawn-parent',
      identity: parent,
      cwd: '/workspace',
      model,
    });
    await waitFor(events, 'parent-ready');
    const parentSession = mocks.sessions[0] as ReturnType<typeof session>;

    parentSession.emit({ type: 'agent_start' });
    await settle();
    supervisor.handleCommand({ type: 'compact', identity: parent });
    await settle();

    failTurnViaAgentEnd(parentSession);
    await settle();
    await settle();

    supervisor.handleCommand({ type: 'snapshot' });
    await settle();
    const snapshot = events.find((event) => event.type === 'snapshot') as
      | { sessions: { compaction?: string }[] }
      | undefined;
    expect(snapshot?.sessions[0]?.compaction).toBeUndefined();

    await supervisor.shutdown();
  });

  it('failTurn 后 pendingCompact 已清：下一轮成功结束不再自动跑 compact', async () => {
    const events: AgentWorkerEvent[] = [];
    const supervisor = new SessionSupervisor({
      emit: (event) => events.push(event),
      agentDir: '/tmp/agent',
      sessionDir: mkdtempSync(path.join(tmpdir(), 'enso-compact-')),
    });
    supervisor.handleCommand({
      type: 'spawn-parent',
      identity: parent,
      cwd: '/workspace',
      model,
    });
    await waitFor(events, 'parent-ready');
    const parentSession = mocks.sessions[0] as ReturnType<typeof session>;

    // 第一轮：running + compact 排队，然后失败收口
    parentSession.emit({ type: 'agent_start' });
    await settle();
    supervisor.handleCommand({ type: 'compact', identity: parent });
    await settle();
    failTurnViaAgentEnd(parentSession);
    await settle();
    await settle();
    expect(parentSession.compact).not.toHaveBeenCalled();

    // 第二轮：成功结束。failTurn 应已清掉 pendingCompact，故不再自动 compact。
    // 用一条非错误 assistant 覆盖 session.messages 尾部，使 lastAssistant 非 error 走成功路径。
    parentSession.emit({ type: 'agent_start' });
    await settle();
    parentSession.messages.push({
      role: 'assistant',
      content: [{ type: 'text', text: 'ok' }],
      stopReason: 'stop',
    });
    parentSession.emit({ type: 'agent_end', willRetry: false });
    parentSession.emit({ type: 'agent_settled' });
    await settle();
    await settle();
    await settle();
    expect(events.some((event) => event.type === 'turn-completed')).toBe(true);
    expect(parentSession.compact).not.toHaveBeenCalled();

    await supervisor.shutdown();
  });

  // 审计 D3：failed 是静止态，pendingCompact 只在 completeTurn 消费；按「非 idle 即忙」排队会让压缩永远停在
  // queued，renderer 又因 compaction 为真把后续消息全部排队、flushQueue 要求 idle，会话就此卡死
  it('轮次失败后手动压缩：直接执行，不停在 queued', async () => {
    const events: AgentWorkerEvent[] = [];
    const supervisor = new SessionSupervisor({
      emit: (event) => events.push(event),
      agentDir: '/tmp/agent',
      sessionDir: mkdtempSync(path.join(tmpdir(), 'enso-compact-')),
    });
    supervisor.handleCommand({
      type: 'spawn-parent',
      identity: parent,
      cwd: '/workspace',
      model,
    });
    await waitFor(events, 'parent-ready');
    const parentSession = mocks.sessions[0] as ReturnType<typeof session>;

    parentSession.emit({ type: 'agent_start' });
    await settle();
    failTurnViaAgentEnd(parentSession);
    await settle();
    await settle();
    expect(events.some((event) => event.type === 'status' && event.status === 'failed')).toBe(true);

    supervisor.handleCommand({ type: 'compact', identity: parent, instructions: 'keep todos' });
    await settle();
    await settle();

    expect(parentSession.compact).toHaveBeenCalledWith('keep todos');
    expect(events.some((event) => event.type === 'compaction' && event.state === 'queued')).toBe(
      false
    );

    await supervisor.shutdown();
  });

  it('status=failed 时 rewind 不被 idle 守卫空操作：应尝试 navigateTree', async () => {
    const events: AgentWorkerEvent[] = [];
    const supervisor = new SessionSupervisor({
      emit: (event) => events.push(event),
      agentDir: '/tmp/agent',
      sessionDir: mkdtempSync(path.join(tmpdir(), 'enso-compact-')),
    });
    supervisor.handleCommand({
      type: 'spawn-parent',
      identity: parent,
      cwd: '/workspace',
      model,
    });
    await waitFor(events, 'parent-ready');
    const parentSession = mocks.sessions[0] as ReturnType<typeof session>;

    // 给分支塞一条 user 消息，rewind 才有可回退目标
    (mocks.managers[0] as { getBranch: () => unknown[] }).getBranch().push({
      type: 'message',
      message: {
        role: 'user',
        content: [{ type: 'image', data: 'AAAA', mimeType: 'image/png' }],
      },
      id: 'entry-user-1',
      timestamp: 1,
    });

    // 进入 running 后失败收口 → status=failed
    parentSession.emit({ type: 'agent_start' });
    await settle();
    failTurnViaAgentEnd(parentSession);
    await settle();
    await settle();
    expect(events.some((event) => event.type === 'status' && event.status === 'failed')).toBe(true);

    supervisor.handleCommand({
      type: 'rewind',
      identity: parent,
      userIndexFromEnd: 0,
    });
    await settle();
    await settle();

    // failed 不应被 idle 守卫早退空操作：应实际尝试 navigateTree 到那条 user 消息
    expect(parentSession.navigateTree).toHaveBeenCalledWith('entry-user-1');
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'rewind-done',
        editorImages: [{ data: 'AAAA', mimeType: 'image/png' }],
      })
    );

    await supervisor.shutdown();
  });
});

describe('SessionSupervisor failTurn 失败记录', () => {
  beforeEach(() => {
    mocks.sessions.length = 0;
    mocks.managers.length = 0;
    mocks.createAgentSession.mockReset();
    rmSync(path.join(tmpdir(), 'enso-compact-sessions'), { recursive: true, force: true });
    mocks.mcpToolsFor.mockReset().mockResolvedValue([]);
    mocks.createAgentSession.mockImplementation(async (options: Record<string, unknown>) => ({
      session: session(options),
    }));
  });

  function failTurnViaAgentEnd(parentSession: ReturnType<typeof session>): void {
    parentSession.messages.push({
      role: 'assistant',
      content: [],
      stopReason: 'error',
      errorMessage: 'model down',
    });
    parentSession.emit({ type: 'agent_end', willRetry: false });
    parentSession.emit({ type: 'agent_settled' });
  }

  it('轮次失败落一条带堆栈的记录：含会话/模型/轮次，不含用户正文', async () => {
    const dataDir = mkdtempSync(path.join(tmpdir(), 'enso-turn-failures-'));
    const events: AgentWorkerEvent[] = [];
    const supervisor = new SessionSupervisor({
      emit: (event) => events.push(event),
      agentDir: '/tmp/agent',
      sessionDir: mkdtempSync(path.join(tmpdir(), 'enso-compact-')),
      dataDir,
    });
    supervisor.handleCommand({
      type: 'spawn-parent',
      identity: parent,
      cwd: '/workspace',
      model,
    });
    await waitFor(events, 'parent-ready');
    const parentSession = mocks.sessions[0] as ReturnType<typeof session>;

    // 用户正文只存在于会话消息里，失败记录不该把它带出去
    parentSession.messages.push({
      role: 'user',
      content: [{ type: 'text', text: 'PROMPT-THAT-MUST-NOT-LEAK' }],
    });
    failTurnViaAgentEnd(parentSession);
    await settle();
    await settle();

    const lines = readFileSync(path.join(dataDir, AGENT_TURN_FAILURES_LOG), 'utf8')
      .trim()
      .split('\n');
    expect(lines).toHaveLength(1);
    // 行格式是 `[ISO] <json>`，剥掉时间戳前缀再解析
    const record = JSON.parse(lines[0]!.slice(lines[0]!.indexOf('] ') + 2));
    expect(record).toMatchObject({
      event: 'turn-failed',
      session: 'parent',
      model: 'model',
      error: 'model down',
    });
    expect(record.turn).toMatch(/^[0-9a-f-]{36}$/);
    // 没堆栈的记录等于没有诊断价值：这是这条日志存在的理由
    expect(record.stack).toContain('Error: model down');
    expect(record.stack).toContain('at ');
    expect(JSON.stringify(record)).not.toContain('PROMPT-THAT-MUST-NOT-LEAK');

    await supervisor.shutdown();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('日志写不进去时失败收口照旧：状态与事件不受影响', async () => {
    const dataDir = mkdtempSync(path.join(tmpdir(), 'enso-turn-blocker-'));
    // 把日志文件本身做成目录：append 必然 EISDIR，但 dataDir 下其它功能性文件照常可写
    mkdirSync(path.join(dataDir, AGENT_TURN_FAILURES_LOG));
    const events: AgentWorkerEvent[] = [];
    const supervisor = new SessionSupervisor({
      emit: (event) => events.push(event),
      agentDir: '/tmp/agent',
      sessionDir: mkdtempSync(path.join(tmpdir(), 'enso-compact-')),
      dataDir,
    });
    supervisor.handleCommand({
      type: 'spawn-parent',
      identity: parent,
      cwd: '/workspace',
      model,
    });
    await waitFor(events, 'parent-ready');
    const parentSession = mocks.sessions[0] as ReturnType<typeof session>;

    expect(() => failTurnViaAgentEnd(parentSession)).not.toThrow();
    await settle();
    await settle();

    expect(events.some((event) => event.type === 'turn-failed')).toBe(true);
    expect(events.some((event) => event.type === 'status' && event.status === 'failed')).toBe(true);

    await supervisor.shutdown();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('message_start 即绑定实时 messageId，且不以新 UUID 覆盖消息已有的 messageId', async () => {
    const events: AgentWorkerEvent[] = [];
    const supervisor = new SessionSupervisor({
      emit: (event) => events.push(event),
      agentDir: '/tmp/agent',
      sessionDir: mkdtempSync(path.join(tmpdir(), 'enso-live-id-')),
    });
    supervisor.handleCommand({
      type: 'spawn-parent',
      identity: parent,
      cwd: '/workspace',
      model,
    });
    await waitFor(events, 'parent-ready');
    const parentSession = mocks.sessions[0] as ReturnType<typeof session>;
    const branch = (mocks.managers[0] as { getBranch: () => unknown[] }).getBranch();

    // 1. 仅经过 message_start 尚未 message_end 时，reconcileMessages 仍沿用同一实时 messageId
    const inFlightUser = {
      role: 'user',
      content: [{ type: 'text', text: 'in-flight' }],
      timestamp: 1,
    };
    parentSession.messages.push(inFlightUser);
    branch.push({ type: 'message', id: 'entry-u1', message: inFlightUser, timestamp: 1 });
    parentSession.emit({ type: 'message_start', message: inFlightUser });
    const startUpsert = events.findLast((event) => event.type === 'message-upsert');
    const startId =
      startUpsert?.type === 'message-upsert' ? startUpsert.message.messageId : undefined;
    expect(startId).toBeTruthy();

    parentSession.emit({ type: 'agent_end' });
    const afterReconcile = events.findLast((event) => event.type === 'message-upsert');
    expect(
      afterReconcile?.type === 'message-upsert' ? afterReconcile.message.messageId : undefined
    ).toBe(startId);

    // 2. 消息已自带 messageId 时，message_start -> message_end 不得覆盖为新 UUID
    const presetReply = {
      role: 'assistant',
      messageId: 'preset-id-1',
      content: [{ type: 'text', text: 'ok' }],
      timestamp: 2,
    };
    parentSession.emit({ type: 'message_start', message: presetReply });
    parentSession.emit({
      type: 'message_end',
      message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }], timestamp: 2 },
    });
    const endUpsert = events.findLast((event) => event.type === 'message-upsert');
    expect(endUpsert?.type === 'message-upsert' ? endUpsert.message.messageId : undefined).toBe(
      'preset-id-1'
    );

    await supervisor.shutdown();
  });
});
