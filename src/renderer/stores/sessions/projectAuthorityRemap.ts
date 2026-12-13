/**
 * 把 Main 权威投影镜像到渲染层会话：合并重复项目后的 projectId 与隐身标记 memoryHidden。
 * 子会话跟随父会话的 projectId；不在投影里的会话保持原样。没有变化时返回原对象。
 */
export function applyConversationAuthorityProjection<
  T extends { projectId: string; parentId?: string; memoryHidden?: boolean },
>(
  conversations: Record<string, T>,
  authority: readonly { conversationId: string; projectId: string; memoryHidden?: true }[]
): Record<string, T> {
  const byConversation = new Map(
    authority.map((conversation) => [conversation.conversationId, conversation])
  );
  let changed = false;
  const next: Record<string, T> = { ...conversations };
  for (const [id, conversation] of Object.entries(conversations)) {
    const record = byConversation.get(id);
    if (!record) continue;
    const hidden = record.memoryHidden === true;
    if (
      conversation.projectId === record.projectId &&
      (conversation.memoryHidden === true) === hidden
    )
      continue;
    const { memoryHidden: _memoryHidden, ...rest } = conversation;
    next[id] = {
      ...rest,
      projectId: record.projectId,
      ...(hidden ? { memoryHidden: true } : {}),
    } as T;
    changed = true;
  }
  for (const [id, conversation] of Object.entries(next)) {
    if (!conversation.parentId) continue;
    const parent = next[conversation.parentId];
    if (!parent || conversation.projectId === parent.projectId) continue;
    next[id] = { ...conversation, projectId: parent.projectId };
    changed = true;
  }
  return changed ? next : conversations;
}
