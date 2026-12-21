import type { MentionSegment } from '@/components/chat/mentionComposer';

/** 主输入框登记给插件草稿桥的句柄；key 是输入框当前的会话（focusKey） */
export interface DraftTarget {
  key: string;
  segments(): readonly MentionSegment[];
  insertText(text: string): void;
  setText(text: string): void;
  /** 原位创建或更新流式文本片段（不破坏 @ 引用与光标） */
  setLiveText?(token: string, text: string): boolean;
  /** 定稿流式文本片段为普通纯文本 */
  commitLiveText?(token: string, text?: string): void;
  /** 预填之后把光标放到正文末尾。输入框还没挂上时可以没有 */
  focusAtEnd?(): void;
  /** 输入法组字中或被审批锁定 */
  busy(): boolean;
}

export interface DraftRequest {
  sessionId: string;
  op:
    | 'readDraft'
    | 'insertText'
    | 'replaceDraft'
    | 'setLiveText'
    | 'commitLiveText'
    | 'focusSession'
    | 'focusSubagent'
    | 'openChildRun'
    | 'createSession'
    | 'ensureSession'
    | 'openPluginView'
    | 'closePluginView';
  payload: Record<string, unknown>;
}

export type DraftResult = { ok: true; value: unknown } | { ok: false; code: string; error: string };

let current: DraftTarget | null = null;
/** 新建会话时插件给的首条文本：输入框切到该会话时取走，只填不发 */
const pending = new Map<string, string>();

export function registerDraftTarget(target: DraftTarget): () => void {
  current = target;
  return () => {
    if (current === target) current = null;
  };
}

export function prefillDraft(key: string, text: string): void {
  if (current?.key === key && !current.busy()) {
    current.setText(text);
    current.focusAtEnd?.();
    return;
  }
  pending.set(key, text);
}

/** 设置页关掉、工作区不再 inert 之后，把已预填会话的光标放到末尾 */
export function focusDraftAtEnd(key: string): void {
  if (current?.key === key) current.focusAtEnd?.();
}

export function takePendingDraft(key: string): string | undefined {
  const text = pending.get(key);
  pending.delete(key);
  return text;
}

/** 草稿内容指纹：内容不变指纹不变，用作 replaceDraft 的乐观锁 */
export function draftRev(segments: readonly MentionSegment[]): string {
  const text = JSON.stringify(segments);
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return `${text.length.toString(36)}.${(hash >>> 0).toString(36)}`;
}

const fail = (code: string, error: string): DraftResult => ({ ok: false, code, error });
const MAX_LIVE_TOKEN_CHARS = 128;
const MAX_DRAFT_CHARS = 32 * 1024;

export function handleDraftRequest(req: DraftRequest): DraftResult {
  if (req.op === 'focusSession' || req.op === 'createSession')
    return fail('INVALID_ARGS', '不是草稿操作');
  const target = current;
  if (!target || target.key !== req.sessionId) return fail('NO_COMPOSER', '该会话的输入框不在前台');
  const segments = target.segments();
  const hasReferences = segments.some((segment) => segment.type !== 'text');
  if (req.op === 'readDraft') {
    const text = segments.map((segment) => (segment.type === 'text' ? segment.text : '')).join('');
    return {
      ok: true,
      value: { text, hasReferences, generation: target.key, rev: draftRev(segments) },
    };
  }
  if (req.op === 'setLiveText' || req.op === 'commitLiveText') {
    const token = req.payload.token;
    if (typeof token !== 'string' || token.length === 0 || token.length > MAX_LIVE_TOKEN_CHARS)
      return fail('INVALID_ARGS', 'token 不合法');
    const text = req.payload.text;
    if (req.op === 'setLiveText') {
      if (typeof text !== 'string' || text.length > MAX_DRAFT_CHARS)
        return fail('INVALID_ARGS', 'text 不合法或超过上限');
    } else if (text !== undefined && (typeof text !== 'string' || text.length > MAX_DRAFT_CHARS)) {
      return fail('INVALID_ARGS', 'text 不合法或超过上限');
    }
    if (target.busy()) return fail('DRAFT_BUSY', '输入框正在组字或已锁定');
    if (req.op === 'setLiveText') {
      if (!target.setLiveText) return fail('UNSUPPORTED', '当前输入框不支持流式更新');
      target.setLiveText(token, text as string);
      return { ok: true, value: { rev: draftRev(target.segments()) } };
    }
    if (!target.commitLiveText) return fail('UNSUPPORTED', '当前输入框不支持流式更新');
    target.commitLiveText(token, text as string | undefined);
    return { ok: true, value: { rev: draftRev(target.segments()) } };
  }
  const text = req.payload.text;
  if (typeof text !== 'string') return fail('INVALID_ARGS', 'text 必须是字符串');
  if (target.busy()) return fail('DRAFT_BUSY', '输入框正在组字或已锁定');
  if (req.op === 'insertText') {
    target.insertText(text);
    return { ok: true, value: { rev: draftRev(target.segments()) } };
  }
  if (hasReferences) return fail('DRAFT_HAS_REFERENCES', '草稿里有文件或会话引用，不能整体替换');
  const expected = req.payload.expect;
  if (expected !== undefined) {
    const record = typeof expected === 'object' && expected !== null ? expected : {};
    const { generation, rev } = record as { generation?: unknown; rev?: unknown };
    if (generation !== target.key || rev !== draftRev(segments))
      return fail('DRAFT_CHANGED', '草稿在读取之后被改过');
  }
  target.setText(text);
  return { ok: true, value: { rev: draftRev(target.segments()) } };
}
