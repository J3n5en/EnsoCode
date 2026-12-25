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
    state: {
      conversations: {},
      chrome: null as Record<string, unknown> | null,
      redirectApproval: vi.fn(() => true),
      send: vi.fn(async () => null),
      cancelUpstreamWait: vi.fn(async () => {}),
    },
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
  useSessionsStore: Object.assign(
    (selector: (state: typeof h.state) => unknown) => selector(h.state),
    { getState: () => h.state }
  ),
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
    projects: [{ id: 'p1', name: 'demo', path: '/w', kind: 'local' }],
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
  useUsableProviders: () => [{ id: 'pv', name: 'pv', models: [] }],
}));
vi.mock('@/stores/oauthCredentials', () => ({
  oauthCredentialContext: () => undefined,
  useOauthCredentialStore: () => undefined,
}));
vi.mock('@shared/defaultModel', () => ({
  resolveChatModel: () => ({ source: 'session', providerId: 'pv', modelId: 'm' }),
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
vi.mock('./RetryBar', () => ({ RetryBar: h.record('RetryBar') }));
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
  h.state.redirectApproval.mockClear();
  h.state.send.mockClear();
  h.state.cancelUpstreamWait.mockClear();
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
    projectId: 'p1',
    parentProjectId: 'p1',
    status: 'running',
    started: true,
    commands: [],
    queuedMessages: [{ id: 'q1', text: 'later' }],
    ...chrome,
  };
  await act(async () => root.render(<ChatView />));
  return {
    composer: h.props.Composer,
    imageButton: h.props.ComposerImageButton,
  };
}

describe('ChatView composer gate', () => {
  it('a pending approval keeps the composer usable and marks it as awaiting approval', async () => {
    const { composer, imageButton } = await renderWith({ pendingApprovals: [approval] });
    expect(composer).toMatchObject({ locked: false, awaitingApproval: true });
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
    const { composer } = await renderWith({ pendingApprovals: [] });
    expect(composer).toMatchObject({ locked: false, awaitingApproval: false });
  });

  const payload = { text: 'use git diff instead', images: [], mentions: [] };

  it('Composer 的重定向真的拒绝审批并插话；「审批后排队」仍走普通发送入队', async () => {
    const { composer } = await renderWith({ pendingApprovals: [approval] });
    expect(composer.approvalPromptKey).toBe('r1');

    (composer.onRedirectApproval as (value: unknown) => unknown)(payload);
    expect(h.state.redirectApproval).toHaveBeenCalledWith('c1', payload.text, []);
    expect(h.state.send).not.toHaveBeenCalled();

    (composer.onSend as (value: unknown) => unknown)(payload);
    expect(h.state.redirectApproval).toHaveBeenCalledTimes(1);
    expect(h.state.send).toHaveBeenCalledTimes(1);

    // 审批恰好已经处理完：消息不丢，按普通消息发送
    h.state.redirectApproval.mockReturnValueOnce(false);
    (composer.onRedirectApproval as (value: unknown) => unknown)(payload);
    expect(h.state.send).toHaveBeenCalledTimes(2);
  });

  it('助手代审进行中不算待用户审批：不切重定向文案，也不触发 1.5 秒防误触', async () => {
    const { composer } = await renderWith({
      pendingApprovals: [{ ...approval, phase: 'reviewing' }],
    });
    expect(composer).toMatchObject({ awaitingApproval: false });
  });

  it('普通会话等配额恢复时在输入框上方说明在等什么，并能取消', async () => {
    const upstreamRetry = {
      reason: 'upstream',
      kind: 'quota',
      provider: 'anthropic',
      attempt: 1,
      since: 1,
      at: 2,
      lastError: '余额不足',
    };
    await renderWith({ status: 'idle', pendingApprovals: [], upstreamRetry });
    expect(h.props.RetryBar).toMatchObject({
      retry: { attempt: 1, error: expect.stringMatching(/^Quota exhausted.*余额不足$/) },
    });
    (h.props.RetryBar.onCancel as () => void)();
    expect(h.state.cancelUpstreamWait).toHaveBeenCalledWith('c1');
  });
});
