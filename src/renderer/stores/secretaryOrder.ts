/**
 * 秘书侧栏拖拽排序的纯函数。顺序的权威源是 Main 的 secretaries.json,
 * 这里只算出拖拽后的完整 id 顺序交给 Main 落盘。
 */

/** 把 activeId 移动到 overId 当前的位置;任一不在或两者相同时原样返回副本。不修改入参。 */
export function moveSecretaryId(
  ids: readonly string[],
  activeId: string,
  overId: string
): string[] {
  const next = [...ids];
  const from = next.indexOf(activeId);
  const to = next.indexOf(overId);
  if (from === -1 || to === -1 || from === to) return next;
  next.splice(from, 1);
  next.splice(to, 0, activeId);
  return next;
}
