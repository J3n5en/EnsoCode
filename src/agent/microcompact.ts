import type { InlineExtension } from '@earendil-works/pi-coding-agent';
import { positiveContextWindow } from '@shared/modelCatalog';

/**
 * 微压缩（借鉴 qwen-code microcompaction）：不调 LLM，把旧的可重取工具结果正文换成占位。
 * - 体量触发：可清结果总量超模型窗口的一定比例时从最旧清到低水位，低水位避免每轮重触发打碎 prompt cache；
 * - 空闲触发：上一条回复距今超过阈值时缓存已冷，清掉除最近几条外的全部可清结果，不再白付整段前缀。
 * 请求前在 context 钩子替换，回合结束写成持久 context_edit，投影、压缩与用量估算随之一致。
 */
export const MICROCOMPACT_PLACEHOLDER =
  '[Old tool result content cleared to save context. Re-run the tool if you need it again.]';
export const MICROCOMPACT_WRITE_PLACEHOLDER =
  '[Old tool result content cleared to save context. This call already ran and may have changed things; do not re-run it just to recover this output.]';
/** 窗口未知时的固定阈值（字符） */
export const MICROCOMPACT_TOTAL_CHARS = 500_000;
export const MICROCOMPACT_LOW_WATERMARK = 250_000;
/** 窗口已知时：可清结果超过窗口的 35% 触发，清到 17.5% */
export const MICROCOMPACT_TRIGGER_RATIO = 0.35;
/** 与 @shared/occupancy charsToTokens 同一估算 */
const CHARS_PER_TOKEN = 4;
export const MICROCOMPACT_KEEP_RECENT = 5;
export const MICROCOMPACT_IDLE_MS = 60 * 60_000;

/**
 * 可清的工具按能否放心重跑分两类，占位提示不同；子代理报告、审批、用户回答等不可重取，不清。
 * MCP 工具（mcp__<server>__<tool>）带 readOnlyHint 的算只读，其余可能有写入。
 */
export type MicrocompactKind = 'read' | 'write';
const READ_TOOLS = new Set([
  'read',
  'grep',
  'find',
  'ls',
  'web_fetch',
  'web_search',
  'task_output',
  'memory_search',
  'session_search',
  'transcript_list',
  'transcript_read',
]);
const WRITE_TOOLS = new Set(['bash', 'edit', 'write', 'apply_patch', 'codemode']);

export function microcompactKind(
  toolName: string,
  readOnlyMcp: ReadonlySet<string>
): MicrocompactKind | undefined {
  if (READ_TOOLS.has(toolName)) return 'read';
  if (WRITE_TOOLS.has(toolName)) return 'write';
  if (toolName.startsWith('mcp__')) return readOnlyMcp.has(toolName) ? 'read' : 'write';
  return undefined;
}

export function microcompactLimits(contextWindow: number | undefined): {
  trigger: number;
  lowWater: number;
} {
  const window = positiveContextWindow({ contextWindow });
  if (window === undefined)
    return {
      trigger: MICROCOMPACT_TOTAL_CHARS,
      lowWater: MICROCOMPACT_LOW_WATERMARK,
    };
  const trigger = Math.floor(window * MICROCOMPACT_TRIGGER_RATIO * CHARS_PER_TOKEN);
  return { trigger, lowWater: Math.floor(trigger / 2) };
}

interface Message {
  role: string;
  content?: unknown;
  toolCallId?: string;
  toolName?: string;
  isError?: boolean;
  timestamp?: number;
}

interface ProjectedEntry {
  sourceEntry: { id: string; type: string };
  messages: Message[];
}

type PlaceholderContent = Array<{ type: 'text'; text: string }>;

const CLEARED_PLACEHOLDER_RE =
  /^\[Tool output cleared \(call_id: [^\r\n]+\); (?:use transcript_read with toolCallId="[^\r\n]+" to recover original output if needed\.|this call already ran and may have changed things — do not re-run it just to recover this output\. Use transcript_read with toolCallId="[^\r\n]+" to recover original output if needed\.)\]$/;

export function formatMicrocompactPlaceholder(kind: MicrocompactKind, toolCallId?: string): string {
  const id = toolCallId?.replace(/[\r\n]+/g, ' ').trim();
  if (!id) return kind === 'read' ? MICROCOMPACT_PLACEHOLDER : MICROCOMPACT_WRITE_PLACEHOLDER;
  if (kind === 'write') {
    return `[Tool output cleared (call_id: ${id}); this call already ran and may have changed things — do not re-run it just to recover this output. Use transcript_read with toolCallId="${id}" to recover original output if needed.]`;
  }
  return `[Tool output cleared (call_id: ${id}); use transcript_read with toolCallId="${id}" to recover original output if needed.]`;
}

/** 会话没有 transcript_read 时不带 call_id 提示，免得让模型去调不存在的工具 */
function placeholderContent(
  kind: MicrocompactKind,
  toolCallId: string | undefined,
  recoverable: boolean
): PlaceholderContent {
  return [
    {
      type: 'text',
      text: formatMicrocompactPlaceholder(kind, recoverable ? toolCallId : undefined),
    },
  ];
}

function textChars(content: unknown): number {
  if (typeof content === 'string') return content.length;
  if (!Array.isArray(content)) return 0;
  let chars = 0;
  for (const part of content) {
    if (part?.type === 'text' && typeof part.text === 'string') chars += part.text.length;
  }
  return chars;
}

/** 内容是否已是 microcompact 占位（兼容旧版固定文案与带 call_id 的可恢复占位） */
export function isCleared(content: unknown): boolean {
  if (!Array.isArray(content) || content.length !== 1) return false;
  const part = content[0];
  if (part?.type !== 'text' || typeof part.text !== 'string') return false;
  return (
    part.text === MICROCOMPACT_PLACEHOLDER ||
    part.text === MICROCOMPACT_WRITE_PLACEHOLDER ||
    CLEARED_PLACEHOLDER_RE.test(part.text)
  );
}

export function selectMicrocompactTargets(
  messages: readonly Message[],
  now: number,
  selected: ReadonlyMap<string, MicrocompactKind>,
  options: { contextWindow?: number; readOnlyMcp?: ReadonlySet<string> } = {}
): Array<{ id: string; kind: MicrocompactKind }> {
  const readOnlyMcp = options.readOnlyMcp ?? new Set<string>();
  const candidates: Array<{
    id: string;
    kind: MicrocompactKind;
    chars: number;
  }> = [];
  let lastReplyAt: number | undefined;
  for (const message of messages) {
    if (message.role === 'assistant' && typeof message.timestamp === 'number')
      lastReplyAt = message.timestamp;
    if (
      message.role !== 'toolResult' ||
      !message.toolCallId ||
      message.isError === true ||
      selected.has(message.toolCallId) ||
      isCleared(message.content)
    )
      continue;
    const kind = microcompactKind(message.toolName ?? '', readOnlyMcp);
    const chars = textChars(message.content);
    if (kind && chars > 0) candidates.push({ id: message.toolCallId, kind, chars });
  }
  const clearable = candidates.slice(0, Math.max(0, candidates.length - MICROCOMPACT_KEEP_RECENT));
  if (clearable.length === 0) return [];
  if (lastReplyAt !== undefined && now - lastReplyAt >= MICROCOMPACT_IDLE_MS)
    return clearable.map(({ id, kind }) => ({ id, kind }));
  const { trigger, lowWater } = microcompactLimits(options.contextWindow);
  let total = candidates.reduce((sum, c) => sum + c.chars, 0);
  if (total <= trigger) return [];
  const targets: Array<{ id: string; kind: MicrocompactKind }> = [];
  for (const { id, kind, chars } of clearable) {
    if (total <= lowWater) break;
    targets.push({ id, kind });
    total -= chars;
  }
  return targets;
}

/** 替换选中结果的正文；没有命中时返回原数组，保住请求前缀 */
export function applyMicrocompact<T extends Message>(
  messages: T[],
  selected: ReadonlyMap<string, MicrocompactKind>,
  recoverable = true
): T[] {
  if (selected.size === 0) return messages;
  let changed = false;
  const out = messages.map((message) => {
    const kind = message.toolCallId ? selected.get(message.toolCallId) : undefined;
    if (message.role !== 'toolResult' || !kind || isCleared(message.content)) return message;
    changed = true;
    return { ...message, content: placeholderContent(kind, message.toolCallId, recoverable) };
  });
  return changed ? out : messages;
}

/** 选中且投影尚未替换的结果 → context_edit；投影里已是占位的 → settled（已落盘，可从内存集合移除） */
export function microcompactContextEdits(
  entries: readonly ProjectedEntry[],
  selected: ReadonlyMap<string, MicrocompactKind>,
  recoverable = true
): {
  edits: Array<{
    type: 'context_edit';
    targetId: string;
    replacement: { content: PlaceholderContent };
  }>;
  settled: string[];
} {
  const edits: ReturnType<typeof microcompactContextEdits>['edits'] = [];
  const settled: string[] = [];
  for (const entry of entries) {
    const [message] = entry.messages;
    const kind = message?.toolCallId ? selected.get(message.toolCallId) : undefined;
    if (
      entry.sourceEntry.type !== 'message' ||
      entry.messages.length !== 1 ||
      message.role !== 'toolResult' ||
      !message.toolCallId ||
      !kind
    )
      continue;
    if (isCleared(message.content)) settled.push(message.toolCallId);
    else
      edits.push({
        type: 'context_edit' as const,
        targetId: entry.sourceEntry.id,
        replacement: { content: placeholderContent(kind, message.toolCallId, recoverable) },
      });
  }
  return { edits, settled };
}

export function microcompactExtension(
  now: () => number = Date.now,
  onCleared?: () => void
): InlineExtension {
  return {
    name: 'microcompact',
    hidden: true,
    factory: (pi) => {
      const selected = new Map<string, MicrocompactKind>();
      const recoverable = () => pi.getActiveTools().includes('transcript_read');
      pi.on('context', (event, ctx) => {
        const messages = event.messages as unknown as Message[];
        const readOnlyMcp = new Set(
          pi
            .getAllTools()
            .filter((tool) => tool.name.startsWith('mcp__') && tool.annotations?.readOnlyHint)
            .map((tool) => tool.name)
        );
        const targets = selectMicrocompactTargets(messages, now(), selected, {
          contextWindow: ctx.model?.contextWindow,
          readOnlyMcp,
        });
        for (const { id, kind } of targets) selected.set(id, kind);
        return {
          messages: applyMicrocompact(
            messages,
            selected,
            recoverable()
          ) as unknown as typeof event.messages,
        };
      });
      pi.on('turn_end', (event) => {
        if (selected.size === 0) return;
        const { edits, settled } = microcompactContextEdits(
          event.context.contextEntries as unknown as ProjectedEntry[],
          selected,
          recoverable()
        );
        for (const id of settled) selected.delete(id);
        if (edits.length === 0) return;
        onCleared?.();
        return { entries: [...event.entries, ...edits] };
      });
    },
  };
}
