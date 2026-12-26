import type { TimelineItem } from '@/stores/sessions/timeline';

/** 一条可按「收起 / 展开全部图片」切换的 image_view 折叠开关 */
export interface ImageViewCollapseTarget {
  /** 收起记忆里的行 id（ToolRow / ToolCallCards / NestedCard 用的键） */
  id: string;
  /** 该开关的默认收起态：关闭自动展开时为 true */
  defaultCollapsed: boolean;
  /** 分组卡片的外层行：收起时组内卡片整体不可见，不代表一张图 */
  container?: true;
  /** 分组内卡片所属的外层行 id：外层收起时卡片不可见，视为已收起 */
  parentId?: string;
}

/**
 * 时间线里所有成功 image_view 结果的折叠开关（与渲染用的行键一致）。
 * 秘书会话连续同名卡片会并成一组（cardPeers）：外层行一个开关，组内每张图各一个。
 */
export function imageViewCollapseTargets(
  items: readonly TimelineItem[],
  collapsedByDefault: boolean
): ImageViewCollapseTarget[] {
  const targets: ImageViewCollapseTarget[] = [];
  const visit = (rows: readonly TimelineItem[]) => {
    for (const item of rows) {
      if (item.kind === 'tool-group') {
        visit(item.children);
        continue;
      }
      if (item.kind !== 'tool' || item.name !== 'image_view') continue;
      const rowId = item.toolCallId ?? item.key;
      const peers = item.cardPeers ?? [];
      if (peers.length > 0) {
        const states = [item.state, ...peers.map((peer) => peer.state)];
        if (!states.includes('ok')) continue;
        targets.push({
          id: rowId,
          defaultCollapsed: item.state === 'ok' && collapsedByDefault,
          container: true,
        });
        states.forEach((state, index) => {
          if (state === 'ok')
            targets.push({
              id: `${rowId}#${index}`,
              defaultCollapsed: collapsedByDefault,
              parentId: rowId,
            });
        });
        continue;
      }
      if (item.state === 'ok') targets.push({ id: rowId, defaultCollapsed: collapsedByDefault });
    }
  };
  visit(items);
  return targets;
}

type CollapseOverrides = Readonly<Record<string, boolean>> | undefined;

/** 每张成功 image_view 结果图是否收起（分组外层收起时组内卡片一律算收起） */
function collapsedByImage(
  targets: readonly ImageViewCollapseTarget[],
  overrides: CollapseOverrides
): Map<string, boolean> {
  const collapsedIds = new Set(
    targets
      .filter((target) => overrides?.[target.id] ?? target.defaultCollapsed)
      .map((target) => target.id)
  );
  return new Map(
    targets
      .filter((target) => !target.container)
      .map((leaf) => [
        leaf.id,
        collapsedIds.has(leaf.id) ||
          (leaf.parentId !== undefined && collapsedIds.has(leaf.parentId)),
      ])
  );
}

/** 还有没有收起 / 展开着的成功 image_view 结果图 */
export function imageViewBulkState(
  targets: readonly ImageViewCollapseTarget[],
  overrides: CollapseOverrides
): { canExpand: boolean; canCollapse: boolean } {
  const collapsed = [...collapsedByImage(targets, overrides).values()];
  return { canExpand: collapsed.includes(true), canCollapse: collapsed.includes(false) };
}

/**
 * 每组连续图片的最后一行 → 那一行最后一张图是否收起；行内的批量按钮放在这些行下面。
 * 思考和失败的 image_view 不拆组，其它行都算断开；整条时间线不足两张图时为空。
 * 只看顶层行：折叠的过程组里的图不可见，展开后会平铺到顶层。
 */
export function imageViewGroupEnds(
  items: readonly TimelineItem[],
  collapsedByDefault: boolean,
  overrides: CollapseOverrides
): Map<string, boolean> {
  const imagesIn = (rows: readonly TimelineItem[]) =>
    collapsedByImage(imageViewCollapseTargets(rows, collapsedByDefault), overrides);
  const ends = new Map<string, boolean>();
  if (imagesIn(items).size < 2) return ends;
  let open: string | null = null;
  for (const item of items) {
    if (item.kind === 'thinking') continue;
    if (item.kind !== 'tool' || item.name !== 'image_view') {
      open = null;
      continue;
    }
    const last = [...imagesIn([item]).values()].at(-1);
    if (last === undefined) continue;
    if (open !== null) ends.delete(open);
    ends.set(item.key, last);
    open = item.key;
  }
  return ends;
}
