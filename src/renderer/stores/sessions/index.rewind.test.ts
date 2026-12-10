import { expandSkillCommands } from '@shared/skillCommands';
import type { RendererAgentEvent, SourceAuthorityProjection } from '@shared/types/agent';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  agentFork,
  agentRewind,
  agentSpawn,
  bindSessionProjection,
  installSessionGlobals,
  loadSessionModules,
  onAgentEvent,
  requestSnapshot,
  seedParent,
  sessionsModule,
  settingsModule,
} from './index.testUtils';

let sourceProjection: SourceAuthorityProjection = { projects: [], conversations: [] };
let nextConversationId = 'parent';
bindSessionProjection({
  get sourceProjection() {
    return sourceProjection;
  },
  set sourceProjection(value) {
    sourceProjection = value;
  },
  get nextConversationId() {
    return nextConversationId;
  },
  set nextConversationId(value) {
    nextConversationId = value;
  },
});
installSessionGlobals();

const rewindMessages = () =>
  ['one', 'two'].map((text) => ({
    role: 'user' as const,
    entryId: `entry-${text}`,
    content: [{ type: 'text' as const, text }],
  }));

function emitRewindSnapshot(sessionId = 'parent') {
  onAgentEvent?.({
    type: 'snapshot',
    partial: true,
    sessions: [
      {
        identity: { sessionId, generation: 'g-ready' },
        status: 'idle',
        messages: rewindMessages(),
        commands: [],
      },
    ],
  });
}

function enableRewindResumeModel() {
  settingsModule.useSettingsStore.setState({
    projects: [{ id: 'project', name: 'Project', path: '/workspace' }],
    providers: [
      {
        id: 'p1',
        name: 'p1',
        api: 'openai-completions',
        apiKey: 'k',
        baseUrl: 'https://example.test/v1',
        enabled: true,
        models: [{ id: 'm1' }],
      },
    ],
    defaultModel: { providerId: 'p1', modelId: 'm1' },
  });
}

describe('rewind 在 failed 状态放行、running 仍拦截', () => {
  beforeAll(async () => {
    await loadSessionModules();
  });

  beforeEach(async () => {
    agentRewind.mockClear();
    agentSpawn.mockClear();
    agentSpawn.mockResolvedValue({ ok: true });
    nextConversationId = 'parent';
    sourceProjection = {
      projects: [
        {
          projectId: 'project',
          canonicalPath: '/workspace',
          state: 'active',
          version: 1,
        },
      ],
      conversations: [],
    };
    sessionsModule.useSessionsStore.setState({
      conversations: {},
      order: [],
      activeId: null,
    });
    settingsModule.useSettingsStore.setState({
      projects: [{ id: 'project', name: 'Project', path: '/workspace' }],
    });
    await seedParent();
    sessionsModule.useSessionsStore.setState((state) => ({
      conversations: {
        ...state.conversations,
        parent: { ...state.conversations.parent, messages: rewindMessages() },
      },
    }));
  });

  it('status:failed 时调用 window.electronAPI.agent.rewind', () => {
    sessionsModule.useSessionsStore.setState((state) => ({
      conversations: {
        ...state.conversations,
        parent: {
          ...state.conversations.parent,
          started: true,
          spawning: false,
          status: 'failed' as const,
          generation: 'g1',
        },
      },
    }));
    sessionsModule.useSessionsStore.getState().rewind('parent', 0, false);
    expect(agentRewind).toHaveBeenCalledWith('parent', 'entry-two', false);
  });

  it.each([false, true])(
    '未确认继续不裁剪进度、不唤醒或下发回退（restoreFiles=%s）',
    (restoreFiles) => {
      const messages = [
        { role: 'user', entryId: 'execute', content: [{ type: 'text' as const, text: 'execute' }] },
        {
          role: 'toolResult',
          toolName: 'todo',
          content: [],
          todos: [{ content: 'done', status: 'completed' as const }],
        },
        { role: 'user', optimistic: true, content: [{ type: 'text' as const, text: 'continue' }] },
      ];
      sessionsModule.useSessionsStore.setState((state) => ({
        conversations: {
          ...state.conversations,
          parent: {
            ...state.conversations.parent,
            started: true,
            spawning: false,
            status: 'failed',
            messages,
          },
        },
      }));
      sessionsModule.useSessionsStore.getState().rewind('parent', 0, restoreFiles);
      expect(agentRewind).not.toHaveBeenCalled();
      expect(agentSpawn).not.toHaveBeenCalled();
      const after = sessionsModule.useSessionsStore.getState().conversations.parent;
      expect(after.messages).toEqual(messages);
      expect(after.rewinding).toBeFalsy();
      expect(after.restoringFiles).toBeFalsy();
    }
  );

  it('回退已确认目标使用 ID，后面的未确认消息不使 worker 选错轮次', () => {
    const messages = [
      { role: 'user', entryId: 'execute', content: [] },
      { role: 'user', entryId: 'continue', content: [] },
      { role: 'user', optimistic: true, content: [] },
    ];
    sessionsModule.useSessionsStore.setState((state) => ({
      conversations: {
        ...state.conversations,
        parent: {
          ...state.conversations.parent,
          started: true,
          spawning: false,
          status: 'failed',
          messages,
        },
      },
    }));
    sessionsModule.useSessionsStore.getState().rewind('parent', 1, false);
    expect(agentRewind).toHaveBeenCalledWith('parent', 'continue', false);
    expect(sessionsModule.useSessionsStore.getState().conversations.parent.messages).toEqual([
      messages[0],
    ]);
  });

  it.each(['rejected', 'offline'])(
    '回退投递失败恢复原进度，不留下乐观截断（%s）',
    async (error) => {
      const store = sessionsModule.useSessionsStore;
      store.setState((state) => ({
        conversations: {
          ...state.conversations,
          parent: { ...state.conversations.parent, started: true, spawning: false, status: 'idle' },
        },
      }));
      const messages = store.getState().conversations.parent.messages;
      if (error === 'rejected') agentRewind.mockResolvedValueOnce({ ok: false, error });
      else agentRewind.mockRejectedValueOnce(new Error(error));
      store.getState().rewind('parent', 0, true);
      await vi.waitFor(() => {
        const after = store.getState().conversations.parent;
        expect(after.messages).toEqual(messages);
        expect(after.rewinding).toBeFalsy();
        expect(after.restoringFiles).toBeFalsy();
        expect(after.error).toBe(error);
      });
    }
  );

  it('热会话回退立刻截掉目标 user 及之后，不空等 worker', () => {
    const user = (text: string) => ({
      role: 'user' as const,
      entryId: `entry-${text}`,
      content: [{ type: 'text' as const, text }],
    });
    const assistant = (text: string) => ({
      role: 'assistant' as const,
      content: [{ type: 'text' as const, text }],
    });
    sessionsModule.useSessionsStore.setState((state) => ({
      conversations: {
        ...state.conversations,
        parent: {
          ...state.conversations.parent,
          started: true,
          spawning: false,
          status: 'idle' as const,
          generation: 'g1',
          messages: [user('one'), assistant('a'), user('two'), assistant('b')],
        },
      },
    }));
    const revisionBefore =
      sessionsModule.useSessionsStore.getState().workspaceRevisionByConversation.parent ?? 0;
    sessionsModule.useSessionsStore.getState().rewind('parent', 0, false);
    expect(agentRewind).toHaveBeenCalledWith('parent', 'entry-two', false);
    expect(sessionsModule.useSessionsStore.getState().conversations.parent.messages).toEqual([
      user('one'),
      assistant('a'),
    ]);
    expect(sessionsModule.useSessionsStore.getState().conversations.parent).toMatchObject({
      draftText: 'two',
      rewinding: true,
      restoringFiles: undefined,
    });
    expect(sessionsModule.useSessionsStore.getState().workspaceRevisionByConversation.parent).toBe(
      revisionBefore + 1
    );
  });

  it('回退第一条：时间线空窗，不把空窗当缺正文去拉快照', () => {
    requestSnapshot.mockClear();
    const user = (text: string) => ({
      role: 'user' as const,
      entryId: `entry-${text}`,
      content: [{ type: 'text' as const, text }],
    });
    const assistant = (text: string) => ({
      role: 'assistant' as const,
      content: [{ type: 'text' as const, text }],
    });
    sessionsModule.useSessionsStore.setState((state) => ({
      conversations: {
        ...state.conversations,
        parent: {
          ...state.conversations.parent,
          started: true,
          spawning: false,
          status: 'idle' as const,
          generation: 'g1',
          historyLoadAttempted: undefined,
          messages: [user('first'), assistant('a'), user('second'), assistant('b')],
        },
      },
    }));
    sessionsModule.useSessionsStore.getState().rewind('parent', 1, false);
    const conversation = sessionsModule.useSessionsStore.getState().conversations.parent;
    expect(conversation.messages).toEqual([]);
    expect(conversation.draftText).toBe('first');
    expect(conversation.historyLoadAttempted).toBe(true);
    onAgentEvent?.({
      type: 'messages-truncated',
      identity: { sessionId: 'parent', generation: 'g1' },
      seq: 1,
      length: 0,
    });
    expect(requestSnapshot).not.toHaveBeenCalled();
  });

  it('尾窗内回退第一条：补前缀快照，不把更长的旧会话写回', () => {
    requestSnapshot.mockClear();
    const user = (text: string) => ({
      role: 'user' as const,
      entryId: `entry-${text}`,
      content: [{ type: 'text' as const, text }],
    });
    const assistant = (text: string) => ({
      role: 'assistant' as const,
      content: [{ type: 'text' as const, text }],
    });
    const prefix = [user('kept-a'), assistant('kept-b')];
    sessionsModule.useSessionsStore.setState((state) => ({
      conversations: {
        ...state.conversations,
        parent: {
          ...state.conversations.parent,
          started: true,
          spawning: false,
          status: 'idle' as const,
          generation: 'g1',
          historyBaseIndex: 40,
          messages: [user('first-in-window'), assistant('a'), user('second'), assistant('b')],
        },
      },
    }));
    sessionsModule.useSessionsStore.getState().rewind('parent', 1, false);
    expect(sessionsModule.useSessionsStore.getState().conversations.parent.messages).toEqual([]);
    expect(sessionsModule.useSessionsStore.getState().conversations.parent.historyBaseIndex).toBe(
      40
    );
    onAgentEvent?.({
      type: 'messages-truncated',
      identity: { sessionId: 'parent', generation: 'g1' },
      seq: 1,
      length: 40,
    });
    expect(requestSnapshot).toHaveBeenCalledWith('parent');
    onAgentEvent?.({
      type: 'snapshot',
      partial: true,
      sessions: [
        {
          identity: { sessionId: 'parent', generation: 'g1' },
          status: 'idle',
          messages: prefix,
          commands: [],
        },
      ],
    });
    expect(sessionsModule.useSessionsStore.getState().conversations.parent.messages).toEqual(
      prefix
    );
    onAgentEvent?.({
      type: 'snapshot',
      partial: true,
      sessions: [
        {
          identity: { sessionId: 'parent', generation: 'g1' },
          status: 'idle',
          messages: [...prefix, ...Array.from({ length: 40 }, (_, i) => user(`stale-${i}`))],
          commands: [],
        },
      ],
    });
    expect(sessionsModule.useSessionsStore.getState().conversations.parent.messages).toEqual(
      prefix
    );
  });

  it('尾窗内回退最后一条也要补前缀快照', () => {
    requestSnapshot.mockClear();
    vi.setSystemTime(Date.now() + 3_000);
    const user = (text: string) => ({
      role: 'user' as const,
      entryId: `entry-${text}`,
      content: [{ type: 'text' as const, text }],
    });
    const assistant = (text: string) => ({
      role: 'assistant' as const,
      content: [{ type: 'text' as const, text }],
    });
    sessionsModule.useSessionsStore.setState((state) => ({
      conversations: {
        ...state.conversations,
        parent: {
          ...state.conversations.parent,
          started: true,
          spawning: false,
          status: 'idle' as const,
          generation: 'g1',
          historyBaseIndex: 40,
          messages: [user('first-in-window'), assistant('a'), user('second'), assistant('b')],
        },
      },
    }));
    sessionsModule.useSessionsStore.getState().rewind('parent', 0, false);
    expect(sessionsModule.useSessionsStore.getState().conversations.parent.messages).toEqual([
      user('first-in-window'),
      assistant('a'),
    ]);
    onAgentEvent?.({
      type: 'messages-truncated',
      identity: { sessionId: 'parent', generation: 'g1' },
      seq: 1,
      length: 42,
    });
    expect(requestSnapshot).toHaveBeenCalledWith('parent');
    vi.useRealTimers();
  });

  it('回退中的全量快照不能把刚裁掉的旧会话写回', () => {
    const user = (text: string) => ({
      role: 'user' as const,
      entryId: `entry-${text}`,
      content: [{ type: 'text' as const, text }],
    });
    sessionsModule.useSessionsStore.setState((state) => ({
      conversations: {
        ...state.conversations,
        parent: {
          ...state.conversations.parent,
          started: true,
          spawning: false,
          status: 'idle' as const,
          generation: 'g1',
          messages: [user('one'), user('two')],
        },
      },
    }));
    sessionsModule.useSessionsStore.getState().rewind('parent', 0, false);
    expect(sessionsModule.useSessionsStore.getState().conversations.parent.messages).toEqual([
      user('one'),
    ]);
    onAgentEvent?.({
      type: 'snapshot',
      partial: true,
      sessions: [
        {
          identity: { sessionId: 'parent', generation: 'g1' },
          status: 'idle',
          messages: [user('one'), user('two'), user('stale')],
          commands: [],
        },
      ],
    });
    expect(sessionsModule.useSessionsStore.getState().conversations.parent.messages).toEqual([
      user('one'),
    ]);
  });

  it('对话+文件立刻标 restoringFiles，草稿不等 worker', () => {
    const user = (text: string) => ({
      role: 'user' as const,
      entryId: `entry-${text}`,
      content: [{ type: 'text' as const, text }],
    });
    sessionsModule.useSessionsStore.setState((state) => ({
      conversations: {
        ...state.conversations,
        parent: {
          ...state.conversations.parent,
          started: true,
          spawning: false,
          status: 'idle' as const,
          generation: 'g1',
          messages: [user('keep'), user('back')],
        },
      },
    }));
    sessionsModule.useSessionsStore.getState().rewind('parent', 0, true);
    expect(sessionsModule.useSessionsStore.getState().conversations.parent).toMatchObject({
      draftText: 'back',
      rewinding: true,
      restoringFiles: true,
    });
  });

  it('rewind-done 清 rewinding；filesRestored 清 restoringFiles；不覆盖已改草稿', () => {
    sessionsModule.useSessionsStore.setState((state) => ({
      conversations: {
        ...state.conversations,
        parent: {
          ...state.conversations.parent,
          started: true,
          spawning: false,
          status: 'idle' as const,
          generation: 'g1',
          messages: [
            { role: 'user', entryId: 'entry-keep', content: [{ type: 'text', text: 'keep' }] },
            { role: 'user', entryId: 'entry-back', content: [{ type: 'text', text: 'back' }] },
          ],
        },
      },
    }));
    sessionsModule.useSessionsStore.getState().rewind('parent', 0, true);
    sessionsModule.useSessionsStore.setState((state) => ({
      conversations: {
        ...state.conversations,
        parent: { ...state.conversations.parent, draftText: 'edited' },
      },
    }));
    onAgentEvent?.({
      type: 'rewind-done',
      identity: { sessionId: 'parent', generation: 'g1' },
      seq: 1,
      editorText: 'back',
    });
    expect(sessionsModule.useSessionsStore.getState().conversations.parent).toMatchObject({
      draftText: 'edited',
      rewinding: undefined,
      restoringFiles: true,
    });
    const revisionAfterRewind =
      sessionsModule.useSessionsStore.getState().workspaceRevisionByConversation.parent ?? 0;
    onAgentEvent?.({
      type: 'rewind-done',
      identity: { sessionId: 'parent', generation: 'g1' },
      seq: 2,
      filesRestored: true,
    });
    expect(sessionsModule.useSessionsStore.getState().conversations.parent).toMatchObject({
      draftText: 'edited',
      restoringFiles: undefined,
    });
    expect(sessionsModule.useSessionsStore.getState().workspaceRevisionByConversation.parent).toBe(
      revisionAfterRewind + 1
    );
  });

  describe('带 skill 的消息回退', () => {
    const poteto = {
      name: 'poteto-mode',
      filePath: '/p/poteto-mode/SKILL.md',
      baseDir: '/p/poteto-mode',
    };
    // 与 pi 存进会话的 user 正文一致：/skill:poteto-mode 已展开成 XML 块
    const sent = expandSkillCommands(
      '/skill:poteto-mode 修 bug',
      (name) => (name === poteto.name ? poteto : undefined),
      () => '# Poteto'
    );

    function rewindSkillMessage(): string | undefined {
      sessionsModule.useSessionsStore.setState((state) => ({
        conversations: {
          ...state.conversations,
          parent: {
            ...state.conversations.parent,
            started: true,
            spawning: false,
            status: 'idle' as const,
            generation: 'g1',
            messages: [
              { role: 'user', entryId: 'entry-skill', content: [{ type: 'text', text: sent }] },
            ],
          },
        },
      }));
      sessionsModule.useSessionsStore.getState().rewind('parent', 0, false);
      // 输入框消费乐观草稿后清空 store，随后 worker 的 rewind-done 带回会话里存的原文
      sessionsModule.useSessionsStore.getState().clearDraft('parent');
      onAgentEvent?.({
        type: 'rewind-done',
        identity: { sessionId: 'parent', generation: 'g1' },
        seq: 1,
        editorText: sent,
      });
      return sessionsModule.useSessionsStore.getState().conversations.parent.draftText;
    }

    it('rewind-done 回填的是 /skill: 引用和正文，不是展开后的 XML', () => {
      expect(rewindSkillMessage()).toBe('/skill:poteto-mode 修 bug');
    });

    it('poteto-mode 开着时原样再发，只展开一个 poteto-mode 块', () => {
      const draft = rewindSkillMessage() ?? '';
      // pstack 插件 input 拦截：已以 /skill:poteto-mode 开头就不再前置
      const intercepted = /^\/skill:poteto-mode(?:\s|$)/.test(draft)
        ? draft
        : `/skill:poteto-mode ${draft}`;
      const expanded = expandSkillCommands(
        intercepted,
        (name) => (name === poteto.name ? poteto : undefined),
        () => '# Poteto'
      );
      expect(expanded.match(/<skill name="poteto-mode"/g)).toHaveLength(1);
    });
  });

  // 真实场景：回退 IPC 已返回 ok 后 worker 退出 / 会话被释放或拒绝，或 worker 侧 navigateTree
  // 抛错只发 status failed；rewind-done 永远不会到达，send 一直返回 rewind in progress、回退入口隐藏
  it.each<[string, RendererAgentEvent]>([
    ['worker-exited', { type: 'worker-exited' }],
    [
      'parent-ended',
      {
        type: 'parent-ended',
        identity: { sessionId: 'parent', generation: 'g1' },
        seq: 1,
        reason: 'released',
      },
    ],
    [
      'parent-rejected',
      {
        type: 'parent-rejected',
        identity: { sessionId: 'parent', generation: 'g1' },
        seq: 0,
        reason: 'worker unavailable',
      },
    ],
    [
      'status failed',
      {
        type: 'status',
        identity: { sessionId: 'parent', generation: 'g1' },
        seq: 1,
        status: 'failed',
        error: 'navigate failed',
      },
    ],
  ])('回退进行中收到 %s：解除回退锁，之后发送照常上屏', async (_name, event) => {
    const store = sessionsModule.useSessionsStore;
    store.setState((state) => ({
      conversations: {
        ...state.conversations,
        parent: {
          ...state.conversations.parent,
          started: true,
          spawning: false,
          status: 'idle' as const,
          generation: 'g1',
        },
      },
    }));
    store.getState().rewind('parent', 0, true);
    expect(agentRewind).toHaveBeenCalledWith('parent', 'entry-two', true);
    expect(store.getState().conversations.parent).toMatchObject({
      rewinding: true,
      restoringFiles: true,
    });
    onAgentEvent?.(event);
    const before = store.getState().conversations.parent.messages.length;
    const error = await store
      .getState()
      .send('next', { providerId: 'p1', modelId: 'm1', cwd: '/workspace' }, undefined, 'parent');
    expect(error).toBeNull();
    const after = store.getState().conversations.parent;
    expect(after.messages).toHaveLength(before + 1);
    expect(after.rewinding).toBeFalsy();
    expect(after.restoringFiles).toBeFalsy();
  });

  it('status:running 时不调用 window.electronAPI.agent.rewind', () => {
    sessionsModule.useSessionsStore.setState((state) => ({
      conversations: {
        ...state.conversations,
        parent: {
          ...state.conversations.parent,
          started: true,
          spawning: false,
          status: 'running' as const,
          generation: 'g1',
        },
      },
    }));
    sessionsModule.useSessionsStore.getState().rewind('parent', 0, false);
    expect(agentRewind).not.toHaveBeenCalled();
  });

  it('started 但仍 spawning（尚未 parent-ready）时不下发 rewind', () => {
    sessionsModule.useSessionsStore.setState((state) => ({
      conversations: {
        ...state.conversations,
        parent: {
          ...state.conversations.parent,
          started: true,
          spawning: true,
          status: 'idle' as const,
          generation: 'g1',
        },
      },
    }));
    sessionsModule.useSessionsStore.getState().rewind('parent', 0, false);
    expect(agentRewind).not.toHaveBeenCalled();
  });

  it('热路径 spawning 时等待；空 snapshot 不发，含该会话 snapshot 后只发一次', async () => {
    sessionsModule.useSessionsStore.setState((state) => ({
      conversations: {
        ...state.conversations,
        parent: {
          ...state.conversations.parent,
          started: true,
          spawning: true,
          status: 'idle' as const,
          sessionFile: '/tmp/cold.jsonl',
          generation: 'g-ready',
        },
      },
    }));
    sessionsModule.useSessionsStore.getState().rewind('parent', 0, false);
    sessionsModule.useSessionsStore.getState().rewind('parent', 0, false);
    expect(agentRewind).not.toHaveBeenCalled();
    onAgentEvent?.({ type: 'snapshot', partial: true, sessions: [] });
    await Promise.resolve();
    expect(agentRewind).not.toHaveBeenCalled();
    emitRewindSnapshot();
    await vi.waitFor(() => expect(agentRewind).toHaveBeenCalledTimes(1));
    expect(agentRewind).toHaveBeenCalledWith('parent', 'entry-two', false);
  });

  it.each([false, true])(
    '等待恢复时绑定原 entryId，目标消失不替换成同位置消息（removed=%s）',
    async (removed) => {
      const store = sessionsModule.useSessionsStore;
      store.setState((state) => ({
        conversations: {
          ...state.conversations,
          parent: {
            ...state.conversations.parent,
            started: true,
            spawning: true,
            status: 'idle',
            sessionFile: '/tmp/cold.jsonl',
          },
        },
      }));
      store.getState().rewind('parent', 0, true);
      const messages = [
        ...rewindMessages().filter((message) => !removed || message.entryId !== 'entry-two'),
        { role: 'user', entryId: 'new', content: [] },
      ];
      store.setState((state) => ({
        conversations: {
          ...state.conversations,
          parent: {
            ...state.conversations.parent,
            messages,
            historyBaseIndex: 40,
            spawning: false,
          },
        },
      }));
      await Promise.resolve();
      await Promise.resolve();
      if (removed) {
        expect(agentRewind).not.toHaveBeenCalled();
        expect(store.getState().conversations.parent.messages).toEqual(messages);
      } else {
        expect(agentRewind).toHaveBeenCalledWith('parent', 'entry-two', true);
        expect(store.getState().conversations.parent.messages).toEqual([messages[0]]);
      }
    }
  );

  it('同一 tick 状态变 ready 后再 rewind 仍走 inFlight 不双发', async () => {
    sessionsModule.useSessionsStore.setState((state) => ({
      conversations: {
        ...state.conversations,
        parent: {
          ...state.conversations.parent,
          started: true,
          spawning: true,
          status: 'idle' as const,
          sessionFile: '/tmp/cold.jsonl',
        },
      },
    }));
    sessionsModule.useSessionsStore.getState().rewind('parent', 0, false);
    expect(agentRewind).not.toHaveBeenCalled();
    sessionsModule.useSessionsStore.setState((state) => ({
      conversations: {
        ...state.conversations,
        parent: { ...state.conversations.parent, spawning: false },
      },
    }));
    sessionsModule.useSessionsStore.getState().rewind('parent', 0, false);
    expect(agentRewind).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(agentRewind).toHaveBeenCalledTimes(1));
  });

  it.each(['workspaceMigrating', 'worktreeMissing'] as const)(
    'ready 到实际下发之间出现 %s 时取消回退',
    async (flag) => {
      const store = sessionsModule.useSessionsStore;
      store.setState((state) => ({
        conversations: {
          ...state.conversations,
          parent: {
            ...state.conversations.parent,
            started: true,
            spawning: true,
            status: 'idle' as const,
            sessionFile: '/tmp/cold.jsonl',
          },
        },
      }));
      store.getState().rewind('parent', 0, true);
      store.setState((state) => ({
        conversations: {
          ...state.conversations,
          parent: { ...state.conversations.parent, spawning: false },
        },
      }));
      store.setState((state) => ({
        conversations: {
          ...state.conversations,
          parent: { ...state.conversations.parent, [flag]: true },
        },
      }));
      await Promise.resolve();
      expect(agentRewind).not.toHaveBeenCalled();
    }
  );

  it('冷加载历史主会话 spawn ack 不下发，含该会话 snapshot 后才 rewind', async () => {
    enableRewindResumeModel();
    let finishSpawn: ((value: { ok: true }) => void) | undefined;
    agentSpawn.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishSpawn = resolve;
        })
    );
    sessionsModule.useSessionsStore.setState((state) => ({
      conversations: {
        ...state.conversations,
        parent: {
          ...state.conversations.parent,
          started: false,
          spawning: false,
          status: 'idle' as const,
          sessionFile: '/tmp/cold.jsonl',
          lastProviderId: 'p1',
          lastModelId: 'm1',
        },
        other: { ...state.conversations.parent, id: 'other', started: true },
      },
      activeId: 'other',
    }));
    sessionsModule.useSessionsStore.getState().rewind('parent', 1, false);
    await vi.waitFor(() => expect(agentSpawn).toHaveBeenCalled());
    expect(agentRewind).not.toHaveBeenCalled();
    finishSpawn?.({ ok: true });
    await vi.waitFor(() =>
      expect(sessionsModule.useSessionsStore.getState().conversations.parent.started).toBe(true)
    );
    expect(agentRewind).not.toHaveBeenCalled();
    emitRewindSnapshot();
    await vi.waitFor(() => expect(agentRewind).toHaveBeenCalledWith('parent', 'entry-one', false));
    expect(agentSpawn).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: 'parent', resumeFile: '/tmp/cold.jsonl' })
    );
    expect(agentRewind).not.toHaveBeenCalledWith('other', expect.anything(), expect.anything());
  });

  it('冷会话 resume 失败不下发 rewind', async () => {
    enableRewindResumeModel();
    agentSpawn.mockResolvedValueOnce({ ok: false });
    sessionsModule.useSessionsStore.setState((state) => ({
      conversations: {
        ...state.conversations,
        parent: {
          ...state.conversations.parent,
          started: false,
          spawning: false,
          status: 'idle' as const,
          sessionFile: '/tmp/cold.jsonl',
          lastProviderId: 'p1',
          lastModelId: 'm1',
        },
      },
    }));
    sessionsModule.useSessionsStore.getState().rewind('parent', 0, false);
    await vi.waitFor(() => expect(agentSpawn).toHaveBeenCalled());
    await vi.waitFor(() =>
      expect(sessionsModule.useSessionsStore.getState().conversations.parent.status).toBe('failed')
    );
    expect(agentRewind).not.toHaveBeenCalled();
  });

  it('resume 期间目标 jsonl 被换掉或变 running 后不下发 rewind', async () => {
    enableRewindResumeModel();
    let finishSpawn: ((value: { ok: true }) => void) | undefined;
    agentSpawn.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishSpawn = resolve;
        })
    );
    sessionsModule.useSessionsStore.setState((state) => ({
      conversations: {
        ...state.conversations,
        parent: {
          ...state.conversations.parent,
          started: false,
          spawning: false,
          status: 'idle' as const,
          sessionFile: '/tmp/cold.jsonl',
          lastProviderId: 'p1',
          lastModelId: 'm1',
        },
      },
    }));
    sessionsModule.useSessionsStore.getState().rewind('parent', 0, false);
    await vi.waitFor(() => expect(agentSpawn).toHaveBeenCalled());
    sessionsModule.useSessionsStore.setState((state) => ({
      conversations: {
        ...state.conversations,
        parent: {
          ...state.conversations.parent,
          sessionFile: '/tmp/other.jsonl',
          status: 'running' as const,
        },
      },
    }));
    finishSpawn?.({ ok: true });
    await vi.waitFor(() =>
      expect(sessionsModule.useSessionsStore.getState().conversations.parent.started).toBe(true)
    );
    expect(agentRewind).not.toHaveBeenCalled();
  });

  it('未恢复的 coworker / historyOnly 不唤醒也不 rewind', () => {
    sessionsModule.useSessionsStore.setState((state) => ({
      conversations: {
        ...state.conversations,
        child: {
          ...state.conversations.parent,
          id: 'child',
          parentId: 'parent',
          started: false,
          spawning: false,
          status: 'idle' as const,
          sessionFile: '/tmp/child.jsonl',
          historyOnly: true,
        },
        coworker: {
          ...state.conversations.parent,
          id: 'coworker',
          parentId: 'parent',
          started: false,
          spawning: false,
          status: 'idle' as const,
          sessionFile: '/tmp/coworker.jsonl',
        },
      },
    }));
    sessionsModule.useSessionsStore.getState().rewind('child', 0, false);
    sessionsModule.useSessionsStore.getState().rewind('coworker', 0, false);
    expect(agentSpawn).not.toHaveBeenCalled();
    expect(agentRewind).not.toHaveBeenCalled();
  });

  it('冷加载主会话分支：先 resume，含该会话 snapshot 后才 fork', async () => {
    enableRewindResumeModel();
    agentFork.mockClear();
    let finishSpawn: ((value: { ok: true }) => void) | undefined;
    agentSpawn.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishSpawn = resolve;
        })
    );
    sessionsModule.useSessionsStore.setState((state) => ({
      conversations: {
        ...state.conversations,
        parent: {
          ...state.conversations.parent,
          started: false,
          spawning: false,
          status: 'idle' as const,
          sessionFile: '/tmp/cold.jsonl',
          lastProviderId: 'p1',
          lastModelId: 'm1',
        },
      },
    }));
    nextConversationId = 'forked';
    const forked = sessionsModule.useSessionsStore.getState().forkFromMessage('parent', 1);
    await vi.waitFor(() =>
      expect(agentSpawn).toHaveBeenCalledWith(
        expect.objectContaining({ sessionId: 'parent', resumeFile: '/tmp/cold.jsonl' })
      )
    );
    finishSpawn?.({ ok: true });
    await vi.waitFor(() =>
      expect(sessionsModule.useSessionsStore.getState().conversations.parent.started).toBe(true)
    );
    expect(agentFork).not.toHaveBeenCalled();
    emitRewindSnapshot();
    await expect(forked).resolves.toBe('forked');
    expect(agentFork).toHaveBeenCalledWith('parent', 'forked', { turnIndexFromEnd: 1 });
  });

  it('冷会话 resume 失败不 fork、不建分支会话', async () => {
    enableRewindResumeModel();
    agentFork.mockClear();
    agentSpawn.mockResolvedValueOnce({ ok: false });
    sessionsModule.useSessionsStore.setState((state) => ({
      conversations: {
        ...state.conversations,
        parent: {
          ...state.conversations.parent,
          started: false,
          spawning: false,
          status: 'idle' as const,
          sessionFile: '/tmp/cold.jsonl',
          lastProviderId: 'p1',
          lastModelId: 'm1',
        },
      },
    }));
    nextConversationId = 'forked';
    await expect(
      sessionsModule.useSessionsStore.getState().forkFromMessage('parent', 0)
    ).resolves.toBe(null);
    expect(agentFork).not.toHaveBeenCalled();
    expect(sessionsModule.useSessionsStore.getState().conversations.forked).toBeUndefined();
  });

  describe('嵌套分支最多 3 层', () => {
    function seedLineage(
      lineage: Record<string, string | undefined>,
      overrides: Record<string, unknown> = {}
    ) {
      sessionsModule.useSessionsStore.setState((state) => {
        const base = {
          ...state.conversations.parent,
          started: true,
          spawning: false,
          status: 'idle' as const,
          generation: 'g1',
        };
        const conversations = { ...state.conversations };
        for (const [id, forkedFrom] of Object.entries(lineage)) {
          conversations[id] = {
            ...base,
            id,
            forkedFromConversationId: forkedFrom,
            ...overrides,
          };
        }
        return { conversations };
      });
    }

    beforeEach(() => {
      agentFork.mockClear();
      nextConversationId = 'forked';
    });

    it('root 与第 2 层可以分支，第 3 层不能', async () => {
      seedLineage({ parent: undefined, second: 'parent', third: 'second' });
      const store = sessionsModule.useSessionsStore.getState();
      await expect(store.forkFromMessage('parent', 0)).resolves.toBe('forked');
      nextConversationId = 'forked-2';
      await expect(store.forkFromMessage('second', 0)).resolves.toBe('forked-2');
      nextConversationId = 'forked-3';
      await expect(store.forkFromMessage('third', 0)).resolves.toBe(null);
      await expect(store.forkFromEntry('third', 'entry-one')).resolves.toBe(null);
      expect(agentFork).toHaveBeenCalledTimes(2);
      expect(sessionsModule.useSessionsStore.getState().conversations['forked-3']).toBeUndefined();
    });

    it('forkedFrom 成环时不死循环，按已走过的层数判定', async () => {
      seedLineage({ a: 'c', b: 'a', c: 'b', x: 'y', y: 'x' });
      const store = sessionsModule.useSessionsStore.getState();
      await expect(store.forkFromMessage('a', 0)).resolves.toBe(null);
      await expect(store.forkFromMessage('x', 0)).resolves.toBe('forked');
      expect(agentFork).toHaveBeenCalledTimes(1);
    });

    it('运行中的最后一轮与 historyOnly 不能分支', async () => {
      seedLineage({ second: 'parent' }, { status: 'running' });
      await expect(
        sessionsModule.useSessionsStore.getState().forkFromMessage('second', 0)
      ).resolves.toBe(null);
      seedLineage({ second: 'parent' }, { historyOnly: true });
      await expect(
        sessionsModule.useSessionsStore.getState().forkFromMessage('second', 0)
      ).resolves.toBe(null);
      expect(agentFork).not.toHaveBeenCalled();
    });

    it('运行中可以从更早的轮次分支，来源会话保持 running', async () => {
      seedLineage({ second: 'parent' }, { status: 'running' });
      await expect(
        sessionsModule.useSessionsStore.getState().forkFromMessage('second', 1)
      ).resolves.toBe('forked');
      expect(agentFork).toHaveBeenCalledWith('second', 'forked', { turnIndexFromEnd: 1 });
      expect(sessionsModule.useSessionsStore.getState().conversations.second.status).toBe(
        'running'
      );
    });

    it('分支会话可以回退，回退后仍保留分支来源', () => {
      seedLineage({ second: 'parent' }, { messages: rewindMessages() });
      sessionsModule.useSessionsStore.getState().rewind('second', 0, false);
      expect(agentRewind).toHaveBeenCalledWith('second', 'entry-two', false);
      expect(
        sessionsModule.useSessionsStore.getState().conversations.second.forkedFromConversationId
      ).toBe('parent');
    });

    it('上限之前已存在的第 4 层分支会话照常可回退，只是不能再分支', async () => {
      seedLineage(
        { parent: undefined, second: 'parent', third: 'second', fourth: 'third' },
        { messages: rewindMessages() }
      );
      const store = sessionsModule.useSessionsStore.getState();
      await expect(store.forkFromMessage('fourth', 0)).resolves.toBe(null);
      store.rewind('fourth', 0, false);
      expect(agentRewind).toHaveBeenCalledWith('fourth', 'entry-two', false);
      expect(agentFork).not.toHaveBeenCalled();
      expect(sessionsModule.useSessionsStore.getState().conversations.fourth).toMatchObject({
        forkedFromConversationId: 'third',
      });
    });

    describe('压缩后的早期轮次分叉（forkFromTurn）', () => {
      const text = (role: 'user' | 'assistant', value: string, entryId?: string) => ({
        role,
        ...(entryId ? { entryId } : {}),
        content: [{ type: 'text' as const, text: value }],
      });
      const summary = (value: string) => ({
        role: 'compactionSummary' as const,
        content: [{ type: 'text' as const, text: value }],
      });
      // 两次压缩：0-1 第一轮，2 摘要，3-4 第二轮，5 摘要，6-7 最新一轮
      const compacted = () => [
        text('user', 'q1', 'u1'),
        text('assistant', 'a1'),
        summary('S1'),
        text('user', 'q2', 'u2'),
        text('assistant', 'a2'),
        summary('S2'),
        text('user', 'q3', 'u3'),
        text('assistant', 'a3'),
      ];

      it('摘要之前的轮次按本轮 user entryId 分叉', async () => {
        seedLineage({ parent: undefined }, { messages: compacted() });
        const store = sessionsModule.useSessionsStore.getState();
        await expect(store.forkFromTurn('parent', 1)).resolves.toBe('forked');
        expect(agentFork).toHaveBeenLastCalledWith('parent', 'forked', { entryId: 'u1' });
        nextConversationId = 'forked-2';
        await expect(store.forkFromTurn('parent', 4)).resolves.toBe('forked-2');
        expect(agentFork).toHaveBeenLastCalledWith('parent', 'forked-2', { entryId: 'u2' });
      });

      it('本轮 user 在未加载的更早页时退回从末尾计数，不再静默无响应', async () => {
        seedLineage({ parent: undefined }, { messages: compacted().slice(4), historyBaseIndex: 4 });
        await expect(
          sessionsModule.useSessionsStore.getState().forkFromTurn('parent', 4)
        ).resolves.toBe('forked');
        expect(agentFork).toHaveBeenCalledWith('parent', 'forked', { turnIndexFromEnd: 1 });
      });

      it('层级上限、failed、定位不到时仍拒绝', async () => {
        seedLineage(
          { parent: undefined, second: 'parent', third: 'second' },
          { messages: compacted() }
        );
        const store = sessionsModule.useSessionsStore.getState();
        await expect(store.forkFromTurn('third', 1)).resolves.toBe(null);
        seedLineage({ parent: undefined }, { messages: compacted(), status: 'failed' });
        await expect(store.forkFromTurn('parent', 1)).resolves.toBe(null);
        seedLineage({ parent: undefined }, { messages: [summary('S')] });
        await expect(store.forkFromTurn('parent', 0)).resolves.toBe(null);
        expect(agentFork).not.toHaveBeenCalled();
      });

      it('运行中可以从更早轮次分叉，最后一轮不行，来源保持 running', async () => {
        seedLineage({ parent: undefined }, { messages: compacted(), status: 'running' });
        const store = sessionsModule.useSessionsStore.getState();
        await expect(store.forkFromTurn('parent', 1)).resolves.toBe('forked');
        expect(agentFork).toHaveBeenCalledWith('parent', 'forked', { entryId: 'u1' });
        expect(sessionsModule.useSessionsStore.getState().conversations.parent.status).toBe(
          'running'
        );
        agentFork.mockClear();
        nextConversationId = 'forked-open';
        await expect(store.forkFromTurn('parent', 7)).resolves.toBe(null);
        expect(agentFork).not.toHaveBeenCalled();
      });

      it('从压缩点分叉的入口不变', async () => {
        seedLineage({ parent: undefined }, { messages: compacted() });
        await expect(
          sessionsModule.useSessionsStore.getState().forkFromEntry('parent', 'compaction-1')
        ).resolves.toBe('forked');
        expect(agentFork).toHaveBeenCalledWith('parent', 'forked', { entryId: 'compaction-1' });
      });

      it('插件投递触发的轮次可分叉，按轮次输入从末尾计数', async () => {
        const plugin = (value: string) => ({
          role: 'custom' as const,
          content: [{ type: 'text' as const, text: value }],
          pluginSource: { pluginId: 'enso.github', pluginName: 'GitHub' },
        });
        seedLineage(
          { parent: undefined },
          {
            messages: [
              text('user', 'q1', 'u1'),
              text('assistant', 'a1'),
              plugin('p1'),
              text('assistant', 'a2'),
              text('user', 'q3', 'u3'),
              text('assistant', 'a3'),
            ],
          }
        );
        await expect(
          sessionsModule.useSessionsStore.getState().forkFromTurn('parent', 3)
        ).resolves.toBe('forked');
        expect(agentFork).toHaveBeenCalledWith('parent', 'forked', { turnIndexFromEnd: 1 });
      });
    });
  });
});
