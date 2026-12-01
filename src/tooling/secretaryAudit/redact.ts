/**
 * 出站脱敏：一切发给模型、写进标注表的文本先过这里。
 *
 * 复用 @shared/privacyMask 的密钥与个人信息规则（厂商前缀、JWT、Bearer、URL 密码、
 * key=value、PEM 私钥、邮箱、大陆手机号、身份证、银行卡、IPv4），再补审计场景专有的：
 * Authorization / Cookie 头、URL 查询里的凭据参数、SSH 公钥、截断的私钥块、
 * Telegram bot token、Google OAuth token、Slack webhook、空用户名的 URL 密码、
 * GitHub noreply 邮箱、分组写法的大陆手机号、IPv6（除 ::1 / ::）、
 * 国际电话、内网后缀域名、本机配置里的私有域名、本机用户目录。
 *
 * 占位符形如 `<token>`，同类同值；占位符本身不会再被任何规则命中，因此幂等。
 */
import { existsSync, readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { compileRules, findSpans } from '@shared/privacyMask/rules';
import { PERSONAL_KINDS } from '@shared/privacyMask/settings';
import { DEFAULT_BASE_URLS, STATIC_PROVIDER_DEFINITIONS } from '@shared/providerCatalog';
import { appDataDir } from './paths';

interface Span {
  start: number;
  end: number;
  replacement: string;
}

const MASK_PLACEHOLDER: Record<string, string> = {
  API_KEY: '<api-key>',
  TOKEN: '<token>',
  PASSWORD: '<password>',
  SECRET: '<secret>',
  PRIVATE_KEY: '<private-key>',
  EMAIL: '<email>',
  PHONE: '<phone>',
  ID_CARD: '<id-card>',
  BANK_CARD: '<bank-card>',
  IP: '<ip>',
};

const SHARED_RULES = compileRules({
  enabled: true,
  secrets: { enabled: true, action: 'mask', shape: false },
  personal: { enabled: true, action: 'mask', kinds: [...PERSONAL_KINDS] },
  custom: { words: [], rules: [], action: 'mask' },
  allow: [],
});

/** 已是占位符（或模板变量）的值不再替换，保证幂等 */
const PLACEHOLDER_LIKE = /^(?:<[^<>\s]*>|\$\{[^}]*\}|\$[A-Za-z_]\w*|\{\{[^}]*\}\})$/;

/** 纯数字类个人信息紧贴字母数字时是哈希、UUID、版本号的一部分，不是号码 */
const NUMERIC_KINDS = new Set(['PHONE', 'BANK_CARD', 'ID_CARD', 'IP']);
const WORD_CHAR = /[A-Za-z0-9_]/;

interface ExtraRule {
  re: RegExp;
  /** 被替换的捕获组（需要 d 标志）；缺省替换整段 */
  group?: number;
  replacement: string | ((match: RegExpExecArray) => string | null);
}

const HOST_LABEL = '[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?';

/** IPv6 候选：至少两个冒号的十六进制串（可带内嵌 IPv4），再交给 isIP 精确校验 */
const IPV6_CANDIDATE =
  /(?<![0-9A-Za-z_:.])(?=[0-9A-Fa-f.]*:[0-9A-Fa-f.]*:)[0-9A-Fa-f:.]*[0-9A-Fa-f:](?![0-9A-Za-z_:]|\.[0-9A-Za-z])/g;

const EXTRA_RULES: ExtraRule[] = [
  // 截断、没有 END 行的私钥块：抹到文末（完整块由共享 pem 规则处理）
  {
    re: /-----BEGIN [A-Z ]*PRIVATE KEY-----(?![\s\S]*?-----END [A-Z ]*PRIVATE KEY-----)[\s\S]*$/g,
    replacement: '<private-key>',
  },
  // SSH 公钥行：类型 + base64 体（注释部分若是邮箱另由邮箱规则处理）
  {
    re: /(?<![A-Za-z0-9_-])(?:ssh-(?:rsa|dss|ed25519)|ecdsa-sha2-nistp\d+|sk-(?:ssh-ed25519|ecdsa-sha2-nistp256)@openssh\.com)\s+AAAA[0-9A-Za-z+/]{20,}={0,3}/g,
    replacement: '<ssh-public-key>',
  },
  // Authorization 头：抹掉方案后的凭据（Bearer / Basic / token / 裸值）
  {
    re: /\b(?:proxy-)?authorization["']?\s*[:=]\s*["']?(?:(?:Bearer|Basic|Digest|token|Token|Bot|AWS4-HMAC-SHA256)\s+)?([^\s"',;]+)/dgi,
    group: 1,
    replacement: (m) => (m[1].length < 6 || PLACEHOLDER_LIKE.test(m[1]) ? null : '<token>'),
  },
  // Cookie / Set-Cookie：整个值都是会话凭据
  {
    re: /\b(?:set-)?cookie["']?\s*[:=]\s*(?:"((?:\\.|[^"\\\n])*)"|'((?:\\.|[^'\\\n])*)'|([^\n"']+))/dgi,
    group: -1,
    replacement: '<cookie>',
  },
  // Telegram bot token：<bot id>:<35 位密钥>（URL 里常以 /bot 开头）
  {
    re: /(?<![0-9])\d{6,12}:(?:AA[A-Za-z0-9_-]{30,}|[A-Za-z0-9_-]{35})(?![A-Za-z0-9_-])/g,
    replacement: '<token>',
  },
  // Google OAuth access token
  {
    re: /(?<![A-Za-z0-9_-])ya29\.[A-Za-z0-9_-]{20,}/g,
    replacement: '<token>',
  },
  // Slack incoming webhook：路径本身就是凭据
  {
    re: /\bhooks\.slack(?:-gov)?\.com\/((?:services|workflows|triggers)\/[A-Za-z0-9_/-]+)/dgi,
    group: 1,
    replacement: '<token>',
  },
  // 用户名为空的 URL 密码：redis://:pw@host（有用户名的由共享规则处理）
  {
    re: /\b[a-z][a-z0-9+.-]*:\/\/:([^@\s/?#]+)@/dgi,
    group: 1,
    replacement: '<password>',
  },
  // GitHub noreply 邮箱：<用户 id>+<登录名>@users.noreply.github.com
  {
    re: /(?<![A-Za-z0-9._%+-])\d+\+[A-Za-z0-9-]+@users\.noreply\.github\.com\b/gi,
    replacement: '<email>',
  },
  // 带横线 / 空格分组的大陆手机号：138-1234-5678、138 1234 5678（连写的由共享规则处理）
  {
    re: /(?<![\w+-])1[3-9]\d([- ])\d{4}\1\d{4}(?![\w-])/g,
    replacement: '<phone>',
  },
  // IPv6：与 IPv4 口径一致，只放过回环 ::1 与未指定地址 ::
  {
    re: IPV6_CANDIDATE,
    replacement: (m) => {
      // 不带数字的（a::b、dead::beef）多半是代码里的作用域符号，不当地址
      if (isIP(m[0]) !== 6 || !/\d/.test(m[0])) return null;
      const loopbackOrUnspecified = /^[0:]*:0*1$/.test(m[0]) || /^[0:]+$/.test(m[0]);
      return loopbackOrUnspecified ? null : '<ip>';
    },
  },
  // URL 查询里的凭据参数：token、key、sig、signature、secret、password、auth、credential、session
  {
    re: /[?&#](?:[A-Za-z0-9_.-]*?(?:token|key|sig|signature|secret|password|passwd|pwd|auth|credential|session|sessionid|ticket|code))=([^&#\s"'<>)\]]+)/dgi,
    group: 1,
    // `${...}` 模板插值、`...` 省略号是代码/示例，不是凭据
    replacement: (m) =>
      PLACEHOLDER_LIKE.test(m[1]) || /^(?:\$|\{|\.\.\.|…)/.test(m[1]) ? null : '<token>',
  },
  // 内网后缀域名
  {
    re: new RegExp(
      `(?<![A-Za-z0-9_.-])(?:${HOST_LABEL}\\.)+(?:internal|local|localdomain|lan|intranet|corp|home\\.arpa)(?![A-Za-z0-9_-]|\\.[A-Za-z0-9])`,
      'gi'
    ),
    replacement: '<host>',
  },
  // 内网 IPv6（ULA fc00::/7、链路本地 fe80::/10）
  {
    re: /(?<![0-9A-Fa-f:])(?:f[cd][0-9a-f]{2}|fe[89ab][0-9a-f]):(?:[0-9a-f]{0,4}:){1,6}[0-9a-f]{0,4}(?![0-9a-f:])/gi,
    replacement: '<ip>',
  },
  // 国际电话：+国家码，共 8–15 位数字（+86 手机由共享规则处理）
  {
    re: /(?<![\w+])\+[1-9]\d{0,2}(?:[ .-]?\(?\d{1,4}\)?){2,6}(?![\w-])/g,
    replacement: (m) => {
      const digits = m[0].replace(/\D/g, '');
      return digits.length >= 8 && digits.length <= 15 ? '<phone>' : null;
    },
  },
  // 本机用户目录归一化为 ~（macOS / Linux / Windows）
  {
    // 前面紧贴字母数字时不算（如 foo/Users），但 Git Bash 的盘符前缀 /c/Users 算
    re: /(?<![A-Za-z0-9_.~-])(?:\/[A-Za-z])?\/(?:Users|home)\/(?!Shared(?![^/\s]))[^/\s"'`<>]+(?=\/|$|[\s"'`<>),;:\]])/gm,
    replacement: '~',
  },
  {
    re: /\b[A-Za-z]:\\+(?:Users|Documents and Settings)\\+(?!Public\b)[^\\\s"'`<>]+(?=\\|$|[\s"'`<>),;\]])/gm,
    replacement: '~',
  },
];

/** 公有服务商与代码托管域名：本机配置里出现也不算私有 */
const PUBLIC_HOST_SUFFIXES = [
  'openai.com',
  'anthropic.com',
  'googleapis.com',
  'google.com',
  'x.ai',
  'openrouter.ai',
  'cursor.com',
  'cursor.sh',
  'typesafe.ai',
  'deepseek.com',
  'moonshot.cn',
  'mistral.ai',
  'groq.com',
  'azure.com',
  'amazonaws.com',
  'github.com',
  'githubusercontent.com',
  'gitlab.com',
  'bitbucket.org',
  'models.dev',
  'telegram.org',
];

function urlHost(value: unknown): string | null {
  if (typeof value !== 'string' || !value) return null;
  try {
    return new URL(value).hostname.toLowerCase() || null;
  } catch {
    return null;
  }
}

function isPublicHost(host: string): boolean {
  return PUBLIC_HOST_SUFFIXES.some((s) => host === s || host.endsWith(`.${s}`));
}

const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}$/;

/** 只收“看起来是域名”的值：至少一个点、非 IP（IP 由 IP 规则处理）、非公有域名 */
function acceptPrivateHost(host: string, out: Set<string>): void {
  const h = host.trim().toLowerCase().replace(/\.$/, '');
  if (!h.includes('.') || IPV4.test(h) || h.includes('*') || h.includes('?')) return;
  if (!/^[a-z0-9.-]+$/.test(h) || h === 'localhost' || isPublicHost(h)) return;
  out.add(h);
}

function staticPublicHosts(): Set<string> {
  const hosts = new Set<string>();
  for (const url of Object.values(DEFAULT_BASE_URLS)) {
    const h = urlHost(url);
    if (h) hosts.add(h);
  }
  for (const def of STATIC_PROVIDER_DEFINITIONS) {
    const h = urlHost(def.defaultBaseUrl);
    if (h) hosts.add(h);
  }
  return hosts;
}

function settingsHosts(file: string, out: Set<string>): void {
  if (!existsSync(file)) return;
  const raw = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
  const state = (raw['enso-settings'] as { state?: unknown } | undefined)?.state ?? raw;
  const publicHosts = staticPublicHosts();
  const visit = (value: unknown, depth: number): void => {
    if (depth > 6 || value === null || typeof value !== 'object') return;
    if (Array.isArray(value)) {
      for (const item of value) visit(item, depth + 1);
      return;
    }
    for (const [key, item] of Object.entries(value)) {
      if (typeof item === 'string' && /(?:base_?url|url|host|proxy|endpoint)$/i.test(key)) {
        const h = urlHost(item) ?? (key.toLowerCase().endsWith('host') ? item : null);
        if (h && !publicHosts.has(h)) acceptPrivateHost(h, out);
      } else visit(item, depth + 1);
    }
  };
  visit(state, 0);
}

function sshConfigHosts(file: string, out: Set<string>): void {
  if (!existsSync(file)) return;
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    const m = /^\s*(Host|HostName)\s+(.+?)\s*$/i.exec(line);
    if (!m) continue;
    for (const name of m[2].split(/\s+/)) acceptPrivateHost(name, out);
  }
}

/** 从本机配置读私有域名：EnsoCode 设置里的服务商/代理地址、~/.ssh/config。读不到就跳过。 */
export function discoverPrivateHosts(
  options: { settingsFile?: string; sshConfigFile?: string } = {}
): string[] {
  const out = new Set<string>();
  const sources: Array<[(file: string, out: Set<string>) => void, () => string]> = [
    [settingsHosts, () => options.settingsFile ?? join(appDataDir(), 'settings.json')],
    [sshConfigHosts, () => options.sshConfigFile ?? join(homedir(), '.ssh', 'config')],
  ];
  for (const [read, file] of sources) {
    try {
      read(file(), out);
    } catch {
      // 单个来源失败不阻断
    }
  }
  return [...out].sort((a, b) => b.length - a.length);
}

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function hostRule(hosts: readonly string[]): ExtraRule | null {
  if (!hosts.length) return null;
  const alternation = hosts.map(escapeRegExp).join('|');
  return {
    re: new RegExp(
      `(?<![A-Za-z0-9_.-])(?:${HOST_LABEL}\\.)*(?:${alternation})(?![A-Za-z0-9_-]|\\.[A-Za-z0-9])`,
      'gi'
    ),
    replacement: '<host>',
  };
}

function locate(rule: ExtraRule, m: RegExpExecArray): [number, number] | null {
  if (rule.group === undefined) return [m.index, m.index + m[0].length];
  const indices = m.indices;
  if (!indices) return null;
  if (rule.group > 0) return indices[rule.group] ?? null;
  for (let i = 1; i < indices.length; i++) {
    const range = indices[i];
    if (range) return range;
  }
  return null;
}

function extraSpans(text: string, rules: readonly ExtraRule[]): Span[] {
  const out: Span[] = [];
  for (const rule of rules) {
    rule.re.lastIndex = 0;
    for (let m = rule.re.exec(text); m; m = rule.re.exec(text)) {
      if (m[0].length === 0) {
        rule.re.lastIndex++;
        continue;
      }
      const range = locate(rule, m);
      if (!range || range[1] <= range[0]) continue;
      const value = text.slice(range[0], range[1]);
      if (PLACEHOLDER_LIKE.test(value)) continue;
      const replacement =
        typeof rule.replacement === 'string' ? rule.replacement : rule.replacement(m);
      if (replacement === null || replacement === value) continue;
      out.push({ start: range[0], end: range[1], replacement });
    }
  }
  return out;
}

export interface Redactor {
  redact(text: string): string;
  redactDeep<T>(value: T): T;
}

export function createRedactor(options: { privateHosts?: readonly string[] } = {}): Redactor {
  const host = hostRule(
    [...new Set((options.privateHosts ?? []).map((h) => h.toLowerCase()))].sort(
      (a, b) => b.length - a.length
    )
  );
  const rules = host ? [host, ...EXTRA_RULES] : EXTRA_RULES;

  const redactOnce = (text: string): string => {
    // 工具结果里常见 JSON 转义的 `\n`/`\t`：规则在等长视图上把它看作空白，否则词边界会挡住其后的路径、邮箱
    const view = text.includes('\\') ? text.replace(/\\[nrt]/g, '\\ ') : text;
    const spans: Span[] = findSpans(view, SHARED_RULES)
      // git@host:owner/repo 是 SSH 远端地址，不是邮箱
      .filter((s) => !(s.kind === 'EMAIL' && view.startsWith('git@', s.start)))
      .filter(
        (s) =>
          !(
            NUMERIC_KINDS.has(s.kind) &&
            (WORD_CHAR.test(view[s.start - 1] ?? '') || WORD_CHAR.test(view[s.end] ?? ''))
          )
      )
      .map((s) => ({
        start: s.start,
        end: s.end,
        replacement: MASK_PLACEHOLDER[s.kind] ?? '<secret>',
      }));
    spans.push(...extraSpans(view, rules));
    if (!spans.length) return text;
    spans.sort((a, b) => a.start - b.start || b.end - a.end);
    let out = '';
    let cursor = 0;
    for (const span of spans) {
      if (span.start < cursor) continue;
      out += text.slice(cursor, span.start) + span.replacement;
      cursor = span.end;
    }
    return out + text.slice(cursor);
  };

  const redact = (text: string): string => {
    if (typeof text !== 'string' || !text) return text;
    // 替换可能拼出新的可命中片段（如 `a@<host>`），跑到不动点；通常 1–2 轮
    let current = text;
    for (let i = 0; i < 4; i++) {
      const next = redactOnce(current);
      if (next === current) break;
      current = next;
    }
    return current;
  };

  const redactDeep = <T>(value: T): T => {
    const seen = new WeakMap<object, unknown>();
    const walk = (v: unknown): unknown => {
      if (typeof v === 'string') return redact(v);
      if (v === null || typeof v !== 'object') return v;
      if (seen.has(v)) return seen.get(v);
      if (Array.isArray(v)) {
        const arr: unknown[] = [];
        seen.set(v, arr);
        for (const item of v) arr.push(walk(item));
        return arr;
      }
      const proto = Object.getPrototypeOf(v);
      if (proto !== Object.prototype && proto !== null) return v;
      const obj: Record<string, unknown> = {};
      seen.set(v, obj);
      for (const [k, item] of Object.entries(v)) obj[k] = walk(item);
      return obj;
    };
    return walk(value) as T;
  };

  return { redact, redactDeep };
}

let defaultRedactor: Redactor | null = null;

function getDefault(): Redactor {
  defaultRedactor ??= createRedactor({ privateHosts: discoverPrivateHosts() });
  return defaultRedactor;
}

/** 用本机私有域名表脱敏一段文本 */
export function redact(text: string): string {
  return getDefault().redact(text);
}

/** 递归脱敏对象/数组里的所有字符串值（键名不动），返回新对象 */
export function redactDeep<T>(value: T): T {
  return getDefault().redactDeep(value);
}
