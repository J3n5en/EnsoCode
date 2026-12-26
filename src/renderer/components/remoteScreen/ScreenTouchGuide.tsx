import type { RemoteScreenPointerMode } from '@shared/computer/screenTouchGesture';
import {
  Ban,
  Hand,
  type LucideIcon,
  Mouse,
  MousePointer2,
  Move,
  MoveVertical,
  Pointer,
  SquareDashedText,
  Touchpad,
  ZoomIn,
} from 'lucide-react';
import type { CSSProperties } from 'react';
import { useI18n } from '@/i18n';
import { cn } from '@/lib/utils';

interface GestureRow {
  icon: LucideIcon;
  title: string;
  hint: string;
}

interface TouchMode {
  icon: LucideIcon;
  label: string;
  gestures: readonly GestureRow[];
}

const click = (hint: string): GestureRow => ({ icon: Pointer, title: 'Left click', hint });
const rightClick = (hint: string): GestureRow => ({ icon: Mouse, title: 'Right click', hint });
const scroll = (hint: string): GestureRow => ({
  icon: MoveVertical,
  title: 'Scroll the page',
  hint,
});
const drag = (hint: string): GestureRow => ({
  icon: SquareDashedText,
  title: 'Drag or select text',
  hint,
});
const DOUBLE_CLICK_HINT = 'Tap. Tap twice to double-click';
const SCROLL_HINT = 'Slide two fingers before enlarging, or drag the strip on the right';
const SCROLL_HINT_NO_STRIP = 'Slide two fingers before enlarging';
const LOCAL_PICTURE: readonly GestureRow[] = [
  { icon: ZoomIn, title: 'Enlarge the picture', hint: 'Spread two fingers. Pinch to shrink' },
  {
    icon: Move,
    title: 'Move the picture',
    hint: 'Once it no longer fits, two fingers only move the picture',
  },
];

export const TOUCH_MODES: Record<RemoteScreenPointerMode, TouchMode> = {
  touch: {
    icon: Hand,
    label: 'Touch scroll',
    gestures: [
      click(DOUBLE_CLICK_HINT),
      rightClick('Tap with two fingers, or hold until the hint appears and lift'),
      scroll('Slide one finger, black border included, or two before enlarging'),
      drag('Hold for half a second, then keep sliding once the hint appears'),
      ...LOCAL_PICTURE,
    ],
  },
  trackpad: {
    icon: Touchpad,
    label: 'Trackpad',
    gestures: [
      { icon: MousePointer2, title: 'Move the cursor', hint: 'Slide one finger' },
      click('Tap anywhere. It clicks at the cursor'),
      rightClick('Tap with two fingers or hold still. The menu opens at the cursor'),
      scroll(SCROLL_HINT),
      {
        icon: Ban,
        title: 'Drag things',
        hint: 'Not available here. Use touch scroll or drag instead',
      },
      ...LOCAL_PICTURE,
    ],
  },
  pointer: {
    icon: MousePointer2,
    label: 'Direct drag',
    gestures: [
      click(DOUBLE_CLICK_HINT),
      rightClick('Tap with two fingers, or hold until the menu opens'),
      scroll(SCROLL_HINT),
      drag('Slide one finger. The computer follows once you lift'),
      ...LOCAL_PICTURE,
    ],
  },
};
export const TOUCH_MODE_ORDER: readonly RemoteScreenPointerMode[] = [
  'touch',
  'trackpad',
  'pointer',
];

export interface ScreenTouchGuideProps {
  mode: RemoteScreenPointerMode;
  onModeChange: (mode: RemoteScreenPointerMode) => void;
  /** 右侧滚动条开着没有 */
  scrollStrip: boolean;
  /** 不给就不出开关：还没连上或电脑锁屏时，滚动条本来就不显示 */
  onScrollStripChange?: (on: boolean) => void;
  onClose: () => void;
  /** 工具栏收起时，要先展开才看得到那个按钮 */
  toolbarsHidden?: boolean;
  className?: string;
  style?: CSSProperties;
}

/** 选触控方式，下面是当前这种方式的手势说明 */
export function ScreenTouchGuide({
  mode,
  onModeChange,
  scrollStrip,
  onScrollStripChange,
  onClose,
  toolbarsHidden,
  className,
  style,
}: ScreenTouchGuideProps) {
  const { t } = useI18n();
  const { icon: ModeIcon, gestures } = TOUCH_MODES[mode];

  return (
    <div
      data-enso="screen-touch-guide"
      data-mode={mode}
      onPointerDown={(ev) => ev.stopPropagation()}
      style={style}
      className={cn(
        'max-h-[calc(100%-1rem)] w-[19rem] max-w-[calc(100%-1rem)] touch-pan-y overflow-y-auto overscroll-contain rounded-xl border border-white/15 bg-neutral-950/95 p-3 text-white shadow-2xl backdrop-blur select-none sm:w-[38rem]',
        className
      )}
    >
      <div className="sm:flex sm:items-center sm:gap-3">
        <p className="mb-2 shrink-0 text-xs font-semibold text-white/85 sm:mb-0">
          {t('Touch controls')}
        </p>
        <div className="grid flex-1 grid-cols-3 gap-1">
          {TOUCH_MODE_ORDER.map((id) => {
            const { icon: Icon, label } = TOUCH_MODES[id];
            return (
              <button
                key={id}
                type="button"
                data-enso={`screen-touch-mode-${id}`}
                aria-pressed={id === mode}
                onClick={() => onModeChange(id)}
                className={cn(
                  'flex h-9 touch-manipulation items-center justify-center gap-1 rounded-md text-xs font-medium transition-colors',
                  id === mode
                    ? 'bg-sky-500 text-white'
                    : 'bg-white/10 text-white/80 hover:bg-white/15'
                )}
              >
                <Icon className="h-3.5 w-3.5 shrink-0" />
                {t(label)}
              </button>
            );
          })}
        </div>
      </div>

      <ul className="mt-2.5 grid gap-2.5 border-t border-white/10 pt-2.5 sm:grid-cols-2 sm:gap-x-5">
        {gestures.map(({ icon: Icon, title, hint }) => (
          <li key={title} className="flex items-start gap-2.5">
            <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-white/10 text-white/80">
              <Icon className="h-3.5 w-3.5" />
            </span>
            <div className="min-w-0">
              <p className="text-xs font-medium text-white/90">{t(title)}</p>
              <p className="text-[11px] leading-snug text-white/65">
                {t(hint === SCROLL_HINT && !scrollStrip ? SCROLL_HINT_NO_STRIP : hint)}
              </p>
            </div>
          </li>
        ))}
      </ul>

      {onScrollStripChange && (
        <button
          type="button"
          role="switch"
          aria-checked={scrollStrip}
          data-enso="screen-scroll-strip-toggle"
          onClick={() => onScrollStripChange(!scrollStrip)}
          className="mt-2.5 flex w-full touch-manipulation items-center justify-between gap-3 border-t border-white/10 pt-2.5 text-left"
        >
          <span className="min-w-0">
            <span className="block text-xs font-medium text-white/90">
              {t('Scroll strip on the right')}
            </span>
            <span className="block text-[11px] leading-snug text-white/65">
              {t(
                mode === 'touch'
                  ? 'When off, one finger still scrolls'
                  : 'When off, shrink an enlarged picture back before scrolling'
              )}
            </span>
          </span>
          <span
            aria-hidden="true"
            className={cn(
              'relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors',
              scrollStrip ? 'bg-sky-500' : 'bg-white/20'
            )}
          >
            <span
              className={cn(
                'inline-block h-3.5 w-3.5 rounded-full bg-white shadow transition-transform',
                scrollStrip ? 'translate-x-4.5' : 'translate-x-1'
              )}
            />
          </span>
        </button>
      )}

      <div className="mt-2.5 flex items-center justify-between gap-2 border-t border-white/10 pt-2.5">
        <p className="text-[11px] text-white/60">
          {toolbarsHidden
            ? t('To see this again, show the toolbars and tap')
            : t('To see this again, tap')}
          <ModeIcon className="mx-1 inline h-3.5 w-3.5" />
          {!toolbarsHidden && t('in the toolbar')}
        </p>
        <button
          type="button"
          data-enso="screen-touch-guide-done"
          onClick={onClose}
          className="h-8 shrink-0 touch-manipulation rounded-md bg-sky-500 px-3 text-xs font-medium text-white hover:bg-sky-600"
        >
          {t('Got it')}
        </button>
      </div>
    </div>
  );
}
