import type { MemoryV2StatsWithTrust } from '@shared/memory/trust';
import type { MemoryV2DreamProgress, MemoryV2MigrationStatus } from '@shared/memory/v2';
import { AlertTriangle, FolderOpen, Loader2, Radar, Sparkles, Trash2 } from 'lucide-react';
import * as React from 'react';
import { ConfirmDialog } from '@/components/chat/ConfirmDialog';
import { MODEL_PICKER_FORM_TRIGGER_CLASS, ModelPicker } from '@/components/chat/ModelPicker';
import { addToast } from '@/components/ui/toast';
import { useI18n } from '@/i18n';
import { useOneShotProviders } from '@/stores/modelDirectory/useProviders';
import { useSettingsStore } from '@/stores/settings';
import {
  SettingsButton,
  SettingsPage,
  SettingsRow,
  SettingsSection,
  SettingsSubRow,
  SettingsSwitch,
} from './kit';

function computeDeepDreamPercent(progress: MemoryV2DreamProgress | null): number {
  if (!progress) return 8;
  if (progress.phase === 'stage1') return 8;
  if (progress.phase === 'finalizing') return 96;
  if (progress.totalSpaces <= 0) return 15;
  const stepRatio = Math.min(1, progress.currentStep / Math.max(1, progress.maxSteps));
  const fraction = (progress.completedSpaces + stepRatio) / progress.totalSpaces;
  return Math.min(95, Math.max(12, Math.round(12 + fraction * 83)));
}

function formatDeepDreamStatus(progress: MemoryV2DreamProgress | null): string {
  if (!progress || progress.phase === 'stage1') {
    return '正在扫描并提取待整理会话…';
  }
  if (progress.phase === 'finalizing') {
    return `正在汇总整理结果（已更新 ${progress.appliedChanges} 处 · 代码核验 ${progress.codeChecks} 次）…`;
  }
  const spaceNum = Math.min(progress.totalSpaces, progress.completedSpaces + 1);
  const spaceName = progress.currentSpaceLabel ?? progress.currentSpaceId;
  const spaceTag = spaceName ? `（${spaceName}）` : '';
  const stepPart =
    progress.currentStep > 0 ? `第 ${progress.currentStep}/${progress.maxSteps} 步` : '准备核验';
  const actionPart = progress.lastAction ? ` · ${progress.lastAction}` : '';
  return `空间 ${spaceNum}/${Math.max(1, progress.totalSpaces)}${spaceTag} · ${stepPart} · 代码核验 ${progress.codeChecks} 次 · 更新 ${progress.appliedChanges} 处${actionPart}`;
}

/** 供 ResourcesSettings.tsx 复用的字节格式化工具 */
export function formatBytes(bytes: number): string {
  if (bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  const exp = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  return `${(bytes / 1024 ** exp).toFixed(exp === 0 ? 0 : 1)} ${units[exp]}`;
}

/**
 * Memory v2 极简设置页：
 * 彻底移除本地 Embedding、GGUF 下载、KG 图谱、遗忘 6 件套与任务队列等 20 个底层旋钮，
 * 收敛为 3 行核心配置（总状态 + 自动睡眠整理 + 打开本地目录）+ 一次性 v1 迁移引导。
 */
export function MemorySettings({
  onLibraryChanged,
  children,
}: {
  onLibraryChanged?: () => void;
  children?: React.ReactNode;
} = {}) {
  const { t } = useI18n();
  const disabledBuiltinTools = useSettingsStore((state) => state.disabledBuiltinTools);
  const toggleBuiltinTool = useSettingsStore((state) => state.toggleBuiltinTool);
  const distillEnabled = useSettingsStore((state) => state.memoryDistillEnabled);
  const setDistillEnabled = useSettingsStore((state) => state.setMemoryDistillEnabled);
  const deepDreamEnabled = useSettingsStore((state) => state.memoryDeepDreamEnabled);
  const setDeepDreamEnabled = useSettingsStore((state) => state.setMemoryDeepDreamEnabled);
  const distillModel = useSettingsStore((state) => state.memoryDistillModel);
  const setDistillModel = useSettingsStore((state) => state.setMemoryDistillModel);
  const distillReasoning = useSettingsStore((state) => state.memoryDistillReasoning);
  const setDistillReasoning = useSettingsStore((state) => state.setMemoryDistillReasoning);
  const modelCandidates = useOneShotProviders();

  const memoryEnabled = !disabledBuiltinTools.includes('memory');
  const [stats, setStats] = React.useState<MemoryV2StatsWithTrust | null>(null);
  const [migration, setMigration] = React.useState<MemoryV2MigrationStatus | null>(null);
  const [dreamBusyMode, setDreamBusyMode] = React.useState<'fast' | 'deep' | null>(null);
  const deepDreamProgress = stats?.dreamProgress?.mode === 'deep' ? stats.dreamProgress : null;
  const isDeepDreaming = dreamBusyMode === 'deep' || Boolean(deepDreamProgress);
  const dreamBusy = dreamBusyMode !== null || Boolean(stats?.dreamProgress);
  const deepDreamPct = computeDeepDreamPercent(deepDreamProgress);
  const [migrating, setMigrating] = React.useState(false);
  const [cleaningModels, setCleaningModels] = React.useState(false);
  const [confirmCleanupOpen, setConfirmCleanupOpen] = React.useState(false);

  const refresh = React.useCallback(async () => {
    try {
      const [s, m] = await Promise.all([
        window.electronAPI.memory.v2.stats(),
        window.electronAPI.memory.v2.migrationStatus(),
      ]);
      setStats(s);
      setMigration(m);
    } catch {}
  }, []);

  React.useEffect(() => {
    void refresh();
    return window.electronAPI.memory.onChanged(() => void refresh());
  }, [refresh]);

  const handleDreamNow = async (mode: 'auto' | 'deep' = 'auto') => {
    setDreamBusyMode(mode === 'deep' ? 'deep' : 'fast');
    try {
      const res =
        mode === 'deep'
          ? await window.electronAPI.memory.v2.dreamNow({ mode: 'deep' })
          : await window.electronAPI.memory.v2.dreamNow();
      if (res.ok) {
        const isDeep = res.mode === 'deep' || mode === 'deep';
        const metricsSuffix =
          isDeep && typeof res.stepsExecuted === 'number'
            ? `（${res.stepsExecuted} 步 · 代码核验 ${res.codeChecks ?? 0} 次）`
            : '';
        addToast({
          type: 'success',
          title:
            res.stage2Applied > 0
              ? `${isDeep ? '深度整理' : '睡眠整理'}完成：更新 ${res.stage2Applied} 篇记忆`
              : `${isDeep ? '深度整理' : '睡眠整理'}完成：暂无需要更新的高信号记忆`,
          description: `${res.summary}${metricsSuffix}`,
        });
        onLibraryChanged?.();
        void refresh();
      } else {
        addToast({ type: 'error', title: '整理未完成', description: res.error ?? res.summary });
      }
    } catch (err) {
      addToast({
        type: 'error',
        title: '整理未完成',
        description: err instanceof Error ? err.message : String(err),
      });
      void refresh();
    } finally {
      setDreamBusyMode(null);
    }
  };

  const handleMigrate = async (useLlm: boolean) => {
    setMigrating(true);
    addToast({
      type: 'info',
      title: useLlm ? '已开始后台智能浓缩迁移' : '已开始后台离线导出',
      description: '迁移在后台持续运行，你可以关闭设置页继续对话，顶部栏会实时显示进度。',
    });
    try {
      const res = await window.electronAPI.memory.v2.migrate({ useLlm });
      if (res.ok) {
        addToast({
          type: 'success',
          title: `迁移完成：${res.sourceCount} 条旧记忆 → ${res.writtenDocs} 篇 Markdown 笔记`,
          description: res.backupCreated ? '原 memory.db 已备份为 memory.v1.backup.db' : undefined,
        });
        onLibraryChanged?.();
        void refresh();
      } else {
        addToast({ type: 'error', title: '迁移失败', description: res.error });
      }
    } finally {
      setMigrating(false);
    }
  };

  const handleOpenFolder = async () => {
    const res = await window.electronAPI.memory.v2.openFolder();
    if (!res.ok) {
      addToast({ type: 'error', title: '无法打开目录', description: res.error });
    }
  };

  const handleCleanupLegacyModels = async () => {
    setCleaningModels(true);
    try {
      const res = await window.electronAPI.memory.v2.cleanupLegacyModels();
      if (res.ok) {
        addToast({
          type: 'success',
          title: `已清理旧版离线模型，释放 ${formatBytes(res.freedBytes)}`,
          description: '已迁移记忆与 memory.v1.backup.db 备份均保持不变。',
        });
        void refresh();
      } else {
        addToast({ type: 'error', title: '清理失败', description: res.error });
      }
    } finally {
      setCleaningModels(false);
    }
  };

  const handleFocusDistillModel = () => {
    const row = document.querySelector<HTMLElement>('[data-row-id="memory.distillation-model"]');
    row?.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
    const trigger = row?.querySelector<HTMLButtonElement>('button');
    trigger?.focus();
  };

  const failedDreamRun = stats?.lastDreamRun && !stats.lastDreamRun.ok ? stats.lastDreamRun : null;

  const distillProvider = distillModel
    ? modelCandidates.find((p) => p.id === distillModel.providerId)
    : undefined;
  const distillModelEntry = distillModel
    ? distillProvider?.models.find((m) => m.id === distillModel.modelId)
    : undefined;

  const migrationProgress = migration?.progress ?? null;
  const isMigrating = migrating || Boolean(migrationProgress);
  const migrationPct =
    migrationProgress && migrationProgress.totalRows > 0
      ? Math.min(
          100,
          Math.max(
            6,
            Math.round((migrationProgress.processedRows / migrationProgress.totalRows) * 100)
          )
        )
      : 12;

  return (
    <SettingsPage rowId="memory.root" title={t('Memory')}>
      {/* 一次性 v1 -> v2 无损迁移卡片 */}
      {migration?.hasV1Db && !migration.migrated && (
        <SettingsSection
          rowId="memory.v1-migration"
          title={`检测到旧版记忆库（${migration.v1ActiveCount} 条有效记忆 · ${migration.v1SpaceCount} 个空间）`}
          description={
            migration.legacyModelBytes > 0
              ? `Memory v2 改用本地 Markdown 目录 + 本地全文检索。迁移在后台执行（可随时关闭设置页），迁移前自动无损备份且不覆盖新版笔记；完成后可在下方一键清理 ${formatBytes(migration.legacyModelBytes)} 旧版离线模型。`
              : 'Memory v2 改用本地 Markdown 目录 + 本地全文检索。迁移在后台执行（可随时关闭设置页），迁移前自动无损备份为 memory.v1.backup.db 且不覆盖新版笔记。'
          }
        >
          <div data-enso="memory-v1-migration-banner" className="space-y-2.5 px-4 py-3">
            <div className="flex flex-wrap items-center gap-2">
              <SettingsButton
                variant="default"
                disabled={isMigrating}
                onClick={() => void handleMigrate(true)}
              >
                {isMigrating ? <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" /> : null}
                {isMigrating ? '后台迁移中…' : '智能浓缩迁移（去废话合并）'}
              </SettingsButton>
              <SettingsButton
                variant="outline"
                disabled={isMigrating}
                onClick={() => void handleMigrate(false)}
              >
                快速离线导出
              </SettingsButton>
            </div>
            {isMigrating && (
              <div className="space-y-1.5 text-[11.5px] text-muted-foreground">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span>
                    {migrationProgress?.phase === 'backup'
                      ? '正在无损备份旧版 memory.db（可关闭设置页继续对话）…'
                      : migrationProgress
                        ? `后台${migrationProgress.useLlm ? '智能浓缩' : '离线'}迁移中：${migrationProgress.completedSpaces}/${migrationProgress.totalSpaces || migration.v1SpaceCount} 个空间 · 已处理 ${migrationProgress.processedRows}/${migrationProgress.totalRows || migration.v1ActiveCount} 条 · 已生成 ${migrationProgress.writtenDocs} 篇`
                        : '正在后台迁移，你可以关闭设置页继续对话，顶部栏会实时显示进度…'}
                  </span>
                  {migrationProgress && migrationProgress.totalRows > 0 && (
                    <span className="font-mono text-[11px] text-foreground">{migrationPct}%</span>
                  )}
                </div>
                <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
                  <div
                    className="h-full rounded-full bg-teal-600 transition-all duration-300 dark:bg-teal-400"
                    style={{ width: `${migrationPct}%` }}
                  />
                </div>
              </div>
            )}
          </div>
        </SettingsSection>
      )}

      {/* 旧版 v1 本地 Embedding / 提炼模型与 GPU 运行时清理引导 */}
      {migration && migration.legacyModelBytes > 0 && (
        <SettingsSection
          rowId="memory.legacy-models"
          title={`可清理旧版离线模型（${migration.legacyModelCount} 项 · 占用 ${formatBytes(migration.legacyModelBytes)}）`}
          description="Memory v2 不再需要本地 Embedding、离线提炼模型与 llama GPU 运行时。清理仅移除 memory/models、memory/chat-models 与 llama-gpu-backends，不会影响已迁移记忆与 memory.v1.backup.db 备份。"
        >
          <div
            data-enso="memory-legacy-models-banner"
            className="flex flex-wrap items-center gap-2 px-4 py-3"
          >
            <SettingsButton
              variant="outline"
              disabled={cleaningModels}
              onClick={() => setConfirmCleanupOpen(true)}
            >
              {cleaningModels ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin mr-1.5" />
              ) : (
                <Trash2 className="h-3.5 w-3.5 mr-1.5" />
              )}
              {cleaningModels ? '清理中…' : '一键清理释放空间'}
            </SettingsButton>
          </div>
        </SettingsSection>
      )}

      {/* 极简 3 行设置 */}
      <SettingsSection
        rowId="memory.v2"
        title={t('Memory')}
        description={
          stats
            ? `共 ${stats.totalDocs} 篇笔记 · ${stats.totalSpaces} 个空间 · 占用 ${formatBytes(stats.diskBytes)}（本地 Markdown + 全文检索，零模型下载）`
            : '本地 Markdown 分层记忆：会话启动热注入极简索引，按需毫秒检索。'
        }
      >
        <SettingsRow
          rowId="memory.enabled"
          label="启用长期记忆"
          description="开启后，新会话会自动注入精简核心记忆索引，并允许助手读写或忘掉记忆。"
        >
          <SettingsSwitch
            checked={memoryEnabled}
            onCheckedChange={(checked) => toggleBuiltinTool('memory', checked)}
          />
        </SettingsRow>

        <SettingsRow
          rowId="memory.distill"
          label="自动睡眠整理（Dreaming）"
          description={
            stats && stats.pendingSessions > 0
              ? `后台累积 ${stats.pendingSessions} 个待整理会话；自动去废话、原地覆写过期结论并记录可撤回 Diff。`
              : '空闲累积会话后在后台自动提取高信号偏好/决策，原地覆写旧结论并记录可撤回 Diff。'
          }
        >
          <div className="flex items-center gap-2">
            <SettingsButton
              variant="outline"
              disabled={!memoryEnabled || dreamBusy}
              onClick={() => void handleDreamNow('auto')}
            >
              {dreamBusyMode === 'fast' ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin mr-1" />
              ) : (
                <Sparkles className="h-3.5 w-3.5 mr-1" />
              )}
              {dreamBusyMode === 'fast' ? '整理中…' : '立即整理'}
            </SettingsButton>
            <SettingsSwitch
              checked={distillEnabled}
              disabled={!memoryEnabled}
              onCheckedChange={setDistillEnabled}
            />
          </div>
        </SettingsRow>

        <SettingsSubRow
          rowId="memory.deep-dream"
          label="深度整理模式（Agentic Dream）"
          description="原理：按空间启动多轮整理 Agent，自主读旧记忆、回溯原会话并只读核验项目代码现状，修正过期路径与建立 [[Wiki]] 互链。周期与消耗：采用独立长周期（每 24 小时或累积 10 个会话触发一次，日常仍走快速整理）；同空间多轮共享前缀 Prompt Cache（单次约 4–8 轮、约 1.5 万–3 万输入 tokens，缓存命中后大幅省费）；默认关闭，可随时点右侧手动执行。"
        >
          <div className="flex items-center gap-2">
            <SettingsButton
              variant="outline"
              disabled={!memoryEnabled || dreamBusy}
              onClick={() => void handleDreamNow('deep')}
            >
              {isDeepDreaming ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin mr-1" />
              ) : (
                <Radar className="h-3.5 w-3.5 mr-1" />
              )}
              {isDeepDreaming ? '深度核验中…' : '深度整理'}
            </SettingsButton>
            <SettingsSwitch
              checked={deepDreamEnabled}
              disabled={!memoryEnabled}
              onCheckedChange={setDeepDreamEnabled}
            />
          </div>
        </SettingsSubRow>

        {isDeepDreaming && (
          <div
            data-enso="memory-deep-dream-progress"
            className="space-y-1.5 border-t border-border/40 bg-muted/20 px-4 py-2.5 text-[11.5px] text-muted-foreground"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="truncate">{formatDeepDreamStatus(deepDreamProgress)}</span>
              <span className="shrink-0 font-mono text-[11px] text-foreground">
                {deepDreamPct}%
              </span>
            </div>
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
              <div
                className="h-full rounded-full bg-teal-600 transition-all duration-300 dark:bg-teal-400"
                style={{ width: `${deepDreamPct}%` }}
              />
            </div>
          </div>
        )}

        {failedDreamRun && !dreamBusy && (
          <div
            data-enso="memory-dream-failure-banner"
            role="alert"
            className="flex flex-wrap items-start justify-between gap-2.5 border-t border-amber-500/25 bg-amber-500/8 px-4 py-2.5 text-[12px]"
          >
            <div className="flex min-w-0 flex-1 items-start gap-2">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
              <div className="min-w-0 space-y-0.5">
                <div className="font-medium text-amber-900 dark:text-amber-200">
                  {t('Last memory consolidation failed')}
                </div>
                <div className="break-words text-[11.5px] text-amber-800/90 dark:text-amber-300/90">
                  {failedDreamRun.reason === 'no_model'
                    ? t(
                        'No consolidation model is configured. Pick a model below or configure a default summary model.'
                      )
                    : (failedDreamRun.error ?? failedDreamRun.summary)}
                </div>
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              {failedDreamRun.reason === 'no_model' && (
                <SettingsButton variant="outline" onClick={handleFocusDistillModel}>
                  {t('Choose model')}
                </SettingsButton>
              )}
              <SettingsButton
                variant="outline"
                disabled={!memoryEnabled || dreamBusy}
                onClick={() =>
                  void handleDreamNow(failedDreamRun.mode === 'deep' ? 'deep' : 'auto')
                }
              >
                {t('Retry now')}
              </SettingsButton>
            </div>
          </div>
        )}

        <SettingsRow
          rowId="memory.distillation-model"
          label="整理模型"
          description="用于自动睡眠整理、深度整理与旧版智能浓缩迁移，可独立设置推理深度；默认自动复用标题/摘要模型。"
        >
          <div className="flex items-center gap-2">
            {distillModel && (
              <SettingsButton variant="ghost" onClick={() => setDistillModel(null)}>
                跟随标题摘要模型
              </SettingsButton>
            )}
            {modelCandidates.length > 0 && (
              <div className="w-[260px] max-w-full">
                <ModelPicker
                  providers={modelCandidates}
                  providerId={distillProvider?.id ?? ''}
                  modelId={distillModelEntry?.id ?? ''}
                  reasoningMode={
                    distillReasoning == null ? 'follow' : distillReasoning === 'off' ? 'off' : 'on'
                  }
                  reasoningEnabled={distillReasoning != null && distillReasoning !== 'off'}
                  thinkingLevel={
                    distillReasoning && distillReasoning !== 'off' ? distillReasoning : 'medium'
                  }
                  showReasoningControls={true}
                  emptyLabel="跟随标题摘要模型"
                  side="bottom"
                  triggerClassName={MODEL_PICKER_FORM_TRIGGER_CLASS}
                  onSelect={(providerId, modelId) => setDistillModel({ providerId, modelId })}
                  onReasoningModeChange={(mode, level) =>
                    setDistillReasoning(mode === 'follow' ? null : mode === 'off' ? 'off' : level)
                  }
                  onReasoningChange={(enabled) =>
                    setDistillReasoning(
                      enabled
                        ? distillReasoning && distillReasoning !== 'off'
                          ? distillReasoning
                          : 'medium'
                        : 'off'
                    )
                  }
                  onThinkingChange={(level) => setDistillReasoning(level)}
                />
              </div>
            )}
          </div>
        </SettingsRow>

        <SettingsRow
          rowId="memory.openFolder"
          label="本地记忆目录"
          description="所有记忆以纯 Markdown 文件存放在本地，可用任意编辑器查看、备份或修改。"
        >
          <SettingsButton variant="outline" onClick={() => void handleOpenFolder()}>
            <FolderOpen className="h-3.5 w-3.5 mr-1.5" />
            打开目录
          </SettingsButton>
        </SettingsRow>
      </SettingsSection>

      {/* 下方直接挂载双栏 Markdown 记忆本 */}
      {children}

      <ConfirmDialog
        open={confirmCleanupOpen}
        onOpenChange={setConfirmCleanupOpen}
        title="清理旧版离线模型"
        description={`将永久删除旧版 v1 本地模型目录（共 ${migration?.legacyModelCount ?? 0} 个模型，约 ${formatBytes(migration?.legacyModelBytes ?? 0)}），释放磁盘空间。已迁移的 Markdown 记忆与 memory.v1.backup.db 备份不受影响。`}
        confirmLabel="确认清理"
        onConfirm={() => void handleCleanupLegacyModels()}
      />
    </SettingsPage>
  );
}
