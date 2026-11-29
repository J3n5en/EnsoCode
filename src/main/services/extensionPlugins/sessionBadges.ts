import {
  MAX_SESSION_BADGE_SESSIONS,
  type SessionBadge,
  type SessionBadgeBoardView,
  type SessionBadgeUpdate,
} from '@shared/extensionPlugins/sessionBadges';

/** 插件 → 会话 → 槽位 → 徽标。只在内存：应用重启、停用、卸载后清空 */
export class SessionBadgeBoard {
  private readonly plugins = new Map<string, Map<string, Map<string, SessionBadge>>>();

  get view(): SessionBadgeBoardView {
    return this.plugins;
  }

  /** 整批生效或整批拒绝；changed 为 false 表示内容没变，不用推送 */
  apply(
    pluginId: string,
    updates: readonly SessionBadgeUpdate[]
  ): { ok: true; changed: boolean } | { ok: false; error: string } {
    const sessions = this.plugins.get(pluginId) ?? new Map<string, Map<string, SessionBadge>>();
    const added = new Set(
      updates.filter((u) => u.badge !== null && !sessions.has(u.sessionId)).map((u) => u.sessionId)
    );
    if (sessions.size + added.size > MAX_SESSION_BADGE_SESSIONS)
      return { ok: false, error: `每个插件最多给 ${MAX_SESSION_BADGE_SESSIONS} 个会话挂徽标` };
    let changed = false;
    for (const { sessionId, id, badge } of updates) {
      const slots = sessions.get(sessionId);
      if (badge === null) {
        if (!slots?.delete(id)) continue;
        changed = true;
        if (slots.size === 0) sessions.delete(sessionId);
        continue;
      }
      if (JSON.stringify(slots?.get(id)) === JSON.stringify(badge)) continue;
      changed = true;
      if (slots) slots.set(id, badge);
      else sessions.set(sessionId, new Map([[id, badge]]));
    }
    if (sessions.size > 0) this.plugins.set(pluginId, sessions);
    else this.plugins.delete(pluginId);
    return { ok: true, changed };
  }

  clearPlugin(pluginId: string): boolean {
    return this.plugins.delete(pluginId);
  }

  forgetSession(sessionId: string): boolean {
    let changed = false;
    for (const [pluginId, sessions] of this.plugins) {
      if (!sessions.delete(sessionId)) continue;
      changed = true;
      if (sessions.size === 0) this.plugins.delete(pluginId);
    }
    return changed;
  }
}
