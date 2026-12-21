import { useCallback } from 'react';
import { useTurnCollapseStore } from '@/stores/turnCollapse';

/**
 * 带图工具行/卡片的收起选择记在 store 里，覆盖按行给的默认态（expandLiveEdits 类偏好或
 * autoExpandImageViews）。组件重挂、时间线重建、renderer 重载之后仍然生效。
 * rowId 用工具调用 id（行 key 会随翻页重新编号）；不知道所属会话时只在本次挂载里有效。
 */
export function useRowCollapseMemory(
  conversationId: string | undefined,
  rowId: string,
  defaultCollapsed = false
) {
  const override = useTurnCollapseStore((state) =>
    conversationId !== undefined ? state.toolRowsByConversation[conversationId]?.[rowId] : undefined
  );
  const setToolRowCollapsed = useTurnCollapseStore((state) => state.setToolRowCollapsed);
  const remember = useCallback(
    (value: boolean) => {
      if (conversationId !== undefined) {
        setToolRowCollapsed(conversationId, rowId, value === defaultCollapsed ? null : value);
      }
    },
    [conversationId, rowId, defaultCollapsed, setToolRowCollapsed]
  );
  const collapsed = override ?? defaultCollapsed;
  return { collapsed, remember } as const;
}
