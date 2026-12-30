import {
  type ArtifactKind,
  artifactDisplayTitle,
  type ParsedArtifactProceedMessage,
  type ParsedArtifactReviewMessage,
  urlHostname,
} from '@shared/artifacts';
import {
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Code2,
  Download,
  ExternalLink,
  FileCode,
  FileImage,
  FileText,
  Film,
  Globe,
  Maximize2,
  MessageSquare,
  Music,
  PanelRightOpen,
} from 'lucide-react';
import { useEffect, useState } from 'react';
import { addToast } from '@/components/ui/toast';
import { useI18n } from '@/i18n';
import { openSidePanelArtifact, openSidePanelBrowserUrl } from '@/lib/sidePanelDock';
import { cn } from '@/lib/utils';
import { EMPTY_SNAPSHOTS, useArtifactsStore } from '@/stores/artifacts';
import { ArtifactHtmlFrame } from './ArtifactHtmlFrame';

export function ArtifactKindIcon({ kind, className }: { kind: ArtifactKind; className?: string }) {
  const cls = cn('h-4 w-4 shrink-0', className);
  switch (kind) {
    case 'html':
      return <Code2 className={cls} />;
    case 'image':
      return <FileImage className={cls} />;
    case 'video':
      return <Film className={cls} />;
    case 'audio':
      return <Music className={cls} />;
    case 'url':
      return <Globe className={cls} />;
    case 'code':
      return <FileCode className={cls} />;
    default:
      return <FileText className={cls} />;
  }
}

/** 对话中的产物卡片（对应 Antigravity TurnArtifactCard）：展示摘要、版本/审批状态、打开侧栏与「批准并继续」 */
export function ArtifactChatCard({
  conversationId,
  relPath,
  fallbackTitle,
  fallbackSummary,
}: {
  conversationId: string;
  relPath: string;
  fallbackTitle?: string;
  fallbackSummary?: string;
}) {
  const { t } = useI18n();
  const snapshots = useArtifactsStore(
    (s) => s.snapshotsByConversation[conversationId] ?? EMPTY_SNAPSHOTS
  );
  const approveAndProceed = useArtifactsStore((s) => s.approveAndProceed);
  const loadSnapshots = useArtifactsStore((s) => s.loadSnapshots);
  const [acting, setActing] = useState(false);

  const snapshot = snapshots.find((item) => item.relPath === relPath);

  useEffect(() => {
    if (!snapshot && conversationId) {
      void loadSnapshots(conversationId);
    }
  }, [conversationId, loadSnapshots, snapshot]);

  const title = snapshot ? artifactDisplayTitle(snapshot) : fallbackTitle || relPath;
  const summary =
    snapshot?.metadata.summary ||
    (snapshot?.urlPayload ? urlHostname(snapshot.urlPayload.url) : fallbackSummary) ||
    relPath;
  const kind: ArtifactKind = snapshot?.kind ?? 'markdown';
  const needsProceed =
    snapshot?.metadata.requestFeedback === true &&
    snapshot.metadata.approvalStatus !== 'approved' &&
    !snapshot.readOnly;

  const handleOpen = () => {
    if (snapshot?.kind === 'url' && snapshot.urlPayload?.url) {
      openSidePanelBrowserUrl(snapshot.urlPayload.url, conversationId);
      return;
    }
    openSidePanelArtifact(conversationId, relPath, title);
  };

  return (
    <div
      data-testid="artifact-card"
      className="my-1.5 flex flex-col gap-2 rounded-xl border border-border bg-card/80 px-3.5 py-2.5 shadow-xs transition-colors hover:border-border/90"
    >
      <div className="flex items-start justify-between gap-3">
        <button
          type="button"
          onClick={handleOpen}
          className="flex min-w-0 flex-1 items-start gap-2.5 text-left"
        >
          <div className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-border/70 bg-muted/60 text-foreground">
            <ArtifactKindIcon kind={kind} />
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="truncate text-sm font-medium text-foreground">{title}</span>
              {snapshot && (
                <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                  v{snapshot.metadata.version}
                </span>
              )}
              {snapshot?.metadata.approvalStatus === 'approved' && (
                <span className="rounded border border-emerald-500/40 bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-medium text-emerald-700 dark:text-emerald-300">
                  {t('Approved')}
                </span>
              )}
              {snapshot?.metadata.approvalStatus === 'changes_requested' && (
                <span className="rounded border border-amber-500/40 bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-300">
                  {t('Changes requested')}
                </span>
              )}
              {snapshot && snapshot.commentCount > 0 && (
                <span className="inline-flex items-center gap-0.5 rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                  <MessageSquare className="h-2.5 w-2.5" />
                  {snapshot.commentCount}
                </span>
              )}
            </div>
            <p className="mt-0.5 line-clamp-2 text-xs text-muted-foreground">{summary}</p>
          </div>
        </button>
        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            onClick={handleOpen}
            className="inline-flex items-center gap-1 rounded-md border border-border bg-background px-2 py-1 text-xs font-medium text-foreground hover:bg-accent"
            title={t('Open in side panel')}
          >
            <PanelRightOpen className="h-3.5 w-3.5" />
            <span>{t('Open')}</span>
          </button>
          <button
            type="button"
            onClick={() =>
              void window.electronAPI?.artifacts?.openWindow({ conversationId, relPath })
            }
            className="flex h-7 w-7 items-center justify-center rounded-md border border-border bg-background text-muted-foreground hover:bg-accent hover:text-foreground"
            title={t('Open in new window')}
          >
            <ExternalLink className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            onClick={() =>
              void window.electronAPI?.artifacts
                ?.exportFile({ conversationId, relPath })
                .then((res) => {
                  if (res && !res.ok)
                    addToast({ type: 'error', title: t('Failed to export artifact') });
                })
            }
            className="flex h-7 w-7 items-center justify-center rounded-md border border-border bg-background text-muted-foreground hover:bg-accent hover:text-foreground"
            title={t('Export artifact')}
          >
            <Download className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>
      {needsProceed && (
        <div className="flex items-center justify-between gap-2 border-t border-border/60 pt-2">
          <span className="text-xs text-muted-foreground">
            {t('Waiting for your review and approval')}
          </span>
          <button
            type="button"
            disabled={acting}
            onClick={() => {
              setActing(true);
              void approveAndProceed({ conversationId, relPath }).finally(() => setActing(false));
            }}
            className="inline-flex items-center gap-1.5 rounded-md bg-primary px-3 py-1 text-xs font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50"
          >
            <CheckCircle2 className="h-3.5 w-3.5" />
            {t('Approve and proceed')}
          </button>
        </div>
      )}
    </div>
  );
}

/** 回复正文中的内嵌 HTML 产物（<artifact-embed path="..."> / <agent-embed src="file:///...">） */
export function InlineArtifactEmbed({
  conversationId,
  relPath,
}: {
  conversationId: string;
  relPath: string;
}) {
  const { t } = useI18n();
  const snapshots = useArtifactsStore(
    (s) => s.snapshotsByConversation[conversationId] ?? EMPTY_SNAPSHOTS
  );
  const snapshot = snapshots.find((s) => s.relPath === relPath);
  const version = snapshot?.metadata.version ?? 0;
  const [content, setContent] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // biome-ignore lint/correctness/useExhaustiveDependencies: 产物版本更新时重读内容
  useEffect(() => {
    let alive = true;
    void window.electronAPI?.artifacts
      ?.read({ conversationId, relPath })
      .then((res) => {
        if (!alive) return;
        if (!res) {
          setError(t('Artifact not found'));
          return;
        }
        if (res.ok && res.encoding === 'utf8') {
          setContent(res.content);
          setError(null);
        } else {
          setError(res.ok ? t('Unsupported inline embed type') : res.error);
        }
      })
      .catch(() => {
        if (alive) setError(t('Artifact not found'));
      });
    return () => {
      alive = false;
    };
  }, [conversationId, relPath, version, t]);

  const title = snapshot ? artifactDisplayTitle(snapshot) : relPath;

  return (
    <div className="my-2 overflow-hidden rounded-xl border border-border bg-card shadow-xs">
      <div className="flex items-center justify-between border-b border-border bg-muted/30 px-3 py-1.5">
        <div className="flex min-w-0 items-center gap-1.5">
          <Code2 className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
          <span className="truncate text-xs font-medium text-foreground">{title}</span>
          {snapshot && (
            <span className="rounded bg-muted px-1 py-0.5 font-mono text-[10px] text-muted-foreground">
              v{snapshot.metadata.version}
            </span>
          )}
        </div>
        <button
          type="button"
          onClick={() => openSidePanelArtifact(conversationId, relPath, title)}
          className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-muted-foreground hover:bg-accent hover:text-foreground"
          title={t('Open in side panel')}
        >
          <Maximize2 className="h-3 w-3" />
          <span>{t('Inspect & comment')}</span>
        </button>
      </div>
      {error ? (
        <div className="px-3 py-4 text-xs text-muted-foreground">{error}</div>
      ) : content === null ? (
        <div className="px-3 py-6 text-center text-xs text-muted-foreground">{t('Loading…')}</div>
      ) : (
        <ArtifactHtmlFrame code={content} title={title} inline />
      )}
    </div>
  );
}

/** 用户消息中结构化的产物审阅/批准气泡（替代原始 <artifact-review> / <artifact-proceed> 标签） */
export function InlineArtifactReviewCard({
  parsed,
  conversationId,
}: {
  parsed: ParsedArtifactReviewMessage | ParsedArtifactProceedMessage;
  conversationId?: string;
}) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);

  const openTarget = () => {
    if (conversationId) openSidePanelArtifact(conversationId, parsed.relPath, parsed.title);
  };

  if (parsed.kind === 'proceed') {
    return (
      <div
        data-testid="inline-artifact-proceed"
        className="flex items-center gap-2 rounded-lg border border-emerald-500/35 bg-emerald-500/10 px-3 py-2 text-xs"
      >
        <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
        <button
          type="button"
          onClick={openTarget}
          className="min-w-0 flex-1 truncate text-left font-medium text-foreground hover:underline"
        >
          {t('Approved artifact: {{title}}', { title: parsed.title || parsed.relPath })}
        </button>
      </div>
    );
  }

  const visible = expanded ? parsed.comments : parsed.comments.slice(0, 3);
  const hiddenCount = parsed.comments.length - visible.length;

  return (
    <div
      data-testid="inline-artifact-comment-card"
      className="rounded-lg border border-border bg-card/80 text-xs"
    >
      <button
        type="button"
        onClick={openTarget}
        className="flex w-full items-center justify-between gap-2 border-b border-border/60 px-3 py-2 text-left hover:bg-muted/40"
      >
        <div className="flex min-w-0 items-center gap-1.5">
          <MessageSquare className="h-3.5 w-3.5 shrink-0 text-primary" />
          <span className="truncate font-medium text-foreground">
            {parsed.title || parsed.relPath}
          </span>
          <span className="text-[11px] text-muted-foreground">
            · {t('{{count}} comments', { count: parsed.comments.length })}
          </span>
        </div>
        <span
          className={cn(
            'shrink-0 rounded border px-1.5 py-0.5 text-[10px] font-medium',
            parsed.approvalStatus === 'approved'
              ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
              : 'border-amber-500/40 bg-amber-500/15 text-amber-700 dark:text-amber-300'
          )}
        >
          {parsed.approvalStatus === 'approved' ? t('Approved') : t('Changes requested')}
        </span>
      </button>
      <div className="divide-y divide-border/50 px-3 py-1.5">
        {parsed.note && (
          <div className="py-1.5 text-foreground whitespace-pre-wrap">{parsed.note}</div>
        )}
        {visible.map((item, idx) => (
          <div
            // biome-ignore lint/suspicious/noArrayIndexKey: 审阅评论顺序快照无重复操作
            key={`${item.threadId || 'c'}-${idx}`}
            className="py-1.5"
          >
            {(item.locator || item.quote) && (
              <div className="mb-1 border-l-2 border-border pl-2 text-[11px] text-muted-foreground">
                {item.locator && <div className="font-mono text-[10px]">{item.locator}</div>}
                {item.quote && <div className="line-clamp-2">{item.quote}</div>}
              </div>
            )}
            <div className="text-foreground whitespace-pre-wrap">{item.body}</div>
          </div>
        ))}
        {hiddenCount > 0 && (
          <button
            type="button"
            onClick={() => setExpanded(true)}
            className="w-full py-1 text-center text-[11px] text-primary hover:underline"
          >
            {t('View all {{count}} comments', { count: parsed.comments.length })}
          </button>
        )}
      </div>
    </div>
  );
}

/** Markdown 里的 ````carousel 围栏卡片轮播（<!-- slide --> 分隔） */
export function MarkdownCarousel({
  slides,
  renderSlide,
}: {
  slides: readonly string[];
  renderSlide: (slide: string, index: number) => React.ReactNode;
}) {
  const { t } = useI18n();
  const [index, setIndex] = useState(0);
  const safeIndex = Math.min(index, Math.max(0, slides.length - 1));
  if (slides.length === 0) return null;

  return (
    <div className="my-2 overflow-hidden rounded-xl border border-border bg-card">
      <div className="flex items-center justify-between border-b border-border bg-muted/30 px-3 py-1.5 text-xs text-muted-foreground">
        <span className="font-mono text-[11px] tabular-nums">
          {safeIndex + 1} / {slides.length}
        </span>
        <div className="flex items-center gap-1">
          <button
            type="button"
            disabled={safeIndex <= 0}
            onClick={() => setIndex((i) => Math.max(0, i - 1))}
            className="flex h-6 w-6 items-center justify-center rounded hover:bg-accent disabled:opacity-35"
            title={t('Previous slide')}
          >
            <ChevronLeft className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            disabled={safeIndex >= slides.length - 1}
            onClick={() => setIndex((i) => Math.min(slides.length - 1, i + 1))}
            className="flex h-6 w-6 items-center justify-center rounded hover:bg-accent disabled:opacity-35"
            title={t('Next slide')}
          >
            <ChevronRight className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>
      <div className="p-3">{renderSlide(slides[safeIndex], safeIndex)}</div>
    </div>
  );
}
