import type { ModelProvider } from '@shared/types';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useOauthCredentialStore } from '@/stores/oauthCredentials';

const spawn = vi.fn(async (_input?: { sessionId?: string; presetId?: string }) => ({ ok: true }));
const release = vi.fn(async (): Promise<{ ok: boolean; error?: string }> => ({ ok: true }));
const abort = vi.fn(async () => ({ ok: true }));
const prompt = vi.fn(async () => ({ ok: true }));
let conversationCounter = 0;
const sourceProjection = {
  projects: [
    { projectId: 'project', canonicalPath: '/workspace', state: 'active' as const, version: 1 },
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
    capabilities: { onAsk: vi.fn(), respond: vi.fn(async () => ({ ok: true, accepted: true })) },
    agent: {
      onFocusSession: vi.fn(),
      onEvent: vi.fn(),
      requestSnapshot: vi.fn(async () => ({ ok: true })),
      spawn,
      release,
      abort,
      prompt,
    },
    agentDispatch: { onEvent: vi.fn() },
    sourceAuthority: {
      read: vi.fn(async () => sourceProjection),
      onChanged: vi.fn(() => vi.fn()),
      selectProject: vi.fn(async () => ({ accepted: true, value: sourceProjection.projects[0] })),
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

const provider: ModelProvider = {
  id: 'p',
  name: 'p',
  api: 'openai-completions',
  apiKey: 'key',
  baseUrl: 'https://example.test/v1',
  enabled: true,
  models: [{ id: 'model' }],
};

async function seed(overrides: Record<string, unknown> = {}): Promise<string> {
  const id = await sessionsModule.useSessionsStore.getState().newConversation('project');
  if (!id) throw new Error('conversation authority was not created');
  const conversation = sessionsModule.useSessionsStore.getState().conversations[id];
  const next = {
    ...conversation,
    title: 'preset',
    sessionFile: '/tmp/session.jsonl',
    lastProviderId: provider.id,
    lastModelId: 'model',
    started: true,
    status: 'idle' as const,
    presetId: 'default',
    ...overrides,
  };
  if (next.sessionFile == null) delete next.sessionFile;
  sessionsModule.useSessionsStore.setState({
    conversations: { [id]: next },
    order: [id],
    activeId: id,
  });
  return id;
}

const state = (id: string) => sessionsModule.useSessionsStore.getState().conversations[id];

async function setPreset(id: string, presetId: string) {
  await Promise.resolve(sessionsModule.useSessionsStore.getState().setPreset(id, presetId));
}

function spawnedWith(id: string, presetId: string) {
  return spawn.mock.calls.some(
    ([input]) => input?.sessionId === id && input?.presetId === presetId
  );
}

describe('setPreset', () => {
  beforeEach(() => {
    spawn.mockClear();
    release.mockClear();
    abort.mockClear();
    prompt.mockClear();
    sourceProjection.conversations = [];
    sessionsModule.useSessionsStore.setState({ conversations: {}, order: [], activeId: null });
    settingsModule.useSettingsStore.setState({
      providers: [provider],
      defaultModel: null,
      projects: [{ id: 'project', name: 'Project', path: '/workspace' }],
      loadLocalSkills: true,
    });
    useOauthCredentialStore.setState({
      snapshot: {
        revision: 1,
        availability: { status: 'ready', authenticatedAccountKeys: new Set() },
      },
    });
  });

  it('cold unstarted session only stores the preset and does not spawn', async () => {
    const id = await seed({ started: false, sessionFile: undefined, status: 'idle' });
    await setPreset(id, 'coding');
    expect(state(id).presetId).toBe('coding');
    expect(state(id).started).toBe(false);
    expect(release).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
    expect(abort).not.toHaveBeenCalled();
  });

  it('idle started session respawns the worker with the new preset', async () => {
    const id = await seed({ started: true, status: 'idle' });
    await setPreset(id, 'coding');
    expect(state(id).presetId).toBe('coding');
    expect(spawn).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: id, presetId: 'coding' })
    );
    expect(abort).not.toHaveBeenCalled();
  });

  it('running session keeps the current turn and applies the new preset once idle', async () => {
    const id = await seed({ started: true, status: 'running' });
    await setPreset(id, 'coding');
    expect(state(id).presetId).toBe('coding');
    expect(state(id).status).toBe('running');
    expect(abort).not.toHaveBeenCalled();
    expect(release).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();

    sessionsModule.useSessionsStore.setState((current) => ({
      conversations: {
        ...current.conversations,
        [id]: { ...current.conversations[id], status: 'idle' },
      },
    }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    if (!spawnedWith(id, 'coding')) {
      await sessionsModule.useSessionsStore
        .getState()
        .send('next turn', { providerId: provider.id, modelId: 'model', cwd: '/workspace' });
    }
    expect(spawn).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: id, presetId: 'coding' })
    );
    expect(abort).not.toHaveBeenCalled();
  });

  it('cold session with a session file only stores the preset until spawn', async () => {
    const id = await seed({ started: false, sessionFile: '/tmp/session.jsonl', status: 'idle' });
    await setPreset(id, 'coding');
    expect(state(id).presetId).toBe('coding');
    expect(state(id).started).toBe(false);
    expect(release).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
    expect(abort).not.toHaveBeenCalled();
  });
});
