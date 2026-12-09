/** 插件市场多选批量安装的纯逻辑：选中集合、串行队列、结果汇总。不碰 React 与 IPC。 */

import type { ExtensionPluginInstallPreview } from '@shared/extensionPlugins/types';

export interface BatchInstallOutcome {
  ok: boolean;
  error?: string;
  /** 已提交但扩大授权的更新：Main 标为待授权，旧版继续运行 */
  needsApproval?: boolean;
}

export interface BatchInstallResult extends BatchInstallOutcome {
  id: string;
}

/** index 从 0 开始 */
export interface BatchInstallProgress {
  index: number;
  total: number;
}

export interface BatchInstallHooks {
  onStart?: (progress: BatchInstallProgress & { id: string }) => void;
  onResult?: (result: BatchInstallResult, progress: BatchInstallProgress) => void;
}

export type InstallOne = (id: string) => Promise<BatchInstallOutcome>;

export function togglePluginSelection(selection: ReadonlySet<string>, id: string): Set<string> {
  const next = new Set(selection);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  return next;
}

export function removeFromSelection(
  selection: ReadonlySet<string>,
  ids: Iterable<string>
): Set<string> {
  const next = new Set(selection);
  for (const id of ids) next.delete(id);
  return next;
}

async function settle(installOne: InstallOne, id: string): Promise<BatchInstallOutcome> {
  try {
    return await installOne(id);
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

/** 去重后逐个安装：上一项结束才开始下一项，单项失败（含同步抛错）只记结果不中断 */
export async function runBatchInstall(
  ids: readonly string[],
  installOne: InstallOne,
  hooks: BatchInstallHooks = {}
): Promise<BatchInstallResult[]> {
  const queue = [...new Set(ids)];
  const results: BatchInstallResult[] = [];
  for (const [index, id] of queue.entries()) {
    const progress = { index, total: queue.length };
    hooks.onStart?.({ ...progress, id });
    const result = { id, ...(await settle(installOne, id)) };
    results.push(result);
    hooks.onResult?.(result, progress);
  }
  return results;
}

/** 同一时刻只跑一批：上一批没结束时再调用直接得到 null，不会触发任何安装 */
export function createBatchInstaller(
  installOne: InstallOne
): (ids: readonly string[], hooks?: BatchInstallHooks) => Promise<BatchInstallResult[] | null> {
  let running = false;
  return async (ids, hooks) => {
    if (running) return null;
    running = true;
    try {
      return await runBatchInstall(ids, installOne, hooks);
    } finally {
      running = false;
    }
  };
}

/** succeeded、needsApproval、failed 三者互斥，加起来等于 total */
export interface BatchInstallSummary {
  total: number;
  succeeded: number;
  needsApproval: number;
  failed: number;
  failures: { id: string; error?: string }[];
}

export function summarizeBatchResults(results: readonly BatchInstallResult[]): BatchInstallSummary {
  const failures = results.filter((r) => !r.ok).map(({ id, error }) => ({ id, error }));
  const needsApproval = results.filter((r) => r.ok && r.needsApproval).length;
  return {
    total: results.length,
    succeeded: results.length - failures.length - needsApproval,
    needsApproval,
    failed: failures.length,
    failures,
  };
}

/** 下载下来的包申请了、但确认时市场没列出的权限 */
export function missingPermissions(
  confirmed: readonly string[],
  staged: readonly string[]
): string[] {
  const shown = new Set(confirmed);
  return staged.filter((perm) => !shown.has(perm));
}

/**
 * 确认面板只列权限名，而环境变量透传与主题 CSS 不归任何权限管，面板里看不到。
 * 新装会连同它们一并授予并启用，所以批量遇到就跳过，交给单装的完整预览。
 * 更新不查：这两项变多时 Main 判为扩大授权，等插件页同意（grantExpands）。
 */
export function grantsOutsidePermissions(
  staged: Pick<ExtensionPluginInstallPreview, 'env' | 'styles' | 'existingVersion'>
): { env: string[]; styles: boolean } {
  if (staged.existingVersion !== undefined) return { env: [], styles: false };
  return { env: [...staged.env], styles: staged.styles };
}
