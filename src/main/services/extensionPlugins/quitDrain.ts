import type { AppQuitDrainStep } from '../appQuitDrain';

/** 退出时等插件宿主收尾的上限；超时照常退出，不让卡住的插件拖住应用 */
export const PLUGIN_QUIT_DRAIN_MS = 3_000;

interface QuitDrainablePlugins {
  readonly hasRunningHosts: boolean;
  dispose(): Promise<void>;
}

/**
 * 退出收尾里的插件一步：等插件进程收掉它们拉起的子进程再放行。共享宿主里各插件串行收尾，
 * 不等的话应用先退出、宿主被一起结束，排在后面的插件子进程就成了孤儿。
 */
export function pluginQuitDrainStep(
  plugins: () => QuitDrainablePlugins | null,
  limitMs = PLUGIN_QUIT_DRAIN_MS
): AppQuitDrainStep {
  return {
    name: '插件',
    shouldWait: () => plugins()?.hasRunningHosts === true,
    wait: async () => {
      const pending = plugins()?.dispose();
      if (!pending) return;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const limit = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, limitMs);
      });
      await Promise.race([pending.catch(() => undefined), limit]);
      clearTimeout(timer);
    },
  };
}
