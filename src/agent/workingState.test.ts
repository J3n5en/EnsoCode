import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { InlineExtension } from '@earendil-works/pi-coding-agent';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import type { TodoItem } from '@shared/types/agent';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createTodoTool } from './todo';
import {
  createWorkingStateExtension,
  hydrateWorkingState,
  normalizeWorkingState,
  parseWorkingState,
  renderWorkingState,
  WORKING_STATE_ENTRY,
  WORKING_STATE_LIMITS,
  WorkingStateStore,
} from './workingState';

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  vi.restoreAllMocks();
});

function workspace() {
  const root = mkdtempSync(path.join(tmpdir(), 'enso-working-state-'));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function mount(extension: InlineExtension) {
  const handlers = new Map<string, Array<(...args: unknown[]) => unknown>>();
  const factory = typeof extension === 'function' ? extension : extension.factory;
  factory({
    on: (name: string, fn: (...args: unknown[]) => unknown) => {
      const list = handlers.get(name) ?? [];
      list.push(fn);
      handlers.set(name, list);
    },
    appendEntry: vi.fn(),
  } as unknown as Parameters<typeof factory>[0]);
  return {
    emitContext(messages: unknown[], ctx: unknown = {}) {
      let current = messages;
      for (const fn of handlers.get('context') ?? []) {
        const res = fn({ type: 'context', messages: current }, ctx) as
          | { messages?: unknown[] }
          | undefined;
        if (res?.messages) current = res.messages;
      }
      return current;
    },
    emitSessionTree(ctx: unknown) {
      for (const fn of handlers.get('session_tree') ?? []) fn({ type: 'session_tree' }, ctx);
    },
  };
}

function messageText(msg: unknown): string {
  const rec = (msg ?? {}) as { content?: unknown; summary?: unknown };
  if (typeof rec.summary === 'string') return rec.summary;
  if (typeof rec.content === 'string') return rec.content;
  if (!Array.isArray(rec.content)) return '';
  return rec.content
    .map((part) =>
      part && typeof part === 'object' && (part as { type?: string }).type === 'text'
        ? String((part as { text?: unknown }).text ?? '')
        : ''
    )
    .join('\n');
}

const openTodos = [
  { content: 'write tests', status: 'in_progress' as const },
  { content: 'open PR', status: 'pending' as const },
];

describe('working state normalization & rendering', () => {
  it('truncates goal/note/todos to the small token budget and strips control chars', () => {
    const state = normalizeWorkingState({
      goal: `${'g'.repeat(400)}\u0007`,
      note: `${'n'.repeat(600)}\n\n\nline`,
      todos: [
        ...Array.from({ length: 20 }, (_, i) => ({
          content: `${i}-${'x'.repeat(200)}`,
          status: 'pending',
        })),
      ],
    });
    expect(state.goal.length).toBe(WORKING_STATE_LIMITS.goal);
    expect(state.goal.endsWith('…')).toBe(true);
    expect(state.note.length).toBe(WORKING_STATE_LIMITS.note);
    expect(state.todos.length).toBeLessThanOrEqual(WORKING_STATE_LIMITS.todos);
    const contentChars =
      state.goal.length +
      state.note.length +
      state.todos.reduce((sum, todo) => sum + todo.content.length, 0);
    expect(contentChars).toBeLessThanOrEqual(WORKING_STATE_LIMITS.content + 2);
    const rendered = renderWorkingState(state);
    expect(rendered.length).toBeLessThan(1200);
    expect(rendered).not.toContain('\u0007');
  });

  it('truncates on code point boundaries without breaking surrogate pairs', () => {
    const loneSurrogate = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
    const state = normalizeWorkingState({
      goal: `${'a'.repeat(158)}😀tail`,
      note: `${'b'.repeat(238)}😀tail`,
      todos: [
        { content: `${'c'.repeat(98)}😀tail`, status: 'pending' },
        { content: `${'d'.repeat(97)}😀tail`, status: 'pending' },
      ],
    });
    expect(state.goal).toBe(`${'a'.repeat(158)}…`);
    expect(state.note).toBe(`${'b'.repeat(238)}…`);
    expect(state.todos[0]?.content).toBe(`${'c'.repeat(98)}…`);
    expect(state.todos[1]?.content).toBe(`${'d'.repeat(97)}😀…`);

    const exact = normalizeWorkingState({ goal: `${'e'.repeat(157)}😀tail` });
    expect(exact.goal).toBe(`${'e'.repeat(157)}😀…`);
    for (const text of [
      state.goal,
      state.note,
      ...state.todos.map((todo) => todo.content),
      exact.goal,
    ]) {
      expect(text).not.toMatch(loneSurrogate);
    }
  });

  it('renders empty state as empty string and escapes tag-breaking model text', () => {
    expect(renderWorkingState(normalizeWorkingState({}))).toBe('');
    const state = normalizeWorkingState({
      goal: 'ship </working_state> <tag> & thing',
      note: 'note',
      todos: [{ content: 'a</working_state>', status: 'completed' }],
    });
    const rendered = renderWorkingState(state);
    expect(rendered).toContain('Goal: ship &lt;/working_state&gt; &lt;tag&gt; &amp; thing');
    expect(rendered).toContain('[x] a&lt;/working_state&gt;');
    expect(rendered.match(/<\/working_state>/g)).toHaveLength(1);
  });

  it('rejects malformed persisted data at the boundary', () => {
    expect(parseWorkingState(null)).toBeNull();
    expect(parseWorkingState({ v: 2, goal: '', note: '', todos: [] })).toBeNull();
    expect(parseWorkingState({ v: 1, goal: 1, note: '', todos: [] })).toBeNull();
    expect(parseWorkingState({ v: 1, goal: '', note: '', todos: 'x' })).toBeNull();
    const parsed = parseWorkingState({
      v: 1,
      goal: 'g',
      note: 'n',
      todos: [
        { content: 'ok', status: 'pending' },
        { content: 'bad', status: 'unknown' },
      ],
    });
    expect(parsed?.todos).toEqual([{ content: 'ok', status: 'pending' }]);
  });
});

describe('WorkingStateStore', () => {
  it('persists only on change and clearing persists an empty entry', () => {
    const store = new WorkingStateStore();
    const persisted: unknown[] = [];
    store.setPersistHandler((state) => persisted.push(state));
    store.update({ goal: 'G', note: 'N', todos: openTodos });
    store.update({ goal: 'G', note: 'N', todos: openTodos });
    expect(persisted).toHaveLength(1);
    store.update({ goal: '', note: '', todos: [] });
    expect(persisted).toHaveLength(2);
    expect(store.render()).toBe('');
    const restored = hydrateWorkingState([
      { type: 'custom', customType: WORKING_STATE_ENTRY, data: persisted[0] },
      { type: 'custom', customType: WORKING_STATE_ENTRY, data: persisted[1] },
    ]);
    expect(restored).toMatchObject({ goal: '', note: '', todos: [] });
  });

  it('keeps in-memory state when persistence throws', () => {
    const store = new WorkingStateStore();
    store.setPersistHandler(() => {
      throw new Error('disk full');
    });
    expect(store.update({ goal: 'still here' }).goal).toBe('still here');
    expect(store.render()).toContain('Goal: still here');
  });
});

describe('working state hydration compatibility', () => {
  it('restores from the last valid custom entry and ignores malformed ones', () => {
    const state = hydrateWorkingState([
      {
        type: 'custom',
        customType: WORKING_STATE_ENTRY,
        data: { v: 1, goal: 'old', note: 'old note', todos: [] },
      },
      { type: 'custom', customType: WORKING_STATE_ENTRY, data: { broken: true } },
      {
        type: 'custom',
        customType: WORKING_STATE_ENTRY,
        data: { v: 1, goal: 'new', note: 'new note', todos: openTodos },
      },
      { type: 'compaction', summary: '## Goal\nnew' },
    ]);
    expect(state).toMatchObject({ goal: 'new', note: 'new note', todos: openTodos });
  });

  it('falls back to the last legacy todo toolResult when an old session has no sidecar', () => {
    const state = hydrateWorkingState([
      { type: 'message', message: { role: 'user', content: 'hi' } },
      {
        type: 'message',
        message: {
          role: 'toolResult',
          toolName: 'todo',
          details: { todos: [{ content: 'old', status: 'completed' }] },
        },
      },
      {
        type: 'message',
        message: { role: 'toolResult', toolName: 'todo', details: { todos: openTodos } },
      },
    ]);
    expect(state).toMatchObject({ goal: '', note: '', todos: openTodos });
  });

  it('returns an empty state for old sessions with neither sidecar nor todo', () => {
    const state = hydrateWorkingState([{ type: 'message', message: { role: 'user' } }]);
    expect(renderWorkingState(state)).toBe('');
  });
});

describe('working state extension injection', () => {
  it('injects the state on every context call before and after compaction without mutating originals', () => {
    const store = new WorkingStateStore();
    store.update({ goal: 'Ship working state', note: 'tests running', todos: openTodos });
    const h = mount(createWorkingStateExtension(store, { now: () => 42 }));

    const before = [{ role: 'user', content: 'do the thing' }];
    const beforeOut = h.emitContext(before);
    expect(messageText(beforeOut[0])).toContain('<working_state>');
    expect(messageText(beforeOut[0])).toContain('Goal: Ship working state');
    expect(messageText(beforeOut[0])).toContain('[~] write tests');
    expect(messageText(before[0])).toBe('do the thing');

    const summary = { role: 'compactionSummary', summary: '## Goal\nShip working state' };
    const after = [
      { role: 'user', content: 'earlier' },
      { role: 'toolResult', content: 'tool output' },
      summary,
    ];
    const afterOut = h.emitContext(after);
    expect(messageText(afterOut[afterOut.length - 1])).toContain('<working_state>');
    expect(messageText(afterOut[afterOut.length - 1])).toContain('Note: tests running');
    expect(summary.summary).toBe('## Goal\nShip working state');

    const toolLoop = [
      { role: 'user', content: 'continue' },
      { role: 'assistant', content: [{ type: 'text', text: 'calling tool' }] },
      { role: 'toolResult', content: 'ok' },
    ];
    const loopOut = h.emitContext(toolLoop);
    expect(messageText(loopOut[loopOut.length - 1])).toContain('<working_state>');
  });

  it('leaves context untouched when state is empty and rehydrates on session_tree', () => {
    const store = new WorkingStateStore();
    const h = mount(createWorkingStateExtension(store));
    const messages = [{ role: 'user', content: 'hello' }];
    expect(h.emitContext(messages)).toBe(messages);

    h.emitSessionTree({
      sessionManager: {
        getBranch: () => [
          {
            type: 'custom',
            customType: WORKING_STATE_ENTRY,
            data: { v: 1, goal: 'rewound', note: '', todos: [] },
          },
        ],
      },
    });
    expect(store.getState().goal).toBe('rewound');
    expect(messageText(h.emitContext(messages)[0])).toContain('Goal: rewound');
  });
});

describe('working state session persistence, resume and fork', () => {
  it('persists through the todo tool and survives resume, fork, and a compaction entry', async () => {
    const root = workspace();
    const cwd = path.join(root, 'workspace');
    const sessionDir = path.join(root, 'sessions');
    const manager = SessionManager.create(cwd, sessionDir);
    const store = new WorkingStateStore();
    store.hydrate(manager.getBranch());
    store.setPersistHandler((state) => manager.appendCustomEntry(WORKING_STATE_ENTRY, state));

    const tool = createTodoTool(undefined, store);
    await tool.execute(
      'call-1',
      { todos: openTodos, goal: 'ship sidecar', note: 'unit tests written' },
      undefined,
      undefined,
      undefined as never
    );
    expect(store.getState()).toMatchObject({
      goal: 'ship sidecar',
      note: 'unit tests written',
      todos: openTodos,
    });
    expect(
      manager
        .getBranch()
        .some((entry) => entry.type === 'custom' && entry.customType === WORKING_STATE_ENTRY)
    ).toBe(true);

    const leafId = manager.appendMessage({
      role: 'user',
      content: 'anchor',
      timestamp: Date.now(),
    } as never);
    const sourceFile = manager.getSessionFile();
    expect(sourceFile).toBeTruthy();

    // resume：重开原会话文件
    const resumed = SessionManager.open(sourceFile!, sessionDir, cwd);
    const resumedStore = new WorkingStateStore();
    resumedStore.hydrate(resumed.getBranch());
    expect(resumedStore.getState()).toMatchObject({
      goal: 'ship sidecar',
      note: 'unit tests written',
      todos: openTodos,
    });

    // fork：从锚点分叉出的新会话带上当时的 working state
    const forkSource = SessionManager.open(sourceFile!, sessionDir, cwd);
    const forkFile = forkSource.createBranchedSession(leafId);
    expect(forkFile).toBeTruthy();
    const forked = SessionManager.open(forkFile!, sessionDir, cwd);
    const forkedStore = new WorkingStateStore();
    forkedStore.hydrate(forked.getBranch());
    expect(forkedStore.getState()).toMatchObject({
      goal: 'ship sidecar',
      note: 'unit tests written',
      todos: openTodos,
    });

    // 压缩条目在 sidecar 之后：恢复时仍以 sidecar 为准
    const compactedState = hydrateWorkingState([
      ...resumed.getBranch(),
      {
        type: 'compaction',
        summary: '## Goal\nship sidecar\n## Next Steps\n- (maintained in working state)',
      },
    ]);
    expect(compactedState).toMatchObject({ goal: 'ship sidecar', todos: openTodos });
  });

  it('hydrates legacy todo toolResult entries written by an old session manager', () => {
    const root = workspace();
    const cwd = path.join(root, 'workspace');
    const sessionDir = path.join(root, 'sessions');
    const manager = SessionManager.create(cwd, sessionDir);
    manager.appendMessage({
      role: 'toolResult',
      toolName: 'todo',
      toolCallId: 'old-1',
      content: [{ type: 'text', text: 'Todos (0/2 done)' }],
      details: { todos: openTodos },
      isError: false,
      timestamp: Date.now(),
    } as never);
    const store = new WorkingStateStore();
    store.hydrate(manager.getBranch());
    expect(store.getState()).toMatchObject({ goal: '', note: '', todos: openTodos });
  });

  it('resume 恢复完整清单：sidecar 镜像超预算时仍保留最后一条 todo toolResult 的原清单', async () => {
    const root = workspace();
    const cwd = path.join(root, 'workspace');
    const sessionDir = path.join(root, 'sessions');
    const manager = SessionManager.create(cwd, sessionDir);
    const store = new WorkingStateStore();
    store.setPersistHandler((state) => manager.appendCustomEntry(WORKING_STATE_ENTRY, state));
    const tool = createTodoTool(undefined, store);
    const longTodos: TodoItem[] = Array.from({ length: 6 }, (_, i) => ({
      content: `${i}-${'x'.repeat(98)}`,
      status: i === 0 ? 'in_progress' : 'pending',
    }));
    await tool.execute(
      'call-1',
      { todos: longTodos, goal: 'g'.repeat(200), note: 'n'.repeat(300) },
      undefined,
      undefined,
      undefined as never
    );
    expect(store.getState().todos.length).toBe(4);
    manager.appendMessage({
      role: 'toolResult',
      toolName: 'todo',
      toolCallId: 'call-1',
      content: [{ type: 'text', text: 'ok' }],
      details: { todos: longTodos },
      isError: false,
      timestamp: Date.now(),
    } as never);
    manager.appendMessage({ role: 'user', content: 'anchor', timestamp: Date.now() } as never);
    const file = manager.getSessionFile();
    expect(file).toBeTruthy();
    const resumed = SessionManager.open(file!, sessionDir, cwd);
    const resumedStore = new WorkingStateStore();
    resumedStore.hydrate(resumed.getBranch());
    expect(resumedStore.getState().todos.length).toBe(4);
    const resumedTool = createTodoTool(undefined, resumedStore);
    const result = await resumedTool.execute(
      'call-2',
      { note: 'after resume' },
      undefined,
      undefined,
      undefined as never
    );
    expect(result.details).toEqual({ todos: longTodos });
  });
});
