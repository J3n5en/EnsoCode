import { cn } from '@/lib/utils';

/** 整行按钮保留 switch 语义与点击区域，轨道和滑块沿用通用 Switch 的材质。 */
export function ScreenSwitchTrack({ checked }: { checked: boolean }) {
  const state = checked ? { 'data-checked': '' } : { 'data-unchecked': '' };
  return (
    <span
      aria-hidden="true"
      data-slot="screen-switch"
      {...state}
      className={cn(
        'relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors',
        checked ? 'bg-sky-500' : 'bg-white/20'
      )}
    >
      <span
        data-slot="screen-switch-thumb"
        {...state}
        className={cn(
          'inline-block h-3.5 w-3.5 rounded-full bg-white shadow transition-transform',
          checked ? 'translate-x-4.5' : 'translate-x-1'
        )}
      />
    </span>
  );
}
