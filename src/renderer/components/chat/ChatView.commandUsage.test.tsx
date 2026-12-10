// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Composer 桩记录 props，测试直接调 onSend：返回 false 时 Composer 保留草稿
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
    projects: [{ id: 'p1', name: 'proj', path: '/tmp/proj' }],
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

import { addToast } from '@/components/ui/toast';
import { ChatView } from './ChatView';
import { routeComposerPayload } from './composerRouting';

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
  vi.mocked(addToast).mockClear();
  vi.mocked(routeComposerPayload).mockClear();
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

/** 走到 ChatView 的 onSend：有项目、跟随父会话的模型（跳过模型缺失拦截） */
async function send(text: string) {
  h.state.chrome = {
    id: 'c1',
    parentId: 'c0',
    displayedParentId: 'c0',
    projectId: 'p1',
    status: 'idle',
    started: true,
    commands: [],
    queuedMessages: [],
    pendingApprovals: [],
  };
  await act(async () => root.render(<ChatView />));
  const onSend = h.props.Composer.onSend as (payload: unknown) => boolean | undefined;
  return onSend({ text, images: [], mentions: [] });
}

// 用法错误的命令根本不会发给 worker：必须在 Composer 清空草稿之前拒绝（onSend 返回 false），
// 否则用户敲的整段目标随 toast 一起消失。
describe('ChatView 命令用法错误保留草稿', () => {
  it.each(['/goal /skill:a 修登录', '/goal', '/compact /skill:a 只留结论'])(
    '%s 被拒绝、不发送、草稿保留',
    async (text) => {
      expect(await send(text)).toBe(false);
      expect(routeComposerPayload).not.toHaveBeenCalled();
      expect(addToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
    }
  );

  it.each([
    '/plan /skill:a 做A',
    '/goal 研究 /skill:a 的写法',
    '/skill:a /skill:b 修登录',
    '/compact 只留结论',
  ])('%s 照常发送', async (text) => {
    expect(await send(text)).toBe(true);
    expect(routeComposerPayload).toHaveBeenCalledTimes(1);
    expect(addToast).not.toHaveBeenCalled();
  });
});
