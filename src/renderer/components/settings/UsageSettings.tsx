import type { BotUsageRow } from '@shared/usage/botUsage';
import { formatCost, formatDelta, formatDurationMs, formatTokens } from '@shared/usage/format';
import {
  USAGE_RANGE_DAYS,
  type UsageRangeDays,
  type UsageSummary,
  type UsageTotals,
} from '@shared/usage/types';
import { RefreshCw, Sparkles } from 'lucide-react';
import * as React from 'react';
import { useI18n } from '@/i18n';
import { cn } from '@/lib/utils';
import { useSettingsStore } from '@/stores/settings';
import { openYearInReview, reviewYearOf, useYearInReviewStore } from '@/stores/yearInReview';
import { SettingsButton, SettingsPage, SettingsSection } from './kit';
import { DailyTrendChart } from './usage/DailyTrendChart';
import { HourlyHeatmap } from './usage/HourlyHeatmap';
import { RankingTable } from './usage/RankingTable';
import { StatCard } from './usage/StatCard';
import { UsagePricingEditor } from './usage/UsagePricingEditor';

const RANGE_LABEL_KEYS: Record<UsageRangeDays, string> = {
  1: 'Today',
  7: '7D',
  30: '30D',
  90: '90D',
};

/** 用量：本机 pi 会话的 token 统计与按 catalog 估算的费用。只读，不联网。 */
export function UsageSettings() {
  const { t } = useI18n();
  const reviewYear = useYearInReviewStore(reviewYearOf);
  const [days, setDays] = React.useState<UsageRangeDays>(7);
  const [summary, setSummary] = React.useState<UsageSummary | null>(null);
  const botMode = useSettingsStore((s) => s.botModeEnabled);
  const [botRows, setBotRows] = React.useState<BotUsageRow[] | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [loading, setLoading] = React.useState(false);
  // latest-wins：快速切换周期时，慢响应不得覆盖新周期的结果
  const requestId = React.useRef(0);

  const load = React.useCallback(
    async (range: UsageRangeDays) => {
      const id = ++requestId.current;
      setLoading(true);
      const [result, bots] = await Promise.all([
        window.electronAPI.usage.summary(range),
        botMode ? window.electronAPI.bots.usageSummary(range).catch(() => null) : null,
      ]);
      if (id !== requestId.current) return;
      setLoading(false);
      setBotRows(bots?.ok ? bots.rows : null);
      if (result.ok) {
        setSummary(result.summary);
        setError(null);
      } else {
        setSummary(null);
        setError(result.error);
      }
    },
    [botMode]
  );

  React.useEffect(() => {
    void load(days);
  }, [days, load]);

  return (
    <SettingsPage
      rowId="usage.root"
      title={t('Usage')}
      description={t(
        'Token usage across all local sessions; cost is estimated from catalog prices.'
      )}
      actions={
        <SettingsButton
          variant="ghost"
          size="icon-sm"
          onClick={() => void load(days)}
          disabled={loading}
          aria-label={t('Refresh')}
        >
          <RefreshCw className={cn(loading && 'animate-spin')} />
        </SettingsButton>
      }
    >
      <SettingsSection bare>
        <div className="flex flex-wrap items-center justify-between gap-2 py-1">
          <RangePills value={days} onChange={setDays} />
          <button
            type="button"
            data-enso="usage-year-in-review"
            onClick={() => openYearInReview(reviewYear)}
            className="inline-flex items-center gap-1.5 rounded-full bg-brand/10 px-3 py-1 text-xs font-medium text-brand transition-colors hover:bg-brand/18"
          >
            <Sparkles className="h-3.5 w-3.5" />
            <span>{t('{{year}} Year in Review', { year: reviewYear })}</span>
          </button>
        </div>
        {error && <p className="py-3 text-sm text-destructive">{error}</p>}
        {summary && (
          <div className="mt-4 space-y-4">
            <StatGrid totals={summary.totals} previous={summary.previous} />
            <DailyTrendChart daily={summary.daily} />
            <HourlyHeatmap heatmap={summary.heatmap} />
            <div className="grid gap-4 xl:grid-cols-2">
              <RankingTable
                title={t('By model')}
                countLabel={t('Messages')}
                emptyLabel={t('No usage in this period')}
                rows={summary.byModel.map((row) => ({
                  key: row.model,
                  name: row.model,
                  cost: row.cost,
                  tokens: row.tokens,
                  count: row.messages,
                }))}
              />
              <RankingTable
                title={t('By project')}
                countLabel={t('Sessions')}
                emptyLabel={t('No usage in this period')}
                rows={summary.byProject.map((row) => ({
                  key: row.project || '#',
                  name: row.project,
                  cost: row.cost,
                  tokens: row.tokens,
                  count: row.sessions,
                }))}
              />
            </div>
            {botMode && botRows && (
              <RankingTable
                title={t('By member')}
                countLabel={t('Sessions')}
                emptyLabel={t('No usage in this period')}
                rows={botRows.map((row) => ({
                  key: row.botId,
                  name: row.name || t('Deleted member'),
                  cost: row.cost,
                  tokens: row.tokens,
                  count: row.sessions,
                }))}
              />
            )}
            {summary.unpricedModels.length > 0 && (
              <p className="text-xs text-muted-foreground">
                {t('No catalog price for: {{models}}. Their cost is not included.', {
                  models: summary.unpricedModels.join(', '),
                })}
              </p>
            )}
          </div>
        )}
      </SettingsSection>
      <UsagePricingEditor
        models={summary?.byModel ?? []}
        catalog={summary?.pricing ?? {}}
        onChanged={() => void load(days)}
      />
    </SettingsPage>
  );
}

function RangePills({
  value,
  onChange,
}: {
  value: UsageRangeDays;
  onChange: (days: UsageRangeDays) => void;
}) {
  const { t } = useI18n();
  return (
    <div className="flex items-center gap-1.5">
      {USAGE_RANGE_DAYS.map((days) => (
        <button
          key={days}
          type="button"
          aria-pressed={value === days}
          onClick={() => onChange(days)}
          className={cn(
            'rounded-full px-3 py-1 font-mono text-xs transition-colors',
            value === days
              ? 'bg-foreground text-background'
              : 'bg-muted text-muted-foreground hover:text-foreground'
          )}
        >
          {t(RANGE_LABEL_KEYS[days])}
        </button>
      ))}
    </div>
  );
}

function StatGrid({ totals, previous }: { totals: UsageTotals; previous: UsageTotals }) {
  const { t } = useI18n();
  const cache = totals.cacheRead + totals.cacheWrite;
  const prevCache = previous.cacheRead + previous.cacheWrite;
  return (
    <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
      <StatCard
        label={t('Estimated cost')}
        value={formatCost(totals.cost)}
        delta={formatDelta(previous.cost, totals.cost)}
        tone="success"
      />
      <StatCard
        label={t('Total tokens')}
        value={formatTokens(totals.tokens)}
        delta={formatDelta(previous.tokens, totals.tokens)}
      />
      <StatCard
        label={t('Input tokens')}
        value={formatTokens(totals.input)}
        delta={formatDelta(previous.input, totals.input)}
      />
      <StatCard
        label={t('Output tokens')}
        value={formatTokens(totals.output)}
        delta={formatDelta(previous.output, totals.output)}
      />
      <StatCard
        label={t('Cache tokens')}
        value={formatTokens(cache)}
        delta={formatDelta(prevCache, cache)}
        tone="muted"
      />
      <StatCard
        label={t('Active time')}
        value={formatDurationMs(totals.activeMs)}
        delta={formatDelta(previous.activeMs, totals.activeMs)}
        tone="info"
      />
      <StatCard
        label={t('Sessions')}
        value={String(totals.sessions)}
        delta={formatDelta(previous.sessions, totals.sessions)}
      />
      <StatCard
        label={t('Messages')}
        value={totals.messages.toLocaleString()}
        delta={formatDelta(previous.messages, totals.messages)}
      />
    </div>
  );
}
