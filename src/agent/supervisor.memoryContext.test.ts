import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { InlineExtension } from '@earendil-works/pi-coding-agent';
import {
  buildFrozenMemorySnapshot,
  MEMORY_SNAPSHOT_SIDECAR_DIR,
  renderIndexMarkdown,
} from '@shared/memory/v2';
import type { AgentWorkerEvent } from '@shared/types/agent';
import { afterEach, describe, expect, it, vi } from 'vitest';

const captured = vi.hoisted(() => ({
  extensions: [] as InlineExtension[],
  branch: [] as Array<{ type: string; customType?: string; data?: unknown }>,
  messages: [] as Array<Record<string, unknown>>,
}));

vi.mock('./cursor/loadProvider', () => ({
  CURSOR_PROVIDER_ID: 'cursor',
  loadCursorProvider: vi.fn(async () => undefined),
}));

vi.mock('./mcp', () => ({
  McpManager: class {
    toolsFor = vi.fn(async () => []);
    closeAll = vi.fn(async () => undefined);
  },
}));

vi.mock('./checkpoint/manager', async (importOriginal) => {
  const original = await importOriginal<typeof import('./checkpoint/manager')>();
  class CheckpointManager extends original.CheckpointManager {
    override cleanupOldSessions(): void {}
  }
  return { ...original, CheckpointManager };
});

vi.mock('@earendil-works/pi-coding-agent', async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>();
  class Loader {
    constructor(opts: { extensionFactories?: InlineExtension[] }) {
      captured.extensions = opts.extensionFactories ?? [];
    }
    async reload() {}
    getSkills() {
      return { skills: [] };
    }
    getPrompts() {
      return { prompts: [] };
    }
  }
  const manager = () => ({
    getBranch: () => captured.branch,
    appendCustomEntry: (customType: string, data: unknown) => {
      captured.branch.push({ type: 'custom', customType, data });
      return `entry-${captured.branch.length}`;
    },
    buildSessionContext: () => ({ messages: captured.messages }),
  });
  const runtime = {
    models: new Map<string, Record<string, unknown>>(),
    registerProvider(providerId: string, config: { models?: Record<string, unknown>[] }) {
      for (const m of config.models ?? []) {
        this.models.set(`${providerId}/${m.id}`, { ...m, provider: providerId });
      }
    },
    getModel(providerId: string, modelId: string) {
      return this.models.get(`${providerId}/${modelId}`);
    },
    getModels() {
      return [...this.models.values()];
    },
    resolveModel: vi.fn(),
    getAuth: vi.fn(async () => undefined),
    getProvider(providerId: string) {
      if (![...this.models.keys()].some((k) => k.startsWith(`${providerId}/`))) return undefined;
      return { id: providerId, models: [], stream: vi.fn(), streamSimple: vi.fn() };
    },
    registerNativeProvider: vi.fn(),
    refresh: vi.fn(async () => ({ aborted: false, errors: new Map() })),
    completeSimple: vi.fn(async () => ({ content: [] })),
  };
  return {
    ...original,
    DefaultResourceLoader: Loader,
    ModelRuntime: { create: async () => runtime },
    SessionManager: { create: manager, open: manager, inMemory: manager },
    createAgentSession: async (options: Record<string, unknown>) => ({
      session: {
        sessionId: 'parent',
        sessionFile: '/tmp/session.jsonl',
        model: options.model,
        resourceLoader: options.resourceLoader,
        sessionManager: options.sessionManager,
        get messages() {
          return captured.messages;
        },
        agent: { state: { messages: captured.messages } },
        subscribe: () => () => {},
        prompt: vi.fn(async () => undefined),
        steer: vi.fn(async () => 'queued'),
        abort: vi.fn(async () => undefined),
        waitForIdle: vi.fn(async () => undefined),
        setThinkingLevel: vi.fn(),
        setActiveToolsByName: () => {},
        getActiveToolNames: () => [],
        navigateTree: vi.fn(async () => ({ cancelled: false })),
        isStreaming: false,
        isRetrying: false,
        isCompacting: false,
        dispose: () => {},
      },
    }),
  };
});

import { SessionSupervisor } from './supervisor';
import { TURN_CONTEXT_REPLAY_ENTRY } from './turnContextReplay';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'enso-sup-mem-'));
  tempDirs.push(dir);
  return dir;
}

function sidecarPath(dataDir: string, sessionId: string): string {
  const digest = createHash('sha256').update(sessionId, 'utf8').digest('hex').slice(0, 32);
  return path.join(dataDir, MEMORY_SNAPSHOT_SIDECAR_DIR, `${digest}.json`);
}

function mountCaptured() {
  const TARGET_EXTENSIONS = new Set([
    'turn-context-replay',
    'memory-turn-recall',
    'memory-snapshot-compaction',
    'preset_tail',
  ]);
  const handlers = new Map<string, Array<(...args: unknown[]) => unknown>>();
  for (const ext of captured.extensions) {
    if (typeof ext !== 'function' && (!ext?.name || !TARGET_EXTENSIONS.has(ext.name))) continue;
    const factory = typeof ext === 'function' ? ext : ext?.factory;
    if (typeof factory !== 'function') continue;
    factory({
      on: (name: string, fn: (...args: unknown[]) => unknown) => {
        const list = handlers.get(name) ?? [];
        list.push(fn);
        handlers.set(name, list);
      },
      getAllTools: () => [],
      getActiveTools: () => ['read'],
      getThinkingLevel: () => 'medium',
      setThinkingLevel: () => {},
      registerTool: () => {},
    } as unknown as Parameters<typeof factory>[0]);
  }
  return {
    emitInput(source: string) {
      for (const fn of handlers.get('input') ?? []) fn({ type: 'input', source });
    },
    async emitBeforeAgentStart(event: Record<string, unknown>) {
      for (const fn of handlers.get('before_agent_start') ?? []) {
        await fn(event, {});
      }
    },
    emitContext(messages: unknown[]) {
      let current = messages;
      for (const fn of handlers.get('context') ?? []) {
        const res = fn({ type: 'context', messages: current }, {}) as
          | { messages?: unknown[] }
          | undefined;
        if (res?.messages) current = res.messages;
      }
      return current;
    },
    async emitCompact(compactionId: string) {
      for (const fn of handlers.get('session_compact') ?? []) {
        await fn({ type: 'session_compact', compactionEntry: { id: compactionId } }, {});
      }
    },
  };
}

const parent = { sessionId: 'parent', generation: '11111111-1111-4111-8111-111111111111' };
const model = {
  api: 'openai-completions' as const,
  baseUrl: 'https://example.test/v1',
  apiKey: 'secret',
  modelId: 'model',
  settingsProviderId: 'settings-provider',
};

afterEach(() => {
  captured.extensions = [];
  captured.branch = [];
  captured.messages = [];
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('SessionSupervisor memory context channel integration (A1, B4, B5)', () => {
  it('delivers B5 delta & A1 current time on user message, refreshes snapshot on compaction, and runs B4 only when opted in', async () => {
    const dir = makeTempDir();
    const frozen = buildFrozenMemorySnapshot([
      {
        spaceId: 'proj:p1',
        label: 'P1',
        indexMarkdown: renderIndexMarkdown('proj:p1', [
          {
            relPath: 'decisions/old.md',
            category: 'decisions',
            title: 'Old Rule',
            abstract: 'v1',
            updatedAt: '2026-12-20T00:00:00Z',
            usageCount: 1,
          },
        ]),
      },
    ]);
    const latest = buildFrozenMemorySnapshot([
      {
        spaceId: 'proj:p1',
        label: 'P1',
        indexMarkdown: renderIndexMarkdown('proj:p1', [
          {
            relPath: 'decisions/old.md',
            category: 'decisions',
            title: 'Old Rule',
            abstract: 'v1',
            updatedAt: '2026-12-20T00:00:00Z',
            usageCount: 1,
          },
          {
            relPath: 'decisions/new.md',
            category: 'decisions',
            title: 'New Rule',
            abstract: 'v2',
            updatedAt: '2026-12-25T00:00:00Z',
            usageCount: 1,
          },
        ]),
      },
    ]);
    const deltaText =
      '<memory_snapshot_delta>\nAdded:\n- `decisions/new.md` (proj:p1): New Rule\n</memory_snapshot_delta>';

    mkdirSync(path.join(dir, MEMORY_SNAPSHOT_SIDECAR_DIR), { recursive: true });
    writeFileSync(
      sidecarPath(dir, parent.sessionId),
      JSON.stringify({
        snapshot: frozen,
        latestSnapshot: latest,
        pendingDelta: deltaText,
        compactedEntryId: null,
        turnRecallEnabled: true,
        updatedAt: '2026-12-25T09:00:00Z',
      }),
      'utf8'
    );

    const events: AgentWorkerEvent[] = [];
    let resolveReady: (() => void) | undefined;
    let rejectReady: ((err: Error) => void) | undefined;
    const ready = new Promise<void>((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });
    const supervisor = new SessionSupervisor({
      emit: (event) => {
        events.push(event);
        if (event.type === 'parent-ready') resolveReady?.();
        if (event.type === 'parent-rejected')
          rejectReady?.(new Error(`rejected: ${JSON.stringify(event)}`));
        if (event.type === 'parent-ended')
          rejectReady?.(new Error(`ended: ${JSON.stringify(event)}`));
        if (event.type === 'memory-invoke' && event.op === 'search') {
          queueMicrotask(() => {
            supervisor.handleCommand({
              type: 'memory-result',
              identity: event.identity,
              requestId: event.requestId,
              ok: true,
              result: {
                hits: [
                  {
                    spaceId: 'proj:p1',
                    path: 'experiences/cache-fix.md',
                    title: 'Cache Prefix Fix',
                    score: 3.4,
                    body: 'FULL_BODY_NEVER_INJECTED',
                  },
                ],
                total: 1,
              },
            });
          });
        }
      },
      agentDir: path.join(dir, 'agent'),
      sessionDir: path.join(dir, 'sessions'),
      dataDir: dir,
    });

    supervisor.handleCommand({
      type: 'spawn-parent',
      identity: parent,
      cwd: dir,
      model,
      systemPromptAppend: frozen,
    });
    await ready;

    const h = mountCaptured();
    const sysOpts: { sections?: Record<string, string> } = {};
    h.emitInput('interactive');
    await h.emitBeforeAgentStart({
      type: 'before_agent_start',
      messageType: 'user',
      prompt: 'Fix the cache prefix invalidation bug',
      systemPrompt: frozen,
      systemPromptOptions: sysOpts,
    });

    // Frozen snapshot remains in preset_tail before compaction
    expect(sysOpts.sections?.preset_tail).toBe(frozen);

    const u1 = { role: 'user', content: 'Fix the cache prefix invalidation bug', timestamp: 1000 };
    captured.messages = [u1];
    const ctx1 = h.emitContext([u1]);
    const u1Out = String((ctx1[0] as { content: unknown }).content);
    expect(u1Out).toContain('<turn_context>');
    expect(u1Out).toContain('Current local time:');
    expect(u1Out).toContain(deltaText);
    expect(u1Out).toContain('<memory_turn_recall>');
    expect(u1Out).toContain('`experiences/cache-fix.md` (proj:p1): Cache Prefix Fix');
    expect(u1Out).not.toContain('FULL_BODY_NEVER_INJECTED');
    expect(captured.branch.some((e) => e.customType === TURN_CONTEXT_REPLAY_ENTRY)).toBe(true);

    // Compaction refreshes preset_tail to latest snapshot and clears sidecar pendingDelta
    await h.emitCompact('cmp-1');
    const postSysOpts: { sections?: Record<string, string> } = {};
    h.emitInput('interactive');
    await h.emitBeforeAgentStart({
      type: 'before_agent_start',
      messageType: 'user',
      prompt: 'Next turn after compaction',
      systemPrompt: latest,
      systemPromptOptions: postSysOpts,
    });
    expect(postSysOpts.sections?.preset_tail).toBe(latest);

    const saved = JSON.parse(readFileSync(sidecarPath(dir, parent.sessionId), 'utf8')) as {
      snapshot: string;
      compactedEntryId: string | null;
      pendingDelta?: string;
    };
    expect(saved.snapshot).toBe(latest);
    expect(saved.compactedEntryId).toBe('cmp-1');
    expect(saved.pendingDelta).toBeUndefined();

    await supervisor.shutdown();
  });

  it('keeps B4 per-turn recall OFF by default when not opted in', async () => {
    const dir = makeTempDir();
    const memoryInvokes: AgentWorkerEvent[] = [];
    let resolveReady: (() => void) | undefined;
    let rejectReady: ((err: Error) => void) | undefined;
    const ready = new Promise<void>((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });
    const supervisor = new SessionSupervisor({
      emit: (event) => {
        if (event.type === 'parent-ready') resolveReady?.();
        if (event.type === 'parent-rejected')
          rejectReady?.(new Error(`rejected: ${JSON.stringify(event)}`));
        if (event.type === 'memory-invoke') memoryInvokes.push(event);
      },
      agentDir: path.join(dir, 'agent'),
      sessionDir: path.join(dir, 'sessions'),
      dataDir: dir,
    });

    supervisor.handleCommand({
      type: 'spawn-parent',
      identity: parent,
      cwd: dir,
      model,
    });
    await ready;

    const h = mountCaptured();
    h.emitInput('interactive');
    await h.emitBeforeAgentStart({
      type: 'before_agent_start',
      messageType: 'user',
      prompt: 'Check database migration policy and cache behavior',
      systemPrompt: 'SYS',
      systemPromptOptions: {},
    });
    expect(memoryInvokes).toEqual([]);

    await supervisor.shutdown();
  });

  async function spawnWithSidecar(options: {
    snapshot: string;
    latest: string;
    delta: string;
    disabledTools?: string[];
  }) {
    const dir = makeTempDir();
    mkdirSync(path.join(dir, MEMORY_SNAPSHOT_SIDECAR_DIR), { recursive: true });
    writeFileSync(
      sidecarPath(dir, parent.sessionId),
      JSON.stringify({
        snapshot: options.snapshot,
        latestSnapshot: options.latest,
        pendingDelta: options.delta,
        compactedEntryId: null,
        turnRecallEnabled: false,
        updatedAt: '2026-12-25T09:00:00Z',
      })
    );
    let onReady!: () => void;
    let onRejected!: (error: Error) => void;
    const ready = new Promise<void>((resolve, reject) => {
      onReady = resolve;
      onRejected = reject;
    });
    const supervisor = new SessionSupervisor({
      emit: (event) => {
        if (event.type === 'parent-ready') onReady();
        if (event.type === 'parent-rejected') onRejected(new Error(JSON.stringify(event)));
      },
      agentDir: path.join(dir, 'agent'),
      sessionDir: path.join(dir, 'sessions'),
      dataDir: dir,
    });
    const memoryOff = options.disabledTools?.includes('memory');
    supervisor.handleCommand({
      type: 'spawn-parent',
      identity: parent,
      cwd: dir,
      model,
      ...(memoryOff ? {} : { systemPromptAppend: options.snapshot }),
      ...(options.disabledTools ? { disabledTools: options.disabledTools } : {}),
    });
    await ready;
    const h = mountCaptured();
    const startTurn = async () => {
      const systemPromptOptions: { sections?: Record<string, string> } = {};
      h.emitInput('interactive');
      await h.emitBeforeAgentStart({
        type: 'before_agent_start',
        messageType: 'user',
        prompt: 'hi',
        systemPromptOptions,
      });
      return systemPromptOptions.sections?.preset_tail;
    };
    return { h, startTurn, supervisor };
  }

  it('压缩后换新快照时，正文里的 $ 记号原样保留', async () => {
    const latest = "<long_term_memory>\nUse $'..' and $& and $$ in bash\n</long_term_memory>";
    const { h, startTurn, supervisor } = await spawnWithSidecar({
      snapshot: '<long_term_memory>\nold\n</long_term_memory>',
      latest,
      delta: 'DELTA',
    });
    await h.emitCompact('cmp-1');
    expect(await startTurn()).toBe(latest);
    await supervisor.shutdown();
  });

  it('会话停用记忆后，之前存下的记忆增量不再发给模型', async () => {
    const { h, startTurn, supervisor } = await spawnWithSidecar({
      snapshot: 'old',
      latest: 'new',
      delta: 'STALE_MEMORY_DELTA',
      disabledTools: ['memory'],
    });
    await startTurn();
    const sent = JSON.stringify(h.emitContext([{ role: 'user', content: 'hi', timestamp: 1 }]));
    expect(sent).toContain('Current local time');
    expect(sent).not.toContain('STALE_MEMORY_DELTA');
    await supervisor.shutdown();
  });
});
