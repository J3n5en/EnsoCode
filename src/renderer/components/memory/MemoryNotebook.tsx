import type {
  MemoryV2DiffRecordWithProvenance,
  MemoryV2StatsWithTrust,
  MemoryV2UndoConflict,
} from '@shared/memory/trust';
import {
  isMemoryVerificationFresh,
  type MemoryV2Category,
  type MemoryV2Doc,
  type MemoryV2SearchHit,
  type MemoryV2SpaceSummary,
  slugifyTopic,
  topFolderFromRelPath,
} from '@shared/memory/v2';
import {
  Activity,
  AlertTriangle,
  ArrowRight,
  BookOpen,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  FileText,
  Flame,
  Folder,
  FolderOpen,
  FolderTree,
  GitBranch,
  History,
  Layers,
  LayoutList,
  Loader2,
  Orbit,
  Plus,
  Radar,
  RotateCcw,
  Save,
  Search,
  ShieldCheck,
  Sparkles,
  Tag,
  Trash2,
  X,
  Zap,
} from 'lucide-react';
import * as React from 'react';
import { ConfirmDialog } from '@/components/chat/ConfirmDialog';
import { SettingsSection } from '@/components/settings/kit';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { addToast } from '@/components/ui/toast';
import { useI18n } from '@/i18n';
import { cn } from '@/lib/utils';
import { openSettings } from '@/stores/appView';
import { MemoryConstellation } from './MemoryConstellation';
import { MemoryDiffOperationsList } from './MemoryDiffOperationsList';
import { MemoryLineageChips } from './MemoryLineageChips';
import { MemorySpaceBar } from './MemorySpaceBar';
import { MemoryTelemetry } from './MemoryTelemetry';
import { buildMemoryFileTree, type MemoryFileTreeNode } from './memoryGraphLayout';
import {
  CATEGORY_ORDER,
  CATEGORY_THEME,
  flattenSpaceDocs,
  formatCompactBytes,
  formatShortTime,
  SOURCE_META,
} from './memoryPalette';

const LazyMarkdown = React.lazy(() =>
  import('@/components/chat/Markdown').then((mod) => ({ default: mod.Markdown }))
);

type StudioView = 'workbench' | 'constellation' | 'telemetry';
type SidebarListMode = 'cards' | 'tree';

export function MemoryNotebook({ revision = 0 }: { revision?: number } = {}) {
  const { t } = useI18n();
  const [view, setView] = React.useState<StudioView>('workbench');
  const [sidebarMode, setSidebarMode] = React.useState<SidebarListMode>('cards');
  const [collapsedDirs, setCollapsedDirs] = React.useState<Record<string, boolean>>({});
  const [spaces, setSpaces] = React.useState<MemoryV2SpaceSummary[]>([]);
  const [stats, setStats] = React.useState<MemoryV2StatsWithTrust | null>(null);
  const [diffs, setDiffs] = React.useState<MemoryV2DiffRecordWithProvenance[]>([]);
  const [loading, setLoading] = React.useState(true);
  const [activeSpaceId, setActiveSpaceId] = React.useState<string>('global');
  const [selectedRef, setSelectedRef] = React.useState<{
    spaceId: string;
    relPath: string;
  } | null>(null);
  const [activeDoc, setActiveDoc] = React.useState<MemoryV2Doc | null>(null);
  const [spaceDreamBusy, setSpaceDreamBusy] = React.useState(false);
  const [fixingLint, setFixingLint] = React.useState(false);
  const [cleaningBrokenLinks, setCleaningBrokenLinks] = React.useState(false);
  const [docLoading, setDocLoading] = React.useState(false);

  // 编辑态（默认预览，阅读更直观）
  const [mode, setMode] = React.useState<'preview' | 'edit'>('preview');
  const [titleDraft, setTitleDraft] = React.useState('');
  const [abstractDraft, setAbstractDraft] = React.useState('');
  const [keywordsDraft, setKeywordsDraft] = React.useState('');
  const [bodyDraft, setBodyDraft] = React.useState('');
  const [saving, setSaving] = React.useState(false);
  const [deleting, setDeleting] = React.useState(false);
  const [confirmDelete, setConfirmDelete] = React.useState(false);

  // 顶部全文检索
  const [query, setQuery] = React.useState('');
  const [searchHits, setSearchHits] = React.useState<MemoryV2SearchHit[] | null>(null);
  const [searching, setSearching] = React.useState(false);

  // 新建弹窗（支持 5 类预设或任意自定义主题目录）
  const [createOpen, setCreateOpen] = React.useState(false);
  const [newCategory, setNewCategory] = React.useState<MemoryV2Category>('preferences');
  const [newCustomFolder, setNewCustomFolder] = React.useState('');
  const [newTitle, setNewTitle] = React.useState('');
  const [newBody, setNewBody] = React.useState('');
  const [creating, setCreating] = React.useState(false);

  // Dream Diff 抽屉弹窗
  const [diffOpen, setDiffOpen] = React.useState(false);
  const [diffsLoading, setDiffsLoading] = React.useState(false);
  const [undoingId, setUndoingId] = React.useState<string | null>(null);
  const [undoingOpKey, setUndoingOpKey] = React.useState<string | null>(null);
  const [undoConflictsByDiff, setUndoConflictsByDiff] = React.useState<
    Record<string, MemoryV2UndoConflict[]>
  >({});
  const [retryingDream, setRetryingDream] = React.useState(false);

  const loadStudioData = React.useCallback(async () => {
    const v2 = window.electronAPI?.memory?.v2;
    if (!v2) {
      setLoading(false);
      return;
    }
    try {
      const [list, st, recentDiffs] = await Promise.all([
        v2.spaces().catch(() => [] as MemoryV2SpaceSummary[]),
        typeof v2.stats === 'function' ? v2.stats().catch(() => null) : Promise.resolve(null),
        typeof v2.diffs === 'function'
          ? v2.diffs(20).catch(() => [] as MemoryV2DiffRecordWithProvenance[])
          : Promise.resolve([] as MemoryV2DiffRecordWithProvenance[]),
      ]);
      const safeSpaces = Array.isArray(list) ? list : [];
      const safeDiffs = Array.isArray(recentDiffs) ? recentDiffs : [];
      setSpaces(safeSpaces);
      setStats(st ?? null);
      setDiffs(safeDiffs);
      setActiveSpaceId((prev) => {
        if (safeSpaces.some((s) => s.spaceId === prev)) return prev;
        return safeSpaces[0]?.spaceId ?? 'global';
      });
    } catch {
      setSpaces([]);
    } finally {
      setLoading(false);
    }
  }, []);

  React.useEffect(() => {
    void revision;
    void loadStudioData();
  }, [loadStudioData, revision]);

  React.useEffect(() => {
    return window.electronAPI?.memory?.onChanged?.(() => {
      void loadStudioData();
    });
  }, [loadStudioData]);

  const loadDoc = React.useCallback(async (spaceId: string, relPath: string) => {
    setDocLoading(true);
    try {
      const doc = await window.electronAPI.memory.v2.read(spaceId, relPath);
      setActiveDoc(doc);
      if (doc) {
        setTitleDraft(doc.title);
        setAbstractDraft(doc.abstract);
        setKeywordsDraft(doc.keywords.join(', '));
        setBodyDraft(doc.body);
      }
    } finally {
      setDocLoading(false);
    }
  }, []);

  React.useEffect(() => {
    if (!selectedRef) {
      setActiveDoc(null);
      return;
    }
    void loadDoc(selectedRef.spaceId, selectedRef.relPath);
  }, [selectedRef, loadDoc]);

  React.useEffect(() => {
    if (selectedRef) return;
    const sp = spaces.find((s) => s.spaceId === activeSpaceId) ?? spaces[0];
    if (sp && sp.docs.length > 0) {
      setSelectedRef({ spaceId: sp.spaceId, relPath: sp.docs[0].relPath });
    }
  }, [spaces, activeSpaceId, selectedRef]);

  // 实时全文检索
  React.useEffect(() => {
    const trimmed = query.trim();
    if (!trimmed) {
      setSearchHits(null);
      return;
    }
    let cancelled = false;
    setSearching(true);
    const timer = setTimeout(() => {
      void window.electronAPI.memory.v2
        .search(trimmed, undefined, 25)
        .then((hits) => {
          if (!cancelled) setSearchHits(hits);
        })
        .catch(() => {
          if (!cancelled) setSearchHits([]);
        })
        .finally(() => {
          if (!cancelled) setSearching(false);
        });
    }, 90);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [query]);

  const dirty =
    activeDoc !== null &&
    (titleDraft !== activeDoc.title ||
      abstractDraft !== activeDoc.abstract ||
      keywordsDraft !== activeDoc.keywords.join(', ') ||
      bodyDraft !== activeDoc.body);

  const handleDeepDreamSpace = React.useCallback(
    async (space: MemoryV2SpaceSummary) => {
      setSpaceDreamBusy(true);
      try {
        const res = await window.electronAPI.memory.v2.dreamNow({
          mode: 'deep',
          spaceId: space.spaceId,
        });
        if (res.ok) {
          const metricsSuffix =
            typeof res.stepsExecuted === 'number'
              ? `（${res.stepsExecuted} 步 · 代码核验 ${res.codeChecks ?? 0} 次）`
              : '';
          addToast({
            type: 'success',
            title:
              res.stage2Applied > 0
                ? `「${space.label}」深度整理完成：更新 ${res.stage2Applied} 篇记忆`
                : `「${space.label}」深度整理完成：暂无需要更新的内容`,
            description: `${res.summary}${metricsSuffix}`,
          });
          await loadStudioData();
        } else {
          addToast({
            type: 'error',
            title: `「${space.label}」深度整理未完成`,
            description: res.error ?? res.summary,
          });
          await loadStudioData();
        }
      } catch (err) {
        addToast({
          type: 'error',
          title: `「${space.label}」深度整理未完成`,
          description: err instanceof Error ? err.message : String(err),
        });
        await loadStudioData();
      } finally {
        setSpaceDreamBusy(false);
      }
    },
    [loadStudioData]
  );

  const isSpaceDreamRunning = spaceDreamBusy || stats?.dreamProgress?.mode === 'deep';

  const handleCleanBrokenLinks = React.useCallback(async () => {
    setCleaningBrokenLinks(true);
    try {
      const res = await window.electronAPI.memory.v2.repairBrokenLinks();
      if (res.ok) {
        addToast({
          type: 'success',
          title:
            res.removedLinks > 0
              ? `已清理 ${res.removedLinks} 条失效断链（涉及 ${res.repairedDocs} 篇记忆）`
              : '当前没有需要清理的失效断链',
          description:
            res.removedLinks > 0 ? '所有修改均已记录到下方演化时间轴，可随时一键撤回。' : undefined,
        });
      } else {
        addToast({
          type: 'error',
          title:
            res.repairedDocs > 0
              ? `清理失效断链中途失败（已改 ${res.repairedDocs} 篇，可在演化时间轴撤回）`
              : '清理失效断链失败',
          description: res.error,
        });
      }
      await loadStudioData();
    } finally {
      setCleaningBrokenLinks(false);
    }
  }, [loadStudioData]);

  const handleAutoFixLint = React.useCallback(
    async (spaceIds: string[]) => {
      if (spaceIds.length === 0) return;
      setFixingLint(true);
      try {
        let totalApplied = 0;
        let succeeded = 0;
        const errors: string[] = [];
        for (const spaceId of spaceIds) {
          try {
            const res = await window.electronAPI.memory.v2.dreamNow({ mode: 'deep', spaceId });
            if (res.ok) {
              succeeded += 1;
              totalApplied += res.stage2Applied;
            } else {
              errors.push(res.error ?? res.summary);
            }
          } catch (err) {
            errors.push(err instanceof Error ? err.message : String(err));
          }
        }
        await loadStudioData();
        if (errors.length === 0) {
          addToast({
            type: 'success',
            title:
              totalApplied > 0
                ? `AI 自动修复完成：已整理 ${succeeded} 个空间，更新 ${totalApplied} 篇记忆`
                : `AI 自动修复完成：本次未修改任何记忆（已检查 ${succeeded} 个空间）`,
            description:
              totalApplied > 0
                ? '所有变更已写入下方演化时间轴，可随时一键撤回。'
                : '待修复项仍会显示在面板中，可稍后重试。',
          });
        } else {
          addToast({
            type: 'error',
            title:
              succeeded === 0
                ? `AI 自动修复未完成（${errors.length}/${spaceIds.length} 个空间失败）`
                : `AI 自动修复部分未完成（成功 ${succeeded}/${spaceIds.length} 个空间）`,
            description: errors[0],
          });
        }
      } finally {
        setFixingLint(false);
      }
    },
    [loadStudioData]
  );

  const handleSave = React.useCallback(async () => {
    if (!activeDoc || !bodyDraft.trim()) return;
    setSaving(true);
    try {
      const keywords = keywordsDraft
        .split(/[,，\s]+/)
        .map((k) => k.trim())
        .filter(Boolean);
      const res = await window.electronAPI.memory.v2.write({
        spaceId: activeDoc.spaceId,
        relPath: activeDoc.relPath,
        title: titleDraft.trim() || activeDoc.title,
        abstract: abstractDraft.trim() || undefined,
        keywords,
        body: bodyDraft,
      });
      if (res.ok && res.doc) {
        setActiveDoc(res.doc);
        setTitleDraft(res.doc.title);
        setAbstractDraft(res.doc.abstract);
        setKeywordsDraft(res.doc.keywords.join(', '));
        setBodyDraft(res.doc.body);
        addToast({ type: 'success', title: '已保存记忆并刷新检索索引' });
        void loadStudioData();
      } else {
        addToast({ type: 'error', title: '保存失败', description: res.error });
      }
    } finally {
      setSaving(false);
    }
  }, [activeDoc, abstractDraft, bodyDraft, keywordsDraft, loadStudioData, titleDraft]);

  React.useEffect(() => {
    if (!dirty || view !== 'workbench') return;
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        void handleSave();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [dirty, handleSave, view]);

  const handleDelete = async () => {
    if (!activeDoc) return;
    setDeleting(true);
    try {
      const res = await window.electronAPI.memory.v2.delete(activeDoc.spaceId, activeDoc.relPath);
      if (res.ok) {
        addToast({
          type: 'success',
          title: '已删除并写入 Tombstone 免疫盾',
          description: '后续后台睡眠整理不会复活该记忆。',
        });
        setSelectedRef(null);
        setActiveDoc(null);
        void loadStudioData();
      } else {
        addToast({ type: 'error', title: '删除失败', description: res.error });
      }
    } finally {
      setDeleting(false);
    }
  };

  const handleCreate = async () => {
    if (!newBody.trim()) return;
    setCreating(true);
    try {
      const slug = slugifyTopic(newTitle.trim() || newBody.trim().slice(0, 32), 'note');
      const customDir = newCustomFolder
        .trim()
        .replace(/\\/g, '/')
        .replace(/^\/+|\/+$/g, '');
      const relPath = customDir
        ? `${customDir}/${slug}.md`
        : newCategory === 'profile'
          ? 'profile.md'
          : newCategory === 'context'
            ? 'context.md'
            : `${newCategory}/${slug}.md`;
      const targetSpace = activeSpaceId || 'global';
      const res = await window.electronAPI.memory.v2.write({
        spaceId: targetSpace,
        relPath,
        title: newTitle.trim() || undefined,
        body: newBody,
      });
      if (res.ok && res.doc) {
        setCreateOpen(false);
        setNewCustomFolder('');
        setNewTitle('');
        setNewBody('');
        setSelectedRef({ spaceId: res.doc.spaceId, relPath: res.doc.relPath });
        setView('workbench');
        addToast({ type: 'success', title: `已创建 ${res.doc.relPath}` });
        void loadStudioData();
      } else {
        addToast({ type: 'error', title: '创建失败', description: res.error });
      }
    } finally {
      setCreating(false);
    }
  };

  const openDiffDrawer = async () => {
    setDiffOpen(true);
    setDiffsLoading(true);
    try {
      const list = await window.electronAPI.memory.v2.diffs(25);
      setDiffs(Array.isArray(list) ? list : []);
    } catch {
      setDiffs([]);
    } finally {
      setDiffsLoading(false);
    }
  };

  const handleUndoDiff = async (diffId: string, opts?: { force?: boolean }) => {
    setUndoingId(diffId);
    try {
      const res = await window.electronAPI.memory.v2.undoDiff(diffId, opts);
      if (res.conflicts && res.conflicts.length > 0) {
        setUndoConflictsByDiff((prev) => ({ ...prev, [diffId]: res.conflicts! }));
        addToast({
          type: 'warning',
          title:
            res.restored > 0
              ? t('Restored {{restored}}, skipped {{skipped}} modified note(s)', {
                  restored: res.restored,
                  skipped: res.conflicts.length,
                })
              : t('Skipped {{count}} modified note(s) to preserve edits', {
                  count: res.conflicts.length,
                }),
          description: res.error,
        });
        if (res.restored > 0) {
          await loadStudioData();
          if (selectedRef) void loadDoc(selectedRef.spaceId, selectedRef.relPath);
        }
      } else if (res.ok) {
        setUndoConflictsByDiff((prev) => {
          if (!prev[diffId]) return prev;
          const next = { ...prev };
          delete next[diffId];
          return next;
        });
        addToast({ type: 'success', title: `已撤回变更，恢复 ${res.restored} 篇记忆` });
        await loadStudioData();
        if (selectedRef) void loadDoc(selectedRef.spaceId, selectedRef.relPath);
      } else {
        addToast({ type: 'error', title: '撤回失败', description: res.error });
      }
    } finally {
      setUndoingId(null);
    }
  };

  const handleUndoDiffOp = async (diffId: string, opIndex: number, opts?: { force?: boolean }) => {
    const key = `${diffId}:${opIndex}`;
    setUndoingOpKey(key);
    try {
      const res = await window.electronAPI.memory.v2.undoDiff(diffId, {
        opIndex,
        ...(opts?.force ? { force: true } : {}),
      });
      if (res.conflicts && res.conflicts.length > 0) {
        setUndoConflictsByDiff((prev) => {
          const existing = (prev[diffId] ?? []).filter((c) => c.opIndex !== opIndex);
          return { ...prev, [diffId]: [...existing, ...res.conflicts!] };
        });
        addToast({
          type: 'warning',
          title: t('Skipped {{count}} modified note(s) to preserve edits', {
            count: res.conflicts.length,
          }),
          description: res.error,
        });
      } else if (res.ok) {
        setUndoConflictsByDiff((prev) => {
          const existing = prev[diffId];
          if (!existing) return prev;
          const remaining = existing.filter((c) => c.opIndex !== opIndex);
          if (remaining.length === 0) {
            const next = { ...prev };
            delete next[diffId];
            return next;
          }
          return { ...prev, [diffId]: remaining };
        });
        addToast({ type: 'success', title: `已撤回变更，恢复 ${res.restored} 篇记忆` });
        await loadStudioData();
        if (selectedRef) void loadDoc(selectedRef.spaceId, selectedRef.relPath);
      } else {
        addToast({ type: 'error', title: '撤回失败', description: res.error });
      }
    } finally {
      setUndoingOpKey(null);
    }
  };

  const handleConfigureModel = () => {
    const row = document.querySelector<HTMLElement>('[data-row-id="memory.distillation-model"]');
    if (row) {
      row.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
      row.querySelector<HTMLButtonElement>('button')?.focus();
      return;
    }
    openSettings({ category: 'memory', rowId: 'memory.distillation-model' });
  };

  const handleRetryFailedDream = async () => {
    const failedRun = stats?.lastDreamRun && !stats.lastDreamRun.ok ? stats.lastDreamRun : null;
    setRetryingDream(true);
    try {
      const res = await window.electronAPI.memory.v2.dreamNow(
        failedRun?.mode === 'deep' ? { mode: 'deep' } : { mode: 'auto' }
      );
      if (res.ok) {
        addToast({
          type: 'success',
          title:
            res.stage2Applied > 0
              ? `睡眠整理完成：更新 ${res.stage2Applied} 篇记忆`
              : '睡眠整理完成：暂无需要更新的高信号记忆',
          description: res.summary,
        });
      } else {
        addToast({ type: 'error', title: '整理未完成', description: res.error ?? res.summary });
      }
      await loadStudioData();
    } catch (err) {
      addToast({
        type: 'error',
        title: '整理未完成',
        description: err instanceof Error ? err.message : String(err),
      });
      await loadStudioData();
    } finally {
      setRetryingDream(false);
    }
  };

  const failedDreamRun = stats?.lastDreamRun && !stats.lastDreamRun.ok ? stats.lastDreamRun : null;

  const openDocFromVisual = (spaceId: string, relPath: string) => {
    setActiveSpaceId(spaceId);
    setSelectedRef({ spaceId, relPath });
    setQuery('');
    setView('workbench');
  };

  const searchKeywordFromVisual = (kw: string) => {
    setQuery(kw);
    setView('workbench');
  };

  const activeSpace = spaces.find((s) => s.spaceId === activeSpaceId) ?? spaces[0] ?? null;
  const allDocs = React.useMemo(() => flattenSpaceDocs(spaces), [spaces]);
  const scopedDocs = React.useMemo(
    () =>
      activeSpace
        ? activeSpace.docs.map((d) => ({
            ...d,
            spaceId: activeSpace.spaceId,
            spaceLabel: activeSpace.label,
          }))
        : allDocs,
    [activeSpace, allDocs]
  );

  const totalDocs = stats?.totalDocs ?? allDocs.length;
  const totalReads = React.useMemo(
    () => allDocs.reduce((sum, d) => sum + d.usageCount, 0),
    [allDocs]
  );
  const totalRetrievals = React.useMemo(
    () => allDocs.reduce((sum, d) => sum + (d.appearances ?? 0), 0),
    [allDocs]
  );
  const citedDocs = React.useMemo(
    () => allDocs.filter((d) => d.usageCount > 0 || (d.appearances ?? 0) > 0).length,
    [allDocs]
  );
  const activeRatio = totalDocs > 0 ? Math.round((citedDocs / totalDocs) * 100) : 0;

  const docGroups = React.useMemo(() => {
    const groups = new Map<
      string,
      {
        key: string;
        label: string;
        dotClass: string;
        hex: string;
        order: number;
        items: MemoryV2SpaceSummary['docs'];
      }
    >();
    for (const d of activeSpace?.docs ?? []) {
      const folder = topFolderFromRelPath(d.relPath);
      const isClassic =
        !folder || folder === 'preferences' || folder === 'decisions' || folder === 'experiences';
      const key = isClassic ? d.category : `dir:${folder}`;
      const existing = groups.get(key);
      if (existing) {
        existing.items.push(d);
      } else if (isClassic) {
        const theme = CATEGORY_THEME[d.category];
        groups.set(key, {
          key,
          label: theme.label,
          dotClass: theme.dotClass,
          hex: theme.hex,
          order: CATEGORY_ORDER.indexOf(d.category),
          items: [d],
        });
      } else {
        groups.set(key, {
          key,
          label: `${folder}/`,
          dotClass: 'bg-sky-600 dark:bg-sky-400',
          hex: '#0284c7',
          order: 10,
          items: [d],
        });
      }
    }
    return [...groups.values()].sort((a, b) => a.order - b.order || a.label.localeCompare(b.label));
  }, [activeSpace]);

  const fileTree = React.useMemo(() => buildMemoryFileTree(activeSpace?.docs ?? []), [activeSpace]);

  const toggleDirCollapsed = (dirPath: string) => {
    setCollapsedDirs((prev) => ({ ...prev, [dirPath]: !prev[dirPath] }));
  };

  const renderTreeNodes = (nodes: MemoryFileTreeNode[], depth = 0): React.ReactNode =>
    nodes.map((node) => {
      if (node.kind === 'dir') {
        const collapsed = Boolean(collapsedDirs[node.path]);
        return (
          <div key={`dir:${node.path}`}>
            <button
              type="button"
              onClick={() => toggleDirCollapsed(node.path)}
              style={{ paddingLeft: `${8 + depth * 12}px` }}
              className="flex w-full items-center justify-between gap-1.5 rounded-md py-1.5 pr-2 text-left text-[11.5px] font-medium text-foreground/85 hover:bg-muted/60"
            >
              <span className="flex min-w-0 items-center gap-1.5">
                {collapsed ? (
                  <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                ) : (
                  <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                )}
                {collapsed ? (
                  <Folder className="h-3.5 w-3.5 shrink-0 text-amber-600/85 dark:text-amber-400/85" />
                ) : (
                  <FolderOpen className="h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
                )}
                <span className="truncate font-mono text-[11px]">{node.name}/</span>
                {node.hint && (
                  <span className="truncate text-[10px] font-normal text-muted-foreground">
                    {node.hint}
                  </span>
                )}
              </span>
              <span className="shrink-0 font-mono text-[10px] text-muted-foreground/75">
                {node.docCount}
              </span>
            </button>
            {!collapsed && node.children && node.children.length > 0 && (
              <div
                style={{ marginLeft: `${14 + depth * 12}px` }}
                className="border-l border-border/60 pl-1"
              >
                {renderTreeNodes(node.children, depth + 1)}
              </div>
            )}
          </div>
        );
      }

      const doc = node.doc!;
      const theme = CATEGORY_THEME[doc.category];
      const selected =
        selectedRef?.spaceId === activeSpace?.spaceId && selectedRef?.relPath === doc.relPath;
      return (
        <button
          key={doc.id}
          type="button"
          onClick={() => {
            if (!activeSpace) return;
            setSelectedRef({ spaceId: activeSpace.spaceId, relPath: doc.relPath });
          }}
          style={{ paddingLeft: `${depth === 0 ? 10 : 8}px` }}
          className={cn(
            'group relative flex w-full items-center justify-between gap-1.5 rounded-md py-1.5 pr-2 text-left transition-colors',
            selected
              ? 'bg-background text-foreground shadow-xs ring-1 ring-inset ring-border'
              : 'text-foreground/85 hover:bg-muted/60'
          )}
          title={`${doc.title} (${doc.relPath})`}
        >
          {selected && (
            <span
              aria-hidden="true"
              className="absolute top-1.5 bottom-1.5 left-0 w-[2.5px] rounded-r-full"
              style={{ backgroundColor: theme.hex }}
            />
          )}
          <span className="flex min-w-0 items-center gap-1.5">
            <span className={cn('h-1.5 w-1.5 shrink-0 rounded-full', theme.dotClass)} />
            <span className="min-w-0">
              <span
                className={cn(
                  'block truncate text-[12px] font-medium leading-tight',
                  doc.status === 'deprecated' && 'line-through opacity-65'
                )}
              >
                {doc.title}
              </span>
              <span className="block truncate font-mono text-[10px] text-muted-foreground/80">
                {node.name}
              </span>
            </span>
          </span>
          <span className="flex shrink-0 items-center gap-1">
            {doc.status === 'deprecated' ? (
              <span className="rounded-full bg-muted px-1.5 text-[9px] text-muted-foreground">
                废弃
              </span>
            ) : isMemoryVerificationFresh(doc) ? (
              <CheckCircle2
                className="h-3 w-3 text-emerald-600 dark:text-emerald-400"
                aria-label="已核验"
              />
            ) : doc.verifiedAt ? (
              <AlertTriangle
                className="h-3 w-3 text-amber-600 dark:text-amber-400"
                aria-label="核验已过期"
              />
            ) : null}
            {doc.usageCount > 0 && (
              <span className="inline-flex shrink-0 items-center gap-0.5 rounded-full bg-amber-500/12 px-1.5 font-mono text-[9.5px] text-amber-700 dark:text-amber-300">
                <Flame className="h-2.5 w-2.5" />
                {doc.usageCount}
              </span>
            )}
          </span>
        </button>
      );
    });

  return (
    <SettingsSection
      rowId="memory.notebook"
      title="记忆本（Memory Studio）"
      description="本地 Markdown 权威源 · 拓扑图谱 · 全生命周期链路与本地全文检索"
    >
      <div className="w-full" data-enso="memory-notebook">
        {/* =============================================================== */}
        {/* 1. 顶部原生浅/深自适应指挥栏 + 4 KPI 遥测卡（零深色突兀、零渐变紫） */}
        {/* =============================================================== */}
        <div className="border-b border-border/70 bg-muted/30 px-4 py-3.5">
          <div className="space-y-3">
            {/* 第一行：3 视图分段切换 + 全文检索 + 快捷操作 */}
            <div className="flex flex-wrap items-center justify-between gap-2.5">
              <div
                role="tablist"
                aria-label="记忆视图切换"
                className="inline-flex items-center gap-0.5 rounded-lg bg-muted/80 p-0.5 ring-1 ring-inset ring-border/70"
              >
                {(
                  [
                    { id: 'workbench', label: '记忆工作台', icon: BookOpen },
                    { id: 'constellation', label: '拓扑图谱', icon: Orbit },
                    { id: 'telemetry', label: '链路与统计', icon: Activity },
                  ] as const
                ).map(({ id, label, icon: Icon }) => {
                  const active = view === id;
                  return (
                    <button
                      key={id}
                      type="button"
                      role="tab"
                      aria-selected={active}
                      onClick={() => setView(id)}
                      className={cn(
                        'inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-[12px] font-medium transition-colors',
                        active
                          ? 'bg-background text-foreground shadow-xs ring-1 ring-inset ring-border/75'
                          : 'text-muted-foreground hover:text-foreground'
                      )}
                    >
                      <Icon className="h-3.5 w-3.5" />
                      <span>{label}</span>
                    </button>
                  );
                })}
              </div>

              <div className="flex min-w-[220px] flex-1 items-center justify-end gap-2">
                <div className="relative max-w-[300px] flex-1">
                  <Search className="pointer-events-none absolute left-2.5 top-1/2 z-10 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
                  <Input
                    value={query}
                    onChange={(e) => {
                      setQuery(e.target.value);
                      if (e.target.value.trim() && view !== 'workbench') setView('workbench');
                    }}
                    placeholder="全文检索全空间记忆…"
                    className="h-8 bg-background text-[12px] [&_input]:pl-8 [&_input]:pr-7"
                  />
                  {query && (
                    <button
                      type="button"
                      onClick={() => setQuery('')}
                      className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                      aria-label="清除搜索"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  )}
                </div>

                <Button
                  size="sm"
                  variant="outline"
                  className="h-8 gap-1.5 px-2.5 text-[12px]"
                  onClick={() => void openDiffDrawer()}
                >
                  <History className="h-3.5 w-3.5 text-muted-foreground" />
                  <span>整理记录</span>
                  {/* 用全量计数，不用 diffs（那是按页加载的当前页条数） */}
                  {(stats?.diffCount ?? 0) > 0 && (
                    <span className="rounded-full bg-muted px-1.5 font-mono text-[10px] text-foreground">
                      {stats?.diffCount}
                    </span>
                  )}
                </Button>

                <Button
                  size="sm"
                  className="h-8 gap-1 px-3 text-[12px]"
                  onClick={() => setCreateOpen(true)}
                >
                  <Plus className="h-3.5 w-3.5" />
                  <span>新建笔记</span>
                </Button>
              </div>
            </div>

            {/* 第二行：4 个瑞士极简 KPI 指标卡 */}
            <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
              {/* KPI 1：记忆总量 */}
              <div className="rounded-xl bg-background/90 px-3 py-2.5 ring-1 ring-inset ring-border/75">
                <div className="flex items-center justify-between text-[11px] text-muted-foreground">
                  <span>长期记忆总量</span>
                  <Layers className="h-3.5 w-3.5 text-blue-600 dark:text-blue-400" />
                </div>
                <div className="mt-1 flex items-baseline gap-1.5">
                  <span className="font-mono text-[20px] font-semibold tracking-tight text-foreground">
                    {totalDocs}
                  </span>
                  <span className="text-[11px] text-muted-foreground">
                    篇 · {stats?.totalSpaces ?? spaces.length} 空间
                  </span>
                </div>
                <div className="mt-1 font-mono text-[10px] text-muted-foreground">
                  {formatCompactBytes(stats?.diskBytes ?? 0)} · Markdown 权威源
                </div>
              </div>

              {/* KPI 2：精读采纳与检索曝光 */}
              <div className="rounded-xl bg-background/90 px-3 py-2.5 ring-1 ring-inset ring-border/75">
                <div className="flex items-center justify-between text-[11px] text-muted-foreground">
                  <span>Agent 精读 / 曝光</span>
                  <Flame className="h-3.5 w-3.5 text-amber-500" />
                </div>
                <div className="mt-1 flex items-baseline gap-1.5">
                  <span className="font-mono text-[20px] font-semibold tracking-tight text-foreground">
                    {totalReads}
                  </span>
                  <span className="text-[11px] text-muted-foreground">
                    次精读 · 曝光 {totalRetrievals}
                  </span>
                </div>
                <div className="mt-1.5 flex items-center gap-2">
                  <div className="h-1 flex-1 overflow-hidden rounded-full bg-muted">
                    <div
                      className="h-full rounded-full bg-amber-500"
                      style={{ width: `${Math.max(activeRatio, totalDocs > 0 ? 6 : 0)}%` }}
                    />
                  </div>
                  <span className="font-mono text-[10px] text-muted-foreground">
                    {activeRatio}% 触达
                  </span>
                </div>
              </div>

              {/* KPI 3：Tombstone 免疫盾牌 */}
              <div className="rounded-xl bg-background/90 px-3 py-2.5 ring-1 ring-inset ring-border/75">
                <div className="flex items-center justify-between text-[11px] text-muted-foreground">
                  <span>遗忘免疫盾牌</span>
                  <ShieldCheck className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
                </div>
                <div className="mt-1 flex items-baseline gap-1.5">
                  <span className="font-mono text-[20px] font-semibold tracking-tight text-foreground">
                    {stats?.tombstoneCount ?? 0}
                  </span>
                  <span className="text-[11px] text-muted-foreground">Tombstone</span>
                </div>
                <div className="mt-1 inline-flex items-center gap-1 font-mono text-[10px] text-emerald-700 dark:text-emerald-400">
                  <Zap className="h-2.5 w-2.5" />
                  100% 防复活 · 本地检索
                </div>
              </div>

              {/* KPI 4：睡眠整理状态 */}
              <div className="rounded-xl bg-background/90 px-3 py-2.5 ring-1 ring-inset ring-border/75">
                <div className="flex items-center justify-between text-[11px] text-muted-foreground">
                  <span>睡眠整理状态</span>
                  <Sparkles className="h-3.5 w-3.5 text-teal-600 dark:text-teal-400" />
                </div>
                <div className="mt-1 flex items-baseline gap-1.5">
                  <span className="font-mono text-[20px] font-semibold tracking-tight text-foreground">
                    {stats?.pendingSessions ?? 0}
                  </span>
                  <span className="text-[11px] text-muted-foreground">待消化会话</span>
                </div>
                <div className="mt-1 flex items-center gap-1.5 font-mono text-[10px] text-muted-foreground">
                  <span
                    className={cn(
                      'inline-block h-1.5 w-1.5 rounded-full',
                      failedDreamRun ? 'bg-amber-500' : 'bg-teal-600 dark:bg-teal-400'
                    )}
                  />
                  <span className="truncate">
                    {failedDreamRun
                      ? t('Last memory consolidation failed')
                      : `上次：${formatShortTime(stats?.lastDreamAt)}`}
                  </span>
                </div>
              </div>
            </div>

            {failedDreamRun && (
              <div
                data-enso="memory-notebook-dream-failure"
                role="alert"
                className="flex flex-wrap items-start justify-between gap-2.5 rounded-xl bg-amber-500/8 px-3.5 py-2.5 text-[12px] ring-1 ring-inset ring-amber-500/30"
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
                    <Button
                      size="sm"
                      variant="outline"
                      className="h-7 px-2.5 text-[11px]"
                      onClick={handleConfigureModel}
                    >
                      {t('Configure model')}
                    </Button>
                  )}
                  <Button
                    size="sm"
                    variant="outline"
                    className="h-7 gap-1 px-2.5 text-[11px]"
                    disabled={retryingDream || isSpaceDreamRunning}
                    onClick={() => void handleRetryFailedDream()}
                  >
                    {retryingDream ? (
                      <Loader2 className="h-3 w-3 animate-spin" />
                    ) : (
                      <Sparkles className="h-3 w-3" />
                    )}
                    {t('Retry now')}
                  </Button>
                </div>
              </div>
            )}
          </div>
        </div>

        {/* =============================================================== */}
        {/* 2. 空间切换条（单行热空间 + 可搜索分组弹层，工作台 & 图谱共用） */}
        {/* =============================================================== */}
        {spaces.length > 0 && view !== 'telemetry' && (
          <MemorySpaceBar
            spaces={spaces}
            activeSpaceId={activeSpace?.spaceId ?? ''}
            onSelect={(sp) => {
              setActiveSpaceId(sp.spaceId);
              setQuery('');
              setSelectedRef(
                sp.docs[0] ? { spaceId: sp.spaceId, relPath: sp.docs[0].relPath } : null
              );
            }}
            trailingAction={
              activeSpace && activeSpace.docCount > 0 ? (
                <button
                  type="button"
                  data-enso="memory-space-deep-dream"
                  disabled={isSpaceDreamRunning}
                  onClick={() => void handleDeepDreamSpace(activeSpace)}
                  title={`仅对「${activeSpace.label}」空间执行多轮深度核验与瘦身整理`}
                  className={cn(
                    'inline-flex shrink-0 items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-medium transition-colors ring-1 ring-inset',
                    isSpaceDreamRunning
                      ? 'cursor-not-allowed bg-muted/60 text-muted-foreground ring-border/60'
                      : 'bg-background text-teal-700 ring-teal-500/30 hover:bg-teal-500/10 dark:text-teal-300'
                  )}
                >
                  {isSpaceDreamRunning ? (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  ) : (
                    <Radar className="h-3 w-3" />
                  )}
                  <span>{isSpaceDreamRunning ? '整理中…' : '深度整理此空间'}</span>
                </button>
              ) : null
            }
          />
        )}

        {/* =============================================================== */}
        {/* 3. 三大主视图内容区                                             */}
        {/* =============================================================== */}
        {view === 'constellation' && (
          <MemoryConstellation
            docs={scopedDocs}
            allDocs={allDocs}
            spaceLabel={activeSpace?.label ?? '全部空间'}
            consolidatingDatedLogs={fixingLint || isSpaceDreamRunning}
            onConsolidateDatedLogs={(spaceIds) => void handleAutoFixLint(spaceIds)}
            onOpenDoc={openDocFromVisual}
            onSearchKeyword={searchKeywordFromVisual}
          />
        )}

        {view === 'telemetry' && (
          <MemoryTelemetry
            docs={allDocs}
            stats={stats}
            diffs={diffs}
            undoingId={undoingId}
            undoingOpKey={undoingOpKey}
            undoConflictsByDiff={undoConflictsByDiff}
            fixingLint={fixingLint || isSpaceDreamRunning}
            cleaningBrokenLinks={cleaningBrokenLinks}
            onUndoDiff={(id, opts) => void handleUndoDiff(id, opts)}
            onUndoDiffOp={(id, opIdx, opts) => void handleUndoDiffOp(id, opIdx, opts)}
            onOpenDoc={openDocFromVisual}
            onSearchKeyword={searchKeywordFromVisual}
            onJumpCategory={() => setView('constellation')}
            onAutoFixLint={(spaceIds) => void handleAutoFixLint(spaceIds)}
            onCleanBrokenLinks={() => void handleCleanBrokenLinks()}
          />
        )}

        {view === 'workbench' && (
          <div className="grid min-h-[560px] grid-cols-1 md:grid-cols-[276px_minmax(0,1fr)]">
            {/* 左栏：语义目录树 / 毫秒检索命中流（桌面端随右栏高度自然撑满，避免底部留白截断） */}
            <div className="relative border-b border-border/60 bg-muted/15 md:border-r md:border-b-0">
              <div className="max-h-[360px] overflow-y-auto p-2.5 md:absolute md:inset-0 md:max-h-none">
                {searchHits !== null ? (
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between px-2 py-1 text-[11px]">
                      <span className="font-medium text-teal-700 dark:text-teal-300">
                        {searching ? '检索中…' : `命中 ${searchHits.length} 篇记忆`}
                      </span>
                      <button
                        type="button"
                        onClick={() => setQuery('')}
                        className="text-[10px] text-muted-foreground hover:text-foreground"
                      >
                        清空
                      </button>
                    </div>

                    {searchHits.length === 0 && !searching && (
                      <div className="rounded-lg bg-muted/40 px-3 py-8 text-center text-[12px] text-muted-foreground">
                        未命中相关记忆（精准门控已过滤无关噪音）
                      </div>
                    )}

                    {searchHits.map((hit) => {
                      const selected =
                        selectedRef?.spaceId === hit.spaceId &&
                        selectedRef?.relPath === hit.relPath;
                      const theme = CATEGORY_THEME[hit.category];
                      return (
                        <button
                          key={hit.id}
                          type="button"
                          onClick={() => {
                            setActiveSpaceId(hit.spaceId);
                            setSelectedRef({ spaceId: hit.spaceId, relPath: hit.relPath });
                          }}
                          className={cn(
                            'relative w-full rounded-lg px-2.5 py-2 text-left transition-colors',
                            selected
                              ? 'bg-background ring-1 ring-inset ring-border shadow-xs'
                              : 'hover:bg-muted/60'
                          )}
                        >
                          <div className="flex items-center justify-between gap-1.5">
                            <span className="inline-flex items-center gap-1.5 truncate text-[12px] font-medium text-foreground">
                              <span
                                className={cn('h-2 w-2 shrink-0 rounded-full', theme.dotClass)}
                              />
                              <span
                                className={cn(
                                  'truncate',
                                  hit.status === 'deprecated' && 'line-through opacity-65'
                                )}
                              >
                                {hit.title}
                              </span>
                              {hit.status === 'deprecated' && (
                                <span className="shrink-0 rounded-full bg-muted px-1.5 text-[9px] text-muted-foreground">
                                  已废弃
                                </span>
                              )}
                            </span>
                            <span className="shrink-0 font-mono text-[10px] text-teal-700 dark:text-teal-300">
                              {hit.score.toFixed(1)}
                            </span>
                          </div>
                          <div className="mt-0.5 line-clamp-2 text-[11px] text-muted-foreground">
                            {hit.abstract}
                          </div>
                          <div className="mt-1 flex items-center gap-1.5 font-mono text-[10px] text-muted-foreground/80">
                            <span>
                              {spaces.find((s) => s.spaceId === hit.spaceId)?.label ?? hit.spaceId}
                            </span>
                            <span>·</span>
                            <span className="truncate">{hit.relPath}</span>
                          </div>
                        </button>
                      );
                    })}
                  </div>
                ) : loading ? (
                  <div className="flex items-center justify-center py-14 text-[12px] text-muted-foreground">
                    <Loader2 className="mr-1.5 h-4 w-4 animate-spin text-teal-600" />
                    读取记忆目录…
                  </div>
                ) : !activeSpace || activeSpace.docs.length === 0 ? (
                  <div className="flex flex-col items-center justify-center gap-2.5 px-4 py-14 text-center">
                    <div className="flex h-11 w-11 items-center justify-center rounded-full bg-muted ring-1 ring-inset ring-border/70">
                      <FolderOpen className="h-5 w-5 text-muted-foreground" />
                    </div>
                    <div className="text-[12px] font-medium text-foreground">
                      当前空间暂无记忆笔记
                    </div>
                    <div className="text-[11px] text-muted-foreground">
                      你可以手动新建第一篇，或点击上方「立即整理」从历史对话自动沉淀。
                    </div>
                    <Button
                      size="sm"
                      variant="outline"
                      className="h-7 text-[11px]"
                      onClick={() => setCreateOpen(true)}
                    >
                      <Plus className="mr-1 h-3 w-3" />
                      新建笔记
                    </Button>
                  </div>
                ) : (
                  <div className="space-y-2.5">
                    {/* 左侧视图模式切换：卡片列表 / 文件树 */}
                    <div className="flex items-center justify-between border-b border-border/50 px-1 pb-2">
                      <span className="font-mono text-[10px] text-muted-foreground">
                        {activeSpace.docs.length} 篇 Markdown
                      </span>
                      <div
                        role="group"
                        aria-label="目录展示方式"
                        className="inline-flex items-center rounded-md bg-muted/75 p-0.5 ring-1 ring-inset ring-border/60"
                      >
                        <button
                          type="button"
                          onClick={() => setSidebarMode('cards')}
                          className={cn(
                            'inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10.5px] font-medium transition-colors',
                            sidebarMode === 'cards'
                              ? 'bg-background text-foreground shadow-xs'
                              : 'text-muted-foreground hover:text-foreground'
                          )}
                          title="按语义分组的卡片列表"
                        >
                          <LayoutList className="h-3 w-3" />
                          列表
                        </button>
                        <button
                          type="button"
                          onClick={() => setSidebarMode('tree')}
                          className={cn(
                            'inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10.5px] font-medium transition-colors',
                            sidebarMode === 'tree'
                              ? 'bg-background text-foreground shadow-xs'
                              : 'text-muted-foreground hover:text-foreground'
                          )}
                          title="按真实目录层级的树状文件树"
                        >
                          <FolderTree className="h-3 w-3" />
                          树状
                        </button>
                      </div>
                    </div>

                    {sidebarMode === 'tree' ? (
                      <div className="space-y-0.5" data-enso="memory-file-tree">
                        {renderTreeNodes(fileTree)}
                      </div>
                    ) : (
                      <div className="space-y-3.5">
                        {docGroups.map((group) => (
                          <div key={group.key}>
                            <div className="mb-1 flex items-center justify-between px-2">
                              <span className="inline-flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                                <span className={cn('h-2 w-2 rounded-full', group.dotClass)} />
                                <span>{group.label}</span>
                              </span>
                              <span className="font-mono text-[10px] text-muted-foreground/75">
                                {group.items.length}
                              </span>
                            </div>
                            <div className="space-y-1">
                              {group.items.map((doc) => {
                                const selected =
                                  selectedRef?.spaceId === activeSpace.spaceId &&
                                  selectedRef?.relPath === doc.relPath;
                                return (
                                  <button
                                    key={doc.id}
                                    type="button"
                                    onClick={() =>
                                      setSelectedRef({
                                        spaceId: activeSpace.spaceId,
                                        relPath: doc.relPath,
                                      })
                                    }
                                    className={cn(
                                      'group relative w-full overflow-hidden rounded-lg px-2.5 py-2 text-left transition-colors',
                                      selected
                                        ? 'bg-background ring-1 ring-inset ring-border shadow-xs'
                                        : 'hover:bg-muted/60'
                                    )}
                                  >
                                    {selected && (
                                      <span
                                        aria-hidden="true"
                                        className="absolute top-1.5 bottom-1.5 left-0 w-[3px] rounded-r-full"
                                        style={{ backgroundColor: group.hex }}
                                      />
                                    )}
                                    <div className="flex items-center justify-between gap-1.5">
                                      <span
                                        className={cn(
                                          'truncate text-[12px] font-medium text-foreground',
                                          doc.status === 'deprecated' && 'line-through opacity-65'
                                        )}
                                      >
                                        {doc.title}
                                      </span>
                                      {doc.usageCount > 0 && (
                                        <span className="inline-flex shrink-0 items-center gap-0.5 rounded-full bg-amber-500/12 px-1.5 font-mono text-[10px] text-amber-700 dark:text-amber-300">
                                          <Flame className="h-2.5 w-2.5" />
                                          {doc.usageCount}
                                        </span>
                                      )}
                                    </div>
                                    <div className="mt-0.5 line-clamp-1 text-[11px] text-muted-foreground">
                                      {doc.abstract}
                                    </div>
                                    <div className="mt-1 flex items-center justify-between gap-1 text-[10px]">
                                      <span className="flex items-center gap-1">
                                        <span
                                          className={cn(
                                            'rounded-full px-1.5',
                                            SOURCE_META[doc.source].className
                                          )}
                                        >
                                          {SOURCE_META[doc.source].label}
                                        </span>
                                        {doc.status === 'deprecated' ? (
                                          <span className="rounded-full bg-muted px-1.5 text-muted-foreground">
                                            已废弃
                                          </span>
                                        ) : isMemoryVerificationFresh(doc) ? (
                                          <span className="rounded-full bg-emerald-500/12 px-1.5 text-emerald-700 dark:text-emerald-300">
                                            已核验
                                          </span>
                                        ) : doc.verifiedAt ? (
                                          <span className="rounded-full bg-amber-500/12 px-1.5 text-amber-700 dark:text-amber-300">
                                            核验过期
                                          </span>
                                        ) : null}
                                      </span>
                                      <span className="font-mono text-muted-foreground/75">
                                        {formatShortTime(doc.updatedAt)}
                                      </span>
                                    </div>
                                  </button>
                                );
                              })}
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </div>
            </div>

            {/* 右栏：Markdown 工作台 + 单篇血缘与关键词快搜条 */}
            <div className="flex min-w-0 flex-col bg-background">
              {docLoading ? (
                <div className="flex flex-1 items-center justify-center py-20 text-[12px] text-muted-foreground">
                  <Loader2 className="mr-1.5 h-4 w-4 animate-spin text-teal-600" />
                  读取 Markdown 笔记…
                </div>
              ) : !activeDoc ? (
                <div className="flex flex-1 flex-col items-center justify-center gap-2.5 py-20 text-center text-[12px] text-muted-foreground">
                  <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-muted/60 ring-1 ring-inset ring-border/70">
                    <FileText className="h-5 w-5 text-muted-foreground" />
                  </div>
                  <div className="font-medium text-foreground">选择左侧任意记忆开始查看或编辑</div>
                  <div className="text-[11px]">
                    也可以切换到「拓扑图谱」全局漫游，或在「链路与统计」查看记忆演化脉络
                  </div>
                </div>
              ) : (
                <>
                  {/* 顶部元信息与动作栏 */}
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/60 bg-muted/15 px-4 py-2.5">
                    <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                      <span
                        className={cn(
                          'inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-medium',
                          CATEGORY_THEME[activeDoc.category].pillClass
                        )}
                      >
                        <span
                          className={cn(
                            'h-1.5 w-1.5 rounded-full',
                            CATEGORY_THEME[activeDoc.category].dotClass
                          )}
                        />
                        {CATEGORY_THEME[activeDoc.category].shortLabel}
                      </span>
                      <span
                        className={cn(
                          'rounded-full px-2 py-0.5 text-[10px]',
                          SOURCE_META[activeDoc.source].className
                        )}
                      >
                        {SOURCE_META[activeDoc.source].label}
                      </span>
                      {activeDoc.status === 'deprecated' && (
                        <>
                          <span className="rounded-full bg-muted px-2 py-0.5 text-[10px] font-medium text-muted-foreground ring-1 ring-inset ring-border">
                            已废弃
                          </span>
                          {activeDoc.supersededBy && (
                            <button
                              type="button"
                              onClick={() =>
                                setSelectedRef({
                                  spaceId: activeDoc.spaceId,
                                  relPath: activeDoc.supersededBy!,
                                })
                              }
                              className="inline-flex items-center gap-1 rounded-full bg-amber-500/10 px-2 py-0.5 font-mono text-[10px] text-amber-700 ring-1 ring-inset ring-amber-500/25 hover:bg-amber-500/20 dark:text-amber-300"
                              title={`跳转到替代记忆 ${activeDoc.supersededBy}`}
                            >
                              <ArrowRight className="h-2.5 w-2.5" />
                              {activeDoc.supersededBy}
                            </button>
                          )}
                        </>
                      )}
                      {activeDoc.status !== 'deprecated' && activeDoc.verifiedAt && (
                        <span
                          className={cn(
                            'inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-medium ring-1 ring-inset',
                            isMemoryVerificationFresh(activeDoc)
                              ? 'bg-emerald-500/10 text-emerald-700 ring-emerald-500/25 dark:text-emerald-300'
                              : 'bg-amber-500/10 text-amber-700 ring-amber-500/25 dark:text-amber-300'
                          )}
                          title={
                            isMemoryVerificationFresh(activeDoc)
                              ? `最近核验时间：${activeDoc.verifiedAt}`
                              : `核验于 ${activeDoc.verifiedAt}，早于文档更新时间 ${activeDoc.updatedAt}`
                          }
                        >
                          {isMemoryVerificationFresh(activeDoc) ? (
                            <>
                              <CheckCircle2 className="h-2.5 w-2.5" />
                              已核验 {activeDoc.verifiedAt.slice(0, 10)}
                            </>
                          ) : (
                            <>
                              <AlertTriangle className="h-2.5 w-2.5" />
                              核验已过期
                            </>
                          )}
                        </span>
                      )}
                      <code className="truncate rounded-md bg-muted/70 px-1.5 py-0.5 font-mono text-[11px] text-foreground">
                        {activeDoc.relPath}
                      </code>
                      <span className="inline-flex items-center gap-1 text-[11px] text-muted-foreground">
                        <Flame className="h-3 w-3 text-amber-500" />
                        精读 {activeDoc.usageCount} · 曝光 {activeDoc.appearances ?? 0} · 更新于{' '}
                        {formatShortTime(activeDoc.updatedAt)}
                      </span>
                    </div>

                    <div className="flex items-center gap-1.5">
                      <div className="inline-flex rounded-lg bg-muted/70 p-0.5 text-[11px]">
                        <button
                          type="button"
                          onClick={() => setMode('preview')}
                          className={cn(
                            'rounded-md px-2.5 py-1 font-medium transition-colors',
                            mode === 'preview'
                              ? 'bg-background text-foreground shadow-xs'
                              : 'text-muted-foreground hover:text-foreground'
                          )}
                        >
                          预览
                        </button>
                        <button
                          type="button"
                          onClick={() => setMode('edit')}
                          className={cn(
                            'rounded-md px-2.5 py-1 font-medium transition-colors',
                            mode === 'edit'
                              ? 'bg-background text-foreground shadow-xs'
                              : 'text-muted-foreground hover:text-foreground'
                          )}
                        >
                          编辑
                        </button>
                      </div>

                      <Button
                        size="sm"
                        variant="default"
                        className="h-7 gap-1 px-2.5 text-[11px]"
                        disabled={!dirty || saving}
                        onClick={() => void handleSave()}
                      >
                        {saving ? (
                          <Loader2 className="h-3 w-3 animate-spin" />
                        ) : (
                          <Save className="h-3 w-3" />
                        )}
                        保存
                      </Button>

                      <Button
                        size="sm"
                        variant="ghost"
                        className="h-7 w-7 p-0 text-muted-foreground hover:text-destructive"
                        disabled={deleting}
                        onClick={() => setConfirmDelete(true)}
                        title="删除并写入 Tombstone（防止自动复活）"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </Button>
                      <ConfirmDialog
                        open={confirmDelete}
                        onOpenChange={setConfirmDelete}
                        title={t('Delete this memory?')}
                        description={t(
                          'The file is deleted and a tombstone is written, so background tidying will not bring it back. This cannot be undone.'
                        )}
                        confirmLabel={t('Delete')}
                        onConfirm={() => void handleDelete()}
                      />
                    </div>
                  </div>

                  {/* 单篇 Wiki 互链 + 关键词 + 血缘快搜条 */}
                  {((activeDoc.links?.length ?? 0) > 0 ||
                    (activeDoc.derivedFrom?.length ?? 0) > 0 ||
                    activeDoc.keywords.length > 0) && (
                    <div className="flex flex-wrap items-center gap-2 border-b border-border/50 bg-muted/10 px-4 py-2 text-[11px]">
                      {(activeDoc.links?.length ?? 0) > 0 && (
                        <div className="flex flex-wrap items-center gap-1">
                          <span className="font-mono text-[10px] text-emerald-700 dark:text-emerald-400">
                            [[Wiki]]
                          </span>
                          {activeDoc.links!.map((target) => (
                            <button
                              key={target}
                              type="button"
                              onClick={() =>
                                setSelectedRef({ spaceId: activeDoc.spaceId, relPath: target })
                              }
                              className="rounded-full bg-emerald-500/10 px-2 py-0.5 font-mono text-[10px] text-emerald-700 dark:text-emerald-300 ring-1 ring-inset ring-emerald-500/25 hover:bg-emerald-500/20"
                              title={`跳转到关联记忆 ${target}`}
                            >
                              {target}
                            </button>
                          ))}
                        </div>
                      )}
                      {activeDoc.keywords.length > 0 && (
                        <div className="flex flex-wrap items-center gap-1">
                          <Tag className="mr-0.5 h-3 w-3 text-teal-600 dark:text-teal-400" />
                          {activeDoc.keywords.map((kw) => (
                            <button
                              key={kw}
                              type="button"
                              onClick={() => setQuery(kw)}
                              className="rounded-full bg-teal-500/10 px-2 py-0.5 text-[10px] font-medium text-teal-700 dark:text-teal-300 ring-1 ring-inset ring-teal-500/25 hover:bg-teal-500/20"
                              title={`按关键词 "${kw}" 搜索关联记忆`}
                            >
                              #{kw}
                            </button>
                          ))}
                        </div>
                      )}

                      {(activeDoc.derivedFrom?.length ?? 0) > 0 && (
                        <div className="ml-auto flex flex-wrap items-center gap-1 text-[10px] text-muted-foreground">
                          <GitBranch className="h-3 w-3 shrink-0 text-blue-600 dark:text-blue-400" />
                          <span className="shrink-0">血缘来源：</span>
                          <MemoryLineageChips
                            sessionIds={activeDoc.derivedFrom!}
                            derivedSessions={activeDoc.derivedSessions}
                            maxItems={3}
                            variant="inline"
                          />
                        </div>
                      )}
                    </div>
                  )}

                  {/* 正文编辑 / Markdown 渲染区 */}
                  {mode === 'edit' ? (
                    <div className="flex flex-1 flex-col gap-3 p-4">
                      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                        <div>
                          <label className="mb-1 block text-[11px] font-medium text-muted-foreground">
                            标题
                          </label>
                          <Input
                            value={titleDraft}
                            onChange={(e) => setTitleDraft(e.target.value)}
                            className="h-8 text-[12px]"
                          />
                        </div>
                        <div>
                          <label className="mb-1 block text-[11px] font-medium text-muted-foreground">
                            双语检索关键词（逗号分隔）
                          </label>
                          <Input
                            value={keywordsDraft}
                            onChange={(e) => setKeywordsDraft(e.target.value)}
                            placeholder="例如: SQLite, FTS5, 架构决策"
                            className="h-8 text-[12px]"
                          />
                        </div>
                      </div>

                      <div>
                        <label className="mb-1 block text-[11px] font-medium text-muted-foreground">
                          L0 一句话摘要（注入会话热前缀 INDEX.md）
                        </label>
                        <Input
                          value={abstractDraft}
                          onChange={(e) => setAbstractDraft(e.target.value)}
                          className="h-8 text-[12px]"
                        />
                      </div>

                      <div className="flex flex-1 flex-col">
                        <label className="mb-1 flex items-center justify-between text-[11px] font-medium text-muted-foreground">
                          <span>Markdown 正文</span>
                          <span className="font-mono text-[10px] opacity-75">
                            {dirty ? '● 未保存（Cmd/Ctrl+S 快捷保存）' : '已同步本地磁盘'}
                          </span>
                        </label>
                        <Textarea
                          value={bodyDraft}
                          onChange={(e) => setBodyDraft(e.target.value)}
                          className="min-h-[260px] flex-1 font-mono text-[12.5px] leading-relaxed"
                        />
                      </div>
                    </div>
                  ) : (
                    <div className="flex-1 overflow-y-auto p-5 select-text">
                      <h3 className="text-base font-semibold text-foreground">{titleDraft}</h3>
                      {abstractDraft && (
                        <p className="mt-1.5 rounded-lg bg-muted/40 px-3 py-2 text-[12px] text-muted-foreground ring-1 ring-inset ring-border/50">
                          {abstractDraft}
                        </p>
                      )}
                      <div className="mt-4">
                        <React.Suspense
                          fallback={
                            <div className="text-[12px] text-muted-foreground">渲染中…</div>
                          }
                        >
                          <LazyMarkdown text={bodyDraft} />
                        </React.Suspense>
                      </div>
                    </div>
                  )}
                </>
              )}
            </div>
          </div>
        )}
      </div>

      {/* 新建记忆笔记弹窗 */}
      <Dialog open={createOpen} onOpenChange={setCreateOpen}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>新建记忆笔记</DialogTitle>
            <DialogDescription>
              笔记将以纯 Markdown 文件写入当前空间（{activeSpace?.label ?? '全局'}
              ），并立即刷新 INDEX.md、拓扑图谱与检索索引。
            </DialogDescription>
          </DialogHeader>
          <DialogPanel className="space-y-3">
            <div className="flex flex-wrap gap-1.5">
              {CATEGORY_ORDER.map((cat) => {
                const theme = CATEGORY_THEME[cat];
                const active = newCategory === cat;
                return (
                  <button
                    key={cat}
                    type="button"
                    onClick={() => setNewCategory(cat)}
                    className={cn(
                      'inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[11px] font-medium transition-colors',
                      active
                        ? theme.pillClass
                        : 'bg-muted/60 text-muted-foreground hover:text-foreground'
                    )}
                  >
                    <span className={cn('h-2 w-2 rounded-full', theme.dotClass)} />
                    <span>{theme.label}</span>
                  </button>
                );
              })}
            </div>
            <Input
              value={newCustomFolder}
              onChange={(e) => setNewCustomFolder(e.target.value)}
              placeholder="自定义目录（可选，如 release 或 architecture/memory；留空按上方分类）"
              className="font-mono text-[12px]"
            />
            <Input
              value={newTitle}
              onChange={(e) => setNewTitle(e.target.value)}
              placeholder="标题（例如：打包公证排障要点）"
              className="text-[13px]"
            />
            <Textarea
              value={newBody}
              onChange={(e) => setNewBody(e.target.value)}
              placeholder="写下可复用的偏好、决定、排障经验或约束（支持 Markdown）…"
              className="min-h-[160px] font-mono text-[12px]"
            />
          </DialogPanel>
          <DialogFooter>
            <DialogClose render={<Button variant="outline" />}>取消</DialogClose>
            <Button disabled={!newBody.trim() || creating} onClick={() => void handleCreate()}>
              {creating ? <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" /> : null}
              创建笔记
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Dream Diff 审阅与一键撤回弹窗 */}
      <Dialog open={diffOpen} onOpenChange={setDiffOpen}>
        <DialogContent className="max-w-4xl">
          <DialogHeader>
            <DialogTitle>最近整理记录（Dream Diff）</DialogTitle>
            <DialogDescription>
              每次后台睡眠整理或 v1 迁移都会记录完整变更前后内容，可逐条展开增删改
              Diff，随时一键撤回。
            </DialogDescription>
          </DialogHeader>
          <DialogPanel className="max-h-[68vh] space-y-3 overflow-y-auto">
            {diffsLoading ? (
              <div className="flex items-center justify-center py-10 text-[12px] text-muted-foreground">
                <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />
                读取整理记录…
              </div>
            ) : diffs.length === 0 ? (
              <div className="py-10 text-center text-[12px] text-muted-foreground">
                暂无后台整理或迁移记录。
              </div>
            ) : (
              diffs.map((diff) => (
                <div
                  key={diff.id}
                  className="space-y-2 rounded-xl bg-muted/30 p-3 ring-1 ring-inset ring-border/70"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-2">
                      <span
                        className={cn(
                          'rounded-full px-2 py-0.5 text-[10px] font-medium',
                          diff.trigger === 'dream'
                            ? 'bg-teal-500/12 text-teal-700 dark:text-teal-300'
                            : diff.trigger === 'migration'
                              ? 'bg-amber-500/12 text-amber-700 dark:text-amber-300'
                              : 'bg-blue-500/12 text-blue-700 dark:text-blue-300'
                        )}
                      >
                        {diff.trigger === 'dream'
                          ? '睡眠整理'
                          : diff.trigger === 'migration'
                            ? 'v1 迁移'
                            : '手动'}
                      </span>
                      <span className="truncate text-[12px] font-medium text-foreground">
                        {diff.summary}
                      </span>
                    </div>
                    <div className="flex items-center gap-2">
                      <span className="font-mono text-[11px] text-muted-foreground">
                        {formatShortTime(diff.createdAt)}
                      </span>
                      {diff.revertedAt ? (
                        <span className="rounded-full bg-muted px-2 py-0.5 text-[10px] text-muted-foreground">
                          已撤回
                        </span>
                      ) : (
                        <>
                          {(undoConflictsByDiff[diff.id]?.length ?? 0) > 0 && (
                            <Button
                              size="sm"
                              variant="outline"
                              className="h-7 gap-1 border-amber-500/40 bg-amber-500/10 px-2 text-[11px] text-amber-800 hover:bg-amber-500/20 dark:text-amber-200"
                              disabled={undoingId === diff.id}
                              onClick={() => void handleUndoDiff(diff.id, { force: true })}
                            >
                              <RotateCcw className="h-3 w-3" />
                              {t('Force undo skipped items')}
                            </Button>
                          )}
                          <Button
                            size="sm"
                            variant="outline"
                            className="h-7 gap-1 px-2 text-[11px]"
                            disabled={undoingId === diff.id}
                            onClick={() => void handleUndoDiff(diff.id)}
                          >
                            {undoingId === diff.id ? (
                              <Loader2 className="h-3 w-3 animate-spin" />
                            ) : (
                              <RotateCcw className="h-3 w-3" />
                            )}
                            撤回此次变更
                          </Button>
                        </>
                      )}
                    </div>
                  </div>
                  <MemoryDiffOperationsList
                    diffId={diff.id}
                    operations={diff.operations}
                    diffReverted={Boolean(diff.revertedAt)}
                    revertedOpIndices={diff.revertedOpIndices}
                    undoingOpIndex={
                      undoingOpKey?.startsWith(`${diff.id}:`)
                        ? Number(undoingOpKey.slice(diff.id.length + 1))
                        : null
                    }
                    conflicts={undoConflictsByDiff[diff.id]}
                    onUndoOp={(opIndex, opts) => void handleUndoDiffOp(diff.id, opIndex, opts)}
                  />
                </div>
              ))
            )}
          </DialogPanel>
          <DialogFooter>
            <DialogClose render={<Button variant="outline" />}>关闭</DialogClose>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </SettingsSection>
  );
}
