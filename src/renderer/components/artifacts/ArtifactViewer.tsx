import {
  type ArtifactParamValue,
  extractArtifactParams,
  formatParamCssValue,
  writeArtifactParamValues,
} from '@shared/artifactParams';
import {
  type ArtifactSelection,
  type ArtifactVersionSummary,
  type ArtifactWidthMode,
  artifactDisplayTitle,
  urlHostname,
} from '@shared/artifacts';
import {
  Check,
  Code2,
  Copy,
  Crosshair,
  Download,
  ExternalLink,
  FileCode2,
  GitCompare,
  Globe,
  History,
  ImageDown,
  Loader2,
  MessageSquare,
  Pencil,
  Quote,
  RotateCcw,
  Save,
  SlidersHorizontal,
  X,
} from 'lucide-react';
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from '@/components/ui/menu';
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { addToast } from '@/components/ui/toast';
import { useI18n } from '@/i18n';
import { openSidePanelBrowserUrl } from '@/lib/sidePanelDock';
import { cn } from '@/lib/utils';
import {
  artifactThreadKey,
  EMPTY_SNAPSHOTS,
  EMPTY_THREADS,
  useArtifactsStore,
  watchConversationArtifacts,
} from '@/stores/artifacts';
import { insertComposerQuote } from '../chat/composerMentionBridge';
import { Markdown } from '../chat/Markdown';
import { downloadFile } from '../chat/mermaidExport';
import { ArtifactKindIcon } from './ArtifactChatCards';
import { ArtifactCommentsDrawer } from './ArtifactCommentsDrawer';
import { ArtifactHtmlFrame, type ArtifactHtmlFrameApi } from './ArtifactHtmlFrame';
import { ArtifactImageAnnotator } from './ArtifactImageAnnotator';
import { ArtifactParamsPanel } from './ArtifactParamsPanel';
import { type ArtifactImageFormat, exportArtifactHtmlImage } from './artifactHtml';

const ReadFileView = lazy(() =>
  import('../chat/ReadFileView').then((m) => ({ default: m.ReadFileView }))
);
const EditDiff = lazy(() => import('../chat/EditDiff').then((m) => ({ default: m.EditDiff })));

const ICON_BTN =
  'flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-40';

const WIDTH_CLASSES: Record<ArtifactWidthMode, string> = {
  default: 'mx-auto max-w-3xl',
  wide: 'mx-auto max-w-5xl',
  full: 'w-full',
};

export function ArtifactViewer({
  conversationId,
  initialRelPath,
}: {
  conversationId: string;
  initialRelPath?: string;
}) {
  const { t } = useI18n();
  const snapshots = useArtifactsStore(
    (s) => s.snapshotsByConversation[conversationId] ?? EMPTY_SNAPSHOTS
  );
  const widthMode = useArtifactsStore((s) => s.widthMode);
  const setWidthMode = useArtifactsStore((s) => s.setWidthMode);
  const loadThreads = useArtifactsStore((s) => s.loadThreads);
  const createThread = useArtifactsStore((s) => s.createThread);
  const replyThread = useArtifactsStore((s) => s.replyThread);
  const resolveThread = useArtifactsStore((s) => s.resolveThread);
  const deleteThread = useArtifactsStore((s) => s.deleteThread);
  const submitReview = useArtifactsStore((s) => s.submitReview);
  const approveAndProceed = useArtifactsStore((s) => s.approveAndProceed);

  const storeSelectedPath = useArtifactsStore((s) => s.selectedByConversation[conversationId]);
  const setStoreSelectedPath = useArtifactsStore((s) => s.setSelectedPath);
  const selectedPath = storeSelectedPath ?? initialRelPath;
  const setSelectedPath = useCallback(
    (path: string | undefined) => setStoreSelectedPath(conversationId, path),
    [conversationId, setStoreSelectedPath]
  );
  useEffect(() => {
    if (initialRelPath && !storeSelectedPath) setSelectedPath(initialRelPath);
  }, [initialRelPath, storeSelectedPath, setSelectedPath]);

  useEffect(() => {
    if (!conversationId) return;
    return watchConversationArtifacts(conversationId);
  }, [conversationId]);

  const activeSnapshot = useMemo(() => {
    if (selectedPath) {
      const hit = snapshots.find((s) => s.relPath === selectedPath);
      if (hit) return hit;
    }
    return snapshots[0] ?? null;
  }, [selectedPath, snapshots]);

  const relPath = activeSnapshot?.relPath;
  const headVersion = activeSnapshot?.metadata.version ?? 1;

  const threads = useArtifactsStore((s) =>
    relPath
      ? (s.threadsByKey[artifactThreadKey(conversationId, relPath)] ?? EMPTY_THREADS)
      : EMPTY_THREADS
  );

  const [viewedVersion, setViewedVersion] = useState<number | null>(null);
  const [compareBefore, setCompareBefore] = useState<number | null>(null);
  const [versions, setVersions] = useState<ArtifactVersionSummary[]>([]);
  const [content, setContent] = useState<string>('');
  const [compareBeforeContent, setCompareBeforeContent] = useState<string | null>(null);
  const [encoding, setEncoding] = useState<'utf8' | 'dataurl'>('utf8');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [updateNotice, setUpdateNotice] = useState(false);
  const prevVersionRef = useRef<{ relPath?: string; version?: number }>({});

  const [commentsOpen, setCommentsOpen] = useState(true);
  const [pickMode, setPickMode] = useState(false);
  const [paramsOpen, setParamsOpen] = useState(false);
  const [paramDrafts, setParamDrafts] = useState<Record<string, ArtifactParamValue>>({});
  const [savingParams, setSavingParams] = useState(false);

  const [editMode, setEditMode] = useState(false);
  const editModeRef = useRef(editMode);
  useEffect(() => {
    editModeRef.current = editMode;
  }, [editMode]);
  const [editDraft, setEditDraft] = useState('');
  const [savingEdit, setSavingEdit] = useState(false);
  const [submittingReview, setSubmittingReview] = useState(false);
  const [pendingSelection, setPendingSelection] = useState<ArtifactSelection | null>(null);
  const [floatingQuote, setFloatingQuote] = useState<string | null>(null);
  const htmlFrameApiRef = useRef<ArtifactHtmlFrameApi | null>(null);
  const [exportingImage, setExportingImage] = useState(false);

  // 切换产物时重置局部查看态
  // biome-ignore lint/correctness/useExhaustiveDependencies: 切换 relPath 时重置局部查看态
  useEffect(() => {
    setViewedVersion(null);
    setCompareBefore(null);
    setCompareBeforeContent(null);
    setEditMode(false);
    setPickMode(false);
    setParamDrafts({});
    setPendingSelection(null);
    setFloatingQuote(null);
    setUpdateNotice(false);
  }, [relPath]);

  // 检测打开的产物被 Agent 更新
  useEffect(() => {
    if (!relPath) return;
    const prev = prevVersionRef.current;
    if (prev.relPath === relPath && prev.version !== undefined && prev.version !== headVersion) {
      setUpdateNotice(true);
      const timer = setTimeout(() => setUpdateNotice(false), 4500);
      prevVersionRef.current = { relPath, version: headVersion };
      return () => clearTimeout(timer);
    }
    prevVersionRef.current = { relPath, version: headVersion };
  }, [relPath, headVersion]);

  // 读取产物正文、版本列表与评论线程
  // biome-ignore lint/correctness/useExhaustiveDependencies: headVersion 变化时重读最新版本
  useEffect(() => {
    if (!relPath) return;
    let alive = true;
    setLoading(true);
    const api = window.electronAPI?.artifacts;
    if (!api) {
      setLoading(false);
      return;
    }
    void Promise.all([
      api.read({ conversationId, relPath, version: viewedVersion ?? undefined }),
      api.versions({ conversationId, relPath }),
      loadThreads(conversationId, relPath),
    ]).then(([res, verList]) => {
      if (!alive) return;
      setVersions(verList);
      if (res.ok) {
        setContent(res.content);
        setEncoding(res.encoding);
        setError(null);
        if (!editModeRef.current) setEditDraft(res.content);
      } else {
        setError(res.error);
      }
      setLoading(false);
    });
    return () => {
      alive = false;
    };
  }, [conversationId, relPath, viewedVersion, headVersion, loadThreads]);

  // Compare 模式读取旧版本内容
  useEffect(() => {
    if (!relPath || compareBefore === null) {
      setCompareBeforeContent(null);
      return;
    }
    let alive = true;
    void window.electronAPI?.artifacts
      ?.read({ conversationId, relPath, version: compareBefore })
      .then((res) => {
        if (!alive) return;
        if (res?.ok && res.encoding === 'utf8') setCompareBeforeContent(res.content);
        else setCompareBeforeContent(null);
      });
    return () => {
      alive = false;
    };
  }, [conversationId, relPath, compareBefore]);

  const parsedParams = useMemo(
    () =>
      activeSnapshot?.kind === 'html' && encoding === 'utf8' ? extractArtifactParams(content) : [],
    [activeSnapshot?.kind, encoding, content]
  );

  const paramCssValues = useMemo(() => {
    if (parsedParams.length === 0) return undefined;
    const out: Record<string, string> = {};
    for (const p of parsedParams) {
      const val = paramDrafts[p.name] ?? p.value;
      out[p.name] = formatParamCssValue(p, val);
    }
    return out;
  }, [parsedParams, paramDrafts]);

  const paramsDirty = useMemo(
    () =>
      parsedParams.some(
        (p) => paramDrafts[p.name] !== undefined && paramDrafts[p.name] !== p.value
      ),
    [parsedParams, paramDrafts]
  );

  const handleSaveEdit = useCallback(async () => {
    if (!relPath || !window.electronAPI?.artifacts) return;
    setSavingEdit(true);
    try {
      const res = await window.electronAPI.artifacts.saveEdit({
        conversationId,
        relPath,
        content: editDraft,
        note: 'Edited in viewer',
      });
      if (res.ok) {
        setEditMode(false);
        setViewedVersion(null);
        addToast({
          type: 'success',
          title: t('Saved as v{{version}}', { version: res.snapshot.metadata.version }),
        });
      } else {
        addToast({ type: 'error', title: res.error });
      }
    } finally {
      setSavingEdit(false);
    }
  }, [conversationId, relPath, editDraft, t]);

  const handleSaveParams = useCallback(async () => {
    if (!relPath || !window.electronAPI?.artifacts) return;
    setSavingParams(true);
    try {
      const nextHtml = writeArtifactParamValues(content, paramDrafts);
      const res = await window.electronAPI.artifacts.saveEdit({
        conversationId,
        relPath,
        content: nextHtml,
        note: 'Updated parameters',
      });
      if (res.ok) {
        setParamDrafts({});
        setViewedVersion(null);
        addToast({
          type: 'success',
          title: t('Parameters saved as v{{version}}', { version: res.snapshot.metadata.version }),
        });
      } else {
        addToast({ type: 'error', title: res.error });
      }
    } finally {
      setSavingParams(false);
    }
  }, [conversationId, relPath, content, paramDrafts, t]);

  const handleRestoreVersion = useCallback(
    async (targetVersion: number) => {
      if (!relPath || !window.electronAPI?.artifacts) return;
      const res = await window.electronAPI.artifacts.restoreVersion({
        conversationId,
        relPath,
        version: targetVersion,
      });
      if (res.ok) {
        setViewedVersion(null);
        setCompareBefore(null);
        addToast({
          type: 'success',
          title: t('Restored v{{from}} as v{{to}}', {
            from: targetVersion,
            to: res.snapshot.metadata.version,
          }),
        });
      } else {
        addToast({ type: 'error', title: res.error });
      }
    },
    [conversationId, relPath, t]
  );

  const handleQuoteToChat = useCallback(
    (quote: string) => {
      if (!quote.trim()) return;
      insertComposerQuote({ type: 'quote', text: quote.trim() });
      setFloatingQuote(null);
      addToast({ type: 'success', title: t('Quoted to composer') });
    },
    [t]
  );

  const handleExportSourceFile = useCallback(() => {
    if (!relPath) return;
    void window.electronAPI?.artifacts?.exportFile({ conversationId, relPath }).then((res) => {
      if (res && !res.ok) addToast({ type: 'error', title: t('Failed to export artifact') });
    });
  }, [conversationId, relPath, t]);

  const handleExportHtmlImage = useCallback(
    async (format: ArtifactImageFormat) => {
      if (!relPath) return;
      const api = htmlFrameApiRef.current;
      if (!api) {
        addToast({ type: 'error', title: t('Export failed') });
        return;
      }
      setExportingImage(true);
      try {
        const result = await exportArtifactHtmlImage({
          format,
          relPath,
          request: (id, fmt) => api.requestImage(id, fmt),
          download: downloadFile,
        });
        if (result.kind === 'failed') {
          addToast({ type: 'error', title: t('Export failed') });
        } else if (result.kind === 'svg' && result.fallback) {
          addToast({
            type: 'warning',
            title:
              result.reason === 'too-large'
                ? t('Diagram is too large for PNG, exported SVG instead')
                : t('PNG export failed, exported SVG instead'),
          });
        }
      } finally {
        setExportingImage(false);
      }
    },
    [relPath, t]
  );

  const canQuickProceed = Boolean(
    activeSnapshot?.metadata.requestFeedback &&
      activeSnapshot.metadata.approvalStatus !== 'approved' &&
      !activeSnapshot.readOnly &&
      !editMode &&
      relPath
  );

  useEffect(() => {
    if (!canQuickProceed || !relPath) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.key !== 'Enter') return;
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'TEXTAREA' || target.tagName === 'INPUT' || target.isContentEditable)
      ) {
        return;
      }
      e.preventDefault();
      void approveAndProceed({ conversationId, relPath }).then((res) => {
        if (!res.ok) addToast({ type: 'error', title: res.error ?? t('Failed to submit') });
      });
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [approveAndProceed, canQuickProceed, conversationId, relPath, t]);

  if (snapshots.length === 0 || !activeSnapshot || !relPath) {
    return (
      <div
        data-testid="artifact-view"
        className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center text-xs text-muted-foreground"
      >
        <ArtifactKindIcon kind="markdown" className="h-8 w-8 opacity-40" />
        <p className="font-medium text-foreground">{t('No artifacts yet')}</p>
        <p className="max-w-xs">
          {t(
            'Reports, interactive HTML pages, and bookmarks created in this session will appear here.'
          )}
        </p>
      </div>
    );
  }

  const title = artifactDisplayTitle(activeSnapshot);
  const isHistorical = viewedVersion !== null && viewedVersion !== headVersion;
  const canEditText =
    !activeSnapshot.readOnly &&
    !isHistorical &&
    encoding === 'utf8' &&
    (activeSnapshot.kind === 'markdown' ||
      activeSnapshot.kind === 'html' ||
      activeSnapshot.kind === 'code');
  const canCompare = versions.length > 1 && encoding === 'utf8';

  const handleMarkdownMouseUp = () => {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed) {
      setFloatingQuote(null);
      return;
    }
    const text = sel.toString().trim();
    setFloatingQuote(text.length > 0 ? text.slice(0, 2000) : null);
  };

  return (
    <div data-testid="artifact-view" className="flex h-full min-h-0 flex-col bg-background">
      {snapshots.length > 1 && (
        <div className="flex items-center gap-1 overflow-x-auto border-b border-border bg-muted/20 px-2 py-1">
          {snapshots.map((item) => {
            const active = item.relPath === relPath;
            return (
              <button
                key={item.relPath}
                type="button"
                onClick={() => setSelectedPath(item.relPath)}
                className={cn(
                  'inline-flex shrink-0 items-center gap-1.5 rounded-md px-2 py-1 text-xs transition-colors',
                  active
                    ? 'bg-background font-medium text-foreground shadow-xs ring-1 ring-border'
                    : 'text-muted-foreground hover:bg-accent hover:text-foreground'
                )}
              >
                <ArtifactKindIcon kind={item.kind} className="h-3.5 w-3.5" />
                <span className="max-w-36 truncate">{artifactDisplayTitle(item)}</span>
                {item.commentCount > 0 && (
                  <span className="rounded-full bg-primary/15 px-1 text-[10px] font-medium text-primary">
                    {item.commentCount}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      )}

      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-card/70 px-3 py-1.5">
        <div className="flex min-w-0 items-center gap-2">
          <ArtifactKindIcon kind={activeSnapshot.kind} className="h-4 w-4 text-muted-foreground" />
          <span className="truncate text-xs font-semibold text-foreground" title={relPath}>
            {title}
          </span>
          {activeSnapshot.readOnly && (
            <span className="rounded border border-border px-1.5 py-0.5 text-[10px] text-muted-foreground">
              {t('Read-only')}
            </span>
          )}
          {versions.length > 0 && (
            <label className="inline-flex items-center gap-1 text-[11px] text-muted-foreground">
              <History className="h-3 w-3" />
              {(() => {
                const ordered = [...versions].reverse();
                const items = Object.fromEntries(
                  ordered.map((ver) => [
                    String(ver.version),
                    `v${ver.version}${ver.version === headVersion ? ` (${t('Latest')})` : ''}`,
                  ])
                );
                return (
                  <Select
                    items={items}
                    value={String(viewedVersion ?? headVersion)}
                    onValueChange={(next) => {
                      if (!next) return;
                      const v = Number(next);
                      setViewedVersion(v === headVersion ? null : v);
                      setCompareBefore(null);
                    }}
                  >
                    <SelectTrigger
                      size="sm"
                      className="h-6 min-h-6 w-auto min-w-16 gap-1 px-1.5 font-mono text-[11px]"
                    >
                      <SelectValue />
                    </SelectTrigger>
                    <SelectPopup>
                      {ordered.map((ver) => (
                        <SelectItem key={ver.version} value={String(ver.version)}>
                          v{ver.version}
                          {ver.version === headVersion ? ` (${t('Latest')})` : ''}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                );
              })()}
            </label>
          )}
        </div>

        <div className="flex items-center gap-0.5">
          {canCompare && (
            <button
              type="button"
              onClick={() => {
                if (compareBefore !== null) {
                  setCompareBefore(null);
                } else {
                  const prev =
                    versions[versions.length - 2]?.version ?? Math.max(1, headVersion - 1);
                  setViewedVersion(null);
                  setCompareBefore(prev);
                }
              }}
              className={cn(ICON_BTN, compareBefore !== null && 'bg-accent text-foreground')}
              title={t('Compare with previous version')}
            >
              <GitCompare className="h-3.5 w-3.5" />
            </button>
          )}
          {(activeSnapshot.kind === 'html' || activeSnapshot.kind === 'image') &&
            !activeSnapshot.readOnly &&
            !editMode && (
              <button
                type="button"
                onClick={() => setPickMode((v) => !v)}
                className={cn(ICON_BTN, pickMode && 'bg-primary text-primary-foreground')}
                title={
                  activeSnapshot.kind === 'html'
                    ? t('Pick or drag-select HTML elements to comment')
                    : t('Drag on image to comment')
                }
              >
                <Crosshair className="h-3.5 w-3.5" />
              </button>
            )}
          {parsedParams.length > 0 && !editMode && (
            <button
              type="button"
              onClick={() => setParamsOpen((v) => !v)}
              className={cn(ICON_BTN, paramsOpen && 'bg-accent text-foreground')}
              title={t('Tweak parameters')}
            >
              <SlidersHorizontal className="h-3.5 w-3.5" />
            </button>
          )}
          {activeSnapshot.kind === 'markdown' && !editMode && (
            <button
              type="button"
              onClick={() =>
                setWidthMode(
                  widthMode === 'default' ? 'wide' : widthMode === 'wide' ? 'full' : 'default'
                )
              }
              className="rounded-md px-1.5 py-1 text-[11px] text-muted-foreground hover:bg-accent hover:text-foreground"
              title={t('Artifact width')}
            >
              {widthMode === 'default'
                ? t('Standard')
                : widthMode === 'wide'
                  ? t('Wide')
                  : t('Full')}
            </button>
          )}
          {canEditText && (
            <button
              type="button"
              onClick={() => {
                if (!editMode) setEditDraft(content);
                setEditMode((v) => !v);
              }}
              className={cn(ICON_BTN, editMode && 'bg-accent text-foreground')}
              title={editMode ? t('Exit source editor') : t('Edit source')}
            >
              {activeSnapshot.kind === 'html' ? (
                <Code2 className="h-3.5 w-3.5" />
              ) : (
                <Pencil className="h-3.5 w-3.5" />
              )}
            </button>
          )}
          <button
            type="button"
            onClick={() => {
              void navigator.clipboard?.writeText(activeSnapshot.absolutePath);
              addToast({ type: 'success', title: t('Path copied') });
            }}
            className={ICON_BTN}
            title={t('Copy path')}
          >
            <Copy className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            onClick={() =>
              void window.electronAPI?.artifacts?.openWindow({ conversationId, relPath })
            }
            className={ICON_BTN}
            title={t('Open in new window')}
          >
            <ExternalLink className="h-3.5 w-3.5" />
          </button>
          {activeSnapshot.kind === 'html' ? (
            <Menu>
              <MenuTrigger
                data-testid="artifact-export-menu"
                className={cn(
                  ICON_BTN,
                  'data-popup-open:bg-accent data-popup-open:text-foreground'
                )}
                title={t('Export artifact')}
                aria-label={t('Export artifact')}
                disabled={exportingImage}
              >
                {exportingImage ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Download className="h-3.5 w-3.5" />
                )}
              </MenuTrigger>
              <MenuPopup align="end" className="min-w-40">
                <MenuItem
                  disabled={
                    loading || !!error || editMode || compareBefore !== null || exportingImage
                  }
                  onClick={() => void handleExportHtmlImage('png')}
                >
                  <ImageDown className="h-3.5 w-3.5" />
                  <span>{t('Export PNG')}</span>
                </MenuItem>
                <MenuItem
                  disabled={
                    loading || !!error || editMode || compareBefore !== null || exportingImage
                  }
                  onClick={() => void handleExportHtmlImage('svg')}
                >
                  <FileCode2 className="h-3.5 w-3.5" />
                  <span>{t('Export SVG')}</span>
                </MenuItem>
                <MenuSeparator />
                <MenuItem onClick={handleExportSourceFile}>
                  <Download className="h-3.5 w-3.5" />
                  <span>{t('Export HTML file')}</span>
                </MenuItem>
              </MenuPopup>
            </Menu>
          ) : (
            <button
              type="button"
              onClick={handleExportSourceFile}
              className={ICON_BTN}
              title={t('Export artifact')}
            >
              <Download className="h-3.5 w-3.5" />
            </button>
          )}
          <button
            type="button"
            onClick={() => setCommentsOpen((v) => !v)}
            className={cn(ICON_BTN, commentsOpen && 'bg-accent text-foreground')}
            title={t('Toggle comments panel')}
          >
            <MessageSquare className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {updateNotice && (
        <div
          data-testid="artifact-update-notice"
          className="flex items-center justify-between border-b border-primary/25 bg-primary/10 px-3 py-1 text-xs text-primary"
        >
          <span>{t('Artifact updated to v{{version}}', { version: headVersion })}</span>
          <button type="button" onClick={() => setUpdateNotice(false)}>
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {isHistorical && (
        <div className="flex items-center justify-between border-b border-amber-500/30 bg-amber-500/10 px-3 py-1.5 text-xs">
          <span className="text-amber-700 dark:text-amber-300">
            {t('Viewing historical version v{{version}}', { version: viewedVersion })}
          </span>
          <div className="flex items-center gap-1.5">
            {!activeSnapshot.readOnly && (
              <button
                type="button"
                onClick={() => void handleRestoreVersion(viewedVersion)}
                className="inline-flex items-center gap-1 rounded bg-primary px-2 py-0.5 text-[11px] font-medium text-primary-foreground"
              >
                <RotateCcw className="h-3 w-3" />
                {t('Restore this version')}
              </button>
            )}
            <button
              type="button"
              onClick={() => setViewedVersion(null)}
              className="rounded border border-border bg-background px-2 py-0.5 text-[11px] text-foreground"
            >
              {t('Back to latest')}
            </button>
          </div>
        </div>
      )}

      {paramsOpen && parsedParams.length > 0 && !editMode && (
        <ArtifactParamsPanel
          params={parsedParams}
          values={paramDrafts}
          dirty={paramsDirty}
          saving={savingParams}
          readOnly={activeSnapshot.readOnly || isHistorical}
          onChange={(name, val) => setParamDrafts((prev) => ({ ...prev, [name]: val }))}
          onReset={() => setParamDrafts({})}
          onSave={() => void handleSaveParams()}
        />
      )}

      {floatingQuote && (
        <div className="flex items-center justify-between gap-2 border-b border-primary/25 bg-primary/5 px-3 py-1.5 text-xs">
          <span className="min-w-0 flex-1 truncate text-muted-foreground">“{floatingQuote}”</span>
          <div className="flex shrink-0 items-center gap-1.5">
            {!activeSnapshot.readOnly && (
              <button
                type="button"
                onClick={() => {
                  setPendingSelection({ kind: 'text', quote: floatingQuote });
                  setCommentsOpen(true);
                  setFloatingQuote(null);
                }}
                className="inline-flex items-center gap-1 rounded bg-primary px-2 py-0.5 text-[11px] font-medium text-primary-foreground"
              >
                <MessageSquare className="h-3 w-3" />
                {t('Comment selection')}
              </button>
            )}
            <button
              type="button"
              onClick={() => handleQuoteToChat(floatingQuote)}
              className="inline-flex items-center gap-1 rounded border border-border bg-background px-2 py-0.5 text-[11px] text-foreground hover:bg-accent"
            >
              <Quote className="h-3 w-3" />
              {t('Quote to chat')}
            </button>
            <button
              type="button"
              onClick={() => setFloatingQuote(null)}
              className="text-muted-foreground hover:text-foreground"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      )}

      <div className="flex min-h-0 flex-1 overflow-hidden">
        <div className="min-h-0 min-w-0 flex-1 overflow-y-auto">
          {loading ? (
            <div className="p-6 text-center text-xs text-muted-foreground">{t('Loading…')}</div>
          ) : error ? (
            <div className="p-6 text-center text-xs text-destructive">{error}</div>
          ) : compareBefore !== null && compareBeforeContent !== null ? (
            <div className="p-3">
              <div className="mb-2 flex items-center justify-between text-xs text-muted-foreground">
                <span>
                  {t('Comparing v{{before}} → v{{after}}', {
                    before: compareBefore,
                    after: headVersion,
                  })}
                </span>
                <button
                  type="button"
                  onClick={() => setCompareBefore(null)}
                  className="rounded border border-border px-2 py-0.5 text-[11px] text-foreground hover:bg-accent"
                >
                  {t('Exit compare')}
                </button>
              </div>
              <Suspense fallback={null}>
                <EditDiff
                  path={relPath}
                  blocks={[{ oldText: compareBeforeContent, newText: content }]}
                />
              </Suspense>
            </div>
          ) : editMode ? (
            <div className="flex h-full flex-col">
              <div className="flex items-center justify-between border-b border-border bg-muted/20 px-3 py-1.5 text-xs">
                <span className="text-muted-foreground">{t('Editing source')}</span>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => setEditMode(false)}
                    className="rounded border border-border px-2 py-0.5 text-[11px] text-foreground"
                  >
                    {t('Cancel')}
                  </button>
                  <button
                    type="button"
                    disabled={savingEdit || editDraft === content}
                    onClick={() => void handleSaveEdit()}
                    className="inline-flex items-center gap-1 rounded bg-primary px-2.5 py-0.5 text-[11px] font-medium text-primary-foreground disabled:opacity-40"
                  >
                    <Save className="h-3 w-3" />
                    {savingEdit ? t('Saving…') : t('Save as new version')}
                  </button>
                </div>
              </div>
              <textarea
                value={editDraft}
                onChange={(e) => setEditDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 's' && (e.metaKey || e.ctrlKey)) {
                    e.preventDefault();
                    void handleSaveEdit();
                  }
                }}
                spellCheck={false}
                className="min-h-0 flex-1 resize-none bg-background p-3 font-mono text-xs leading-relaxed text-foreground focus:outline-none"
              />
            </div>
          ) : activeSnapshot.kind === 'markdown' ? (
            <div
              className={cn('p-4 sm:p-6', WIDTH_CLASSES[widthMode])}
              onMouseUp={handleMarkdownMouseUp}
            >
              <Markdown text={content} />
            </div>
          ) : activeSnapshot.kind === 'html' ? (
            <ArtifactHtmlFrame
              code={content}
              title={title}
              pickMode={pickMode}
              paramValues={paramCssValues}
              apiRef={htmlFrameApiRef}
              onTextSelection={(sel) => setFloatingQuote(sel.quote)}
              onElementPick={(sel) => {
                setPendingSelection(sel);
                setPickMode(false);
                setCommentsOpen(true);
              }}
            />
          ) : activeSnapshot.kind === 'image' ? (
            <ArtifactImageAnnotator
              src={content}
              alt={title}
              threads={threads}
              annotateMode={pickMode}
              onSelectRegion={(sel) => {
                setPendingSelection(sel);
                setPickMode(false);
                setCommentsOpen(true);
              }}
            />
          ) : activeSnapshot.kind === 'pdf' ? (
            <iframe src={content} title={title} className="h-full w-full border-0" />
          ) : activeSnapshot.kind === 'video' ? (
            <div className="flex h-full items-center justify-center p-4">
              <video
                src={content}
                controls
                className="max-h-full max-w-full rounded-lg border border-border"
              >
                <track kind="captions" />
              </video>
            </div>
          ) : activeSnapshot.kind === 'audio' ? (
            <div className="flex h-full items-center justify-center p-6">
              <audio src={content} controls className="w-full max-w-md">
                <track kind="captions" />
              </audio>
            </div>
          ) : activeSnapshot.kind === 'url' && activeSnapshot.urlPayload ? (
            <div className="mx-auto max-w-xl p-6">
              <div className="rounded-xl border border-border bg-card p-5 shadow-xs">
                <div className="flex items-center gap-2 text-xs text-muted-foreground">
                  <Globe className="h-4 w-4" />
                  <span>{urlHostname(activeSnapshot.urlPayload.url)}</span>
                </div>
                <h3 className="mt-2 text-base font-semibold text-foreground">
                  {activeSnapshot.urlPayload.title}
                </h3>
                {activeSnapshot.urlPayload.description && (
                  <p className="mt-1.5 text-sm text-muted-foreground">
                    {activeSnapshot.urlPayload.description}
                  </p>
                )}
                <p className="mt-2 break-all font-mono text-xs text-muted-foreground">
                  {activeSnapshot.urlPayload.url}
                </p>
                <div className="mt-4 flex flex-wrap gap-2">
                  <button
                    type="button"
                    onClick={() =>
                      openSidePanelBrowserUrl(activeSnapshot.urlPayload!.url, conversationId)
                    }
                    className="inline-flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:opacity-90"
                  >
                    <Globe className="h-3.5 w-3.5" />
                    {t('Preview in side panel')}
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      void window.electronAPI?.artifacts?.openWindow({ conversationId, relPath })
                    }
                    className="inline-flex items-center gap-1.5 rounded-md border border-border bg-background px-3 py-1.5 text-xs font-medium text-foreground hover:bg-accent"
                  >
                    <ExternalLink className="h-3.5 w-3.5" />
                    {t('Open externally')}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      void navigator.clipboard?.writeText(activeSnapshot.urlPayload!.url);
                      addToast({ type: 'success', title: t('Link copied') });
                    }}
                    className="inline-flex items-center gap-1.5 rounded-md border border-border bg-background px-3 py-1.5 text-xs font-medium text-foreground hover:bg-accent"
                  >
                    <Check className="h-3.5 w-3.5" />
                    {t('Copy link')}
                  </button>
                </div>
              </div>
            </div>
          ) : (
            <div className="p-2" onMouseUp={handleMarkdownMouseUp}>
              <Suspense fallback={null}>
                <ReadFileView path={relPath} contents={content} />
              </Suspense>
            </div>
          )}
        </div>

        {commentsOpen && (
          <ArtifactCommentsDrawer
            threads={threads}
            pendingSelection={pendingSelection}
            requestFeedback={activeSnapshot.metadata.requestFeedback}
            readOnly={activeSnapshot.readOnly}
            submitting={submittingReview}
            onClearPendingSelection={() => setPendingSelection(null)}
            onCreateThread={async (body, selection) => {
              await createThread({ conversationId, relPath, body, selection });
            }}
            onReplyThread={async (threadId, body) => {
              await replyThread({ conversationId, relPath, threadId, body });
            }}
            onResolveThread={async (threadId, resolved) => {
              await resolveThread({ conversationId, relPath, threadId, resolved });
            }}
            onDeleteThread={async (threadId) => {
              await deleteThread({ conversationId, relPath, threadId });
            }}
            onCompareVersions={(before) => {
              setViewedVersion(null);
              setCompareBefore(before);
            }}
            onSubmitReview={async (note) => {
              setSubmittingReview(true);
              try {
                const res = await submitReview({
                  conversationId,
                  relPath,
                  approvalStatus: 'changes_requested',
                  note,
                });
                if (!res.ok && res.error) addToast({ type: 'error', title: res.error });
              } finally {
                setSubmittingReview(false);
              }
            }}
            onApproveProceed={async (note) => {
              setSubmittingReview(true);
              try {
                const res = await approveAndProceed({ conversationId, relPath, note });
                if (!res.ok && res.error) addToast({ type: 'error', title: res.error });
              } finally {
                setSubmittingReview(false);
              }
            }}
          />
        )}
      </div>
    </div>
  );
}
