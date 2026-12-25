import { createCipheriv, createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  type BrowserCookieSessionLike,
  CookieImportError,
  chromiumExpiresUtcToUnixSeconds,
  decryptChromiumCookieValue,
  deriveChromiumCookieKey,
  discoverLocalBrowserCookieSources,
  importDomainCookies,
  matchesCookieDomain,
  normalizeCookieDomain,
  parseSafariBinaryCookies,
  readChromiumCookiesViaTempCopy,
  toElectronCookieDetails,
} from './browserCookieImport';

const CHROMIUM_IV = Buffer.alloc(16, 0x20);
const tempRoots: string[] = [];

function makeTempDir(prefix = 'enso-cookie-test-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

function encryptChromiumCookie(
  plaintext: string,
  key: Buffer,
  options?: { prefix?: 'v10' | 'v11'; chrome130HostKey?: string }
): Buffer {
  const payload = options?.chrome130HostKey
    ? Buffer.concat([
        createHash('sha256').update(options.chrome130HostKey, 'utf8').digest(),
        Buffer.from(plaintext, 'utf8'),
      ])
    : Buffer.from(plaintext, 'utf8');
  const cipher = createCipheriv('aes-128-cbc', key, CHROMIUM_IV);
  const encrypted = Buffer.concat([cipher.update(payload), cipher.final()]);
  return Buffer.concat([Buffer.from(options?.prefix ?? 'v10', 'ascii'), encrypted]);
}

function unixSecondsToChromiumUtc(unixSec: number): bigint {
  return (BigInt(unixSec) + 11_644_473_600n) * 1_000_000n;
}

function createSampleChromiumCookieDb(
  dbPath: string,
  rows: Array<{
    host_key: string;
    name: string;
    value?: string;
    encrypted_value?: Buffer;
    path?: string;
    expires_utc?: bigint | number;
    is_secure?: number;
    is_httponly?: number;
    samesite?: number;
  }>,
  options?: { dbVersion?: number; walMode?: boolean }
): void {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new Database(dbPath);
  try {
    if (options?.walMode) {
      db.pragma('journal_mode = WAL');
    }
    db.exec(`
      CREATE TABLE meta (key LONGVARCHAR NOT NULL UNIQUE PRIMARY KEY, value LONGVARCHAR);
      CREATE TABLE cookies (
        host_key TEXT NOT NULL,
        name TEXT NOT NULL,
        value TEXT NOT NULL,
        encrypted_value BLOB,
        path TEXT NOT NULL,
        expires_utc INTEGER NOT NULL,
        is_secure INTEGER NOT NULL,
        is_httponly INTEGER NOT NULL,
        samesite INTEGER NOT NULL
      );
    `);
    if (options?.dbVersion !== undefined) {
      db.prepare("INSERT INTO meta (key, value) VALUES ('version', ?)").run(
        String(options.dbVersion)
      );
    }
    const insert = db.prepare(
      'INSERT INTO cookies (host_key, name, value, encrypted_value, path, expires_utc, is_secure, is_httponly, samesite) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
    );
    for (const row of rows) {
      insert.run(
        row.host_key,
        row.name,
        row.value ?? '',
        row.encrypted_value ?? Buffer.alloc(0),
        row.path ?? '/',
        row.expires_utc ?? 0,
        row.is_secure ?? 1,
        row.is_httponly ?? 1,
        row.samesite ?? 1
      );
    }
  } finally {
    db.close();
  }
}

function buildSafariBinaryCookiesBuffer(
  cookies: Array<{
    domain: string;
    name: string;
    path: string;
    value: string;
    expirationUnix: number;
    secure?: boolean;
    httpOnly?: boolean;
  }>
): Buffer {
  const records = cookies.map((c) => {
    const domainBuf = Buffer.from(`${c.domain}\0`, 'utf8');
    const nameBuf = Buffer.from(`${c.name}\0`, 'utf8');
    const pathBuf = Buffer.from(`${c.path}\0`, 'utf8');
    const valueBuf = Buffer.from(`${c.value}\0`, 'utf8');
    const urlOffset = 56;
    const nameOffset = urlOffset + domainBuf.length;
    const pathOffset = nameOffset + nameBuf.length;
    const valueOffset = pathOffset + pathBuf.length;
    const totalSize = valueOffset + valueBuf.length;
    const rec = Buffer.alloc(totalSize);
    rec.writeUInt32LE(totalSize, 0);
    rec.writeUInt32LE((c.secure ? 1 : 0) | (c.httpOnly ? 4 : 0), 8);
    rec.writeUInt32LE(urlOffset, 16);
    rec.writeUInt32LE(nameOffset, 20);
    rec.writeUInt32LE(pathOffset, 24);
    rec.writeUInt32LE(valueOffset, 28);
    rec.writeDoubleLE(c.expirationUnix - 978_307_200, 40);
    domainBuf.copy(rec, urlOffset);
    nameBuf.copy(rec, nameOffset);
    pathBuf.copy(rec, pathOffset);
    valueBuf.copy(rec, valueOffset);
    return rec;
  });

  const pageHeaderSize = 8 + records.length * 4 + 4;
  let cursor = pageHeaderSize;
  const pageHeader = Buffer.alloc(pageHeaderSize);
  pageHeader.writeUInt32BE(0x00000100, 0);
  pageHeader.writeUInt32LE(records.length, 4);
  records.forEach((rec, idx) => {
    pageHeader.writeUInt32LE(cursor, 8 + idx * 4);
    cursor += rec.length;
  });
  const pageBuf = Buffer.concat([pageHeader, ...records]);

  const fileHeader = Buffer.alloc(12);
  fileHeader.write('cook', 0, 'ascii');
  fileHeader.writeUInt32BE(1, 4);
  fileHeader.writeUInt32BE(pageBuf.length, 8);
  return Buffer.concat([fileHeader, pageBuf]);
}

afterEach(() => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('domain normalization & matching', () => {
  it('normalizes URLs and hostnames and rejects invalid targets', () => {
    expect(normalizeCookieDomain('https://App.Example.COM:8443/dashboard?a=1')).toBe(
      'app.example.com'
    );
    expect(normalizeCookieDomain('.Example.com')).toBe('example.com');
    expect(normalizeCookieDomain('localhost:3000')).toBe('localhost');
    expect(normalizeCookieDomain('file:///etc/passwd')).toBeNull();
    expect(normalizeCookieDomain('about:blank')).toBeNull();
    expect(normalizeCookieDomain('   ')).toBeNull();
    expect(normalizeCookieDomain('bad domain.com')).toBeNull();
  });

  it('matches exact, parent domain, and subdomain cookies without suffix collisions', () => {
    expect(matchesCookieDomain('example.com', 'example.com')).toBe(true);
    expect(matchesCookieDomain('.example.com', 'app.example.com')).toBe(true);
    expect(matchesCookieDomain('api.example.com', 'example.com', true)).toBe(true);
    expect(matchesCookieDomain('api.example.com', 'example.com', false)).toBe(false);
    expect(matchesCookieDomain('notexample.com', 'example.com')).toBe(false);
    expect(matchesCookieDomain('example.com.evil.org', 'example.com')).toBe(false);
    // Single-label TLD must never match as parent domain
    expect(matchesCookieDomain('.com', 'example.com')).toBe(false);
  });
});

describe('Chromium PBKDF2 AES-128-CBC cookie decryption', () => {
  it('decrypts macOS v10 and v11 cookies using PBKDF2-SHA1 (1003 iterations, saltysalt)', () => {
    const key = deriveChromiumCookieKey('test-safe-storage-secret', 'darwin');
    expect(key.length).toBe(16);

    const encV10 = encryptChromiumCookie('session_abc_123', key, { prefix: 'v10' });
    const encV11 = encryptChromiumCookie('token_xyz_789', key, { prefix: 'v11' });

    expect(
      decryptChromiumCookieValue({ encryptedValue: encV10, hostKey: '.example.com', key })
    ).toBe('session_abc_123');
    expect(
      decryptChromiumCookieValue({ encryptedValue: encV11, hostKey: '.example.com', key })
    ).toBe('token_xyz_789');
  });

  it('strips 32-byte SHA-256(host_key) prefix on macOS Chrome 130+ (DB v24+)', () => {
    const key = deriveChromiumCookieKey('chrome-130-secret', 'darwin');
    const encrypted = encryptChromiumCookie('gho_super_session_token', key, {
      prefix: 'v10',
      chrome130HostKey: '.github.com',
    });

    expect(
      decryptChromiumCookieValue({
        encryptedValue: encrypted,
        hostKey: '.github.com',
        key,
        dbVersion: 24,
      })
    ).toBe('gho_super_session_token');

    // Also handles host_key normalization difference when DB version >= 24
    expect(
      decryptChromiumCookieValue({
        encryptedValue: encrypted,
        hostKey: 'github.com',
        key,
        dbVersion: 24,
      })
    ).toBe('gho_super_session_token');
  });

  it('decrypts Linux v10 cookies with 1 iteration PBKDF2-SHA1 and handles invalid blobs safely', () => {
    const linuxKey = deriveChromiumCookieKey('peanuts', 'linux');
    const enc = encryptChromiumCookie('linux_cookie_val', linuxKey, { prefix: 'v10' });
    expect(
      decryptChromiumCookieValue({ encryptedValue: enc, hostKey: 'example.org', key: linuxKey })
    ).toBe('linux_cookie_val');

    // Wrong key or malformed ciphertext returns null instead of throwing
    const wrongKey = deriveChromiumCookieKey('wrong-secret', 'darwin');
    expect(
      decryptChromiumCookieValue({ encryptedValue: enc, hostKey: 'example.org', key: wrongKey })
    ).toBeNull();
    expect(
      decryptChromiumCookieValue({
        encryptedValue: Buffer.from('v10short'),
        hostKey: 'example.org',
        key: linuxKey,
      })
    ).toBeNull();
  });

  it('converts Chromium timestamps and builds RFC-compliant Electron CookiesSetDetails', () => {
    expect(chromiumExpiresUtcToUnixSeconds(0)).toBeUndefined();
    expect(chromiumExpiresUtcToUnixSeconds(unixSecondsToChromiumUtc(1_800_000_000))).toBe(
      1_800_000_000
    );

    // __Host- cookies must not include explicit domain and must force secure + path='/'
    const hostCookie = toElectronCookieDetails({
      domain: 'app.example.com',
      name: '__Host-sid',
      value: 'v1',
      path: '/sub',
      secure: false,
      httpOnly: true,
      sameSite: 'lax',
    });
    expect(hostCookie.domain).toBeUndefined();
    expect(hostCookie.secure).toBe(true);
    expect(hostCookie.path).toBe('/');
    expect(hostCookie.url).toBe('https://app.example.com/sub');
  });
});

describe('temp-copy SQLite safety & browser discovery', () => {
  it('reads Chromium cookies via isolated temp copy (including WAL data) without mutating source DB', () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, 'Cookies');
    createSampleChromiumCookieDb(
      dbPath,
      [{ host_key: '.example.com', name: 'sid', value: 'plain_val', expires_utc: 0 }],
      { dbVersion: 24, walMode: true }
    );

    const beforeStat = fs.statSync(dbPath);
    const { rows, dbVersion } = readChromiumCookiesViaTempCopy(dbPath);
    const afterStat = fs.statSync(dbPath);

    expect(dbVersion).toBe(24);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.name).toBe('sid');
    expect(afterStat.mtimeMs).toBe(beforeStat.mtimeMs);
  });

  it('discovers installed Chromium-family profiles and Safari on macOS', () => {
    const home = makeTempDir('enso-home-');
    const chromeDb = path.join(
      home,
      'Library/Application Support/Google/Chrome/Default/Network/Cookies'
    );
    const arcDb = path.join(home, 'Library/Application Support/Arc/User Data/Profile 1/Cookies');
    const safariDb = path.join(
      home,
      'Library/Containers/com.apple.Safari/Data/Library/Cookies/Cookies.binarycookies'
    );
    for (const file of [chromeDb, arcDb, safariDb]) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, '');
    }

    const sources = discoverLocalBrowserCookieSources({ platform: 'darwin', homeDir: home });
    expect(sources.map((s) => s.id)).toEqual(['chrome:Default', 'arc:Profile 1', 'safari:Default']);
  });

  it('parses Safari binarycookies format and rejects invalid headers', () => {
    const buf = buildSafariBinaryCookiesBuffer([
      {
        domain: '.example.com',
        name: 'safari_sid',
        path: '/',
        value: 'hello-safari',
        expirationUnix: 1_900_000_000,
        secure: true,
        httpOnly: true,
      },
    ]);
    const parsed = parseSafariBinaryCookies(buf);
    expect(parsed).toEqual([
      {
        domain: '.example.com',
        name: 'safari_sid',
        path: '/',
        value: 'hello-safari',
        expirationDate: 1_900_000_000,
        secure: true,
        httpOnly: true,
        sameSite: 'unspecified',
      },
    ]);

    expect(() => parseSafariBinaryCookies(Buffer.from('not-cook'))).toThrow(CookieImportError);
  });
});

describe('importDomainCookies end-to-end', () => {
  it('decrypts matching domain + subdomain cookies, skips expired ones, and injects into Electron session', async () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, 'Cookies');
    const password = 'mock-keychain-password';
    const key = deriveChromiumCookieKey(password, 'darwin');
    const nowSec = 1_750_000_000;

    createSampleChromiumCookieDb(
      dbPath,
      [
        {
          host_key: '.example.com',
          name: 'auth',
          encrypted_value: encryptChromiumCookie('tok-main', key, {
            prefix: 'v10',
            chrome130HostKey: '.example.com',
          }),
          expires_utc: unixSecondsToChromiumUtc(nowSec + 3600),
          is_secure: 1,
          is_httponly: 1,
          samesite: 1,
        },
        {
          host_key: 'api.example.com',
          name: 'api_sess',
          encrypted_value: encryptChromiumCookie('tok-sub', key, { prefix: 'v11' }),
          expires_utc: 0,
          is_secure: 1,
          is_httponly: 0,
          samesite: 2,
        },
        {
          host_key: '.example.com',
          name: 'expired_tok',
          encrypted_value: encryptChromiumCookie('old', key, { prefix: 'v10' }),
          expires_utc: unixSecondsToChromiumUtc(nowSec - 60),
        },
        {
          host_key: 'other.org',
          name: 'unrelated',
          encrypted_value: encryptChromiumCookie('skip-me', key, { prefix: 'v10' }),
          expires_utc: unixSecondsToChromiumUtc(nowSec + 3600),
        },
      ],
      { dbVersion: 24 }
    );

    const setCalls: unknown[] = [];
    const flushStore = vi.fn(async () => {});
    const mockSession: BrowserCookieSessionLike = {
      cookies: {
        set: vi.fn(async (details) => {
          setCalls.push(details);
        }),
        flushStore,
      },
    };

    const result = await importDomainCookies(
      mockSession,
      { domain: 'https://example.com/login', sourceId: 'chrome:Default' },
      {
        platform: 'darwin',
        discoverSources: () => [
          {
            id: 'chrome:Default',
            browser: 'chrome',
            browserLabel: 'Google Chrome',
            profile: 'Default',
            cookieDbPath: dbPath,
          },
        ],
        readKeychainPassword: async () => password,
        nowSeconds: () => nowSec,
      }
    );

    expect(result).toEqual({
      ok: true,
      imported: 2,
      skipped: 1,
      browser: 'Google Chrome',
      profile: 'Default',
      domain: 'example.com',
    });
    expect(setCalls).toHaveLength(2);
    expect(setCalls[0]).toMatchObject({
      name: 'auth',
      value: 'tok-main',
      domain: '.example.com',
      secure: true,
      httpOnly: true,
      sameSite: 'lax',
    });
    expect(setCalls[1]).toMatchObject({
      name: 'api_sess',
      value: 'tok-sub',
      url: 'https://api.example.com/',
      sameSite: 'strict',
    });
    expect(setCalls[1]).not.toHaveProperty('domain');
    expect(flushStore).toHaveBeenCalledOnce();
  });

  it('returns structured error codes for invalid domain, missing browser, keychain denial, and unsupported OS', async () => {
    const mockSession: BrowserCookieSessionLike = {
      cookies: { set: vi.fn(async () => {}) },
    };

    const badDomain = await importDomainCookies(mockSession, { domain: 'file:///tmp/a.html' });
    expect(badDomain).toMatchObject({ ok: false, errorCode: 'invalid-domain' });

    const missingBrowser = await importDomainCookies(
      mockSession,
      { domain: 'example.com', browser: 'arc' },
      { platform: 'darwin', discoverSources: () => [] }
    );
    expect(missingBrowser).toMatchObject({ ok: false, errorCode: 'browser-not-found' });

    const dir = makeTempDir();
    const dbPath = path.join(dir, 'Cookies');
    const key = deriveChromiumCookieKey('secret', 'darwin');
    createSampleChromiumCookieDb(dbPath, [
      {
        host_key: '.example.com',
        name: 'sid',
        encrypted_value: encryptChromiumCookie('v', key),
      },
    ]);

    const denied = await importDomainCookies(
      mockSession,
      { domain: 'example.com', sourceId: 'chrome:Default' },
      {
        platform: 'darwin',
        discoverSources: () => [
          {
            id: 'chrome:Default',
            browser: 'chrome',
            browserLabel: 'Google Chrome',
            profile: 'Default',
            cookieDbPath: dbPath,
          },
        ],
        readKeychainPassword: async () => {
          throw new CookieImportError('keychain-denied', 'Keychain permission denied');
        },
      }
    );
    expect(denied).toMatchObject({ ok: false, errorCode: 'keychain-denied', imported: 0 });

    const unsupportedWin = await importDomainCookies(
      mockSession,
      { domain: 'example.com', sourceId: 'chrome:Default' },
      {
        platform: 'win32',
        discoverSources: () => [
          {
            id: 'chrome:Default',
            browser: 'chrome',
            browserLabel: 'Google Chrome',
            profile: 'Default',
            cookieDbPath: dbPath,
          },
        ],
      }
    );
    expect(unsupportedWin).toMatchObject({ ok: false, errorCode: 'unsupported-os', imported: 0 });
  });

  function importFrom(
    dbPath: string,
    domain: string,
    password: string,
    set: BrowserCookieSessionLike['cookies']['set'] = vi.fn(async () => {})
  ) {
    return importDomainCookies(
      { cookies: { set } },
      { domain, sourceId: 'chrome:Default' },
      {
        platform: 'darwin',
        discoverSources: () => [
          {
            id: 'chrome:Default',
            browser: 'chrome',
            browserLabel: 'Google Chrome',
            profile: 'Default',
            cookieDbPath: dbPath,
          },
        ],
        readKeychainPassword: async () => password,
      }
    );
  }

  it("does not import a parent site's host-only cookies, which the browser never sends to the subdomain", async () => {
    const dbPath = path.join(makeTempDir(), 'Cookies');
    createSampleChromiumCookieDb(dbPath, [
      { host_key: 'example.com', name: 'parent_only', value: 'a' },
      { host_key: '.example.com', name: 'shared', value: 'b' },
    ]);
    const set = vi.fn(async (_details: { name?: string }) => {});
    await importFrom(dbPath, 'app.example.com', 'pw', set);
    expect(set.mock.calls.map(([details]) => details.name)).toEqual(['shared']);
  });

  it('does not sweep a whole top-level domain when the target is a bare label', async () => {
    const dbPath = path.join(makeTempDir(), 'Cookies');
    createSampleChromiumCookieDb(dbPath, [
      { host_key: '.bank.com', name: 'sid', value: 'a' },
      { host_key: 'com', name: 'own', value: 'b' },
    ]);
    const set = vi.fn(async (_details: { name?: string }) => {});
    await importFrom(dbPath, 'com', 'pw', set);
    expect(set.mock.calls.map(([details]) => details.name)).toEqual(['own']);
  });

  it('skips partitioned cookies: the target session cannot keep them inside their partition', async () => {
    const dbPath = path.join(makeTempDir(), 'Cookies');
    createSampleChromiumCookieDb(dbPath, [{ host_key: '.example.com', name: 'sid', value: 'top' }]);
    const db = new Database(dbPath);
    db.exec("ALTER TABLE cookies ADD COLUMN top_frame_site_key TEXT NOT NULL DEFAULT ''");
    db.exec(
      "INSERT INTO cookies SELECT host_key, name, 'embedded', encrypted_value, path, expires_utc, is_secure, is_httponly, samesite, 'https://other.test' FROM cookies"
    );
    db.close();
    const set = vi.fn(async (_details: { value?: string }) => {});
    await expect(importFrom(dbPath, 'example.com', 'pw', set)).resolves.toMatchObject({
      imported: 1,
    });
    expect(set.mock.calls.map(([details]) => details.value)).toEqual(['top']);
  });

  it('reports a failure, not "no cookies", when matching cookies cannot be decrypted', async () => {
    const dbPath = path.join(makeTempDir(), 'Cookies');
    const real = deriveChromiumCookieKey('real', 'darwin');
    createSampleChromiumCookieDb(dbPath, [
      { host_key: '.example.com', name: 'sid', encrypted_value: encryptChromiumCookie('v', real) },
    ]);
    await expect(importFrom(dbPath, 'example.com', 'wrong')).resolves.toMatchObject({
      ok: false,
      errorCode: 'decrypt-failed',
      imported: 0,
    });
  });

  it('never imports undecodable bytes as a cookie value', () => {
    const key = deriveChromiumCookieKey('pw', 'darwin');
    const cipher = createCipheriv('aes-128-cbc', key, CHROMIUM_IV);
    const body = Buffer.concat([cipher.update(Buffer.from([0xff, 0xfe, 0x80])), cipher.final()]);
    expect(
      decryptChromiumCookieValue({
        encryptedValue: Buffer.concat([Buffer.from('v10'), body]),
        hostKey: '.example.com',
        key,
      })
    ).toBeNull();
  });
});
