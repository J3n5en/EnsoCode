import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const MAX_SESSION_METADATA_BYTES = 8 * 1024;
export const MAX_SESSION_METADATA_FILE_BYTES = 1024 * 1024;
const ID = /^[a-z][a-z0-9]*(\.[a-z0-9]+)+$/;
const DIR = 'session-metadata';

type SetResult = { ok: true } | { ok: false; code: 'INVALID_ARGS' | 'TOO_LARGE'; error: string };

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * 插件按会话存的不透明数据：每插件一个 `{ version: 1, sessions }` 文件，宿主不解读值。
 * 单个会话序列化后不超过 8KB，每插件文件不超过 1MB。停用保留，卸载删文件，删会话时删对应键。
 */
export class SessionMetadataStore {
  /** 插件 → 会话 → 值的 JSON 文本；懒加载 */
  private readonly cache = new Map<string, Map<string, string>>();

  constructor(private readonly root: string) {}

  get(pluginId: string, sessionId: string): unknown {
    const text = this.load(pluginId).get(sessionId);
    return text === undefined ? null : JSON.parse(text);
  }

  list(pluginId: string): Record<string, unknown> {
    return Object.fromEntries(
      [...this.load(pluginId)].map(([sessionId, text]) => [sessionId, JSON.parse(text)])
    );
  }

  set(pluginId: string, sessionId: string, value: unknown): SetResult {
    if (!ID.test(pluginId)) return { ok: false, code: 'INVALID_ARGS', error: '插件 id 不合法' };
    let encoded: string | undefined;
    if (value !== null) {
      try {
        encoded = JSON.stringify(value);
      } catch {
        encoded = undefined;
      }
      if (encoded === undefined)
        return { ok: false, code: 'INVALID_ARGS', error: 'value 不能序列化为 JSON' };
      if (Buffer.byteLength(encoded) > MAX_SESSION_METADATA_BYTES)
        return { ok: false, code: 'TOO_LARGE', error: '单个会话的元数据超过 8KB' };
    }
    const next = new Map(this.load(pluginId));
    if (encoded === undefined) {
      if (!next.delete(sessionId)) return { ok: true };
    } else next.set(sessionId, encoded);
    const text = serialize(next);
    // 删除只会变小，不拦；否则文件一旦超限（如手改过）连删都删不掉
    if (encoded !== undefined && Buffer.byteLength(text) > MAX_SESSION_METADATA_FILE_BYTES)
      return { ok: false, code: 'TOO_LARGE', error: '本插件的会话元数据合计超过 1MB' };
    this.write(pluginId, next, text);
    return { ok: true };
  }

  /** 会话删除：所有插件里删掉这个会话的键；单个插件写盘失败跳过，不阻断删会话 */
  forgetSession(sessionId: string): void {
    let names: string[];
    try {
      names = readdirSync(join(this.root, DIR));
    } catch {
      return;
    }
    for (const name of names) {
      const pluginId = name.endsWith('.json') ? name.slice(0, -5) : '';
      if (!ID.test(pluginId)) continue;
      const current = this.load(pluginId);
      if (!current.has(sessionId)) continue;
      const next = new Map(current);
      next.delete(sessionId);
      try {
        this.write(pluginId, next, serialize(next));
      } catch {
        // 磁盘错误时保留这个插件的旧值，下次删同一会话或插件写入时再收敛
      }
    }
  }

  remove(pluginId: string): void {
    this.cache.delete(pluginId);
    if (ID.test(pluginId)) rmSync(this.path(pluginId), { force: true });
  }

  private load(pluginId: string): Map<string, string> {
    const cached = this.cache.get(pluginId);
    if (cached) return cached;
    const entries = new Map<string, string>();
    if (ID.test(pluginId)) {
      try {
        const raw: unknown = JSON.parse(readFileSync(this.path(pluginId), 'utf8'));
        if (isRecord(raw) && raw.version === 1 && isRecord(raw.sessions))
          for (const [sessionId, value] of Object.entries(raw.sessions))
            entries.set(sessionId, JSON.stringify(value));
      } catch {
        // 没有文件或坏文件按空处理，同侧栏页面状态
      }
    }
    this.cache.set(pluginId, entries);
    return entries;
  }

  private write(pluginId: string, next: Map<string, string>, text: string): void {
    const target = this.path(pluginId);
    if (next.size === 0) rmSync(target, { force: true });
    else {
      mkdirSync(join(this.root, DIR), { recursive: true });
      const tmp = `${target}.${process.pid}.tmp`;
      writeFileSync(tmp, text, { mode: 0o600 });
      renameSync(tmp, target);
    }
    this.cache.set(pluginId, next);
  }

  private path(pluginId: string): string {
    return join(this.root, DIR, `${pluginId}.json`);
  }
}

/** 值已是 JSON 文本，直接拼，不再反序列化一遍 */
function serialize(entries: Map<string, string>): string {
  const body = [...entries].map(([key, text]) => `${JSON.stringify(key)}:${text}`).join(',');
  return `{"version":1,"sessions":{${body}}}`;
}
