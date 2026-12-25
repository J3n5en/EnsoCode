import type { AppQuitDrainStep } from '../appQuitDrain';

/** 退出时等窗口归位的上限；超时照常退出，账本还在，下次启动再归位 */
const VIRTUAL_DISPLAY_QUIT_LIMIT_MS = 6_000;

/** 退出收尾里的虚拟屏一步：进程一结束虚拟屏就消失，要先把上面的窗口送回原位 */
export function virtualDisplayQuitDrainStep(
  host: { readonly virtualDisplayClosing: Promise<void> | null },
  limitMs = VIRTUAL_DISPLAY_QUIT_LIMIT_MS
): AppQuitDrainStep {
  return {
    name: '专属虚拟屏',
    shouldWait: () => host.virtualDisplayClosing !== null,
    wait: async () => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const limit = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, limitMs);
      });
      await Promise.race([host.virtualDisplayClosing, limit]);
      clearTimeout(timer);
    },
  };
}
