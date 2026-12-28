import type { RemoteScreenScaleMode } from '@shared/computer/remoteScreen';
import { MAX_STAGE_ZOOM, MIN_STAGE_ZOOM } from '@shared/computer/remoteScreenTransform';
import { Focus, Monitor, RotateCcw } from 'lucide-react';
import type { CSSProperties } from 'react';
import { useI18n } from '@/i18n';
import { cn } from '@/lib/utils';

export interface ScreenScaleMenuProps {
  scaleMode: RemoteScreenScaleMode;
  zoom: number;
  autoViewport: boolean;
  isPortrait: boolean;
  isWindowSource: boolean;
  hasFocusWindow: boolean;
  virtualDisplaySupported?: boolean;
  virtualDisplaySetup?: 'install-driver';
  virtualDisplayActive?: boolean;
  virtualDisplayBusy?: boolean;
  onScaleModeChange: (mode: RemoteScreenScaleMode) => void;
  onResetZoom: () => void;
  onToggleAutoViewport: (enabled: boolean) => void;
  onTogglePortraitFocus: () => void;
  onToggleVirtualDisplay?: () => void;
  className?: string;
  style?: CSSProperties;
}

function formatZoom(zoom: number): string {
  const clamped = Number.isFinite(zoom)
    ? Math.min(MAX_STAGE_ZOOM, Math.max(MIN_STAGE_ZOOM, zoom))
    : 1;
  return `${clamped.toFixed(1)}×`;
}

export function ScreenScaleMenu({
  scaleMode,
  zoom,
  autoViewport,
  isPortrait,
  isWindowSource,
  hasFocusWindow,
  virtualDisplaySupported,
  virtualDisplaySetup,
  virtualDisplayActive,
  virtualDisplayBusy,
  onScaleModeChange,
  onResetZoom,
  onToggleAutoViewport,
  onTogglePortraitFocus,
  onToggleVirtualDisplay,
  className,
  style,
}: ScreenScaleMenuProps) {
  const { t } = useI18n();

  const scaleOptions: ReadonlyArray<{ id: RemoteScreenScaleMode; label: string }> = [
    { id: 'fit', label: t('Fit') },
    { id: 'fill', label: t('Fill') },
    { id: 'original', label: '1:1' },
  ];

  const canResetZoom = Number.isFinite(zoom) && (zoom > 1.01 || zoom < 0.99);
  const portraitAction = isWindowSource
    ? { kind: 'full-display' as const, label: t('Back to full display') }
    : isPortrait && hasFocusWindow
      ? { kind: 'focus-window' as const, label: t('Focus active window') }
      : null;

  return (
    <div
      data-enso="screen-scale-menu"
      onPointerDown={(ev) => ev.stopPropagation()}
      onWheel={(ev) => ev.stopPropagation()}
      style={style}
      className={cn(
        'w-64 rounded-xl border border-white/15 bg-neutral-950/95 p-3 text-white shadow-2xl backdrop-blur select-none',
        className
      )}
    >
      {/* Scale mode segmented control */}
      <div>
        <p className="mb-1.5 text-[11px] font-semibold text-white/80">{t('Display scale')}</p>
        <div className="grid grid-cols-3 gap-1">
          {scaleOptions.map((option) => {
            const active = scaleMode === option.id;
            return (
              <button
                key={option.id}
                type="button"
                data-enso={`screen-scale-mode-${option.id}`}
                aria-pressed={active}
                onClick={() => onScaleModeChange(option.id)}
                className={cn(
                  'h-8 touch-manipulation rounded-md px-2 text-xs font-medium transition-colors',
                  active ? 'bg-sky-500 text-white' : 'bg-white/10 text-white/80 hover:bg-white/15'
                )}
              >
                {option.label}
              </button>
            );
          })}
        </div>
      </div>

      {/* Zoom readout + one-tap reset */}
      <div className="mt-3 flex items-center justify-between gap-2 border-t border-white/10 pt-2.5">
        <div className="flex items-center gap-2">
          <span className="text-[11px] font-medium text-white/70">{t('Zoom')}</span>
          <span
            data-enso="screen-zoom-readout"
            className="rounded bg-white/10 px-1.5 py-0.5 font-mono text-xs font-medium text-white"
          >
            {formatZoom(zoom)}
          </span>
        </div>
        <button
          type="button"
          data-enso="screen-zoom-reset"
          disabled={!canResetZoom}
          onClick={onResetZoom}
          className="flex h-7 touch-manipulation items-center gap-1 rounded-md bg-white/10 px-2 text-[11px] font-medium text-white/90 transition-colors hover:bg-white/15 disabled:cursor-not-allowed disabled:opacity-40"
        >
          <RotateCcw className="h-3 w-3" />
          <span>{t('Reset')}</span>
        </button>
      </div>

      {/* Adaptive viewport resolution toggle */}
      <div className="mt-2.5 border-t border-white/10 pt-2.5">
        <button
          type="button"
          role="switch"
          aria-checked={autoViewport}
          data-enso="screen-auto-viewport-toggle"
          onClick={() => onToggleAutoViewport(!autoViewport)}
          className="flex w-full touch-manipulation items-center justify-between gap-2 rounded-lg px-1 py-1 text-left transition-colors hover:bg-white/5"
        >
          <div className="min-w-0">
            <p className="text-xs font-medium text-white/90">{t('Match screen pixels')}</p>
            <p className="text-[10px] text-white/55">
              {t('Cap stream resolution to this viewport')}
            </p>
          </div>
          <span
            aria-hidden="true"
            className={cn(
              'relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors',
              autoViewport ? 'bg-sky-500' : 'bg-white/20'
            )}
          >
            <span
              className={cn(
                'inline-block h-3.5 w-3.5 rounded-full bg-white shadow transition-transform',
                autoViewport ? 'translate-x-4.5' : 'translate-x-1'
              )}
            />
          </span>
        </button>
      </div>

      {/* Dedicated virtual display toggle (macOS native / Windows SudoVDA or install prompt) */}
      {(virtualDisplaySupported || virtualDisplaySetup) && onToggleVirtualDisplay && (
        <div className="mt-2.5 border-t border-white/10 pt-2.5">
          {virtualDisplaySupported ? (
            <button
              type="button"
              role="switch"
              aria-checked={Boolean(virtualDisplayActive)}
              disabled={virtualDisplayBusy}
              data-enso="screen-virtual-display-toggle"
              onClick={onToggleVirtualDisplay}
              className="flex w-full touch-manipulation items-center justify-between gap-2 rounded-lg px-1 py-1 text-left transition-colors hover:bg-white/5 disabled:opacity-50"
            >
              <div className="min-w-0">
                <p className="text-xs font-medium text-white/90">{t('Dedicated virtual screen')}</p>
                <p className="text-[10px] text-white/55">
                  {t('Create a 2× HiDPI screen matched to this viewport')}
                </p>
              </div>
              <span
                aria-hidden="true"
                className={cn(
                  'relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors',
                  virtualDisplayActive ? 'bg-sky-500' : 'bg-white/20'
                )}
              >
                <span
                  className={cn(
                    'inline-block h-3.5 w-3.5 rounded-full bg-white shadow transition-transform',
                    virtualDisplayActive ? 'translate-x-4.5' : 'translate-x-1'
                  )}
                />
              </span>
            </button>
          ) : (
            <button
              type="button"
              disabled={virtualDisplayBusy}
              data-enso="screen-virtual-display-toggle"
              onClick={onToggleVirtualDisplay}
              className="flex w-full touch-manipulation items-center justify-between gap-2 rounded-lg px-1 py-1 text-left transition-colors hover:bg-white/5 disabled:opacity-50"
            >
              <div className="min-w-0">
                <p className="text-xs font-medium text-white/90">{t('Dedicated virtual screen')}</p>
                <p className="text-[10px] text-white/55">
                  {t('Install the virtual display driver in Windows Settings to enable')}
                </p>
              </div>
              <span className="shrink-0 rounded-md bg-sky-500/20 px-2 py-0.5 text-[11px] font-medium text-sky-200 ring-1 ring-sky-400/35">
                {t('Install')}
              </span>
            </button>
          )}
        </div>
      )}

      {/* Portrait active-window focus / return to full display */}
      {portraitAction && (
        <div className="mt-2.5 border-t border-white/10 pt-2.5">
          <button
            type="button"
            data-enso="screen-portrait-focus"
            data-action={portraitAction.kind}
            onClick={onTogglePortraitFocus}
            className={cn(
              'flex h-8 w-full touch-manipulation items-center justify-center gap-1.5 rounded-lg px-2.5 text-xs font-medium transition-colors',
              portraitAction.kind === 'full-display'
                ? 'bg-white/15 text-white hover:bg-white/20'
                : 'bg-sky-500/20 text-sky-200 ring-1 ring-sky-400/35 hover:bg-sky-500/30'
            )}
          >
            {portraitAction.kind === 'full-display' ? (
              <Monitor className="h-3.5 w-3.5 shrink-0" />
            ) : (
              <Focus className="h-3.5 w-3.5 shrink-0" />
            )}
            <span>{portraitAction.label}</span>
          </button>
        </div>
      )}
    </div>
  );
}
