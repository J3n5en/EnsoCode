import { Check, type LucideIcon } from 'lucide-react';
import { cn } from '@/lib/utils';

export interface ScreenMenuRowProps {
  name: string;
  icon: LucideIcon;
  iconClassName?: string;
  label: string;
  /** 当前值，写在右边 */
  value?: string;
  /** 给了就是可选中的项，选中时打勾 */
  checked?: boolean;
  danger?: boolean;
  disabled?: boolean;
  onSelect: () => void;
}

/** 控屏小菜单里的一行；根字号是 14px，触摸高度要用 px 写才够 */
export function ScreenMenuRow({
  name,
  icon: Icon,
  iconClassName,
  label,
  value,
  checked,
  danger,
  disabled,
  onSelect,
}: ScreenMenuRowProps) {
  return (
    <button
      type="button"
      data-enso={name}
      aria-pressed={checked}
      disabled={disabled}
      // 不抢焦点，软键盘开着时不会被收掉
      onMouseDown={(ev) => ev.preventDefault()}
      onClick={onSelect}
      className={cn(
        'flex h-[44px] w-full touch-manipulation items-center gap-2.5 rounded-lg px-2.5 text-left text-sm transition-colors hover:bg-white/10 active:bg-white/15 disabled:opacity-40',
        danger ? 'text-red-300' : 'text-white/90'
      )}
    >
      <Icon className={cn('h-4 w-4 shrink-0', iconClassName)} />
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {value && <span className="shrink-0 font-mono text-[11px] text-white/60">{value}</span>}
      {checked && <Check className="h-4 w-4 shrink-0 text-sky-400" />}
    </button>
  );
}
