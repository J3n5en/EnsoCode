import { beforeEach, describe, expect, it } from 'vitest';
import { COLLAPSED_SESSION_LIMIT, shownConversationCount } from './sessionSwitchSlots';
import {
  clearSidebarReveal,
  hasSidebarRow,
  pendingRevealDecision,
  planSidebarReveal,
  type RevealProjectChain,
  type RevealSectionChain,
  requestSidebarReveal,
  useSidebarReveal,
} from './sidebarReveal';

const project = (over: Partial<RevealProjectChain> = {}): RevealProjectChain => ({
  groupFolded: false,
  projectFolded: false,
  index: 0,
  total: 30,
  revealedExtra: 0,
  ...over,
});

const section = (over: Partial<RevealSectionChain> = {}): RevealSectionChain => ({
  id: 'status-running',
  folded: false,
  expandedAll: false,
  index: 0,
  limit: 6,
  ...over,
});

const untouching = {
  unfoldGroup: false,
  unfoldProject: false,
  revealedExtra: null,
  unfoldSection: false,
  expandSection: false,
};

describe('planSidebarReveal', () => {
  it('项目展开、目标行在初始 5 条内：只滚动，不动任何折叠', () => {
    expect(planSidebarReveal({ project: project({ index: 2 }), section: null })).toEqual(
      untouching
    );
  });

  it('项目折叠时展开该项目', () => {
    const plan = planSidebarReveal({ project: project({ projectFolded: true }), section: null });
    expect(plan).toEqual({ ...untouching, unfoldProject: true });
  });

  it('项目所在分组折叠时展开分组', () => {
    const plan = planSidebarReveal({ project: project({ groupFolded: true }), section: null });
    expect(plan).toEqual({ ...untouching, unfoldGroup: true });
  });

  it('目标行在「展开其余」之外：只多露出刚好够用的条数', () => {
    const index = 8;
    const plan = planSidebarReveal({ project: project({ index }), section: null });
    expect(plan.revealedExtra).toBe(index + 1 - COLLAPSED_SESSION_LIMIT);
    expect(shownConversationCount(30, plan.revealedExtra ?? 0)).toBe(index + 1);
  });

  it('已经手动展开够多条数时不再改动', () => {
    const plan = planSidebarReveal({
      project: project({ index: 20, revealedExtra: 20 }),
      section: null,
    });
    expect(plan).toEqual(untouching);
  });

  it('分节折叠时展开分节', () => {
    const plan = planSidebarReveal({ project: null, section: section({ folded: true }) });
    expect(plan).toEqual({ ...untouching, unfoldSection: true });
  });

  it('目标行被分节条数上限截断时展开全部', () => {
    const plan = planSidebarReveal({ project: null, section: section({ index: 6 }) });
    expect(plan).toEqual({ ...untouching, expandSection: true });
  });

  it('分节已全部展开：只滚动', () => {
    const plan = planSidebarReveal({
      project: null,
      section: section({ index: 12, expandedAll: true }),
    });
    expect(plan).toEqual(untouching);
  });

  it('当前视图里找不到这条会话：没有可解的折叠，交回调用方提示', () => {
    expect(planSidebarReveal({ project: null, section: null })).toEqual(untouching);
  });
});

describe('requestSidebarReveal', () => {
  beforeEach(() => useSidebarReveal.setState({ request: null }));

  it('记录请求，同一会话连点两次也会递增序号', () => {
    requestSidebarReveal('c1');
    expect(useSidebarReveal.getState().request).toEqual({ conversationId: 'c1', seq: 1 });
    requestSidebarReveal('c1');
    expect(useSidebarReveal.getState().request).toEqual({ conversationId: 'c1', seq: 2 });
    requestSidebarReveal('c2');
    expect(useSidebarReveal.getState().request).toEqual({ conversationId: 'c2', seq: 3 });
  });

  it('处理完清空请求；旧序号清不掉新请求', () => {
    requestSidebarReveal('c1');
    requestSidebarReveal('c2');
    clearSidebarReveal(1);
    expect(useSidebarReveal.getState().request).toEqual({ conversationId: 'c2', seq: 2 });
    clearSidebarReveal(2);
    expect(useSidebarReveal.getState().request).toBeNull();
  });
});

describe('hasSidebarRow', () => {
  it('只有根会话在侧栏有自己的行，子会话与找不到的会话没有', () => {
    expect(hasSidebarRow(undefined)).toBe(false);
    expect(hasSidebarRow({ id: 'child', parentId: 'parent' })).toBe(false);
    expect(hasSidebarRow({ id: 'root' })).toBe(true);
  });
});

describe('pendingRevealDecision', () => {
  it('折叠落地等待中同一请求继续等，新请求顶掉旧等待重新规划', () => {
    expect(pendingRevealDecision(2, 2)).toBe('keep-waiting');
    expect(pendingRevealDecision(2, 3)).toBe('restart');
    expect(pendingRevealDecision(null, 3)).toBe('restart');
  });
});
