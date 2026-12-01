/**
 * 滑块读数框：读数位数会随拖动变化（`100%` ↔ `99%`），而读数和滑块同属一个右对齐控件组，
 * 读数一变宽就把滑块的左边缘推着横移。base-ui 的滑块每次 pointermove 都用当前 control 矩形
 * 把指针位置换算成值，于是读数变宽 → 值退回上一档 → 读数变窄 → 值又跳回来，一次拖动里反复撤步。
 * 这里叠一个 `aria-hidden` 的隐形占位，取该滑块可能出现的**最宽读数**，与可见读数共用同一网格单元。
 */
export function SliderReadout({ text, widest }: { text: string; widest: string }) {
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

/** 区间里读数最长的一档（数字位数或负号最多）；读数宽度只取决于位数，与当前值无关 */
export function widestSliderReadout(min: number, max: number, unit: string): string {
  return `${min}${unit}`.length >= `${max}${unit}`.length ? `${min}${unit}` : `${max}${unit}`;
}
