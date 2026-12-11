import { describe, expect, it } from 'vitest';
import { compileRules, findSpans } from './rules';
import { DEFAULT_PRIVACY_MASK_SETTINGS, PERSONAL_KINDS } from './settings';

interface EvalItem {
  value: string;
  kind?: string;
}

interface EvalCase {
  id: string;
  text: string;
  mask?: EvalItem[];
  keep?: string[];
}

// Synthetic vendor-shaped secrets concatenated at runtime so static secret scanners stay happy
const FAKE_OPENAI = `sk-proj-${'Qm7vT2xLk9RbW4nZpE6sJc8YhD3fGa5uKiN1oVr0'}`;
const FAKE_ANTHROPIC = `sk-ant-api03-${'abcdefgh1234567890ABCDEFGH123456'}`;
const FAKE_STRIPE = `sk_live_${'AbCdEfGh1234567890'}`;
const FAKE_GITHUB = `ghp_${'0123456789abcdefghijABCDEFGHIJ0123'}`;
const FAKE_GITHUB_PAT = `github_pat_${'11ABCDEFG0123456789_abcdefghijklmnop'}`;
const FAKE_GITLAB = `glpat-${'AbCdEfGh1234567890_-'}`;
const FAKE_GOOGLE = `AIzaSy${'B3xQ9mLk2Vr7TpW4nZs8YhC1dFgJ6uKe0'}`;
const FAKE_SLACK = `xoxb-${'1234567890-abcdef123456'}`;
const FAKE_AWS = `AKIA${'IOSFODNN7EXAMPLE'}`;
const FAKE_HF = `hf_${'AbCdEfGhIjKlMnOpQrStUvWx'}`;
const FAKE_GROQ = `gsk_${'AbCdEfGhIjKlMnOpQrSt1234'}`;
const FAKE_XAI = `xai-${'AbCdEfGhIjKlMnOpQrSt1234'}`;
const FAKE_NPM = `npm_${'1234567890abcdefghijklmnopqrstuvwxyz'}`;
const FAKE_SENDGRID = `SG.${'abcdefghij1234567890AB'}.${'abcdefghij1234567890ABCDEFGHIJ1234567890abc'}`;
const FAKE_JWT = [
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9',
  'eyJzdWIiOiI0MjEiLCJuYW1lIjoiTWFyaWEifQ',
  'x7Hq2LmZ9pVb4WnT8sRc1YeKd6gJ3uFa0oNi5vQwE',
].join('.');
const FAKE_PEM = [
  '-----BEGIN OPENSSH PRIVATE KEY-----',
  'b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQ',
  '-----END OPENSSH PRIVATE KEY-----',
].join('\n');

const ALL_RULES = compileRules({
  ...DEFAULT_PRIVACY_MASK_SETTINGS,
  enabled: true,
  secrets: { enabled: true, action: 'mask', shape: false },
  personal: { enabled: true, action: 'mask', kinds: [...PERSONAL_KINDS] },
});

const EVAL_CASES: EvalCase[] = [
  {
    id: 'uuid-adversarial-bank-card',
    text: 'session 41111111-1111-1111-aaaa-bbbbbbbbbbbb and 550e8400-e29b-41d4-a716-446655440000',
    keep: ['41111111-1111-1111-aaaa-bbbbbbbbbbbb', '550e8400-e29b-41d4-a716-446655440000'],
  },
  {
    id: 'uuid-adversarial-phone-and-hex',
    text: 'uuid 3f2a9c1e-7b78-4ca3-bb65-f13812345678 hash 9cfd3bc6554111111111111116f71d9a',
    keep: ['3f2a9c1e-7b78-4ca3-bb65-f13812345678', '9cfd3bc6554111111111111116f71d9a'],
  },
  {
    id: 'uuid-transcript-path',
    text: 'Read ~/.enso/sessions/3f2b6c1e-8a4d-4f7e-9b1a-2c3d4e5f6a7b.jsonl for history.',
    keep: ['3f2b6c1e-8a4d-4f7e-9b1a-2c3d4e5f6a7b'],
  },
  {
    id: 'uuid-all-digits',
    text: 'id 41111111-1111-1111-1111-111111111111 ref 00000000-0000-4000-8000-013812345678',
    keep: ['41111111-1111-1111-1111-111111111111', '00000000-0000-4000-8000-013812345678'],
  },
  {
    id: 'git-sha-and-sha256',
    text: 'commit b855cfee9a1c3d4e5f60718293a4b5c6d7e8f901\nsha256: 80efc1803eda7c095a79741d2008c07e2e0a57b01bac8825fbeb448fd097998c',
    keep: [
      'b855cfee9a1c3d4e5f60718293a4b5c6d7e8f901',
      '80efc1803eda7c095a79741d2008c07e2e0a57b01bac8825fbeb448fd097998c',
    ],
  },
  {
    id: 'short-hex-digests-and-addresses',
    text: 'xxhash 5d41402abc4b2a76 addr 0x004EA5E0 0x0058C210 task a97c9bc67cc1f1e27',
    keep: ['5d41402abc4b2a76', '0x004EA5E0', '0x0058C210', 'a97c9bc67cc1f1e27'],
  },
  {
    id: 'tool-and-gateway-ids',
    text: '{"type":"tool_result","tool_use_id":"toolu_01XkP9qLm2VbT7wZ4nR8sYc3","gatewayRequestId":"req_gateway_7c41e09a5bd2f3687e1a90c4"}',
    keep: ['toolu_01XkP9qLm2VbT7wZ4nR8sYc3', 'req_gateway_7c41e09a5bd2f3687e1a90c4'],
  },
  {
    id: 'uuid-in-non-credential-fields',
    text: '{"session_id":"019a2b3c-4d5e-7f60-8a9b-0c1d2e3f4a5b","trace_token":"019a2b3c-4d5e-7f60-8a9b-0c1d2e3f4a5b"}',
    keep: ['019a2b3c-4d5e-7f60-8a9b-0c1d2e3f4a5b'],
  },
  {
    id: 'uuid-in-credential-field',
    text: '{"client_secret":"019a2b3c-4d5e-7f60-8a9b-0c1d2e3f4a5b"}',
    mask: [{ value: '019a2b3c-4d5e-7f60-8a9b-0c1d2e3f4a5b', kind: 'SECRET' }],
  },
  {
    id: 'hex-digest-in-api-key-field',
    text: 'api_key: "9f8e7d6c5b4a3210"',
    mask: [{ value: '9f8e7d6c5b4a3210', kind: 'SECRET' }],
  },

  {
    id: 'ts-call-in-object-literal',
    text: 'const payload = { token: xxx(req, opts), accessToken: getToken2(ctx) };',
    keep: ['xxx(req, opts)', 'getToken2(ctx)'],
  },
  {
    id: 'ts-call-with-space-before-paren',
    text: 'const password = sha256Hex2 (rawInput);',
    keep: ['sha256Hex2'],
  },
  {
    id: 'ts-interface-types',
    text: 'export interface AuthState {\n  token: string;\n  secretKey: Uint8Array;\n  apiKey: Base64Str2 | null;\n  secret: Base64Str2|null;\n  password: ReturnType<typeof loadPwd>;\n}',
    keep: ['string', 'Uint8Array', 'Base64Str2', 'Base64Str2|null', 'ReturnType'],
  },
  {
    id: 'ts-function-params',
    text: 'export function verifySession(token: string, refreshToken: Base64Str2): boolean { return true; }',
    keep: ['string', 'Base64Str2'],
  },
  {
    id: 'ts-object-property-reads',
    text: 'return send({ token: opts.token2, secret: env.SECRET_V2, password: cfg.pass2 });',
    keep: ['opts.token2', 'env.SECRET_V2', 'cfg.pass2'],
  },
  {
    id: 'ts-unary-and-keywords',
    text: 'const state = { token: !isToken2, secret: ~mask1234, password: await fetchPwd2(), apiKey: new ApiKey2() };',
    keep: ['!isToken2', '~mask1234', 'await fetchPwd2()', 'new ApiKey2()'],
  },
  {
    id: 'ts-indexing-optional-chain-arrow',
    text: 'const hooks = { token: tokenList2[0], secret: sessionObj2?.secret, apiKey: keyFn2 => keyFn2.id };',
    keep: ['tokenList2[0]', 'sessionObj2?.secret', 'keyFn2'],
  },
  {
    id: 'ts-secret-naming-identifiers',
    text: 'const TOKEN_KEY = "access_token_v2"; const KEY_NAME = "refreshToken2"; const ENV = "env.SECRET_V2";',
    keep: ['access_token_v2', 'refreshToken2', 'env.SECRET_V2'],
  },
  {
    id: 'go-short-decl-and-call',
    text: 'secretKey:=base64Encode2(raw)\napiKey := deriveKey2(seed)',
    keep: ['base64Encode2(raw)', 'deriveKey2(seed)'],
  },
  {
    id: 'python-typed-def-and-getenv',
    text: 'def check(token: str = None):\n    password = hash_pwd2(raw)\n    api_key = os.getenv("API_KEY")',
    keep: ['str', 'hash_pwd2(raw)', 'os.getenv("API_KEY")'],
  },
  {
    id: 'js-env-and-template-vars',
    text: [
      'api_key: process.env.OPENAI_API_KEY',
      'token: import.meta.env.VITE_AUTH_TOKEN',
      `password = \${DB_PASSWORD}`,
      'secret: <your-secret-here>',
    ].join('\n'),
    keep: ['process.env.OPENAI_API_KEY', 'import.meta.env.VITE_AUTH_TOKEN', '<your-secret-here>'],
  },
  {
    id: 'kv-excluded-key-names',
    text: 'next_page_token: "AbCdEf123456" csrf_token: "AbCdEf123456" element_token: "AbCdEf123456" max_tokens: 128000',
    keep: ['AbCdEf123456', '128000'],
  },
  {
    id: 'kv-source-line-refs',
    text: 'See token.go:L643-669 and src/auth/password.ts:128 for details.',
    keep: ['L643-669', '128'],
  },
  {
    id: 'kv-file-paths',
    text: 'token: /Users/dev/project/token1234\nprivate_key: ~/.ssh/id_ed25519\nsecret: ./certs/key2026.pem',
    keep: ['/Users/dev/project/token1234', '~/.ssh/id_ed25519', './certs/key2026.pem'],
  },
  {
    id: 'kv-semver-and-timestamps',
    text: 'token: ^1.2.3-beta.1\npassword: v2.1.0-rc1\ntoken: "2026-08-30T11:22:33Z"\nsecret: "2026-08-30T11:22:33+08:00"',
    keep: ['^1.2.3-beta.1', 'v2.1.0-rc1', '2026-08-30T11:22:33Z', '2026-08-30T11:22:33+08:00'],
  },
  {
    id: 'kv-skill-namespace',
    text: 'Run design-token:generate-v2 and design-tokens:build-v3',
    keep: ['generate-v2', 'build-v3'],
  },
  {
    id: 'kv-empty-assignment-spillover-clean',
    text: 'UI_PASSWORD= UI_ADDR=127.0.0.1 PORT=3000',
    keep: ['UI_ADDR=127.0.0.1', '127.0.0.1'],
  },
  {
    id: 'kv-empty-assignment-followed-by-real-secret',
    text: 'UI_PASSWORD= DB_PASSWORD=hunter2hunter2',
    mask: [{ value: 'hunter2hunter2', kind: 'PASSWORD' }],
  },
  {
    id: 'kv-multiline-empty-assignment-followed-by-real-secret',
    text: 'UI_PASSWORD=\nDB_PASSWORD=Tr0ub4dor3xyz',
    mask: [{ value: 'Tr0ub4dor3xyz', kind: 'PASSWORD' }],
  },

  {
    id: 'json-timestamps-and-bare-ints',
    text: '{"event":"tool_call","ts":1761379200,"ms":1761379200123,"phone_num":13812345678,"card_id":4111111111111111}',
    mask: [{ value: '13812345678', kind: 'PHONE' }],
    keep: ['1761379200', '1761379200123', '4111111111111111'],
  },
  {
    id: 'metric-decimals-and-scientific',
    text: 'loss=2984.517203648091 ratio=1.0833333333333333 delta=6.4111111111111111e-3',
    keep: ['2984.517203648091', '1.0833333333333333', '6.4111111111111111e-3'],
  },
  {
    id: 'ci-run-ids-and-pixels',
    text: 'Deploy run 48213097715 finished; screenshot 1624x1487 pixels, 2048000 bytes, pid 48213.',
    keep: ['48213097715', '1624x1487', '2048000', '48213'],
  },
  {
    id: 'semver-and-build-versions',
    text: 'Windows 10.0.19041.1-rc1, node v1.2.3.4, oid 1.2.3.4.5, build 17646123456e0743',
    keep: ['10.0.19041.1-rc1', 'v1.2.3.4', '1.2.3.4.5', '17646123456e0743'],
  },
  {
    id: 'loopback-and-broadcast-ips',
    text: 'listening on 127.0.0.1:3425, bind 0.0.0.0:8080, mask 255.255.255.255',
    keep: ['127.0.0.1', '0.0.0.0', '255.255.255.255'],
  },

  {
    id: 'sk-hyphenated-slugs',
    text: 'className="sk-skeleton-loading-bar" article="sk-hynix-third-quarter-profit"',
    keep: ['sk-skeleton-loading-bar', 'sk-hynix-third-quarter-profit'],
  },
  {
    id: 'retina-asset-filenames',
    text: '![shot](/Users/dev/Desktop/261020_14-16-11@2x.jpg)\nimport logo from "./assets/logo@3x.png";\nimport hero from "./media/hero@2x.webp";\nimport icon from "./icon@2x.svg";',
    keep: ['261020_14-16-11@2x.jpg', 'logo@3x.png', 'hero@2x.webp', 'icon@2x.svg'],
  },
  {
    id: 'git-ssh-and-https-userinfo',
    text: 'git clone git@github.com:org/repo.git\ngit clone https://git@gitlab.acme-corp.cn/team/repo.git\ngit clone https://deploy-bot@git.acme-corp.cn/team/app.git',
    keep: ['git@github.com', 'git@gitlab.acme-corp.cn', 'deploy-bot@git.acme-corp.cn'],
  },
  {
    id: 'noreply-and-example-emails',
    text: 'Author: bot <49699333+dependabot[bot]@users.noreply.github.com> or noreply@corp.io or user@example.com or dev@app.local',
    keep: ['noreply@corp.io', 'user@example.com', 'dev@app.local'],
  },
  {
    id: 'npm-scoped-and-cache-at',
    text: 'install pi-ai@1.6.0 and cache 63700b7ab65fd1d3@v63',
    keep: ['pi-ai@1.6.0', '63700b7ab65fd1d3@v63'],
  },
  {
    id: 'url-duplicate-project-password',
    text: 'postgres://myproject:myproject@localhost:5432/myproject\npostgres://admin:myappdb@db.internal:5432/myappdb',
    keep: ['myproject', 'myappdb'],
  },
  {
    id: 'bearer-placeholders',
    text: 'Authorization: Bearer your_access_token_here\nAuthorization: Bearer placeholder_token_value',
    keep: ['your_access_token_here', 'placeholder_token_value'],
  },
  {
    id: 'cjk-natural-prose',
    text: '密码是用户的登录凭证，不能明文写入日志。密钥为环境变量的值，令牌是服务端下发的短生命周期凭证。',
    keep: ['用户的登录凭证', '环境变量的值', '服务端下发的短生命周期凭证'],
  },
  {
    id: 'existing-placeholders-idempotent',
    text: 'Use {{API_KEY_abcdefgh}}, {{PASSWORD_234567ab}}, and {{EMAIL_mnop2345}} directly.',
    keep: ['{{API_KEY_abcdefgh}}', '{{PASSWORD_234567ab}}', '{{EMAIL_mnop2345}}'],
  },
  {
    id: 'invalid-bank-card-shapes',
    text: 'ref 4111-1111 1111-1111 bad 4111111111111112 rep 4444 4444 4444 4444 iin 9111 1111 1111 1111',
    keep: ['4111-1111 1111-1111', '4111111111111112', '4444 4444 4444 4444', '9111 1111 1111 1111'],
  },
  {
    id: 'invalid-chinese-id-and-phone',
    text: 'id 110105194912310021 tel 12812345678 long 138123456789 code a13812345678 tag 13812345678-v2',
    keep: ['110105194912310021', '12812345678', '138123456789', 'a13812345678', '13812345678-v2'],
  },

  {
    id: 'vendor-openai-and-anthropic',
    text: `OPENAI_API_KEY=${FAKE_OPENAI}\nANTHROPIC_API_KEY=${FAKE_ANTHROPIC}`,
    mask: [
      { value: FAKE_OPENAI, kind: 'API_KEY' },
      { value: FAKE_ANTHROPIC, kind: 'API_KEY' },
    ],
  },
  {
    id: 'vendor-stripe-github-gitlab',
    text: `stripe=${FAKE_STRIPE} gh=${FAKE_GITHUB} pat=${FAKE_GITHUB_PAT} gl=${FAKE_GITLAB}`,
    mask: [
      { value: FAKE_STRIPE, kind: 'API_KEY' },
      { value: FAKE_GITHUB, kind: 'API_KEY' },
      { value: FAKE_GITHUB_PAT, kind: 'API_KEY' },
      { value: FAKE_GITLAB, kind: 'API_KEY' },
    ],
  },
  {
    id: 'vendor-google-slack-aws',
    text: `maps="${FAKE_GOOGLE}" slack="${FAKE_SLACK}" aws="${FAKE_AWS}"`,
    mask: [
      { value: FAKE_GOOGLE, kind: 'API_KEY' },
      { value: FAKE_SLACK, kind: 'API_KEY' },
      { value: FAKE_AWS, kind: 'API_KEY' },
    ],
  },
  {
    id: 'vendor-hf-groq-xai-npm-sendgrid',
    text: `hf=${FAKE_HF} groq=${FAKE_GROQ} xai=${FAKE_XAI} npm=${FAKE_NPM} sg=${FAKE_SENDGRID}`,
    mask: [
      { value: FAKE_HF, kind: 'API_KEY' },
      { value: FAKE_GROQ, kind: 'API_KEY' },
      { value: FAKE_XAI, kind: 'API_KEY' },
      { value: FAKE_NPM, kind: 'API_KEY' },
      { value: FAKE_SENDGRID, kind: 'API_KEY' },
    ],
  },
  {
    id: 'jwt-in-bearer-header',
    text: `curl -H 'Authorization: Bearer ${FAKE_JWT}' https://api.acme-corp.cn/v1/me`,
    mask: [{ value: FAKE_JWT, kind: 'TOKEN' }],
    keep: ['https://api.acme-corp.cn/v1/me'],
  },
  {
    id: 'bearer-opaque-token',
    text: 'Authorization: Bearer tok_9f8e7d6c5b4a3210xyz',
    mask: [{ value: 'tok_9f8e7d6c5b4a3210xyz', kind: 'TOKEN' }],
  },
  {
    id: 'pem-private-key-block',
    text: `before\n${FAKE_PEM}\nafter`,
    mask: [{ value: FAKE_PEM, kind: 'PRIVATE_KEY' }],
    keep: ['before', 'after'],
  },

  {
    id: 'env-file-mixed',
    text: `OPENAI_API_KEY=${FAKE_OPENAI}\nDB_PASSWORD=Tr0ub4dor&3xyz\nDEBUG=true\nNODE_ENV=production`,
    mask: [
      { value: FAKE_OPENAI, kind: 'API_KEY' },
      { value: 'Tr0ub4dor&3xyz', kind: 'PASSWORD' },
    ],
    keep: ['DEBUG=true', 'NODE_ENV=production'],
  },
  {
    id: 'url-db-password-keep-host',
    text: 'DATABASE_URL=postgres://app:hunter2pass@db.acme-corp.cn:5432/orders',
    mask: [{ value: 'hunter2pass', kind: 'PASSWORD' }],
    keep: ['db.acme-corp.cn'],
  },
  {
    id: 'url-https-auth-no-email-shadow',
    text: 'curl https://alice:s3cretPass9@api.corp.io/v1/items',
    mask: [{ value: 's3cretPass9', kind: 'PASSWORD' }],
    keep: ['api.corp.io'],
  },
  {
    id: 'hardcoded-secret-in-ts-literal',
    text: 'const config = { apiKey: "AbCdEf12345678", token: getToken2() };',
    mask: [{ value: 'AbCdEf12345678', kind: 'SECRET' }],
    keep: ['getToken2()'],
  },
  {
    id: 'cli-flag-password',
    text: 'mysql --user=admin --password=hunter2hunter2 mydb',
    mask: [{ value: 'hunter2hunter2', kind: 'PASSWORD' }],
    keep: ['admin', 'mydb'],
  },
  {
    id: 'cjk-secrets-colon-and-shi',
    text: '数据库密码：Zx9!kq77\n服务器密码是 Qw8!zLp3mN，用完记得改掉\n测试令牌为：Tk4$mNp9Qr',
    mask: [
      { value: 'Zx9!kq77', kind: 'PASSWORD' },
      { value: 'Qw8!zLp3mN', kind: 'PASSWORD' },
      { value: 'Tk4$mNp9Qr', kind: 'TOKEN' },
    ],
  },
  {
    id: 'aws-secret-access-key-kv',
    text: 'aws_secret_access_key = wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
    mask: [{ value: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY', kind: 'SECRET' }],
  },

  {
    id: 'git-author-real-email',
    text: 'commit 4f1c2d9\nAuthor: Jane Smith <jane.smith@gmail.com>\nDate: Tue Oct 21 09:14:03 2026 +0800',
    mask: [{ value: 'jane.smith@gmail.com', kind: 'EMAIL' }],
    keep: ['4f1c2d9'],
  },
  {
    id: 'log-line-email-and-ip',
    text: '2026-10-21T09:14:03Z INFO login ok user=li.na@qq.com tenant=acme ip=10.2.3.4',
    mask: [
      { value: 'li.na@qq.com', kind: 'EMAIL' },
      { value: '10.2.3.4', kind: 'IP' },
    ],
    keep: ['2026-10-21T09:14:03Z', 'acme'],
  },
  {
    id: 'email-mailto-and-query',
    text: 'Send mailto:ops@corp.io or open https://app.corp.io/invite?email=bob.chen@corp.io',
    mask: [
      { value: 'ops@corp.io', kind: 'EMAIL' },
      { value: 'bob.chen@corp.io', kind: 'EMAIL' },
    ],
  },
  {
    id: 'zh-contact-phone-and-id-card',
    text: '联系人电话 13800138000，备用 +86 13912345678，身份证号 11010519491231002X。',
    mask: [
      { value: '13800138000', kind: 'PHONE' },
      { value: '+86 13912345678', kind: 'PHONE' },
      { value: '11010519491231002X', kind: 'ID_CARD' },
    ],
  },
  {
    id: 'bank-cards-visa-mc-amex-unionpay',
    text: 'Visa 4111 1111 1111 1111, MC 5500-0000-0000-0004, Amex 3782 822463 10005, UnionPay 6222 0202 0001 2345 670',
    mask: [
      { value: '4111 1111 1111 1111', kind: 'BANK_CARD' },
      { value: '5500-0000-0000-0004', kind: 'BANK_CARD' },
      { value: '3782 822463 10005', kind: 'BANK_CARD' },
      { value: '6222 0202 0001 2345 670', kind: 'BANK_CARD' },
    ],
  },
  {
    id: 'json-quoted-personal-vs-bare-ts',
    text: '{"email":"wei.zhang@outlook.com","phone":"13912345678","card":"4111111111111111","ts":1761379200123}',
    mask: [
      { value: 'wei.zhang@outlook.com', kind: 'EMAIL' },
      { value: '13912345678', kind: 'PHONE' },
      { value: '4111111111111111', kind: 'BANK_CARD' },
    ],
    keep: ['1761379200123'],
  },
  {
    id: 'mixed-tool-result-with-ip-and-version',
    text: 'Connected to http://192.168.10.25:8080/health (agent v1.2.3.4, req 550e8400-e29b-41d4-a716-446655440000).',
    mask: [{ value: '192.168.10.25', kind: 'IP' }],
    keep: ['v1.2.3.4', '550e8400-e29b-41d4-a716-446655440000'],
  },
  {
    id: 'mixed-code-file-with-one-leaked-key',
    text: [
      'export interface ClientOpts { token: string; apiKey: Base64Str2 | null; }',
      `const fallback = "${FAKE_OPENAI}";`,
      'export function makeClient(opts: ClientOpts) { return { token: xxx(opts), id: "41111111-1111-1111-aaaa-bbbbbbbbbbbb" }; }',
    ].join('\n'),
    mask: [{ value: FAKE_OPENAI, kind: 'API_KEY' }],
    keep: ['string', 'Base64Str2', 'xxx(opts)', '41111111-1111-1111-aaaa-bbbbbbbbbbbb'],
  },
];

describe('privacy mask precision/recall eval corpus', () => {
  it('covers at least 60 realistic coding-agent cases', () => {
    expect(EVAL_CASES.length).toBeGreaterThanOrEqual(60);
  });

  it.each(EVAL_CASES)('$id', (tc) => {
    const spans = findSpans(tc.text, ALL_RULES);

    for (const expected of tc.mask ?? []) {
      const hit = spans.find(
        (s) =>
          tc.text.slice(s.start, s.end) === expected.value &&
          (expected.kind === undefined || s.kind === expected.kind)
      );
      expect(hit, `expected to mask ${JSON.stringify(expected)} in case "${tc.id}"`).toBeDefined();
    }

    for (const kept of tc.keep ?? []) {
      let from = 0;
      let foundAtLeastOnce = false;
      while (from < tc.text.length) {
        const idx = tc.text.indexOf(kept, from);
        if (idx < 0) break;
        foundAtLeastOnce = true;
        const end = idx + kept.length;
        const overlapping = spans.filter((s) => s.start < end && s.end > idx);
        expect(
          overlapping.map((s) => [s.kind, tc.text.slice(s.start, s.end)]),
          `false positive overlapping keep=${JSON.stringify(kept)} in case "${tc.id}"`
        ).toEqual([]);
        from = idx + 1;
      }
      expect(
        foundAtLeastOnce,
        `keep substring ${JSON.stringify(kept)} not present in case "${tc.id}"`
      ).toBe(true);
    }

    if (!tc.mask?.length) {
      expect(
        spans.map((s) => [s.kind, tc.text.slice(s.start, s.end)]),
        `unexpected match in pure-keep case "${tc.id}"`
      ).toEqual([]);
    }
  });
});
