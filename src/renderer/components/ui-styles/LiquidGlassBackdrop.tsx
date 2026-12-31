/** 未启用壁纸时，液态玻璃使用随深浅模式切换的渐变底图。 */
export function LiquidGlassBackdrop() {
  return (
    <div
      aria-hidden="true"
      data-ui-slot="liquid-glass-backdrop"
      data-motion="static"
      className="pointer-events-none absolute inset-0 select-none"
    />
  );
}
