import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, renameSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { readdir, stat, unlink } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { app } from '@platform';
import { chatImageUrl } from '@shared/localImage';
import type {
  PriorGenerationEntry,
  ProjectedMessage,
  ProjectedPart,
  RendererAgentEvent,
} from '@shared/types/agent';

/** 大于 32KB 的解码图片外置到磁盘缓存，小图标/缩略图保持内联避免额外 I/O */
export const CHAT_IMAGE_EXTERNALIZE_MIN_BYTES = 32 * 1024;
/** 磁盘缓存总大小上限（LRU 淘汰） */
export const CHAT_IMAGE_MAX_BYTES = 200 * 1024 * 1024;
/** 磁盘缓存最长保留天数 */
export const CHAT_IMAGE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

const PRUNE_INTERVAL_MS = 5 * 60 * 1000;
const STALE_TMP_AGE_MS = 60 * 60 * 1000;
const MAX_KNOWN_FILES = 2048;

/** 严格匹配 <64位小写sha256>.<允许的扩展名> */
export const CHAT_IMAGE_FILENAME_RE = /^[0-9a-f]{64}\.(png|jpg|jpeg|gif|webp|bmp|svg|avif)$/;

// svg 不外置：保持 data: 内联（隔离源），不经 /desk/li/ 以 image/svg+xml 同源下发
const MIME_TO_EXT: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/bmp': 'bmp',
  'image/avif': 'avif',
};

export interface ChatImageCacheOptions {
  cacheDir?: string;
  minBytes?: number;
  maxBytes?: number;
  maxAgeMs?: number;
  /** 测试用：跳过自动异步清理调度 */
  skipAutoPrune?: boolean;
}

const knownFilesByDir = new Map<string, Set<string>>();
const lastPruneAtByDir = new Map<string, number>();
const pruningDirs = new Set<string>();
let tmpSeq = 0;

export function defaultChatImageCacheDir(): string {
  return join(app.getPath('userData'), 'cache', 'chat-images');
}

export function isValidChatImageFilename(filename: string): boolean {
  return typeof filename === 'string' && CHAT_IMAGE_FILENAME_RE.test(filename);
}

/**
 * 将缓存文件名解析为严格位于 cacheDir 内的绝对路径；
 * 拒绝任何路径穿越、非 sha256 文件名或非法扩展名。
 */
export function resolveChatImageCachePath(
  filename: string,
  cacheDir: string = defaultChatImageCacheDir()
): string | null {
  if (!isValidChatImageFilename(filename)) return null;
  const root = resolve(cacheDir);
  const target = resolve(root, filename);
  const rel = relative(root, target);
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel) || rel.includes(sep)) {
    return null;
  }
  return target;
}

function knownSetFor(cacheDir: string): Set<string> {
  let set = knownFilesByDir.get(cacheDir);
  if (!set) {
    set = new Set<string>();
    knownFilesByDir.set(cacheDir, set);
  }
  return set;
}

function rememberFile(cacheDir: string, filename: string): void {
  const set = knownSetFor(cacheDir);
  set.delete(filename);
  set.add(filename);
  while (set.size > MAX_KNOWN_FILES) {
    const oldest = set.values().next().value;
    if (oldest === undefined) break;
    set.delete(oldest);
  }
}

function extensionForMime(mimeType: string): string | null {
  const normalized = mimeType.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  return MIME_TO_EXT[normalized] ?? null;
}

function touchMtimeQuietly(filePath: string): void {
  try {
    const now = new Date();
    utimesSync(filePath, now, now);
  } catch {
    // 忽略并发删除或只读文件系统错误
  }
}

/**
 * 将单张 base64 图片按内容寻址写入缓存目录，返回 `local-image://chat-image/<sha256>.<ext>`。
 * 体积 <= minBytes、MIME 不在白名单、或写入失败时返回 null（调用方保留内联 data）。
 */
export function cacheBase64Image(
  data: string,
  mimeType: string,
  options: ChatImageCacheOptions = {}
): string | null {
  const minBytes = options.minBytes ?? CHAT_IMAGE_EXTERNALIZE_MIN_BYTES;
  // base64 长度总是 >= 原始字节数 * 4/3；先做廉价长度剪枝，避免为小图标分配 Buffer
  if (data.length <= minBytes) return null;

  const ext = extensionForMime(mimeType);
  if (!ext) return null;

  const bytes = Buffer.from(data, 'base64');
  if (bytes.byteLength <= minBytes) return null;

  const hash = createHash('sha256').update(bytes).digest('hex');
  const filename = `${hash}.${ext}`;
  const cacheDir = resolve(options.cacheDir ?? defaultChatImageCacheDir());
  const target = resolveChatImageCachePath(filename, cacheDir);
  if (!target) return null;

  const known = knownSetFor(cacheDir);
  if (known.has(filename) && existsSync(target)) {
    rememberFile(cacheDir, filename);
    touchMtimeQuietly(target);
    return chatImageUrl(filename);
  }

  try {
    mkdirSync(cacheDir, { recursive: true });
    if (existsSync(target)) {
      rememberFile(cacheDir, filename);
      touchMtimeQuietly(target);
      return chatImageUrl(filename);
    }
    const tmpPath = join(cacheDir, `.tmp-${process.pid}-${++tmpSeq}`);
    try {
      writeFileSync(tmpPath, bytes, { flag: 'wx' });
      renameSync(tmpPath, target);
    } catch (error) {
      try {
        unlinkSync(tmpPath);
      } catch {
        // ignore cleanup error
      }
      if (!existsSync(target)) throw error;
    }
    rememberFile(cacheDir, filename);
    if (!options.skipAutoPrune) {
      schedulePruneChatImageCache(cacheDir, options);
    }
    return chatImageUrl(filename);
  } catch {
    return null;
  }
}

export function externalizeProjectedPart(
  part: ProjectedPart,
  options?: ChatImageCacheOptions
): ProjectedPart {
  if (part.type !== 'image' || part.imageUrl || typeof part.data !== 'string') {
    return part;
  }
  const imageUrl = cacheBase64Image(part.data, part.mimeType, options);
  if (!imageUrl) return part;
  return { type: 'image', mimeType: part.mimeType, imageUrl };
}

export function externalizeProjectedMessage(
  message: ProjectedMessage,
  options?: ChatImageCacheOptions
): ProjectedMessage {
  if (!Array.isArray(message.content) || message.content.length === 0) return message;
  let changed = false;
  const content = message.content.map((part) => {
    const next = externalizeProjectedPart(part, options);
    if (next !== part) changed = true;
    return next;
  });
  return changed ? { ...message, content } : message;
}

export function externalizeProjectedImages(
  messages: ProjectedMessage[],
  options?: ChatImageCacheOptions
): ProjectedMessage[] {
  if (messages.length === 0) return messages;
  let changed = false;
  const next = messages.map((message) => {
    const updated = externalizeProjectedMessage(message, options);
    if (updated !== message) changed = true;
    return updated;
  });
  return changed ? next : messages;
}

export function externalizePriorGenerationEntries(
  entries: PriorGenerationEntry[],
  options?: ChatImageCacheOptions
): PriorGenerationEntry[] {
  if (entries.length === 0) return entries;
  let changed = false;
  const next = entries.map((entry) => {
    if (!('content' in entry) || !Array.isArray(entry.content)) return entry;
    const updated = externalizeProjectedMessage(entry, options);
    if (updated !== entry) changed = true;
    return updated;
  });
  return changed ? next : entries;
}

export function externalizeAgentEvent(
  event: RendererAgentEvent,
  options?: ChatImageCacheOptions
): RendererAgentEvent {
  if (event.type === 'message-upsert') {
    const message = externalizeProjectedMessage(event.message, options);
    return message === event.message ? event : { ...event, message };
  }
  if (event.type === 'snapshot') {
    let changed = false;
    const sessions = event.sessions.map((session) => {
      const messages = externalizeProjectedImages(session.messages, options);
      if (messages === session.messages) return session;
      changed = true;
      return { ...session, messages };
    });
    return changed ? { ...event, sessions } : event;
  }
  return event;
}

export interface PruneChatImageCacheResult {
  removedCount: number;
  removedBytes: number;
  remainingBytes: number;
}

/**
 * 按 7 天过期 + 200MB 总量上限执行 LRU 清理，同时清掉遗留的临时文件。
 */
export async function pruneChatImageCache(
  cacheDir: string = defaultChatImageCacheDir(),
  options: { maxBytes?: number; maxAgeMs?: number; now?: number } = {}
): Promise<PruneChatImageCacheResult> {
  const root = resolve(cacheDir);
  const maxBytes = options.maxBytes ?? CHAT_IMAGE_MAX_BYTES;
  const maxAgeMs = options.maxAgeMs ?? CHAT_IMAGE_MAX_AGE_MS;
  const now = options.now ?? Date.now();
  const known = knownFilesByDir.get(root);

  let names: string[];
  try {
    names = await readdir(root);
  } catch {
    return { removedCount: 0, removedBytes: 0, remainingBytes: 0 };
  }

  let removedCount = 0;
  let removedBytes = 0;
  const kept: { name: string; path: string; size: number; lastUsedMs: number }[] = [];

  for (const name of names) {
    const fullPath = join(root, name);
    let info: Awaited<ReturnType<typeof stat>>;
    try {
      info = await stat(fullPath);
    } catch {
      continue;
    }
    if (!info.isFile()) continue;

    if (name.startsWith('.tmp-')) {
      if (now - info.mtimeMs > STALE_TMP_AGE_MS) {
        try {
          await unlink(fullPath);
        } catch {
          // ignore
        }
      }
      continue;
    }

    if (!isValidChatImageFilename(name)) continue;
    // 本次运行已把 URL 发给渲染层的文件不删：界面不会为它重新拉历史，删了就是裂图；下次启动再参与淘汰
    if (known?.has(name)) continue;

    const lastUsedMs = Math.max(info.mtimeMs, info.atimeMs);
    if (now - lastUsedMs > maxAgeMs) {
      try {
        await unlink(fullPath);
        known?.delete(name);
        removedCount += 1;
        removedBytes += info.size;
      } catch {
        // ignore
      }
      continue;
    }

    kept.push({ name, path: fullPath, size: info.size, lastUsedMs });
  }

  let totalBytes = kept.reduce((sum, entry) => sum + entry.size, 0);
  if (totalBytes > maxBytes) {
    kept.sort((a, b) => a.lastUsedMs - b.lastUsedMs);
    for (const entry of kept) {
      if (totalBytes <= maxBytes) break;
      if (known?.has(entry.name)) continue;
      try {
        await unlink(entry.path);
        known?.delete(entry.name);
        totalBytes -= entry.size;
        removedCount += 1;
        removedBytes += entry.size;
      } catch {
        // ignore
      }
    }
  }

  return { removedCount, removedBytes, remainingBytes: totalBytes };
}

function schedulePruneChatImageCache(cacheDir: string, options: ChatImageCacheOptions): void {
  const now = Date.now();
  const last = lastPruneAtByDir.get(cacheDir) ?? 0;
  if (now - last < PRUNE_INTERVAL_MS || pruningDirs.has(cacheDir)) return;
  lastPruneAtByDir.set(cacheDir, now);
  pruningDirs.add(cacheDir);
  const timer = setTimeout(() => {
    void pruneChatImageCache(cacheDir, {
      maxBytes: options.maxBytes,
      maxAgeMs: options.maxAgeMs,
    }).finally(() => {
      pruningDirs.delete(cacheDir);
    });
  }, 0);
  timer.unref?.();
}

/** 仅测试使用：清空内存中的缓存文件索引 */
export function resetChatImageCacheStateForTest(): void {
  knownFilesByDir.clear();
  lastPruneAtByDir.clear();
  pruningDirs.clear();
}
