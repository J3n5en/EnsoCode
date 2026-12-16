/**
 * 侧栏拖拽的路由纯函数与共享契约。
 * DndContext 挂在 App.tsx(Sidebar 与 Composer 的共同祖先),
 * onDragEnd 用 routeDrop 把「谁拖到哪」翻译成动作,由 App 层分发执行。
 */

import { projectDisplayName } from '@shared/projectName';
import type { Project } from '@shared/types';

export const COMPOSER_DROP_ID = 'composer-drop';
export const PINNED_DROP_ID = 'pinned-drop';
export const UNGROUPED_GROUP_DROP_ID = 'project-group:__ungrouped__';
const PROJECT_PREFIX = 'project:';
const PROJECT_GROUP_PREFIX = 'project-group:';
const SELECTOR_GROUP_PREFIX = 'selector-group:';
const PINNED_CHAT_PREFIX = 'pinned-chat:';
const SECRETARY_PREFIX = 'secretary:';

export const projectDragId = (projectId: string): string => `${PROJECT_PREFIX}${projectId}`;
export const projectGroupDragId = (groupId: string): string => `${PROJECT_GROUP_PREFIX}${groupId}`;
export const selectorGroupDropId = (groupId: string): string =>
  `${SELECTOR_GROUP_PREFIX}${groupId}`;
export const chatDragId = (conversationId: string): string => `chat:${conversationId}`;
/** 置顶栏行用独立 id:同一会话同时出现在置顶栏与项目组,dnd-kit 不允许重复 id */
export const pinnedChatDragId = (conversationId: string): string =>
  `${PINNED_CHAT_PREFIX}${conversationId}`;
/** 活跃中栏目用独立 id:同一会话同时出现在活跃中与项目组 */
export const activeChatDragId = (conversationId: string): string => `active-chat:${conversationId}`;
export const secretaryDragId = (id: string): string => `${SECRETARY_PREFIX}${id}`;

export type DragPayload =
  | {
      type: 'project';
      projectId: string;
      path: string;
      /** 展示名（别名优先） */
      name: string;
    }
  | { type: 'project-group'; groupId: string }
  | { type: 'secretary'; secretaryId: string }
  | {
      type: 'chat';
      conversationId: string;
      title: string;
      sessionFile?: string;
      pinned: boolean;
    }
  | { type: 'workspace-file'; relativePath: string; name: string };

/** 项目行的拖拽载荷：name 取展示名（别名优先），拖到 Composer 时直接充当 chip 文案 */
export function projectDragPayload(project: Project): DragPayload {
  return {
    type: 'project',
    projectId: project.id,
    path: project.path,
    name: projectDisplayName(project),
  };
}

export type DropAction =
  | { kind: 'reorder-projects'; activeId: string; overId: string }
  | { kind: 'reorder-pinned'; activeId: string; overId: string }
  | { kind: 'reorder-groups'; activeId: string; overId: string }
  | { kind: 'reorder-secretaries'; activeId: string; overId: string }
  | {
      kind: 'move-project-to-group';
      projectId: string;
      groupId: string | null;
      beforeProjectId?: string;
    }
  | { kind: 'insert-file-mention'; path: string; label: string }
  | { kind: 'insert-chat-mention'; conversationId: string; label: string; sessionFile: string }
  | { kind: 'pin-conversation'; conversationId: string };

export interface RouteDropContext {
  projectGroupId?: (projectId: string) => string | undefined;
}

/** 与 useMentionSearch.toChatMentionCandidates 相同的标题归一:取首行,空回落 */
function chatLabel(title: string): string {
  return title.split('\n')[0].trim() || 'Untitled chat';
}

/**
 * 把拖拽结果翻译成动作;所有不成立的组合返回 null(no-op)。
 * currentConversationId:当前打开的会话,拖入自身输入框不插引用。
 */
function parseGroupDrop(overId: string): string | null | undefined {
  if (overId === UNGROUPED_GROUP_DROP_ID || overId === `${SELECTOR_GROUP_PREFIX}__ungrouped__`) {
    return null;
  }
  if (overId.startsWith(PROJECT_GROUP_PREFIX)) {
    const id = overId.slice(PROJECT_GROUP_PREFIX.length);
    return id === '__all__' ? undefined : id;
  }
  if (overId.startsWith(SELECTOR_GROUP_PREFIX)) {
    const id = overId.slice(SELECTOR_GROUP_PREFIX.length);
    return id === '__all__' ? undefined : id;
  }
  return undefined;
}

export function routeDrop(
  active: DragPayload,
  overId: string | null,
  currentConversationId: string | undefined,
  ctx?: RouteDropContext
): DropAction | null {
  if (!overId) return null;

  if (active.type === 'project-group') {
    // 组头与分组标签共用同一份分组顺序；「全部」「未分组」不参与排序
    const targetId = parseGroupDrop(overId);
    if (!targetId || targetId === active.groupId) return null;
    return { kind: 'reorder-groups', activeId: active.groupId, overId: targetId };
  }

  if (active.type === 'secretary') {
    // 秘书只在秘书之间重排，拖到别处一律不动
    if (!overId.startsWith(SECRETARY_PREFIX)) return null;
    const targetId = overId.slice(SECRETARY_PREFIX.length);
    if (targetId === active.secretaryId) return null;
    return { kind: 'reorder-secretaries', activeId: active.secretaryId, overId: targetId };
  }

  if (active.type === 'project') {
    if (overId === COMPOSER_DROP_ID) {
      return { kind: 'insert-file-mention', path: active.path, label: active.name };
    }
    const groupTarget = parseGroupDrop(overId);
    if (groupTarget !== undefined) {
      const current = ctx?.projectGroupId?.(active.projectId) ?? null;
      if (current === groupTarget) return null;
      return {
        kind: 'move-project-to-group',
        projectId: active.projectId,
        groupId: groupTarget,
      };
    }
    if (overId.startsWith(PROJECT_PREFIX)) {
      const targetId = overId.slice(PROJECT_PREFIX.length);
      if (targetId === active.projectId) return null;
      const from = ctx?.projectGroupId?.(active.projectId) ?? null;
      const to = ctx?.projectGroupId?.(targetId) ?? null;
      if (ctx?.projectGroupId && from !== to) {
        return {
          kind: 'move-project-to-group',
          projectId: active.projectId,
          groupId: to,
          beforeProjectId: targetId,
        };
      }
      return { kind: 'reorder-projects', activeId: active.projectId, overId: targetId };
    }
    return null;
  }

  if (active.type === 'workspace-file') {
    if (overId === COMPOSER_DROP_ID) {
      return { kind: 'insert-file-mention', path: active.relativePath, label: active.name };
    }
    return null;
  }

  if (overId === COMPOSER_DROP_ID) {
    if (!active.sessionFile) return null;
    if (active.conversationId === currentConversationId) return null;
    return {
      kind: 'insert-chat-mention',
      conversationId: active.conversationId,
      label: chatLabel(active.title),
      sessionFile: active.sessionFile,
    };
  }
  if (overId === PINNED_DROP_ID) {
    if (active.pinned) return null;
    return { kind: 'pin-conversation', conversationId: active.conversationId };
  }
  if (overId.startsWith(PINNED_CHAT_PREFIX)) {
    const targetId = overId.slice(PINNED_CHAT_PREFIX.length);
    if (targetId === active.conversationId) return null;
    // 未置顶的拖到置顶行上 = 拖进置顶区;已置顶的 = 组内重排
    if (!active.pinned) return { kind: 'pin-conversation', conversationId: active.conversationId };
    return { kind: 'reorder-pinned', activeId: active.conversationId, overId: targetId };
  }
  return null;
}
