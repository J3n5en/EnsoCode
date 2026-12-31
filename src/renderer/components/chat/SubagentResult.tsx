import { ChevronRight } from 'lucide-react';
import { useState } from 'react';
import { EnsoDisclosure, EnsoStatusPill, type EnsoStatusTone } from '@/components/ui/enso-card';
import { useI18n } from '@/i18n';
import { cn } from '@/lib/utils';
import { formatDuration } from '@/stores/sessions/stats';
import { Markdown } from './Markdown';
import type { SubagentReceiptView, SubagentRunLine } from './subagentReceipt';

/** run / 子代理状态 → [i18n key, 2B 语义 tone]；未知状态原样显示 */
const STATUS: Record<string, [label: string, tone: EnsoStatusTone]> = {
  queued: ['Queued', 'neutral'],
  running: ['running', 'running'],
  awaiting_input: ['awaiting input', 'warning'],
  validating: ['validating', 'running'],
  succeeded: ['succeeded', 'ok'],
  failed: ['failed', 'error'],
  cancelled: ['cancelled', 'neutral'],
  interrupted: ['interrupted', 'neutral'],
  creating: ['creating', 'running'],
  ready: ['idle', 'neutral'],
  active: ['running', 'running'],
  parked: ['parked', 'neutral'],
  closed: ['closed', 'neutral'],
};

/** 子代理 report / wait / list 结果：回答在前，各 run / 子代理状态一行一个，运行信息原文收起 */
export function SubagentResult({
  view,
  titles,
}: {
  view: SubagentReceiptView;
  /** agentId → spawn 时起的名字 */
  titles?: Record<string, string>;
}) {
  const { t } = useI18n();
  const [infoOpen, setInfoOpen] = useState(false);
  return (
    <div className="space-y-2 px-3 py-2 text-sm">
      {view.kind === 'report' && view.text && <Markdown text={view.text} />}
      {view.kind === 'report' && view.value && (
        <Markdown text={`\`\`\`json\n${view.value}\n\`\`\``} />
      )}
      {view.kind === 'report' && view.error && (
        <p className="whitespace-pre-wrap text-destructive">{view.error}</p>
      )}
      {view.runs.length > 0 && (
        <ul className="space-y-1 text-xs text-muted-foreground">
          {view.runs.map((run) => (
            <RunLine key={run.runId || run.agentId} run={run} title={titles?.[run.agentId]} />
          ))}
        </ul>
      )}
      {view.kind === 'list' && view.runs.length === 0 && (
        <p className="text-xs text-muted-foreground">{t('No agents')}</p>
      )}
      {view.kind === 'wait' && view.timedOut && (
        <p className="text-xs text-muted-foreground">
          {t('Timed out; unfinished agents keep running')}
        </p>
      )}
      {view.kind === 'wait' && view.interrupted && (
        <p className="text-xs text-muted-foreground">{t('Wait was interrupted')}</p>
      )}
      <div className="text-xs text-muted-foreground">
        <button
          type="button"
          aria-expanded={infoOpen}
          onClick={() => setInfoOpen((prev) => !prev)}
          className="inline-flex cursor-pointer items-center gap-1 text-[11px] hover:text-foreground"
        >
          <ChevronRight
            className={cn('h-3 w-3 transition-transform duration-150', infoOpen && 'rotate-90')}
          />
          <span>{t('Run info')}</span>
        </button>
        <EnsoDisclosure open={infoOpen}>
          <pre className="mt-1.5 overflow-x-auto rounded-lg border border-border/50 bg-muted/25 px-2.5 py-2 whitespace-pre-wrap font-mono text-[11px]">
            {view.info}
          </pre>
        </EnsoDisclosure>
      </div>
      {view.head && (
        <pre className="whitespace-pre-wrap font-mono text-xs text-muted-foreground">
          {view.head}
        </pre>
      )}
    </div>
  );
}

function RunLine({ run, title }: { run: SubagentRunLine; title?: string }) {
  const { t } = useI18n();
  const [label, tone] = STATUS[run.status] ?? [null, 'neutral' as EnsoStatusTone];
  const took =
    run.durationMs === null
      ? ''
      : t('took {{duration}}', { duration: formatDuration(run.durationMs) });
  return (
    <li className="flex min-w-0 items-center gap-1.5">
      <EnsoStatusPill tone={tone} label={label ? t(label) : run.status} />
      {title && <span className="min-w-0 truncate font-medium text-foreground">{title}</span>}
      {took && (
        <span className="shrink-0 tabular-nums text-[11px] text-muted-foreground">{took}</span>
      )}
    </li>
  );
}
