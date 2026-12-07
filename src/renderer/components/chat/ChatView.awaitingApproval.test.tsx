// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Composer 桩把 toolbar 渲染出来，ComposerImageButton 的 props 才能被记录
const h = vi.hoisted(() => {
  const props: Record<string, Record<string, unknown>> = {};
  return {
    Null: () => null,
    props,
    record: (name: string) => (next: Record<string, unknown>) => {
      props[name] = next;
      return (next.toolbar as ReactNode) ?? null;
    },
    state: { conversations: {}, chrome: null as Record<string, unknown> | null },
  };
});

vi.mock('./Composer', () => ({ Composer: h.record('Composer') }));
vi.mock('./MessageQueue', () => ({ MessageQueue: h.record('MessageQueue') }));
vi.mock('./ComposerImageButton', () => ({
  ComposerImageButton: h.record('ComposerImageButton'),
}));
vi.mock('./ComposerToolbarItems', () => ({
  ComposerToolbarItems: ({ items }: { items: Record<string, ReactNode> }) => items['add-image'],
}));
vi.mock('@/stores/sessions', () => ({
  useSessionsStore: (selector: (state: typeof h.state) => unknown) => selector(h.state),
}));
vi.mock('@/stores/sessions/chatChrome', () => ({
  selectChatChrome: (state: typeof h.state) => state.chrome,
  selectEmptyChatState: () => 'ready',
  chatWorkspacePath: () => undefined,
}));
vi.mock('@/stores/sessions/sidebarDirectory', () => ({
  selectChatCandidateConversations: () => [],
}));
vi.mock('@/stores/settings', () => {
  const settings = {
    virtualModels: [],
    agentTypes: [],
    projects: [],
    projectGroups: [],
    presets: [],
    skills: [],
    disabledBuiltinSkills: [],
    disabledBuiltinTools: [],
  };
  return { useSettingsStore: (selector: (s: typeof settings) => unknown) => selector(settings) };
});
vi.mock('@/stores/modelDirectory/useProviders', () => ({
  useMaterializedProviders: () => [],
  useUsableProviders: () => [],
}));
vi.mock('@/stores/oauthCredentials', () => ({
  oauthCredentialContext: () => undefined,
  useOauthCredentialStore: () => undefined,
}));
vi.mock('@shared/defaultModel', () => ({
  resolveChatModel: () => ({ source: 'none', reason: 'no-usable-model' }),
  scopedDefaultModels: () => ({}),
}));
vi.mock('@/stores/sessionReminders', () => ({ usePendingReminder: () => ({ now: 0 }) }));
vi.mock('@/i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));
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
vi.mock('./PresetPicker', () => ({ PresetPicker: h.Null }));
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

const approval = { requestId: 'r1', tool: 'bash', kind: 'command', summary: 'rm -rf build' };

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  Object.assign(window, {
    electronAPI: { assets: { listProjectSkills: async () => [] } },
  });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  for (const key of Object.keys(h.props)) delete h.props[key];
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

async function renderWith(chrome: Record<string, unknown>) {
  h.state.chrome = {
    id: 'c1',
    parentId: 'c1',
    status: 'running',
    started: true,
    commands: [],
    queuedMessages: [{ id: 'q1', text: 'later' }],
    ...chrome,
  };
  await act(async () => root.render(<ChatView />));
  return {
    composer: h.props.Composer,
    queue: h.props.MessageQueue,
    imageButton: h.props.ComposerImageButton,
  };
}

describe('ChatView composer gate', () => {
  it('a pending approval keeps the composer usable and marks it as awaiting approval', async () => {
    const { composer, queue, imageButton } = await renderWith({ pendingApprovals: [approval] });
    expect(composer).toMatchObject({ locked: false, awaitingApproval: true });
    expect(queue).toMatchObject({ awaitingApproval: true });
    expect(imageButton).toMatchObject({ disabled: false });
  });

  it('rewinding hard-locks the composer', async () => {
    const { composer, imageButton } = await renderWith({ pendingApprovals: [], rewinding: true });
    expect(composer).toMatchObject({ locked: true, awaitingApproval: false });
    expect(imageButton).toMatchObject({ disabled: true });
  });

  it('restoring files hard-locks the composer even with an approval pending', async () => {
    const { composer } = await renderWith({ pendingApprovals: [approval], restoringFiles: true });
    expect(composer).toMatchObject({ locked: true, awaitingApproval: true });
  });

  it('no pending approval leaves the composer unlocked and not awaiting', async () => {
    const { composer, queue } = await renderWith({ pendingApprovals: [] });
    expect(composer).toMatchObject({ locked: false, awaitingApproval: false });
    expect(queue).toMatchObject({ awaitingApproval: false });
  });
});
