import {
  AlertTriangle,
  ChevronDown,
  ChevronsUp,
  Ellipsis,
  Keyboard,
  type LucideIcon,
  RectangleHorizontal,
  RotateCw,
  Smartphone,
  X,
} from 'lucide-react';
import { useI18n } from '@/i18n';
import { cn } from '@/lib/utils';
import type { NativeScreenOrientation } from './screenNativeHost';

/** direct、relay 是画面走的线路；unknown 是连着但还没查到；trouble 是断开或画面卡住 */
export type ScreenLinkState = 'direct' | 'relay' | 'unknown' | 'trouble';

export function ScreenLinkMark({ link }: { link: ScreenLinkState }) {
  // 异常时连形状也换掉，不只靠颜色
  if (link === 'trouble') {
    return <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-400" aria-hidden="true" />;
  }
  return (
    <span
      aria-hidden="true"
      className={cn(
        'h-2 w-2 shrink-0 rounded-full',
        { direct: 'bg-emerald-400', relay: 'bg-sky-400', unknown: 'bg-white/50' }[link]
      )}
    />
  );
}

interface BarButtonProps {
  name: string;
  icon: LucideIcon;
  label: string;
  /** 给了就是开关面板的按钮 */
  expanded?: boolean;
  active?: boolean;
  danger?: boolean;
  dataOrientation?: NativeScreenOrientation;
  onClick: () => void;
}

function BarButton({
  name,
  icon: Icon,
  label,
  expanded,
  active,
  danger,
  dataOrientation,
  onClick,
}: BarButtonProps) {
  return (
    <button
      type="button"
      data-enso={name}
      data-orientation={dataOrientation}
      onClick={onClick}
      aria-expanded={expanded}
      aria-pressed={active}
      aria-label={label}
      title={label}
      className={cn(
        // 窄窗口给 Windows 系统按钮让位后可能放不下，宁可都窄一点，不能把退出按钮挤到系统按钮下面
        'flex h-[40px] w-[40px] min-w-0 touch-manipulation items-center justify-center rounded-lg transition-colors',
        danger
          ? 'bg-red-500/85 text-white hover:bg-red-500'
          : (active ?? expanded)
            ? 'bg-sky-500 text-white'
            : 'bg-white/10 text-white/85 hover:bg-white/15'
      )}
    >
      <Icon className="h-[18px] w-[18px]" />
    </button>
  );
}

const ORIENTATION_META: Readonly<
  Record<
    NativeScreenOrientation,
    {
      icon: LucideIcon;
      labelKey: 'Orientation: Auto' | 'Orientation: Landscape' | 'Orientation: Portrait';
    }
  >
> = {
  auto: { icon: RotateCw, labelKey: 'Orientation: Auto' },
  landscape: { icon: RectangleHorizontal, labelKey: 'Orientation: Landscape' },
  portrait: { icon: Smartphone, labelKey: 'Orientation: Portrait' },
};

export interface ScreenCompactToolbarProps {
  sourceLabel: string;
  link: ScreenLinkState;
  linkLabel: string;
  modeIcon: LucideIcon;
  open: 'source' | 'touch' | 'more' | null;
  keyboardOpen: boolean;
  orientation?: NativeScreenOrientation;
  onOrientation?: () => void;
  onSource: () => void;
  onTouch: () => void;
  onKeyboard: () => void;
  onMore: () => void;
  onHide: () => void;
  onDisconnect: () => void;
}

/** 手机上的顶部工具栏，只有一排；按钮用 px 定大小，根字号是 14px，rem 类算出来不够 40 */
export function ScreenCompactToolbar({
  sourceLabel,
  link,
  linkLabel,
  modeIcon,
  open,
  keyboardOpen,
  orientation,
  onOrientation,
  onSource,
  onTouch,
  onKeyboard,
  onMore,
  onHide,
  onDisconnect,
}: ScreenCompactToolbarProps) {
  const { t } = useI18n();
  const orientationMeta = orientation ? ORIENTATION_META[orientation] : null;
  return (
    <div
      data-enso="screen-toolbar"
      // 不抢焦点，键盘开着时不会被收掉
      onMouseDown={(ev) => ev.preventDefault()}
      className="flex items-center gap-1 border-b border-white/10 bg-neutral-950/95 px-1.5 py-1"
    >
      <div className="flex min-w-[32px] flex-1">
        <button
          type="button"
          data-enso="screen-source-orb"
          data-link={link}
          onClick={onSource}
          aria-expanded={open === 'source'}
          aria-label={`${sourceLabel} · ${linkLabel}`}
          title={`${sourceLabel} · ${linkLabel}`}
          className={cn(
            'flex h-[40px] min-w-0 touch-manipulation items-center gap-1.5 overflow-hidden rounded-lg px-2 text-sm font-medium text-white transition-colors',
            open === 'source' ? 'bg-white/15' : 'hover:bg-white/10'
          )}
        >
          <ScreenLinkMark link={link} />
          <span className="min-w-0 truncate">{sourceLabel}</span>
          <ChevronDown className="h-3.5 w-3.5 shrink-0 text-white/60" />
        </button>
      </div>
      <BarButton
        name="screen-touch-toggle"
        icon={modeIcon}
        label={t('Touch controls')}
        expanded={open === 'touch'}
        onClick={onTouch}
      />
      <BarButton
        name="screen-keyboard-toggle"
        icon={Keyboard}
        label={t('Toggle virtual keyboard')}
        active={keyboardOpen}
        onClick={onKeyboard}
      />
      {orientationMeta && orientation && onOrientation && (
        <BarButton
          name="screen-orientation-toggle"
          icon={orientationMeta.icon}
          label={t(orientationMeta.labelKey)}
          active={orientation !== 'auto'}
          dataOrientation={orientation}
          onClick={onOrientation}
        />
      )}
      <BarButton
        name="screen-more-toggle"
        icon={Ellipsis}
        label={t('More controls')}
        expanded={open === 'more'}
        onClick={onMore}
      />
      <BarButton
        name="screen-toolbars-hide"
        icon={ChevronsUp}
        label={t('Hide toolbars')}
        onClick={onHide}
      />
      <BarButton
        name="screen-disconnect"
        icon={X}
        label={t('Disconnect remote screen')}
        danger
        onClick={onDisconnect}
      />
    </div>
  );
}
