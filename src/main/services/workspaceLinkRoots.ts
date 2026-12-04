import type { ProjectAuthority } from '@shared/types/agent';
import type { SessionWorktree } from '@shared/types/worktree';

/** 一个可供链接归属的权威根（Main 侧记录，renderer 不参与推导） */
export interface LinkRoot {
  projectId: string;
  path: string;
  /** worktree 根的会话 id：renderer 据此切到同一工作区再打开文件 */
  conversationId?: string;
}

/** 单批最多扫这么多个根：退化的 worktree 登记不该把一次点击拖成几千次 stat */
export const MAX_LINK_ROOTS = 64;

/**
 * 跨项目解析用的候选根：active 本地项目根 + 这些项目的 worktree。
 * secretary / scratch / ssh / bot-home 不参与——它们不是代码工作区。
 */
export function collectLinkRoots(input: {
  projects: readonly ProjectAuthority[];
  worktrees: readonly SessionWorktree[];
}): LinkRoot[] {
  const active = new Map<string, ProjectAuthority>();
  for (const project of input.projects) {
    if (project.state !== 'active') continue;
    if (project.kind !== undefined && project.kind !== 'local') continue;
    active.set(project.projectId, project);
  }
  const roots: LinkRoot[] = [];
  for (const [projectId, project] of active) roots.push({ projectId, path: project.canonicalPath });
  for (const worktree of input.worktrees) {
    if (!active.has(worktree.projectId)) continue;
    roots.push({
      projectId: worktree.projectId,
      path: worktree.path,
      conversationId: worktree.conversationId,
    });
  }
  return roots.slice(0, MAX_LINK_ROOTS);
}
