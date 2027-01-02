import type { CodeViewItem } from '@pierre/diffs';
import { CodeView } from '@pierre/diffs/react';
import { conversationCwd } from '@shared/conversationCwd';
import type { ProjectedMessage } from '@shared/types/agent';
import type { SessionChangeSnapshots } from '@shared/types/fileChanges';
import {
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  CircleAlert,
} from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ConfirmDialog } from '@/components/chat/ConfirmDialog';
import { CODE_THEME, ensureHighlighter } from '@/components/chat/codeHighlighter';
import { isAbsoluteLocalPath } from '@/components/chat/markdownLinks';
import { addToast } from '@/components/ui/toast';
import { useCodeHighlightOptions } from '@/hooks/useColorScheme';
import { useI18n } from '@/i18n';
import {
  type ChangeFileActionId,
  type ChangeFileDiscard,
  changeDiffText,
  changeFileDiscard,
  changeFileMenuItems,
  changeFileName,
  discardChangeFile,
} from '@/lib/changeFileActions';
import { buildChangeItems, type ChangeItemMemo } from '@/lib/changesItems';
import { copyText } from '@/lib/copyText';
import {
  aggregateSessionChanges,
  type SessionChangeFile,
  type SessionChangeTool,
  sameRecord,
  sameTools,
  toChangeRelativePath,
} from '@/lib/sessionChanges';
import { openSidePanelFile } from '@/lib/sidePanelDock';
import { cn } from '@/lib/utils';
import { useSessionsStore } from '@/stores/sessions';
import { buildTimeline, completedEditWriteFingerprint } from '@/stores/sessions/timeline';
import { useSettingsStore } from '@/stores/settings';
import { useSidePanelStore } from '@/stores/sidePanel';
import { ChangeFileMenu } from './changeFileMenu';
import { revealLabel } from './fileTreeMenu';
import { GitChangesView } from './GitChangesView';

// 自绘 header 必须固定高度并同步给 itemMetrics：CodeView 不测量 header，按默认 44px 估算会让
// 容器比实际内容高（全折叠时下方大片空白、上方出现滚动）
const FILE_HEADER_HEIGHT = 28;

const CODE_VIEW_OPTIONS = {
  theme: CODE_THEME,
  diffStyle: 'split',
  lineDiffType: 'word',
  preferredHighlighter: 'shiki-js',
  overflow: 'scroll',
  stickyHeaders: true,
  itemMetrics: { diffHeaderHeight: FILE_HEADER_HEIGHT },
} as const;

// overflow+maxHeight:100% 会撑满父级，sticky 把折叠列表顶下去；flex 子项按内容收缩。
const CODE_VIEW_STYLE = { height: 'max-content', overflow: 'auto' } as const;

const NO_FILES: {
  files: never[];
  snapshots: SessionChangeSnapshots;
  incompletePaths?: string[];
  createdPaths?: string[];
  patchFiles?: { path: string; patches: string[] }[];
} = {
  files: [],
  snapshots: {},
};
const EMPTY_MESSAGES: ProjectedMessage[] = [];

export function ChangesView({
  conversationId,
  projectId,
}: {
  conversationId: string;
  projectId: string;
}) {
  const { t } = useI18n();
  const codeViewOptions = useCodeHighlightOptions(CODE_VIEW_OPTIONS);
  const mode = useSidePanelStore((s) => s.changesModeByConversation[conversationId]) ?? 'all';
  const setMode = useSidePanelStore((s) => s.setChangesMode);
  // tabs sliding：pill 位置/尺寸由 JS 测量写入，CSS 负责补间；首帧挂起过渡避免从 0 宽飞入
  const tabsRef = useRef<HTMLDivElement>(null);
  const pillRef = useRef<HTMLSpanElement>(null);
  const pillReady = useRef(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: mode 改变时重新绑定选中的 tab。
  useLayoutEffect(() => {
    const bar = tabsRef.current;
    const pill = pillRef.current;
    const active = bar?.querySelector<HTMLElement>('[aria-selected="true"]');
    if (!bar || !pill || !active) return;
    const place = () => {
      pill.style.transform = `translate(${active.offsetLeft}px, ${active.offsetTop}px)`;
      pill.style.width = `${active.offsetWidth}px`;
      pill.style.height = `${active.offsetHeight}px`;
    };
    if (!pillReady.current) pill.style.transition = 'none';
    place();
    if (!pillReady.current) {
      void pill.offsetWidth;
      pill.style.transition = '';
      pillReady.current = true;
    }
    // 切换风格、字号或从隐藏面板恢复时，选项位置也会变化。
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(place);
    observer.observe(bar, { box: 'border-box' });
    observer.observe(active, { box: 'border-box' });
    return () => observer.disconnect();
  }, [mode]);
  // undefined = 尚未从主进程回读；回读前不聚合、不保存，否则 reconstruct 结果会盖掉磁盘上更早的快照
  const snapshots = useSidePanelStore((s) => s.snapshotsByConversation[conversationId]);
  const saveSnapshots = useSidePanelStore((s) => s.saveSnapshots);
  const loadSnapshots = useSidePanelStore((s) => s.loadSnapshots);

  const editWriteKey = useSessionsStore((s) =>
    completedEditWriteFingerprint(
      s.conversations[conversationId]?.messages ?? EMPTY_MESSAGES,
      s.conversations[conversationId]?.toolFileChanges
    )
  );
  const workspaceRevision = useSessionsStore(
    (s) => s.workspaceRevisionByConversation[conversationId] ?? 0
  );
  const workspaceMigrating = useSessionsStore((s) =>
    Boolean(s.conversations[conversationId]?.workspaceMigrating)
  );
  const project = useSettingsStore((s) => s.projects.find((item) => item.id === projectId));
  const root = useSessionsStore((s) =>
    project?.kind === 'secretary'
      ? undefined
      : project?.kind === 'scratch'
        ? (conversationCwd({
            kind: 'scratch',
            canonicalPath: project.path,
            conversationId,
          }) ?? undefined)
        : (s.conversations[conversationId]?.worktree?.path ?? project?.path)
  );
  const running = useSessionsStore((s) => s.conversations[conversationId]?.status === 'running');

  // 思考流式不改指纹；只有完成的 edit/write 才重建 timeline / 下游 diff
  const toolsRef = useRef<SessionChangeTool[]>([]);
  const tools = useMemo(() => {
    void editWriteKey;
    const conversation = useSessionsStore.getState().conversations[conversationId];
    const timeline = buildTimeline(
      conversation?.messages ?? EMPTY_MESSAGES,
      running,
      conversation?.customEntries ?? [],
      root,
      { toolFileChanges: conversation?.toolFileChanges }
    );
    const next = timeline.flatMap((item): SessionChangeTool[] => {
      if (item.kind !== 'tool') return [];
      if (item.name === 'apply_patch') {
        return (item.fileChanges ?? []).map((change) => ({
          path: change.path,
          edits: null,
          writeContent: null,
          fileChange: change,
        }));
      }
      if (item.state !== 'ok' || (item.name !== 'edit' && item.name !== 'write')) return [];
      if (!item.summary) return [];
      if (item.name === 'edit' && !(item.edits && item.edits.length > 0)) return [];
      if (item.name === 'write' && item.writeContent == null) return [];
      return [{ path: item.summary, edits: item.edits, writeContent: item.writeContent }];
    });
    if (sameTools(toolsRef.current, next)) return toolsRef.current;
    toolsRef.current = next;
    return next;
  }, [conversationId, editWriteKey, root, running]);

  const [ready, setReady] = useState(false);
  const [currentByPath, setCurrentByPath] = useState<Record<string, string | null>>({});
  // 菜单里的还原直接改磁盘，改完靠这个计数把 currentByPath 重读一遍
  const [refreshTick, setRefreshTick] = useState(0);
  const [discardRequest, setDiscardRequest] = useState<{
    path: string;
    rel: string;
    action: ChangeFileDiscard;
    /** diff 展示的当前内容；确认时磁盘与它不一致就拒绝 */
    shown: string;
  } | null>(null);

  useEffect(() => {
    let alive = true;
    ensureHighlighter().then(() => {
      if (alive) setReady(true);
    });
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    if (mode === 'all') loadSnapshots(conversationId);
  }, [conversationId, loadSnapshots, mode]);

  useEffect(() => {
    void workspaceRevision;
    void refreshTick;
    if (mode !== 'all' || workspaceMigrating) return;
    const paths = [...new Set(tools.map((tool) => tool.path))];
    let alive = true;
    void Promise.all(
      paths.map(async (path) => {
        // 工作区内走相对路径；工作区外的绝对路径交给 Main 按会话写入记录判断
        const rel = toChangeRelativePath(path, root);
        const text = rel
          ? await window.electronAPI.files.read({ conversationId, projectId, rel })
          : isAbsoluteLocalPath(path)
            ? await window.electronAPI.files.read({ conversationId, projectId, path })
            : null;
        return [path, text] as const;
      })
    ).then((entries) => {
      if (!alive) return;
      const next = Object.fromEntries(entries);
      setCurrentByPath((prev) => (sameRecord(prev, next) ? prev : next));
    });
    return () => {
      alive = false;
    };
  }, [
    conversationId,
    mode,
    projectId,
    refreshTick,
    root,
    tools,
    workspaceMigrating,
    workspaceRevision,
  ]);

  const allResult = useMemo(
    () =>
      snapshots
        ? aggregateSessionChanges({ tools, snapshots, currentByPath, workspaceRoot: root })
        : NO_FILES,
    [tools, snapshots, currentByPath, root]
  );

  useEffect(() => {
    if (mode !== 'all' || !snapshots) return;
    const next = allResult.snapshots;
    const keys = Object.keys(next);
    if (
      keys.length === Object.keys(snapshots).length &&
      keys.every((key) => snapshots[key] === next[key])
    ) {
      return;
    }
    saveSnapshots(conversationId, next);
  }, [allResult.snapshots, conversationId, mode, saveSnapshots, snapshots]);

  const files = allResult.files;
  const incompletePaths = allResult.incompletePaths ?? [];
  const patchFiles = allResult.patchFiles ?? [];
  // 折叠态按 item id 记，存在 store 里：切 Code/Bot 会卸载整棵 Code 子树，局部 state 留不住。
  // 折叠的文件 CodeView 只渲 header，不解析不高亮
  const collapsedKeys = useSidePanelStore((s) => s.collapsedChangesByConversation[conversationId]);
  const collapsedIds = useMemo(() => new Set(collapsedKeys ?? []), [collapsedKeys]);
  const toggleChangesCollapsed = useSidePanelStore((s) => s.toggleChangesCollapsed);
  const setChangesCollapsed = useSidePanelStore((s) => s.setChangesCollapsed);
  const toggleCollapsed = useCallback(
    (id: string) => toggleChangesCollapsed(conversationId, id),
    [conversationId, toggleChangesCollapsed]
  );
  const memoRef = useRef<ChangeItemMemo>(new Map());
  const items = useMemo<CodeViewItem[]>(
    () => buildChangeItems(files, collapsedIds, memoRef.current, { patchFiles }),
    [files, collapsedIds, patchFiles]
  );
  const allCollapsed = items.length > 0 && items.every((item) => item.collapsed);
  const toggleAll = () =>
    setChangesCollapsed(conversationId, allCollapsed ? [] : items.map((item) => item.id));

  const local = project?.kind !== 'ssh';
  const incompletePathSet = useMemo(() => new Set(incompletePaths), [incompletePaths]);
  const createdPathSet = useMemo(() => new Set(allResult.createdPaths ?? []), [allResult]);
  // 工作区外（或拿不到 root）时没有相对路径：复制原样路径，不提供面板内打开
  const relOf = useCallback(
    (path: string) => {
      const rel = toChangeRelativePath(path, root);
      return rel ? rel : null;
    },
    [root]
  );
  const fail = useCallback(
    (title: string, description: string) => addToast({ type: 'error', title, description }),
    []
  );
  const copyValue = useCallback(
    async (value: string) => {
      const copied = await copyText(value);
      addToast(
        copied
          ? { type: 'success', title: t('Copied') }
          : { type: 'error', title: t('Copy failed') }
      );
    },
    [t]
  );
  // 还原只在基线可信、且此刻没人写这个文件时出现：会话运行中/工作区迁移中一律不给；
  // SSH 项目读不到远端当前内容，diff 不代表磁盘，也不给
  const discardFor = useCallback(
    (file: SessionChangeFile | undefined): ChangeFileDiscard | null => {
      if (!file || !local || running || workspaceMigrating || !relOf(file.path)) return null;
      return changeFileDiscard({
        created: createdPathSet.has(file.path),
        oldText: file.oldText,
        incomplete: incompletePathSet.has(file.path),
      });
    },
    [createdPathSet, incompletePathSet, local, relOf, running, workspaceMigrating]
  );
  const applyDiscard = useCallback(
    async (request: { path: string; rel: string; action: ChangeFileDiscard; shown: string }) => {
      // 确认框开着时会话可能又跑起来了
      if (running || workspaceMigrating) {
        fail(t('Could not discard the change.'), t('The conversation is still running.'));
        return;
      }
      const target = { conversationId, projectId, rel: request.rel };
      const cut = request.rel.lastIndexOf('/');
      const result = await discardChangeFile(request.action, request.shown, {
        read: () => window.electronAPI.files.read(target),
        write: (content) => window.electronAPI.workspaceFiles.write({ ...target, content }),
        remove: () => window.electronAPI.workspaceFiles.remove(target),
        create: () =>
          window.electronAPI.workspaceFiles.createFile({
            conversationId,
            projectId,
            rel: cut === -1 ? '' : request.rel.slice(0, cut),
            name: request.rel.slice(cut + 1),
          }),
      });
      if (!result.ok) {
        if (result.error === 'changed') setRefreshTick((value) => value + 1);
        fail(
          t('Could not discard the change.'),
          result.error === 'changed'
            ? t('The file changed after this diff was shown. Nothing was changed.')
            : result.error
        );
        return;
      }
      setRefreshTick((value) => value + 1);
      addToast({
        type: 'success',
        title: t(request.action.kind === 'delete' ? 'File deleted' : 'Change discarded'),
      });
    },
    [conversationId, fail, projectId, running, t, workspaceMigrating]
  );
  const runAction = useCallback(
    async (action: ChangeFileActionId, item: CodeViewItem, file: SessionChangeFile | undefined) => {
      if (action === 'toggle') {
        toggleCollapsed(item.id);
        return;
      }
      const path = file?.path ?? (item.type === 'diff' ? item.fileDiff.name : '');
      const rel = relOf(path);
      const request = { conversationId, projectId };
      if (action === 'copyPath') {
        if (!rel) {
          await copyValue(path);
          return;
        }
        // 绝对路径由 Main 按会话权威记录推导，渲染层不自己拼
        const result = await window.electronAPI.workspaceFiles.copyPath({
          ...request,
          rel,
          mode: 'absolute',
        });
        if (!result.ok) fail(t('Copy failed'), result.error);
        else addToast({ type: 'success', title: t('Copied') });
        return;
      }
      if (action === 'copyRelativePath') {
        await copyValue(rel ?? path);
        return;
      }
      if (action === 'copyName') {
        await copyValue(changeFileName(path));
        return;
      }
      if (action === 'copyDiff') {
        if (item.type === 'diff') await copyValue(changeDiffText(item.fileDiff));
        return;
      }
      if (action === 'reveal') {
        const result = rel
          ? await window.electronAPI.workspaceFiles.reveal({ ...request, rel })
          : await window.electronAPI.workspaceFiles.revealExternal({ ...request, path });
        if (!result.ok && result.error !== 'cancelled')
          fail(t('Could not reveal the file.'), result.error);
        return;
      }
      if (action === 'open') {
        if (!rel) return;
        const result = await window.electronAPI.workspaceFiles.open({ ...request, rel });
        if (!result.ok) {
          fail(t('Could not open the file.'), result.error);
          return;
        }
        // handled = Main 已把文件交给系统默认应用；internal 才需要面板里的查看器
        if (result.target === 'handled') return;
        openSidePanelFile(
          conversationId,
          result.rel,
          undefined,
          result.viewer === 'markdown' ? 'markdown' : undefined
        );
        return;
      }
      const discard = discardFor(file);
      if (discard && file && rel) {
        setDiscardRequest({ path, rel, action: discard, shown: file.newText });
      }
    },
    [conversationId, copyValue, discardFor, fail, projectId, relOf, t, toggleCollapsed]
  );

  const filesByItemId = useMemo(
    () => new Map(files.map((file) => [`diff:${file.path}`, file])),
    [files]
  );
  // 默认 header 是库在 shadow DOM 里生成的固定结构，点不到；整块自己画才能整行可点
  const renderCustomHeader = useCallback(
    (item: CodeViewItem) => {
      const file = filesByItemId.get(item.id);
      const path = file?.path ?? (item.type === 'diff' ? item.fileDiff.name : '');
      const rel = path ? relOf(path) : null;
      return (
        <ChangeFileHeader
          item={item}
          menu={{
            collapsed: Boolean(item.collapsed),
            rel,
            revealLabel: local && (rel || isAbsoluteLocalPath(path)) ? revealLabel() : null,
            canOpen: local && rel !== null,
            discard: discardFor(file),
          }}
          onToggle={() => toggleCollapsed(item.id)}
          onAction={(action) => void runAction(action, item, file)}
        />
      );
    },
    [discardFor, filesByItemId, local, relOf, runAction, toggleCollapsed]
  );

  const loading = !ready || !snapshots;

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      <div className="flex h-[36px] shrink-0 items-center gap-1 border-b px-2">
        <div ref={tabsRef} role="tablist" className="t-tabs">
          <span ref={pillRef} aria-hidden="true" className="t-tabs-pill" />
          <ModeTab active={mode === 'all'} onClick={() => setMode(conversationId, 'all')}>
            {t('Session')}
          </ModeTab>
          <ModeTab active={mode === 'git'} onClick={() => setMode(conversationId, 'git')}>
            {t('Git')}
          </ModeTab>
        </div>
        {mode === 'all' && items.length > 0 && (
          <button
            type="button"
            onClick={toggleAll}
            title={allCollapsed ? t('Expand all') : t('Collapse all')}
            className="ml-auto inline-flex h-6 w-6 items-center justify-center rounded-md text-muted-foreground hover:bg-muted/50 hover:text-foreground"
          >
            {allCollapsed ? (
              <ChevronsUpDown className="h-3.5 w-3.5" />
            ) : (
              <ChevronsDownUp className="h-3.5 w-3.5" />
            )}
          </button>
        )}
      </div>
      <div className="min-h-0 flex-1">
        {mode === 'git' ? (
          <GitChangesView
            key={`${conversationId}:${root}:${workspaceRevision}`}
            conversationId={conversationId}
            projectId={projectId}
            scope={root ?? ''}
            disabled={workspaceMigrating}
            unavailable={project?.kind === 'ssh'}
            editWriteKey={editWriteKey}
          />
        ) : loading ||
          (files.length === 0 && incompletePaths.length === 0 && patchFiles.length === 0) ? (
          <div className="flex h-full items-center justify-center px-4 text-center text-sm text-muted-foreground">
            {loading ? t('Loading...') : t('No file changes in this conversation yet.')}
          </div>
        ) : (
          <div className="flex h-full min-h-0 flex-col">
            {incompletePaths.map((path) => (
              <div
                key={path}
                className="m-2 flex shrink-0 items-start gap-2 rounded-md border border-dashed px-3 py-2 text-xs text-muted-foreground"
              >
                <CircleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                <div className="min-w-0">
                  <div className="truncate font-mono text-foreground" title={path}>
                    {path}
                  </div>
                  <div>{t('Diff unavailable because the original snapshot was truncated.')}</div>
                </div>
              </div>
            ))}
            {(files.length > 0 || patchFiles.length > 0) && (
              <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
                <CodeView
                  className="min-h-0 w-full"
                  items={items}
                  style={CODE_VIEW_STYLE}
                  options={codeViewOptions}
                  renderCustomHeader={renderCustomHeader}
                />
              </div>
            )}
          </div>
        )}
      </div>
      <ConfirmDialog
        open={discardRequest !== null}
        onOpenChange={(open) => {
          if (!open) setDiscardRequest(null);
        }}
        title={t(discardRequest?.action.kind === 'delete' ? 'Delete file' : 'Discard changes')}
        description={
          discardRequest?.action.kind === 'delete'
            ? t(
                'Delete {{path}}? This conversation created the file. Any later edits to it, including your own, are lost.',
                { path: discardRequest.path }
              )
            : t(
                'Restore {{path}} to its content before this conversation changed it? Every change shown in this diff is lost, including edits made outside this conversation.',
                { path: discardRequest?.path ?? '' }
              )
        }
        confirmLabel={t(discardRequest?.action.kind === 'delete' ? 'Delete' : 'Discard')}
        onConfirm={() => {
          if (discardRequest) void applyDiscard(discardRequest);
        }}
      />
    </div>
  );
}

/** 整行可点的文件头：chevron + 路径 + ±行数；右键菜单不动左键折叠 */
function ChangeFileHeader({
  item,
  menu,
  onToggle,
  onAction,
}: {
  item: CodeViewItem;
  menu: {
    collapsed: boolean;
    rel: string | null;
    revealLabel: string | null;
    canOpen: boolean;
    discard: ChangeFileDiscard | null;
  };
  onToggle: () => void;
  onAction: (action: ChangeFileActionId) => void;
}) {
  const { t } = useI18n();
  const diff = item.type === 'diff' ? item.fileDiff : null;
  let additions = 0;
  let deletions = 0;
  for (const hunk of diff?.hunks ?? []) {
    additions += hunk.additionLines;
    deletions += hunk.deletionLines;
  }
  const name = diff?.name ?? (item.type === 'file' ? item.file.name : '');
  return (
    <ChangeFileMenu entries={changeFileMenuItems({ ...menu, t })} onAction={onAction}>
      <button
        type="button"
        onClick={onToggle}
        style={{ height: FILE_HEADER_HEIGHT }}
        className="flex w-full min-w-0 items-center gap-1.5 px-2 text-left font-mono text-xs hover:bg-muted/50"
      >
        {item.collapsed ? (
          <ChevronRight className="h-3 w-3 shrink-0 text-muted-foreground" />
        ) : (
          <ChevronDown className="h-3 w-3 shrink-0 text-muted-foreground" />
        )}
        <span className="min-w-0 flex-1 truncate" title={name}>
          {name}
        </span>
        {deletions > 0 && <span className="shrink-0 text-red-500">-{deletions}</span>}
        {additions > 0 && <span className="shrink-0 text-green-600">+{additions}</span>}
      </button>
    </ChangeFileMenu>
  );
}

function ModeTab({
  active,
  onClick,
  children,
}: {
  active: boolean;
  onClick: () => void;
  children: string;
}) {
  return (
    <button
      type="button"
      role="tab"
      onClick={onClick}
      aria-selected={active}
      className={cn(
        't-tab rounded-md px-2 py-1 text-xs transition-colors',
        active ? 'font-medium' : 'text-muted-foreground hover:bg-muted/50'
      )}
    >
      {children}
    </button>
  );
}
