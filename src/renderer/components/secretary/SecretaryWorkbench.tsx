import { formatReminderClock, formatReminderTooltip } from '@shared/reminders';
import { queuedStartOf, queuePositions } from '@shared/secretary/queuedSession';
import { SECRETARY_TODO_DETAIL_MAX } from '@shared/secretary/tools';
import {
  NEEDS_YOU_RESULTS,
  type PendingDispatch,
  type SecretaryBoard,
  type SecretaryBoardTodo,
  type SecretaryTodoMutate,
  type TodoProblemCode,
} from '@shared/types/secretary';
import { formatRetryClock } from '@shared/upstreamRecovery';
import {
  ArrowUpRight,
  Bell,
  CheckCircle2,
  ChevronRight,
  Clock,
  Coffee,
  HelpCircle,
  Info,
  Pencil,
  Plus,
  Send,
  ShieldAlert,
  Sparkles,
  Trash2,
  Undo2,
  Zap,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ApprovalBar } from '@/components/chat/ApprovalBar';
import { AskBar } from '@/components/chat/AskBar';
import { QueuedSessionButtons } from '@/components/chat/QueuedSessionCard';
import { HOVER_ROW_CLASS, HoverActions } from '@/components/ui/hover-actions';
import { addToast } from '@/components/ui/toast';
import { useI18n } from '@/i18n';
import { formatClock, formatRelativeTime } from '@/lib/time';
import { setUnsentDraft } from '@/lib/unsentDraft';
import { cn } from '@/lib/utils';
import { useSecretaryStore } from '@/stores/secretary';
import { openSessionFromSecretary } from '@/stores/secretaryReturn';
import { openSessionPeek } from '@/stores/sessionPeek';
import { useSessionsStore } from '@/stores/sessions';
import { DependencyNote } from './SecretaryDependencyLinks';
import { SecretaryFace } from './SecretaryFace';
import { SecretaryProposalRow } from './SecretaryProposalRow';
import { RunningCards } from './SecretaryRunningList';
import { type SecretarySessionCard, sessionFeed } from './secretaryDigest';
import {
  buildWhenPayload,
  formatShortDue,
  initialWhenDraft,
  type TodoWhenDraft,
  TodoWhenPicker,
  whenDraftError,
} from './TodoWhenPicker';
import { useSecretaryFace } from './useSecretaryFace';

function mutateTodo(request: SecretaryTodoMutate, secretaryId?: string): void {
  void window.electronAPI.secretary.mutateTodo(request, secretaryId);
}

const ACTION_CLASS =
  'flex size-5 shrink-0 items-center justify-center rounded-[5px] text-muted-foreground transition-colors hover:bg-muted hover:text-foreground';

/** 触屏常显的待办操作排进行内占位，标题在按钮前截断，不再伸到按钮和蒙版下面 */
const TODO_TOUCH_ACTIONS_CLASS =
  '[@media(hover:none)]:static [@media(hover:none)]:shrink-0 [@media(hover:none)]:bg-none [@media(hover:none)]:pl-0';

const SESSION_STATE_LABEL = {
  running: 'Running',
  waiting: 'Waiting for you',
  idle: 'Idle',
  error: 'Failed',
  'not-started': 'Not started',
  gone: 'The session was deleted',
  queued: 'Queued',
} as const;

function todoStateText(
  todo: SecretaryBoardTodo,
  conversations: Record<string, unknown>,
  t: (key: string, params?: Record<string, string | number>) => string
): string {
  if (todo.pendingReminder) {
    return t('Waiting for reminder · {{time}}', {
      time: formatReminderClock(todo.pendingReminder.dueAt),
    });
  }
  if (!todo.sessionState) return '';
  if (todo.sessionState !== 'queued') return t(SESSION_STATE_LABEL[todo.sessionState]);
  const row = todo.conversationId ? conversations[todo.conversationId] : undefined;
  const failed = queuedStartOf(row)?.failed?.error;
  if (failed) return `${t('Queued')} · ${failed}`;
  const position = todo.conversationId
    ? queuePositions(conversations).get(todo.conversationId)
    : undefined;
  return position ? t('Queued · #{{n}}', { n: position }) : t('Queued');
}

const PROBLEM_LABEL: Record<TodoProblemCode, string> = {
  failed: 'The session failed',
  stopped: 'The session was stopped',
  deleted: 'The session was deleted',
};

const PENDING_PROBLEM_LABELS: Record<NonNullable<PendingDispatch['problem']>, string> = {
  'dependency-failed': 'A dependency failed',
  'dependency-stopped': 'A dependency was stopped',
  'dependency-deleted': 'A dependency was deleted',
  'dispatch-failed': 'The dispatch could not start',
  cancelled: 'The dispatch was cancelled',
};

/** 等依赖的派发出问题：没有会话可打开，只说明原因并可忽略 */
function PendingProblemCard({ pending }: { pending: PendingDispatch }) {
  const { t } = useI18n();
  const title = pending.draft.title?.trim() || pending.draft.prompt.split('\n')[0]?.trim() || '';
  return (
    <div
      data-enso="secretary-pending-problem"
      data-problem={pending.problem ?? 'dispatch-failed'}
      className="rounded-xl border border-warning/40 bg-warning/5 px-3 py-2.5"
    >
      <div className="flex items-center gap-1.5 text-[11.5px] font-medium text-warning">
        <ShieldAlert className="size-3.5 shrink-0" />
        <span className="min-w-0 flex-1 truncate">
          {t(PENDING_PROBLEM_LABELS[pending.problem ?? 'dispatch-failed'])}
        </span>
      </div>
      <p className="mt-1 text-[13px] font-medium">{title}</p>
      <p className="mt-0.5 text-[12px] text-muted-foreground">
        <DependencyNote template="Waited for {{ids}}" ids={pending.after} />
      </p>
      {pending.status === 'failed' && (
        <div className="mt-2 flex items-center gap-1.5">
          <button
            type="button"
            data-enso="secretary-dismiss-pending"
            onClick={() => void window.electronAPI.secretary.dismissPending(pending.id)}
            className="rounded-md px-2.5 py-1 text-[12px] text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          >
            {t('Ignore')}
          </button>
        </div>
      )}
    </div>
  );
}

/** 等用户决定的待办卡：进「需要你处理」，支持选项按钮一键拍板或自由回复 */
function TodoDecisionCard({
  todo,
  secretaryId,
}: {
  todo: SecretaryBoardTodo;
  secretaryId?: string;
}) {
  const { t, locale } = useI18n();
  const [replying, setReplying] = useState(false);
  const [customReply, setCustomReply] = useState('');
  const waitingOn = todo.waitingOn;
  if (!waitingOn) return null;

  const submitAnswer = (answer: string) => {
    const trimmed = answer.trim();
    if (!trimmed) return;
    // 失败（手机上已答、待办已关）时留住输入并提示，别让用户以为已经答了
    void window.electronAPI.secretary
      .mutateTodo({ action: 'answer', todoId: todo.id, answer: trimmed }, secretaryId)
      .then((result) => {
        if (result.ok) {
          setReplying(false);
          setCustomReply('');
          return;
        }
        addToast({ type: 'error', title: t('Reply failed'), description: result.error });
      });
  };

  return (
    <div
      data-enso="secretary-todo-decision"
      data-todo-id={todo.id}
      data-forced={waitingOn.forced}
      className="rounded-xl border border-brand/30 bg-brand/[0.04] px-3 py-2.5"
    >
      <div className="flex items-center gap-1.5 text-[11.5px] font-medium text-foreground">
        <HelpCircle className="size-3.5 shrink-0 text-brand" />
        <span className="min-w-0 flex-1 truncate">{t('To-do · Needs your decision')}</span>
        <span className="shrink-0 font-normal text-subtle-foreground">
          {formatRelativeTime(waitingOn.askedAt, locale)}
        </span>
      </div>
      {waitingOn.forced === 'defer-limit' && (
        <span
          data-enso="secretary-todo-forced-badge"
          className="mt-1 inline-flex items-center gap-1 rounded-full bg-warning/12 px-2 py-0.5 text-[11px] font-medium text-warning"
        >
          <Bell className="size-3 shrink-0" />
          {t('Deferred twice · escalated and notified')}
        </span>
      )}
      <p className="mt-1 text-[13px] font-medium leading-snug break-words">{todo.text}</p>
      <p className="mt-1 text-[12px] leading-relaxed text-foreground/90 whitespace-pre-wrap break-words">
        {waitingOn.question}
      </p>
      {replying ? (
        <div className="mt-2 flex flex-col gap-1.5 rounded-lg border border-border bg-background px-2.5 py-2">
          <input
            // biome-ignore lint/a11y/noAutofocus: 点开自定义回复就是要输入
            autoFocus
            data-enso="secretary-todo-answer-input"
            value={customReply}
            placeholder={t('Reply to secretary…')}
            onChange={(event) => setCustomReply(event.target.value)}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing) return;
              if (event.key === 'Escape') setReplying(false);
              if (event.key === 'Enter') submitAnswer(customReply);
            }}
            className="w-full bg-transparent text-[12.5px] outline-none"
          />
          <div className="flex items-center justify-end gap-1.5">
            <button
              type="button"
              onClick={() => setReplying(false)}
              className="rounded px-2 py-0.5 text-[11.5px] text-muted-foreground hover:bg-muted hover:text-foreground"
            >
              {t('Cancel')}
            </button>
            <button
              type="button"
              data-enso="secretary-todo-answer-submit"
              disabled={!customReply.trim()}
              onClick={() => submitAnswer(customReply)}
              className="rounded bg-primary px-2 py-0.5 text-[11.5px] text-primary-foreground hover:bg-primary/90 disabled:opacity-40"
            >
              {t('Reply')}
            </button>
          </div>
        </div>
      ) : (
        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          {(waitingOn.options ?? []).map((option, idx) => (
            <button
              key={option}
              type="button"
              data-enso="secretary-todo-answer-option"
              onClick={() => submitAnswer(option)}
              className={cn(
                'rounded-md border px-2.5 py-1 text-[12px] transition-colors',
                idx === 0 && waitingOn.forced === 'defer-limit'
                  ? 'border-brand/45 bg-background font-medium text-foreground hover:bg-muted'
                  : 'border-border bg-background text-foreground hover:bg-muted'
              )}
            >
              {option}
            </button>
          ))}
          <button
            type="button"
            data-enso="secretary-todo-answer-other"
            onClick={() => setReplying(true)}
            className="rounded-md px-2 py-1 text-[12px] text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          >
            {waitingOn.options && waitingOn.options.length > 0 ? t('Other reply…') : t('Reply…')}
          </button>
          <button
            type="button"
            data-enso="secretary-todo-release-wait"
            onClick={() =>
              mutateTodo({ action: 'update', todoId: todo.id, waitingOn: null }, secretaryId)
            }
            className="ml-auto rounded-md px-2 py-1 text-[12px] text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          >
            {t('Back to to-do')}
          </button>
        </div>
      )}
    </div>
  );
}

/** 等你拍板的会话卡：只留标题、一句话摘要/待决项与直接动作，细节交由 Peek 或会话承载 */
function AttentionCard({
  card,
  onDismiss,
}: {
  card: SecretarySessionCard;
  onDismiss: (conversationId: string) => void;
}) {
  const { t, locale } = useI18n();
  const face = useSecretaryFace(card.conversationId);
  const approvals = useSessionsStore((s) => s.conversations[card.conversationId]?.pendingApprovals);
  const asks = useSessionsStore((s) => s.conversations[card.conversationId]?.pendingAsks);
  const [stopping, setStopping] = useState(false);
  const stop = () => {
    setStopping(true);
    void window.electronAPI.agent
      .abort(card.conversationId, { stopSubagents: true, cancelReminders: true })
      .finally(() => setStopping(false));
  };
  // 实时审批与提问由会话状态决定，清结果不会让它消失，所以只在原因是结果时给「知道了」
  const dismissible =
    card.state !== 'waiting' &&
    card.result !== undefined &&
    (NEEDS_YOU_RESULTS.has(card.result) ||
      card.result === 'goal-complete' ||
      card.result === 'goal-blocked');
  const feed = sessionFeed(card);
  const decisionNeeds =
    card.state !== 'waiting' &&
    card.result === 'goal-complete' &&
    card.needsUser &&
    card.needsUser.length > 0
      ? card.needsUser
      : undefined;

  return (
    <div
      data-enso="secretary-card"
      data-kind="session"
      data-state={card.state}
      data-tone={decisionNeeds ? 'decision' : undefined}
      className={cn(
        'rounded-xl border px-3 py-2.5',
        decisionNeeds ? 'border-brand/30 bg-brand/[0.04]' : 'border-warning/40 bg-warning/5'
      )}
    >
      <div
        className={cn(
          'flex items-center gap-1.5 text-[11.5px] font-medium',
          decisionNeeds ? 'text-foreground' : 'text-warning'
        )}
      >
        {face && (
          <SecretaryFace
            name={face.name}
            color={face.color}
            image={face.image}
            enso="secretary-card-avatar"
            className="size-4 rounded-[5px] text-[9px]"
          />
        )}
        {decisionNeeds ? (
          <CheckCircle2 className="size-3.5 shrink-0 text-success" />
        ) : (
          <ShieldAlert className="size-3.5 shrink-0" />
        )}
        <span className="min-w-0 flex-1 truncate">{t(feed.label)}</span>
        <span className="shrink-0 font-normal text-subtle-foreground">
          {formatRelativeTime(feed.at, locale)}
        </span>
      </div>
      <div className="mt-1 flex items-start justify-between gap-2">
        <p className="min-w-0 flex-1 text-[13px] font-medium leading-snug">{card.title}</p>
        <button
          type="button"
          title={t('Open session')}
          aria-label={t('Open session')}
          onClick={() => openSessionPeek(card.conversationId)}
          className={ACTION_CLASS}
        >
          <ArrowUpRight className="size-3.5" />
        </button>
      </div>
      {decisionNeeds && (
        <div className="mt-1 flex flex-col gap-1 text-[12px]">
          {card.summary && (
            <p
              data-enso="secretary-card-needs-user-summary"
              title={card.summary}
              className="line-clamp-1 break-words text-muted-foreground"
            >
              {card.summary}
            </p>
          )}
          <ul
            data-enso="secretary-card-needs-user"
            className="flex flex-col gap-0.5 text-foreground/90"
          >
            {decisionNeeds.map((item, index) => {
              const answered = card.needsUserAnswers?.find((entry) => entry.index === index);
              return (
                <li
                  key={item}
                  data-enso="secretary-card-needs-user-item"
                  data-answered={answered ? 'true' : undefined}
                  title={item}
                  className="break-words"
                >
                  <span
                    className={cn('line-clamp-2', answered && 'text-muted-foreground line-through')}
                  >
                    {t('Needs you: {{item}}', { item })}
                  </span>
                  {answered && (
                    <span
                      data-enso="secretary-card-needs-user-answer"
                      title={answered.answer}
                      className="line-clamp-1 text-success"
                    >
                      {t('Answered: {{answer}}', { answer: answered.answer })}
                    </span>
                  )}
                </li>
              );
            })}
          </ul>
        </div>
      )}
      {(card.state === 'queued' || card.queueFailed) && (
        <div className="mt-2 flex flex-col gap-1.5">
          <p data-enso="secretary-queued-card" className="text-[12.5px] text-orange-600">
            {card.queueFailed
              ? `${t('Queued')} · ${card.queueFailed}`
              : card.queuePosition
                ? t('Queued · #{{n}}', { n: card.queuePosition })
                : t('Queued')}
          </p>
          <QueuedSessionButtons
            conversationId={card.conversationId}
            failed={Boolean(card.queueFailed)}
          />
        </div>
      )}
      {approvals && approvals.length > 0 && (
        <div className="mt-2">
          <ApprovalBar
            approvals={approvals}
            onRespond={(requestId, decision) =>
              void window.electronAPI.agent.respondApproval(
                card.conversationId,
                requestId,
                decision
              )
            }
          />
        </div>
      )}
      {asks && asks.length > 0 && (
        <div className="mt-2">
          <AskBar
            asks={asks}
            autoFocus={false}
            onAnswer={(requestId, answer) =>
              void window.electronAPI.agent.respondAsk(card.conversationId, requestId, answer)
            }
          />
        </div>
      )}
      <div className="mt-2 flex items-center gap-1.5">
        <button
          type="button"
          data-enso="secretary-card-open"
          onClick={() => openSessionFromSecretary(card.conversationId)}
          className="rounded-md bg-primary px-2.5 py-1 text-[12px] text-primary-foreground transition-colors hover:bg-primary/90"
        >
          {t('Open session')}
        </button>
        {dismissible && (
          <button
            type="button"
            data-enso="secretary-dismiss-result"
            onClick={() => onDismiss(card.conversationId)}
            className="rounded-md px-2.5 py-1 text-[12px] text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          >
            {t('Got it')}
          </button>
        )}
        {card.state === 'running' && (
          <button
            type="button"
            disabled={stopping}
            onClick={stop}
            className="rounded-md px-2.5 py-1 text-[12px] text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:opacity-50"
          >
            {t('Stop')}
          </button>
        )}
        {card.projectName && (
          <span className="ml-auto truncate text-[11px] text-subtle-foreground">
            {card.projectName}
          </span>
        )}
      </div>
    </div>
  );
}

/** 旧待办没有 detail 字段且单行过长时，超过该长度默认折叠为一行、点击原地展开 */
const LEGACY_LONG_TEXT_THRESHOLD = 36;

function todoDisplay(todo: Pick<SecretaryBoardTodo, 'text' | 'detail'>): {
  title: string;
  detail?: string;
  expandable: boolean;
} {
  const explicitDetail = todo.detail?.trim();
  const rawText = todo.text.trim();
  if (explicitDetail) {
    return { title: rawText, detail: explicitDetail, expandable: true };
  }
  const lines = rawText.split('\n');
  if (lines.length > 1) {
    const firstIndex = lines.findIndex((line) => line.trim().length > 0);
    const title = firstIndex >= 0 ? lines[firstIndex].trim() : rawText;
    const rest = lines
      .slice(firstIndex + 1)
      .join('\n')
      .trim();
    if (rest) return { title, detail: rest, expandable: true };
  }
  return {
    title: rawText,
    expandable: rawText.length > LEGACY_LONG_TEXT_THRESHOLD,
  };
}

function formatTriageDate(ts: number): string {
  const date = new Date(ts);
  return `${date.getMonth() + 1}/${String(date.getDate()).padStart(2, '0')}`;
}

function TodoRow({
  todo,
  secretaryId,
  runningSessions,
}: {
  todo: SecretaryBoardTodo;
  secretaryId?: string;
  runningSessions?: readonly { conversationId: string; title: string }[];
}) {
  const { t, locale } = useI18n();
  const conversations = useSessionsStore((state) => state.conversations);
  const [expanded, setExpanded] = useState(false);
  const [draft, setDraft] = useState<{
    title: string;
    detail: string;
    when: TodoWhenDraft;
    whenTouched: boolean;
    showWhen: boolean;
  } | null>(null);
  const draftHolder = useRef(Symbol('secretary-todo-edit'));
  const hasEditDraft = draft !== null && (draft.title.trim() !== '' || draft.detail.trim() !== '');
  useEffect(() => setUnsentDraft(draftHolder.current, hasEditDraft), [hasEditDraft]);
  useEffect(() => () => setUnsentDraft(draftHolder.current, false), []);
  const phase = todo.phase ?? 'todo';
  const display = todoDisplay(todo);
  // 会话已删也打开弹窗：由弹窗说明原因，而不是一个点不动的按钮
  const openable = Boolean(todo.conversationId);
  const whenError = draft?.showWhen ? whenDraftError(draft.when) : null;

  const saveEdit = () => {
    if (!draft || whenError) return;
    const nextTitle = draft.title.trim();
    const nextDetail = draft.detail.trim();
    const prevDetail = todo.detail?.trim() ?? '';
    if (nextTitle) {
      const whenPatch: { dueAt?: number | null; waitFor?: SecretaryBoardTodo['waitFor'] | null } =
        {};
      if (!draft.showWhen) {
        // 收起条件 = 不要条件：编辑器打开时带着的条件要显式清掉，原本没有就什么都不发
        if (initialWhenDraft(todo).mode !== 'none') {
          whenPatch.dueAt = null;
          whenPatch.waitFor = null;
        }
      } else if (draft.whenTouched) {
        const built = buildWhenPayload(draft.when, Date.now());
        whenPatch.dueAt = built.dueAt ?? null;
        whenPatch.waitFor = built.waitFor ?? null;
      }
      mutateTodo(
        {
          action: 'update',
          todoId: todo.id,
          text: nextTitle,
          ...(nextDetail !== prevDetail ? { detail: nextDetail || null } : {}),
          ...whenPatch,
        },
        secretaryId
      );
    }
    setDraft(null);
  };

  if (draft !== null) {
    return (
      <div
        data-enso="secretary-todo-editor"
        className="flex flex-col gap-1.5 rounded-lg border border-border px-2.5 py-2"
      >
        <input
          // biome-ignore lint/a11y/noAutofocus: 点编辑就是要改这条
          autoFocus
          data-enso="secretary-todo-edit-title"
          value={draft.title}
          placeholder={t('Add a to-do')}
          onChange={(event) => setDraft({ ...draft, title: event.target.value })}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return;
            if (event.key === 'Escape') setDraft(null);
            if (event.key === 'Enter') saveEdit();
          }}
          className="w-full bg-transparent text-[13px] outline-none"
        />
        <textarea
          data-enso="secretary-todo-edit-detail"
          rows={2}
          maxLength={SECRETARY_TODO_DETAIL_MAX}
          value={draft.detail}
          placeholder={t('Details (optional)')}
          onChange={(event) => setDraft({ ...draft, detail: event.target.value })}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return;
            if (event.key === 'Escape') setDraft(null);
            if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) saveEdit();
          }}
          className="w-full resize-none border-t border-border/60 bg-transparent pt-1.5 text-[12px] leading-relaxed text-muted-foreground outline-none placeholder:text-subtle-foreground"
        />
        {draft.showWhen && (
          <TodoWhenPicker
            draft={draft.when}
            runningSessions={runningSessions}
            onChange={(when) => setDraft({ ...draft, when, whenTouched: true })}
          />
        )}
        <div className="flex items-center justify-between gap-1.5">
          <button
            type="button"
            data-enso="secretary-todo-edit-when-toggle"
            onClick={() =>
              setDraft({
                ...draft,
                showWhen: !draft.showWhen,
                when:
                  !draft.showWhen && draft.when.mode === 'none'
                    ? { ...draft.when, mode: 'time' }
                    : draft.when,
              })
            }
            className="text-[11.5px] text-subtle-foreground transition-colors hover:text-foreground"
          >
            {draft.showWhen ? t('Hide schedule') : `+ ${t('When to handle')}`}
          </button>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              data-enso="secretary-todo-edit-cancel"
              onClick={() => setDraft(null)}
              className="rounded px-2 py-0.5 text-[11.5px] text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
            >
              {t('Cancel')}
            </button>
            <button
              type="button"
              data-enso="secretary-todo-edit-save"
              disabled={!draft.title.trim() || whenError !== null}
              onClick={saveEdit}
              className="rounded bg-primary px-2 py-0.5 text-[11.5px] text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-40"
            >
              {t('Save')}
            </button>
          </div>
        </div>
      </div>
    );
  }
  const triageActor =
    todo.lastTriage?.by === 'user'
      ? t('You')
      : todo.lastTriage?.by === 'system'
        ? t('System')
        : t('Secretary');

  return (
    <div
      data-enso="secretary-todo"
      data-phase={phase}
      data-session={todo.conversationId}
      className={cn(HOVER_ROW_CLASS, 'flex items-start gap-2.5 rounded-lg px-2 py-1.5')}
    >
      <button
        type="button"
        data-enso="secretary-todo-done"
        aria-label={t('Mark done')}
        onClick={() => mutateTodo({ action: 'update', todoId: todo.id, done: true }, secretaryId)}
        className={cn(
          'mt-[3px] size-3.5 shrink-0 rounded-full border-[1.5px] transition-colors hover:border-success hover:bg-success/20',
          phase === 'problem' ? 'border-destructive/60' : 'border-foreground/30'
        )}
      />
      <div className="min-w-0 flex-1">
        {display.expandable ? (
          <button
            type="button"
            data-enso="secretary-todo-toggle"
            aria-expanded={expanded}
            onClick={() => setExpanded((value) => !value)}
            className="group/todo flex w-full items-start gap-1 text-left"
          >
            <span
              className={cn(
                'min-w-0 flex-1 text-[13px] leading-snug break-words',
                !expanded && 'line-clamp-1'
              )}
            >
              {display.title}
            </span>
            <ChevronRight
              aria-hidden
              className={cn(
                'mt-[3px] size-3 shrink-0 text-subtle-foreground transition-transform group-hover/todo:text-foreground',
                expanded && 'rotate-90'
              )}
            />
          </button>
        ) : (
          <p className="text-[13px] leading-snug break-words">{display.title}</p>
        )}
        {expanded && display.detail && (
          <p
            data-enso="secretary-todo-detail"
            className="mt-1 rounded-md bg-muted/50 px-2 py-1.5 text-[12px] leading-relaxed whitespace-pre-wrap break-words text-muted-foreground"
          >
            {display.detail}
          </p>
        )}
        {phase === 'problem' && todo.problem && (
          <p data-enso="secretary-todo-problem" className="mt-0.5 text-[11.5px] text-destructive">
            {t(PROBLEM_LABEL[todo.problem])}
          </p>
        )}
        {phase !== 'todo' && (
          <button
            type="button"
            data-enso="secretary-todo-session"
            disabled={!openable}
            title={
              todo.pendingReminder
                ? formatReminderTooltip(todo.pendingReminder, Date.now(), t)
                : undefined
            }
            onClick={() => {
              if (todo.conversationId) openSessionPeek(todo.conversationId);
            }}
            className="mt-0.5 block max-w-full truncate text-left text-[11.5px] text-muted-foreground hover:text-foreground disabled:cursor-default"
          >
            {todo.sessionTitle || t('Open session')}
            {todo.sessionState || todo.pendingReminder
              ? ` · ${todoStateText(todo, conversations, t)}`
              : ''}
          </button>
        )}
        {/* 条件行：已触发 > 等事件 > 已到点 > 未来 dueAt > 7 天未动弱提示 */}
        {todo.firedAt !== undefined ? (
          <p
            data-enso="secretary-todo-fired"
            className="mt-0.5 flex items-center gap-1 truncate text-[11.5px] text-muted-foreground"
          >
            <CheckCircle2 className="size-3 shrink-0 text-success" />
            <span className="truncate">
              {todo.firedText ? `${todo.firedText} · ` : ''}
              {t('Waiting for secretary')}
            </span>
          </p>
        ) : todo.waitFor ? (
          <p
            data-enso="secretary-todo-wait"
            className="mt-0.5 flex items-center gap-1 truncate text-[11.5px] text-subtle-foreground"
          >
            <Zap className="size-3 shrink-0" />
            <span className="truncate">
              {todo.waitFor.text}
              {todo.dueAt !== undefined
                ? ` · ${t('Latest {{time}}', { time: formatShortDue(todo.dueAt, locale) })}`
                : ''}
              {todo.triggerError ? ` · ${todo.triggerError}` : ''}
            </span>
          </p>
        ) : todo.overdue && todo.dueAt !== undefined ? (
          <p
            data-enso="secretary-todo-overdue"
            className="mt-0.5 flex items-center gap-1 truncate text-[11.5px] text-warning"
          >
            <Clock className="size-3 shrink-0" />
            <span className="truncate">
              {t('Due ({{time}}) · queued for sweep', {
                time: formatRelativeTime(todo.dueAt, locale),
              })}
            </span>
          </p>
        ) : todo.dueAt !== undefined ? (
          <p className="mt-0.5 flex items-center gap-1 text-[11.5px] text-subtle-foreground">
            <Clock className="size-3 shrink-0" />
            <span>{formatRelativeTime(todo.dueAt, locale)}</span>
          </p>
        ) : (todo.idleDays ?? 0) >= 7 ? (
          <p
            data-enso="secretary-todo-idle"
            className="mt-0.5 truncate text-[11.5px] text-subtle-foreground"
          >
            {t('{{n}}d idle · handled at next sweep', { n: todo.idleDays ?? 7 })}
          </p>
        ) : null}
        {todo.lastTriage && (
          <p
            data-enso="secretary-todo-triage"
            title={`${triageActor} ${formatTriageDate(todo.lastTriage.at)}：${todo.lastTriage.note}`}
            className="mt-0.5 truncate text-[11.5px] text-subtle-foreground"
          >
            <span className="text-muted-foreground">
              {triageActor} {formatTriageDate(todo.lastTriage.at)}：
            </span>
            {todo.lastTriage.note}
          </p>
        )}
      </div>
      <HoverActions className={TODO_TOUCH_ACTIONS_CLASS}>
        {phase === 'todo' ? (
          <button
            type="button"
            data-enso="secretary-todo-dispatch"
            title={t('Dispatch')}
            aria-label={t('Dispatch')}
            onClick={() => mutateTodo({ action: 'dispatch', todoId: todo.id }, secretaryId)}
            className={ACTION_CLASS}
          >
            <Send className="h-3.5 w-3.5" />
          </button>
        ) : (
          <button
            type="button"
            data-enso="secretary-todo-reopen"
            title={t('Back to to-do')}
            aria-label={t('Back to to-do')}
            onClick={() => mutateTodo({ action: 'reopen', todoId: todo.id }, secretaryId)}
            className={ACTION_CLASS}
          >
            <Undo2 className="h-3.5 w-3.5" />
          </button>
        )}
        <button
          type="button"
          title={t('Edit')}
          aria-label={t('Edit')}
          onClick={() => {
            const init = initialWhenDraft(todo);
            setDraft({
              title: display.title,
              detail: display.detail ?? '',
              when: init,
              whenTouched: false,
              showWhen: init.mode !== 'none',
            });
          }}
          className={ACTION_CLASS}
        >
          <Pencil className="h-3.5 w-3.5" />
        </button>
        <button
          type="button"
          title={t('Delete')}
          aria-label={t('Delete')}
          onClick={() => mutateTodo({ action: 'remove', todoId: todo.id }, secretaryId)}
          className={ACTION_CLASS}
        >
          <Trash2 className="h-3.5 w-3.5" />
        </button>
      </HoverActions>
    </div>
  );
}

function TodoComposer({
  onClose,
  secretaryId,
  runningSessions,
}: {
  onClose: () => void;
  secretaryId?: string;
  runningSessions?: readonly { conversationId: string; title: string }[];
}) {
  const { t } = useI18n();
  const [text, setText] = useState('');
  const [detail, setDetail] = useState('');
  const [showDetail, setShowDetail] = useState(false);
  const [showWhen, setShowWhen] = useState(false);
  const [whenDraft, setWhenDraft] = useState<TodoWhenDraft>(() => initialWhenDraft());
  const whenError = showWhen ? whenDraftError(whenDraft) : null;
  const draftHolder = useRef(Symbol('secretary-todo-composer'));
  const hasDraft = text.trim() !== '' || detail.trim() !== '';
  useEffect(() => setUnsentDraft(draftHolder.current, hasDraft), [hasDraft]);
  useEffect(() => () => setUnsentDraft(draftHolder.current, false), []);

  const submit = () => {
    if (whenError) return;
    const trimmed = text.trim();
    const trimmedDetail = detail.trim();
    if (trimmed) {
      const whenPayload = showWhen ? buildWhenPayload(whenDraft, Date.now()) : {};
      mutateTodo(
        {
          action: 'add',
          text: trimmed,
          ...(trimmedDetail ? { detail: trimmedDetail } : {}),
          ...whenPayload,
        },
        secretaryId
      );
    }
    onClose();
  };
  const hasExit = showWhen && (whenDraft.dueAt !== undefined || whenDraft.target.trim().length > 0);
  return (
    <div
      data-enso="secretary-todo-composer"
      className="flex flex-col gap-1.5 rounded-lg border border-border px-2.5 py-2"
    >
      <input
        // biome-ignore lint/a11y/noAutofocus: 点了新增就是要输入
        autoFocus
        data-enso="secretary-todo-input"
        value={text}
        placeholder={t('Add a to-do')}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) return;
          if (event.key === 'Escape') onClose();
          if (event.key === 'Enter') submit();
        }}
        className="w-full bg-transparent text-[13px] outline-none"
      />
      {showDetail && (
        <textarea
          data-enso="secretary-todo-detail-input"
          rows={2}
          maxLength={SECRETARY_TODO_DETAIL_MAX}
          value={detail}
          placeholder={t('Details (optional)')}
          onChange={(event) => setDetail(event.target.value)}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return;
            if (event.key === 'Escape') onClose();
            if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) submit();
          }}
          className="w-full resize-none border-t border-border/60 bg-transparent pt-1.5 text-[12px] leading-relaxed text-muted-foreground outline-none placeholder:text-subtle-foreground"
        />
      )}
      {showWhen && (
        <TodoWhenPicker
          draft={whenDraft}
          runningSessions={runningSessions}
          onChange={setWhenDraft}
        />
      )}
      {text.trim().length > 0 && !hasExit && (
        <p className="flex items-start gap-1 text-[11px] leading-snug text-subtle-foreground">
          <Info className="mt-0.5 size-3 shrink-0" />
          <span>{t('No time or event needed — secretary handles it in the daily sweep.')}</span>
        </p>
      )}
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2.5">
          {!showDetail && (
            <button
              type="button"
              data-enso="secretary-todo-composer-detail-toggle"
              onClick={() => setShowDetail(true)}
              className="text-[11.5px] text-subtle-foreground transition-colors hover:text-foreground"
            >
              + {t('Add details')}
            </button>
          )}
          <button
            type="button"
            data-enso="secretary-todo-composer-when-toggle"
            onClick={() => {
              setShowWhen((prev) => !prev);
              if (!showWhen && whenDraft.mode === 'none') {
                setWhenDraft({ ...whenDraft, mode: 'time' });
              }
            }}
            className={cn(
              'text-[11.5px] transition-colors',
              showWhen ? 'text-foreground' : 'text-subtle-foreground hover:text-foreground'
            )}
          >
            {showWhen ? t('Hide schedule') : `+ ${t('When to handle')}`}
          </button>
        </div>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={onClose}
            className="rounded px-2 py-0.5 text-[11.5px] text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          >
            {t('Cancel')}
          </button>
          <button
            type="button"
            data-enso="secretary-todo-composer-save"
            disabled={!text.trim() || whenError !== null}
            onClick={submit}
            className="rounded bg-primary px-2 py-0.5 text-[11.5px] text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-40"
          >
            {t('Save')}
          </button>
        </div>
      </div>
    </div>
  );
}

function EmptyState({ name, onAdd }: { name: string; onAdd: () => void }) {
  const { t } = useI18n();
  return (
    <div
      data-enso="secretary-empty"
      className="flex flex-1 flex-col items-center justify-center gap-2 px-6 py-14 text-center"
    >
      <span className="flex size-11 items-center justify-center rounded-[14px] bg-muted text-subtle-foreground">
        <Coffee className="size-5" />
      </span>
      <p className="text-[13.5px] font-medium">{t('Nothing on your plate')}</p>
      <p className="text-[12px] text-muted-foreground">
        {t('Ask {{name}} for work in the chat, or note a to-do first', { name })}
      </p>
      <button
        type="button"
        onClick={onAdd}
        className="mt-2 flex items-center gap-1.5 rounded-md border border-border px-2.5 py-1 text-[12px] transition-colors hover:bg-muted"
      >
        <Plus className="size-3.5" />
        {t('Add a to-do')}
      </button>
    </div>
  );
}

/** 极简工作台：只保留「等你处理 / 进行中 / 待办」三块，去掉流水账与给 Agent 看的内部信息 */
export function SecretaryWorkbench({
  name,
  secretaryId,
  filterId = 'own',
}: {
  name: string;
  secretaryId?: string;
  filterId?: string;
}) {
  const { t, locale } = useI18n();
  const ownBoard = useSecretaryStore((s) =>
    secretaryId ? (s.states[secretaryId]?.board ?? s.secretary.board) : s.secretary.board
  );
  const upstreamHealth = useSessionsStore((s) => s.upstreamHealth) ?? [];
  const [sweeping, setSweeping] = useState(false);
  const [overviewBoards, setOverviewBoards] = useState<
    { secretaryId: string; name: string | null; board: SecretaryBoard }[] | null
  >(null);
  useEffect(() => {
    if (filterId === 'own') return;
    let alive = true;
    const load = () => {
      void window.electronAPI.secretary.overview().then((result) => {
        if (alive && result.ok) setOverviewBoards(result.boards);
      });
    };
    load();
    const off = window.electronAPI.secretary.onStateChanged(load);
    return () => {
      alive = false;
      off();
    };
  }, [filterId]);
  const sourceBoard: SecretaryBoard = useMemo(() => {
    if (filterId === 'own' || !overviewBoards) return ownBoard;
    const picked =
      filterId === 'all'
        ? overviewBoards
        : overviewBoards.filter((entry) => entry.secretaryId === filterId);
    const sweepPendingCount = picked.reduce(
      (sum, entry) => sum + (entry.board.sweepPendingCount ?? 0),
      0
    );
    return {
      needsYou: picked.flatMap((entry) => entry.board.needsYou),
      running: picked.flatMap((entry) => entry.board.running),
      todos: picked.flatMap((entry) => entry.board.todos),
      done: picked.flatMap((entry) => entry.board.done),
      ...(sweepPendingCount > 0 ? { sweepPendingCount } : {}),
    };
  }, [filterId, overviewBoards, ownBoard]);
  /** 点过「知道了」、新看板还没到的卡：先从「需要你」拿掉，Main 拒绝或调用失败再放回 */
  const [dismissed, setDismissed] = useState<ReadonlySet<string>>(() => new Set());
  const board: SecretaryBoard = useMemo(
    () =>
      dismissed.size === 0
        ? sourceBoard
        : {
            ...sourceBoard,
            needsYou: sourceBoard.needsYou.filter(
              (card) => card.kind !== 'session' || !dismissed.has(card.conversationId)
            ),
          },
    [sourceBoard, dismissed]
  );
  // 新看板里已经没有这张卡就是 Main 记上了；放掉标记，同一会话之后的新结果照常出现
  useEffect(() => {
    setDismissed((current) => {
      if (current.size === 0) return current;
      const live = new Set(
        sourceBoard.needsYou.flatMap((card) =>
          card.kind === 'session' ? [card.conversationId] : []
        )
      );
      const kept = [...current].filter((id) => live.has(id));
      return kept.length === current.size ? current : new Set(kept);
    });
  }, [sourceBoard]);
  // 状态推送会丢（弱网、手机切后台）：成功后自己重读一次看板，不只等推送
  const refreshBoard = () => {
    if (filterId === 'own') {
      void useSecretaryStore.getState().reload(secretaryId);
      return;
    }
    void window.electronAPI.secretary.overview().then(
      (result) => {
        if (result.ok) setOverviewBoards(result.boards);
      },
      () => undefined
    );
  };
  const dismissResult = (conversationId: string) => {
    const restore = (description: string) => {
      setDismissed((current) => {
        const next = new Set(current);
        next.delete(conversationId);
        return next;
      });
      addToast({ type: 'error', title: t('Operation failed'), description });
    };
    setDismissed((current) => new Set(current).add(conversationId));
    void window.electronAPI.secretary.dismissResult(conversationId).then(
      (result) => {
        if (result.ok) refreshBoard();
        else restore(result.error);
      },
      (error: unknown) => restore(String(error))
    );
  };
  /** 总览把多个秘书的看板摊平了：待办的操作要发给它所属的秘书，不是当前秘书 */
  const todoOwners = useMemo(() => {
    const owners = new Map<string, string>();
    if (filterId === 'own' || !overviewBoards) return owners;
    for (const entry of overviewBoards) {
      for (const todo of entry.board.todos) owners.set(todo.id, entry.secretaryId);
      for (const card of entry.board.needsYou) {
        if (card.kind === 'todo') owners.set(card.todo.id, entry.secretaryId);
      }
    }
    return owners;
  }, [filterId, overviewBoards]);
  const todoOwner = (todoId: string) => todoOwners.get(todoId) ?? secretaryId;

  const runningSessions = useMemo(
    () =>
      board.running.flatMap((card) =>
        card.kind === 'session'
          ? [{ conversationId: card.conversationId, title: card.title || card.conversationId }]
          : []
      ),
    [board.running]
  );

  const focusProposal = useSecretaryStore((s) => s.focusProposal);
  const [adding, setAdding] = useState(false);
  /** 深链定位过来的那张卡：滚到它并闪一下，2.4 秒后恢复 */
  const [highlight, setHighlight] = useState<string | null>(null);

  useEffect(() => {
    if (!focusProposal) return;
    setHighlight(focusProposal.proposalId);
    const node = document.querySelector(
      `[data-enso=secretary-proposal-focus][data-proposal-id="${focusProposal.proposalId}"]`
    );
    node?.scrollIntoView({ block: 'center', behavior: 'smooth' });
    // 定位只做一次：高亮收掉时把这个请求清掉，下次打开面板不会又跳回来
    const timer = setTimeout(() => {
      setHighlight(null);
      useSecretaryStore.getState().clearFocusProposal();
    }, 2_400);
    return () => clearTimeout(timer);
  }, [focusProposal]);

  // 已在「进行中」列表展示的派发待办不再重复铺在待办里；出问题、已触发、已到点和未派发合并成单一待办列表
  const runningIds = useMemo(
    () =>
      new Set(
        board.running.flatMap((card) => (card.kind === 'session' ? [card.conversationId] : []))
      ),
    [board.running]
  );
  const visibleTodos = useMemo(() => {
    const problem = board.todos.filter((todo) => todo.phase === 'problem');
    const detachedActive = board.todos.filter(
      (todo) =>
        todo.phase === 'active' && (!todo.conversationId || !runningIds.has(todo.conversationId))
    );
    const open = board.todos.filter((todo) => (todo.phase ?? 'todo') === 'todo');
    const fired = open.filter((todo) => todo.firedAt !== undefined);
    const overdue = open.filter((todo) => todo.firedAt === undefined && todo.overdue === true);
    const rest = open.filter((todo) => todo.firedAt === undefined && todo.overdue !== true);
    return [...problem, ...fired, ...overdue, ...detachedActive, ...rest];
  }, [board.todos, runningIds]);

  const empty =
    board.needsYou.length + board.running.length + visibleTodos.length === 0 &&
    upstreamHealth.length === 0;

  if (empty) {
    return adding ? (
      <div className="px-3 py-3">
        <TodoComposer
          onClose={() => setAdding(false)}
          secretaryId={secretaryId}
          runningSessions={runningSessions}
        />
      </div>
    ) : (
      <EmptyState name={name} onAdd={() => setAdding(true)} />
    );
  }

  const triggerSweepNow = () => {
    setSweeping(true);
    void window.electronAPI.secretary
      .mutateTodo({ action: 'sweepNow' }, secretaryId)
      .then(
        (result) => {
          if (!result.ok) {
            addToast({ type: 'error', title: t('Sweep failed'), description: result.error });
          } else if (result.triggered === false) {
            addToast({ type: 'info', title: t('Nothing needs a sweep right now') });
          }
        },
        (error: unknown) => {
          addToast({ type: 'error', title: t('Sweep failed'), description: String(error) });
        }
      )
      .finally(() => {
        setTimeout(() => setSweeping(false), 1500);
      });
  };

  return (
    <div data-enso="secretary-workbench" className="flex flex-col gap-4 px-3 py-3">
      {upstreamHealth.length > 0 && (
        <div
          data-enso="secretary-upstream-health"
          className="flex flex-col gap-1 rounded-lg border border-amber-500/30 bg-amber-500/10 px-2.5 py-2 text-[12px] text-amber-700 dark:text-amber-300"
        >
          {upstreamHealth.map((item) => (
            <div key={item.provider} className="flex items-center justify-between gap-2">
              <span className="min-w-0 truncate">
                {t('Upstream unavailable ({{provider}}), retrying automatically', {
                  provider: item.providerName ?? item.provider,
                })}
              </span>
              {item.nextProbeAt && (
                <span className="shrink-0 font-mono text-[11px] tabular-nums">
                  {formatRetryClock(item.nextProbeAt)}
                </span>
              )}
            </div>
          ))}
        </div>
      )}
      {board.needsYou.length > 0 && (
        <section data-enso="secretary-needs-you" className="flex flex-col gap-2">
          <h3 className="px-1 text-[12px] font-medium text-warning">
            {t('Waiting on you')}
            <span className="ml-1 tabular-nums">{board.needsYou.length}</span>
          </h3>
          {board.needsYou.map((card) =>
            card.kind === 'proposal' ? (
              <div
                key={card.proposal.id}
                data-enso="secretary-proposal-focus"
                data-proposal-id={card.proposal.id}
                className={cn(
                  'rounded-lg transition-shadow',
                  highlight === card.proposal.id && 'ring-2 ring-warning'
                )}
              >
                <SecretaryProposalRow proposalId={card.proposal.id} prominent />
              </div>
            ) : card.kind === 'pending' ? (
              <PendingProblemCard key={card.pending.id} pending={card.pending} />
            ) : card.kind === 'todo' ? (
              <TodoDecisionCard
                key={card.todo.id}
                todo={card.todo}
                secretaryId={todoOwner(card.todo.id)}
              />
            ) : (
              <AttentionCard key={card.conversationId} card={card} onDismiss={dismissResult} />
            )
          )}
        </section>
      )}
      {board.running.length > 0 && (
        <section data-enso="secretary-workbench-running" className="flex flex-col gap-0.5">
          <h3 className="px-1 pb-0.5 text-[12px] text-subtle-foreground">
            {t('In progress')}
            <span className="ml-1 tabular-nums">{board.running.length}</span>
          </h3>
          <RunningCards running={board.running} />
        </section>
      )}
      <section data-enso="secretary-todos" className="flex flex-col gap-0.5">
        <div className="flex items-center justify-between px-1 pb-0.5">
          <h3 className="text-[12px] text-subtle-foreground">
            {t('To do')}
            {visibleTodos.length > 0 && (
              <span className="ml-1 tabular-nums">{visibleTodos.length}</span>
            )}
          </h3>
          {!adding && (
            <button
              type="button"
              data-enso="secretary-todo-add"
              onClick={() => setAdding(true)}
              className="inline-flex items-center gap-0.5 rounded px-1 py-0.5 text-[11.5px] text-subtle-foreground transition-colors hover:bg-muted hover:text-foreground"
            >
              <Plus className="size-3" />
              {t('Add a to-do')}
            </button>
          )}
        </div>
        {filterId === 'own' && (board.sweepPendingCount ?? 0) > 0 && (
          <div
            data-enso="secretary-todo-hygiene"
            className="mb-1 flex items-center justify-between gap-2 rounded-lg bg-muted/70 px-2.5 py-1.5 text-[11.5px] text-muted-foreground"
          >
            <span className="flex min-w-0 items-center gap-1.5 truncate">
              <Sparkles className="size-3 shrink-0 text-subtle-foreground" />
              <span className="truncate">
                {board.nextSweepAt !== undefined
                  ? t('{{n}} for secretary · next sweep {{time}}', {
                      n: board.sweepPendingCount ?? 0,
                      time: formatClock(board.nextSweepAt, locale),
                    })
                  : t('{{n}} for secretary', { n: board.sweepPendingCount ?? 0 })}
              </span>
            </span>
            <button
              type="button"
              data-enso="secretary-todo-sweep-now"
              disabled={sweeping}
              onClick={triggerSweepNow}
              className="shrink-0 rounded-md border border-border bg-background px-2 py-0.5 text-[11.5px] font-medium text-foreground shadow-xs transition-colors hover:bg-muted disabled:opacity-50"
            >
              {sweeping ? t('Sweeping…') : t('Sweep now')}
            </button>
          </div>
        )}
        {adding && (
          <TodoComposer
            onClose={() => setAdding(false)}
            secretaryId={secretaryId}
            runningSessions={runningSessions}
          />
        )}
        {visibleTodos.map((todo) => (
          <TodoRow
            key={todo.id}
            todo={todo}
            secretaryId={todoOwner(todo.id)}
            runningSessions={runningSessions}
          />
        ))}
      </section>
    </div>
  );
}
