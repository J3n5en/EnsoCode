/**
 * 秘书会话抽取：source-registry → 各代会话文件 → 活跃分支 → 入站回合（InboundTurn）。
 * 只读本地文件，不调模型。单个会话/文件失败只计数，不阻断整体。
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { splitInjectedBlocks } from '@shared/secretary/injectedBlocks';
import {
  calledSilenceTurn,
  isSilentMarker,
  messageText,
  TURN_DISCARD_TOOL,
  turnRequestedSilence,
} from '@shared/secretary/silence';
import { isSecretaryOp, secretaryRequestKey } from '@shared/secretary/tools';
import { turnsCachePath } from './paths';
import type {
  InboundEvent,
  InboundEventTag,
  InboundTurn,
  Reaction,
  Step,
  ToolCall,
  TurnOrigin,
} from './types';

export const PLUGIN_MESSAGE_TYPE = 'enso-plugin-message';

type Json = Record<string, unknown>;

function isRecord(value: unknown): value is Json {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function str(value: unknown): string | null {
  return typeof value === 'string' && value ? value : null;
}

function num(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

// ---------------------------------------------------------------------------
// 来源定位：source-registry.json
// ---------------------------------------------------------------------------

export interface SessionFileRef {
  generation: number;
  path: string;
}

export interface ConversationSource {
  member: string;
  conversationId: string;
  projectId: string;
  /** 分叉来源会话 id；registry 里是 {conversationId, entryId} 对象，也兼容旧的字符串写法 */
  forkedFrom: string | null;
  files: SessionFileRef[];
}

export interface DiscoverStats {
  secretaryProjects: number;
  conversations: number;
  files: number;
  missingFiles: number;
  noSessionFile: number;
  errors: string[];
}

/** 秘书工作区路径 → 成员：secretary/workspace = default，secretary/members/<id>/workspace = <id> */
export function memberFromWorkspace(canonicalPath: string): string {
  const match = /[\\/]secretary[\\/]members[\\/]([^\\/]+)[\\/]workspace[\\/]?$/.exec(canonicalPath);
  return match?.[1] ?? 'default';
}

/** registry 的 forkedFrom：对象 {conversationId, entryId} 或字符串 → 来源会话 id */
export function forkParentId(value: unknown): string | null {
  if (isRecord(value)) return str(value.conversationId);
  return str(value);
}

export function discoverConversations(appData: string): {
  conversations: ConversationSource[];
  stats: DiscoverStats;
} {
  const stats: DiscoverStats = {
    secretaryProjects: 0,
    conversations: 0,
    files: 0,
    missingFiles: 0,
    noSessionFile: 0,
    errors: [],
  };
  const registryFile = path.join(appData, 'agent', 'source-registry.json');
  let registry: unknown;
  try {
    registry = JSON.parse(fs.readFileSync(registryFile, 'utf8'));
  } catch (error) {
    stats.errors.push(`registry: ${(error as Error).message}`);
    return { conversations: [], stats };
  }
  const projects = isRecord(registry) && Array.isArray(registry.projects) ? registry.projects : [];
  const convs =
    isRecord(registry) && Array.isArray(registry.conversations) ? registry.conversations : [];
  const members = new Map<string, string>();
  for (const project of projects) {
    if (!isRecord(project) || project.kind !== 'secretary') continue;
    const id = str(project.projectId);
    if (!id) continue;
    members.set(id, memberFromWorkspace(str(project.canonicalPath) ?? ''));
  }
  stats.secretaryProjects = members.size;

  const conversations: ConversationSource[] = [];
  for (const conv of convs) {
    try {
      if (!isRecord(conv)) continue;
      const projectId = str(conv.projectId);
      const member = projectId ? members.get(projectId) : undefined;
      const conversationId = str(conv.conversationId);
      if (!member || !projectId || !conversationId) continue;
      stats.conversations += 1;
      const previous = Array.isArray(conv.previousSessionFiles)
        ? conv.previousSessionFiles.filter((file): file is string => typeof file === 'string')
        : [];
      const current = str(conv.sessionFile);
      if (!current && previous.length === 0) {
        stats.noSessionFile += 1;
        continue;
      }
      const ordered = [...previous, ...(current ? [current] : [])];
      const files: SessionFileRef[] = [];
      const seen = new Set<string>();
      ordered.forEach((file, generation) => {
        if (seen.has(file)) return;
        seen.add(file);
        if (!fs.existsSync(file)) {
          stats.missingFiles += 1;
          return;
        }
        files.push({ generation, path: file });
      });
      stats.files += files.length;
      conversations.push({
        member,
        conversationId,
        projectId,
        forkedFrom: forkParentId(conv.forkedFrom),
        files,
      });
    } catch (error) {
      stats.errors.push(`conversation: ${(error as Error).message}`);
    }
  }
  return { conversations, stats };
}

// ---------------------------------------------------------------------------
// 格式读取：jsonl → 活跃分支
// ---------------------------------------------------------------------------

export interface ActiveBranch {
  entries: Json[];
  /** 无法解析或不是对象的非空行 */
  badLines: number;
}

/** 沿 id/parentId 从最后一条带 id 的记录回溯（与 historySearch 一致）；没有 id 时整份按顺序返回。 */
export function parseActiveBranch(text: string): ActiveBranch {
  const all: Json[] = [];
  let badLines = 0;
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (isRecord(parsed)) all.push(parsed);
      else badLines += 1;
    } catch {
      badLines += 1;
    }
  }
  const byId = new Map<string, Json>();
  let lastId: string | undefined;
  for (const entry of all) {
    const id = str(entry.id);
    if (!id) continue;
    byId.set(id, entry);
    lastId = id;
  }
  if (!lastId) return { entries: all, badLines };
  const chain: Json[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined = lastId;
  while (cursor && !seen.has(cursor)) {
    seen.add(cursor);
    const node = byId.get(cursor);
    if (!node) break;
    chain.push(node);
    cursor = str(node.parentId) ?? undefined;
  }
  chain.reverse();
  return { entries: chain, badLines };
}

export function loadActiveBranch(file: string): ActiveBranch {
  return parseActiveBranch(fs.readFileSync(file, 'utf8'));
}

// ---------------------------------------------------------------------------
// 事件解析
// ---------------------------------------------------------------------------

const ITEM_HEAD = /^- \[([a-z][a-z_-]*)((?:\s[^\]]*)?)\]\s?(.*)$/;
const UNTRUSTED_OPEN = /<untrusted-content[\s>]/g;
const UNTRUSTED_CLOSE = /<\/untrusted-content>/g;
const HOST_VERIFIED = /^\s*核验：/;

function blockBody(raw: string): string {
  return raw.replace(/^<[a-z-]+>\n?/, '').replace(/\n?<\/[a-z-]+>$/, '');
}

function attrSession(attrs: string): string | null {
  return /(?:^|\s)session:([^\]\s]+)/.exec(attrs)?.[1] ?? null;
}

/**
 * 秘书注入块里的逐条事件（formatSessionUpdates 的 `- [kind session:X] head` 及其后续行）。
 * 不可信正文里的行不能开新条目；条目外（宿主写的）「核验：」行记为 hostVerified。
 */
export function parseBlockItems(
  body: string,
  tag: InboundEventTag,
  fallbackKind: string
): InboundEvent[] {
  const events: InboundEvent[] = [];
  let current: InboundEvent | null = null;
  const bodyLines: string[] = [];
  const flush = () => {
    if (!current) return;
    current.body = bodyLines.join('\n');
    events.push(current);
    bodyLines.length = 0;
  };
  let depth = 0;
  for (const line of body.split('\n')) {
    const head = depth === 0 ? ITEM_HEAD.exec(line) : null;
    if (head) {
      flush();
      const rawKind = head[1] ?? fallbackKind;
      current = {
        tag,
        kind: rawKind === 'from' ? 'peer-message' : rawKind,
        session: attrSession(head[2] ?? ''),
        head: head[3] ?? '',
        body: '',
        pluginId: null,
        hostVerified: false,
      };
    } else if (current) {
      if (depth === 0 && HOST_VERIFIED.test(line)) current.hostVerified = true;
      bodyLines.push(line);
    }
    depth += (line.match(UNTRUSTED_OPEN)?.length ?? 0) - (line.match(UNTRUSTED_CLOSE)?.length ?? 0);
    if (depth < 0) depth = 0;
  }
  flush();
  if (events.length === 0 && body.trim()) {
    events.push({
      tag,
      kind: fallbackKind,
      session: null,
      head: body.trim().split('\n')[0] ?? '',
      body,
      pluginId: null,
      hostVerified: body.split('\n').some((line) => HOST_VERIFIED.test(line)),
    });
  }
  return events;
}

export interface UserTextAnalysis {
  origin: Exclude<TurnOrigin, 'plugin-owner' | 'plugin-system'>;
  events: InboundEvent[];
}

const OTHER_INJECTED_TAGS = 'skill|goal-continuation|unattended|quote|background-tasks-wrap-up';
const USER_OTHER_PREFIX = new RegExp(`^<(${OTHER_INJECTED_TAGS})\\b`);
const OTHER_INJECTED_BLOCK = new RegExp(`<(${OTHER_INJECTED_TAGS})\\b[^>]*>[\\s\\S]*?</\\1>`, 'g');

/**
 * role:user 正文：拆注入块（复用 splitInjectedBlocks）并判 origin。
 * 去掉所有注入块（秘书块与 quote/skill/unattended 等）后还有正文 = 用户手打（typed / channel-user）；
 * 只剩秘书块 = system；只有其他注入块 = user-other。
 */
export function analyzeUserText(text: string): UserTextAnalysis {
  const segments = splitInjectedBlocks(text);
  const events: InboundEvent[] = [];
  let typedText = '';
  let hasSecretaryBlock = false;
  for (const segment of segments ?? [{ kind: 'text' as const, text }]) {
    switch (segment.kind) {
      case 'text':
        typedText += segment.text;
        break;
      case 'updates':
        hasSecretaryBlock = true;
        events.push(...parseBlockItems(blockBody(segment.raw), 'session-updates', 'update'));
        break;
      case 'schedule':
        hasSecretaryBlock = true;
        events.push(...parseBlockItems(blockBody(segment.raw), 'secretary-schedule', 'schedule'));
        break;
      case 'todo':
        hasSecretaryBlock = true;
        events.push(...parseBlockItems(blockBody(segment.raw), 'secretary-todo', 'todo'));
        break;
      case 'trigger':
        hasSecretaryBlock = true;
        events.push(...parseBlockItems(blockBody(segment.raw), 'secretary-trigger', 'trigger'));
        break;
      case 'generation':
        if (segment.step === 'flush') {
          hasSecretaryBlock = true;
          events.push({
            tag: 'secretary-flush',
            kind: 'flush',
            session: null,
            head: '',
            body: segment.body,
            pluginId: null,
            hostVerified: false,
          });
        }
        break;
      case 'notice':
        if (segment.tag === 'secretary-message') {
          hasSecretaryBlock = true;
          events.push(...parseBlockItems(segment.body, 'secretary-message', 'peer-message'));
        }
        break;
      default:
        break;
    }
  }
  const otherBlocks = OTHER_INJECTED_BLOCK.test(typedText);
  OTHER_INJECTED_BLOCK.lastIndex = 0;
  const typed = typedText.replace(OTHER_INJECTED_BLOCK, '').trim();
  let origin: UserTextAnalysis['origin'];
  if (!typed && (segments || otherBlocks)) origin = hasSecretaryBlock ? 'system' : 'user-other';
  else if (typed.startsWith('[来自 ')) origin = 'channel-user';
  // 没闭合的注入块（截断）无法区分手打部分，保守归 user-other
  else if (USER_OTHER_PREFIX.test(typed)) origin = 'user-other';
  else origin = 'typed';
  return { origin, events };
}

const GITHUB_KIND_PRIORITY = [
  'ci_failed',
  'issue_opened',
  'mention',
  'pr_ready',
  'pr_merged_closed',
] as const;
const GITHUB_ITEM = /^\s*- /;
const GITHUB_BACKLOG = /^\s*- 积压 \d+ 条/;
// " · pr_ready · "、" · pr_merged_closed, mention · "、" · ci_failed（failure） · "
const GITHUB_KINDS = / · ([a-z_]+(?:, [a-z_]+)*)(?:（[^）]*）)?(?: · |$)/;
const POLL_FAILED = /轮询(?:连续)?失败/;

function pluginKind(pluginId: string | null): string {
  if (!pluginId) return 'plugin';
  if (pluginId === 'enso.telegram' || pluginId === 'enso.tgclient') return 'telegram';
  if (pluginId === 'enso.github') return 'github';
  return pluginId.replace(/^enso\./, '');
}

/** GitHub 一行里的多个 kind（如 "pr_merged_closed, mention"）按优先级取一个，原行留在 head/body。 */
export function githubLineKind(line: string): string {
  if (POLL_FAILED.test(line)) return 'poll-failed';
  const kinds = GITHUB_KINDS.exec(line)?.[1]?.split(', ') ?? [];
  const picked = GITHUB_KIND_PRIORITY.find((kind) => kinds.includes(kind));
  return picked ?? kinds[0] ?? 'github';
}

function stripUntrustedTags(text: string): string {
  return text
    .replace(/<\\?\/?\\?untrusted-content[^>]*>/g, '')
    .replace(/<\\\/untrusted-content>/g, '')
    .trim();
}

/** 插件投递（custom_message enso-plugin-message）→ 事件。GitHub 一条动态一个事件，其余整条一个事件。 */
export function parsePluginEvents(pluginId: string | null, text: string): InboundEvent[] {
  const kind = pluginKind(pluginId);
  const hostVerified = text.split('\n').some((line) => HOST_VERIFIED.test(line));
  if (kind === 'github') {
    const events: InboundEvent[] = [];
    for (const line of text.split('\n')) {
      if (!GITHUB_ITEM.test(line) || GITHUB_BACKLOG.test(line)) continue;
      const head = stripUntrustedTags(line.replace(GITHUB_ITEM, ''));
      events.push({
        tag: 'plugin',
        kind: githubLineKind(line),
        session: null,
        head,
        body: head,
        pluginId,
        hostVerified,
      });
    }
    if (events.length > 0) return events;
  }
  const body = stripUntrustedTags(text);
  const head =
    body
      .split('\n')
      .map((line) => line.trim())
      .find(Boolean) ?? '';
  return [
    {
      tag: 'plugin',
      kind: POLL_FAILED.test(text) ? 'poll-failed' : kind,
      session: null,
      head,
      body,
      pluginId,
      hostVerified,
    },
  ];
}

function parseRole(value: unknown): 'owner' | 'external' | null {
  return value === 'owner' || value === 'external' ? value : null;
}

/** 插件 details.role / details.origin，退回正文第一个 role="..." 属性 */
export function pluginRole(details: unknown, text: string): 'owner' | 'external' | null {
  if (isRecord(details)) {
    const fromDetails = parseRole(details.role) ?? parseRole(details.origin);
    if (fromDetails) return fromDetails;
  }
  return parseRole(/<untrusted-content[^>]*\srole="([a-z]+)"/.exec(text)?.[1]);
}

// ---------------------------------------------------------------------------
// 回合组装
// ---------------------------------------------------------------------------

export interface TurnContext {
  member: string;
  conversationId: string;
  generation: number;
  sessionFile: string;
}

export function entryTimestamp(entry: Json): number {
  const message = entry.message;
  if (isRecord(message) && typeof message.timestamp === 'number') return message.timestamp;
  if (typeof entry.timestamp === 'number') return entry.timestamp;
  if (typeof entry.timestamp === 'string') {
    const parsed = Date.parse(entry.timestamp);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return 0;
}

function toolResultText(message: Json): string {
  return messageText(message as { content?: unknown });
}

function emptyTurn(
  ctx: TurnContext,
  entryId: string,
  tsMs: number,
  rawText: string,
  origin: TurnOrigin,
  role: InboundTurn['role'],
  pluginId: string | null,
  events: InboundEvent[]
): InboundTurn {
  return {
    key: `${ctx.member}:${ctx.conversationId}:${entryId}`,
    member: ctx.member,
    conversationId: ctx.conversationId,
    generation: ctx.generation,
    sessionFile: ctx.sessionFile,
    entryId,
    tsMs,
    endMs: tsMs,
    durationMs: 0,
    origin,
    role,
    pluginId,
    rawText,
    events,
    steps: [],
    finalText: '',
    reaction: 'none',
    silence: false,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, calls: 0 },
    model: null,
    forkDuplicate: false,
  };
}

/** 喂给宿主 turnRequestedSilence 的本回合消息（入站 + 助手 + 工具结果），形状同 supervisor 的 managed.messages */
type HostMessage = Parameters<typeof turnRequestedSilence>[0][number];

/**
 * silence = 秘书请求了静默（原始行为）；reaction = 用户实际看到的效果，静默与否按宿主
 * turnRequestedSilence 判：用户手打的回合即使调了 silence_turn 也照常通知，有正文就是 speak。
 */
function finishTurn(turn: InboundTurn, hostMessages: readonly HostMessage[]): void {
  const texts = turn.steps.filter(
    (step): step is Extract<Step, { type: 'text' }> => step.type === 'text'
  );
  turn.finalText = texts.at(-1)?.text ?? '';
  turn.durationMs = Math.max(0, turn.endMs - turn.tsMs);
  let reaction: Reaction = 'none';
  if (turn.silence && turnRequestedSilence(hostMessages)) reaction = 'silence';
  else if (turn.finalText) reaction = 'speak';
  else if (turn.steps.some((step) => step.type === 'tool')) reaction = 'tools-only';
  turn.reaction = reaction;
}

/** 活跃分支 → 入站回合。入站 = role:user 消息或插件投递 custom_message；下一条入站前的助手/工具结果都归本回合。 */
export function extractTurns(entries: readonly Json[], ctx: TurnContext): InboundTurn[] {
  const turns: InboundTurn[] = [];
  let current: InboundTurn | null = null;
  let calls = new Map<string, ToolCall>();
  let hostMessages: HostMessage[] = [];
  entries.forEach((entry, index) => {
    const entryId = str(entry.id) ?? `line-${index}`;
    const ts = entryTimestamp(entry);
    const message = isRecord(entry.message) ? entry.message : null;

    if (entry.type === 'message' && message?.role === 'user') {
      if (current) finishTurn(current, hostMessages);
      const rawText = messageText(message as { content?: unknown });
      const { origin, events } = analyzeUserText(rawText);
      current = emptyTurn(ctx, entryId, ts, rawText, origin, null, null, events);
      turns.push(current);
      calls = new Map();
      hostMessages = [message as HostMessage];
      return;
    }
    if (entry.type === 'custom_message' && entry.customType === PLUGIN_MESSAGE_TYPE) {
      if (current) finishTurn(current, hostMessages);
      const details = isRecord(entry.details) ? entry.details : {};
      const rawText = messageText(entry as { content?: unknown });
      const pluginId = str(details.pluginId);
      const role = pluginRole(details, rawText);
      const origin: TurnOrigin = role === 'owner' ? 'plugin-owner' : 'plugin-system';
      current = emptyTurn(
        ctx,
        entryId,
        ts,
        rawText,
        origin,
        role,
        pluginId,
        parsePluginEvents(pluginId, rawText)
      );
      turns.push(current);
      calls = new Map();
      // 宿主消息流里插件投递是 role:'custom' 且带 pluginSource
      hostMessages = [{ role: 'custom', pluginSource: details, content: entry.content }];
      return;
    }
    if (!current || entry.type !== 'message' || !message) return;

    if (message.role === 'assistant') {
      const turn: InboundTurn = current;
      hostMessages.push(message as HostMessage);
      turn.endMs = Math.max(turn.endMs, ts);
      const usage = isRecord(message.usage) ? message.usage : {};
      turn.usage.input += num(usage.input);
      turn.usage.output += num(usage.output);
      turn.usage.cacheRead += num(usage.cacheRead);
      turn.usage.cacheWrite += num(usage.cacheWrite);
      turn.usage.cost += isRecord(usage.cost) ? num(usage.cost.total) : 0;
      turn.usage.calls += 1;
      turn.model = str(message.model) ?? turn.model;
      if (calledSilenceTurn(message as { role?: string; content?: unknown })) turn.silence = true;
      const parts = Array.isArray(message.content) ? message.content : [];
      if (typeof message.content === 'string' && message.content.trim()) {
        parts.push({ type: 'text', text: message.content });
      }
      for (const part of parts) {
        if (!isRecord(part)) continue;
        if (part.type === 'toolCall') {
          const name = str(part.name) ?? '';
          const args = part.arguments ?? part.args ?? part.input ?? null;
          const call: ToolCall = {
            id: str(part.id) ?? `${entryId}:${turn.steps.length}`,
            name,
            args,
            resultText: null,
            isError: false,
            atMs: ts,
            requestKey: isSecretaryOp(name) ? secretaryRequestKey(name, args) : null,
          };
          calls.set(call.id, call);
          turn.steps.push({ type: 'tool', call });
        } else if (part.type === 'text' && typeof part.text === 'string') {
          const text = part.text.trim();
          if (!text) continue;
          if (isSilentMarker(text)) turn.silence = true;
          else turn.steps.push({ type: 'text', text, atMs: ts });
        }
      }
      return;
    }
    if (message.role === 'toolResult') {
      const turn: InboundTurn = current;
      hostMessages.push(message as HostMessage);
      turn.endMs = Math.max(turn.endMs, ts);
      if (calledSilenceTurn(message as { toolName?: string })) turn.silence = true;
      const isError = message.isError === true;
      if (message.toolName === TURN_DISCARD_TOOL && !isError) turn.silence = true;
      const call = calls.get(str(message.toolCallId) ?? '');
      if (call) {
        call.resultText = toolResultText(message);
        call.isError = isError;
      }
    }
  });
  if (current) finishTurn(current, hostMessages);
  return turns;
}

// ---------------------------------------------------------------------------
// 编排去重
// ---------------------------------------------------------------------------

export function forkKey(turn: Pick<InboundTurn, 'member' | 'tsMs' | 'rawText'>): string {
  const hash = createHash('sha1').update(turn.rawText).digest('hex');
  return `${turn.member}\n${Math.round(turn.tsMs / 1000)}\n${hash}`;
}

/** 按（成员 + 时间戳秒 + 正文哈希）标记分叉复制；先出现者保留。调用方负责把原会话排在分叉会话前（orderForkParentsFirst）。 */
export function markForkDuplicates(turns: InboundTurn[]): number {
  const seen = new Set<string>();
  let duplicates = 0;
  for (const turn of turns) {
    const key = forkKey(turn);
    turn.forkDuplicate = seen.has(key);
    if (turn.forkDuplicate) duplicates += 1;
    else seen.add(key);
  }
  return duplicates;
}

/** 按分叉深度稳定排序：原会话（深度 0）在前，分叉的分叉更靠后；registry 顺序无关。 */
export function orderForkParentsFirst<
  T extends Pick<ConversationSource, 'conversationId' | 'forkedFrom'>,
>(conversations: readonly T[]): T[] {
  const parent = new Map(conversations.map((conv) => [conv.conversationId, conv.forkedFrom]));
  const depth = (id: string): number => {
    let level = 0;
    const seen = new Set<string>([id]);
    let cursor = parent.get(id) ?? null;
    while (cursor) {
      level += 1;
      if (seen.has(cursor)) break;
      seen.add(cursor);
      cursor = parent.get(cursor) ?? null;
    }
    return level;
  };
  return conversations
    .map((conv, index) => ({ conv, index, level: depth(conv.conversationId) }))
    .sort((a, b) => a.level - b.level || a.index - b.index)
    .map((item) => item.conv);
}

export interface ExtractStats extends DiscoverStats {
  unreadableFiles: number;
  badLines: number;
  inboundTurns: number;
  forkDuplicates: number;
  uniqueTurns: number;
  byOrigin: Record<string, number>;
  byMember: Record<string, number>;
  byReaction: Record<string, number>;
  /** 请求了静默但宿主照常通知（用户手打等）的回合数 */
  silenceNotHonored: number;
  firstTsMs: number | null;
  lastTsMs: number | null;
}

function countBy(turns: readonly InboundTurn[], pick: (turn: InboundTurn) => string) {
  const counts: Record<string, number> = {};
  for (const turn of turns) counts[pick(turn)] = (counts[pick(turn)] ?? 0) + 1;
  return counts;
}

export function extractAll(appData: string): { turns: InboundTurn[]; stats: ExtractStats } {
  const { conversations, stats: discover } = discoverConversations(appData);
  // 原会话先于分叉会话，保证被标为重复的是分叉里复制来的那份
  const ordered = orderForkParentsFirst(conversations);
  const turns: InboundTurn[] = [];
  let unreadableFiles = 0;
  let badLines = 0;
  const errors = [...discover.errors];
  const keys = new Set<string>();
  for (const conv of ordered) {
    for (const file of conv.files) {
      try {
        const branch = loadActiveBranch(file.path);
        badLines += branch.badLines;
        const fileTurns = extractTurns(branch.entries, {
          member: conv.member,
          conversationId: conv.conversationId,
          generation: file.generation,
          sessionFile: file.path,
        });
        for (const turn of fileTurns) {
          if (keys.has(turn.key)) turn.key = `${turn.key}#g${turn.generation}`;
          keys.add(turn.key);
          turns.push(turn);
        }
      } catch (error) {
        unreadableFiles += 1;
        errors.push(`${path.basename(file.path)}: ${(error as Error).message}`);
      }
    }
  }
  const forkDuplicates = markForkDuplicates(turns);
  const unique = turns.filter((turn) => !turn.forkDuplicate);
  const times = unique.map((turn) => turn.tsMs).filter((ts) => ts > 0);
  return {
    turns,
    stats: {
      ...discover,
      errors,
      unreadableFiles,
      badLines,
      inboundTurns: turns.length,
      forkDuplicates,
      uniqueTurns: unique.length,
      byOrigin: countBy(unique, (turn) => turn.origin),
      byMember: countBy(unique, (turn) => turn.member),
      byReaction: countBy(unique, (turn) => turn.reaction),
      silenceNotHonored: unique.filter((turn) => turn.silence && turn.reaction !== 'silence')
        .length,
      firstTsMs: times.length ? Math.min(...times) : null,
      lastTsMs: times.length ? Math.max(...times) : null,
    },
  };
}

// ---------------------------------------------------------------------------
// 缓存 AUDIT/data/turns.jsonl
// ---------------------------------------------------------------------------

export function writeTurnsCache(turns: readonly InboundTurn[], file = turnsCachePath()): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(
    tmp,
    turns.map((turn) => JSON.stringify(turn)).join('\n') + (turns.length ? '\n' : '')
  );
  fs.renameSync(tmp, file);
  return file;
}

/** 读抽取缓存；缓存不存在时报错提示先跑 extract。损坏行跳过。 */
export function readTurnsCache(file = turnsCachePath()): InboundTurn[] {
  if (!fs.existsSync(file)) {
    throw new Error(`找不到抽取缓存 ${file}，先运行 secretary-outbox-audit extract`);
  }
  const turns: InboundTurn[] = [];
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      const parsed: unknown = JSON.parse(line);
      if (isRecord(parsed) && typeof parsed.key === 'string')
        turns.push(parsed as unknown as InboundTurn);
    } catch {
      // 损坏行跳过
    }
  }
  return turns;
}
