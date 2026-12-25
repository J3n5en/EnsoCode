import { formatDurationMs, formatTokens } from '@shared/usage/format';
import type {
  YearInReviewOverview,
  YearInReviewStory as YearInReviewStoryData,
  YearStoryQuiz,
} from '@shared/yearInReview/types';
import { AnimatePresence, motion } from 'framer-motion';
import * as React from 'react';
import { EnsoMark } from '@/components/chat/EnsoMark';
import { useI18n } from '@/i18n';
import { cn } from '@/lib/utils';
import {
  AiEditorialNote,
  AmbientAurora,
  ConfettiBurst,
  CountUpNumber,
  EnsoHalo,
  SpotlightStage,
  TypewriterText,
} from './editorialPrimitives';

interface YearInReviewStoryProps {
  overview: YearInReviewOverview;
  story: YearInReviewStoryData;
  onSkipToOverview: () => void;
  onFinish: () => void;
}

type Scene = 'opening' | 'rhythm' | 'acts' | 'night' | 'words' | 'letter';

const SCENE_LABELS: Record<Scene, string> = {
  opening: 'Prologue & First Message',
  rhythm: 'Yearly Rhythm',
  acts: 'Three Acts',
  night: 'Late Night',
  words: 'What You Said',
  letter: 'Closing Letter',
};

/** 没有素材的幕直接不出现，不拿空话占位 */
function scenesOf(overview: YearInReviewOverview, story: YearInReviewStoryData): Scene[] {
  const scenes: Scene[] = ['opening', 'rhythm'];
  if (story.chapters.length > 0) scenes.push('acts');
  if (overview.latestNight) scenes.push('night');
  if (story.memorableQuotes.length > 0 || story.quiz) scenes.push('words');
  return [...scenes, 'letter'];
}

/** 从有数据的第一个月到最后一个月；年中才开始用的人不会看到一排空柱子 */
function monthsWithData(overview: YearInReviewOverview): number[] {
  const { firstSessionAt, lastSessionAt } = overview;
  if (firstSessionAt === null || lastSessionAt === null) return [];
  const first = new Date(firstSessionAt).getMonth() + 1;
  const last = new Date(lastSessionAt).getMonth() + 1;
  return Array.from({ length: Math.max(1, last - first + 1) }, (_, i) => first + i);
}

const HOUR_SLOTS = Array.from({ length: 24 }, (_, h) => h);

const TOP_PERF_L = ['tl1', 'tl2', 'tl3', 'tl4', 'tl5', 'tl6', 'tl7', 'tl8'];
const TOP_PERF_R = ['tr1', 'tr2', 'tr3', 'tr4'];
const BOT_PERF = [
  'b1',
  'b2',
  'b3',
  'b4',
  'b5',
  'b6',
  'b7',
  'b8',
  'b9',
  'b10',
  'b11',
  'b12',
  'b13',
  'b14',
];

const STARS = [
  { id: 's1', x: '8%', y: '14%', s: 2.2, dur: 3.2, delay: 0 },
  { id: 's2', x: '19%', y: '28%', s: 1.6, dur: 4.1, delay: 0.7 },
  { id: 's3', x: '31%', y: '10%', s: 2.5, dur: 2.8, delay: 1.2 },
  { id: 's4', x: '46%', y: '18%', s: 1.6, dur: 3.6, delay: 0.4 },
  { id: 's5', x: '68%', y: '12%', s: 2.2, dur: 3.0, delay: 1.5 },
  { id: 's6', x: '82%', y: '22%', s: 2.6, dur: 3.9, delay: 0.3 },
  { id: 's7', x: '91%', y: '16%', s: 1.5, dur: 4.5, delay: 1.8 },
  { id: 's8', x: '13%', y: '68%', s: 1.6, dur: 3.4, delay: 0.9 },
  { id: 's9', x: '86%', y: '72%', s: 2.2, dur: 2.9, delay: 1.1 },
  { id: 's10', x: '74%', y: '34%', s: 1.6, dur: 4.2, delay: 0.5 },
  { id: 's11', x: '24%', y: '82%', s: 2.0, dur: 3.7, delay: 1.4 },
  { id: 's12', x: '58%', y: '8%', s: 1.6, dur: 3.1, delay: 0.2 },
];

const slideVariants = {
  enter: (dir: number) => ({ opacity: 0, x: dir >= 0 ? 44 : -44, scale: 0.985 }),
  center: { opacity: 1, x: 0, scale: 1 },
  exit: (dir: number) => ({ opacity: 0, x: dir >= 0 ? -44 : 44, scale: 0.985 }),
};

function StoryQuiz({
  quiz,
  aside,
  phrases,
}: {
  quiz: YearStoryQuiz;
  aside: string;
  phrases: YearInReviewOverview['topPhrases'];
}) {
  const [picked, setPicked] = React.useState<number | null>(null);
  const answered = picked !== null;
  const right = picked === quiz.answerIndex;
  const showsCounts = phrases.some((item) => quiz.options.includes(item.phrase));

  return (
    <div className="relative mx-auto max-w-xl space-y-3 border-t border-foreground/8 pt-5">
      {right && <ConfettiBurst />}
      <p className="text-sm font-semibold">{quiz.question}</p>
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        {quiz.options.map((option, idx) => {
          const correct = idx === quiz.answerIndex;
          const count = phrases.find((item) => item.phrase === option)?.count;
          return (
            <button
              key={option}
              type="button"
              disabled={answered}
              title={option}
              onClick={() => setPicked(idx)}
              className={cn(
                'min-w-0 rounded-xl px-3 py-2.5 text-[13px] ring-1 transition-colors',
                !answered && 'bg-card/92 shadow-xs ring-foreground/10 hover:ring-brand/50',
                answered && correct && 'bg-success/12 font-medium ring-success/60',
                answered && !correct && 'bg-card/60 text-muted-foreground ring-foreground/6',
                idx === picked && !correct && 'ring-destructive/55'
              )}
            >
              <span className="block truncate">{option}</span>
              {/* 选项是口头禅时先占位，答完出现次数不顶动下面的内容 */}
              {showsCounts && (
                <span className="block font-mono text-[11px] text-muted-foreground">
                  {answered && count ? `× ${count}` : '\u00a0'}
                </span>
              )}
            </button>
          );
        })}
      </div>
      <p aria-live="polite" className="min-h-5 text-xs text-muted-foreground">
        {answered && `${right ? quiz.rightReaction : quiz.wrongReaction} ${aside}`}
      </p>
    </div>
  );
}

export function YearInReviewStory({
  overview,
  story,
  onSkipToOverview,
  onFinish,
}: YearInReviewStoryProps) {
  const { t } = useI18n();
  const [index, setIndex] = React.useState(0);
  const [direction, setDirection] = React.useState(1);

  // 各幕专属互动状态
  const [lockedMonth, setLockedMonth] = React.useState<number | null>(null);
  const [activeAct, setActiveAct] = React.useState(0);
  const [selectedHour, setSelectedHour] = React.useState<number | null>(null);
  const [quoteIdx, setQuoteIdx] = React.useState(0);
  const [stamped, setStamped] = React.useState(false);

  // 深夜一幕的三段式入夜进程：白昼 → 暮色黄昏 → 深邃星空，也支持悬停/点击小时柱微调天色
  const [skyStage, setSkyStage] = React.useState<'day' | 'dusk' | 'night'>('day');

  const scenes = React.useMemo(() => scenesOf(overview, story), [overview, story]);
  const scene = scenes[index] ?? 'letter';
  const isLast = index >= scenes.length - 1;
  const isMidnight = scene === 'night';

  React.useEffect(() => {
    if (!isMidnight) {
      setSkyStage('day');
      return;
    }
    setSkyStage('day');
    const tDusk = window.setTimeout(() => setSkyStage('dusk'), 110);
    const tNight = window.setTimeout(() => setSkyStage('night'), 920);
    return () => {
      window.clearTimeout(tDusk);
      window.clearTimeout(tNight);
    };
  }, [isMidnight]);

  const hourSkyMode: 'day' | 'dusk' | 'night' = !isMidnight
    ? 'day'
    : skyStage !== 'night'
      ? skyStage
      : selectedHour !== null && selectedHour >= 6 && selectedHour < 17
        ? 'day'
        : selectedHour !== null && selectedHour >= 17 && selectedHour < 21
          ? 'dusk'
          : 'night';
  const darkChrome = isMidnight && hourSkyMode !== 'day';

  const jumpTo = React.useCallback(
    (next: number) => {
      if (next === index) return;
      setDirection(next > index ? 1 : -1);
      setIndex(next);
    },
    [index]
  );

  const goNext = React.useCallback(() => {
    if (!isLast) {
      setDirection(1);
      setIndex((i) => i + 1);
    } else {
      onFinish();
    }
  }, [isLast, onFinish]);

  const goPrev = React.useCallback(() => {
    if (index > 0) {
      setDirection(-1);
      setIndex((i) => i - 1);
    }
  }, [index]);

  React.useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
      if (e.key === 'ArrowRight') {
        e.preventDefault();
        goNext();
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        goPrev();
      }
    };
    // 捕获阶段监听：Base UI 的 DialogPopup 会拦下方向键，冒泡到不了 window
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [goNext, goPrev]);

  const topProject = overview.byProject[0]?.project || 'workspace';
  const peakMonthIdx = overview.monthlyTokens.reduce(
    (best, val, idx, arr) => (val > arr[best] ? idx : best),
    0
  );
  const maxMonthVal = Math.max(1, ...overview.monthlyTokens);
  const maxHourVal = Math.max(1, ...overview.hourlyMessages);
  const auroraMood = isMidnight
    ? 'midnight'
    : scene === 'letter'
      ? 'celebrate'
      : scene === 'opening' || scene === 'words'
        ? 'warm'
        : 'default';

  const clockParts = (overview.latestNight?.hourLabel ?? '23:30').split(':');
  const displayMonth = lockedMonth ?? peakMonthIdx + 1;
  const months = monthsWithData(overview);

  const renderChapter = () => {
    switch (scene) {
      // 电影片名开场 + 逐字书写的年初第一句话票根
      case 'opening':
        return (
          <div className="space-y-6 text-center">
            <div className="flex flex-col items-center space-y-3">
              <motion.div
                initial={{ scale: 0.78, opacity: 0 }}
                animate={{ scale: 1, opacity: 1 }}
                transition={{ type: 'spring', stiffness: 260, damping: 20 }}
              >
                <EnsoHalo size={68} spinning />
              </motion.div>
              <motion.h2
                initial={{ opacity: 0, y: 12 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ delay: 0.16, duration: 0.36 }}
                className="font-serif text-3xl font-bold tracking-tight sm:text-[42px] sm:leading-tight"
              >
                {story.movieTitle}
              </motion.h2>
              <motion.p
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                transition={{ delay: 0.26 }}
                className="max-w-md text-sm text-muted-foreground"
              >
                {story.movieSubtitle}
              </motion.p>
            </div>

            <motion.div
              initial={{ opacity: 0, y: 16 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ delay: 0.34, duration: 0.4, ease: [0.22, 1, 0.36, 1] }}
              className="mx-auto max-w-lg overflow-hidden rounded-2xl bg-card/92 text-left shadow-sm ring-1 ring-foreground/8"
            >
              <div className="flex items-center justify-between border-b border-dashed border-foreground/12 bg-muted/35 px-4 py-2 font-mono text-[11px] text-muted-foreground">
                <span>
                  {t('Your first message')}
                  {overview.firstMessage ? ` · ${overview.firstMessage.dateLabel}` : ''}
                </span>
                <span>{overview.firstMessage?.project || topProject}</span>
              </div>
              <div className="space-y-3.5 p-5">
                {overview.firstMessage?.text && (
                  <blockquote className="relative pl-4 font-serif text-[15px] leading-relaxed text-foreground">
                    <span className="absolute top-0 left-0 h-full w-0.5 rounded-full bg-brand/60" />
                    “<TypewriterText text={overview.firstMessage.text} speedMs={24} />”
                  </blockquote>
                )}
                <AiEditorialNote
                  text={story.firstMessageCommentary}
                  delay={Math.min(1.1, 0.42 + (overview.firstMessage?.text.length ?? 0) * 0.02)}
                  className="bg-muted/35 px-3.5 py-3 shadow-none ring-0"
                />
              </div>
            </motion.div>
          </div>
        );

      // 全年节律（点击锁定任意月份查看消耗）
      case 'rhythm':
        return (
          <div className="space-y-5 text-center">
            <motion.div
              initial={{ opacity: 0, y: 10 }}
              animate={{ opacity: 1, y: 0 }}
              className="flex items-center justify-center gap-6"
            >
              <div>
                <div className="font-mono text-3xl font-light tracking-tighter text-foreground">
                  <CountUpNumber value={overview.activeDays} />
                </div>
                <div className="text-[11px] text-muted-foreground">{t('Active days')}</div>
              </div>
              <span className="h-7 w-px bg-foreground/12" />
              <div>
                <div className="font-mono text-3xl font-light tracking-tighter text-brand">
                  <CountUpNumber value={overview.longestStreakDays} />
                  <span className="ml-1 text-sm">{t('days')}</span>
                </div>
                <div className="text-[11px] text-muted-foreground">{t('Best streak')}</div>
              </div>
            </motion.div>

            <motion.h2
              initial={{ opacity: 0, y: 10 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ delay: 0.1 }}
              className="text-2xl font-semibold tracking-tight"
            >
              {t('Month {{month}} was your peak sprint', { month: peakMonthIdx + 1 })}
            </motion.h2>

            <motion.div
              initial={{ opacity: 0, y: 14 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ delay: 0.18 }}
              className="mx-auto max-w-lg rounded-2xl bg-card/92 p-5 shadow-xs ring-1 ring-foreground/8"
            >
              <div className="mb-3 flex items-center justify-between font-mono text-xs text-muted-foreground">
                <span>{t('Click a month to inspect')}</span>
                <motion.span
                  key={displayMonth}
                  initial={{ opacity: 0, y: -4 }}
                  animate={{ opacity: 1, y: 0 }}
                  className="font-semibold text-brand"
                >
                  {t('Month {{month}}', { month: displayMonth })} ·{' '}
                  {formatTokens(overview.monthlyTokens[displayMonth - 1] ?? 0)} tokens
                </motion.span>
              </div>
              <div className="flex h-32 items-end gap-2 border-b border-foreground/8 pb-2 [&>button]:mx-auto [&>button]:max-w-16">
                {months.map((monthNum, m) => {
                  const val = overview.monthlyTokens[monthNum - 1] ?? 0;
                  const pct = val > 0 ? Math.max(10, Math.round((val / maxMonthVal) * 100)) : 4;
                  const peak = monthNum === peakMonthIdx + 1;
                  const selected = displayMonth === monthNum;
                  return (
                    <button
                      key={monthNum}
                      type="button"
                      onClick={() => setLockedMonth(monthNum)}
                      aria-label={t('Month {{month}}', { month: monthNum })}
                      className="group flex h-full flex-1 flex-col items-center justify-end"
                    >
                      <motion.div
                        initial={{ height: 0 }}
                        animate={{ height: `${pct}%`, scaleY: selected ? 1.04 : 1 }}
                        whileHover={{ scaleY: 1.07 }}
                        transition={{
                          height: { duration: 0.55, delay: m * 0.04, ease: [0.22, 1, 0.36, 1] },
                          scaleY: { type: 'spring', stiffness: 360, damping: 22 },
                        }}
                        style={{ transformOrigin: 'bottom' }}
                        className={cn(
                          'w-full rounded-t-md transition-colors',
                          selected
                            ? 'bg-brand shadow-[0_0_18px_-2px_color-mix(in_oklch,var(--brand)_65%,transparent)]'
                            : peak
                              ? 'bg-brand/60 group-hover:bg-brand'
                              : 'bg-brand/24 group-hover:bg-brand/50'
                        )}
                      />
                    </button>
                  );
                })}
              </div>
              <div className="mt-2 flex gap-2 font-mono text-[11px] text-muted-foreground">
                {months.map((monthNum) => (
                  <button
                    key={monthNum}
                    type="button"
                    onClick={() => setLockedMonth(monthNum)}
                    className={cn(
                      'mx-auto max-w-16 flex-1 text-center transition-colors',
                      displayMonth === monthNum ? 'font-bold text-brand' : 'hover:text-foreground'
                    )}
                  >
                    {monthNum}
                  </button>
                ))}
              </div>
            </motion.div>

            <AiEditorialNote text={story.peakMonthCommentary} delay={0.36} />
          </div>
        );

      // 电影胶片分镜放映厅（大银幕 + 35mm 齿孔胶片条切换三幕）
      case 'acts': {
        const acts = story.chapters.slice(0, 3);
        const safeAct = acts.length > 0 ? activeAct % acts.length : 0;
        const currentAct = acts[safeAct];
        return (
          <div className="space-y-5">
            <motion.div
              initial={{ opacity: 0, y: 8 }}
              animate={{ opacity: 1, y: 0 }}
              className="space-y-1 text-center"
            >
              <div className="font-mono text-[11px] uppercase tracking-[0.24em] text-muted-foreground">
                {t('Curated from {{count}} sessions', { count: overview.totals.sessions })}
              </div>
              <h2 className="font-serif text-2xl font-bold tracking-tight sm:text-3xl">
                {t('Your Three Acts of {{year}}', { year: overview.year })}
              </h2>
            </motion.div>

            {/* 宽银幕电影放映框 */}
            {currentAct && (
              <div className="mx-auto max-w-xl overflow-hidden rounded-2xl bg-[#14131a] text-white shadow-xl ring-1 ring-white/12">
                {/* 胶片顶部齿孔带 */}
                <div
                  aria-hidden="true"
                  className="flex items-center justify-between border-b border-white/10 bg-black/50 px-4 py-1.5"
                >
                  <div className="flex items-center gap-2">
                    {TOP_PERF_L.map((id) => (
                      <span key={id} className="h-1.5 w-3 rounded-[2px] bg-white/16" />
                    ))}
                  </div>
                  <span className="font-mono text-[10px] tracking-[0.22em] text-amber-200/80">
                    REEL {overview.year} · SCENE 0{safeAct + 1} / 0{acts.length}
                  </span>
                  <div className="hidden items-center gap-2 sm:flex">
                    {TOP_PERF_R.map((id) => (
                      <span key={id} className="h-1.5 w-3 rounded-[2px] bg-white/16" />
                    ))}
                  </div>
                </div>

                {/* 银幕主画面 + 放映光束 */}
                <button
                  type="button"
                  onClick={() => setActiveAct((a) => (a + 1) % acts.length)}
                  className="group relative block min-h-[208px] w-full overflow-hidden px-7 py-7 text-left"
                >
                  <motion.div
                    aria-hidden="true"
                    key={`beam-${safeAct}`}
                    initial={{ opacity: 0.45, scale: 0.92 }}
                    animate={{ opacity: 1, scale: 1 }}
                    transition={{ duration: 0.6 }}
                    className="pointer-events-none absolute inset-0"
                    style={{
                      background:
                        safeAct === 0
                          ? 'radial-gradient(ellipse at 18% 15%, rgba(251,191,36,0.22), transparent 62%)'
                          : safeAct === 1
                            ? 'radial-gradient(ellipse at 50% 10%, color-mix(in oklch, var(--brand) 34%, transparent), transparent 64%)'
                            : 'radial-gradient(ellipse at 82% 15%, rgba(16,185,129,0.22), transparent 62%)',
                    }}
                  />

                  <AnimatePresence mode="wait">
                    <motion.div
                      key={`${currentAct.monthLabel}:${safeAct}`}
                      initial={{ opacity: 0, y: 12, filter: 'blur(3px)' }}
                      animate={{ opacity: 1, y: 0, filter: 'blur(0px)' }}
                      exit={{ opacity: 0, y: -10, filter: 'blur(2px)' }}
                      transition={{ duration: 0.3, ease: [0.22, 1, 0.36, 1] }}
                      className="relative space-y-3"
                    >
                      <div className="flex items-center justify-between font-mono text-xs">
                        <span className="inline-flex items-center gap-2 text-amber-200">
                          <span className="h-1.5 w-1.5 rounded-full bg-amber-300" />
                          <span>{t('Act {{n}}', { n: safeAct + 1 })}</span>
                          <span className="text-white/35">·</span>
                          <span>{currentAct.monthLabel}</span>
                        </span>
                        <span className="text-[11px] text-white/45 transition-colors group-hover:text-white/75">
                          00:0{safeAct + 1}:24 · 24FPS
                        </span>
                      </div>

                      <h3 className="font-serif text-2xl font-bold tracking-tight text-white sm:text-[26px]">
                        {currentAct.title}
                      </h3>

                      {currentAct.quote && (
                        <p className="max-w-lg border-l-2 border-amber-300/60 pl-3 font-serif text-[15px] text-amber-100">
                          “{currentAct.quote}”
                        </p>
                      )}
                      <p className="grid max-w-lg text-[13.5px] leading-[1.75] text-white/80">
                        <span
                          aria-hidden="true"
                          className="invisible col-start-1 row-start-1 select-none"
                        >
                          {currentAct.summary}
                        </span>
                        <span className="col-start-1 row-start-1">
                          <TypewriterText
                            text={currentAct.summary}
                            speedMs={20}
                            delayMs={120}
                            interactive={false}
                            cursorClassName="bg-amber-200"
                          />
                        </span>
                      </p>
                    </motion.div>
                  </AnimatePresence>
                </button>

                {/* 胶片底部齿孔带 */}
                <div
                  aria-hidden="true"
                  className="flex items-center justify-between border-t border-white/10 bg-black/50 px-4 py-1.5"
                >
                  {BOT_PERF.map((id) => (
                    <span key={id} className="h-1.5 w-3 rounded-[2px] bg-white/14" />
                  ))}
                </div>
              </div>
            )}

            {/* 底部 3 格胶片缩略条（点击切幕） */}
            <div className="mx-auto grid max-w-xl grid-cols-3 gap-2.5">
              {acts.map((ch, i) => {
                const active = safeAct === i;
                return (
                  <motion.button
                    key={`${ch.monthLabel}:${ch.title}`}
                    type="button"
                    onClick={() => setActiveAct(i)}
                    whileHover={{ y: -2 }}
                    whileTap={{ scale: 0.98 }}
                    className={cn(
                      'relative overflow-hidden rounded-xl px-3.5 py-3 text-left transition-all ring-1',
                      active
                        ? 'bg-foreground text-background shadow-md ring-foreground'
                        : 'bg-card/85 text-foreground ring-foreground/10 hover:bg-card'
                    )}
                  >
                    <div className="flex items-center justify-between font-mono text-[10px] opacity-75">
                      <span>{t('Act {{n}}', { n: i + 1 })}</span>
                      <span>{ch.monthLabel}</span>
                    </div>
                    <div className="mt-1 truncate text-xs font-semibold">{ch.title}</div>
                  </motion.button>
                );
              })}
            </div>
          </div>
        );
      }

      // 由白天→黄昏→深夜平滑入夜的 24H 观星台
      case 'night': {
        const isDarkText = hourSkyMode !== 'day';
        return (
          <div
            className={cn(
              'relative space-y-5 text-center transition-colors duration-1000',
              isDarkText ? 'text-white' : 'text-foreground'
            )}
          >
            {/* 星空随夜幕降临缓缓浮现 */}
            <motion.div
              aria-hidden="true"
              initial={{ opacity: 0 }}
              animate={{ opacity: hourSkyMode === 'night' ? 1 : hourSkyMode === 'dusk' ? 0.35 : 0 }}
              transition={{ duration: 1.2, ease: 'easeInOut' }}
              className="pointer-events-none absolute -inset-8 overflow-hidden"
            >
              {STARS.map((star) => (
                <motion.span
                  key={star.id}
                  animate={{ opacity: [0.22, 0.95, 0.22], scale: [0.85, 1.25, 0.85] }}
                  transition={{
                    duration: star.dur,
                    delay: star.delay,
                    repeat: Number.POSITIVE_INFINITY,
                    ease: 'easeInOut',
                  }}
                  className="absolute rounded-full bg-amber-100"
                  style={{ left: star.x, top: star.y, width: star.s, height: star.s }}
                />
              ))}
            </motion.div>

            {/* 太阳西沉 → 弯月升起的天体交替 */}
            <div className="relative space-y-2">
              <div className="relative mx-auto flex h-10 w-24 items-center justify-center overflow-hidden">
                <motion.div
                  aria-hidden="true"
                  initial={{ y: 0, opacity: 1, scale: 1 }}
                  animate={{
                    y: hourSkyMode === 'day' ? 0 : hourSkyMode === 'dusk' ? 12 : 28,
                    opacity: hourSkyMode === 'day' ? 1 : hourSkyMode === 'dusk' ? 0.75 : 0,
                    scale: hourSkyMode === 'day' ? 1 : 0.85,
                  }}
                  transition={{ duration: 1.15, ease: [0.22, 1, 0.36, 1] }}
                  className="absolute h-6 w-6 rounded-full bg-gradient-to-br from-amber-300 to-orange-400 shadow-[0_0_24px_rgba(251,146,60,0.65)]"
                />
                <motion.svg
                  aria-hidden="true"
                  viewBox="0 0 24 24"
                  initial={{ y: 26, opacity: 0, rotate: -25 }}
                  animate={{
                    y: hourSkyMode === 'night' ? 0 : hourSkyMode === 'dusk' ? 10 : 26,
                    opacity: hourSkyMode === 'night' ? 1 : hourSkyMode === 'dusk' ? 0.45 : 0,
                    rotate: hourSkyMode === 'night' ? 0 : -18,
                  }}
                  transition={{ duration: 1.25, ease: [0.22, 1, 0.36, 1] }}
                  className="absolute h-6 w-6 fill-amber-200 drop-shadow-[0_0_16px_rgba(251,191,36,0.55)]"
                >
                  <path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z" />
                </motion.svg>
              </div>

              <div
                className={cn(
                  'font-mono text-[11px] uppercase tracking-[0.24em] transition-colors duration-1000',
                  isDarkText ? 'text-amber-200/85' : 'text-amber-700'
                )}
              >
                {t('{{count}} late-night sessions after 22:00', {
                  count: overview.lateNightSessions,
                })}
              </div>

              {/* 呼吸冒号发光时钟 */}
              <div
                className={cn(
                  'flex items-baseline justify-center pt-0.5 font-mono text-6xl font-extralight tracking-tighter tabular-nums transition-colors duration-1000 sm:text-7xl',
                  isDarkText
                    ? 'text-amber-200 drop-shadow-[0_0_28px_rgba(251,191,36,0.42)]'
                    : 'text-foreground'
                )}
              >
                {overview.latestNight ? (
                  <>
                    <span>{clockParts[0]}</span>
                    <motion.span
                      animate={{ opacity: [1, 0.25, 1] }}
                      transition={{ duration: 1.4, repeat: Number.POSITIVE_INFINITY }}
                      className="mx-0.5"
                    >
                      :
                    </motion.span>
                    <span>{clockParts[1]}</span>
                  </>
                ) : (
                  <span>—</span>
                )}
              </div>
              <div
                className={cn(
                  'text-xs transition-colors duration-1000',
                  isDarkText ? 'text-white/60' : 'text-muted-foreground'
                )}
              >
                {t('Latest light on')}
                {overview.latestNight?.dateLabel ? ` · ${overview.latestNight.dateLabel}` : ''}
              </div>
            </div>

            <div
              className={cn(
                'relative mx-auto max-w-lg rounded-2xl p-5 backdrop-blur-md transition-colors duration-1000 ring-1',
                isDarkText
                  ? 'bg-white/[0.06] ring-white/12'
                  : 'bg-card/85 shadow-xs ring-foreground/10'
              )}
            >
              <div
                className={cn(
                  'mb-3 flex items-center justify-between font-mono text-[11px] transition-colors duration-700',
                  isDarkText ? 'text-white/55' : 'text-muted-foreground'
                )}
              >
                <span>{t('When you were chatting')}</span>
                <span className={isDarkText ? 'text-amber-200' : 'text-brand'}>
                  {selectedHour !== null
                    ? `${String(selectedHour).padStart(2, '0')}:00 · ${t('{{count}} messages', { count: overview.hourlyMessages[selectedHour] ?? 0 })}`
                    : t('Click any hour bar')}
                </span>
              </div>
              <div
                className={cn(
                  'flex h-24 items-end gap-[4px] border-b pb-2 transition-colors duration-700',
                  isDarkText ? 'border-white/10' : 'border-foreground/10'
                )}
              >
                {HOUR_SLOTS.map((hr) => {
                  const val = overview.hourlyMessages[hr] ?? 0;
                  const pct = val > 0 ? Math.max(8, Math.round((val / maxHourVal) * 100)) : 4;
                  const night = hr >= 22 || hr < 5;
                  const picked = selectedHour === hr;
                  return (
                    <button
                      key={hr}
                      type="button"
                      onClick={() => setSelectedHour(hr)}
                      onMouseEnter={() => setSelectedHour(hr)}
                      aria-label={`Hour ${hr}`}
                      className="flex h-full flex-1 items-end"
                    >
                      <motion.div
                        initial={{ height: 0 }}
                        animate={{ height: `${pct}%`, scaleY: picked ? 1.1 : 1 }}
                        transition={{
                          height: { duration: 0.5, delay: 0.15 + hr * 0.018 },
                          scaleY: { type: 'spring', stiffness: 360, damping: 20 },
                        }}
                        style={{ transformOrigin: 'bottom' }}
                        className={cn(
                          'w-full rounded-t-full transition-colors',
                          picked
                            ? isDarkText
                              ? 'bg-white shadow-[0_0_14px_rgba(255,255,255,0.65)]'
                              : 'bg-brand'
                            : night
                              ? 'bg-gradient-to-t from-amber-400/75 to-amber-200 shadow-[0_0_12px_rgba(251,191,36,0.42)]'
                              : isDarkText
                                ? 'bg-white/22 hover:bg-white/42'
                                : 'bg-foreground/18 hover:bg-foreground/35'
                        )}
                      />
                    </button>
                  );
                })}
              </div>
              <div
                className={cn(
                  'mt-2 flex justify-between font-mono text-[11px] transition-colors duration-700',
                  isDarkText ? 'text-white/45' : 'text-muted-foreground'
                )}
              >
                <span>00:00</span>
                <span>06:00</span>
                <span>12:00</span>
                <span>18:00</span>
                <span>23:00</span>
              </div>
            </div>

            <AiEditorialNote text={story.lateNightCommentary} midnight={isDarkText} delay={0.55} />
          </div>
        );
      }

      // 你说过的话：原话叠卡 + 猜口头禅
      case 'words': {
        const quotes = story.memorableQuotes.slice(0, 3);
        const safeIdx = quotes.length > 0 ? quoteIdx % quotes.length : 0;
        return (
          <div className="space-y-6 text-center">
            <div className="space-y-1.5">
              <h2 className="font-serif text-2xl font-bold tracking-tight sm:text-3xl">
                {t('What You Said')}
              </h2>
            </div>

            {quotes.length > 0 ? (
              <div className="mx-auto max-w-lg space-y-5">
                <div className="relative mx-auto h-[calc(244*var(--ui-px))] w-full">
                  {quotes.map((q, qi) => {
                    const depth = (qi - safeIdx + quotes.length) % quotes.length;
                    const isFront = depth === 0;
                    return (
                      <motion.button
                        key={`${q.date}:${q.quote}`}
                        type="button"
                        onClick={() => setQuoteIdx((n) => (n + 1) % quotes.length)}
                        initial={false}
                        animate={{
                          y: depth * 12,
                          x: depth === 1 ? 8 : depth === 2 ? -8 : 0,
                          scale: 1 - depth * 0.04,
                          rotate: depth === 1 ? 1.8 : depth === 2 ? -1.8 : 0,
                          opacity: isFront ? 1 : depth === 1 ? 0.88 : 0.65,
                        }}
                        whileHover={isFront ? { y: -3 } : undefined}
                        whileTap={isFront ? { scale: 0.985 } : undefined}
                        transition={{ type: 'spring', stiffness: 320, damping: 28 }}
                        style={{ zIndex: quotes.length - depth }}
                        className={cn(
                          'absolute inset-x-0 top-0 flex min-h-[calc(214*var(--ui-px))] w-full flex-col justify-between overflow-hidden rounded-2xl bg-card p-6 text-left ring-1',
                          isFront
                            ? 'cursor-pointer shadow-xl ring-foreground/12'
                            : 'pointer-events-none shadow-md ring-foreground/8'
                        )}
                      >
                        <span
                          aria-hidden="true"
                          className="pointer-events-none absolute -top-2 right-5 font-serif text-8xl leading-none text-brand/10 select-none"
                        >
                          ”
                        </span>
                        <div>
                          <div className="flex items-center justify-between font-mono text-[11px] text-muted-foreground">
                            <span>
                              {q.date}
                              {q.project ? ` · ${q.project}` : ''}
                            </span>
                            <span>
                              {qi + 1} / {quotes.length}
                            </span>
                          </div>
                          <p className="mt-3 line-clamp-3 font-serif text-lg font-medium leading-relaxed text-foreground">
                            “{q.quote}”
                          </p>
                        </div>
                        <div className="mt-4 flex items-start gap-2.5 border-t border-foreground/8 pt-3.5 text-xs text-muted-foreground">
                          <span className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-brand/12 text-brand">
                            <EnsoMark className="h-3 w-3" />
                          </span>
                          <span className="grid flex-1 leading-relaxed">
                            <span
                              aria-hidden="true"
                              className="invisible col-start-1 row-start-1 select-none"
                            >
                              {q.aiAside}
                            </span>
                            <span className="col-start-1 row-start-1">
                              {isFront ? (
                                <TypewriterText
                                  key={`${safeIdx}:${q.aiAside}`}
                                  text={q.aiAside}
                                  speedMs={22}
                                  delayMs={180}
                                  interactive={false}
                                />
                              ) : (
                                q.aiAside
                              )}
                            </span>
                          </span>
                        </div>
                      </motion.button>
                    );
                  })}
                </div>

                {quotes.length > 1 && (
                  <div className="flex items-center justify-center gap-3 pt-1 text-xs">
                    <div className="flex items-center gap-1.5">
                      {quotes.map((q, qi) => (
                        <button
                          key={`${q.date}:${q.quote}`}
                          type="button"
                          onClick={() => setQuoteIdx(qi)}
                          aria-label={`Quote ${qi + 1}`}
                          className={cn(
                            'h-1.5 rounded-full transition-all',
                            qi === safeIdx ? 'w-5 bg-brand' : 'w-1.5 bg-foreground/20'
                          )}
                        />
                      ))}
                    </div>
                    <button
                      type="button"
                      onClick={() => setQuoteIdx((n) => (n + 1) % quotes.length)}
                      className="text-muted-foreground transition-colors hover:text-foreground"
                    >
                      {t('Next quote')} →
                    </button>
                  </div>
                )}
              </div>
            ) : null}

            {story.quiz && (
              <StoryQuiz quiz={story.quiz} aside={story.quizAside} phrases={overview.topPhrases} />
            )}
          </div>
        );
      }

      // 尾声：逐字年终信 + 加盖完结印章
      default:
        return (
          <div className="relative space-y-5 text-center">
            {stamped && <ConfettiBurst />}
            <div className="space-y-1.5">
              <div className="font-mono text-[11px] uppercase tracking-[0.24em] text-brand">
                {t('That is a wrap on {{year}}', { year: overview.year })}
              </div>
              <h2 className="font-serif text-3xl font-bold tracking-tight">{story.movieTitle}</h2>
            </div>

            <div className="mx-auto grid max-w-lg grid-cols-3 divide-x divide-foreground/10 rounded-2xl bg-card/88 py-3.5 ring-1 ring-foreground/8">
              <div className="px-3">
                <div className="text-[11px] text-muted-foreground">{t('Active days')}</div>
                <div className="mt-0.5 font-mono text-base font-semibold tabular-nums">
                  {overview.activeDays}
                </div>
              </div>
              <div className="px-3">
                <div className="text-[11px] text-muted-foreground">{t('Sessions')}</div>
                <div className="mt-0.5 font-mono text-base font-semibold tabular-nums">
                  {overview.totals.sessions}
                </div>
              </div>
              <div className="px-3">
                <div className="text-[11px] text-muted-foreground">{t('Active time')}</div>
                <div className="mt-0.5 font-mono text-base font-semibold tabular-nums">
                  {formatDurationMs(overview.totals.activeMs)}
                </div>
              </div>
            </div>

            {/* 年终信纸 + 互动盖章 */}
            <motion.div
              animate={stamped ? { scale: [1, 0.985, 1] } : undefined}
              transition={{ duration: 0.24 }}
              className="relative mx-auto max-w-lg overflow-hidden rounded-2xl bg-card/95 p-6 text-left shadow-md ring-1 ring-foreground/10"
            >
              <div className="flex items-center justify-between border-b border-foreground/8 pb-3 text-xs text-muted-foreground">
                <span className="inline-flex items-center gap-2 font-medium text-foreground">
                  <span className="flex h-6 w-6 items-center justify-center rounded-full bg-brand/12 text-brand">
                    <EnsoMark className="h-3.5 w-3.5" />
                  </span>
                  <span>{t('Enso AI')}</span>
                </span>
                <span className="font-mono text-[11px]">{overview.year}</span>
              </div>
              <p className="mt-4 grid min-h-20 font-serif text-[15px] leading-[1.82] text-foreground/92">
                <span aria-hidden="true" className="invisible col-start-1 row-start-1 select-none">
                  {story.closingLetter}
                </span>
                <span className="col-start-1 row-start-1">
                  <TypewriterText text={story.closingLetter} speedMs={22} delayMs={180} />
                </span>
              </p>

              <div className="mt-5 flex items-center justify-end">
                {stamped ? (
                  <motion.div
                    initial={{ scale: 2.3, opacity: 0, rotate: -24 }}
                    animate={{ scale: 1, opacity: 1, rotate: -8 }}
                    transition={{ type: 'spring', stiffness: 420, damping: 20 }}
                    className="inline-flex items-center gap-1.5 rounded-full border-2 border-brand/70 bg-brand/12 px-3.5 py-1 font-mono text-xs font-bold tracking-wider text-brand shadow-xs"
                  >
                    <EnsoMark className="h-3.5 w-3.5" />
                    <span>
                      {t('Stamped')} · {overview.year}
                    </span>
                  </motion.div>
                ) : (
                  <motion.button
                    type="button"
                    whileHover={{ scale: 1.04 }}
                    whileTap={{ scale: 0.94 }}
                    onClick={() => setStamped(true)}
                    className="inline-flex items-center gap-1.5 rounded-full border border-brand/40 bg-brand/10 px-4 py-1.5 font-mono text-xs font-medium text-brand transition-colors hover:bg-brand/18"
                  >
                    <EnsoMark className="h-3.5 w-3.5" />
                    <span>{t('Stamp {{year}} seal', { year: overview.year })}</span>
                  </motion.button>
                )}
              </div>
            </motion.div>
          </div>
        );
    }
  };

  return (
    <SpotlightStage midnight={darkChrome}>
      {/* 深夜一幕：昼→暮→夜平滑过渡，避免瞬间黑屏割裂 */}
      <motion.div
        aria-hidden="true"
        initial={false}
        animate={{
          opacity: isMidnight
            ? hourSkyMode === 'night'
              ? 1
              : hourSkyMode === 'dusk'
                ? 0.72
                : 0
            : 0,
        }}
        transition={{ duration: 1.35, ease: [0.22, 1, 0.36, 1] }}
        className="pointer-events-none absolute inset-0"
        style={{
          background:
            hourSkyMode === 'dusk'
              ? 'linear-gradient(180deg, #1e1b3a 0%, #4b2c59 48%, #b95a52 84%, #f4a261 100%)'
              : 'linear-gradient(180deg, #090b16 0%, #11152c 58%, #211c3a 88%, #3c2640 100%)',
        }}
      />
      {/* 日落入夜过程中的地平线余晖 */}
      <motion.div
        aria-hidden="true"
        initial={false}
        animate={{
          opacity: isMidnight ? (hourSkyMode === 'night' ? 0.28 : 0.75) : 0,
        }}
        transition={{ duration: 1.35, ease: 'easeInOut' }}
        className="pointer-events-none absolute inset-x-0 bottom-0 h-56"
        style={{
          background:
            'radial-gradient(ellipse 85% 90% at 50% 100%, rgba(251,146,60,0.42), rgba(236,72,153,0.16) 45%, transparent 74%)',
        }}
      />

      <AmbientAurora mood={auroraMood} />

      {/* 顶部进度条 */}
      <div
        className={cn(
          'relative z-10 px-6 pt-4 pb-3 transition-colors duration-1000',
          darkChrome ? 'border-b border-white/10 text-white' : 'border-b border-foreground/8'
        )}
      >
        <div className="flex gap-1.5">
          {scenes.map((name, slot) => (
            <button
              key={name}
              type="button"
              onClick={() => jumpTo(slot)}
              aria-label={t(SCENE_LABELS[name])}
              className={cn(
                'group relative h-1.5 flex-1 overflow-hidden rounded-full',
                darkChrome ? 'bg-white/15' : 'bg-foreground/10'
              )}
            >
              <motion.span
                initial={false}
                animate={{ scaleX: slot <= index ? 1 : 0 }}
                transition={{ duration: 0.3, ease: [0.22, 1, 0.36, 1] }}
                style={{ transformOrigin: 'left' }}
                className={cn(
                  'absolute inset-0 rounded-full transition-colors duration-1000',
                  slot === index
                    ? darkChrome
                      ? 'bg-amber-300'
                      : 'bg-brand'
                    : darkChrome
                      ? 'bg-amber-300/45'
                      : 'bg-brand/45'
                )}
              />
            </button>
          ))}
        </div>
        <div className="mt-2.5 flex items-center justify-between text-xs">
          <div className="flex items-center gap-2">
            <span className="font-mono font-medium tabular-nums">
              {index + 1} / {scenes.length}
            </span>
            <span
              className={cn(
                'transition-colors duration-1000',
                darkChrome ? 'text-white/60' : 'text-muted-foreground'
              )}
            >
              {t(SCENE_LABELS[scene])}
            </span>
          </div>
          <button
            type="button"
            onClick={onSkipToOverview}
            className={cn(
              'transition-colors duration-700',
              darkChrome
                ? 'text-white/65 hover:text-white'
                : 'text-muted-foreground hover:text-foreground'
            )}
          >
            {t('Skip to overview')} →
          </button>
        </div>
      </div>

      {/* 方向感知滑动主舞台 */}
      <div className="relative z-10 flex flex-1 flex-col justify-between overflow-y-auto px-6 py-7">
        <AnimatePresence mode="wait" custom={direction} initial={false}>
          <motion.div
            key={index}
            custom={direction}
            variants={slideVariants}
            initial="enter"
            animate="center"
            exit="exit"
            transition={{ duration: 0.34, ease: [0.22, 1, 0.36, 1] }}
            className="my-auto mx-auto w-full max-w-2xl"
          >
            {renderChapter()}
          </motion.div>
        </AnimatePresence>
      </div>

      {/* 底部翻页栏 */}
      <div
        className={cn(
          'relative z-10 flex items-center justify-between px-6 py-3.5 text-xs transition-colors duration-1000',
          darkChrome ? 'border-t border-white/10 text-white' : 'border-t border-foreground/8'
        )}
      >
        <motion.button
          type="button"
          whileTap={{ scale: 0.96 }}
          onClick={goPrev}
          disabled={index === 0}
          className={cn(
            'rounded-full px-4 py-1.5 font-medium transition-colors duration-700 disabled:opacity-30',
            darkChrome
              ? 'border border-white/15 bg-white/5 text-white hover:bg-white/10'
              : 'border border-foreground/12 bg-background hover:bg-accent/50'
          )}
        >
          ← {t('Previous')}
        </motion.button>
        <span
          className={cn(
            'hidden transition-colors duration-700 sm:inline',
            darkChrome ? 'text-white/45' : 'text-muted-foreground'
          )}
        >
          {t('Use ← → keys or click progress bar')}
        </span>
        <motion.button
          type="button"
          whileHover={{ scale: 1.03 }}
          whileTap={{ scale: 0.96 }}
          onClick={goNext}
          className={cn(
            'rounded-full px-5 py-1.5 font-medium transition-colors duration-700 hover:opacity-90',
            darkChrome ? 'bg-amber-200 text-slate-950' : 'bg-foreground text-background'
          )}
        >
          {isLast ? t('Make a poster') : t('Next page')} →
        </motion.button>
      </div>
    </SpotlightStage>
  );
}
