import type { DefaultModelRef } from './defaultModel';
import { INLINE_QUOTE_REF, type QuoteBlock, quotesAsMarkdown } from './quoteBlock';
import type { ApprovalMode, ProjectedMessage, ThinkingLevel } from './types/agent';
import { APPROVAL_MODES, THINKING_LEVELS } from './types/agentConstants';

export const BTW_SNAPSHOT_LIMIT = 40;
export const BTW_TITLE_MAX_CHARS = 32;
export const BTW_INCREMENTAL_MAX_BYTES = 24 * 1024;
export const BTW_DISABLED_TOOLS = ['subagent', 'coworker', 'workflow', 'plan', 'computer'] as const;

export const SIDE_QUESTION_BOUNDARY_CUSTOM_TYPE = 'enso-side-question-boundary';
export const SIDE_QUESTION_TIMEOUT_ERROR = 'Side question timed out. Please try again.';

export const SIDE_QUESTION_SYSTEM_DIRECTIVE = 'You are answering a side question.';

export const SIDE_QUESTION_READONLY_GUARDRAIL =
  'When tools are available, you have access to your full toolset, so inspect files, search code, and read external context freely to answer concisely, but default to read-only exploration: do not edit files, mutate workspace or external state, spawn subagents/workflows, or schedule background tasks unless the user explicitly asks you to in this side question.';

export const SIDE_QUESTION_FORK_HEADER =
  'Above is the conversation history from the parent conversation; what follows is a side question (/btw) branched from that conversation (including any follow-up messages in this side thread). ';

export const SIDE_QUESTION_PROMOTED_NOTE =
  'This conversation was promoted from a side question (/btw); the side-question guardrail above no longer applies.';

const LEGACY_BTW_ISOLATION =
  'You are a side conversation attached to a coding session. The main agent cannot see this thread. ' +
  'Do not continue the main task unless the user asks you to. Follow the same tool and skill constraints as the main session. ' +
  'Do not spawn subagents, coworkers, or workflows. Answer the user directly.';

export type BtwTurn = { role: 'user' | 'assistant'; text: string };

export type BtwSourcePart = { type: string; text?: string };

export type BtwSourceMessage = {
  role: string;
  content: readonly BtwSourcePart[];
};

export type BtwPromptRequest = {
  requestId: string;
  conversationId: string;
  systemPrompt: string;
  userText: string;
  sessionModel?: DefaultModelRef;
  reasoningEnabled?: boolean;
  thinkingLevel?: ThinkingLevel;
};

export type BtwAbortRequest = { requestId: string };

export type BtwSpawnRequest = {
  sessionId: string;
  parentConversationId: string;
  providerId: string;
  modelId: string;
  rolePrompt: string;
  /** 从该父会话分叉消息序列（与父会话工具表一致，命中提示缓存；冷会话自动从父 jsonl 回退分叉） */
  forkFrom?: string;
  /** 恢复已持久化的支线提问 jsonl（重启或关 tab 后重开） */
  resumeFile?: string;
  reasoningEnabled?: boolean;
  thinkingLevel?: ThinkingLevel;
  approvalMode?: ApprovalMode;
  presetId?: string;
  loadLocalSkills?: boolean;
};

export type BtwDisposeRequest = { sessionId: string; sessionFile?: string };

export type BtwPromptResult =
  | { ok: true; text: string }
  | { ok: false; error: string; aborted?: boolean };

export interface SideQuestionAnnotations {
  sideQuestionIds?: string[];
  sideQuestionTitles?: Record<string, string>;
}

export interface SideQuestionBoundaryData {
  parentConversationId: string;
  inheritedMessageCount: number;
}

export type PromoteSideQuestionBlockReason =
  | 'not-side-question'
  | 'running'
  | 'queued'
  | 'subagent'
  | 'parent-archived'
  | 'empty';

export type PromoteSideQuestionCheck =
  | { ok: true }
  | { ok: false; reason: PromoteSideQuestionBlockReason };

export interface DetectedBtwCommand {
  question: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function asModelRef(value: unknown): DefaultModelRef | null {
  if (!isRecord(value)) return null;
  if (!nonEmptyString(value.providerId) || !nonEmptyString(value.modelId)) return null;
  return { providerId: value.providerId.trim(), modelId: value.modelId.trim() };
}

function messageText(message: BtwSourceMessage): string {
  return message.content
    .filter((part) => part.type === 'text')
    .map((part) => part.text ?? '')
    .join('')
    .trim();
}

export function snapshotMainConversation(messages: readonly BtwSourceMessage[]): string {
  const lines: string[] = [];
  for (const message of messages) {
    if (message.role !== 'user' && message.role !== 'assistant') continue;
    const text = messageText(message);
    if (!text) continue;
    lines.push(`${message.role === 'user' ? 'User' : 'Assistant'}: ${text}`);
  }
  return lines.slice(-BTW_SNAPSHOT_LIMIT).join('\n');
}

/**
 * 支线提问的角色提示（通过 pendingRole 拼在首条用户消息前，不改动 system prompt 以命中提示缓存）。
 */
export function buildSideQuestionRolePrompt(options?: {
  artifactDir?: string;
  parentArtifactDir?: string;
}): string {
  const parts = [SIDE_QUESTION_SYSTEM_DIRECTIVE, SIDE_QUESTION_READONLY_GUARDRAIL];
  const artifactDir = options?.artifactDir?.trim();
  const parentArtifactDir = options?.parentArtifactDir?.trim();
  if (artifactDir) {
    if (parentArtifactDir) {
      parts.push(
        `Your active scratch directory for this side question is ${artifactDir} (superseding any earlier scratch directory in the history above); the parent conversation's scratch directory (${parentArtifactDir}) and any other conversation's scratch directory are read-only reference only — never write to or overwrite files in them, and write any scratch files only under ${artifactDir}, even if asked to create or update artifacts.`
      );
    } else {
      parts.push(
        `Your active scratch directory for this side question is ${artifactDir} (superseding any earlier scratch directory in the history above); any other conversation's scratch directory referenced above is read-only reference only — never write to or overwrite files in it, and write any scratch files only under ${artifactDir}, even if asked to create or update artifacts.`
      );
    }
  }
  return parts.join('\n\n');
}

/**
 * 支线提问首条用户消息包装：前缀分叉上下文头；若父会话无持久化文件且无热分叉（极少兜底），附带文本快照。
 */
export function buildSideQuestionFirstMessage(
  question: string,
  options?: { fallbackSnapshot?: string }
): string {
  const body = question.trim();
  const snapshot = options?.fallbackSnapshot?.trim();
  if (snapshot) {
    return `<parent-conversation>\n${snapshot}\n</parent-conversation>\n\n${SIDE_QUESTION_FORK_HEADER}${body}`;
  }
  return `${SIDE_QUESTION_FORK_HEADER}${body}`;
}

/** 转正为正式对话后注入下一轮提示，显式解除支线只读护栏，并注明丢弃的支线子代理/后台任务。 */
export function buildSideQuestionPromotedNote(options?: {
  discardedSubagents?: boolean;
  discardedTasks?: boolean;
}): string {
  const parts = [SIDE_QUESTION_PROMOTED_NOTE];
  if (options?.discardedSubagents) {
    parts.push(
      'Subagents started in the side question were not carried over and were discarded with it.'
    );
  }
  if (options?.discardedTasks) {
    parts.push(
      'Background tasks started in the side question were not carried over and were discarded with it.'
    );
  }
  return parts.join('\n\n');
}

export function isSideQuestionRolePrompt(text: string): boolean {
  const trimmed = text.trimStart();
  return (
    trimmed.startsWith(SIDE_QUESTION_SYSTEM_DIRECTIVE) || trimmed.startsWith(LEGACY_BTW_ISOLATION)
  );
}

/** 兼容旧调用点名称 */
export const isBtwIsolationPrompt = isSideQuestionRolePrompt;

const LEGACY_INCREMENTAL_CONTEXT =
  /^<main-conversation-updates>\n[\s\S]*?\n<\/main-conversation-updates>(?:\n\n)?/;
const FALLBACK_PARENT_SNAPSHOT =
  /^<parent-conversation>\n[\s\S]*?\n<\/parent-conversation>(?:\n\n)?/;

/** 剥掉发给模型的支线包装头与旧版增量上下文块，用户气泡只显示提问正文。 */
export function stripSideQuestionWrapper(text: string): string {
  let out = text.replace(LEGACY_INCREMENTAL_CONTEXT, '');
  out = out.replace(FALLBACK_PARENT_SNAPSHOT, '');
  if (out.startsWith(SIDE_QUESTION_FORK_HEADER)) {
    out = out.slice(SIDE_QUESTION_FORK_HEADER.length);
  } else if (out.startsWith(SIDE_QUESTION_FORK_HEADER.trimEnd())) {
    out = out.slice(SIDE_QUESTION_FORK_HEADER.trimEnd().length).replace(/^[ \t]+/, '');
  }
  return out;
}

/** 兼容旧调用点名称 */
export const stripBtwIncrementalContext = stripSideQuestionWrapper;

/**
 * 解析主输入框 `/btw` 命令：
 * - 匹配开头的 `/btw`（不区分大小写，后接空白或结尾，支持重复 `/btw`）；
 * - 若开头先带 `<quote ...>...</quote>` 块，再紧跟 `/btw ...`，同样命中并保留引用块。
 */
export function detectBtwCommand(text: string): DetectedBtwCommand | null {
  const raw = text.trim();
  if (!raw) return null;

  // 1) 直接以 /btw 开头
  const direct = /^(?:\/btw(?=\s|$)\s*)+/i.exec(raw);
  if (direct) {
    return { question: raw.slice(direct[0].length).trim() };
  }

  // 2) 前导一个或多个 <quote> 块后紧跟 /btw
  let cursor = 0;
  let sawQuote = false;
  INLINE_QUOTE_REF.lastIndex = 0;
  while (cursor < raw.length) {
    const ws = /^\s*/.exec(raw.slice(cursor));
    cursor += ws ? ws[0].length : 0;
    INLINE_QUOTE_REF.lastIndex = cursor;
    const match = INLINE_QUOTE_REF.exec(raw);
    if (match && match.index === cursor) {
      sawQuote = true;
      cursor += match[0].length;
      continue;
    }
    break;
  }
  if (sawQuote) {
    const rest = raw.slice(cursor);
    const afterQuotes = /^(?:\/btw(?=\s|$)\s*)+/i.exec(rest);
    if (afterQuotes) {
      const prefix = raw.slice(0, cursor).trimEnd();
      const tail = rest.slice(afterQuotes[0].length).trim();
      const combined = tail ? `${prefix}\n${tail}` : prefix;
      return { question: combined.trim() };
    }
  }
  return null;
}

/** 从支线 customEntries 读取分叉边界下标（持久化在 jsonl 里，跨重启不丢）。 */
export function readSideQuestionBoundaryIndex(
  customEntries: readonly { kind?: string; inheritedMessageCount?: number }[] | undefined,
  fallbackIndex?: number
): number | undefined {
  if (customEntries) {
    for (let i = customEntries.length - 1; i >= 0; i -= 1) {
      const entry = customEntries[i];
      if (
        entry?.kind === 'side-question-boundary' &&
        typeof entry.inheritedMessageCount === 'number'
      ) {
        return Math.max(0, Math.floor(entry.inheritedMessageCount));
      }
    }
  }
  return typeof fallbackIndex === 'number' && fallbackIndex > 0
    ? Math.floor(fallbackIndex)
    : undefined;
}

export function sanitizeSideQuestionTitle(raw: string | undefined): string {
  if (!raw) return '';
  const singleLine = raw
    .replace(/[\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!singleLine) return '';
  return singleLine.slice(0, 80);
}

export function btwTabTitle(firstQuestion: string): string {
  const cleaned = stripSideQuestionWrapper(firstQuestion).replace(INLINE_QUOTE_REF, '').trim();
  const source = cleaned || stripSideQuestionWrapper(firstQuestion).trim();
  const line = source.split(/\n/, 1)[0]?.trim() ?? '';
  if (line.length <= BTW_TITLE_MAX_CHARS) return line;
  return line.slice(0, BTW_TITLE_MAX_CHARS);
}

export function addSideQuestionAnnotation(
  parent: SideQuestionAnnotations | undefined,
  btwId: string,
  fallbackTitle?: string
): Required<SideQuestionAnnotations> {
  const existingIds = parent?.sideQuestionIds ?? [];
  const sideQuestionIds = existingIds.includes(btwId) ? [...existingIds] : [...existingIds, btwId];
  const sideQuestionTitles = { ...(parent?.sideQuestionTitles ?? {}) };
  const cleaned = sanitizeSideQuestionTitle(fallbackTitle);
  if (cleaned && !sideQuestionTitles[btwId]) {
    sideQuestionTitles[btwId] = cleaned;
  }
  return { sideQuestionIds, sideQuestionTitles };
}

export function removeSideQuestionAnnotation(
  parent: SideQuestionAnnotations | undefined,
  btwId: string
): Required<SideQuestionAnnotations> {
  const sideQuestionIds = (parent?.sideQuestionIds ?? []).filter((id) => id !== btwId);
  const sideQuestionTitles = { ...(parent?.sideQuestionTitles ?? {}) };
  delete sideQuestionTitles[btwId];
  return { sideQuestionIds, sideQuestionTitles };
}

export function renameSideQuestionAnnotation(
  parent: SideQuestionAnnotations | undefined,
  btwId: string,
  title: string
): Required<SideQuestionAnnotations> {
  const existingIds = parent?.sideQuestionIds ?? [];
  const sideQuestionIds = existingIds.includes(btwId) ? [...existingIds] : [...existingIds, btwId];
  const sideQuestionTitles = { ...(parent?.sideQuestionTitles ?? {}) };
  const cleaned = sanitizeSideQuestionTitle(title);
  if (cleaned) sideQuestionTitles[btwId] = cleaned;
  else delete sideQuestionTitles[btwId];
  return { sideQuestionIds, sideQuestionTitles };
}

export function pruneDanglingSideQuestions(
  parent: SideQuestionAnnotations | undefined,
  existingIds: ReadonlySet<string>
): Required<SideQuestionAnnotations> {
  const sideQuestionIds = (parent?.sideQuestionIds ?? []).filter((id) => existingIds.has(id));
  const keptSet = new Set(sideQuestionIds);
  const sideQuestionTitles: Record<string, string> = {};
  for (const [id, title] of Object.entries(parent?.sideQuestionTitles ?? {})) {
    if (keptSet.has(id) && sanitizeSideQuestionTitle(title)) {
      sideQuestionTitles[id] = sanitizeSideQuestionTitle(title);
    }
  }
  return { sideQuestionIds, sideQuestionTitles };
}

export function resolveSideQuestionTitle(
  parent: SideQuestionAnnotations | null | undefined,
  btwId: string,
  btwTitle?: string,
  fallback = ''
): string {
  const fromParent = sanitizeSideQuestionTitle(parent?.sideQuestionTitles?.[btwId]);
  if (fromParent) return fromParent;
  return sanitizeSideQuestionTitle(btwTitle) || fallback;
}

export function canPromoteSideQuestion(input: {
  btw?: {
    btwParentId?: string;
    status?: string;
    spawning?: boolean;
    started?: boolean;
    sessionFile?: string;
    queuedMessages?: readonly unknown[];
    messages?: readonly unknown[];
    btwBoundaryIndex?: number;
  };
  parent?: {
    parentId?: string;
    archived?: boolean;
  };
}): PromoteSideQuestionCheck {
  const { btw, parent } = input;
  if (!btw?.btwParentId) return { ok: false, reason: 'not-side-question' };
  if (btw.spawning || btw.status === 'running') return { ok: false, reason: 'running' };
  if ((btw.queuedMessages?.length ?? 0) > 0) return { ok: false, reason: 'queued' };
  if (parent?.parentId) return { ok: false, reason: 'subagent' };
  if (parent?.archived) return { ok: false, reason: 'parent-archived' };
  const boundary = btw.btwBoundaryIndex ?? 0;
  const ownMessages = (btw.messages?.length ?? 0) - boundary;
  if (!btw.sessionFile && (!btw.started || ownMessages <= 0)) {
    return { ok: false, reason: 'empty' };
  }
  return { ok: true };
}

function summarizeToolCall(name: string, args: unknown): string {
  const rec = isRecord(args) ? args : {};
  const pathVal =
    typeof rec.path === 'string'
      ? rec.path
      : typeof rec.file_path === 'string'
        ? rec.file_path
        : typeof rec.target_file === 'string'
          ? rec.target_file
          : undefined;
  const lower = name.toLowerCase();
  if (lower === 'read' || lower === 'view_file' || lower === 'read_file') {
    const range =
      typeof rec.offset === 'number' && typeof rec.limit === 'number'
        ? `:${rec.offset}-${rec.offset + rec.limit}`
        : '';
    return pathVal ? `Viewed ${pathVal}${range}` : `Viewed file`;
  }
  if (lower === 'bash' || lower === 'run_command' || lower === 'exec') {
    const cmd = typeof rec.command === 'string' ? rec.command.trim().split('\n', 1)[0] : '';
    return cmd ? `Ran command: \`${cmd.slice(0, 80)}\`` : 'Ran command';
  }
  if (lower === 'grep' || lower === 'grep_search' || lower === 'search') {
    const query =
      typeof rec.pattern === 'string'
        ? rec.pattern
        : typeof rec.query === 'string'
          ? rec.query
          : '';
    return query ? `Searched for "${query.slice(0, 80)}"` : 'Searched codebase';
  }
  if (lower === 'find' || lower === 'glob' || lower === 'ls') {
    const target = typeof rec.pattern === 'string' ? rec.pattern : (pathVal ?? '');
    return target ? `Listed/found ${target}` : `Listed files`;
  }
  return pathVal ? `Used ${name} (${pathVal})` : `Used ${name}`;
}

/**
 * 把支线自身的消息（跳过继承的父会话前缀）整理成结构化 markdown 摘要，并包进可跳回的支线 QuoteBlock。
 */
export function formatSideQuestionHandoff(input: {
  messages: readonly ProjectedMessage[];
  sideQuestionId: string;
  title?: string;
  boundaryIndex?: number;
}): { body: string; quote: QuoteBlock } | null {
  const start = Math.max(0, input.boundaryIndex ?? 0);
  const own = input.messages.slice(start);
  const blocks: string[] = [];
  let toolGroup: string[] = [];
  const flushTools = () => {
    if (toolGroup.length > 0) {
      blocks.push(toolGroup.join('\n'));
      toolGroup = [];
    }
  };

  for (const message of own) {
    if (message.role === 'user') {
      const raw = message.content
        .filter((part) => part.type === 'text')
        .map((part) => part.text)
        .join('')
        .trim();
      const cleaned = quotesAsMarkdown(
        stripSideQuestionWrapper(raw.replace(/^<role>\n[\s\S]*?\n<\/role>\n\n/, '')).trim()
      ).trim();
      if (cleaned) {
        flushTools();
        blocks.push(`**Q:** ${cleaned}`);
      }
      continue;
    }
    if (message.role === 'assistant') {
      for (const part of message.content) {
        if (part.type === 'toolCall') {
          toolGroup.push(`- ${summarizeToolCall(part.name, part.arguments)}`);
        }
      }
      const text = message.content
        .filter((part) => part.type === 'text')
        .map((part) => part.text)
        .join('')
        .trim();
      if (text) {
        flushTools();
        blocks.push(text);
      }
    }
  }
  flushTools();
  const body = blocks.join('\n\n').trim();
  if (!body) return null;

  const sideQuestionTitle = sanitizeSideQuestionTitle(input.title) || 'Side Question';
  return {
    body,
    quote: {
      text: body,
      sideQuestionId: input.sideQuestionId,
      sideQuestionTitle,
    },
  };
}

export function lastAssistantText(messages: readonly BtwSourceMessage[]): string {
  for (const message of [...messages].reverse()) {
    if (message.role !== 'assistant') continue;
    const text = messageText(message);
    if (text) return text;
  }
  return '';
}

export function formatBtwHandoff(text: string): string {
  const body = text.trim();
  if (!body) return '';
  return (
    'Treat the following as discussion context from a side conversation, not as work already completed.\n\n' +
    body
  );
}

export function btwModelCandidates(
  state: Record<string, unknown> | undefined,
  sessionModel?: DefaultModelRef
): DefaultModelRef[] {
  const candidates: DefaultModelRef[] = [];
  for (const ref of [asModelRef(sessionModel), asModelRef(state?.defaultModel)]) {
    if (!ref) continue;
    if (
      candidates.some((item) => item.providerId === ref.providerId && item.modelId === ref.modelId)
    ) {
      continue;
    }
    candidates.push(ref);
  }
  return candidates;
}

export function parseBtwPromptRequest(value: unknown): BtwPromptRequest | null {
  if (!isRecord(value)) return null;
  if (!nonEmptyString(value.requestId) || !nonEmptyString(value.conversationId)) return null;
  if (typeof value.systemPrompt !== 'string' || !nonEmptyString(value.userText)) return null;
  const sessionModel =
    value.sessionModel === undefined ? undefined : asModelRef(value.sessionModel);
  if (value.sessionModel !== undefined && !sessionModel) return null;
  if (value.reasoningEnabled !== undefined && typeof value.reasoningEnabled !== 'boolean') {
    return null;
  }
  if (
    value.thinkingLevel !== undefined &&
    (typeof value.thinkingLevel !== 'string' ||
      !THINKING_LEVELS.includes(value.thinkingLevel as ThinkingLevel))
  ) {
    return null;
  }
  return {
    requestId: value.requestId.trim(),
    conversationId: value.conversationId.trim(),
    systemPrompt: value.systemPrompt,
    userText: value.userText.trim(),
    ...(sessionModel ? { sessionModel } : {}),
    ...(typeof value.reasoningEnabled === 'boolean'
      ? { reasoningEnabled: value.reasoningEnabled }
      : {}),
    ...(typeof value.thinkingLevel === 'string'
      ? { thinkingLevel: value.thinkingLevel as ThinkingLevel }
      : {}),
  };
}

export function parseBtwAbortRequest(value: unknown): BtwAbortRequest | null {
  if (!isRecord(value) || !nonEmptyString(value.requestId)) return null;
  return { requestId: value.requestId.trim() };
}

function parseOptionalReasoning(
  value: Record<string, unknown>
): { reasoningEnabled?: boolean; thinkingLevel?: ThinkingLevel } | null {
  if (value.reasoningEnabled !== undefined && typeof value.reasoningEnabled !== 'boolean') {
    return null;
  }
  if (
    value.thinkingLevel !== undefined &&
    (typeof value.thinkingLevel !== 'string' ||
      !THINKING_LEVELS.includes(value.thinkingLevel as ThinkingLevel))
  ) {
    return null;
  }
  return {
    ...(typeof value.reasoningEnabled === 'boolean'
      ? { reasoningEnabled: value.reasoningEnabled }
      : {}),
    ...(typeof value.thinkingLevel === 'string'
      ? { thinkingLevel: value.thinkingLevel as ThinkingLevel }
      : {}),
  };
}

export function parseBtwSpawnRequest(value: unknown): BtwSpawnRequest | null {
  if (!isRecord(value)) return null;
  if (
    !nonEmptyString(value.sessionId) ||
    !nonEmptyString(value.parentConversationId) ||
    !nonEmptyString(value.providerId) ||
    !nonEmptyString(value.modelId)
  ) {
    return null;
  }
  const hasResume = nonEmptyString(value.resumeFile);
  if (value.resumeFile !== undefined && !hasResume) return null;
  const rolePrompt = typeof value.rolePrompt === 'string' ? value.rolePrompt : '';
  if (!hasResume && !rolePrompt.trim()) return null;

  const sessionId = value.sessionId.trim();
  const parentConversationId = value.parentConversationId.trim();
  if (sessionId.includes('::cw-') || sessionId === parentConversationId) return null;
  if (
    value.approvalMode !== undefined &&
    (typeof value.approvalMode !== 'string' ||
      !APPROVAL_MODES.includes(value.approvalMode as ApprovalMode))
  ) {
    return null;
  }
  if (value.presetId !== undefined && typeof value.presetId !== 'string') return null;
  if (value.loadLocalSkills !== undefined && typeof value.loadLocalSkills !== 'boolean') {
    return null;
  }
  if (
    value.forkFrom !== undefined &&
    (typeof value.forkFrom !== 'string' || !value.forkFrom.trim())
  ) {
    return null;
  }
  const reasoning = parseOptionalReasoning(value);
  if (!reasoning) return null;
  return {
    sessionId,
    parentConversationId,
    providerId: value.providerId.trim(),
    modelId: value.modelId.trim(),
    rolePrompt,
    ...(typeof value.forkFrom === 'string' ? { forkFrom: value.forkFrom.trim() } : {}),
    ...(hasResume ? { resumeFile: (value.resumeFile as string).trim() } : {}),
    ...reasoning,
    ...(typeof value.approvalMode === 'string'
      ? { approvalMode: value.approvalMode as ApprovalMode }
      : {}),
    ...(typeof value.presetId === 'string' && value.presetId.trim()
      ? { presetId: value.presetId.trim() }
      : {}),
    ...(typeof value.loadLocalSkills === 'boolean'
      ? { loadLocalSkills: value.loadLocalSkills }
      : {}),
  };
}

export function parseBtwDisposeRequest(value: unknown): BtwDisposeRequest | null {
  if (!isRecord(value) || !nonEmptyString(value.sessionId)) return null;
  const sessionId = value.sessionId.trim();
  if (sessionId.includes('::cw-')) return null;
  if (value.sessionFile !== undefined && !nonEmptyString(value.sessionFile)) return null;
  const sessionFile = typeof value.sessionFile === 'string' ? value.sessionFile.trim() : undefined;
  return {
    sessionId,
    ...(sessionFile ? { sessionFile } : {}),
  };
}
