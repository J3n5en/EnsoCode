/** 通知冷启动：iOS PWA 常忽略 openWindow 的 query，SW 先把 sessionId 写入 Cache。 */

export const LAUNCH_SESSION_CACHE = 'enso-phone-launch';
export const LAUNCH_SESSION_URL = '/__open-session';

const SESSION_ID_MAX = 200;
const SESSION_ID_RE = /^[\w.:-]+$/;
const SECRETARY_ID_MAX = 64;
const SECRETARY_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/i;
const SHARE_ID_MAX = 64;
const SHARE_ID_RE = /^[a-z0-9_-]{1,64}$/i;
const LAUNCH_INTENT_KINDS = [
  'open-secretary',
  'new-chat',
  'open-approvals',
  'send-message',
] as const;

export type LaunchIntentKind = (typeof LAUNCH_INTENT_KINDS)[number];

export interface LaunchIntent {
  kind: LaunchIntentKind;
  secretaryId?: string;
  text?: string;
}

export function parseShareId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const id = value.trim();
  if (!id || id.length > SHARE_ID_MAX) return null;
  if (!SHARE_ID_RE.test(id)) return null;
  return id;
}

export function parseShareIdFromSearch(search: string): string | null {
  if (typeof search !== 'string' || !search) return null;
  const query = search.startsWith('?') ? search.slice(1) : search;
  return parseShareId(new URLSearchParams(query).get('share'));
}

export function parseLaunchIntentFromSearch(search: string): LaunchIntent | null {
  if (typeof search !== 'string' || !search) return null;
  const query = search.startsWith('?') ? search.slice(1) : search;
  const params = new URLSearchParams(query);
  const rawKind = params.get('intent')?.trim();
  if (!rawKind || !(LAUNCH_INTENT_KINDS as readonly string[]).includes(rawKind)) return null;
  const kind = rawKind as LaunchIntentKind;
  const secretaryId = parseSecretaryId(params.get('secretary')) ?? undefined;
  const rawText = params.get('text')?.trim();
  const text = rawText ? rawText : undefined;
  if (kind === 'send-message' && !text) return null;
  return {
    kind,
    ...(secretaryId ? { secretaryId } : {}),
    ...(text ? { text } : {}),
  };
}

export function parseSessionId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const id = value.trim();
  if (!id || id.length > SESSION_ID_MAX) return null;
  if (!SESSION_ID_RE.test(id)) return null;
  return id;
}

export function parseSessionFromSearch(search: string): string | null {
  if (typeof search !== 'string' || !search) return null;
  const query = search.startsWith('?') ? search.slice(1) : search;
  return parseSessionId(new URLSearchParams(query).get('session'));
}

export function parseSecretaryId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const id = value.trim();
  if (!id || id.length > SECRETARY_ID_MAX) return null;
  if (!SECRETARY_ID_RE.test(id)) return null;
  return id;
}

export function parseSecretaryFromSearch(search: string): string | null {
  if (typeof search !== 'string' || !search) return null;
  const query = search.startsWith('?') ? search.slice(1) : search;
  return parseSecretaryId(new URLSearchParams(query).get('secretary'));
}

type LaunchCache = {
  match(url: RequestInfo): Promise<Response | undefined>;
  delete(url: RequestInfo): Promise<boolean>;
};

export type LaunchCaches = {
  open(name: string): Promise<LaunchCache>;
};

export async function takeStashedSessionId(
  cachesApi: LaunchCaches | undefined = typeof caches === 'undefined' ? undefined : caches
): Promise<string | null> {
  if (!cachesApi) return null;
  try {
    const cache = await cachesApi.open(LAUNCH_SESSION_CACHE);
    const res = await cache.match(LAUNCH_SESSION_URL);
    await cache.delete(LAUNCH_SESSION_URL);
    if (!res) return null;
    return parseSessionId(await res.text());
  } catch {
    return null;
  }
}
