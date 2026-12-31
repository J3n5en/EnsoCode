import './installMockApi';
import type { SecretaryProposal } from '@shared/types/secretary';
import { useSecretaryStore } from '@/stores/secretary';
import { useSessionsStore } from '@/stores/sessions';
import { useSettingsStore } from '@/stores/settings';

export { installMockElectronApi } from './installMockApi';

export const SHOWCASE_IDS = {
  conversationA: 'conv-showcase-01',
  conversationB: 'conv-showcase-02',
  queuedConversation: 'conv-showcase-queued',
  queuedFailedConversation: 'conv-showcase-queued-failed',
  projectMain: 'proj-showcase-enso',
  proposalPending: 'prop-showcase-pending',
  proposalApproved: 'prop-showcase-approved',
  proposalRejected: 'prop-showcase-rejected',
  todoFirst: 'todo-showcase-01',
} as const;

export const SHOWCASE_PROVIDERS = [
  {
    id: 'prov-anthropic',
    name: 'Anthropic',
    apiType: 'anthropic',
    enabled: true,
    models: [
      {
        id: 'claude-opus-5-5',
        name: 'Claude Opus 5.5',
        enabled: true,
        reasoning: true,
        contextWindow: 200_000,
      },
      {
        id: 'claude-sonnet-5-5',
        name: 'Claude Sonnet 5.5',
        enabled: true,
        reasoning: true,
        contextWindow: 200_000,
      },
    ],
  },
  {
    id: 'prov-google',
    name: 'Google',
    apiType: 'google',
    enabled: true,
    models: [
      {
        id: 'gemini-4-neon',
        name: 'Gemini 4 Neon',
        enabled: true,
        reasoning: true,
        contextWindow: 1_000_000,
      },
    ],
  },
];

export function seedShowcaseStores(): void {
  const now = Date.now();

  const baseConversation = (
    id: string,
    title: string,
    overrides: Record<string, unknown> = {}
  ) => ({
    id,
    projectId: SHOWCASE_IDS.projectMain,
    title,
    started: true,
    spawning: false,
    status: 'idle' as const,
    createdAt: now - 3_600_000,
    lastActiveAt: now - 120_000,
    messages: [],
    queued: [],
    pendingApprovals: [],
    pendingAsks: [],
    backgroundTasks: [],
    subagentRuns: [],
    subagents: [],
    error: null,
    sessionFile: `/tmp/showcase/${id}.jsonl`,
    ...overrides,
  });

  useSettingsStore.setState((state) => ({
    ...state,
    locale: 'zh',
    theme: 'light',
    compactReadOnlyTools: false,
    expandLiveEdits: false,
    autoExpandImageViews: true,
    providers: SHOWCASE_PROVIDERS as unknown as typeof state.providers,
    defaultModel: {
      providerId: 'prov-anthropic',
      modelId: 'claude-opus-5-5',
    },
    projects: [
      {
        id: SHOWCASE_IDS.projectMain,
        name: 'enso-code',
        alias: 'EnsoCode',
        path: '/Users/j3n5en/project/enso-code',
        addedAt: now - 86_400_000,
      },
    ],
  }));

  useSessionsStore.setState((state) => ({
    ...state,
    conversations: {
      ...state.conversations,
      [SHOWCASE_IDS.conversationA]: baseConversation(
        SHOWCASE_IDS.conversationA,
        '重构工具调用卡片设计系统'
      ),
      [SHOWCASE_IDS.conversationB]: baseConversation(
        SHOWCASE_IDS.conversationB,
        '排查远程控屏 iOS 切后台黑屏',
        {
          status: 'running',
          createdAt: now - 7_200_000,
          lastActiveAt: now - 30_000,
        }
      ),
      [SHOWCASE_IDS.queuedConversation]: baseConversation(
        SHOWCASE_IDS.queuedConversation,
        '排队中的优化任务',
        {
          started: false,
          createdAt: now - 60_000,
          lastActiveAt: now - 30_000,
          queuedStart: {
            text: '请检查所有工具卡片在深浅色主题下的对比度，并输出修复 PR。',
            goal: '完成所有工具卡片深浅色对比度验收',
            attachments: ['/Users/j3n5en/Desktop/card-spec.png'],
            queuedAt: now - 30_000,
          },
        }
      ),
      [SHOWCASE_IDS.queuedFailedConversation]: baseConversation(
        SHOWCASE_IDS.queuedFailedConversation,
        '启动失败的排队会话',
        {
          started: false,
          createdAt: now - 90_000,
          lastActiveAt: now - 20_000,
          queuedStart: {
            text: '在独立 worktree 中跑一遍全量形式化测试并汇报结果。',
            queuedAt: now - 90_000,
            failed: {
              at: now - 20_000,
              error:
                'Worktree branch "feat/card-redesign" already checked out in another workspace.',
            },
          },
        }
      ),
    } as unknown as typeof state.conversations,
  }));

  const pendingProposal: SecretaryProposal = {
    id: SHOWCASE_IDS.proposalPending,
    secretaryConversationId: SHOWCASE_IDS.conversationA,
    kind: 'dispatch',
    status: 'pending',
    createdAt: now - 180_000,
    updatedAt: now - 180_000,
    draft: {
      projectId: SHOWCASE_IDS.projectMain,
      title: '新建会话：重设计 Bash 终端工具卡片',
      prompt:
        '参考 docs/tool-cards-redesign.md 重构 TerminalOutput 与 Bash 工具行布局，保持深浅色一致。',
      worktree: true,
      model: { providerId: 'prov-anthropic', modelId: 'claude-opus-5-5', thinkingLevel: 'high' },
    },
  };

  const approvedProposal: SecretaryProposal = {
    id: SHOWCASE_IDS.proposalApproved,
    secretaryConversationId: SHOWCASE_IDS.conversationA,
    kind: 'skill',
    status: 'succeeded',
    createdAt: now - 900_000,
    updatedAt: now - 850_000,
    draft: {
      name: 'tool-card-audit',
      description: '扫描新增工具并校验是否已加入展示台',
      body: '# tool-card-audit\n\n检查新增工具卡片是否已录入 docs/tool-cards-redesign.md。',
    },
  };

  const rejectedProposal: SecretaryProposal = {
    id: SHOWCASE_IDS.proposalRejected,
    secretaryConversationId: SHOWCASE_IDS.conversationA,
    kind: 'dispatch',
    status: 'rejected',
    createdAt: now - 1_500_000,
    updatedAt: now - 1_400_000,
    draft: {
      projectId: SHOWCASE_IDS.projectMain,
      title: '批量格式化历史文档',
      prompt: '自动重写 docs/ 下全部 Markdown 标题层级。',
      worktree: false,
    },
  };

  useSecretaryStore.setState((state) => ({
    ...state,
    secretary: {
      ...state.secretary,
      board: {
        ...state.secretary.board,
        todos: [
          {
            id: SHOWCASE_IDS.todoFirst,
            text: '梳理全部 38 类工具调用卡片并建立 Storybook 展示台',
            done: false,
            createdAt: now - 600_000,
            updatedAt: now - 120_000,
          },
        ] as unknown as typeof state.secretary.board.todos,
      },
      proposals: {
        ...state.secretary.proposals,
        [SHOWCASE_IDS.proposalPending]: pendingProposal,
        [SHOWCASE_IDS.proposalApproved]: approvedProposal,
        [SHOWCASE_IDS.proposalRejected]: rejectedProposal,
      },
    },
  }));
}
