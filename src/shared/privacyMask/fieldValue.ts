import type { MaskCategory } from './ids';

export interface MatchContext {
  readonly text: string;
  readonly start: number;
  readonly end: number;
  readonly key?: string;
  readonly delimiter?: ':' | '=' | 'cjk';
  readonly quoted?: boolean;
  readonly fullMatch?: string;
}

const PLACEHOLDER_RE = /^\{\{[A-Z][A-Z0-9_]*_[a-z2-7]{8}\}\}$/;
const SENTINEL_VALUE_RE =
  /^(?:null|nil|none|true|false|undefined|changeme|password|secret|placeholder|redacted|your[_-].*)$/i;
const ENV_ACCESS_RE =
  /^(?:process\.env(?:\.|$)|os\.environ(?:\.|\[|$)|os\.getenv\b|import\.meta\.env(?:\.|$))/i;
const REPEATED_MASK_RE = /^[*xX._-]+$/;
const CJK_OR_FULLWIDTH_RE = /[\u3000-\u303F\u3400-\u9FFF\uFF00-\uFFEF]/;

const IDENT_PATH_RE = /^[A-Za-z_$][A-Za-z0-9_$]*(?:\.[A-Za-z0-9_$]+)*$/;
const SIMPLE_IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const SECRET_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*$/;
const NEXT_FIELD_RE = /^(?:[A-Z_][A-Z0-9_]*|[a-z_][a-z0-9_-]*|--?[A-Za-z][A-Za-z0-9_-]*)=[^=]/;
const NEXT_FIELD_QUOTED_LHS_RE = /^(?:[A-Za-z_][A-Za-z0-9_-]*|--?[A-Za-z][A-Za-z0-9_-]*)$/;
const NEXT_FIELD_EMPTY_LHS_RE =
  /^(?:[A-Z_][A-Z0-9_]*|[a-z_][a-z0-9]*[_-][a-z0-9_-]*|--?[A-Za-z][A-Za-z0-9_-]*)$/;
const LINE_REF_RE = /^L?\d+(?:[-–:]L?\d+)*[.,;:]?$/;
const SKILL_SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)+$/;
const WINDOWS_PATH_RE = /^[A-Za-z]:[/\\][^+=]+$/;

const VERSION_TAG =
  '(?:(?:alpha|beta|rc|pre|preview|post|dev|canary|next|nightly|snapshot|release|final|ga|stable|build|incubating)\\d*|[abcm]\\d+)';
const VERSION_RANGE_RE = new RegExp(
  `^(?:[~^]|[<>=!~]=?|==)?[vV]?\\d+(?:\\.\\d+)+(?:${VERSION_TAG})?(?:[-+._](?:${VERSION_TAG}|\\d+))*$`,
  'i'
);

const TIMESTAMP_RE =
  /^\d{4}-\d{1,2}-\d{1,2}[Tt]\d{1,2}(?::\d{1,2}){0,2}(?:\.\d+)?(?:[Zz]|[+-]\d{2}:?\d{2})?$/;

const UNARY_EXPR_PREFIX_RE = /^(?:await|new|typeof|void)\s+/;

const UNARY_EXPR_KEYWORDS = new Set(['await', 'new', 'typeof', 'void']);

const DECL_KEYWORDS = new Set([
  'const',
  'let',
  'var',
  'val',
  'function',
  'class',
  'type',
  'interface',
  'def',
  'func',
  'fn',
  'import',
  'from',
  'enum',
  'struct',
]);

const EXCLUDED_KV_SUFFIXES = new Set(['count', 'tokens', 'id', 'ids', 'uuid', 'guid']);

const EXCLUDED_KV_WORDS = new Set([
  'cache',
  'sort',
  'public',
  'pub',
  'hash',
  'digest',
  'checksum',
  'fingerprint',
  'trace',
  'csrf',
  'xsrf',
  'page',
  'next',
  'cursor',
  'continuation',
  'idempotency',
]);

const SECRET_NAME_WORDS = new Set([
  'token',
  'tokens',
  'secret',
  'secrets',
  'password',
  'passwords',
  'passwd',
  'pwd',
  'key',
  'keys',
  'apikey',
  'credential',
  'credentials',
]);

const SOURCE_EXTENSIONS = new Set([
  'go',
  'ts',
  'tsx',
  'mts',
  'cts',
  'js',
  'jsx',
  'mjs',
  'cjs',
  'py',
  'pyi',
  'rb',
  'rs',
  'java',
  'kt',
  'kts',
  'swift',
  'c',
  'h',
  'cc',
  'cpp',
  'cxx',
  'hpp',
  'hh',
  'm',
  'mm',
  'cs',
  'fs',
  'php',
  'scala',
  'dart',
  'lua',
  'zig',
  'nim',
  'ex',
  'exs',
  'erl',
  'hs',
  'ml',
  'clj',
  'r',
  'jl',
  'sh',
  'bash',
  'zsh',
  'fish',
  'ps1',
  'vue',
  'svelte',
  'astro',
  'md',
  'mdx',
  'rst',
  'sql',
  'proto',
  'graphql',
  'gradle',
  'html',
  'css',
  'scss',
  'less',
  'json',
  'jsonc',
  'yaml',
  'yml',
  'toml',
  'xml',
  'tf',
  'ipynb',
]);

const PATH_ROOTS = new Set([
  'Users',
  'home',
  'tmp',
  'private',
  'var',
  'etc',
  'run',
  'opt',
  'usr',
  'mnt',
  'Volumes',
  'root',
  'srv',
  'data',
  'workspace',
  'workspaces',
  'app',
  'Applications',
  'Library',
  'System',
  'proc',
  'dev',
  'sys',
  'nix',
]);

const DEDICATED_SECRET_RULES = new Set([
  'openai',
  'stripe',
  'github',
  'gitlab',
  'google',
  'slack',
  'aws',
  'huggingface',
  'groq',
  'xai',
  'npm',
  'pypi',
  'digitalocean',
  'sendgrid',
  'jwt',
  'pem',
]);

function isDigitCode(c: number): boolean {
  return c >= 48 && c <= 57;
}

function isUpperCode(c: number): boolean {
  return c >= 65 && c <= 90;
}

function isLowerCode(c: number): boolean {
  return c >= 97 && c <= 122;
}

function isLetterCode(c: number): boolean {
  return isUpperCode(c) || isLowerCode(c);
}

function isWordCode(c: number): boolean {
  return isDigitCode(c) || isLetterCode(c) || c === 95;
}

function isIdentCode(c: number): boolean {
  return isWordCode(c) || c === 36;
}

function isIdentStartCode(c: number): boolean {
  return isLetterCode(c) || c === 95 || c === 36;
}

function isFieldNameCode(c: number): boolean {
  return isWordCode(c) || c === 46 || c === 45;
}

function isHorizontalSpace(c: number): boolean {
  return c === 32 || c === 9;
}

function isQuoteOrSpace(c: number): boolean {
  return c === 32 || c === 9 || c === 34 || c === 39 || c === 92;
}

function skipHorizontalSpace(text: string, from: number): number {
  let i = from;
  while (i < text.length && isHorizontalSpace(text.charCodeAt(i))) i++;
  return i;
}

function trimRightHorizontalSpace(text: string, to: number): number {
  let i = to;
  while (i > 0 && isHorizontalSpace(text.charCodeAt(i - 1))) i--;
  return i;
}

function isAllSameChar(value: string): boolean {
  if (value.length === 0) return true;
  const first = value.charCodeAt(0);
  for (let i = 1; i < value.length; i++) {
    if (value.charCodeAt(i) !== first) return false;
  }
  return true;
}

function isNotVariable(value: string): boolean {
  if (value.length === 0) return false;
  const first = value[0];
  if (
    first === '$' ||
    first === '%' ||
    first === '{' ||
    first === '<' ||
    first === '[' ||
    first === '*'
  ) {
    return false;
  }
  if (PLACEHOLDER_RE.test(value)) return false;
  if (REPEATED_MASK_RE.test(value) || isAllSameChar(value)) return false;
  if (SENTINEL_VALUE_RE.test(value) || ENV_ACCESS_RE.test(value)) return false;
  return true;
}

export function isSecretValue(value: string, minLen = 8): boolean {
  if (value.length < minLen) return false;
  if (!isNotVariable(value)) return false;
  if (CJK_OR_FULLWIDTH_RE.test(value)) return false;
  let hasLetter = false;
  let hasDigit = false;
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    if (isLetterCode(c)) hasLetter = true;
    else if (isDigitCode(c)) hasDigit = true;
    if (hasLetter && hasDigit) return true;
  }
  return false;
}

const ALL_DIGITS_RE = /^\d+$/;
const HAS_LETTER_RE = /[A-Za-z]/;
const TS_TYPE_WORDS = new Set([
  'string',
  'number',
  'boolean',
  'object',
  'symbol',
  'bigint',
  'unknown',
]);

// 字段名已表明是凭据，值不必同时含字母和数字：纯数字 PIN、纯字母口令同样是秘密。
// 不含数字的值才可能是标识符或赋值链，只在不像代码的位置收下：引号里、中文分隔符后、
// 紧贴 `=` 的 env/命令行/查询串写法、`:` 后独占到行尾的 YAML 写法。
function isCredentialValue(value: string, ctx: MatchContext): boolean {
  if (value.length < 6 || !isNotVariable(value) || CJK_OR_FULLWIDTH_RE.test(value)) return false;
  if (ALL_DIGITS_RE.test(value) || isSecretValue(value, 6)) return true;
  if (!HAS_LETTER_RE.test(value) || value.includes('=')) return false;
  if (isQuotedContext(ctx)) return !value.includes(':') && !SKILL_SLUG_RE.test(value);
  const delim = detectDelimiter(ctx);
  if (delim === 'cjk') return true;
  if (delim === '=') return !isHorizontalSpace(ctx.text.charCodeAt(ctx.start - 1));
  if (TS_TYPE_WORDS.has(value)) return false;
  const after = skipHorizontalSpace(ctx.text, ctx.end);
  return after >= ctx.text.length || ctx.text[after] === '\n' || ctx.text[after] === '\r';
}

export function isBearerValue(value: string): boolean {
  if (isSecretValue(value, 16)) return true;
  return (
    value.length >= 16 &&
    isNotVariable(value) &&
    /[._~+/=-]/.test(value) &&
    !IDENT_PATH_RE.test(value)
  );
}

function isQuotedContext(ctx: MatchContext): boolean {
  if (ctx.quoted !== undefined) return ctx.quoted;
  if (ctx.start <= 0 || ctx.start > ctx.text.length) return false;
  const prev = ctx.text[ctx.start - 1];
  return prev === '"' || prev === "'";
}

function detectDelimiter(ctx: MatchContext): ':' | '=' | 'cjk' | undefined {
  if (ctx.delimiter !== undefined) return ctx.delimiter;
  let i = ctx.start;
  while (i > 0 && isQuoteOrSpace(ctx.text.charCodeAt(i - 1))) i--;
  if (i === 0) return undefined;
  const ch = ctx.text[i - 1];
  if (ch === ':') return ':';
  if (ch === '=') return '=';
  if (ch === '：' || ch === '为' || ch === '為' || ch === '是') return 'cjk';
  return undefined;
}

function hasGoShortDeclBefore(text: string, start: number): boolean {
  const i = trimRightHorizontalSpace(text, start);
  return i >= 2 && text[i - 1] === '=' && text[i - 2] === ':';
}

function hasUnaryKeywordBefore(text: string, start: number): boolean {
  const endWord = trimRightHorizontalSpace(text, start);
  if (endWord === start || endWord === 0) return false;
  let beginWord = endWord;
  while (beginWord > 0 && isLowerCode(text.charCodeAt(beginWord - 1))) beginWord--;
  if (beginWord === endWord) return false;
  const word = text.slice(beginWord, endWord);
  if (!UNARY_EXPR_KEYWORDS.has(word)) return false;
  const beforeWord = trimRightHorizontalSpace(text, beginWord);
  return beforeWord > 0 && (text[beforeWord - 1] === ':' || text[beforeWord - 1] === '=');
}

export function isNotCodeValue(value: string, ctx: MatchContext): boolean {
  if (value.length === 0) return false;
  if (value[0] === '=') return false;
  const quoted = isQuotedContext(ctx);
  if (!quoted) {
    if (hasGoShortDeclBefore(ctx.text, ctx.start)) return false;
    if (value[0] === '!' || value[0] === '~') return false;
    if (ctx.start > 0 && (ctx.text[ctx.start - 1] === '!' || ctx.text[ctx.start - 1] === '~')) {
      return false;
    }
    if (UNARY_EXPR_PREFIX_RE.test(value) || hasUnaryKeywordBefore(ctx.text, ctx.start)) {
      return false;
    }
    if (value.includes('(') || value.includes(')')) return false;
  }
  if (!IDENT_PATH_RE.test(value)) return true;
  if (quoted) return true;
  const after = skipHorizontalSpace(ctx.text, ctx.end);
  if (after < ctx.text.length) {
    const next = ctx.text[after];
    if (next === '(' || next === '[') return false;
    if (ctx.text.startsWith('?.', after) || ctx.text.startsWith('=>', after)) return false;
  }
  const delim = detectDelimiter(ctx);
  if (delim === ':' && after < ctx.text.length) {
    const next = ctx.text[after];
    if (';,)}]|?&<>'.includes(next)) return false;
  }
  return true;
}

function splitKeyWords(name: string): string[] {
  const out: string[] = [];
  let current = '';
  const flush = () => {
    if (current.length > 0) {
      out.push(current);
      current = '';
    }
  };
  for (let i = 0; i < name.length; i++) {
    const c = name.charCodeAt(i);
    if (c === 95 || c === 45 || c === 46) {
      flush();
      continue;
    }
    if (isUpperCode(c)) {
      const prev = i > 0 ? name.charCodeAt(i - 1) : 0;
      const next = i + 1 < name.length ? name.charCodeAt(i + 1) : 0;
      const prevLowerOrDigit = isLowerCode(prev) || isDigitCode(prev);
      const prevUpperNextLower = isUpperCode(prev) && isLowerCode(next);
      if (prevLowerOrDigit || prevUpperNextLower) flush();
      current += String.fromCharCode(c + 32);
    } else {
      current += name[i];
    }
  }
  flush();
  return out;
}

function extractFieldBefore(text: string, start: number): { name: string; startIdx: number } {
  let i = start;
  while (i > 0 && isQuoteOrSpace(text.charCodeAt(i - 1))) i--;
  if (i === 0 || (text[i - 1] !== ':' && text[i - 1] !== '=')) {
    return { name: '', startIdx: -1 };
  }
  i--;
  while (i > 0 && isQuoteOrSpace(text.charCodeAt(i - 1))) i--;
  const end = i;
  while (i > 0 && isFieldNameCode(text.charCodeAt(i - 1))) i--;
  return { name: text.slice(i, end), startIdx: i };
}

function isExcludedKeyName(name: string): boolean {
  if (!name) return false;
  const words = splitKeyWords(name);
  if (words.length === 0) return false;
  if (words.length === 2 && words[0] === 'element' && words[1] === 'token') return true;
  const last = words[words.length - 1];
  if (EXCLUDED_KV_SUFFIXES.has(last)) return true;
  for (const w of words) {
    if (EXCLUDED_KV_WORDS.has(w)) return true;
  }
  return false;
}

function isFileField(text: string, start: number): boolean {
  const { name, startIdx } = extractFieldBefore(text, start);
  if (!name) return false;
  if (startIdx > 0 && (text[startIdx - 1] === '/' || text[startIdx - 1] === '\\')) return true;
  const dot = name.lastIndexOf('.');
  return dot > 0 && SOURCE_EXTENSIONS.has(name.slice(dot + 1).toLowerCase());
}

function isPathValue(value: string): boolean {
  if (value.includes('+') || value.includes('=')) return false;
  if (
    (value.startsWith('~/') && value.length > 2) ||
    (value.startsWith('./') && value.length > 2) ||
    (value.startsWith('../') && value.length > 3)
  ) {
    return true;
  }
  if (WINDOWS_PATH_RE.test(value)) return true;
  if (!value.startsWith('/')) return false;
  const slash = value.indexOf('/', 1);
  if (slash < 0 || slash === value.length - 1) return false;
  return PATH_ROOTS.has(value.slice(1, slash));
}

function splitIdentWords(value: string): string[] {
  const out: string[] = [];
  for (const part of value.split(/[_.]/)) {
    if (!part) continue;
    let start = 0;
    for (let i = 1; i < part.length; i++) {
      if (isUpperCode(part.charCodeAt(i)) && isLowerCode(part.charCodeAt(i - 1))) {
        out.push(part.slice(start, i));
        start = i;
      }
    }
    out.push(part.slice(start));
  }
  return out;
}

function namesASecret(value: string): boolean {
  if (!SECRET_IDENT_RE.test(value)) return false;
  if (!isLowerCode(value.charCodeAt(0)) && !value.includes('_') && !value.includes('.')) {
    return false;
  }
  let words = 0;
  let named = false;
  for (const raw of splitIdentWords(value)) {
    let hasLetter = false;
    let firstDigit = -1;
    for (let i = 0; i < raw.length; i++) {
      const c = raw.charCodeAt(i);
      if (isLetterCode(c)) hasLetter = true;
      else if (firstDigit < 0 && isDigitCode(c)) firstDigit = i;
    }
    if (!hasLetter) continue;
    words++;
    const stem = (firstDigit >= 0 ? raw.slice(0, firstDigit) : raw).toLowerCase();
    if (SECRET_NAME_WORDS.has(stem)) named = true;
  }
  return words >= 2 && named;
}

function isSkillName(text: string, start: number, end: number): boolean {
  if (start < 2 || text[start - 1] !== ':') return false;
  const value = text.slice(start, end);
  if (!SKILL_SLUG_RE.test(value) || isNotSlug(value)) return false;
  let i = start - 1;
  while (i > 0) {
    const c = text.charCodeAt(i - 1);
    if (isLowerCode(c) || isDigitCode(c) || c === 45) i--;
    else break;
  }
  if (i >= start - 1) return false;
  if (i > 0 && isFieldNameCode(text.charCodeAt(i - 1))) return false;
  return SKILL_SLUG_RE.test(text.slice(i, start - 1));
}

function hasMatchingQuoteOnLine(text: string, quotePos: number): boolean {
  const quote = text.charCodeAt(quotePos);
  const limit = Math.min(text.length, quotePos + 4096);
  for (let i = quotePos + 1; i < limit; i++) {
    const c = text.charCodeAt(i);
    if (c === 10 || c === 13) return false;
    if (c === 92) {
      i++;
      continue;
    }
    if (c === quote) return true;
  }
  return false;
}

function isNextFieldSpillover(value: string, ctx: MatchContext): boolean {
  if (isQuotedContext(ctx)) return false;
  if (ctx.start <= 0 || !isHorizontalSpace(ctx.text.charCodeAt(ctx.start - 1))) return false;
  if (NEXT_FIELD_RE.test(value)) return true;
  if (value.length >= 2 && value.endsWith('=') && !value.endsWith('==')) {
    const lhs = value.slice(0, -1);
    const next = ctx.end < ctx.text.length ? ctx.text.charCodeAt(ctx.end) : 0;
    if (
      (next === 34 || next === 39) &&
      NEXT_FIELD_QUOTED_LHS_RE.test(lhs) &&
      hasMatchingQuoteOnLine(ctx.text, ctx.end)
    ) {
      return true;
    }
    if (
      (next === 0 || isHorizontalSpace(next) || next === 10 || next === 13 || next === 59) &&
      NEXT_FIELD_EMPTY_LHS_RE.test(lhs)
    ) {
      return true;
    }
  }
  return false;
}

export function isValidKvMatch(value: string, ctx: MatchContext): boolean {
  if (!isCredentialValue(value, ctx)) return false;
  if (isNextFieldSpillover(value, ctx)) return false;
  if (!isNotCodeValue(value, ctx)) return false;
  const extractedKey = extractFieldBefore(ctx.text, ctx.start).name;
  if (isExcludedKeyName(extractedKey) || (ctx.key && isExcludedKeyName(ctx.key))) {
    return false;
  }
  if (isFileField(ctx.text, ctx.start)) return false;
  if (LINE_REF_RE.test(value) && !ALL_DIGITS_RE.test(value)) return false;
  if (isPathValue(value)) return false;
  if (namesASecret(value)) return false;
  if (VERSION_RANGE_RE.test(value)) return false;
  if (TIMESTAMP_RE.test(value)) return false;
  if (isSkillName(ctx.text, ctx.start, ctx.end)) return false;
  return true;
}

export function isNotSlug(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    if (isUpperCode(value.charCodeAt(i))) return true;
  }
  const body = value.startsWith('sk-') ? value.slice(3) : value;
  let allHexSep = body.length > 0;
  for (let i = 0; i < body.length; i++) {
    const c = body.charCodeAt(i);
    if (c !== 45 && c !== 95 && !isDigitCode(c) && !(c >= 97 && c <= 102)) {
      allHexSep = false;
      break;
    }
  }
  if (allHexSep) return true;
  let segLen = 0;
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    if (c === 45 || c === 95) {
      segLen = 0;
    } else {
      segLen++;
      if (segLen >= 16) return true;
    }
  }
  return false;
}

export function isRealUrlPassword(password: string, fullUrlMatch: string): boolean {
  if (!isNotVariable(password)) return false;
  const needle = `:${password}@`;
  const pwColon = fullUrlMatch.indexOf(needle);
  if (pwColon < 0) return true;
  const schemeSlashes = fullUrlMatch.lastIndexOf('//', pwColon);
  if (schemeSlashes >= 0) {
    const user = fullUrlMatch.slice(schemeSlashes + 2, pwColon);
    if (user === password) return false;
  }
  const afterAt = pwColon + needle.length;
  let end = afterAt;
  while (end < fullUrlMatch.length && !' \t\r\n"\'<>`\\)]}'.includes(fullUrlMatch[end])) {
    end++;
  }
  if (afterAt < end) {
    const rest = fullUrlMatch.slice(afterAt, end);
    for (const part of rest.split(/[/:.?#&=;,@]/)) {
      if (part === password) return false;
    }
  }
  return true;
}

function hasDeclKeywordBefore(text: string, start: number): boolean {
  const endWord = trimRightHorizontalSpace(text, start);
  if (endWord === start || endWord === 0) return false;
  let beginWord = endWord;
  while (beginWord > 0 && isIdentCode(text.charCodeAt(beginWord - 1))) beginWord--;
  if (beginWord === endWord) return false;
  return DECL_KEYWORDS.has(text.slice(beginWord, endWord));
}

function isWrappedInQuotes(text: string, start: number, end: number, quote: number): boolean {
  if (start <= 0 || (quote !== 34 && quote !== 39)) return false;
  let closePos = end;
  if (closePos < text.length && text.charCodeAt(closePos) === 92) closePos++;
  return closePos < text.length && text.charCodeAt(closePos) === quote;
}

function isQuotedObjectKey(text: string, end: number, quote: number): boolean {
  let closePos = end;
  if (closePos < text.length && text.charCodeAt(closePos) === 92) closePos++;
  if (closePos >= text.length || text.charCodeAt(closePos) !== quote) return false;
  const afterQuote = skipHorizontalSpace(text, closePos + 1);
  return afterQuote < text.length && text.charCodeAt(afterQuote) === 58;
}

function isPropertyAccess(
  text: string,
  before: number,
  after: number,
  end: number,
  afterWs: number
): boolean {
  if (before === 46) return true;
  if (after === 46 && end + 1 < text.length && isIdentStartCode(text.charCodeAt(end + 1))) {
    return true;
  }
  return text.startsWith('?.', afterWs);
}

function isUnquotedCallArg(text: string, start: number, nextChar: string): boolean {
  const beforeWs = trimRightHorizontalSpace(text, start);
  const prevChar = beforeWs > 0 ? text[beforeWs - 1] : '';
  return (
    (prevChar === '(' && (nextChar === ')' || nextChar === ',')) ||
    (prevChar === ',' && nextChar === ')')
  );
}

export function isStandaloneKnown(text: string, start: number, end: number, kind: string): boolean {
  if (start < 0 || end <= start || end > text.length) return false;
  const before = start > 0 ? text.charCodeAt(start - 1) : 0;
  const after = end < text.length ? text.charCodeAt(end) : 0;
  if (before !== 0 && isWordCode(before)) return false;
  if (after !== 0 && isWordCode(after)) return false;

  if (
    isDigitCode(text.charCodeAt(start)) &&
    before === 45 &&
    start >= 2 &&
    isDigitCode(text.charCodeAt(start - 2))
  ) {
    return false;
  }
  if (
    isDigitCode(text.charCodeAt(end - 1)) &&
    after === 45 &&
    end + 1 < text.length &&
    isDigitCode(text.charCodeAt(end + 1))
  ) {
    return false;
  }

  if (kind === 'IP' || kind === 'MAC') {
    if (before === 46 || before === 58 || after === 58) return false;
    if (after === 46 && end + 1 < text.length && isDigitCode(text.charCodeAt(end + 1))) {
      return false;
    }
  } else if (kind === 'EMAIL') {
    if (before !== 0 && '._%+-'.includes(text[start - 1])) return false;
    if (after !== 0 && '_%+'.includes(text[end])) return false;
    if (
      (after === 46 || after === 45) &&
      end + 1 < text.length &&
      (isLetterCode(text.charCodeAt(end + 1)) || isDigitCode(text.charCodeAt(end + 1)))
    ) {
      return false;
    }
  }

  if (isWrappedInQuotes(text, start, end, before)) {
    return !isQuotedObjectKey(text, end, before);
  }

  const afterWs = skipHorizontalSpace(text, end);
  const nextChar = afterWs < text.length ? text[afterWs] : '';

  if (nextChar === '(') return false;

  const value = text.slice(start, end);
  if (!SIMPLE_IDENT_RE.test(value)) return true;

  if (isPropertyAccess(text, before, after, end, afterWs)) return false;
  if (nextChar === ':') return false;
  if (hasDeclKeywordBefore(text, start)) return false;
  if (isUnquotedCallArg(text, start, nextChar)) return false;

  return true;
}

export function isEligibleKnown(value: string, rule: string, category: MaskCategory): boolean {
  if (category !== 'secret') return false;
  if (value.length < 8) return false;
  if (PLACEHOLDER_RE.test(value)) return false;
  if (rule === 'known') return false;
  if (DEDICATED_SECRET_RULES.has(rule)) return true;
  if (!isSecretValue(value, 8)) return false;
  if (namesASecret(value)) return false;
  if (
    LINE_REF_RE.test(value) ||
    isPathValue(value) ||
    VERSION_RANGE_RE.test(value) ||
    TIMESTAMP_RE.test(value)
  ) {
    return false;
  }
  return true;
}
