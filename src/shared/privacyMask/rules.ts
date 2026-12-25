import {
  isBearerValue,
  isNotSlug,
  isRealUrlPassword,
  isValidKvMatch,
  type MatchContext,
} from './fieldValue';
import { filterIds, filterNumbers, type MaskCategory } from './ids';
import type { MaskAction, PersonalKind, PrivacyMaskSettings } from './settings';

export type { MaskCategory } from './ids';

export interface MaskSpan {
  start: number;
  end: number;
  kind: string;
  rule: string;
  action: MaskAction;
  category: MaskCategory;
  /** 可公开保留的前缀长度（preview / Shape 用） */
  keep: number;
  source?: 'custom' | 'rule' | 'known';
}

interface Rule {
  kind: string | ((groups: string[]) => string);
  rule: string;
  re: RegExp;
  group?: number | 'firstValueAfterKey';
  keep?: RegExp | number;
  rewindOnSpaceSpillover?: boolean;
  validate?: (value: string, ctx: MatchContext) => boolean;
}

interface CompiledRule extends Rule {
  action: MaskAction;
  category: MaskCategory;
}

export interface CompiledRules {
  active: boolean;
  rules: CompiledRule[];
  allow: Set<string>;
}

const B = '(?<![A-Za-z0-9_])';
const E = '(?![A-Za-z0-9_])';
const vendor = (rule: string, source: string, keep: RegExp, validate?: Rule['validate']): Rule => ({
  kind: 'API_KEY',
  rule,
  re: new RegExp(`${B}${source}${E}`, 'g'),
  keep,
  validate,
});

const kvKind = ([key = '']: string[]) =>
  /pass|pwd|密码|口令/i.test(key) ? 'PASSWORD' : /token|令牌/i.test(key) ? 'TOKEN' : 'SECRET';

const OPTIONAL_CHAIN_IDENT =
  /^[A-Za-z_$][A-Za-z0-9_$]*(?:\??\.[A-Za-z0-9_$]+)*\?\.[A-Za-z0-9_$]+(?:\??\.[A-Za-z0-9_$]+)*$/;
const TS_TYPE_UNION_INTERSECTION = /^[A-Za-z_$][A-Za-z0-9_$.]*(?:[|&][A-Za-z_$][A-Za-z0-9_$.]*)+$/;

function validKv(value: string, ctx: MatchContext): boolean {
  if (!ctx.quoted) {
    if (OPTIONAL_CHAIN_IDENT.test(value)) return false;
    if (ctx.delimiter === ':' && TS_TYPE_UNION_INTERSECTION.test(value)) return false;
  }
  return isValidKvMatch(value, ctx);
}

function validUrlPassword(value: string, ctx: MatchContext): boolean {
  const urlStart = ctx.text.lastIndexOf('://', ctx.start);
  const sliceStart = urlStart >= 0 ? urlStart : Math.max(0, ctx.start - 64);
  const urlSlice = ctx.text.slice(sliceStart, Math.min(ctx.text.length, ctx.end + 256));
  return isRealUrlPassword(value, urlSlice);
}

const SECRET_RULES: Rule[] = [
  {
    kind: 'PRIVATE_KEY',
    rule: 'pem',
    re: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
    keep: 0,
  },
  vendor('openai', 'sk-[A-Za-z0-9_-]{16,}', /^sk-(?:ant-(?:api\d+-)?|proj-)?/, isNotSlug),
  vendor('stripe', '[sr]k_(?:live|test)_[A-Za-z0-9]{10,}', /^[sr]k_(?:live|test)_/),
  vendor('github', 'gh[opusr]_[A-Za-z0-9]{20,}', /^gh[opusr]_/),
  vendor('github', 'github_pat_[A-Za-z0-9_]{20,}', /^github_pat_/),
  vendor('gitlab', 'glpat-[A-Za-z0-9_-]{20,}', /^glpat-/),
  vendor('google', 'AIza[0-9A-Za-z_-]{35}', /^AIza/),
  vendor('slack', 'xox[abprs]-[A-Za-z0-9-]{10,}', /^xox[abprs]-/),
  vendor('aws', '(?:AKIA|ASIA)[0-9A-Z]{16}', /^(?:AKIA|ASIA)/),
  vendor('huggingface', 'hf_[A-Za-z0-9]{20,}', /^hf_/),
  vendor('groq', 'gsk_[A-Za-z0-9]{20,}', /^gsk_/),
  vendor('xai', 'xai-[A-Za-z0-9]{20,}', /^xai-/),
  vendor('npm', 'npm_[A-Za-z0-9]{36}', /^npm_/),
  vendor('pypi', 'pypi-[A-Za-z0-9_-]{50,}', /^pypi-/),
  vendor('digitalocean', 'do[opr]_v1_[a-f0-9]{64}', /^do[opr]_v1_/),
  vendor('sendgrid', 'SG\\.[A-Za-z0-9_-]{22}\\.[A-Za-z0-9_-]{43}', /^SG\./),
  {
    kind: 'TOKEN',
    rule: 'jwt',
    re: /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?![A-Za-z0-9_-])/g,
    keep: 3,
  },
  {
    kind: 'TOKEN',
    rule: 'bearer',
    re: /\bBearer[ \t]+([A-Za-z0-9._~+/=-]{16,})/dg,
    group: 1,
    keep: 0,
    validate: isBearerValue,
  },
  {
    kind: 'PASSWORD',
    rule: 'url',
    // 先认 `:` 再回看 scheme：若从 scheme 起匹配，长串 `a.a.…` 的每个词首都会扫到串尾，二次复杂度
    re: /:(?<=\b[a-z][a-z0-9+.-]*:)\/\/[^\s/:@]+:([^\s/@]+)@/dgi,
    group: 1,
    keep: 0,
    validate: validUrlPassword,
  },
  {
    kind: kvKind,
    rule: 'kv',
    // 负回看跳过“更早的词首经 `xx_`/`xx-` 前缀能走到”的起点：这里能匹配的，那个词首必先匹配到；
    // 否则长串 `a-a-…` 的每个词首都要把前缀重扫到串尾，二次复杂度
    re: /\b(?<!(?:^|[^A-Za-z0-9_])(?:[A-Za-z0-9]+[_-])+?)((?:[A-Za-z0-9]+[_-])*(?:api[_-]?key|access[_-]?key|secret(?:[_-]?key)?|access[_-]?token|refresh[_-]?token|auth[_-]?token|token|passwd|password|pwd|client[_-]?secret|private[_-]?key))["']?[ \t]*([:=])[ \t]*(?:"((?:\\.|[^"\\\n])*)"|'((?:\\.|[^'\\\n])*)'|([^\s"',;{}[\]()<>]+))/dgi,
    group: 'firstValueAfterKey',
    keep: 0,
    rewindOnSpaceSpillover: true,
    validate: validKv,
  },
  {
    kind: kvKind,
    rule: 'cjk',
    re: /(密码|口令|密钥|秘钥|令牌)[ \t]*([:：=]|(?:为|是)[ \t]*[:：=]?)[ \t]*(?:"((?:\\.|[^"\\\n])*)"|'((?:\\.|[^'\\\n])*)'|“([^”\n]*)”|‘([^’\n]*)’|([^\s，。、,;；"'“”‘’()[\]{}<>]+))/dg,
    group: 'firstValueAfterKey',
    keep: 0,
    rewindOnSpaceSpillover: true,
    validate: validKv,
  },
];

const ID_WEIGHTS = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2];
function validIdCard(v: string): boolean {
  const month = Number(v.slice(10, 12));
  const day = Number(v.slice(12, 14));
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const sum = ID_WEIGHTS.reduce((acc, w, i) => acc + w * Number(v[i]), 0);
  return '10X98765432'[sum % 11] === v[17].toUpperCase();
}

function luhn(digits: string): boolean {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return sum % 10 === 0;
}

interface CardNetwork {
  readonly name: string;
  readonly matchesIin: (p1: number, p2: number, p3: number, p4: number) => boolean;
  readonly validLength: (len: number) => boolean;
}

const CARD_NETWORKS: readonly CardNetwork[] = [
  {
    name: 'Visa',
    matchesIin: (p1) => p1 === 4,
    validLength: (len) => len === 16 || len === 19,
  },
  {
    name: 'Mastercard',
    matchesIin: (_p1, p2, _p3, p4) => (p2 >= 51 && p2 <= 55) || (p4 >= 2221 && p4 <= 2720),
    validLength: (len) => len === 16,
  },
  {
    name: 'American Express',
    matchesIin: (_p1, p2) => p2 === 34 || p2 === 37,
    validLength: (len) => len === 15,
  },
  {
    name: 'UnionPay',
    matchesIin: (_p1, p2) => p2 === 62,
    validLength: (len) => len >= 16 && len <= 19,
  },
  {
    name: 'Discover',
    matchesIin: (_p1, p2, p3, p4) => p4 === 6011 || (p3 >= 644 && p3 <= 649) || p2 === 65,
    validLength: (len) => len >= 16 && len <= 19,
  },
  {
    name: 'JCB',
    matchesIin: (_p1, _p2, _p3, p4) => p4 >= 3528 && p4 <= 3589,
    validLength: (len) => len >= 16 && len <= 19,
  },
  {
    name: 'Diners Club',
    matchesIin: (_p1, p2, p3) => (p3 >= 300 && p3 <= 305) || p2 === 36 || p2 === 38 || p2 === 39,
    validLength: (len) => len >= 14 && len <= 19,
  },
  {
    name: 'Maestro',
    matchesIin: (_p1, p2) => p2 === 50 || (p2 >= 56 && p2 <= 69),
    validLength: (len) => len >= 15 && len <= 19,
  },
  {
    // 工行 9558、农行 9559、招行 9555 等早期国内借记卡，不属于任何国际卡组织
    name: 'China domestic',
    matchesIin: (_p1, p2) => p2 === 95,
    validLength: (len) => len >= 16 && len <= 19,
  },
];

function validCardIinAndLength(digits: string): boolean {
  const len = digits.length;
  if (len < 14 || len > 19) return false;
  const p1 = digits.charCodeAt(0) - 48;
  const p2 = Number(digits.slice(0, 2));
  const p3 = Number(digits.slice(0, 3));
  const p4 = Number(digits.slice(0, 4));
  const network = CARD_NETWORKS.find((n) => n.matchesIin(p1, p2, p3, p4));
  return network ? network.validLength(len) : false;
}

function validBankCard(v: string): boolean {
  const hasSpace = v.includes(' ');
  const hasHyphen = v.includes('-');
  if (hasSpace && hasHyphen) return false;
  if (hasSpace || hasHyphen) {
    const groups = v.split(hasSpace ? ' ' : '-');
    for (let i = 0; i < groups.length - 1; i++) {
      if (groups[i].length < 4 || groups[i].length > 6) return false;
    }
    const last = groups[groups.length - 1];
    if (last.length < 1 || last.length > 6) return false;
  }
  const digits = hasSpace || hasHyphen ? v.replace(/[ -]/g, '') : v;
  return validCardIinAndLength(digits) && !/^(\d)\1+$/.test(digits) && luhn(digits);
}

const FAKE_EMAIL_DOMAIN =
  /(?:^|\.)(?:example\.(?:com|org|net)|example|test|invalid|local|localhost)$/i;

const ASSET_EXT_TLD = new Set([
  'png',
  'jpg',
  'jpeg',
  'gif',
  'svg',
  'webp',
  'ico',
  'avif',
  'bmp',
  'tiff',
  'mp4',
  'mp3',
  'wav',
  'webm',
  'pdf',
  'css',
  'scss',
  'js',
  'ts',
  'tsx',
  'jsx',
  'json',
  'yaml',
  'yml',
  'toml',
  'xml',
  'txt',
  'log',
]);

function isUrlAuthBefore(text: string, start: number): boolean {
  const min = Math.max(0, start - 128);
  let i = start;
  while (i > min) {
    const ch = text[i - 1];
    if (ch === '/' && i >= 3 && text[i - 2] === '/' && text[i - 3] === ':') {
      return i >= 4 && /[A-Za-z0-9+.-]/.test(text[i - 4]);
    }
    if (/[\s/?#<>"'`()[\]{}]/.test(ch)) return false;
    i--;
  }
  return false;
}

function validEmail(v: string, ctx: MatchContext): boolean {
  if (/^git@/i.test(v)) return false;
  if (/no-?reply/i.test(v)) return false;
  if (isUrlAuthBefore(ctx.text, ctx.start)) return false;
  const domain = v.slice(v.indexOf('@') + 1);
  if (FAKE_EMAIL_DOMAIN.test(domain)) return false;
  const dot = domain.lastIndexOf('.');
  if (dot >= 0 && ASSET_EXT_TLD.has(domain.slice(dot + 1).toLowerCase())) return false;
  return true;
}

const PERSONAL_RULES: Record<PersonalKind, Rule> = {
  email: {
    kind: 'EMAIL',
    rule: 'email',
    re: /(?<![\w.%+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}(?![\w-])/g,
    keep: 0,
    validate: validEmail,
  },
  phone: {
    kind: 'PHONE',
    rule: 'cn-mobile',
    re: /(?<![A-Za-z0-9+-])(?:\+?86[- ]?)?1[3-9]\d{9}(?![A-Za-z0-9-])/g,
    keep: 0,
  },
  idCard: {
    kind: 'ID_CARD',
    rule: 'cn-id',
    re: /(?<![A-Za-z0-9-])\d{17}[\dXx](?![A-Za-z0-9-])/g,
    keep: 0,
    validate: validIdCard,
  },
  bankCard: {
    kind: 'BANK_CARD',
    rule: 'luhn',
    re: /(?<![A-Za-z0-9-])(?:[2-69]\d{13,18}|[2-69]\d{3,5}([ -])\d{4,6}(?:\1\d{4,6}){1,2}(?:\1\d{1,6})?)(?![A-Za-z0-9-])/g,
    keep: 0,
    validate: validBankCard,
  },
  ip: {
    kind: 'IP',
    rule: 'ipv4',
    re: /(?<![A-Za-z0-9_.-])(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)(?![A-Za-z0-9_-]|\.[A-Za-z0-9])/g,
    keep: 0,
    validate: (v) => !/^(?:127\.|0\.0\.0\.0$|255\.255\.255\.255$)/.test(v),
  },
};

export const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const bounded = (s: string) =>
  `${/^\w/.test(s) ? B : ''}${escapeRegExp(s)}${/\w$/.test(s) ? E : ''}`;

function customRules(words: string[], rules: string[]): Rule[] {
  const out: Rule[] = words.map((w) => ({
    kind: 'CUSTOM',
    rule: 'word',
    re: new RegExp(bounded(w), 'gi'),
    keep: 0,
  }));
  for (const source of rules) {
    const literal = /^\/(.+)\/([a-z]*)$/s.exec(source);
    try {
      out.push(
        literal
          ? {
              kind: 'CUSTOM',
              rule: 'regex',
              re: new RegExp(literal[1], `${literal[2].replace(/[gyd]/g, '')}g`),
              keep: 0,
            }
          : {
              kind: 'CUSTOM',
              rule: 'prefix',
              re: new RegExp(
                `${/^\w/.test(source) ? B : ''}${escapeRegExp(source)}[A-Za-z0-9_-]+(?:\\.[A-Za-z0-9_-]+)*(?![A-Za-z0-9_-])`,
                'g'
              ),
              keep: source.length,
            }
      );
    } catch {
      // 坏正则不阻断其它规则
    }
  }
  return out;
}

export function compileRules(settings: PrivacyMaskSettings): CompiledRules {
  const rules: CompiledRule[] = [];
  if (settings.enabled) {
    if (settings.secrets.enabled)
      for (const r of SECRET_RULES)
        rules.push({ ...r, action: settings.secrets.action, category: 'secret' });
    if (settings.personal.enabled)
      for (const k of settings.personal.kinds)
        rules.push({
          ...PERSONAL_RULES[k],
          action: settings.personal.action,
          category: 'personal',
        });
    for (const r of customRules(settings.custom.words, settings.custom.rules))
      rules.push({ ...r, action: settings.custom.action, category: 'custom' });
  }
  return {
    active: rules.length > 0,
    rules,
    allow: new Set(settings.allow.map((a) => a.toLowerCase())),
  };
}

const PLACEHOLDER_SCAN = /\{\{[A-Z][A-Z_]*_[a-z2-7]{8}\}\}/g;
const PEM_BLOCK_SCAN =
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g;
const DATA_URI_BASE64_SCAN =
  /data:[A-Za-z0-9!#$&^_.+-]+\/[A-Za-z0-9!#$&^_.+-]+(?:;[A-Za-z0-9_.+-]+=[A-Za-z0-9_.+-]+)*;base64,[A-Za-z0-9+/=_-]{64,}/g;
const MULTILINE_BASE64_SCAN =
  /(?:^|\n)(?:[A-Za-z0-9+/]{64,76}\r?\n){7,}[A-Za-z0-9+/]{4,76}={0,2}(?=\r?\n|$)/g;
const BEARER_PREFIX_SCAN = /\bBearer[ \t]+$/i;
const WHOLE_DATA_URI_BASE64 =
  /^data:[A-Za-z0-9!#$&^_.+-]+\/[A-Za-z0-9!#$&^_.+-]+(?:;[A-Za-z0-9_.+-]+=[A-Za-z0-9_.+-]+)*;base64,[A-Za-z0-9+/=_-]{64,}$/;
const WHOLE_SINGLE_LINE_BASE64 = /^[A-Za-z0-9+/]{512,}={0,2}$/;
const WHOLE_MULTILINE_BASE64 = /^(?:[A-Za-z0-9+/]{64,76}\r?\n){7,}[A-Za-z0-9+/]{4,76}={0,2}$/;

/** 嵌入 data URI 中跳过脱敏的最短 Base64 负载长度 */
export const BASE64_DATA_URI_MIN_PAYLOAD = 64;
/** 独立连续 Base64 块跳过脱敏的最短长度 */
export const LARGE_BASE64_BLOCK_MIN_CHARS = 512;

function isStdBase64Char(c: number): boolean {
  return (
    (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 43 || c === 47
  );
}

function isBase64AdjacentChar(c: number): boolean {
  return isStdBase64Char(c) || c === 61 || c === 95 || c === 45;
}

function hasBase64Diversity(sample: string): boolean {
  let upper = false;
  let lower = false;
  let digit = false;
  let symbol = false;
  let checked = 0;
  for (let i = 0; i < sample.length && checked < 256; i++) {
    const c = sample.charCodeAt(i);
    if (c === 10 || c === 13 || c === 32 || c === 9 || c === 61) continue;
    checked++;
    if (c >= 65 && c <= 90) upper = true;
    else if (c >= 97 && c <= 122) lower = true;
    else if (c >= 48 && c <= 57) digit = true;
    else if (c === 43 || c === 47) symbol = true;
    if (Number(upper) + Number(lower) + Number(digit) + Number(symbol) >= 2) return true;
  }
  return false;
}

/** 整段文本本身就是大体积 Base64 负载（如截图 data URI 或原始二进制编码块） */
export function isLargeBase64Payload(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length < BASE64_DATA_URI_MIN_PAYLOAD + 16) return false;
  if (trimmed.includes('PRIVATE KEY')) return false;
  if (trimmed.startsWith('data:') && WHOLE_DATA_URI_BASE64.test(trimmed)) return true;
  if (trimmed.length < LARGE_BASE64_BLOCK_MIN_CHARS) return false;
  if (WHOLE_SINGLE_LINE_BASE64.test(trimmed) || WHOLE_MULTILINE_BASE64.test(trimmed)) {
    return hasBase64Diversity(trimmed);
  }
  return false;
}

/** 找出文本中应跳过脱敏的 Base64 区间（保留 PEM 私钥不被误跳过）。 */
export function findBase64SkipRanges(text: string): Array<[number, number]> {
  if (text.length < BASE64_DATA_URI_MIN_PAYLOAD + 16) return [];
  const pemRanges: Array<[number, number]> = [];
  if (text.includes('PRIVATE KEY')) {
    PEM_BLOCK_SCAN.lastIndex = 0;
    for (let m = PEM_BLOCK_SCAN.exec(text); m; m = PEM_BLOCK_SCAN.exec(text)) {
      pemRanges.push([m.index, m.index + m[0].length]);
    }
  }
  const mergedPem = pemRanges.length > 0 ? mergeRanges(pemRanges) : [];
  const ranges: Array<[number, number]> = [];

  if (text.includes(';base64,')) {
    DATA_URI_BASE64_SCAN.lastIndex = 0;
    for (let m = DATA_URI_BASE64_SCAN.exec(text); m; m = DATA_URI_BASE64_SCAN.exec(text)) {
      const start = m.index;
      const end = start + m[0].length;
      if (mergedPem.length > 0 && overlapsMerged(start, end, mergedPem)) continue;
      ranges.push([start, end]);
    }
  }

  if (text.length >= LARGE_BASE64_BLOCK_MIN_CHARS) {
    // 线性扫描连续标准 Base64 字符段，避免正则负回看在长重复文本上产生开销
    const len = text.length;
    let i = 0;
    while (i < len) {
      if (!isStdBase64Char(text.charCodeAt(i))) {
        i++;
        continue;
      }
      const start = i;
      while (i < len && isStdBase64Char(text.charCodeAt(i))) i++;
      const bodyLen = i - start;
      let end = i;
      if (end < len && text.charCodeAt(end) === 61) end++;
      if (end < len && text.charCodeAt(end) === 61) end++;
      if (bodyLen >= LARGE_BASE64_BLOCK_MIN_CHARS) {
        const leftOk = start === 0 || !isBase64AdjacentChar(text.charCodeAt(start - 1));
        const rightOk = end === len || !isBase64AdjacentChar(text.charCodeAt(end));
        if (
          leftOk &&
          rightOk &&
          (mergedPem.length === 0 || !overlapsMerged(start, end, mergedPem))
        ) {
          const before = text.slice(Math.max(0, start - 16), start);
          if (
            !BEARER_PREFIX_SCAN.test(before) &&
            hasBase64Diversity(text.slice(start, Math.min(end, start + 300)))
          ) {
            ranges.push([start, end]);
          }
        }
      }
      i = end;
    }

    if (text.includes('\n')) {
      MULTILINE_BASE64_SCAN.lastIndex = 0;
      for (let m = MULTILINE_BASE64_SCAN.exec(text); m; m = MULTILINE_BASE64_SCAN.exec(text)) {
        const start = m[0].startsWith('\n') ? m.index + 1 : m.index;
        const end = m.index + m[0].length;
        if (mergedPem.length > 0 && overlapsMerged(start, end, mergedPem)) continue;
        if (!hasBase64Diversity(text.slice(start, Math.min(end, start + 300)))) continue;
        ranges.push([start, end]);
      }
    }
  }

  return ranges.length > 0 ? mergeRanges(ranges) : [];
}

/** 用等长空格遮住待跳过区间用于正则扫描，保持区间外所有字符下标 1:1 不变。 */
export function blankRangesForScan(
  text: string,
  ranges: ReadonlyArray<readonly [number, number]>
): string {
  if (ranges.length === 0) return text;
  let out = '';
  let at = 0;
  for (const [start, end] of ranges) {
    if (start > at) out += text.slice(at, start);
    out += ' '.repeat(end - start);
    at = end;
  }
  if (at < text.length) out += text.slice(at);
  return out;
}

export function findPlaceholderRanges(text: string): Array<[number, number]> {
  if (!text.includes('{{')) return [];
  const ranges: Array<[number, number]> = [];
  for (const m of text.matchAll(PLACEHOLDER_SCAN)) {
    ranges.push([m.index, m.index + m[0].length]);
  }
  return ranges;
}

interface LocatedMatch {
  start: number;
  end: number;
  key?: string;
  delimiter?: ':' | '=' | 'cjk';
  quoted?: boolean;
}

function locate(rule: Rule, m: RegExpExecArray): LocatedMatch | undefined {
  if (!rule.group) return { start: m.index, end: m.index + m[0].length };
  const indices = m.indices;
  if (!indices) return undefined;
  if (typeof rule.group === 'number') {
    const range = indices[rule.group];
    return range ? { start: range[0], end: range[1] } : undefined;
  }
  const unquotedIndex = indices.length - 1;
  for (let i = 3; i < indices.length; i++) {
    const range = indices[i];
    if (range) {
      return {
        start: range[0],
        end: range[1],
        key: m[1],
        delimiter: rule.rule === 'cjk' ? 'cjk' : m[2] === '=' ? '=' : ':',
        quoted: i < unquotedIndex,
      };
    }
  }
  return undefined;
}

export function collectRuleSpans(text: string, compiled: CompiledRules): MaskSpan[] {
  if (!compiled.active || !text || isLargeBase64Payload(text)) return [];
  const base64Ranges = findBase64SkipRanges(text);
  const scanText = base64Ranges.length > 0 ? blankRangesForScan(text, base64Ranges) : text;
  const found: MaskSpan[] = [];
  for (const rule of compiled.rules) {
    rule.re.lastIndex = 0;
    for (let m = rule.re.exec(scanText); m; m = rule.re.exec(scanText)) {
      if (m[0].length === 0) {
        rule.re.lastIndex++;
        continue;
      }
      const located = locate(rule, m);
      if (!located || located.end <= located.start) continue;
      const { start, end } = located;
      const value = scanText.slice(start, end);
      if (rule.validate) {
        const ctx: MatchContext = {
          text: scanText,
          start,
          end,
          key: located.key,
          delimiter: located.delimiter,
          quoted: located.quoted,
          fullMatch: m[0],
        };
        if (!rule.validate(value, ctx)) {
          if (
            rule.rewindOnSpaceSpillover &&
            !located.quoted &&
            start > m.index &&
            (scanText[start - 1] === ' ' || scanText[start - 1] === '\t')
          ) {
            rule.re.lastIndex = start;
          }
          continue;
        }
      }
      if (compiled.allow.has(value.toLowerCase())) continue;
      const keep =
        typeof rule.keep === 'number' ? rule.keep : (rule.keep?.exec(value)?.[0].length ?? 0);
      found.push({
        start,
        end,
        kind: typeof rule.kind === 'string' ? rule.kind : rule.kind([m[1] ?? '']),
        rule: rule.rule,
        action: rule.action,
        category: rule.category,
        keep: Math.min(keep, value.length),
        source: rule.category === 'custom' ? 'custom' : 'rule',
      });
    }
  }
  return found;
}

function mergeRanges(ranges: ReadonlyArray<readonly [number, number]>): Array<[number, number]> {
  const sorted = ranges
    .filter(([s, e]) => e > s)
    .map(([s, e]): [number, number] => [s, e])
    .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  if (sorted.length === 0) return [];
  const merged: Array<[number, number]> = [sorted[0]];
  for (let i = 1; i < sorted.length; i++) {
    const prev = merged[merged.length - 1];
    const curr = sorted[i];
    if (curr[0] <= prev[1]) {
      if (curr[1] > prev[1]) prev[1] = curr[1];
    } else {
      merged.push(curr);
    }
  }
  return merged;
}

function overlapsMerged(
  start: number,
  end: number,
  merged: ReadonlyArray<readonly [number, number]>
): boolean {
  let lo = 0;
  let hi = merged.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const [gs, ge] = merged[mid];
    if (end <= gs) hi = mid - 1;
    else if (start >= ge) lo = mid + 1;
    else return true;
  }
  return false;
}

function actionRank(action: MaskAction): number {
  return action === 'block' ? 0 : action === 'mask' ? 1 : 2;
}

function sourceRank(span: MaskSpan): number {
  if (span.source === 'known' || span.rule === 'known') return 3;
  if (span.source === 'custom' || span.category === 'custom') return 0;
  if (span.category === 'secret') return 1;
  return 2;
}

export function resolveSpans(
  text: string,
  candidates: readonly MaskSpan[],
  extraGuarded?: ReadonlyArray<readonly [number, number]>
): MaskSpan[] {
  if (!text || candidates.length === 0) return [];

  const placeholders = findPlaceholderRanges(text);
  const base64Ranges = findBase64SkipRanges(text);
  const rawGuarded: Array<readonly [number, number]> = [...placeholders, ...base64Ranges];
  if (extraGuarded && extraGuarded.length > 0) rawGuarded.push(...extraGuarded);
  const guarded = rawGuarded.length > 0 ? mergeRanges(rawGuarded) : [];

  const unguarded =
    guarded.length > 0
      ? candidates.filter((span) => !overlapsMerged(span.start, span.end, guarded))
      : [...candidates];
  if (unguarded.length === 0) return [];

  const filtered = filterNumbers(text, filterIds(text, unguarded));
  if (filtered.length === 0) return [];

  filtered.sort(
    (a, b) =>
      a.start - b.start ||
      actionRank(a.action) - actionRank(b.action) ||
      b.end - a.end ||
      sourceRank(a) - sourceRank(b)
  );

  const out: MaskSpan[] = [];
  for (const span of filtered) {
    const last = out[out.length - 1];
    if (!last || span.start >= last.end) {
      out.push(span);
      continue;
    }
    if (last.action === 'warn' && span.action !== 'warn') {
      while (
        out.length > 0 &&
        out[out.length - 1].action === 'warn' &&
        span.start < out[out.length - 1].end
      ) {
        out.pop();
      }
      const prev = out[out.length - 1];
      if (!prev || span.start >= prev.end) out.push(span);
    }
  }
  return out;
}

export function findSpans(text: string, compiled: CompiledRules): MaskSpan[] {
  if (!compiled.active || !text) return [];
  return resolveSpans(text, collectRuleSpans(text, compiled));
}
