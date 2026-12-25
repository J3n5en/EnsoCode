import type { RemoteApi, RemoteShareAttachment, RemoteSystemAction } from '@shared/remoteBridge';
import type { AttachedImage } from '@shared/types/agent';

export interface PendingConversationLike {
  id: string;
  parentId?: string;
  archived?: boolean;
  updatedAt?: number;
  pendingApprovals?: ReadonlyArray<{ phase?: string }>;
  pendingAsks?: readonly unknown[];
}

/** 合并分享文本与链接，跳过已出现在正文里的重复 URL */
export function composeShareText(text?: string, urls: readonly string[] = []): string {
  const parts: string[] = [];
  const cleanText = text?.trim() ?? '';
  if (cleanText) parts.push(cleanText);
  for (const raw of urls) {
    const url = raw.trim();
    if (!url) continue;
    if (cleanText.includes(url)) continue;
    if (!parts.includes(url)) parts.push(url);
  }
  return parts.join('\n');
}

/** 按最近活跃顺序找到第一条存在待人工审批或待回答提问的会话 */
export function findPendingApprovalSession(
  conversations: Record<string, PendingConversationLike>
): { conversationId: string; tabId?: string } | null {
  const candidates = Object.values(conversations)
    .filter((conv) => !conv.archived)
    .filter(
      (conv) =>
        (conv.pendingApprovals ?? []).some((item) => item.phase !== 'reviewing') ||
        (conv.pendingAsks ?? []).length > 0
    )
    .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
  const hit = candidates[0];
  if (!hit) return null;
  return hit.parentId
    ? { conversationId: hit.parentId, tabId: hit.id }
    : { conversationId: hit.id };
}

export interface RemoteSystemActionDeps {
  showCodeView(): void;
  closeSettings(): void;
  getActiveConversationId(): string | null;
  getConversations(): Record<string, PendingConversationLike>;
  selectConversation(conversationId: string, tabId?: string): void;
  openSecretary(secretaryId?: string): Promise<string | null>;
  startNewConversation(): Promise<string | null>;
  submitText(text: string): boolean;
  insertText(text: string): boolean;
  prefillDraft(conversationId: string, text: string): void;
  focusComposer(): void;
  insertImage(image: AttachedImage): boolean;
  ingestFiles(files: File[]): boolean;
  fetchAttachment(att: RemoteShareAttachment): Promise<Blob | null>;
}

function bytesToBase64(bytes: Uint8Array): string {
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

async function waitForComposerTick(): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, 60));
}

/** 执行父壳投递来的 App Intent / Share Extension 系统动作 */
export async function executeRemoteSystemAction(
  action: RemoteSystemAction,
  deps: RemoteSystemActionDeps
): Promise<{ ok: boolean; error?: string }> {
  deps.showCodeView();
  deps.closeSettings();

  if (action.type === 'app-intent') {
    switch (action.intent) {
      case 'open-secretary': {
        await deps.openSecretary(action.secretaryId);
        return { ok: true };
      }
      case 'new-chat': {
        await deps.startNewConversation();
        return { ok: true };
      }
      case 'open-approvals': {
        const hit = findPendingApprovalSession(deps.getConversations());
        if (hit) deps.selectConversation(hit.conversationId, hit.tabId);
        return { ok: true };
      }
      case 'send-message': {
        const text = action.text?.trim() ?? '';
        if (!text) return { ok: false, error: 'empty-text' };
        let targetId = action.secretaryId
          ? await deps.openSecretary(action.secretaryId)
          : deps.getActiveConversationId();
        if (!targetId) {
          targetId = (await deps.openSecretary()) ?? (await deps.startNewConversation());
        }
        if (targetId) {
          deps.selectConversation(targetId);
          await waitForComposerTick();
        }
        if (deps.submitText(text)) return { ok: true };
        if (deps.insertText(text)) {
          deps.focusComposer();
          return { ok: true };
        }
        if (targetId) {
          deps.prefillDraft(targetId, text);
          return { ok: true };
        }
        return { ok: false, error: 'no-target-session' };
      }
    }
  }

  // share-handoff：把共享文本、链接、图片与文件投递到当前活跃会话（无活跃会话则走秘书或新建）
  let targetId = deps.getActiveConversationId();
  if (!targetId) {
    targetId = (await deps.openSecretary()) ?? (await deps.startNewConversation());
  }
  if (targetId) {
    deps.selectConversation(targetId);
    await waitForComposerTick();
  }

  const nonImageFiles: File[] = [];
  for (const att of action.attachments) {
    const blob = await deps.fetchAttachment(att);
    if (!blob) continue;
    const file = new File([blob], att.fileName, { type: att.mimeType || blob.type });
    if (att.isImage) {
      const bytes = new Uint8Array(await blob.arrayBuffer());
      const inserted = deps.insertImage({
        data: bytesToBase64(bytes),
        mimeType: att.mimeType || 'image/png',
      });
      if (!inserted) nonImageFiles.push(file);
    } else {
      nonImageFiles.push(file);
    }
  }
  if (nonImageFiles.length > 0) {
    deps.ingestFiles(nonImageFiles);
  }

  const combinedText = composeShareText(action.text, action.urls);
  if (combinedText) {
    if (!deps.insertText(combinedText) && targetId) {
      deps.prefillDraft(targetId, combinedText);
    }
  }
  deps.focusComposer();
  return { ok: true };
}

/** 挂载远程系统动作监听（仅在浏览器/iOS 壳提供 `remote.onSystemAction` 时生效） */
export function bindRemoteSystemActions(
  remote: Pick<RemoteApi, 'onSystemAction' | 'ackSystemAction'> | undefined,
  deps: RemoteSystemActionDeps
): () => void {
  if (!remote?.onSystemAction) return () => {};
  return remote.onSystemAction((action) => {
    void executeRemoteSystemAction(action, deps).then(
      (res) => remote.ackSystemAction?.(action.id, res.ok, res.error),
      (err: unknown) =>
        remote.ackSystemAction?.(
          action.id,
          false,
          err instanceof Error ? err.message : 'system-action-failed'
        )
    );
  });
}
