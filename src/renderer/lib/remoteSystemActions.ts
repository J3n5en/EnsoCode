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
  /** 设置与会话列表是否已恢复：之前判断「有没有会话」都不可信 */
  isReady(): boolean;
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

const READY_TIMEOUT_MS = 60_000;
const COMPOSER_TIMEOUT_MS = 2_000;
const POLL_MS = 100;

async function waitUntil(check: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() >= deadline) return false;
    await new Promise<void>((resolve) => setTimeout(resolve, POLL_MS));
  }
  return true;
}

/** 选中要接收内容的会话：当前会话 → 秘书 → 新建 */
async function selectTarget(
  deps: RemoteSystemActionDeps,
  secretaryId?: string
): Promise<string | null> {
  let targetId = secretaryId
    ? await deps.openSecretary(secretaryId)
    : deps.getActiveConversationId();
  if (!targetId) {
    targetId = (await deps.openSecretary()) ?? (await deps.startNewConversation());
  }
  if (targetId) {
    deps.selectConversation(targetId);
    await new Promise<void>((resolve) => setTimeout(resolve, 60));
  }
  return targetId;
}

/** 填进输入框；输入框还没挂上就写成该会话的草稿 */
async function fillText(
  deps: RemoteSystemActionDeps,
  targetId: string,
  text: string
): Promise<void> {
  if (await waitUntil(() => deps.insertText(text), COMPOSER_TIMEOUT_MS)) return;
  deps.prefillDraft(targetId, text);
}

/** 执行父壳投递来的 App Intent / Share Extension 系统动作 */
export async function executeRemoteSystemAction(
  action: RemoteSystemAction,
  deps: RemoteSystemActionDeps
): Promise<{ ok: boolean; error?: string }> {
  if (!(await waitUntil(deps.isReady, READY_TIMEOUT_MS))) return { ok: false, error: 'not-ready' };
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
        const targetId = await selectTarget(deps, action.secretaryId);
        if (!targetId) return { ok: false, error: 'no-target-session' };
        if (
          action.autoSend &&
          (await waitUntil(() => deps.submitText(text), COMPOSER_TIMEOUT_MS))
        ) {
          return { ok: true };
        }
        await fillText(deps, targetId, text);
        deps.focusComposer();
        return { ok: true };
      }
    }
  }

  // share-handoff：先把附件全部取到手，再动输入框；取不全就整份失败，留在收件箱下次再投
  const images: AttachedImage[] = [];
  const files: File[] = [];
  for (const att of action.attachments) {
    const blob = await deps.fetchAttachment(att);
    if (!blob) return { ok: false, error: 'attachment-unavailable' };
    if (att.isImage) {
      images.push({
        data: bytesToBase64(new Uint8Array(await blob.arrayBuffer())),
        mimeType: att.mimeType || 'image/png',
      });
    } else {
      files.push(new File([blob], att.fileName, { type: att.mimeType || blob.type }));
    }
  }

  const targetId = await selectTarget(deps);
  if (!targetId) return { ok: false, error: 'no-target-session' };
  for (const image of images) {
    if (!(await waitUntil(() => deps.insertImage(image), COMPOSER_TIMEOUT_MS))) {
      return { ok: false, error: 'composer-unavailable' };
    }
  }
  if (files.length > 0 && !(await waitUntil(() => deps.ingestFiles(files), COMPOSER_TIMEOUT_MS))) {
    return { ok: false, error: 'composer-unavailable' };
  }
  const combinedText = composeShareText(action.text, action.urls);
  if (combinedText) await fillText(deps, targetId, combinedText);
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
