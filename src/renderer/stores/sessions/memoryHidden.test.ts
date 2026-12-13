import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cachedPartializeSessions } from './persistSnapshot';

// 极简 Main 权威：version 对上才接受，接受即 +1；与 registry 的乐观锁同口径
const authority = {
  conversations: [] as { conversationId: string; projectId: string; version: number }[],
};
const setConversationMemoryHidden = vi.fn(
  async (request: { conversationId: string; version: number; memoryHidden: boolean }) => {
    const record = authority.conversations.find(
      (conversation) => conversation.conversationId === request.conversationId
    );
    if (!record || record.version !== request.version) {
      return { accepted: false as const, error: 'Conversation authority is stale or unavailable.' };
    }
    record.version += 1;
    return { accepted: true as const, value: { ...record } };
  }
);
const authorityChanged: ((projection: unknown) => void)[] = [];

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
    },
    agentDispatch: {
      bindSource: vi.fn(),
      registerModelSelection: vi.fn(),
      dispatch: vi.fn(),
      onEvent: vi.fn(() => vi.fn()),
    },
    sourceAuthority: {
      read: vi.fn(async () => ({
        projects: [],
        conversations: authority.conversations.map((conversation) => ({ ...conversation })),
      })),
      onChanged: vi.fn((listener: (projection: unknown) => void) => {
        authorityChanged.push(listener);
        return vi.fn();
      }),
      createProject: vi.fn(),
      selectProject: vi.fn(),
      removeProject: vi.fn(),
      createConversation: vi.fn(),
      selectConversation: vi.fn(),
      endConversation: vi.fn(async () => ({ accepted: false as const, error: 'test' })),
      removeConversation: vi.fn(async () => ({ accepted: false as const, error: 'test' })),
      updateConversationSelection: vi.fn(),
      setConversationMemoryHidden,
    },
  },
});

const sessions = await import('./index');

const conv = (id: string) => ({
  id,
  projectId: 'project',
  title: id,
  started: false,
  spawning: false,
  status: 'idle',
  messages: [],
  createdAt: 1,
});
const hiddenOf = (id: string) =>
  sessions.useSessionsStore.getState().conversations[id]?.memoryHidden;

beforeEach(() => {
  setConversationMemoryHidden.mockClear();
  authority.conversations = [{ conversationId: 'a', projectId: 'project', version: 1 }];
  sessions.useSessionsStore.setState({
    conversations: { a: conv('a'), b: conv('b') },
    order: ['a', 'b'],
    activeId: null,
  } as never);
});

describe('setConversationMemoryHidden', () => {
  it('每次切换只调一次 IPC，带上 Main 当前 version；成功后本地立即镜像，取消后删掉标记', async () => {
    const store = sessions.useSessionsStore.getState();
    await expect(store.setConversationMemoryHidden('a', true)).resolves.toBe(true);
    expect(setConversationMemoryHidden).toHaveBeenCalledTimes(1);
    expect(setConversationMemoryHidden).toHaveBeenLastCalledWith(
      expect.objectContaining({ conversationId: 'a', version: 1, memoryHidden: true })
    );
    expect(hiddenOf('a')).toBe(true);

    await expect(store.setConversationMemoryHidden('a', false)).resolves.toBe(true);
    expect(setConversationMemoryHidden).toHaveBeenCalledTimes(2);
    expect(setConversationMemoryHidden).toHaveBeenLastCalledWith(
      expect.objectContaining({ conversationId: 'a', version: 2, memoryHidden: false })
    );
    expect(hiddenOf('a')).toBeUndefined();
  });

  it('Main 拒绝时返回 false，本地标记不动', async () => {
    setConversationMemoryHidden.mockResolvedValueOnce({ accepted: false, error: 'stale' });
    await expect(
      sessions.useSessionsStore.getState().setConversationMemoryHidden('a', true)
    ).resolves.toBe(false);
    expect(hiddenOf('a')).toBeUndefined();
  });

  it('权威里没有这条会话：不发请求，返回 false', async () => {
    await expect(
      sessions.useSessionsStore.getState().setConversationMemoryHidden('b', true)
    ).resolves.toBe(false);
    expect(setConversationMemoryHidden).not.toHaveBeenCalled();
    expect(hiddenOf('b')).toBeUndefined();
  });

  it('IPC 抛错也只返回 false，不把 rejection 抛给调用方，本地标记不动', async () => {
    setConversationMemoryHidden.mockRejectedValueOnce(new Error('ipc broken'));
    await expect(
      sessions.useSessionsStore.getState().setConversationMemoryHidden('a', true)
    ).resolves.toBe(false);
    expect(hiddenOf('a')).toBeUndefined();
  });

  it('Main 广播的投影覆盖本地镜像，两个方向都生效', () => {
    const broadcast = (memoryHidden?: true) => {
      for (const listener of authorityChanged) {
        listener({
          projects: [],
          conversations: [
            {
              conversationId: 'b',
              projectId: 'project',
              kind: 'root',
              lifecycle: 'draft',
              version: 3,
              ...(memoryHidden ? { memoryHidden } : {}),
            },
          ],
        });
      }
    };
    expect(authorityChanged.length).toBeGreaterThan(0);
    broadcast(true);
    expect(hiddenOf('b')).toBe(true);
    broadcast();
    expect(sessions.useSessionsStore.getState().conversations.b).not.toHaveProperty('memoryHidden');
  });

  it('隐身标记不随 partialize 落盘，由 Main 投影回填', async () => {
    await sessions.useSessionsStore.getState().setConversationMemoryHidden('a', true);
    const state = sessions.useSessionsStore.getState();
    const persisted = cachedPartializeSessions({
      conversations: state.conversations,
      order: state.order,
      activeId: state.activeId,
    });
    expect(persisted.conversations.a).toBeDefined();
    expect(persisted.conversations.a).not.toHaveProperty('memoryHidden');
  });
});
