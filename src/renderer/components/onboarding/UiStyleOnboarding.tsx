import { UI_STYLES, type UiStyle } from '@shared/uiStyle';
import { Check, Eye, X } from 'lucide-react';
import * as React from 'react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import { useOverlayGuard } from '@/hooks/useOverlayGuard';
import { useI18n } from '@/i18n';
import { cn } from '@/lib/utils';
import { useSettingsStore } from '@/stores/settings';

function ClassicThumb() {
  return (
    <div
      aria-hidden="true"
      className="grid aspect-[16/10] w-full grid-cols-[28%_1fr_22%] overflow-hidden rounded-lg border border-border/70 bg-muted/60"
    >
      <div className="flex flex-col gap-1 border-r border-border/70 bg-muted/80 p-1.5">
        <span className="h-1 w-1/2 rounded-full bg-primary/80" />
        <span className="h-1 w-full rounded-full bg-muted-foreground/30" />
        <span className="h-1 w-2/3 rounded-full bg-muted-foreground/20" />
      </div>
      <div className="flex flex-col gap-1.5 bg-background p-2">
        <span className="h-1 w-2/5 self-end rounded-full bg-muted-foreground/30" />
        <span className="h-1 w-4/5 rounded-full bg-muted-foreground/30" />
        <span className="h-1 w-3/5 rounded-full bg-muted-foreground/20" />
      </div>
      <div className="flex flex-col gap-1 border-l border-border/70 bg-muted/50 p-1.5">
        <span className="h-1 w-full rounded-full bg-muted-foreground/30" />
        <span className="h-1 w-2/3 rounded-full bg-muted-foreground/20" />
      </div>
    </div>
  );
}

function LiquidGlassThumb() {
  return (
    <div
      aria-hidden="true"
      className="grid aspect-[16/10] w-full grid-cols-[27%_1fr_22%] gap-1 overflow-hidden rounded-lg border border-border/70 bg-gradient-to-br from-sky-200 via-indigo-200 to-teal-200 p-1.5 dark:from-sky-950 dark:via-indigo-950 dark:to-slate-900"
    >
      <div className="flex flex-col gap-1 rounded-[5px] border border-white/60 bg-white/55 p-1 dark:border-white/15 dark:bg-slate-900/55">
        <span className="h-1 w-1/2 rounded-full bg-info/85" />
        <span className="h-1 w-full rounded-full bg-foreground/25" />
        <span className="h-1 w-2/3 rounded-full bg-foreground/15" />
      </div>
      <div className="flex flex-col gap-1.5 rounded-[5px] border border-white/60 bg-white/55 p-1.5 dark:border-white/15 dark:bg-slate-900/55">
        <span className="h-1 w-2/5 self-end rounded-full bg-foreground/25" />
        <span className="h-1 w-4/5 rounded-full bg-foreground/25" />
        <span className="h-1 w-3/5 rounded-full bg-foreground/15" />
      </div>
      <div className="flex flex-col gap-1 rounded-[5px] border border-white/60 bg-white/55 p-1 dark:border-white/15 dark:bg-slate-900/55">
        <span className="h-1 w-full rounded-full bg-foreground/25" />
        <span className="h-1 w-2/3 rounded-full bg-foreground/15" />
      </div>
    </div>
  );
}

function EnsoSumiThumb() {
  return (
    <div
      aria-hidden="true"
      className="grid aspect-[16/10] w-full grid-cols-[28%_1fr_22%] overflow-hidden rounded-lg border border-[#d5cdbc] bg-[#efeadf] dark:border-[#36322b] dark:bg-[#191815]"
    >
      <div className="flex flex-col gap-1 border-r border-[#d9d1c0] bg-[#f4f0e6] p-1.5 dark:border-[#36322b] dark:bg-[#201e1a]">
        <span className="h-1 w-1/2 rounded-full bg-[#b8332a]" />
        <span className="h-1 w-full rounded-full bg-[#413a2e]/35 dark:bg-[#ebe2d2]/30" />
        <span className="h-1 w-2/3 rounded-full bg-[#413a2e]/20 dark:bg-[#ebe2d2]/20" />
      </div>
      <div className="relative flex flex-col gap-1.5 bg-[#f7f4ec] p-2 dark:bg-[#24221e]">
        <span className="h-1 w-2/5 self-end rounded-full bg-[#413a2e]/35 dark:bg-[#ebe2d2]/30" />
        <span className="h-1 w-4/5 rounded-full bg-[#413a2e]/35 dark:bg-[#ebe2d2]/30" />
        <span className="h-1 w-3/5 rounded-full bg-[#413a2e]/20 dark:bg-[#ebe2d2]/20" />
        <span className="absolute right-1.5 bottom-1.5 flex size-4 items-center justify-center rounded-full border-[1.5px] border-[#b8332a] text-[7.5px] leading-none font-bold text-[#b8332a]">
          印
        </span>
      </div>
      <div className="flex flex-col gap-1 border-l border-[#d9d1c0] bg-[#f4f0e6] p-1.5 dark:border-[#36322b] dark:bg-[#201e1a]">
        <span className="h-1 w-full rounded-full bg-[#413a2e]/35 dark:bg-[#ebe2d2]/30" />
        <span className="h-1 w-2/3 rounded-full bg-[#413a2e]/20 dark:bg-[#ebe2d2]/20" />
      </div>
    </div>
  );
}

/** 升级后界面风格选择引导：点击卡片实时预览背后工作台，支持按住全屏预览与键盘切换 */
export function UiStyleOnboarding() {
  const { t } = useI18n();
  useOverlayGuard();

  const uiStyle = useSettingsStore((s) => s.uiStyle);
  const setUiStyle = useSettingsStore((s) => s.setUiStyle);
  const nativeLiquidGlass = useSettingsStore((s) => s.nativeLiquidGlass);
  const setNativeLiquidGlass = useSettingsStore((s) => s.setNativeLiquidGlass);
  const setUiStyleOnboarded = useSettingsStore((s) => s.setUiStyleOnboarded);

  const initialStyleRef = React.useRef<UiStyle>(uiStyle);
  const initialNativeGlassRef = React.useRef<boolean>(nativeLiquidGlass);
  const [peeking, setPeeking] = React.useState(false);

  const isLocalMac = window.electronAPI?.env?.platform === 'darwin' && !window.electronAPI?.remote;
  const nativeGlassSupported = isLocalMac && window.electronAPI?.env?.nativeLiquidGlass !== false;
  const showNativeGlassOption = uiStyle === 'liquid-glass' && nativeGlassSupported;

  const confirm = React.useCallback(() => {
    setUiStyleOnboarded(true);
  }, [setUiStyleOnboarded]);

  const cancel = React.useCallback(() => {
    setUiStyle(initialStyleRef.current);
    setNativeLiquidGlass(initialNativeGlassRef.current);
    setUiStyleOnboarded(true);
  }, [setUiStyle, setNativeLiquidGlass, setUiStyleOnboarded]);

  const restoreClassic = React.useCallback(() => {
    if (uiStyle === 'default') {
      cancel();
      return;
    }
    setUiStyle('default');
    setUiStyleOnboarded(true);
  }, [uiStyle, cancel, setUiStyle, setUiStyleOnboarded]);

  React.useEffect(() => {
    const endPeek = () => setPeeking(false);
    window.addEventListener('pointerup', endPeek);
    window.addEventListener('pointercancel', endPeek);
    window.addEventListener('blur', endPeek);
    return () => {
      window.removeEventListener('pointerup', endPeek);
      window.removeEventListener('pointercancel', endPeek);
      window.removeEventListener('blur', endPeek);
    };
  }, []);

  React.useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
        e.preventDefault();
        const idx = UI_STYLES.indexOf(uiStyle);
        const next =
          (idx + (e.key === 'ArrowRight' ? 1 : -1) + UI_STYLES.length) % UI_STYLES.length;
        setUiStyle(UI_STYLES[next]);
      } else if (e.key === 'Enter') {
        e.preventDefault();
        confirm();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        cancel();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [uiStyle, setUiStyle, confirm, cancel]);

  const cards: Array<{
    id: UiStyle;
    name: string;
    badge: string;
    badgeVariant: 'outline' | 'info' | 'destructive';
    desc: string;
    thumb: React.ReactNode;
  }> = [
    {
      id: 'default',
      name: t('Classic'),
      badge: t('Original'),
      badgeVariant: 'outline',
      desc: t('Familiar solid workspace with high contrast and minimal distraction.'),
      thumb: <ClassicThumb />,
    },
    {
      id: 'liquid-glass',
      name: t('Liquid Glass'),
      badge: t('Default'),
      badgeVariant: 'info',
      desc: t('Separate glass panels for sessions, chat, and tools with wallpaper depth.'),
      thumb: <LiquidGlassThumb />,
    },
    {
      id: 'enso-sumi',
      name: t('Ensō Sumi Ink'),
      badge: t('Experimental feature'),
      badgeVariant: 'destructive',
      desc: t(
        'Warm rice-paper canvas, sumi-ink typography, hairline dividers, and vermilion accents.'
      ),
      thumb: <EnsoSumiThumb />,
    },
  ];

  const activeLabel =
    uiStyle === 'default'
      ? t('Classic')
      : uiStyle === 'liquid-glass'
        ? t('Liquid Glass')
        : t('Ensō Sumi Ink');

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="ui-style-onboarding-title"
      data-enso-float=""
      className={cn(
        'fixed inset-0 z-[45] flex items-center justify-center p-5 transition-colors duration-200',
        peeking ? 'bg-transparent' : 'bg-black/20 dark:bg-black/40'
      )}
    >
      <div
        data-slot="dialog-popup"
        className={cn(
          'relative flex w-[42.5rem] max-w-[94vw] flex-col gap-4 rounded-2xl border bg-popover p-6 text-popover-foreground shadow-2xl transition-all duration-200',
          peeking && 'scale-[0.97] opacity-5'
        )}
      >
        <div className="flex items-start justify-between gap-3">
          <div>
            <div className="mb-1 text-[11px] font-semibold text-primary">
              {t('Interface style')}
            </div>
            <h2 id="ui-style-onboarding-title" className="text-lg font-semibold leading-snug">
              {t('Choose your interface style')}
            </h2>
            <p className="mt-1 text-xs text-muted-foreground">
              {t(
                'Click a card to preview the workspace live behind this window. Applies to this device only.'
              )}
            </p>
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              title={t('Hold to preview the full workspace')}
              onPointerDown={(e) => {
                e.preventDefault();
                setPeeking(true);
              }}
              className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border px-2.5 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
            >
              <Eye className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{t('Hold to peek')}</span>
            </button>
            <button
              type="button"
              onClick={cancel}
              aria-label={t('Close')}
              className="inline-flex h-8 w-8 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </button>
          </div>
        </div>

        <div
          role="radiogroup"
          aria-label={t('Interface style')}
          className="grid grid-cols-1 gap-3 sm:grid-cols-3"
        >
          {cards.map((card) => {
            const selected = uiStyle === card.id;
            return (
              <button
                key={card.id}
                type="button"
                role="radio"
                aria-checked={selected}
                data-style-option={card.id}
                onClick={() => setUiStyle(card.id)}
                className={cn(
                  'group relative flex flex-col rounded-xl border-[1.5px] p-2.5 text-left transition-all outline-none focus-visible:ring-2 focus-visible:ring-ring',
                  selected
                    ? 'border-primary bg-primary/5 ring-2 ring-primary/20'
                    : 'border-border bg-muted/20 hover:border-foreground/30'
                )}
              >
                <div className="relative mb-2.5 w-full">
                  {card.thumb}
                  <span
                    aria-hidden="true"
                    className={cn(
                      'absolute top-1.5 right-1.5 flex size-5 items-center justify-center rounded-full bg-primary text-primary-foreground shadow transition-all',
                      selected ? 'scale-100 opacity-100' : 'scale-75 opacity-0'
                    )}
                  >
                    <Check className="h-3 w-3" strokeWidth={3} />
                  </span>
                </div>
                <div className="mb-1 flex items-center justify-between gap-1.5">
                  <span className="text-[13px] font-semibold text-foreground">{card.name}</span>
                  <Badge size="sm" variant={selected ? card.badgeVariant : 'outline'}>
                    {card.badge}
                  </Badge>
                </div>
                <p className="text-[11.5px] leading-relaxed text-muted-foreground">{card.desc}</p>
              </button>
            );
          })}
        </div>

        {showNativeGlassOption && (
          <div className="flex items-center justify-between gap-3 rounded-xl border border-border bg-muted/30 px-3 py-2.5">
            <div className="min-w-0">
              <div className="text-xs font-medium text-foreground">{t('Native Liquid Glass')}</div>
              <div className="text-[11px] text-muted-foreground">
                {t(
                  'Use macOS native Liquid Glass window material so the desktop shows through. Your wallpaper replaces it when enabled.'
                )}
              </div>
            </div>
            <Switch
              checked={nativeLiquidGlass}
              onCheckedChange={(checked) => setNativeLiquidGlass(checked === true)}
              aria-label={t('Native Liquid Glass')}
            />
          </div>
        )}

        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border pt-3">
          <span className="text-[11.5px] text-muted-foreground">
            {t('Change anytime in Settings → Appearance → Interface style')}
          </span>
          <div className="flex items-center gap-2">
            <Button type="button" variant="ghost" size="sm" onClick={restoreClassic}>
              {uiStyle === 'default' ? t('Maybe later') : t('Restore Classic')}
            </Button>
            <Button type="button" size="sm" onClick={confirm}>
              {t('Use {{style}}', { style: activeLabel })}
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}
