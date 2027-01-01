import { AUTO_COLLAPSE_OLD_TURNS_HOURS } from '@shared/autoCollapseOldTurns';
import {
  CHAT_TYPOGRAPHY_ROLES,
  CHAT_TYPOGRAPHY_SPEC,
  CHAT_TYPOGRAPHY_WEIGHTS,
  type ChatTypographyRole,
  type ChatTypographyWeight,
} from '@shared/chatTypography';
import {
  LIVE_ACTIVITY_FOLD_DELAY_SEC_MAX,
  LIVE_ACTIVITY_FOLD_DELAY_SEC_MIN,
  liveActivityFoldDelaySec as normalizeLiveActivityFoldDelaySec,
} from '@shared/liveActivityFoldDelay';
import {
  PASTED_TEXT_FILE_MIN_CHARS_MAX,
  PASTED_TEXT_FILE_MIN_CHARS_MIN,
  parsePastedTextFileMinCharsDraft,
} from '@shared/pastedText';
import { PURE_MODE_KEEP_TURNS } from '@shared/pureMode';
import { TURN_COLLAPSE_RETENTION_DAYS } from '@shared/turnCollapseRetention';
import * as React from 'react';
import { Input } from '@/components/ui/input';
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Slider } from '@/components/ui/slider';
import { addToast } from '@/components/ui/toast';
import { useI18n } from '@/i18n';
import { useSettingsStore } from '@/stores/settings';
import { ACTIVE_RETENTION_MINUTES } from '@/stores/settings/activeRetention';
import { ChatTypographyReadout } from './ChatTypographyReadout';
import {
  SettingsButton,
  SettingsPage,
  SettingsRow,
  SettingsSection,
  SettingsSegmented,
  SettingsSwitch,
} from './kit';
import { SidePanelHeaderButtonsSettings } from './SidePanelHeaderButtonsSettings';

const CHAT_ROLE_LABELS = {
  body: 'Body',
  h1: 'Heading 1',
  h2: 'Heading 2',
  h3: 'Heading 3',
  h4: 'Heading 4–6',
  table: 'Table',
  inlineCode: 'Inline code',
  codeBlock: 'Code block',
} as const satisfies Record<ChatTypographyRole, string>;

const CHAT_WEIGHT_ITEMS = CHAT_TYPOGRAPHY_WEIGHTS.map((weight) => ({
  value: String(weight),
  label: String(weight),
}));

const OLD_TURNS_HOURS_LABELS = {
  1: '1 hour',
  6: '6 hours',
  24: '24 hours',
  72: '3 days',
  168: '7 days',
  720: '30 days',
} as const satisfies Record<(typeof AUTO_COLLAPSE_OLD_TURNS_HOURS)[number], string>;

const PURE_MODE_KEEP_TURNS_LABELS = {
  1: '1 turn',
  2: '2 turns',
  3: '3 turns',
  5: '5 turns',
  10: '10 turns',
  20: '20 turns',
} as const satisfies Record<(typeof PURE_MODE_KEEP_TURNS)[number], string>;

const TURN_COLLAPSE_RETENTION_LABELS = {
  1: '1 day',
  7: '7 days',
  30: '30 days',
  0: 'Never expire',
} as const satisfies Record<(typeof TURN_COLLAPSE_RETENTION_DAYS)[number], string>;

function ChatTypographySection() {
  const { t } = useI18n();
  const typography = useSettingsStore((s) => s.chatTypography);
  const setChatTypography = useSettingsStore((s) => s.setChatTypography);
  const resetChatTypography = useSettingsStore((s) => s.resetChatTypography);
  const [bodyPreview, setBodyPreview] = React.useState(typography.body.size);
  React.useEffect(() => {
    setBodyPreview(typography.body.size);
  }, [typography.body.size]);

  const commit = (role: ChatTypographyRole, size: number) => {
    const current = useSettingsStore.getState().chatTypography;
    setChatTypography({ ...current, [role]: { ...current[role], size } });
  };
  const commitWeight = (role: ChatTypographyRole, weight: ChatTypographyWeight) => {
    const current = useSettingsStore.getState().chatTypography;
    setChatTypography({ ...current, [role]: { ...current[role], weight } });
  };

  return (
    <SettingsSection
      rowId="appearance.chatTypography"
      title={t('Conversation typography')}
      description={t('Headings, tables and inline code scale with the body text')}
    >
      {CHAT_TYPOGRAPHY_ROLES.map((role) => (
        <RoleSlider
          key={role}
          role={role}
          label={t(CHAT_ROLE_LABELS[role])}
          size={typography[role].size}
          weight={typography[role].weight}
          bodyPreview={bodyPreview}
          onPreview={role === 'body' ? setBodyPreview : undefined}
          onCommit={(size) => commit(role, size)}
          onWeight={(weight) => commitWeight(role, weight)}
        />
      ))}
      <div className="flex justify-end px-4 py-2.5 max-sm:px-3">
        <SettingsButton
          onClick={() => {
            resetChatTypography();
            addToast({ type: 'info', title: t('Reset to defaults') });
          }}
        >
          {t('Reset to defaults')}
        </SettingsButton>
      </div>
    </SettingsSection>
  );
}

function RoleSlider({
  role,
  label,
  size,
  weight,
  bodyPreview,
  onPreview,
  onCommit,
  onWeight,
}: {
  role: ChatTypographyRole;
  label: string;
  size: number;
  weight: ChatTypographyWeight;
  bodyPreview: number;
  onPreview?: (value: number) => void;
  onCommit: (value: number) => void;
  onWeight: (weight: ChatTypographyWeight) => void;
}) {
  const spec = CHAT_TYPOGRAPHY_SPEC[role];
  const [local, setLocal] = React.useState(size);
  React.useEffect(() => {
    setLocal(size);
  }, [size]);
  return (
    <SettingsRow label={label}>
      <div className="w-[140px] sm:w-[180px]">
        <Slider
          min={spec.min}
          max={spec.max}
          step={spec.step}
          value={local}
          onValueChange={(next) => {
            const value = Array.isArray(next) ? next[0] : next;
            setLocal(value);
            onPreview?.(value);
          }}
          onValueCommitted={(next) => onCommit(Array.isArray(next) ? next[0] : next)}
        />
      </div>
      <ChatTypographyReadout
        value={local}
        unit={spec.unit}
        bodySize={bodyPreview}
        max={spec.max}
        step={spec.step}
      />
      <Select
        items={CHAT_WEIGHT_ITEMS}
        value={String(weight)}
        onValueChange={(value) => {
          const next = Number(value);
          if (!(CHAT_TYPOGRAPHY_WEIGHTS as readonly number[]).includes(next)) return;
          onWeight(next as ChatTypographyWeight);
        }}
      >
        <SelectTrigger size="sm" className="w-24 max-w-full" aria-label={label}>
          <SelectValue />
        </SelectTrigger>
        <SelectPopup>
          {CHAT_WEIGHT_ITEMS.map((item) => (
            <SelectItem key={item.value} value={item.value}>
              {item.label}
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
    </SettingsRow>
  );
}

function LiveFoldDelayRow({
  seconds,
  onCommit,
}: {
  seconds: number;
  onCommit: (value: number) => void;
}) {
  const { t } = useI18n();
  const [draft, setDraft] = React.useState(String(seconds));
  React.useEffect(() => setDraft(String(seconds)), [seconds]);
  const commit = () => {
    const value = Number(draft);
    if (!draft.trim() || !Number.isInteger(value)) {
      setDraft(String(seconds));
      return;
    }
    const next = normalizeLiveActivityFoldDelaySec(value);
    onCommit(next);
    setDraft(String(next));
  };
  return (
    <SettingsRow
      rowId="appearance.liveActivityFoldDelaySec"
      label={t('Wait before folding')}
      description={t(
        'Use 0 to show only the summary from the first step. With 1–60 seconds, completed steps fold after the delay.'
      )}
    >
      <Input
        type="number"
        min={LIVE_ACTIVITY_FOLD_DELAY_SEC_MIN}
        max={LIVE_ACTIVITY_FOLD_DELAY_SEC_MAX}
        aria-label={t('Wait before folding')}
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={commit}
        onKeyDown={(event) => {
          if (event.key === 'Enter') {
            commit();
            event.currentTarget.blur();
          }
        }}
        className="w-20 max-w-full"
      />
      <span className="text-[12px] text-muted-foreground">{t('sec')}</span>
    </SettingsRow>
  );
}

function Toggle({
  rowId,
  label,
  description,
  checked,
  onChange,
  extra,
}: {
  rowId: string;
  label: string;
  description: string;
  checked: boolean;
  onChange: (value: boolean) => void;
  extra?: React.ReactNode;
}) {
  return (
    <SettingsRow rowId={rowId} label={label} description={description}>
      {extra}
      <SettingsSwitch checked={checked} onCheckedChange={(value) => onChange(value === true)} />
    </SettingsRow>
  );
}

function PastedTextMinCharsRow({
  value,
  onCommit,
}: {
  value: number;
  onCommit: (value: number) => void;
}) {
  const { t } = useI18n();
  const [draft, setDraft] = React.useState(String(value));
  const [invalid, setInvalid] = React.useState(false);
  React.useEffect(() => setDraft(String(value)), [value]);
  const commit = () => {
    const next = parsePastedTextFileMinCharsDraft(draft);
    if (next === undefined) {
      setInvalid(true);
      setDraft(String(value));
      return;
    }
    setInvalid(false);
    onCommit(next);
    setDraft(String(next));
  };
  return (
    <SettingsRow
      rowId="appearance.pastedTextFileMinChars"
      label={t('Pasted text as file threshold')}
      description={t(
        'Plain text pasted with at least this many characters is saved as a txt attachment. Range 1,000–100,000; default 50,000. The upper limit matches the inline limit for sessions without the read tool.'
      )}
    >
      <div className="flex flex-col items-end gap-1">
        <Input
          type="number"
          min={PASTED_TEXT_FILE_MIN_CHARS_MIN}
          max={PASTED_TEXT_FILE_MIN_CHARS_MAX}
          step={1000}
          value={draft}
          aria-label={t('Pasted text as file threshold')}
          aria-invalid={invalid || undefined}
          onChange={(event) => {
            setDraft(event.target.value);
            setInvalid(false);
          }}
          onBlur={commit}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              commit();
              event.currentTarget.blur();
            }
          }}
          className="w-28 max-w-full"
        />
        {invalid && (
          <p className="text-right text-[12px] text-destructive">
            {t('Enter a whole number greater than 0.')}
          </p>
        )}
      </div>
    </SettingsRow>
  );
}

export function ConversationSettings({ revealRowId }: { revealRowId?: string | null } = {}) {
  const { t } = useI18n();
  const openChangesOnFileEdit = useSettingsStore((s) => s.openChangesOnFileEdit);
  const setOpenChangesOnFileEdit = useSettingsStore((s) => s.setOpenChangesOnFileEdit);
  const compactReadOnlyTools = useSettingsStore((s) => s.compactReadOnlyTools);
  const setCompactReadOnlyTools = useSettingsStore((s) => s.setCompactReadOnlyTools);
  const expandLiveEdits = useSettingsStore((s) => s.expandLiveEdits);
  const setExpandLiveEdits = useSettingsStore((s) => s.setExpandLiveEdits);
  const expandLiveReasoning = useSettingsStore((s) => s.expandLiveReasoning);
  const setExpandLiveReasoning = useSettingsStore((s) => s.setExpandLiveReasoning);
  const autoExpandImageViews = useSettingsStore((s) => s.autoExpandImageViews);
  const setAutoExpandImageViews = useSettingsStore((s) => s.setAutoExpandImageViews);
  const autoCollapseTurns = useSettingsStore((s) => s.autoCollapseTurns);
  const setAutoCollapseTurns = useSettingsStore((s) => s.setAutoCollapseTurns);
  const autoCollapseOldTurns = useSettingsStore((s) => s.autoCollapseOldTurns);
  const setAutoCollapseOldTurns = useSettingsStore((s) => s.setAutoCollapseOldTurns);
  const autoCollapseOldTurnsHours = useSettingsStore((s) => s.autoCollapseOldTurnsHours);
  const setAutoCollapseOldTurnsHours = useSettingsStore((s) => s.setAutoCollapseOldTurnsHours);
  const pureModeEnabled = useSettingsStore((s) => s.pureModeEnabled);
  const setPureModeEnabled = useSettingsStore((s) => s.setPureModeEnabled);
  const pureModeKeepTurns = useSettingsStore((s) => s.pureModeKeepTurns);
  const setPureModeKeepTurns = useSettingsStore((s) => s.setPureModeKeepTurns);
  const turnCollapseRetentionDays = useSettingsStore((s) => s.turnCollapseRetentionDays);
  const setTurnCollapseRetentionDays = useSettingsStore((s) => s.setTurnCollapseRetentionDays);
  const planApprovalFullText = useSettingsStore((s) => s.planApprovalFullText);
  const setPlanApprovalFullText = useSettingsStore((s) => s.setPlanApprovalFullText);
  const quoteSelectionButton = useSettingsStore((s) => s.quoteSelectionButton);
  const setQuoteSelectionButton = useSettingsStore((s) => s.setQuoteSelectionButton);
  const collapseCompletedActivity = useSettingsStore((s) => s.collapseCompletedActivity);
  const setCollapseCompletedActivity = useSettingsStore((s) => s.setCollapseCompletedActivity);
  const pastedTextFileMinChars = useSettingsStore((s) => s.pastedTextFileMinChars);
  const setPastedTextFileMinChars = useSettingsStore((s) => s.setPastedTextFileMinChars);
  const collapseLiveActivity = useSettingsStore((s) => s.collapseLiveActivity);
  const setCollapseLiveActivity = useSettingsStore((s) => s.setCollapseLiveActivity);
  const liveActivityFoldDelaySec = useSettingsStore((s) => s.liveActivityFoldDelaySec);
  const setLiveActivityFoldDelaySec = useSettingsStore((s) => s.setLiveActivityFoldDelaySec);
  const pinUnfinishedTodos = useSettingsStore((s) => s.pinUnfinishedTodos);
  const setPinUnfinishedTodos = useSettingsStore((s) => s.setPinUnfinishedTodos);
  const headerSessionTabs = useSettingsStore((s) => s.headerSessionTabs);
  const setHeaderSessionTabs = useSettingsStore((s) => s.setHeaderSessionTabs);
  const headerRecentMinutes = useSettingsStore((s) => s.headerRecentMinutes);
  const setHeaderRecentMinutes = useSettingsStore((s) => s.setHeaderRecentMinutes);
  const navRailSide = useSettingsStore((s) => s.navRailSide);
  const setNavRailSide = useSettingsStore((s) => s.setNavRailSide);
  const recentLabel = (value: number) =>
    value === 0 ? t('Off') : t('{{count}} min', { count: value });
  const railOptions: { value: 'left' | 'right' | 'off'; label: string }[] = [
    { value: 'left', label: t('Left') },
    { value: 'right', label: t('Right') },
    { value: 'off', label: t('Off') },
  ];

  return (
    <SettingsPage rowId="conversation.root" title={t('Conversation display')}>
      <ChatTypographySection />
      <SettingsSection>
        <SettingsRow
          rowId="appearance.navRailSide"
          label={t('Turn marks')}
          description={t(
            'Marks along the conversation for each turn. Hover to preview, click to jump. Hidden when the chat uses the full width.'
          )}
        >
          <SettingsSegmented
            value={navRailSide}
            onValueChange={setNavRailSide}
            options={railOptions}
          />
        </SettingsRow>
        <Toggle
          rowId="appearance.openChangesOnFileEdit"
          label={t('Open Changes when files are edited')}
          description={t(
            'Automatically show the side panel Changes tab after the agent edits a file'
          )}
          checked={openChangesOnFileEdit}
          onChange={setOpenChangesOnFileEdit}
        />
        <Toggle
          rowId="appearance.compactReadOnlyTools"
          label={t('Compact read-only tool calls')}
          description={t(
            'Show read/grep/find/ls as one-line rows and fold consecutive tool calls while the agent is still running'
          )}
          checked={compactReadOnlyTools}
          onChange={setCompactReadOnlyTools}
        />
        <Toggle
          rowId="appearance.expandLiveEdits"
          label={t('Expand file edits while running')}
          description={t(
            'Automatically unfold diffs or written content from file modification tools while the agent is still running'
          )}
          checked={expandLiveEdits}
          onChange={setExpandLiveEdits}
        />
        <Toggle
          rowId="appearance.expandLiveReasoning"
          label={t('Expand reasoning while streaming')}
          description={t(
            'Automatically unfold the thinking block while the model is still reasoning. It collapses again when reasoning ends.'
          )}
          checked={expandLiveReasoning}
          onChange={setExpandLiveReasoning}
        />
        <Toggle
          rowId="appearance.autoExpandImageViews"
          label={t('Expand image_view images automatically')}
          description={t(
            'Show images returned by the image_view tool expanded by default. Turn off to collapse them to a compact row with the file name, dimensions and size; click a row to view the full image.'
          )}
          checked={autoExpandImageViews}
          onChange={setAutoExpandImageViews}
        />
        <Toggle
          rowId="appearance.autoCollapseTurns"
          label={t('Auto-collapse previous turns')}
          description={t(
            'After you send a new message, fold earlier turns down to the question, timestamp and duration; the latest turn stays expanded'
          )}
          checked={autoCollapseTurns}
          onChange={setAutoCollapseTurns}
        />
        <Toggle
          rowId="appearance.autoCollapseOldTurns"
          label={t('Collapse old turns when opening')}
          description={t(
            'When you open a conversation, fold turns older than the limit below; turns you expand stay open, and the latest running turn stays expanded'
          )}
          checked={autoCollapseOldTurns}
          onChange={setAutoCollapseOldTurns}
        />
        {autoCollapseOldTurns || revealRowId === 'appearance.autoCollapseOldTurnsHours' ? (
          <SettingsRow
            rowId="appearance.autoCollapseOldTurnsHours"
            label={t('Fold turns older than')}
            description={t(
              'Only affects how the conversation opens; turns without a timestamp are never folded by age'
            )}
          >
            <Select
              items={Object.fromEntries(
                AUTO_COLLAPSE_OLD_TURNS_HOURS.map((value) => [
                  String(value),
                  t(OLD_TURNS_HOURS_LABELS[value]),
                ])
              )}
              value={String(autoCollapseOldTurnsHours)}
              onValueChange={(value) => setAutoCollapseOldTurnsHours(Number(value))}
            >
              <SelectTrigger
                size="sm"
                className="w-28 max-w-full"
                aria-label={t('Fold turns older than')}
              >
                <SelectValue />
              </SelectTrigger>
              <SelectPopup>
                {AUTO_COLLAPSE_OLD_TURNS_HOURS.map((value) => (
                  <SelectItem key={value} value={String(value)}>
                    {t(OLD_TURNS_HOURS_LABELS[value])}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          </SettingsRow>
        ) : null}
        <Toggle
          rowId="appearance.pureMode"
          label={t('Pure mode')}
          description={t(
            'Pure mode trims older turns to the question, final answer, deliverables and pending actions; the most recent turns stay complete'
          )}
          checked={pureModeEnabled}
          onChange={setPureModeEnabled}
        />
        {pureModeEnabled || revealRowId === 'appearance.pureModeKeepTurns' ? (
          <SettingsRow
            rowId="appearance.pureModeKeepTurns"
            label={t('Keep recent turns complete')}
            description={t(
              'Only turns older than this limit are trimmed; the latest turn and running work stay complete'
            )}
          >
            <Select
              items={Object.fromEntries(
                PURE_MODE_KEEP_TURNS.map((value) => [
                  String(value),
                  t(PURE_MODE_KEEP_TURNS_LABELS[value]),
                ])
              )}
              value={String(pureModeKeepTurns)}
              onValueChange={(value) => setPureModeKeepTurns(Number(value))}
            >
              <SelectTrigger
                size="sm"
                className="w-28 max-w-full"
                aria-label={t('Keep recent turns complete')}
              >
                <SelectValue />
              </SelectTrigger>
              <SelectPopup>
                {PURE_MODE_KEEP_TURNS.map((value) => (
                  <SelectItem key={value} value={String(value)}>
                    {t(PURE_MODE_KEEP_TURNS_LABELS[value])}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          </SettingsRow>
        ) : null}
        <SettingsRow
          rowId="appearance.turnCollapseRetentionDays"
          label={t('Remember turn collapse choices')}
          description={t(
            'How long manual turn expand or collapse choices stay saved before they are cleared automatically'
          )}
        >
          <Select
            items={Object.fromEntries(
              TURN_COLLAPSE_RETENTION_DAYS.map((value) => [
                String(value),
                t(TURN_COLLAPSE_RETENTION_LABELS[value]),
              ])
            )}
            value={String(turnCollapseRetentionDays)}
            onValueChange={(value) => setTurnCollapseRetentionDays(Number(value))}
          >
            <SelectTrigger
              size="sm"
              className="w-32 max-w-full"
              aria-label={t('Remember turn collapse choices')}
            >
              <SelectValue />
            </SelectTrigger>
            <SelectPopup>
              {TURN_COLLAPSE_RETENTION_DAYS.map((value) => (
                <SelectItem key={value} value={String(value)}>
                  {t(TURN_COLLAPSE_RETENTION_LABELS[value])}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </SettingsRow>
        <Toggle
          rowId="appearance.planApprovalFullText"
          label={t('Show full plan while awaiting approval')}
          description={t(
            'When a plan is awaiting approval, minimize the approval bar and show the complete plan in the chat timeline; approval actions stay available and other approvals are unchanged'
          )}
          checked={planApprovalFullText}
          onChange={setPlanApprovalFullText}
        />
        <Toggle
          rowId="appearance.quoteSelectionButton"
          label={t('Quote button on text selection')}
          description={t(
            'Show a floating Quote button when you select text in the conversation; click it to put the selection into the input box as a quote'
          )}
          checked={quoteSelectionButton}
          onChange={setQuoteSelectionButton}
        />
        <SettingsRow
          rowId="appearance.composerToolbar"
          label={t('Composer toolbar buttons')}
          description={t(
            'Pin buttons in the composer More menu, drag to reorder, and use Edit mode to insert flexible spaces. Unpinned buttons fold into the More menu'
          )}
        />
        <SidePanelHeaderButtonsSettings />
        <PastedTextMinCharsRow
          value={pastedTextFileMinChars}
          onCommit={setPastedTextFileMinChars}
        />
        <Toggle
          rowId="appearance.collapseCompletedActivity"
          label={t('Collapse activity after reply')}
          description={t(
            'Keep the answer visible and group thinking and tool calls into a clickable summary.'
          )}
          checked={collapseCompletedActivity}
          onChange={setCollapseCompletedActivity}
        />
        <Toggle
          rowId="appearance.collapseLiveActivity"
          label={t('Collapse activity while replying')}
          description={t(
            'Click the summary to see the steps while a reply is in progress. Approval requests stay visible.'
          )}
          checked={collapseLiveActivity}
          onChange={setCollapseLiveActivity}
        />
        {collapseLiveActivity || revealRowId === 'appearance.liveActivityFoldDelaySec' ? (
          <LiveFoldDelayRow
            seconds={liveActivityFoldDelaySec}
            onCommit={setLiveActivityFoldDelaySec}
          />
        ) : null}
        <Toggle
          rowId="appearance.pinUnfinishedTodos"
          label={t('Pin unfinished todos')}
          description={t(
            'Keep the latest todo list above the input while it has unfinished items, so it does not scroll away with the timeline'
          )}
          checked={pinUnfinishedTodos}
          onChange={setPinUnfinishedTodos}
        />
        <Toggle
          rowId="appearance.headerSessionTabs"
          label={t('Show active sessions in the title bar')}
          description={t(
            'Show active conversations as tabs above the conversation. Hold ⌘/Ctrl to see number shortcuts. Hidden while Bot mode is enabled.'
          )}
          checked={headerSessionTabs}
          onChange={setHeaderSessionTabs}
          extra={
            headerSessionTabs ? (
              <div className="flex min-w-0 flex-wrap items-center justify-end gap-2">
                <span className="max-w-full text-[12px] text-muted-foreground">
                  {t('Also show recent conversations')}
                </span>
                <Select
                  items={Object.fromEntries(
                    ACTIVE_RETENTION_MINUTES.map((value) => [String(value), recentLabel(value)])
                  )}
                  value={String(headerRecentMinutes)}
                  onValueChange={(value) => setHeaderRecentMinutes(Number(value))}
                >
                  <SelectTrigger size="sm" className="w-28 max-w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectPopup>
                    {ACTIVE_RETENTION_MINUTES.map((value) => (
                      <SelectItem key={value} value={String(value)}>
                        {recentLabel(value)}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </div>
            ) : null
          }
        />
      </SettingsSection>
    </SettingsPage>
  );
}
