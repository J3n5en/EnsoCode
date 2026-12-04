import {
  formatTodoEventLabel,
  parsePrReference,
  REPO_SLUG_RE,
  TODO_WAIT_TEXT_MAX,
} from '@shared/secretary/todoExits';
import type { TodoEvent, TodoWait } from '@shared/types/secretary';
import { Clock, Zap } from 'lucide-react';
import { useState } from 'react';
import { useI18n } from '@/i18n';
import { cn } from '@/lib/utils';

export interface TodoWhenDraft {
  mode: 'none' | 'time' | 'event';
  dueAt?: number;
  eventKind: TodoEvent['kind'];
  /** PR 链接 / #123 / owner/repo#123 / tag / sessionId */
  target: string;
  repo: string;
}

export function initialWhenDraft(todo?: { dueAt?: number; waitFor?: TodoWait }): TodoWhenDraft {
  if (todo?.waitFor?.event) {
    const ev = todo.waitFor.event;
    if (ev.kind === 'pr_merged' || ev.kind === 'ci_passed') {
      return {
        mode: 'event',
        dueAt: todo.dueAt,
        eventKind: ev.kind,
        target: `${ev.repo}#${ev.pr}`,
        repo: ev.repo,
      };
    }
    if (ev.kind === 'release') {
      return {
        mode: 'event',
        dueAt: todo.dueAt,
        eventKind: 'release',
        target: ev.tag ?? '',
        repo: ev.repo,
      };
    }
    return {
      mode: 'event',
      dueAt: todo.dueAt,
      eventKind: 'session_end',
      target: ev.conversationId,
      repo: '',
    };
  }
  if (todo?.dueAt !== undefined) {
    return {
      mode: 'time',
      dueAt: todo.dueAt,
      eventKind: 'pr_merged',
      target: '',
      repo: '',
    };
  }
  return {
    mode: 'none',
    eventKind: 'pr_merged',
    target: '',
    repo: '',
  };
}

const PR_REFERENCE_ERROR = 'Use #123, owner/repo#123 or a PR link';
const REPO_MISSING_ERROR = 'Fill in the repository (owner/repo)';
const REPO_INVALID_ERROR = 'Repository must look like owner/repo';

/** 事件模式的输入：解析成事件；什么都没填算空；填了却认不出给出错误（英文 i18n key） */
function parseDraftEvent(
  draft: TodoWhenDraft
): { event: TodoEvent } | { empty: true } | { error: string } {
  const rawTarget = draft.target.trim();
  const rawRepo = draft.repo.trim();
  if (draft.eventKind === 'pr_merged' || draft.eventKind === 'ci_passed') {
    if (!rawTarget) return { empty: true };
    const parsed = parsePrReference(rawTarget);
    if (!parsed) return { error: PR_REFERENCE_ERROR };
    const repo = parsed.repo ?? rawRepo;
    if (!repo) return { error: REPO_MISSING_ERROR };
    if (!REPO_SLUG_RE.test(repo)) return { error: REPO_INVALID_ERROR };
    return { event: { kind: draft.eventKind, repo, pr: parsed.pr } };
  }
  if (draft.eventKind === 'release') {
    if (!rawRepo) return rawTarget ? { error: REPO_MISSING_ERROR } : { empty: true };
    if (!REPO_SLUG_RE.test(rawRepo)) return { error: REPO_INVALID_ERROR };
    return {
      event: {
        kind: 'release',
        repo: rawRepo,
        ...(rawTarget ? { tag: rawTarget.slice(0, 120) } : {}),
      },
    };
  }
  if (!rawTarget) return { empty: true };
  return { event: { kind: 'session_end', conversationId: rawTarget } };
}

/** 事件填了但解析不了时的错误（i18n key）；此时不能保存，避免悄悄存成纯文字等待 */
export function whenDraftError(draft: TodoWhenDraft): string | null {
  if (draft.mode !== 'event') return null;
  const parsed = parseDraftEvent(draft);
  return 'error' in parsed ? parsed.error : null;
}

export function buildWhenPayload(
  draft: TodoWhenDraft,
  now: number
): { dueAt?: number; waitFor?: TodoWait } {
  if (draft.mode === 'none') return {};
  const dueAt = draft.dueAt !== undefined ? { dueAt: draft.dueAt } : {};
  if (draft.mode === 'time') return dueAt;
  const parsed = parseDraftEvent(draft);
  // 事件模式只认解析出来的事件；认不出的输入不退化成纯文字等待
  if (!('event' in parsed)) return dueAt;
  const { event } = parsed;
  return {
    ...dueAt,
    waitFor: {
      text: formatTodoEventLabel(event).slice(0, TODO_WAIT_TEXT_MAX),
      event,
      since: now,
    },
  };
}

function quickPresetTimestamp(preset: 'tonight' | 'tomorrow' | 'nextWeek', now: number): number {
  const date = new Date(now);
  if (preset === 'tonight') {
    date.setHours(18, 0, 0, 0);
    if (date.getTime() <= now) date.setDate(date.getDate() + 1);
    return date.getTime();
  }
  if (preset === 'tomorrow') {
    date.setDate(date.getDate() + 1);
    date.setHours(9, 0, 0, 0);
    return date.getTime();
  }
  const day = date.getDay();
  const daysUntilMonday = (8 - day) % 7 || 7;
  date.setDate(date.getDate() + daysUntilMonday);
  date.setHours(9, 0, 0, 0);
  return date.getTime();
}

function toDatetimeLocalValue(ts: number | undefined): string {
  if (ts === undefined) return '';
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function formatShortDue(ts: number, locale: string): string {
  return new Date(ts).toLocaleString(locale === 'zh' ? 'zh-CN' : 'en-US', {
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function TodoWhenPicker({
  draft,
  onChange,
  runningSessions = [],
}: {
  draft: TodoWhenDraft;
  onChange: (next: TodoWhenDraft) => void;
  runningSessions?: readonly { conversationId: string; title: string }[];
}) {
  const { t, locale } = useI18n();
  const [customOpen, setCustomOpen] = useState(false);
  const eventError = whenDraftError(draft);

  const pickPreset = (preset: 'tonight' | 'tomorrow' | 'nextWeek') => {
    setCustomOpen(false);
    onChange({ ...draft, mode: 'time', dueAt: quickPresetTimestamp(preset, Date.now()) });
  };

  return (
    <div
      data-enso="secretary-todo-when"
      className="flex flex-col gap-1.5 border-t border-border/60 pt-1.5"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="text-[11.5px] text-muted-foreground">{t('When to handle')}</span>
        <div className="inline-flex items-center rounded-md bg-muted/80 p-0.5 text-[11.5px]">
          <button
            type="button"
            data-enso="secretary-todo-when-time"
            onClick={() => onChange({ ...draft, mode: 'time' })}
            className={cn(
              'inline-flex items-center gap-1 rounded px-2 py-0.5 transition-colors',
              draft.mode === 'time'
                ? 'bg-background font-medium text-foreground shadow-xs'
                : 'text-muted-foreground hover:text-foreground'
            )}
          >
            <Clock className="size-3" />
            {t('At a time')}
          </button>
          <button
            type="button"
            data-enso="secretary-todo-when-event"
            onClick={() => onChange({ ...draft, mode: 'event' })}
            className={cn(
              'inline-flex items-center gap-1 rounded px-2 py-0.5 transition-colors',
              draft.mode === 'event'
                ? 'bg-background font-medium text-foreground shadow-xs'
                : 'text-muted-foreground hover:text-foreground'
            )}
          >
            <Zap className="size-3" />
            {t('Event')}
          </button>
        </div>
      </div>

      {draft.mode === 'time' && (
        <div className="flex flex-col gap-1.5">
          <div className="flex flex-wrap gap-1">
            {(
              [
                ['tonight', 'Tonight 18:00'],
                ['tomorrow', 'Tomorrow 09:00'],
                ['nextWeek', 'Next Mon 09:00'],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                data-enso={`secretary-todo-preset-${key}`}
                onClick={() => pickPreset(key)}
                className="rounded-md border border-border px-2 py-0.5 text-[11.5px] text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
              >
                {t(label)}
              </button>
            ))}
            <button
              type="button"
              onClick={() => setCustomOpen((prev) => !prev)}
              className={cn(
                'rounded-md border px-2 py-0.5 text-[11.5px] transition-colors',
                customOpen
                  ? 'border-brand/40 bg-brand/5 text-foreground'
                  : 'border-border text-muted-foreground hover:bg-muted hover:text-foreground'
              )}
            >
              {t('Custom…')}
            </button>
            {draft.dueAt !== undefined && (
              <button
                type="button"
                onClick={() => onChange({ ...draft, dueAt: undefined })}
                className="px-1.5 py-0.5 text-[11.5px] text-subtle-foreground hover:text-foreground"
              >
                {t('Clear')}
              </button>
            )}
          </div>
          {customOpen && (
            <input
              type="datetime-local"
              data-enso="secretary-todo-due-input"
              value={toDatetimeLocalValue(draft.dueAt)}
              onChange={(event) => {
                const ts = Date.parse(event.target.value);
                onChange({ ...draft, dueAt: Number.isNaN(ts) ? undefined : ts });
              }}
              className="w-full rounded-md border border-border bg-background px-2 py-1 text-[12px] outline-none"
            />
          )}
          {draft.dueAt !== undefined && (
            <p className="text-[11px] text-subtle-foreground">
              {t('Remind at {{time}}', { time: formatShortDue(draft.dueAt, locale) })}
            </p>
          )}
        </div>
      )}

      {draft.mode === 'event' && (
        <div className="flex flex-col gap-1.5">
          <div className="flex items-center gap-1.5">
            <select
              data-enso="secretary-todo-event-kind"
              value={draft.eventKind}
              onChange={(event) =>
                onChange({
                  ...draft,
                  eventKind: event.target.value as TodoEvent['kind'],
                  target: '',
                })
              }
              className="h-6 rounded-md border border-border bg-background px-1.5 text-[11.5px] text-foreground outline-none"
            >
              <option value="pr_merged">{t('PR merged')}</option>
              <option value="ci_passed">{t('CI passed')}</option>
              <option value="release">{t('Release')}</option>
              <option value="session_end">{t('Session ends')}</option>
            </select>
            {draft.eventKind === 'session_end' ? (
              <select
                data-enso="secretary-todo-event-session"
                value={draft.target}
                onChange={(event) => onChange({ ...draft, target: event.target.value })}
                className="h-6 min-w-0 flex-1 rounded-md border border-border bg-background px-1.5 text-[11.5px] text-foreground outline-none"
              >
                <option value="">{t('Select a session…')}</option>
                {runningSessions.map((s) => (
                  <option key={s.conversationId} value={s.conversationId}>
                    {s.title}
                  </option>
                ))}
              </select>
            ) : (
              <input
                data-enso="secretary-todo-event-target"
                value={draft.target}
                onChange={(event) => onChange({ ...draft, target: event.target.value })}
                placeholder={
                  draft.eventKind === 'release'
                    ? t('Tag (e.g. v0.3.15, or leave blank)')
                    : t('#123, owner/repo#123 or PR URL')
                }
                className="h-6 min-w-0 flex-1 rounded-md border border-border bg-background px-2 text-[11.5px] outline-none placeholder:text-subtle-foreground"
              />
            )}
          </div>
          {draft.eventKind !== 'session_end' && (
            <input
              data-enso="secretary-todo-event-repo"
              value={draft.repo}
              onChange={(event) => onChange({ ...draft, repo: event.target.value })}
              placeholder={t('Repository (owner/repo)')}
              className="h-6 w-full rounded-md border border-border bg-background px-2 text-[11.5px] outline-none placeholder:text-subtle-foreground"
            />
          )}
          {eventError && (
            <p
              data-enso="secretary-todo-when-error"
              role="alert"
              className="text-[11px] text-destructive"
            >
              {t(eventError)}
            </p>
          )}
          <div className="flex items-center gap-1.5 text-[11px] text-subtle-foreground">
            <span>{t('Latest deadline')}</span>
            <input
              type="datetime-local"
              value={toDatetimeLocalValue(draft.dueAt)}
              onChange={(event) => {
                const ts = Date.parse(event.target.value);
                onChange({ ...draft, dueAt: Number.isNaN(ts) ? undefined : ts });
              }}
              className="h-5 rounded border border-border bg-background px-1.5 text-[11px] text-foreground outline-none"
            />
          </div>
        </div>
      )}
    </div>
  );
}
