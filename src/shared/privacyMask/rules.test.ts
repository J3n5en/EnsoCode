import { describe, expect, it } from 'vitest';
import {
  collectRuleSpans,
  compileRules,
  findPlaceholderRanges,
  findSpans,
  type MaskSpan,
  resolveSpans,
} from './rules';
import { DEFAULT_PRIVACY_MASK_SETTINGS, type PrivacyMaskSettings } from './settings';

const on = (patch: Partial<PrivacyMaskSettings> = {}): PrivacyMaskSettings => ({
  ...DEFAULT_PRIVACY_MASK_SETTINGS,
  enabled: true,
  secrets: { enabled: true, action: 'mask', shape: false },
  personal: { enabled: true, action: 'mask', kinds: ['email', 'phone', 'idCard', 'bankCard'] },
  ...patch,
});
const allPersonal = (patch: Partial<PrivacyMaskSettings> = {}): PrivacyMaskSettings =>
  on({
    personal: {
      enabled: true,
      action: 'mask',
      kinds: ['email', 'phone', 'idCard', 'bankCard', 'ip'],
    },
    ...patch,
  });
const values = (text: string, settings = on()) =>
  findSpans(text, compileRules(settings)).map((s) => [s.kind, text.slice(s.start, s.end)]);

const OPENAI = 'sk-proj-AbCdEfGh1234567890IjKlMnOp';

function makeUuidGenerator(seed = 0x12345678) {
  let state = seed >>> 0;
  const nextByte = () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) & 0xff;
  };
  const hex = (b: number) => b.toString(16).padStart(2, '0');
  return () => {
    const b = Array.from({ length: 16 }, nextByte);
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    return [
      b.slice(0, 4).map(hex).join(''),
      b.slice(4, 6).map(hex).join(''),
      b.slice(6, 8).map(hex).join(''),
      b.slice(8, 10).map(hex).join(''),
      b.slice(10, 16).map(hex).join(''),
    ].join('-');
  };
}

describe('privacy mask rules', () => {
  it('finds vendor keys without eating neighbours', () => {
    expect(values(`key=${OPENAI}.`)).toEqual([['API_KEY', OPENAI]]);
    expect(values('ghp_abcdefghijklmnopqrstuvwxyz0123456789 and AKIAABCDEFGHIJKLMNOP')).toEqual([
      ['API_KEY', 'ghp_abcdefghijklmnopqrstuvwxyz0123456789'],
      ['API_KEY', 'AKIAABCDEFGHIJKLMNOP'],
    ]);
  });

  it('does not match ordinary words or hyphenated slugs with key-like prefixes', () => {
    expect(
      values(
        'task-runner sk-short desk-lamp AKIA sk-skeleton-loading-bar sk-hynix-third-quarter-profit'
      )
    ).toEqual([]);
    expect(values('sk-ant-api03-abcdefgh1234567890 and sk-1234567890abcdef1234')).toEqual([
      ['API_KEY', 'sk-ant-api03-abcdefgh1234567890'],
      ['API_KEY', 'sk-1234567890abcdef1234'],
    ]);
  });

  it('masks only the value of key/value pairs, url passwords and bearer tokens', () => {
    expect(values('DB_PASSWORD="hunter2hunter2"')).toEqual([['PASSWORD', 'hunter2hunter2']]);
    expect(values('postgres://admin:s3cretPass@db:5432/x')).toEqual([['PASSWORD', 's3cretPass']]);
    expect(values('Authorization: Bearer abcdefghijklmnop1234')).toEqual([
      ['TOKEN', 'abcdefghijklmnop1234'],
    ]);
    expect(values('数据库密码：Zx9!kq77')).toEqual([['PASSWORD', 'Zx9!kq77']]);
    expect(values('密码是 Xy7!kq92zz')).toEqual([['PASSWORD', 'Xy7!kq92zz']]);
    expect(values('数据库密码："Zx9!kq77" 和 密码为：Qw8!zLp3mN')).toEqual([
      ['PASSWORD', 'Zx9!kq77'],
      ['PASSWORD', 'Qw8!zLp3mN'],
    ]);
  });

  it('ignores env references, placeholders, bearer placeholders, and duplicate url passwords', () => {
    expect(values(`api_key: \${OPENAI_KEY}\npassword = null\ntoken: <your-token>`)).toEqual([]);
    expect(values(`Bearer your_access_token_here and Bearer \${TOKEN_VALUE}`)).toEqual([]);
    expect(
      values(
        'postgres://proj:proj@host/proj and postgres://admin:myproject@localhost/myproject and postgres://admin:dbhost@dbhost:5432/app'
      )
    ).toEqual([]);
  });

  it('rejects Chinese prose after CJK credential words', () => {
    expect(
      values('密码是用户的登录凭证，密钥为环境变量的值，令牌：fn2a3b4c5(x)，口令是进入系统的凭证')
    ).toEqual([]);
  });

  it('catches PEM private keys as a whole block', () => {
    const pem = '-----BEGIN RSA PRIVATE KEY-----\nMIIabc\n-----END RSA PRIVATE KEY-----';
    expect(values(`x ${pem} y`)).toEqual([['PRIVATE_KEY', pem]]);
  });

  it('validates personal data', () => {
    expect(values('mail bob@corp.io or noreply@corp.io or a@example.com')).toEqual([
      ['EMAIL', 'bob@corp.io'],
    ]);
    expect(values('call 13812345678 not 12812345678 or 138123456789')).toEqual([
      ['PHONE', '13812345678'],
    ]);
    expect(values('id 11010519491231002X bad 110105194912310021')).toEqual([
      ['ID_CARD', '11010519491231002X'],
    ]);
    expect(values('card 4111 1111 1111 1111 vs 4111111111111112')).toEqual([
      ['BANK_CARD', '4111 1111 1111 1111'],
    ]);
  });

  it('Issue 1: never misclassifies 20,000 random UUIDv4s or adversarial UUIDs as BANK_CARD/PHONE', () => {
    const compiled = compileRules(allPersonal());
    const nextUuid = makeUuidGenerator(0xcafebabe);
    const adversarial = [
      '41111111-1111-1111-aaaa-bbbbbbbbbbbb',
      'abcd4111-1111-1111-9007-abcdef123456',
      '550e8400-e29b-41d4-a716-446655440000',
      '41111111-1111-1111-1111-111111111111',
      '00000000-0000-4000-8000-013812345678',
      '3f2a9c1e-7b78-4ca3-bb65-f13812345678',
      '9cfd3bc6554111111111111116f71d9a',
      'session_id: "019a2b3c-4d5e-7f60-8a9b-0c1d2e3f4a5b"',
    ];
    for (const sample of adversarial) {
      expect(findSpans(sample, compiled)).toEqual([]);
    }

    const batchSize = 500;
    let totalSpans = 0;
    for (let i = 0; i < 20_000; i += batchSize) {
      const chunk = Array.from({ length: batchSize }, nextUuid).join('\n');
      totalSpans += findSpans(chunk, compiled).length;
    }
    expect(totalSpans).toBe(0);
  });

  it('validates bank card IIN, separator consistency, grouping, and boundaries', () => {
    const validCards = [
      '4111 1111 1111 1111',
      '4111-1111-1111-1111',
      '4111111111111111',
      '4111 1111 1111 1111 110',
      '5500 0000 0000 0004',
      '2221 0000 0000 0009',
      '3782 822463 10005',
      '378282246310005',
      '6200 0000 0000 0005',
      '6222 0202 0001 2345 670',
      '622202 0200 0123 45670',
      '6011 1111 1111 1117',
      '3528 0000 0000 0007',
      '3600 000000 0008',
    ];
    for (const card of validCards) {
      expect(values(`card: ${card}`)).toEqual([['BANK_CARD', card]]);
    }

    const rejected = [
      '4111-1111 1111-1111',
      '41111111-1111-1111',
      '716-446655440000',
      '9111 1111 1111 1111',
      '4444 4444 4444 4444',
      'a4111111111111111',
      '4111111111111111a',
      '4111111111111111-foo',
      'foo-4111111111111111',
      '6.4111111111111111e-3',
      '{"id": 4111111111111111}',
    ];
    for (const bad of rejected) {
      expect(values(bad)).toEqual([]);
    }
    expect(values('{"card": "4111111111111111"}')).toEqual([['BANK_CARD', '4111111111111111']]);
  });

  it('Issue 2: rejects code syntax, calls, types, expressions, paths, refs, and spillover in kv', () => {
    const codeSnippets = [
      'const obj = { token: xxx(a, b) };',
      'token: xxx(...)',
      'token: fn2(a, b)',
      'const password = sha256Hex2 (input);',
      'function auth(token: string, apiKey: Base64Str2) {}',
      'interface Config { secretKey: Uint8Array; apiKey: Base64Str2 | null; }',
      'const cfg = { token: opts.token2, password: !isPassword2, secret: ~mask1234 };',
      'const res = { token: await getToken2(), secret: new Secret2() };',
      'const item = { token: tokenList2[0], handler: handler2 => handler2.run() };',
      'secretKey:=base64Encode2(raw)',
      'secretKey := base64Encode2(raw)',
      'def verify(token: str = None):\n    password = hash_pwd2(raw)',
      'token = os.getenv("API_TOKEN")',
      'token.go:L643-669 and auth.ts:128',
      'token: /Users/dev/token1234 and password: ~/secrets/key2026',
      'token: v2.1.0-rc1 and password: ^1.2.3-beta.1',
      'token: "2026-08-30T11:22:33Z"',
      'next_page_token: "AbCdEf123456" csrf_token: "AbCdEf123456" trace_token: "AbCdEf123456"',
      'const TOKEN_KEY = "access_token_v2"; const t = { token: refreshToken2 };',
      'UI_PASSWORD= UI_ADDR=127.0.0.1',
    ];
    for (const snippet of codeSnippets) {
      expect(values(snippet, allPersonal())).toEqual([]);
    }

    expect(values('UI_PASSWORD= DB_PASSWORD=hunter2hunter2')).toEqual([
      ['PASSWORD', 'hunter2hunter2'],
    ]);
    expect(values('UI_PASSWORD=\nDB_PASSWORD=hunter2hunter2')).toEqual([
      ['PASSWORD', 'hunter2hunter2'],
    ]);
  });

  it('rejects git@ remotes, URL auth, and retina asset filenames in email; never shadows URL password', () => {
    expect(
      values(
        'git@github.com:org/repo.git https://git@gitlab.acme-corp.cn/team/repo.git https://deploy-bot@git.acme-corp.cn/team/app.git'
      )
    ).toEqual([]);
    expect(
      values(
        'icon@2x.png 261020_14-16-11@2x.jpg logo@3x.webp sprite@2x.svg favicon@2x.ico anim@2x.gif photo@2x.jpeg'
      )
    ).toEqual([]);

    const s = on({
      secrets: { enabled: true, action: 'block', shape: false },
      personal: { enabled: true, action: 'mask', kinds: ['email'] },
    });
    const spans = findSpans('https://alice:secret123@corp.io', compileRules(s));
    expect(spans).toHaveLength(1);
    expect(spans[0]).toMatchObject({ kind: 'PASSWORD', rule: 'url', action: 'block' });
    expect('https://alice:secret123@corp.io'.slice(spans[0].start, spans[0].end)).toBe('secret123');

    expect(values('mailto:bob@corp.io and https://foo.com?email=alice@corp.io')).toEqual([
      ['EMAIL', 'bob@corp.io'],
      ['EMAIL', 'alice@corp.io'],
    ]);
  });

  it('enforces bidirectional boundaries on phone and ipv4', () => {
    const s = allPersonal();
    expect(
      values(
        'a13812345678 13812345678a 13812345678-foo foo-13812345678 {"ts": 13812345678} v1.2.3.4 10.0.19041.1-rc1 1.2.3.4.5 127.0.0.1',
        s
      )
    ).toEqual([]);
    expect(
      values(
        'http://10.0.0.1:8080 "192.168.1.5" Server at 10.2.3.4. tel +86 13812345678 电话：13987654321。',
        s
      )
    ).toEqual([
      ['IP', '10.0.0.1'],
      ['IP', '192.168.1.5'],
      ['IP', '10.2.3.4'],
      ['PHONE', '+86 13812345678'],
      ['PHONE', '13987654321'],
    ]);
  });

  it('respects category switches and personal kinds', () => {
    const s = on({ personal: { enabled: true, action: 'mask', kinds: ['phone'] } });
    expect(values('bob@corp.io 13812345678', s)).toEqual([['PHONE', '13812345678']]);
    expect(
      values(OPENAI, on({ secrets: { enabled: false, action: 'mask', shape: false } }))
    ).toEqual([]);
  });

  it('supports custom words, prefixes (without trailing dot) and regex; invalid regex is ignored', () => {
    const s = on({
      custom: {
        words: ['Project Falcon', 'acme'],
        rules: ['corp_', '/INC-\\d{4}/', '/(/'],
        action: 'mask',
      },
    });
    expect(
      values('project falcon at Acme, acmeX, corp_9f8e7d. corp_v1.2.9f8e7d. INC-2024', s)
    ).toEqual([
      ['CUSTOM', 'project falcon'],
      ['CUSTOM', 'Acme'],
      ['CUSTOM', 'corp_9f8e7d'],
      ['CUSTOM', 'corp_v1.2.9f8e7d'],
      ['CUSTOM', 'INC-2024'],
    ]);
  });

  it('skips allowed values and existing placeholders', () => {
    const s = on({ allow: ['Bob@Corp.io'], custom: { words: ['API'], rules: [], action: 'mask' } });
    expect(values('bob@corp.io {{API_KEY_abcdefgh}}', s)).toEqual([]);
  });

  it('carries action per category', () => {
    const s = on({ personal: { enabled: true, action: 'warn', kinds: ['email'] } });
    const spans = findSpans(`bob@corp.io ${OPENAI}`, compileRules(s));
    expect(spans.map((x) => x.action)).toEqual(['warn', 'mask']);
  });

  it('resolveSpans: warn never shadows overlapping mask or block, and enforces source priority', () => {
    const text = `prefix ${OPENAI} suffix`;
    const keyStart = text.indexOf(OPENAI);
    const keyEnd = keyStart + OPENAI.length;

    const warnOuter: MaskSpan = {
      start: 0,
      end: text.length,
      kind: 'CUSTOM',
      rule: 'regex',
      action: 'warn',
      category: 'custom',
      keep: 0,
      source: 'custom',
    };
    const blockInner: MaskSpan = {
      start: keyStart,
      end: keyEnd,
      kind: 'API_KEY',
      rule: 'openai',
      action: 'block',
      category: 'secret',
      keep: 8,
      source: 'rule',
    };
    expect(resolveSpans(text, [warnOuter, blockInner])).toEqual([blockInner]);

    const warnSameStart: MaskSpan = { ...warnOuter, start: keyStart, end: text.length };
    expect(resolveSpans(text, [warnSameStart, blockInner])).toEqual([blockInner]);

    const knownSpan: MaskSpan = {
      start: keyStart,
      end: keyEnd,
      kind: 'API_KEY',
      rule: 'known',
      action: 'mask',
      category: 'secret',
      keep: 8,
      source: 'known',
    };
    const secretSpan: MaskSpan = {
      start: keyStart,
      end: keyEnd,
      kind: 'API_KEY',
      rule: 'openai',
      action: 'mask',
      category: 'secret',
      keep: 8,
      source: 'rule',
    };
    const customSpan: MaskSpan = {
      start: keyStart,
      end: keyEnd,
      kind: 'CUSTOM',
      rule: 'word',
      action: 'mask',
      category: 'custom',
      keep: 0,
      source: 'custom',
    };
    expect(resolveSpans(text, [knownSpan, secretSpan])).toEqual([secretSpan]);
    expect(resolveSpans(text, [knownSpan, secretSpan, customSpan])).toEqual([customSpan]);

    const withPlaceholder = `x {{API_KEY_abcdefgh}} ${OPENAI}`;
    expect(findPlaceholderRanges(withPlaceholder)).toEqual([[2, 22]]);
    const raw = collectRuleSpans(withPlaceholder, compileRules(on()));
    expect(raw).toHaveLength(1);
    expect(resolveSpans(withPlaceholder, raw, [[raw[0].start, raw[0].end]])).toEqual([]);
  });

  // 审计复现：开启脱敏后每次请求都对 tool_result 全量执行；url 规则的 scheme 从长串里每个词首起
  // 都要扫到串尾，二次复杂度，200KB 的 `a.a.…` 要 9.8 秒
  it('超长的点分串不会让脱敏卡住', () => {
    const text = 'a.'.repeat(40_000);
    const started = performance.now();
    expect(values(text)).toEqual([]);
    expect(performance.now() - started).toBeLessThan(200);
  });

  // 同上：kv 规则的 key 前缀 `(?:[A-Za-z0-9]+[_-])*` 也逐个词首重扫，200KB 的 `a-a-…` 要 34 秒
  it('超长的连字符串不会让脱敏卡住', () => {
    const text = 'a-'.repeat(20_000);
    const started = performance.now();
    expect(values(text)).toEqual([]);
    expect(performance.now() - started).toBeLessThan(200);
  });

  it('重复空赋值串与无空白拼接串不会让 kv/cjk 回退变成二次复杂度', () => {
    for (const text of [
      'token= '.repeat(10_000),
      'token='.repeat(4_000),
      '密码：'.repeat(4_000),
      '密码： '.repeat(4_000),
    ]) {
      const started = performance.now();
      expect(values(text)).toEqual([]);
      expect(performance.now() - started).toBeLessThan(200);
    }
  });

  it('限制匹配起点后，原本能遮的 key 前缀与 scheme 写法一个不漏', () => {
    expect(values('--password=hunter2hunter2')).toEqual([['PASSWORD', 'hunter2hunter2']]);
    expect(values('__db-password=hunter2hunter2')).toEqual([['PASSWORD', 'hunter2hunter2']]);
    expect(values('-postgres://admin:s3cretPass@db')).toEqual([['PASSWORD', 's3cretPass']]);
    expect(values('x_y.postgres://admin:s3cretPass@db')).toEqual([['PASSWORD', 's3cretPass']]);
  });

  describe('收紧规则后不比旧版少遮（隐私优先）', () => {
    const masked = (text: string) => values(text, allPersonal());

    it('字段名已表明是凭据时，纯字母、纯数字、6~7 位口令照样遮', () => {
      const cases: Array<[string, string, string]> = [
        ['password=correcthorsebatterystaple', 'PASSWORD', 'correcthorsebatterystaple'],
        ["password='correcthorsebatterystaple'", 'PASSWORD', 'correcthorsebatterystaple'],
        ['password=abc123', 'PASSWORD', 'abc123'],
        ['password=20240101', 'PASSWORD', '20240101'],
        ['pwd=87654321', 'PASSWORD', '87654321'],
        ['auth_token: "mysupersecrettokenvalue"', 'TOKEN', 'mysupersecrettokenvalue'],
        ['{"password": "correcthorsebattery"}', 'PASSWORD', 'correcthorsebattery'],
        ['{"db": {"password": "12345678"}}', 'PASSWORD', '12345678'],
        ['database:\n  password: letmeinplease\n', 'PASSWORD', 'letmeinplease'],
        ['  password: 123456789', 'PASSWORD', '123456789'],
        ['JWT_SECRET=mysupersecretjwtsigningkey', 'SECRET', 'mysupersecretjwtsigningkey'],
        ['MYSQL_ROOT_PASSWORD=12345678', 'PASSWORD', '12345678'],
        ['口令：zhimakaimen', 'PASSWORD', 'zhimakaimen'],
        ['密码：123456', 'PASSWORD', '123456'],
        ['密码：20240101', 'PASSWORD', '20240101'],
      ];
      for (const [text, kind, value] of cases) {
        expect(masked(text), text).toContainEqual([kind, value]);
      }
    });

    it('不含数字的 Bearer token 照样遮', () => {
      const text = 'headers = {"Authorization": "Bearer AbC.dEf-GhI_jKl~MnO+PqR/StU="}';
      expect(masked(text)).toContainEqual(['TOKEN', 'AbC.dEf-GhI_jKl~MnO+PqR/StU=']);
    });

    it('文件名里下划线相邻的手机号、身份证、卡号照样遮', () => {
      expect(masked('附件 张三_13812345678.pdf')).toContainEqual(['PHONE', '13812345678']);
      expect(masked('user_13812345678')).toContainEqual(['PHONE', '13812345678']);
      expect(masked('扫描件 440306198512310022_front.jpg')).toContainEqual([
        'ID_CARD',
        '440306198512310022',
      ]);
      expect(masked('回单 card_4111111111111111.png')).toContainEqual([
        'BANK_CARD',
        '4111111111111111',
      ]);
    });

    it('工行 9558 开头的 19 位借记卡照样遮', () => {
      expect(masked('工行 9558801234567890128')).toContainEqual([
        'BANK_CARD',
        '9558801234567890128',
      ]);
    });

    it('JSON 里不带引号的手机号、卡号，只要字段不是 id/时间戳类就照样遮', () => {
      expect(masked('{"mobile": 18612345678}')).toContainEqual(['PHONE', '18612345678']);
      expect(masked('{"phone_num":13812345678}')).toContainEqual(['PHONE', '13812345678']);
      expect(masked('{"card": 4111111111111111}')).toContainEqual([
        'BANK_CARD',
        '4111111111111111',
      ]);
      expect(masked('[13812345678, 13912345678]')).toEqual([
        ['PHONE', '13812345678'],
        ['PHONE', '13912345678'],
      ]);
    });

    it('补回召回后，PR 修掉的三类误报不回来', () => {
      for (const text of [
        'session 41111111-1111-1111-aaaa-bbbbbbbbbbbb and 550e8400-e29b-41d4-a716-446655440000',
        'return { token: xxx(opts) };',
        'export interface ClientOpts { token: string; apiKey: Base64Str2 | null; }',
        'interface Opts {\n  password: string\n  token: unknown\n}',
        'const password = plaintext',
        'secretKey := "literal-value-123"',
        '{"ts":1761379200,"ms":1761379200123,"id":4111111111111111,"ids":[13800138000]}',
      ]) {
        expect(masked(text), text).toEqual([]);
      }
    });

    it('跳过嵌入的 Base64 data URI 与超长连续/多行 Base64 负载，同时照常遮盖相邻真实密钥与 PEM 私钥', () => {
      // data URI 内即使偶然包含手机号/IP/sk- 片段，也不能破坏图片载荷
      const fakePngB64 = `iVBORw0KGgoAAAANSUhEUg${'A1b2C3d4E5f6'.repeat(20)}13812345678sk-AbCdEfGhIjKlMnOpQrSt${'Z9y8X7w6'.repeat(20)}==`;
      const dataUri = `data:image/png;base64,${fakePngB64}`;
      const mixed = `screenshot: ${dataUri} and real key sk-RealSecretKey1234567890abcd`;
      expect(masked(mixed)).toEqual([['API_KEY', 'sk-RealSecretKey1234567890abcd']]);

      // 独立超长连续 Base64 块（>= 512 字符）不误伤
      const rawBlob =
        `${'iVBORw0KGgoAAAANSUhEUgAA'.repeat(20)}13812345678${'QmFzZTY0UGF5bG9hZA=='.repeat(12)}`.replace(
          /==/g,
          'AA'
        );
      expect(masked(rawBlob)).toEqual([]);
      expect(masked(`payload=${rawBlob} real_phone=13912345678`)).toEqual([
        ['PHONE', '13912345678'],
      ]);

      // 多行折行 Base64 二进制块不误伤
      const multiline = Array.from(
        { length: 10 },
        (_, i) =>
          `AbCdEfGhIjKlMnOpQrStUvWxYz0123456789+/AbCdEfGhIjKlMnOpQrStUvWxYz012345${String(i).padStart(2, '0')}`
      ).join('\n');
      expect(masked(multiline)).toEqual([]);

      // PEM 私钥（同样含多行 Base64 体）必须继续被遮盖
      const pemBody = Array.from(
        { length: 10 },
        (_, i) =>
          `MIIEpAIBAAKCAQEAv3n2xK9pQrStUvWxYz0123456789+/AbCdEfGhIjKlMnOpQrStUvWx${String(i).padStart(2, '0')}`
      ).join('\n');
      const pem = `-----BEGIN RSA PRIVATE KEY-----\n${pemBody}\n-----END RSA PRIVATE KEY-----`;
      expect(masked(pem)).toEqual([['PRIVATE_KEY', pem]]);
    });

    it('长 Base64 片段本身就是密钥（或密钥的一段）时照常遮盖', () => {
      const long = Array.from({ length: 80 }, (_, i) => `Ab${i}Cd${i * 7}xZ`).join('');
      expect(long.length).toBeGreaterThan(512);

      // Azure / OIDC 的 JWT payload 常超过 512 字符：整个 token 都要遮住，不能只遮 header
      const jwt = `eyJhbGciOiJSUzI1NiJ9.eyJ${long}.c2lnbmF0dXJl${'Q1w2'.repeat(80)}`;
      expect(masked(`Authorization: Bearer ${jwt}`)).toEqual([['TOKEN', jwt]]);
      expect(masked(jwt)).toEqual([['TOKEN', jwt]]);

      expect(masked(`client_secret="${long}"`)).toEqual([['SECRET', long]]);
      expect(masked(`{"refresh_token":"${long}"}`)).toEqual([['TOKEN', long]]);
      expect(masked(`private_key: ${long}+/${long}==`)).toEqual([['SECRET', `${long}+/${long}==`]]);
      expect(masked(`https://bot:${long}@host.io/x`)).toEqual([['PASSWORD', long]]);

      // 紧跟在 data URI 填充符后面的密钥不属于载荷
      expect(
        masked(`data:image/png;base64,${'A1b2C3d4'.repeat(12)}==sk-RealSecretKey1234567890abcd`)
      ).toEqual([['API_KEY', 'sk-RealSecretKey1234567890abcd']]);

      // 逐行列出的长 token：自定义规则命中整行，不是编码块里的巧合
      const tokens = Array.from({ length: 10 }, (_, i) => `Tk${i}${long.slice(i, i + 61)}`);
      const custom = on({ custom: { words: [], rules: ['/Tk[A-Za-z0-9]{62}/'], action: 'mask' } });
      expect(values(tokens.join('\n'), custom).map(([, value]) => value)).toEqual(tokens);

      // 编码块内部恰好以 `/` 为界的号码是巧合
      expect(masked(`${long}/13912345678/${long}`)).toEqual([]);

      // 用 `/` 连起来的号码不是 Base64
      const phones = Array.from({ length: 50 }, (_, i) => `139123456${String(i).padStart(2, '0')}`);
      expect(masked(phones.join('/')).map(([, value]) => value)).toEqual(phones);
    });

    it('数 MB 的 Base64 不会让扫描抛错（抛错会使请求发不出去）', () => {
      const body = 'iVBORw0KGgoAAAANSUhEUgAA'.repeat(400_000);
      expect(masked(body)).toEqual([]);
      expect(masked(`data:image/png;base64,${body}`)).toEqual([]);
      expect(masked(body.replace(/(.{76})/g, '$1\n'))).toEqual([]);
    });
  });
});
