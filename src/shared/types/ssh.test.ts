import { describe, expect, it } from 'vitest';
import { parseSshConnection, parseSshHostKeyChallenge } from './ssh';

const id = '11111111-1111-4111-8111-111111111111';

describe('parseSshConnection', () => {
  it('公开投影:无密码明文,hasPassword 布尔', () => {
    const conn = {
      id,
      name: 'prod',
      host: '23.1.2.3',
      user: 'root',
      port: 22,
      auth: 'key' as const,
      hasPassword: false,
    };
    expect(parseSshConnection(conn)).toEqual(conn);
    expect(
      parseSshConnection({
        id,
        name: 'pw',
        host: 'box',
        auth: 'password',
        hasPassword: true,
      })
    ).not.toBeNull();
  });

  it('脏输入拒绝:缺字段、非法 auth、带 password 明文、坏 uuid', () => {
    expect(
      parseSshConnection({ name: 'x', host: 'h', auth: 'key', hasPassword: false })
    ).toBeNull();
    expect(
      parseSshConnection({ id, name: 'x', host: 'h', auth: 'token', hasPassword: false })
    ).toBeNull();
    expect(
      parseSshConnection({
        id,
        name: 'x',
        host: 'h',
        auth: 'password',
        hasPassword: true,
        password: 'leak',
      })
    ).toBeNull();
    expect(
      parseSshConnection({ id: 'bad', name: 'x', host: 'h', auth: 'key', hasPassword: false })
    ).toBeNull();
    expect(parseSshConnection(null)).toBeNull();
  });

  it('key 认证可带私钥路径;空串、控制字符、未知字段仍拒绝', () => {
    const base = { id, name: 'x', host: 'h', auth: 'key', hasPassword: false };
    const withKey = { ...base, keyPath: '~/.ssh/id work' };
    expect(parseSshConnection(withKey)).toEqual(withKey);
    expect(parseSshConnection(base)).toEqual(base);
    expect(parseSshConnection({ ...base, keyPath: '' })).toBeNull();
    expect(parseSshConnection({ ...base, keyPath: '/k\u0000' })).toBeNull();
    expect(parseSshConnection({ ...base, keyPath: 7 })).toBeNull();
    expect(parseSshConnection({ ...withKey, identityFile: '/k' })).toBeNull();
  });
});

describe('parseSshHostKeyChallenge', () => {
  it('收窄指纹挑战；脏输入拒绝', () => {
    const challenge = {
      host: 'dev.example',
      port: 22,
      fingerprint: 'SHA256:ungWv48Bz+pBQUDeXa4iI1FgZD5GJxuFFqiYsnECJFg',
      keyType: 'ssh-ed25519',
    };
    expect(parseSshHostKeyChallenge(challenge)).toEqual(challenge);
    expect(
      parseSshHostKeyChallenge({ ...challenge, line: 'dev.example ssh-ed25519 AAAA' })
    ).toBeNull();
    expect(parseSshHostKeyChallenge({ ...challenge, fingerprint: 'md5:aa' })).toBeNull();
    expect(parseSshHostKeyChallenge({ ...challenge, port: 0 })).toBeNull();
    expect(parseSshHostKeyChallenge(null)).toBeNull();
  });
});
