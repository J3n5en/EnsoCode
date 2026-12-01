import { CHAT_TYPOGRAPHY_SPEC } from '@shared/chatTypography';
import { SliderReadout } from './SliderReadout';

/**
 * 读数框用规格里最宽的一档占位撑住宽度：读数位数会随拖动变化（`14px` ↔ `14.5px`），
 * 读数一变宽，右对齐控件组里的滑块就被推着横移，而滑块按指针相对位移算值，于是来回撤步抖动。
 */
export function ChatTypographyReadout({
  value,
  unit,
  bodySize,
  max,
}: {
  value: number;
  unit: 'px' | '%';
  bodySize: number;
  max: number;
}) {
  const text =
    unit === '%' ? `${value}% · ${((bodySize * value) / 100).toFixed(1)}px` : `${value}px`;
  const widest =
    unit === '%'
      ? `${max}% · ${((CHAT_TYPOGRAPHY_SPEC.body.max * max) / 100).toFixed(1)}px`
      : `${max.toFixed(1)}px`;
  return <SliderReadout text={text} widest={widest} />;
}
