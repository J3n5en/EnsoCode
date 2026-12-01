import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createRedactor, discoverPrivateHosts } from './redact';

// 合成凭据在运行时拼接，避免源码里出现像真凭据的字面量
const fake = (prefix: string, body: string, n: number) => prefix + body.repeat(n);
const { redact, redactDeep } = createRedactor({ privateHosts: ['relay.acme-intra.net'] });

describe('redact: 凭据', () => {
  it.each([
    ['OpenAI 风格 key', `key is ${fake('sk-', 'Ab3x', 8)} ok`, '<api-key>'],
    ['GitHub token', `token ${fake('gh' + 'p_', 'Zz9y', 9)} here`, '<api-key>'],
    ['Slack token', `slack ${fake('xox' + 'b-', '12ab', 5)}`, '<api-key>'],
    ['AWS key', `aws ${fake('AK' + 'IA', 'ABCD', 4)}`, '<api-key>'],
    [
      'JWT',
      `jwt ${fake('eyJ', 'hbGc', 3)}.${'eyJzdWIi'.repeat(2)}.${'c2lnbmF0'.repeat(2)}`,
      '<token>',
    ],
    ['Bearer', 'curl -H "x: Bearer abcdefghijklmnopqrstu12345"', '<token>'],
    ['Authorization Basic', 'Authorization: Basic dXNlcjpwYXNzd29yZDEyMw==', '<token>'],
    ['Authorization token', 'authorization=token q1w2e3r4t5y6u7', '<token>'],
    ['password=', 'password=hunter2hunter2', '<password>'],
    ['api_key: "..."', 'api_key: "9f8e7d6c5b4a3210"', '<secret>'],
    ['中文密码', '密码是 Xy7!kq92zz', '<password>'],
    ['Cookie 头', 'Cookie: sid=abc123def456; theme=dark', '<cookie>'],
    ['Set-Cookie', 'Set-Cookie: session=zzz999yyy; HttpOnly', '<cookie>'],
    ['Telegram bot token', `bot ${fake('7123456789:AA', 'Hf3k', 9)} ok`, '<token>'],
    [
      'Telegram bot URL',
      `https://api.telegram.org/bot${fake('7123456789:AA', 'Hf3k', 9)}/getMe`,
      '<token>',
    ],
    ['Google OAuth', `auth ${fake('ya' + '29.', 'a0Af', 8)} x`, '<token>'],
    [
      'Slack webhook',
      `post https://hooks.slack.com/services/T0${fake('', 'ABCD', 2)}/B0${fake('', 'EFGH', 2)}/${fake('', 'Ab3x', 6)}`,
      '<token>',
    ],
    ['空用户名 URL 密码', 'redis://:hunter2hunter2@cache.example.com:6379/0', '<password>'],
  ])('%s', (_name, input, placeholder) => {
    const out = redact(input);
    expect(out).toContain(placeholder);
    expect(out).not.toMatch(
      /Ab3xAb3x|Zz9yZz9y|12ab12ab|ABCDABCD|EFGHEFGH|Hf3kHf3k|a0Afa0Af|hbGchbGc|abcdefghijklmnop|dXNlcjpw|q1w2e3r4|hunter2|9f8e7d6c|Xy7!kq92|abc123def|zzz999/
    );
  });

  it('URL 里的 user:pass 与查询参数凭据', () => {
    const out = redact(
      'see https://bob:s3cretPass@git.example.com/x?a=1&token=tok_123456&sig=ZZZ999&X-Amz-Signature=abcd1234 done'
    );
    expect(out).not.toMatch(/s3cretPass|tok_123456|ZZZ999|abcd1234/);
    expect(out).toContain('a=1');
    expect(out).toContain('git.example.com');
  });

  it('SSH 私钥块（完整与截断）与公钥', () => {
    const pem = [
      '-----BEGIN OPENSSH PRIVATE KEY-----',
      'b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQ',
      '-----END OPENSSH PRIVATE KEY-----',
    ].join('\n');
    expect(redact(`before\n${pem}\nafter`)).toBe('before\n<private-key>\nafter');
    expect(redact('x\n-----BEGIN RSA PRIVATE KEY-----\nMIIEow...trunc')).toBe('x\n<private-key>');
    const pub = `ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI${'k'.repeat(40)} me@laptop`;
    expect(redact(pub)).toBe('<ssh-public-key> me@laptop');
  });
});

describe('redact: 主机、地址与个人信息', () => {
  it('内网 IP、内网后缀域名、本机配置里的私有域名', () => {
    const out = redact(
      'api http://10.1.2.3:8080/v1, nas.lan, db.prod.internal:5432, https://relay.acme-intra.net/v1 and cdn.relay.acme-intra.net'
    );
    expect(out).toBe('api http://<ip>:8080/v1, <host>, <host>:5432, https://<host>/v1 and <host>');
  });

  it('内网 IPv6', () => {
    expect(redact('addr fd12:3456:789a::1 and fe80::1ff:fe23:4567:890a')).toBe(
      'addr <ip> and <ip>'
    );
  });

  it('邮箱、大陆手机号、国际电话', () => {
    const out = redact(
      'mail jason.w@corp.io, tel 13812345678 / +86 138 1234 5678 / +1 415 555 2671'
    );
    expect(out).toBe('mail <email>, tel <phone> / <phone> / <phone>');
  });

  it('带横线 / 空格分组的大陆手机号；分组不对或紧贴字母数字的不算', () => {
    expect(redact('tel 138-1234-5678 或 159 8765 4321。')).toBe('tel <phone> 或 <phone>。');
    for (const keep of ['138-12345-678', 'a138-1234-5678', '138-1234 5678', '238-1234-5678']) {
      expect(redact(keep)).toBe(keep);
    }
  });

  it('公网 IPv6 与公网 IPv4 口径一致；回环 ::1、未指定 ::、代码作用域符号不抹', () => {
    expect(
      redact('v6 2408:8207:1851:8a10:1c2d:3e4f:5a6b:7c8d, [240e:3b4::2]:443 and ::ffff:8.8.8.8.')
    ).toBe('v6 <ip>, [<ip>]:443 and <ip>.');
    for (const keep of [
      'http://[::1]:8080/ and 0:0:0:0:0:0:0:1 and ::',
      'std::vector<int> a::b dead::beef Foo::bar',
      'time 12:34:56, mac aa:bb:cc:dd:ee:ff, ratio 1:2:3',
    ]) {
      expect(redact(keep)).toBe(keep);
    }
  });

  it('GitHub noreply 邮箱（用户 id + 登录名）', () => {
    expect(redact('Co-authored-by: Foo <12345678+foologin@users.noreply.github.com>')).toBe(
      'Co-authored-by: Foo <<email>>'
    );
  });

  it('本机用户目录归一化为 ~', () => {
    expect(redact('open /Users/alice/project/a.ts and /home/bob/.ssh/config')).toBe(
      'open ~/project/a.ts and ~/.ssh/config'
    );
    expect(redact('C:\\Users\\carol\\code')).toBe('~\\code');
    expect(redact('cd /Users/alice')).toBe('cd ~');
    expect(redact('line 1: /c/Users/dave/x')).toBe('line 1: ~/x');
    expect(redact('/Users/Shared/x')).toBe('/Users/Shared/x');
    expect(redact('mirror foo/Users/alice/x')).toBe('mirror foo/Users/alice/x');
  });

  it('JSON 转义的换行之后的路径与邮箱也能识别', () => {
    expect(redact('{"out":"截图在：\\n/Users/alice/a.png\\nmail\\tbob.k@corp.io"}')).toBe(
      '{"out":"截图在：\\n~/a.png\\nmail\\t<email>"}'
    );
    expect(redact('a\\\\n/home/bob/x')).toBe('a\\\\n~/x');
  });
});

describe('redact: 不误伤', () => {
  it.each([
    'commit acbcf4c59e1b2c3d4e5f60718293a4b5c6d7e8f9 merged',
    'PR #800 和 owner/repo#123',
    'version v1.6.0 and 0.99.12, node/22.3.1',
    'path src/tooling/secretaryAudit/redact.ts and /usr/local/bin/node',
    'timestamp 1764612345678 and count 12345',
    'token 用量 1.2k，key 是 name',
    'see https://github.com/owner/repo/pull/800?tab=files',
    'file .env.local and settings.local.json',
    'diff +12 -3 lines',
    'pi-ai@1.6.0 and git@github.com:owner/repo.git',
    'uuid 3f2a9c1e-7b78-4ca3-bb65-f13812345678 and hash 9cfd3bc6554111111111111116f71d9a',
    'version 17646123456e0743 build',
    ['const url = `/?session=$', '{encodeURIComponent(id)}`; see ?token=...'].join(''),
  ])('%s', (input) => {
    expect(redact(input)).toBe(input);
  });
});

describe('redact: 幂等与递归', () => {
  const samples = [
    `x ${fake('sk-', 'Ab3x', 8)} y password=hunter2hunter2 Cookie: a=bbbbbbbbbb`,
    'Authorization: Bearer abcdefghijklmnopqrstu12345',
    'https://u:pw123456@10.0.0.8/x?token=abcdef&key=zz',
    'jason.w@corp.io +1 415 555 2671 /Users/alice/x nas.lan',
  ];
  it.each(samples)('redact(redact(x)) == redact(x): %s', (s) => {
    const once = redact(s);
    expect(redact(once)).toBe(once);
  });

  it('redactDeep 处理嵌套对象/数组里的字符串，键名与非字符串不动', () => {
    const input = {
      email: 'a.b@corp.io',
      n: 3,
      ok: true,
      nested: [{ path: '/Users/alice/x' }, 'tel 13812345678', null],
    };
    expect(redactDeep(input)).toEqual({
      email: '<email>',
      n: 3,
      ok: true,
      nested: [{ path: '~/x' }, 'tel <phone>', null],
    });
    expect(input.email).toBe('a.b@corp.io');
  });

  it('空串与非字符串原样返回', () => {
    expect(redact('')).toBe('');
    expect(redactDeep(undefined)).toBeUndefined();
    expect(redactDeep(42)).toBe(42);
  });
});

describe('discoverPrivateHosts', () => {
  let dir = '';
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it('从设置里的服务商地址与 ssh config 收集私有域名，跳过公有服务商与 IP', () => {
    dir = mkdtempSync(join(tmpdir(), 'redact-hosts-'));
    const settings = join(dir, 'settings.json');
    writeFileSync(
      settings,
      JSON.stringify({
        'enso-settings': {
          state: {
            providers: [
              { baseUrl: 'http://relay.acme-intra.net:9000/v1' },
              { baseUrl: 'https://api.openai.com/v1' },
              { baseUrl: 'https://openrouter.ai/api/v1' },
              { baseUrl: 'http://192.168.1.5:11434' },
            ],
          },
        },
      })
    );
    const ssh = join(dir, 'ssh_config');
    writeFileSync(
      ssh,
      'Host box\n  HostName box.home.example.org\nHost github.com\n  HostName github.com\nHost *\n'
    );
    expect(discoverPrivateHosts({ settingsFile: settings, sshConfigFile: ssh }).sort()).toEqual([
      'box.home.example.org',
      'relay.acme-intra.net',
    ]);
  });

  it('读不到配置时返回空表', () => {
    expect(
      discoverPrivateHosts({ settingsFile: '/nonexistent/s.json', sshConfigFile: '/nonexistent/c' })
    ).toEqual([]);
  });
});
