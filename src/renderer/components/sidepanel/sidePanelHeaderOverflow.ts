/**
 * 右侧面板顶栏按钮的溢出规则。
 *
 * 容器宽度不足时按优先级依次隐藏，绝不挤压/换行：
 * 1. custom：用户自定义按钮，按 DOM 顺序从右往左（添加顺序从后往前）；
 * 2. secondary：次级工具按钮；
 * 3. core：核心按钮（+、全屏、面板折叠/展开），同层内由 hideRank 决定先后，
 *    未指定时同样从右往左。核心按钮始终最后隐藏。
 */
export type HeaderActionTier = 'core' | 'secondary' | 'custom';

export interface HeaderActionLayout {
  id: string;
  tier: HeaderActionTier;
  /** 同一 tier 内越小越先隐藏；缺省按 DOM 顺序从右往左 */
  hideRank?: number;
  /** 按钮实际渲染宽度（由 DOM 量得，不靠写死阈值） */
  width: number;
}

export interface ResolveHeaderActionsInput {
  availableWidth: number;
  /** DOM 顺序（从左到右） */
  actions: readonly HeaderActionLayout[];
  /** 相邻按钮之间的 gap */
  gap?: number;
}

const TIER_HIDE_ORDER: Record<HeaderActionTier, number> = {
  custom: 0,
  secondary: 1,
  core: 2,
};

function totalWidth(actions: readonly HeaderActionLayout[], gap: number): number {
  if (actions.length === 0) return 0;
  return actions.reduce((sum, action) => sum + action.width, 0) + gap * (actions.length - 1);
}

/** 按隐藏先后排好的动作列表（先隐藏的在前） */
export function headerActionHideSequence(
  actions: readonly HeaderActionLayout[]
): HeaderActionLayout[] {
  return actions
    .map((action, index) => ({ action, index }))
    .sort((a, b) => {
      const tier = TIER_HIDE_ORDER[a.action.tier] - TIER_HIDE_ORDER[b.action.tier];
      if (tier !== 0) return tier;
      const rankA = a.action.hideRank ?? Number.POSITIVE_INFINITY;
      const rankB = b.action.hideRank ?? Number.POSITIVE_INFINITY;
      if (rankA !== rankB) return rankA - rankB;
      return b.index - a.index;
    })
    .map(({ action }) => action);
}

/** 返回在 availableWidth 内仍可见的动作 id（保持 DOM 顺序） */
export function resolveVisibleHeaderActions(input: ResolveHeaderActionsInput): string[] {
  const gap = input.gap ?? 0;
  const visible = [...input.actions];
  let width = totalWidth(visible, gap);
  for (const candidate of headerActionHideSequence(input.actions)) {
    if (width <= input.availableWidth) break;
    const index = visible.findIndex((action) => action.id === candidate.id);
    if (index === -1) continue;
    visible.splice(index, 1);
    width = totalWidth(visible, gap);
  }
  return visible.map((action) => action.id);
}
