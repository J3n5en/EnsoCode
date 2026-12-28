import type { GitGraphRefs, GitHistoryRefKind } from './types/git';

export type GitGraphReferenceRole = 'current' | 'remote' | 'base';

const ROLE_ORDER: Record<GitGraphReferenceRole, number> = {
  current: 0,
  remote: 1,
  base: 2,
};

export function getGitGraphReferenceRole(
  id: string,
  refs?: GitGraphRefs | null
): GitGraphReferenceRole | undefined {
  if (refs?.current?.id === id) return 'current';
  if (refs?.remote?.id === id) return 'remote';
  if (refs?.base?.id === id) return 'base';
  return undefined;
}

function getOrder(
  reference: { id: string; kind: GitHistoryRefKind },
  refs?: GitGraphRefs | null
): number {
  const role = getGitGraphReferenceRole(reference.id, refs);
  if (role) return ROLE_ORDER[role];
  if (!refs?.current && !refs?.remote && !refs?.base) {
    if (reference.kind === 'head') return ROLE_ORDER.current;
    if (reference.kind === 'remote') return ROLE_ORDER.remote;
    if (reference.kind === 'local') return ROLE_ORDER.base;
  }
  if (reference.kind === 'tag') return 3;
  return 4;
}

/** 按 EnsoAI 的角色顺序稳定排序：current、remote、base，然后是 tag 与其余引用。 */
export function sortGitGraphReferences<T extends { id: string; kind: GitHistoryRefKind }>(
  references: readonly T[],
  refs?: GitGraphRefs | null
): T[] {
  return references
    .map((reference, index) => ({ reference, index }))
    .sort((left, right) => {
      const order = getOrder(left.reference, refs) - getOrder(right.reference, refs);
      return order !== 0 ? order : left.index - right.index;
    })
    .map(({ reference }) => reference);
}
