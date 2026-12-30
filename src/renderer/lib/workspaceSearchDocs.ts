import { readSideQuestionBoundaryIndex, stripSideQuestionWrapper } from '@shared/btw';
import type { ProjectedMessage } from '@shared/types/agent';
import type {
  WorkspaceSearchDoc,
  WorkspaceSearchField,
  WorkspaceSearchScope,
} from '@shared/workspaceSearch';

const TOOL_SNIPPET = 120;
const RECENT_LIMIT = 8;

interface RecentSource {
  projectId: string;
  parentId?: string;
  btwParentId?: string;
  archived?: boolean;
  started: boolean;
  sessionFile?: string;
  createdAt: number;
  lastActiveAt?: number;
  messages: readonly { timestamp?: number }[];
}

/** 重启恢复的会话 messages 为空、started 为 false，但有 sessionFile，不算空草稿 */
export function isDraftEmptyConversation(
  conversation: Pick<RecentSource, 'started' | 'sessionFile' | 'messages'>
): boolean {
  return !conversation.started && !conversation.sessionFile && conversation.messages.length === 0;
}

export function conversationActivityAt(
  conversation: Pick<RecentSource, 'createdAt' | 'lastActiveAt' | 'messages'>
): number {
  return (
    conversation.messages.at(-1)?.timestamp ?? conversation.lastActiveAt ?? conversation.createdAt
  );
}

export function recentConversations<T extends RecentSource>(
  conversations: readonly T[],
  options: { scope: WorkspaceSearchScope; currentProjectId: string; limit?: number }
): T[] {
  return conversations
    .filter((conversation) => {
      if (
        conversation.parentId ||
        conversation.btwParentId ||
        isDraftEmptyConversation(conversation)
      )
        return false;
      if (conversation.archived && options.scope !== 'all-including-archived') return false;
      return options.scope !== 'project' || conversation.projectId === options.currentProjectId;
    })
    .sort((left, right) => conversationActivityAt(right) - conversationActivityAt(left))
    .slice(0, options.limit ?? RECENT_LIMIT);
}

/** 按项目筛选非归档、非支线提问的主会话（按最近活跃时间倒序），供切换项目/打开文件/项目预览使用 */
export function projectPrimaryConversations<
  T extends Pick<
    RecentSource,
    'projectId' | 'btwParentId' | 'archived' | 'createdAt' | 'lastActiveAt' | 'messages'
  >,
>(conversations: readonly T[], projectId: string): T[] {
  return conversations
    .filter(
      (conversation) =>
        conversation.projectId === projectId && !conversation.archived && !conversation.btwParentId
    )
    .sort((left, right) => conversationActivityAt(right) - conversationActivityAt(left));
}

const ROLE_PREFIX = /^<role>\n[\s\S]*?\n<\/role>\n\n/;

/** 支线提问仅索引和预览分叉边界之后的自身消息，并剥离内部角色/分叉包装头，避免父历史重复命中 */
export function sideQuestionOwnMessages(conversation: {
  btwParentId?: string;
  btwBoundaryIndex?: number;
  historyBaseIndex?: number;
  customEntries?: readonly { kind?: string; inheritedMessageCount?: number }[];
  messages: readonly ProjectedMessage[];
}): ProjectedMessage[] {
  if (!conversation.btwParentId) return [...conversation.messages];
  const boundary =
    conversation.btwBoundaryIndex ?? readSideQuestionBoundaryIndex(conversation.customEntries) ?? 0;
  const base = conversation.historyBaseIndex ?? 0;
  const offset = boundary > 0 ? Math.max(0, boundary - base) : 0;
  const sliced = offset > 0 ? conversation.messages.slice(offset) : conversation.messages;
  return sliced.map((message) => {
    if (message.role !== 'user') return message;
    let changed = false;
    const content = message.content.map((part) => {
      if (part.type !== 'text') return part;
      const cleaned = stripSideQuestionWrapper(part.text.replace(ROLE_PREFIX, ''));
      if (cleaned === part.text) return part;
      changed = true;
      return { ...part, text: cleaned };
    });
    return changed ? { ...message, content } : message;
  });
}

function textOf(message: ProjectedMessage): string {
  return message.content
    .map((part) => (part.type === 'text' ? part.text : ''))
    .join('\n')
    .trim();
}

function toolSnippet(message: ProjectedMessage): string | undefined {
  if (message.role !== 'toolResult' && !message.content.some((part) => part.type === 'toolCall')) {
    return undefined;
  }
  const names = [
    message.toolName,
    ...message.content.flatMap((part) => (part.type === 'toolCall' ? [part.name] : [])),
  ].filter((name): name is string => Boolean(name));
  if (names.length === 0) return undefined;
  const args = message.content
    .flatMap((part) =>
      part.type === 'toolCall' && part.arguments != null ? [JSON.stringify(part.arguments)] : []
    )
    .join(' ')
    .slice(0, TOOL_SNIPPET);
  return `${names.join(' ')} ${args}`.trim();
}

export function conversationToSearchDoc(input: {
  conversationId: string;
  projectId: string;
  projectName: string;
  title: string;
  lastActiveAt: number;
  archived?: boolean;
  isDraftEmpty?: boolean;
  isCurrent?: boolean;
  parentConversationId?: string;
  coworkerId?: string;
  sideQuestionParentId?: string;
  messages: ProjectedMessage[];
}): WorkspaceSearchDoc {
  const fields: WorkspaceSearchField[] = [
    { field: 'title', text: input.title },
    { field: 'project', text: input.projectName },
    { field: 'id', text: input.conversationId },
    { field: 'body', text: input.messages.map(textOf).filter(Boolean).join('\n') },
  ];
  const tools = input.messages.map(toolSnippet).filter((text): text is string => Boolean(text));
  if (tools.length > 0) fields.push({ field: 'tool', text: tools.join('\n') });
  return {
    conversationId: input.conversationId,
    projectId: input.projectId,
    projectName: input.projectName,
    title: input.title,
    lastActiveAt: input.lastActiveAt,
    fields,
    ...(input.archived ? { archived: true } : {}),
    ...(input.isDraftEmpty ? { isDraftEmpty: true } : {}),
    ...(input.isCurrent ? { isCurrent: true } : {}),
    ...(input.parentConversationId ? { parentConversationId: input.parentConversationId } : {}),
    ...(input.coworkerId ? { coworkerId: input.coworkerId } : {}),
    ...(input.sideQuestionParentId ? { sideQuestionParentId: input.sideQuestionParentId } : {}),
  };
}
