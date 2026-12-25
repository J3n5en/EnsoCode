import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { ModelRuntime } from '@earendil-works/pi-coding-agent';
import {
  type AgentWorkerEvent,
  parseAgentWorkerEvent,
  type SessionIdentity,
} from '@shared/types/agent';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type BranchEntry = {
  id: string;
  type: string;
  message?: { role?: string };
};

type RealManager = {
  appendMessage(message: unknown): string;
  getSessionFile(): string | undefined;
  getCustomSessionDir(): string | undefined;
  getBranch(): BranchEntry[];
  getEntry(id: string): { id: string } | undefined;
};

const mocks = vi.hoisted(() => ({
  sessions: [] as Array<Record<string, unknown>>,
  createAgentSession: vi.fn(),
  realSessionManager: undefined as
    | {
        create(cwd: string, sessionDir?: string): RealManager;
        open(file: string, sessionDir?: string): RealManager;
      }
    | undefined,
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
  const original = await importOriginal<typeof import('@earendil-works/pi-coding-agent')>();
  mocks.realSessionManager = original.SessionManager as NonNullable<
    typeof mocks.realSessionManager
  >;
  class Loader {
    async reload() {}
    getSkills() {
      return { skills: [] };
    }
    getPrompts() {
      return { prompts: [] };
    }
  }
  const manager = () => ({
    getBranch: vi.fn(() => []),
    appendCustomEntry: vi.fn(() => 'entry'),
    buildSessionContext: vi.fn(() => ({ messages: [] })),
  });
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
    SessionManager: {
      create: vi.fn(manager),
      open: (...args: unknown[]) => original.SessionManager.open(...(args as [string])),
      inMemory: vi.fn(manager),
    },
    createAgentSession: mocks.createAgentSession,
  };
});

import { SessionSupervisor } from './supervisor';

const parent = {
  sessionId: 'parent',
  generation: '11111111-1111-4111-8111-111111111111',
};
const targetConversationId = '22222222-2222-4222-8222-222222222222';
const model = {
  api: 'openai-completions' as const,
  baseUrl: 'https://example.test/v1',
  apiKey: 'secret',
  modelId: 'model',
  settingsProviderId: 'settings-provider',
};

const user = (text: string) => ({
  role: 'user',
  content: [{ type: 'text', text }],
  timestamp: 1,
});
const assistant = (text: string) => ({
  role: 'assistant',
  content: [{ type: 'text', text }],
  stopReason: 'stop',
  timestamp: 2,
});
const toolCall = (id: string) => ({
  role: 'assistant',
  content: [{ type: 'toolCall', id, name: 'bash', arguments: {} }],
  stopReason: 'toolUse',
  timestamp: 2,
});
const toolResult = (toolCallId: string) => ({
  role: 'toolResult',
  toolCallId,
  toolName: 'bash',
  content: [{ type: 'text', text: 'ok' }],
  isError: false,
  timestamp: 3,
});

type Managed = {
  identity: SessionIdentity;
  status: string;
  childIdentity?: unknown;
  session: { sessionManager: unknown };
};

function session(options: Record<string, unknown>) {
  const listeners = new Set<(event: { type: string }) => void>();
  const value = {
    model: options.model,
    resourceLoader: options.resourceLoader,
    sessionManager: options.sessionManager,
    messages: [] as unknown[],
    sessionFile: `/tmp/session-${mocks.sessions.length}.jsonl`,
    subscribe: vi.fn((listener: (event: { type: string }) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    }),
    prompt: vi.fn(async () => undefined),
    steer: vi.fn(async () => undefined),
    abort: vi.fn(async () => undefined),
    dispose: vi.fn(),
    setThinkingLevel: vi.fn(),
    activeTools: [] as string[],
    getActiveToolNames() {
      return [] as string[];
    },
    setActiveToolsByName: vi.fn(),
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
  for (let i = 0; i < 40; i++) {
    if (events.some((event) => event.type === type)) return;
    await settle();
  }
  throw new Error(`timed out waiting for ${type}`);
}

describe('运行中从已完成轮次分叉', () => {
  const dirs: string[] = [];

  beforeEach(() => {
    mocks.sessions.length = 0;
    mocks.createAgentSession.mockReset();
    mocks.createAgentSession.mockImplementation(async (options: Record<string, unknown>) => ({
      session: session(options),
    }));
  });

  afterEach(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
    dirs.length = 0;
  });

  const persisted = (messages: unknown[]) => {
    const root = mkdtempSync(path.join(tmpdir(), 'enso-fork-run-'));
    dirs.push(root);
    const real = mocks.realSessionManager;
    if (!real) throw new Error('real SessionManager missing');
    const manager = real.create(path.join(root, 'project'), path.join(root, 'sessions'));
    for (const message of messages) manager.appendMessage(message);
    return manager;
  };

  const rolesOf = (file: string) => {
    const real = mocks.realSessionManager;
    if (!real) throw new Error('real SessionManager missing');
    return real
      .open(file)
      .getBranch()
      .flatMap((entry) =>
        entry.type === 'message' && entry.message?.role ? [entry.message.role] : []
      );
  };

  async function spawnParent() {
    const events: AgentWorkerEvent[] = [];
    const sessionDir = mkdtempSync(path.join(tmpdir(), 'enso-fork-supervisor-'));
    dirs.push(sessionDir);
    const supervisor = new SessionSupervisor({
      emit: (event) => events.push(event),
      agentDir: '/tmp/agent',
      sessionDir,
    });
    supervisor.handleCommand({ type: 'spawn-parent', identity: parent, cwd: '/workspace', model });
    await waitFor(events, 'parent-ready');
    const { sessions } = supervisor as unknown as { sessions: Map<string, Managed> };
    const managed = sessions.get(parent.sessionId);
    if (!managed) throw new Error('missing parent');
    return { events, supervisor, managed, sessions };
  }

  async function forkFrom(
    ctx: Awaited<ReturnType<typeof spawnParent>>,
    anchor: { entryId: string } | { turnIndexFromEnd: number }
  ) {
    ctx.supervisor.handleCommand({
      type: 'fork',
      identity: parent,
      targetConversationId,
      ...anchor,
    });
    await waitFor(ctx.events, 'fork-done');
    const done = ctx.events.find((event) => event.type === 'fork-done');
    if (done?.type !== 'fork-done') throw new Error('missing fork-done');
    return done;
  }

  it('运行中分叉上一轮已完成的轮次，父会话仍在跑', async () => {
    const ctx = await spawnParent();
    try {
      ctx.managed.status = 'running';
      ctx.managed.session.sessionManager = persisted([
        user('earlier'),
        assistant('done'),
        user('current'),
      ]);
      const done = await forkFrom(ctx, { turnIndexFromEnd: 1 });
      expect(done.error).toBeUndefined();
      expect(done.sessionFile).toEqual(expect.any(String));
      expect(rolesOf(done.sessionFile as string)).toEqual(['user', 'assistant']);
      expect(ctx.managed.status).toBe('running');
    } finally {
      await ctx.supervisor.shutdown();
    }
  });

  it('当前用户消息还没落盘时，运行中可以分叉磁盘上的完整最后一轮', async () => {
    const ctx = await spawnParent();
    try {
      ctx.managed.status = 'running';
      ctx.managed.session.sessionManager = persisted([
        user('earlier'),
        toolCall('call-1'),
        toolResult('call-1'),
      ]);
      const done = await forkFrom(ctx, { turnIndexFromEnd: 0 });
      expect(done.error).toBeUndefined();
      expect(rolesOf(done.sessionFile as string)).toEqual(['user', 'assistant', 'toolResult']);
      expect(ctx.managed.status).toBe('running');
    } finally {
      await ctx.supervisor.shutdown();
    }
  });

  it('运行中分叉未完成的最后一轮得到 anchor-not-found，不产生会话文件', async () => {
    const ctx = await spawnParent();
    try {
      ctx.managed.status = 'running';
      ctx.managed.session.sessionManager = persisted([
        user('earlier'),
        assistant('done'),
        user('current'),
      ]);
      const userOnly = await forkFrom(ctx, { turnIndexFromEnd: 0 });
      expect(userOnly).toMatchObject({ error: 'anchor-not-found' });
      expect(userOnly.sessionFile).toBeUndefined();
      expect(ctx.managed.status).toBe('running');

      ctx.events.length = 0;
      ctx.managed.session.sessionManager = persisted([user('go'), toolCall('call-1')]);
      const unmatched = await forkFrom(ctx, { turnIndexFromEnd: 0 });
      expect(unmatched).toMatchObject({ error: 'anchor-not-found' });
      expect(unmatched.sessionFile).toBeUndefined();
      expect(ctx.managed.status).toBe('running');
    } finally {
      await ctx.supervisor.shutdown();
    }
  });

  it('锚点不存在时 anchor-not-found', async () => {
    const ctx = await spawnParent();
    try {
      ctx.managed.status = 'running';
      ctx.managed.session.sessionManager = persisted([user('earlier'), assistant('done')]);
      const done = await forkFrom(ctx, { entryId: 'missing' });
      expect(done).toMatchObject({ error: 'anchor-not-found' });
      expect(done.sessionFile).toBeUndefined();
      expect(ctx.managed.status).toBe('running');
    } finally {
      await ctx.supervisor.shutdown();
    }
  });

  it('子会话与 failed 仍是 source-not-idle', async () => {
    const ctx = await spawnParent();
    try {
      ctx.managed.status = 'idle';
      ctx.managed.childIdentity = { sessionId: 'parent::cw' };
      ctx.managed.session.sessionManager = persisted([user('earlier'), assistant('done')]);
      const child = await forkFrom(ctx, { turnIndexFromEnd: 0 });
      expect(child).toMatchObject({ error: 'source-not-idle' });
      expect(child.sessionFile).toBeUndefined();

      ctx.events.length = 0;
      ctx.managed.childIdentity = undefined;
      ctx.managed.status = 'failed';
      const failed = await forkFrom(ctx, { turnIndexFromEnd: 0 });
      expect(failed).toMatchObject({ error: 'source-not-idle' });
      expect(failed.sessionFile).toBeUndefined();
    } finally {
      await ctx.supervisor.shutdown();
    }
  });

  it('源会话已不在 worker 时回带 error 的 fork-done', async () => {
    const ctx = await spawnParent();
    try {
      ctx.supervisor.handleCommand({ type: 'release-parent', identity: parent });
      await waitFor(ctx.events, 'parent-ended');
      const done = await forkFrom(ctx, { turnIndexFromEnd: 0 });
      expect(done).toMatchObject({ identity: parent, targetConversationId });
      expect(done.error).toEqual(expect.any(String));
      expect(done.sessionFile).toBeUndefined();
      expect(parseAgentWorkerEvent(done)).not.toBeNull();
    } finally {
      await ctx.supervisor.shutdown();
    }
  });

  it('源会话已换代时按命令里的旧 generation 回 error，不动新一代会话', async () => {
    const ctx = await spawnParent();
    try {
      const next = { ...parent, generation: '33333333-3333-4333-8333-333333333333' };
      ctx.managed.identity = next;
      const done = await forkFrom(ctx, { turnIndexFromEnd: 0 });
      expect(done.identity).toEqual(parent);
      expect(done.error).toEqual(expect.any(String));
      expect(done.sessionFile).toBeUndefined();
      expect(ctx.managed.identity).toEqual(next);
      expect(ctx.managed.status).toBe('idle');
    } finally {
      await ctx.supervisor.shutdown();
    }
  });

  it('写分支文件抛错时回带 error 的 fork-done，源会话不被标 failed', async () => {
    const ctx = await spawnParent();
    try {
      const manager = persisted([user('earlier'), assistant('done')]);
      const file = manager.getSessionFile() as string;
      rmSync(file);
      mkdirSync(file);
      ctx.managed.session.sessionManager = manager;
      const done = await forkFrom(ctx, { turnIndexFromEnd: 0 });
      expect(done).toMatchObject({ identity: parent, targetConversationId });
      expect(done.error).toEqual(expect.any(String));
      expect(done.sessionFile).toBeUndefined();
      expect(parseAgentWorkerEvent(done)).not.toBeNull();
      expect(ctx.managed.status).toBe('idle');

      ctx.events.length = 0;
      ctx.managed.session.sessionManager = persisted([user('earlier'), assistant('done')]);
      const retried = await forkFrom(ctx, { turnIndexFromEnd: 0 });
      expect(retried.error).toBeUndefined();
      expect(retried.sessionFile).toEqual(expect.any(String));
    } finally {
      await ctx.supervisor.shutdown();
    }
  });

  it('工作区锁期间延后的 fork，解锁时源会话已不在也回带 error 的 fork-done', async () => {
    const ctx = await spawnParent();
    try {
      const lock = { requestId: 'lock-1', conversationIds: [parent.sessionId] };
      for (let i = 0; i < 5; i++) await settle();
      ctx.supervisor.handleCommand({ type: 'lock-workspace', ...lock });
      expect(ctx.events).toContainEqual(
        expect.objectContaining({ type: 'workspace-lock-result', ok: true })
      );
      ctx.supervisor.handleCommand({
        type: 'fork',
        identity: parent,
        targetConversationId,
        turnIndexFromEnd: 0,
      });
      ctx.sessions.delete(parent.sessionId);
      ctx.supervisor.handleCommand({ type: 'unlock-workspace', ...lock });
      await waitFor(ctx.events, 'fork-done');
      expect(ctx.events.filter((event) => event.type === 'fork-done')).toEqual([
        expect.objectContaining({
          identity: parent,
          targetConversationId,
          error: expect.any(String),
        }),
      ]);
    } finally {
      await ctx.supervisor.shutdown();
    }
  });
});
