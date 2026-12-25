import type { YearInReviewOverview, YearInReviewStory } from '@shared/yearInReview/types';
import { motion } from 'framer-motion';
import { Check, Copy, Download, Moon, Sun } from 'lucide-react';
import * as React from 'react';
import { useI18n } from '@/i18n';
import { cn } from '@/lib/utils';
import { AmbientAurora, SpotlightStage, TiltCard } from './editorialPrimitives';
import {
  canvasToPngBlob,
  drawPosterOnCanvas,
  POSTER_HEIGHT,
  POSTER_WIDTH,
  type PosterStyle,
  type PosterTheme,
} from './posterCanvas';

interface YearInReviewPostersProps {
  overview: YearInReviewOverview;
  story: YearInReviewStory;
  hideCost: boolean;
  onBack: () => void;
}

export function YearInReviewPosters({
  overview,
  story,
  hideCost,
  onBack,
}: YearInReviewPostersProps) {
  const { t, locale } = useI18n();
  const [style, setStyle] = React.useState<PosterStyle>('cinema');
  const [posterTheme, setPosterTheme] = React.useState<PosterTheme>('dark');
  const [busy, setBusy] = React.useState<'copy' | 'save' | null>(null);
  const [feedback, setFeedback] = React.useState<string | null>(null);
  const canvasRef = React.useRef<HTMLCanvasElement>(null);

  const handleSelectStyle = (next: PosterStyle) => {
    setStyle(next);
    if (next === 'receipt') setPosterTheme('light');
    else if (next === 'cinema') setPosterTheme('dark');
  };

  React.useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    drawPosterOnCanvas(canvas, {
      style,
      theme: posterTheme,
      overview,
      story,
      hideCost,
      locale,
    });
  }, [style, posterTheme, overview, story, hideCost, locale]);

  const flash = (msg: string) => {
    setFeedback(msg);
    window.setTimeout(() => setFeedback(null), 2000);
  };

  const handleCopy = async () => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    setBusy('copy');
    try {
      const blob = await canvasToPngBlob(canvas);
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
      flash(t('Poster copied to clipboard'));
    } catch {
      flash(t('Unable to copy image; try saving PNG instead'));
    } finally {
      setBusy(null);
    }
  };

  const handleSave = async () => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    setBusy('save');
    try {
      const blob = await canvasToPngBlob(canvas);
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `ensocode-${overview.year}-${style}.png`;
      a.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      flash(t('Saved PNG poster'));
    } catch {
      flash(t('Failed to export PNG'));
    } finally {
      setBusy(null);
    }
  };

  const styleOptions: ReadonlyArray<readonly [PosterStyle, string]> = [
    ['cinema', t('Movie Poster')],
    ['receipt', t('Code Receipt')],
    ['dossier', t('AI Dossier')],
  ];
  const activeStyleIndex = Math.max(
    0,
    styleOptions.findIndex(([id]) => id === style)
  );

  return (
    <SpotlightStage>
      <AmbientAurora mood={style === 'cinema' ? 'default' : 'warm'} />

      <div className="relative z-10 flex flex-wrap items-center justify-between gap-2 border-b border-foreground/8 px-6 py-3 text-xs">
        <button
          type="button"
          onClick={onBack}
          className="font-medium text-muted-foreground transition-colors hover:text-foreground"
        >
          ← {t('Back to overview')}
        </button>

        <div className="flex flex-wrap items-center gap-2">
          <div className="relative grid grid-cols-3 rounded-full bg-muted/70 p-0.5 ring-1 ring-foreground/6">
            <motion.span
              aria-hidden="true"
              initial={false}
              animate={{ x: `${activeStyleIndex * 100}%` }}
              transition={{ type: 'spring', stiffness: 460, damping: 36 }}
              className="pointer-events-none absolute top-0.5 bottom-0.5 left-0.5 w-[calc((100%-4px)/3)] rounded-full bg-foreground shadow-xs"
            />
            {styleOptions.map(([id, label]) => (
              <button
                key={id}
                type="button"
                onClick={() => handleSelectStyle(id)}
                className={cn(
                  'relative z-10 rounded-full px-3 py-1 text-xs font-medium whitespace-nowrap transition-colors',
                  style === id ? 'text-background' : 'text-muted-foreground hover:text-foreground'
                )}
              >
                {label}
              </button>
            ))}
          </div>

          <motion.button
            type="button"
            whileTap={{ scale: 0.9, rotate: 20 }}
            onClick={() => setPosterTheme((prev) => (prev === 'dark' ? 'light' : 'dark'))}
            title={posterTheme === 'dark' ? t('Paper light') : t('Darkroom')}
            className="inline-flex h-7 w-7 items-center justify-center rounded-full border border-foreground/12 bg-background text-muted-foreground transition-colors hover:text-foreground"
          >
            {posterTheme === 'dark' ? (
              <Sun className="h-3.5 w-3.5" />
            ) : (
              <Moon className="h-3.5 w-3.5" />
            )}
          </motion.button>
        </div>
      </div>

      <div className="relative z-10 flex flex-1 flex-col items-center justify-between gap-5 overflow-y-auto px-6 py-6">
        <motion.div
          key={`${style}-${posterTheme}`}
          initial={{ opacity: 0, scale: 0.95, y: 8 }}
          animate={{ opacity: 1, scale: 1, y: 0 }}
          transition={{ duration: 0.32, ease: [0.22, 1, 0.36, 1] }}
          className="flex flex-1 items-center justify-center"
        >
          <TiltCard
            maxTilt={style === 'receipt' ? 5 : 6}
            clip={style !== 'receipt'}
            className={
              style === 'receipt' ? undefined : 'shadow-[0_24px_60px_-22px_rgba(0,0,0,0.34)]'
            }
          >
            <canvas
              ref={canvasRef}
              width={POSTER_WIDTH * 2}
              height={POSTER_HEIGHT * 2}
              className={cn(
                'block max-h-[55vh] w-auto',
                style === 'receipt'
                  ? 'drop-shadow-[0_18px_28px_rgba(24,20,16,0.16)]'
                  : 'rounded-2xl'
              )}
            />
          </TiltCard>
        </motion.div>

        <div className="flex flex-col items-center gap-2">
          <div className="flex items-center justify-center gap-2.5">
            <motion.button
              type="button"
              whileHover={{ scale: 1.02 }}
              whileTap={{ scale: 0.97 }}
              disabled={busy !== null}
              onClick={() => void handleCopy()}
              className="inline-flex items-center gap-1.5 rounded-full bg-foreground px-5 py-2 text-xs font-medium text-background shadow-sm transition-opacity hover:opacity-92 disabled:opacity-50"
            >
              {feedback === t('Poster copied to clipboard') ? (
                <Check className="h-3.5 w-3.5" />
              ) : (
                <Copy className="h-3.5 w-3.5" />
              )}
              {t('Copy poster image')}
            </motion.button>
            <motion.button
              type="button"
              whileHover={{ scale: 1.02 }}
              whileTap={{ scale: 0.97 }}
              disabled={busy !== null}
              onClick={() => void handleSave()}
              className="inline-flex items-center gap-1.5 rounded-full border border-foreground/12 bg-background px-5 py-2 text-xs font-medium transition-colors hover:bg-accent/50 disabled:opacity-50"
            >
              <Download className="h-3.5 w-3.5" />
              {t('Save PNG')}
            </motion.button>
          </div>
          {feedback && (
            <motion.span
              initial={{ opacity: 0, y: 4 }}
              animate={{ opacity: 1, y: 0 }}
              className="text-xs text-muted-foreground"
            >
              {feedback}
            </motion.span>
          )}
        </div>
      </div>
    </SpotlightStage>
  );
}
