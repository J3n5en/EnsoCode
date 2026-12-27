import { RefreshCw, X } from 'lucide-react';
import { useI18n } from '@/i18n';
import { cn } from '@/lib/utils';
import type { GhostState } from './intentPredictionState';
import { MENTION_EDITOR_TEXT_METRICS_CLASS } from './MentionEditor';

interface ComposerGhostOverlayProps {
  state: GhostState;
  loadingPhrase: string;
  showIdleRefresh: boolean;
  onRefresh: () => void;
}

export function ComposerGhostOverlay({
  state,
  loadingPhrase,
  showIdleRefresh,
  onRefresh,
}: ComposerGhostOverlayProps) {
  const { t } = useI18n();

  if (state.phase === 'ready') {
    return (
      <div
        data-slot="composer-ghost-ready"
        aria-live="polite"
        className={cn(
          // 与输入框同处一个 grid 单元格并参与布局：换行后的建议把输入区撑高，工具条顺延到下面
          'pointer-events-none col-start-1 row-start-1 max-h-40 overflow-hidden break-words whitespace-pre-wrap select-none',
          MENTION_EDITOR_TEXT_METRICS_CLASS
        )}
      >
        <span className="text-muted-foreground/55">{state.suggestion}</span>
        <kbd className="ml-1.5 inline-flex items-center rounded border border-border/60 bg-muted/40 px-1 py-0 align-baseline font-sans text-[10px] leading-4 text-muted-foreground/75">
          Tab
        </kbd>
        <button
          type="button"
          data-slot="composer-ghost-refresh"
          onMouseDown={(event) => event.preventDefault()}
          onClick={onRefresh}
          aria-label={t('Refresh suggestion')}
          title={t('Refresh suggestion')}
          className="pointer-events-auto ml-1 inline-flex size-4 items-center justify-center rounded align-middle text-muted-foreground/55 transition-colors hover:text-foreground/85 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
        >
          <RefreshCw className="size-3" />
        </button>
      </div>
    );
  }

  if (state.phase === 'loading') {
    return (
      <div
        data-slot="composer-ghost-loading"
        aria-live="polite"
        className={cn(
          'pointer-events-none col-start-1 row-start-1 max-h-40 overflow-hidden select-none',
          MENTION_EDITOR_TEXT_METRICS_CLASS
        )}
      >
        <span className="animate-pulse text-muted-foreground/55 motion-reduce:animate-none">
          {loadingPhrase}
        </span>
      </div>
    );
  }

  if (showIdleRefresh) {
    return (
      <button
        type="button"
        data-slot="composer-ghost-idle-refresh"
        onMouseDown={(event) => event.preventDefault()}
        onClick={onRefresh}
        aria-label={t('Suggest next prompt')}
        title={t('Suggest next prompt')}
        className="absolute top-0.5 right-0 flex size-5 items-center justify-center rounded text-muted-foreground/35 transition-colors hover:text-muted-foreground/80 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
      >
        <RefreshCw className="size-3" />
      </button>
    );
  }

  return null;
}

interface ComposerIntentBarProps {
  state: GhostState;
  loadingPhrase: string;
  onAccept: () => void;
  onRefresh: () => void;
  onDismiss: () => void;
}

const INTENT_BAR_ICON_BUTTON_CLASS =
  'flex size-8 shrink-0 items-center justify-center rounded-md text-muted-foreground/70 transition-colors hover:text-foreground active:bg-accent';

export function ComposerIntentBar({
  state,
  loadingPhrase,
  onAccept,
  onRefresh,
  onDismiss,
}: ComposerIntentBarProps) {
  const { t } = useI18n();
  const ready = state.phase === 'ready';
  // 手动刷新的宽限期也保留 bar：它占布局高度，先消失再出现会让输入框和时间线跳两次
  const loading =
    state.phase === 'loading' ||
    (state.phase === 'pending-grace' && state.source === 'manual-refresh');

  if (!ready && !loading) return null;

  return (
    <div
      data-slot="composer-intent-bar"
      aria-live="polite"
      className="mb-1.5 flex items-center rounded-xl border bg-card/95 pr-1 pl-2.5 text-xs shadow-xs"
    >
      {ready ? (
        <>
          <button
            type="button"
            data-slot="composer-ghost-accept"
            onMouseDown={(event) => event.preventDefault()}
            onClick={onAccept}
            aria-label={`${t('Accept suggested prompt')}: ${state.suggestion}`}
            className="h-8 min-w-0 flex-1 truncate text-left text-muted-foreground transition-colors active:text-foreground"
          >
            {state.suggestion}
          </button>
          <button
            type="button"
            data-slot="composer-ghost-refresh"
            onMouseDown={(event) => event.preventDefault()}
            onClick={onRefresh}
            aria-label={t('Refresh suggestion')}
            title={t('Refresh suggestion')}
            className={INTENT_BAR_ICON_BUTTON_CLASS}
          >
            <RefreshCw className="size-3" />
          </button>
        </>
      ) : (
        <span
          data-slot="composer-ghost-loading"
          className="min-w-0 flex-1 animate-pulse truncate text-muted-foreground/70 motion-reduce:animate-none"
        >
          {loadingPhrase}
        </span>
      )}
      <button
        type="button"
        data-slot="composer-ghost-dismiss"
        onMouseDown={(event) => event.preventDefault()}
        onClick={onDismiss}
        aria-label={t('Dismiss suggestion')}
        title={t('Dismiss suggestion')}
        className={INTENT_BAR_ICON_BUTTON_CLASS}
      >
        <X className="size-3.5" />
      </button>
    </div>
  );
}
