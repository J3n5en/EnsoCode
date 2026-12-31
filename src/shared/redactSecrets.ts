export interface RedactSecretsOptions {
  mask?: string;
  /** true 保留 URL 中的用户名（user:MASK@）；false 连用户名与单段 token@ 一起脱敏 */
  preserveUrlUser?: boolean;
  /** 日志导出/展示额外脱敏本机用户路径、邮箱与手机号 */
  redactPii?: boolean;
}

const DEFAULT_MASK = '[REDACTED]';
const NON_SECRET_LITERALS = new Set([
  'true',
  'false',
  'null',
  'undefined',
  'none',
  'on',
  'off',
  'enabled',
  'disabled',
  'required',
  'optional',
]);

const SECRET_WORD =
  '(?:token|secret|password|passwd|pwd|passphrase|authorization|auth|cookie|credentials?|signature)';
const SECRET_KEY_PREFIX =
  '(?:api|access|secret|private|public|signing|master|encryption|license|ssh|session|auth|client|service|account)';
const SECRET_NAME = `(?<![\\w-])(?:[\\w-]*(?:${SECRET_WORD}|[_-]key)|(?:${SECRET_WORD}|${SECRET_KEY_PREFIX})?key)`;

const PEM_PRIVATE_KEY =
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g;
// scheme 只从「整段 scheme 字符」的起点开始匹配：用 \b 时 a.a.a… 里每个点后都是新起点，各自扫到段尾，二次方回溯
const URL_USER_PASS = /(?<![a-z0-9+.-])([a-z0-9+.-]+:\/\/[^\s/:@]+:)[^\s/@]+@/gi;
const URL_ANY_CRED = /(?<![a-z0-9+.-])([a-z0-9+.-]+:\/\/)[^\s/@]+@/gi;
const COOKIE_HEADER = /(\b(?:Set-)?Cookie\s*:\s*)[^\r\n]+/gi;
const AUTH_SCHEME = /\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{8,}/gi;

const PREFIX_PATTERNS: readonly RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{8,}/g,
  /\b[sr]k_(?:live|test)_[A-Za-z0-9]{10,}/g,
  /\bgh[opusr]_[A-Za-z0-9]{20,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bglpat-[A-Za-z0-9_-]{16,}/g,
  /\bhf_[A-Za-z0-9]{20,}/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g,
  /\bxai-[A-Za-z0-9_-]{16,}/g,
  /\bgsk_[A-Za-z0-9_-]{16,}/g,
  /\bpplx-[A-Za-z0-9_-]{16,}/g,
  /\bnpm_[A-Za-z0-9]{20,}/g,
  /\bpypi-[A-Za-z0-9_-]{20,}/g,
  /\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}/g,
  /\bAIza[0-9A-Za-z_-]{30,}/g,
  /\bya29\.[0-9A-Za-z._-]{16,}/g,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  /\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}/g,
  /(?<!\d)\d{6,12}:[A-Za-z0-9_-]{30,}/g,
];

const ESCAPED_JSON_KV = new RegExp(
  `(${SECRET_NAME}\\\\"\\s*:\\s*\\\\")(?:[^"\\\\]|\\\\(?!"))*(\\\\")`,
  'gi'
);
const QUOTED_KV = new RegExp(
  `(${SECRET_NAME}["']?\\s*[:=]\\s*)(["'])(?:\\\\[\\s\\S]|(?!\\2)[^\\\\])*\\2`,
  'gi'
);
// `=` 后面紧跟 `=`/`>` 是比较或箭头函数（token === x、token => …），不是赋值
const BARE_KV = new RegExp(`(${SECRET_NAME}["']?\\s*[:=](?![=>])\\s*)([^\\s"'&,;}{\\]]+)`, 'gi');
/**
 * 裸值其实是代码、不是密钥：类型名/关键字（password: string、token = await …）、
 * 从常见代码根出发的成员访问（process.env.X、this.token、config.apiKey）、函数调用（getToken()）。
 * 成员访问只认这些根：token=abc.def.ghi 这类点分值仍按密钥处理。
 */
const CODE_VALUE =
  /^(?:(?:await|new|typeof|string|number|boolean|unknown|any|never|void|object|bigint|symbol)\)*$|(?:this|self|process\.env|import\.meta\.env|os\.environ|env|config|settings|options|opts|ctx|props|args|params|req|request|headers)(?:\.[A-Za-z_$][\w$]*)+\)*$|[a-z][\w$]*(?:\.[A-Za-z_$][\w$]*)*\()/;
const MEMBER_ACCESS_VALUE = /^[A-Za-z_$][\w$]*(?:\??\.[A-Za-z_$][\w$]*)+[!?]?$/;
const SECRET_REF_TAIL =
  /\.(?:key|token|secret|password|passwd|pwd|passphrase|authorization|auth|cookie|credentials?|signature)[!?]?$/i;
const SIMPLE_IDENTIFIER = /^[A-Za-z_$][\w$]*$/;
const NUMERIC_VALUE = /^\d+$/;
const LIMIT_NAME_PREFIX =
  /^(?:max|min|limit|budget|count|size|len|length|ttl|timeout)[\w-]*["']?\s*[:=]\s*$/i;
const DECLARATION_BEFORE = /(?:^|[^\w$])(?:const|let|var)\s+$/;
const CAPITALIZED_IDENTIFIER = /^[A-Z][A-Za-z0-9_$]*$/;

function isCodeLikeValue(
  value: string,
  prefix: string,
  offset: number,
  src: string,
  full: string
): boolean {
  const restOfLine = src.slice(offset + full.length).split('\n', 1)[0] ?? '';
  if (CODE_VALUE.test(value)) return true;
  if (
    (value.startsWith('(') || value.startsWith('<')) &&
    (value.includes(':') || restOfLine.includes('=>'))
  ) {
    return true;
  }
  if (MEMBER_ACCESS_VALUE.test(value) && SECRET_REF_TAIL.test(value)) return true;
  if (SIMPLE_IDENTIFIER.test(value)) {
    const before = src.slice(Math.max(0, offset - 32), offset);
    if (DECLARATION_BEFORE.test(before) || /\.\s*$/.test(before)) return true;
  }
  if (NUMERIC_VALUE.test(value) && LIMIT_NAME_PREFIX.test(prefix)) return true;
  if (CAPITALIZED_IDENTIFIER.test(value)) {
    if (/^[;,})=]/.test(restOfLine.trimStart())) return true;
  }
  return false;
}

const POSIX_USER_DIR = /(^|[^\w])(\/(?:Users|home)\/)[^/\s"'`<>|]+(?=\/|\\|$|[\s"'`<>|])/g;
const WIN_USER_DIR_ESCAPED =
  /(^|[^\w])([A-Za-z]:\\\\Users\\\\)[^\\\s"'`<>|]+(?=\\\\|$|[\s"'`<>|])/gi;
const WIN_USER_DIR = /(^|[^\w])([A-Za-z]:\\Users\\)[^\\\s"'`<>|]+(?=\\|$|[\s"'`<>|])/gi;
const EMAIL_PATTERN = /(?<![\w/:-])[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const CN_PHONE_PATTERN =
  /(?<![A-Za-z0-9_.-])(?:\+?86[\s-]?)?1[3-9]\d(?:[-\s]?\d{4}){2}(?![A-Za-z0-9_])/g;

export function redactSecrets(text: string, options: RedactSecretsOptions = {}): string {
  const mask = options.mask ?? DEFAULT_MASK;
  const preserveUrlUser = options.preserveUrlUser ?? true;
  let out = text;

  out = out.replace(PEM_PRIVATE_KEY, mask === DEFAULT_MASK ? mask : `${mask}PRIVATE KEY${mask}`);
  out = out.replace(preserveUrlUser ? URL_USER_PASS : URL_ANY_CRED, `$1${mask}@`);
  out = out.replace(COOKIE_HEADER, `$1${mask}`);
  out = out.replace(AUTH_SCHEME, `$1 ${mask}`);

  for (const pattern of PREFIX_PATTERNS) {
    out = out.replace(pattern, mask);
  }

  out = out.replace(ESCAPED_JSON_KV, `$1${mask}$2`);
  out = out.replace(QUOTED_KV, `$1$2${mask}$2`);
  out = out.replace(BARE_KV, (full, prefix: string, value: string, offset: number, src: string) => {
    if (
      value === mask ||
      src.startsWith(mask, offset + prefix.length) ||
      NON_SECRET_LITERALS.has(value.toLowerCase()) ||
      isCodeLikeValue(value, prefix, offset, src, full)
    ) {
      return full;
    }
    return `${prefix}${mask}`;
  });

  if (options.redactPii) {
    out = out.replace(POSIX_USER_DIR, '$1$2<user>');
    out = out.replace(WIN_USER_DIR_ESCAPED, '$1$2<user>');
    out = out.replace(WIN_USER_DIR, '$1$2<user>');
    out = out.replace(EMAIL_PATTERN, `${mask}@${mask}`);
    out = out.replace(CN_PHONE_PATTERN, mask);
  }

  return out;
}

/**
 * 判断文本是否含有会被 redactSecrets 命中的凭据/密钥。
 * 供写入边界做 fail-closed 拒绝；只返回布尔值，调用方不得把原文或命中片段回显到错误/日志。
 */
export function hasRedactableSecret(text: string): boolean {
  if (!text) return false;
  try {
    return redactSecrets(text) !== text;
  } catch {
    return true;
  }
}

/** 脱敏本身失败时的占位：宁可丢这一行，也不把可能含密钥的原文写盘 */
export const REDACTION_FAILED_PLACEHOLDER = '[log line dropped: redaction failed]';

/**
 * 日志落盘前的唯一脱敏入口。`redactSecrets` 是纯正则、正常不会抛；
 * 但崩溃路径（uncaughtExceptionMonitor）上任何二次抛错都会盖掉真正的现场，所以这里兜底成占位行。
 */
export function redactLogText(text: string, options?: RedactSecretsOptions): string {
  try {
    return redactSecrets(text, options);
  } catch {
    return REDACTION_FAILED_PLACEHOLDER;
  }
}
