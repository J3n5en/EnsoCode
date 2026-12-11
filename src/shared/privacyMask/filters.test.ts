import { describe, expect, it } from 'vitest';
import {
  isEligibleKnown,
  isNotCodeValue,
  isNotSlug,
  isRealUrlPassword,
  isSecretValue,
  isStandaloneKnown,
  isValidKvMatch,
  type MatchContext,
} from './fieldValue';
import {
  type FilterSpan,
  filterIds,
  filterNumbers,
  idAround,
  isCredentialField,
  isIdShaped,
} from './ids';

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

function rawNumericSpans(text: string): FilterSpan[] {
  const spans: FilterSpan[] = [];
  const cardRe = /\d(?:[ -]?\d){14,18}/g;
  for (const m of text.matchAll(cardRe)) {
    const digits = m[0].replace(/[ -]/g, '');
    if (!/^(\d)\1+$/.test(digits) && luhn(digits)) {
      spans.push({
        start: m.index,
        end: m.index + m[0].length,
        kind: 'BANK_CARD',
        rule: 'luhn',
        category: 'personal',
        source: 'rule',
      });
    }
  }
  const phoneRe = /(?:\+?86[- ]?)?1[3-9]\d{9}/g;
  for (const m of text.matchAll(phoneRe)) {
    spans.push({
      start: m.index,
      end: m.index + m[0].length,
      kind: 'PHONE',
      rule: 'cn-mobile',
      category: 'personal',
      source: 'rule',
    });
  }
  return spans;
}

function makeUuidGenerator(seed: number): () => string {
  let s = seed >>> 0;
  const next32 = () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return s >>> 0;
  };
  const hex = (n: number, width: number) => n.toString(16).padStart(width, '0');
  return () => {
    const a = next32();
    const b = next32();
    const c = next32();
    const d = next32();
    const p1 = hex(a, 8);
    const p2 = hex(b >>> 16, 4);
    const p3 = hex((b & 0x0fff) | 0x4000, 4);
    const p4 = hex(((c >>> 16) & 0x3fff) | 0x8000, 4);
    const p5 = hex(c & 0xffff, 4) + hex(d, 8);
    return `${p1}-${p2}-${p3}-${p4}-${p5}`;
  };
}

function ctxFor(
  text: string,
  value: string,
  extra: Partial<Omit<MatchContext, 'text' | 'start' | 'end'>> = {}
): MatchContext {
  const start = text.indexOf(value);
  if (start < 0) throw new Error(`value ${value} not found in ${text}`);
  return {
    text,
    start,
    end: start + value.length,
    ...extra,
  };
}

describe('ids.ts', () => {
  describe('isIdShaped', () => {
    it('recognizes UUIDs, >=32 hex hashes, and 16..31 single-case hex digests', () => {
      expect(isIdShaped('550e8400-e29b-41d4-a716-446655440000')).toBe(true);
      expect(isIdShaped('3F2B8C1E-9A4D-4E7B-B2C1-7D6E5F4A3B21')).toBe(true);
      expect(isIdShaped('3f2b8c1e9a4d4e7bb2c1a13800138000')).toBe(true);
      expect(isIdShaped('9f8e7d6cabcd4111111111111111900713800138000a')).toBe(true);
      expect(isIdShaped('5d41402abc4b2a76')).toBe(true);
      expect(isIdShaped('5D41402ABC4B2A76')).toBe(true);
      expect(isIdShaped('9f13800138000abc')).toBe(true);
    });

    it('rejects plain cards, phones, mixed-case short strings, and non-hex strings', () => {
      expect(isIdShaped('4111111111111111')).toBe(false);
      expect(isIdShaped('4111-1111-1111-1111')).toBe(false);
      expect(isIdShaped('13812345678')).toBe(false);
      expect(isIdShaped('11010519491231002X')).toBe(false);
      expect(isIdShaped('5d41402ABC4b2a76')).toBe(false);
      expect(isIdShaped('ab12345678901234')).toBe(false);
      expect(isIdShaped('abcdefabcdefab12')).toBe(false);
      expect(isIdShaped('5d41402abc4b2a7')).toBe(false);
      expect(isIdShaped('zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz')).toBe(false);
    });
  });

  describe('idAround', () => {
    it('expands across surrounding hex and hyphens to the full ID span', () => {
      const text = 'order abcd4111-1111-1111-9007-abcdef123456 done';
      const subStart = text.indexOf('4111-1111-1111-9007');
      const subEnd = subStart + '4111-1111-1111-9007'.length;
      expect(idAround(text, subStart, subEnd)).toEqual([6, 42]);
    });

    it('enforces word boundaries for short 16..31 char digests', () => {
      const standalone = 'hash: 5d41402abc4b2a76.';
      const start = standalone.indexOf('5d41402abc4b2a76');
      expect(idAround(standalone, start, start + 16)).toEqual([start, start + 16]);

      const insideKey = 'sk_5d41402abc4b2a76';
      expect(idAround(insideKey, 3, 19)).toBeUndefined();

      const trailingWord = '5d41402abc4b2a76z';
      expect(idAround(trailingWord, 0, 16)).toBeUndefined();
    });

    it('returns undefined when span is not part of an ID', () => {
      const text = 'card 4111 1111 1111 1111';
      expect(idAround(text, 5, 24)).toBeUndefined();
    });
  });

  describe('isCredentialField', () => {
    it('accepts actual credential field names', () => {
      const cases = [
        'client_secret: VAL',
        'DB_PASSWORD="VAL"',
        'api_key=VAL',
        'X-Api-Key: VAL',
        'auth_token: VAL',
        'access_token=VAL',
        '"refresh_token": "VAL"',
        'session_token=VAL',
        'private_key: VAL',
        'token: VAL',
        'secret: VAL',
        'password=VAL',
        'passwd=VAL',
        'pwd: VAL',
        'api key: VAL',
        'Secret Key = VAL',
        'element_api_key: VAL',
        'elementSecret: VAL',
        '数据库密码：VAL',
        '密钥为VAL',
        '测试密钥为：VAL',
        '测试密钥是：VAL',
        '测试密钥为: VAL',
        '测试密钥为 = "VAL"',
        '测试密钥為：“VAL”',
      ];
      for (const s of cases) {
        expect(isCredentialField(s, s.indexOf('VAL')), s).toBe(true);
      }
    });

    it('rejects non-credential IDs, cursors, hashes, and plain keys', () => {
      const cases = [
        '{"id": "VAL"}',
        'session_id: VAL',
        'request_id: VAL',
        'secret_id: VAL',
        'token_id: VAL',
        'api_key_id: VAL',
        'user_uuid: VAL',
        'uuid: VAL',
        'guid: VAL',
        'trace_token=VAL',
        'csrf_token: VAL',
        'xsrf_token: VAL',
        'next_page_token: VAL',
        '"nextPageToken": "VAL"',
        'page_token: VAL',
        'cursor_token: VAL',
        'continuation_token: VAL',
        'element_token: VAL',
        'secret_hash: VAL',
        'token_hash: VAL',
        'cache_key: VAL',
        'sort_key: VAL',
        'public_key: VAL',
        '"key": "VAL"',
        'Idempotency-Key: VAL',
        'X-Request-Id: VAL',
        '{"user": "VAL"}',
        'sn: VAL',
        '测试ID为：VAL',
        '订单号是：VAL',
      ];
      for (const s of cases) {
        expect(isCredentialField(s, s.indexOf('VAL')), s).toBe(false);
      }
    });
  });

  describe('filterIds', () => {
    it('eliminates 100% of BANK_CARD and PHONE false positives across 20,000 random UUIDv4s and adversarial UUIDs', () => {
      const adversarial = [
        '41111111-1111-1111-aaaa-bbbbbbbbbbbb',
        'abcd4111-1111-1111-9007-abcdef123456',
        '550e8400-e29b-41d4-a716-446655440000',
        '3f2b8c1e-9a4d-4e7b-b2c1-a13800138000',
        '3f2b8c1e9a4d4e7bb2c1a13800138000',
        '9f8e7d6cabcd4111111111111111900713800138000a',
        '12345678-1234-1234-1234-123456789012',
      ];
      const adversarialRawCount = adversarial.reduce(
        (acc, u) => acc + rawNumericSpans(`id=${u}`).length,
        0
      );
      expect(adversarialRawCount).toBeGreaterThan(0);

      for (const u of adversarial) {
        const text = `id=${u}`;
        expect(filterIds(text, rawNumericSpans(text)), u).toEqual([]);
      }

      const nextUuid = makeUuidGenerator(0xdeadbeef);
      let surviving = 0;
      let rawHits = 0;
      for (let i = 0; i < 20_000; i++) {
        const uuid = nextUuid();
        const raw = rawNumericSpans(uuid);
        rawHits += raw.length;
        surviving += filterIds(uuid, raw).length;
      }
      expect(rawHits).toBeGreaterThan(0);
      expect(surviving).toBe(0);
    });

    it('always drops strict substrings even for custom/secret/known spans', () => {
      const text = '41111111-1111-1111-aaaa-bbbbbbbbbbbb';
      const spans: FilterSpan[] = [
        {
          start: 0,
          end: 18,
          kind: 'BANK_CARD',
          rule: 'luhn',
          category: 'personal',
          source: 'rule',
        },
        { start: 0, end: 18, kind: 'CUSTOM', rule: 'word', category: 'custom', source: 'custom' },
        { start: 0, end: 18, kind: 'SECRET', rule: 'known', category: 'secret', source: 'known' },
      ];
      expect(filterIds(text, spans)).toEqual([]);
    });

    it('keeps full IDs only for credential kv/cjk, dedicated secret rules, or custom rules', () => {
      const uuid = '550e8400-e29b-41d4-a716-446655440000';

      const credText = `client_secret: ${uuid}`;
      const credStart = credText.indexOf(uuid);
      const credSpan: FilterSpan = {
        start: credStart,
        end: credStart + uuid.length,
        kind: 'SECRET',
        rule: 'kv',
        category: 'secret',
        source: 'rule',
      };
      expect(filterIds(credText, [credSpan])).toEqual([credSpan]);

      for (const cjkText of [
        `测试密钥为：${uuid}`,
        `测试密钥是：${uuid}`,
        `测试密钥为: ${uuid}`,
        `测试密钥为 = "${uuid}"`,
      ]) {
        const pos = cjkText.indexOf(uuid);
        const span: FilterSpan = {
          start: pos,
          end: pos + uuid.length,
          kind: 'SECRET',
          rule: 'cjk',
          category: 'secret',
          source: 'rule',
        };
        expect(filterIds(cjkText, [span]), cjkText).toEqual([span]);
      }

      for (const field of ['session_id', 'trace_token', 'next_page_token', 'secret_hash']) {
        const nonCred = `${field}: ${uuid}`;
        const pos = nonCred.indexOf(uuid);
        const span: FilterSpan = {
          start: pos,
          end: pos + uuid.length,
          kind: 'TOKEN',
          rule: 'kv',
          category: 'secret',
          source: 'rule',
        };
        expect(filterIds(nonCred, [span]), field).toEqual([]);
      }

      const urlText = `postgres://app:${uuid}@db:5432/x`;
      const urlStart = urlText.indexOf(uuid);
      const urlSpan: FilterSpan = {
        start: urlStart,
        end: urlStart + uuid.length,
        kind: 'PASSWORD',
        rule: 'url',
        category: 'secret',
        source: 'rule',
      };
      expect(filterIds(urlText, [urlSpan])).toEqual([urlSpan]);

      const customSpan: FilterSpan = {
        start: 0,
        end: uuid.length,
        kind: 'CUSTOM',
        rule: 'word',
        category: 'custom',
        source: 'custom',
      };
      expect(filterIds(uuid, [customSpan])).toEqual([customSpan]);

      const knownSpan: FilterSpan = {
        start: 0,
        end: uuid.length,
        kind: 'SECRET',
        rule: 'known',
        category: 'secret',
        source: 'known',
      };
      expect(filterIds(uuid, [knownSpan])).toEqual([]);
    });
  });

  describe('filterNumbers', () => {
    it('drops decimal fractions, scientific notation, and bare JSON numbers', () => {
      const droppedCases: Array<[string, string, string]> = [
        ['{"ratio": 6.4111111111111111e-3}', '4111111111111111', 'BANK_CARD'],
        ['{"lat": 0.13800138000}', '13800138000', 'PHONE'],
        ['{"total": 13800138000.5}', '13800138000', 'PHONE'],
        ['{"exp": 4111111111111111e-3}', '4111111111111111', 'BANK_CARD'],
        ['{"timestamp": 17929036837}', '17929036837', 'PHONE'],
        ['{"id": 4111111111111111}', '4111111111111111', 'BANK_CARD'],
        ['{"ids": [13800138000, 13900139000]}', '13800138000', 'PHONE'],
        ['{"seq": 110105194912310038}', '110105194912310038', 'ID_CARD'],
      ];
      for (const [text, val, kind] of droppedCases) {
        const start = text.indexOf(val);
        const span: FilterSpan = {
          start,
          end: start + val.length,
          kind,
          rule: 'test',
          category: 'personal',
          source: 'rule',
        };
        expect(filterNumbers(text, [span]), text).toEqual([]);
      }
    });

    it('keeps quoted JSON card/phone strings and plain-text prompts', () => {
      const keptCases: Array<[string, string, string]> = [
        ['card: 4111 1111 1111 1111', '4111 1111 1111 1111', 'BANK_CARD'],
        ['phone: 13812345678', '13812345678', 'PHONE'],
        ['{"card": "4111111111111111"}', '4111111111111111', 'BANK_CARD'],
        ['{"phone": "13812345678"}', '13812345678', 'PHONE'],
        ['my number is 13812345678.', '13812345678', 'PHONE'],
        ['call 13812345678, thanks', '13812345678', 'PHONE'],
      ];
      for (const [text, val, kind] of keptCases) {
        const start = text.indexOf(val);
        const span: FilterSpan = {
          start,
          end: start + val.length,
          kind,
          rule: 'test',
          category: 'personal',
          source: 'rule',
        };
        expect(filterNumbers(text, [span]), text).toEqual([span]);
      }
    });

    it('drops known numeric values in decimals while preserving alphanumeric known secrets', () => {
      const decPhone = 'lat is 0.13800138000';
      const phoneSpan: FilterSpan = {
        start: 9,
        end: 20,
        kind: 'PHONE',
        rule: 'known',
        category: 'personal',
        source: 'known',
      };
      expect(filterNumbers(decPhone, [phoneSpan])).toEqual([]);

      const decSecret = 'ratio 0.4417hunter2Pass';
      const secretSpan: FilterSpan = {
        start: 8,
        end: decSecret.length,
        kind: 'PASSWORD',
        rule: 'known',
        category: 'secret',
        source: 'known',
      };
      expect(filterNumbers(decSecret, [secretSpan])).toEqual([secretSpan]);
    });
  });
});

describe('fieldValue.ts', () => {
  describe('isSecretValue', () => {
    it('accepts real mixed-class secrets', () => {
      expect(isSecretValue('hunter2hunter2')).toBe(true);
      expect(isSecretValue('s3cretPass')).toBe(true);
      expect(isSecretValue('Zx9!kq77')).toBe(true);
      expect(isSecretValue('Zx9kq77abc')).toBe(true);
      expect(isSecretValue('hunter2 hunter2')).toBe(true);
      expect(isSecretValue('abcdefghijklmnop1234')).toBe(true);
      expect(isSecretValue('Passw0rd123')).toBe(true);
      expect(isSecretValue('password123')).toBe(true);
    });

    it('rejects short strings, placeholders, variables, sentinels, and single-class words', () => {
      const rejected = [
        'a1b2c3d',
        '{{SECRET_abcdefgh}}',
        `\${OPENAI_KEY}`,
        '$API_KEY',
        '<your-token>',
        '%API_KEY%',
        'process.env.TOKEN_1',
        'os.environ.TOKEN_1',
        'import.meta.env.VITE_KEY1',
        'null',
        'undefined',
        'changeme',
        'password',
        'secret',
        'your_token_1234',
        'your-api-key-99',
        'xxxxxxxx',
        '********',
        '........',
        'aaaaaaaa',
        '12345678',
        'getToken',
        'string',
        '密码是用户的登录凭证',
        '密码是v2版本的凭证',
      ];
      for (const v of rejected) {
        expect(isSecretValue(v), v).toBe(false);
      }
    });
  });

  describe('isNotCodeValue', () => {
    it('rejects function calls, TS types, object literals, unary ops, and Go short decls', () => {
      const cases: Array<[string, string, Partial<MatchContext>]> = [
        ['token: xxx(...)', 'xxx(...)', { delimiter: ':', quoted: false }],
        ['token: fn2(a, b)', 'fn2', { delimiter: ':', quoted: false }],
        ['const password = sha256Hex (input)', 'sha256Hex', { delimiter: '=', quoted: false }],
        ['readonly secretKey: Uint8Array;', 'Uint8Array', { delimiter: ':', quoted: false }],
        [
          'type Keys = { apiKey: Base64Str | null }',
          'Base64Str',
          { delimiter: ':', quoted: false },
        ],
        ['f({ token: opts.token2 })', 'opts.token2', { delimiter: ':', quoted: false }],
        ['const ok = { token: !isToken2 }', '!isToken2', { delimiter: ':', quoted: false }],
        ['const ok = { token: !isToken2 }', 'isToken2', { delimiter: ':', quoted: false }],
        ['const ok = { token: ~mask1234 }', '~mask1234', { delimiter: ':', quoted: false }],
        ['const ok = { token: await fetch2 }', 'fetch2', { delimiter: ':', quoted: false }],
        ['const ok = { token: new Token2 }', 'Token2', { delimiter: ':', quoted: false }],
        ['secretKey:=base64Encode(raw)', '=base64Encode', { delimiter: ':', quoted: false }],
        ['secretKey:=base64Encode(raw)', 'base64Encode', { delimiter: '=', quoted: false }],
        ['token: arr2[0]', 'arr2', { delimiter: ':', quoted: false }],
        ['token: cfg2?.secret', 'cfg2', { delimiter: ':', quoted: false }],
        ['token: x2 => x2', 'x2', { delimiter: ':', quoted: false }],
      ];
      for (const [text, val, extra] of cases) {
        expect(isNotCodeValue(val, ctxFor(text, val, extra)), `${text} -> ${val}`).toBe(false);
      }
    });

    it('accepts quoted strings, env assignments, and plain YAML/log lines', () => {
      const cases: Array<[string, string, Partial<MatchContext>]> = [
        ['DB_PASSWORD="hunter2hunter2"', 'hunter2hunter2', { delimiter: '=', quoted: true }],
        ['secretKey: "Uint8Array9x",', 'Uint8Array9x', { delimiter: ':', quoted: true }],
        ['TOKEN=abc123def456', 'abc123def456', { delimiter: '=', quoted: false }],
        ['api_key=abc123def456, user=bob', 'abc123def456', { delimiter: '=', quoted: false }],
        ['password: Passw0rd123\nuser: bob', 'Passw0rd123', { delimiter: ':', quoted: false }],
        ['password: Passw0rd123', 'Passw0rd123', { delimiter: ':', quoted: false }],
      ];
      for (const [text, val, extra] of cases) {
        expect(isNotCodeValue(val, ctxFor(text, val, extra)), `${text} -> ${val}`).toBe(true);
      }
    });
  });

  describe('isValidKvMatch', () => {
    it('rejects code, secret-naming identifiers, paths, line refs, semver, timestamps, skills, spillover, and excluded keys', () => {
      const rejected: Array<[string, string, Partial<MatchContext>]> = [
        ['token: xxx(...)', 'xxx(...)', { key: 'token', delimiter: ':', quoted: false }],
        ['token: fn2(a, b)', 'fn2', { key: 'token', delimiter: ':', quoted: false }],
        [
          'secretKey: Uint8Array;',
          'Uint8Array',
          { key: 'secretKey', delimiter: ':', quoted: false },
        ],
        ['apiKey: Base64Str | null', 'Base64Str', { key: 'apiKey', delimiter: ':', quoted: false }],
        ['token: !isToken2', '!isToken2', { key: 'token', delimiter: ':', quoted: false }],
        [
          'secretKey:=base64Encode(raw)',
          '=base64Encode',
          { key: 'secretKey', delimiter: ':', quoted: false },
        ],
        [
          'const accessToken = refreshToken2',
          'refreshToken2',
          { key: 'accessToken', delimiter: '=', quoted: false },
        ],
        [
          'self.token = generate_token_v2',
          'generate_token_v2',
          { key: 'token', delimiter: '=', quoted: false },
        ],
        [
          'secret: env.SECRET_V2',
          'env.SECRET_V2',
          { key: 'secret', delimiter: ':', quoted: false },
        ],
        [
          'const TOKEN_KEY = "access_token_v2"',
          'access_token_v2',
          { key: 'TOKEN_KEY', delimiter: '=', quoted: true },
        ],
        ['token.go:L643-669', 'L643-669', { key: 'token', delimiter: ':', quoted: false }],
        ['auth.ts:128', '128', { key: 'auth', delimiter: ':', quoted: false }],
        [
          'token_dir=/Users/foo/token1234',
          '/Users/foo/token1234',
          { key: 'token_dir', delimiter: '=', quoted: false },
        ],
        [
          'PRIVATE_KEY_PATH=~/.ssh/id_ed25519',
          '~/.ssh/id_ed25519',
          { key: 'PRIVATE_KEY_PATH', delimiter: '=', quoted: false },
        ],
        [
          'key_file=C:\\Users\\foo\\token1234',
          'C:\\Users\\foo\\token1234',
          { key: 'key_file', delimiter: '=', quoted: false },
        ],
        [
          '"jsonwebtoken": "^9.2.0-beta.1"',
          '^9.2.0-beta.1',
          { key: 'jsonwebtoken', delimiter: ':', quoted: true },
        ],
        [
          '"token_pkg": "~2.0.0-alpha.1"',
          '~2.0.0-alpha.1',
          { key: 'token_pkg', delimiter: ':', quoted: true },
        ],
        [
          '"token_pkg": "v1.2.3-rc1"',
          'v1.2.3-rc1',
          { key: 'token_pkg', delimiter: ':', quoted: true },
        ],
        [
          '"access_token_expires_at": "2026-08-30T11:22:33Z"',
          '2026-08-30T11:22:33Z',
          { key: 'access_token', delimiter: ':', quoted: true },
        ],
        [
          '"token_expiry": "2026-08-30T11:22:33+08:00"',
          '2026-08-30T11:22:33+08:00',
          { key: 'token', delimiter: ':', quoted: true },
        ],
        [
          'UI_PASSWORD= UI_ADDR=127.0.0.1',
          'UI_ADDR=127.0.0.1',
          { key: 'UI_PASSWORD', delimiter: '=', quoted: false },
        ],
        [
          'UI_PASSWORD= DB2_PASSWORD="hunter2hunter2"',
          'DB2_PASSWORD=',
          { key: 'UI_PASSWORD', delimiter: '=', quoted: false },
        ],
        [
          'UI_PASSWORD= S3_SECRET="Ab3Cd4Ef5Gh6"',
          'S3_SECRET=',
          { key: 'UI_PASSWORD', delimiter: '=', quoted: false },
        ],
        [
          'UI_PASSWORD= --password2="hunter2hunter2"',
          '--password2=',
          { key: 'UI_PASSWORD', delimiter: '=', quoted: false },
        ],
        [
          "UI_PASSWORD= dbPassword2='hunter2hunter2'",
          'dbPassword2=',
          { key: 'UI_PASSWORD', delimiter: '=', quoted: false },
        ],
        [
          'UI_PASSWORD= API_KEY2= DB_PASSWORD=real123456',
          'API_KEY2=',
          { key: 'UI_PASSWORD', delimiter: '=', quoted: false },
        ],
        [
          'UI_PASSWORD= --flag2= DB_PASSWORD=real123456',
          '--flag2=',
          { key: 'UI_PASSWORD', delimiter: '=', quoted: false },
        ],
        [
          'design-tokens:generate-v2',
          'generate-v2',
          { key: 'tokens', delimiter: ':', quoted: false },
        ],
        [
          'secret-scan:audit-x7k2p9q1',
          'audit-x7k2p9q1',
          { key: 'secret', delimiter: ':', quoted: false },
        ],
        [
          'next_page_token: abc12345def',
          'abc12345def',
          { key: 'token', delimiter: ':', quoted: false },
        ],
        ['csrf_token: abc12345def', 'abc12345def', { key: 'token', delimiter: ':', quoted: false }],
        [
          'trace_token: abc12345def',
          'abc12345def',
          { key: 'token', delimiter: ':', quoted: false },
        ],
        ['cache_key: abc12345def', 'abc12345def', { key: 'key', delimiter: ':', quoted: false }],
        ['public_key: abc12345def', 'abc12345def', { key: 'key', delimiter: ':', quoted: false }],
        [
          'api_key_id: abc12345def',
          'abc12345def',
          { key: 'api_key', delimiter: ':', quoted: false },
        ],
        [
          'max_tokens: abc12345def',
          'abc12345def',
          { key: 'tokens', delimiter: ':', quoted: false },
        ],
        [
          'token_count: abc12345def',
          'abc12345def',
          { key: 'token', delimiter: ':', quoted: false },
        ],
        [
          'element_token: abc12345def',
          'abc12345def',
          { key: 'token', delimiter: ':', quoted: false },
        ],
      ];
      for (const [text, val, extra] of rejected) {
        expect(isValidKvMatch(val, ctxFor(text, val, extra)), `${text} -> ${val}`).toBe(false);
      }
    });

    it('accepts genuine secrets in kv and cjk contexts', () => {
      const accepted: Array<[string, string, Partial<MatchContext>]> = [
        [
          'DB_PASSWORD="hunter2hunter2"',
          'hunter2hunter2',
          { key: 'password', delimiter: '=', quoted: true },
        ],
        ['password="Zx9kq77abc"', 'Zx9kq77abc', { key: 'password', delimiter: '=', quoted: true }],
        [
          'password="hunter2 hunter2"',
          'hunter2 hunter2',
          { key: 'password', delimiter: '=', quoted: true },
        ],
        ['数据库密码：Zx9!kq77', 'Zx9!kq77', { key: '密码', delimiter: 'cjk', quoted: false }],
        [
          'PASSWORD=SuperSecret2024',
          'SuperSecret2024',
          { key: 'PASSWORD', delimiter: '=', quoted: false },
        ],
        [
          'password: Passw0rd123',
          'Passw0rd123',
          { key: 'password', delimiter: ':', quoted: false },
        ],
        ['token=t0k3nValue2', 't0k3nValue2', { key: 'token', delimiter: '=', quoted: false }],
        [
          'secret.txt:hunter2pass9',
          'hunter2pass9',
          { key: 'secret', delimiter: ':', quoted: false },
        ],
        ['token= abcdef12345=', 'abcdef12345=', { key: 'token', delimiter: '=', quoted: false }],
        ['token= AbCdEf12345=', 'AbCdEf12345=', { key: 'token', delimiter: '=', quoted: false }],
        ['token= c2VjcmV0MQ==', 'c2VjcmV0MQ==', { key: 'token', delimiter: '=', quoted: false }],
        [
          'cmd="token= abcdef12345="',
          'abcdef12345=',
          { key: 'token', delimiter: '=', quoted: false },
        ],
      ];
      for (const [text, val, extra] of accepted) {
        expect(isValidKvMatch(val, ctxFor(text, val, extra)), `${text} -> ${val}`).toBe(true);
      }
    });

    it('is linear-time on pathological version-like strings (ReDoS guard)', () => {
      const evil = `1.0${'1'.repeat(5000)}!`;
      const started = performance.now();
      expect(
        isValidKvMatch(evil, {
          text: `token=${evil}`,
          start: 6,
          end: 6 + evil.length,
          delimiter: '=',
          quoted: false,
        })
      ).toBe(false);
      expect(performance.now() - started).toBeLessThan(50);
    });
  });

  describe('isNotSlug', () => {
    it('rejects lowercase hyphenated article/CSS slugs', () => {
      expect(isNotSlug('sk-skeleton-loading-bar')).toBe(false);
      expect(isNotSlug('sk-hynix-third-quarter-profit')).toBe(false);
      expect(isNotSlug('sk-hynix-announces-3q26-financial-results')).toBe(false);
    });

    it('accepts real OpenAI/Anthropic/DeepSeek/UUID-shaped sk- keys', () => {
      expect(isNotSlug('sk-proj-AbCdEfGh1234567890IjKlMnOp')).toBe(true);
      expect(isNotSlug('sk-ant-api03-abcdefgh1234567890')).toBe(true);
      expect(isNotSlug('sk-0123456789abcdef0123456789abcdef')).toBe(true);
      expect(isNotSlug('sk-1f0e3dad-9990-4b5c-8a1b-2c3d4e5f6a7b')).toBe(true);
    });
  });

  describe('isRealUrlPassword', () => {
    it('rejects passwords duplicated in URL username, host, or path and rejects placeholders', () => {
      expect(
        isRealUrlPassword('myproject', 'postgres://myproject:myproject@localhost/myproject')
      ).toBe(false);
      expect(isRealUrlPassword('postgres', 'postgres://postgres:postgres@localhost:5432/app')).toBe(
        false
      );
      expect(isRealUrlPassword('shopdb', 'mysql://app:shopdb@db.internal/shopdb?ssl=true')).toBe(
        false
      );
      expect(isRealUrlPassword('cachebox', 'redis://:cachebox@cachebox:6379/0')).toBe(false);
      expect(isRealUrlPassword(`\${DB_PASS}`, `postgres://admin:\${DB_PASS}@db:5432/x`)).toBe(
        false
      );
      expect(
        isRealUrlPassword(
          '{{PASSWORD_abcdefgh}}',
          'postgres://admin:{{PASSWORD_abcdefgh}}@db:5432/x'
        )
      ).toBe(false);
    });

    it('accepts distinct real URL passwords', () => {
      expect(isRealUrlPassword('s3cretPass', 'postgres://admin:s3cretPass@db:5432/x')).toBe(true);
      expect(
        isRealUrlPassword('opensesame', 'postgresql://geo:opensesame@127.0.0.1:55432/geodata')
      ).toBe(true);
      expect(isRealUrlPassword('geod', 'postgresql://geo:geod@127.0.0.1/geodb')).toBe(true);
    });
  });

  describe('isStandaloneKnown', () => {
    it('accepts standalone occurrences in prose, quotes, and values', () => {
      const val = 'Zx9kq77abc';
      const accepted = [
        `thinking about ${val}`,
        `it was ${val}.`,
        `(see ${val})`,
        `{"token": "${val}"}`,
        `password = ${val}`,
        `keys: foo, ${val}, bar`,
      ];
      for (const text of accepted) {
        const start = text.indexOf(val);
        expect(isStandaloneKnown(text, start, start + val.length, 'PASSWORD'), text).toBe(true);
      }

      const apiKey = 'sk-proj-AbCdEfGh1234567890IjKlMnOp';
      const kText = `saw ${apiKey} and joe@corp.io`;
      const kStart = kText.indexOf(apiKey);
      expect(isStandaloneKnown(kText, kStart, kStart + apiKey.length, 'API_KEY')).toBe(true);
    });

    it('rejects substrings, function calls, property accesses, object keys, call args, and declarations', () => {
      const val = 'Zx9kq77abc';
      const rejected = [
        `my_${val}_var`,
        `x${val}`,
        `${val}9`,
        `${val}()`,
        `${val} (x)`,
        `cfg.${val}`,
        `cfg?.${val}`,
        `${val}.prop`,
        `${val}?.prop`,
        `{ ${val}: 1 }`,
        `{"${val}": 1}`,
        `const ${val} = 1`,
        `let ${val} = 1`,
        `var ${val} = 1`,
        `function ${val}() {}`,
        `class ${val} {}`,
        `type ${val} = string`,
        `interface ${val} {}`,
        `def ${val}():`,
        `func ${val}()`,
        `import ${val}`,
        `from ${val} import x`,
        `fn(${val})`,
        `fn(${val}, y)`,
        `fn(x, ${val})`,
      ];
      for (const text of rejected) {
        const start = text.indexOf(val);
        expect(isStandaloneKnown(text, start, start + val.length, 'PASSWORD'), text).toBe(false);
      }

      const numText = '123-4111111111111111-456';
      expect(isStandaloneKnown(numText, 4, 20, 'BANK_CARD')).toBe(false);
    });
  });

  describe('isEligibleKnown', () => {
    it('allows dedicated vendor/JWT/PEM secret rules >= 8 chars', () => {
      expect(isEligibleKnown('sk-proj-AbCdEfGh1234567890IjKlMnOp', 'openai', 'secret')).toBe(true);
      expect(isEligibleKnown('AKIAABCDEFGHIJKLMNOP', 'aws', 'secret')).toBe(true);
      expect(isEligibleKnown('ghp_abcdefghijklmnopqrstuvwxyz0123456789', 'github', 'secret')).toBe(
        true
      );
      expect(isEligibleKnown('eyJhbGciOi.eyJzdWIiOi.SflKxwRJSM', 'jwt', 'secret')).toBe(true);
      expect(
        isEligibleKnown(
          '-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----',
          'pem',
          'secret'
        )
      ).toBe(true);
    });

    it('allows valid high-confidence context secrets and rejects non-secrets or short values', () => {
      expect(isEligibleKnown('Zx9kq77abc', 'kv', 'secret')).toBe(true);
      expect(isEligibleKnown('hunter2hunter2', 'kv', 'secret')).toBe(true);
      expect(isEligibleKnown('s3cretPass', 'url', 'secret')).toBe(true);
      expect(isEligibleKnown('abcdefghijklmnop1234', 'bearer', 'secret')).toBe(true);
      expect(isEligibleKnown('Zx9!kq77', 'cjk', 'secret')).toBe(true);

      expect(isEligibleKnown('4111 1111 1111 1111', 'luhn', 'personal')).toBe(false);
      expect(isEligibleKnown('13812345678', 'cn-mobile', 'personal')).toBe(false);
      expect(isEligibleKnown('bob@corp.io', 'email', 'personal')).toBe(false);
      expect(isEligibleKnown('Project Falcon', 'word', 'custom')).toBe(false);

      expect(isEligibleKnown('a1b2c3d', 'kv', 'secret')).toBe(false);
      expect(isEligibleKnown('{{SECRET_abcdefgh}}', 'kv', 'secret')).toBe(false);
      expect(isEligibleKnown('opensesame', 'url', 'secret')).toBe(false);
      expect(isEligibleKnown('refreshToken2', 'kv', 'secret')).toBe(false);
      expect(isEligibleKnown('/Users/foo/token1234', 'kv', 'secret')).toBe(false);
      expect(isEligibleKnown('2026-08-30T11:22:33Z', 'kv', 'secret')).toBe(false);
      expect(isEligibleKnown('Zx9kq77abc', 'known', 'secret')).toBe(false);
    });
  });
});
