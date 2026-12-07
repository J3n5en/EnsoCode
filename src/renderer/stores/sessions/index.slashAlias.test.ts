import type { SourceAuthorityProjection } from '@shared/types/agent';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  agentPrompt,
  agentSpawn,
  bindSessionProjection,
  installSessionGlobals,
  loadSessionModules,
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

describe('应用级命令接受中文输入法打出的全角斜杠', () => {
  beforeAll(async () => {
    await loadSessionModules();
  });

  beforeEach(async () => {
    nextConversationId = 'parent';
    sourceProjection = {
      projects: [
        { projectId: 'project', canonicalPath: '/workspace', state: 'active', version: 1 },
      ],
      conversations: [],
    };
    sessionsModule.useSessionsStore.setState({ conversations: {}, order: [], activeId: null });
    settingsModule.useSettingsStore.setState({
      projects: [{ id: 'project', name: 'Project', path: '/workspace' }],
    });
    await seedParent();
    agentSpawn.mockClear();
    agentPrompt.mockClear();
  });

  const conv = () => sessionsModule.useSessionsStore.getState().conversations.parent;
  const target = { providerId: 'provider-1', modelId: 'model-1', cwd: '/workspace' };
  const send = (text: string) => sessionsModule.useSessionsStore.getState().send(text, target);
  const idleStarted = () =>
    sessionsModule.useSessionsStore.setState((state) => ({
      conversations: {
        ...state.conversations,
        parent: { ...state.conversations.parent, started: true, status: 'idle' as const },
      },
    }));

  it.each(['/goal 跑完这轮', '／goal 跑完这轮', '、goal 跑完这轮'])(
    '%s 设定会话目标，目标文本不带斜杠字符',
    async (text) => {
      idleStarted();
      await send(text);
      expect(conv()?.goal).toMatchObject({ text: '跑完这轮', status: 'active' });
      expect(agentPrompt).toHaveBeenCalledWith(
        'parent',
        expect.stringContaining('Session goal: 跑完这轮'),
        undefined,
        expect.any(String)
      );
    }
  );

  it.each(['/plan 帮我重构', '／plan 帮我重构', '、plan 帮我重构'])(
    '%s 开启 Plan 模式，正文照常发送',
    async (text) => {
      await send(text);
      expect(conv()?.planState?.active).toBe(true);
      expect(agentSpawn).toHaveBeenCalledWith(expect.objectContaining({ planMode: true }));
      expect(agentPrompt).toHaveBeenCalledWith('parent', '帮我重构', undefined, expect.any(String));
    }
  );

  it('目标正文里的顿号原样落库，不被当成分隔符吃掉', async () => {
    idleStarted();
    await send('／goal 他、她都要改');
    expect(conv()?.goal?.text).toBe('他、她都要改');
  });

  it('不是应用级命令的全角文本原样发给 agent，不做归一化改写', async () => {
    await send('／天气不错，他、她都好');
    expect(agentPrompt).toHaveBeenCalledWith(
      'parent',
      '／天气不错，他、她都好',
      undefined,
      expect.any(String)
    );
  });
});
