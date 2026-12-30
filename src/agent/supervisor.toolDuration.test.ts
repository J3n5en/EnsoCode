import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { resolveShellLimits } from '@shared/shellLimits';
import type { AgentWorkerEvent, ProjectedMessage } from '@shared/types/agent';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  sessions: [] as Array<Record<string, unknown>>,
  managers: [] as Array<Record<string, unknown>>,
  mcpToolsFor: vi.fn(),
  createAgentSession: vi.fn(),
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

import { SessionSupervisor } from './supervisor';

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

function assistantWithTools(
  ...calls: Array<{ id: string; name: string }>
): Record<string, unknown> {
  return {
    role: 'assistant',
    content: calls.map((call) => ({
      type: 'toolCall',
      id: call.id,
      name: call.name,
      arguments: {},
    })),
  };
}

function toolResult(id: string, name: string): Record<string, unknown> {
  return {
    role: 'toolResult',
    toolCallId: id,
    toolName: name,
    isError: false,
    content: [{ type: 'text', text: `${name} done` }],
  };
}

function lastUpsert(
  events: AgentWorkerEvent[],
  toolCallId: string
): Extract<AgentWorkerEvent, { type: 'message-upsert' }> {
  const upserts = events.filter(
    (event): event is Extract<AgentWorkerEvent, { type: 'message-upsert' }> =>
      event.type === 'message-upsert' &&
      event.message.role === 'toolResult' &&
      event.message.toolCallId === toolCallId
  );
  const last = upserts.at(-1);
  if (!last) throw new Error(`missing toolResult upsert for ${toolCallId}`);
  return last;
}

describe('SessionSupervisor tool duration', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(1_000_000);
    mocks.sessions.length = 0;
    mocks.managers.length = 0;
    mocks.createAgentSession.mockReset();
    rmSync(path.join(tmpdir(), 'enso-tool-duration-sessions'), { recursive: true, force: true });
    mocks.mcpToolsFor.mockReset().mockResolvedValue([]);
    mocks.createAgentSession.mockImplementation(async (options: Record<string, unknown>) => ({
      session: session(options),
    }));
  });

  afterEach(async () => {
    vi.useRealTimers();
  });

  it('串行工具各自只记 tool_execution_start/end，不把排队时间算进去', async () => {
    const events: AgentWorkerEvent[] = [];
    const supervisor = new SessionSupervisor({
      emit: (event) => events.push(event),
      agentDir: '/tmp/agent',
      sessionDir: mkdtempSync(path.join(tmpdir(), 'enso-tool-duration-')),
    });
    supervisor.handleCommand({
      type: 'spawn-parent',
      identity: parent,
      cwd: '/workspace',
      model,
    });
    await vi.runAllTimersAsync();
    await waitFor(events, 'parent-ready');
    const parentSession = mocks.sessions[0] as ReturnType<typeof session>;

    parentSession.emit({ type: 'message_start', message: assistantWithTools() });
    parentSession.emit({
      type: 'message_update',
      message: assistantWithTools({ id: 'bash-1', name: 'bash' }, { id: 'write-1', name: 'write' }),
    });
    parentSession.emit({
      type: 'message_end',
      message: assistantWithTools({ id: 'bash-1', name: 'bash' }, { id: 'write-1', name: 'write' }),
    });

    parentSession.emit({
      type: 'tool_execution_start',
      toolCallId: 'bash-1',
      toolName: 'bash',
      args: { command: 'sleep 400', timeout: 900 },
    });
    const bashStart = events.find(
      (event): event is Extract<AgentWorkerEvent, { type: 'tool-output' }> =>
        event.type === 'tool-output' && event.toolCallId === 'bash-1'
    );
    // 前台命令带截止时间 = 让位时刻（显式 timeout 900s 晚于 15s 让位，前台 15s 就回执）
    expect(bashStart).toMatchObject({
      toolCallId: 'bash-1',
      startedAt: 1_000_000,
      deadlineAt: 1_015_000,
      output: '',
    });

    vi.setSystemTime(1_005_000);
    parentSession.messages.push(
      assistantWithTools({ id: 'bash-1', name: 'bash' }, { id: 'write-1', name: 'write' }),
      toolResult('bash-1', 'bash')
    );
    parentSession.emit({
      type: 'tool_execution_end',
      toolCallId: 'bash-1',
      toolName: 'bash',
    });
    parentSession.emit({ type: 'message_start', message: toolResult('bash-1', 'bash') });

    parentSession.emit({
      type: 'tool_execution_start',
      toolCallId: 'write-1',
      toolName: 'write',
    });
    const writeStart = events.find(
      (event): event is Extract<AgentWorkerEvent, { type: 'tool-output' }> =>
        event.type === 'tool-output' && event.toolCallId === 'write-1'
    );
    expect(writeStart).toMatchObject({ toolCallId: 'write-1', startedAt: 1_005_000, output: '' });
    expect(writeStart).not.toHaveProperty('deadlineAt');

    vi.setSystemTime(1_005_200);
    parentSession.messages.push(toolResult('write-1', 'write'));
    parentSession.emit({
      type: 'tool_execution_end',
      toolCallId: 'write-1',
      toolName: 'write',
    });
    parentSession.emit({ type: 'message_start', message: toolResult('write-1', 'write') });

    expect((lastUpsert(events, 'bash-1').message as ProjectedMessage).toolDurationMs).toBe(5_000);
    expect((lastUpsert(events, 'write-1').message as ProjectedMessage).toolDurationMs).toBe(200);
    await supervisor.shutdown();
  });

  it('tool_execution_end 即投影一次带 ended 的 tool-output：toolResult 晚到（agy 轮末落盘）时卡片也能先转完成', async () => {
    const events: AgentWorkerEvent[] = [];
    const supervisor = new SessionSupervisor({
      emit: (event) => events.push(event),
      agentDir: '/tmp/agent',
      sessionDir: mkdtempSync(path.join(tmpdir(), 'enso-tool-ended-')),
    });
    supervisor.handleCommand({ type: 'spawn-parent', identity: parent, cwd: '/workspace', model });
    await vi.runAllTimersAsync();
    await waitFor(events, 'parent-ready');
    const parentSession = mocks.sessions[0] as ReturnType<typeof session>;
    const ended = (id: string) =>
      events.filter(
        (event): event is Extract<AgentWorkerEvent, { type: 'tool-output' }> =>
          event.type === 'tool-output' && event.toolCallId === id && event.ended !== undefined
      );

    parentSession.emit({ type: 'tool_execution_start', toolCallId: 'r1', toolName: 'read_file' });
    parentSession.emit({
      type: 'tool_execution_end',
      toolCallId: 'r1',
      toolName: 'read_file',
      result: { content: [{ type: 'text', text: 'A body' }] },
      isError: false,
    });
    parentSession.emit({ type: 'tool_execution_start', toolCallId: 'r2', toolName: 'read_file' });
    parentSession.emit({
      type: 'tool_execution_end',
      toolCallId: 'r2',
      toolName: 'read_file',
      result: { content: [{ type: 'text', text: 'not found' }], isError: true },
      isError: true,
    });
    parentSession.emit({ type: 'tool_execution_end', toolCallId: 'r3', toolName: 'run_command' });
    // codemode 嵌套调用不上时间线
    parentSession.emit({
      type: 'tool_execution_end',
      toolCallId: 'n1',
      toolName: 'read',
      parentToolCallId: 'r1',
      isError: false,
    });

    expect(ended('r1')).toEqual([expect.objectContaining({ output: 'A body', ended: 'ok' })]);
    expect(ended('r2')).toEqual([expect.objectContaining({ output: 'not found', ended: 'error' })]);
    expect(ended('r3')).toEqual([expect.objectContaining({ output: '', ended: 'ok' })]);
    expect(ended('n1')).toEqual([]);
    await supervisor.shutdown();
  });

  it('todo 收口时把 details 里的清单投影进收口事件：agy 经 Host MCP 调 todo、toolResult 轮末才落盘也能先画清单', async () => {
    const events: AgentWorkerEvent[] = [];
    const supervisor = new SessionSupervisor({
      emit: (event) => events.push(event),
      agentDir: '/tmp/agent',
      sessionDir: mkdtempSync(path.join(tmpdir(), 'enso-tool-todos-')),
    });
    supervisor.handleCommand({ type: 'spawn-parent', identity: parent, cwd: '/workspace', model });
    await vi.runAllTimersAsync();
    await waitFor(events, 'parent-ready');
    const parentSession = mocks.sessions[0] as ReturnType<typeof session>;
    const ended = (id: string) =>
      events.filter(
        (event): event is Extract<AgentWorkerEvent, { type: 'tool-output' }> =>
          event.type === 'tool-output' && event.toolCallId === id && event.ended !== undefined
      );
    const todos = [
      { content: 'write tests', status: 'in_progress' },
      { content: 'ship', status: 'pending' },
    ];
    const end = (toolCallId: string, toolName: string, details: unknown, isError = false) =>
      parentSession.emit({
        type: 'tool_execution_end',
        toolCallId,
        toolName,
        result: { content: [{ type: 'text', text: 'Todos (0/2 done)' }], details },
        isError,
      });

    end('enso_t1', 'todo', { todos: [...todos, { content: 'bad', status: 'done' }], extra: 1 });
    end('enso_t2', 'todo', undefined);
    end('r1', 'read_file', { todos });
    end('enso_t3', 'todo', { todos: [] });

    // 与 toolResult 投影同一白名单：脏项丢弃、多余字段不出 worker
    expect(ended('enso_t1')).toEqual([expect.objectContaining({ ended: 'ok', todos })]);
    expect(ended('enso_t2')[0]).not.toHaveProperty('todos');
    expect(ended('r1')[0]).not.toHaveProperty('todos');
    expect(ended('enso_t3')).toEqual([expect.objectContaining({ todos: [] })]);

    // 手机端中途拉取 snapshot 时，尚未落盘 toolResult 的收口结局与 todo 清单随快照下发
    events.length = 0;
    supervisor.handleCommand({ type: 'snapshot', sessionId: parent.sessionId });
    const snapEvent = events.find(
      (event): event is Extract<AgentWorkerEvent, { type: 'snapshot' }> => event.type === 'snapshot'
    );
    expect(snapEvent?.sessions[0]?.toolEnded).toEqual({
      enso_t1: 'ok',
      enso_t2: 'ok',
      r1: 'ok',
      enso_t3: 'ok',
    });
    expect(snapEvent?.sessions[0]?.toolTodos).toEqual({
      enso_t1: todos,
      enso_t3: [],
    });
    await supervisor.shutdown();
  });

  it('apply_patch 收口时把 details 里的 fileChanges 投影进收口事件与运行中快照：agy 轮末才落盘也能即时看 diff', async () => {
    const events: AgentWorkerEvent[] = [];
    const supervisor = new SessionSupervisor({
      emit: (event) => events.push(event),
      agentDir: '/tmp/agent',
      sessionDir: mkdtempSync(path.join(tmpdir(), 'enso-tool-file-changes-')),
    });
    supervisor.handleCommand({ type: 'spawn-parent', identity: parent, cwd: '/workspace', model });
    await vi.runAllTimersAsync();
    await waitFor(events, 'parent-ready');
    const parentSession = mocks.sessions[0] as ReturnType<typeof session>;
    const ended = (id: string) =>
      events.filter(
        (event): event is Extract<AgentWorkerEvent, { type: 'tool-output' }> =>
          event.type === 'tool-output' && event.toolCallId === id && event.ended !== undefined
      );
    const change = { path: 'src/a.ts', oldText: 'old', newText: 'new', type: 'update' as const };
    const end = (toolCallId: string, toolName: string, details: unknown, isError = false) =>
      parentSession.emit({
        type: 'tool_execution_end',
        toolCallId,
        toolName,
        result: {
          content: [{ type: 'text', text: 'Applied patch successfully:\n- src/a.ts' }],
          details,
        },
        isError,
      });

    end('enso_p1', 'apply_patch', {
      kind: 'apply_patch',
      status: 'success',
      fileChanges: [{ ...change, secret: 'drop-me' }],
      applied: ['src/a.ts'],
    });
    end(
      'enso_p2',
      'apply_patch',
      {
        kind: 'apply_patch',
        status: 'partial',
        fileChanges: [change],
        applied: ['src/a.ts'],
        failed: ['src/b.ts'],
        error: 'boom',
      },
      true
    );
    end(
      'enso_p3',
      'apply_patch',
      {
        kind: 'apply_patch',
        status: 'failed',
        fileChanges: [],
        applied: [],
        failed: ['src/b.ts'],
        error: 'preflight failed',
      },
      true
    );
    end('r1', 'read_file', {
      kind: 'apply_patch',
      status: 'success',
      fileChanges: [change],
    });

    expect(ended('enso_p1')).toEqual([
      expect.objectContaining({ ended: 'ok', fileChanges: [change] }),
    ]);
    expect(ended('enso_p2')).toEqual([
      expect.objectContaining({ ended: 'error', fileChanges: [change] }),
    ]);
    expect(ended('enso_p3')[0]).not.toHaveProperty('fileChanges');
    expect(ended('r1')[0]).not.toHaveProperty('fileChanges');

    events.length = 0;
    supervisor.handleCommand({ type: 'snapshot', sessionId: parent.sessionId });
    const snapEvent = events.find(
      (event): event is Extract<AgentWorkerEvent, { type: 'snapshot' }> => event.type === 'snapshot'
    );
    expect(snapEvent?.sessions[0]?.toolFileChanges).toEqual({
      enso_p1: [change],
      enso_p2: [change],
    });
    await supervisor.shutdown();
  });

  it('apply_patch 同 toolCallId 重试不残留旧 fileChanges，且失败轮次与结束轮次都会清空运行态缓存', async () => {
    const events: AgentWorkerEvent[] = [];
    const supervisor = new SessionSupervisor({
      emit: (event) => events.push(event),
      agentDir: '/tmp/agent',
      sessionDir: mkdtempSync(path.join(tmpdir(), 'enso-tool-file-changes-retry-')),
    });
    supervisor.handleCommand({ type: 'spawn-parent', identity: parent, cwd: '/workspace', model });
    await vi.runAllTimersAsync();
    await waitFor(events, 'parent-ready');
    const parentSession = mocks.sessions[0] as ReturnType<typeof session>;
    const snapshotNow = () => {
      events.length = 0;
      supervisor.handleCommand({ type: 'snapshot', sessionId: parent.sessionId });
      return events.find(
        (event): event is Extract<AgentWorkerEvent, { type: 'snapshot' }> =>
          event.type === 'snapshot'
      )?.sessions[0];
    };
    const change = { path: 'src/a.ts', oldText: 'old', newText: 'new', type: 'update' as const };

    // 1. 首次收口记录 fileChanges
    parentSession.emit({
      type: 'tool_execution_end',
      toolCallId: 'enso_p1',
      toolName: 'apply_patch',
      result: {
        content: [{ type: 'text', text: 'Applied patch successfully:\n- src/a.ts' }],
        details: {
          kind: 'apply_patch',
          status: 'success',
          fileChanges: [change],
          applied: ['src/a.ts'],
        },
      },
      isError: false,
    });
    expect(snapshotNow()?.toolFileChanges).toEqual({ enso_p1: [change] });

    // 2. 同 toolCallId 再次开始执行：重跑期间快照不再带旧的 toolEnded / toolFileChanges
    parentSession.emit({
      type: 'tool_execution_start',
      toolCallId: 'enso_p1',
      toolName: 'apply_patch',
      args: {},
    });
    expect(snapshotNow()?.toolFileChanges).toBeUndefined();
    expect(snapshotNow()?.toolEnded).toBeUndefined();

    // 3. 首次有值后，不经 start 直接二次收口失败无 fileChanges：不能残留第一次的 fileChanges
    parentSession.emit({
      type: 'tool_execution_end',
      toolCallId: 'enso_p2',
      toolName: 'apply_patch',
      result: {
        content: [{ type: 'text', text: 'ok' }],
        details: {
          kind: 'apply_patch',
          status: 'success',
          fileChanges: [change],
          applied: ['src/a.ts'],
        },
      },
      isError: false,
    });
    expect(snapshotNow()?.toolFileChanges).toEqual({ enso_p2: [change] });
    parentSession.emit({
      type: 'tool_execution_end',
      toolCallId: 'enso_p2',
      toolName: 'apply_patch',
      result: {
        content: [{ type: 'text', text: 'preflight failed' }],
        details: {
          kind: 'apply_patch',
          status: 'failed',
          fileChanges: [],
          applied: [],
          failed: ['src/a.ts'],
          error: 'boom',
        },
      },
      isError: true,
    });
    expect(snapshotNow()?.toolFileChanges).toBeUndefined();
    expect(snapshotNow()?.toolEnded).toEqual({ enso_p2: 'error' });

    // 4. 失败轮次（auto_retry_end failure）清空运行态 toolFileChanges
    parentSession.emit({ type: 'agent_start' });
    parentSession.emit({
      type: 'tool_execution_end',
      toolCallId: 'enso_p3',
      toolName: 'apply_patch',
      result: {
        content: [{ type: 'text', text: 'ok' }],
        details: {
          kind: 'apply_patch',
          status: 'success',
          fileChanges: [change],
          applied: ['src/a.ts'],
        },
      },
      isError: false,
    });
    expect(snapshotNow()?.toolFileChanges).toEqual({ enso_p3: [change] });
    parentSession.emit({ type: 'auto_retry_end', success: false, finalError: 'upstream down' });
    expect(snapshotNow()?.toolFileChanges).toBeUndefined();
    expect(snapshotNow()?.toolEnded).toBeUndefined();

    // 5. 正常轮次结束（agent_end）清空运行态 toolFileChanges
    parentSession.emit({ type: 'agent_start' });
    parentSession.emit({
      type: 'tool_execution_end',
      toolCallId: 'enso_p4',
      toolName: 'apply_patch',
      result: {
        content: [{ type: 'text', text: 'ok' }],
        details: {
          kind: 'apply_patch',
          status: 'success',
          fileChanges: [change],
          applied: ['src/a.ts'],
        },
      },
      isError: false,
    });
    expect(snapshotNow()?.toolFileChanges).toEqual({ enso_p4: [change] });
    parentSession.emit({ type: 'agent_end', messages: [] });
    parentSession.emit({ type: 'agent_settled' });
    expect(snapshotNow()?.toolFileChanges).toBeUndefined();
    expect(snapshotNow()?.toolEnded).toBeUndefined();

    await supervisor.shutdown();
  });

  it('set-shell-limits 作用于 worker 级后台任务管理器：task_output 上限与前台让位都跟随设置', async () => {
    const events: AgentWorkerEvent[] = [];
    const supervisor = new SessionSupervisor({
      emit: (event) => events.push(event),
      agentDir: '/tmp/agent',
      sessionDir: mkdtempSync(path.join(tmpdir(), 'enso-shell-limits-')),
    });
    supervisor.handleCommand({
      type: 'set-shell-limits',
      limits: resolveShellLimits({ taskWaitMaxMs: 5000, yieldDefaultMs: 20_000 }),
    });
    supervisor.handleCommand({ type: 'spawn-parent', identity: parent, cwd: '/workspace', model });
    await vi.runAllTimersAsync();
    await waitFor(events, 'parent-ready');
    const options = mocks.createAgentSession.mock.calls[0]?.[0] as {
      customTools?: Array<{ name: string; description?: string }>;
    };
    const taskOutput = options.customTools?.find((tool) => tool.name === 'task_output');
    expect(taskOutput?.description).toContain('capped at 5 seconds per call');

    const parentSession = mocks.sessions[0] as ReturnType<typeof session>;
    parentSession.emit({
      type: 'tool_execution_start',
      toolCallId: 'bash-9',
      toolName: 'bash',
      args: { command: 'sleep 400' },
    });
    const start = events.find(
      (event): event is Extract<AgentWorkerEvent, { type: 'tool-output' }> =>
        event.type === 'tool-output' && event.toolCallId === 'bash-9'
    );
    expect(start).toMatchObject({ startedAt: 1_000_000, deadlineAt: 1_020_000 });
    await supervisor.shutdown();
  });

  it('assistant step 从 turn_start 起算，TTFT 含等待响应头的时间', async () => {
    const events: AgentWorkerEvent[] = [];
    const supervisor = new SessionSupervisor({
      emit: (event) => events.push(event),
      agentDir: '/tmp/agent',
      sessionDir: mkdtempSync(path.join(tmpdir(), 'enso-step-timing-')),
    });
    supervisor.handleCommand({ type: 'spawn-parent', identity: parent, cwd: '/workspace', model });
    await vi.runAllTimersAsync();
    await waitFor(events, 'parent-ready');
    const parentSession = mocks.sessions[0] as ReturnType<typeof session>;
    const text = { role: 'assistant', content: [{ type: 'text', text: 'hi' }] };

    parentSession.emit({ type: 'turn_start' });
    // pi-ai 收到响应头后才推 start，紧接着就是首个 delta
    vi.setSystemTime(1_002_000);
    parentSession.emit({ type: 'message_start', message: { role: 'assistant', content: [] } });
    vi.setSystemTime(1_002_010);
    parentSession.emit({ type: 'message_update', message: text });
    vi.setSystemTime(1_003_000);
    parentSession.emit({ type: 'message_end', message: text });

    const upsert = events
      .filter(
        (event): event is Extract<AgentWorkerEvent, { type: 'message-upsert' }> =>
          event.type === 'message-upsert' && event.message.role === 'assistant'
      )
      .at(-1);
    expect(upsert?.message.timing).toMatchObject({
      stepStartMs: 1_000_000,
      firstTokenMs: 1_002_010,
      completedMs: 1_003_000,
    });
    await supervisor.shutdown();
  });
});
