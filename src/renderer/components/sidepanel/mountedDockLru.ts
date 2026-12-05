export const MAX_RECENT_MOUNTED_DOCKS = 3;

export interface NextMountedDockIdsParams {
  mountedIds: readonly string[];
  activeId: string | null | undefined;
  existingIds: Readonly<Record<string, unknown>>;
  isPinned: (conversationId: string) => boolean;
  maxRecent?: number;
}

/**
 * 维护 SidePanel Dockview 已挂载会话列表（按访问时间升序，最近访问在末尾）：
 * - 移除已删除会话
 * - 始终保留当前激活会话，以及 isPinned 为真的会话（终端/浏览器、未保存文件、会话级插件）
 * - 其余非激活会话最多保留最近访问的 maxRecent 个
 */
export function nextMountedDockIds({
  mountedIds,
  activeId,
  existingIds,
  isPinned,
  maxRecent = MAX_RECENT_MOUNTED_DOCKS,
}: NextMountedDockIdsParams): string[] {
  const ordered: string[] = [];
  const seen = new Set<string>();
  for (const id of mountedIds) {
    if (!existingIds[id] || id === activeId || seen.has(id)) continue;
    seen.add(id);
    ordered.push(id);
  }
  const hasActive = Boolean(activeId && existingIds[activeId]);
  if (hasActive && activeId) {
    ordered.push(activeId);
  }

  const nonPinnedRecent: string[] = [];
  for (const id of ordered) {
    if (id === activeId || isPinned(id)) continue;
    nonPinnedRecent.push(id);
  }
  const evictCount = Math.max(0, nonPinnedRecent.length - maxRecent);
  if (evictCount === 0) return ordered;

  const evicted = new Set(nonPinnedRecent.slice(0, evictCount));
  return ordered.filter((id) => !evicted.has(id));
}
