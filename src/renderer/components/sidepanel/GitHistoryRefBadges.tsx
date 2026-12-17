import type { GitHistoryRef, GitHistoryRefKind } from '@shared/types/git';
import { useI18n } from '@/i18n';
import { cn } from '@/lib/utils';

const MAX_VISIBLE = 3;
const NARROW_VISIBLE = 1;
const NARROW_ROW_WIDTH = 360;

const KIND_CLASS: Record<GitHistoryRefKind, string> = {
  head: 'rounded-full border border-foreground/50 bg-background font-medium text-foreground',
  local: 'rounded bg-blue-100 text-blue-800 dark:bg-blue-500/20 dark:text-blue-200',
  remote: 'rounded bg-cyan-100 text-cyan-800 dark:bg-cyan-500/20 dark:text-cyan-200',
  tag: 'rounded bg-amber-100 text-amber-800 dark:bg-amber-500/20 dark:text-amber-200',
};

const BADGE_CLASS =
  'inline-block h-4 min-w-0 max-w-24 truncate whitespace-nowrap px-1 text-[10px] leading-4';

/** 提交行上的 ref / tag / HEAD 徽标；纯展示，不在渲染期访问外部数据 */
export function GitHistoryRefBadges({
  refs,
  rowWidth,
}: {
  refs: readonly GitHistoryRef[];
  /** 提交行可用宽度；窄行只留一个徽标，完整名单放在 title / aria-label */
  rowWidth?: number;
}) {
  const { t } = useI18n();
  if (refs.length === 0) return null;
  const limit =
    rowWidth !== undefined && rowWidth > 0 && rowWidth < NARROW_ROW_WIDTH
      ? NARROW_VISIBLE
      : MAX_VISIBLE;
  const visible = refs.slice(0, limit);
  const hiddenCount = refs.length - visible.length;
  const names = refs.map((ref) => ref.name).join(', ');
  const fullLabel = t('Refs: {{refs}}', { refs: names });
  const hiddenLabel = hiddenCount
    ? t('{{count}} more refs: {{refs}}', { count: hiddenCount, refs: names })
    : undefined;

  return (
    <span
      role="group"
      aria-label={fullLabel}
      title={fullLabel}
      data-git-refs=""
      className="flex min-w-0 items-center gap-1"
    >
      {visible.map((ref) => (
        <span
          key={`${ref.kind}:${ref.name}`}
          data-git-ref={ref.kind}
          className={cn(BADGE_CLASS, KIND_CLASS[ref.kind])}
        >
          {ref.name}
        </span>
      ))}
      {hiddenCount > 0 && (
        <span
          key="more"
          role="note"
          data-git-refs-more=""
          title={hiddenLabel}
          aria-label={hiddenLabel}
          className="inline-block h-4 shrink-0 rounded bg-muted px-1 text-[10px] leading-4 text-muted-foreground"
        >
          +{hiddenCount}
        </span>
      )}
    </span>
  );
}
