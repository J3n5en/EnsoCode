import type { AttachedImage } from '@shared/types/agent';
import { type AgentTypeMentionCandidate, parseMentionCandidate } from '@shared/types/mentions';
import type { MentionSegment } from '@/components/chat/mentionComposer';

/**
 * 输入框草稿，按会话 id 存。
 *
 * 内存里是完整草稿（含图片），切会话时原样还原；localStorage 只存可序列化的部分
 * （文本、@ 卡片、引用、斜杠命令、Agent 收件人），图片 base64 不落盘。
 * localStorage 不进 settings.json，也不进配置同步/导出。
 */
export interface ComposerDraft {
  segments: MentionSegment[];
  images: AttachedImage[];
  slashes: string[];
  recipient?: AgentTypeMentionCandidate;
}

export type DraftStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem' | 'key' | 'length'>;

const PREFIX = 'enso-composer-draft:';
/** 落盘草稿最多保留的会话数，超出按最后编辑时间淘汰最旧的 */
export const COMPOSER_DRAFT_LIMIT = 30;
/** 单条落盘草稿的 JSON 长度上限；更长的只留在内存（长文本粘贴本来就会落成 txt 附件） */
export const COMPOSER_DRAFT_MAX_CHARS = 100_000;
const SLASH_MAX = 20;

interface StoredDraft {
  v: 1;
  at: number;
  segments: MentionSegment[];
  slashes: string[];
  recipient?: AgentTypeMentionCandidate;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const filled = (value: unknown): value is string => typeof value === 'string' && value.length > 0;

/** localStorage 不可信：按已知字段逐个重建，丢掉其余 */
function parseSegment(value: unknown): MentionSegment | null {
  if (!isRecord(value)) return null;
  switch (value.type) {
    case 'text':
      return typeof value.text === 'string' ? { type: 'text', text: value.text } : null;
    case 'quote':
      if (typeof value.text !== 'string') return null;
      return {
        type: 'quote',
        text: value.text,
        ...(typeof value.originalLines === 'number' && Number.isFinite(value.originalLines)
          ? { originalLines: value.originalLines }
          : {}),
      };
    case 'file':
      if (!filled(value.path)) return null;
      return {
        type: 'file',
        path: value.path,
        ...(filled(value.label) ? { label: value.label } : {}),
      };
    case 'chat':
      if (!filled(value.label) || !filled(value.sessionFile)) return null;
      return {
        type: 'chat',
        label: value.label,
        sessionFile: value.sessionFile,
        ...(filled(value.conversationId) ? { conversationId: value.conversationId } : {}),
      };
    case 'ui-element':
      if (!filled(value.id) || !filled(value.label) || !filled(value.path)) return null;
      if (typeof value.text !== 'string') return null;
      // 元素截图不落盘，恢复后卡片不再绑定图片
      return {
        type: 'ui-element',
        id: value.id,
        label: value.label,
        path: value.path,
        text: value.text,
        imageId: '',
      };
    default:
      return null;
  }
}

function parseRecipient(value: unknown): AgentTypeMentionCandidate | undefined {
  const candidate = parseMentionCandidate(value);
  return candidate?.kind === 'agent-type' ? candidate : undefined;
}

function parseStored(raw: string | null): StoredDraft | null {
  if (!raw) return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(value) || value.v !== 1 || !Array.isArray(value.segments)) return null;
  const recipient = parseRecipient(value.recipient);
  return {
    v: 1,
    at: typeof value.at === 'number' && Number.isFinite(value.at) ? value.at : 0,
    segments: value.segments.map(parseSegment).filter((item) => item !== null),
    slashes: Array.isArray(value.slashes) ? value.slashes.filter(filled).slice(0, SLASH_MAX) : [],
    ...(recipient ? { recipient } : {}),
  };
}

const segmentsHaveContent = (segments: readonly MentionSegment[]): boolean =>
  segments.some((segment) => segment.type !== 'text' || segment.text.trim() !== '');

export const composerDraftHasContent = (draft: ComposerDraft): boolean =>
  draft.images.length > 0 ||
  draft.slashes.length > 0 ||
  draft.recipient !== undefined ||
  segmentsHaveContent(draft.segments);

/** 应用重启后会丢的草稿：图片不落盘，不落盘的会话（如旁路）整份只在内存 */
export const composerDraftLostOnRestart = (draft: ComposerDraft, persisted: boolean): boolean =>
  draft.images.length > 0 || (!persisted && composerDraftHasContent(draft));

/** 会落盘的那部分草稿；图片之外都空时为 null */
function durablePart(draft: ComposerDraft): Omit<StoredDraft, 'v' | 'at'> | null {
  if (
    !segmentsHaveContent(draft.segments) &&
    draft.slashes.length === 0 &&
    draft.recipient === undefined
  )
    return null;
  return {
    segments: draft.segments,
    slashes: draft.slashes.slice(0, SLASH_MAX),
    ...(draft.recipient ? { recipient: draft.recipient } : {}),
  };
}

const durableBody = (draft: ComposerDraft): string | null => {
  const part = durablePart(draft);
  return part ? JSON.stringify(part) : null;
};

export interface ComposerDraftsOptions {
  storage: () => DraftStorage | undefined;
  now?: () => number;
  limit?: number;
  maxChars?: number;
}

/**
 * 同步写穿：重载或退出时没有待 flush 的防抖，不会丢最后几个字。
 * 只在落盘部分相对本 renderer 上次读写的版本变了才写：光标移动、切走保存、还原后回写
 * 都是同一份内容，不刷新编辑时间，也不会把别的窗口已发出并清掉的草稿写回来。
 */
export function createComposerDrafts({
  storage,
  now = Date.now,
  limit = COMPOSER_DRAFT_LIMIT,
  maxChars = COMPOSER_DRAFT_MAX_CHARS,
}: ComposerDraftsOptions) {
  /** body 是这份草稿落盘部分的 JSON，和本 renderer 最后一次读到或写入的磁盘内容对应 */
  const memory = new Map<
    string,
    { draft: ComposerDraft; body: string | null; recoverable: boolean }
  >();

  const memoryRecoverable = (draft: ComposerDraft, body: string | null, persist: boolean) =>
    persist && draft.images.length === 0 && body !== null && body.length <= maxChars;

  const memoryGet = (focusKey: string) => {
    const hit = memory.get(focusKey);
    if (hit !== undefined) {
      memory.delete(focusKey);
      memory.set(focusKey, hit);
    }
    return hit;
  };

  const memorySet = (
    focusKey: string,
    entry: { draft: ComposerDraft; body: string | null; recoverable: boolean }
  ) => {
    if (memory.has(focusKey)) memory.delete(focusKey);
    memory.set(focusKey, entry);
    while (memory.size > limit) {
      let victim: string | undefined;
      for (const [key, cached] of memory) {
        if (!cached.recoverable) continue;
        victim = key;
        break;
      }
      if (victim === undefined) break;
      memory.delete(victim);
    }
  };

  const withStorage = (run: (store: DraftStorage) => void) => {
    try {
      const store = storage();
      if (store) run(store);
    } catch {
      // 配额满或存储不可用：草稿只是便利，输入和内存草稿照常
    }
  };

  const evict = (store: DraftStorage, keep: string) => {
    const stored: { key: string; at: number }[] = [];
    for (let index = 0; index < store.length; index++) {
      const key = store.key(index);
      if (!key?.startsWith(PREFIX) || key === keep) continue;
      stored.push({ key, at: parseStored(store.getItem(key))?.at ?? 0 });
    }
    const overflow = stored.length + 1 - limit;
    if (overflow <= 0) return;
    stored.sort((a, b) => a.at - b.at);
    for (const { key } of stored.slice(0, overflow)) {
      store.removeItem(key);
      memory.delete(key.slice(PREFIX.length));
    }
  };

  return {
    get(focusKey: string): ComposerDraft | undefined {
      const current = memoryGet(focusKey);
      if (current) return current.draft;
      let draft: ComposerDraft | undefined;
      withStorage((store) => {
        const stored = parseStored(store.getItem(PREFIX + focusKey));
        if (!stored) return;
        const restored: ComposerDraft = {
          segments: stored.segments,
          images: [],
          slashes: stored.slashes,
          ...(stored.recipient ? { recipient: stored.recipient } : {}),
        };
        if (!composerDraftHasContent(restored)) return;
        const restoredBody = durableBody(restored);
        memorySet(focusKey, {
          draft: restored,
          body: restoredBody,
          recoverable: memoryRecoverable(restored, restoredBody, true),
        });
        draft = restored;
      });
      return draft;
    },

    /** persist=false 只留内存（旁路这类重载后就不存在的会话） */
    set(focusKey: string, draft: ComposerDraft, persist = true): void {
      const previous = memory.get(focusKey);
      const body = durableBody(draft);
      if (composerDraftHasContent(draft)) {
        memorySet(focusKey, {
          draft,
          body,
          recoverable: memoryRecoverable(draft, body, persist),
        });
      } else {
        memory.delete(focusKey);
      }
      if (!persist || (previous && previous.body === body)) return;
      const storageKey = PREFIX + focusKey;
      const part = durablePart(draft);
      withStorage((store) => {
        if (!part || body === null || body.length > maxChars) {
          store.removeItem(storageKey);
          return;
        }
        if (store.getItem(storageKey) === null) evict(store, storageKey);
        store.setItem(
          storageKey,
          JSON.stringify({ v: 1, at: now(), ...part } satisfies StoredDraft)
        );
      });
    },

    delete(focusKey: string): void {
      memory.delete(focusKey);
      withStorage((store) => store.removeItem(PREFIX + focusKey));
    },
  };
}

export const composerDrafts = createComposerDrafts({
  storage: () => globalThis.localStorage,
});
