import { type MouseEvent, type PointerEvent, useRef } from 'react';

const PANELS =
  '[data-enso="screen-quality-picker"],[data-enso="screen-scale-menu"],[data-enso="screen-source-picker"],[data-enso="screen-network-details"],[data-enso="screen-touch-guide"]';
const PANEL_TOGGLES =
  '[data-enso="screen-quality-toggle"],[data-enso="screen-scale-toggle"],[data-enso="screen-source-orb"],[data-enso="screen-link-badge"],[data-enso="screen-touch-toggle"]';
const KEYBOARDS =
  '[data-enso="screen-keyboard-tabs"],[data-enso="screen-keyboard-bar"],[data-enso="screen-computer-keyboard"]';

/**
 * 点弹出面板以外的地方就关掉它。关面板的整个手势（到最后一根手指抬起）都在捕获阶段拦下，
 * 画面、滚动条和快捷键收不到，也就不会传到电脑。返回的事件挂在控屏最外层。
 */
export function usePanelDismiss(open: boolean, dismiss: () => void) {
  const swallowed = useRef(new Set<number>());
  const swallowClick = useRef(false);

  const onPointerMoveCapture = (ev: PointerEvent) => {
    if (swallowed.current.has(ev.pointerId)) ev.stopPropagation();
  };
  const onPointerEndCapture = (ev: PointerEvent) => {
    if (swallowed.current.delete(ev.pointerId)) ev.stopPropagation();
  };

  return {
    onPointerDownCapture(ev: PointerEvent) {
      // 主指针按下就是新手势：上一次的抬起可能落在窗口外，没有收到
      if (ev.isPrimary) swallowed.current.clear();
      if (swallowed.current.size > 0) {
        swallowed.current.add(ev.pointerId);
        ev.stopPropagation();
        return;
      }
      swallowClick.current = false;
      if (!open || !(ev.target instanceof Element)) return;
      const inside = (selector: string) => (ev.target as Element).closest(selector) !== null;
      // 面板自己的按钮在 click 里负责关闭或切换，这里先关会变成关了又开
      if (inside(PANELS) || inside(PANEL_TOGGLES) || inside(KEYBOARDS)) return;
      dismiss();
      // 工具栏其它按钮只管手机这边的界面，照常生效
      if (inside('[data-enso="screen-top-bar"] button')) return;
      swallowed.current.add(ev.pointerId);
      swallowClick.current = true;
      ev.stopPropagation();
    },
    onPointerMoveCapture,
    onPointerUpCapture: onPointerEndCapture,
    onPointerCancelCapture: onPointerEndCapture,
    onClickCapture(ev: MouseEvent) {
      // detail 为 0 是键盘触发的，不属于这次触摸
      if (!swallowClick.current || ev.detail === 0) return;
      swallowClick.current = false;
      ev.preventDefault();
      ev.stopPropagation();
    },
  };
}
