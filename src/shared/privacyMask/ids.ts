export type MaskCategory = 'secret' | 'personal' | 'custom';

export interface FilterSpan {
  readonly start: number;
  readonly end: number;
  readonly kind: string;
  readonly rule: string;
  readonly category: MaskCategory;
  readonly source?: 'custom' | 'rule' | 'known';
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const NUMERIC_PERSONAL_KINDS = new Set(['BANK_CARD', 'PHONE', 'ID_CARD']);

const NON_CREDENTIAL_SUFFIXES = new Set([
  'id',
  'ids',
  'uuid',
  'guid',
  'count',
  'tokens',
  'length',
  'len',
  'size',
  'limit',
]);

const NON_CREDENTIAL_WORDS = new Set([
  'page',
  'next',
  'cursor',
  'continuation',
  'csrf',
  'xsrf',
  'trace',
  'request',
  'idempotency',
  'sync',
  'nonce',
  'span',
  'correlation',
  'hash',
  'digest',
  'checksum',
  'sha',
  'fingerprint',
  'etag',
  'public',
  'pub',
  'cache',
  'commit',
  'object',
  'blob',
  'file',
  'content',
  'revision',
  'rev',
  'partition',
  'shard',
  'bucket',
  'dedup',
  'dedupe',
  'lookup',
  'row',
  'sort',
  'primary',
  'foreign',
  'unique',
  'index',
]);

const CREDENTIAL_DIRECT_WORDS = new Set([
  'secret',
  'password',
  'passwd',
  'pwd',
  'passphrase',
  'token',
  'apikey',
  'credential',
  'credentials',
]);

const KEY_CREDENTIAL_PREFIXES = new Set([
  'api',
  'access',
  'secret',
  'private',
  'priv',
  'signing',
  'auth',
  'master',
  'client',
  'encryption',
  'encrypt',
  'decrypt',
  'hmac',
  'jwt',
  'license',
  'licence',
  'webhook',
  'service',
  'app',
  'bot',
]);

const KEY_PHRASE_PREFIXES = [
  'api',
  'access',
  'secret',
  'private',
  'signing',
  'license',
  'licence',
] as const;

const CJK_CREDENTIAL_SUFFIXES = [
  '密码',
  '密碼',
  '口令',
  '密钥',
  '密鑰',
  '秘钥',
  '秘鑰',
  '私钥',
  '私鑰',
  '令牌',
  '权杖',
  '權杖',
] as const;

function isDigitCode(c: number): boolean {
  return c >= 48 && c <= 57;
}

function isLowerHexCode(c: number): boolean {
  return c >= 97 && c <= 102;
}

function isUpperHexCode(c: number): boolean {
  return c >= 65 && c <= 70;
}

function isHexCode(c: number): boolean {
  return isDigitCode(c) || isLowerHexCode(c) || isUpperHexCode(c);
}

function isHexOrHyphenCode(c: number): boolean {
  return c === 45 || isHexCode(c);
}

function isWordCode(c: number): boolean {
  return isDigitCode(c) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95;
}

function isFieldNameCode(c: number): boolean {
  return isWordCode(c) || c === 46 || c === 45;
}

function isSpaceCode(c: number): boolean {
  return c === 32 || c === 9 || c === 10 || c === 13;
}

function isQuoteOrSpace(c: number): boolean {
  return c === 32 || c === 9 || c === 34 || c === 39 || c === 92;
}

function isAllHex(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    if (!isHexCode(value.charCodeAt(i))) return false;
  }
  return value.length > 0;
}

function isDigestShaped(value: string): boolean {
  if (value.length < 16 || value.length >= 32) return false;
  let lower = 0;
  let upper = 0;
  let digits = 0;
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    if (isDigitCode(c)) {
      digits++;
    } else if (isLowerHexCode(c)) {
      lower++;
    } else if (isUpperHexCode(c)) {
      upper++;
    } else {
      return false;
    }
  }
  const letters = lower + upper;
  const minEach = Math.max(3, Math.floor(value.length / 8));
  return (lower === 0 || upper === 0) && letters >= minEach && digits >= minEach;
}

export function isIdShaped(value: string): boolean {
  if (value.length < 16) return false;
  if (value.length === 36 && UUID_RE.test(value)) return true;
  if (value.length >= 32 && isAllHex(value)) return true;
  return isDigestShaped(value);
}

export function idAround(text: string, start: number, end: number): [number, number] | undefined {
  if (start < 0 || end <= start || end > text.length) return undefined;
  let l = start;
  let r = end;
  while (l > 0 && isHexOrHyphenCode(text.charCodeAt(l - 1))) l--;
  while (r < text.length && isHexOrHyphenCode(text.charCodeAt(r))) r++;
  while (l < r && text.charCodeAt(l) === 45) l++;
  while (r > l && text.charCodeAt(r - 1) === 45) r--;
  if (l > start || r < end) return undefined;
  const candidate = text.slice(l, r);
  if (!isIdShaped(candidate)) return undefined;
  if (
    isDigestShaped(candidate) &&
    ((l > 0 && isWordCode(text.charCodeAt(l - 1))) ||
      (r < text.length && isWordCode(text.charCodeAt(r))))
  ) {
    return undefined;
  }
  return [l, r];
}

function splitNameWords(name: string): string[] {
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
    if (c >= 65 && c <= 90) {
      const prev = i > 0 ? name.charCodeAt(i - 1) : 0;
      const next = i + 1 < name.length ? name.charCodeAt(i + 1) : 0;
      const prevLowerOrDigit = (prev >= 97 && prev <= 122) || isDigitCode(prev);
      const prevUpperNextLower = prev >= 65 && prev <= 90 && next >= 97 && next <= 122;
      if (prevLowerOrDigit || prevUpperNextLower) flush();
      current += String.fromCharCode(c + 32);
    } else {
      current += name[i];
    }
  }
  flush();
  return out;
}

function keyPhrase(text: string, pos: number): boolean {
  const before = text.slice(Math.max(0, pos - 28), pos).toLowerCase();
  const idx = before.lastIndexOf('key');
  if (idx < 0) return false;
  const head = before.slice(0, idx).replace(/[ \t]+$/, '');
  for (const w of KEY_PHRASE_PREFIXES) {
    if (
      head.endsWith(w) &&
      (head.length === w.length || !isWordCode(head.charCodeAt(head.length - w.length - 1)))
    ) {
      return true;
    }
  }
  return false;
}

function extractFieldNameBefore(text: string, pos: number): { name: string; delimIndex: number } {
  let i = pos;
  while (i > 0 && isQuoteOrSpace(text.charCodeAt(i - 1))) i--;
  if (i === 0) return { name: '', delimIndex: -1 };
  const delim = text.charCodeAt(i - 1);
  if (delim !== 58 && delim !== 61) return { name: '', delimIndex: -1 };
  const delimIndex = i - 1;
  i = delimIndex;
  while (i > 0 && isQuoteOrSpace(text.charCodeAt(i - 1))) i--;
  let j = i;
  while (j > 0 && isFieldNameCode(text.charCodeAt(j - 1))) j--;
  return { name: text.slice(j, i), delimIndex };
}

function isCjkCredentialBefore(text: string, pos: number): boolean {
  let i = pos;
  while (
    i > 0 &&
    (isQuoteOrSpace(text.charCodeAt(i - 1)) || text[i - 1] === '“' || text[i - 1] === '‘')
  ) {
    i--;
  }
  if (i === 0) return false;
  let matchedSep = false;
  const delim = text[i - 1];
  if (delim === ':' || delim === '=' || delim === '：') {
    matchedSep = true;
    i--;
    while (i > 0 && (text[i - 1] === ' ' || text[i - 1] === '\t')) i--;
  }
  if (i > 0 && (text[i - 1] === '为' || text[i - 1] === '為' || text[i - 1] === '是')) {
    matchedSep = true;
    i--;
    while (i > 0 && (text[i - 1] === ' ' || text[i - 1] === '\t')) i--;
  }
  if (!matchedSep) return false;
  const head = text.slice(Math.max(0, i - 16), i);
  return CJK_CREDENTIAL_SUFFIXES.some((s) => head.endsWith(s));
}

export function isCredentialField(text: string, pos: number): boolean {
  if (pos <= 0 || pos > text.length) return false;
  const { name } = extractFieldNameBefore(text, pos);
  const words = splitNameWords(name);
  if (words.length === 0) return isCjkCredentialBefore(text, pos);
  if (words.length === 1 && words[0] === 'key') return keyPhrase(text, pos);
  if (words.length === 2 && words[0] === 'element' && words[1] === 'token') return false;
  const last = words[words.length - 1];
  if (NON_CREDENTIAL_SUFFIXES.has(last)) return false;
  for (const w of words) {
    if (NON_CREDENTIAL_WORDS.has(w)) return false;
  }
  for (const w of words) {
    if (CREDENTIAL_DIRECT_WORDS.has(w)) return true;
  }
  if (last === 'key' && words.length >= 2) {
    for (let i = 0; i < words.length - 1; i++) {
      if (KEY_CREDENTIAL_PREFIXES.has(words[i])) return true;
    }
  }
  if (last === 'pass' && words.length >= 2) return true;
  return false;
}

export function filterIds<T extends FilterSpan>(text: string, spans: readonly T[]): T[] {
  return spans.filter((span) => {
    const around = idAround(text, span.start, span.end);
    if (!around) return true;
    const [l, r] = around;
    if (span.start > l || span.end < r) return false;
    if (span.category === 'custom' || span.source === 'custom') return true;
    if (span.source === 'known' || span.rule === 'known') return false;
    if (span.rule === 'kv' || span.rule === 'cjk') return isCredentialField(text, l);
    return span.category === 'secret';
  });
}

function isNumericValue(value: string): boolean {
  let hasDigit = false;
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    if (isDigitCode(c)) {
      hasDigit = true;
    } else if (c !== 32 && c !== 45 && c !== 43) {
      return false;
    }
  }
  return hasDigit;
}

function isAllDigits(text: string, start: number, end: number): boolean {
  if (start >= end) return false;
  for (let i = start; i < end; i++) {
    if (!isDigitCode(text.charCodeAt(i))) return false;
  }
  return true;
}

function isInDecimal(text: string, start: number, end: number): boolean {
  if (start < 0 || end <= start || end > text.length) return false;
  if (
    isDigitCode(text.charCodeAt(start)) &&
    start >= 2 &&
    text.charCodeAt(start - 1) === 46 &&
    isDigitCode(text.charCodeAt(start - 2))
  ) {
    return true;
  }
  if (isDigitCode(text.charCodeAt(end - 1)) && end + 1 < text.length) {
    const next = text.charCodeAt(end);
    if (next === 46 && isDigitCode(text.charCodeAt(end + 1))) return true;
    if (next === 101 || next === 69) {
      let k = end + 1;
      if (k < text.length && (text.charCodeAt(k) === 43 || text.charCodeAt(k) === 45)) k++;
      if (k < text.length && isDigitCode(text.charCodeAt(k))) return true;
    }
  }
  return false;
}

const CHAR_COMMA = 44;
const CHAR_DOT = 46;
const CHAR_MINUS = 45;
const CHAR_PLUS = 43;
const CHAR_LOWER_E = 101;
const CHAR_UPPER_E = 69;

function isJsonNumberArrayChar(c: number): boolean {
  return (
    isDigitCode(c) ||
    isSpaceCode(c) ||
    c === CHAR_COMMA ||
    c === CHAR_DOT ||
    c === CHAR_MINUS ||
    c === CHAR_PLUS ||
    c === CHAR_LOWER_E ||
    c === CHAR_UPPER_E
  );
}

function isBareJsonNumber(text: string, start: number, end: number): boolean {
  if (!isAllDigits(text, start, end)) return false;
  let k = end;
  while (k < text.length && isSpaceCode(text.charCodeAt(k))) k++;
  if (k < text.length) {
    const c = text.charCodeAt(k);
    if (c !== 44 && c !== 125 && c !== 93) return false;
  }
  let i = start - 1;
  if (i >= 0 && text.charCodeAt(i) === 45) i--;
  while (i >= 0 && isSpaceCode(text.charCodeAt(i))) i--;
  if (i < 0) return false;
  const prev = text.charCodeAt(i);
  if (prev === 58) {
    i--;
    while (i >= 0 && isSpaceCode(text.charCodeAt(i))) i--;
    return i >= 0 && text.charCodeAt(i) === 34 && isNumericIdKey(jsonKeyEndingAt(text, i));
  }
  if (prev === 91 || prev === 44) {
    for (; i >= 0; i--) {
      const c = text.charCodeAt(i);
      if (c === 91) return isNumericIdKey(jsonKeyOfArray(text, i));
      if (!isJsonNumberArrayChar(c)) return false;
    }
  }
  return false;
}

// 只有字段名表明是 id/时间/计量的裸数字才放过；`"mobile": 186…`、`"card": 4111…`、
// 无字段名的顶层数组照样按手机号/卡号遮
const NUMERIC_ID_KEY_WORDS = new Set([
  'id',
  'ids',
  'uuid',
  'guid',
  'seq',
  'ts',
  'ms',
  'timestamp',
  'time',
  'count',
  'total',
  'size',
  'bytes',
  'length',
  'len',
  'offset',
  'index',
  'limit',
]);

function isNumericIdKey(key: string): boolean {
  const words = splitNameWords(key);
  return words.length > 0 && NUMERIC_ID_KEY_WORDS.has(words[words.length - 1]);
}

function jsonKeyEndingAt(text: string, closeQuote: number): string {
  const open = text.lastIndexOf('"', closeQuote - 1);
  return open < 0 ? '' : text.slice(open + 1, closeQuote);
}

function jsonKeyOfArray(text: string, bracket: number): string {
  let i = bracket - 1;
  while (i >= 0 && isSpaceCode(text.charCodeAt(i))) i--;
  if (i < 0 || text.charCodeAt(i) !== 58) return '';
  i--;
  while (i >= 0 && isSpaceCode(text.charCodeAt(i))) i--;
  return i >= 0 && text.charCodeAt(i) === 34 ? jsonKeyEndingAt(text, i) : '';
}

export function filterNumbers<T extends FilterSpan>(text: string, spans: readonly T[]): T[] {
  return spans.filter((span) => {
    if (span.category === 'custom' || span.source === 'custom') return true;
    const isTarget =
      NUMERIC_PERSONAL_KINDS.has(span.kind) ||
      ((span.source === 'known' || span.rule === 'known') &&
        isNumericValue(text.slice(span.start, span.end)));
    if (!isTarget) return true;
    return (
      !isInDecimal(text, span.start, span.end) && !isBareJsonNumber(text, span.start, span.end)
    );
  });
}
