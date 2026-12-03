import type { Conversation } from '@/stores/sessions';

export interface ProjectFileTarget {
  projectId: string;
  /** 命中 worktree 时它所属的会话 id */
  worktreeConversationId?: string;
}

type Candidate = Pick<
  Conversation,
  'id' | 'projectId' | 'parentId' | 'archived' | 'createdAt' | 'lastActiveAt' | 'worktree'
>;

/**
 * 跨项目文件链接落在哪个会话：
 * - 命中 worktree 时只认那条 worktree 的会话——换个工作区就会打开同名的另一个文件；
 * - 命中项目根时只认该项目里没有 worktree 的顶层会话；
 * - 优先未归档、最近活跃，绝不猜别的项目的会话。
 */
export function pickProjectFileConversation(
  conversations: Record<string, Candidate | undefined>,
  target: ProjectFileTarget
): string | null {
  if (target.worktreeConversationId) {
    const owner = conversations[target.worktreeConversationId];
    return owner && owner.projectId === target.projectId ? owner.id : null;
  }
  const roots = Object.values(conversations).filter(
    (conversation): conversation is Candidate =>
      conversation !== undefined &&
      conversation.projectId === target.projectId &&
      !conversation.parentId &&
      !conversation.worktree?.path
  );
  const usable = roots.filter((conversation) => conversation.archived !== true);
  const [latest] = (usable.length > 0 ? usable : roots).sort(
    (a, b) => (b.lastActiveAt ?? b.createdAt) - (a.lastActiveAt ?? a.createdAt)
  );
  return latest?.id ?? null;
}
