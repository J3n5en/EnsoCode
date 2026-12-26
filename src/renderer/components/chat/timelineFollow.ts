import { createContext, useCallback, useContext } from 'react';
import { flushSync } from 'react-dom';
import { captureThinkingCollapseAnchor, settleThinkingCollapseAnchor } from './thinkingCollapse';

/** 时间线暂停贴底，等行内展开/收起的高度落定后再按实际位置决定要不要继续跟随 */
export const HoldTimelinePositionContext = createContext<() => void>(() => {});

/**
 * 展开/收起一段内容时让被点的按钮留在原位。
 * 贴底跟随会在长高后把它拉走；收起时 Virtuoso 又会多补一段滚动，按点击前的位置校正回来。
 */
export function useAnchoredToggle(): (
  head: HTMLElement,
  update: () => void,
  relocate?: () => HTMLElement | null
) => void {
  const holdPosition = useContext(HoldTimelinePositionContext);
  return useCallback(
    (head, update, relocate) => {
      const anchor = captureThinkingCollapseAnchor(head, head);
      holdPosition();
      flushSync(update);
      if (anchor) settleThinkingCollapseAnchor({ ...anchor, pinned: false }, head, relocate);
    },
    [holdPosition]
  );
}
