import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { ModelRuntime } from '@earendil-works/pi-coding-agent';
import type { AgentCommand, AgentWorkerEvent } from '@shared/types/agent';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  sessions: [] as Array<Record<string, unknown>>,
  createAgentSession: vi.fn(),
  loaderOptions: [] as Array<Record<string, unknown>>,
}));

vi.mock('./cursor/loadProvider', () => ({
  CURSOR_PROVIDER_ID: 'cursor',
  loadCursorProvider: vi.fn(async () => undefined),
}));

vi.mock('./mcp', () => ({
  McpManager: class {
    toolsFor = vi.fn(async () => []);
    resolve = vi.fn();
    refresh = vi.fn();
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
    return {
      getBranch: vi.fn(() => branch),
      appendCustomEntry: vi.fn((customType: string, data: unknown) => {
        branch.push({ type: 'custom', customType, data });
        return `entry-${branch.length}`;
      }),
      buildSessionContext: vi.fn(() => ({ messages: [] })),
    };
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
    resolveModel: vi.fn<ModelRuntime['resolveModel']>(),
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

const parent = { sessionId: 'parent', generation: '11111111-1111-4111-8111-111111111111' };
const child = {
  sessionId: 'parent::cw-worker',
  generation: '22222222-2222-4222-8222-222222222222',
  parent,
  instanceId: '33333333-3333-4333-8333-333333333333',
  instanceName: 'worker-1',
  typeKey: 'builtin:worker' as const,
};
const model = {
  api: 'openai-completions' as const,
  baseUrl: 'https://example.test/v1',
  apiKey: 'secret',
  modelId: 'model',
  settingsProviderId: 'settings-provider',
};

type Tool = {
  name: string;
  execute(id: string, params: unknown, signal?: AbortSignal): Promise<unknown>;
};
type FakeSession = {
  prompt: ReturnType<typeof vi.fn>;
  messages: unknown[];
  emit(event: { type: string; [key: string]: unknown }): void;
};

function session(options: Record<string, unknown>) {
  const listeners = new Set<(event: { type: string; [key: string]: unknown }) => void>();
  const value = {
    model: options.model,
    resourceLoader: options.resourceLoader,
    sessionManager: options.sessionManager,
    messages: [] as unknown[],
    agent: { state: { messages: [] } },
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
    steer: vi.fn(async () => 'queued'),
    abort: vi.fn(async () => undefined),
    waitForIdle: vi.fn(async () => undefined),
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
    isCompacting: false,
  };
  mocks.sessions.push(value);
  return value;
}

async function until(check: () => boolean, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('timed out');
    if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(20);
    else await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const releaseResult = (events: AgentWorkerEvent[], requestId: string) =>
  events.find(
    (event): event is Extract<AgentWorkerEvent, { type: 'parent-release-result' }> =>
      event.type === 'parent-release-result' && event.requestId === requestId
  );

/** 子代理一轮收口：给出结论后 agent_end / agent_settled */
function finishRound(target: FakeSession, text: string) {
  const message = { role: 'assistant', content: [{ type: 'text', text }], stopReason: 'stop' };
  target.messages.push(message);
  target.emit({ type: 'message_start', message });
  target.emit({ type: 'message_end', message });
  target.emit({ type: 'agent_end', willRetry: false });
  target.emit({ type: 'agent_settled' });
}

// 回归：秘书技能/工具/档案变更后的仅空闲释放会销毁整棵会话树，父会话空闲时子代理可能还在跑
describe('release-parent ifIdle 不打断还在跑的子代理', () => {
  beforeEach(() => {
    mocks.sessions.length = 0;
    mocks.loaderOptions.length = 0;
    mocks.createAgentSession.mockReset();
    mocks.createAgentSession.mockImplementation(async (options: Record<string, unknown>) => ({
      session: session(options),
    }));
  });

  async function setup() {
    const cwd = realpathSync(mkdtempSync(path.join(tmpdir(), 'enso-idle-release-')));
    const events: AgentWorkerEvent[] = [];
    const supervisor = new SessionSupervisor({
      emit: (event) => events.push(event),
      agentDir: path.join(cwd, 'agent'),
      sessionDir: path.join(cwd, 'sessions'),
    });
    supervisor.handleCommand({
      type: 'spawn-parent',
      identity: parent,
      cwd,
      model,
      approvalMode: 'full',
    });
    await until(() => events.some((event) => event.type === 'parent-ready'));
    const command: AgentCommand = {
      type: 'spawn-child',
      identity: child,
      cwd,
      config: {
        typeKey: child.typeKey,
        displayName: 'Worker',
        description: 'worker',
        spawnSpecId: 'spawn-worker',
        systemPrompt: 'worker role',
        model,
        tools: 'all',
        skillPaths: [],
        skillBindingIds: [],
        mcpServers: [],
        mcpBindingIds: [],
        systemPromptHash: 'worker-hash',
      },
    };
    supervisor.handleCommand(command);
    await until(() => events.some((event) => event.type === 'child-ready'));
    const [parentSession, childSession] = mocks.sessions as unknown as Array<
      FakeSession & { abort: ReturnType<typeof vi.fn>; dispose: ReturnType<typeof vi.fn> }
    >;
    const childOptions = mocks.createAgentSession.mock.calls[1]?.[0] as { customTools: Tool[] };
    return {
      events,
      supervisor,
      parentSession,
      childSession,
      childBash: childOptions.customTools.find((tool) => tool.name === 'bash') as Tool,
    };
  }

  const release = (ctx: Awaited<ReturnType<typeof setup>>, requestId: string) => {
    ctx.supervisor.handleCommand({
      type: 'release-parent',
      identity: parent,
      ifIdle: true,
      requestId,
    });
    return until(() => releaseResult(ctx.events, requestId) !== undefined);
  };

  it('子代理一轮还没收口：回 released=false，不 abort / 不销毁子会话与父会话；收口后才释放', async () => {
    const ctx = await setup();
    try {
      ctx.supervisor.handleCommand({
        type: 'prompt-child',
        identity: child,
        requestId: 'run-1',
        task: { text: 'do the work', images: [], fileMentions: [] },
      });
      await until(() => ctx.childSession.prompt.mock.calls.length > 0);
      ctx.childSession.emit({ type: 'agent_start' });

      await release(ctx, 'rel-busy');
      expect(releaseResult(ctx.events, 'rel-busy')).toMatchObject({ released: false });
      expect(ctx.childSession.abort).not.toHaveBeenCalled();
      expect(ctx.childSession.dispose).not.toHaveBeenCalled();
      expect(ctx.parentSession.abort).not.toHaveBeenCalled();
      expect(ctx.events.some((event) => event.type === 'parent-ended')).toBe(false);

      finishRound(ctx.childSession, '做完了');
      await until(() =>
        ctx.events.some(
          (event) => event.type === 'turn-completed' && event.identity.sessionId === child.sessionId
        )
      );
      await release(ctx, 'rel-idle');
      expect(releaseResult(ctx.events, 'rel-idle')).toMatchObject({ released: true });
      expect(ctx.events.some((event) => event.type === 'parent-ended')).toBe(true);
    } finally {
      await ctx.supervisor.shutdown();
    }
  });

  it('子代理 Run 持有中（回合结束但在等自己的后台任务）：回 released=false，不收掉子会话', async () => {
    const ctx = await setup();
    try {
      ctx.supervisor.handleCommand({
        type: 'prompt-child',
        identity: child,
        requestId: 'run-1',
        requestBudget: true,
        task: { text: 'start the server', images: [], fileMentions: [] },
      });
      ctx.childSession.emit({ type: 'agent_start' });
      await ctx.childBash.execute('call-1', { command: 'sleep 30', background: true });
      finishRound(ctx.childSession, '服务已起，等它跑完');
      await until(() =>
        ctx.events.some(
          (event) =>
            event.type === 'turn-completed' &&
            event.identity.sessionId === child.sessionId &&
            event.awaitingTasks === true
        )
      );

      await release(ctx, 'rel-held');
      expect(releaseResult(ctx.events, 'rel-held')).toMatchObject({ released: false });
      expect(ctx.childSession.abort).not.toHaveBeenCalled();
      expect(ctx.events.some((event) => event.type === 'parent-ended')).toBe(false);
    } finally {
      await ctx.supervisor.shutdown();
    }
  });

  it('父会话释放后子代理已结束的后台任务仍可经 task_output 读取，任务条不被清空', async () => {
    const ctx = await setup();
    try {
      ctx.supervisor.handleCommand({
        type: 'prompt-child',
        identity: child,
        requestId: 'run-1',
        task: { text: 'run it', images: [], fileMentions: [] },
      });
      ctx.childSession.emit({ type: 'agent_start' });
      await ctx.childBash.execute('call-1', { command: 'echo finished-output', background: true });
      const ended = () =>
        ctx.events.find(
          (event): event is Extract<AgentWorkerEvent, { type: 'task-ended' }> =>
            event.type === 'task-ended'
        );
      await until(() => ended() !== undefined);
      const taskId = ended()!.taskId;
      finishRound(ctx.childSession, '做完了');
      await until(() =>
        ctx.events.some(
          (event) => event.type === 'turn-completed' && event.identity.sessionId === child.sessionId
        )
      );

      await release(ctx, 'rel-done');
      expect(releaseResult(ctx.events, 'rel-done')).toMatchObject({ released: true });

      const bgTasks = (
        ctx.supervisor as unknown as {
          bgTasks: {
            read(taskId: string): Promise<{ status: string; output: string } | null>;
            snapshot(sessionId: string): Array<{ taskId: string }>;
          };
        }
      ).bgTasks;
      expect(await bgTasks.read(taskId)).toMatchObject({
        status: 'done',
        output: expect.stringContaining('finished-output'),
      });
      expect(bgTasks.snapshot(child.sessionId).map((task) => task.taskId)).toContain(taskId);
      const wiped = ctx.events.some(
        (event) =>
          event.type === 'unopened-background-tasks' &&
          event.sessionId === child.sessionId &&
          !event.tasks.some((task) => task.taskId === taskId)
      );
      expect(wiped).toBe(false);
    } finally {
      await ctx.supervisor.shutdown();
    }
  });

  it('最后一个会话释放后上报 worker-idle=true，新命令到达时上报 worker-idle=false', async () => {
    const ctx = await setup();
    try {
      const idleSignals = () =>
        (ctx.events as Array<{ type: string; idle?: boolean }>).filter(
          (event) => event.type === 'worker-idle'
        );
      expect(idleSignals()).toEqual([]);

      await release(ctx, 'rel-last');
      expect(releaseResult(ctx.events, 'rel-last')).toMatchObject({ released: true });
      expect(idleSignals()).toEqual([{ type: 'worker-idle', idle: true }]);

      ctx.supervisor.handleCommand({
        type: 'spawn-parent',
        identity: { sessionId: 'parent-2', generation: '33333333-3333-4333-8333-333333333333' },
        cwd: tmpdir(),
        model: {
          api: 'openai-completions',
          baseUrl: 'https://example.test/v1',
          apiKey: 'fixture',
          modelId: 'm',
          settingsProviderId: 'p',
        },
      });
      expect(idleSignals()).toEqual([
        { type: 'worker-idle', idle: true },
        { type: 'worker-idle', idle: false },
      ]);
    } finally {
      await ctx.supervisor.shutdown();
    }
  });
});
