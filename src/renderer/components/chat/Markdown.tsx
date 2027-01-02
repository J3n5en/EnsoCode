import { ARTIFACT_EMBED_TAG_RE, extractEmbedTargetPath } from '@shared/artifacts';
import { previewImageMime } from '@shared/markdownPreviewImage';
import { isBuiltinToolEnabledForProject } from '@shared/types/builtinTools';
import type { Element, ElementContent } from 'hast';
import { ArrowDown, ArrowUp, Check, Copy, FolderOpen, Search, WrapText } from 'lucide-react';
import type { Root } from 'mdast';
import {
  Children,
  type CSSProperties,
  cloneElement,
  createContext,
  isValidElement,
  type MouseEvent,
  type ReactElement,
  type ReactNode,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import ReactMarkdown, { type Components, defaultUrlTransform } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { visit } from 'unist-util-visit';
import { InlineArtifactEmbed, MarkdownCarousel } from '@/components/artifacts/ArtifactChatCards';
import { revealLabel } from '@/components/sidepanel/fileTreeMenu';
import { WorkspaceImagePreview } from '@/components/sidepanel/WorkspaceImagePreview';
import {
  ContextMenu,
  ContextMenuItem,
  ContextMenuPopup,
  ContextMenuTrigger,
} from '@/components/ui/context-menu';
import { addToast } from '@/components/ui/toast';
import { useI18n } from '@/i18n';
import { copyText } from '@/lib/copyText';
import { IS_MAC } from '@/lib/keybindings';
import { isRemoteClient } from '@/lib/remoteClient';
import { openFileInProject, openSidePanelBrowserUrl, openSidePanelFile } from '@/lib/sidePanelDock';
import { cn } from '@/lib/utils';
import { useSettingsStore } from '@/stores/settings';
import { type PluginSlotEntry, parsePluginFence, pluginMessageLeaf } from '../../plugins/registry';
import { PluginBlock, PluginMessageLeaf } from '../../plugins/slots';
import { usePluginSlotsVersion } from '../../plugins/usePluginSlots';
import { CodeBlock } from './CodeBlock';
import { CopyButton } from './CopyButton';
import { revealErrorDescription, useFileLinkFeedback } from './fileLinkFeedback';
import { confirmFileLink, useFileLink } from './fileLinkResolver';
import { HtmlVizRenderer } from './HtmlVizRenderer';
import { highlightNode } from './highlightQuery';
import { isHtmlVizLanguage } from './htmlViz';
import { JsonTree } from './JsonTree';
import { MermaidRenderer } from './MermaidRenderer';
import {
  classifyMarkdownLink,
  localFileQuery,
  parseWebUrl,
  splitFileLineRef,
  toExternalAbsolutePath,
  toWorkspaceRelativePath,
} from './markdownLinks';
import { normalizeMathDelimiters, rehypeMathPlugins, remarkMathPlugins } from './markdownMath';
import {
  getTableWrap,
  inferNumericColumns,
  nextSort,
  setTableWrap,
  sortedOrder,
  subscribeTableWrap,
  type TableSort,
} from './markdownTable';
import { classifyFence, parseJsonLoose } from './richFence';
import { TerminalBlock } from './TerminalBlock';

/**
 * 解析代码围栏的 info 串。除了纯语言名（```ts），agent 常输出
 * "8:8:README.md" 这类「行号:行号:文件名」格式——取文件扩展名当语言。
 */
function parseFenceLang(info?: string): string | undefined {
  if (!info) return undefined;
  const last = info.split(':').at(-1) ?? info;
  const ext = /\.(\w+)$/.exec(last)?.[1];
  if (ext) return ext;
  return /^[\w-]+$/.test(info) ? info : undefined;
}

const ALERT_STYLES: Record<string, { label: string; border: string; text: string }> = {
  note: { label: 'Note', border: 'border-blue-500', text: 'text-blue-600 dark:text-blue-400' },
  tip: { label: 'Tip', border: 'border-green-500', text: 'text-green-600 dark:text-green-400' },
  important: {
    label: 'Important',
    border: 'border-purple-500',
    text: 'text-purple-600 dark:text-purple-400',
  },
  warning: {
    label: 'Warning',
    border: 'border-amber-500',
    text: 'text-amber-600 dark:text-amber-400',
  },
  caution: { label: 'Caution', border: 'border-red-500', text: 'text-red-600 dark:text-red-400' },
};

/** GitHub alerts（> [!NOTE] 等）：摘掉标记文本，把类型标到 blockquote 的 data-alert */
function remarkGithubAlerts() {
  return (tree: Root) => {
    visit(tree, 'blockquote', (node) => {
      const first = node.children[0];
      if (first?.type !== 'paragraph') return;
      const text = first.children[0];
      if (text?.type !== 'text') return;
      const match = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*/i.exec(text.value);
      if (!match) return;
      text.value = text.value.slice(match[0].length);
      // 标记后正文为空时去掉空 text 节点
      if (!text.value) first.children.shift();
      const kind = match[1].toLowerCase();
      node.data = {
        ...node.data,
        hProperties: {
          ...node.data?.hProperties,
          'data-alert': kind,
          dataAlert: kind,
        },
      };
    });
  };
}

/**
 * 仓库内路径候选（行内 code）：文件需含目录分隔或 file.ext:line 形式，点开 Files 面板；
 * 目录只认末尾带 `/` 的相对路径（避免 and/or、TCP/IP 误判；纯 `./`、`../` 不算），点开系统文件管理器。
 * 候选先经 Main 判定存在才渲染成 chip；打不开（不存在、越界、SSH、远程客户端的目录、无链接上下文）
 * 显示成普通代码，点击复制原文。
 */
const FILE_PATH_RE =
  /^(?:[\w.@-]+\/)+[\w.@-]+\.\w{1,8}(?::\d+(?::\d+)?(?:-\d+)?)?$|^[\w.-]+\.\w{1,8}:\d+(?::\d+)?(?:-\d+)?$/;
const DIR_PATH_RE = /^(?!(?:\.+\/)+$)(?:[\w.@-]+\/)+$/;
const CODE_CLASS =
  'rounded-[5px] border border-border/70 bg-muted/70 px-1 py-px font-mono text-(length:--chat-inline-code-size) [font-weight:var(--chat-inline-code-weight)]';

const REMARK_PLUGINS = [remarkGfm, remarkGithubAlerts, ...remarkMathPlugins];
const REHYPE_PLUGINS = rehypeMathPlugins;

/** 导出给 Files 面板 Markdown 预览复用（`filePreviewMarkdown.tsx`），聊天渲染路径不受影响 */
export const MarkdownCtx = createContext<{
  text: string;
  streaming: boolean;
  searchQuery: string;
  activeNth: number;
  /** 仅助手回复正文、且已有 message.leaf 插件时存在 */
  leafSlot?: {
    messageIndex: number;
    sessionId: string | null;
    entry: PluginSlotEntry;
  } | null;
}>({ text: '', streaming: false, searchQuery: '', activeNth: -1 });

export interface MarkdownLinkContextValue {
  conversationId: string;
  projectId: string;
  /**
   * 当前会话实际 worktree；缺失时仍由 Main 校验相对路径。
   */
  cwd?: string;
}

/**
 * 本地聊天链接的权限上下文；Files 预览不提供它，保持原有外链行为。
 */
export const MarkdownLinkContext = createContext<MarkdownLinkContextValue | null>(null);

/** 本条消息是否可以发起文件链接判定：接近视口且不在流式输出中 */
const FileLinkGateContext = createContext(true);

/** 打不开的路径：普通代码样式，悬停显示复制图标，点击复制原文；拖选文字时不复制 */
function CopyableCode({ text }: { text: string }) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  const copy = () => {
    const selection = window.getSelection?.();
    if (selection && !selection.isCollapsed && selection.toString()) return;
    // copyText 内同步调用 clipboard.writeText，保住 iOS 的用户手势
    void copyText(text).then((ok) => {
      if (!ok) return;
      setCopied(true);
      setTimeout(() => setCopied(false), 1200);
      addToast({ type: 'success', title: t('Copied') });
    });
  };
  return (
    <span
      role="button"
      tabIndex={0}
      title={t('Copy')}
      data-copy-code=""
      className="group/copy relative cursor-pointer"
      onClick={copy}
      onKeyDown={(event) => {
        if (event.key === 'Enter') {
          event.preventDefault();
          copy();
        }
      }}
    >
      <code className={CODE_CLASS}>{text}</code>
      <span
        aria-hidden
        className={cn(
          'pointer-events-none absolute -top-2.5 -right-2 inline-flex rounded-[4px] border border-border bg-background p-0.5 text-muted-foreground shadow-sm transition-opacity',
          copied ? 'opacity-100' : 'opacity-0 group-hover/copy:opacity-100'
        )}
      >
        {copied ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
      </span>
    </span>
  );
}

function nearestScroller(node: HTMLElement): HTMLElement | null {
  for (let element = node.parentElement; element; element = element.parentElement) {
    const { overflowY } = getComputedStyle(element);
    if (overflowY === 'auto' || overflowY === 'scroll') return element;
  }
  return null;
}

/** 进入滚动容器视口前后各一屏范围后置 true 并保持；不支持 IntersectionObserver 时直接 true */
function useNearViewport(enabled: boolean) {
  const [node, setNode] = useState<HTMLDivElement | null>(null);
  const [near, setNear] = useState(() => typeof IntersectionObserver !== 'function');
  useEffect(() => {
    if (!enabled || !node || near) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) setNear(true);
      },
      { root: nearestScroller(node), rootMargin: '100% 0px' }
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [enabled, node, near]);
  return [setNode, near] as const;
}

/** 非流式立即可用；流式中正文停顿 300ms 才算稳定 */
function useSettled(text: string, streaming: boolean): boolean {
  const [settled, setSettled] = useState<string | null>(null);
  useEffect(() => {
    if (!streaming) return;
    const id = setTimeout(() => setSettled(text), 300);
    return () => clearTimeout(id);
  }, [text, streaming]);
  return !streaming || settled === text;
}

async function openFileLinkContext(
  context: MarkdownLinkContextValue,
  file: string,
  itemId: string,
  t: (key: string) => string,
  position?: { line?: number; column?: number }
): Promise<void> {
  try {
    const rel = toWorkspaceRelativePath(file, context.cwd);
    if (rel === null) throw new Error('invalid-path');
    const result = await window.electronAPI.workspaceFiles.openContext({
      conversationId: context.conversationId,
      projectId: context.projectId,
      rel,
      itemId,
      ...(position?.line ? { line: position.line } : {}),
      ...(position?.line && position.column ? { column: position.column } : {}),
    });
    if (!result.ok) throw new Error(result.error);
  } catch (error: unknown) {
    addToast({
      type: 'error',
      title: t('Could not open local file link'),
      description: revealErrorDescription(
        error instanceof Error ? error.message : String(error),
        t
      ),
    });
  }
}

function FileLinkContextMenu({
  context,
  file,
  extra,
  position,
  children,
}: {
  /** null = 工作区外，只显示 extra，不提供按设置打开 */
  context: MarkdownLinkContextValue | null;
  file: string;
  /** 固定菜单项，排在设置项之前 */
  extra?: ReactNode;
  position?: { line?: number; column?: number };
  children: ReactElement;
}) {
  const { t } = useI18n();
  const configured = useSettingsStore((state) => state.contextMenuOpen);
  const items = context ? configured.filter((item) => item.enabled) : [];
  if (items.length === 0 && !extra) return children;
  return (
    <ContextMenu>
      <ContextMenuTrigger render={children} onContextMenu={(event) => event.stopPropagation()} />
      <ContextMenuPopup className="min-w-48">
        {extra}
        {items.map((item) => {
          const name =
            item.target === 'application'
              ? (item.applicationPath.split(/[/\\]/).at(-1) ?? item.applicationPath).replace(
                  /\.(?:exe|app)$/i,
                  ''
                )
              : item.target === 'winc'
                ? 'Winc'
                : 'VS Code';
          return (
            <ContextMenuItem
              key={item.id}
              closeOnClick
              onClick={() =>
                context && void openFileLinkContext(context, file, item.id, t, position)
              }
            >
              {item.target === 'reveal' ? t(revealLabel()) : t('Open in {{app}}', { app: name })}
            </ContextMenuItem>
          );
        })}
      </ContextMenuPopup>
    </ContextMenu>
  );
}

/**
 * 行号只适用于带扩展名的本地文件，避免将 javascript:123 等协议误识别成路径。
 */
function classifyFileReference(href: string) {
  const classification = classifyMarkdownLink(href);
  if (classification.kind === 'external') {
    return { classification, line: undefined, column: undefined };
  }
  const reference = splitFileLineRef(classification.kind === 'local' ? classification.path : href);
  if (reference.line && /\.[\w]+$/.test(reference.path)) {
    return {
      classification: classifyMarkdownLink(reference.path),
      line: reference.line,
      column: reference.column,
    };
  }
  return { classification, line: undefined, column: undefined };
}

/** `[`path`](path)` 形式：链接只含一段 inline code 时取其文本，用于把定位按钮并入代码框 */
function soleInlineCodeText(node: unknown): string | null {
  const kids = (node as { children?: unknown[] } | undefined)?.children;
  if (kids?.length !== 1) return null;
  const code = kids[0] as { tagName?: string; children?: { type?: string; value?: unknown }[] };
  const text = code.tagName === 'code' && code.children?.length === 1 ? code.children[0] : null;
  return text?.type === 'text' && typeof text.value === 'string' ? text.value : null;
}

/** 本地文件打开/定位：Markdown 链接与气泡文件卡片共用；path 为 null 表示非本地链接 */
function useLocalFileOpen(path: string | null, line?: number) {
  const linkContext = useContext(MarkdownLinkContext);
  const feedback = useFileLinkFeedback();
  const [imagePreview, setImagePreview] = useState<{ rel: string; dataUrl: string } | null>(null);

  const fail = feedback.failError;

  /**
   * 链接属于别的已注册项目：切到那个项目里同一个工作区的会话再打开。
   * 没有匹配的会话就明说，不退回别的工作区打开同名文件。
   */
  const openProjectFile = (target: {
    projectId: string;
    worktreeConversationId?: string;
    rel: string;
  }) => {
    const opened = openFileInProject({
      projectId: target.projectId,
      ...(target.worktreeConversationId
        ? { worktreeConversationId: target.worktreeConversationId }
        : {}),
      rel: target.rel,
      ...(line ? { line } : {}),
    });
    if (!opened) feedback.failNoSession(target.projectId);
    return opened;
  };

  const external =
    linkContext && path !== null ? toExternalAbsolutePath(path, linkContext.cwd) : null;

  /** 工作区外只定位不打开；用户在 Main 确认框里取消不提示 */
  const revealExternal = async (file: string) => {
    if (!linkContext) return;
    try {
      const result = await window.electronAPI.workspaceFiles.revealExternal({
        conversationId: linkContext.conversationId,
        projectId: linkContext.projectId,
        path: file,
      });
      if (!result.ok && result.error !== 'cancelled') fail(result.error);
    } catch (error: unknown) {
      fail(error instanceof Error ? error.message : String(error));
    }
  };

  const openLocal = async (reveal: boolean) => {
    if (!linkContext || path === null) return;
    const rel = toWorkspaceRelativePath(path, linkContext.cwd);
    if (rel == null) {
      if (external) await revealExternal(external);
      else fail('invalid-path');
      return;
    }
    if (!reveal && line) {
      openSidePanelFile(linkContext.conversationId, rel, line);
      return;
    }
    const req = {
      conversationId: linkContext.conversationId,
      projectId: linkContext.projectId,
      rel,
    };
    try {
      if (reveal) {
        const result = await window.electronAPI.workspaceFiles.reveal(req);
        if (!result.ok) fail(result.error);
        return;
      }
      const result = await window.electronAPI.workspaceFiles.open(req);
      if (!result.ok) {
        fail(result.error);
        return;
      }
      if (result.target === 'handled') return;
      if (result.viewer === 'image') {
        const mime = previewImageMime(result.rel);
        if (!mime) {
          fail('unsupported-viewer');
          return;
        }
        const image = await window.electronAPI.workspaceFiles.readImage({
          ...req,
          rel: result.rel,
        });
        if (!image.ok) {
          fail(image.error);
          return;
        }
        const prefix = `data:${mime};base64,`;
        if (
          !image.dataUrl.startsWith(prefix) ||
          !/^[A-Za-z0-9+/=]+$/.test(image.dataUrl.slice(prefix.length))
        ) {
          fail('unsupported-viewer');
          return;
        }
        setImagePreview({ rel: result.rel, dataUrl: image.dataUrl });
      } else if (result.viewer === 'markdown') {
        openSidePanelFile(linkContext.conversationId, result.rel, undefined, 'markdown');
      } else {
        openSidePanelFile(linkContext.conversationId, result.rel);
      }
    } catch (error: unknown) {
      fail(error instanceof Error ? error.message : String(error));
    }
  };

  const preview = (
    <WorkspaceImagePreview image={imagePreview} onClose={() => setImagePreview(null)} />
  );
  return { linkContext, external, openLocal, openProjectFile, preview };
}

/**
 * 气泡里的 @文件 卡片：工作区内点击打开，右键固定提供「在文件夹中显示 / 复制路径」并追加设置项；
 * 工作区外不做越界授权，右键只提供复制路径（纯文本，不触达 Main）。
 */
export function LocalFileTrigger({ path, children }: { path: string; children: ReactElement }) {
  const { t } = useI18n();
  const revealConfigured = useSettingsStore((state) =>
    state.contextMenuOpen.some((item) => item.enabled && item.target === 'reveal')
  );
  const { classification, line, column } = classifyFileReference(path);
  const file = classification.kind === 'local' ? classification.path : null;
  const { linkContext, external, openLocal, preview } = useLocalFileOpen(file);
  const ssh = useSettingsStore((state) =>
    state.projects.some((item) => item.id === linkContext?.projectId && item.kind === 'ssh')
  );
  const inWorkspace =
    linkContext !== null &&
    file !== null &&
    toWorkspaceRelativePath(file, linkContext.cwd) !== null;
  const position = line ? { line, ...(column ? { column } : {}) } : undefined;
  const copyPath = () => {
    navigator.clipboard.writeText(file ?? path).then(
      () => addToast({ type: 'success', title: t('Copied') }),
      (error: unknown) =>
        addToast({
          type: 'error',
          title: t('Copy failed'),
          description: error instanceof Error ? error.message : String(error),
        })
    );
  };
  const extra = (
    <>
      {((inWorkspace && !revealConfigured) || (!inWorkspace && external)) && !ssh && (
        <ContextMenuItem closeOnClick onClick={() => void openLocal(true)}>
          {t(revealLabel())}
        </ContextMenuItem>
      )}
      <ContextMenuItem closeOnClick onClick={copyPath}>
        {t('Copy Path')}
      </ContextMenuItem>
    </>
  );
  if (!inWorkspace) {
    return (
      <FileLinkContextMenu context={null} file={file ?? path} extra={extra}>
        <span>{children}</span>
      </FileLinkContextMenu>
    );
  }
  return (
    <>
      <FileLinkContextMenu
        context={linkContext}
        file={file ?? path}
        extra={extra}
        position={position}
      >
        <span
          role="link"
          tabIndex={0}
          className="cursor-pointer"
          onClick={() => void openLocal(false)}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault();
              void openLocal(false);
            }
          }}
        >
          {children}
        </span>
      </FileLinkContextMenu>
      {preview}
    </>
  );
}

function MarkdownAnchor({
  children,
  href,
  node,
}: {
  children?: ReactNode;
  href?: string;
  node?: unknown;
}) {
  const { t } = useI18n();
  const feedback = useFileLinkFeedback();
  const { classification, line, column } = classifyFileReference(href ?? '');
  const { linkContext, external, openLocal, openProjectFile, preview } = useLocalFileOpen(
    classification.kind === 'local' ? classification.path : null,
    line
  );
  const localPath = classification.kind === 'local' ? classification.path : null;
  const local = localPath !== null && linkContext !== null;
  const codeText = local ? soleInlineCodeText(node) : null;
  const gate = useContext(FileLinkGateContext);
  /*
   * 本地链接先问 Main 这个文件到底在哪：工作区内走相对路径，
   * 工作区外的绝对路径由 Main 按已注册项目根 / worktree 归属。
   */
  const query = local && localPath !== null ? localFileQuery(localPath, linkContext?.cwd) : null;
  const link = useFileLink(query ? linkContext : null, query, gate);
  const builtinBrowser = useSettingsStore(
    (state) =>
      state.openLinksInBuiltinBrowser &&
      isBuiltinToolEnabledForProject(
        state.disabledBuiltinTools,
        state.projects,
        linkContext?.projectId,
        'browser'
      )
  );
  const webUrl =
    builtinBrowser && linkContext && classification.kind === 'external' ? parseWebUrl(href) : null;

  const onClick = (event: MouseEvent<HTMLAnchorElement>) => {
    if (classification.kind === 'external') {
      // Cmd/Ctrl+点击或打不开内置浏览器时走默认 target=_blank → 系统浏览器
      if (!webUrl || !linkContext || (IS_MAC ? event.metaKey : event.ctrlKey)) return;
      const opening = openSidePanelBrowserUrl(linkContext.conversationId, webUrl.href);
      if (!opening) return;
      event.preventDefault();
      void opening.then((result) => {
        if (!result.ok) {
          addToast({ type: 'error', title: t('Navigation failed'), description: result.error });
        }
      });
      return;
    }
    event.preventDefault();
    if (local) void confirmThenOpen();
  };

  const confirmThenOpen = async () => {
    if (query && linkContext) {
      const state = await confirmFileLink(linkContext, query);
      if (state.status === 'ambiguous') {
        feedback.failAmbiguous(state.projectIds);
        return;
      }
      if (state.status === 'ok' && state.projectId) {
        openProjectFile({
          projectId: state.projectId,
          ...(state.worktreeConversationId
            ? { worktreeConversationId: state.worktreeConversationId }
            : {}),
          rel: state.rel,
        });
        return;
      }
      if (state.status === 'missing' && !external) {
        feedback.failNotFound(localPath ?? '');
        return;
      }
    }
    await openLocal(false);
  };

  const anchorElement = (
    <a
      href={classification.kind === 'external' ? href || undefined : undefined}
      className={cn(
        'text-brand underline decoration-brand/40 underline-offset-2 transition-colors hover:decoration-brand',
        local && 'cursor-pointer break-all'
      )}
      role={local ? 'link' : undefined}
      tabIndex={local ? 0 : undefined}
      title={
        webUrl
          ? t('{{key}}+Click to open in external browser', { key: IS_MAC ? 'Cmd' : 'Ctrl' })
          : undefined
      }
      {...(classification.kind === 'external' ? { target: '_blank', rel: 'noreferrer' } : {})}
      onClick={onClick}
      onKeyDown={(event) => {
        if (local && event.key === 'Enter') {
          event.preventDefault();
          void confirmThenOpen();
        }
      }}
    >
      {codeText ?? children}
    </a>
  );
  if (!local || classification.kind !== 'local' || !linkContext) return anchorElement;
  // 命中别的项目时不再套当前工作区的菜单：里面的应用/定位都按当前工作区解析，会开错文件
  const cross = link?.status === 'ok' && link.projectId !== undefined;
  const actionable = cross || link?.status === 'ok' || link?.status === 'ambiguous';
  if (!external && !actionable) {
    // 判定中：中性样式；打不开（含越界）：普通文本，inline code 链接可点击复制
    if (codeText === null) return <span>{children}</span>;
    return query && !link ? (
      <code className={CODE_CLASS}>{codeText}</code>
    ) : (
      <CopyableCode text={codeText} />
    );
  }
  // 工作区外：菜单不提供按设置打开的应用，只保留定位
  const anchor = cross ? (
    anchorElement
  ) : external ? (
    <FileLinkContextMenu
      context={null}
      file={classification.path}
      extra={
        <ContextMenuItem closeOnClick onClick={() => void openLocal(true)}>
          {t(revealLabel())}
        </ContextMenuItem>
      }
    >
      {anchorElement}
    </FileLinkContextMenu>
  ) : (
    <FileLinkContextMenu
      context={linkContext}
      file={classification.path}
      position={line ? { line, ...(column ? { column } : {}) } : undefined}
    >
      {anchorElement}
    </FileLinkContextMenu>
  );

  if (codeText !== null) {
    return (
      <span className="inline-flex max-w-full items-center gap-0.5 rounded-[5px] border border-border/70 bg-muted/70 py-px pr-0.5 pl-1 align-baseline font-mono text-(length:--chat-inline-code-size) [font-weight:var(--chat-inline-code-weight)]">
        {anchor}
        {!cross && (
          <button
            type="button"
            className="inline-flex shrink-0 rounded-[3px] p-0.5 text-muted-foreground hover:bg-background hover:text-foreground"
            aria-label={t(revealLabel())}
            title={t(revealLabel())}
            onClick={() => void openLocal(true)}
          >
            <FolderOpen className="h-3 w-3" />
          </button>
        )}
        {preview}
      </span>
    );
  }

  return (
    <span className="inline">
      {anchor}
      {!cross && (
        <button
          type="button"
          className="ml-1 inline-flex rounded p-0.5 align-middle text-muted-foreground hover:bg-muted hover:text-foreground"
          aria-label={t(revealLabel())}
          title={t(revealLabel())}
          onClick={() => void openLocal(true)}
        >
          <FolderOpen className="h-3.5 w-3.5" />
        </button>
      )}
      {preview}
    </span>
  );
}

/**
 * 在保留 react-markdown 默认安全协议过滤的基础上，仅放行待点击的本地链接。
 */
export function markdownUrlTransform(value: string, key?: string, allowLocal = true): string {
  const transformed = defaultUrlTransform(value);
  if (transformed || key !== 'href') return transformed;
  return allowLocal && classifyFileReference(value).classification.kind === 'local' ? value : '';
}

const P_CLASS =
  'my-2 leading-[1.625] first:mt-0 last:mb-0 [li>&:has(+ul)]:mb-1 [li>&:has(+ol)]:mb-1';

function InlineCode({ children }: { children?: ReactNode }) {
  const feedback = useFileLinkFeedback();
  const linkContext = useContext(MarkdownLinkContext);
  const gate = useContext(FileLinkGateContext);
  const value = typeof children === 'string' ? children : '';
  const candidate = DIR_PATH_RE.test(value) || FILE_PATH_RE.test(value);
  const { path, line, column } = splitFileLineRef(value);
  // 远程客户端调不了宿主文件管理器：目录不判定，直接按打不开处理
  const query =
    candidate && linkContext && !(DIR_PATH_RE.test(value) && isRemoteClient())
      ? localFileQuery(path, linkContext.cwd)
      : null;
  const link = useFileLink(query ? linkContext : null, query, gate);
  const { openProjectFile } = useLocalFileOpen(null, line);
  if (!candidate) return <code className={CODE_CLASS}>{children}</code>;
  if (!query || !linkContext || link?.status === 'missing') return <CopyableCode text={value} />;
  if (!link) return <code className={CODE_CLASS}>{children}</code>;
  if (link.status === 'ok' && link.kind === 'dir' && isRemoteClient())
    return <CopyableCode text={value} />;

  const fail = feedback.failError;
  const onClick = async () => {
    const state = await confirmFileLink(linkContext, query);
    if (state.status === 'ambiguous') {
      feedback.failAmbiguous(state.projectIds);
      return;
    }
    if (state.status !== 'ok') {
      feedback.failNotFound(path);
      return;
    }
    if (state.projectId) {
      openProjectFile({
        projectId: state.projectId,
        ...(state.worktreeConversationId
          ? { worktreeConversationId: state.worktreeConversationId }
          : {}),
        rel: state.rel,
      });
      return;
    }
    if (state.kind === 'file') {
      openSidePanelFile(linkContext.conversationId, state.rel, line);
      return;
    }
    try {
      const result = await window.electronAPI.workspaceFiles.reveal({
        conversationId: linkContext.conversationId,
        projectId: linkContext.projectId,
        rel: state.rel,
      });
      if (!result.ok) fail(result.error);
    } catch (error: unknown) {
      fail(error instanceof Error ? error.message : String(error));
    }
  };
  // 命中别的项目时菜单里的按设置打开/定位都按当前工作区解析，会开错文件，只留点击
  const cross = link.status === 'ok' && link.projectId !== undefined;
  const button = (
    <button
      type="button"
      onClick={() => void onClick()}
      title={value}
      className="inline-flex max-w-full items-center rounded-[5px] border border-border/70 bg-muted/70 px-1 py-px align-baseline font-mono text-(length:--chat-inline-code-size) [font-weight:var(--chat-inline-code-weight)] text-brand transition-colors hover:bg-muted"
    >
      <span className="truncate">{value}</span>
    </button>
  );
  if (cross) return button;
  if (link.status !== 'ok') return button;
  return (
    <FileLinkContextMenu
      context={linkContext}
      file={link.rel}
      position={line ? { line, ...(column ? { column } : {}) } : undefined}
    >
      {button}
    </FileLinkContextMenu>
  );
}
const H1_CLASS =
  'mt-(--prose-h1-gap) mb-(--prose-heading-gap-below) first:mt-0 text-(length:--chat-h1-size) leading-tight [font-weight:var(--chat-h1-weight)]';
const H2_CLASS =
  'mt-(--prose-h2-gap) mb-(--prose-heading-gap-below) first:mt-0 text-(length:--chat-h2-size) leading-tight [font-weight:var(--chat-h2-weight)]';
const H3_CLASS =
  'mt-(--prose-h3-gap) mb-(--prose-heading-gap-below) first:mt-0 text-(length:--chat-h3-size) leading-tight [font-weight:var(--chat-h3-weight)]';
const H4_CLASS =
  'mt-(--prose-h4-gap) mb-(--prose-heading-gap-below) first:mt-0 text-(length:--chat-h4-size) [font-weight:var(--chat-h4-weight)]';
const TH_CLASS = 'border-b border-border px-2 py-1 text-left font-medium';
const TD_CLASS = 'border-b border-border/50 px-2 py-1';

/** JSON 写完才画成树（半截先当代码）；终端输出边写边画 */
function RichFence({
  source,
  language,
  streaming,
}: {
  source: string;
  language?: string;
  streaming: boolean;
}) {
  const rich = useMemo(() => {
    const kind = classifyFence(language, source);
    if (kind === 'json') {
      const parsed = parseJsonLoose(source);
      return !streaming && parsed.ok ? { kind, value: parsed.value } : null;
    }
    return kind ? { kind } : null;
  }, [language, source, streaming]);
  if (rich?.kind === 'json') return <JsonTree source={source} value={rich.value} />;
  if (rich?.kind === 'terminal') return <TerminalBlock source={source} />;
  return <CodeBlock code={source} language={language} streaming={streaming} />;
}

/** 表格行数达到此值才提供搜索 */
const SEARCH_ROWS = 6;

function hastText(node: ElementContent): string {
  if (node.type === 'text') return node.value;
  return 'children' in node ? node.children.map(hastText).join('') : '';
}

const elementsOf = (node: Element | undefined, tag: string): Element[] =>
  (node?.children ?? []).filter(
    (child): child is Element => child.type === 'element' && child.tagName === tag
  );

const reactElementsOf = (children: ReactNode, tag?: string) =>
  Children.toArray(children).filter(
    (child): child is ReactElement<{ children?: ReactNode }> =>
      isValidElement(child) && (tag === undefined || child.type === tag)
  );

function TableHeader({
  children,
  sort,
  onSort,
}: {
  children?: ReactNode;
  sort?: 'asc' | 'desc' | 'none';
  onSort?: () => void;
}) {
  if (!onSort) return <th className={TH_CLASS}>{children}</th>;
  const Arrow = sort === 'desc' ? ArrowDown : ArrowUp;
  return (
    <th
      className={TH_CLASS}
      aria-sort={sort === 'asc' ? 'ascending' : sort === 'desc' ? 'descending' : undefined}
    >
      <button
        type="button"
        onClick={onSort}
        className="group/sort inline-flex items-center gap-1 hover:text-foreground"
      >
        {children}
        <Arrow
          className={cn(
            'h-3 w-3 shrink-0',
            sort === 'none' ? 'opacity-0 group-hover/sort:opacity-40' : 'opacity-70'
          )}
        />
      </button>
    </th>
  );
}

const SHELL_CLASS = 'group/table relative my-2 min-w-0 max-w-full';

/**
 * 悬停时表格左右各外扩的上限（px）：与消息列的 px-4 对齐；实际外扩量按消息容器
 * 左右真实可用的 gutter 收敛（见 measureGrow），窄窗口下会缩到 0。
 */
const TABLE_HOVER_GROW_PX = 16;

/*
 * 对话页里被横向裁掉的表格：滚动条在悬停时显示，让「还能横向滚」可被发现；
 * 同时吃掉消息列左右内边距，把这一列能给的宽度用满。样式见 globals.css 的
 * .enso-table-scroll（滑块只在悬停时上色，轨道一直占位，所以悬停不会让页面跳）。
 */
const TABLE_SCROLL_CLASS = 'enso-table-scroll';

/** 表格：点表头排序（升 → 降 → 原序，数值列按数值），行多时可搜索；流式中保持原样 */
function MarkdownTable({ children, node }: { children?: ReactNode; node?: Element }) {
  const { t } = useI18n();
  const { text, streaming } = useContext(MarkdownCtx);
  // 对话页消息区才有 MarkdownLinkContext；设置页、文件预览等复用点保持原来的表格行为
  const inChatMessage = useContext(MarkdownLinkContext) !== null;
  const wrap = useSyncExternalStore(subscribeTableWrap, getTableWrap, getTableWrap);
  const [sort, setSort] = useState<TableSort>(null);
  const [query, setQuery] = useState<string | null>(null);
  const [scrollable, setScrollable] = useState(false);
  const [growPx, setGrowPx] = useState(TABLE_HOVER_GROW_PX);
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const hoveringRef = useRef(false);
  const start = node?.position?.start?.offset;
  const end = node?.position?.end?.offset;
  const raw = start !== undefined && end !== undefined ? text.slice(start, end) : null;

  const parts = reactElementsOf(children);
  const head = parts.find((part) => part.type === 'thead');
  const body = parts.find((part) => part.type === 'tbody');
  const rowElements = reactElementsOf(body?.props.children, 'tr');
  const rows = useMemo(
    () =>
      elementsOf(node, 'tbody')
        .flatMap((tbody) => elementsOf(tbody, 'tr'))
        .map((tr) => tr.children.filter((cell) => cell.type === 'element').map(hastText)),
    [node]
  );
  const numeric = useMemo(() => inferNumericColumns(rows), [rows]);
  const interactive =
    !streaming && head !== undefined && rows.length >= 2 && rowElements.length === rows.length;

  /*
   * 只有横向真的被裁掉的表格才做滚动条/加宽：换行模式下表格铺满容器、不溢出，
   * 因此不会与「换行」开关打架。
   * 悬停期间容器被放宽，不用放宽后的宽度判断（否则状态会在悬停中来回翻，页面跳动）。
   */
  useEffect(() => {
    if (!inChatMessage) return;
    const scroller = viewportRef.current?.querySelector('[data-table-scroll]');
    if (!scroller) return;
    /*
     * 左右两侧能安全让出的空间：每侧各自向外找最近一层比表格壳宽的祖先（卡片/气泡的内边距、
     * 列表缩进、消息行的 px-4），取到它内边框（padding box）的距离，最远到消息行为止。
     * 只按消息行算会越过卡片自己的内边距，压到边框上、被 overflow 裁掉或撑出卡片内横向滚动条。
     */
    const measureGrow = () => {
      const shell = viewportRef.current;
      if (!shell) return;
      const shellRect = shell.getBoundingClientRect();
      if (!shellRect.width) return;
      const row = shell.closest('[data-nav-key]');
      const room = (side: 'left' | 'right') => {
        for (let box = shell.parentElement; box; box = box.parentElement) {
          const rect = box.getBoundingClientRect();
          if (!rect.width) continue;
          const inner = rect.left + box.clientLeft;
          const gap =
            side === 'left' ? shellRect.left - inner : inner + box.clientWidth - shellRect.right;
          // 没有消息行（侧栏等）时只看直接容器，保持保守
          if (gap >= 1 || box === row || !row) return gap;
        }
        return 0;
      };
      const gutter = Math.min(room('left'), room('right'));
      setGrowPx(Math.max(0, Math.min(TABLE_HOVER_GROW_PX, Math.floor(gutter))));
    };
    const measure = () => {
      if (hoveringRef.current) return;
      setScrollable(scroller.scrollWidth > scroller.clientWidth + 2);
      measureGrow();
    };
    const onEnter = () => {
      hoveringRef.current = true;
    };
    const onLeave = () => {
      hoveringRef.current = false;
      measure();
    };
    measure();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    for (const target of [scroller, scroller.querySelector('table')]) {
      if (target) observer?.observe(target);
    }
    scroller.addEventListener('mouseenter', onEnter);
    scroller.addEventListener('mouseleave', onLeave);
    window.addEventListener('resize', measure);
    return () => {
      observer?.disconnect();
      scroller.removeEventListener('mouseenter', onEnter);
      scroller.removeEventListener('mouseleave', onLeave);
      window.removeEventListener('resize', measure);
    };
  }, [inChatMessage]);

  let content = children;
  if (interactive) {
    const needle = query?.trim().toLowerCase();
    const order = sortedOrder(rows, sort, numeric).filter(
      (index) => !needle || rows[index]!.join(' ').toLowerCase().includes(needle)
    );
    const headRows = reactElementsOf(head.props.children, 'tr');
    content = (
      <>
        <thead>
          {headRows.map((row, rowIndex) =>
            cloneElement(
              row,
              { key: row.key ?? rowIndex },
              reactElementsOf(row.props.children).map((cell, column) =>
                cloneElement(cell as ReactElement<Parameters<typeof TableHeader>[0]>, {
                  key: cell.key ?? column,
                  sort: sort?.column === column ? sort.dir : 'none',
                  onSort: () => setSort((current) => nextSort(current, column)),
                })
              )
            )
          )}
        </thead>
        <tbody>{order.map((index) => rowElements[index])}</tbody>
      </>
    );
  }

  const toolClass =
    'rounded-md border bg-background/95 p-1.5 text-muted-foreground opacity-0 transition-opacity group-hover/table:opacity-100';
  const tableClass = cn(
    'border-collapse tabular-nums text-(length:--chat-table-size) [font-weight:var(--chat-table-weight)] leading-[1.5]',
    wrap
      ? 'w-full [overflow-wrap:anywhere] [&_th]:whitespace-normal [&_td]:whitespace-normal [&_td]:align-top'
      : 'w-max min-w-full [overflow-wrap:normal] [&_th]:whitespace-nowrap [&_td]:whitespace-nowrap'
  );
  return (
    <div
      ref={viewportRef}
      data-table-viewport="true"
      className={SHELL_CLASS}
      style={{ '--table-hover-grow': `${growPx}px` } as CSSProperties}
    >
      {interactive && query !== null && (
        <input
          // biome-ignore lint/a11y/noAutofocus: 用户刚点了搜索按钮
          autoFocus
          type="text"
          onInput={(event) => setQuery(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (event.key === 'Escape') setQuery(null);
          }}
          placeholder={t('Search table')}
          className="mb-1 h-7 w-56 rounded-md border bg-background px-2 text-xs outline-none focus:border-ring"
        />
      )}
      <div
        data-table-scroll="true"
        data-table-scrollable={scrollable ? 'true' : undefined}
        className={cn(
          'overflow-x-auto overscroll-x-contain [-webkit-overflow-scrolling:touch]',
          scrollable && TABLE_SCROLL_CLASS
        )}
      >
        <table data-wrap={wrap ? 'true' : 'false'} className={tableClass}>
          {content}
        </table>
      </div>
      {!streaming && (
        <div className="enso-table-tools absolute top-0.5 right-0.5 flex gap-1">
          {interactive && rows.length >= SEARCH_ROWS && (
            <button
              type="button"
              title={t('Search table')}
              onClick={() => setQuery((current) => (current === null ? '' : null))}
              className={cn(toolClass, 'hover:text-foreground')}
            >
              <Search className="h-3 w-3" />
            </button>
          )}
          <button
            type="button"
            title={wrap ? t('Disable line wrap') : t('Wrap lines')}
            aria-label={wrap ? t('Disable line wrap') : t('Wrap lines')}
            aria-pressed={wrap}
            onClick={() => setTableWrap(!wrap)}
            className={cn(
              toolClass,
              'hover:text-foreground',
              wrap && 'border-foreground/30 bg-accent/80 text-foreground'
            )}
          >
            <WrapText className="h-3 w-3" />
          </button>
          {raw && <CopyButton text={raw} className={toolClass} />}
        </div>
      )}
    </div>
  );
}

/** 模块级稳定引用：react-markdown 按组件类型协调子树，内联对象每帧都会拆掉 CodeBlock */
export const markdownComponents: Components = {
  p: ({ children }) => <Paragraph className={P_CLASS}>{children}</Paragraph>,
  a: MarkdownAnchor,
  ul: ({ children }) => (
    <ul className="my-2 [li>&]:my-1 list-disc space-y-1 pl-5 leading-[1.625] marker:text-muted-foreground [&_p]:leading-[1.625]">
      {children}
    </ul>
  ),
  ol: ({ children }) => (
    <ol className="my-2 [li>&]:my-1 list-decimal space-y-1 pl-5 leading-[1.625] marker:text-muted-foreground [&_p]:leading-[1.625]">
      {children}
    </ol>
  ),
  h1: ({ children }) => <h1 className={H1_CLASS}>{children}</h1>,
  h2: ({ children }) => <h2 className={H2_CLASS}>{children}</h2>,
  h3: ({ children }) => <h3 className={H3_CLASS}>{children}</h3>,
  h4: ({ children }) => <h4 className={H4_CLASS}>{children}</h4>,
  h5: ({ children }) => <h5 className={H4_CLASS}>{children}</h5>,
  h6: ({ children }) => <h6 className={H4_CLASS}>{children}</h6>,
  blockquote: ({ children, node }) => {
    const { t } = useI18n();
    const props = node?.properties as Record<string, unknown> | undefined;
    const kind = String(props?.dataAlert ?? props?.['data-alert'] ?? '');
    const alert = ALERT_STYLES[kind];
    if (alert) {
      return (
        <blockquote className={cn('my-1.5 border-l-2 pl-3', alert.border)}>
          <p className={cn('mt-1.5 mb-0.5 text-xs font-semibold', alert.text)}>{t(alert.label)}</p>
          {children}
        </blockquote>
      );
    }
    return (
      <blockquote className="my-2 border-l-2 border-brand/30 pl-3 text-muted-foreground">
        {children}
      </blockquote>
    );
  },
  code: InlineCode,
  pre: ({ node }) => {
    const { streaming } = useContext(MarkdownCtx);
    const codeNode = node?.children?.[0];
    const props =
      codeNode && 'properties' in codeNode
        ? (codeNode.properties as { className?: string[] })
        : undefined;
    const info = /language-(\S+)/.exec(props?.className?.join(' ') ?? '')?.[1];
    const textNode = codeNode && 'children' in codeNode ? codeNode.children?.[0] : undefined;
    const raw = textNode && 'value' in textNode ? String(textNode.value) : '';
    const source = raw.replace(/\n$/, '');
    const language = parseFenceLang(info);
    const fence = parsePluginFence(language);
    if (fence) {
      return <PluginBlock pluginId={fence.pluginId} lang={fence.lang} source={source} />;
    }
    if (language?.toLowerCase() === 'mermaid') {
      return <MermaidRenderer code={source} streaming={streaming} />;
    }
    if (language?.toLowerCase() === 'carousel') {
      const slides = source
        .split(/\r?\n?\s*<!--\s*slide\s*-->\s*\r?\n?/i)
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
      if (slides.length > 0) {
        return (
          <MarkdownCarousel
            slides={slides}
            renderSlide={(slide) => <Markdown text={slide} streaming={streaming} />}
          />
        );
      }
    }
    if (isHtmlVizLanguage(language)) {
      return (
        <HtmlVizRenderer
          blockKey={node?.position?.start?.offset}
          code={source}
          streaming={streaming}
        />
      );
    }
    return <RichFence source={source} language={language} streaming={streaming} />;
  },
  table: MarkdownTable,
  th: TableHeader as Components['th'],
  td: ({ children }) => <td className={TD_CLASS}>{children}</td>,
  hr: () => <hr className="my-3 border-border" />,
};

const BLOCK_TAGS = new Set([
  'blockquote',
  'div',
  'dl',
  'figure',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'hr',
  'li',
  'ol',
  'p',
  'pre',
  'table',
  'ul',
]);

/** 叶子后面跟着插槽 div，`last:mb-0` 不再命中，改为只留上边距 */
const P_LEAF_CLASS = 'mt-2 mb-0 leading-[1.625] first:mt-0';
const SLOT_CLASS = 'empty:hidden whitespace-normal';

function isBlock(node: ElementContent): boolean {
  return node.type === 'element' && BLOCK_TAGS.has(node.tagName);
}

/** 行内原文，以及该叶子元素是否已经写完（流式时只有结尾顶到 trim 后文末的算没写完） */
function readLeaf(
  node: Element | undefined,
  text: string,
  streaming: boolean
): { source: string; final: boolean } | null {
  let start: number | undefined;
  let end: number | undefined;
  for (const child of node?.children ?? []) {
    if (isBlock(child)) break;
    const from = child.position?.start?.offset;
    const to = child.position?.end?.offset;
    if (from == null || to == null) continue;
    if (start == null) start = from;
    end = to;
  }
  if (start == null || end == null) return null;
  const source = text.slice(start, end);
  if (!source.trim()) return null;
  const blockEnd = node?.position?.end?.offset ?? end;
  return { source, final: !streaming || blockEnd < text.trimEnd().length };
}

/** 表格单元格会丢掉纯空白文本节点，列表不会 */
function reactCutIndex(children: ElementContent[], skipWhitespace: boolean): number | null {
  let index = 0;
  for (const child of children) {
    if (skipWhitespace && child.type === 'text' && !child.value.trim()) continue;
    if (isBlock(child)) return index;
    index += 1;
  }
  return null;
}

type ActiveLeaf = {
  source: string;
  final: boolean;
  messageIndex: number;
  sessionId: string | null;
  entry: PluginSlotEntry;
};

function useActiveLeaf(node?: Element): ActiveLeaf | null {
  const { text, streaming, leafSlot } = useContext(MarkdownCtx);
  if (!leafSlot) return null;
  const read = readLeaf(node, text, streaming);
  if (!read) return null;
  return {
    ...read,
    messageIndex: leafSlot.messageIndex,
    sessionId: leafSlot.sessionId,
    entry: leafSlot.entry,
  };
}

/** 译文再渲染时不传 leaf，避免 message.leaf 递归 */
function LeafTranslationMarkdown({ text }: { text: string }) {
  return <MarkdownView text={text} />;
}

function LeafAddon({ leaf }: { leaf: ActiveLeaf }) {
  return (
    <div className={SLOT_CLASS}>
      <PluginMessageLeaf
        entry={leaf.entry}
        source={leaf.source}
        final={leaf.final}
        messageIndex={leaf.messageIndex}
        sessionId={leaf.sessionId}
        Markdown={LeafTranslationMarkdown}
      />
    </div>
  );
}

function Paragraph({ children, className }: { children?: ReactNode; className: string }) {
  const { searchQuery, activeNth } = useContext(MarkdownCtx);
  return (
    <p className={className}>
      {searchQuery.trim() ? highlightNode(children, searchQuery, activeNth, { n: 0 }) : children}
    </p>
  );
}

function LeafP({ children, node }: { children?: ReactNode; node?: Element }) {
  const leaf = useActiveLeaf(node);
  if (!leaf) return <Paragraph className={P_CLASS}>{children}</Paragraph>;
  return (
    <>
      <Paragraph className={P_LEAF_CLASS}>{children}</Paragraph>
      <LeafAddon leaf={leaf} />
    </>
  );
}

function makeLeafHeading(Tag: 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6', className?: string) {
  return function LeafHeading({ children, node }: { children?: ReactNode; node?: Element }) {
    const leaf = useActiveLeaf(node);
    const heading = <Tag className={className}>{children}</Tag>;
    if (!leaf) return heading;
    return (
      <>
        {heading}
        <LeafAddon leaf={leaf} />
      </>
    );
  };
}

function LeafCell({
  tag,
  className,
  children,
  node,
}: {
  tag: 'td' | 'th' | 'li';
  className?: string;
  children?: ReactNode;
  node?: Element;
}) {
  const leaf = useActiveLeaf(node);
  const Tag = tag;
  if (!leaf) return <Tag className={className}>{children}</Tag>;
  const cut = reactCutIndex(node?.children ?? [], tag !== 'li');
  const nodes = Children.toArray(children);
  return (
    <Tag className={className}>
      {cut == null ? nodes : nodes.slice(0, cut)}
      <LeafAddon leaf={leaf} />
      {cut == null ? null : nodes.slice(cut)}
    </Tag>
  );
}

const LeafH1 = makeLeafHeading('h1', H1_CLASS);
const LeafH2 = makeLeafHeading('h2', H2_CLASS);
const LeafH3 = makeLeafHeading('h3', H3_CLASS);
const LeafH4 = makeLeafHeading('h4', H4_CLASS);
const LeafH5 = makeLeafHeading('h5', H4_CLASS);
const LeafH6 = makeLeafHeading('h6', H4_CLASS);

const leafMarkdownComponents: Components = {
  ...markdownComponents,
  p: LeafP,
  h1: LeafH1,
  h2: LeafH2,
  h3: LeafH3,
  h4: LeafH4,
  h5: LeafH5,
  h6: LeafH6,
  li: ({ children, node, className }) => (
    <LeafCell tag="li" className={className} node={node}>
      {children}
    </LeafCell>
  ),
  th: ({ children, node }) => (
    <LeafCell tag="th" className={TH_CLASS} node={node}>
      {children}
    </LeafCell>
  ),
  td: ({ children, node }) => (
    <LeafCell tag="td" className={TD_CLASS} node={node}>
      {children}
    </LeafCell>
  ),
};

type MarkdownEmbedSegment = { kind: 'markdown'; text: string } | { kind: 'embed'; relPath: string };

/** 拆分顶层 <artifact-embed> / <agent-embed> 标签，跳过围栏代码块以免误伤示例 */
function splitMarkdownArtifactEmbeds(source: string): MarkdownEmbedSegment[] | null {
  if (!source.includes('artifact-embed') && !source.includes('agent-embed')) return null;
  const lines = source.split('\n');
  const segments: MarkdownEmbedSegment[] = [];
  let buf: string[] = [];
  let fenceChar: '`' | '~' | null = null;
  let fenceLen = 0;
  let foundEmbed = false;

  const flush = () => {
    if (buf.length > 0) {
      segments.push({ kind: 'markdown', text: buf.join('\n') });
      buf = [];
    }
  };

  for (const line of lines) {
    const fenceMatch = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      const ch = marker[0] as '`' | '~';
      if (!fenceChar) {
        fenceChar = ch;
        fenceLen = marker.length;
      } else if (
        fenceChar === ch &&
        marker.length >= fenceLen &&
        /^\s*(?:`{3,}|~{3,})\s*$/.test(line)
      ) {
        fenceChar = null;
        fenceLen = 0;
      }
      buf.push(line);
      continue;
    }
    if (fenceChar) {
      buf.push(line);
      continue;
    }
    ARTIFACT_EMBED_TAG_RE.lastIndex = 0;
    let lastIdx = 0;
    let lineHadEmbed = false;
    for (const match of line.matchAll(ARTIFACT_EMBED_TAG_RE)) {
      const relPath = extractEmbedTargetPath(match[1] ?? '');
      if (!relPath) continue;
      lineHadEmbed = true;
      foundEmbed = true;
      const before = line.slice(lastIdx, match.index);
      if (before.trim()) buf.push(before);
      flush();
      segments.push({ kind: 'embed', relPath });
      lastIdx = (match.index ?? 0) + match[0].length;
    }
    if (lineHadEmbed) {
      const after = line.slice(lastIdx);
      if (after.trim()) buf.push(after);
    } else {
      buf.push(line);
    }
  }
  if (!foundEmbed) return null;
  flush();
  return segments;
}

/** assistant 正文的 markdown 渲染，样式内联为 Tailwind（项目未引入 typography 插件） */
function MarkdownView({
  text,
  streaming = false,
  searchQuery = '',
  activeNth = -1,
  leafSlot = null,
}: {
  text: string;
  streaming?: boolean;
  searchQuery?: string;
  activeNth?: number;
  leafSlot?: {
    messageIndex: number;
    sessionId: string | null;
    entry: PluginSlotEntry;
  } | null;
}) {
  const linkContext = useContext(MarkdownLinkContext);
  const allowLocalMarkdownLinks = linkContext !== null;
  const [viewportRef, near] = useNearViewport(allowLocalMarkdownLinks);
  const settled = useSettled(text, streaming);
  const gate = near && settled;
  // remark-math 的单美元规则会把 `$100 到 $200` 当公式，先在源码层把不成立的 `$` 转义。
  // 转义会改变 offset，`MarkdownCtx.text` 必须和真正解析的源码保持一致，表格复制、
  // message.leaf 取源都按它切片。
  const source = useMemo(() => normalizeMathDelimiters(text), [text]);
  const ctx = useMemo(
    () => ({ text: source, streaming, searchQuery, activeNth, ...(leafSlot ? { leafSlot } : {}) }),
    [source, streaming, searchQuery, activeNth, leafSlot]
  );
  const urlTransform = useMemo(
    () => (value: string, key: string) => markdownUrlTransform(value, key, allowLocalMarkdownLinks),
    [allowLocalMarkdownLinks]
  );
  const embedSegments = useMemo(
    () => (linkContext?.conversationId ? splitMarkdownArtifactEmbeds(source) : null),
    [linkContext?.conversationId, source]
  );
  return (
    <MarkdownCtx.Provider value={ctx}>
      <FileLinkGateContext.Provider value={gate}>
        <div
          ref={viewportRef}
          className={cn(
            'md-math select-text chat-prose [font-weight:var(--chat-body-weight)]',
            streaming && 't-stream-live'
          )}
        >
          {embedSegments && linkContext?.conversationId ? (
            embedSegments.map((seg, idx) =>
              seg.kind === 'embed' ? (
                <InlineArtifactEmbed
                  // biome-ignore lint/suspicious/noArrayIndexKey: 顺序内嵌片段
                  key={`embed:${idx}:${seg.relPath}`}
                  conversationId={linkContext.conversationId}
                  relPath={seg.relPath}
                />
              ) : (
                <ReactMarkdown
                  // biome-ignore lint/suspicious/noArrayIndexKey: 顺序文本片段
                  key={`md:${idx}`}
                  remarkPlugins={REMARK_PLUGINS}
                  rehypePlugins={REHYPE_PLUGINS}
                  components={leafSlot ? leafMarkdownComponents : markdownComponents}
                  urlTransform={urlTransform}
                >
                  {seg.text}
                </ReactMarkdown>
              )
            )
          ) : (
            <ReactMarkdown
              remarkPlugins={REMARK_PLUGINS}
              rehypePlugins={REHYPE_PLUGINS}
              components={leafSlot ? leafMarkdownComponents : markdownComponents}
              urlTransform={urlTransform}
            >
              {source}
            </ReactMarkdown>
          )}
        </div>
      </FileLinkGateContext.Provider>
    </MarkdownCtx.Provider>
  );
}

function MarkdownLeafHost({
  leaf,
  ...rest
}: {
  text: string;
  streaming?: boolean;
  searchQuery?: string;
  activeNth?: number;
  leaf: { messageIndex: number; sessionId: string | null };
}) {
  usePluginSlotsVersion();
  const entry = pluginMessageLeaf();
  const leafSlot = useMemo(
    () => (entry ? { messageIndex: leaf.messageIndex, sessionId: leaf.sessionId, entry } : null),
    [entry, leaf.messageIndex, leaf.sessionId]
  );
  return <MarkdownView {...rest} leafSlot={leafSlot} />;
}

export function Markdown({
  text,
  streaming = false,
  searchQuery = '',
  activeNth = -1,
  leaf,
}: {
  text: string;
  streaming?: boolean;
  searchQuery?: string;
  activeNth?: number;
  /** 只由助手回复正文传入。缺省时不挂 message.leaf，DOM 与原来一致 */
  leaf?: { messageIndex: number; sessionId: string | null };
}) {
  if (!leaf) {
    return (
      <MarkdownView
        text={text}
        streaming={streaming}
        searchQuery={searchQuery}
        activeNth={activeNth}
      />
    );
  }
  return (
    <MarkdownLeafHost
      text={text}
      streaming={streaming}
      searchQuery={searchQuery}
      activeNth={activeNth}
      leaf={leaf}
    />
  );
}
