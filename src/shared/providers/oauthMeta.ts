export const ANTIGRAVITY_PROVIDER_ID = 'google-antigravity';
export const DEVIN_PROVIDER_ID = 'devin';
export const QODER_PROVIDER_ID = 'qoder';
export const QODER_CN_PROVIDER_ID = 'qoder-cn';

/** 400 的 schema 报错带完整字段路径，300 字放不下；全文另经 redactUpstreamBody 进日志 */
const UPSTREAM_BODY_LIMIT = 2000;

/** 看起来像凭证的片段：Authorization 头、token 字段、Google 的 ya29. 前缀、JWT */
const SECRET_PATTERNS: readonly [RegExp, string][] = [
  [/\b(Bearer|Basic)\s+[\w\-._~+/]+=*/gi, '$1 [已脱敏]'],
  [
    /"(access_token|refresh_token|id_token|client_secret|authorization|api_key|apikey)"\s*:\s*"[^"]*"/gi,
    '"$1": "[已脱敏]"',
  ],
  [
    /\b(access_token|refresh_token|id_token|client_secret|authorization|api_key|apikey)=[^&\s"]+/gi,
    '$1=[已脱敏]',
  ],
  [/\bya29\.[\w\-._~+/]+=*/g, '[已脱敏]'],
  [/\beyJ[\w-]+\.[\w-]+\.[\w-]+/g, '[已脱敏]'],
];

/** 脱敏 + 压掉换行但不截断，只用于写日志 */
export function redactUpstreamBody(text: string): string {
  let safe = text;
  for (const [pattern, replacement] of SECRET_PATTERNS) safe = safe.replace(pattern, replacement);
  return safe.replace(/\s+/g, ' ').trim();
}

/**
 * 上游响应体必须先脱敏 + 截断才能进 `Error.message`。
 *
 * 这些错误会经 pi 的 `OauthLoginEvent.error` / worker 的 errorMessage 一路走到
 * 渲染层的登录框与聊天区，而 401 响应、企业代理的拦截页可能回显 Authorization
 * 头或几十 KB 的 HTML。所以先按整体脱敏（截断放最后，避免把 token 切成两半
 * 只脱敏掉前半截），再压掉换行、最后截到 UPSTREAM_BODY_LIMIT 字。
 */
export function sanitizeUpstreamBody(text: string): string {
  const safe = redactUpstreamBody(text);
  return safe.length > UPSTREAM_BODY_LIMIT
    ? `${safe.slice(0, UPSTREAM_BODY_LIMIT)}…（已截断）`
    : safe;
}
