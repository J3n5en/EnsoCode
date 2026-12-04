import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { CompleteRequest, CompleteResponse } from './types';

export interface CacheKeyParts {
  sampleKey: string;
  /** 同一样本内第几次模型调用（多步只读工具回放时每步一份） */
  step: number;
  promptHash: string;
  model: string;
}

export function cacheKey(parts: CacheKeyParts): string {
  return createHash('sha256')
    .update(`${parts.sampleKey}\n${parts.step}\n${parts.promptHash}\n${parts.model}`)
    .digest('hex');
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object')
    return `{${Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`)
      .join(',')}}`;
  return JSON.stringify(value) ?? 'null';
}

/** 发给模型的有效载荷（系统提示、消息、工具）的哈希；调用方可先脱敏再传入 */
export function payloadHash(
  request: Pick<CompleteRequest, 'system' | 'messages' | 'tools' | 'maxTokens'>
): string {
  return createHash('sha256')
    .update(
      canonical({
        system: request.system,
        messages: request.messages,
        tools: request.tools ?? [],
        maxTokens: request.maxTokens,
      })
    )
    .digest('hex');
}

export interface CachedCall {
  key: string;
  sampleKey: string;
  step: number;
  promptHash: string;
  model: string;
  savedAt: string;
  response: CompleteResponse;
}

export interface ResponseCache {
  get(key: string): CachedCall | null;
  put(entry: CachedCall): void;
}

/** AUDIT/replay/cache/<key>.json；损坏文件当未命中 */
export function fileCache(dir: string): ResponseCache {
  return {
    get(key) {
      try {
        const parsed = JSON.parse(
          readFileSync(path.join(dir, `${key}.json`), 'utf8')
        ) as CachedCall;
        return parsed && parsed.key === key && parsed.response ? parsed : null;
      } catch {
        return null;
      }
    },
    put(entry) {
      mkdirSync(dir, { recursive: true });
      const file = path.join(dir, `${entry.key}.json`);
      const tmp = `${file}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(entry));
      renameSync(tmp, file);
    },
  };
}

export function memoryCache(): ResponseCache & { entries: Map<string, CachedCall> } {
  const entries = new Map<string, CachedCall>();
  return {
    entries,
    get: (key) => entries.get(key) ?? null,
    put: (entry) => {
      entries.set(entry.key, entry);
    },
  };
}
