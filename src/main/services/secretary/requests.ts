import { checkAvatarImage } from '@shared/bots/cardPng';
import { parseProfile, parseTodoUserWait, parseTodoWait } from '@shared/secretary/parse';
import { TODO_NOTE_MAX } from '@shared/secretary/todoExits';
import { SECRETARY_TODO_DETAIL_MAX } from '@shared/secretary/tools';
import type { AttachedImage, ConversationAuthority, ProjectAuthority } from '@shared/types/agent';
import type {
  DispatchDraft,
  SecretaryAuditEntry,
  SecretaryDispatchFile,
  SecretaryProfile,
  SecretaryTodoMutate,
  TodoWait,
} from '@shared/types/secretary';
import { visibleProjects } from './readers';

type MaybePromise<T> = T | Promise<T>;

const MAX_REFERENCED = 50;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonEmpty(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function time(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/** 秘书头像：null 是移除；GIF 原字节放行以保住动画（只在这条路径上放行） */
export function parseAvatarRequest(value: unknown): { image: Uint8Array | null } | null {
  if (!isRecord(value)) return null;
  const image = value.image;
  if (image === null) return { image: null };
  if (image instanceof Uint8Array && checkAvatarImage(image, { allowGif: true })) return { image };
  return null;
}

/** 拖拽重排：非空、都是在册秘书、不重复，否则整单拒绝；比在册数还长的先拒，不逐条比对 */
export function parseReorderRequest(
  value: unknown,
  registered: readonly string[]
): string[] | null {
  if (!isRecord(value)) return null;
  const ids = value.secretaryIds;
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > registered.length) return null;
  const known = new Set(registered);
  if (!ids.every((id): id is string => typeof id === 'string' && known.has(id))) return null;
  return new Set(ids).size === ids.length ? ids : null;
}

export interface ResolveProposalRequest {
  proposalId: string;
  action: 'confirm' | 'reject';
  edits?: Partial<DispatchDraft>;
  /** 卡片上就地改过的档案草案；内容由档案服务收窄 */
  profileDraft?: unknown;
}

function parseEdits(value: unknown): Partial<DispatchDraft> | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) return undefined;
  const edits: Partial<DispatchDraft> = {};
  const projectId = nonEmpty(value.projectId);
  if (projectId) edits.projectId = projectId;
  const prompt = nonEmpty(value.prompt);
  if (prompt) edits.prompt = prompt;
  if (typeof value.title === 'string') edits.title = value.title;
  if (typeof value.goal === 'string') edits.goal = value.goal;
  if (typeof value.worktree === 'boolean') edits.worktree = value.worktree;
  return edits;
}

export function parseResolveProposalRequest(value: unknown): ResolveProposalRequest | null {
  if (!isRecord(value)) return null;
  const proposalId = nonEmpty(value.proposalId);
  if (!proposalId) return null;
  if (value.action !== 'confirm' && value.action !== 'reject') return null;
  if (value.edits !== undefined && !isRecord(value.edits)) return null;
  if (value.profileDraft !== undefined && !isRecord(value.profileDraft)) return null;
  const edits = parseEdits(value.edits);
  return {
    proposalId,
    action: value.action,
    ...(edits ? { edits } : {}),
    ...(value.profileDraft !== undefined ? { profileDraft: value.profileDraft } : {}),
  };
}

export interface ReferenceRequest {
  secretaryConversationId: string;
  conversationIds: string[];
}

export interface DismissRequest {
  conversationId: string;
}

export function parseDismissRequest(value: unknown): DismissRequest | null {
  if (!isRecord(value)) return null;
  const conversationId = nonEmpty(value.conversationId);
  return conversationId ? { conversationId } : null;
}

export function parseDismissPendingRequest(value: unknown): { pendingId: string } | null {
  if (!isRecord(value)) return null;
  const pendingId = nonEmpty(value.pendingId);
  return pendingId ? { pendingId } : null;
}

export interface MarkResultRequest {
  conversationId: string;
  action: 'done' | 'undo' | 'dismiss';
}

export function parseMarkResultRequest(value: unknown): MarkResultRequest | null {
  if (!isRecord(value)) return null;
  const conversationId = nonEmpty(value.conversationId);
  if (!conversationId) return null;
  if (value.action !== 'done' && value.action !== 'undo' && value.action !== 'dismiss') return null;
  return { conversationId, action: value.action };
}

/** 一次「立即开始」最多带几张图：与输入框一次能贴的量级相当 */
const FOLLOW_UP_IMAGES_MAX = 10;

export interface QueuedStartRequest {
  conversationId: string;
  /** 排队期间用户在输入框发的消息：排在首条之后送达 */
  followUp?: { text: string; images?: AttachedImage[] };
}

function parseFollowUpImages(value: unknown): AttachedImage[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > FOLLOW_UP_IMAGES_MAX) return null;
  const images: AttachedImage[] = [];
  for (const item of value) {
    if (!isRecord(item) || !nonEmpty(item.data)) return null;
    if (typeof item.mimeType !== 'string' || !item.mimeType.startsWith('image/')) return null;
    images.push({ data: item.data as string, mimeType: item.mimeType });
  }
  return images;
}

export function parseQueuedStartRequest(value: unknown): QueuedStartRequest | null {
  if (!isRecord(value)) return null;
  const conversationId = nonEmpty(value.conversationId);
  if (!conversationId) return null;
  if (value.followUp === undefined) return { conversationId };
  if (!isRecord(value.followUp) || typeof value.followUp.text !== 'string') return null;
  const images = parseFollowUpImages(value.followUp.images);
  if (!images) return null;
  const text = value.followUp.text;
  // 空消息没有可送达的内容：当作没带
  if (!text.trim() && images.length === 0) return { conversationId };
  return { conversationId, followUp: { text, ...(images.length > 0 ? { images } : {}) } };
}

export function parseReferenceRequest(value: unknown): ReferenceRequest | null {
  if (!isRecord(value)) return null;
  const secretaryConversationId = nonEmpty(value.secretaryConversationId);
  if (!secretaryConversationId) return null;
  if (!Array.isArray(value.conversationIds)) return null;
  const conversationIds: string[] = [];
  for (const item of value.conversationIds) {
    const id = nonEmpty(item);
    if (id && !conversationIds.includes(id)) conversationIds.push(id);
    if (conversationIds.length >= MAX_REFERENCED) break;
  }
  return { secretaryConversationId, conversationIds };
}

/**
 * 界面传来的等待条件：给了事件却解析不了时整条不认（返回 null），
 * 不能悄悄丢掉事件只留一句纯文字，否则这条待办永远等不到触发。
 */
function parseRequestedWait(value: unknown): TodoWait | null {
  const wait = parseTodoWait(value, Date.now());
  if (!wait) return null;
  if (isRecord(value) && value.event !== undefined && !wait.event) return null;
  return wait;
}

export function parseTodoMutateRequest(value: unknown): SecretaryTodoMutate | null {
  if (!isRecord(value)) return null;
  if (value.action === 'add') {
    const text = nonEmpty(value.text);
    if (!text) return null;
    const detail = nonEmpty(value.detail);
    if (detail && detail.length > SECRETARY_TODO_DETAIL_MAX) return null;
    const dueAt = time(value.dueAt);
    const projectId = nonEmpty(value.projectId);
    const waitFor = value.waitFor !== undefined ? parseRequestedWait(value.waitFor) : undefined;
    if (value.waitFor !== undefined && !waitFor) return null;
    const waitingOn =
      value.waitingOn !== undefined ? parseTodoUserWait(value.waitingOn, Date.now()) : undefined;
    if (value.waitingOn !== undefined && !waitingOn) return null;
    return {
      action: 'add',
      text,
      ...(detail ? { detail } : {}),
      ...(dueAt !== undefined ? { dueAt } : {}),
      ...(projectId ? { projectId } : {}),
      ...(waitFor ? { waitFor } : {}),
      ...(waitingOn ? { waitingOn } : {}),
    };
  }
  if (value.action === 'update') {
    const todoId = nonEmpty(value.todoId);
    if (!todoId) return null;
    const text = nonEmpty(value.text);
    const detail =
      value.detail === null
        ? null
        : typeof value.detail === 'string'
          ? (nonEmpty(value.detail) ?? null)
          : undefined;
    if (detail && detail.length > SECRETARY_TODO_DETAIL_MAX) return null;
    const done = typeof value.done === 'boolean' ? value.done : undefined;
    const dueAt = value.dueAt === null ? null : time(value.dueAt);
    const waitFor =
      value.waitFor === null
        ? null
        : value.waitFor !== undefined
          ? parseRequestedWait(value.waitFor)
          : undefined;
    if (value.waitFor !== undefined && value.waitFor !== null && !waitFor) return null;
    const waitingOn =
      value.waitingOn === null
        ? null
        : value.waitingOn !== undefined
          ? parseTodoUserWait(value.waitingOn, Date.now())
          : undefined;
    if (value.waitingOn !== undefined && value.waitingOn !== null && !waitingOn) return null;
    if (
      text === undefined &&
      detail === undefined &&
      done === undefined &&
      dueAt === undefined &&
      waitFor === undefined &&
      waitingOn === undefined
    ) {
      return null;
    }
    return {
      action: 'update',
      todoId,
      ...(text !== undefined ? { text } : {}),
      ...(detail !== undefined ? { detail } : {}),
      ...(done !== undefined ? { done } : {}),
      ...(dueAt !== undefined ? { dueAt } : {}),
      ...(waitFor !== undefined ? { waitFor } : {}),
      ...(waitingOn !== undefined ? { waitingOn } : {}),
    };
  }
  if (value.action === 'remove') {
    const todoId = nonEmpty(value.todoId);
    return todoId ? { action: 'remove', todoId } : null;
  }
  if (value.action === 'reopen') {
    const todoId = nonEmpty(value.todoId);
    return todoId ? { action: 'reopen', todoId } : null;
  }
  if (value.action === 'dispatch') {
    const todoId = nonEmpty(value.todoId);
    if (!todoId) return null;
    const projectId = nonEmpty(value.projectId);
    const prompt = nonEmpty(value.prompt);
    return {
      action: 'dispatch',
      todoId,
      ...(projectId ? { projectId } : {}),
      ...(prompt ? { prompt } : {}),
    };
  }
  if (value.action === 'answer') {
    const todoId = nonEmpty(value.todoId);
    const answer = nonEmpty(value.answer);
    if (!todoId || !answer || answer.length > TODO_NOTE_MAX) return null;
    return { action: 'answer', todoId, answer };
  }
  if (value.action === 'undoTriage') {
    const todoId = nonEmpty(value.todoId);
    return todoId ? { action: 'undoTriage', todoId } : null;
  }
  if (value.action === 'sweepNow') {
    return { action: 'sweepNow' };
  }
  return null;
}

export interface ReferencePorts {
  conversations(): MaybePromise<readonly ConversationAuthority[]>;
  projects(): MaybePromise<readonly ProjectAuthority[]>;
  profile(): MaybePromise<SecretaryProfile | null>;
  dispatchFile(): SecretaryDispatchFile;
  saveDispatch(file: SecretaryDispatchFile): void;
  audit(entry: SecretaryAuditEntry): void;
  now(): number;
  /** 别的秘书在管这个会话时返回它的名字；缺省表示只有这一个秘书 */
  managedElsewhere?(conversationId: string): MaybePromise<string | null>;
}

export type ReferenceResult = { ok: true; named: string[] } | { ok: false; error: string };

function defaultProfile(): SecretaryProfile {
  const parsed = parseProfile({});
  if (!parsed) throw new Error('secretary default profile');
  return parsed;
}

/**
 * 点名授权：用户把某个会话交给秘书时生效，与那一轮是否成功无关。
 * 只接受秘书会话作为发起方，逐个校验目标仍可操作。
 */
export async function referenceConversations(
  ports: ReferencePorts,
  request: ReferenceRequest,
  isSecretary: (conversationId: string) => boolean
): Promise<ReferenceResult> {
  if (!isSecretary(request.secretaryConversationId)) return { ok: false, error: 'not-secretary' };
  const profile = (await ports.profile()) ?? defaultProfile();
  const projects = await ports.projects();
  const visible = new Set(visibleProjects(projects, profile).map((project) => project.projectId));
  const conversations = new Map(
    (await ports.conversations()).map((conversation) => [conversation.conversationId, conversation])
  );
  const file = ports.dispatchFile();
  const accepted: string[] = [];
  for (const conversationId of request.conversationIds) {
    const conversation = conversations.get(conversationId);
    if (conversation?.kind !== 'root' || conversation.bot) continue;
    const project = projects.find((candidate) => candidate.projectId === conversation.projectId);
    if (!project || project.kind === 'secretary') continue;
    if (!visible.has(conversation.projectId)) continue;
    // 别的秘书在管的会话：点名不能把它抢过来，只有转交可以
    if (await ports.managedElsewhere?.(conversationId)) continue;
    if (!file.named.includes(conversationId)) file.named.push(conversationId);
    accepted.push(conversationId);
  }
  if (accepted.length === 0) return { ok: false, error: 'no-valid-conversation' };
  ports.saveDispatch(file);
  const now = ports.now();
  for (const conversationId of accepted) {
    ports.audit({
      at: now,
      secretaryConversationId: request.secretaryConversationId,
      op: 'reference_conversations',
      targetId: conversationId,
      ok: true,
    });
  }
  return { ok: true, named: accepted };
}
