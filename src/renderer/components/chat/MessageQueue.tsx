import { Check, Images, Pencil, Send, SquareX, Undo2, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { useI18n } from '@/i18n';
import type { QueuedMessage } from '@/stores/sessions';
import { useSessionsStore } from '@/stores/sessions';
import {
  canEditQueuedInline,
  canSaveQueuedEdit,
  queuedAttachmentLabel,
  queuedDisplayText,
} from './queueEdit';

/**
 * 排队消息区(grok build 形态):agent 干活时用户消息先入队,显示在输入框上方;
 * 每条可编辑/删除/立即发送(steer 插入当前轮);轮次结束后剩余的自动合并投递。
 */
export function MessageQueue({
  conversationId,
  queued,
}: {
  conversationId: string;
  queued: QueuedMessage[];
}) {
  const { t } = useI18n();
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const editingIdRef = useRef<string | null>(null);
  editingIdRef.current = editingId;
  // 有待审批：「立即发送」会 steer 进等审批的那一轮，审批结束前禁用。
  // 读 store 而不是收 prop：输入框与队列两处渲染（ChatView / BtwView）都自动生效。
  const awaitingApproval = useSessionsStore(
    (state) => (state.conversations[conversationId]?.pendingApprovals?.length ?? 0) > 0
  );
  // 编辑态随组件卸载结束：解除 held，原文仍在队列里，不静默丢弃
  useEffect(
    () => () => {
      const id = editingIdRef.current;
      if (id) useSessionsStore.getState().releaseQueuedMessage(conversationId, id);
    },
    [conversationId]
  );
  // 编辑中的项被别的界面删除：清掉本地编辑态；同时编辑的另一界面先结束会解除 held：重新标记
  useEffect(() => {
    if (!editingId) return;
    const editing = queued.find((message) => message.id === editingId);
    if (!editing) setEditingId(null);
    else if (!editing.held) {
      useSessionsStore.getState().holdQueuedMessage(conversationId, editingId);
    }
  }, [conversationId, editingId, queued]);
  if (queued.length === 0) return null;

  const cancelEdit = () => {
    if (editingId) useSessionsStore.getState().releaseQueuedMessage(conversationId, editingId);
    setEditingId(null);
  };

  const startEdit = (message: QueuedMessage) => {
    if (editingId && editingId !== message.id) {
      useSessionsStore.getState().releaseQueuedMessage(conversationId, editingId);
    }
    useSessionsStore.getState().holdQueuedMessage(conversationId, message.id);
    setEditingId(message.id);
    setDraft(message.text);
  };

  const saveEdit = (message: QueuedMessage) => {
    if (canSaveQueuedEdit(draft, message.images?.length ?? 0)) {
      useSessionsStore.getState().updateQueuedMessage(conversationId, message.id, draft.trim());
    } else {
      useSessionsStore.getState().releaseQueuedMessage(conversationId, message.id);
    }
    setEditingId(null);
  };

  return (
    <div className="mb-1 flex flex-col gap-0.5 select-text">
      {awaitingApproval && (
        <span className="px-2.5 text-[10px] text-muted-foreground">
          {t('Queued after approval — new messages redirect unless queued')}
        </span>
      )}
      {queued.map((message) => (
        <div
          key={message.id}
          className="flex items-center gap-2 rounded-lg border border-border/60 border-dashed bg-muted/20 px-2.5 py-1.5 text-xs"
        >
          <span className="shrink-0 text-[10px] text-muted-foreground uppercase tracking-wide">
            {t('Queued')}
          </span>
          {editingId === message.id ? (
            <input
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing) return;
                if (e.key === 'Enter') saveEdit(message);
                if (e.key === 'Escape') cancelEdit();
              }}
              // biome-ignore lint/a11y/noAutofocus: 进入编辑态即聚焦是预期交互
              autoFocus
              className="h-6 min-w-0 flex-1 rounded border bg-transparent px-1.5 outline-none focus:ring-1 focus:ring-ring"
            />
          ) : (
            <span className="min-w-0 flex-1 truncate">
              {queuedDisplayText(message.text) || '[image]'}
            </span>
          )}
          {queuedAttachmentLabel(message.images?.length ?? 0, t('attachments')) && (
            <span
              title={
                queuedAttachmentLabel(message.images?.length ?? 0, t('attachments')) ?? undefined
              }
              className="flex shrink-0 items-center gap-0.5 text-muted-foreground"
            >
              <Images className="h-3 w-3" />
              {message.images?.length}
            </span>
          )}
          {editingId === message.id ? (
            <button
              type="button"
              onClick={() => saveEdit(message)}
              className="shrink-0 rounded p-0.5 text-muted-foreground hover:text-foreground"
            >
              <Check className="h-3.5 w-3.5" />
            </button>
          ) : (
            <div className="flex shrink-0 items-center gap-0.5">
              <button
                type="button"
                title={t('Withdraw message')}
                aria-label={t('Withdraw message')}
                onClick={() =>
                  useSessionsStore
                    .getState()
                    .withdrawMessage(conversationId, { kind: 'queue', id: message.id })
                }
                className="rounded p-0.5 text-muted-foreground hover:text-foreground"
              >
                <Undo2 className="h-3 w-3" />
              </button>
              {canEditQueuedInline(message.text) && (
                <button
                  type="button"
                  title={t('Edit')}
                  onClick={() => startEdit(message)}
                  className="rounded p-0.5 text-muted-foreground hover:text-foreground"
                >
                  <Pencil className="h-3 w-3" />
                </button>
              )}
              <button
                type="button"
                title={
                  awaitingApproval
                    ? t('Queued — sends after the approval is resolved')
                    : t('Send now')
                }
                disabled={awaitingApproval || message.held}
                onClick={() =>
                  useSessionsStore.getState().sendQueuedNow(conversationId, message.id)
                }
                className="rounded p-0.5 text-muted-foreground hover:text-foreground disabled:opacity-50"
              >
                <Send className="h-3 w-3" />
              </button>
              <button
                type="button"
                title={
                  awaitingApproval
                    ? t('Redirect approval and send now')
                    : t('Interrupt and send now')
                }
                data-approval-action={awaitingApproval ? 'redirect-queued' : undefined}
                disabled={message.held}
                onClick={() =>
                  void useSessionsStore
                    .getState()
                    .interruptAndSendQueued(conversationId, message.id)
                }
                className="rounded p-0.5 text-muted-foreground hover:text-foreground disabled:opacity-50"
              >
                <SquareX className="h-3 w-3" />
              </button>
              <button
                type="button"
                title={t('Remove')}
                onClick={() =>
                  useSessionsStore.getState().removeQueuedMessage(conversationId, message.id)
                }
                className="rounded p-0.5 text-muted-foreground hover:text-destructive"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          )}
        </div>
      ))}
    </div>
  );
}
