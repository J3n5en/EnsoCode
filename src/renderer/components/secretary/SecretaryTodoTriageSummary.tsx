import type { SecretaryRecentTriageItem } from '@shared/types/secretary';
import { addToast } from '@/components/ui/toast';
import { useI18n } from '@/i18n';
import { cn } from '@/lib/utils';
import { useSecretaryStore } from '@/stores/secretary';
import { openSessionPeek } from '@/stores/sessionPeek';

const OUTCOME_LABEL: Record<string, string> = {
  dispatch: 'Triage dispatched',
  defer: 'Triage waiting',
  obsolete: 'Obsolete',
  ask_user: 'Triage needs you',
};

/** 没有批次号的日报卡：只认卡片时间前后这么久之内的处置，不串到别的日子的批次 */
export const TRIAGE_CARD_WINDOW_MS = 2 * 60 * 60 * 1000;

/**
 * 挂在「每日简报」或「每日待办巡检」虚线框下方的秘书处置结果清单。
 * 按 batchId 精确匹配；没有 batchId 时按卡片自己的时间 ±2 小时取处置项，
 * 卡片时间也没有就不显示——宁可不显示，也不能让旧卡片显示（并能撤销）今天的处置。
 */
export function SecretaryTodoTriageSummary({
  batchId,
  at,
  secretaryId,
}: {
  batchId?: string;
  /** 卡片（注入消息）自己的时间 */
  at?: number;
  secretaryId?: string;
}) {
  const { t } = useI18n();
  const recentTriage = useSecretaryStore((state) => {
    const target = secretaryId ? (state.states[secretaryId] ?? state.secretary) : state.secretary;
    return target.board.recentTriage;
  });

  if (!recentTriage || recentTriage.length === 0) return null;

  let matched: SecretaryRecentTriageItem[];
  if (batchId) {
    matched = recentTriage.filter((item) => item.entry.sweepBatchId === batchId);
  } else if (at !== undefined) {
    matched = recentTriage.filter((item) => Math.abs(item.entry.at - at) <= TRIAGE_CARD_WINDOW_MS);
  } else {
    matched = [];
  }
  if (matched.length === 0) return null;

  const undo = (todoId: string) => {
    void window.electronAPI.secretary
      .mutateTodo({ action: 'undoTriage', todoId }, secretaryId)
      .then(
        (result) => {
          if (!result.ok) {
            addToast({ type: 'error', title: t('Undo failed'), description: result.error });
          }
        },
        (error: unknown) => {
          addToast({ type: 'error', title: t('Undo failed'), description: String(error) });
        }
      );
  };

  const scrollToDecisionCard = (todoId: string) => {
    const el = document.querySelector(
      `[data-enso="secretary-todo-decision"][data-todo-id="${todoId}"]`
    );
    el?.scrollIntoView({ block: 'center', behavior: 'smooth' });
  };

  return (
    <div
      data-enso="secretary-triage-summary"
      className="mt-2 border-t border-border/70 pt-2 text-[12px]"
    >
      <div className="mb-1 flex items-baseline justify-between gap-2">
        <span className="font-medium text-foreground">
          {t('To-dos · Secretary handled {{n}}', { n: matched.length })}
        </span>
        {batchId && (
          <span className="text-[11px] text-subtle-foreground tabular-nums">
            {batchId.replace(/^sweep:/u, '')}
          </span>
        )}
      </div>
      <div className="divide-y divide-border/50">
        {matched.map((item) => {
          const outcome = item.entry.outcome;
          const isYou = outcome === 'ask_user';
          const isDispatch = outcome === 'dispatch';
          return (
            <div
              key={`${item.todoId}-${item.entry.at}`}
              data-enso="secretary-triage-row"
              data-outcome={outcome}
              className="flex items-start gap-2.5 py-1.5"
            >
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5 min-w-0">
                  <span
                    className={cn(
                      'inline-flex h-[calc(18*var(--ui-px))] shrink-0 items-center rounded-full px-1.5 text-[11px] font-medium',
                      isYou
                        ? 'bg-warning/15 text-warning'
                        : isDispatch
                          ? 'bg-success/12 text-success'
                          : 'bg-foreground/[0.06] text-muted-foreground'
                    )}
                  >
                    {t(OUTCOME_LABEL[outcome] ?? outcome)}
                  </span>
                  <span className="min-w-0 truncate font-medium text-foreground">{item.title}</span>
                </div>
                <p className="mt-0.5 line-clamp-2 text-[11.5px] leading-snug text-muted-foreground">
                  {item.entry.note}
                </p>
              </div>
              <div className="flex shrink-0 items-center gap-2 pt-0.5 text-[11.5px] text-subtle-foreground">
                {isDispatch && item.conversationId && (
                  <button
                    type="button"
                    data-enso="secretary-triage-open"
                    onClick={() => openSessionPeek(item.conversationId!)}
                    className="transition-colors hover:text-foreground"
                  >
                    {t('Open')}
                  </button>
                )}
                {isYou && item.hasWaitingOn ? (
                  <button
                    type="button"
                    data-enso="secretary-triage-view"
                    onClick={() => scrollToDecisionCard(item.todoId)}
                    className="transition-colors hover:text-foreground"
                  >
                    {t('View')}
                  </button>
                ) : (
                  <button
                    type="button"
                    data-enso="secretary-triage-undo"
                    onClick={() => undo(item.todoId)}
                    className="transition-colors hover:text-foreground"
                  >
                    {t('Undo')}
                  </button>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
