import { createCipheriv } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

type ExecCallback = (error: Error | null, result?: { stdout: string; stderr: string }) => void;
const security = vi.hoisted(() => ({
  calls: [] as Array<{ file: string; args: string[]; timeout?: number }>,
  reply: (() => ({ stdout: '' })) as (args: string[]) => { stdout: string } | Error,
}));

// 绝不碰真实钥匙串：security 命令整个替换掉
vi.mock('node:child_process', () => ({
  execFile: (file: string, args: string[], options: { timeout?: number }, done: ExecCallback) => {
    security.calls.push({ file, args, timeout: options.timeout });
    const reply = security.reply(args);
    if (reply instanceof Error) done(reply);
    else done(null, { stdout: reply.stdout, stderr: '' });
  },
}));

import { deriveChromiumCookieKey, importDomainCookies } from './browserCookieImport';

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'enso-cookie-keychain-'));
  security.calls.length = 0;
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

function fakeStore(password: string): string {
  const file = path.join(dir, 'Cookies');
  const cipher = createCipheriv(
    'aes-128-cbc',
    deriveChromiumCookieKey(password, 'darwin'),
    Buffer.alloc(16, 0x20)
  );
  const db = new Database(file);
  db.exec(
    'CREATE TABLE cookies (host_key TEXT, name TEXT, value TEXT, encrypted_value BLOB, path TEXT, expires_utc INTEGER, is_secure INTEGER, is_httponly INTEGER, samesite INTEGER)'
  );
  db.prepare("INSERT INTO cookies VALUES ('.example.com', 'sid', '', ?, '/', 0, 1, 1, 1)").run(
    Buffer.concat([Buffer.from('v10'), cipher.update('fake'), cipher.final()])
  );
  db.close();
  return file;
}

function runImport(cookieDbPath: string) {
  return importDomainCookies(
    { cookies: { set: async () => {} } },
    { domain: 'example.com', sourceId: 'chrome-beta:Default' },
    {
      platform: 'darwin',
      discoverSources: () => [
        {
          id: 'chrome-beta:Default',
          browser: 'chrome-beta',
          browserLabel: 'Google Chrome Beta',
          profile: 'Default',
          cookieDbPath,
        },
      ],
    }
  );
}

it('stops after the user denies the keychain prompt instead of prompting again', async () => {
  security.reply = () => Object.assign(new Error('denied'), { code: 128, stderr: '' });
  await expect(runImport(fakeStore('pw'))).resolves.toMatchObject({
    ok: false,
    errorCode: 'keychain-denied',
  });
  expect(security.calls).toHaveLength(1);
});

it('leaves time to answer the prompt, and an unanswered prompt counts as not granted', async () => {
  security.reply = () =>
    Object.assign(new Error('timed out'), { killed: true, signal: 'SIGTERM', code: null });
  await expect(runImport(fakeStore('pw'))).resolves.toMatchObject({
    ok: false,
    errorCode: 'keychain-denied',
  });
  expect(security.calls).toHaveLength(1);
  expect(security.calls[0]?.timeout).toBeGreaterThanOrEqual(60_000);
  expect(security.calls[0]?.file).toBe('/usr/bin/security');
});

it('still tries the next entry when the item simply does not exist', async () => {
  security.reply = (args) =>
    args.includes('Chrome Safe Storage')
      ? { stdout: 'pw\n' }
      : Object.assign(new Error('not found'), { code: 44, stderr: '' });
  await expect(runImport(fakeStore('pw'))).resolves.toMatchObject({ ok: true, imported: 1 });
});
