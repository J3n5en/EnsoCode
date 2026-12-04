/**
 * 删除一个记忆空间（Bot / 聊天 / 项目被删时调用）。
 *
 * Memory v2 的空间是 `<userData>/memory/v2/<group>/<id>` 目录加 index.db 里的行，两者都由
 * MemoryV2Store.removeSpace 清理；其它空间与 global 不动。删除失败只记日志，不让清理链路
 * 把用户已经做出的删除动作变成失败。
 */
export async function removeMemorySpace(spaceId: string): Promise<void> {
  const host = await import('./memoryHost');
  try {
    host.removeMemoryV2Space(spaceId);
  } catch (error) {
    console.warn('[memory] removing space failed:', spaceId, error);
  }
}
