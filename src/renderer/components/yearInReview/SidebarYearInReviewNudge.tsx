import { X } from 'lucide-react';
import { useEffect } from 'react';
import { EnsoMark } from '@/components/chat/EnsoMark';
import { useI18n } from '@/i18n';
import { cn } from '@/lib/utils';
import {
  dismissYearInReviewNudge,
  isOuterYearNudgeVisible,
  openYearInReview,
  setYearInReviewNudge,
  shouldLoadYearNudge,
  useYearInReviewStore,
} from '@/stores/yearInReview';

/** 启动静默拉取年度总结状态（不弹 Toast，仅驱动侧边栏入口） */
export function useYearInReviewBootstrap(enabled: boolean): void {
  useEffect(() => {
    if (!enabled || !shouldLoadYearNudge()) return;
    let alive = true;
    const api = window.electronAPI?.yearInReview;
    if (!api?.nudge) return;

    void api
      .nudge()
      .then((info) => {
        if (alive) setYearInReviewNudge(info);
      })
      .catch(() => {});

    return () => {
      alive = false;
    };
  }, [enabled]);
}

/** 展开侧栏底部紧凑卡片：年底温和引导 */
export function SidebarYearInReviewCard() {
  const { t, locale } = useI18n();
  const visible = useYearInReviewStore(isOuterYearNudgeVisible);
  const nudge = useYearInReviewStore((s) => s.nudge);

  if (!visible || !nudge) return null;

  const peakDay = nudge.peakDay
    ? new Date(`${nudge.peakDay}T00:00:00`).toLocaleDateString(
        locale === 'zh' ? 'zh-CN' : 'en-US',
        {
          month: 'long',
          day: 'numeric',
        }
      )
    : null;

  return (
    <div
      data-enso="year-in-review-card"
      className="mx-1.5 mt-1 mb-0.5 rounded-xl border bg-card/90 px-3 py-2 shadow-xs"
    >
      <div className="flex items-start justify-between gap-1.5">
        <button
          type="button"
          onClick={() => openYearInReview(nudge.year)}
          className="group flex min-w-0 flex-1 items-center gap-2.5 text-left"
        >
          <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-brand/10 text-brand">
            <EnsoMark className="h-3.5 w-3.5" />
          </span>
          <span className="min-w-0 flex-1">
            <span className="block truncate text-xs font-semibold text-foreground transition-colors group-hover:text-brand">
              {t('{{year}} Year in Review', { year: nudge.year })}
            </span>
            <span className="block truncate text-xs text-muted-foreground">
              {peakDay ? t('Your busiest day was {{date}}', { date: peakDay }) : t('View now')}
            </span>
          </span>
        </button>
        <button
          type="button"
          onClick={() => dismissYearInReviewNudge(nudge.year)}
          aria-label={t('Dismiss')}
          title={t('Dismiss')}
          className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
        >
          <X className="h-3 w-3" />
        </button>
      </div>
    </div>
  );
}

/** 折叠侧栏左下角限时小图标 */
export function SidebarYearInReviewIcon({ className }: { className?: string }) {
  const { t } = useI18n();
  const visible = useYearInReviewStore(isOuterYearNudgeVisible);
  const nudge = useYearInReviewStore((s) => s.nudge);

  if (!visible || !nudge) return null;

  const title = t('{{year}} Year in Review', { year: nudge.year });

  return (
    <button
      type="button"
      data-enso="year-in-review-icon"
      onClick={() => openYearInReview(nudge.year)}
      className={cn(className, 'relative text-brand')}
      title={title}
      aria-label={title}
    >
      <EnsoMark className="h-4 w-4" />
      <span className="absolute top-1 right-1 h-1.5 w-1.5 rounded-full bg-brand" />
    </button>
  );
}
