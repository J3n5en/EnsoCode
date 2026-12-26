import type { TimelineItem } from '@/stores/sessions/timeline';

/** 一条可按「全部收起 / 全部展开」切换的 image_view 折叠开关 */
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

/** 还有没有收起 / 展开着的成功 image_view 结果图（分组外层收起时组内卡片一律算收起） */
export function imageViewBulkState(
  targets: readonly ImageViewCollapseTarget[],
  overrides: Readonly<Record<string, boolean>> | undefined
): { canExpand: boolean; canCollapse: boolean } {
  const collapsedIds = new Set(
    targets
      .filter((target) => overrides?.[target.id] ?? target.defaultCollapsed)
      .map((target) => target.id)
  );
  const hidden = targets
    .filter((target) => !target.container)
    .map(
      (leaf) =>
        collapsedIds.has(leaf.id) ||
        (leaf.parentId !== undefined && collapsedIds.has(leaf.parentId))
    );
  return { canExpand: hidden.includes(true), canCollapse: hidden.includes(false) };
}
