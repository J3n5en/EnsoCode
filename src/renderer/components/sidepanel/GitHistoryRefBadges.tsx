import { sortGitGraphReferences } from '@shared/gitRefs';
import type { GitGraphReference, GitGraphRefs, GitHistoryRef } from '@shared/types/git';
import { useI18n } from '@/i18n';
import { cn } from '@/lib/utils';
import {
  buildGitHistoryRefBadges,
  GIT_REF_BADGE_CLASSES,
  GIT_REF_ICONS,
  GIT_REF_TAG_BADGE_CLASS,
  gitHistoryRefToReference,
} from './gitHistoryRefDisplay';

const MAX_VISIBLE = 3;
const NARROW_VISIBLE = 1;
const NARROW_ROW_WIDTH = 360;

const BADGE_CLASS =
  'inline-flex h-4 min-w-0 max-w-24 items-center gap-0.5 truncate whitespace-nowrap rounded-full px-1.5 text-[10px] font-medium leading-none';

/** 提交行上的 ref / tag / HEAD 徽标；纯展示，不在渲染期访问外部数据 */
export function GitHistoryRefBadges({
  refs = [],
  references,
  graphRefs,
  rowWidth,
}: {
  refs?: readonly GitHistoryRef[];
  references?: readonly GitGraphReference[];
  graphRefs?: GitGraphRefs | null;
  /** 提交行可用宽度；窄行只留一个徽标，完整名单放在 title / aria-label */
  rowWidth?: number;
}) {
  const { t } = useI18n();
  const source = references ?? refs.map(gitHistoryRefToReference);
  const badges = buildGitHistoryRefBadges(source, graphRefs);
  if (badges.length === 0) return null;
  const limit =
    rowWidth !== undefined && rowWidth > 0 && rowWidth < NARROW_ROW_WIDTH
      ? NARROW_VISIBLE
      : MAX_VISIBLE;
  const narrow = limit === NARROW_VISIBLE;
  let visible = badges.slice(0, limit);
  if (narrow) {
    const tags = badges.filter((badge) => badge.kind === 'tag').slice(0, limit);
    const nonTags = badges
      .filter((badge) => badge.kind !== 'tag')
      .slice(0, Math.max(0, limit - tags.length));
    visible = badges.filter((badge) => tags.includes(badge) || nonTags.includes(badge));
  }
  const totalRefs = badges.reduce((sum, badge) => sum + badge.names.length, 0);
  const visibleRefs = visible.reduce((sum, badge) => sum + badge.names.length, 0);
  const hiddenCount = totalRefs - visibleRefs;
  const names = sortGitGraphReferences(source, graphRefs)
    .map((ref) => ref.name)
    .join(', ');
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
      {visible.map((badge) => {
        const Icon = GIT_REF_ICONS[badge.kind];
        const label = badge.showName
          ? badge.names[0]
          : badge.names.length > 1
            ? badge.names.length
            : null;
        const colorClass =
          badge.color === null
            ? GIT_REF_TAG_BADGE_CLASS
            : (GIT_REF_BADGE_CLASSES[badge.color] ?? 'bg-muted text-muted-foreground');
        return (
          <span
            key={`${badge.color ?? 'tag'}-${badge.kind}-${badge.names.join('|')}`}
            role="img"
            aria-label={badge.names.join(', ')}
            title={badge.names.join(', ')}
            data-git-ref={badge.kind}
            className={cn(BADGE_CLASS, colorClass)}
          >
            <Icon aria-hidden="true" className="h-3 w-3 shrink-0" />
            {label !== null && <span className="min-w-0 truncate">{label}</span>}
          </span>
        );
      })}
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
