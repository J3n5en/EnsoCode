import { DndContext } from '@dnd-kit/core';
import { useState } from 'react';
import { NavRail } from '@/components/chat/NavRail';
import { Sidebar } from '@/components/chat/Sidebar';
import { SecretarySidebarSection } from '@/components/secretary/SecretarySidebarSection';
import { ChangesView } from '@/components/sidepanel/ChangesView';
import { FilesView } from '@/components/sidepanel/FilesView';
import { GitChangesView } from '@/components/sidepanel/GitChangesView';
import { GitHistoryView } from '@/components/sidepanel/GitHistoryView';
import { WorkflowView } from '@/components/sidepanel/WorkflowView';
import { SHOWCASE_IDS } from '../mockElectronApi';
import type { StoryEntry } from '../types';

function InteractiveSidebar({ initialCollapsed = false }: { initialCollapsed?: boolean }) {
  const [collapsed, setCollapsed] = useState(initialCollapsed);
  return (
    <DndContext>
      <div className="flex h-[560px] overflow-hidden rounded-lg border border-border bg-background">
        <Sidebar
          width={260}
          collapsed={collapsed}
          remoteScreenAvailable
          onToggleCollapse={() => setCollapsed((value) => !value)}
          onOpenSearch={() => {}}
        />
        <div className="flex flex-1 items-center justify-center bg-muted/20 text-xs text-muted-foreground">
          主工作区预览（点侧栏顶部按钮可切换展开/收起）
        </div>
      </div>
    </DndContext>
  );
}

export const SIDEBAR_AND_PANELS_STORIES: readonly StoryEntry[] = [
  {
    id: 'sidebar-main',
    title: 'Sidebar（左侧会话与项目侧边栏）',
    category: 'sidebar-panels',
    status: 'todo',
    wideCanvas: true,
    sourcePath: 'src/renderer/components/chat/Sidebar.tsx',
    description: '主窗口左侧边栏，包含项目分组、会话列表、分泌书入口、底栏与折叠窄轨态。',
    variants: [
      {
        id: 'sidebar-expanded',
        label: '展开态（260px，可点击折叠）',
        render: () => <InteractiveSidebar initialCollapsed={false} />,
      },
      {
        id: 'sidebar-collapsed',
        label: '收起态（窄图标轨）',
        render: () => <InteractiveSidebar initialCollapsed />,
      },
    ],
  },
  {
    id: 'sidebar-secretary-nav',
    title: 'SecretarySidebarSection & NavRail（侧栏秘书区与轮次导航轨）',
    category: 'sidebar-panels',
    status: 'todo',
    sourcePath: 'src/renderer/components/secretary/SecretarySidebarSection.tsx',
    description: '左侧边栏中的秘书快捷入口，以及聊天区右侧的对话轮次迷你导航轨。',
    variants: [
      {
        id: 'secretary-sidebar-section',
        label: 'SecretarySidebarSection',
        render: () => (
          <div className="max-w-[260px] rounded-lg border border-border bg-card/50 p-2">
            <SecretarySidebarSection
              view={
                {
                  name: '小秘',
                  avatar: null,
                  activeCount: 2,
                  pendingCount: 1,
                  needsUserCount: 0,
                } as never
              }
              folded={false}
              onToggleFold={() => {}}
              onOpen={() => {}}
              onNewConversation={() => {}}
              onOpenSettings={() => {}}
              onReset={() => {}}
            >
              <div className="px-2 py-1 text-xs text-muted-foreground">当前待办：2 项进行中</div>
            </SecretarySidebarSection>
          </div>
        ),
      },
      {
        id: 'nav-rail',
        label: 'NavRail（对话轮次跳转轨）',
        render: () => (
          <div className="relative flex h-44 items-center justify-end rounded-lg border border-border/60 bg-muted/10 px-4">
            <NavRail
              items={[
                {
                  key: 't1',
                  question: '1. 盘点工具调用卡片',
                  answer: '已整理 38 类工具调用卡片并写入 docs/tool-cards-redesign.md',
                },
                {
                  key: 't2',
                  question: '2. 搭建 Storybook 展示台',
                  answer: '已新增 pnpm showcase 独立预览台，支持深浅色与多视口切换',
                },
                {
                  key: 't3',
                  question: '3. 补齐设置页与侧边栏',
                  answer: '已补齐模型选择器、左右侧边栏与全部设置页 Story',
                },
              ]}
              activeKey="t2"
              onJump={() => {}}
            />
          </div>
        ),
      },
    ],
  },
  {
    id: 'sidepanel-files-changes',
    title: 'FilesView & ChangesView（右侧边栏：文件树与变更）',
    category: 'sidebar-panels',
    status: 'todo',
    wideCanvas: true,
    sourcePath: 'src/renderer/components/sidepanel/FilesView.tsx',
    description: '右侧 Dock 面板中的工作区文件浏览与会话文件变更视图。',
    variants: [
      {
        id: 'sidepanel-files',
        label: 'FilesView（工作区文件树）',
        render: () => (
          <div className="h-[420px] overflow-hidden rounded-lg border border-border">
            <FilesView
              conversationId={SHOWCASE_IDS.conversationA}
              projectId={SHOWCASE_IDS.projectMain}
            />
          </div>
        ),
      },
      {
        id: 'sidepanel-changes',
        label: 'ChangesView（本会话改动列表）',
        render: () => (
          <div className="h-[360px] overflow-hidden rounded-lg border border-border">
            <ChangesView
              conversationId={SHOWCASE_IDS.conversationA}
              projectId={SHOWCASE_IDS.projectMain}
            />
          </div>
        ),
      },
    ],
  },
  {
    id: 'sidepanel-git-workflow',
    title: 'GitChangesView / GitHistoryView / WorkflowView（右侧边栏：Git 与工作流）',
    category: 'sidebar-panels',
    status: 'todo',
    wideCanvas: true,
    sourcePath: 'src/renderer/components/sidepanel/GitChangesView.tsx',
    description: '右侧 Dock 面板中的 Git 暂存区、提交图谱历史与工作流视图。',
    variants: [
      {
        id: 'sidepanel-git-changes',
        label: 'GitChangesView（Git 变更面板）',
        render: () => (
          <div className="h-[360px] overflow-hidden rounded-lg border border-border">
            <GitChangesView
              conversationId={SHOWCASE_IDS.conversationA}
              projectId={SHOWCASE_IDS.projectMain}
              disabled={false}
              unavailable={false}
              editWriteKey="showcase-git"
            />
          </div>
        ),
      },
      {
        id: 'sidepanel-git-history',
        label: 'GitHistoryView（Git 提交历史）',
        render: () => (
          <div className="h-[360px] overflow-hidden rounded-lg border border-border">
            <GitHistoryView
              request={{
                projectId: SHOWCASE_IDS.projectMain,
                conversationId: SHOWCASE_IDS.conversationA,
              }}
              head="c95632bca"
              tree={false}
              onToggleTree={() => {}}
              selectedCommit={null}
              onSelectCommit={() => {}}
              commitPath={null}
              onSelectCommitPath={() => {}}
              onOpenCommitDiff={() => {}}
              view="graph"
              onViewChange={() => {}}
            />
          </div>
        ),
      },
      {
        id: 'sidepanel-workflow',
        label: 'WorkflowView（工作流面板）',
        render: () => (
          <div className="h-[320px] overflow-hidden rounded-lg border border-border">
            <WorkflowView conversationId={SHOWCASE_IDS.conversationA} />
          </div>
        ),
      },
    ],
  },
];
