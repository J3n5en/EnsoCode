// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  const settings = {
    virtualModels: [],
    agentTypes: [],
    projects: [] as { id: string; name: string; path: string }[],
    projectGroups: [],
    presets: [
      { id: 'coding', name: 'Coding', skillIds: [] as string[], mcpServerIds: [] as string[] },
    ],
    skills: [] as { name: string; description: string; enabled?: boolean }[],
    disabledBuiltinSkills: [] as string[],
    disabledBuiltinTools: [] as string[],
    defaultModel: null,
    learnButtonEnabled: false,
    loadLocalSkills: false,
  };
  const sessions = {
    conversations: {} as Record<
      string,
      { messages: { role: string; content?: string }[]; sessionFile?: string; presetId?: string }
    >,
    chrome: null as Record<string, unknown> | null,
  };
  return { settings, sessions, setPreset: vi.fn(), Null: () => null };
});

vi.mock('./Composer', () => ({
  Composer: (props: { toolbar?: ReactNode }) => props.toolbar ?? null,
}));
vi.mock('./MessageQueue', () => ({ MessageQueue: h.Null }));
vi.mock('./ComposerImageButton', () => ({ ComposerImageButton: h.Null }));
vi.mock('./ComposerToolbarItems', () => ({
  ComposerToolbarItems: ({ items }: { items: { preset?: ReactNode } }) => items.preset ?? null,
}));
vi.mock('@/stores/sessions', () => {
  const read = () => ({ ...h.sessions, setPreset: h.setPreset });
  const useSessionsStore = Object.assign(
    (selector?: (state: ReturnType<typeof read>) => unknown) =>
      selector ? selector(read()) : read(),
    {
      getState: () => ({
        ...read(),
        clearDraft: vi.fn(),
        clearCompactionError: vi.fn(),
        resumeConversation: vi.fn(async () => undefined),
        steerQueued: vi.fn(),
        abort: vi.fn(async () => undefined),
        send: vi.fn(async () => null),
        setModel: vi.fn(),
        setPlanMode: vi.fn(),
        setApprovalMode: vi.fn(),
        setAutoRejectApprovals: vi.fn(),
        setReasoning: vi.fn(),
        setThinking: vi.fn(),
      }),
      persist: {
        hasHydrated: () => true,
        onFinishHydration: () => () => {},
      },
    }
  );
  return { useSessionsStore };
});
vi.mock('@/stores/sessions/chatChrome', () => ({
  selectChatChrome: (state: typeof h.sessions) => state.chrome,
  selectEmptyChatState: () => null,
  chatWorkspacePath: () => undefined,
}));
vi.mock('@/stores/sessions/sidebarDirectory', () => ({
  selectChatCandidateConversations: () => [],
}));
vi.mock('@/stores/settings', () => ({
  useSettingsStore: (selector: (state: typeof h.settings) => unknown) => selector(h.settings),
}));
vi.mock('@/stores/modelDirectory/useProviders', () => ({
  useMaterializedProviders: () => [],
  useUsableProviders: () => [],
}));
vi.mock('@/stores/oauthCredentials', () => ({
  oauthCredentialContext: () => undefined,
  useOauthCredentialStore: (selector?: (state: { snapshot: undefined }) => unknown) =>
    selector ? selector({ snapshot: undefined }) : { snapshot: undefined },
}));
vi.mock('@shared/defaultModel', () => ({
  resolveChatModel: () => ({ source: 'none', reason: 'no-usable-model' }),
  scopedDefaultModels: () => ({}),
}));
vi.mock('@/stores/sessionReminders', () => ({ usePendingReminder: () => ({ now: 0 }) }));
vi.mock('@/i18n', () => ({ useI18n: () => ({ t: (key: string) => key, locale: 'en' }) }));
vi.mock('@/hooks/useViewport', () => ({ useIsMobile: () => false }));
vi.mock('@/hooks/useMemberName', () => ({ useMemberName: () => undefined }));
vi.mock('@/hooks/useMentionSearch', () => ({ toChatMentionCandidates: () => [] }));
vi.mock('@/components/ui/toast', () => ({ addToast: vi.fn() }));
vi.mock('@/components/app/WindowChrome', () => ({
  ChromeRow: h.Null,
  useShellChrome: () => false,
}));
vi.mock('../../plugins/commands', () => ({ usePluginSlashCommands: () => [] }));
vi.mock('./sessionUsageAccount', () => ({ resolveSessionUsageAccount: () => undefined }));
vi.mock('./composerMentionBridge', () => ({
  insertComposerText: vi.fn(),
  requestFocusComposer: vi.fn(),
}));
vi.mock('./composerRouting', () => ({ routeComposerPayload: vi.fn() }));
vi.mock('@/components/secretary/SecretaryReturnButton', () => ({ SecretaryReturnButton: h.Null }));
vi.mock('@/components/secretary/SecretaryTakeover', () => ({
  SecretaryTakeoverControl: h.Null,
}));
vi.mock('@/components/secretary/SecretaryTransfer', () => ({
  SecretaryTransferControl: h.Null,
}));
vi.mock('../elevation/ElevationPrompt', () => ({ ElevationBar: h.Null }));
vi.mock('./ApprovalBar', () => ({ ApprovalBar: h.Null }));
vi.mock('./ApprovalModePicker', () => ({ ApprovalModePicker: h.Null }));
vi.mock('./AskBar', () => ({ AskBar: h.Null }));
vi.mock('./ChatSessionTimeline', () => ({ ChatSessionTimeline: h.Null }));
vi.mock('./ChildRunsButton', () => ({ ChildRunsButton: h.Null }));
vi.mock('./ConversationStatusIndicator', () => ({ ConversationStatusIndicator: h.Null }));
vi.mock('./CoworkerTabs', () => ({ CoworkerTabs: h.Null }));
vi.mock('./GoalBar', () => ({ GoalBar: h.Null }));
vi.mock('./LearnButton', () => ({ LearnButton: h.Null }));
vi.mock('./MessageTimeline', () => ({ CHAT_COL: '' }));
vi.mock('./ModelPicker', () => ({ ModelPicker: h.Null }));
vi.mock('./PlanBar', () => ({ PlanBar: h.Null }));
vi.mock('./PlanModeToggle', () => ({ PlanModeToggle: h.Null }));
vi.mock('./ProjectCodeTrustBar', () => ({ ProjectCodeTrustBar: h.Null }));
vi.mock('./ReminderBar', () => ({ ReminderBar: h.Null }));
vi.mock('./RetryBar', () => ({ RetryBar: h.Null }));
vi.mock('./StatsLine', () => ({ StatsLine: h.Null }));
vi.mock('./TaskBar', () => ({ TaskBar: h.Null }));
vi.mock('./TodoBar', () => ({ TodoBar: h.Null }));
vi.mock('./WorkspaceBadge', () => ({ WorkspaceBadge: h.Null }));
vi.mock('./WorktreeMissingDialog', () => ({ WorktreeMissingDialog: h.Null }));
vi.mock('./WorktreePicker', () => ({ WorktreePicker: h.Null }));

import { ChatView } from './ChatView';

const settle = (ms: number) => act(async () => new Promise((resolve) => setTimeout(resolve, ms)));

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  Object.assign(window, {
    electronAPI: {
      assets: { listProjectSkills: vi.fn(async () => []) },
      extensionPlugins: {
        list: vi.fn(async () => []),
        onChanged: vi.fn(() => () => {}),
      },
      files: { savePastedText: vi.fn(async () => undefined) },
    },
  });
  h.setPreset.mockClear();
  h.sessions.conversations = {};
  h.sessions.chrome = null;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

async function renderChat(input: {
  started: boolean;
  messages?: { role: string; content?: string }[];
  sessionFile?: string;
}) {
  const id = 'c1';
  h.sessions.conversations = {
    [id]: {
      messages: input.messages ?? [],
      presetId: 'default',
      ...(input.sessionFile ? { sessionFile: input.sessionFile } : {}),
    },
  };
  h.sessions.chrome = {
    id,
    parentId: id,
    projectId: 'project',
    parentProjectId: 'project',
    status: 'idle',
    spawning: false,
    started: input.started,
    presetId: 'default',
    sessionFile: input.sessionFile,
    parentStarted: input.started,
    parentStatus: 'idle',
    commands: [],
    approvalMode: 'full',
    pendingApprovals: [],
    pendingAsks: [],
    queuedMessages: [],
    backgroundTasks: [],
    subagents: [],
  };
  await act(async () => root.render(<ChatView />));
}

function buttonsNamed(text: string) {
  return [...document.querySelectorAll('button')].filter(
    (node) => node.textContent?.trim() === text
  );
}

async function chooseCoding() {
  const trigger = document.querySelector<HTMLElement>('[data-slot="popover-trigger"]');
  expect(trigger).not.toBeNull();
  await act(async () => trigger?.click());
  const option = buttonsNamed('Coding').at(-1);
  expect(option).toBeTruthy();
  await act(async () => option?.click());
}

function confirmDialog() {
  return document.querySelector('[role="alertdialog"]');
}

describe('ChatView preset switch', () => {
  it('started session can open the preset picker', async () => {
    await renderChat({ started: true });
    expect(
      document.querySelector('[title="Preset is locked after the conversation starts"]')
    ).toBeNull();
    const trigger = document.querySelector('[data-slot="popover-trigger"]');
    expect(trigger).not.toBeNull();
    await act(async () => (trigger as HTMLElement).click());
    expect(document.body.textContent).toContain('Coding');
    expect(document.body.textContent).toContain('Global');
  });

  it('empty session switches preset without a confirm dialog', async () => {
    await renderChat({ started: false, messages: [] });
    await chooseCoding();
    expect(confirmDialog()).toBeNull();
    expect(h.setPreset).toHaveBeenCalledWith('c1', 'coding');
  });

  it('session with messages asks before switching and cancel keeps the preset', async () => {
    await renderChat({
      started: true,
      messages: [{ role: 'user', content: 'hello' }],
    });
    expect(
      document.querySelector('[title="Preset is locked after the conversation starts"]')
    ).toBeNull();
    await chooseCoding();
    const dialog = confirmDialog();
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent ?? '').toMatch(/cache/i);
    expect(dialog?.textContent ?? '').toMatch(/full context|billed/i);
    const cancel = [...(dialog?.querySelectorAll('button') ?? [])].find((node) =>
      /cancel/i.test(node.textContent ?? '')
    );
    expect(cancel).toBeTruthy();
    await act(async () => cancel?.click());
    await settle(300);
    expect(confirmDialog()).toBeNull();
    expect(h.setPreset).not.toHaveBeenCalled();
  });

  it('session with messages switches preset after confirm', async () => {
    await renderChat({
      started: true,
      messages: [{ role: 'assistant', content: 'done' }],
    });
    expect(
      document.querySelector('[title="Preset is locked after the conversation starts"]')
    ).toBeNull();
    await chooseCoding();
    const dialog = confirmDialog();
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent ?? '').toMatch(/cache/i);
    expect(dialog?.textContent ?? '').toMatch(/full context|billed/i);
    const confirm = [...(dialog?.querySelectorAll('button') ?? [])].find(
      (node) => !/cancel/i.test(node.textContent ?? '')
    );
    expect(confirm).toBeTruthy();
    await act(async () => confirm?.click());
    await settle(300);
    expect(h.setPreset).toHaveBeenCalledWith('c1', 'coding');
  });

  it('session file with no loaded messages still asks before switching', async () => {
    await renderChat({
      started: false,
      messages: [],
      sessionFile: '/tmp/x.jsonl',
    });
    await chooseCoding();
    const dialog = confirmDialog();
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent ?? '').toMatch(/cache/i);
    expect(dialog?.textContent ?? '').toMatch(/full context|billed/i);
    const cancel = [...(dialog?.querySelectorAll('button') ?? [])].find((node) =>
      /cancel/i.test(node.textContent ?? '')
    );
    await act(async () => cancel?.click());
    await settle(300);
    expect(confirmDialog()).toBeNull();
    expect(h.setPreset).not.toHaveBeenCalled();
  });
});
