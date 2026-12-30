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
import { openSettings } from '@/stores/appView';
import { cancelSessionReminder, usePendingReminders } from '@/stores/sessionReminders';
import { useSettingsStore } from '@/stores/settings';
import { GOAL_FRAME } from './injectedVisual';

const PAUSED_CHIP =
  'shrink-0 rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] text-amber-700 dark:text-amber-400';

const openRemindersPage = () => openSettings({ category: 'reminders', rowId: 'reminders.list' });

/**
 * 非 Goal 会话的输入框上方提醒条：挂着单次或重复提醒且会话未在运行时显示。
 * 点名字进设置里的「会话提醒」管理页；多条时点 +N 展开逐条取消，× 单条取消或一键清空。
 * 有 GoalBar 时不渲染（由 GoalBar 内部胶囊承载，避免输入区上方叠条）。
 * 设置里关掉「显示提醒条」后整条不渲染，也不订阅列表（不挂倒计时定时器）；提醒照常到点触发。
 */
export function ReminderBar({
  conversationId,
  sessionStatus,
}: {
  conversationId: string;
  sessionStatus?: string;
}) {
  const { t } = useI18n();
  const visible = useSettingsStore((state) => state.reminderBarVisible);
  const [expanded, setExpanded] = useState(false);
  const { reminders, now } = usePendingReminders(
    conversationId,
    visible && sessionStatus !== 'running'
  );
  if (!visible) return null;
  if (reminders.length === 0) return null;

  // 主行展示最早一条未暂停的；全部暂停时展示第一条并标「已暂停」
  const first = reminders.find((item) => item.paused !== true) ?? reminders[0];
  const more = reminders.length - 1;
  const isRepeating = first.everyMs !== undefined;
  const paused = first.paused === true;
  const label = first.label ?? (isRepeating ? t('Repeating reminder') : t('Reminder'));
  const tooltip = paused
    ? [t('Paused'), first.label].filter(Boolean).join(' — ')
    : formatReminderTooltip({ ...first, count: reminders.length }, now, t);
  const Icon = isRepeating ? Repeat : Clock;

  return (
    <div data-enso="reminder-bar" className={cn('mb-1 space-y-1.5 select-text', GOAL_FRAME)}>
      <div className="flex items-center gap-2">
        <button
          type="button"
          data-enso="reminder-bar-open"
          onClick={openRemindersPage}
          title={tooltip}
          className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 text-left"
        >
          <Icon className="h-3.5 w-3.5 shrink-0 text-sky-600 dark:text-sky-400" aria-hidden />
          <span className="min-w-0 truncate font-medium hover:underline">{label}</span>
          {isRepeating && first.everyMs !== undefined && (
            <span className="shrink-0 rounded bg-sky-500/15 px-1.5 py-0.5 font-mono text-[10px] text-sky-600 tabular-nums dark:text-sky-400">
              {t('Every {{interval}}', { interval: formatReminderInterval(first.everyMs) })}
            </span>
          )}
          {paused && (
            <span data-enso="reminder-bar-paused" className={PAUSED_CHIP}>
              {t('Paused')}
            </span>
          )}
        </button>
        {more > 0 && (
          <button
            type="button"
            data-enso="reminder-bar-toggle"
            aria-expanded={expanded}
            aria-label={expanded ? t('Hide reminders') : t('Show all reminders')}
            onClick={() => setExpanded((value) => !value)}
            className="inline-flex shrink-0 cursor-pointer items-center gap-0.5 rounded border border-border/60 px-1 py-0.5 font-mono text-[10px] text-muted-foreground tabular-nums"
          >
            +{more}
            {expanded ? (
              <ChevronDown className="h-2.5 w-2.5" aria-hidden />
            ) : (
              <ChevronRight className="h-2.5 w-2.5" aria-hidden />
            )}
          </button>
        )}
        {!paused && (
          <span
            data-enso="reminder-bar-next"
            title={tooltip}
            className="shrink-0 font-mono text-[10px] text-muted-foreground tabular-nums"
          >
            {formatReminderClock(first.dueAt)} · {formatReminderRemaining(first.dueAt, now, t)}
          </span>
        )}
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
                <button
                  type="button"
                  onClick={openRemindersPage}
                  className="min-w-0 flex-1 cursor-pointer truncate text-left hover:underline"
                >
                  {item.label ??
                    (item.everyMs !== undefined ? t('Repeating reminder') : t('Reminder'))}
                </button>
                {item.everyMs !== undefined && (
                  <span className="shrink-0 font-mono text-[10px] text-sky-600 dark:text-sky-400">
                    {t('Every {{interval}}', { interval: formatReminderInterval(item.everyMs) })}
                  </span>
                )}
                {item.paused === true ? (
                  <span className={PAUSED_CHIP}>{t('Paused')}</span>
                ) : (
                  <span className="shrink-0 font-mono text-[10px] text-muted-foreground tabular-nums">
                    {formatReminderClock(item.dueAt)}
                  </span>
                )}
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
