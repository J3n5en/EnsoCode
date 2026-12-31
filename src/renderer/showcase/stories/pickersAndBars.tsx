import type { ApprovalMode, ThinkingLevel } from '@shared/types/agent';
import { useState } from 'react';
import { ApprovalBar } from '@/components/chat/ApprovalBar';
import { ApprovalModePicker } from '@/components/chat/ApprovalModePicker';
import { AskBar } from '@/components/chat/AskBar';
import { GoalBar } from '@/components/chat/GoalBar';
import { ModelPicker } from '@/components/chat/ModelPicker';
import { PlanBar } from '@/components/chat/PlanBar';
import { PresetPicker } from '@/components/chat/PresetPicker';
import { RetryBar } from '@/components/chat/RetryBar';
import { StatsLine } from '@/components/chat/StatsLine';
import { ClassifierModelPicker } from '@/components/settings/ClassifierModelPicker';
import { DefaultModelPicker } from '@/components/settings/DefaultModelPicker';
import { SmartCompactPicker } from '@/components/settings/SmartCompactPicker';
import { TitleSummaryPicker } from '@/components/settings/TitleSummaryPicker';
import { SHOWCASE_IDS, SHOWCASE_PROVIDERS } from '../mockElectronApi';
import type { StoryEntry } from '../types';

function InteractiveModelPicker({ compact = false }: { compact?: boolean }) {
  const [providerId, setProviderId] = useState('prov-anthropic');
  const [modelId, setModelId] = useState('claude-opus-5-5');
  const [reasoning, setReasoning] = useState(true);
  const [thinking, setThinking] = useState<ThinkingLevel>('high');
  return (
    <div className="flex flex-wrap items-center gap-3 py-2">
      <ModelPicker
        providers={SHOWCASE_PROVIDERS as never}
        providerId={providerId}
        modelId={modelId}
        reasoningEnabled={reasoning}
        thinkingLevel={thinking}
        compact={compact}
        side="bottom"
        onSelect={(nextProvider, nextModel) => {
          setProviderId(nextProvider);
          setModelId(nextModel);
        }}
        onReasoningChange={setReasoning}
        onThinkingChange={setThinking}
      />
    </div>
  );
}

function InteractiveApprovalModePicker() {
  const [mode, setMode] = useState<ApprovalMode>('supervised');
  const [autoReject, setAutoReject] = useState(false);
  return (
    <div className="flex items-center gap-3 py-2">
      <ApprovalModePicker
        mode={mode}
        onSelect={setMode}
        autoReject={autoReject}
        onToggleAutoReject={setAutoReject}
      />
    </div>
  );
}

function InteractivePresetPicker() {
  const [presetId, setPresetId] = useState<string>('default');
  return (
    <div className="flex items-center gap-3 py-2">
      <PresetPicker presetId={presetId} onSelect={setPresetId} />
    </div>
  );
}

export const PICKERS_AND_BARS_STORIES: readonly StoryEntry[] = [
  {
    id: 'picker-model',
    title: 'ModelPicker（聊天模型与思考力度选择器）',
    category: 'pickers-bars',
    status: 'done',
    sourcePath: 'src/renderer/components/chat/ModelPicker.tsx',
    description: '输入框工具栏核心模型选择器，支持搜索、置顶、虚拟模型、思考开关与力度切换。',
    variants: [
      {
        id: 'model-picker-default',
        label: '标准模式（可点击展开下拉）',
        render: () => <InteractiveModelPicker />,
      },
      {
        id: 'model-picker-compact',
        label: '紧凑模式（Compact）',
        render: () => <InteractiveModelPicker compact />,
      },
    ],
  },
  {
    id: 'picker-settings-models',
    title: '设置页模型选择器集合（Default / Title / Compact / Classifier）',
    category: 'pickers-bars',
    status: 'todo',
    sourcePath: 'src/renderer/components/settings/DefaultModelPicker.tsx',
    description: '设置页内使用的默认模型、标题总结、智能压缩与分类器模型选择器。',
    variants: [
      {
        id: 'settings-default-model',
        label: 'DefaultModelPicker（默认模型）',
        render: () => <DefaultModelPicker />,
      },
      {
        id: 'settings-title-summary',
        label: 'TitleSummaryPicker（标题总结模型）',
        render: () => <TitleSummaryPicker />,
      },
      {
        id: 'settings-smart-compact',
        label: 'SmartCompactPicker（智能压缩模型）',
        render: () => <SmartCompactPicker />,
      },
      {
        id: 'settings-classifier',
        label: 'ClassifierModelPicker（自动思考分类器）',
        render: () => <ClassifierModelPicker />,
      },
    ],
  },
  {
    id: 'picker-preset-approval',
    title: 'PresetPicker & ApprovalModePicker（预设与审批档位）',
    category: 'pickers-bars',
    status: 'todo',
    sourcePath: 'src/renderer/components/chat/ApprovalModePicker.tsx',
    description: 'Composer 工具栏预设切换器与审批模式盾牌选择器。',
    variants: [
      {
        id: 'approval-mode-picker',
        label: 'ApprovalModePicker（审批档位）',
        render: () => <InteractiveApprovalModePicker />,
      },
      {
        id: 'preset-picker',
        label: 'PresetPicker（会话预设）',
        render: () => <InteractivePresetPicker />,
      },
    ],
  },
  {
    id: 'bar-approval',
    title: 'ApprovalBar（工具执行审批条）',
    category: 'pickers-bars',
    status: 'done',
    sourcePath: 'src/renderer/components/chat/ApprovalBar.tsx',
    description: 'Composer 上方的待审批命令条，含倒计时、一次允许/本会话允许/拒绝按钮。',
    variants: [
      {
        id: 'approval-pending',
        label: '单条待审批命令',
        render: () => (
          <ApprovalBar
            approvals={[
              {
                requestId: 'req-showcase-01',
                toolName: 'bash',
                summary: 'git push origin feat/tool-cards-redesign',
                createdAt: Date.now() - 2000,
                expiresAt: Date.now() + 58_000,
              } as never,
            ]}
            onRespond={async () => {}}
          />
        ),
      },
    ],
  },
  {
    id: 'bar-ask',
    title: 'AskBar（交互提问回复条）',
    category: 'pickers-bars',
    status: 'done',
    sourcePath: 'src/renderer/components/chat/AskBar.tsx',
    description: '模型调用 ask_user 后在输入框上方出现的快捷选项与自定义回复条。',
    variants: [
      {
        id: 'ask-bar-options',
        label: '带快捷选项的提问条',
        render: () => (
          <AskBar
            autoFocus={false}
            asks={[
              {
                requestId: 'ask-showcase-01',
                question: '接下来优先重设计哪一组 UI 组件？',
                options: ['工具调用卡片', '模型选择器与 Composer', '设置页面与侧边栏'],
                defaultOption: '工具调用卡片',
                createdAt: Date.now(),
              } as never,
            ]}
            onAnswer={async () => {}}
          />
        ),
      },
    ],
  },
  {
    id: 'bar-plan-goal-retry',
    title: 'PlanBar / GoalBar / RetryBar / StatsLine（状态条集合）',
    category: 'pickers-bars',
    status: 'todo',
    sourcePath: 'src/renderer/components/chat/PlanBar.tsx',
    description: 'Plan 审批条、Goal 进度条、上游自动重试条与底部 StatsLine 状态栏。',
    variants: [
      {
        id: 'plan-bar-review',
        label: 'PlanBar（待审批计划）',
        render: () => (
          <PlanBar
            conversationId={SHOWCASE_IDS.conversationA}
            approvalMode="supervised"
            planState={
              {
                pending: {
                  planId: 'plan-01',
                  title: 'EnsoCode 工具调用卡片重设计方案',
                  text: '## 阶段 1\n- 统一卡片边框、圆角与状态点\n- 补齐深浅色语义变量',
                },
              } as never
            }
          />
        ),
      },
      {
        id: 'goal-bar-active',
        label: 'GoalBar（进行中目标）',
        render: () => (
          <GoalBar
            conversationId={SHOWCASE_IDS.conversationA}
            goal={
              {
                goal: '完成所有工具调用卡片与设置页的视觉统一与实机验收',
                status: 'active',
                turns: 4,
                maxTurns: 20,
              } as never
            }
          />
        ),
      },
      {
        id: 'retry-bar',
        label: 'RetryBar（上游限流重试中）',
        render: () => (
          <RetryBar
            retry={{
              attempt: 2,
              maxAttempts: 5,
              delayMs: 4000,
              error: '429 Too Many Requests — retrying with backoff',
              at: Date.now(),
            }}
            onCancel={() => {}}
          />
        ),
      },
      {
        id: 'stats-line',
        label: 'StatsLine（会话底部状态栏）',
        render: () => (
          <StatsLine
            conversationId={SHOWCASE_IDS.conversationA}
            cwd="/Users/j3n5en/project/enso-code"
          />
        ),
      },
    ],
  },
];
