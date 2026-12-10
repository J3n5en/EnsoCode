import {
  formatReminderClock,
  formatReminderInterval,
  formatReminderRemaining,
  parseReminderDelay,
  REMINDER_DRAFT_ERRORS,
  REMINDER_LABEL_MAX,
  REMINDER_MAX_DELAY_MS,
  REMINDER_MAX_PER_OWNER,
  REMINDER_PROMPT_MAX,
  type ReminderDraft,
  type ReminderDraftError,
  reminderDraftError,
  type SessionReminder,
  type SessionReminderSummary,
} from '@shared/reminders';
import {
  AlarmClock,
  Clock,
  Loader2,
  Pause,
  Pencil,
  Play,
  Plus,
  Repeat,
  Trash2,
  Zap,
} from 'lucide-react';
import * as React from 'react';
import { ConfirmDialog } from '@/components/chat/ConfirmDialog';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogTitle,
} from '@/components/ui/dialog';
import { Field, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';
import { useI18n } from '@/i18n';
import { Z_INDEX } from '@/lib/z-index';
import {
  type ListedReminder,
  useAllReminders,
  useSessionRemindersStore,
} from '@/stores/sessionReminders';
import { useSessionsStore } from '@/stores/sessions';
import { useSettingsStore } from '@/stores/settings';
import {
  SettingsButton,
  SettingsEmptyState,
  SettingsPage,
  SettingsRow,
  SettingsSection,
  SettingsSegmented,
  SettingsSwitch,
} from './kit';

type Translate = (key: string, params?: Record<string, string | number>) => string;
type ScheduleKind = 'every' | 'once';
type FormError = ReminderDraftError | 'timing-invalid' | 'conversation-required' | 'limit-reached';

interface EditorInitial {
  conversationId: string;
  /** 有值 = 编辑这条；缺省 = 新建 */
  reminderId?: string;
  label: string;
  prompt: string;
  kind: ScheduleKind;
  timing: string;
}

interface ConversationOption {
  id: string;
  title: string;
}

/** 行内失败提示：本地化的一句话在外，后端原文只在 title 里 */
interface RowError {
  message: string;
  detail?: string;
}

const agentApi = () => window.electronAPI.agent;

/** 把全量提醒重新拉一遍：写操作的权威结果本应由推送收敛，这里兜底推送迟到 */
async function refreshReminders(): Promise<void> {
  try {
    const all = await agentApi().listReminders?.();
    if (all && typeof all === 'object') useSessionRemindersStore.getState().replaceAll(all);
  } catch {
    // 拉取失败沿用当前投影，下一次推送会纠正
  }
}

function errorMessage(code: FormError, t: Translate): string {
  switch (code) {
    case 'prompt-required':
      return t('Write the note the agent receives when it wakes up.');
    case 'prompt-too-long':
      return t('The note can be at most {{max}} characters.', { max: REMINDER_PROMPT_MAX });
    case 'label-too-long':
      return t('The name can be at most {{max}} characters.', { max: REMINDER_LABEL_MAX });
    case 'timing-required':
    case 'timing-invalid':
    case 'timing-conflict':
      return t('Enter a duration such as 30m or 2h.');
    case 'every-too-short':
      return t('Repeat at most once a minute (1m or longer).');
    case 'every-too-long':
      return t('Repeat at least once every {{max}}.', {
        max: formatReminderInterval(REMINDER_MAX_DELAY_MS),
      });
    case 'delay-too-short':
      return t('The delay must be at least 30s.');
    case 'delay-too-long':
      return t('The delay can be at most {{max}}.', {
        max: formatReminderInterval(REMINDER_MAX_DELAY_MS),
      });
    case 'expiry-too-soon':
    case 'expiry-too-far':
      return t('The expiry time is out of range.');
    case 'conversation-required':
      return t('Choose a conversation.');
    case 'limit-reached':
      return t('This conversation already has {{max}} reminders.', { max: REMINDER_MAX_PER_OWNER });
  }
}

/** 后端回的 error 若是已知错误码就翻译，否则原样展示 */
function saveErrorMessage(error: string | undefined, t: Translate): string {
  if (
    error &&
    (error === 'limit-reached' || (REMINDER_DRAFT_ERRORS as readonly string[]).includes(error))
  )
    return errorMessage(error as FormError, t);
  return error ? t('Could not save: {{error}}', { error }) : t('Could not save the reminder.');
}

function buildDraft(form: {
  label: string;
  prompt: string;
  kind: ScheduleKind;
  timing: string;
}): ReminderDraft | undefined {
  const ms = parseReminderDelay(form.timing);
  if (ms === undefined) return undefined;
  const label = form.label.trim();
  return {
    prompt: form.prompt,
    ...(label ? { label } : {}),
    ...(form.kind === 'every' ? { everyMs: ms } : { inMs: ms }),
  };
}

function initialFromRecord(
  conversationId: string,
  record: SessionReminder,
  now: number
): EditorInitial {
  const repeating = record.everyMs !== undefined;
  // 暂停不推进 dueAt，剩余时间要从暂停那一刻算，否则暂停一久就预填成 1m
  const remainingFrom =
    record.paused === true && record.pausedAt !== undefined ? record.pausedAt : now;
  return {
    conversationId,
    reminderId: record.id,
    label: record.label ?? '',
    prompt: record.prompt,
    kind: repeating ? 'every' : 'once',
    // 单次提醒按剩余分钟预填；保存会从此刻重新计时
    timing: repeating
      ? formatReminderInterval(record.everyMs as number)
      : `${Math.max(1, Math.ceil((record.dueAt - remainingFrom) / 60_000))}m`,
  };
}

function reminderName(reminder: SessionReminderSummary, t: Translate): string {
  return (
    reminder.label ?? (reminder.everyMs !== undefined ? t('Repeating reminder') : t('Reminder'))
  );
}

/** 下拉可选的目标会话：侧栏里的根会话（不含子会话、旁路、归档），加上已挂提醒的会话 */
function useConversationOptions(withReminders: readonly string[]): ConversationOption[] {
  const conversations = useSessionsStore((state) => state.conversations);
  const order = useSessionsStore((state) => state.order);
  const { t } = useI18n();
  return React.useMemo(() => {
    const ids = new Set<string>();
    for (const id of order) {
      const conv = conversations[id];
      if (conv && !conv.parentId && !conv.btwParentId && !conv.child && !conv.archived) ids.add(id);
    }
    for (const id of withReminders) ids.add(id);
    return [...ids].map((id) => ({
      id,
      title: conversations[id]?.title || t('Untitled conversation'),
    }));
  }, [conversations, order, withReminders, t]);
}

export function RemindersSettings() {
  const { t } = useI18n();
  const { items, now } = useAllReminders();
  const reminderBarVisible = useSettingsStore((state) => state.reminderBarVisible);
  const setReminderBarVisible = useSettingsStore((state) => state.setReminderBarVisible);
  const [editor, setEditor] = React.useState<EditorInitial | null>(null);
  const [pendingDelete, setPendingDelete] = React.useState<ListedReminder | null>(null);
  const [busyId, setBusyId] = React.useState<string | null>(null);
  /** 行内失败提示：message 是本地化的一句话，detail 是后端原文，只放 title 里 */
  const [rowErrors, setRowErrors] = React.useState<Record<string, RowError>>({});

  React.useEffect(() => {
    void refreshReminders();
  }, []);

  // 用拼接串做依赖：每 30s 的刷新不会让会话下拉重算
  const reminderIdsKey = items.map((item) => item.conversationId).join('\n');
  const withReminders = React.useMemo(
    () => [...new Set(reminderIdsKey.split('\n').filter(Boolean))],
    [reminderIdsKey]
  );
  const options = useConversationOptions(withReminders);
  const titleOf = (id: string) =>
    options.find((option) => option.id === id)?.title ?? t('Untitled conversation');
  const counts = React.useMemo(() => {
    const map: Record<string, number> = {};
    for (const item of items) map[item.conversationId] = (map[item.conversationId] ?? 0) + 1;
    return map;
  }, [items]);

  const setRowError = (id: string, message: string | undefined, detail?: string) =>
    setRowErrors((current) => {
      const next = { ...current };
      if (message) next[id] = detail === undefined ? { message } : { message, detail };
      else delete next[id];
      return next;
    });

  /** 一次写操作：失败把原因挂在该行（后端原文只进 title），成功后重拉兜底 */
  const run = async (
    item: ListedReminder,
    action: () => Promise<{ ok: boolean; error?: string } | undefined>,
    failure: string
  ) => {
    setBusyId(item.reminder.id);
    setRowError(item.reminder.id, undefined);
    try {
      const result = await action();
      if (!result?.ok) setRowError(item.reminder.id, failure, result?.error);
    } catch (error) {
      setRowError(
        item.reminder.id,
        failure,
        error instanceof Error ? error.message : String(error)
      );
    } finally {
      setBusyId(null);
      void refreshReminders();
    }
  };

  const togglePause = (item: ListedReminder) =>
    run(
      item,
      () =>
        agentApi().pauseReminder(
          item.conversationId,
          item.reminder.id,
          item.reminder.paused !== true
        ),
      t('Could not update the reminder.')
    );

  const runNow = (item: ListedReminder) =>
    run(
      item,
      () => agentApi().runReminderNow(item.conversationId, item.reminder.id),
      t('Could not run the reminder.')
    );

  const openEdit = async (item: ListedReminder) => {
    const id = item.reminder.id;
    setBusyId(id);
    setRowError(id, undefined);
    let record: SessionReminder | undefined;
    try {
      const records = await agentApi().reminderDetail(item.conversationId);
      record = Array.isArray(records) ? records.find((entry) => entry.id === id) : undefined;
    } catch {
      record = undefined;
    }
    setBusyId(null);
    if (!record) {
      // 读不到完整内容不打开弹窗（否则会提交丢掉提示词的草稿），但保持可点：下次点击重试
      setRowError(id, t('Could not load this reminder, so it cannot be edited.'));
      return;
    }
    setEditor(initialFromRecord(item.conversationId, record, Date.now()));
  };

  const openCreate = () =>
    setEditor({
      conversationId: options[0]?.id ?? '',
      label: '',
      prompt: '',
      kind: 'every',
      timing: '30m',
    });

  return (
    <SettingsPage
      title={t('Session reminders')}
      rowId="reminders.root"
      description={t(
        'Reminders wake a conversation with a note. Agents set them with remind_me; you can add, pause or change them here.'
      )}
      actions={
        <SettingsButton variant="default" onClick={openCreate} disabled={options.length === 0}>
          <Plus className="h-4 w-4" />
          {t('New reminder')}
        </SettingsButton>
      }
    >
      <SettingsSection rowId="reminders.display" title={t('Display')}>
        <SettingsRow
          rowId="reminders.showBar"
          label={t('Show the reminder bar above the composer')}
          description={t(
            'Only hides the bar. Reminders still fire on time, and you can still add, pause or run them here.'
          )}
        >
          <SettingsSwitch checked={reminderBarVisible} onCheckedChange={setReminderBarVisible} />
        </SettingsRow>
      </SettingsSection>

      <SettingsSection rowId="reminders.list" title={t('Scheduled reminders')}>
        {items.length === 0 ? (
          <SettingsEmptyState
            compact
            icon={AlarmClock}
            title={t('No reminders yet')}
            description={t('Create one here, or ask an agent to check back later.')}
            actions={
              options.length > 0 ? (
                <SettingsButton variant="default" size="xs" onClick={openCreate}>
                  <Plus className="h-3.5 w-3.5" />
                  {t('New reminder')}
                </SettingsButton>
              ) : undefined
            }
          />
        ) : (
          items.map((item) => (
            <ReminderRow
              key={`${item.conversationId}:${item.reminder.id}`}
              item={item}
              now={now}
              conversationTitle={titleOf(item.conversationId)}
              busy={busyId === item.reminder.id}
              error={rowErrors[item.reminder.id]}
              onTogglePause={() => void togglePause(item)}
              onRunNow={() => void runNow(item)}
              onEdit={() => void openEdit(item)}
              onDelete={() => setPendingDelete(item)}
            />
          ))
        )}
      </SettingsSection>

      <ConfirmDialog
        open={pendingDelete !== null}
        onOpenChange={(open) => {
          if (!open) setPendingDelete(null);
        }}
        title={t('Delete reminder?')}
        description={
          pendingDelete
            ? t('"{{name}}" will no longer wake {{conversation}}.', {
                name: reminderName(pendingDelete.reminder, t),
                conversation: titleOf(pendingDelete.conversationId),
              })
            : undefined
        }
        confirmLabel={t('Delete')}
        onConfirm={() => {
          const target = pendingDelete;
          if (!target) return;
          void run(
            target,
            () => agentApi().cancelReminders(target.conversationId, target.reminder.id),
            t('Could not delete the reminder.')
          );
        }}
      />

      {editor && (
        <ReminderEditorDialog
          key={`${editor.conversationId}:${editor.reminderId ?? 'new'}`}
          initial={editor}
          options={options}
          counts={counts}
          onClose={() => setEditor(null)}
        />
      )}
    </SettingsPage>
  );
}

function ReminderRow({
  item,
  now,
  conversationTitle,
  busy,
  error,
  onTogglePause,
  onRunNow,
  onEdit,
  onDelete,
}: {
  item: ListedReminder;
  now: number;
  conversationTitle: string;
  busy: boolean;
  error?: RowError;
  onTogglePause: () => void;
  onRunNow: () => void;
  onEdit: () => void;
  onDelete: () => void;
}) {
  const { t } = useI18n();
  const { reminder } = item;
  const paused = reminder.paused === true;
  const repeating = reminder.everyMs !== undefined;
  const Icon = repeating ? Repeat : Clock;
  return (
    <div
      data-settings-row={`reminders.${reminder.id}`}
      data-reminder-id={reminder.id}
      data-paused={paused ? 'true' : undefined}
      className="px-4 py-2.5 max-sm:px-3"
    >
      <div className="flex flex-wrap items-center gap-2">
        <Icon className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-1.5">
            <span
              className={
                paused
                  ? 'truncate text-muted-foreground text-sm font-medium'
                  : 'truncate text-sm font-medium'
              }
            >
              {reminderName(reminder, t)}
            </span>
            <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground tabular-nums">
              {repeating
                ? t('Every {{interval}}', {
                    interval: formatReminderInterval(reminder.everyMs as number),
                  })
                : t('Once')}
            </span>
            {paused && (
              <span
                data-reminder-paused=""
                className="shrink-0 rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] text-amber-700 dark:text-amber-400"
              >
                {t('Paused')}
              </span>
            )}
          </div>
          <div className="truncate text-muted-foreground text-xs">
            {conversationTitle} ·{' '}
            {paused
              ? t('Paused')
              : t('Next {{time}} · {{remaining}}', {
                  time: formatReminderClock(reminder.dueAt),
                  remaining: formatReminderRemaining(reminder.dueAt, now, t),
                })}{' '}
            · {reminder.origin === 'user' ? t('Created by you') : t('Created by the agent')}
          </div>
        </div>
        {busy && (
          <Loader2 className="h-4 w-4 shrink-0 animate-spin text-muted-foreground" aria-hidden />
        )}
        <Button
          size="icon-sm"
          variant="ghost"
          data-reminder-action="pause"
          aria-label={paused ? t('Resume') : t('Pause')}
          title={paused ? t('Resume') : t('Pause')}
          disabled={busy}
          className="text-muted-foreground"
          onClick={onTogglePause}
        >
          {paused ? <Play className="h-4 w-4" /> : <Pause className="h-4 w-4" />}
        </Button>
        <Button
          size="icon-sm"
          variant="ghost"
          data-reminder-action="run"
          aria-label={t('Run now')}
          title={t('Run now')}
          disabled={busy}
          className="text-muted-foreground"
          onClick={onRunNow}
        >
          <Zap className="h-4 w-4" />
        </Button>
        <Button
          size="icon-sm"
          variant="ghost"
          data-reminder-action="edit"
          aria-label={t('Edit')}
          title={t('Edit')}
          disabled={busy}
          className="text-muted-foreground"
          onClick={onEdit}
        >
          <Pencil className="h-4 w-4" />
        </Button>
        <Button
          size="icon-sm"
          variant="ghost"
          data-reminder-action="delete"
          aria-label={t('Delete')}
          title={t('Delete')}
          disabled={busy}
          className="text-muted-foreground hover:text-destructive"
          onClick={onDelete}
        >
          <Trash2 className="h-4 w-4" />
        </Button>
      </div>
      {error && (
        <p
          role="alert"
          data-reminder-error=""
          title={error.detail}
          className="mt-1 pl-6 text-destructive text-xs"
        >
          {error.message}
        </p>
      )}
    </div>
  );
}

function ReminderEditorDialog({
  initial,
  options,
  counts,
  onClose,
}: {
  initial: EditorInitial;
  options: readonly ConversationOption[];
  counts: Record<string, number>;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const editing = initial.reminderId !== undefined;
  const [conversationId, setConversationId] = React.useState(initial.conversationId);
  const [label, setLabel] = React.useState(initial.label);
  const [prompt, setPrompt] = React.useState(initial.prompt);
  const [kind, setKind] = React.useState<ScheduleKind>(initial.kind);
  const [timing, setTiming] = React.useState(initial.timing);
  const [busy, setBusy] = React.useState(false);
  const [saveError, setSaveError] = React.useState<string | null>(null);

  const draft = buildDraft({ label, prompt, kind, timing });
  const formError: FormError | undefined = !conversationId
    ? 'conversation-required'
    : !editing && (counts[conversationId] ?? 0) >= REMINDER_MAX_PER_OWNER
      ? 'limit-reached'
      : !draft
        ? 'timing-invalid'
        : reminderDraftError(draft, Date.now());

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (formError || !draft || busy) return;
    setBusy(true);
    setSaveError(null);
    try {
      const result = await agentApi().saveReminder(conversationId, draft, initial.reminderId);
      if (!result?.ok) {
        setSaveError(saveErrorMessage(result?.error, t));
        return;
      }
      void refreshReminders();
      onClose();
    } catch (error) {
      setSaveError(saveErrorMessage(error instanceof Error ? error.message : String(error), t));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogContent className="max-w-md">
        <form
          onSubmit={(event) => void submit(event)}
          className="flex flex-col"
          data-reminder-editor=""
        >
          <DialogHeader>
            <DialogTitle>{editing ? t('Edit reminder') : t('New reminder')}</DialogTitle>
          </DialogHeader>
          <DialogPanel className="space-y-3">
            <Field>
              <FieldLabel>{t('Target conversation')}</FieldLabel>
              <Select
                items={Object.fromEntries(options.map((option) => [option.id, option.title]))}
                value={conversationId}
                disabled={editing}
                onValueChange={(value) => setConversationId(String(value ?? ''))}
              >
                <SelectTrigger className="w-full" aria-label={t('Target conversation')}>
                  <SelectValue />
                </SelectTrigger>
                <SelectPopup zIndex={Z_INDEX.DROPDOWN_IN_MODAL}>
                  {options.map((option) => (
                    <SelectItem key={option.id} value={option.id}>
                      {option.title}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </Field>
            <Field>
              <FieldLabel>{t('Name (optional)')}</FieldLabel>
              <Input
                data-reminder-field="label"
                value={label}
                onChange={(event) => setLabel(event.target.value)}
                placeholder={t('e.g. Half-hourly check')}
              />
            </Field>
            <Field>
              <FieldLabel>{t('Note to the agent')}</FieldLabel>
              <Textarea
                data-reminder-field="prompt"
                value={prompt}
                onChange={(event) => setPrompt(event.target.value)}
                placeholder={t('What should the agent do when it wakes up?')}
                rows={4}
              />
            </Field>
            <Field>
              <FieldLabel>{t('Timing')}</FieldLabel>
              <div className="flex w-full flex-wrap items-center gap-2">
                <SettingsSegmented<ScheduleKind>
                  value={kind}
                  onValueChange={setKind}
                  aria-label={t('Timing')}
                  options={[
                    { value: 'every', label: t('Repeat every') },
                    { value: 'once', label: t('Once, in') },
                  ]}
                />
                <Input
                  data-reminder-field="timing"
                  className="w-28"
                  value={timing}
                  onChange={(event) => setTiming(event.target.value)}
                  placeholder="30m"
                  aria-label={kind === 'every' ? t('Repeat interval') : t('Delay')}
                />
              </div>
            </Field>
            {formError && (
              <p data-reminder-form-error={formError} className="text-destructive text-xs">
                {errorMessage(formError, t)}
              </p>
            )}
            {saveError && <p className="text-destructive text-sm">{saveError}</p>}
          </DialogPanel>
          <DialogFooter>
            <Button type="button" variant="outline" size="sm" onClick={onClose} disabled={busy}>
              {t('Cancel')}
            </Button>
            <Button
              type="submit"
              size="sm"
              disabled={busy || formError !== undefined}
              data-reminder-submit=""
            >
              {editing ? t('Save') : t('Create')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
