import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const ID = /^[a-z][a-z0-9]*(\.[a-z0-9]+)+$/;
const DIR = 'inject-grants';
const MAX_SESSIONS_PER_PLUGIN = 200;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

function rootSession(sessionId: string): string {
  const sep = sessionId.indexOf('::');
  return sep === -1 ? sessionId : sessionId.slice(0, sep);
}

/**
 * 宿主侧登记的「插件 → 曾主动调用过它的根会话」白名单。
 * 用于定时任务（schedules）或常驻进程在脱离原始 invocation 后回投原会话，
 * 无需用户为插件打开全局「向任意会话发送消息」。
 * 停用保留，卸载删文件，删会话时从所有插件中移除。
 */
export class PluginInjectGrantStore {
  private readonly cache = new Map<string, string[]>();

  constructor(private readonly root: string) {}

  has(pluginId: string, sessionId: string): boolean {
    if (!ID.test(pluginId) || !sessionId) return false;
    const root = rootSession(sessionId);
    return this.load(pluginId).includes(root);
  }

  /** 写盘失败只是不登记（回投照旧要跨会话授权），不能让触发它的工具调用失败 */
  grant(pluginId: string, sessionId: string): void {
    if (!ID.test(pluginId) || !sessionId) return;
    const root = rootSession(sessionId);
    const current = this.load(pluginId);
    if (current[current.length - 1] === root) return;
    const next = current.filter((id) => id !== root);
    next.push(root);
    try {
      this.write(pluginId, next.slice(-MAX_SESSIONS_PER_PLUGIN));
    } catch {
      // 磁盘错误：保持旧白名单
    }
  }

  /** 会话删除：从所有插件白名单里移除该会话；单个插件写盘失败跳过，不阻断删会话 */
  forgetSession(sessionId: string): void {
    const root = rootSession(sessionId);
    const ids = new Set<string>(this.cache.keys());
    try {
      for (const name of readdirSync(join(this.root, DIR))) {
        if (name.endsWith('.json')) {
          const pluginId = name.slice(0, -5);
          if (ID.test(pluginId)) ids.add(pluginId);
        }
      }
    } catch {
      // 目录不存在时只清内存缓存
    }
    for (const pluginId of ids) {
      const current = this.load(pluginId);
      if (!current.includes(root)) continue;
      const next = current.filter((id) => id !== root);
      try {
        this.write(pluginId, next);
      } catch {
        // 磁盘错误时不阻断删除流程
      }
    }
  }

  remove(pluginId: string): void {
    this.cache.delete(pluginId);
    if (ID.test(pluginId)) rmSync(this.path(pluginId), { force: true });
  }

  private load(pluginId: string): string[] {
    const cached = this.cache.get(pluginId);
    if (cached) return cached;
    const list: string[] = [];
    if (ID.test(pluginId)) {
      try {
        const raw: unknown = JSON.parse(readFileSync(this.path(pluginId), 'utf8'));
        if (isRecord(raw) && raw.version === 1 && Array.isArray(raw.sessions)) {
          const seen = new Set<string>();
          for (const entry of raw.sessions) {
            if (typeof entry === 'string' && entry.length > 0 && !seen.has(entry)) {
              seen.add(entry);
              list.push(entry);
            }
          }
        }
      } catch {
        // 没有文件或损坏按空处理
      }
    }
    const trimmed = list.slice(-MAX_SESSIONS_PER_PLUGIN);
    this.cache.set(pluginId, trimmed);
    return trimmed;
  }

  private write(pluginId: string, next: string[]): void {
    const target = this.path(pluginId);
    if (next.length === 0) {
      rmSync(target, { force: true });
    } else {
      mkdirSync(join(this.root, DIR), { recursive: true });
      const tmp = `${target}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify({ version: 1, sessions: next }), { mode: 0o600 });
      renameSync(tmp, target);
    }
    this.cache.set(pluginId, next);
  }

  private path(pluginId: string): string {
    return join(this.root, DIR, `${pluginId}.json`);
  }
}
