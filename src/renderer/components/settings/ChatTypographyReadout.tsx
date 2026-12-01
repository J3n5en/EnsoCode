import { CHAT_TYPOGRAPHY_SPEC } from '@shared/chatTypography';

function formatReadout(unit: 'px' | '%', valueText: string, pixels: number): string {
  return unit === '%' ? `${valueText}% · ${pixels.toFixed(1)}px` : `${valueText}px`;
}

/**
 * 读数框用规格里最宽的一档占位撑住宽度：读数位数会随拖动变化（`14px` ↔ `14.5px`），
 * 读数一变宽，右对齐控件组里的滑块就被推着横移，而滑块按指针相对位移算值，于是来回撤步抖动。
 * 最宽一档取上限的整数位、步长的小数位，和正文上限换算出的像素值。
 */
export function ChatTypographyReadout({
  value,
  unit,
  bodySize,
  max,
  step,
}: {
  value: number;
  unit: 'px' | '%';
  bodySize: number;
  max: number;
  step: number;
}) {
  const text = formatReadout(unit, String(value), (bodySize * value) / 100);
  const stepDecimals = String(step).split('.')[1]?.length ?? 0;
  const widest = formatReadout(
    unit,
    max.toFixed(stepDecimals),
    (CHAT_TYPOGRAPHY_SPEC.body.max * max) / 100
  );
  return (
    <span
      data-slot="slider-readout"
      className="grid shrink-0 text-right text-[12px] text-muted-foreground tabular-nums"
    >
      <span aria-hidden className="invisible col-start-1 row-start-1">
        {widest}
      </span>
      <span className="col-start-1 row-start-1">{text}</span>
    </span>
  );
}
