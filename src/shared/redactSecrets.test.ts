import { describe, expect, it } from 'vitest';
import { redactSecrets } from './redactSecrets';

// 全部是明显的假值：形状对得上真实密钥，内容写着 FAKE
const PEM_BODY = 'b3BlbnNzaC1rZXktdjEAAAAABG5vbmUFAKEFAKEFAKE0000000000';
const PEM = `-----BEGIN OPENSSH PRIVATE KEY-----\n${PEM_BODY}\nAAAAFAKEFAKEFAKE==\n-----END OPENSSH PRIVATE KEY-----`;

describe('redactSecrets：记忆文本里的真实形状假密钥', () => {
  it.each([
    ['多行 PEM 私钥', `部署私钥如下\n${PEM}\n已经配好`, PEM_BODY],
    ['GitHub classic PAT', '用户的 token 是 ghp_FAKE0123456789fake0123456789FAKE01', 'ghp_FAKE'],
    [
      'GitHub fine-grained PAT',
      '换成 github_pat_11FAKE0000_fakefakefakefakefakefake0123456789',
      'github_pat_11FAKE',
    ],
    ['sk- 项目密钥', 'OPENAI 用 sk-proj-FAKEfake0123456789FAKEfake', 'sk-proj-FAKE'],
    ['Bearer 头', 'curl -H "Authorization: Bearer FAKEtoken0123456789abcd"', 'FAKEtoken0123'],
    ['api_key 赋值', '配置里写了 api_key=FAKE_key_0123456789', 'FAKE_key_0123'],
    ['token 引号赋值', 'settings 里 token: "fake-token-0123456789"', 'fake-token-0123'],
    ['password 赋值', '数据库 password=Fake-Pass-2026! 别外传', 'Fake-Pass-2026'],
  ])('%s 被脱敏，周围文字保留', (_name, input, secret) => {
    const out = redactSecrets(input);
    expect(out).not.toContain(secret);
    expect(out).toContain('[REDACTED]');
  });
});

describe('redactSecrets：代码片段与普通文字不误伤', () => {
  it.each([
    'const token = await getToken();',
    'function login(password: string) {}',
    'type Creds = { password: string; token: string };',
    'if (token === undefined) return;',
    'const names = tokens.map(token => token.trim());',
    'const apiKey = process.env.OPENAI_API_KEY;',
    'headers.authorization = this.token;',
    'refresh token 过期后要重新登录，password 字段在 schema 里',
    'sk-learn 和 sk-proj 只是前缀词',
    'tokenizer: tiktoken, maxTokens: 4096',
    'const token = session.token;',
    'const token = user?.token;',
    'const token = response.data.token;',
    'const key = obj.key;',
    'password = user.password;',
    'const token = someVar;',
    'const token: Token = someVar;',
    'signature: (a: string) => void',
    'max_token: 4096',
    'auth: none',
    'hotkey: Ctrl+K',
    'primaryKey: id',
  ])('原样保留：%s', (input) => {
    expect(redactSecrets(input)).toBe(input);
  });
});
