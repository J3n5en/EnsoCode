import type { MemoryV2MigrationStatus } from '@shared/memory/v2';
import { AnimatePresence, motion } from 'framer-motion';
import { Database, Loader2, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { heightVariants, heightVariantsReduced, usePrefersReducedMotion } from '@/lib/motion';
import { openSettings } from '@/stores/appView';
import { useSettingsStore } from '@/stores/settings';
import { BannerBar } from './BannerBar';

/**
 * 主窗口顶部旧版记忆库（v1 SQLite）非阻塞提醒与后台进度横幅：
 * - 静态态：检测到旧版 `memory.db` 未迁移时提示并支持一键深链到设置页；
 * - 运行态：后台迁移启动后实时展示空间/条数/进度条，用户关闭设置页继续对话也能一目了然；
 * - 迁移完成后随 MEMORY_CHANGED 自动消失；支持本次会话点击关闭。
 */
export function MemoryMigrationBanner() {
  const reduceMotion = usePrefersReducedMotion();
  const memoryEnabled = useSettingsStore((state) => !state.disabledBuiltinTools.includes('memory'));
  const [status, setStatus] = useState<MemoryV2MigrationStatus | null>(null);
  const [dismissed, setDismissed] = useState(false);
  const wasRunningRef = useRef(false);

  useEffect(() => {
    const api = window.electronAPI?.memory;
    if (!api?.v2?.migrationStatus) return;
    let alive = true;

    const refresh = () => {
      void api.v2
        .migrationStatus()
        .then((next) => {
          if (!alive) return;
          setStatus(next);
          // 后台迁移刚开始时重新拉出横幅展示实时进度（即使之前关闭过静态提示）
          const runningNow = Boolean(next.progress);
          if (runningNow && !wasRunningRef.current) {
            setDismissed(false);
          }
          wasRunningRef.current = runningNow;
        })
        .catch(() => {});
    };

    refresh();
    const off = api.onChanged?.(() => refresh());
    return () => {
      alive = false;
      off?.();
    };
  }, []);

  const progress = status?.progress ?? null;
  const visible = Boolean(
    memoryEnabled && !dismissed && (progress || (status?.hasV1Db && !status.migrated))
  );
  const pct =
    progress && progress.totalRows > 0
      ? Math.min(100, Math.max(6, Math.round((progress.processedRows / progress.totalRows) * 100)))
      : 12;

  return (
    <AnimatePresence initial={false}>
      {visible && status && (
        <motion.div
          key="memory-v1-migration-banner"
          data-enso="app-memory-v1-banner"
          variants={reduceMotion ? heightVariantsReduced : heightVariants}
          initial="initial"
          animate="animate"
          exit="exit"
          className="overflow-hidden"
        >
          <BannerBar>
            {progress ? (
              <>
                <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-teal-600 dark:text-teal-400" />
                <span className="min-w-0 flex-1 truncate">
                  {progress.phase === 'backup'
                    ? '后台正在备份旧版记忆库…（可继续对话）'
                    : `后台正在${progress.useLlm ? '智能浓缩' : '快速离线'}迁移旧版记忆：${progress.completedSpaces}/${progress.totalSpaces || status.v1SpaceCount} 个空间 · 已处理 ${progress.processedRows}/${progress.totalRows || status.v1ActiveCount} 条 · 已生成 ${progress.writtenDocs} 篇`}
                </span>
                <div className="hidden h-1.5 w-24 shrink-0 overflow-hidden rounded-full bg-muted sm:block">
                  <div
                    className="h-full rounded-full bg-teal-600 transition-all duration-300 dark:bg-teal-400"
                    style={{ width: `${pct}%` }}
                  />
                </div>
                <span className="shrink-0 font-mono text-[11px] text-muted-foreground">{pct}%</span>
              </>
            ) : (
              <>
                <Database className="h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
                <span className="min-w-0 flex-1">
                  检测到旧版记忆库（{status.v1ActiveCount} 条记忆 · {status.v1SpaceCount}{' '}
                  个空间），当前对话尚未加载旧记忆；迁移前自动无损备份且不覆盖新版笔记。
                </span>
                <button
                  type="button"
                  onClick={() => openSettings({ category: 'memory', rowId: 'memory.v1-migration' })}
                  className="shrink-0 rounded-md bg-primary px-2.5 py-1 text-primary-foreground transition-colors hover:bg-primary/90"
                >
                  前往迁移
                </button>
              </>
            )}
            <button
              type="button"
              onClick={() => setDismissed(true)}
              className="shrink-0 rounded p-0.5 text-muted-foreground transition-colors hover:text-foreground"
              title="本次会话不再提示"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </BannerBar>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
