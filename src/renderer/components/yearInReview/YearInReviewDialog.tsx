import { formatDurationMs } from '@shared/usage/format';
import { buildFallbackYearStory } from '@shared/yearInReview/aggregate';
import { redactReview } from '@shared/yearInReview/anonymize';
import type {
  YearInReviewOverview,
  YearInReviewTone,
  YearReview,
} from '@shared/yearInReview/types';
import { motion } from 'framer-motion';
import { Loader2 } from 'lucide-react';
import * as React from 'react';
import { EnsoMark } from '@/components/chat/EnsoMark';
import { ModelPicker } from '@/components/chat/ModelPicker';
import { Dialog, DialogPopup } from '@/components/ui/dialog';
import { useI18n } from '@/i18n';
import { cn } from '@/lib/utils';
import { useOneShotProviders } from '@/stores/modelDirectory/useProviders';
import { useSettingsStore } from '@/stores/settings';
import {
  abortYearInReviewGeneration,
  clearYearGenerationError,
  closeYearInReview,
  consumeFreshYearReview,
  runYearInReviewGeneration,
  useYearInReviewStore,
} from '@/stores/yearInReview';
import {
  AmbientAurora,
  CountUpNumber,
  EnsoHalo,
  FilmGrainOverlay,
  SpotlightStage,
} from './editorialPrimitives';
import { pickReviewModel, type ReviewModelRef } from './pickReviewModel';
import { YearInReviewBento } from './YearInReviewBento';
import { YearInReviewPosters } from './YearInReviewPosters';
import { YearInReviewStory } from './YearInReviewStory';

type ModalPhase = 'setup' | 'loading' | 'story' | 'bento' | 'poster';

export function YearInReviewDialog() {
  const { t, locale } = useI18n();
  const open = useYearInReviewStore((s) => s.open);
  const requestedYear = useYearInReviewStore((s) => s.year);
  const generating = useYearInReviewStore((s) => s.generating);
  const progressSteps = useYearInReviewStore((s) => s.progressSteps);
  const generationError = useYearInReviewStore((s) => s.generationError);
  const freshReview = useYearInReviewStore((s) => s.freshReview);

  const providers = useOneShotProviders();
  const virtualModels = useSettingsStore((s) => s.virtualModels);
  const defaultModel = useSettingsStore((s) => s.defaultModel);

  const [selectedYear, setSelectedYear] = React.useState<number | undefined>(requestedYear);
  const [overview, setOverview] = React.useState<YearInReviewOverview | null>(null);
  const [loadingOverview, setLoadingOverview] = React.useState(false);
  const [overviewError, setOverviewError] = React.useState<string | null>(null);

  const [phase, setPhase] = React.useState<ModalPhase>('setup');
  const [tone, setTone] = React.useState<YearInReviewTone>('roast');
  const [allowHistory, setAllowHistory] = React.useState(true);
  const [pickedModel, setPickedModel] = React.useState<ReviewModelRef | null>(null);
  const [review, setReview] = React.useState<YearReview | null>(null);

  // 海报是拿去分享的，默认都遮；与自己看的页面分开记
  const [pageHide, setPageHide] = React.useState({ cost: false, project: false });
  const [posterHide, setPosterHide] = React.useState({ cost: true, project: true });
  const [hide, setHide] =
    phase === 'poster' ? [posterHide, setPosterHide] : [pageHide, setPageHide];
  const shown = React.useMemo(() => review && redactReview(review, hide), [review, hide]);

  const effectiveModel = React.useMemo(
    () => pickReviewModel(providers, [pickedModel, defaultModel], overview?.byModel),
    [pickedModel, providers, overview, defaultModel]
  );
  const effectiveProvider = providers.find((p) => p.id === effectiveModel?.providerId);

  React.useEffect(() => {
    if (open) setSelectedYear(requestedYear);
  }, [open, requestedYear]);

  React.useEffect(() => {
    if (!open || !freshReview) return;
    const ready = consumeFreshYearReview();
    if (!ready) return;
    setReview(ready);
    setTone(ready.story.tone);
    setPhase('story');
  }, [open, freshReview]);

  React.useEffect(() => {
    if (!open) return;
    let alive = true;
    setLoadingOverview(true);
    setOverviewError(null);
    void window.electronAPI.yearInReview
      .overview(selectedYear)
      .then((res) => {
        if (!alive) return;
        setLoadingOverview(false);
        if (!res.ok) {
          setOverviewError(res.error);
          return;
        }
        setOverview(res.overview);
        const storeState = useYearInReviewStore.getState();
        if (storeState.generating) {
          setPhase('loading');
          return;
        }
        if (storeState.freshReview && storeState.freshReview.story.year === res.overview.year) {
          const ready = consumeFreshYearReview();
          if (ready) {
            setReview(ready);
            setTone(ready.story.tone);
            setPhase('story');
            return;
          }
        }
        if (res.cachedReview) {
          setReview(res.cachedReview);
          setTone(res.cachedReview.story.tone);
          setPhase('bento');
        } else {
          setReview(null);
          setPhase('setup');
        }
      })
      .catch((err) => {
        if (!alive) return;
        setLoadingOverview(false);
        setOverviewError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      alive = false;
    };
  }, [open, selectedYear]);

  const handleSkipAi = () => {
    if (!overview) return;
    clearYearGenerationError();
    setReview({ overview, story: buildFallbackYearStory(overview, tone, locale) });
    setPhase('bento');
  };

  const handleStartGenerate = async (forceRefresh = false) => {
    if (!overview) return;
    if (!effectiveModel) {
      handleSkipAi();
      return;
    }
    const requestId = `yir-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    setPhase('loading');

    const res = await runYearInReviewGeneration({
      requestId,
      year: overview.year,
      providerId: effectiveModel.providerId,
      modelId: effectiveModel.modelId,
      tone,
      allowHistory,
      locale,
      forceRefresh,
    });

    if (!res.ok && useYearInReviewStore.getState().open) {
      setPhase('setup');
    }
  };

  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen) closeYearInReview();
  };

  const toneOptions: ReadonlyArray<readonly [YearInReviewTone, string]> = [
    ['roast', t('Friendly Roast')],
    ['warm', t('Documentary')],
    ['rpg', t('RPG Chronicle')],
  ];
  const activeToneIndex = Math.max(
    0,
    toneOptions.findIndex(([id]) => id === tone)
  );

  const toneCaptions: Record<YearInReviewTone, string> = {
    roast: t('Affectionate teasing from a coding partner who remembers every late-night detour.'),
    warm: t('A quiet documentary look back at what you built and refined over the year.'),
    rpg: t('Your real repositories, long debugs and tool habits written as a season chronicle.'),
  };

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogPopup className="h-[min(50rem,90vh)] max-w-[920px] overflow-hidden bg-background p-0 shadow-2xl">
        {/* 极简刊头栏 */}
        <div className="relative z-20 flex flex-wrap items-center justify-between gap-2 border-b border-foreground/8 bg-background/85 px-6 py-3 pr-12 text-xs backdrop-blur-md">
          <div className="flex items-center gap-2.5">
            <span className="flex h-6 w-6 items-center justify-center rounded-full bg-brand/12 text-brand">
              <EnsoMark className="h-3.5 w-3.5" />
            </span>
            <span className="font-medium tracking-tight">{t('Year in Review')}</span>
            {overview && overview.availableYears.length > 1 ? (
              <div className="inline-flex items-center gap-1">
                {overview.availableYears.map((y) => (
                  <button
                    key={y}
                    type="button"
                    disabled={generating}
                    onClick={() => setSelectedYear(y)}
                    className={cn(
                      'rounded-full px-2 py-0.5 font-mono text-xs transition-colors disabled:opacity-40',
                      overview.year === y
                        ? 'bg-brand/14 font-semibold text-brand'
                        : 'bg-muted text-muted-foreground hover:text-foreground'
                    )}
                  >
                    {y}
                  </button>
                ))}
              </div>
            ) : overview ? (
              <span className="font-mono text-xs text-muted-foreground">{overview.year}</span>
            ) : null}
          </div>

          {phase !== 'setup' && phase !== 'loading' && (
            <div className="flex flex-wrap items-center gap-3.5 text-xs text-muted-foreground">
              <label className="inline-flex cursor-pointer items-center gap-1.5 select-none">
                <input
                  type="checkbox"
                  checked={hide.cost}
                  onChange={(e) => setHide({ ...hide, cost: e.target.checked })}
                  className="accent-brand rounded"
                />
                <span>{t('Hide cost')}</span>
              </label>
              <label className="inline-flex cursor-pointer items-center gap-1.5 select-none">
                <input
                  type="checkbox"
                  checked={hide.project}
                  onChange={(e) => setHide({ ...hide, project: e.target.checked })}
                  className="accent-brand rounded"
                />
                <span>{t('Anonymize projects')}</span>
              </label>
            </div>
          )}
        </div>

        {/* 主画布 + 胶片微粒纹理 */}
        <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
          <FilmGrainOverlay />

          {loadingOverview ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-3 text-xs text-muted-foreground">
              <EnsoHalo size={64} spinning />
              <span>{t('Scanning local {{year}} sessions…', { year: selectedYear ?? '' })}</span>
            </div>
          ) : overviewError || !overview ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center text-sm text-destructive">
              {overviewError ?? t('Failed to load yearly data.')}
            </div>
          ) : phase === 'setup' ? (
            /* 杂志年鉴封面启动台：跟手光斑 + 流光球 + layoutId 丝滑口吻切换 */
            <SpotlightStage>
              <AmbientAurora mood="warm" />
              <div className="relative z-10 flex flex-1 flex-col justify-between overflow-y-auto px-8 py-8">
                <div
                  aria-hidden="true"
                  className="pointer-events-none absolute -top-4 right-8 select-none font-mono text-[168px] font-bold leading-none tracking-tighter text-foreground/[0.03]"
                >
                  {overview.year}
                </div>

                <motion.div
                  initial={{ opacity: 0, y: 12 }}
                  animate={{ opacity: 1, y: 0 }}
                  transition={{ duration: 0.38, ease: [0.22, 1, 0.36, 1] }}
                  className="my-auto mx-auto flex w-full max-w-2xl flex-col items-center space-y-8 text-center"
                >
                  <div className="flex flex-col items-center space-y-3.5">
                    <EnsoHalo size={84} spinning />
                    <div className="font-mono text-[11px] uppercase tracking-[0.28em] text-muted-foreground">
                      ENSOCODE · ANNUAL EDITION
                    </div>
                    <h2 className="font-serif text-4xl font-bold tracking-tight sm:text-5xl">
                      {t('{{year}} · Year in Code', { year: overview.year })}
                    </h2>
                  </div>

                  {/* 滚入真实数字三联带 */}
                  <div className="grid w-full max-w-md grid-cols-3 divide-x divide-foreground/10 border-y border-foreground/10 py-4">
                    <motion.div
                      whileHover={{ y: -2 }}
                      transition={{ type: 'spring', stiffness: 360 }}
                    >
                      <div className="font-mono text-3xl font-light tracking-tighter">
                        <CountUpNumber value={overview.activeDays} />
                      </div>
                      <div className="mt-1 text-[11px] text-muted-foreground">
                        {t('Active days')}
                      </div>
                    </motion.div>
                    <motion.div
                      whileHover={{ y: -2 }}
                      transition={{ type: 'spring', stiffness: 360 }}
                    >
                      <div className="font-mono text-3xl font-light tracking-tighter">
                        <CountUpNumber value={overview.totals.sessions} />
                      </div>
                      <div className="mt-1 text-[11px] text-muted-foreground">{t('Sessions')}</div>
                    </motion.div>
                    <motion.div
                      whileHover={{ y: -2 }}
                      transition={{ type: 'spring', stiffness: 360 }}
                    >
                      <div className="font-mono text-3xl font-light tracking-tighter text-brand">
                        {formatDurationMs(overview.totals.activeMs)}
                      </div>
                      <div className="mt-1 text-[11px] text-muted-foreground">
                        {t('Active time')}
                      </div>
                    </motion.div>
                  </div>

                  {/* 纯水平滑块分段口吻切换 + 固定高度文案区（杜绝纵轴晃动） */}
                  <div className="w-full max-w-md space-y-2.5">
                    <div className="relative grid grid-cols-3 rounded-full bg-card/85 p-1 shadow-xs ring-1 ring-foreground/10">
                      <motion.span
                        aria-hidden="true"
                        initial={false}
                        animate={{ x: `${activeToneIndex * 100}%` }}
                        transition={{ type: 'spring', stiffness: 460, damping: 36 }}
                        className="pointer-events-none absolute top-1 bottom-1 left-1 w-[calc((100%-8px)/3)] rounded-full bg-foreground shadow-xs"
                      />
                      {toneOptions.map(([id, label]) => (
                        <button
                          key={id}
                          type="button"
                          onClick={() => setTone(id)}
                          className={cn(
                            'relative z-10 rounded-full px-3 py-1.5 text-xs font-medium whitespace-nowrap transition-colors',
                            tone === id
                              ? 'text-background'
                              : 'text-muted-foreground hover:text-foreground'
                          )}
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                    <div className="flex h-10 items-center justify-center">
                      <motion.p
                        key={tone}
                        initial={{ opacity: 0 }}
                        animate={{ opacity: 1 }}
                        transition={{ duration: 0.18 }}
                        className="text-xs leading-relaxed text-muted-foreground"
                      >
                        {toneCaptions[tone]}
                      </motion.p>
                    </div>
                  </div>

                  {generationError && (
                    <div
                      role="alert"
                      className="max-w-md rounded-xl bg-destructive/10 px-4 py-2.5 text-xs text-destructive"
                    >
                      <p className="font-medium">{t('Unable to generate AI story')}</p>
                      <p className="mt-1 break-words">
                        {generationError.code === 'invalid-output'
                          ? t(
                              'The model did not return a usable story. Try again, pick another model, or view stats only.'
                            )
                          : generationError.code === 'model-timeout'
                            ? t(
                                'The model timed out before finishing the story. Try again or pick another model.'
                              )
                            : generationError.code === 'empty-output'
                              ? t(
                                  'The model returned no story text. Try again or pick another model.'
                                )
                              : generationError.message}
                      </p>
                    </div>
                  )}

                  <div className="flex flex-col items-center gap-3">
                    <motion.button
                      type="button"
                      whileHover={{ scale: 1.03 }}
                      whileTap={{ scale: 0.97 }}
                      onClick={() => void handleStartGenerate(Boolean(review))}
                      disabled={!effectiveModel}
                      className="min-w-60 rounded-full bg-foreground px-8 py-3 text-sm font-medium text-background shadow-md transition-opacity hover:opacity-92 disabled:opacity-40"
                    >
                      {t('Start {{year}} Story', { year: overview.year })}
                    </motion.button>

                    <button
                      type="button"
                      onClick={handleSkipAi}
                      className="text-xs text-muted-foreground transition-colors hover:text-foreground"
                    >
                      {t('View stats only')} →
                    </button>
                  </div>
                </motion.div>

                {/* 底部原生 ModelPicker 与隐私授权行 */}
                <div className="mt-6 flex flex-wrap items-center justify-between gap-3 border-t border-foreground/8 pt-4 text-xs text-muted-foreground">
                  <label className="inline-flex cursor-pointer items-center gap-1.5 select-none">
                    <input
                      type="checkbox"
                      checked={allowHistory}
                      onChange={(e) => setAllowHistory(e.target.checked)}
                      className="accent-brand rounded"
                    />
                    <span>{t('Allow reading redacted conversation highlights')}</span>
                  </label>

                  {providers.length > 0 && effectiveModel ? (
                    <div className="flex shrink-0 items-center gap-1.5">
                      <span className="shrink-0 whitespace-nowrap text-muted-foreground/80">
                        {t('Model')}
                      </span>
                      <ModelPicker
                        providers={providers}
                        virtualModels={virtualModels}
                        providerId={effectiveModel.providerId}
                        modelId={effectiveModel.modelId}
                        reasoningEnabled={false}
                        thinkingLevel="medium"
                        showReasoningControls={false}
                        side="top"
                        zIndex={70}
                        onSelect={(providerId, modelId) => setPickedModel({ providerId, modelId })}
                        onReasoningChange={() => {}}
                        onThinkingChange={() => {}}
                      />
                    </div>
                  ) : (
                    <span>{t('No usable models')}</span>
                  )}
                </div>
              </div>
            </SpotlightStage>
          ) : phase === 'loading' ? (
            <div
              className="flex flex-1 flex-col items-center justify-center gap-6 overflow-y-auto px-6 py-8"
              style={{
                backgroundImage:
                  'radial-gradient(circle at 50% 24%, color-mix(in oklch, var(--brand) 14%, transparent), transparent 54%)',
              }}
            >
              <div className="flex flex-col items-center space-y-2.5 text-center">
                <EnsoHalo size={72} spinning />
                <div className="font-serif text-lg font-semibold">
                  {t('Crafting your {{year}} story…', { year: overview.year })}
                </div>
                <div className="text-xs text-muted-foreground">
                  {allowHistory
                    ? t('Rereading your year · code blocks & secrets stripped')
                    : t('Metadata-only mode · no conversation excerpts read')}
                </div>
                {effectiveModel && (
                  <div className="text-xs text-muted-foreground">
                    {t('Model')}: {effectiveProvider?.name} · {effectiveModel.modelId}
                  </div>
                )}
              </div>

              <div className="w-full max-w-md space-y-2 rounded-2xl bg-card/90 p-4 text-xs shadow-xs ring-1 ring-foreground/8">
                {progressSteps.length === 0 ? (
                  <div className="flex items-center justify-center gap-2 py-2 text-muted-foreground">
                    <Loader2 className="h-3.5 w-3.5 animate-spin text-brand" />
                    <span>{t('Starting archivist…')}</span>
                  </div>
                ) : (
                  progressSteps.map((step) => (
                    <motion.div
                      key={step.step}
                      initial={{ opacity: 0, y: 6 }}
                      animate={{ opacity: 1, y: 0 }}
                      className="flex items-start justify-between gap-3 rounded-xl bg-background/80 px-3.5 py-2.5 ring-1 ring-foreground/6"
                    >
                      <div className="min-w-0">
                        <div className="truncate font-mono text-[11px] font-medium text-brand">
                          {step.tool}
                        </div>
                        <div className="mt-0.5 text-muted-foreground">{step.summary}</div>
                      </div>
                      <span
                        className={cn(
                          'shrink-0 rounded-full px-2 py-0.5 text-[11px]',
                          step.status === 'done'
                            ? 'bg-muted text-success'
                            : 'bg-brand/12 text-brand'
                        )}
                      >
                        {step.status === 'done' ? t('Done') : t('Running')}
                      </span>
                    </motion.div>
                  ))
                )}
              </div>

              <div className="flex items-center gap-2.5 text-xs">
                <button
                  type="button"
                  onClick={() => {
                    abortYearInReviewGeneration();
                    setPhase('setup');
                  }}
                  className="rounded-full border border-foreground/12 px-5 py-2 text-muted-foreground transition-colors hover:bg-accent/50 hover:text-foreground"
                >
                  {t('Cancel')}
                </button>
              </div>
            </div>
          ) : phase === 'story' && shown ? (
            <YearInReviewStory
              overview={shown.overview}
              story={shown.story}
              onSkipToOverview={() => setPhase('bento')}
              onFinish={() => setPhase('poster')}
            />
          ) : phase === 'poster' && shown ? (
            <YearInReviewPosters
              overview={shown.overview}
              story={shown.story}
              hideCost={hide.cost}
              onBack={() => setPhase('bento')}
            />
          ) : shown ? (
            <YearInReviewBento
              overview={shown.overview}
              story={shown.story}
              hideCost={hide.cost}
              onReplayStory={() => setPhase('story')}
              onReconfigure={() => setPhase('setup')}
              onOpenPoster={() => setPhase('poster')}
            />
          ) : null}
        </div>
      </DialogPopup>
    </Dialog>
  );
}
