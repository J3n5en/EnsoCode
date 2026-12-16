import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  applyConfigEnv,
  CONFIG_FILE,
  configEnv,
  parseServerConfig,
  readServerConfig,
  writeServerConfig,
} from './config';

describe('parseServerConfig', () => {
  it('reads relay, registry and web settings', () => {
    const text = `
relay_url = "https://relay.example.com"
relay_self_signed = true
npm_registry = "https://registry.example.com"

[web]
host = "0.0.0.0"
port = 9000
public_url = "https://enso.example.com"
`;
    expect(parseServerConfig(text)).toEqual({
      ok: true,
      config: {
        relayUrl: 'https://relay.example.com',
        relaySelfSigned: true,
        npmRegistry: 'https://registry.example.com',
        web: { enabled: true, host: '0.0.0.0', port: 9000, publicUrl: 'https://enso.example.com' },
      },
    });
    expect(parseServerConfig('[web]\nenabled = false\nport = 1')).toEqual({
      ok: true,
      config: { web: { enabled: false, port: 1 } },
    });
    expect(parseServerConfig('')).toEqual({ ok: true, config: {} });
  });

  it('rejects bad syntax, wrong types and unknown keys', () => {
    expect(parseServerConfig('relay_url = ')).toMatchObject({ ok: false });
    const error = (text: string) => {
      const result = parseServerConfig(text);
      if (result.ok) throw new Error(`expected an error for ${text}`);
      return result.error;
    };
    // 报错写明键名与正确写法
    expect(error('relay_url = 1')).toContain('relay_url = "https://relay.example.com"');
    expect(error('relay_self_signed = "true"')).toContain('relay_self_signed = true');
    expect(error('[web]\nport = "80"')).toContain('port = 7878');
    expect(error('[web]\nport = "80"')).toContain('web.port');
    // 未知键列出可用的键
    expect(error('relay = "x"')).toMatch(/未知配置项: relay\b.*relay_url.*relay_self_signed/);
    expect(error('[web]\npublic = "x"')).toMatch(/未知配置项: web\.public\b.*public_url/);
  });

  it('rejects relay urls that are not a bare http(s) origin', () => {
    for (const bad of [
      'wss://relay.example.com',
      'https://relay.example.com/relay',
      'relay.example.com',
      'https://relay.example.com/?x=1',
    ]) {
      const result = parseServerConfig(`relay_url = "${bad}"`);
      expect(result.ok, bad).toBe(false);
      if (!result.ok) expect(result.error).toContain('relay_url = "https://relay.example.com"');
    }
    expect(parseServerConfig('relay_url = "https://relay.example.com/"')).toEqual({
      ok: true,
      config: { relayUrl: 'https://relay.example.com' },
    });
  });
});

describe('config env', () => {
  it('maps to env and fills only unset keys', () => {
    const config = {
      relayUrl: 'https://relay.example.com',
      web: { enabled: true, port: 9000, publicUrl: 'https://enso.example.com' },
    };
    expect(configEnv(config)).toEqual({
      ENSO_RELAY_URL: 'https://relay.example.com',
      ENSO_WEB: '1',
      ENSO_WEB_PORT: '9000',
      ENSO_PUBLIC_URL: 'https://enso.example.com',
    });
    const env: Record<string, string | undefined> = { ENSO_WEB_PORT: '7000', ENSO_RELAY_URL: '' };
    applyConfigEnv(env, config);
    expect(env).toEqual({
      ENSO_RELAY_URL: 'https://relay.example.com',
      ENSO_WEB: '1',
      ENSO_WEB_PORT: '7000',
      ENSO_PUBLIC_URL: 'https://enso.example.com',
    });
  });

  it('keeps disabled web settings out of env', () => {
    expect(configEnv({ web: { enabled: false, port: 9000 } })).toEqual({});
  });

  it('emits ENSO_RELAY_SELF_SIGNED only when true', () => {
    expect(configEnv({ relayUrl: 'https://relay.example.com', relaySelfSigned: true })).toEqual({
      ENSO_RELAY_URL: 'https://relay.example.com',
      ENSO_RELAY_SELF_SIGNED: '1',
    });
    expect(configEnv({ relayUrl: 'https://relay.example.com' })).toEqual({
      ENSO_RELAY_URL: 'https://relay.example.com',
    });
    expect(configEnv({ relayUrl: 'https://relay.example.com', relaySelfSigned: false })).toEqual({
      ENSO_RELAY_URL: 'https://relay.example.com',
    });
  });
});

describe('config file', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'enso-config-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('treats a missing file as empty and round-trips writes', () => {
    expect(readServerConfig(dir)).toEqual({ ok: true, config: {} });
    const config = {
      relayUrl: 'https://relay.example.com',
      relaySelfSigned: true,
      npmRegistry: 'https://registry.example.com/"x"',
      web: { enabled: true, host: '127.0.0.1', port: 7878, publicUrl: 'https://a.example.com' },
    };
    const file = writeServerConfig(dir, config);
    expect(file).toBe(path.join(dir, CONFIG_FILE));
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readFileSync(file, 'utf8')).toMatch(/^# /);
    expect(readServerConfig(dir)).toEqual({ ok: true, config });
  });

  it('reports the file path on errors', () => {
    writeFileSync(path.join(dir, CONFIG_FILE), 'port = 1');
    const result = readServerConfig(dir);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/: 未知配置项: port\b/);
    if (!result.ok) expect(result.error.startsWith(`${path.join(dir, CONFIG_FILE)}: `)).toBe(true);
    writeFileSync(path.join(dir, CONFIG_FILE), 'relay_url = "wss://relay.example.com"');
    const relay = readServerConfig(dir);
    expect(relay.ok).toBe(false);
    if (!relay.ok) {
      expect(relay.error.startsWith(`${path.join(dir, CONFIG_FILE)}: `)).toBe(true);
      expect(relay.error).toContain('relay_url = "https://relay.example.com"');
    }
  });
});
