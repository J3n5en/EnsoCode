import { create } from 'zustand';
import { COLLAPSED_SESSION_LIMIT, shownConversationCount } from './sessionSwitchSlots';

/** 定位请求；同一会话连点两次也要重新定位，所以带递增序号 */
export interface SidebarRevealRequest {
  conversationId: string;
  seq: number;
}

interface SidebarRevealState {
  request: SidebarRevealRequest | null;
}

export const useSidebarReveal = create<SidebarRevealState>(() => ({ request: null }));

/** 用户点了「在侧栏中定位」：只登记请求，展开、滚动与高亮由侧栏执行 */
export function requestSidebarReveal(conversationId: string): void {
  useSidebarReveal.setState((state) => ({
    request: { conversationId, seq: (state.request?.seq ?? 0) + 1 },
  }));
}

/** 处理完一条请求就清空：侧栏重新挂载时不会在没有点击的情况下重放上一次定位 */
export function clearSidebarReveal(seq: number): void {
  useSidebarReveal.setState((state) => (state.request?.seq === seq ? { request: null } : state));
}

/** 侧栏只给根会话渲染行：子会话只在父会话的标签里出现，找不到的会话也没有自己的行 */
export function hasSidebarRow<T extends { id?: string; parentId?: string }>(
  conversation: T | undefined
): conversation is T {
  return Boolean(conversation && !conversation.parentId);
}

/** 折叠落地等待窗口里又来了一条请求：同一条继续等，新请求顶掉旧等待重新规划 */
export function pendingRevealDecision(
  waitingSeq: number | null,
  requestSeq: number
): 'keep-waiting' | 'restart' {
  return waitingSeq === requestSeq ? 'keep-waiting' : 'restart';
}

/** 项目分组视图：目标会话所在项目到它那一行之间挡着的折叠 */
export interface RevealProjectChain {
  /** 项目所在分组整块折叠（只有分组视图有这一层） */
  groupFolded: boolean;
  projectFolded: boolean;
  /** 目标行在项目里的下标与该项目的会话条数 */
  index: number;
  total: number;
  /** 该项目已手动「展开其余」的额外条数 */
  revealedExtra: number;
}

/** 分节视图（状态/环境/收件箱/归档）里目标会话所在的那一节 */
export interface RevealSectionChain {
  id: string;
  folded: boolean;
  expandedAll: boolean;
  /** 目标行在分节里的下标与该分节默认露出的条数 */
  index: number;
  limit: number;
}

export interface RevealPlanInput {
  /** 当前不是项目分组视图时传 null */
  project: RevealProjectChain | null;
  /** 当前不是分节视图、或这条会话被筛选掉了时传 null */
  section: RevealSectionChain | null;
}

export interface RevealPlan {
  unfoldGroup: boolean;
  unfoldProject: boolean;
  /** 需要写进「展开其余」的额外条数；null 表示不用动 */
  revealedExtra: number | null;
  unfoldSection: boolean;
  expandSection: boolean;
}

/**
 * 定位前要解开的折叠链。只算「刚好够看见目标行」：用户手动收起/展开的选择尽量保留，
 * 交出计划后由组件执行，下一轮再算一次，逐步收敛到可滚动。
 */
export function planSidebarReveal(input: RevealPlanInput): RevealPlan {
  const { project, section } = input;
  const plan: RevealPlan = {
    unfoldGroup: false,
    unfoldProject: false,
    revealedExtra: null,
    unfoldSection: false,
    expandSection: false,
  };
  if (project) {
    plan.unfoldGroup = project.groupFolded;
    plan.unfoldProject = project.projectFolded;
    // 项目还折叠着时行根本没渲染，先只解开折叠，条数留到下一轮再算
    if (
      !project.projectFolded &&
      project.index >= shownConversationCount(project.total, project.revealedExtra)
    ) {
      plan.revealedExtra = Math.max(0, project.index + 1 - COLLAPSED_SESSION_LIMIT);
    }
  }
  if (section) {
    plan.unfoldSection = section.folded;
    plan.expandSection = !section.folded && !section.expandedAll && section.index >= section.limit;
  }
  return plan;
}
