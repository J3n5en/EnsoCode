import type { OauthCredentialAvailability } from '@shared/defaultModel';
import type { ModelProvider } from '@shared/types';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as OauthStoreModule from '@/stores/oauthCredentials';
import { useOauthCredentialStore } from '@/stores/oauthCredentials';

const spawn = vi.fn(async () => ({ ok: true }));
let conversationCounter = 0;
let sourceProjection = {
  projects: [
    {
      projectId: 'project',
      canonicalPath: '/workspace',
      state: 'active' as const,
      version: 1,
    },
  ],
  conversations: [] as Array<{
    conversationId: string;
    projectId: string;
    kind: 'root';
    lifecycle: 'draft';
    version: number;
  }>,
};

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
      readConversations: vi.fn(async () => ({ value: null, seq: 0 })),
      writeKey: vi.fn(async () => undefined),
      onChanged: vi.fn(),
    },
    instructions: { delete: vi.fn(async () => ({ ok: true })) },
    capabilities: {
      onAsk: vi.fn(),
      respond: vi.fn(async () => ({ ok: true, accepted: true })),
    },
    agent: {
      onFocusSession: vi.fn(),
      onEvent: vi.fn(),
      requestSnapshot: vi.fn(async () => ({ ok: true })),
      spawn,
      prompt: vi.fn(async () => ({ ok: true })),
      steer: vi.fn(async () => ({ ok: true })),
    },
    agentDispatch: { onEvent: vi.fn() },
    sourceAuthority: {
      read: vi.fn(async () => sourceProjection),
      onChanged: vi.fn(() => vi.fn()),
      selectProject: vi.fn(async () => ({
        accepted: true,
        value: sourceProjection.projects[0],
      })),
      selectConversation: vi.fn(async (request: { conversationId: string }) => ({
        accepted: true,
        value: sourceProjection.conversations.find(
          (conversation) => conversation.conversationId === request.conversationId
        ),
      })),
      createConversation: vi.fn(async () => {
        const value = {
          conversationId: `conversation-${++conversationCounter}`,
          projectId: 'project',
          kind: 'root' as const,
          lifecycle: 'draft' as const,
          version: 1,
        };
        sourceProjection.conversations.push(value);
        return { accepted: true, value };
      }),
      updateConversationSelection: vi.fn(async () => ({ accepted: true })),
    },
  },
});

const settingsModule = await import('../settings');
const sessionsModule = await import('./index');

function provider(id: string, overrides: Partial<ModelProvider> = {}): ModelProvider {
  return {
    id,
    name: id,
    api: 'openai-completions',
    apiKey: `key-${id}`,
    baseUrl: 'https://example.test/v1',
    enabled: true,
    models: [{ id: 'model' }],
    ...overrides,
  };
}

function setSnapshot(revision: number, availability: OauthCredentialAvailability) {
  const snapshot: OauthStoreModule.OauthCredentialSnapshot = { revision, availability };
  useOauthCredentialStore.setState({ snapshot });
}

async function resumableConversation(
  lastProviderId?: string,
  lastModelId?: string
): Promise<string> {
  const id = await sessionsModule.useSessionsStore.getState().newConversation('project');
  if (!id) throw new Error('conversation authority was not created');
  const conversation = sessionsModule.useSessionsStore.getState().conversations[id];
  sessionsModule.useSessionsStore.setState({
    conversations: {
      [id]: {
        ...conversation,
        title: 'resumable',
        sessionFile: '/tmp/session.jsonl',
        ...(lastProviderId ? { lastProviderId } : {}),
        ...(lastModelId ? { lastModelId } : {}),
      },
    },
    order: [id],
    activeId: id,
  });
  return id;
}

describe('resumeConversation model resolution', () => {
  beforeEach(() => {
    spawn.mockClear();
    conversationCounter = 0;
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
    sessionsModule.useSessionsStore.setState({ conversations: {}, order: [], activeId: null });
    settingsModule.useSettingsStore.setState({
      providers: [],
      defaultModel: null,
      projects: [{ id: 'project', name: 'Project', path: '/workspace' }],
      loadLocalSkills: true,
    });
    setSnapshot(1, { status: 'ready', authenticatedAccountKeys: new Set() });
  });

  it('keeps a still-usable remembered session model ahead of the global default', async () => {
    const remembered = provider('remembered');
    const global = provider('global');
    settingsModule.useSettingsStore.setState({
      providers: [global, remembered],
      defaultModel: { providerId: global.id, modelId: 'model' },
    });
    const id = await resumableConversation(remembered.id, 'model');

    await sessionsModule.useSessionsStore.getState().resumeConversation(id);
    expect(spawn).toHaveBeenCalledWith(
      expect.objectContaining({ providerId: remembered.id, modelId: 'model' })
    );
  });

  it('uses the explicit global default when an imported conversation has no last model', async () => {
    const first = provider('first');
    const global = provider('global');
    settingsModule.useSettingsStore.setState({
      providers: [first, global],
      defaultModel: { providerId: global.id, modelId: 'model' },
    });
    const id = await resumableConversation();

    await sessionsModule.useSessionsStore.getState().resumeConversation(id);
    expect(spawn).toHaveBeenCalledWith(
      expect.objectContaining({ providerId: global.id, modelId: 'model' })
    );
  });

  it('does not silently spawn a global fallback after the remembered OAuth account logs out', async () => {
    const oauth = provider('oauth', { apiKey: '', oauthAccountKey: 'anthropic' });
    const global = provider('global');
    settingsModule.useSettingsStore.setState({
      providers: [oauth, global],
      defaultModel: { providerId: global.id, modelId: 'model' },
    });
    const id = await resumableConversation(oauth.id, 'model');

    await sessionsModule.useSessionsStore.getState().resumeConversation(id);
    expect(spawn).not.toHaveBeenCalled();
    expect(sessionsModule.useSessionsStore.getState().conversations[id].started).toBe(false);
  });

  it('fails closed while remembered OAuth credentials are loading instead of using API fallback', async () => {
    const oauth = provider('oauth', { apiKey: '', oauthAccountKey: 'anthropic' });
    const global = provider('global');
    settingsModule.useSettingsStore.setState({
      providers: [oauth, global],
      defaultModel: { providerId: global.id, modelId: 'model' },
    });
    setSnapshot(2, { status: 'loading' });
    const id = await resumableConversation(oauth.id, 'model');

    await sessionsModule.useSessionsStore.getState().resumeConversation(id);
    expect(spawn).not.toHaveBeenCalled();
  });

  it('starts a never-sent conversation with the default model only when a fresh start is requested', async () => {
    const global = provider('global');
    settingsModule.useSettingsStore.setState({
      providers: [global],
      defaultModel: { providerId: global.id, modelId: 'model' },
    });
    const id = await sessionsModule.useSessionsStore.getState().newConversation('project');
    if (!id) throw new Error('conversation authority was not created');

    await sessionsModule.useSessionsStore.getState().resumeConversation(id);
    expect(spawn).not.toHaveBeenCalled();

    await sessionsModule.useSessionsStore.getState().resumeConversation(id, { fresh: true });
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(spawn).toHaveBeenCalledWith(
      expect.objectContaining({ providerId: global.id, modelId: 'model', resumeFile: undefined })
    );
    expect(sessionsModule.useSessionsStore.getState().conversations[id].started).toBe(true);
  });

  it('keeps lastProviderId and lastModelId in the restart persistence projection', async () => {
    const id = await resumableConversation('remembered', 'model');
    const partialize = sessionsModule.useSessionsStore.persist.getOptions().partialize;
    expect(partialize).toBeTypeOf('function');
    const persisted = partialize?.(sessionsModule.useSessionsStore.getState()) as {
      conversations: Record<string, { lastProviderId?: string; lastModelId?: string }>;
    };
    expect(persisted.conversations[id]).toMatchObject({
      lastProviderId: 'remembered',
      lastModelId: 'model',
    });
  });
});

describe('setModel follow-last default', () => {
  beforeEach(() => {
    conversationCounter = 0;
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
    sessionsModule.useSessionsStore.setState({ conversations: {}, order: [], activeId: null });
    settingsModule.useSettingsStore.setState({
      providers: [],
      defaultModel: null,
      defaultModelFollowLast: false,
      projects: [{ id: 'project', name: 'Project', path: '/workspace' }],
      loadLocalSkills: true,
    });
    setSnapshot(1, { status: 'ready', authenticatedAccountKeys: new Set() });
  });

  it('updates the global default when follow-last is on', async () => {
    const first = provider('first');
    const next = provider('next');
    settingsModule.useSettingsStore.setState({
      providers: [first, next],
      defaultModel: { providerId: first.id, modelId: 'model' },
      defaultModelFollowLast: true,
    });
    const id = await sessionsModule.useSessionsStore.getState().newConversation('project');
    if (!id) throw new Error('conversation authority was not created');

    sessionsModule.useSessionsStore.getState().setModel(id, next.id, 'model');
    expect(settingsModule.useSettingsStore.getState()).toMatchObject({
      defaultModel: { providerId: next.id, modelId: 'model' },
      defaultModelFollowLast: true,
    });
  });

  it('does not change a pinned default when follow-last is off', async () => {
    const first = provider('first');
    const next = provider('next');
    settingsModule.useSettingsStore.setState({
      providers: [first, next],
      defaultModel: { providerId: first.id, modelId: 'model' },
      defaultModelFollowLast: false,
    });
    const id = await sessionsModule.useSessionsStore.getState().newConversation('project');
    if (!id) throw new Error('conversation authority was not created');

    sessionsModule.useSessionsStore.getState().setModel(id, next.id, 'model');
    expect(settingsModule.useSettingsStore.getState().defaultModel).toEqual({
      providerId: first.id,
      modelId: 'model',
    });
  });

  it('updates global reasoning defaults when follow-last is on', async () => {
    settingsModule.useSettingsStore.setState({
      providers: [provider('first')],
      defaultModelFollowLast: true,
      defaultReasoningEnabled: true,
      defaultThinkingLevel: 'medium',
    });
    const id = await sessionsModule.useSessionsStore.getState().newConversation('project');
    if (!id) throw new Error('conversation authority was not created');

    sessionsModule.useSessionsStore.getState().setThinking(id, 'high');
    expect(settingsModule.useSettingsStore.getState()).toMatchObject({
      defaultThinkingLevel: 'high',
      defaultModelFollowLast: true,
    });

    sessionsModule.useSessionsStore.getState().setReasoning(id, false);
    expect(settingsModule.useSettingsStore.getState()).toMatchObject({
      defaultReasoningEnabled: false,
      defaultModelFollowLast: true,
    });
  });

  it('does not change pinned reasoning when follow-last is off', async () => {
    settingsModule.useSettingsStore.setState({
      providers: [provider('first')],
      defaultModelFollowLast: false,
      defaultReasoningEnabled: true,
      defaultThinkingLevel: 'medium',
    });
    const id = await sessionsModule.useSessionsStore.getState().newConversation('project');
    if (!id) throw new Error('conversation authority was not created');

    sessionsModule.useSessionsStore.getState().setThinking(id, 'high');
    sessionsModule.useSessionsStore.getState().setReasoning(id, false);
    expect(settingsModule.useSettingsStore.getState()).toMatchObject({
      defaultReasoningEnabled: true,
      defaultThinkingLevel: 'medium',
    });
  });
});

describe('auto thinking level spawn', () => {
  beforeEach(() => {
    spawn.mockClear();
    conversationCounter = 0;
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
    sessionsModule.useSessionsStore.setState({ conversations: {}, order: [], activeId: null });
    settingsModule.useSettingsStore.setState({
      providers: [],
      defaultModel: null,
      projects: [{ id: 'project', name: 'Project', path: '/workspace' }],
      loadLocalSkills: true,
    });
    setSnapshot(1, { status: 'ready', authenticatedAccountKeys: new Set() });
  });

  it('新会话默认档位为 auto 时首条消息把 auto 原样下发给 worker', async () => {
    const first = provider('first');
    settingsModule.useSettingsStore.setState({
      providers: [first],
      defaultModel: { providerId: first.id, modelId: 'model' },
      defaultReasoningEnabled: true,
      defaultThinkingLevel: 'auto',
      defaultModelFollowLast: false,
    });
    const id = await sessionsModule.useSessionsStore.getState().newConversation('project');
    if (!id) throw new Error('conversation authority was not created');
    expect(sessionsModule.useSessionsStore.getState().conversations[id].thinkingLevel).toBe('auto');

    const error = await sessionsModule.useSessionsStore
      .getState()
      .send('hello', { providerId: first.id, modelId: 'model', cwd: '/workspace' }, undefined, id);
    expect(error).toBeNull();
    expect(spawn).toHaveBeenCalledWith(expect.objectContaining({ thinkingLevel: 'auto' }));
  });
});
