import { RotateCcw, Sparkles } from 'lucide-react';
import { useSyncExternalStore } from 'react';
import { useI18n } from '@/i18n';
import { cn } from '@/lib/utils';
import { useSettingsStore } from '@/stores/settings';
import { readPureModeFirstPaint, useTurnCollapseStore } from '@/stores/turnCollapse';

/** session-tabs 导航栏的纯净模式即时切换：icon 按钮，与导航栏其它 icon 操作同尺寸/交互 */
export function PureModeToggleButton({ conversationId }: { conversationId: string }) {
  const { t } = useI18n();
  const settingsHydrated = useSyncExternalStore(
    (onChange) => useSettingsStore.persist?.onFinishHydration?.(onChange) ?? (() => {}),
    () => useSettingsStore.persist?.hasHydrated?.() ?? true
  );
  const pureModeEnabledSetting = useSettingsStore((s) => s.pureModeEnabled === true);
  const firstPaint = readPureModeFirstPaint();
  const pureModeEnabled =
    settingsHydrated || firstPaint === null ? pureModeEnabledSetting : firstPaint.enabled;
  const override = useTurnCollapseStore((s) => s.pureModeByConversation[conversationId]);
  const active = pureModeEnabled && (override ?? true);
  if (!pureModeEnabled) return null;
  const label = active ? t('Exit pure mode') : t('Pure mode');
  return (
    <div className="inline-flex shrink-0 items-center gap-0.5">
      <button
        type="button"
        data-enso="pure-mode-toggle"
        data-active={active || undefined}
        aria-pressed={active}
        aria-label={label}
        title={label}
        onClick={() => useTurnCollapseStore.getState().setPureMode(conversationId, !active)}
        className={cn(
          'inline-flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground',
          active && 'bg-muted text-foreground'
        )}
      >
        <Sparkles className="size-4" />
      </button>
      {override !== undefined && (
        <button
          type="button"
          data-enso="pure-mode-reset"
          aria-label={t('Follow global pure mode')}
          title={t('Follow global pure mode')}
          onClick={() => {
            useTurnCollapseStore.getState().clearPureModeOverride(conversationId);
          }}
          className="inline-flex size-5 shrink-0 items-center justify-center rounded-md text-muted-foreground/80 transition-colors hover:bg-muted hover:text-foreground"
        >
          <RotateCcw className="size-3" />
        </button>
      )}
    </div>
  );
}
