import type { LinkDropReport } from '@enso/pair';

/**
 * 手机端结构化断链诊断日志（环形缓冲，默认留存最近 50 条，localStorage 持久化）：
 * - 记录每次断连/换链/超时/QUIC 回落的因果、传输层、关闭码与原生 POSIX 错误码；
 * - 供诊断面板导出，并在下次连上桌面时自动批量上传未上报条目。
 */

export type LinkDropCause =
  | 'server-closed'
  | 'socket-error'
  | 'network-change'
  | 'route-switch'
  | 'heartbeat'
  | 'resume-check'
  | 'stalled'
  | 'handshake'
  | 'dial-failed'
  | 'quic-fallback'
  | 'background-abort'
  | 'client';

export type LinkDropTransport = 'quic' | 'wss' | 'direct';

export interface LinkDropEntry {
  readonly id: string;
  readonly at: number;
  readonly cause: LinkDropCause;
  readonly transport: LinkDropTransport;
  readonly code?: number;
  readonly detail?: string;
  readonly posixError?: number;
  uploaded?: boolean;
}

export interface LinkDropInput {
  readonly cause: LinkDropCause;
  readonly transport: LinkDropTransport;
  readonly code?: number;
  readonly detail?: string;
  readonly posixError?: number;
  readonly at?: number;
}

export interface JournalStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface LinkDropJournalOptions {
  readonly storage?: JournalStorageLike | null;
  readonly maxEntries?: number;
  readonly now?: () => number;
  readonly generateId?: () => string;
}

export const LINK_DROP_STORAGE_PREFIX = 'enso-phone-link-drops:';
export const LINK_DROP_MAX_ENTRIES = 50;

const VALID_CAUSES: ReadonlySet<string> = new Set<LinkDropCause>([
  'server-closed',
  'socket-error',
  'network-change',
  'route-switch',
  'heartbeat',
  'resume-check',
  'stalled',
  'handshake',
  'dial-failed',
  'quic-fallback',
  'background-abort',
  'client',
]);

const VALID_TRANSPORTS: ReadonlySet<string> = new Set<LinkDropTransport>(['quic', 'wss', 'direct']);

export function linkDropStorageKey(pairId: string): string {
  return `${LINK_DROP_STORAGE_PREFIX}${pairId}`;
}

export function isLinkDropCause(value: unknown): value is LinkDropCause {
  return typeof value === 'string' && VALID_CAUSES.has(value);
}

/** 从原生 iOS NWError 文本或结构化 reason 中提取 POSIX 错误码 */
export function extractPosixError(text?: string): number | undefined {
  if (!text) return undefined;
  const structured = /\bposix=(\d+)\b/.exec(text);
  if (structured) return Number(structured[1]);
  const rawVal = /POSIXErrorCode\(rawValue:\s*(\d+)\)/.exec(text);
  if (rawVal) return Number(rawVal[1]);
  const shortVal = /POSIXErrorCode\((\d+)\)/.exec(text);
  if (shortVal) return Number(shortVal[1]);
  if (/\bECONNABORTED\b/.test(text)) return 53;
  if (/\bENOMEM\b/.test(text)) return 12;
  if (/\bENETDOWN\b/.test(text)) return 50;
  if (/\bENETUNREACH\b/.test(text)) return 51;
  if (/\bECONNRESET\b/.test(text)) return 54;
  if (/\bETIMEDOUT\b/.test(text)) return 60;
  if (/\bEHOSTUNREACH\b/.test(text)) return 65;
  return undefined;
}

/** 将关闭码与原生/传输 reason 归一为结构化断链原因与 POSIX 码 */
export function classifyLinkDrop(input: {
  readonly code?: number | null;
  readonly reason?: string;
  readonly transport: LinkDropTransport;
  readonly wasOpen?: boolean;
  readonly fallbackCause?: LinkDropCause;
}): { readonly cause: LinkDropCause; readonly posixError?: number; readonly detail?: string } {
  const reason = input.reason?.trim() || undefined;
  const posixError = extractPosixError(reason);

  const explicitCause = reason ? /\bcause=([a-z-]+)\b/.exec(reason)?.[1] : undefined;
  if (explicitCause && isLinkDropCause(explicitCause)) {
    return {
      cause: explicitCause,
      ...(posixError !== undefined ? { posixError } : {}),
      ...(reason ? { detail: reason.slice(0, 200) } : {}),
    };
  }

  let cause: LinkDropCause;
  if (posixError === 53 || reason?.includes('background-abort')) {
    cause = 'background-abort';
  } else if (posixError === 50 || posixError === 51 || posixError === 54 || posixError === 65) {
    cause = 'network-change';
  } else if (posixError === 60) {
    cause = input.wasOpen ? 'stalled' : 'handshake';
  } else if (reason?.includes('happy-eyeballs') || reason?.includes('quic-timeout')) {
    cause = 'quic-fallback';
  } else if (reason?.includes('hedged-deadline') || reason?.includes('startup-deadline')) {
    cause = 'handshake';
  } else if (input.wasOpen === false) {
    cause = input.fallbackCause ?? 'dial-failed';
  } else {
    cause = input.fallbackCause ?? 'server-closed';
  }

  return {
    cause,
    ...(posixError !== undefined ? { posixError } : {}),
    ...(reason ? { detail: reason.slice(0, 200) } : {}),
  };
}

function defaultStorage(): JournalStorageLike | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

function defaultId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `drop-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function sanitizeEntry(raw: unknown): LinkDropEntry | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (
    typeof r.id !== 'string' ||
    r.id.length === 0 ||
    typeof r.at !== 'number' ||
    !Number.isFinite(r.at) ||
    !isLinkDropCause(r.cause) ||
    typeof r.transport !== 'string' ||
    !VALID_TRANSPORTS.has(r.transport)
  ) {
    return null;
  }
  return {
    id: r.id,
    at: r.at,
    cause: r.cause,
    transport: r.transport as LinkDropTransport,
    ...(typeof r.code === 'number' && Number.isInteger(r.code) ? { code: r.code } : {}),
    ...(typeof r.detail === 'string' && r.detail ? { detail: r.detail.slice(0, 200) } : {}),
    ...(typeof r.posixError === 'number' && Number.isInteger(r.posixError)
      ? { posixError: r.posixError }
      : {}),
    ...(r.uploaded === true ? { uploaded: true } : {}),
  };
}

export function formatLinkDropLines(entries: readonly LinkDropEntry[]): string[] {
  return entries.map((e) => {
    const clock = new Date(e.at).toISOString();
    const parts = [clock, e.transport, e.cause];
    if (e.code !== undefined) parts.push(`code=${e.code}`);
    if (e.posixError !== undefined) parts.push(`posix=${e.posixError}`);
    if (e.detail) parts.push(e.detail);
    return parts.join(' ');
  });
}

export class LinkDropJournal {
  private readonly storageKey: string;
  private readonly storage: JournalStorageLike | null;
  private readonly maxEntries: number;
  private readonly now: () => number;
  private readonly generateId: () => string;
  private items: LinkDropEntry[] = [];

  constructor(
    readonly pairId: string,
    options: LinkDropJournalOptions = {}
  ) {
    this.storageKey = linkDropStorageKey(pairId);
    this.storage = options.storage === undefined ? defaultStorage() : options.storage;
    this.maxEntries = Math.max(1, options.maxEntries ?? LINK_DROP_MAX_ENTRIES);
    this.now = options.now ?? Date.now;
    this.generateId = options.generateId ?? defaultId;
    this.load();
  }

  private load(): void {
    if (!this.storage) return;
    let raw: string | null = null;
    try {
      raw = this.storage.getItem(this.storageKey);
    } catch {
      return;
    }
    if (!raw) return;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!Array.isArray(parsed)) return;
      const valid: LinkDropEntry[] = [];
      for (const item of parsed) {
        const clean = sanitizeEntry(item);
        if (clean) valid.push(clean);
      }
      if (valid.length > this.maxEntries) {
        valid.splice(0, valid.length - this.maxEntries);
      }
      this.items = valid;
    } catch {}
  }

  private persist(): void {
    if (!this.storage) return;
    try {
      if (this.items.length === 0) {
        this.storage.removeItem(this.storageKey);
      } else {
        this.storage.setItem(this.storageKey, JSON.stringify(this.items));
      }
    } catch {}
  }

  record(input: LinkDropInput): LinkDropEntry {
    const posixError = input.posixError ?? extractPosixError(input.detail);
    const entry: LinkDropEntry = {
      id: this.generateId(),
      at: input.at ?? this.now(),
      cause: input.cause,
      transport: input.transport,
      ...(input.code !== undefined ? { code: input.code } : {}),
      ...(input.detail ? { detail: input.detail.slice(0, 200) } : {}),
      ...(posixError !== undefined ? { posixError } : {}),
    };
    this.items.push(entry);
    if (this.items.length > this.maxEntries) {
      this.items.splice(0, this.items.length - this.maxEntries);
    }
    this.persist();
    return { ...entry };
  }

  entries(): LinkDropEntry[] {
    return this.items.map((e) => ({ ...e }));
  }

  pendingUpload(): LinkDropEntry[] {
    return this.items.filter((e) => e.uploaded !== true).map((e) => ({ ...e }));
  }

  toReports(entries: readonly LinkDropEntry[] = this.pendingUpload()): LinkDropReport[] {
    return entries.map((e) => ({
      id: e.id,
      at: e.at,
      cause: e.cause,
      transport: e.transport,
      ...(e.code !== undefined ? { code: e.code } : {}),
      ...(e.detail !== undefined ? { detail: e.detail } : {}),
      ...(e.posixError !== undefined ? { posixError: e.posixError } : {}),
    }));
  }

  markUploaded(ids: readonly string[]): void {
    if (ids.length === 0) return;
    const set = new Set(ids);
    let changed = false;
    for (const item of this.items) {
      if (set.has(item.id) && item.uploaded !== true) {
        item.uploaded = true;
        changed = true;
      }
    }
    if (changed) this.persist();
  }

  formatLines(): string[] {
    return formatLinkDropLines(this.items);
  }

  clear(): void {
    this.items = [];
    this.persist();
  }
}
