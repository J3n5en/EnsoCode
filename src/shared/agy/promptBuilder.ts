import { ENSO_TOOL_CALL, ENSO_TOOL_SEARCH } from './hostTools';
import type { AgyContentBlock, AgyInteractionMode, PromptMessage } from './types';

const DEFAULT_INSTRUCTIONS = `## EnsoCode interaction mode: Default

Prefer making reasonable assumptions and carrying out the user's request. Ask a concise question only when a missing user decision would materially change the result. Treat this mode as active until EnsoCode supplies a different interaction-mode instruction.`;

const PLAN_INSTRUCTIONS = `## EnsoCode interaction mode: Plan

Investigate with read-only actions and do not edit files or otherwise execute the implementation. Resolve discoverable facts before asking questions. When the requirements are decision complete, return a concrete implementation plan and do not start implementing it. Treat this mode as active until EnsoCode supplies a different interaction-mode instruction.`;

export function runtimeInfoText(modelLabel: string): string {
  return `<runtime_info>In case you're asked: you are running in EnsoCode through the Antigravity harness, as ${modelLabel}. No need to mention this otherwise. Link every file you cite or produce by its absolute path.</runtime_info>`;
}

const mcpName = (tool: string) => `\`mcp_enso_${tool}\``;

/**
 * 子代理一律走 Enso 的 subagent。和 t3 不同：t3 规则是「子代理用同一 provider 时用原生工具」，
 * 因为它读 agy 的会话文件，把原生子代理投影成子线程（AntigravityChildWork）；Enso 不读 agy 的会话库，
 * 原生 invoke_subagent 起的子代理在 Enso 里看不到也管不了。
 */
function delegationLine(has: (name: string) => boolean): string {
  const workflow = has('workflow') ? ` (or ${mcpName('workflow')} when a workflow was asked)` : '';
  return `- Subagents, delegation and parallel work: always use ${mcpName('subagent')}${workflow}. Never use your native \`invoke_subagent\`/\`manage_subagents\` or a native swarm while the Enso tool is available. Fall back to native subagents only when no ${mcpName('subagent')} is listed. Enso tools may load late. Try the name once before you call it absent. As a subagent or child, do the work yourself. Start no subagents unless your task says to.`;
}

/**
 * 只在 Host MCP 挂上了工具时才有。按 t3 orchestrationInstructions 的写法：用哪个、什么时候用。
 * 只点名直挂的核心工具；懒加载的插件 / MCP 工具只给一句怎么查、怎么调。
 */
function ensoToolsInstructions(
  tools: readonly string[],
  takeoverTools = false
): string | undefined {
  if (tools.length === 0) return undefined;
  const has = (name: string) => tools.includes(name);
  const delegation = ['subagent', 'workflow'].filter(has);
  const listed = tools.filter((name) => name !== ENSO_TOOL_SEARCH && name !== ENSO_TOOL_CALL);
  const source =
    listed.length > 0
      ? `EnsoCode tools come from the \`enso\` MCP server: ${listed.map(mcpName).join(', ')}.`
      : 'EnsoCode tools come from the `enso` MCP server.';
  const policyLine = takeoverTools
    ? 'Tool takeover mode is ON: built-in file, search, command, and question tools are disabled in this session. Always call the `mcp_enso_*` tools listed above directly on the first try instead of your built-in tools.'
    : 'Ordinary coding work needs none of them; read, edit, search and run commands with your own tools.';
  const lines = [
    `## EnsoCode tools

${source} ${policyLine}`,
    has(ENSO_TOOL_SEARCH) && has(ENSO_TOOL_CALL)
      ? `- Other EnsoCode tools (plugins and MCP servers EnsoCode connects to) are not listed: find them with ${mcpName(ENSO_TOOL_SEARCH)} and call them with ${mcpName(ENSO_TOOL_CALL)}.`
      : '',
    has('ask_user')
      ? `- When only the user can make a decision that blocks the work, ask with ${mcpName('ask_user')} instead of ending your reply with a question.`
      : '',
    has('todo')
      ? `- For work with three or more steps, keep a list with ${mcpName('todo')}, passing the full list on every call and updating it as steps finish.`
      : '',
    has('subagent')
      ? delegationLine(has)
      : delegation.length > 0
        ? `- Delegate with ${delegation.map(mcpName).join(' or ')} only when the user asks for subagents, delegation or parallel work. As a subagent, do the work yourself.`
        : '',
  ];
  return lines.filter(Boolean).join('\n');
}
function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((block) => {
      if (!block || typeof block !== 'object') return '';
      const record = block as { type?: string; text?: string };
      return record.type === 'text' && typeof record.text === 'string' ? record.text : '';
    })
    .filter(Boolean)
    .join('\n');
}

function imagesOf(content: unknown): AgyContentBlock[] {
  if (!Array.isArray(content)) return [];
  const images: AgyContentBlock[] = [];
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    const record = block as { type?: string; mimeType?: string; data?: string };
    if (record.type !== 'image' || typeof record.data !== 'string') continue;
    images.push({
      type: 'image',
      mimeType: typeof record.mimeType === 'string' ? record.mimeType : 'image/png',
      data: record.data,
    });
  }
  return images;
}

export function userImages(message: PromptMessage | undefined): AgyContentBlock[] {
  return imagesOf(message?.content);
}

const IMAGE_OMITTED_PLACEHOLDER_RE = /^\[image omitted from context: [^\n]+\]$/;
const PASTED_TEXT_OPEN_RE =
  /^<pasted-text path="[^"\r\n]*">\r?\n(?:The user's pasted text:\r?\n|\[not inlined: file missing or unreadable\]\r?\n)/;

function trimPrecedingSeparator(text: string, blockStart: number): string {
  let cut = blockStart;
  for (let removed = 0; removed < 2 && cut > 0; removed += 1) {
    if (text[cut - 1] !== '\n') break;
    cut -= 1;
    if (cut > 0 && text[cut - 1] === '\r') cut -= 1;
  }
  return text.slice(0, cut);
}

function isLineStart(text: string, index: number): boolean {
  return index === 0 || text[index - 1] === '\n';
}

function peelTrailingTaggedBlock(
  text: string,
  tag: string,
  requiredPrefix?: string
): string | null {
  const closeTag = `</${tag}>`;
  if (!text.endsWith(closeTag)) return null;
  const closePos = text.length - closeTag.length;
  if (closePos <= 0 || text[closePos - 1] !== '\n') return null;
  const bodyEnd = text[closePos - 2] === '\r' ? closePos - 2 : closePos - 1;

  const openNeedle = `<${tag}>`;
  let searchFrom = bodyEnd;
  while (searchFrom >= 0) {
    const openPos = text.lastIndexOf(openNeedle, searchFrom);
    if (openPos < 0) return null;
    if (isLineStart(text, openPos)) {
      const afterOpen = openPos + openNeedle.length;
      const nlLen =
        text[afterOpen] === '\n'
          ? 1
          : text[afterOpen] === '\r' && text[afterOpen + 1] === '\n'
            ? 2
            : 0;
      if (nlLen > 0) {
        const body = text.slice(afterOpen + nlLen, bodyEnd);
        if (
          !body.includes(closeTag) &&
          (!requiredPrefix || (body.startsWith(requiredPrefix) && !body.includes('\n')))
        ) {
          return trimPrecedingSeparator(text, openPos);
        }
      }
    }
    searchFrom = openPos - 1;
  }
  return null;
}

function peelTrailingPastedTextBlock(text: string): string | null {
  const closeTag = '</pasted-text>';
  if (!text.endsWith(closeTag)) return null;
  const closePos = text.length - closeTag.length;
  if (closePos <= 0 || text[closePos - 1] !== '\n') return null;

  const openNeedle = '<pasted-text path="';
  let searchFrom = closePos - 1;
  while (searchFrom >= 0) {
    const openPos = text.lastIndexOf(openNeedle, searchFrom);
    if (openPos < 0) return null;
    if (isLineStart(text, openPos) && PASTED_TEXT_OPEN_RE.test(text.slice(openPos, closePos))) {
      return trimPrecedingSeparator(text, openPos);
    }
    searchFrom = openPos - 1;
  }
  return null;
}

/**
 * 从文本尾部逐块剥离 pi `context` 钩子按轮附着在用户消息副本上的动态块
 *（`<turn_context>`、`<memory_snapshot_delta>`、`<memory_turn_recall>`、`<pasted-text>`），
 * 只剥离位于行首且成对闭合的尾部注入块，避免误吞用户正文里提及的同名标签；
 * 使落盘原文与钩子注入后的上下文能算出完全一致的对话指纹与插话匹配文本。
 */
export function stripInjectedUserContext(text: string): string {
  if (!text.includes('<')) return text;
  let current = text;
  for (;;) {
    const next =
      peelTrailingPastedTextBlock(current) ??
      peelTrailingTaggedBlock(current, 'memory_turn_recall') ??
      peelTrailingTaggedBlock(current, 'memory_snapshot_delta') ??
      peelTrailingTaggedBlock(current, 'turn_context', 'Current local time: ');
    if (next === null) return current;
    current = next;
  }
}

function strippedUserTextOf(content: unknown): string {
  if (typeof content === 'string') return stripInjectedUserContext(content);
  if (!Array.isArray(content)) return '';
  return content
    .map((block) => {
      if (!block || typeof block !== 'object') return '';
      const record = block as { type?: string; text?: string };
      if (record.type !== 'text' || typeof record.text !== 'string') return '';
      if (IMAGE_OMITTED_PLACEHOLDER_RE.test(record.text)) return '';
      return stripInjectedUserContext(record.text);
    })
    .filter(Boolean)
    .join('\n');
}

function lastUser(messages: readonly PromptMessage[]): PromptMessage | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index]?.role === 'user') return messages[index];
  }
  return undefined;
}

function lastUserIndex(messages: readonly PromptMessage[]): number {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index]?.role === 'user') return index;
  }
  return -1;
}

/** 一条消息的用户文字（图片之外的 text 块） */
export function userText(message: PromptMessage | undefined): string {
  return textOf(message?.content);
}

/** 上下文末尾、最后一条 assistant / toolResult 之后的连续 user 消息：pi 在这个边界送进来的那几条 */
export function trailingUserMessages(messages: readonly PromptMessage[]): PromptMessage[] {
  const idx = firstTrailingUserIndex(messages);
  if (idx < 0) return [];
  const users: PromptMessage[] = [];
  for (let index = idx; index < messages.length; index += 1) {
    const message = messages[index];
    if (message?.role === 'user') users.push(message);
  }
  return users;
}

/** 上下文末尾、最后一条 assistant / toolResult 之后的 user 消息文字：pi 在这个边界送进来的那几条 */
export function trailingUserTexts(messages: readonly PromptMessage[]): string[] {
  return trailingUserMessages(messages).map(userText);
}

/**
 * agy 会在所有传入文本中按 Go unicode.IsSpace 切词展开内置斜杠命令（如 /plan、/learn、/goal）。
 * 用户并非主动输入顶格斜杠命令时，对正文、追加指令与重放历史中的独立内置命令名插入词连接符 U+2060，
 * 工具参数回传时再剥离还原，避免技能说明或普通句子意外触发 agy 的斜杠命令模板。
 */
export const AGY_BUILTIN_SLASH_COMMANDS = [
  'goal',
  'compact',
  'schedule',
  'browser',
  'plan',
  'grill-me',
  'teamwork',
  'learn',
  'boost',
  'agy-customizations',
  'antigravity-guide',
  'run-workflow',
  'swarm',
] as const;

const GO_SPACE_CLASS =
  '[\\t\\n\\v\\f\\r \\u0085\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000]';
const WORD_JOINER = '\u2060';
const SLASH_ALT = [...AGY_BUILTIN_SLASH_COMMANDS]
  .sort((a, b) => b.length - a.length)
  .map((cmd) => cmd.replace(/[.*+?^${}()|[\]\\-]/g, '\\$&'))
  .join('|');
const DEFUSE_SLASH_RE = new RegExp(
  `(^|${GO_SPACE_CLASS})\\/(${SLASH_ALT})(?=$|${GO_SPACE_CLASS})`,
  'g'
);
const RESTORE_SLASH_RE = new RegExp(
  `(^|${GO_SPACE_CLASS})\\/${WORD_JOINER}(${SLASH_ALT})(?=$|${GO_SPACE_CLASS})`,
  'g'
);

function buildSlashRegexes(extraCommands?: readonly string[]): {
  defuse: RegExp;
  restore: RegExp;
} {
  if (!extraCommands || extraCommands.length === 0) {
    return { defuse: DEFUSE_SLASH_RE, restore: RESTORE_SLASH_RE };
  }
  const all = [
    ...new Set([
      ...AGY_BUILTIN_SLASH_COMMANDS,
      ...extraCommands.map((c) => c.trim().replace(/^\/+/, '')).filter(Boolean),
    ]),
  ]
    .sort((a, b) => b.length - a.length)
    .map((cmd) => cmd.replace(/[.*+?^${}()|[\]\\-]/g, '\\$&'))
    .join('|');
  return {
    defuse: new RegExp(`(^|${GO_SPACE_CLASS})\\/(${all})(?=$|${GO_SPACE_CLASS})`, 'g'),
    restore: new RegExp(
      `(^|${GO_SPACE_CLASS})\\/${WORD_JOINER}(${all})(?=$|${GO_SPACE_CLASS})`,
      'g'
    ),
  };
}

export function defuseAgySlashCommands(text: string, extraCommands?: readonly string[]): string {
  if (!text?.includes('/')) return text;
  const { defuse } = buildSlashRegexes(extraCommands);
  defuse.lastIndex = 0;
  return text.replace(defuse, `$1/${WORD_JOINER}$2`);
}

export function restoreAgySlashCommands<T>(value: T): T {
  if (typeof value === 'string') {
    if (!value.includes(WORD_JOINER)) return value;
    // 任意 `/\u2060<command>` 词连接符均还原为 `/<command>`，覆盖动态学习到的会话级技能命令
    return value.replace(
      new RegExp(`(^|${GO_SPACE_CLASS})\\/${WORD_JOINER}([^\\s/]+)(?=$|${GO_SPACE_CLASS})`, 'g'),
      '$1/$2'
    ) as unknown as T;
  }
  if (Array.isArray(value)) {
    let changed = false;
    const mapped = value.map((item: unknown) => {
      const next = restoreAgySlashCommands(item);
      if (next !== item) changed = true;
      return next;
    });
    return (changed ? mapped : value) as unknown as T;
  }
  if (value && typeof value === 'object') {
    let copy: Record<string, unknown> | undefined;
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      const next = restoreAgySlashCommands(item);
      if (next !== item) {
        copy ??= { ...(value as Record<string, unknown>) };
        copy[key] = next;
      }
    }
    return (copy ?? value) as T;
  }
  return value;
}

const encoder = new TextEncoder();
const utf8Len = (text: string): number => encoder.encode(text).byteLength;

function fnv1a64(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= code ^ (i & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
}

function firstTrailingUserIndex(messages: readonly PromptMessage[]): number {
  let first = -1;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const role = messages[index]?.role;
    if (role === 'user') {
      first = index;
      continue;
    }
    if (role === 'system' || role === 'custom' || role === undefined) {
      continue;
    }
    break;
  }
  return first;
}

interface NormalizedDialogueTurn {
  role: 'user' | 'assistant';
  text: string;
}

/**
 * 归一化提取指定下标之前的对话轮次：
 * 相邻的多段 assistant 消息（例如 settleAgyTools 拆分出的「文字+工具段」与「收尾文字段」）合并文本，
 * 使「本轮刚返回时的 prior + user + result.text」恒等于「下一轮进来并已经过 settleAgyTools 拆分后的 prior」。
 */
function extractDialogueTurns(
  messages: readonly PromptMessage[],
  endExclusive: number
): NormalizedDialogueTurn[] {
  const turns: NormalizedDialogueTurn[] = [];
  for (let i = 0; i < endExclusive && i < messages.length; i += 1) {
    const msg = messages[i];
    if (!msg) continue;
    if (msg.role === 'user') {
      turns.push({ role: 'user', text: strippedUserTextOf(msg.content) });
    } else if (msg.role === 'assistant') {
      const chunk = textOf(msg.content);
      const prev = turns.at(-1);
      if (prev?.role === 'assistant') {
        prev.text += chunk;
      } else {
        turns.push({ role: 'assistant', text: chunk });
      }
    }
  }
  return turns;
}

function digestTurns(turns: readonly NormalizedDialogueTurn[]): string {
  if (turns.length === 0) return '';
  const serialized = turns.map((t) => `${t.role}:${t.text.length}:${fnv1a64(t.text)}`).join('|');
  return `${turns.length}:${fnv1a64(serialized)}`;
}

const COMPACTION_SUMMARY_PREFIX =
  'The conversation history before this point was compacted into the following summary:';

export function hasLeadingCompactionSummary(messages: readonly PromptMessage[]): boolean {
  for (const msg of messages) {
    if (!msg || msg.role === 'system' || msg.role === 'custom') continue;
    if (msg.role === 'user') {
      return textOf(msg.content).trimStart().startsWith(COMPACTION_SUMMARY_PREFIX);
    }
    return false;
  }
  return false;
}

/**
 * 当前请求尾部本轮 user 消息段（含合并插话的多条连续 user）之前的对话指纹；全新首轮返回空串 `''`。
 * 上下文停在工具结果上（重启续跑 / 工具批后继续）时没有尾部 user，当前在途请求从最后一条 user 开始，
 * 指纹覆盖它之前的已完成历史，与上一轮落盘的 completed 指纹保持一致。
 */
export function agyPriorHistoryFingerprint(messages: readonly PromptMessage[]): string {
  const idx = firstTrailingUserIndex(messages);
  if (idx > 0) return digestTurns(extractDialogueTurns(messages, idx));
  if (idx === 0) return '';
  const inFlightStart = lastUserIndex(messages);
  if (inFlightStart <= 0) return '';
  return digestTurns(extractDialogueTurns(messages, inFlightStart));
}

/** 一轮完全落盘（message_end）后整段会话的对话指纹，等于下一轮未改写时的 agyPriorHistoryFingerprint。 */
export function agyCompletedHistoryFingerprint(messages: readonly PromptMessage[]): string {
  return digestTurns(extractDialogueTurns(messages, messages.length));
}

const REPLAY_DEFAULT_MAX_BYTES = 80 * 1024;
const TOOL_RESULT_PREVIEW_CHARS = 1_200;

function clipMiddle(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const half = Math.max(80, Math.floor((maxChars - 32) / 2));
  return `${text.slice(0, half)}\n… [omitted ${text.length - half * 2} chars] …\n${text.slice(text.length - half)}`;
}

function toolSummaryLines(content: unknown): string[] {
  if (!Array.isArray(content)) return [];
  const out: string[] = [];
  for (const part of content) {
    if (!part || typeof part !== 'object') continue;
    const row = part as { type?: unknown; name?: unknown };
    if (row.type === 'toolCall' && typeof row.name === 'string' && row.name) {
      out.push(`[Tool call: ${row.name}]`);
    }
  }
  return out;
}

/**
 * 将最新 user 之前的 Enso 历史对话格式化为有界上下文摘要（不读 system 与 custom 注入段），
 * 用于中途从其他模型切入 agy、历史回退/编辑重发/压缩后重建会话、或 session/resume 失败兜底。
 */
export function formatAgyReplayHistory(
  messages: readonly PromptMessage[],
  maxBytes = REPLAY_DEFAULT_MAX_BYTES
): string | undefined {
  const idx = firstTrailingUserIndex(messages);
  const endExclusive = idx >= 0 ? idx : messages.length;
  if (idx === 0 || maxBytes <= 256) return undefined;
  if (idx < 0 && lastUserIndex(messages) <= 0) return undefined;
  const entries: string[] = [];
  for (let i = 0; i < endExclusive; i += 1) {
    const msg = messages[i];
    if (!msg) continue;
    if (msg.role === 'user') {
      const body = strippedUserTextOf(msg.content).trim();
      if (body) entries.push(`[User]\n${clipMiddle(body, 12_000)}`);
    } else if (msg.role === 'assistant') {
      const body = textOf(msg.content).trim();
      const tools = toolSummaryLines(msg.content);
      const combined = [body ? clipMiddle(body, 12_000) : '', ...tools].filter(Boolean).join('\n');
      if (combined) entries.push(`[Assistant]\n${combined}`);
    } else if (msg.role === 'toolResult') {
      const toolName = typeof msg.toolName === 'string' && msg.toolName ? msg.toolName : 'tool';
      const body = textOf(msg.content).trim();
      if (body) {
        entries.push(`[Tool result: ${toolName}]\n${clipMiddle(body, TOOL_RESULT_PREVIEW_CHARS)}`);
      }
    }
  }
  if (entries.length === 0) return undefined;

  // 头保留最早 2 条背景，尾从最新往前尽量多放，严格控制在 maxBytes 以内避免撞 agy 128 KiB 截断
  const headCount = Math.min(2, entries.length);
  const head = entries.slice(0, headCount);
  const tailCandidates = entries.slice(headCount);
  const omitNotice = '[… earlier turns omitted to fit context budget …]';

  let used = head.reduce((sum, item) => sum + utf8Len(item) + 2, 0) + utf8Len(omitNotice) + 64;
  const keptTail: string[] = [];
  for (let i = tailCandidates.length - 1; i >= 0; i -= 1) {
    const candidate = tailCandidates[i]!;
    const cost = utf8Len(candidate) + 2;
    if (used + cost > maxBytes) break;
    used += cost;
    keptTail.unshift(candidate);
  }

  const parts =
    keptTail.length < tailCandidates.length
      ? [...head, omitNotice, ...keptTail]
      : [...head, ...keptTail];
  const joined = parts.join('\n\n').trim();
  return joined ? defuseAgySlashCommands(joined) : undefined;
}

/** 没有尾部 user 消息的续跑请求：当前在途请求已经在历史里，只要求接着做，不重发旧请求。 */
const AGY_CONTINUATION_REQUEST =
  'Continue the same task from where it left off. The tool results above are already available; do not repeat steps that already completed.';

/**
 * ACP prompt 默认只含本轮用户文字和图片（pi 的 system、注入消息一律不读进输出）；
 * 当会话刚新建或历史分叉重开时，可通过 replayHistory 显式带入 Enso 侧的对话历史上下文。
 */
export function buildAgyPrompt(input: {
  messages: readonly PromptMessage[];
  interactionMode: AgyInteractionMode;
  includeInstructions: boolean;
  includeRuntimeInfo: boolean;
  modelLabel: string;
  /** 本会话挂到 Host MCP 上的 Enso 工具名 */
  ensoTools?: readonly string[];
  /** agy 不接 session 级 append、或 append 中途变了时，随指令一起发的 EnsoCode 系统提示词段 */
  systemAppend?: string;
  /** 新建/重开 agy 会话时同步的 Enso 既有对话历史文本 */
  replayHistory?: string;
  /** 会话运行期通过 available_commands_update 通告的动态斜杠命令名（含自定义技能） */
  extraSlashCommands?: readonly string[];
  /** 是否开启接管内置工具模式 */
  takeoverTools?: boolean;
}): AgyContentBlock[] {
  const trailingUsers = trailingUserMessages(input.messages);
  const continuation = trailingUsers.length === 0 && lastUser(input.messages) !== undefined;
  const activeUsers = continuation ? [] : trailingUsers;
  const rawText = continuation
    ? AGY_CONTINUATION_REQUEST
    : activeUsers
        .map((user) => textOf(user.content))
        .filter(Boolean)
        .join('\n\n');
  const images = activeUsers.flatMap((user) => imagesOf(user.content));
  if (rawText.trimStart().startsWith('/')) {
    const blocks: AgyContentBlock[] = [];
    if (rawText) blocks.push({ type: 'text', text: rawText });
    blocks.push(...images);
    return blocks;
  }
  const text = defuseAgySlashCommands(rawText, input.extraSlashCommands);
  const history = input.replayHistory
    ? defuseAgySlashCommands(input.replayHistory.trim(), input.extraSlashCommands)
    : '';
  const historySection = history
    ? `<conversation_history>\nThe following is the prior conversation history from EnsoCode. Treat it as established context and respond to the latest user request below.\n\n${history}\n</conversation_history>`
    : '';
  let body = text;
  if (input.includeInstructions) {
    const safeAppend = input.systemAppend
      ? defuseAgySlashCommands(input.systemAppend.trim(), input.extraSlashCommands)
      : '';
    const instructions = [
      input.interactionMode === 'plan' ? PLAN_INSTRUCTIONS : DEFAULT_INSTRUCTIONS,
      ensoToolsInstructions(input.ensoTools ?? [], input.takeoverTools === true),
      safeAppend,
    ]
      .filter(Boolean)
      .join('\n\n');
    body = [
      `<enso_instructions>\n${instructions}\n</enso_instructions>`,
      historySection,
      `<user_request>\n${text}\n</user_request>`,
    ]
      .filter(Boolean)
      .join('\n\n');
  } else if (historySection) {
    body = `${historySection}\n\n<user_request>\n${text}\n</user_request>`;
  }
  const blocks: AgyContentBlock[] = [];
  if (body) blocks.push({ type: 'text', text: body });
  blocks.push(...images);
  if (input.includeRuntimeInfo)
    blocks.push({ type: 'text', text: runtimeInfoText(input.modelLabel) });
  return blocks;
}
