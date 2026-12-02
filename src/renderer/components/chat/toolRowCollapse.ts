import { useCallback } from 'react';
import { useTurnCollapseStore } from '@/stores/turnCollapse';

/**
 * 默认展开的行（带图工具行/带图卡片）记在 store 里的收起选择。组件重挂、时间线重建、
 * renderer 重载之后仍然生效；remember 只在默认展开的行上调用，普通工具行不必逐条记。
 * rowId 用工具调用 id（行 key 会随翻页重新编号）；不知道所属会话时只在本次挂载里有效。
 */
export function useRowCollapseMemory(conversationId: string | undefined, rowId: string) {
  const collapsed = useTurnCollapseStore(
    (state) =>
      conversationId !== undefined && state.toolRowsByConversation[conversationId]?.[rowId] === true
  );
  const setToolRowCollapsed = useTurnCollapseStore((state) => state.setToolRowCollapsed);
  const remember = useCallback(
    (value: boolean) => {
      if (conversationId !== undefined) setToolRowCollapsed(conversationId, rowId, value);
    },
    [conversationId, rowId, setToolRowCollapsed]
  );
  return { collapsed, remember } as const;
}
