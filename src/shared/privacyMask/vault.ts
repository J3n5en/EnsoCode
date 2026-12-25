import { isEligibleKnown, isStandaloneKnown } from './fieldValue';
import type { MaskReportBuilder, MaskWhere } from './report';
import {
  blankRangesForScan,
  type CompiledRules,
  collectRuleSpans,
  compileRules,
  escapeRegExp,
  findBase64SkipRanges,
  isLargeBase64Payload,
  type MaskSpan,
  resolveSpans,
} from './rules';
import type { PrivacyMaskSettings } from './settings';

export { MaskReportBuilder } from './report';

export interface PrivacyVaultDeps {
  /** 同步、带密钥的摘要（≥5 字节）；worker 用 HMAC，预览可用非密码学哈希 */
  digest(data: string): Uint8Array;
  maxValues?: number;
  /** 新学到一个可复用的已知密钥值时回调 */
  onKnown?(known: KnownValue): void;
}

export interface KnownValue {
  kind: string;
  value: string;
  rule: string;
  keep: number;
}

interface Entry {
  kind: string;
  value: string;
  /** 发出去的替身：占位符或假 key */
  stand: string;
  hash: string;
  rule: string;
  keep: number;
}

interface FrozenKnownSpan {
  readonly start: number;
  readonly end: number;
  readonly id: string;
}

export interface SentFreezeTx {
  commit(): void;
  discard(): void;
}

export interface MaskOptions {
  allowBlock?: boolean;
  freezeHistory?: boolean;
  scopeKey?: string;
}

const B32 = 'abcdefghijklmnopqrstuvwxyz234567';
function base32(bytes: Uint8Array, chars: number): string {
  let out = '';
  let bits = 0;
  let acc = 0;
  for (const b of bytes) {
    acc = (acc << 8) | b;
    bits += 8;
    while (bits >= 5 && out.length < chars) {
      out += B32[(acc >>> (bits - 5)) & 31];
      bits -= 5;
    }
    if (out.length >= chars) break;
  }
  return out;
}

function sentKeyOf(text: string, scope: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b1;
  let h3 = 0x85ebca77;
  let h4 = 0xc2b2ae3d;
  for (let i = 0; i < scope.length; i++) {
    const c = scope.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193);
    h2 = Math.imul(h2 ^ (c + 17), 0x85ebca6b);
    h3 = Math.imul(h3 ^ (c * 31 + 7), 0xc2b2ae35);
    h4 = Math.imul((h4 + c) ^ (h4 >>> 13), 0x27d4eb2f);
  }
  h1 = Math.imul(h1 ^ 0x1f, 0x01000193);
  h2 = Math.imul(h2 ^ 0x7f, 0x85ebca6b);
  h3 = Math.imul(h3 ^ 0x3d, 0xc2b2ae35);
  h4 = Math.imul((h4 + 0x55) ^ (h4 >>> 13), 0x27d4eb2f);
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193);
    h2 = Math.imul(h2 ^ (c + (i & 0xff)), 0x85ebca6b);
    h3 = Math.imul(h3 ^ (c * 31 + i), 0xc2b2ae35);
    h4 = Math.imul((h4 + c) ^ (h4 >>> 13), 0x27d4eb2f);
  }
  return `${scope.length}:${text.length}:${(h1 >>> 0).toString(36)}:${(h2 >>> 0).toString(36)}:${(h3 >>> 0).toString(36)}:${(h4 >>> 0).toString(36)}`;
}

const PLACEHOLDER_BODY = '([A-Za-z][A-Za-z_]*?)_([A-Za-z2-7]{8})';
const PLACEHOLDER_ANY = new RegExp(
  `\\{\\{\\s*${PLACEHOLDER_BODY}\\s*\\}\\}?|\\{\\s*${PLACEHOLDER_BODY}\\s*\\}|(?<![A-Za-z0-9_{])${PLACEHOLDER_BODY}(?![A-Za-z0-9_}])`,
  'g'
);
const PARTIAL_PLACEHOLDER = /^\{\{?\s*(?:[A-Za-z][A-Za-z_]*(?:_[A-Za-z2-7]{0,8})?)?\s*\}?$/;
const SHAPEABLE = /^[A-Za-z0-9._-]+$/;
const BARE_PLACEHOLDER_RUN = /[A-Za-z0-9_]+$/;
const MIN_SHAPE = 8;
const MIN_RANDOM = 6;
/** 已知值复用的最短长度：太短会误伤普通单词 */
const MIN_KNOWN = 8;
const MAX_SENT_KNOWN = 2000;

function isFakeWordCode(c: number): boolean {
  return (
    (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 45
  );
}

export const previewOf = (value: string, keep: number) =>
  `${value.slice(0, keep)}…(${value.length})`;

export class PrivacyVault {
  private readonly digest: PrivacyVaultDeps['digest'];
  private readonly maxValues: number;
  private readonly onKnown: PrivacyVaultDeps['onKnown'];
  private compiled: CompiledRules = compileRules({
    enabled: false,
    secrets: { enabled: false, action: 'mask', shape: false },
    personal: { enabled: false, action: 'mask', kinds: [] },
    custom: { words: [], rules: [], action: 'mask' },
    allow: [],
  });
  private shape = false;
  private settingsKey = '';
  /** id(kind\0value) → entry；按最近访问顺序排列（LRU 淘汰） */
  private readonly entries = new Map<string, Entry>();
  /** 占位符 / 假 key → entry，供还原 */
  private readonly stands = new Map<string, Entry>();
  /** 当前配置下可复用的已知密钥值（换配置清空，允许名单立即生效） */
  private readonly known = new Map<string, Entry>();
  /** 已发文本冻结的 known 位置，避免后续轮次学到的值回改历史内容并破坏 Prompt Cache */
  private readonly sentKnown = new Map<string, FrozenKnownSpan[]>();
  private stagedSentKnown: Map<string, FrozenKnownSpan[]> | null = null;
  private readonly blocked = new Set<string>();
  private knownRe: RegExp | null | undefined;
  private knownByValue = new Map<string, { id: string; entry: Entry }>();
  private fakeRe: RegExp | null | undefined;
  private fakeStands: string[] | undefined;

  constructor(deps: PrivacyVaultDeps) {
    this.digest = deps.digest;
    this.maxValues = deps.maxValues ?? 5000;
    this.onKnown = deps.onKnown;
  }

  configure(settings: PrivacyMaskSettings): void {
    const key = JSON.stringify(settings);
    if (key === this.settingsKey) return;
    this.settingsKey = key;
    this.compiled = compileRules(settings);
    this.shape = settings.secrets.shape;
    this.known.clear();
    this.knownRe = undefined;
    this.sentKnown.clear();
    this.stagedSentKnown?.clear();
  }

  /** 开启请求级 sentKnown 事务；仅在请求未被拦截/异常且实际发出时 commit */
  beginSentFreeze(): SentFreezeTx {
    const staged = new Map<string, FrozenKnownSpan[]>();
    const prev = this.stagedSentKnown;
    this.stagedSentKnown = staged;
    let settled = false;
    return {
      commit: () => {
        if (settled) return;
        settled = true;
        if (this.stagedSentKnown === staged) this.stagedSentKnown = prev;
        if (prev) {
          for (const [k, v] of staged) prev.set(k, v);
        } else {
          for (const [k, v] of staged) this.rememberSentKnown(k, v);
        }
      },
      discard: () => {
        if (settled) return;
        settled = true;
        if (this.stagedSentKnown === staged) this.stagedSentKnown = prev;
      },
    };
  }

  get active(): boolean {
    return this.compiled.active;
  }

  /** 有可还原的值时才需要处理回包 */
  get hasValues(): boolean {
    return this.stands.size > 0;
  }

  findSpans(text: string): MaskSpan[] {
    if (!this.compiled.active || !text || isLargeBase64Payload(text)) return [];
    return resolveSpans(text, collectRuleSpans(text, this.compiled), this.findFakeRanges(text));
  }

  mask(text: string, where: MaskWhere, report: MaskReportBuilder, options?: MaskOptions): string {
    if (!this.compiled.active || !text || isLargeBase64Payload(text)) return text;
    const allowBlock = options?.allowBlock ?? true;
    const freezeHistory = options?.freezeHistory ?? false;
    const scopeKey = options?.scopeKey;
    const ruleSpans = collectRuleSpans(text, this.compiled);
    const { spans: knownSpans, recordKey } = this.collectKnownSpans(
      text,
      freezeHistory,
      true,
      scopeKey ?? where
    );
    if (ruleSpans.length === 0 && knownSpans.length === 0) {
      if (recordKey) this.recordSentKnown(recordKey, [], !freezeHistory);
      return text;
    }
    const spans = resolveSpans(text, [...ruleSpans, ...knownSpans], this.findFakeRanges(text));
    if (spans.length === 0) {
      if (recordKey) this.recordSentKnown(recordKey, [], !freezeHistory);
      return text;
    }

    let out = '';
    let at = 0;
    let blockedInCall = false;
    const resolvedKnown: FrozenKnownSpan[] = [];
    for (const span of spans) {
      out += text.slice(at, span.start);
      at = span.end;
      const value = text.slice(span.start, span.end);
      const id = `${span.kind}\0${value}`;
      let action = span.action;
      // 只拦新内容：拦过一次或早已脱敏发出过的值改为脱敏，不卡死会话
      if (action === 'block' && (!allowBlock || this.blocked.has(id) || this.entries.has(id)))
        action = 'mask';
      if (action === 'warn') {
        out += value;
        report.add({
          kind: span.kind,
          rule: span.rule,
          action,
          where,
          token: this.hashOf(span.kind, value),
          preview: previewOf(value, span.keep),
        });
        continue;
      }
      if (action === 'block') {
        this.blocked.add(id);
        report.blocked = true;
        blockedInCall = true;
      }
      const entry = this.remember(span, value);
      if (span.source === 'known') {
        resolvedKnown.push({ start: span.start, end: span.end, id });
      }
      out += entry.stand;
      report.add({
        kind: span.kind,
        rule: span.rule,
        action,
        where,
        token: entry.hash,
        preview: previewOf(value, span.keep),
      });
    }
    if (!blockedInCall && recordKey) {
      this.recordSentKnown(recordKey, resolvedKnown, !freezeHistory);
    }
    return out + text.slice(at);
  }

  /** 只替换已出现过的值，不跑识别规则（thinking 等需要还原厂商原文的场景） */
  maskKnown(text: string, where?: MaskWhere, report?: MaskReportBuilder): string {
    if (!text || !this.known.size || isLargeBase64Payload(text)) return text;
    const { spans: candidates } = this.collectKnownSpans(text, false, false, '');
    if (candidates.length === 0) return text;
    const spans = resolveSpans(text, candidates, this.findFakeRanges(text));
    if (spans.length === 0) return text;

    let out = '';
    let at = 0;
    for (const span of spans) {
      out += text.slice(at, span.start);
      at = span.end;
      const value = text.slice(span.start, span.end);
      const entry = this.known.get(`${span.kind}\0${value}`);
      if (!entry) {
        out += value;
        continue;
      }
      this.touchEntry(entry);
      if (where && report)
        report.add({
          kind: entry.kind,
          rule: 'known',
          action: 'mask',
          where,
          token: entry.hash,
          preview: previewOf(value, entry.keep),
        });
      out += entry.stand;
    }
    return out + text.slice(at);
  }

  restore(text: string, report?: MaskReportBuilder): string {
    if (!text || !this.stands.size || isLargeBase64Payload(text)) return text;
    let out = text.replace(PLACEHOLDER_ANY, (m, k1, h1, k2, h2, k3, h3) => {
      const kind = (k1 ?? k2 ?? k3) as string;
      const hash = (h1 ?? h2 ?? h3) as string;
      const entry = this.stands.get(`{{${kind.toUpperCase()}_${hash.toLowerCase()}}}`);
      if (!entry) return m;
      this.touchEntry(entry);
      if (report) report.restored++;
      return entry.value;
    });
    const fake = this.fakePattern();
    if (fake)
      out = out.replace(fake, (m) => {
        const entry = this.stands.get(m);
        if (!entry) return m;
        this.touchEntry(entry);
        if (report) report.restored++;
        return entry.value;
      });
    return out;
  }

  /** 流式文本末尾需要扣留的字符数：疑似半个占位符、已知假 key 前缀或裸占位符尾 */
  holdLength(text: string): number {
    if (!this.stands.size || !text) return 0;
    let hold = 0;
    const tail = text.slice(-48);
    let brace = tail.lastIndexOf('{');
    if (brace > 0 && tail[brace - 1] === '{') brace--;
    if (brace >= 0 && PARTIAL_PLACEHOLDER.test(tail.slice(brace))) hold = tail.length - brace;

    const fakes = this.getFakeStands();
    if (fakes.length > 0) {
      const maxLen = fakes[0].length;
      const minStart = Math.max(0, text.length - maxLen);
      for (let start = text.length - 1; start >= minStart; start--) {
        const c = text.charCodeAt(start);
        if (!isFakeWordCode(c) && c !== 46) break;
        if (start > 0 && isFakeWordCode(text.charCodeAt(start - 1))) continue;
        const candidate = text.slice(start);
        for (const stand of fakes) {
          if (stand.length >= candidate.length && stand.startsWith(candidate)) {
            hold = Math.max(hold, candidate.length);
            break;
          }
        }
      }
    }

    const bareRun = BARE_PLACEHOLDER_RUN.exec(tail)?.[0];
    if (bareRun?.includes('_')) {
      const lower = bareRun.toLowerCase();
      for (const stand of this.stands.keys()) {
        if (!stand.startsWith('{{')) continue;
        const body = stand.slice(2, -2);
        if (body.length >= bareRun.length && body.toLowerCase().startsWith(lower)) {
          hold = Math.max(hold, bareRun.length);
          break;
        }
      }
    }

    return hold;
  }

  private hashOf(kind: string, value: string): string {
    return base32(this.digest(`${kind}\0${value}`), 8);
  }

  private touchEntry(entry: Entry): void {
    const id = `${entry.kind}\0${entry.value}`;
    if (this.entries.delete(id)) this.entries.set(id, entry);
  }

  private remember(span: MaskSpan, value: string): Entry {
    const id = `${span.kind}\0${value}`;
    let entry = this.entries.get(id);
    if (entry) {
      this.entries.delete(id);
      this.entries.set(id, entry);
    } else {
      const hash = this.hashOf(span.kind, value);
      const fake =
        this.shape && span.category === 'secret' ? this.fakeOf(span.kind, value, span.keep) : '';
      entry = {
        kind: span.kind,
        value,
        stand: fake || `{{${span.kind}_${hash}}}`,
        hash,
        rule: span.rule,
        keep: span.keep,
      };
      this.entries.set(id, entry);
      this.stands.set(entry.stand, entry);
      if (fake) {
        this.fakeRe = undefined;
        this.fakeStands = undefined;
      }
      this.evict();
    }
    if (
      this.entries.has(id) &&
      !this.known.has(id) &&
      isEligibleKnown(value, span.rule, span.category)
    ) {
      this.known.set(id, entry);
      this.knownRe = undefined;
      this.onKnown?.({ kind: span.kind, value, rule: span.rule, keep: span.keep });
    }
    return entry;
  }

  /** 收下别的 vault 学到的已知密钥值（同一 digest 下占位符一致，回包可还原） */
  adoptKnown(known: KnownValue): void {
    if (!this.compiled.active || !isEligibleKnown(known.value, known.rule, 'secret')) return;
    this.remember(
      {
        start: 0,
        end: known.value.length,
        kind: known.kind,
        rule: known.rule,
        action: 'mask',
        category: 'secret',
        keep: known.keep,
      },
      known.value
    );
  }

  private fakeOf(kind: string, value: string, keep: number): string {
    if (value.length < MIN_SHAPE || !SHAPEABLE.test(value)) return '';
    const tail = value.slice(keep);
    if ((tail.match(/[A-Za-z0-9]/g)?.length ?? 0) < MIN_RANDOM) return '';
    for (let counter = 0; counter < 8; counter++) {
      let bytes: number[] = [];
      for (let block = 0; bytes.length < tail.length; block++)
        bytes = bytes.concat([...this.digest(`shape\0${kind}\0${value}\0${counter}\0${block}`)]);
      let fake = value.slice(0, keep);
      for (let i = 0; i < tail.length; i++) {
        const c = tail[i];
        const b = bytes[i];
        fake += /[A-Z]/.test(c)
          ? String.fromCharCode(65 + (b % 26))
          : /[a-z]/.test(c)
            ? String.fromCharCode(97 + (b % 26))
            : /\d/.test(c)
              ? String(b % 10)
              : c;
      }
      const clash = this.stands.get(fake);
      if (fake !== value && !clash && ![...this.entries.values()].some((e) => e.value === fake))
        return fake;
    }
    return '';
  }

  private evict(): void {
    while (this.entries.size > this.maxValues) {
      const first = this.entries.entries().next().value as [string, Entry] | undefined;
      if (!first) break;
      const [id, entry] = first;
      this.entries.delete(id);
      this.stands.delete(entry.stand);
      this.known.delete(id);
      this.blocked.delete(id);
      this.knownRe = undefined;
      if (!entry.stand.startsWith('{{')) {
        this.fakeRe = undefined;
        this.fakeStands = undefined;
      }
    }
  }

  private collectKnownSpans(
    text: string,
    freezeHistory: boolean,
    recordSent: boolean,
    scope: string
  ): { spans: MaskSpan[]; recordKey: string } {
    if (!text || text.length < MIN_KNOWN) return { spans: [], recordKey: '' };
    const key = freezeHistory || recordSent ? sentKeyOf(text, scope) : '';

    if (freezeHistory && key) {
      const frozen = this.sentKnown.get(key);
      if (frozen !== undefined) {
        this.sentKnown.delete(key);
        this.sentKnown.set(key, frozen);
        const replayed: MaskSpan[] = [];
        for (const f of frozen) {
          const entry = this.known.get(f.id);
          if (!entry) continue;
          if (f.end > text.length || text.slice(f.start, f.end) !== entry.value) continue;
          if (this.compiled.allow.has(entry.value.toLowerCase())) continue;
          replayed.push({
            start: f.start,
            end: f.end,
            kind: entry.kind,
            rule: 'known',
            action: 'mask',
            category: 'secret',
            keep: entry.keep,
            source: 'known',
          });
        }
        return { spans: replayed, recordKey: '' };
      }
    }

    const spans: MaskSpan[] = [];
    if (this.known.size > 0) {
      const re = this.knownPattern();
      if (re) {
        const base64Ranges = findBase64SkipRanges(text);
        const scanText = base64Ranges.length > 0 ? blankRangesForScan(text, base64Ranges) : text;
        re.lastIndex = 0;
        for (let m = re.exec(scanText); m; m = re.exec(scanText)) {
          if (m[0].length === 0) {
            re.lastIndex++;
            continue;
          }
          const value = m[0];
          const found = this.knownByValue.get(value);
          if (!found) continue;
          const start = m.index;
          const end = start + value.length;
          if (this.compiled.allow.has(value.toLowerCase())) continue;
          if (!isStandaloneKnown(scanText, start, end, found.entry.kind)) continue;
          spans.push({
            start,
            end,
            kind: found.entry.kind,
            rule: 'known',
            action: 'mask',
            category: 'secret',
            keep: found.entry.keep,
            source: 'known',
          });
        }
      }
    }

    return { spans, recordKey: recordSent ? key : '' };
  }

  private recordSentKnown(key: string, spans: FrozenKnownSpan[], isFresh: boolean): void {
    const existing = this.stagedSentKnown?.get(key) ?? this.sentKnown.get(key);
    const isFirstRecord = existing === undefined;
    const upgradesFreshMask = isFresh && spans.length > 0;
    if (isFirstRecord || upgradesFreshMask) {
      if (this.stagedSentKnown) {
        this.stagedSentKnown.set(key, spans);
      } else {
        this.rememberSentKnown(key, spans);
      }
    }
  }

  private rememberSentKnown(key: string, spans: FrozenKnownSpan[]): void {
    this.sentKnown.delete(key);
    this.sentKnown.set(key, spans);
    while (this.sentKnown.size > MAX_SENT_KNOWN) {
      const oldest = this.sentKnown.keys().next().value;
      if (oldest === undefined) break;
      this.sentKnown.delete(oldest);
    }
  }

  private knownPattern(): RegExp | null {
    if (this.knownRe === undefined) {
      this.knownByValue = new Map();
      for (const [id, entry] of this.known.entries()) {
        if (!this.knownByValue.has(entry.value)) {
          this.knownByValue.set(entry.value, { id, entry });
        }
      }
      const values = [...this.knownByValue.keys()].sort((a, b) => b.length - a.length);
      this.knownRe = values.length ? new RegExp(values.map(escapeRegExp).join('|'), 'g') : null;
    }
    return this.knownRe;
  }

  private getFakeStands(): string[] {
    if (this.fakeStands === undefined) {
      this.fakeStands = [...this.stands.keys()]
        .filter((s) => !s.startsWith('{{'))
        .sort((a, b) => b.length - a.length);
    }
    return this.fakeStands;
  }

  private fakePattern(): RegExp | null {
    if (this.fakeRe === undefined) {
      const fakes = this.getFakeStands();
      this.fakeRe = fakes.length
        ? new RegExp(
            `(?<![A-Za-z0-9_-])(?:${fakes.map(escapeRegExp).join('|')})(?![A-Za-z0-9_-])`,
            'g'
          )
        : null;
    }
    return this.fakeRe;
  }

  private findFakeRanges(text: string): Array<[number, number]> {
    const re = this.fakePattern();
    if (!re) return [];
    re.lastIndex = 0;
    const ranges: Array<[number, number]> = [];
    for (let m = re.exec(text); m; m = re.exec(text)) {
      if (m[0].length === 0) {
        re.lastIndex++;
        continue;
      }
      ranges.push([m.index, m.index + m[0].length]);
    }
    return ranges;
  }
}
