import {
  isPlanFeedbackTooLong,
  PLAN_FEEDBACK_MAX,
  PLAN_FEEDBACK_TOO_LONG_ERROR,
  type PlanDoc,
  type PlanState,
  planPhase,
} from '@shared/planMode';
import type { ApprovalMode } from '@shared/types/agent';
import { ChevronDown, ChevronRight, ClipboardCheck, ClipboardList, X } from 'lucide-react';
import { useState } from 'react';
import { Popover, PopoverPopup, PopoverTrigger } from '@/components/ui/popover';
import { addToast } from '@/components/ui/toast';
import { useI18n } from '@/i18n';
import { cn } from '@/lib/utils';
import { useSessionsStore } from '@/stores/sessions';
import { useSettingsStore } from '@/stores/settings';
import {
  APPROVAL_MODE_META,
  APPROVAL_MODE_ORDER,
  useApprovalReviewerReady,
} from './ApprovalModePicker';
import { Markdown } from './Markdown';

const BAR =
  'mb-1 min-w-0 rounded-lg border border-border/60 bg-muted/20 px-2.5 py-2 text-xs select-text';

// 全局 base 样式禁用了文本选择，计划正文需显式 select-text 才能划选、复制（折叠态与全文态共用）
function PlanPreview({ doc, full = false }: { doc: PlanDoc; full?: boolean }) {
  return (
    <div
      data-enso="plan-preview"
      className={cn(
        'mt-2 min-w-0 select-text rounded-md border border-border/60 bg-background/60 px-3 py-2 text-sm [overflow-wrap:anywhere]',
        !full && 'max-h-72 overflow-y-auto'
      )}
    >
      <Markdown text={doc.text} />
    </div>
  );
}

/** composer 上方的计划条：待审批时审批，执行中时提示与结束 */
export function PlanBar({
  conversationId,
  planState,
  approvalMode,
}: {
  conversationId: string;
  planState?: PlanState;
  approvalMode: ApprovalMode;
}) {
  const phase = planPhase(planState);
  if (phase === 'awaiting_review' && planState?.pending) {
    return (
      <PlanReviewBar
        key={planState.pending.planId}
        conversationId={conversationId}
        doc={planState.pending}
        approvalMode={approvalMode}
      />
    );
  }
  if (phase === 'executing' && planState?.executing) {
    return (
      <PlanExecutingBar
        key={planState.executing.planId}
        conversationId={conversationId}
        doc={planState.executing}
      />
    );
  }
  return null;
}

function PlanReviewBar({
  conversationId,
  doc,
  approvalMode,
}: {
  conversationId: string;
  doc: PlanDoc;
  approvalMode: ApprovalMode;
}) {
  const { t } = useI18n();
  const reviewerReady = useApprovalReviewerReady();
  const planApprovalFullText = useSettingsStore((s) => s.planApprovalFullText === true);
  const [expanded, setExpanded] = useState(true);
  const [revising, setRevising] = useState(false);
  const [feedback, setFeedback] = useState('');
  const [modeOpen, setModeOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const tooLong = isPlanFeedbackTooLong(feedback.trim());
  const limitHint = t('Feedback is limited to {{max}} characters. Shorten it to send.', {
    max: PLAN_FEEDBACK_MAX,
  });

  const respond = async (action: 'approve' | 'revise' | 'discard', mode?: ApprovalMode) => {
    setBusy(true);
    const store = useSessionsStore.getState();
    if (mode && mode !== approvalMode) store.setApprovalMode(conversationId, mode);
    const error = await store.respondPlan(
      conversationId,
      doc.planId,
      action,
      action === 'revise' ? feedback.trim() : undefined
    );
    if (error) {
      setBusy(false);
      addToast({
        type: 'error',
        title: t('Plan response failed'),
        description: error === PLAN_FEEDBACK_TOO_LONG_ERROR ? limitHint : error,
      });
    }
  };

  return (
    <div
      className={BAR}
      data-enso="plan-review"
      data-plan-view={planApprovalFullText ? 'full' : 'collapsible'}
    >
      <div className="flex items-center gap-2">
        <ClipboardList className="h-3.5 w-3.5 shrink-0 text-primary" />
        <span className="shrink-0 text-[10px] font-medium tracking-wide text-muted-foreground uppercase">
          {t('Plan awaiting approval')}
        </span>
        {planApprovalFullText ? (
          <span className="flex min-w-0 flex-1 items-center gap-1 font-medium" title={doc.title}>
            <span className="truncate">{doc.title}</span>
          </span>
        ) : (
          <button
            type="button"
            onClick={() => setExpanded((value) => !value)}
            className="flex min-w-0 flex-1 items-center gap-1 text-left font-medium"
            title={doc.title}
          >
            <span className="truncate">{doc.title}</span>
            <ChevronRight
              className={cn('h-3 w-3 shrink-0 transition-transform', expanded && 'rotate-90')}
            />
          </button>
        )}
      </div>
      {(planApprovalFullText || expanded) && <PlanPreview doc={doc} full={planApprovalFullText} />}
      {revising && (
        <textarea
          // biome-ignore lint/a11y/noAutofocus: 用户点了「修改意见」，直接聚焦输入
          autoFocus
          value={feedback}
          onChange={(event) => setFeedback(event.target.value)}
          onKeyDown={(event) => {
            if (
              event.key === 'Enter' &&
              (event.metaKey || event.ctrlKey) &&
              feedback.trim() &&
              !tooLong
            ) {
              event.preventDefault();
              void respond('revise');
            }
          }}
          placeholder={t('What should change in this plan?')}
          className="mt-2 min-h-16 w-full resize-y rounded-md border border-border/60 bg-background px-2.5 py-1.5 text-sm outline-none focus:border-brand/45"
        />
      )}
      {revising && tooLong && <p className="mt-1 text-destructive text-xs">{limitHint}</p>}
      <div className="mt-2 flex items-center justify-end gap-1.5">
        <button
          type="button"
          disabled={busy}
          onClick={() => void respond('discard')}
          className="rounded-md px-2.5 py-1 text-xs text-destructive transition-colors hover:bg-destructive/10 disabled:opacity-50"
        >
          {t('Discard and exit plan mode')}
        </button>
        {revising ? (
          <button
            type="button"
            disabled={busy || !feedback.trim() || tooLong}
            onClick={() => void respond('revise')}
            className="rounded-md px-2.5 py-1 text-xs text-foreground transition-colors hover:bg-muted disabled:opacity-50"
          >
            {t('Send feedback')}
          </button>
        ) : (
          <button
            type="button"
            disabled={busy}
            onClick={() => setRevising(true)}
            className="rounded-md px-2.5 py-1 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:opacity-50"
          >
            {t('Request changes')}
          </button>
        )}
        <div className="flex">
          <button
            type="button"
            disabled={busy}
            onClick={() => void respond('approve')}
            title={t(APPROVAL_MODE_META[approvalMode].labelKey)}
            className="rounded-l-md bg-primary px-2.5 py-1 text-xs text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-50"
          >
            {t('Approve and execute')}
          </button>
          <Popover open={modeOpen} onOpenChange={setModeOpen}>
            <PopoverTrigger
              disabled={busy}
              aria-label={t('Approve and switch the approval mode of this session')}
              className="flex items-center rounded-r-md border-primary-foreground/20 border-l bg-primary px-1 text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-50"
            >
              <ChevronDown className="h-3.5 w-3.5" />
            </PopoverTrigger>
            <PopoverPopup
              side="top"
              align="end"
              className="w-80 [&_[data-slot=popover-viewport]]:p-1"
            >
              <p className="px-2 pt-1 pb-1.5 text-muted-foreground text-xs">
                {t('Approve, then switch this session to')}
              </p>
              {APPROVAL_MODE_ORDER.map((option) => {
                const meta = APPROVAL_MODE_META[option];
                const Icon = meta.icon;
                const disabled = option === 'assistant' && !reviewerReady;
                return (
                  <button
                    key={option}
                    type="button"
                    disabled={disabled}
                    onClick={() => {
                      setModeOpen(false);
                      void respond('approve', option);
                    }}
                    className={cn(
                      'flex w-full items-start gap-2 rounded-md px-2 py-1.5 text-left text-sm transition-colors',
                      option === approvalMode ? 'bg-muted' : 'hover:bg-muted/60',
                      disabled && 'cursor-not-allowed opacity-50 hover:bg-transparent'
                    )}
                  >
                    <Icon className="mt-0.5 h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                    <span className="min-w-0 flex-1">
                      <span className="block">{t(meta.labelKey)}</span>
                      <span className="block text-xs text-muted-foreground">{t(meta.descKey)}</span>
                    </span>
                  </button>
                );
              })}
            </PopoverPopup>
          </Popover>
        </div>
      </div>
    </div>
  );
}

function PlanExecutingBar({ conversationId, doc }: { conversationId: string; doc: PlanDoc }) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  return (
    <div className={cn(BAR, 'py-1.5')} data-enso="plan-executing">
      <div className="flex items-center gap-2">
        <ClipboardCheck className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
        <span className="shrink-0 text-muted-foreground">{t('Executing plan')}</span>
        <button
          type="button"
          onClick={() => setExpanded((value) => !value)}
          className="flex min-w-0 flex-1 items-center gap-1 text-left"
          title={doc.title}
        >
          <span className="truncate">{doc.title}</span>
          <ChevronRight
            className={cn('h-3 w-3 shrink-0 transition-transform', expanded && 'rotate-90')}
          />
        </button>
        <button
          type="button"
          title={t('Finish plan')}
          onClick={() =>
            void useSessionsStore.getState().respondPlan(conversationId, doc.planId, 'finish')
          }
          className="shrink-0 rounded p-0.5 text-muted-foreground transition-colors hover:text-foreground"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>
      {expanded && <PlanPreview doc={doc} />}
    </div>
  );
}
