import { describe, expect, it, vi } from 'vitest';

const local = new Map<string, string>();
vi.stubGlobal('localStorage', {
  get length() {
    return local.size;
  },
  key: (index: number) => [...local.keys()][index] ?? null,
  getItem: (key: string) => local.get(key) ?? null,
  setItem: (key: string, value: string) => void local.set(key, value),
  removeItem: (key: string) => void local.delete(key),
});

vi.stubGlobal('navigator', { language: 'en-US' });
vi.stubGlobal('document', {
  documentElement: {
    dataset: {},
    lang: 'en',
    classList: { toggle: vi.fn() },
    style: { setProperty: vi.fn(), removeProperty: vi.fn() },
  },
});
vi.stubGlobal('window', {
  matchMedia: () => ({ matches: false, addEventListener: vi.fn() }),
  electronAPI: {
    settings: {
      read: vi.fn(async () => null),
      writeKey: vi.fn(async () => true),
      onChanged: vi.fn(),
    },
    capabilities: { onAsk: vi.fn(() => vi.fn()), respond: vi.fn(async () => ({ ok: true })) },
    agent: {
      onFocusSession: vi.fn(),
      onEvent: vi.fn(() => vi.fn()),
      requestSnapshot: vi.fn(async () => ({ ok: true })),
      spawn: vi.fn(async () => ({ ok: true })),
      prompt: vi.fn(async () => ({ ok: true })),
      release: vi.fn(async () => ({ ok: true })),
      abort: vi.fn(async () => ({ ok: true })),
      dismissCoworker: vi.fn(async () => ({ ok: true })),
      setSessionMuted: vi.fn(),
    },
    agentDispatch: {
      bindSource: vi.fn(),
      registerModelSelection: vi.fn(),
      dispatch: vi.fn(),
      onEvent: vi.fn(() => vi.fn()),
    },
    sourceAuthority: {
      read: vi.fn(async () => ({ projects: [], conversations: [] })),
      onChanged: vi.fn(() => vi.fn()),
      createProject: vi.fn(),
      selectProject: vi.fn(),
      removeProject: vi.fn(),
      createConversation: vi.fn(),
      selectConversation: vi.fn(),
      endConversation: vi.fn(async () => ({ accepted: false as const, error: 'test' })),
      removeConversation: vi.fn(async () => ({ accepted: false as const, error: 'test' })),
      updateConversationSelection: vi.fn(),
    },
  },
});

const sessions = await import('./index');
const { composerDrafts } = await import('@/lib/composerDrafts');

const conv = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  projectId: 'project',
  title: id,
  started: false,
  spawning: false,
  status: 'idle',
  messages: [],
  createdAt: 1,
  lastActiveAt: 10,
  ...extra,
});

const draft = (text: string) => ({
  segments: [{ type: 'text' as const, text }],
  images: [],
  slashes: [],
});

describe('删除会话清理输入框草稿', () => {
  it('删除会话（含其 coworker）后草稿从磁盘消失，其它会话的草稿不动', () => {
    sessions.useSessionsStore.setState({
      conversations: {
        a: conv('a', { coworkerIds: ['cw'] }),
        cw: conv('cw', { parentId: 'a' }),
        b: conv('b'),
      },
      order: ['a', 'b'],
      activeId: 'a',
    } as never);
    composerDrafts.set('a', draft('a 的草稿'));
    composerDrafts.set('cw', draft('coworker 的草稿'));
    composerDrafts.set('b', draft('b 的草稿'));

    sessions.useSessionsStore.getState().removeConversation('a');

    expect(sessions.useSessionsStore.getState().conversations.a).toBeUndefined();
    expect(composerDrafts.get('a')).toBeUndefined();
    expect(composerDrafts.get('cw')).toBeUndefined();
    // 只管草稿键：localStorage 里还有其它功能的键（如轮次折叠态），不影响这条结论
    expect([...local.keys()].filter((key) => key.startsWith('enso-composer-draft:'))).toEqual([
      'enso-composer-draft:b',
    ]);
    expect(composerDrafts.get('b')?.segments).toEqual([{ type: 'text', text: 'b 的草稿' }]);
  });

  it('归档不清草稿：归档可撤销', () => {
    sessions.useSessionsStore.setState({
      conversations: { b: conv('b') },
      order: ['b'],
      activeId: 'b',
    } as never);
    composerDrafts.set('b', draft('留着'));
    sessions.useSessionsStore.getState().toggleArchiveConversation('b');
    expect(local.has('enso-composer-draft:b')).toBe(true);
  });
});
