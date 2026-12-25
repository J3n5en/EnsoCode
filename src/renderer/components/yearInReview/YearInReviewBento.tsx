import { formatCost, formatDurationMs, formatTokens } from '@shared/usage/format';
import type { YearInReviewOverview, YearInReviewStory } from '@shared/yearInReview/types';
import * as React from 'react';
import { EnsoMark } from '@/components/chat/EnsoMark';
import { useI18n } from '@/i18n';
import { cn } from '@/lib/utils';
import { EnsoHalo, QuirkEmblem } from './editorialPrimitives';
import { maskCostText } from './posterCanvas';

interface YearInReviewBentoProps {
  overview: YearInReviewOverview;
  story: YearInReviewStory;
  hideCost: boolean;
  onReplayStory: () => void;
  onReconfigure: () => void;
  onOpenPoster: () => void;
}

const HOUR_SLOTS = Array.from({ length: 24 }, (_, h) => h);

export function YearInReviewBento({
  overview,
  story,
  hideCost,
  onReplayStory,
  onReconfigure,
  onOpenPoster,
}: YearInReviewBentoProps) {
  const { t, locale } = useI18n();
  /** 纯统计版没有 AI 写的内容，不摆故事相关的板块 */
  const isAi = !story.isFallback;
  const [hoveredDay, setHoveredDay] = React.useState<string | null>(null);

  const maxDayTokens = React.useMemo(
    () => Math.max(1, ...overview.daily.map((d) => d.tokens)),
    [overview.daily]
  );
  const maxHourMessages = React.useMemo(
    () => Math.max(1, ...overview.hourlyMessages),
    [overview.hourlyMessages]
  );
  const totalProjectTokens = React.useMemo(
    () =>
      Math.max(
        1,
        overview.byProject.reduce((sum, p) => sum + p.tokens, 0)
      ),
    [overview.byProject]
  );

  const heatLevel = (tokens: number): string => {
    if (tokens <= 0) return 'bg-foreground/6';
    const ratio = tokens / maxDayTokens;
    if (ratio > 0.72) return 'bg-brand';
    if (ratio > 0.42) return 'bg-brand/70';
    if (ratio > 0.18) return 'bg-brand/42';
    return 'bg-brand/20';
  };

  const cachePct = Math.round(overview.cacheHitRate * 100);
  const costText = maskCostText(overview.totals.cost, hideCost);
  const savedText = hideCost
    ? '•••'
    : overview.cacheSavedCost !== null
      ? formatCost(overview.cacheSavedCost)
      : `${cachePct}%`;

  const evolution = overview.promptEvolution;
  const dayText = (ts: number) =>
    new Date(ts).toLocaleDateString(locale === 'zh' ? 'zh-CN' : 'en-US', {
      month: 'long',
      day: 'numeric',
    });
  const firstMonth =
    overview.firstSessionAt === null ? 1 : new Date(overview.firstSessionAt).getMonth() + 1;
  // 每 7 天一列；月份标签放在 1 号所在的那一列上
  const weekColumns = Math.max(1, Math.ceil(overview.daily.length / 7));
  const monthColumns = overview.daily.flatMap((d, i) =>
    d.day.endsWith('-01')
      ? [{ month: Number(d.day.slice(5, 7)), column: Math.floor(i / 7) + 1 }]
      : []
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* 顶栏快捷动作 */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-foreground/8 px-6 py-2.5 text-xs">
        <span className="text-[11px] text-muted-foreground">
          {t('Data as of {{date}}', { date: dayText(story.generatedAt) })}
        </span>
        <div className="flex flex-wrap items-center gap-2">
          {isAi && (
            <button
              type="button"
              onClick={onReplayStory}
              className="rounded-full border border-foreground/12 bg-background px-3 py-1 font-medium text-muted-foreground transition-colors hover:bg-accent/50 hover:text-foreground"
            >
              ↺ {t('Replay story')}
            </button>
          )}
          <button
            type="button"
            onClick={onReconfigure}
            className="rounded-full border border-foreground/12 bg-background px-3 py-1 font-medium text-muted-foreground transition-colors hover:bg-accent/50 hover:text-foreground"
          >
            {isAi ? t('Change model / tone') : t('Write an AI story')}
          </button>
          <button
            type="button"
            onClick={onOpenPoster}
            className="rounded-full bg-foreground px-3.5 py-1 font-medium text-background transition-opacity hover:opacity-90"
          >
            {t('Share posters')} →
          </button>
        </div>
      </div>

      <div className="flex-1 space-y-5 overflow-y-auto p-6">
        {/* 顶部杂志英雄卡：片名 + 副标题 + AI 收官引言 + Enso 印记 */}
        <div
          className="relative overflow-hidden rounded-2xl bg-card/95 p-6 shadow-xs ring-1 ring-foreground/8"
          style={{
            backgroundImage:
              'radial-gradient(circle at 92% 18%, color-mix(in oklch, var(--brand) 16%, transparent), transparent 52%)',
          }}
        >
          <div className="flex flex-col gap-5 sm:flex-row sm:items-center sm:justify-between">
            <div className="min-w-0 flex-1 space-y-2">
              <div className="font-mono text-[11px] uppercase tracking-[0.22em] text-brand">
                EnsoCode · {overview.year}
              </div>
              <h2 className="font-serif text-2xl font-bold tracking-tight sm:text-3xl">
                {isAi
                  ? story.movieTitle
                  : firstMonth > 1
                    ? t('Your {{year}}, since month {{month}}', {
                        year: overview.year,
                        month: firstMonth,
                      })
                    : t('Your {{year}}', { year: overview.year })}
              </h2>
              {isAi && (
                <p className="max-w-xl text-xs leading-relaxed text-muted-foreground">
                  {story.closingLetter}
                </p>
              )}
            </div>
            <div className="hidden shrink-0 sm:block">
              <EnsoHalo size={72} />
            </div>
          </div>

          {/* 嵌入式 4 列数据带 */}
          <div className="mt-5 grid grid-cols-2 gap-4 border-t border-foreground/8 pt-4 sm:grid-cols-4">
            <div>
              <div className="text-[11px] text-muted-foreground">{t('Active days / streak')}</div>
              <div className="mt-1 font-mono text-2xl font-light tracking-tight tabular-nums">
                {overview.activeDays}
                <span className="ml-1 text-xs text-muted-foreground">
                  / {overview.longestStreakDays} {t('days')}
                </span>
              </div>
            </div>
            <div>
              <div className="text-[11px] text-muted-foreground">{t('Active time')}</div>
              <div className="mt-1 font-mono text-2xl font-light tracking-tight text-brand tabular-nums">
                {formatDurationMs(overview.totals.activeMs)}
              </div>
              <div className="mt-0.5 text-[11px] text-muted-foreground">
                {t('From sessions still on this device')}
              </div>
            </div>
            <div>
              <div className="text-[11px] text-muted-foreground">{t('Total tokens')}</div>
              <div className="mt-1 font-mono text-2xl font-light tracking-tight tabular-nums">
                {formatTokens(overview.totals.tokens)}
              </div>
              <div className="mt-0.5 text-[11px] text-success">
                {t('Cache {{pct}}% · saved {{saved}}', { pct: cachePct, saved: savedText })}
              </div>
            </div>
            <div>
              <div className="text-[11px] text-muted-foreground">{t('Estimated cost')}</div>
              <div className="mt-1 font-mono text-2xl font-light tracking-tight tabular-nums">
                {costText}
              </div>
              <div className="mt-0.5 text-[11px] text-muted-foreground">
                {t('{{count}} sessions', { count: overview.totals.sessions.toLocaleString() })}
              </div>
            </div>
          </div>
        </div>

        {/* 365 天足迹热力图（带图例） */}
        <div className="rounded-2xl bg-card/90 p-5 ring-1 ring-foreground/8">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <div>
              <span className="font-semibold">
                {t('{{year}} Coding Footprint', { year: overview.year })}
              </span>
              {overview.peakDay && (
                <span className="text-muted-foreground">
                  {' '}
                  · {t('Peak day')}: {overview.peakDay.day} ({formatTokens(overview.peakDay.tokens)}
                  )
                </span>
              )}
            </div>
            <span className="font-mono text-[11px] text-muted-foreground">
              {hoveredDay ?? t('Hover a cell for daily stats')}
            </span>
          </div>
          <div className="mt-3.5 w-full">
            <div className="grid w-full grid-flow-col grid-rows-7 auto-cols-fr gap-[3px]">
              {overview.daily.map((d) => (
                <div
                  key={d.day}
                  onMouseEnter={() =>
                    setHoveredDay(
                      `${d.day} · ${d.tokens > 0 ? `${formatTokens(d.tokens)} tokens · ${t('{{count}} sessions', { count: d.sessions })}` : t('Rest day')}`
                    )
                  }
                  onMouseLeave={() => setHoveredDay(null)}
                  className={cn(
                    'aspect-square w-full rounded-[2.5px] transition-opacity hover:opacity-80',
                    heatLevel(d.tokens)
                  )}
                />
              ))}
            </div>
          </div>
          <div
            className="mt-1.5 grid w-full gap-x-[3px] text-[10px] text-muted-foreground"
            style={{ gridTemplateColumns: `repeat(${weekColumns}, minmax(0, 1fr))` }}
          >
            {monthColumns.map(({ month, column }) => (
              <span
                key={month}
                data-month={month}
                className="whitespace-nowrap"
                style={{ gridColumnStart: column, gridRowStart: 1, width: 0 }}
              >
                {t('Month {{month}}', { month })}
              </span>
            ))}
          </div>
          <div className="mt-2 flex justify-end text-[11px] text-muted-foreground">
            <div className="flex shrink-0 items-center gap-1">
              <span>{t('Less')}</span>
              <span className="h-2.5 w-2.5 rounded-[2px] bg-foreground/6" />
              <span className="h-2.5 w-2.5 rounded-[2px] bg-brand/20" />
              <span className="h-2.5 w-2.5 rounded-[2px] bg-brand/42" />
              <span className="h-2.5 w-2.5 rounded-[2px] bg-brand/70" />
              <span className="h-2.5 w-2.5 rounded-[2px] bg-brand" />
              <span>{t('More')}</span>
            </div>
          </div>
        </div>

        {/* 主力仓库占比 + 24h 作息节律 */}
        <div className="grid grid-cols-1 gap-4 text-xs md:grid-cols-2">
          <div className="space-y-3 rounded-2xl bg-card/90 p-5 ring-1 ring-foreground/8">
            <div className="font-mono text-[11px] uppercase tracking-[0.16em] text-muted-foreground">
              {t('Top projects')}
            </div>
            <div className="space-y-3">
              {overview.byProject.slice(0, 4).map((p, idx) => {
                const pct = Math.max(4, Math.round((p.tokens / totalProjectTokens) * 100));
                return (
                  <div key={p.project || `p-${idx}`} className="space-y-1">
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate font-mono font-medium">
                        {p.project || 'workspace'}
                      </span>
                      <span className="shrink-0 font-mono text-[11px] text-muted-foreground">
                        {pct}%
                        {p.sessions > 0 && ` · ${t('{{count}} sessions', { count: p.sessions })}`}
                      </span>
                    </div>
                    <div className="h-1.5 overflow-hidden rounded-full bg-foreground/6">
                      <div
                        className={cn(
                          'h-full rounded-full',
                          idx === 0 ? 'bg-brand' : 'bg-brand/45'
                        )}
                        style={{ width: `${pct}%` }}
                      />
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          <div className="flex flex-col justify-between rounded-2xl bg-card/90 p-5 ring-1 ring-foreground/8">
            <div className="flex items-center justify-between">
              <span className="font-mono text-[11px] uppercase tracking-[0.16em] text-muted-foreground">
                {t('When you were chatting')}
              </span>
              {overview.latestNight && (
                <span className="font-mono text-[11px] text-brand">
                  {t('Latest light on')} {overview.latestNight.hourLabel}
                </span>
              )}
            </div>
            <div className="mt-4 flex h-24 items-end gap-[3px] border-b border-foreground/8 pb-2">
              {HOUR_SLOTS.map((hr) => {
                const v = overview.hourlyMessages[hr] ?? 0;
                const pct = v > 0 ? Math.max(8, Math.round((v / maxHourMessages) * 100)) : 4;
                const night = hr >= 22 || hr < 5;
                return (
                  <div
                    key={hr}
                    className={cn('flex-1 rounded-t-full', night ? 'bg-brand' : 'bg-brand/24')}
                    style={{ height: `${pct}%` }}
                  />
                );
              })}
            </div>
            <div className="mt-2 flex justify-between font-mono text-[11px] text-muted-foreground">
              <span>00</span>
              <span>06</span>
              <span>12</span>
              <span>18</span>
              <span>23</span>
            </div>
          </div>
        </div>

        {/* 三幕年度主线 */}
        {isAi && (
          <div className="space-y-3">
            <div className="font-mono text-[11px] uppercase tracking-[0.18em] text-muted-foreground">
              {t('Three Acts of {{year}}', { year: overview.year })}
            </div>
            <div className="grid grid-cols-1 gap-3 text-xs md:grid-cols-3">
              {story.chapters.slice(0, 3).map((ch, idx) => (
                <div
                  key={`${ch.monthLabel}:${ch.title}`}
                  className="rounded-2xl bg-card/90 p-4 ring-1 ring-foreground/8"
                >
                  <div className="flex items-center justify-between font-mono text-[11px]">
                    <span className="text-brand">{ch.monthLabel}</span>
                    <span className="text-muted-foreground">{t('Act {{n}}', { n: idx + 1 })}</span>
                  </div>
                  <div className="mt-2 text-sm font-semibold tracking-tight text-foreground">
                    {ch.title}
                  </div>
                  {ch.quote && (
                    <p className="mt-1.5 line-clamp-2 font-serif text-[13px]">“{ch.quote}”</p>
                  )}
                  <p className="mt-1.5 leading-relaxed text-muted-foreground">{ch.summary}</p>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* 提问方式的变化 */}
        {evolution && (
          <div className="space-y-3 rounded-2xl bg-card/90 p-5 text-xs ring-1 ring-foreground/8">
            <div className="text-sm font-semibold">{story.evolutionHeadline}</div>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              {[
                {
                  label: t('At first'),
                  chars: evolution.earlyAvgChars,
                  sample: story.evolutionEarlySample,
                },
                {
                  label: t('Lately'),
                  chars: evolution.lateAvgChars,
                  sample: story.evolutionLateSample,
                },
              ].map(({ label, chars, sample }) => (
                <div key={label} className="space-y-2 rounded-xl bg-muted/35 px-4 py-3">
                  <div className="flex items-center justify-between text-[11px] text-muted-foreground">
                    <span>{label}</span>
                    <span>{t('{{count}} characters on average', { count: chars })}</span>
                  </div>
                  {sample && (
                    <p className="line-clamp-3 font-serif text-[13px] leading-relaxed">
                      “{sample}”
                    </p>
                  )}
                </div>
              ))}
            </div>
            {isAi && story.evolutionCommentary && (
              <p className="leading-relaxed text-muted-foreground">{story.evolutionCommentary}</p>
            )}
          </div>
        )}

        {/* 反差定律 + 原话 */}
        <div className={cn('grid grid-cols-1 gap-4 text-xs', isAi && 'md:grid-cols-2')}>
          {isAi && (
            <div className="space-y-3 rounded-2xl bg-card/90 p-5 ring-1 ring-foreground/8">
              <div className="font-mono text-[11px] uppercase tracking-[0.16em] text-muted-foreground">
                {t('Your Signature Coding Laws')}
              </div>
              <div className="space-y-2.5">
                {story.quirks.slice(0, 3).map((q, idx) => (
                  <div
                    key={`${q.title}:${q.metricTag}`}
                    className="flex items-start gap-3 rounded-xl bg-muted/40 px-3.5 py-3"
                  >
                    <div className="shrink-0 scale-75 origin-top-left">
                      <QuirkEmblem variant={(idx % 3) as 0 | 1 | 2} />
                    </div>
                    <div className="-ml-2 min-w-0 flex-1">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-semibold text-foreground">{q.title}</span>
                        <span className="shrink-0 font-mono text-[11px] text-muted-foreground">
                          {q.metricTag}
                        </span>
                      </div>
                      <p className="mt-0.5 leading-relaxed text-muted-foreground">
                        {q.description}
                      </p>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {(story.memorableQuotes.length > 0 || overview.firstMessage) && (
            <div className="space-y-3 rounded-2xl bg-card/90 p-5 ring-1 ring-foreground/8">
              <div className="font-mono text-[11px] uppercase tracking-[0.16em] text-muted-foreground">
                {t('What You Said')}
              </div>
              <div className="space-y-2.5">
                {story.memorableQuotes.length > 0 ? (
                  story.memorableQuotes.slice(0, 3).map((q) => (
                    <div
                      key={`${q.date}:${q.quote}`}
                      className="space-y-1.5 rounded-xl bg-muted/35 px-3.5 py-3"
                    >
                      <div className="font-serif text-[13px] font-medium text-foreground">
                        “{q.quote}”
                      </div>
                      <div className="flex items-start gap-1.5 text-muted-foreground">
                        <span className="mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-brand/12 text-brand">
                          <EnsoMark className="h-2.5 w-2.5" />
                        </span>
                        <span>
                          {q.date}
                          {q.project ? ` · ${q.project}` : ''} · {q.aiAside}
                        </span>
                      </div>
                    </div>
                  ))
                ) : overview.firstMessage ? (
                  <div className="space-y-1.5 rounded-xl bg-muted/35 px-3.5 py-3">
                    <div className="font-serif text-[13px] font-medium text-foreground">
                      “{overview.firstMessage.text}”
                    </div>
                    <div className="text-muted-foreground">
                      {t('Your first message')} · {overview.firstMessage.dateLabel}
                    </div>
                  </div>
                ) : null}
              </div>
              {overview.topPhrases.length > 0 && (
                <div className="flex flex-wrap gap-1.5">
                  {overview.topPhrases.slice(0, 6).map((p) => (
                    <span key={p.phrase} className="rounded-full bg-muted/80 px-2.5 py-0.5">
                      {p.phrase} <span className="text-muted-foreground">× {p.count}</span>
                    </span>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
