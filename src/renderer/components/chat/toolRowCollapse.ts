import { useCallback } from 'react';
import { toolRowCollapseScope, useChatToolCollapse } from '@/stores/chatToolCollapse';

/**
 * 默认展开的行（带图工具行/带图卡片）记在 store 里的收起选择。组件重挂、时间线重建、
 * renderer 重载之后仍然生效；remember 只在默认展开的行上调用，普通工具行不必逐条记。
 */
export function useRowCollapseMemory(conversationId: string | undefined, rowKey: string) {
  const scope = toolRowCollapseScope(conversationId, rowKey);
  const collapsed = useChatToolCollapse((state) => state.collapsed[scope] === true);
  const setRowCollapsed = useChatToolCollapse((state) => state.setRowCollapsed);
  const remember = useCallback(
    (value: boolean) => setRowCollapsed(scope, value),
    [scope, setRowCollapsed]
  );
  return { collapsed, remember } as const;
}
