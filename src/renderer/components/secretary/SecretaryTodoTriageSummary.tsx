import type { SecretaryRecentTriageItem } from '@shared/types/secretary';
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

/**
 * 挂在「每日简报」或「每日待办巡检」虚线框下方的秘书处置结果清单。
 * 按 batchId 精确匹配；日报没有 batchId 时展示最近 48 小时内的最新处置批次。
 */
export function SecretaryTodoTriageSummary({
  batchId,
  secretaryId,
}: {
  batchId?: string;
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
  } else {
    // 每日简报：取最近一个批次，或最近 24 小时内的处置项
    const latestBatch = recentTriage.find((item) => item.entry.sweepBatchId)?.entry.sweepBatchId;
    matched = latestBatch
      ? recentTriage.filter((item) => item.entry.sweepBatchId === latestBatch)
      : recentTriage.slice(0, 8);
  }
  if (matched.length === 0) return null;

  const undo = (todoId: string) => {
    void window.electronAPI.secretary.mutateTodo({ action: 'undoTriage', todoId }, secretaryId);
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
                      'inline-flex h-[18px] shrink-0 items-center rounded-full px-1.5 text-[11px] font-medium',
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
