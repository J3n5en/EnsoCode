import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { ModelRuntime, ToolDefinition } from '@earendil-works/pi-coding-agent';
import { AGY_HOST_MCP_BUDGET_BYTES, agyHostTools, hostMcpToolBytes } from '@shared/agy/hostTools';
import { childProfileShell, childProfileToolIds } from '@shared/childProfileTools';
import { toolSchemaForModel } from '@shared/providers/antigravity';
import { DEFAULT_PERSONA_PROMPT } from '@shared/systemPrompt';
import { geminiSchemaIssues, portableSchemaIssues } from '@shared/tools/portableSchema';
import {
  type AgentCommand,
  type AgentWorkerEvent,
  parseAgentCommand,
  parseSessionSnapshot,
} from '@shared/types/agent';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  sessions: [] as Array<Record<string, unknown>>,
  managers: [] as Array<Record<string, unknown>>,
  mcpToolsFor: vi.fn(),
  mcpResolve: vi.fn(),
  mcpRefresh: vi.fn(),
  mcpOptions: undefined as
    | { hasActiveSessionReferences?: (server: { id?: string; name: string }) => boolean }
    | undefined,
  createAgentSession: vi.fn(),
  loaderOptions: [] as Array<Record<string, unknown>>,
  /** 真实 pi 在 resourceLoader.reload() 里调用 inline 扩展工厂；需要这个时序的用例在这里挂钩 */
  reloadHook: undefined as ((options: Record<string, unknown>) => void) | undefined,
  closeAgySession: vi.fn(async (_sessionId: string) => undefined),
}));

vi.mock('./agy/registry', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  closeAgySession: mocks.closeAgySession,
}));

vi.mock('./cursor/loadProvider', () => ({
  CURSOR_PROVIDER_ID: 'cursor',
  loadCursorProvider: vi.fn(async () => undefined),
}));

vi.mock('./mcp', () => ({
  McpManager: class {
    constructor(options: typeof mocks.mcpOptions) {
      mocks.mcpOptions = options;
    }
    toolsFor = mocks.mcpToolsFor;
    resolve = mocks.mcpResolve;
    refresh = mocks.mcpRefresh;
    closeAll = vi.fn(async () => undefined);
  },
}));

vi.mock('@earendil-works/pi-coding-agent', async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>();
  class Loader {
    private readonly options: Record<string, unknown>;
    constructor(options: Record<string, unknown>) {
      this.options = options;
      mocks.loaderOptions.push(options);
    }
    async reload() {
      mocks.reloadHook?.(this.options);
    }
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

import type { ApprovalGate } from './approval';
import type { BackgroundTaskManager } from './backgroundTasks';
import {
  EXTENSION_UI_ABORT_GRACE_MS,
  projectedMessageEqual,
  SessionSupervisor,
} from './supervisor';

const parent = {
  sessionId: 'parent',
  generation: '11111111-1111-4111-8111-111111111111',
};
const child = {
  sessionId: 'parent::cw-instance',
  generation: '22222222-2222-4222-8222-222222222222',
  parent,
  instanceId: '33333333-3333-4333-8333-333333333333',
  instanceName: 'scout-33333333',
  typeKey: 'builtin:scout' as const,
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
  const labels: string[] = [];
  const value = {
    model: options.model,
    thinkingLevel: options.thinkingLevel as string | undefined,
    resourceLoader: options.resourceLoader,
    sessionManager: options.sessionManager,
    messages: [],
    sessionFile: `/tmp/session-${mocks.sessions.length}.jsonl`,
    subscribe: vi.fn((listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    }),
    emit(event: { type: string; [key: string]: unknown }) {
      if (event.type === 'message_start' && (event.message as { role?: string })?.role === 'user') {
        value.agent.steeringQueue.messages.shift();
        labels.shift();
      }
      for (const listener of listeners) listener(event);
    },
    prompt: vi.fn(
      async (
        _text?: string,
        _options?: { preflightResult?: (disposition: 'handled' | 'queued' | 'started') => void }
      ) => undefined
    ),
    agent: { steeringQueue: { messages: [] as unknown[] } },
    getSteeringMessages: () => labels,
    getFollowUpMessages: () => [],
    _emitQueueUpdate: vi.fn(),
    _queueSteer: async (text: string) => {
      labels.push(text);
      value.agent.steeringQueue.messages.push({ role: 'user', content: text });
    },
    steer: vi.fn(async function (
      this: { _queueSteer(text: string): Promise<void> },
      text: string
    ): Promise<'queued' | 'handled'> {
      await this._queueSteer(text);
      return 'queued';
    }),
    abort: vi.fn(async () => undefined),
    waitForIdle: vi.fn(async () => undefined),
    dispose: vi.fn(),
    setThinkingLevel: vi.fn((level: string) => {
      value.thinkingLevel = level;
    }),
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

/** spawn 链路里的 mock 异步跳数会变（provider 刷新等），settle() 一次不一定够，轮询等它落地。 */
async function settleUntil(check: () => boolean, tries = 20): Promise<void> {
  for (let i = 0; i < tries && !check(); i++) {
    await settle();
  }
}

function applyCustomPersona(options: Record<string, unknown> | undefined, systemPrompt: string) {
  const extension = (
    options?.extensionFactories as
      | Array<{
          name?: string;
          factory(pi: {
            on(
              event: 'before_agent_start',
              handler: (event: { systemPrompt: string }) => { systemPrompt: string }
            ): void;
          }): void;
        }>
      | undefined
  )?.find((factory) => factory.name === 'custom-persona');
  if (!extension) return systemPrompt;
  let transform = (prompt: string) => prompt;
  extension.factory({
    on: (_event, handler) => {
      transform = (prompt) => handler({ systemPrompt: prompt }).systemPrompt;
    },
  });
  return transform(systemPrompt);
}

describe('SessionSupervisor deterministic child lifecycle', () => {
  beforeEach(() => {
    vi.useRealTimers();
    mocks.sessions.length = 0;
    mocks.managers.length = 0;
    mocks.loaderOptions.length = 0;
    mocks.reloadHook = undefined;
    mocks.createAgentSession.mockReset();
    rmSync(path.join(tmpdir(), 'enso-dispatch-sessions'), { recursive: true, force: true });
    mocks.mcpToolsFor.mockReset().mockResolvedValue([]);
    mocks.createAgentSession.mockImplementation(async (options: Record<string, unknown>) => ({
      session: session(options),
    }));
  });

  it('审查49：evicted 释放期间 abort 旁路先发 idle，排队 prompt 随后仍回拒绝', async () => {
    const events: AgentWorkerEvent[] = [];
    const sessionDir = mkdtempSync(path.join(tmpdir(), 'enso-review49-order-'));
    const supervisor = new SessionSupervisor({
      emit: (event) => events.push(event),
      agentDir: sessionDir,
      sessionDir,
    });
    const release = Promise.withResolvers<void>();
    try {
      supervisor.handleCommand({
        type: 'spawn-parent',
        identity: parent,
        cwd: '/workspace',
        model,
      });
      await waitFor(events, 'parent-ready');
      const current = mocks.sessions[0] as unknown as ReturnType<typeof session>;
      current.abort.mockImplementationOnce(async () => {
        await release.promise;
        return undefined;
      });
      const internals = supervisor as unknown as {
        sessions: Map<string, { lastActivityAt: number }>;
        evictIdleSessions(): void;
      };
      internals.sessions.get(parent.sessionId)!.lastActivityAt = Date.now() - 31 * 60_000;
      internals.evictIdleSessions();
      await vi.waitFor(() => expect(current.abort).toHaveBeenCalledTimes(1));
      events.length = 0;
      supervisor.handleCommand({
        type: 'prompt',
        deliveryId: 'd-270',
        identity: parent,
        text: 'in-flight',
      });
      supervisor.handleCommand({ type: 'abort', identity: parent });
      expect(events).toContainEqual(expect.objectContaining({ type: 'status', status: 'idle' }));
      release.resolve();
      await waitFor(events, 'parent-rejected');
      expect(
        events.filter((event) => ['status', 'parent-ended', 'parent-rejected'].includes(event.type))
      ).toEqual([
        expect.objectContaining({ type: 'status', status: 'idle' }),
        expect.objectContaining({ type: 'parent-ended', reason: 'evicted' }),
        expect.objectContaining({ type: 'parent-rejected', identity: parent }),
      ]);
    } finally {
      release.resolve();
      await supervisor.shutdown();
      rmSync(sessionDir, { recursive: true, force: true });
    }
  });

  it('pi 扩展 ctx.ui：abort 收尾期间与 session_shutdown 里不弹卡，abort 收完恢复', async () => {
    const events: AgentWorkerEvent[] = [];
    const sessionDir = mkdtempSync(path.join(tmpdir(), 'enso-extension-ui-'));
    type Ui = { confirm(title: string, message: string): Promise<boolean> };
    let ui: Ui = { confirm: async () => false };
    let shutdownAnswer: boolean | undefined;
    mocks.createAgentSession.mockImplementation(async (options: Record<string, unknown>) => ({
      session: Object.assign(session(options), {
        extensionRunner: {
          getUIContext: () => ui,
          setUIContext: (next: Ui) => {
            ui = next;
          },
          hasHandlers: (event: string) => event === 'session_shutdown',
          emit: async () => {
            shutdownAnswer = await ui.confirm('Save before quit?', '');
          },
        },
      }),
    }));
    const supervisor = new SessionSupervisor({
      emit: (event) => events.push(event),
      agentDir: sessionDir,
      sessionDir,
    });
    const release = Promise.withResolvers<void>();
    const asked = () => events.filter((event) => event.type === 'ask-request');
    try {
      supervisor.handleCommand({
        type: 'spawn-parent',
        identity: parent,
        cwd: '/workspace',
        model,
      });
      await waitFor(events, 'parent-ready');
      const current = mocks.sessions[0] as unknown as ReturnType<typeof session>;
      current.abort.mockImplementationOnce(async () => {
        await release.promise;
        return undefined;
      });
      supervisor.handleCommand({ type: 'abort', identity: parent });
      expect(await ui.confirm('Proceed?', '')).toBe(false);
      expect(asked()).toEqual([]);

      release.resolve();
      await settle();
      const answer = ui.confirm('Proceed?', '');
      await settleUntil(() => asked().length === 1);
      const [request] = asked() as Extract<AgentWorkerEvent, { type: 'ask-request' }>[];
      expect(request.ask).toMatchObject({ options: ['Yes', 'No'], extension: { kind: 'confirm' } });
      supervisor.handleCommand({
        type: 'ask-respond',
        identity: parent,
        requestId: request.ask.requestId,
        answer: 'Yes',
      });
      expect(await answer).toBe(true);

      supervisor.handleCommand({ type: 'release-parent', identity: parent });
      await waitFor(events, 'parent-ended');
      expect(shutdownAnswer).toBe(false);
      expect(asked()).toHaveLength(1);
    } finally {
      release.resolve();
      await supervisor.shutdown();
      rmSync(sessionDir, { recursive: true, force: true });
    }
  });

  it('pi 扩展 ctx.ui：abort() 一直不结束时，限时后照样能弹卡', async () => {
    const events: AgentWorkerEvent[] = [];
    const sessionDir = mkdtempSync(path.join(tmpdir(), 'enso-extension-ui-hang-'));
    type Ui = { confirm(title: string, message: string): Promise<boolean> };
    let ui: Ui = { confirm: async () => false };
    mocks.createAgentSession.mockImplementation(async (options: Record<string, unknown>) => ({
      session: Object.assign(session(options), {
        extensionRunner: {
          getUIContext: () => ui,
          setUIContext: (next: Ui) => {
            ui = next;
          },
          hasHandlers: () => false,
          emit: async () => undefined,
        },
      }),
    }));
    const supervisor = new SessionSupervisor({
      emit: (event) => events.push(event),
      agentDir: sessionDir,
      sessionDir,
    });
    const asked = () => events.filter((event) => event.type === 'ask-request');
    let clock: { mockRestore(): void } | undefined;
    try {
      supervisor.handleCommand({
        type: 'spawn-parent',
        identity: parent,
        cwd: '/workspace',
        model,
      });
      await waitFor(events, 'parent-ready');
      const current = mocks.sessions[0] as unknown as ReturnType<typeof session>;
      current.abort.mockImplementationOnce(() => new Promise<undefined>(() => {}));
      supervisor.handleCommand({ type: 'abort', identity: parent });
      expect(await ui.confirm('Proceed?', '')).toBe(false);
      expect(asked()).toEqual([]);
      const abortedAt = Date.now();
      clock = vi.spyOn(Date, 'now').mockReturnValue(abortedAt + EXTENSION_UI_ABORT_GRACE_MS);
      const answer = ui.confirm('Proceed?', '');
      await settleUntil(() => asked().length === 1);
      const [request] = asked() as Extract<AgentWorkerEvent, { type: 'ask-request' }>[];
      supervisor.handleCommand({
        type: 'ask-respond',
        identity: parent,
        requestId: request.ask.requestId,
        answer: 'Yes',
      });
      expect(await answer).toBe(true);
    } finally {
      clock?.mockRestore();
      await supervisor.shutdown();
      rmSync(sessionDir, { recursive: true, force: true });
    }
  });

  it('审查48：spawn 与 prompt 已连续下发时，spawn 失败会回传两次同代 parent-rejected', async () => {
    const events: AgentWorkerEvent[] = [];
    const sessionDir = mkdtempSync(path.join(tmpdir(), 'enso-review48-rejected-'));
    const supervisor = new SessionSupervisor({
      emit: (event) => events.push(event),
      agentDir: sessionDir,
      sessionDir,
    });
    mocks.createAgentSession.mockRejectedValueOnce(new Error('spawn preparation failed'));
    try {
      supervisor.handleCommand({
        type: 'spawn-parent',
        identity: parent,
        cwd: '/workspace',
        model,
      });
      supervisor.handleCommand({
        type: 'prompt',
        deliveryId: 'd-305',
        identity: parent,
        text: 'first',
      });
      await vi.waitFor(() =>
        expect(events.filter((event) => event.type === 'parent-rejected')).toHaveLength(2)
      );
      expect(
        events.filter((event) => event.type === 'parent-rejected').map((event) => event.identity)
      ).toEqual([parent, parent]);
    } finally {
      await supervisor.shutdown();
      rmSync(sessionDir, { recursive: true, force: true });
    }
  });

  describe('阶段13：结束事件回显实例号', () => {
    const first = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const second = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const ends = (events: AgentWorkerEvent[]) =>
      events
        .filter((event) => event.type === 'parent-rejected' || event.type === 'parent-ended')
        .map((event) => ({
          type: event.type,
          instanceId: (event as { instanceId?: string }).instanceId,
        }));
    let sessionDir: string;
    let events: AgentWorkerEvent[];
    let supervisor: SessionSupervisor;
    beforeEach(() => {
      events = [];
      sessionDir = mkdtempSync(path.join(tmpdir(), 'enso-stage13-'));
      supervisor = new SessionSupervisor({
        emit: (event) => events.push(event),
        agentDir: sessionDir,
        sessionDir,
      });
    });
    const cleanup = async () => {
      await supervisor.shutdown();
      rmSync(sessionDir, { recursive: true, force: true });
    };

    it('spawn 失败加旧 prompt 双拒绝：两条都回显各自命令带的实例号', async () => {
      mocks.createAgentSession.mockRejectedValueOnce(new Error('spawn preparation failed'));
      try {
        supervisor.handleCommand({
          type: 'spawn-parent',
          identity: parent,
          cwd: '/workspace',
          model,
          instanceId: first,
        });
        supervisor.handleCommand({
          type: 'prompt',
          deliveryId: 'd-355',
          identity: parent,
          text: 'first',
          instanceId: first,
        });
        await vi.waitFor(() => expect(ends(events)).toHaveLength(2));
        expect(ends(events)).toEqual([
          { type: 'parent-rejected', instanceId: first },
          { type: 'parent-rejected', instanceId: first },
        ]);
      } finally {
        await cleanup();
      }
    });

    it('新实例自己的 spawn 失败回显新号；旧实例的 parent-ended 回显旧号', async () => {
      try {
        supervisor.handleCommand({
          type: 'spawn-parent',
          identity: parent,
          cwd: '/workspace',
          model,
          instanceId: first,
        });
        await waitFor(events, 'parent-ready');
        supervisor.handleCommand({ type: 'release-parent', identity: parent });
        await waitFor(events, 'parent-ended');
        mocks.createAgentSession.mockRejectedValueOnce(new Error('spawn failed again'));
        supervisor.handleCommand({
          type: 'spawn-parent',
          identity: parent,
          cwd: '/workspace',
          model,
          instanceId: second,
        });
        await waitFor(events, 'parent-rejected');
        expect(ends(events)).toEqual([
          { type: 'parent-ended', instanceId: first },
          { type: 'parent-rejected', instanceId: second },
        ]);
      } finally {
        await cleanup();
      }
    });

    it('evicted 期间 abort 旁路先发 idle：parent-ended 与排队 prompt 的拒绝都回显旧号', async () => {
      const release = Promise.withResolvers<void>();
      try {
        supervisor.handleCommand({
          type: 'spawn-parent',
          identity: parent,
          cwd: '/workspace',
          model,
          instanceId: first,
        });
        await waitFor(events, 'parent-ready');
        const current = mocks.sessions[0] as unknown as ReturnType<typeof session>;
        current.abort.mockImplementationOnce(async () => {
          await release.promise;
          return undefined;
        });
        const internals = supervisor as unknown as {
          sessions: Map<string, { lastActivityAt: number }>;
          evictIdleSessions(): void;
        };
        internals.sessions.get(parent.sessionId)!.lastActivityAt = Date.now() - 31 * 60_000;
        internals.evictIdleSessions();
        await vi.waitFor(() => expect(current.abort).toHaveBeenCalledTimes(1));
        supervisor.handleCommand({
          type: 'prompt',
          deliveryId: 'd-424',
          identity: parent,
          text: 'in-flight',
          instanceId: first,
        });
        supervisor.handleCommand({ type: 'abort', identity: parent });
        release.resolve();
        await waitFor(events, 'parent-rejected');
        expect(ends(events)).toEqual([
          { type: 'parent-ended', instanceId: first },
          { type: 'parent-rejected', instanceId: first },
        ]);
      } finally {
        release.resolve();
        await cleanup();
      }
    });

    it('steer / retry 到不在的会话回显各自的号；不带号的桌面命令回的拒绝也不带号', async () => {
      try {
        supervisor.handleCommand({
          type: 'steer',
          identity: parent,
          text: 'late',
          instanceId: first,
        });
        supervisor.handleCommand({ type: 'retry', identity: parent, instanceId: second });
        supervisor.handleCommand({
          type: 'prompt',
          deliveryId: 'd-452',
          identity: parent,
          text: 'desktop',
        });
        await vi.waitFor(() => expect(ends(events)).toHaveLength(3));
        expect(ends(events)).toEqual([
          { type: 'parent-rejected', instanceId: first },
          { type: 'parent-rejected', instanceId: second },
          { type: 'parent-rejected', instanceId: undefined },
        ]);
        expect(events.at(-1)).not.toHaveProperty('instanceId');
      } finally {
        await cleanup();
      }
    });

    it('workspace 锁期间 defer 的 prompt 解锁后重入，拒绝仍回显原命令的号', async () => {
      try {
        supervisor.handleCommand({
          type: 'lock-workspace',
          requestId: 'lock-1',
          conversationIds: [parent.sessionId],
        });
        expect(events).toContainEqual(
          expect.objectContaining({ type: 'workspace-lock-result', ok: true })
        );
        supervisor.handleCommand({
          type: 'prompt',
          deliveryId: 'd-475',
          identity: parent,
          text: 'deferred',
          instanceId: first,
        });
        await settle();
        expect(ends(events)).toEqual([]);
        supervisor.handleCommand({
          type: 'unlock-workspace',
          requestId: 'lock-1',
          conversationIds: [parent.sessionId],
        });
        await waitFor(events, 'parent-rejected');
        expect(ends(events)).toEqual([{ type: 'parent-rejected', instanceId: first }]);
      } finally {
        await cleanup();
      }
    });

    it('同代会话仍在时重复 spawn 改绑新号：之后的 parent-ended 回显新号', async () => {
      try {
        for (const instanceId of [first, second]) {
          supervisor.handleCommand({
            type: 'spawn-parent',
            identity: parent,
            cwd: '/workspace',
            model,
            instanceId,
          });
          await settleUntil(
            () => events.filter((event) => event.type === 'parent-ready').length > 0
          );
        }
        await vi.waitFor(() =>
          expect(events.filter((event) => event.type === 'parent-ready')).toHaveLength(2)
        );
        supervisor.handleCommand({ type: 'release-parent', identity: parent });
        await waitFor(events, 'parent-ended');
        expect(ends(events)).toEqual([{ type: 'parent-ended', instanceId: second }]);
      } finally {
        await cleanup();
      }
    });
  });

  it.each([
    ['replace', ['edit', 'write'], ['apply_patch']],
    ['apply_patch', ['apply_patch'], ['edit', 'write']],
  ] as const)(
    '%s 模式只装配互斥写工具，且所有普通 ResourceLoader 注册 patch 结果 hook',
    async (editMode, included, excluded) => {
      const events: AgentWorkerEvent[] = [];
      const supervisor = new SessionSupervisor({
        emit: (event) => events.push(event),
        agentDir: '/tmp/agent',
        sessionDir: mkdtempSync(path.join(tmpdir(), 'enso-dispatch-mode-')),
      });
      supervisor.handleCommand({
        type: 'spawn-parent',
        identity: parent,
        cwd: '/workspace',
        model,
        editMode,
      });
      await waitFor(events, 'parent-ready');
      const options = mocks.createAgentSession.mock.calls.at(-1)?.[0] as {
        customTools: Array<{
          name: string;
          parameters?: { properties?: Record<string, unknown> };
          description?: string;
          promptGuidelines?: string[];
        }>;
      };
      const names = options.customTools.map((tool) => tool.name);
      for (const name of included) {
        expect(names).toContain(name);
        expect(
          options.customTools.find((tool) => tool.name === name)?.description?.length
        ).toBeGreaterThan(0);
      }
      for (const name of excluded) expect(names).not.toContain(name);
      if (editMode === 'apply_patch') {
        const patch = options.customTools.find((tool) => tool.name === 'apply_patch');
        expect(Object.keys(patch?.parameters?.properties ?? {})).toEqual(['input']);
        expect(patch?.description).toContain('*** Begin Patch');
        expect(patch?.description).not.toMatch(/\b(?:edit|write) tool\b/i);
      }
      const loader = mocks.loaderOptions.at(-1);
      expect(String(loader?.systemPrompt ?? '')).not.toMatch(/\b(?:edit|write)\b/i);
      const factories = (loader?.extensionFactories ?? []) as Array<{ name?: string }>;
      expect(factories.some((factory) => factory.name === 'apply-patch-result')).toBe(true);
      await supervisor.shutdown();
    }
  );

  it('各会话形态注册的工具参数 schema 都可移植，经 Gemini 清洗后仍合法', async () => {
    const variants: Array<Partial<Extract<AgentCommand, { type: 'spawn-parent' }>>> = [
      { editMode: 'replace', exploreFoldEnabled: true, compactStrategy: 'continuous-memory' },
      {
        editMode: 'apply_patch',
        botMode: true,
        botGroupTasks: true,
        botRoutines: true,
        botDelegationTask: true,
      },
      { secretaryMode: true },
    ];
    for (const extra of variants) {
      const events: AgentWorkerEvent[] = [];
      const supervisor = new SessionSupervisor({
        emit: (event) => events.push(event),
        agentDir: '/tmp/agent',
        sessionDir: mkdtempSync(path.join(tmpdir(), 'enso-dispatch-schema-')),
      });
      supervisor.handleCommand({
        type: 'spawn-parent',
        identity: parent,
        cwd: '/workspace',
        model,
        ...extra,
      });
      await waitFor(events, 'parent-ready');
      if (extra.editMode === 'replace') {
        supervisor.handleCommand({
          type: 'spawn-child',
          identity: { ...child, typeKey: 'builtin:worker' },
          cwd: '/workspace',
          config: {
            typeKey: 'builtin:worker',
            displayName: 'worker',
            description: 'Worker',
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
        });
        await waitFor(events, 'child-ready');
      }
      await supervisor.shutdown();
    }
    const tools: ToolDefinition[] = [];
    const pi = {
      registerTool: (tool: ToolDefinition) => tools.push(tool),
      on: () => undefined,
      getActiveTools: () => [],
      getAllTools: () => tools,
      appendEntry: () => undefined,
      sendMessage: () => undefined,
      getSettings: () => ({}),
    };
    for (const options of mocks.loaderOptions) {
      const factories = (options.extensionFactories ?? []) as Array<{
        factory?: (api: typeof pi) => void;
      }>;
      for (const extension of factories) extension.factory?.(pi);
    }
    for (const [options] of mocks.createAgentSession.mock.calls) {
      tools.push(...((options as { customTools?: ToolDefinition[] }).customTools ?? []));
    }
    expect(tools.map((tool) => tool.name)).toEqual(
      expect.arrayContaining([
        'subagent',
        'codemode',
        'recall',
        'edit',
        'apply_patch',
        'delegate',
        'session_send',
      ])
    );
    expect(
      tools.flatMap((tool) => [
        ...portableSchemaIssues(tool.parameters, tool.name),
        ...geminiSchemaIssues(toolSchemaForModel('gemini', tool.parameters), tool.name),
      ])
    ).toEqual([]);
  });

  it('agy 直挂的核心工具按真实定义量出来远在预算内，插件工具全走懒加载', async () => {
    const events: AgentWorkerEvent[] = [];
    const supervisor = new SessionSupervisor({
      emit: (event) => events.push(event),
      agentDir: '/tmp/agent',
      sessionDir: mkdtempSync(path.join(tmpdir(), 'enso-dispatch-agy-')),
    });
    // 接近真实主会话：几个子代理模型和类型、记忆与桌面都开着、挂着插件工具
    supervisor.handleCommand({
      type: 'spawn-parent',
      identity: parent,
      cwd: '/workspace',
      model,
      exploreFoldEnabled: true,
      memoryLanguage: 'zh',
      pluginTools: ['tg_send_message', 'github_list', 'swarm_post', 'cron_create'].map((name) => ({
        name,
        description: `${name} plugin tool.`,
        parameters: { type: 'object', properties: { text: { type: 'string' } } },
        pluginId: 'enso.test',
      })),
      agentTypes: [
        {
          name: 'worker',
          description: 'Implements a scoped change.',
          systemPrompt: 'x',
          tools: 'all',
        },
        {
          name: 'scout',
          description: 'Read-only exploration.',
          systemPrompt: 'x',
          tools: 'readonly',
        },
        { name: 'reviewer', description: 'Reviews a diff.', systemPrompt: 'x', tools: 'readonly' },
      ],
      subagentModels: [
        { name: 'agy-cli/default', config: model, description: 'agy default' },
        { name: 'xAI (Grok/X subscription) (grok@j3.do)/grok-4.7', config: model },
        { name: 'Anthropic/claude-opus-4-6', config: model, description: 'Opus' },
        { name: 'OpenAI/gpt-5.5', config: model, description: 'GPT' },
      ],
    });
    await waitFor(events, 'parent-ready');
    await supervisor.shutdown();
    const tools: ToolDefinition[] = [];
    const pi = {
      registerTool: (tool: ToolDefinition) => tools.push(tool),
      on: () => undefined,
      getActiveTools: () => [],
      getAllTools: () => tools,
      appendEntry: () => undefined,
      sendMessage: () => undefined,
      getSettings: () => ({}),
    };
    for (const options of mocks.loaderOptions) {
      const factories = (options.extensionFactories ?? []) as Array<{
        factory?: (api: typeof pi) => void;
      }>;
      for (const extension of factories) extension.factory?.(pi);
    }
    for (const [options] of mocks.createAgentSession.mock.calls) {
      tools.push(...((options as { customTools?: ToolDefinition[] }).customTools ?? []));
    }
    const { eager, lazy } = agyHostTools(tools);
    const core = [
      'subagent',
      'workflow',
      'ask_user',
      'todo',
      'goal_complete',
      'goal_blocked',
      'goal_wait',
      'remind_me',
      'reminder_list',
      'reminder_cancel',
      'memory_read',
      'memory_search',
      'memory_write',
      'session_search',
      'transcript_list',
      'transcript_read',
      'image_view',
      'computer',
    ];
    expect(eager.map((tool) => tool.name).sort()).toEqual(
      [...core, 'enso_tool_search', 'enso_tool_call'].sort()
    );
    expect(lazy.map((tool) => tool.name)).toEqual(
      expect.arrayContaining(['tg_send_message', 'github_list', 'swarm_post', 'cron_create'])
    );
    expect(lazy.map((tool) => tool.name)).not.toContain('recall');
    const bytes = eager.reduce((sum, tool) => sum + hostMcpToolBytes(tool), 0);
    // 实测 agy 能启用约 37 KB；核心加两个元工具要明显低于 30 KB 的安全网
    expect(bytes).toBeLessThan(AGY_HOST_MCP_BUDGET_BYTES * 0.95);
  });

  it('内置工具热开关：禁用的只注册不激活，set-builtin-tools 增删激活集并联动 plan', async () => {
    const events: AgentWorkerEvent[] = [];
    const supervisor = new SessionSupervisor({
      emit: (event) => events.push(event),
      agentDir: '/tmp/agent',
      sessionDir: mkdtempSync(path.join(tmpdir(), 'enso-dispatch-hot-')),
    });
    supervisor.handleCommand({
      type: 'spawn-parent',
      identity: parent,
      cwd: '/workspace',
      model,
      disabledTools: ['memory', 'plan'],
    });
    // spawn 未注册完就到达的推送：注册后补用，以它为准
    supervisor.handleCommand({
      type: 'set-builtin-tools',
      identity: parent,
      disabledTools: ['memory', 'plan', 'web'],
    });
    await waitFor(events, 'parent-ready');
    const live = mocks.sessions.at(-1) as unknown as { getActiveToolNames(): string[] };
    const spawnOptions = mocks.createAgentSession.mock.calls.at(-1)?.[0] as {
      customTools: Array<{ name: string }>;
    };
    const registered = spawnOptions.customTools.map((tool) => tool.name);
    expect(registered).toEqual(
      expect.arrayContaining(['memory_search', 'submit_plan', 'web_search', 'todo'])
    );
    let active = live.getActiveToolNames();
    expect(active).toContain('todo');
    expect(active).not.toContain('memory_search');
    expect(active).not.toContain('submit_plan');
    expect(active).not.toContain('web_search');
    expect(events.some((event) => event.type === 'plan-state')).toBe(false);

    supervisor.handleCommand({
      type: 'set-builtin-tools',
      identity: parent,
      disabledTools: ['todo'],
    });
    active = live.getActiveToolNames();
    expect(active).toEqual(expect.arrayContaining(['memory_search', 'submit_plan', 'web_search']));
    expect(active).not.toContain('todo');
    expect(events.some((event) => event.type === 'plan-state')).toBe(true);

    supervisor.handleCommand({ type: 'set-plan-mode', identity: parent, active: true });
    await vi.waitFor(() =>
      expect(events.filter((event) => event.type === 'plan-state').at(-1)).toMatchObject({
        state: { active: true },
      })
    );
    supervisor.handleCommand({
      type: 'set-builtin-tools',
      identity: parent,
      disabledTools: ['plan'],
    });
    expect(live.getActiveToolNames()).not.toContain('submit_plan');
    expect(events.filter((event) => event.type === 'plan-state').at(-1)).toMatchObject({
      state: { active: false },
    });

    // 旧代际的推送不生效
    supervisor.handleCommand({
      type: 'set-builtin-tools',
      identity: { ...parent, generation: 'stale-generation' },
      disabledTools: [],
    });
    expect(live.getActiveToolNames()).not.toContain('submit_plan');
    await supervisor.shutdown();
  });

  it('内置工具热开关：回合进行中只攒着，回合收口后才换工具表，避免回合中途缓存失效', async () => {
    const events: AgentWorkerEvent[] = [];
    const supervisor = new SessionSupervisor({
      emit: (event) => events.push(event),
      agentDir: '/tmp/agent',
      sessionDir: mkdtempSync(path.join(tmpdir(), 'enso-dispatch-hot-busy-')),
    });
    supervisor.handleCommand({ type: 'spawn-parent', identity: parent, cwd: '/w', model });
    await waitFor(events, 'parent-ready');
    const live = mocks.sessions.at(-1) as ReturnType<typeof session> & {
      isStreaming?: boolean;
      getActiveToolNames(): string[];
    };
    expect(live.getActiveToolNames()).toContain('web_search');

    live.isStreaming = true;
    live.emit({ type: 'agent_start' });
    supervisor.handleCommand({
      type: 'set-builtin-tools',
      identity: parent,
      disabledTools: ['web'],
    });
    supervisor.handleCommand({
      type: 'set-builtin-tools',
      identity: parent,
      disabledTools: ['todo'],
    });
    expect(live.getActiveToolNames()).toContain('web_search');
    expect(live.getActiveToolNames()).toContain('todo');

    live.isStreaming = false;
    live.emit({ type: 'agent_end', messages: [] });
    live.emit({ type: 'agent_settled' });
    // 只应用最后一次推送
    expect(live.getActiveToolNames()).toContain('web_search');
    expect(live.getActiveToolNames()).not.toContain('todo');
    await supervisor.shutdown();
  });

  it('直连 MCP 超出工具预算时整台降级为按需，并把原因和做法写进会话', async () => {
    const events: AgentWorkerEvent[] = [];
    const gitlab = { id: 'g', name: 'gitlab', transport: 'stdio' as const, command: 'g' };
    const small = { id: 's', name: 'small', transport: 'stdio' as const, command: 's' };
    // 130 条 × ~1.2 KB：单看条数越过 128，单看字节也越过 150 KB
    const gitlabTools = Array.from({ length: 130 }, (_, index) => ({
      name: `mcp__gitlab__tool_${index}`,
      label: `gitlab: tool_${index}`,
      description: `GitLab tool ${index} ${'x'.repeat(1_200)}`,
      parameters: { type: 'object', properties: { id: { type: 'string' } } },
      namespace: { name: 'mcp__gitlab', description: 'gitlab' },
      execute: vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'ok' }] })),
    }));
    const smallTools = [
      {
        name: 'mcp__small__ping',
        label: 'small: ping',
        description: 'Ping',
        parameters: { type: 'object', properties: {} },
        namespace: { name: 'mcp__small', description: 'small' },
        execute: vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'pong' }] })),
      },
    ];
    mocks.mcpToolsFor.mockReset().mockResolvedValue([...gitlabTools, ...smallTools]);
    mocks.mcpResolve.mockReset().mockResolvedValue({ ok: true, tools: gitlabTools.slice(0, 2) });
    const supervisor = new SessionSupervisor({
      emit: (event) => events.push(event),
      agentDir: '/tmp/agent',
      sessionDir: mkdtempSync(path.join(tmpdir(), 'enso-dispatch-mcp-budget-')),
    });
    supervisor.handleCommand({
      type: 'spawn-parent',
      identity: parent,
      cwd: '/workspace',
      model,
      mcpServers: [gitlab, small],
    });
    await waitFor(events, 'parent-ready');
    expect(mocks.mcpToolsFor).toHaveBeenLastCalledWith([gitlab, small], 3000);

    const options = mocks.createAgentSession.mock.calls.at(-1)?.[0] as {
      customTools: ToolDefinition[];
    };
    const declared = options.customTools.map((tool) => tool.name);
    expect(declared).not.toContain('mcp__gitlab__tool_0');
    expect(declared).toContain('mcp__small__ping');

    type Factory = {
      name?: string;
      factory?: (pi: {
        on(event: string, handler: (event: unknown) => unknown): void;
        registerTool(tool: ToolDefinition): void;
        appendEntry(): void;
        getAllTools(): ToolDefinition[];
        getActiveTools(): string[];
        getSettings(): Record<string, unknown>;
      }) => void;
    };
    const factories = (mocks.loaderOptions.at(-1) as { extensionFactories: Factory[] })
      .extensionFactories;
    const codemodeFactory = factories.find((factory) => factory.name === 'enso-codemode');
    const handlers = new Map<string, Array<(event: unknown) => unknown>>();
    codemodeFactory?.factory?.({
      on: (event: string, handler: (event: unknown) => unknown) =>
        handlers.set(event, [...(handlers.get(event) ?? []), handler]),
      registerTool: () => {},
      appendEntry: () => {},
      getAllTools: () => [],
      getActiveTools: () => [],
      getSettings: () => ({}),
    });
    const sections: Record<string, string> = {};
    for (const handler of handlers.get('before_agent_start') ?? []) {
      await handler({ systemPromptOptions: { sections } });
    }
    // 降级的服务器仍在按需清单里：模型知道它存在、怎么找
    expect(sections.mcp_servers).toContain('- mcp__gitlab');
    expect(sections.mcp_servers).not.toContain('mcp__small');
    for (const handler of handlers.get('tool_call') ?? []) {
      await handler({ toolName: 'codemode', toolCallId: 'c1', input: { code: 'return 1;' } });
    }
    expect(mocks.mcpResolve).toHaveBeenCalledWith(gitlab);

    // 一次性提示：挂在第一个工具结果上，说清哪个服务器被降级、为什么、怎么改回去
    const reminderHandlers = new Map<string, Array<(event: unknown) => unknown>>();
    const reminderFactory = factories.find((factory) => factory.name === 'system-reminders');
    reminderFactory?.factory?.({
      on: (event: string, handler: (event: unknown) => unknown) =>
        reminderHandlers.set(event, [...(reminderHandlers.get(event) ?? []), handler]),
      registerTool: () => {},
      appendEntry: () => {},
      getAllTools: () => [],
      getActiveTools: () => [],
      getSettings: () => ({}),
    });
    const results: string[] = [];
    for (const handler of reminderHandlers.get('tool_result') ?? []) {
      const next = (await handler({
        toolCallId: 't1',
        toolName: 'bash',
        content: [{ type: 'text', text: 'done' }],
        details: undefined,
      })) as { content?: Array<{ type: string; text?: string }> } | undefined;
      results.push(...(next?.content ?? []).map((part) => part.text ?? ''));
    }
    const notice = results.join('\n');
    expect(notice).toContain('Direct tool budget exceeded');
    expect(notice).toContain('gitlab (130 tools');
    expect(notice).toContain('ENSO_DIRECT_TOOL_BUDGET');
    // 一次性：第二个工具结果不再带这段
    for (const handler of reminderHandlers.get('tool_result') ?? []) {
      const next = await handler({
        toolCallId: 't2',
        toolName: 'bash',
        content: [{ type: 'text', text: 'done' }],
        details: undefined,
      });
      expect(next).toBeUndefined();
    }
    await supervisor.shutdown();
  });

  type InlineFactory = { name?: string; factory?: (pi: unknown) => void };
  type Handler = (event: unknown) => unknown;

  /** 记录扩展注册的工具与事件钩子的假 pi，按名字触发钩子 */
  function fakeExtensionPi() {
    const registered: string[] = [];
    const handlers = new Map<string, Handler[]>();
    const pi = {
      on: (event: string, handler: Handler) =>
        handlers.set(event, [...(handlers.get(event) ?? []), handler]),
      registerTool: (tool: ToolDefinition) => registered.push(tool.name),
      appendEntry: () => {},
      getAllTools: () => [],
      getActiveTools: () => [],
      getSettings: () => ({}),
    };
    const emit = async (event: string, payload: unknown) => {
      const results: unknown[] = [];
      for (const handler of handlers.get(event) ?? []) results.push(await handler(payload));
      return results;
    };
    return { pi, registered, emit };
  }

  function budgetFixture() {
    const gitlab = { id: 'g', name: 'gitlab', transport: 'stdio' as const, command: 'g' };
    const small = { id: 's', name: 'small', transport: 'stdio' as const, command: 's' };
    const gitlabTools = Array.from({ length: 130 }, (_, index) => ({
      name: `mcp__gitlab__tool_${index}`,
      label: `gitlab: tool_${index}`,
      description: `GitLab tool ${index} ${'x'.repeat(1_200)}`,
      parameters: { type: 'object', properties: { id: { type: 'string' } } },
      namespace: { name: 'mcp__gitlab', description: 'gitlab' },
      execute: vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'ok' }] })),
    }));
    const smallTools = [
      {
        name: 'mcp__small__ping',
        label: 'small: ping',
        description: 'Ping',
        parameters: { type: 'object', properties: {} },
        namespace: { name: 'mcp__small', description: 'small' },
        execute: vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'pong' }] })),
      },
    ];
    return { gitlab, small, gitlabTools, tools: [...gitlabTools, ...smallTools] };
  }

  it('codemode 关闭、原本没有按需服务器时，降级的服务器按真实装配顺序也能经 tool_search 调到', async () => {
    const events: AgentWorkerEvent[] = [];
    const { gitlab, small, gitlabTools, tools } = budgetFixture();
    mocks.mcpToolsFor.mockReset().mockResolvedValue(tools);
    mocks.mcpResolve.mockReset().mockResolvedValue({ ok: true, tools: gitlabTools.slice(0, 2) });
    const codemodePi = fakeExtensionPi();
    // pi 在 resourceLoader.reload() 里装 inline 扩展，早于会话装配末尾的直连预算
    mocks.reloadHook = (options) => {
      const factories = options.extensionFactories as InlineFactory[];
      factories.find((factory) => factory.name === 'enso-codemode')?.factory?.(codemodePi.pi);
    };
    const supervisor = new SessionSupervisor({
      emit: (event) => events.push(event),
      agentDir: '/tmp/agent',
      sessionDir: mkdtempSync(path.join(tmpdir(), 'enso-dispatch-mcp-budget-search-')),
    });
    supervisor.handleCommand({
      type: 'spawn-parent',
      identity: parent,
      cwd: '/workspace',
      model,
      mcpServers: [gitlab, small],
      disabledTools: ['isolated_sandbox'],
    });
    await waitFor(events, 'parent-ready');

    expect(codemodePi.registered).toContain('tool_search');
    const sections: Record<string, string> = {};
    await codemodePi.emit('before_agent_start', { systemPromptOptions: { sections } });
    expect(sections.mcp_servers).toContain('- mcp__gitlab');
    await codemodePi.emit('tool_call', {
      toolName: 'tool_search',
      toolCallId: 's1',
      input: { query: 'gitlab' },
    });
    expect(mocks.mcpResolve).toHaveBeenCalledWith(gitlab);
    await supervisor.shutdown();
  });

  it('恢复会话时历史里已有同一段降级提示，不再挂到新的工具结果上', async () => {
    const { gitlab, small, tools } = budgetFixture();
    const firstToolResult = async (supervisor: SessionSupervisor, events: AgentWorkerEvent[]) => {
      supervisor.handleCommand({
        type: 'spawn-parent',
        identity: parent,
        cwd: '/workspace',
        model,
        mcpServers: [gitlab, small],
      });
      await waitFor(events, 'parent-ready');
      const factories = mocks.loaderOptions.at(-1)?.extensionFactories as InlineFactory[];
      const reminderPi = fakeExtensionPi();
      factories.find((factory) => factory.name === 'system-reminders')?.factory?.(reminderPi.pi);
      const [result] = (await reminderPi.emit('tool_result', {
        toolCallId: 't1',
        toolName: 'bash',
        content: [{ type: 'text', text: 'done' }],
        details: undefined,
      })) as Array<{ content?: Array<{ type: string; text?: string }> } | undefined>;
      return result?.content;
    };
    mocks.mcpToolsFor.mockReset().mockResolvedValue(tools);
    const firstEvents: AgentWorkerEvent[] = [];
    const first = new SessionSupervisor({
      emit: (event) => firstEvents.push(event),
      agentDir: '/tmp/agent',
      sessionDir: mkdtempSync(path.join(tmpdir(), 'enso-dispatch-mcp-budget-resume-')),
    });
    const noticed = await firstToolResult(first, firstEvents);
    expect(noticed?.map((part) => part.text).join('\n')).toContain('Direct tool budget exceeded');
    await first.shutdown();

    // 同一份 jsonl 恢复出来：历史里已经有那条带提示的工具结果
    mocks.createAgentSession.mockImplementation(async (options: Record<string, unknown>) => {
      const resumed = session(options);
      (resumed.messages as unknown[]).push({
        role: 'toolResult',
        toolCallId: 't1',
        toolName: 'bash',
        content: noticed,
        isError: false,
        timestamp: 1,
      });
      return { session: resumed };
    });
    const resumedEvents: AgentWorkerEvent[] = [];
    const resumed = new SessionSupervisor({
      emit: (event) => resumedEvents.push(event),
      agentDir: '/tmp/agent',
      sessionDir: mkdtempSync(path.join(tmpdir(), 'enso-dispatch-mcp-budget-resume-')),
    });
    expect(await firstToolResult(resumed, resumedEvents)).toBeUndefined();
    await resumed.shutdown();
  });

  it('按需 MCP 不在 spawn 与预热时连接，首次 codemode 调用才注册为 deferred 并按真实工具名审批', async () => {
    const events: AgentWorkerEvent[] = [];
    const direct = { id: 'd', name: 'direct', transport: 'stdio' as const, command: 'd' };
    const deferred = {
      id: 'n',
      name: 'notes',
      transport: 'stdio' as const,
      command: 'n',
      loadMode: 'deferred' as const,
      toolNames: ['read'],
    };
    const readTool = {
      name: 'mcp__notes__read',
      label: 'notes: read',
      description: 'Read a note',
      parameters: { type: 'object', properties: {} },
      execute: vi.fn(async () => ({ content: [{ type: 'text', text: 'note' }] })),
    };
    mocks.mcpResolve.mockReset().mockResolvedValue({ ok: true, tools: [readTool] });
    mocks.mcpRefresh.mockReset();
    const supervisor = new SessionSupervisor({
      emit: (event) => events.push(event),
      agentDir: '/tmp/agent',
      sessionDir: mkdtempSync(path.join(tmpdir(), 'enso-dispatch-deferred-mcp-')),
    });
    supervisor.handleCommand({ type: 'warm-mcp', servers: [direct, deferred] });
    expect(mocks.mcpToolsFor).toHaveBeenLastCalledWith([direct]);
    expect(mocks.mcpRefresh).toHaveBeenCalledWith(deferred);
    supervisor.handleCommand({
      type: 'spawn-parent',
      identity: parent,
      cwd: '/workspace',
      model,
      approvalMode: 'supervised',
      mcpServers: [direct, deferred],
    });
    await waitFor(events, 'parent-ready');
    expect(mocks.mcpToolsFor).toHaveBeenLastCalledWith([direct], 3000);
    expect(mocks.mcpResolve).not.toHaveBeenCalled();
    const options = mocks.createAgentSession.mock.calls.at(-1)?.[0] as {
      customTools: Array<ToolDefinition>;
    };
    expect(options.customTools.some((tool) => tool.name === 'mcp')).toBe(false);

    const factories = (mocks.loaderOptions.at(-1) as { extensionFactories: unknown[] })
      .extensionFactories as Array<{ name?: string; factory?: (pi: unknown) => void }>;
    expect(factories[0]?.name).toBe('enso-codemode');
    const handlers = new Map<string, Array<(event: unknown) => unknown>>();
    const registered: ToolDefinition[] = [];
    factories[0]?.factory?.({
      on: (event: string, handler: (event: unknown) => unknown) =>
        handlers.set(event, [...(handlers.get(event) ?? []), handler]),
      registerTool: (tool: ToolDefinition) => registered.push(tool),
      appendEntry: () => {},
      getAllTools: () => [],
      getActiveTools: () => [],
      getSettings: () => ({}),
    });
    const sections: Record<string, string> = {};
    for (const handler of handlers.get('before_agent_start') ?? []) {
      await handler({ systemPromptOptions: { sections } });
    }
    expect(sections.mcp_servers).toContain('- mcp__notes: read');
    for (const handler of handlers.get('tool_call') ?? []) {
      await handler({ toolName: 'codemode', toolCallId: 'c1', input: { code: 'return 1;' } });
    }
    expect(mocks.mcpResolve).toHaveBeenCalledWith(deferred);
    const registeredRead = registered.find((tool) => tool.name === 'mcp__notes__read');
    expect(registeredRead?.exposure).toBe('deferred');
    void registeredRead!.execute('c1/1', {}, undefined, undefined, {} as never);
    await settleUntil(() => events.some((event) => event.type === 'approval-request'));
    const request = events.find((event) => event.type === 'approval-request');
    expect(request).toMatchObject({ request: { tool: 'mcp__notes__read', kind: 'mcp' } });
    await supervisor.shutdown();
  });

  it('plan_graph 与 distill_asset 写盘走写文件审批，只读操作不打扰', async () => {
    const events: AgentWorkerEvent[] = [];
    const cwd = mkdtempSync(path.join(tmpdir(), 'enso-dispatch-assets-'));
    // scope=personal 写家目录：测试里换成临时目录，审批失守时也不会碰到真实的 ~/.agents
    vi.stubEnv('HOME', mkdtempSync(path.join(tmpdir(), 'enso-dispatch-assets-home-')));
    const supervisor = new SessionSupervisor({
      emit: (event) => events.push(event),
      agentDir: '/tmp/agent',
      sessionDir: mkdtempSync(path.join(tmpdir(), 'enso-dispatch-assets-sessions-')),
    });
    supervisor.handleCommand({
      type: 'spawn-parent',
      identity: parent,
      cwd,
      model,
      approvalMode: 'supervised',
    });
    await waitFor(events, 'parent-ready');
    const { customTools } = mocks.createAgentSession.mock.calls.at(-1)?.[0] as {
      customTools: Array<ToolDefinition>;
    };
    const run = (name: string, params: unknown) =>
      customTools
        .find((tool) => tool.name === name)!
        .execute(`${name}-1`, params as never, undefined, undefined, { cwd } as never);
    const asset = {
      target: 'skill',
      name: 'release-audit',
      intent: 'Audit a release and write a report',
      materials: [{ kind: 'snippet', source: 'note', content: 'Check the tag' }],
    };

    await run('plan_graph', { action: 'list' });
    await run('distill_asset', asset);
    expect(events.some((event) => event.type === 'approval-request')).toBe(false);

    const denied: Array<[string, unknown, string]> = [
      ['distill_asset', { ...asset, save: true }, '.agents/skills/release-audit/SKILL.md'],
      [
        'distill_asset',
        { ...asset, save: true, scope: 'personal' },
        '~/.agents/skills/release-audit/SKILL.md',
      ],
      [
        'plan_graph',
        {
          action: 'create',
          plan_id: 'p',
          title: 'T',
          goal: 'G',
          blocks: [{ id: 'a', title: 'A' }],
        },
        '.enso/plans/p',
      ],
    ];
    for (const [name, params, target] of denied) {
      events.length = 0;
      const pending = run(name, params);
      const outcome = expect(pending).rejects.toThrow('denied');
      await settleUntil(() => events.some((event) => event.type === 'approval-request'));
      const request = events.find((event) => event.type === 'approval-request');
      if (request?.type !== 'approval-request') throw new Error('expected approval');
      expect(request.request).toMatchObject({ tool: name, kind: 'file-write', summary: target });
      supervisor.handleCommand({
        type: 'approval-respond',
        identity: parent,
        requestId: request.request.requestId,
        decision: 'deny',
      });
      await outcome;
    }
    expect(readdirSync(cwd)).toEqual([]);
    vi.unstubAllEnvs();
    await supervisor.shutdown();
  });

  it('关掉写工作区的会话拿不到会写工作区的 plan_graph 与 distill_asset', async () => {
    const events: AgentWorkerEvent[] = [];
    const supervisor = new SessionSupervisor({
      emit: (event) => events.push(event),
      agentDir: '/tmp/agent',
      sessionDir: mkdtempSync(path.join(tmpdir(), 'enso-dispatch-readonly-')),
    });
    supervisor.handleCommand({
      type: 'spawn-parent',
      identity: parent,
      cwd: '/workspace',
      model,
      disabledTools: ['workspace_write'],
    });
    await waitFor(events, 'parent-ready');
    const { customTools } = mocks.createAgentSession.mock.calls.at(-1)?.[0] as {
      customTools: Array<ToolDefinition>;
    };
    const names = customTools.map((tool) => tool.name);
    expect(names).not.toContain('write');
    expect(names).not.toContain('plan_graph');
    expect(names).not.toContain('distill_asset');
    await supervisor.shutdown();
  });

  it('只有正在跑轮次的会话才算 MCP 活跃引用：空闲打开的会话不拦死空闲回收', async () => {
    const events: AgentWorkerEvent[] = [];
    const direct = { id: 'd', name: 'direct', transport: 'stdio' as const, command: 'd' };
    const deferred = {
      id: 'n',
      name: 'notes',
      transport: 'stdio' as const,
      command: 'n',
      loadMode: 'deferred' as const,
      toolNames: ['read'],
    };
    mocks.mcpResolve.mockReset().mockResolvedValue({ ok: true, tools: [] });
    const supervisor = new SessionSupervisor({
      emit: (event) => events.push(event),
      agentDir: '/tmp/agent',
      sessionDir: mkdtempSync(path.join(tmpdir(), 'enso-dispatch-mcp-refs-')),
    });
    const referenced = mocks.mcpOptions!.hasActiveSessionReferences!;
    supervisor.handleCommand({
      type: 'spawn-parent',
      identity: parent,
      cwd: '/workspace',
      model,
      mcpServers: [deferred],
    });
    await waitFor(events, 'parent-ready');
    expect(referenced(deferred)).toBe(false);
    const parentSession = mocks.sessions.at(-1) as ReturnType<typeof session> & {
      isStreaming?: boolean;
    };
    const factories = (mocks.loaderOptions.at(-1) as { extensionFactories: unknown[] })
      .extensionFactories as Array<{ name?: string; factory?: (pi: unknown) => void }>;
    const handlers = new Map<string, Array<(event: unknown) => unknown>>();
    factories[0]?.factory?.({
      on: (event: string, handler: (event: unknown) => unknown) =>
        handlers.set(event, [...(handlers.get(event) ?? []), handler]),
      registerTool: () => {},
      appendEntry: () => {},
      getAllTools: () => [],
      getActiveTools: () => [],
      getSettings: () => ({}),
    });
    for (const handler of handlers.get('tool_call') ?? []) {
      await handler({ toolName: 'codemode', toolCallId: 'c1', input: { code: 'return 1;' } });
    }
    expect(mocks.mcpResolve).toHaveBeenCalledWith(deferred);
    // 连上了但会话没在跑轮次：连接空转到 TTL 就该被回收，否则常开的会话让连接永不释放
    expect(referenced(deferred)).toBe(false);

    parentSession.isStreaming = true;
    parentSession.emit({ type: 'agent_start' });
    expect(referenced(deferred)).toBe(true);

    parentSession.isStreaming = false;
    parentSession.emit({ type: 'agent_end', messages: [] });
    parentSession.emit({ type: 'agent_settled' });
    expect(referenced(deferred)).toBe(false);

    const secretary = {
      sessionId: 'secretary',
      generation: '55555555-5555-4555-8555-555555555555',
    };
    supervisor.handleCommand({
      type: 'spawn-parent',
      identity: secretary,
      cwd: '/workspace',
      model,
      mcpServers: [direct],
      secretaryMode: true,
    });
    await settleUntil(
      () =>
        events.filter(
          (event) => event.type === 'parent-ready' && event.identity.sessionId === 'secretary'
        ).length > 0
    );
    expect(referenced(direct)).toBe(false);
    const secretarySession = mocks.sessions.at(-1) as ReturnType<typeof session> & {
      isStreaming?: boolean;
    };
    secretarySession.isStreaming = true;
    secretarySession.emit({ type: 'agent_start' });
    expect(referenced(direct)).toBe(true);
    secretarySession.isStreaming = false;
    secretarySession.emit({ type: 'agent_end', messages: [] });
    secretarySession.emit({ type: 'agent_settled' });
    expect(referenced(direct)).toBe(false);

    supervisor.handleCommand({ type: 'release-parent', identity: parent });
    await settleUntil(() => events.some((event) => event.type === 'parent-ended'));
    expect(referenced(deferred)).toBe(false);
    await supervisor.shutdown();
  });

  it('授权连上的常驻 MCP 补进已打开且选了该服务器的会话，其他服务器的工具不混入', async () => {
    const events: AgentWorkerEvent[] = [];
    const notion = {
      id: 'notion',
      name: 'notion',
      transport: 'http' as const,
      url: 'https://mcp.example',
    };
    const other = {
      id: 'other',
      name: 'other',
      transport: 'http' as const,
      url: 'https://other.example',
    };
    const search = {
      name: 'mcp__notion__search',
      label: 'notion: search',
      description: 'Search',
      parameters: { type: 'object', properties: {} },
      execute: vi.fn(async () => ({ content: [{ type: 'text', text: 'ok' }] })),
    };
    const foreign = {
      name: 'mcp__other__ping',
      label: 'other: ping',
      description: 'Ping',
      parameters: { type: 'object', properties: {} },
      execute: vi.fn(async () => ({ content: [{ type: 'text', text: 'pong' }] })),
    };
    mocks.mcpToolsFor.mockImplementation(
      async (servers: Array<{ id?: string }>, budget?: number) => {
        if (budget !== undefined) return [];
        if (servers[0]?.id === 'notion') return [search];
        if (servers[0]?.id === 'other') return [foreign];
        return [];
      }
    );
    const supervisor = new SessionSupervisor({
      emit: (event) => events.push(event),
      agentDir: '/tmp/agent',
      sessionDir: mkdtempSync(path.join(tmpdir(), 'enso-dispatch-mcp-auth-')),
    });
    supervisor.handleCommand({
      type: 'spawn-parent',
      identity: parent,
      cwd: '/workspace',
      model,
      approvalMode: 'supervised',
      mcpServers: [notion],
    });
    await waitFor(events, 'parent-ready');
    const options = mocks.createAgentSession.mock.calls.at(-1)?.[0] as {
      customTools: Array<{ name: string }>;
    };
    expect(options.customTools.some((tool) => tool.name === search.name)).toBe(false);

    const factories = (
      mocks.loaderOptions.at(-1) as {
        extensionFactories: Array<{ name?: string; factory?: (pi: unknown) => void }>;
      }
    ).extensionFactories;
    const registered: ToolDefinition[] = [];
    factories
      .find((factory) => factory.name === 'enso-codemode')
      ?.factory?.({
        on: () => {},
        registerTool: (tool: ToolDefinition) => registered.push(tool),
        appendEntry: () => {},
        getAllTools: () => registered.map((tool) => ({ name: tool.name })),
        getSettings: () => ({}),
      });
    supervisor.handleCommand({ type: 'warm-mcp', servers: [notion, other] });
    await settleUntil(() => registered.some((tool) => tool.name === search.name));
    expect(registered.filter((tool) => tool.name === search.name)).toEqual([
      expect.objectContaining({ name: search.name, defaultActive: true }),
    ]);
    expect(registered.some((tool) => tool.name === foreign.name)).toBe(false);
    supervisor.handleCommand({ type: 'warm-mcp', servers: [notion] });
    await settle();
    expect(registered.filter((tool) => tool.name === search.name)).toHaveLength(1);
    await supervisor.shutdown();
  });

  it('子代理运行中连上的 MCP 工具不打断活轮，并在下一次 Run 前装入', async () => {
    const events: AgentWorkerEvent[] = [];
    const sessionDir = mkdtempSync(path.join(tmpdir(), 'enso-child-mcp-hotplug-'));
    const supervisor = new SessionSupervisor({
      emit: (event) => events.push(event),
      agentDir: '/tmp/agent',
      sessionDir,
    });
    try {
      supervisor.handleCommand({
        type: 'spawn-parent',
        identity: parent,
        cwd: '/workspace',
        model,
      });
      await waitFor(events, 'parent-ready');
      const server = { id: 'notes', name: 'notes', transport: 'stdio' as const, command: 'mock' };
      const read = {
        name: 'mcp__notes__read',
        label: 'Read',
        description: 'Read notes',
        parameters: { type: 'object', properties: {} },
        execute: vi.fn(async () => ({ content: [{ type: 'text', text: 'note' }] })),
      };
      const search = { ...read, name: 'mcp__notes__search', label: 'Search' };
      mocks.mcpToolsFor.mockResolvedValue([read]);
      const identity = { ...child, typeKey: 'builtin:worker' as const, profileId: undefined };
      supervisor.handleCommand({
        type: 'spawn-child',
        identity,
        cwd: '/workspace',
        config: {
          typeKey: 'builtin:worker',
          displayName: 'Worker',
          description: 'MCP worker',
          spawnSpecId: 'worker-mcp',
          systemPrompt: 'worker role',
          model,
          tools: 'all',
          skillPaths: [],
          skillBindingIds: [],
          mcpServers: [server],
          mcpBindingIds: ['notes-binding'],
          systemPromptHash: 'worker-hash',
        },
      });
      await waitFor(events, 'child-ready');
      const registered: ToolDefinition[] = [];
      const factories = mocks.loaderOptions.at(-1)?.extensionFactories as Array<{
        name?: string;
        factory?: (pi: unknown) => void;
      }>;
      factories
        .find((factory) => factory.name === 'enso-codemode')
        ?.factory?.({
          on: () => {},
          registerTool: (tool: ToolDefinition) => registered.push(tool),
          appendEntry: () => {},
          getAllTools: () => registered.map((tool) => ({ name: tool.name })),
          getSettings: () => ({}),
        });
      const piSession = mocks.sessions.at(-1) as ReturnType<typeof session>;
      // pi 在 agent_settled 回调前已经空闲；supervisor 的 running 投影尚未收口。
      Object.defineProperty(piSession, 'isIdle', { get: () => !piSession.isStreaming });
      piSession.emit({ type: 'agent_start' });
      piSession.isStreaming = true;
      mocks.mcpToolsFor.mockResolvedValue([read, search]);
      supervisor.handleCommand({ type: 'warm-mcp', servers: [server] });
      await settle();
      expect(registered.some((tool) => tool.name === search.name)).toBe(false);
      piSession.isStreaming = false;
      piSession.emit({ type: 'agent_end', messages: [] });
      piSession.emit({ type: 'agent_settled' });
      expect(registered.some((tool) => tool.name === search.name)).toBe(true);
      let searchAvailableAtPrompt = false;
      piSession.prompt.mockImplementation(async () => {
        searchAvailableAtPrompt = registered.some((tool) => tool.name === search.name);
      });
      supervisor.handleCommand({
        type: 'prompt-child',
        identity,
        requestId: 'next-run',
        task: { text: 'Search the notes', images: [], fileMentions: [] },
      });
      await settle();
      expect(piSession.prompt).toHaveBeenCalled();
      expect(searchAvailableAtPrompt).toBe(true);
    } finally {
      await supervisor.shutdown();
      rmSync(sessionDir, { recursive: true, force: true });
    }
  });

  it('apply_patch 完整只读预检失败时不会进入 approval', async () => {
    const events: AgentWorkerEvent[] = [];
    const cwd = mkdtempSync(path.join(tmpdir(), 'enso-dispatch-preflight-'));
    writeFileSync(path.join(cwd, 'exists.ts'), 'keep\n');
    const supervisor = new SessionSupervisor({
      emit: (event) => events.push(event),
      agentDir: '/tmp/agent',
      sessionDir: mkdtempSync(path.join(tmpdir(), 'enso-dispatch-preflight-session-')),
    });
    supervisor.handleCommand({
      type: 'spawn-parent',
      identity: parent,
      cwd,
      model,
      editMode: 'apply_patch',
      approvalMode: 'assistant',
    });
    await waitFor(events, 'parent-ready');
    const options = mocks.createAgentSession.mock.calls.at(-1)?.[0] as {
      customTools: Array<ToolDefinition>;
    };
    const patch = options.customTools.find((tool) => tool.name === 'apply_patch');
    await expect(
      patch!.execute(
        'patch',
        { input: '*** Begin Patch\n*** Add File: exists.ts\n+x\n*** End Patch' },
        undefined,
        undefined,
        {} as never
      )
    ).rejects.toThrow(/exists/i);
    expect(events.some((event) => event.type === 'approval-request')).toBe(false);
    await supervisor.shutdown();
    rmSync(cwd, { recursive: true, force: true });
  });

  it('旧 hashline bool 回落 apply_patch，warm 同 generation 不被后续模式改写', async () => {
    const events: AgentWorkerEvent[] = [];
    const supervisor = new SessionSupervisor({
      emit: (event) => events.push(event),
      agentDir: '/tmp/agent',
      sessionDir: mkdtempSync(path.join(tmpdir(), 'enso-dispatch-legacy-mode-')),
    });
    supervisor.handleCommand({
      type: 'spawn-parent',
      identity: parent,
      cwd: '/workspace',
      model,
      hashlineEditEnabled: true,
    });
    await waitFor(events, 'parent-ready');
    const first = mocks.createAgentSession.mock.calls.at(-1)?.[0] as {
      customTools: Array<{ name: string; parameters?: { properties?: Record<string, unknown> } }>;
    };
    expect(first.customTools.some((tool) => tool.name === 'apply_patch')).toBe(true);
    expect(first.customTools.some((tool) => tool.name === 'edit')).toBe(false);
    expect(first.customTools.some((tool) => tool.name === 'write')).toBe(false);
    const creates = mocks.createAgentSession.mock.calls.length;
    supervisor.handleCommand({
      type: 'spawn-parent',
      identity: parent,
      cwd: '/workspace',
      model,
      editMode: 'replace',
    });
    await settle();
    expect(mocks.createAgentSession).toHaveBeenCalledTimes(creates);
    expect(first.customTools.some((tool) => tool.name === 'apply_patch')).toBe(true);
    expect(first.customTools.some((tool) => tool.name === 'write')).toBe(false);
    await supervisor.shutdown();
  });

  it('emits real parent/child ready and prompts the child exactly once', async () => {
    const events: AgentWorkerEvent[] = [];
    const supervisor = new SessionSupervisor({
      emit: (event) => events.push(event),
      agentDir: '/tmp/agent',
      sessionDir: mkdtempSync(path.join(tmpdir(), 'enso-dispatch-')),
    });
    supervisor.handleCommand({
      type: 'spawn-parent',
      identity: parent,
      cwd: '/workspace',
      model,
    });
    await waitFor(events, 'parent-ready');
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'parent-ready',
        identity: parent,
        model: { providerId: 'settings-provider', modelId: 'model' },
      })
    );
    const parentSession = mocks.sessions[0] as ReturnType<typeof session>;
    expect(parentSession.prompt).not.toHaveBeenCalled();

    supervisor.handleCommand({
      type: 'spawn-child',
      identity: child,
      cwd: '/workspace',
      config: {
        typeKey: 'builtin:scout',
        displayName: 'scout',
        description: 'Scout Agent',
        spawnSpecId: 'spawn-scout',
        systemPrompt: 'scout role',
        model,
        tools: 'all',
        skillPaths: [],
        skillBindingIds: [],
        mcpServers: [],
        mcpBindingIds: [],
        systemPromptHash: 'scout-hash',
      },
    });
    await waitFor(events, 'child-ready');
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'child-ready',
        identity: child,
        proof: expect.objectContaining({
          spawnSpecId: 'spawn-scout',
          model: { providerId: 'settings-provider', modelId: 'model' },
        }),
      })
    );
    const childSession = mocks.sessions[1] as ReturnType<typeof session>;
    expect(childSession.prompt).not.toHaveBeenCalled();

    const prompt: AgentCommand = {
      type: 'prompt-child',
      identity: child,
      requestId: 'request',
      task: { text: 'child-only task', images: [], fileMentions: [] },
    };
    supervisor.handleCommand(prompt);
    supervisor.handleCommand(prompt);
    for (let i = 0; i < 20 && childSession.prompt.mock.calls.length === 0; i++) {
      await settle();
    }
    expect(childSession.prompt).toHaveBeenCalledOnce();
    expect(childSession.prompt).toHaveBeenCalledWith(
      '<role>\nscout role\n</role>\n\nchild-only task',
      undefined
    );
    expect(parentSession.prompt).not.toHaveBeenCalled();
  });

  it('手动重读活动会话返回水位且不触发模型执行', async () => {
    const events: AgentWorkerEvent[] = [];
    const supervisor = new SessionSupervisor({
      emit: (event) => events.push(event),
      agentDir: '/tmp/agent',
      sessionDir: mkdtempSync(path.join(tmpdir(), 'enso-dispatch-')),
    });
    supervisor.handleCommand({ type: 'spawn-parent', identity: parent, cwd: '/workspace', model });
    await waitFor(events, 'parent-ready');
    expect(() =>
      supervisor.handleCommand({
        type: 'reload-session',
        requestId: 'manual-1',
        sessionId: parent.sessionId,
      })
    ).not.toThrow();
    expect(events.findLast((event) => event.type === 'session-reloaded')).toMatchObject({
      requestId: 'manual-1',
      result: { ok: true, seq: expect.any(Number), snapshot: { identity: parent } },
    });
    expect((mocks.sessions[0] as ReturnType<typeof session>).prompt).not.toHaveBeenCalled();
  });

  it('手动重读不存在的会话返回明确失败而不创建会话', () => {
    const events: AgentWorkerEvent[] = [];
    const supervisor = new SessionSupervisor({
      emit: (event) => events.push(event),
      agentDir: '/tmp/agent',
      sessionDir: mkdtempSync(path.join(tmpdir(), 'enso-dispatch-')),
    });
    expect(() =>
      supervisor.handleCommand({
        type: 'reload-session',
        requestId: 'manual-2',
        sessionId: 'missing',
      })
    ).not.toThrow();
    expect(events).toContainEqual({
      type: 'session-reloaded',
      requestId: 'manual-2',
      result: { ok: false, error: expect.any(String) },
    });
    expect(mocks.sessions).toHaveLength(0);
  });

  it('persists custom entries outside buildSessionContext and restores them in snapshot', async () => {
    const events: AgentWorkerEvent[] = [];
    const supervisor = new SessionSupervisor({
      emit: (event) => events.push(event),
      agentDir: '/tmp/agent',
      sessionDir: mkdtempSync(path.join(tmpdir(), 'enso-dispatch-')),
    });
    supervisor.handleCommand({
      type: 'spawn-parent',
      identity: parent,
      cwd: '/workspace',
      model,
    });
    await waitFor(events, 'parent-ready');
    const entry = {
      kind: 'agent-dispatch' as const,
      child: {
        sessionId: child.sessionId,
        generation: child.generation,
        instanceId: child.instanceId,
        instanceName: child.instanceName,
        typeKey: child.typeKey,
      },
      at: 10,
    };
    supervisor.handleCommand({
      type: 'append-session-custom-entry',
      identity: parent,
      entry,
    });
    await settle();
    const parentManager = mocks.managers[0] as {
      appendCustomEntry: (customType: string, data: unknown) => unknown;
      buildSessionContext: () => unknown;
    };
    expect(parentManager.appendCustomEntry).toHaveBeenCalledWith('enso-agent-session', entry);
    expect(parentManager.buildSessionContext()).toEqual({ messages: [] });

    supervisor.handleCommand({ type: 'snapshot' });
    const snapshot = events.findLast((event) => event.type === 'snapshot');
    expect(snapshot).toMatchObject({
      type: 'snapshot',
      sessions: [expect.objectContaining({ identity: parent, customEntries: [entry] })],
    });
    expect(snapshot).not.toHaveProperty('sessionId');
  });

  it('snapshot 带回 backgroundTasks，切会话不会清空 TaskBar', async () => {
    const events: AgentWorkerEvent[] = [];
    const supervisor = new SessionSupervisor({
      emit: (event) => events.push(event),
      agentDir: '/tmp/agent',
      sessionDir: mkdtempSync(path.join(tmpdir(), 'enso-dispatch-')),
    });
    supervisor.handleCommand({ type: 'spawn-parent', identity: parent, cwd: '/workspace', model });
    await waitFor(events, 'parent-ready');
    const internals = supervisor as unknown as {
      bgTasks: { snapshot: (sessionId: string) => unknown[] };
    };
    const task = { taskId: 't1', command: 'pnpm test', status: 'running', startedAt: 1, tail: '' };
    internals.bgTasks.snapshot = (sessionId) => (sessionId === parent.sessionId ? [task] : []);

    supervisor.handleCommand({ type: 'snapshot', sessionId: parent.sessionId });
    expect(events.at(-1)).toMatchObject({
      type: 'snapshot',
      sessions: [expect.objectContaining({ backgroundTasks: [task] })],
    });
  });

  it('合成的 agent-notification 以 extension 来源投递，插件 input 拦截不会当成用户消息改写', async () => {
    const events: AgentWorkerEvent[] = [];
    const supervisor = new SessionSupervisor({
      emit: (event) => events.push(event),
      agentDir: '/tmp/agent',
      sessionDir: mkdtempSync(path.join(tmpdir(), 'enso-dispatch-')),
    });
    supervisor.handleCommand({ type: 'spawn-parent', identity: parent, cwd: '/workspace', model });
    await waitFor(events, 'parent-ready');
    const live = mocks.sessions.at(-1) as unknown as { prompt: ReturnType<typeof vi.fn> };
    (
      supervisor as unknown as { deliverNotification(sessionId: string, text: string): void }
    ).deliverNotification(parent.sessionId, 'task done');
    expect(live.prompt).toHaveBeenLastCalledWith(
      '<agent-notification>\ntask done\n</agent-notification>',
      expect.objectContaining({
        source: 'extension',
        streamingBehavior: 'followUp',
        preflightResult: expect.any(Function),
      })
    );
    await supervisor.shutdown();
  });

  it('targeted snapshot 带回请求的 sessionId，会话不在 worker 时 sessions 为空仍可路由', () => {
    const events: AgentWorkerEvent[] = [];
    const supervisor = new SessionSupervisor({
      emit: (event) => events.push(event),
      agentDir: '/tmp/agent',
      sessionDir: mkdtempSync(path.join(tmpdir(), 'enso-dispatch-')),
    });
    supervisor.handleCommand({ type: 'snapshot', sessionId: 'evicted' });
    expect(events.at(-1)).toEqual({
      type: 'snapshot',
      sessions: [],
      partial: true,
      sessionId: 'evicted',
    });
  });

  it('keeps ordinary coding prompts unchanged and only explicit message_main enters parent context', async () => {
    const supervisor = new SessionSupervisor({
      emit: vi.fn(),
      agentDir: '/tmp/agent',
      sessionDir: mkdtempSync(path.join(tmpdir(), 'enso-dispatch-')),
    });
    supervisor.handleCommand({
      type: 'spawn-parent',
      identity: parent,
      cwd: '/workspace',
      model,
      editMode: 'apply_patch',
    });
    await settleUntil(() => mocks.sessions.length > 0);
    const parentSession = mocks.sessions[0] as ReturnType<typeof session>;
    supervisor.handleCommand({
      type: 'prompt',
      deliveryId: 'd-1153',
      identity: parent,
      text: 'ordinary coding task',
    });
    await settle();
    expect(parentSession.prompt).toHaveBeenCalledWith(
      'ordinary coding task',
      expect.objectContaining({ streamingBehavior: 'followUp' })
    );
    parentSession.prompt.mockClear();
    const scout = {
      sessionId: 'parent::cw-scout',
      generation: '44444444-4444-4444-8444-444444444444',
      parent,
      instanceId: '55555555-5555-4555-8555-555555555555',
      instanceName: 'Scout-55555555',
      typeKey: 'builtin:scout' as const,
    };
    supervisor.handleCommand({
      type: 'spawn-child',
      identity: scout,
      cwd: '/workspace',
      config: {
        typeKey: 'builtin:scout',
        displayName: 'Scout',
        description: 'Read-only scout',
        spawnSpecId: 'spawn-scout',
        systemPrompt: 'scout role',
        model,
        tools: 'readonly',
        skillPaths: [],
        skillBindingIds: [],
        mcpServers: [],
        mcpBindingIds: [],
        systemPromptHash: 'scout-hash',
      },
    });
    await settle();
    expect(parentSession.prompt).not.toHaveBeenCalled();
    const childOptions = mocks.createAgentSession.mock.calls[1][0] as {
      customTools: Array<{
        name: string;
        execute(
          id: string,
          params: { message: string; urgent?: boolean },
          signal?: AbortSignal
        ): Promise<unknown>;
      }>;
    };
    const childNames = childOptions.customTools.map((tool) => tool.name);
    const messageMain = childOptions.customTools.find((tool) => tool.name === 'message_main_agent');

    expect(childNames).not.toEqual(expect.arrayContaining(['apply_patch', 'edit', 'write']));
    expect(messageMain).toBeDefined();
    await messageMain!.execute('call', { message: 'explicit handoff', urgent: true });
    expect(parentSession.prompt).toHaveBeenCalledWith(
      expect.stringContaining('explicit handoff'),
      expect.objectContaining({ source: 'extension', streamingBehavior: 'followUp' })
    );
  });

  it('spawn-child 的类型级 reasoning/thinkingLevel 作为类型预设进入子会话', async () => {
    const supervisor = new SessionSupervisor({
      emit: vi.fn(),
      agentDir: '/tmp/agent',
      sessionDir: mkdtempSync(path.join(tmpdir(), 'enso-dispatch-')),
    });
    supervisor.handleCommand({
      type: 'spawn-parent',
      identity: parent,
      cwd: '/workspace',
      model,
      editMode: 'apply_patch',
    });
    await settleUntil(() => mocks.sessions.length > 0);
    const scout = {
      sessionId: 'parent::cw-scout',
      generation: '44444444-4444-4444-8444-444444444444',
      parent,
      instanceId: '55555555-5555-4555-8555-555555555555',
      instanceName: 'Scout-55555555',
      typeKey: 'builtin:scout' as const,
    };
    supervisor.handleCommand({
      type: 'spawn-child',
      identity: scout,
      cwd: '/workspace',
      config: {
        typeKey: 'builtin:scout',
        displayName: 'Scout',
        description: 'Read-only scout',
        spawnSpecId: 'spawn-scout',
        systemPrompt: 'scout role',
        model,
        tools: 'readonly',
        skillPaths: [],
        skillBindingIds: [],
        mcpServers: [],
        mcpBindingIds: [],
        systemPromptHash: 'scout-hash',
        reasoning: 'on' as const,
        thinkingLevel: 'xhigh' as const,
      },
    });
    await settleUntil(() => mocks.createAgentSession.mock.calls.length > 1);
    const childOptions = mocks.createAgentSession.mock.calls[1][0] as {
      thinkingLevel?: string;
      model: { reasoning?: boolean };
    };
    // 类型预设 xhigh 生效（此前被静默丢弃，沿兜底链落到 medium）
    expect(childOptions.thinkingLevel).toBe('xhigh');
    expect(childOptions.model.reasoning).toBe(true);
  });

  it('spawn-child 不带类型级预设时不设置 thinkingLevel（跟随父会话）', async () => {
    const supervisor = new SessionSupervisor({
      emit: vi.fn(),
      agentDir: '/tmp/agent',
      sessionDir: mkdtempSync(path.join(tmpdir(), 'enso-dispatch-')),
    });
    supervisor.handleCommand({
      type: 'spawn-parent',
      identity: parent,
      cwd: '/workspace',
      model,
      editMode: 'apply_patch',
    });
    await settleUntil(() => mocks.sessions.length > 0);
    const scout = {
      sessionId: 'parent::cw-scout',
      generation: '44444444-4444-4444-8444-444444444444',
      parent,
      instanceId: '55555555-5555-4555-8555-555555555555',
      instanceName: 'Scout-55555555',
      typeKey: 'builtin:scout' as const,
    };
    supervisor.handleCommand({
      type: 'spawn-child',
      identity: scout,
      cwd: '/workspace',
      config: {
        typeKey: 'builtin:scout',
        displayName: 'Scout',
        description: 'Read-only scout',
        spawnSpecId: 'spawn-scout',
        systemPrompt: 'scout role',
        model,
        tools: 'readonly',
        skillPaths: [],
        skillBindingIds: [],
        mcpServers: [],
        mcpBindingIds: [],
        systemPromptHash: 'scout-hash',
      },
    });
    await settleUntil(() => mocks.createAgentSession.mock.calls.length > 1);
    const childOptions = mocks.createAgentSession.mock.calls[1][0] as {
      thinkingLevel?: string;
    };
    // 无预设 → 跟随父会话：父 spawn 未开推理 → reasoningEnabled=false → 档位恒 'off'
    expect(childOptions.thinkingLevel).toBe('off');
  });

  describe('父会话当前思考档优先于模型条目预设', () => {
    const entryMax = { ...model, reasoning: 'on' as const, thinkingLevel: 'max' as const };
    const spawnChild = async (
      supervisor: SessionSupervisor,
      childModel: typeof model & { reasoning?: 'on' | 'off'; thinkingLevel?: 'max' },
      preset: { reasoning?: 'on' | 'off'; thinkingLevel?: 'medium' } = {}
    ) => {
      const before = mocks.createAgentSession.mock.calls.length;
      supervisor.handleCommand({
        type: 'spawn-child',
        identity: {
          sessionId: `parent::cw-${before}`,
          generation: '44444444-4444-4444-8444-444444444444',
          parent,
          instanceId: '55555555-5555-4555-8555-555555555555',
          instanceName: `Scout-${before}`,
          typeKey: 'builtin:scout' as const,
        },
        cwd: '/workspace',
        config: {
          typeKey: 'builtin:scout',
          displayName: 'Scout',
          description: 'Read-only scout',
          spawnSpecId: 'spawn-scout',
          systemPrompt: 'scout role',
          model: childModel,
          tools: 'readonly',
          skillPaths: [],
          skillBindingIds: [],
          mcpServers: [],
          mcpBindingIds: [],
          systemPromptHash: 'scout-hash',
          ...preset,
        },
      });
      await settleUntil(() => mocks.createAgentSession.mock.calls.length > before);
      return (mocks.createAgentSession.mock.calls[before][0] as { thinkingLevel?: string })
        .thinkingLevel;
    };
    const spawnParent = async (reasoning?: { thinkingLevel: 'high' | 'low' | 'xhigh' }) => {
      const supervisor = new SessionSupervisor({
        emit: vi.fn(),
        agentDir: '/tmp/agent',
        sessionDir: mkdtempSync(path.join(tmpdir(), 'enso-dispatch-')),
      });
      supervisor.handleCommand({
        type: 'spawn-parent',
        identity: parent,
        cwd: '/workspace',
        model,
        ...(reasoning ? { reasoningEnabled: true, thinkingLevel: reasoning.thinkingLevel } : {}),
        editMode: 'apply_patch',
      });
      await settleUntil(() => mocks.sessions.length > 0);
      return supervisor;
    };

    it('模型条目 max、父会话 high → 子代理 high', async () => {
      const supervisor = await spawnParent({ thinkingLevel: 'high' });
      expect(await spawnChild(supervisor, entryMax)).toBe('high');
    });

    it('父会话中途改档后子代理跟随当前档，而非 spawn 时的旧档', async () => {
      const supervisor = await spawnParent({ thinkingLevel: 'low' });
      supervisor.handleCommand({ type: 'set-thinking', identity: parent, level: 'high' });
      await settle();
      expect(await spawnChild(supervisor, entryMax)).toBe('high');
    });

    it('父会话未开推理 → 回落模型条目 max', async () => {
      const supervisor = await spawnParent();
      expect(await spawnChild(supervisor, entryMax)).toBe('max');
    });

    it('类型预设 medium 仍高于父会话 high', async () => {
      const supervisor = await spawnParent({ thinkingLevel: 'high' });
      expect(await spawnChild(supervisor, entryMax, { thinkingLevel: 'medium' })).toBe('medium');
    });

    it('父会话 xhigh、子模型不支持思考 → 降为 off，spawn 不失败', async () => {
      const supervisor = await spawnParent({ thinkingLevel: 'xhigh' });
      expect(
        await spawnChild(supervisor, { ...model, modelId: 'plain', reasoning: 'off' as const })
      ).toBe('off');
    });
  });

  it('follow 类型档覆盖父会话思考档（spawn-child / 子代理）', async () => {
    const supervisor = new SessionSupervisor({
      emit: vi.fn(),
      agentDir: '/tmp/agent',
      sessionDir: mkdtempSync(path.join(tmpdir(), 'enso-dispatch-')),
    });
    supervisor.handleCommand({
      type: 'spawn-parent',
      identity: parent,
      cwd: '/workspace',
      model,
      reasoningEnabled: true,
      thinkingLevel: 'high',
      editMode: 'apply_patch',
    });
    await settleUntil(() => mocks.sessions.length > 0);
    const scout = {
      sessionId: 'parent::cw-follow',
      generation: '44444444-4444-4444-8444-444444444444',
      parent,
      instanceId: '55555555-5555-4555-8555-555555555555',
      instanceName: 'Scout-55555555',
      typeKey: 'custom:22222222-2222-4222-8222-222222222222' as const,
    };
    supervisor.handleCommand({
      type: 'spawn-child',
      identity: scout,
      cwd: '/workspace',
      config: {
        typeKey: scout.typeKey,
        displayName: 'cheap-scout',
        description: 'follow parent model',
        spawnSpecId: '66666666-6666-4666-8666-666666666666',
        systemPrompt: 'be quick',
        model,
        tools: 'readonly',
        skillPaths: [],
        skillBindingIds: [],
        mcpServers: [],
        mcpBindingIds: [],
        systemPromptHash: 'follow-hash',
        reasoning: 'on' as const,
        thinkingLevel: 'low' as const,
      },
    });
    await settleUntil(() => mocks.createAgentSession.mock.calls.length > 1);
    const childOptions = mocks.createAgentSession.mock.calls[1][0] as {
      thinkingLevel?: string;
      model: { reasoning?: boolean; id?: string };
    };
    expect(childOptions.thinkingLevel).toBe('low');
    expect(childOptions.model.reasoning).toBe(true);
    expect(childOptions.model.id).toBe('model');
  });

  it('父模型不支持思考或档位越界时回落，不让 spawn 失败', async () => {
    const supervisor = new SessionSupervisor({
      emit: vi.fn(),
      agentDir: '/tmp/agent',
      sessionDir: mkdtempSync(path.join(tmpdir(), 'enso-dispatch-')),
    });
    const dumb = { ...model, modelId: 'dumb', reasoning: 'off' as const };
    supervisor.handleCommand({
      type: 'spawn-parent',
      identity: parent,
      cwd: '/workspace',
      model: dumb,
      reasoningEnabled: true,
      thinkingLevel: 'high',
    });
    await settleUntil(() => mocks.sessions.length > 0);
    supervisor.handleCommand({
      type: 'spawn-child',
      identity: {
        sessionId: 'parent::cw-dumb',
        generation: '44444444-4444-4444-8444-444444444444',
        parent,
        instanceId: '55555555-5555-4555-8555-555555555555',
        instanceName: 'Scout-dumb',
        typeKey: 'custom:22222222-2222-4222-8222-222222222222' as const,
      },
      cwd: '/workspace',
      config: {
        typeKey: 'custom:22222222-2222-4222-8222-222222222222' as const,
        displayName: 'cheap-scout',
        description: 'follow',
        spawnSpecId: '66666666-6666-4666-8666-666666666666',
        systemPrompt: 'be quick',
        model: dumb,
        tools: 'readonly' as const,
        skillPaths: [],
        skillBindingIds: [],
        mcpServers: [],
        mcpBindingIds: [],
        systemPromptHash: 'dumb-hash',
        reasoning: 'on' as const,
        thinkingLevel: 'low' as const,
      },
    });
    await settleUntil(() => mocks.createAgentSession.mock.calls.length > 1);
    const off = mocks.createAgentSession.mock.calls[1][0] as {
      thinkingLevel?: string;
      model: { reasoning?: boolean };
    };
    expect(off.thinkingLevel).toBe('off');
    expect(off.model.reasoning).toBe(false);

    const capped = { ...model, modelId: 'capped', thinkingLevel: 'low' as const };
    supervisor.handleCommand({
      type: 'spawn-child',
      identity: {
        sessionId: 'parent::cw-capped',
        generation: '77777777-7777-4777-8777-777777777777',
        parent,
        instanceId: '88888888-8888-4888-8888-888888888888',
        instanceName: 'Scout-capped',
        typeKey: 'custom:22222222-2222-4222-8222-222222222222' as const,
      },
      cwd: '/workspace',
      config: {
        typeKey: 'custom:22222222-2222-4222-8222-222222222222' as const,
        displayName: 'cheap-scout',
        description: 'follow',
        spawnSpecId: '99999999-9999-4999-8999-999999999999',
        systemPrompt: 'be quick',
        model: capped,
        tools: 'readonly' as const,
        skillPaths: [],
        skillBindingIds: [],
        mcpServers: [],
        mcpBindingIds: [],
        systemPromptHash: 'cap-hash',
        reasoning: 'on' as const,
        thinkingLevel: 'high' as const,
      },
    });
    await settleUntil(() => mocks.createAgentSession.mock.calls.length > 2);
    const clamped = mocks.createAgentSession.mock.calls[2][0] as { thinkingLevel?: string };
    expect(clamped.thinkingLevel).toBe('low');
  });

  it('coworker 直雇读类型档；插件类型没有档位时跟随父会话', async () => {
    const supervisor = new SessionSupervisor({
      emit: vi.fn(),
      agentDir: '/tmp/agent',
      sessionDir: mkdtempSync(path.join(tmpdir(), 'enso-dispatch-')),
    });
    supervisor.handleCommand({
      type: 'spawn-parent',
      identity: parent,
      cwd: '/workspace',
      model,
      reasoningEnabled: true,
      thinkingLevel: 'high',
      agentTypes: [
        {
          name: 'cheap-scout',
          description: 'follow',
          systemPrompt: 'be quick',
          tools: 'readonly',
          allowModelOverride: false,
          reasoning: 'on',
          thinkingLevel: 'low',
        },
        {
          name: 'plugin-reviewer',
          description: 'plugin follow',
          systemPrompt: 'review',
          tools: 'readonly',
          allowModelOverride: false,
        },
      ],
    });
    await settleUntil(() => mocks.sessions.length > 0);
    supervisor.handleCommand({
      type: 'resume-coworker',
      parent,
      coworkerId: 'parent::cw-cheap',
      name: 'cheap',
      agentType: 'cheap-scout',
      resumeFile: '/tmp/cheap.jsonl',
    });
    supervisor.handleCommand({
      type: 'resume-coworker',
      parent,
      coworkerId: 'parent::cw-plugin',
      name: 'plugin',
      agentType: 'plugin-reviewer',
      resumeFile: '/tmp/plugin.jsonl',
    });
    await settleUntil(() => mocks.createAgentSession.mock.calls.length > 2);
    const cheap = mocks.createAgentSession.mock.calls[1][0] as { thinkingLevel?: string };
    const plugin = mocks.createAgentSession.mock.calls[2][0] as { thinkingLevel?: string };
    expect(cheap.thinkingLevel).toBe('low');
    expect(plugin.thinkingLevel).toBe('high');
  });

  it.each(
    [
      {
        label: 'apply_patch + 探后折叠 + 关沙箱',
        editMode: 'apply_patch' as const,
        exploreFold: true,
        isolatedSandbox: false,
        tools: 'all' as const,
      },
      {
        label: 'replace + 默认沙箱',
        editMode: 'replace' as const,
        exploreFold: false,
        isolatedSandbox: true,
        tools: 'all' as const,
      },
      {
        label: 'readonly',
        editMode: 'apply_patch' as const,
        exploreFold: false,
        isolatedSandbox: false,
        tools: 'readonly' as const,
      },
      {
        label: '父会话 readonly + all child',
        editMode: 'replace' as const,
        exploreFold: false,
        isolatedSandbox: false,
        workspaceWrite: false,
        tools: 'all' as const,
      },
      {
        label: 'browser 类型',
        editMode: 'apply_patch' as const,
        exploreFold: false,
        isolatedSandbox: false,
        tools: 'readonly' as const,
        typeKey: 'builtin:browser' as const,
      },
    ].flatMap((spec) => [false, true].map((boundMcp) => ({ ...spec, boundMcp })))
  )('$label / boundMcp=$boundMcp 的 child proof 工具与共享推导一致', async (spec) => {
    const events: AgentWorkerEvent[] = [];
    const supervisor = new SessionSupervisor({
      emit: (event) => events.push(event),
      agentDir: '/tmp/agent',
      sessionDir: mkdtempSync(path.join(tmpdir(), 'enso-dispatch-profile-')),
    });
    supervisor.handleCommand({
      type: 'spawn-parent',
      identity: parent,
      cwd: '/workspace',
      model,
      editMode: spec.editMode,
      ...(spec.exploreFold ? { exploreFoldEnabled: true } : {}),
      disabledTools: [
        ...(spec.isolatedSandbox ? [] : ['isolated_sandbox']),
        ...('workspaceWrite' in spec && spec.workspaceWrite === false ? ['workspace_write'] : []),
      ],
    });
    await waitFor(events, 'parent-ready');
    const typeKey =
      ('typeKey' in spec ? spec.typeKey : undefined) ??
      (spec.tools === 'readonly' ? ('builtin:scout' as const) : ('builtin:worker' as const));
    const mcpServers = spec.boundMcp
      ? ['notes', 'search'].map((name) => ({ name, transport: 'stdio' as const, command: 'mock' }))
      : [];
    const mcpTools = mcpServers.map((server) => ({
      name: `mcp__${server.name}__read`,
      label: `${server.name}: read`,
      description: 'Read MCP data',
      parameters: { type: 'object', properties: {} },
      execute: vi.fn(async () => ({ content: [{ type: 'text', text: 'data' }] })),
    }));
    mocks.mcpToolsFor.mockImplementation(async ([server]: [{ name: string }]) =>
      mcpTools.filter((tool) => tool.name === `mcp__${server.name}__read`)
    );
    const mcpBindingIds = mcpServers.map((server) => `binding-${server.name}`);
    supervisor.handleCommand({
      type: 'spawn-child',
      identity: {
        sessionId: 'parent::cw-profile',
        generation: '44444444-4444-4444-8444-444444444444',
        parent,
        instanceId: '55555555-5555-4555-8555-555555555555',
        instanceName: 'profile',
        typeKey,
      },
      cwd: '/workspace',
      config: {
        typeKey,
        displayName: 'Profile',
        description: 'profile proof',
        spawnSpecId: 'spawn-profile',
        systemPrompt: 'role',
        model,
        tools: spec.tools,
        skillPaths: [],
        skillBindingIds: [],
        mcpServers,
        mcpBindingIds,
        systemPromptHash: 'profile-hash',
      },
    });
    await waitFor(events, 'child-ready');
    const ready = events.find(
      (event) => event.type === 'child-ready' && event.identity.typeKey === typeKey
    );
    expect(ready?.type).toBe('child-ready');
    if (ready?.type !== 'child-ready') return;
    if ('workspaceWrite' in spec && spec.workspaceWrite === false) {
      expect(ready.proof.toolIds).not.toEqual(expect.arrayContaining(['edit', 'write']));
      expect(ready.proof.toolIds).not.toContain('bash');
      expect(ready.proof.toolIds).not.toContain('powershell');
    }
    expect(ready.proof.loadedMcpBindingIds).toEqual(mcpBindingIds);
    const options = mocks.createAgentSession.mock.calls.at(-1)?.[0] as {
      customTools: ToolDefinition[];
    };
    expect(
      [
        ...options.customTools.map((tool) => tool.name),
        ...(spec.isolatedSandbox ? ['codemode'] : []),
      ].sort()
    ).toEqual([...ready.proof.toolIds, ...mcpTools.map((tool) => tool.name)].sort());
    expect([...ready.proof.toolIds].sort()).toEqual(
      [
        ...childProfileToolIds(spec.tools, {
          editMode: spec.editMode,
          shell: childProfileShell({ platform: process.platform }),
          exploreFold: spec.exploreFold,
          isolatedSandbox: spec.isolatedSandbox,
          workspaceWrite: !('workspaceWrite' in spec && spec.workspaceWrite === false),
          ...('typeKey' in spec ? { agentTypeName: 'browser' } : {}),
        }),
      ].sort()
    );
    await supervisor.shutdown();
  });

  it('idle 投影但 pi 仍在 streaming（agent_end 尚未回流）：等空闲后按新轮 prompt，不 steer', async () => {
    const supervisor = new SessionSupervisor({
      emit: vi.fn(),
      agentDir: '/tmp/agent',
      sessionDir: mkdtempSync(path.join(tmpdir(), 'enso-dispatch-')),
    });
    supervisor.handleCommand({
      type: 'spawn-parent',
      identity: parent,
      cwd: '/workspace',
      model,
    });
    await settleUntil(() => mocks.sessions.length > 0);
    const parentSession = mocks.sessions[0] as ReturnType<typeof session>;
    parentSession.isStreaming = true;
    parentSession.waitForIdle = vi.fn(async () => {
      parentSession.isStreaming = false;
      return undefined;
    });
    supervisor.handleCommand({
      type: 'prompt',
      deliveryId: 'd-1658',
      identity: parent,
      text: 'follow up',
    });
    await vi.waitFor(() =>
      expect(parentSession.prompt).toHaveBeenCalledWith(
        'follow up',
        expect.objectContaining({ streamingBehavior: 'followUp' })
      )
    );
    expect(parentSession.steer).not.toHaveBeenCalled();
  });

  it('idle 投影但 pi 僵尸轮永不空闲：限时后按 deliveryId 回执，不发终态、不静默 steer', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const events: AgentWorkerEvent[] = [];
      const supervisor = new SessionSupervisor({
        emit: (event) => events.push(event),
        agentDir: '/tmp/agent',
        sessionDir: mkdtempSync(path.join(tmpdir(), 'enso-dispatch-')),
      });
      supervisor.handleCommand({
        type: 'spawn-parent',
        identity: parent,
        cwd: '/workspace',
        model,
      });
      await waitFor(events, 'parent-ready');
      const parentSession = mocks.sessions[0] as ReturnType<typeof session>;
      parentSession.isStreaming = true;
      parentSession.waitForIdle = vi.fn(() => new Promise<undefined>(() => {}));
      supervisor.handleCommand({
        type: 'prompt',
        identity: parent,
        text: 'follow up',
        deliveryId: 'zombie-follow-up',
      });
      await settle();
      expect(parentSession.steer).not.toHaveBeenCalled();
      await vi.runAllTimersAsync();
      await settle();
      expect(parentSession.steer).not.toHaveBeenCalled();
      expect(parentSession.prompt).not.toHaveBeenCalled();
      expect(
        events.filter(
          (event) =>
            event.type === 'delivery-rejected' ||
            event.type === 'turn-failed' ||
            event.type === 'turn-completed' ||
            (event.type === 'status' && event.status === 'failed')
        )
      ).toEqual([
        expect.objectContaining({
          type: 'delivery-rejected',
          deliveryId: 'zombie-follow-up',
          reason: 'turn-stuck',
        }),
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('活轮仍在产出时超过僵尸时限不失败，空闲后再按新轮发出排队消息', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const { events, supervisor, piSession } = await spawnParent();
      piSession.isStreaming = true;
      let release = () => {};
      piSession.waitForIdle = vi.fn(
        () =>
          new Promise<undefined>((resolve) => {
            release = () => {
              piSession.isStreaming = false;
              resolve(undefined);
            };
          })
      );
      supervisor.handleCommand({
        type: 'prompt',
        deliveryId: 'd-1718',
        identity: parent,
        text: 'queued',
      });
      await vi.advanceTimersByTimeAsync(4_000);
      piSession.emit({ type: 'turn_start' });
      await vi.advanceTimersByTimeAsync(2_000);
      expect(events.some((event) => event.type === 'turn-failed')).toBe(false);
      expect(piSession.prompt).not.toHaveBeenCalled();

      release();
      await vi.advanceTimersByTimeAsync(10);
      expect(piSession.prompt).toHaveBeenCalledWith(
        'queued',
        expect.objectContaining({ streamingBehavior: 'followUp' })
      );
      expect(events.some((event) => event.type === 'turn-failed')).toBe(false);
      await supervisor.shutdown();
    } finally {
      vi.useRealTimers();
    }
  });

  it('误判僵尸只回执那条 prompt：已见 agent_end 的原轮照常收束，只有一个终态', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const { events, supervisor, piSession } = await spawnParent();
      piSession.isStreaming = true;
      piSession.waitForIdle = vi.fn(() => new Promise<undefined>(() => {}));
      piSession.emit({ type: 'agent_end', willRetry: false });
      supervisor.handleCommand({
        type: 'prompt',
        identity: parent,
        text: 'queued',
        deliveryId: 'd2',
      });
      await vi.advanceTimersByTimeAsync(5_000);
      await settle();
      expect(events.some((event) => event.type === 'delivery-rejected')).toBe(true);

      piSession.isStreaming = false;
      piSession.emit({ type: 'agent_settled' });
      await settle();
      expect(
        events.flatMap((event) =>
          event.type === 'turn-completed' || event.type === 'turn-failed' ? [event.type] : []
        )
      ).toEqual(['turn-completed']);
      const status = events.filter((event) => event.type === 'status').at(-1);
      expect(status).toMatchObject({ status: 'idle' });
      if (status?.type === 'status') expect(status.error).toBeUndefined();
      await supervisor.shutdown();
    } finally {
      vi.useRealTimers();
    }
  });

  async function spawnParent() {
    const events: AgentWorkerEvent[] = [];
    const supervisor = new SessionSupervisor({
      emit: (event) => events.push(event),
      agentDir: '/tmp/agent',
      sessionDir: mkdtempSync(path.join(tmpdir(), 'enso-dispatch-')),
    });
    supervisor.handleCommand({ type: 'spawn-parent', identity: parent, cwd: '/workspace', model });
    await waitFor(events, 'parent-ready');
    return { events, supervisor, piSession: mocks.sessions[0] as ReturnType<typeof session> };
  }

  /** 受控压缩：waitForIdle 挂到 finish() 才空闲，模拟 pi 的 isIdle 口径 */
  function holdCompaction(piSession: ReturnType<typeof session>, streaming = false) {
    const idle = Promise.withResolvers<undefined>();
    piSession.isCompacting = true;
    piSession.isStreaming = streaming;
    piSession.waitForIdle = vi.fn(() =>
      piSession.isCompacting || piSession.isStreaming ? idle.promise : Promise.resolve(undefined)
    );
    return () => {
      piSession.isCompacting = false;
      piSession.isStreaming = false;
      idle.resolve(undefined);
    };
  }

  it('轮次收束后压缩进行中收到 prompt：等压完再按新轮 prompt，不报错', async () => {
    const { events, supervisor, piSession } = await spawnParent();
    const finish = holdCompaction(piSession);
    supervisor.handleCommand({
      type: 'prompt',
      deliveryId: 'd-1797',
      identity: parent,
      text: 'queued',
    });
    await settle();
    expect(piSession.prompt).not.toHaveBeenCalled();

    finish();
    await vi.waitFor(() =>
      expect(piSession.prompt).toHaveBeenCalledWith(
        'queued',
        expect.objectContaining({ streamingBehavior: 'followUp' })
      )
    );
    expect(events.some((event) => event.type === 'turn-failed')).toBe(false);
  });

  it('pi 自动压缩超过僵尸时限：继续等压完，不按僵尸轮失败', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const { events, supervisor, piSession } = await spawnParent();
      const finish = holdCompaction(piSession, true);
      supervisor.handleCommand({
        type: 'prompt',
        deliveryId: 'd-1816',
        identity: parent,
        text: 'queued',
      });
      await vi.advanceTimersByTimeAsync(30_000);
      expect(events.some((event) => event.type === 'turn-failed')).toBe(false);
      expect(piSession.prompt).not.toHaveBeenCalled();

      finish();
      await vi.advanceTimersByTimeAsync(10);
      expect(piSession.prompt).toHaveBeenCalledWith(
        'queued',
        expect.objectContaining({ streamingBehavior: 'followUp' })
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('空闲后下一个宏任务才启动的记忆压缩：新轮让一拍复查，等压完再发', async () => {
    const { supervisor, piSession } = await spawnParent();
    const idle = Promise.withResolvers<undefined>();
    piSession.isStreaming = true;
    piSession.waitForIdle = vi.fn(async () => {
      if (piSession.isCompacting) return idle.promise;
      // agent_settled：扩展用 setTimeout(0) 延后触发压缩，空闲等待者先被唤醒
      piSession.isStreaming = false;
      setTimeout(() => {
        piSession.isCompacting = true;
      }, 0);
      return undefined;
    });
    supervisor.handleCommand({
      type: 'prompt',
      deliveryId: 'd-1845',
      identity: parent,
      text: 'after abort',
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(piSession.prompt).not.toHaveBeenCalled();

    piSession.isCompacting = false;
    idle.resolve(undefined);
    await vi.waitFor(() =>
      expect(piSession.prompt).toHaveBeenCalledWith(
        'after abort',
        expect.objectContaining({ streamingBehavior: 'followUp' })
      )
    );
  });

  it('重试倒计时中 abort：pi 不再发 agent_end，按失败收口并放弃排队压缩', async () => {
    const { events, supervisor, piSession } = await spawnParent();
    piSession.emit({ type: 'agent_start' });
    supervisor.handleCommand({ type: 'compact', identity: parent });
    await settle();
    piSession.isRetrying = true;
    events.length = 0;

    supervisor.handleCommand({ type: 'abort', identity: parent });
    await settle();

    expect(piSession.abort).toHaveBeenCalled();
    expect(events.some((event) => event.type === 'turn-failed')).toBe(true);
    expect(
      events.some(
        (event) => event.type === 'compaction' && event.state === 'end' && event.abandoned
      )
    ).toBe(true);
  });

  describe('乐观回显投递回执 delivery-settled', () => {
    async function spawned() {
      const events: AgentWorkerEvent[] = [];
      const supervisor = new SessionSupervisor({
        emit: (event) => events.push(event),
        agentDir: '/tmp/agent',
        sessionDir: mkdtempSync(path.join(tmpdir(), 'enso-dispatch-')),
      });
      supervisor.handleCommand({
        type: 'spawn-parent',
        identity: parent,
        cwd: '/workspace',
        model,
      });
      await waitFor(events, 'parent-ready');
      const piSession = mocks.sessions[0] as ReturnType<typeof session>;
      // 真实 pi 的 prompt 整轮跑完才 resolve，user 消息在此之前上屏
      piSession.prompt.mockImplementation(() => new Promise<undefined>(() => {}));
      const userMessage = (text: string) =>
        piSession.emit({
          type: 'message_start',
          message: { role: 'user', content: [{ type: 'text', text }], timestamp: 1 },
        });
      const settled = () =>
        events.flatMap((event) => (event.type === 'delivery-settled' ? [event.deliveryId] : []));
      return { events, supervisor, piSession, userMessage, settled };
    }

    it('Bot 插话到达时 worker 已空闲，回退 Main 排队而不滞留 pi', async () => {
      const { events, supervisor, piSession } = await spawned();
      supervisor.handleCommand({
        type: 'steer',
        identity: parent,
        text: 'late',
        deliveryId: 's',
        activeOnly: true,
      } as AgentCommand);
      await settle();
      expect(piSession.steer).not.toHaveBeenCalled();
      expect(piSession.prompt).not.toHaveBeenCalled();
      expect(events).toContainEqual(
        expect.objectContaining({ type: 'delivery-deferred', deliveryId: 's' })
      );
      await supervisor.shutdown();
    });

    it('Bot 插话在异步 input hook 后转空闲，不偷开新轮且拒收标记不串号', async () => {
      const { events, supervisor, piSession, userMessage, settled } = await spawned();
      piSession.isStreaming = true;
      const gate = Promise.withResolvers<void>();
      piSession.steer.mockImplementationOnce(async function (this: typeof piSession, text) {
        await gate.promise;
        await this._queueSteer(text);
        return 'queued';
      });
      supervisor.handleCommand({
        type: 'steer',
        identity: parent,
        text: 'late',
        deliveryId: 's',
        activeOnly: true,
      } as AgentCommand);
      await settle();
      piSession.isStreaming = false;
      gate.resolve();
      await settle();
      expect(events).toContainEqual(
        expect.objectContaining({ type: 'delivery-deferred', deliveryId: 's' })
      );
      expect(settled()).toEqual([]);
      supervisor.handleCommand({ type: 'prompt', identity: parent, text: 'next', deliveryId: 'p' });
      await settle();
      userMessage('next');
      expect(settled()).toEqual(['p']);
      await supervisor.shutdown();
    });

    it('同一边界排队的插话按批送达', async () => {
      const { supervisor, piSession } = await spawned();
      expect((piSession.agent as { steeringMode?: string }).steeringMode).toBe('all');
      await supervisor.shutdown();
    });

    it('用户插话未读时可撤回：只移出本条并回执 delivery-rejected，已读后撤回无效', async () => {
      const { events, supervisor, piSession, userMessage, settled } = await spawned();
      piSession.isStreaming = true;
      supervisor.handleCommand({ type: 'steer', identity: parent, text: 'a', deliveryId: 'a' });
      supervisor.handleCommand({ type: 'steer', identity: parent, text: 'b', deliveryId: 'b' });
      await settle();
      expect(piSession.getSteeringMessages()).toEqual(['a', 'b']);
      supervisor.handleCommand({ type: 'withdraw-steer', identity: parent, deliveryId: 'a' });
      await settle();
      expect(piSession.getSteeringMessages()).toEqual(['b']);
      expect(events.filter((event) => event.type === 'delivery-rejected')).toEqual([
        expect.objectContaining({ deliveryId: 'a' }),
      ]);
      // 撤回的投递不再占回执队列：下一条上屏的 user 消息结算给 b
      userMessage('b');
      expect(settled()).toEqual(['b']);
      supervisor.handleCommand({ type: 'withdraw-steer', identity: parent, deliveryId: 'b' });
      supervisor.handleCommand({ type: 'withdraw-steer', identity: parent, deliveryId: 'zz' });
      await settle();
      expect(events.filter((event) => event.type === 'delivery-rejected')).toHaveLength(1);
      await supervisor.shutdown();
    });

    function pendingApproval(supervisor: SessionSupervisor) {
      const gate = (
        supervisor as unknown as { sessions: Map<string, { gate: ApprovalGate }> }
      ).sessions.get(parent.sessionId)!.gate;
      const denied = vi.fn();
      gate.ask('bash', 'command', 'git push', undefined, 'call-1').catch(denied);
      return { gate, denied };
    }

    it('待审批时只有用户点名重定向的插话才拒绝审批；代理/秘书/竞态的普通插话不替用户拒绝', async () => {
      const { supervisor, piSession } = await spawned();
      piSession.isStreaming = true;
      const { gate, denied } = pendingApproval(supervisor);
      supervisor.handleCommand({ type: 'steer', identity: parent, text: 'status?' });
      supervisor.handleCommand({
        type: 'steer',
        identity: parent,
        text: 'secretary note',
        deliveryId: 's0',
      });
      await settle();
      expect(piSession.getSteeringMessages()).toEqual(['status?', 'secretary note']);
      expect(gate.hasPendingApprovals()).toBe(true);
      expect(denied).not.toHaveBeenCalled();

      supervisor.handleCommand({
        type: 'steer',
        identity: parent,
        text: 'open a PR instead',
        deliveryId: 's1',
        redirectApprovals: true,
      });
      await settle();
      expect(gate.hasPendingApprovals()).toBe(false);
      expect(String(denied.mock.calls[0]?.[0])).toContain('open a PR instead');
      await supervisor.shutdown();
    });

    it('重定向先入队再拒绝审批：被拒的工具返回时后续工具已能看到插话；入队失败则审批保持待处理', async () => {
      const { supervisor, piSession } = await spawned();
      piSession.isStreaming = true;
      const { gate, denied } = pendingApproval(supervisor);
      piSession.steer.mockRejectedValueOnce(new Error('cannot queue'));
      supervisor.handleCommand({
        type: 'steer',
        identity: parent,
        text: 'lost',
        deliveryId: 's1',
        redirectApprovals: true,
      });
      await settle();
      expect(piSession.getSteeringMessages()).toEqual([]);
      expect(gate.hasPendingApprovals()).toBe(true);

      let queuedAtDenial: readonly string[] | undefined;
      denied.mockImplementation(() => {
        queuedAtDenial = [...piSession.getSteeringMessages()];
      });
      supervisor.handleCommand({
        type: 'steer',
        identity: parent,
        text: 'kept',
        deliveryId: 's2',
        redirectApprovals: true,
      });
      await settle();
      expect(queuedAtDenial).toEqual(['kept']);
      await supervisor.shutdown();
    });

    it('Bot 已入队但结算前未消费时只移除本条，并交回 Main', async () => {
      const { events, supervisor, piSession } = await spawned();
      piSession.isStreaming = true;
      await piSession.steer('ordinary');
      supervisor.handleCommand({
        type: 'steer',
        identity: parent,
        text: 'guarded',
        deliveryId: 's',
        activeOnly: true,
      });
      await settle();
      expect(piSession.getSteeringMessages()).toEqual(['ordinary', 'guarded']);
      piSession.isStreaming = false;
      piSession.emit({ type: 'agent_settled' });
      expect(events.filter((event) => event.type === 'delivery-deferred')).toEqual([
        expect.objectContaining({ deliveryId: 's' }),
      ]);
      expect(piSession.getSteeringMessages()).toEqual(['ordinary']);
      piSession.emit({ type: 'agent_settled' });
      expect(events.filter((event) => event.type === 'delivery-deferred')).toHaveLength(1);
      await supervisor.shutdown();
    });

    it.each(['started', 'queued', 'handled', undefined] as const)(
      'prompt 抛错时，仅 preflightResult 从未回调才视为拒收并允许撤回（disposition=%s）',
      async (disposition) => {
        const { events, supervisor, piSession, userMessage } = await spawned();
        piSession.prompt.mockImplementationOnce(async (_text, options) => {
          if (disposition !== undefined) options?.preflightResult?.(disposition);
          if (disposition === 'started' || disposition === 'queued') userMessage('hi');
          throw new Error('send failed');
        });
        supervisor.handleCommand({
          type: 'prompt',
          identity: parent,
          text: 'hi',
          deliveryId: 'd1',
        });
        await settle();
        expect(events.filter((event) => event.type === 'delivery-rejected')).toEqual(
          disposition === undefined
            ? [expect.objectContaining({ identity: parent, deliveryId: 'd1' })]
            : []
        );
        await supervisor.shutdown();
      }
    );

    it('预检拒收：先发本轮失败终态，拒收回执最后到——收到回执即让出会话的消费者不会把失败记到下一条头上', async () => {
      const { events, supervisor, piSession } = await spawned();
      piSession.prompt.mockImplementationOnce(async () => {
        throw new Error('No API key');
      });
      supervisor.handleCommand({ type: 'prompt', identity: parent, text: 'hi', deliveryId: 'd1' });
      await settle();
      expect(
        events.flatMap((event) =>
          event.type === 'delivery-rejected' || event.type === 'turn-failed'
            ? [event.type]
            : event.type === 'status' && event.status === 'failed'
              ? ['failed']
              : []
        )
      ).toEqual(['failed', 'turn-failed', 'delivery-rejected']);
      await supervisor.shutdown();
    });

    it('活轮中预检拒收：这条本该排在活轮之后，只回执，不把活轮打成失败', async () => {
      const { events, supervisor, piSession } = await spawned();
      piSession.isStreaming = true;
      piSession.emit({ type: 'agent_start' });
      await settle();
      piSession.prompt.mockImplementationOnce(async () => {
        throw new Error('No API key');
      });
      supervisor.handleCommand({ type: 'prompt', identity: parent, text: 'hi', deliveryId: 'd1' });
      await settle();
      expect(
        events.flatMap((event) =>
          event.type === 'delivery-rejected' || event.type === 'turn-failed'
            ? [event.type]
            : event.type === 'status'
              ? [event.status]
              : []
        )
      ).toEqual(['idle', 'running', 'delivery-rejected']);
      await supervisor.shutdown();
    });

    it('prompt 的 user 消息上屏后回执 deliveryId，且排在该 upsert 之后', async () => {
      const { events, supervisor, userMessage } = await spawned();
      supervisor.handleCommand({ type: 'prompt', identity: parent, text: 'hi', deliveryId: 'd1' });
      await settle();
      userMessage('pi 改写后的 hi');
      const upsert = events.findIndex(
        (event) => event.type === 'message-upsert' && event.message.role === 'user'
      );
      const receipt = events.findIndex((event) => event.type === 'delivery-settled');
      expect(upsert).toBeGreaterThan(-1);
      expect(receipt).toBeGreaterThan(upsert);
      expect(events[receipt]).toMatchObject({ identity: parent, deliveryId: 'd1' });
      await supervisor.shutdown();
    });

    it('新 prompt 的 user 消息先于滞留的 steer；无 id 的投递占位不串号', async () => {
      const { supervisor, piSession, userMessage, settled } = await spawned();
      piSession.isStreaming = true;
      piSession.emit({ type: 'agent_start' });
      await settle();
      supervisor.handleCommand({ type: 'steer', identity: parent, text: 'late', deliveryId: 's1' });
      supervisor.handleCommand({ type: 'steer', identity: parent, text: 'phone' });
      await settle();
      piSession.isStreaming = false;
      piSession.emit({ type: 'agent_end', messages: [] });
      await settle();
      supervisor.handleCommand({ type: 'prompt', identity: parent, text: 'new', deliveryId: 'p1' });
      await settle();
      userMessage('new');
      userMessage('late');
      userMessage('phone');
      expect(settled()).toEqual(['p1', 's1']);
      await supervisor.shutdown();
    });

    it('pi 拒收的 steer 不占队列位', async () => {
      const { supervisor, piSession, userMessage, settled } = await spawned();
      piSession.isStreaming = true;
      piSession.emit({ type: 'agent_start' });
      await settle();
      piSession.steer.mockRejectedValueOnce(new Error('boom'));
      supervisor.handleCommand({ type: 'steer', identity: parent, text: 'bad', deliveryId: 's1' });
      await settle();
      supervisor.handleCommand({ type: 'steer', identity: parent, text: 'ok', deliveryId: 's2' });
      await settle();
      userMessage('ok');
      expect(settled()).toEqual(['s2']);
      await supervisor.shutdown();
    });

    it('用户插话后把本会话前台命令转后台；拒收的插话不转；tool-background 按调用 id 转', async () => {
      const { supervisor, piSession } = await spawned();
      piSession.isStreaming = true;
      piSession.emit({ type: 'agent_start' });
      await settle();
      const bg = (supervisor as unknown as { bgTasks: BackgroundTaskManager }).bgTasks;
      const all = vi.spyOn(bg, 'backgroundAllForeground');
      const one = vi.spyOn(bg, 'backgroundForeground');
      piSession.steer.mockRejectedValueOnce(new Error('boom'));
      supervisor.handleCommand({ type: 'steer', identity: parent, text: 'bad' });
      await settle();
      expect(all).not.toHaveBeenCalled();

      supervisor.handleCommand({ type: 'steer', identity: parent, text: 'hey' });
      await settle();
      expect(all).toHaveBeenCalledWith(parent.sessionId, 'steer');

      supervisor.handleCommand({ type: 'tool-background', identity: parent, toolCallId: 'call-1' });
      await settle();
      expect(one).toHaveBeenCalledWith(parent.sessionId, 'call-1', 'user');
      await supervisor.shutdown();
    });

    it('pi input hook 已处理的 steer 不占队列位', async () => {
      const { supervisor, piSession, userMessage, settled } = await spawned();
      piSession.isStreaming = true;
      piSession.emit({ type: 'agent_start' });
      await settle();
      piSession.steer.mockResolvedValueOnce('handled');
      supervisor.handleCommand({
        type: 'steer',
        identity: parent,
        text: 'consumed',
        deliveryId: 's1',
      });
      await settle();
      supervisor.handleCommand({
        type: 'steer',
        identity: parent,
        text: 'queued',
        deliveryId: 's2',
      });
      await settle();
      userMessage('queued');
      expect(settled()).toEqual(['s2']);
      await supervisor.shutdown();
    });
  });

  it('worker 中不存在的会话收到 prompt：发 parent-rejected 而非静默丢弃', async () => {
    const events: AgentWorkerEvent[] = [];
    const supervisor = new SessionSupervisor({
      emit: (event) => events.push(event),
      agentDir: '/tmp/agent',
      sessionDir: mkdtempSync(path.join(tmpdir(), 'enso-dispatch-')),
    });
    supervisor.handleCommand({
      type: 'prompt',
      deliveryId: 'd-2125',
      identity: parent,
      text: 'hello',
    });
    await settle();
    const rejected = events.find((event) => event.type === 'parent-rejected');
    expect(rejected).toMatchObject({ identity: parent, seq: 0 });
    expect((rejected as { reason: string }).reason).toContain('parent');

    supervisor.handleCommand({
      type: 'prompt',
      deliveryId: 'd-2131',
      identity: child,
      text: 'hello',
    });
    await settle();
    expect(events.find((event) => event.type === 'child-rejected')).toMatchObject({
      identity: child,
      seq: 0,
    });
  });

  it('dismiss-coworker 遥控解雇 worker 直雇 coworker：exact 父代执行，旧代拒绝', async () => {
    // 双形状过渡命令：工具直雇 coworker 不在 Main sessions 索引，
    // Main 只能按 parent.coworkers 映射发裸 id；worker 侧以 exact 父代为门。
    const events: AgentWorkerEvent[] = [];
    const supervisor = new SessionSupervisor({
      emit: (event) => events.push(event),
      agentDir: '/tmp/agent',
      sessionDir: mkdtempSync(path.join(tmpdir(), 'enso-dispatch-')),
    });
    supervisor.handleCommand({
      type: 'spawn-parent',
      identity: parent,
      cwd: '/workspace',
      model,
    });
    await settle();

    // 旧代拒绝：不得发出 dismissed 回流（否则旧命令能解雇新代的 coworker）
    supervisor.handleCommand({
      type: 'dismiss-coworker',
      parent: { sessionId: parent.sessionId, generation: 'stale-generation' },
      coworkerId: 'parent::cw-bob',
    });
    await settle();
    expect(
      events.some(
        (event) =>
          event.type === 'coworker-update' &&
          (event as { coworker: { status: string } }).coworker.status === 'dismissed'
      )
    ).toBe(false);

    supervisor.handleCommand({
      type: 'dismiss-coworker',
      parent,
      coworkerId: 'parent::cw-bob',
    });
    await settle();
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'coworker-update',
        identity: parent,
        coworker: expect.objectContaining({ id: 'parent::cw-bob', status: 'dismissed' }),
      })
    );
  });

  it('resume-coworker 恢复工具直雇 coworker；容量对 resume 豁免，新雇仍卡上限', async () => {
    const events: AgentWorkerEvent[] = [];
    const supervisor = new SessionSupervisor({
      emit: (event) => events.push(event),
      agentDir: '/tmp/agent',
      sessionDir: mkdtempSync(path.join(tmpdir(), 'enso-dispatch-')),
    });
    supervisor.handleCommand({
      type: 'spawn-parent',
      identity: parent,
      cwd: '/workspace',
      model,
    });
    await waitFor(events, 'parent-ready');

    // 用 resume 灌满 5 个（上限）：若容量对 resume 不豁免，第 6 个就进不来
    for (const name of ['a', 'b', 'c', 'd', 'e']) {
      supervisor.handleCommand({
        type: 'resume-coworker',
        parent,
        coworkerId: `parent::cw-${name}`,
        name,
        resumeFile: `/tmp/coworker-${name}.jsonl`,
      });
    }
    await settleUntil(
      () =>
        events.filter(
          (event) =>
            event.type === 'coworker-update' &&
            (event as { coworker: { status: string } }).coworker.status !== 'dismissed'
        ).length >= 5
    );
    const resumed = events.filter(
      (event) =>
        event.type === 'coworker-update' &&
        (event as { coworker: { status: string } }).coworker.status !== 'dismissed'
    );
    expect(resumed).toHaveLength(5);
    expect(resumed[0]).toMatchObject({ coworker: { id: 'parent::cw-a', name: 'a' } });

    // typed child 带 resumeFile：容量已满仍允许恢复（恢复量受关机前存量约束，不是疯雇）
    const typedChild = {
      sessionId: 'parent::cw-typed',
      generation: '88888888-8888-4888-8888-888888888888',
      parent,
      instanceId: '99999999-9999-4999-8999-999999999999',
      instanceName: 'Scout-99999999',
      typeKey: 'builtin:scout' as const,
    };
    const scoutConfig = {
      typeKey: 'builtin:scout' as const,
      displayName: 'Scout',
      description: 'Read-only scout',
      spawnSpecId: 'spawn-scout-resume',
      systemPrompt: 'scout role',
      model,
      tools: 'readonly' as const,
      skillPaths: [],
      skillBindingIds: [],
      mcpServers: [],
      mcpBindingIds: [],
      systemPromptHash: 'scout-hash',
    };
    supervisor.handleCommand({
      type: 'spawn-child',
      identity: typedChild,
      cwd: '/workspace',
      config: scoutConfig,
      resumeFile: '/tmp/typed.jsonl',
    });
    await settle();
    expect(events).toContainEqual(
      expect.objectContaining({ type: 'child-ready', identity: typedChild })
    );

    // 新雇（无 resumeFile）在满员时仍被拒：豁免只给 resume
    const overflow = {
      ...typedChild,
      sessionId: 'parent::cw-overflow',
      generation: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      instanceId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      instanceName: 'Scout-bbbbbbbb',
    };
    supervisor.handleCommand({
      type: 'spawn-child',
      identity: overflow,
      cwd: '/workspace',
      config: { ...scoutConfig, spawnSpecId: 'spawn-scout-overflow' },
    });
    await settle();
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'child-rejected',
        identity: overflow,
        reason: expect.stringContaining('coworker limit'),
      })
    );
  });

  it('set-max-active-coworkers 把新雇上限改成 1', async () => {
    const events: AgentWorkerEvent[] = [];
    const supervisor = new SessionSupervisor({
      emit: (event) => events.push(event),
      agentDir: '/tmp/agent',
      sessionDir: mkdtempSync(path.join(tmpdir(), 'enso-dispatch-')),
    });
    supervisor.handleCommand({
      type: 'spawn-parent',
      identity: parent,
      cwd: '/workspace',
      model,
    });
    await waitFor(events, 'parent-ready');
    supervisor.handleCommand({ type: 'set-max-active-coworkers', limit: 1 });

    const first = {
      sessionId: 'parent::cw-first',
      generation: '88888888-8888-4888-8888-888888888888',
      parent,
      instanceId: '99999999-9999-4999-8999-999999999999',
      instanceName: 'Scout-99999999',
      typeKey: 'builtin:scout' as const,
    };
    const scoutConfig = {
      typeKey: 'builtin:scout' as const,
      displayName: 'Scout',
      description: 'Read-only scout',
      spawnSpecId: 'spawn-scout-first',
      systemPrompt: 'scout role',
      model,
      tools: 'readonly' as const,
      skillPaths: [],
      skillBindingIds: [],
      mcpServers: [],
      mcpBindingIds: [],
      systemPromptHash: 'scout-hash',
    };
    supervisor.handleCommand({
      type: 'spawn-child',
      identity: first,
      cwd: '/workspace',
      config: scoutConfig,
    });
    await settle();
    expect(events).toContainEqual(
      expect.objectContaining({ type: 'child-ready', identity: first })
    );

    const second = {
      ...first,
      sessionId: 'parent::cw-second',
      generation: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      instanceId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      instanceName: 'Scout-bbbbbbbb',
    };
    supervisor.handleCommand({
      type: 'spawn-child',
      identity: second,
      cwd: '/workspace',
      config: { ...scoutConfig, spawnSpecId: 'spawn-scout-second' },
    });
    await settle();
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'child-rejected',
        identity: second,
        reason: expect.stringContaining('coworker limit reached (1 active)'),
      })
    );
  });

  it('rejects an ordinary exact profile when a configured MCP fails to establish', async () => {
    const events: AgentWorkerEvent[] = [];
    const supervisor = new SessionSupervisor({
      emit: (event) => events.push(event),
      agentDir: '/tmp/agent',
      sessionDir: mkdtempSync(path.join(tmpdir(), 'enso-dispatch-')),
    });
    supervisor.handleCommand({
      type: 'spawn-parent',
      identity: parent,
      cwd: '/workspace',
      model,
    });
    await waitFor(events, 'parent-ready');
    const identity = {
      sessionId: 'parent::cw-mcp',
      generation: '66666666-6666-4666-8666-666666666666',
      parent,
      instanceId: '77777777-7777-4777-8777-777777777777',
      instanceName: 'Mcp-77777777',
      typeKey: 'builtin:worker' as const,
    };
    supervisor.handleCommand({
      type: 'spawn-child',
      identity,
      cwd: '/workspace',
      config: {
        typeKey: 'builtin:worker',
        displayName: 'Worker',
        description: 'Worker with MCP',
        spawnSpecId: 'spawn-mcp',
        systemPrompt: 'worker role',
        model,
        tools: 'all',
        skillPaths: [],
        skillBindingIds: [],
        mcpServers: [{ name: 'required', transport: 'stdio', command: 'missing' }],
        mcpBindingIds: ['mcp-binding'],
        systemPromptHash: 'mcp-hash',
      },
    });
    await waitFor(events, 'child-rejected');
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'child-rejected',
        identity,
        reason: expect.stringContaining('MCP resource failed to establish'),
      })
    );
    expect(mocks.createAgentSession).toHaveBeenCalledTimes(1);
  });

  describe('活轮里的 prompt 投递', () => {
    /** pi 在 input hook 之后才判忙，这里复刻它的拒收口径 */
    const alreadyProcessing = () =>
      new Error(
        "Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message."
      );
    const promptOptions = (piSession: ReturnType<typeof session>, call = 0) =>
      (piSession.prompt.mock.calls[call] as unknown[] | undefined)?.[1] as
        | { streamingBehavior?: string }
        | undefined;
    const failed = (events: AgentWorkerEvent[]) =>
      events.some(
        (event) =>
          event.type === 'turn-failed' || (event.type === 'status' && event.status === 'failed')
      );

    it('空闲会话的 prompt 也带 followUp：不先判状态再投，避免竞态', async () => {
      const { supervisor, piSession } = await spawnParent();
      supervisor.handleCommand({ type: 'prompt', identity: parent, text: 'hi', deliveryId: 'd1' });
      await settle();
      expect(promptOptions(piSession)).toMatchObject({ streamingBehavior: 'followUp' });
      await supervisor.shutdown();
    });

    it('处理中的排队消息走 followUp，不插话也不报错', async () => {
      const { events, supervisor, piSession } = await spawnParent();
      piSession.emit({ type: 'agent_start' });
      supervisor.handleCommand({
        type: 'prompt',
        identity: parent,
        text: 'queued',
        deliveryId: 'd1',
      });
      await settle();
      expect(piSession.steer).not.toHaveBeenCalled();
      expect(promptOptions(piSession)).toMatchObject({ streamingBehavior: 'followUp' });
      expect(failed(events)).toBe(false);
      await supervisor.shutdown();
    });

    it('投递撞上 already processing：改用 followUp 重投，会话不进 error', async () => {
      const { events, supervisor, piSession } = await spawnParent();
      piSession.prompt.mockRejectedValueOnce(alreadyProcessing());
      supervisor.handleCommand({ type: 'prompt', identity: parent, text: 'hi', deliveryId: 'd1' });
      await vi.waitFor(() => expect(piSession.prompt).toHaveBeenCalledTimes(2));
      expect(promptOptions(piSession, 1)).toMatchObject({ streamingBehavior: 'followUp' });
      expect(failed(events)).toBe(false);
      expect(events.some((event) => event.type === 'delivery-rejected')).toBe(false);
      await supervisor.shutdown();
    });

    it('重投仍被拒：只回执 delivery-rejected，不推 failed、不标 error', async () => {
      const { events, supervisor, piSession } = await spawnParent();
      piSession.prompt.mockRejectedValue(alreadyProcessing());
      supervisor.handleCommand({ type: 'prompt', identity: parent, text: 'hi', deliveryId: 'd1' });
      await vi.waitFor(() =>
        expect(events.some((event) => event.type === 'delivery-rejected')).toBe(true)
      );
      expect(events.filter((event) => event.type === 'delivery-rejected')).toEqual([
        expect.objectContaining({ deliveryId: 'd1' }),
      ]);
      expect(failed(events)).toBe(false);
      await supervisor.shutdown();
    });

    it('goal-continuation 在处理中排队，不与活轮撞车', async () => {
      const { events, supervisor, piSession } = await spawnParent();
      piSession.emit({ type: 'agent_start' });
      supervisor.handleCommand({
        type: 'prompt',
        identity: parent,
        text: '<goal-continuation>\nSession goal: ship it\n</goal-continuation>',
        deliveryId: 'g1',
      });
      await settle();
      expect(promptOptions(piSession)).toMatchObject({ streamingBehavior: 'followUp' });
      expect(failed(events)).toBe(false);
      await supervisor.shutdown();
    });

    it('处理中的 steer 仍走 steer 通道', async () => {
      const { supervisor, piSession } = await spawnParent();
      piSession.isStreaming = true;
      supervisor.handleCommand({ type: 'steer', identity: parent, text: 'now', deliveryId: 's1' });
      await settle();
      expect(piSession.steer).toHaveBeenCalledTimes(1);
      expect(piSession.prompt).not.toHaveBeenCalled();
      await supervisor.shutdown();
    });
  });
});

describe('SessionSupervisor idle eviction', () => {
  beforeEach(() => {
    mocks.sessions.length = 0;
    mocks.managers.length = 0;
    mocks.createAgentSession.mockReset();
    rmSync(path.join(tmpdir(), 'enso-dispatch-sessions'), { recursive: true, force: true });
    mocks.mcpToolsFor.mockReset().mockResolvedValue([]);
    mocks.createAgentSession.mockImplementation(async (options: Record<string, unknown>) => ({
      session: session(options),
    }));
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
  });

  it('releases an idle unpinned parent after the TTL and keeps the pinned one', async () => {
    const events: AgentWorkerEvent[] = [];
    const supervisor = new SessionSupervisor({
      emit: (event) => events.push(event),
      agentDir: '/tmp/agent',
      sessionDir: mkdtempSync(path.join(tmpdir(), 'enso-dispatch-')),
    });
    const other = { sessionId: 'other', generation: '44444444-4444-4444-8444-444444444444' };
    supervisor.handleCommand({ type: 'spawn-parent', identity: parent, cwd: '/w', model });
    supervisor.handleCommand({ type: 'spawn-parent', identity: other, cwd: '/w', model });
    await settleUntil(() => events.filter((event) => event.type === 'parent-ready').length >= 2);
    // 开过回合的会话才受 pin 保护；只预热没发送的会话另有 5 分钟规则
    const otherSession = mocks.sessions[1] as ReturnType<typeof session>;
    otherSession.emit({ type: 'agent_start' });
    otherSession.emit({ type: 'agent_end', messages: [] });
    otherSession.emit({ type: 'agent_settled' });
    supervisor.handleCommand({ type: 'pin-sessions', sessionIds: ['other'] });

    await vi.advanceTimersByTimeAsync(31 * 60_000);
    await settle();

    const ended = events.filter((event) => event.type === 'parent-ended');
    expect(ended).toEqual([
      expect.objectContaining({ type: 'parent-ended', identity: parent, reason: 'evicted' }),
    ]);
    expect((mocks.sessions[0] as ReturnType<typeof session>).dispose).toHaveBeenCalled();
    expect((mocks.sessions[1] as ReturnType<typeof session>).dispose).not.toHaveBeenCalled();
    await supervisor.shutdown();
    vi.useRealTimers();
  });

  it('只预热没发送的会话即使正在查看，空闲 5 分钟也释放，随后上报 worker-idle=true', async () => {
    const events: AgentWorkerEvent[] = [];
    const supervisor = new SessionSupervisor({
      emit: (event) => events.push(event),
      agentDir: '/tmp/agent',
      sessionDir: mkdtempSync(path.join(tmpdir(), 'enso-dispatch-')),
    });
    const idleSignals = () =>
      (events as Array<{ type: string; idle?: boolean }>).filter(
        (event) => event.type === 'worker-idle'
      );
    supervisor.handleCommand({
      type: 'spawn-parent',
      identity: parent,
      cwd: '/w',
      model,
      resumeFile: '/tmp/history.jsonl',
    });
    await waitFor(events, 'parent-ready');
    supervisor.handleCommand({ type: 'pin-sessions', sessionIds: [parent.sessionId] });

    await vi.advanceTimersByTimeAsync(4 * 60_000);
    await settle();
    expect(events.filter((event) => event.type === 'parent-ended')).toEqual([]);
    expect(idleSignals().at(-1)).not.toEqual({ type: 'worker-idle', idle: true });

    await vi.advanceTimersByTimeAsync(2 * 60_000);
    await settleUntil(() => events.some((event) => event.type === 'parent-ended'));
    expect(events.filter((event) => event.type === 'parent-ended')).toEqual([
      expect.objectContaining({ type: 'parent-ended', identity: parent, reason: 'evicted' }),
    ]);
    expect((mocks.sessions[0] as ReturnType<typeof session>).dispose).toHaveBeenCalled();
    await settleUntil(() => idleSignals().at(-1)?.idle === true);
    expect(idleSignals().at(-1)).toEqual({ type: 'worker-idle', idle: true });
    await supervisor.shutdown();
    vi.useRealTimers();
  });

  it('开过回合的会话正在查看时不被回收', async () => {
    const events: AgentWorkerEvent[] = [];
    const supervisor = new SessionSupervisor({
      emit: (event) => events.push(event),
      agentDir: '/tmp/agent',
      sessionDir: mkdtempSync(path.join(tmpdir(), 'enso-dispatch-')),
    });
    supervisor.handleCommand({
      type: 'spawn-parent',
      identity: parent,
      cwd: '/w',
      model,
      resumeFile: '/tmp/history.jsonl',
    });
    await waitFor(events, 'parent-ready');
    supervisor.handleCommand({ type: 'pin-sessions', sessionIds: [parent.sessionId] });
    const parentSession = mocks.sessions[0] as ReturnType<typeof session>;
    parentSession.emit({ type: 'agent_start' });
    parentSession.emit({ type: 'agent_end', messages: [] });
    parentSession.emit({ type: 'agent_settled' });

    await vi.advanceTimersByTimeAsync(31 * 60_000);
    await settle();
    expect(events.filter((event) => event.type === 'parent-ended')).toEqual([]);
    expect(parentSession.dispose).not.toHaveBeenCalled();
    await supervisor.shutdown();
    vi.useRealTimers();
  });

  it('串行门里排着 prompt 时本轮跳过回收，prompt 照常送达', async () => {
    const events: AgentWorkerEvent[] = [];
    const supervisor = new SessionSupervisor({
      emit: (event) => events.push(event),
      agentDir: '/tmp/agent',
      sessionDir: mkdtempSync(path.join(tmpdir(), 'enso-dispatch-')),
    });
    supervisor.handleCommand({ type: 'spawn-parent', identity: parent, cwd: '/w', model });
    await waitFor(events, 'parent-ready');
    const internals = supervisor as unknown as {
      gate: { run(key: string, task: () => Promise<unknown>): Promise<unknown> };
      sessions: Map<string, { lastActivityAt: number }>;
      evictIdleSessions(): void;
    };
    const hold = Promise.withResolvers<void>();
    void internals.gate.run(parent.sessionId, () => hold.promise);
    const managed = internals.sessions.get(parent.sessionId)!;
    managed.lastActivityAt = Date.now() - 31 * 60_000;
    internals.evictIdleSessions();
    supervisor.handleCommand({
      type: 'prompt',
      deliveryId: 'd-2560',
      identity: parent,
      text: 'queued',
    });
    // 排除 lastActivityAt 刷新的影响，只验证「队列里有待处理命令」这一条
    managed.lastActivityAt = Date.now() - 31 * 60_000;
    hold.resolve();
    const current = mocks.sessions[0] as ReturnType<typeof session>;
    await settleUntil(() => current.prompt.mock.calls.length > 0);
    expect(current.prompt).toHaveBeenCalled();
    expect(events.filter((event) => event.type === 'parent-ended')).toEqual([]);
    expect(events.filter((event) => event.type === 'parent-rejected')).toEqual([]);
    await supervisor.shutdown();
    vi.useRealTimers();
  });

  it('a running turn resets the idle clock', async () => {
    const events: AgentWorkerEvent[] = [];
    const supervisor = new SessionSupervisor({
      emit: (event) => events.push(event),
      agentDir: '/tmp/agent',
      sessionDir: mkdtempSync(path.join(tmpdir(), 'enso-dispatch-')),
    });
    supervisor.handleCommand({ type: 'spawn-parent', identity: parent, cwd: '/w', model });
    await waitFor(events, 'parent-ready');
    const parentSession = mocks.sessions[0] as ReturnType<typeof session>;
    // 先开一轮：只预热没发送的会话走 5 分钟规则，这里验证的是开过回合之后的 30 分钟时钟
    parentSession.emit({ type: 'agent_start' });
    parentSession.emit({ type: 'agent_end', messages: [] });
    parentSession.emit({ type: 'agent_settled' });

    await vi.advanceTimersByTimeAsync(20 * 60_000);
    parentSession.emit({ type: 'agent_start' });
    parentSession.emit({ type: 'agent_end', messages: [] });
    parentSession.emit({ type: 'agent_settled' });
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    await settle();
    expect(events.filter((event) => event.type === 'parent-ended')).toEqual([]);

    await vi.advanceTimersByTimeAsync(11 * 60_000);
    await settle();
    expect(events.filter((event) => event.type === 'parent-ended')).toHaveLength(1);
    await supervisor.shutdown();
    vi.useRealTimers();
  });

  it('子会话存活期间父会话不被闲置回收（运行中或空闲的子代理都保活，回收会丢失 coworker）', async () => {
    const events: AgentWorkerEvent[] = [];
    const supervisor = new SessionSupervisor({
      emit: (event) => events.push(event),
      agentDir: '/tmp/agent',
      sessionDir: mkdtempSync(path.join(tmpdir(), 'enso-dispatch-')),
    });
    supervisor.handleCommand({ type: 'spawn-parent', identity: parent, cwd: '/w', model });
    await waitFor(events, 'parent-ready');
    supervisor.handleCommand({
      type: 'spawn-child',
      identity: { ...child, typeKey: 'builtin:scout', profileId: undefined },
      cwd: '/w',
      config: {
        typeKey: 'builtin:scout',
        displayName: 'Scout',
        description: 'Read-only scout',
        spawnSpecId: 'spawn-scout',
        systemPrompt: 'scout role',
        model,
        tools: 'readonly',
        skillPaths: [],
        skillBindingIds: [],
        mcpServers: [],
        mcpBindingIds: [],
        systemPromptHash: 'scout-hash',
      },
    });
    await waitFor(events, 'child-ready');

    // 子会话运行中：父会话不被回收
    const childSession = mocks.sessions[1] as ReturnType<typeof session>;
    childSession.emit({ type: 'agent_start' });
    await vi.advanceTimersByTimeAsync(31 * 60_000);
    await settle();
    expect(
      events.filter(
        (event) => event.type === 'parent-ended' && event.identity.sessionId === 'parent'
      )
    ).toEqual([]);

    // 子会话收口并一同空闲超期：子代理仍挂在树上，父会话照样不回收
    childSession.emit({ type: 'agent_end', messages: [] });
    childSession.emit({ type: 'agent_settled' });
    await vi.advanceTimersByTimeAsync(31 * 60_000);
    await settle();
    expect(
      events.filter(
        (event) => event.type === 'parent-ended' && event.identity.sessionId === 'parent'
      )
    ).toEqual([]);
    await supervisor.shutdown();
    vi.useRealTimers();
  });
});

describe('SessionSupervisor custom parent system prompt', () => {
  beforeEach(() => {
    vi.useRealTimers();
    mocks.sessions.length = 0;
    mocks.managers.length = 0;
    mocks.loaderOptions.length = 0;
    mocks.createAgentSession.mockReset();
    mocks.mcpToolsFor.mockReset().mockResolvedValue([]);
    mocks.createAgentSession.mockImplementation(async (options: Record<string, unknown>) => ({
      session: session(options),
    }));
  });

  it('未配置自定义角色时完全沿用 pi 默认提示词组装', async () => {
    const events: AgentWorkerEvent[] = [];
    const supervisor = new SessionSupervisor({
      emit: (event) => events.push(event),
      agentDir: '/tmp/agent',
      sessionDir: mkdtempSync(path.join(tmpdir(), 'enso-dispatch-default-persona-')),
    });
    supervisor.handleCommand({
      type: 'spawn-parent',
      identity: parent,
      cwd: '/workspace',
      model,
    });
    await waitFor(events, 'parent-ready');

    const options = mocks.loaderOptions.at(-1);
    expect(options?.systemPrompt).toBeUndefined();
    expect(options?.systemPromptOverride).toBeUndefined();
    expect(applyCustomPersona(options, DEFAULT_PERSONA_PROMPT)).toBe(DEFAULT_PERSONA_PROMPT);
    await supervisor.shutdown();
  });

  it('路径字面量仅替换开头角色段落，并保留 pi 动态工具与全部后缀', async () => {
    const events: AgentWorkerEvent[] = [];
    const sessionDir = mkdtempSync(path.join(tmpdir(), 'enso-dispatch-literal-system-prompt-'));
    const promptThatLooksLikePath = path.join(sessionDir, 'sensitive.txt');
    writeFileSync(promptThatLooksLikePath, 'sensitive file contents');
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
      systemPrompt: promptThatLooksLikePath,
    } as AgentCommand);
    await waitFor(events, 'parent-ready');

    const options = mocks.loaderOptions.at(-1);
    expect(options?.systemPrompt).toBeUndefined();
    expect(options?.systemPromptOverride).toBeUndefined();
    const suffix = [
      'Available tools:',
      '- dynamic_runtime_tool: Added by pi at runtime',
      '',
      'Guidelines:',
      '- Keep dynamic guidance',
      '',
      '<project_context>project rules</project_context>',
      '',
      'Current working directory: /workspace',
    ].join('\n');
    expect(applyCustomPersona(options, `${DEFAULT_PERSONA_PROMPT}\n\n${suffix}`)).toBe(
      `${promptThatLooksLikePath}\n\n${suffix}`
    );
    await supervisor.shutdown();
    rmSync(sessionDir, { recursive: true, force: true });
  });

  it('自定义角色扩展只挂普通 parent，不进入 typed child', async () => {
    const events: AgentWorkerEvent[] = [];
    const supervisor = new SessionSupervisor({
      emit: (event) => events.push(event),
      agentDir: '/tmp/agent',
      sessionDir: mkdtempSync(path.join(tmpdir(), 'enso-dispatch-system-prompt-')),
    });
    supervisor.handleCommand({
      type: 'spawn-parent',
      identity: parent,
      cwd: '/workspace',
      model,
      systemPrompt: 'custom parent base',
    } as AgentCommand);
    await waitFor(events, 'parent-ready');
    const parentLoader = mocks.loaderOptions.at(-1);
    expect(parentLoader?.systemPromptOverride).toBeUndefined();
    expect(applyCustomPersona(parentLoader, DEFAULT_PERSONA_PROMPT)).toBe('custom parent base');
    // 强制提示词会冻结后续扩展对 systemPromptOptions 的修改，必须最后执行
    const factories = parentLoader?.extensionFactories as Array<{ name?: string }>;
    expect(factories.at(-1)?.name).toBe('custom-persona');

    supervisor.handleCommand({
      type: 'spawn-child',
      identity: {
        sessionId: 'parent::cw-reviewer',
        generation: '44444444-4444-4444-8444-444444444444',
        parent,
        instanceId: '55555555-5555-4555-8555-555555555555',
        instanceName: 'Reviewer-55555555',
        typeKey: 'builtin:reviewer',
      },
      cwd: '/workspace',
      config: {
        typeKey: 'builtin:reviewer',
        displayName: 'Reviewer',
        description: 'Review Agent',
        spawnSpecId: 'spawn-reviewer-system-prompt',
        systemPrompt: 'typed child role prompt',
        model,
        tools: 'readonly',
        skillPaths: [],
        skillBindingIds: [],
        mcpServers: [],
        mcpBindingIds: [],
        systemPromptHash: 'reviewer-hash',
      },
    });
    await settleUntil(() => events.filter((event) => event.type === 'child-ready').length === 2);
    const typedChildLoader = mocks.loaderOptions.at(-1);
    expect(typedChildLoader?.systemPrompt).toBeUndefined();
    expect(applyCustomPersona(typedChildLoader, DEFAULT_PERSONA_PROMPT)).toBe(
      DEFAULT_PERSONA_PROMPT
    );
    await supervisor.shutdown();
  });

  it('清理从未建成的子会话是 no-op，不把父会话标成 failed（#184）', async () => {
    const events: AgentWorkerEvent[] = [];
    const supervisor = new SessionSupervisor({
      emit: (event) => events.push(event),
      agentDir: '/tmp/agent',
      sessionDir: mkdtempSync(path.join(tmpdir(), 'enso-dispatch-dismiss-')),
    });
    supervisor.handleCommand({ type: 'spawn-parent', identity: parent, cwd: '/workspace', model });
    await waitFor(events, 'parent-ready');
    supervisor.handleCommand({ type: 'dismiss-child', parent, child, notify: false });
    for (let i = 0; i < 5; i++) await settle();
    expect(
      events.filter(
        (event) =>
          event.type === 'status' &&
          event.identity.sessionId === parent.sessionId &&
          event.status === 'failed'
      )
    ).toEqual([]);
    // worker 侧已无实体（task 跑完/失败）时仍要回流 dismissed，渲染层才能收掉 tab
    expect(
      events.some(
        (event) =>
          event.type === 'coworker-update' &&
          event.coworker.id === child.sessionId &&
          event.coworker.status === 'dismissed'
      )
    ).toBe(true);
    await supervisor.shutdown();
  });

  it('child 正在创建时收到 dismiss：等该代启动落地后清理，不遗留孤儿 child', async () => {
    const events: AgentWorkerEvent[] = [];
    const supervisor = new SessionSupervisor({
      emit: (event) => events.push(event),
      agentDir: '/tmp/agent',
      sessionDir: mkdtempSync(path.join(tmpdir(), 'enso-dispatch-dismiss-race-')),
    });
    supervisor.handleCommand({ type: 'spawn-parent', identity: parent, cwd: '/workspace', model });
    await waitFor(events, 'parent-ready');
    const paused = Promise.withResolvers<void>();
    let creating = false;
    mocks.createAgentSession.mockImplementationOnce(async (options: Record<string, unknown>) => {
      creating = true;
      await paused.promise;
      return { session: session(options) };
    });
    const identity = { ...child, typeKey: 'builtin:worker' as const };
    supervisor.handleCommand({
      type: 'spawn-child',
      identity,
      cwd: '/workspace',
      config: {
        typeKey: 'builtin:worker',
        displayName: 'Worker',
        description: 'Worker',
        spawnSpecId: 'slow-spawn',
        systemPrompt: 'worker role',
        model,
        tools: 'all',
        skillPaths: [],
        skillBindingIds: [],
        mcpServers: [],
        mcpBindingIds: [],
        systemPromptHash: 'worker-hash',
      },
    });
    try {
      await settleUntil(() => creating);
      expect(creating).toBe(true);
      // Main 等 ready 超时后的清理：此时 worker 还在 await 建会话
      supervisor.handleCommand({ type: 'dismiss-child', parent, child: identity, notify: false });
      await settle();
      paused.resolve();
      await waitFor(events, 'child-ready');
      await settleUntil(() => events.some((event) => event.type === 'child-ended'));
      expect((mocks.sessions[1] as ReturnType<typeof session>).dispose).toHaveBeenCalledOnce();
      expect(events).toContainEqual(
        expect.objectContaining({
          type: 'child-ended',
          identity: expect.objectContaining({ sessionId: child.sessionId }),
        })
      );
      expect(
        events.some(
          (event) =>
            event.type === 'status' &&
            event.identity.sessionId === parent.sessionId &&
            event.status === 'failed'
        )
      ).toBe(false);
    } finally {
      await supervisor.shutdown();
    }
  });

  it('resume-coworker 失败只记日志，不把父会话标成 failed', async () => {
    const events: AgentWorkerEvent[] = [];
    const supervisor = new SessionSupervisor({
      emit: (event) => events.push(event),
      agentDir: '/tmp/agent',
      sessionDir: mkdtempSync(path.join(tmpdir(), 'enso-dispatch-resume-')),
    });
    supervisor.handleCommand({ type: 'spawn-parent', identity: parent, cwd: '/workspace', model });
    await waitFor(events, 'parent-ready');
    const resume = {
      type: 'resume-coworker' as const,
      parent,
      coworkerId: 'parent::cw-a',
      name: 'a',
      resumeFile: '/tmp/coworker-a.jsonl',
    };
    supervisor.handleCommand(resume);
    supervisor.handleCommand(resume);
    for (let i = 0; i < 10; i++) await settle();
    expect(
      events.filter(
        (event) =>
          event.type === 'status' &&
          event.identity.sessionId === parent.sessionId &&
          event.status === 'failed'
      )
    ).toEqual([]);
    await supervisor.shutdown();
  });

  it.each([
    [true, true],
    [false, false],
    [undefined, false],
  ] as const)(
    'Bot 群聊成员会话 botDiscussMode=%s：delegate 说明含讨论接力句 %s，其余工具不变',
    async (botDiscussMode, expected) => {
      const events: AgentWorkerEvent[] = [];
      const supervisor = new SessionSupervisor({
        emit: (event) => events.push(event),
        agentDir: '/tmp/agent',
        sessionDir: mkdtempSync(path.join(tmpdir(), 'enso-dispatch-discuss-')),
      });
      supervisor.handleCommand({
        type: 'spawn-parent',
        identity: parent,
        cwd: '/workspace',
        model,
        botMode: true,
        botGroupTasks: true,
        ...(botDiscussMode === undefined ? {} : { botDiscussMode }),
      } as AgentCommand);
      await waitFor(events, 'parent-ready');
      const options = mocks.createAgentSession.mock.calls.at(-1)?.[0] as {
        customTools: Array<{ name: string; description?: string }>;
      };
      const delegate = options.customTools.find((tool) => tool.name === 'delegate');
      expect(delegate?.description).toContain('Pass taskId');
      expect(delegate?.description?.includes('handle discussion openly in the group')).toBe(
        expected
      );
      expect(options.customTools.map((tool) => tool.name)).toEqual(
        expect.arrayContaining(['check_delegation', 'retry_delegation', 'group_tasks'])
      );
      await supervisor.shutdown();
    }
  );

  it('spawn-child 带 seedContext=prior_reads 仅在首轮注入种子，后续 send 不重复注入；resumeFile 时跳过', async () => {
    const workspace = mkdtempSync(path.join(tmpdir(), 'enso-seed-workspace-'));
    const sessionDir = mkdtempSync(path.join(tmpdir(), 'enso-seed-session-'));
    try {
      const targetFile = path.join(workspace, 'app.ts');
      writeFileSync(targetFile, 'export const answer = 42;\n');

      const events: AgentWorkerEvent[] = [];
      const supervisor = new SessionSupervisor({
        emit: (event) => events.push(event),
        agentDir: '/tmp/agent',
        sessionDir,
      });
      supervisor.handleCommand({ type: 'spawn-parent', identity: parent, cwd: workspace, model });
      await waitFor(events, 'parent-ready');

      const parentSession = mocks.sessions[0] as ReturnType<typeof session>;
      parentSession.messages = [
        { role: 'user', content: 'Keep answer equal to 42 and avoid breaking exports.' },
        {
          role: 'assistant',
          content: [
            { type: 'toolCall', id: 'read-1', name: 'read', arguments: { path: 'app.ts' } },
          ],
        },
        {
          role: 'toolResult',
          toolCallId: 'read-1',
          toolName: 'read',
          content: [{ type: 'text', text: 'export const answer = 42;' }],
        },
      ] as never[];

      const baseChildConfig = {
        typeKey: 'builtin:scout' as const,
        displayName: 'scout',
        description: 'Scout Agent',
        spawnSpecId: 'spawn-scout',
        systemPrompt: 'scout role',
        model,
        tools: 'all' as const,
        skillPaths: [],
        skillBindingIds: [],
        mcpServers: [],
        mcpBindingIds: [],
        systemPromptHash: 'scout-hash',
      };

      supervisor.handleCommand({
        type: 'spawn-child',
        identity: child,
        cwd: workspace,
        config: baseChildConfig,
        seedContext: 'prior_reads',
      });
      await vi.waitFor(() =>
        expect(events.some((event) => event.type === 'child-ready')).toBe(true)
      );
      const childSession = mocks.sessions[1] as ReturnType<typeof session>;

      // 首轮 prompt-child：注入角色提示 + 一次性种子
      supervisor.handleCommand({
        type: 'prompt-child',
        identity: child,
        requestId: 'run-1',
        task: { text: 'implement fix', images: [], fileMentions: [] },
      });
      await vi.waitFor(() => expect(childSession.prompt).toHaveBeenCalledTimes(1));
      const [firstPrompt] = childSession.prompt.mock.calls[0] as [string, unknown];
      expect(firstPrompt).toContain('<role>\nscout role\n</role>');
      expect(firstPrompt).toContain('<parent_context_seed mode="prior_reads">');
      expect(firstPrompt).toContain('export const answer = 42;');
      expect(firstPrompt).toContain('Keep answer equal to 42');
      expect(firstPrompt).toContain('implement fix');

      // 第 2 轮 prompt-child（coworker 后续 send）：绝不重复注入种子，保持缓存前缀稳定
      supervisor.handleCommand({
        type: 'prompt-child',
        identity: child,
        requestId: 'run-2',
        task: { text: 'follow up check', images: [], fileMentions: [] },
      });
      await vi.waitFor(() => expect(childSession.prompt).toHaveBeenCalledTimes(2));
      expect(childSession.prompt.mock.calls[1]).toEqual(['follow up check', undefined]);

      // resumeFile 恢复时跳过种子注入（即使传了 seedContext）
      const resumedChild = {
        ...child,
        sessionId: 'parent::cw-resumed',
        generation: '44444444-4444-4444-8444-444444444444',
        instanceId: '55555555-5555-4555-8555-555555555555',
        instanceName: 'scout-55555555',
      };
      const resumeFile = path.join(sessionDir, 'resumed.jsonl');
      writeFileSync(resumeFile, '{}\n');
      supervisor.handleCommand({
        type: 'spawn-child',
        identity: resumedChild,
        cwd: workspace,
        config: baseChildConfig,
        resumeFile,
        seedContext: 'prior_reads',
      });
      await vi.waitFor(() =>
        expect(events.filter((event) => event.type === 'child-ready')).toHaveLength(2)
      );
      const resumedSession = mocks.sessions[2] as ReturnType<typeof session>;
      supervisor.handleCommand({
        type: 'prompt-child',
        identity: resumedChild,
        requestId: 'run-3',
        task: { text: 'continue after resume', images: [], fileMentions: [] },
      });
      await vi.waitFor(() => expect(resumedSession.prompt).toHaveBeenCalledTimes(1));
      expect(resumedSession.prompt.mock.calls[0]).toEqual(['continue after resume', undefined]);

      await supervisor.shutdown();
    } finally {
      try {
        rmSync(workspace, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
        rmSync(sessionDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {
        // Windows 临时目录句柄释放存在短延迟，忽略清理期 EPERM
      }
    }
  });

  it('跨模型 fork_compact：父会话带 Gemini thoughtSignature + 贴图，OpenAI 子模型首轮收到清洗文本与合规图片', async () => {
    const workspace = mkdtempSync(path.join(tmpdir(), 'enso-cross-model-seed-'));
    const sessionDir = mkdtempSync(path.join(tmpdir(), 'enso-cross-model-session-'));
    try {
      writeFileSync(path.join(workspace, 'worker.ts'), 'export const ok = true;\n');

      const events: AgentWorkerEvent[] = [];
      const supervisor = new SessionSupervisor({
        emit: (event) => events.push(event),
        agentDir: '/tmp/agent',
        sessionDir,
      });
      const geminiParentModel = {
        api: 'google-generative-ai' as const,
        baseUrl: 'https://gemini.test/v1',
        apiKey: 'secret',
        modelId: 'gemini-3-pro',
        settingsProviderId: 'google',
      };
      supervisor.handleCommand({
        type: 'spawn-parent',
        identity: parent,
        cwd: workspace,
        model: geminiParentModel,
      });
      await waitFor(events, 'parent-ready');

      const parentSession = mocks.sessions[0] as ReturnType<typeof session>;
      const pngBase64 = Buffer.from('fake-png-bytes').toString('base64');
      parentSession.messages = [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Inspect screenshot and fix worker.ts' },
            { type: 'image', data: pngBase64, mimeType: 'image/png' },
          ],
        },
        {
          role: 'assistant',
          thoughtSignature: 'gemini-sig-outer',
          content: [
            {
              type: 'thinking',
              thinking: 'GEMINI_HIDDEN_THOUGHT',
              thoughtSignature: 'gemini-sig-inner',
            },
            { type: 'text', text: 'Checked worker.ts; ready to hand off.' },
            {
              type: 'toolCall',
              id: 'call-1',
              name: 'read',
              arguments: { path: 'worker.ts' },
              thoughtSignature: 'gemini-sig-call',
            },
          ],
        },
        {
          role: 'toolResult',
          toolCallId: 'call-1',
          toolName: 'read',
          content: [{ type: 'text', text: 'export const ok = true;' }],
        },
      ] as never[];

      const openAiVisionModel = {
        api: 'openai-responses' as const,
        baseUrl: 'https://openai.test/v1',
        apiKey: 'secret',
        modelId: 'gpt-5-vision',
        settingsProviderId: 'openai',
        input: ['text', 'image'] as ('text' | 'image')[],
      };
      const openAiTextOnlyModel = {
        api: 'openai-responses' as const,
        baseUrl: 'https://openai.test/v1',
        apiKey: 'secret',
        modelId: 'gpt-5-text-only',
        settingsProviderId: 'openai',
        input: ['text'] as ('text' | 'image')[],
      };

      const makeConfig = (childModel: typeof openAiVisionModel | typeof openAiTextOnlyModel) => ({
        typeKey: 'builtin:scout' as const,
        displayName: 'scout',
        description: 'Scout Agent',
        spawnSpecId: 'spawn-scout',
        systemPrompt: 'scout role',
        model: childModel,
        tools: 'all' as const,
        skillPaths: [],
        skillBindingIds: [],
        mcpServers: [],
        mcpBindingIds: [],
        systemPromptHash: 'scout-hash',
      });

      // 1) 支持视觉的 OpenAI 子模型：首轮透传清洗后文本 + 标准 ImageContent
      supervisor.handleCommand({
        type: 'spawn-child',
        identity: child,
        cwd: workspace,
        config: makeConfig(openAiVisionModel),
        seedContext: 'fork_compact',
      });
      await vi.waitFor(() =>
        expect(events.some((event) => event.type === 'child-ready')).toBe(true)
      );
      const visionChildSession = mocks.sessions[1] as ReturnType<typeof session>;
      supervisor.handleCommand({
        type: 'prompt-child',
        identity: child,
        requestId: 'vision-run-1',
        task: { text: 'apply the patch', images: [], fileMentions: [] },
      });
      await vi.waitFor(() => expect(visionChildSession.prompt).toHaveBeenCalledTimes(1));
      const [visionPrompt, visionOpts] = visionChildSession.prompt.mock.calls[0] as [
        string,
        { images?: Array<{ type: string; data: string; mimeType: string }> } | undefined,
      ];
      expect(visionPrompt).toContain('<parent_context_seed mode="fork_compact">');
      expect(visionPrompt).toContain('Checked worker.ts; ready to hand off.');
      expect(visionPrompt).toContain('export const ok = true;');
      expect(visionPrompt).not.toContain('GEMINI_HIDDEN_THOUGHT');
      expect(visionPrompt).not.toContain('gemini-sig');
      expect(visionOpts?.images).toEqual([
        { type: 'image', data: pngBase64, mimeType: 'image/png' },
      ]);

      // 2) 非视觉 OpenAI 子模型（pi 目录 model.input 仅含 'text'）：图片自动降级为文本占位，不传 images 数组
      mocks.createAgentSession.mockImplementationOnce(async (options: Record<string, unknown>) => ({
        session: session({
          ...options,
          model: { ...(options.model as Record<string, unknown>), input: ['text'] },
        }),
      }));
      const textOnlyChild = {
        ...child,
        sessionId: 'parent::cw-text-only',
        generation: '66666666-6666-4666-8666-666666666666',
        instanceId: '77777777-7777-4777-8777-777777777777',
        instanceName: 'scout-77777777',
      };
      supervisor.handleCommand({
        type: 'spawn-child',
        identity: textOnlyChild,
        cwd: workspace,
        config: makeConfig(openAiTextOnlyModel),
        seedContext: 'fork_compact',
      });
      await vi.waitFor(() =>
        expect(events.filter((event) => event.type === 'child-ready')).toHaveLength(2)
      );
      const textOnlySession = mocks.sessions[2] as ReturnType<typeof session>;
      supervisor.handleCommand({
        type: 'prompt-child',
        identity: textOnlyChild,
        requestId: 'text-run-1',
        task: { text: 'review logic', images: [], fileMentions: [] },
      });
      await vi.waitFor(() => expect(textOnlySession.prompt).toHaveBeenCalledTimes(1));
      const [textOnlyPrompt, textOnlyOpts] = textOnlySession.prompt.mock.calls[0] as [
        string,
        unknown,
      ];
      expect(textOnlyPrompt).toContain('[image omitted from context: image/png');
      expect(textOnlyPrompt).not.toContain('gemini-sig');
      expect(textOnlyOpts).toBeUndefined();

      await supervisor.shutdown();
    } finally {
      try {
        rmSync(workspace, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
        rmSync(sessionDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {
        // Windows 临时目录句柄释放存在短延迟，忽略清理期 EPERM
      }
    }
  });
});

describe('SessionSupervisor agy model switch', () => {
  beforeEach(() => {
    vi.useRealTimers();
    mocks.sessions.length = 0;
    mocks.managers.length = 0;
    mocks.closeAgySession.mockClear();
    mocks.createAgentSession.mockReset();
    mocks.mcpToolsFor.mockReset().mockResolvedValue([]);
    mocks.createAgentSession.mockImplementation(async (options: Record<string, unknown>) => ({
      session: session(options),
    }));
  });

  const agyModel = { ...model, modelId: 'default', settingsProviderId: 'agy-cli' };

  async function switched(from: typeof model, to: typeof model) {
    const events: AgentWorkerEvent[] = [];
    const supervisor = new SessionSupervisor({
      emit: (event) => events.push(event),
      agentDir: '/tmp/agent',
      sessionDir: mkdtempSync(path.join(tmpdir(), 'enso-agy-switch-')),
    });
    supervisor.handleCommand({ type: 'spawn-parent', identity: parent, cwd: '/w', model: from });
    await settleUntil(() => events.some((event) => event.type === 'parent-ready'), 200);
    const created = mocks.sessions[0] as ReturnType<typeof session>;
    Object.assign(created, {
      setModel: vi.fn(async (next: unknown) => {
        created.model = next;
      }),
      getContextUsage: () => undefined,
      settingsManager: { getCompactionSettings: () => ({ enabled: false, reserveTokens: 0 }) },
    });
    supervisor.handleCommand({ type: 'set-model', identity: parent, model: to });
    await settleUntil(() => events.some((event) => event.type === 'model-changed'), 200);
    expect(events.map((event) => event.type)).toContain('model-changed');
    await supervisor.shutdown();
  }

  it('closes the agy process when the session switches away from agy cli', async () => {
    await switched(agyModel, model);
    expect(mocks.closeAgySession).toHaveBeenCalledWith(parent.sessionId);
  });

  it('keeps nothing to close when the session switches onto agy cli', async () => {
    await switched(model, agyModel);
    expect(mocks.closeAgySession).not.toHaveBeenCalledWith(parent.sessionId);
  });
});

describe('supervisor memory & perf optimizations', () => {
  beforeEach(() => {
    mocks.sessions.length = 0;
    mocks.managers.length = 0;
    mocks.createAgentSession.mockReset();
    mocks.createAgentSession.mockImplementation(async (options: Record<string, unknown>) => ({
      session: session(options),
    }));
  });

  it('does not evict a parent while any child session exists, running or idle', async () => {
    const events: AgentWorkerEvent[] = [];
    const supervisor = new SessionSupervisor({
      emit: (event) => events.push(event),
      agentDir: '/tmp/agent',
      sessionDir: mkdtempSync(path.join(tmpdir(), 'enso-evict-child-')),
    });
    supervisor.handleCommand({ type: 'spawn-parent', identity: parent, cwd: '/w', model });
    await settleUntil(() => events.some((event) => event.type === 'parent-ready'));

    const internals = supervisor as unknown as {
      sessions: Map<
        string,
        {
          status: 'idle' | 'running' | 'failed';
          lastActivityAt: number;
          parentId?: string;
          session: {
            dispose: ReturnType<typeof vi.fn>;
            abort: ReturnType<typeof vi.fn>;
            sessionId: string;
          };
          unsubscribe: () => void;
          gate: { cancelAll: () => void; snapshot: () => unknown[] };
          asks: { cancelAll: () => void; snapshot: () => unknown[] };
          pendingTaskReminders: unknown[];
          coworkers: Map<string, unknown>;
        }
      >;
      evictIdleSessions(): void;
    };
    const parentManaged = internals.sessions.get(parent.sessionId)!;
    const stale = Date.now() - 31 * 60_000;
    parentManaged.lastActivityAt = stale;

    // Synthesize a child session entry under `${parentId}::`
    const childDispose = vi.fn();
    const childManaged = {
      ...parentManaged,
      identity: child,
      parentId: parent.sessionId,
      status: 'running' as 'idle' | 'running' | 'failed',
      lastActivityAt: stale,
      session: {
        ...parentManaged.session,
        sessionId: child.sessionId,
        abort: vi.fn(async () => undefined),
        dispose: childDispose,
      },
      unsubscribe: vi.fn(),
      gate: { cancelAll: vi.fn(), snapshot: () => [] },
      asks: { cancelAll: vi.fn(), snapshot: () => [] },
      pendingTaskReminders: [],
      coworkers: new Map(),
    };
    internals.sessions.set(child.sessionId, childManaged);
    parentManaged.coworkers.set('scout', { id: child.sessionId });

    // Running child blocks parent eviction
    internals.evictIdleSessions();
    await settle();
    expect(events.filter((e) => e.type === 'parent-ended')).toHaveLength(0);

    // An idle child past TTL still blocks: evicting would destroy the coworker for good
    childManaged.status = 'idle';
    internals.evictIdleSessions();
    await settle();
    expect(events.filter((e) => e.type === 'parent-ended')).toHaveLength(0);
    expect(childDispose).not.toHaveBeenCalled();
    expect(internals.sessions.has(parent.sessionId)).toBe(true);
    expect(internals.sessions.has(child.sessionId)).toBe(true);
    await supervisor.shutdown();
  });

  it('does not evict a failed parent session past TTL (keeps its failed state visible)', async () => {
    const events: AgentWorkerEvent[] = [];
    const supervisor = new SessionSupervisor({
      emit: (event) => events.push(event),
      agentDir: '/tmp/agent',
      sessionDir: mkdtempSync(path.join(tmpdir(), 'enso-evict-failed-')),
    });
    supervisor.handleCommand({ type: 'spawn-parent', identity: parent, cwd: '/w', model });
    await settleUntil(() => events.some((event) => event.type === 'parent-ready'));
    const internals = supervisor as unknown as {
      sessions: Map<string, { status: 'idle' | 'running' | 'failed'; lastActivityAt: number }>;
      evictIdleSessions(): void;
    };
    const managed = internals.sessions.get(parent.sessionId)!;
    managed.status = 'failed';
    managed.lastActivityAt = Date.now() - 31 * 60_000;
    internals.evictIdleSessions();
    await settle();
    expect(events.filter((e) => e.type === 'parent-ended')).toHaveLength(0);
    expect(internals.sessions.has(parent.sessionId)).toBe(true);
    await supervisor.shutdown();
  });

  it('releases forkBase and forkPrefix on compaction_end and set-model, but not on idle sweep', async () => {
    const events: AgentWorkerEvent[] = [];
    const supervisor = new SessionSupervisor({
      emit: (event) => events.push(event),
      agentDir: '/tmp/agent',
      sessionDir: mkdtempSync(path.join(tmpdir(), 'enso-forkbase-')),
    });
    supervisor.handleCommand({ type: 'spawn-parent', identity: parent, cwd: '/w', model });
    await settleUntil(() => events.some((event) => event.type === 'parent-ready'));

    const created = mocks.sessions[0] as ReturnType<typeof session> & {
      listener?: (event: unknown) => void;
    };
    Object.assign(created, {
      setModel: vi.fn(async (next: unknown) => {
        created.model = next;
      }),
      getContextUsage: () => undefined,
      settingsManager: { getCompactionSettings: () => ({ enabled: false, reserveTokens: 0 }) },
    });

    const internals = supervisor as unknown as {
      sessions: Map<
        string,
        {
          forkBase?: unknown;
          forkPrefix?: unknown[];
          lastActivityAt: number;
          status: 'idle' | 'running' | 'failed';
        }
      >;
      onSessionEvent(managed: unknown, event: unknown): void;
      evictIdleSessions(): void;
    };
    const managed = internals.sessions.get(parent.sessionId)!;

    // 1. compaction_end (aborted) preserves forkBase/forkPrefix; succeeded clears both
    managed.forkBase = { messages: [{ role: 'user' }] };
    managed.forkPrefix = [{ role: 'user' }];
    internals.onSessionEvent(managed, { type: 'compaction_end', aborted: true });
    expect(managed.forkBase).toBeDefined();
    expect(managed.forkPrefix).toBeDefined();

    internals.onSessionEvent(managed, { type: 'compaction_end', aborted: false });
    expect(managed.forkBase).toBeUndefined();
    expect(managed.forkPrefix).toBeUndefined();

    // 2. set-model clears forkBase
    managed.forkBase = { messages: [{ role: 'user' }] };
    supervisor.handleCommand({
      type: 'set-model',
      identity: parent,
      model: { ...model, modelId: 'gpt-4.1-mini' },
    });
    await settleUntil(() => events.some((event) => event.type === 'model-changed'));
    expect(managed.forkBase).toBeUndefined();

    // 3. Idle sweep keeps forkBase: learn/btw fork, fork plugin agents and fork subagents need it
    managed.forkBase = { messages: [{ role: 'user' }] };
    managed.lastActivityAt = Date.now() - 6 * 60_000;
    internals.evictIdleSessions();
    expect(managed.forkBase).toBeDefined();
    // Session itself is still alive (< 30 min TTL)
    expect(internals.sessions.has(parent.sessionId)).toBe(true);
    await supervisor.shutdown();
  });

  it('snapshot with bodySessionId omits messages for other sessions and validates via parsers', async () => {
    const events: AgentWorkerEvent[] = [];
    const supervisor = new SessionSupervisor({
      emit: (event) => events.push(event),
      agentDir: '/tmp/agent',
      sessionDir: mkdtempSync(path.join(tmpdir(), 'enso-snap-slim-')),
    });
    const other = { sessionId: 'other', generation: '44444444-4444-4444-8444-444444444444' };
    supervisor.handleCommand({ type: 'spawn-parent', identity: parent, cwd: '/w', model });
    supervisor.handleCommand({ type: 'spawn-parent', identity: other, cwd: '/w', model });
    await settleUntil(() => events.filter((event) => event.type === 'parent-ready').length >= 2);

    const internals = supervisor as unknown as {
      sessions: Map<string, { messages: unknown[] }>;
    };
    internals.sessions.get(parent.sessionId)!.messages = [
      { role: 'user', content: [{ type: 'text', text: 'hello parent' }], timestamp: 1 },
    ];
    internals.sessions.get(other.sessionId)!.messages = [
      { role: 'user', content: [{ type: 'text', text: 'hello other' }], timestamp: 2 },
    ];

    const cmd = parseAgentCommand({ type: 'snapshot', bodySessionId: parent.sessionId });
    expect(cmd).toEqual({ type: 'snapshot', bodySessionId: parent.sessionId });
    expect(parseAgentCommand({ type: 'snapshot', bodySessionId: '' })).toBeNull();

    supervisor.handleCommand(cmd!);
    const snap = events.findLast((e) => e.type === 'snapshot');
    expect(snap?.type).toBe('snapshot');
    if (snap?.type === 'snapshot') {
      const parentSnap = snap.sessions.find((s) => s.identity.sessionId === parent.sessionId)!;
      const otherSnap = snap.sessions.find((s) => s.identity.sessionId === other.sessionId)!;
      expect(parentSnap.messages).toHaveLength(1);
      expect(parentSnap.messagesOmitted).toBeUndefined();
      expect(otherSnap.messages).toEqual([]);
      expect(otherSnap.messagesOmitted).toBe(true);
      expect(parseSessionSnapshot(parentSnap)).not.toBeNull();
      expect(parseSessionSnapshot(otherSnap)).not.toBeNull();
      expect(parseSessionSnapshot({ ...otherSnap, messagesOmitted: false })).toBeNull();
    }
    await supervisor.shutdown();
  });

  it('projectedMessageEqual matches JSON.stringify semantics without serialization', () => {
    const bigBase64 = 'A'.repeat(100_000);
    const a = {
      role: 'assistant',
      content: [
        { type: 'text', text: 'hello' },
        { type: 'image', data: bigBase64, mimeType: 'image/png' },
      ],
      optionalField: undefined,
    };
    const b = {
      role: 'assistant',
      content: [
        { type: 'text', text: 'hello' },
        { type: 'image', data: bigBase64, mimeType: 'image/png' },
      ],
    };
    expect(projectedMessageEqual(a, b)).toBe(true);
    expect(projectedMessageEqual(a, { ...b, role: 'user' })).toBe(false);
    expect(
      projectedMessageEqual(a, {
        ...b,
        content: [
          { type: 'text', text: 'hello' },
          { type: 'image', data: `${bigBase64}B`, mimeType: 'image/png' },
        ],
      })
    ).toBe(false);
  });
});
