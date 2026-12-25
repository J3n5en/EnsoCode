import { PermissionError } from '@shared/computer/errors';
import type { SourceRect } from '@shared/computer/remoteScreen';
import type { DesktopBackend } from './backend';
import type { WindowPlacementOptions, WindowPlacementResult } from './windowPlacement';

function describeFailure(error: unknown): WindowPlacementResult {
  const detail = error instanceof Error ? error.message : String(error);
  if (error instanceof PermissionError) return { ok: false, reason: 'accessibility', detail };
  return { ok: false, reason: detail === 'AX_TIMEOUT' ? 'unresponsive' : 'failed', detail };
}

/** 移至虚拟屏、撤屏归位、适配与恢复都从这里移动窗口；底层原因只进日志，不带窗口标题 */
export async function placeWindow(
  backend: Pick<DesktopBackend, 'placeWindow'>,
  windowId: string,
  rect: SourceRect,
  opts?: WindowPlacementOptions
): Promise<WindowPlacementResult> {
  const result: WindowPlacementResult = backend.placeWindow
    ? await backend.placeWindow(windowId, rect, opts).catch(describeFailure)
    : { ok: false, reason: 'failed', detail: 'not supported on this platform' };
  if (!result.ok) {
    console.warn(
      `[remote-screen] window ${windowId} not moved to ${rect.x},${rect.y} ${rect.width}x${rect.height}: ${result.reason} (${result.detail})`
    );
  }
  return result;
}
