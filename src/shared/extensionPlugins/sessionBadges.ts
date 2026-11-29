/** 侧栏会话行上的插件徽标：清单声明槽位，main.mjs 经 enso.session.setBadges 运行期填 */

import { STATUS_TONES, type StatusTone } from './statusItems';

/** 每个插件最多声明的槽位数，也就是每个插件在一行上的徽标上限 */
export const MAX_SESSION_BADGE_SLOTS = 3;
export const MAX_SESSION_BADGE_TITLE = 40;
export const MAX_SESSION_BADGE_TEXT = 16;
export const MAX_SESSION_BADGE_TOOLTIP = 120;
/** 一次 setBadges 最多几条 */
export const MAX_SESSION_BADGE_UPDATES = 50;
/** 每个插件最多同时给几个会话挂徽标 */
export const MAX_SESSION_BADGE_SESSIONS = 500;
export const MAX_SESSION_ID_LENGTH = 256;

export interface PluginSessionBadgeContrib {
  id: string;
  title: string;
  /** 点击徽标打开的本插件侧栏页面 id（contributes.views） */
  view?: string;
}

/** 作者传入的一条更新；badge 为 null 清掉该槽位 */
export interface SessionBadgeInput {
  sessionId: string;
  id: string;
  badge: {
    text?: string;
    count?: number;
    tone?: StatusTone;
    tooltip?: string;
  } | null;
}

export type SessionBadge = ({ text: string; count?: never } | { count: number; text?: never }) & {
  tone: StatusTone;
  tooltip?: string;
};

export interface SessionBadgeUpdate {
  /** 已归一到根会话 */
  sessionId: string;
  id: string;
  badge: SessionBadge | null;
}

/** 渲染层拿到的一枚徽标 */
export interface SessionBadgeView {
  pluginId: string;
  id: string;
  text: string;
  tone: StatusTone;
  tooltip: string;
  viewId?: string;
  viewTitle?: string;
}

export type SessionBadgeSnapshot = Record<string, SessionBadgeView[]>;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const BADGE_KEYS = new Set(['text', 'count', 'tone', 'tooltip']);
const UPDATE_KEYS = new Set(['sessionId', 'id', 'badge']);

/** 会话 id 归一到根会话：侧栏只列根会话，coworker 是 `<根>::<子>` */
export function parseBadgeSessionId(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_SESSION_ID_LENGTH)
    return null;
  const root = raw.split('::')[0];
  return root.length > 0 ? root : null;
}

function parseBadge(raw: unknown): SessionBadge | null | string {
  if (raw === null) return null;
  if (!isRecord(raw) || Object.keys(raw).some((key) => !BADGE_KEYS.has(key)))
    return 'badge 只能是 null 或 { text | count, tone?, tooltip? }';
  if (raw.tone !== undefined && !(STATUS_TONES as readonly unknown[]).includes(raw.tone))
    return `tone 只能是 ${STATUS_TONES.join('、')}`;
  const tone = (raw.tone as StatusTone | undefined) ?? 'neutral';
  let tooltip: string | undefined;
  if (raw.tooltip !== undefined) {
    if (typeof raw.tooltip !== 'string' || raw.tooltip.length > MAX_SESSION_BADGE_TOOLTIP)
      return `tooltip 须是不超过 ${MAX_SESSION_BADGE_TOOLTIP} 字符的字符串`;
    tooltip = raw.tooltip.trim() || undefined;
  }
  const extra = tooltip !== undefined ? { tooltip } : {};
  if ((raw.text === undefined) === (raw.count === undefined)) return 'text 与 count 必须二选一';
  if (raw.count !== undefined) {
    if (!Number.isSafeInteger(raw.count) || (raw.count as number) < 0) return 'count 须是非负整数';
    return { count: raw.count as number, tone, ...extra };
  }
  const text = typeof raw.text === 'string' ? raw.text.trim() : '';
  if (text.length === 0 || text.length > MAX_SESSION_BADGE_TEXT)
    return `text 须是 1–${MAX_SESSION_BADGE_TEXT} 字符的字符串`;
  return { text, tone, ...extra };
}

/** 校验 setBadges 的入参；槽位须在清单 sessionBadges 里声明 */
export function parseBadgeUpdates(
  slots: readonly PluginSessionBadgeContrib[],
  raw: unknown
): { ok: true; updates: SessionBadgeUpdate[] } | { ok: false; error: string } {
  if (!Array.isArray(raw)) return { ok: false, error: 'updates 必须是数组' };
  if (raw.length > MAX_SESSION_BADGE_UPDATES)
    return { ok: false, error: `一次最多 ${MAX_SESSION_BADGE_UPDATES} 条更新` };
  const updates: SessionBadgeUpdate[] = [];
  for (const [index, item] of raw.entries()) {
    const fail = (error: string) => ({ ok: false as const, error: `updates[${index}]：${error}` });
    if (!isRecord(item) || Object.keys(item).some((key) => !UPDATE_KEYS.has(key)))
      return fail('须是 { sessionId, id, badge }');
    const sessionId = parseBadgeSessionId(item.sessionId);
    if (!sessionId) return fail('sessionId 不合法');
    if (typeof item.id !== 'string' || !slots.some((slot) => slot.id === item.id))
      return fail('id 未在清单 sessionBadges 中声明');
    if (!Object.hasOwn(item, 'badge')) return fail('缺少 badge（清除请传 null）');
    const badge = parseBadge(item.badge);
    if (typeof badge === 'string') return fail(badge);
    updates.push({ sessionId, id: item.id, badge });
  }
  return { ok: true, updates };
}

/** 插件 → 会话 → 槽位 → 徽标 */
export type SessionBadgeBoardView = ReadonlyMap<
  string,
  ReadonlyMap<string, ReadonlyMap<string, SessionBadge>>
>;

export interface SessionBadgeManifest {
  name: string;
  permissions: readonly string[];
  contributes: {
    views: readonly { id: string; title: string }[];
    sessionBadges?: readonly PluginSessionBadgeContrib[];
  };
}

export function badgeText(badge: SessionBadge): string {
  if (badge.count === undefined) return badge.text;
  return badge.count > 99 ? '99+' : String(badge.count);
}

/**
 * 投影成渲染层快照：未启用、失去 session.badge 或槽位已不在清单里的一律丢弃，
 * 所以换版缩小清单不需要另外清理。count 为 0 不显示。按插件 id、再按清单槽位顺序排。
 */
export function projectSessionBadges(
  board: SessionBadgeBoardView,
  manifestOf: (pluginId: string) => SessionBadgeManifest | null
): SessionBadgeSnapshot {
  const out = new Map<string, SessionBadgeView[]>();
  for (const pluginId of [...board.keys()].sort()) {
    const manifest = manifestOf(pluginId);
    if (!manifest?.permissions.includes('session.badge')) continue;
    const slots = manifest.contributes.sessionBadges ?? [];
    for (const [sessionId, bySlot] of board.get(pluginId) ?? []) {
      for (const slot of slots) {
        const badge = bySlot.get(slot.id);
        if (!badge || badge.count === 0) continue;
        const view = slot.view
          ? manifest.contributes.views.find((v) => v.id === slot.view)
          : undefined;
        const list = out.get(sessionId) ?? [];
        out.set(sessionId, list);
        list.push({
          pluginId,
          id: slot.id,
          text: badgeText(badge),
          tone: badge.tone,
          tooltip: badge.tooltip ?? `${manifest.name} · ${slot.title}`,
          ...(view ? { viewId: view.id, viewTitle: view.title } : {}),
        });
      }
    }
  }
  return Object.fromEntries(out);
}
