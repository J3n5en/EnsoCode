import { RefreshCw } from 'lucide-react';
import { useI18n } from '@/i18n';
import { cn } from '@/lib/utils';
import type { GhostState } from './intentPredictionState';
import { MENTION_EDITOR_TEXT_METRICS_CLASS } from './MentionEditor';

interface ComposerGhostOverlayProps {
  state: GhostState;
  loadingPhrase: string;
  showIdleRefresh: boolean;
  isMobile: boolean;
  onAccept: () => void;
  onRefresh: () => void;
}

export function ComposerGhostOverlay({
  state,
  loadingPhrase,
  showIdleRefresh,
  isMobile,
  onAccept,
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
        {isMobile ? (
          <button
            type="button"
            data-slot="composer-ghost-accept"
            onMouseDown={(event) => event.preventDefault()}
            onClick={onAccept}
            aria-label={t('Accept suggested prompt')}
            className="pointer-events-auto inline text-left text-muted-foreground/60 transition-colors active:text-foreground"
          >
            {state.suggestion}
          </button>
        ) : (
          <span className="text-muted-foreground/55">{state.suggestion}</span>
        )}
        {!isMobile && (
          <kbd className="ml-1.5 inline-flex items-center rounded border border-border/60 bg-muted/40 px-1 py-0 align-baseline font-sans text-[10px] leading-4 text-muted-foreground/75">
            Tab
          </kbd>
        )}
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
