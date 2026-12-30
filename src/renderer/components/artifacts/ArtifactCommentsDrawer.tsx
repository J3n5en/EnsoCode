import {
  type ArtifactCommentThread,
  type ArtifactSelection,
  describeSelectionLocator,
} from '@shared/artifacts';
import {
  Check,
  CheckCircle2,
  GitCompare,
  MessageSquare,
  RotateCcw,
  Send,
  Trash2,
  X,
} from 'lucide-react';
import { useState } from 'react';
import { useI18n } from '@/i18n';
import { cn } from '@/lib/utils';

const STATUS_BADGE: Record<ArtifactCommentThread['status'], { label: string; cls: string }> = {
  draft: { label: 'Draft', cls: 'bg-muted text-muted-foreground border-border' },
  waiting: {
    label: 'Waiting for agent',
    cls: 'bg-amber-500/15 text-amber-600 dark:text-amber-400 border-amber-500/30',
  },
  changed: {
    label: 'Changed — ready to verify',
    cls: 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 border-emerald-500/30',
  },
  resolved: {
    label: 'Resolved',
    cls: 'bg-muted/60 text-muted-foreground/70 border-border/60',
  },
};

export function ArtifactCommentsDrawer({
  threads,
  pendingSelection,
  requestFeedback,
  readOnly,
  submitting,
  onClearPendingSelection,
  onCreateThread,
  onReplyThread,
  onResolveThread,
  onDeleteThread,
  onCompareVersions,
  onSubmitReview,
  onApproveProceed,
}: {
  threads: readonly ArtifactCommentThread[];
  pendingSelection: ArtifactSelection | null;
  requestFeedback: boolean;
  readOnly?: boolean;
  submitting: boolean;
  onClearPendingSelection: () => void;
  onCreateThread: (body: string, selection: ArtifactSelection) => Promise<void>;
  onReplyThread: (threadId: string, body: string) => Promise<void>;
  onResolveThread: (threadId: string, resolved: boolean) => Promise<void>;
  onDeleteThread: (threadId: string) => Promise<void>;
  onCompareVersions: (beforeVersion: number, afterVersion: number) => void;
  onSubmitReview: (note?: string) => Promise<void>;
  onApproveProceed: (note?: string) => Promise<void>;
}) {
  const { t } = useI18n();
  const [newBody, setNewBody] = useState('');
  const [overallNote, setOverallNote] = useState('');
  const [replyOpenId, setReplyOpenId] = useState<string | null>(null);
  const [replyText, setReplyText] = useState('');
  const [showResolved, setShowResolved] = useState(false);

  const openThreads = threads.filter((item) => item.status !== 'resolved');
  const resolvedThreads = threads.filter((item) => item.status === 'resolved');
  const draftCount = threads.filter((item) => item.status === 'draft').length;
  const visibleThreads = showResolved ? threads : openThreads;

  const handleCreate = async () => {
    const text = newBody.trim();
    if (!text) return;
    await onCreateThread(text, pendingSelection ?? { kind: 'full_file' });
    setNewBody('');
    onClearPendingSelection();
  };

  return (
    <div className="flex h-full w-72 shrink-0 flex-col border-l border-border bg-card/60">
      <div className="flex items-center justify-between border-b border-border px-3 py-2">
        <div className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
          <MessageSquare className="h-3.5 w-3.5 text-muted-foreground" />
          <span>{t('Comments')}</span>
          {openThreads.length > 0 && (
            <span className="rounded-full bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
              {openThreads.length}
            </span>
          )}
        </div>
        {resolvedThreads.length > 0 && (
          <button
            type="button"
            onClick={() => setShowResolved((v) => !v)}
            className="text-[11px] text-muted-foreground hover:text-foreground"
          >
            {showResolved
              ? t('Hide resolved')
              : t('Show resolved ({{count}})', { count: resolvedThreads.length })}
          </button>
        )}
      </div>

      {!readOnly && (
        <div className="border-b border-border p-2.5">
          {pendingSelection && pendingSelection.kind !== 'full_file' && (
            <div className="mb-2 flex items-start justify-between gap-1.5 rounded-md border border-primary/30 bg-primary/5 px-2 py-1.5 text-[11px]">
              <div className="min-w-0 flex-1">
                <div className="font-medium text-primary">
                  {describeSelectionLocator(pendingSelection).locator}
                </div>
                {describeSelectionLocator(pendingSelection).quote && (
                  <div className="mt-0.5 line-clamp-2 text-muted-foreground">
                    {describeSelectionLocator(pendingSelection).quote}
                  </div>
                )}
                {pendingSelection.kind === 'image' && pendingSelection.croppedDataUrl && (
                  <img
                    src={pendingSelection.croppedDataUrl}
                    alt=""
                    className="mt-1 max-h-16 max-w-full rounded border border-border object-contain"
                  />
                )}
              </div>
              <button
                type="button"
                onClick={onClearPendingSelection}
                className="rounded p-0.5 text-muted-foreground hover:text-foreground"
                title={t('Clear selection')}
              >
                <X className="h-3 w-3" />
              </button>
            </div>
          )}
          <textarea
            value={newBody}
            onChange={(e) => setNewBody(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                e.preventDefault();
                void handleCreate();
              }
            }}
            rows={2}
            placeholder={
              pendingSelection && pendingSelection.kind !== 'full_file'
                ? t('Comment on selected content…')
                : t('Add a comment on this artifact…')
            }
            className="w-full resize-none rounded-md border border-border bg-background px-2 py-1.5 text-xs text-foreground placeholder:text-muted-foreground focus:border-primary focus:outline-none"
          />
          <div className="mt-1.5 flex justify-end">
            <button
              type="button"
              disabled={!newBody.trim()}
              onClick={() => void handleCreate()}
              className="inline-flex items-center gap-1 rounded-md bg-secondary px-2.5 py-1 text-[11px] font-medium text-secondary-foreground hover:bg-secondary/80 disabled:opacity-40"
            >
              {t('Add comment')}
            </button>
          </div>
        </div>
      )}

      <div className="min-h-0 flex-1 space-y-2 overflow-y-auto p-2.5">
        {visibleThreads.length === 0 ? (
          <div className="py-6 text-center text-xs text-muted-foreground">
            {t('Select text, drag on an image, or pick an HTML element to comment')}
          </div>
        ) : (
          visibleThreads.map((thread) => {
            const badge = STATUS_BADGE[thread.status];
            const { locator, quote } = describeSelectionLocator(thread.selection);
            const canCompare =
              thread.beforeVersion !== undefined &&
              thread.afterVersion !== undefined &&
              thread.afterVersion !== thread.beforeVersion;
            return (
              <div
                key={thread.id}
                className={cn(
                  'rounded-lg border border-border bg-background p-2.5 text-xs',
                  thread.status === 'resolved' && 'opacity-65'
                )}
              >
                <div className="mb-1.5 flex items-center justify-between gap-1">
                  <span
                    className={cn(
                      'inline-flex items-center rounded border px-1.5 py-0.5 text-[10px] font-medium',
                      badge.cls
                    )}
                  >
                    {t(badge.label)}
                  </span>
                  <div className="flex items-center gap-0.5">
                    {canCompare && (
                      <button
                        type="button"
                        onClick={() =>
                          onCompareVersions(thread.beforeVersion!, thread.afterVersion!)
                        }
                        className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
                        title={t('Compare before & after')}
                      >
                        <GitCompare className="h-3 w-3" />
                      </button>
                    )}
                    {!readOnly && (
                      <button
                        type="button"
                        onClick={() =>
                          void onResolveThread(thread.id, thread.status !== 'resolved')
                        }
                        className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
                        title={
                          thread.status === 'resolved' ? t('Reopen thread') : t('Resolve thread')
                        }
                      >
                        {thread.status === 'resolved' ? (
                          <RotateCcw className="h-3 w-3" />
                        ) : (
                          <Check className="h-3 w-3" />
                        )}
                      </button>
                    )}
                    {!readOnly && (
                      <button
                        type="button"
                        onClick={() => void onDeleteThread(thread.id)}
                        className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-destructive"
                        title={t('Delete comment')}
                      >
                        <Trash2 className="h-3 w-3" />
                      </button>
                    )}
                  </div>
                </div>

                <div className="mb-1.5 border-l-2 border-border pl-2 text-[11px] text-muted-foreground">
                  <div className="truncate font-mono text-[10px]">
                    {locator}
                    {thread.selection.kind === 'html_element' && thread.selection.missing
                      ? ` · ${t('Element moved or removed')}`
                      : ''}
                  </div>
                  {quote && <div className="mt-0.5 line-clamp-2">{quote}</div>}
                  {thread.selection.kind === 'image' && thread.selection.croppedDataUrl && (
                    <img
                      src={thread.selection.croppedDataUrl}
                      alt=""
                      className="mt-1 max-h-14 max-w-full rounded border border-border object-contain"
                    />
                  )}
                </div>

                <div className="space-y-1.5">
                  {thread.replies.map((reply) => (
                    <div
                      key={reply.id}
                      className={cn(
                        'rounded px-2 py-1 text-xs leading-relaxed whitespace-pre-wrap',
                        reply.author === 'agent'
                          ? 'bg-primary/8 text-foreground'
                          : 'bg-muted/50 text-foreground'
                      )}
                    >
                      <span className="mr-1.5 text-[10px] font-semibold uppercase text-muted-foreground">
                        {reply.author === 'agent' ? t('Agent') : t('You')}
                      </span>
                      {reply.body}
                    </div>
                  ))}
                </div>

                {!readOnly && thread.status !== 'resolved' && (
                  <div className="mt-1.5">
                    {replyOpenId === thread.id ? (
                      <div className="flex gap-1">
                        <input
                          type="text"
                          value={replyText}
                          onChange={(e) => setReplyText(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' && replyText.trim()) {
                              e.preventDefault();
                              void onReplyThread(thread.id, replyText.trim()).then(() => {
                                setReplyText('');
                                setReplyOpenId(null);
                              });
                            }
                          }}
                          placeholder={t('Reply…')}
                          className="min-w-0 flex-1 rounded border border-border bg-background px-2 py-0.5 text-[11px] focus:border-primary focus:outline-none"
                        />
                        <button
                          type="button"
                          disabled={!replyText.trim()}
                          onClick={() =>
                            void onReplyThread(thread.id, replyText.trim()).then(() => {
                              setReplyText('');
                              setReplyOpenId(null);
                            })
                          }
                          className="rounded bg-secondary px-2 py-0.5 text-[11px] text-secondary-foreground disabled:opacity-40"
                        >
                          {t('Send')}
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        onClick={() => {
                          setReplyOpenId(thread.id);
                          setReplyText('');
                        }}
                        className="text-[11px] text-muted-foreground hover:text-foreground"
                      >
                        {t('Reply')}
                      </button>
                    )}
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>

      {!readOnly && (
        <div className="space-y-2 border-t border-border bg-card p-2.5">
          <input
            type="text"
            value={overallNote}
            onChange={(e) => setOverallNote(e.target.value)}
            placeholder={t('Optional overall review note…')}
            className="w-full rounded-md border border-border bg-background px-2 py-1 text-xs text-foreground placeholder:text-muted-foreground focus:border-primary focus:outline-none"
          />
          <div className="flex flex-col gap-1.5">
            <button
              type="button"
              disabled={submitting || (draftCount === 0 && !overallNote.trim())}
              onClick={() =>
                void onSubmitReview(overallNote.trim() || undefined).then(() => setOverallNote(''))
              }
              className="inline-flex w-full items-center justify-center gap-1.5 rounded-md border border-border bg-secondary px-3 py-1.5 text-xs font-medium text-secondary-foreground hover:bg-secondary/80 disabled:opacity-40"
            >
              <Send className="h-3.5 w-3.5" />
              {draftCount > 0
                ? t('Submit comments ({{count}})', { count: draftCount })
                : t('Request changes')}
            </button>
            <button
              type="button"
              disabled={submitting}
              onClick={() =>
                void onApproveProceed(overallNote.trim() || undefined).then(() =>
                  setOverallNote('')
                )
              }
              className={cn(
                'inline-flex w-full items-center justify-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-opacity disabled:opacity-40',
                requestFeedback
                  ? 'bg-primary text-primary-foreground hover:opacity-90'
                  : 'border border-emerald-500/40 bg-emerald-500/15 text-emerald-700 hover:bg-emerald-500/20 dark:text-emerald-300'
              )}
            >
              <CheckCircle2 className="h-3.5 w-3.5" />
              {draftCount > 0
                ? t('Approve and proceed with {{count}} comments', { count: draftCount })
                : t('Approve and proceed')}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
