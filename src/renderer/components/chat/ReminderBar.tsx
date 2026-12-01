import {
  formatReminderClock,
  formatReminderInterval,
  formatReminderRemaining,
  formatReminderTooltip,
} from '@shared/reminders';
import { ChevronDown, ChevronRight, Clock, Repeat, X } from 'lucide-react';
import { useState } from 'react';
import { useI18n } from '@/i18n';
import { cn } from '@/lib/utils';
import { cancelSessionReminder, usePendingReminders } from '@/stores/sessionReminders';
import { GOAL_FRAME } from './injectedVisual';

/**
 * 非 Goal 会话的输入框上方提醒条：挂着单次或重复提醒且会话未在运行时显示，
 * 单条直接点 × 取消，多条可展开逐条取消或一键清空。
 * 有 GoalBar 时不渲染（由 GoalBar 内部胶囊承载，避免输入区上方叠条）。
 */
export function ReminderBar({
  conversationId,
  sessionStatus,
}: {
  conversationId: string;
  sessionStatus?: string;
}) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const { reminders, now } = usePendingReminders(conversationId, sessionStatus !== 'running');
  if (reminders.length === 0) return null;

  const first = reminders[0];
  const more = reminders.length - 1;
  const isRepeating = first.everyMs !== undefined;
  const tooltip = formatReminderTooltip({ ...first, count: reminders.length }, now, t);
  const Icon = isRepeating ? Repeat : Clock;

  return (
    <div data-enso="reminder-bar" className={cn('mb-1 space-y-1.5', GOAL_FRAME)}>
      <div className="flex items-center gap-2">
        <button
          type="button"
          aria-expanded={more > 0 ? expanded : undefined}
          disabled={more === 0}
          onClick={() => more > 0 && setExpanded((value) => !value)}
          title={tooltip}
          className={cn(
            'flex min-w-0 flex-1 items-center gap-1.5 text-left',
            more > 0 ? 'cursor-pointer' : 'cursor-default'
          )}
        >
          <Icon className="h-3.5 w-3.5 shrink-0 text-sky-600 dark:text-sky-400" aria-hidden />
          <span className="min-w-0 truncate font-medium">
            {first.label ?? (isRepeating ? t('Repeating reminder') : t('Reminder'))}
          </span>
          {isRepeating && first.everyMs !== undefined && (
            <span className="shrink-0 rounded bg-sky-500/15 px-1.5 py-0.5 font-mono text-[10px] text-sky-600 tabular-nums dark:text-sky-400">
              {t('Every {{interval}}', { interval: formatReminderInterval(first.everyMs) })}
            </span>
          )}
          {more > 0 && (
            <span className="inline-flex shrink-0 items-center gap-0.5 rounded border border-border/60 px-1 py-0.5 font-mono text-[10px] text-muted-foreground tabular-nums">
              +{more}
              {expanded ? (
                <ChevronDown className="h-2.5 w-2.5" aria-hidden />
              ) : (
                <ChevronRight className="h-2.5 w-2.5" aria-hidden />
              )}
            </span>
          )}
        </button>
        <span
          data-enso="reminder-bar-next"
          title={tooltip}
          className="shrink-0 font-mono text-[10px] text-muted-foreground tabular-nums"
        >
          {formatReminderClock(first.dueAt)} · {formatReminderRemaining(first.dueAt, now, t)}
        </span>
        <button
          type="button"
          data-enso="reminder-bar-cancel"
          title={more > 0 ? t('Cancel all reminders') : t('Cancel reminder')}
          aria-label={more > 0 ? t('Cancel all reminders') : t('Cancel reminder')}
          onClick={() =>
            void cancelSessionReminder(conversationId, more > 0 ? undefined : first.id)
          }
          className="shrink-0 rounded p-0.5 text-muted-foreground transition-colors hover:text-destructive"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>
      {expanded && more > 0 && (
        <div data-enso="reminder-bar-list" className="space-y-1 border-t border-border/60 pt-1.5">
          {reminders.map((item) => {
            const ItemIcon = item.everyMs !== undefined ? Repeat : Clock;
            return (
              <div key={item.id} className="flex items-center gap-1.5 text-[11px]">
                <ItemIcon className="h-3 w-3 shrink-0 text-sky-600 dark:text-sky-400" aria-hidden />
                <span className="min-w-0 flex-1 truncate">
                  {item.label ??
                    (item.everyMs !== undefined ? t('Repeating reminder') : t('Reminder'))}
                </span>
                {item.everyMs !== undefined && (
                  <span className="shrink-0 font-mono text-[10px] text-sky-600 dark:text-sky-400">
                    {t('Every {{interval}}', { interval: formatReminderInterval(item.everyMs) })}
                  </span>
                )}
                <span className="shrink-0 font-mono text-[10px] text-muted-foreground tabular-nums">
                  {formatReminderClock(item.dueAt)}
                </span>
                <button
                  type="button"
                  data-enso={`reminder-bar-cancel-${item.id}`}
                  title={t('Cancel reminder')}
                  aria-label={t('Cancel reminder')}
                  onClick={() => void cancelSessionReminder(conversationId, item.id)}
                  className="shrink-0 rounded p-0.5 text-muted-foreground transition-colors hover:text-destructive"
                >
                  <X className="h-3 w-3" />
                </button>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
