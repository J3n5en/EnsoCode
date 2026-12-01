import { parsePairUri } from '@enso/pair';

/** 轻量配对链接解析：不引入配对 UI 或 tweetnacl，日常冷启动零额外开销 */

export function isPairPayload(value: string): boolean {
  try {
    parsePairUri(value);
    return true;
  } catch {
    return false;
  }
}

/** 从当前 URL 取出扫码直达的配对邀请，并立即从地址栏清掉（避免留在历史记录或刷新重复触发） */
export function takeInviteFromUrl(
  loc: Pick<Location, 'href' | 'pathname' | 'search' | 'hash'> = location,
  hist: Pick<History, 'replaceState'> = history
): string | null {
  if (!loc.hash && !loc.search) return null;
  if (!isPairPayload(loc.href)) return null;
  const invite = loc.href;
  const params = new URLSearchParams(loc.search);
  params.delete('pk');
  params.delete('relay');
  const query = params.toString();
  hist.replaceState(null, '', query ? `${loc.pathname}?${query}` : loc.pathname);
  return invite;
}
