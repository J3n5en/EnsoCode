import { X } from 'lucide-react';
import type { CSSProperties } from 'react';
import { useI18n } from '@/i18n';

/**
 * 固定在画面区顶部居中：最上面这 48 像素滚动条和圆钮都不进来，离点击的地方也最远。
 * 只有两个按钮接触摸，其余照样落到画面上。
 */
export function ScreenStutterHint({
  style,
  onTurnOff,
  onDismiss,
}: {
  style?: CSSProperties;
  onTurnOff: () => void;
  onDismiss: () => void;
}) {
  const { t } = useI18n();
  return (
    <div
      data-enso="screen-stutter-hint"
      role="status"
      style={style}
      className="no-drag pointer-events-none absolute inset-x-14 top-1 z-20 flex justify-center"
    >
      <div className="flex min-w-0 items-center rounded-full border border-white/20 bg-neutral-950/90 pl-3 text-xs text-white/90 shadow-lg">
        <span className="line-clamp-2 min-w-0 leading-tight">
          {t('Unsteady network, choppy video')}
        </span>
        <button
          type="button"
          data-enso="screen-stutter-turn-off"
          // 键盘开着时，点这里不能把输入焦点抢走
          onMouseDown={(ev) => ev.preventDefault()}
          onPointerDown={(ev) => ev.stopPropagation()}
          onClick={onTurnOff}
          className="pointer-events-auto h-[40px] shrink-0 touch-manipulation whitespace-nowrap px-2 font-medium text-sky-300 active:text-sky-200"
        >
          {t('Turn off low latency')}
        </button>
        <button
          type="button"
          data-enso="screen-stutter-dismiss"
          aria-label={t('Close')}
          onMouseDown={(ev) => ev.preventDefault()}
          onPointerDown={(ev) => ev.stopPropagation()}
          onClick={onDismiss}
          className="pointer-events-auto flex h-[40px] w-[40px] shrink-0 touch-manipulation items-center justify-center text-white/60 active:text-white"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>
    </div>
  );
}
