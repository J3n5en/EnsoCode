import type { ReactNode } from 'react';

export type RedesignStatus = 'todo' | 'in_progress' | 'done';

export type StoryCategory =
  | 'design-system'
  | 'core-tools'
  | 'structured-cards'
  | 'timeline-cards'
  | 'bot-secretary-cards'
  | 'pickers-bars'
  | 'sidebar-panels'
  | 'settings-pages';

export interface StoryRenderContext {
  framed: boolean;
  locale: 'zh' | 'en';
}

export interface StoryVariant {
  id: string;
  label: string;
  description?: string;
  render: (ctx: StoryRenderContext) => ReactNode;
}

export interface StoryEntry {
  id: string;
  title: string;
  category: StoryCategory;
  status: RedesignStatus;
  sourcePath: string;
  toolNames?: readonly string[];
  description: string;
  variants: readonly StoryVariant[];
  wideCanvas?: boolean;
}

export const CATEGORY_META: Record<
  StoryCategory,
  { label: string; shortLabel: string; order: number }
> = {
  'design-system': {
    label: '0. Design System & 锚点打样',
    shortLabel: 'Design System',
    order: 0,
  },
  'core-tools': {
    label: 'A. 核心聊天工具行',
    shortLabel: '核心工具',
    order: 1,
  },
  'structured-cards': {
    label: 'B. 结构化工具卡片',
    shortLabel: '结构化卡片',
    order: 2,
  },
  'timeline-cards': {
    label: 'C. 时间线辅助与插件',
    shortLabel: '时间线 / 插件',
    order: 3,
  },
  'bot-secretary-cards': {
    label: 'D. Bot 与秘书专属',
    shortLabel: 'Bot / 秘书',
    order: 4,
  },
  'pickers-bars': {
    label: 'E. 选择器与操作条',
    shortLabel: '选择器 / 操作条',
    order: 5,
  },
  'sidebar-panels': {
    label: 'F. 侧边栏与侧面板',
    shortLabel: '侧边栏',
    order: 6,
  },
  'settings-pages': {
    label: 'G. 设置页面',
    shortLabel: '设置页',
    order: 7,
  },
};

export const STATUS_META: Record<
  RedesignStatus,
  { label: string; dotClass: string; badgeClass: string }
> = {
  todo: {
    label: '待设计',
    dotClass: 'bg-muted-foreground/50',
    badgeClass: 'bg-muted text-muted-foreground',
  },
  in_progress: {
    label: '进行中',
    dotClass: 'bg-amber-500',
    badgeClass: 'bg-amber-500/15 text-amber-600 dark:text-amber-400',
  },
  done: {
    label: '已完成',
    dotClass: 'bg-emerald-500',
    badgeClass: 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400',
  },
};
