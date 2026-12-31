import type { BotProfile, Delegation } from '@shared/types/bot';
import { DelegationCard } from '@/components/bots/DelegationCard';
import { InjectedMessageCard } from '@/components/bots/InjectedMessageCard';
import { MemoryWriteCard } from '@/components/bots/MemoryWriteCard';
import { QueuedSessionCard } from '@/components/chat/QueuedSessionCard';
import { TaskWrapUpCard } from '@/components/chat/TaskWrapUpCard';
import { SecretaryProposalRow } from '@/components/secretary/SecretaryProposalRow';
import { TelegramInboundCard } from '@/components/secretary/TelegramInboundCard';
import { PluginArtifactsCard } from '@/plugins/artifactViews';
import { SHOWCASE_IDS } from '../mockElectronApi';
import type { StoryEntry } from '../types';

const NOW = Date.now();

const MOCK_BOT_LEAD = {
  id: 'bot-lead',
  name: 'Design Lead',
  avatar: { kind: 'emoji', value: '🎨' },
} as unknown as BotProfile;

const MOCK_BOT_DEV = {
  id: 'bot-dev',
  name: 'UI Engineer',
  avatar: { kind: 'emoji', value: '🛠️' },
} as unknown as BotProfile;

const MOCK_BOTS_MAP = new Map<string, BotProfile>([
  [MOCK_BOT_LEAD.id, MOCK_BOT_LEAD],
  [MOCK_BOT_DEV.id, MOCK_BOT_DEV],
]);

export const TIMELINE_AND_EXTRA_STORIES: readonly StoryEntry[] = [
  {
    id: 'extra-task-wrap-up',
    title: 'TaskWrapUpCard（后台任务收尾提醒）',
    category: 'timeline-cards',
    status: 'todo',
    sourcePath: 'src/renderer/components/chat/TaskWrapUpCard.tsx',
    description: '回合结束前提示处理仍在运行的后台任务，支持折叠/展开与命令详情查看。',
    variants: [
      {
        id: 'task-wrap-up-default',
        label: '2 个后台任务待收尾（点击展开）',
        render: () => (
          <TaskWrapUpCard
            items={[
              {
                taskId: 'bg-01',
                command: 'pnpm showcase',
                ran: '45s',
              },
              {
                taskId: 'bg-02',
                command: 'pnpm test:watch src/renderer/components/chat/ToolCallCard.test.tsx',
                ran: '2m 10s',
              },
            ]}
            live={[
              {
                taskId: 'bg-01',
                command: 'pnpm showcase',
                status: 'running',
                startedAt: NOW - 45_000,
              } as never,
            ]}
            onOpen={() => {}}
          />
        ),
      },
    ],
  },
  {
    id: 'extra-queued-session',
    title: 'QueuedSessionCard（排队会话卡片）',
    category: 'timeline-cards',
    status: 'todo',
    sourcePath: 'src/renderer/components/chat/QueuedSessionCard.tsx',
    description: '排队等待启动的会话首屏占位卡，含排队位次、立即开始与失败重试态。',
    variants: [
      {
        id: 'queued-normal',
        label: '正常排队中',
        render: () => <QueuedSessionCard conversationId={SHOWCASE_IDS.queuedConversation} />,
      },
      {
        id: 'queued-failed',
        label: '启动失败重试态',
        render: () => <QueuedSessionCard conversationId={SHOWCASE_IDS.queuedFailedConversation} />,
      },
    ],
  },
  {
    id: 'extra-plugin-artifacts',
    title: 'PluginArtifactsCard（插件工具产出卡）',
    category: 'timeline-cards',
    status: 'todo',
    sourcePath: 'src/renderer/plugins/artifactViews.tsx',
    description: '插件工具下方挂载的文件产出清单，支持预览与另存。',
    variants: [
      {
        id: 'plugin-artifacts-card',
        label: '卡片等宽对齐（align="card"）',
        render: () => (
          <PluginArtifactsCard
            align="card"
            artifacts={[
              {
                id: 'art-01',
                name: 'tool-cards-audit.md',
                mime: 'text/markdown',
                size: 4820,
              } as never,
              {
                id: 'art-02',
                name: 'before-after-comparison.png',
                mime: 'image/png',
                size: 184_320,
              } as never,
            ]}
          />
        ),
      },
    ],
  },
  {
    id: 'extra-secretary-proposal',
    title: 'SecretaryProposalRow（秘书待确认提案）',
    category: 'bot-secretary-cards',
    status: 'todo',
    sourcePath: 'src/renderer/components/secretary/SecretaryProposalRow.tsx',
    description: '挂在派活/提案工具下方的审批卡片，覆盖待确认、已批准与已拒绝状态。',
    variants: [
      {
        id: 'proposal-pending',
        label: '待确认（Pending）',
        render: () => <SecretaryProposalRow proposalId={SHOWCASE_IDS.proposalPending} />,
      },
      {
        id: 'proposal-approved',
        label: '已批准（Approved）',
        render: () => <SecretaryProposalRow proposalId={SHOWCASE_IDS.proposalApproved} />,
      },
      {
        id: 'proposal-rejected',
        label: '已拒绝（Rejected）',
        render: () => <SecretaryProposalRow proposalId={SHOWCASE_IDS.proposalRejected} />,
      },
    ],
  },
  {
    id: 'extra-telegram-inbound',
    title: 'TelegramInboundCard（外部渠道入站）',
    category: 'bot-secretary-cards',
    status: 'todo',
    sourcePath: 'src/renderer/components/secretary/TelegramInboundCard.tsx',
    description: '来自 Telegram 或其他外部渠道的消息卡片。',
    variants: [
      {
        id: 'telegram-msg',
        label: 'Telegram 消息',
        render: () => (
          <TelegramInboundCard
            message={{
              channel: 'telegram',
              title: 'Telegram',
              username: 'j3n5en',
              time: '22:15',
              body: '这种工具调用卡片，到时候每个都需要重新设计，先写入一个 md 追踪进度，再搞个类似 Storybook 的展示台。',
            }}
          />
        ),
      },
    ],
  },
  {
    id: 'extra-injected-message',
    title: 'InjectedMessageCard（Bot 系统注入卡）',
    category: 'bot-secretary-cards',
    status: 'todo',
    sourcePath: 'src/renderer/components/bots/InjectedMessageCard.tsx',
    description: 'Bot 对话中的例程触发、委派任务、委派回执与验收失败注入卡片。',
    variants: [
      {
        id: 'injected-routine',
        label: '例程任务（Routine）',
        render: () => (
          <InjectedMessageCard
            message={{
              kind: 'routine',
              title: '每日组件巡检',
              prompt: '检查 docs/tool-cards-redesign.md 中状态为进行中的卡片并汇总进度。',
            }}
          />
        ),
      },
      {
        id: 'injected-delegation-result',
        label: '委派结果回执（Delegation Result）',
        render: () => (
          <InjectedMessageCard
            message={{
              kind: 'delegation-result',
              from: 'UI Engineer',
              status: 'completed',
              text: '已完成 `pnpm showcase` 独立展示台搭建，共收录 26 个交互 Story。',
            }}
          />
        ),
      },
    ],
  },
  {
    id: 'extra-delegation',
    title: 'DelegationCard（Bot 委派任务卡）',
    category: 'bot-secretary-cards',
    status: 'todo',
    sourcePath: 'src/renderer/components/bots/DelegationCard.tsx',
    description: 'Bot 间委派任务的运行态、完成态与失败自动重试态卡片。',
    variants: [
      {
        id: 'delegation-running',
        label: '运行中（Running）',
        render: () => (
          <DelegationCard
            bots={MOCK_BOTS_MAP}
            onOpenConversation={() => {}}
            record={
              {
                id: 'del-01',
                taskId: 'task-del-01',
                parentBotId: MOCK_BOT_LEAD.id,
                targetBotId: MOCK_BOT_DEV.id,
                state: 'running',
                task: '为 Bash 与 Diff 工具卡片制作新版视觉原型并补充单元测试。',
                createdAt: NOW - 120_000,
                startedAt: NOW - 115_000,
                updatedAt: NOW - 5_000,
              } as unknown as Delegation
            }
          />
        ),
      },
      {
        id: 'delegation-completed',
        label: '已完成（Completed）',
        render: () => (
          <DelegationCard
            bots={MOCK_BOTS_MAP}
            onOpenConversation={() => {}}
            record={
              {
                id: 'del-02',
                taskId: 'task-del-02',
                parentBotId: MOCK_BOT_LEAD.id,
                targetBotId: MOCK_BOT_DEV.id,
                state: 'completed',
                task: '整理全部 38 类工具调用卡片清单到 docs/tool-cards-redesign.md。',
                result: '已完成 4 大分类 38 项盘点并与展示台 Story ID 对齐。',
                createdAt: NOW - 600_000,
                startedAt: NOW - 595_000,
                finishedAt: NOW - 420_000,
                updatedAt: NOW - 420_000,
              } as unknown as Delegation
            }
          />
        ),
      },
    ],
  },
  {
    id: 'extra-memory-write-bot',
    title: 'MemoryWriteCard（Bot 记忆写入审批）',
    category: 'bot-secretary-cards',
    status: 'todo',
    sourcePath: 'src/renderer/components/bots/MemoryWriteCard.tsx',
    description: 'Bot 请求写入项目或全局记忆时的审批卡片。',
    variants: [
      {
        id: 'memory-write-pending',
        label: '待审批（含脱敏标记）',
        render: () => (
          <MemoryWriteCard
            bot={MOCK_BOT_DEV}
            chatName="UI Redesign Group"
            write={
              {
                id: 'mw-01',
                spaceId: 'project',
                spaceLabel: 'EnsoCode 项目记忆',
                path: 'preferences/tool-card-tokens.md',
                title: '工具卡片统一视觉 Token 约定',
                content:
                  '所有工具卡片统一使用 rounded-xl、border-border/70、bg-card 与语义化状态徽标，不在卡片内部硬编码颜色。',
                redacted: true,
                createdAt: NOW - 60_000,
              } as never
            }
          />
        ),
      },
    ],
  },
];
