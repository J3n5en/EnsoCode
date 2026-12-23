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
          'pointer-events-none absolute inset-x-0 top-0 break-words whitespace-pre-wrap select-none',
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
          'pointer-events-none absolute inset-x-0 top-0 select-none',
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

export function ComposerIntentBar({
  state,
  loadingPhrase,
  onAccept,
  onRefresh,
  onDismiss,
}: ComposerIntentBarProps) {
  const { t } = useI18n();

  if (state.phase === 'ready') {
    return (
      <div
        data-slot="composer-intent-bar"
        aria-live="polite"
        className="mb-1.5 flex items-center gap-1 rounded-xl border bg-card/95 px-2.5 py-1 text-xs shadow-xs"
      >
        <button
          type="button"
          data-slot="composer-ghost-accept"
          onMouseDown={(event) => event.preventDefault()}
          onClick={onAccept}
          aria-label={t('Accept suggested prompt')}
          className="min-w-0 flex-1 truncate text-left text-muted-foreground transition-colors active:text-foreground"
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
          className="flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground/70 transition-colors hover:text-foreground active:bg-accent"
        >
          <RefreshCw className="size-3" />
        </button>
        <button
          type="button"
          data-slot="composer-ghost-dismiss"
          onMouseDown={(event) => event.preventDefault()}
          onClick={onDismiss}
          aria-label={t('Dismiss suggestion')}
          title={t('Dismiss suggestion')}
          className="flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground/70 transition-colors hover:text-foreground active:bg-accent"
        >
          <X className="size-3.5" />
        </button>
      </div>
    );
  }

  if (state.phase === 'loading') {
    return (
      <div
        data-slot="composer-intent-bar"
        aria-live="polite"
        className="mb-1.5 flex items-center gap-1 rounded-xl border bg-card/95 px-2.5 py-1 text-xs shadow-xs"
      >
        <span
          data-slot="composer-ghost-loading"
          className="min-w-0 flex-1 truncate animate-pulse text-muted-foreground/70 motion-reduce:animate-none"
        >
          {loadingPhrase}
        </span>
        <button
          type="button"
          data-slot="composer-ghost-dismiss"
          onMouseDown={(event) => event.preventDefault()}
          onClick={onDismiss}
          aria-label={t('Dismiss suggestion')}
          title={t('Dismiss suggestion')}
          className="flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground/70 transition-colors hover:text-foreground active:bg-accent"
        >
          <X className="size-3.5" />
        </button>
      </div>
    );
  }

  return null;
}
