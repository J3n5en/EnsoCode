import {
  type GitGraphReferenceRole,
  getGitGraphReferenceRole,
  sortGitGraphReferences,
} from '@shared/gitRefs';
import type {
  GitGraphReference,
  GitGraphRefs,
  GitHistoryRef,
  GitHistoryRefKind,
} from '@shared/types/git';
import { Cloud, GitBranch, Tag, Target } from 'lucide-react';

export const GIT_REF_ICONS = {
  head: Target,
  local: GitBranch,
  remote: Cloud,
  tag: Tag,
} as const;

const ROLE_COLOR: Record<GitGraphReferenceRole, 0 | 1 | 2> = {
  current: 0,
  remote: 1,
  base: 2,
};

export const GIT_REF_BADGE_CLASSES = [
  'bg-blue-500 text-white dark:bg-blue-500/20 dark:text-blue-200',
  'bg-violet-700 text-white dark:bg-violet-500/20 dark:text-violet-200',
  'bg-[#EA5C00] text-white dark:bg-orange-500/20 dark:text-orange-200',
] as const;

export const GIT_REF_TAG_BADGE_CLASS =
  'bg-amber-500 text-amber-950 dark:bg-amber-500/20 dark:text-amber-200';

export const GIT_REF_TOOLTIP_COLOR_CLASSES = [
  'text-blue-500 dark:text-blue-400',
  'text-violet-700 dark:text-violet-400',
  'text-orange-600 dark:text-orange-400',
] as const;

export function getGitHistoryRefColor(
  reference: Pick<GitGraphReference, 'id' | 'kind'>,
  refs?: GitGraphRefs | null
): number | null {
  const role = getGitGraphReferenceRole(reference.id, refs);
  if (role) return ROLE_COLOR[role];
  if (reference.kind === 'tag') return null;
  if (reference.kind === 'remote') return ROLE_COLOR.remote;
  return ROLE_COLOR.current;
}

export function gitHistoryRefToReference(ref: GitHistoryRef): GitGraphReference {
  const id =
    ref.kind === 'head'
      ? ref.name === 'HEAD'
        ? 'HEAD'
        : `refs/heads/${ref.name}`
      : ref.kind === 'local'
        ? `refs/heads/${ref.name}`
        : ref.kind === 'remote'
          ? `refs/remotes/${ref.name}`
          : `refs/tags/${ref.name}`;
  return { id, name: ref.name, revision: '', kind: ref.kind };
}

export interface GitHistoryBadge {
  color: number | null;
  kind: GitHistoryRefKind;
  names: string[];
  showName: boolean;
}

/** 对齐 EnsoAI：按角色排序，首个非 tag 徽标显示名字，其余同色同 kind 折叠计数，tag 始终显示名字。 */
export function buildGitHistoryRefBadges(
  references: readonly GitGraphReference[],
  graphRefs?: GitGraphRefs | null
): GitHistoryBadge[] {
  const sorted = sortGitGraphReferences(references, graphRefs);
  const colored = sorted.flatMap((reference) => {
    const color = getGitHistoryRefColor(reference, graphRefs);
    return color === null ? [] : [{ reference, color }];
  });
  const tagBadges: GitHistoryBadge[] = sorted
    .filter((reference) => reference.kind === 'tag')
    .map((reference) => ({
      color: null,
      kind: 'tag',
      names: [reference.name],
      showName: true,
    }));
  if (colored.length === 0) return tagBadges;

  const [first, ...remaining] = colored;
  const badges: GitHistoryBadge[] = [
    {
      color: first.color,
      kind: first.reference.kind,
      names: [first.reference.name],
      showName: true,
    },
  ];
  const grouped = new Map<string, GitHistoryBadge>();
  for (const { reference, color } of remaining) {
    const key = `${color}:${reference.kind}`;
    const existing = grouped.get(key);
    if (existing) {
      existing.names.push(reference.name);
      continue;
    }
    const badge: GitHistoryBadge = {
      color,
      kind: reference.kind,
      names: [reference.name],
      showName: false,
    };
    grouped.set(key, badge);
    badges.push(badge);
  }
  return [...badges, ...tagBadges];
}
