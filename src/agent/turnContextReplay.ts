import { createHash } from 'node:crypto';
import type { InlineExtension } from '@earendil-works/pi-coding-agent';

export const TURN_CONTEXT_REPLAY_ENTRY = 'enso-turn-context-replay';
export const TURN_CONTEXT_TIME_KEY = 'current_time';
export const TURN_CONTEXT_SNAPSHOT_DELTA_KEY = 'memory_snapshot_delta';
export const TURN_CONTEXT_MEMORY_RECALL_KEY = 'memory_turn_recall';

export interface TurnContextBlock {
  key: string;
  text: string;
  /** true 时若当前存活上下文中更早的用户消息已携带同 key+text 块则跳过；压缩丢弃该轮后自动重注 */
  once?: boolean;
  /** 仅用于按存活历史去重 B4 已召回路径，不参与文本渲染 */
  recalledPaths?: readonly string[];
}

export interface TurnContextReplayRecord {
  messageKey: string;
  blocks: TurnContextBlock[];
  rendered: string;
}

export interface ReplayMessage {
  role?: unknown;
  content?: unknown;
  timestamp?: unknown;
}

const BLOCK_ORDER: Record<string, number> = {
  [TURN_CONTEXT_TIME_KEY]: 0,
  [TURN_CONTEXT_SNAPSHOT_DELTA_KEY]: 10,
  [TURN_CONTEXT_MEMORY_RECALL_KEY]: 20,
};

function blockRank(key: string): number {
  return BLOCK_ORDER[key] ?? 100;
}

function resolveSystemTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

function normalizeLongOffset(rawOffset: string): string | null {
  const cleaned = rawOffset.trim();
  if (cleaned === 'GMT' || cleaned === 'UTC') return '+00:00';
  const match = /^(?:GMT|UTC)([+-])(\d{1,2})(?::?(\d{2}))?$/.exec(cleaned);
  if (!match) return null;
  const sign = match[1];
  const hours = match[2].padStart(2, '0');
  const minutes = (match[3] ?? '00').padStart(2, '0');
  return `${sign}${hours}:${minutes}`;
}

/**
 * 格式化本地 ISO-8601 时间戳 + IANA 时区名（Memory A1）。
 * 例：`2026-12-25T17:36:14+08:00 (Asia/Shanghai)`
 */
export function formatLocalIsoTimestamp(date: Date = new Date(), timeZone?: string): string {
  const tz = timeZone?.trim() || resolveSystemTimeZone();
  try {
    const formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
      timeZoneName: 'longOffset',
    });
    const parts = formatter.formatToParts(date);
    const part = (type: Intl.DateTimeFormatPartTypes): string =>
      parts.find((p) => p.type === type)?.value ?? '';
    const year = part('year');
    const month = part('month');
    const day = part('day');
    const hour = part('hour') === '24' ? '00' : part('hour');
    const minute = part('minute');
    const second = part('second');
    const offset = normalizeLongOffset(part('timeZoneName'));
    if (year && month && day && hour && minute && second && offset) {
      return `${year}-${month}-${day}T${hour}:${minute}:${second}${offset} (${tz})`;
    }
  } catch {
    // 非法或环境不支持该 IANA 时区时回退到本地 Date 字段
  }
  const pad = (n: number) => String(n).padStart(2, '0');
  const offsetMinutes = -date.getTimezoneOffset();
  const sign = offsetMinutes >= 0 ? '+' : '-';
  const absOffset = Math.abs(offsetMinutes);
  const offH = pad(Math.floor(absOffset / 60));
  const offM = pad(absOffset % 60);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(
    date.getHours()
  )}:${pad(date.getMinutes())}:${pad(date.getSeconds())}${sign}${offH}:${offM} (${tz})`;
}

export function formatCurrentTimeBlock(date: Date = new Date(), timeZone?: string): string {
  return `<turn_context>\nCurrent local time: ${formatLocalIsoTimestamp(date, timeZone)}\n</turn_context>`;
}

export function renderTurnContextBlocks(blocks: readonly TurnContextBlock[]): string {
  const ranked = blocks
    .map((block, index) => ({ block, index }))
    .filter(({ block }) => block.text.trim().length > 0)
    .sort((a, b) => blockRank(a.block.key) - blockRank(b.block.key) || a.index - b.index);
  return ranked.map(({ block }) => block.text.trim()).join('\n\n');
}

function isTextPart(part: unknown): part is { type: 'text'; text: string } {
  return (
    Boolean(part) &&
    typeof part === 'object' &&
    (part as { type?: unknown }).type === 'text' &&
    typeof (part as { text?: unknown }).text === 'string'
  );
}

function extractUserText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter(isTextPart)
    .map((part) => part.text)
    .join('\n');
}

function baseUserMessageFingerprint(msg: ReplayMessage): string {
  const ts =
    typeof msg.timestamp === 'number' && Number.isFinite(msg.timestamp)
      ? String(msg.timestamp)
      : 'no-ts';
  const hash = createHash('sha256')
    .update(extractUserText(msg.content), 'utf8')
    .digest('hex')
    .slice(0, 16);
  return `${ts}:${hash}`;
}

function attachRenderedBlock<T extends ReplayMessage>(message: T, rendered: string): T {
  if (!rendered) return message;
  const content = message.content;
  if (typeof content === 'string') {
    return {
      ...message,
      content: content ? `${content}\n\n${rendered}` : rendered,
    };
  }
  if (Array.isArray(content)) {
    let lastTextIdx = -1;
    for (let i = content.length - 1; i >= 0; i--) {
      if (isTextPart(content[i])) {
        lastTextIdx = i;
        break;
      }
    }
    if (lastTextIdx >= 0) {
      const blocks = [...content];
      const target = blocks[lastTextIdx] as { type: 'text'; text: string };
      blocks[lastTextIdx] = {
        ...target,
        text: target.text ? `${target.text}\n\n${rendered}` : rendered,
      };
      return { ...message, content: blocks };
    }
    return { ...message, content: [...content, { type: 'text', text: rendered }] };
  }
  return message;
}

function parseReplayRecord(raw: unknown): TurnContextReplayRecord | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.messageKey !== 'string' || !obj.messageKey) return null;
  if (typeof obj.rendered !== 'string') return null;
  if (!Array.isArray(obj.blocks)) return null;
  const blocks: TurnContextBlock[] = [];
  for (const item of obj.blocks) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.key !== 'string' || !rec.key || typeof rec.text !== 'string') continue;
    const recalledPaths = Array.isArray(rec.recalledPaths)
      ? rec.recalledPaths.filter((p): p is string => typeof p === 'string' && p.length > 0)
      : undefined;
    blocks.push({
      key: rec.key,
      text: rec.text,
      ...(rec.once === true ? { once: true } : {}),
      ...(recalledPaths && recalledPaths.length > 0 ? { recalledPaths } : {}),
    });
  }
  return { messageKey: obj.messageKey, blocks, rendered: obj.rendered };
}

export interface TurnContextReplayOptions {
  now?: () => Date;
  timeZone?: string | (() => string | undefined);
  includeCurrentTime?: boolean;
  onPersist?: (record: TurnContextReplayRecord) => void;
}

/**
 * 缓存安全的用户消息侧动态上下文重放通道（KV-cache safe）：
 * - 绝不修改 systemPrompt；所有每轮动态上下文（当前本地时间、增量快照变更、按轮轻量记忆指针）均挂在用户消息副本上；
 * - 历史用户轮在后续轮次与工具循环中逐字节原样重放已冻结的块，确保提示前缀 KV 缓存完全命中；
 * - `once` 语义：若存活历史中已有同 key+text 块则自动去重跳过；压缩丢弃携带该块的旧轮后自动在新轮重注。
 */
export class TurnContextReplayChannel {
  private readonly records = new Map<string, TurnContextReplayRecord>();
  private readonly objectKeys = new WeakMap<object, string>();
  private readonly onceBlocks = new Map<string, string>();
  private staged: Map<string, TurnContextBlock> | null = null;
  private lastContextMessages: readonly ReplayMessage[] = [];
  private readonly now: () => Date;
  private readonly timeZoneOption?: string | (() => string | undefined);
  private readonly includeCurrentTime: boolean;
  private onPersist?: (record: TurnContextReplayRecord) => void;

  constructor(options: TurnContextReplayOptions = {}) {
    this.now = options.now ?? (() => new Date());
    this.timeZoneOption = options.timeZone;
    this.includeCurrentTime = options.includeCurrentTime !== false;
    this.onPersist = options.onPersist;
  }

  setPersistHandler(handler: ((record: TurnContextReplayRecord) => void) | undefined): void {
    this.onPersist = handler;
  }

  /** 从 sessionManager.getBranch() 恢复已持久化的逐轮重放记录（会话恢复后历史轮仍逐字节一致） */
  hydrate(branchEntries: readonly unknown[]): void {
    for (const entry of branchEntries) {
      if (!entry || typeof entry !== 'object') continue;
      const obj = entry as { type?: unknown; customType?: unknown; data?: unknown };
      if (obj.type !== 'custom' || obj.customType !== TURN_CONTEXT_REPLAY_ENTRY) continue;
      const record = parseReplayRecord(obj.data);
      if (record) this.records.set(record.messageKey, record);
    }
  }

  /** 登记会话级 once 块（例如 B5 恢复增量）；存活历史已携带时跳过，压缩丢弃后自动重注 */
  setOnceBlock(key: string, text: string): void {
    const trimmed = text.trim();
    if (!trimmed) {
      this.onceBlocks.delete(key);
      return;
    }
    this.onceBlocks.set(key, trimmed);
  }

  clearOnceBlock(key: string): void {
    this.onceBlocks.delete(key);
  }

  /** 为即将入队的真实人类用户轮暂存当前本地时间与会话级 once 块 */
  stageHumanTurn(opts?: { now?: Date; timeZone?: string }): void {
    const map = this.staged ?? new Map<string, TurnContextBlock>();
    if (this.includeCurrentTime && !map.has(TURN_CONTEXT_TIME_KEY)) {
      const date = opts?.now ?? this.now();
      const tz =
        opts?.timeZone ??
        (typeof this.timeZoneOption === 'function' ? this.timeZoneOption() : this.timeZoneOption);
      map.set(TURN_CONTEXT_TIME_KEY, {
        key: TURN_CONTEXT_TIME_KEY,
        text: formatCurrentTimeBlock(date, tz),
      });
    }
    for (const [key, text] of this.onceBlocks) {
      if (!map.has(key)) {
        map.set(key, { key, text, once: true });
      }
    }
    this.staged = map;
  }

  /** 在 before_agent_start 中为当前人类轮追加一块用户侧上下文（如 B4 记忆标题+路径召回） */
  stageTurnBlock(block: TurnContextBlock): void {
    const text = block.text.trim();
    if (!text) return;
    const map = this.staged ?? new Map<string, TurnContextBlock>();
    map.set(block.key, { ...block, text });
    this.staged = map;
  }

  discardStaged(): void {
    this.staged = null;
  }

  private resolveMessageKeys(messages: readonly ReplayMessage[]): Map<number, string> {
    const keyByIndex = new Map<number, string>();
    const counts = new Map<string, number>();
    for (let i = 0; i < messages.length; i++) {
      const msg = messages[i];
      if (!msg || typeof msg !== 'object' || msg.role !== 'user') continue;
      const cached = this.objectKeys.get(msg);
      if (cached) {
        keyByIndex.set(i, cached);
        const hashIdx = cached.lastIndexOf('#');
        if (hashIdx > 0) {
          const base = cached.slice(0, hashIdx);
          const occ = Number(cached.slice(hashIdx + 1));
          if (Number.isFinite(occ)) {
            counts.set(base, Math.max(counts.get(base) ?? 0, occ + 1));
          }
        }
        continue;
      }
      const base = baseUserMessageFingerprint(msg);
      const occ = counts.get(base) ?? 0;
      counts.set(base, occ + 1);
      const key = `${base}#${occ}`;
      this.objectKeys.set(msg, key);
      keyByIndex.set(i, key);
    }
    return keyByIndex;
  }

  /** 读取当前存活上下文中已经被注入过的 B4 召回路径（压缩丢弃旧轮后自动从集合中移除） */
  getActiveRecalledPaths(messages?: readonly ReplayMessage[]): Set<string> {
    const list = messages ?? this.lastContextMessages;
    const keys = this.resolveMessageKeys(list);
    const active = new Set<string>();
    for (const [, messageKey] of keys) {
      const record = this.records.get(messageKey);
      if (!record) continue;
      for (const block of record.blocks) {
        if (!block.recalledPaths) continue;
        for (const p of block.recalledPaths) active.add(p);
      }
    }
    return active;
  }

  /**
   * 每次模型请求前在 context 钩子执行：
   * 1. 若有暂存块且末条用户消息尚未绑定，按存活历史做 once 去重后冻结绑定并持久化；
   * 2. 对所有已绑定历史与当前用户消息，返回附带逐字节冻结块的浅拷贝数组。
   */
  applyContextMessages<T extends ReplayMessage>(messages: readonly T[]): readonly T[] {
    this.lastContextMessages = messages;
    const keyByIndex = this.resolveMessageKeys(messages);

    if (this.staged !== null) {
      let lastUserIndex = -1;
      for (let i = messages.length - 1; i >= 0; i--) {
        if (keyByIndex.has(i)) {
          lastUserIndex = i;
          break;
        }
      }
      if (lastUserIndex >= 0) {
        const targetKey = keyByIndex.get(lastUserIndex)!;
        if (!this.records.has(targetKey)) {
          // 收集存活的更早用户轮里已携带的块，用于 once 去重（被压缩掉的轮次自然不在其中，故会自动重注）
          const earlierBlocks = new Set<string>();
          for (const [idx, messageKey] of keyByIndex) {
            if (idx >= lastUserIndex) continue;
            const prev = this.records.get(messageKey);
            if (!prev) continue;
            for (const b of prev.blocks) {
              earlierBlocks.add(`${b.key}\0${b.text}`);
            }
          }

          const candidates = new Map(this.staged);
          for (const [key, text] of this.onceBlocks) {
            if (!candidates.has(key)) {
              candidates.set(key, { key, text, once: true });
            }
          }

          const kept: TurnContextBlock[] = [];
          for (const block of candidates.values()) {
            const trimmed = block.text.trim();
            if (!trimmed) continue;
            if (block.once && earlierBlocks.has(`${block.key}\0${trimmed}`)) {
              continue;
            }
            kept.push({ ...block, text: trimmed });
          }

          const rendered = renderTurnContextBlocks(kept);
          const record: TurnContextReplayRecord = {
            messageKey: targetKey,
            blocks: kept,
            rendered,
          };
          this.records.set(targetKey, record);
          try {
            this.onPersist?.(record);
          } catch {
            // 持久化失败不阻断本轮上下文注入
          }
        }
        this.staged = null;
      }
    }

    let changed = false;
    const next = messages.map((msg, idx) => {
      const messageKey = keyByIndex.get(idx);
      if (!messageKey) return msg;
      const record = this.records.get(messageKey);
      if (!record?.rendered) return msg;
      changed = true;
      return attachRenderedBlock(msg, record.rendered);
    });
    return changed ? next : messages;
  }
}

/**
 * 构建挂载到 pi 会话的缓存安全用户侧上下文重放扩展：
 * - 仅在真实人类用户轮（before_agent_start, messageType === 'user', inputSource !== 'extension'）暂存当前本地时间与 once 块；
 * - 绝不修改 systemPrompt 或 systemPromptOptions；
 * - 每次模型请求前通过 context 事件逐字节重放历史用户轮的冻结上下文块。
 */
export function createTurnContextReplayExtension(options: TurnContextReplayOptions = {}): {
  channel: TurnContextReplayChannel;
  extension: InlineExtension;
} {
  const channel = new TurnContextReplayChannel(options);
  const extension: InlineExtension = {
    name: 'turn-context-replay',
    hidden: true,
    factory: (pi) => {
      let lastInputSource: string | undefined;
      pi.on('input', (event) => {
        lastInputSource = event.source;
      });
      pi.on('before_agent_start', (event) => {
        const inputSource = lastInputSource;
        lastInputSource = undefined;
        // 上一轮可能在发请求前就中断：它暂存的时间与召回不属于这一轮
        channel.discardStaged();
        if (event.messageType !== 'user') return;
        if (inputSource === 'extension') return;
        channel.stageHumanTurn();
      });
      pi.on('context', (event) => {
        const updated = channel.applyContextMessages(
          event.messages as unknown as readonly ReplayMessage[]
        );
        if (updated === (event.messages as unknown)) return;
        return { messages: updated as unknown as typeof event.messages };
      });
    },
  };
  return { channel, extension };
}
