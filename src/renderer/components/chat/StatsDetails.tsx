import type { StreamThroughput } from '@shared/sessionStats';
import type { ProviderMonthlyUsage } from '@shared/usage/types';
import { useI18n } from '@/i18n';
import { formatTokens } from '@/stores/sessions/stats';
import { formatUsd } from './usageSegments';

const SPARK_W = 200;
const SPARK_H = 36;
const SPARK_PAD = 3;

/** 速率曲线：以 0 为底，标出峰值点（实心）与最近一步（空心） */
function Sparkline({ samples }: { samples: readonly number[] }) {
  const max = Math.max(...samples);
  const last = samples.length - 1;
  const x = (i: number) => SPARK_PAD + (i / last) * (SPARK_W - 2 * SPARK_PAD);
  const y = (v: number) =>
    SPARK_H - SPARK_PAD - (max > 0 ? (v / max) * (SPARK_H - 2 * SPARK_PAD) : 0);
  const line = samples
    .map((v, i) => `${i === 0 ? 'M' : 'L'}${x(i).toFixed(1)},${y(v).toFixed(1)}`)
    .join('');
  const base = (SPARK_H - SPARK_PAD).toFixed(1);
  const area = `${line}L${x(last).toFixed(1)},${base}L${x(0).toFixed(1)},${base}Z`;
  const peak = samples.indexOf(max);
  return (
    <svg
      data-slot="throughput-sparkline"
      viewBox={`0 0 ${SPARK_W} ${SPARK_H}`}
      className="block h-auto w-full"
      aria-hidden
    >
      <path d={area} className="fill-brand/15" />
      <path
        d={line}
        className="fill-none stroke-brand"
        strokeWidth={1.5}
        strokeLinejoin="round"
        strokeLinecap="round"
      />
      <circle cx={x(peak)} cy={y(max)} r={2.5} className="fill-brand" />
      {peak !== last && (
        <circle
          cx={x(last)}
          cy={y(samples[last])}
          r={2.5}
          className="fill-popover stroke-brand"
          strokeWidth={1.5}
        />
      )}
    </svg>
  );
}

/** 出字速率详情：状态栏速度段悬停提示与「会话统计」弹层共用 */
export function ThroughputDetail({ throughput }: { throughput: StreamThroughput }) {
  const { t } = useI18n();
  const parts = [
    throughput.avg !== undefined && t('Avg {{speed}}', { speed: throughput.avg }),
    throughput.peak !== undefined && t('Peak {{speed}}', { speed: throughput.peak }),
    throughput.latest !== undefined && t('Latest {{speed}}', { speed: throughput.latest }),
  ].filter(Boolean);
  const count = throughput.samples.length;
  return (
    <div data-slot="throughput-detail" className="flex flex-col gap-1">
      <span className="tabular-nums">{`${parts.join(' · ')} tok/s`}</span>
      {count >= 2 && <Sparkline samples={throughput.samples} />}
      <span className="text-[10px] text-muted-foreground">
        {count >= 2
          ? t('Last {{count}} steps · excludes first-token wait', { count })
          : t('Excludes first-token wait')}
      </span>
    </div>
  );
}

/** 参考费用：状态栏 token 段悬停提示与「会话统计」弹层共用 */
export function CostDetail({ costUsd }: { costUsd: number }) {
  const { t } = useI18n();
  return (
    <div data-slot="cost-detail" className="flex flex-col gap-0.5">
      <span className="tabular-nums">
        {t('Est. cost ≈ {{cost}}', { cost: formatUsd(costUsd) })}
      </span>
      <span className="text-[10px] text-muted-foreground">
        {t('Estimated at list prices; for reference only on subscription accounts')}
      </span>
    </div>
  );
}

/** Google AI Ultra 本地月用量。明确不是官方剩余额度。 */
export function GoogleAiUltraUsageDetail({ usage }: { usage: ProviderMonthlyUsage }) {
  const { t } = useI18n();
  const split = t('In {{input}} · Cache {{cache}} · Out {{output}}', {
    input: formatTokens(usage.totals.input),
    cache: formatTokens(usage.totals.cacheRead),
    output: formatTokens(usage.totals.output),
  });
  const thinking =
    usage.totals.reasoning > 0
      ? ` (${t('Think {{reasoning}}', { reasoning: formatTokens(usage.totals.reasoning) })})`
      : '';
  return (
    <div data-slot="google-ultra-usage-detail" className="flex flex-col gap-1.5 text-[11px]">
      <div className="text-muted-foreground tabular-nums">
        {usage.month} · {split}
        {thinking}
      </div>
      {usage.byModel.length === 0 ? (
        <div className="text-muted-foreground">{t('No usage yet this month')}</div>
      ) : (
        <ul className="flex flex-col gap-0.5 border-t border-border/50 pt-1">
          {usage.byModel.map((row) => (
            <li key={row.model} className="flex items-baseline justify-between gap-2">
              <span className="min-w-0 truncate text-foreground">{row.model}</span>
              <span className="shrink-0 tabular-nums text-muted-foreground">
                {formatTokens(row.tokens)}
              </span>
            </li>
          ))}
        </ul>
      )}
      <p className="border-t border-border/50 pt-1 text-[10px] text-muted-foreground">
        {t('Local estimate, not official Google remaining quota')}
      </p>
    </div>
  );
}
