/**
 * 滑块读数框：读数位数会随拖动变化（`100%` ↔ `99%`、`14px` ↔ `14.5px`），而读数和滑块同属一个
 * 右对齐控件组，读数一变宽就把滑块的左边缘推着横移。base-ui 的滑块每次 pointermove 都用当前 control
 * 矩形把指针位置换算成值，几何一动取值就跟着跳：位数随值增长的读数（`100%`）表现为跨位数时窜一档，
 * 位数随值减少的读数（`14.5px` → `14px`）会来回撤步。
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

/**
 * 区间里读数最宽的一档：字符最多的一端；等长时取上界，因为此时只有下界可能带负号，而负号比等宽数字窄
 * （`-10%` 与 `100%` 等长，`100%` 更宽）
 */
export function widestSliderReadout(min: number, max: number, unit: string, step = 1): string {
  const decimals = `${step}`.split('.')[1]?.length ?? 0;
  const ends = [min, max].map((value) => `${value.toFixed(decimals)}${unit}`);
  return ends[0].length > ends[1].length ? ends[0] : ends[1];
}
