import type { TimelineItem } from '@/stores/sessions/timeline';

/** 时间线里所有成功 image_view 工具结果的行 id（与工具行/卡片收起记忆用的键一致） */
export function imageViewRowIds(items: readonly TimelineItem[]): string[] {
  const ids = new Set<string>();
  const visit = (rows: readonly TimelineItem[]) => {
    for (const item of rows) {
      if (item.kind === 'tool') {
        if (item.name === 'image_view' && item.state === 'ok') {
          ids.add(item.toolCallId ?? item.key);
        }
      } else if (item.kind === 'tool-group') {
        visit(item.children);
      }
    }
  };
  visit(items);
  return [...ids];
}
