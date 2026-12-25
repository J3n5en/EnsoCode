import { execFile } from 'node:child_process';
import { createDecipheriv, createHash, pbkdf2Sync } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type {
  BrowserCookieImportErrorCode,
  BrowserCookieImportRequest,
  BrowserCookieImportResult,
  LocalBrowserCookieSource,
  LocalBrowserKind,
} from '@shared/types/browser';
import type Database from 'better-sqlite3';

export interface ElectronCookieSetDetails {
  url: string;
  name?: string;
  value?: string;
  domain?: string;
  path?: string;
  secure?: boolean;
  httpOnly?: boolean;
  expirationDate?: number;
  sameSite?: 'unspecified' | 'no_restriction' | 'lax' | 'strict';
}

const execFileAsync = promisify(execFile);

/** Chromium AES-128-CBC 固定 16 字节空格 IV */
const CHROMIUM_CBC_IV = Buffer.alloc(16, 0x20);
const CHROMIUM_PBKDF2_SALT = 'saltysalt';
const CHROMIUM_MAC_ITERATIONS = 1003;
const CHROMIUM_LINUX_ITERATIONS = 1;
const CHROMIUM_KEY_LENGTH = 16;
const CHROMIUM_LINUX_V10_PASSWORD = 'peanuts';
/** Chromium WebKit 时间戳起点（1601-01-01）到 Unix 起点（1970-01-01）的秒偏移 */
const WINDOWS_TO_UNIX_EPOCH_SECONDS = 11_644_473_600n;
/** macOS CFAbsoluteTime 起点（2001-01-01）到 Unix 起点（1970-01-01）的秒偏移 */
const MAC_EPOCH_OFFSET_SECONDS = 978_307_200;
/** macOS Chrome 130+ 将 SHA-256(host_key) 作为 32 字节前缀拼在加密明文开头 */
const CHROME_130_HOST_HASH_BYTES = 32;
const CHROME_130_META_VERSION = 24;
/** 系统钥匙串授权框要等用户输密码；超时按没授权处理 */
const KEYCHAIN_PROMPT_TIMEOUT_MS = 120_000;

let BetterSqlite3: typeof Database | undefined;
function loadBetterSqlite3(): typeof Database {
  BetterSqlite3 ??= createRequire(import.meta.url)('better-sqlite3') as typeof Database;
  return BetterSqlite3;
}

export interface BrowserCookieSessionLike {
  cookies: {
    set(details: ElectronCookieSetDetails): Promise<void>;
    flushStore?: () => Promise<void>;
  };
}

export interface RawChromiumCookieRow {
  host_key: string;
  name: string;
  value: string;
  encrypted_value: Buffer | Uint8Array | null;
  path: string;
  expires_utc: number | bigint;
  is_secure: number;
  is_httponly: number;
  samesite: number | null;
}

export interface DecryptedCookieRecord {
  domain: string;
  name: string;
  value: string;
  path: string;
  expirationDate?: number;
  secure: boolean;
  httpOnly: boolean;
  sameSite: 'unspecified' | 'no_restriction' | 'lax' | 'strict';
}

interface ChromiumBrowserSpec {
  browser: Exclude<LocalBrowserKind, 'safari'>;
  label: string;
  darwinRel?: string;
  linuxRel?: string;
  winRel?: string;
  keychainEntries?: Array<{ service: string; account?: string }>;
}

const CHROMIUM_BROWSER_SPECS: readonly ChromiumBrowserSpec[] = [
  {
    browser: 'chrome',
    label: 'Google Chrome',
    darwinRel: 'Google/Chrome',
    linuxRel: 'google-chrome',
    winRel: 'Google/Chrome/User Data',
    keychainEntries: [{ service: 'Chrome Safe Storage', account: 'Chrome' }],
  },
  {
    browser: 'chrome-beta',
    label: 'Google Chrome Beta',
    darwinRel: 'Google/Chrome Beta',
    linuxRel: 'google-chrome-beta',
    winRel: 'Google/Chrome Beta/User Data',
    keychainEntries: [
      { service: 'Chrome Beta Safe Storage', account: 'Chrome Beta' },
      { service: 'Chrome Safe Storage', account: 'Chrome' },
    ],
  },
  {
    browser: 'chrome-canary',
    label: 'Google Chrome Canary',
    darwinRel: 'Google/Chrome Canary',
    linuxRel: 'google-chrome-unstable',
    winRel: 'Google/Chrome SxS/User Data',
    keychainEntries: [
      { service: 'Chrome Canary Safe Storage', account: 'Chrome Canary' },
      { service: 'Chrome Safe Storage', account: 'Chrome' },
    ],
  },
  {
    browser: 'edge',
    label: 'Microsoft Edge',
    darwinRel: 'Microsoft Edge',
    linuxRel: 'microsoft-edge',
    winRel: 'Microsoft/Edge/User Data',
    keychainEntries: [{ service: 'Microsoft Edge Safe Storage', account: 'Microsoft Edge' }],
  },
  {
    browser: 'brave',
    label: 'Brave',
    darwinRel: 'BraveSoftware/Brave-Browser',
    linuxRel: 'BraveSoftware/Brave-Browser',
    winRel: 'BraveSoftware/Brave-Browser/User Data',
    keychainEntries: [{ service: 'Brave Safe Storage', account: 'Brave' }],
  },
  {
    browser: 'arc',
    label: 'Arc',
    darwinRel: 'Arc/User Data',
    winRel: 'Arc/User Data',
    keychainEntries: [{ service: 'Arc Safe Storage', account: 'Arc' }],
  },
  {
    browser: 'chromium',
    label: 'Chromium',
    darwinRel: 'Chromium',
    linuxRel: 'chromium',
    winRel: 'Chromium/User Data',
    keychainEntries: [{ service: 'Chromium Safe Storage', account: 'Chromium' }],
  },
];

export class CookieImportError extends Error {
  readonly code: BrowserCookieImportErrorCode;

  constructor(code: BrowserCookieImportErrorCode, message: string) {
    super(message);
    this.name = 'CookieImportError';
    this.code = code;
  }
}

/**
 * 归一化目标域名：接受完整 http(s) URL 或裸域名（允许带前导点与端口）。
 * 拒绝非 http(s) 协议、空串、含非法字符的字符串。
 */
export function normalizeCookieDomain(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  let hostname = trimmed;
  if (trimmed.includes('://')) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      return null;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    hostname = parsed.hostname;
  } else {
    if (/[/?#\s]/.test(trimmed)) return null;
    // 只剥离纯数字端口；非数字冒号（如 about:blank / javascript:...）按非法协议拒绝
    const colonIdx = trimmed.indexOf(':');
    if (colonIdx !== -1) {
      const portPart = trimmed.slice(colonIdx + 1);
      if (!/^\d+$/.test(portPart)) return null;
      hostname = trimmed.slice(0, colonIdx);
    }
  }

  const cleaned = hostname.replace(/^\.+|\.+$/g, '').toLowerCase();
  if (!cleaned || cleaned.length > 253) return null;
  if (!/^[a-z0-9.-]+$/.test(cleaned)) return null;
  if (cleaned.includes('..')) return null;
  return cleaned;
}

/**
 * 判断一条 cookie 的 host_key 是否命中目标域名：
 * - 精确匹配（example.com === example.com）
 * - 目标的子域命中父域 cookie（target=app.example.com 命中 .example.com；单段 TLD 如 .com 永不匹配）。
 *   不带前导点的 host_key 是 host-only，浏览器不会把它发给子域，不算命中
 * - includeSubdomains=true 时，命中目标的子域 cookie（target=example.com 命中 api.example.com；
 *   单段目标如 com 不展开，否则会带走整个顶级域）
 */
export function matchesCookieDomain(
  hostKey: string,
  targetDomain: string,
  includeSubdomains = true
): boolean {
  const cookieHost = hostKey
    .trim()
    .replace(/^\.+|\.+$/g, '')
    .toLowerCase();
  const target = targetDomain
    .trim()
    .replace(/^\.+|\.+$/g, '')
    .toLowerCase();
  if (!cookieHost || !target) return false;
  if (cookieHost === target) return true;
  const isDomainCookie = hostKey.trim().startsWith('.');
  if (isDomainCookie && cookieHost.includes('.') && target.endsWith(`.${cookieHost}`)) return true;
  if (includeSubdomains && target.includes('.') && cookieHost.endsWith(`.${target}`)) return true;
  return false;
}

export function deriveChromiumCookieKey(password: string, platform: NodeJS.Platform): Buffer {
  const iterations = platform === 'darwin' ? CHROMIUM_MAC_ITERATIONS : CHROMIUM_LINUX_ITERATIONS;
  return pbkdf2Sync(password, CHROMIUM_PBKDF2_SALT, iterations, CHROMIUM_KEY_LENGTH, 'sha1');
}

/**
 * 解密 Chromium v10 / v11 AES-128-CBC cookie 值。
 * 自动处理 macOS Chrome 130+ (DB version >= 24) 在明文头部追加的 32 字节 SHA-256(host_key) 前缀。
 */
export function decryptChromiumCookieValue(input: {
  value?: string | null;
  encryptedValue?: Buffer | Uint8Array | null;
  hostKey: string;
  key: Buffer;
  dbVersion?: number;
}): string | null {
  const rawBuf = input.encryptedValue ? Buffer.from(input.encryptedValue) : null;
  if (!rawBuf || rawBuf.length === 0) {
    return typeof input.value === 'string' && input.value.length > 0 ? input.value : null;
  }

  if (rawBuf.length <= 3) return null;
  const prefix = rawBuf.subarray(0, 3).toString('ascii');
  if (prefix !== 'v10' && prefix !== 'v11') {
    // 非 v10/v11（例如 Windows v20 App-Bound 或明文），回退到明文 value 字段
    return typeof input.value === 'string' && input.value.length > 0 ? input.value : null;
  }

  const ciphertext = rawBuf.subarray(3);
  if (ciphertext.length === 0 || ciphertext.length % 16 !== 0) return null;

  try {
    const decipher = createDecipheriv('aes-128-cbc', input.key, CHROMIUM_CBC_IV);
    let decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);

    // Chrome 130+ 在 macOS 上将 SHA-256(host_key) 拼在明文前 32 字节
    if (decrypted.length >= CHROME_130_HOST_HASH_BYTES) {
      const hostHash = createHash('sha256').update(input.hostKey, 'utf8').digest();
      const head = decrypted.subarray(0, CHROME_130_HOST_HASH_BYTES);
      if (head.equals(hostHash)) {
        decrypted = decrypted.subarray(CHROME_130_HOST_HASH_BYTES);
      } else if (
        typeof input.dbVersion === 'number' &&
        input.dbVersion >= CHROME_130_META_VERSION
      ) {
        // 兼容 host_key 规范化差异（例如带/不带前导点）
        const altHost = input.hostKey.startsWith('.')
          ? input.hostKey.slice(1)
          : `.${input.hostKey}`;
        const altHash = createHash('sha256').update(altHost, 'utf8').digest();
        if (head.equals(altHash)) {
          decrypted = decrypted.subarray(CHROME_130_HOST_HASH_BYTES);
        }
      }
    }

    // 口令不对时填充偶尔也能对上：解出来的不是合法文本就当没解开，别把乱码写进会话
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(decrypted);
  } catch {
    return null;
  }
}

export function chromiumExpiresUtcToUnixSeconds(expiresUtc: number | bigint): number | undefined {
  let raw: bigint;
  try {
    raw = typeof expiresUtc === 'bigint' ? expiresUtc : BigInt(Math.trunc(expiresUtc));
  } catch {
    return undefined;
  }
  if (raw <= 0n) return undefined;
  const unixSeconds = raw / 1_000_000n - WINDOWS_TO_UNIX_EPOCH_SECONDS;
  if (unixSeconds <= 0n) return undefined;
  const asNum = Number(unixSeconds);
  return Number.isFinite(asNum) ? asNum : undefined;
}

export function mapChromiumSameSite(
  raw: number | null | undefined
): 'unspecified' | 'no_restriction' | 'lax' | 'strict' {
  switch (raw) {
    case 0:
      return 'no_restriction';
    case 1:
      return 'lax';
    case 2:
      return 'strict';
    default:
      return 'unspecified';
  }
}

export function toElectronCookieDetails(cookie: DecryptedCookieRecord): ElectronCookieSetDetails {
  const cleanHost = cookie.domain.replace(/^\.+/, '');
  const cookiePath = cookie.path?.startsWith('/') ? cookie.path : '/';
  const isHostPrefix = cookie.name.startsWith('__Host-');
  const secure = cookie.secure || isHostPrefix || cookie.name.startsWith('__Secure-');
  const url = `${secure ? 'https' : 'http'}://${cleanHost}${cookiePath}`;

  const details: ElectronCookieSetDetails = {
    url,
    name: cookie.name,
    value: cookie.value,
    path: isHostPrefix ? '/' : cookiePath,
    secure,
    httpOnly: cookie.httpOnly,
    sameSite: cookie.sameSite,
  };
  // Electron 会给显式 domain 补上前导点：host-only 与 __Host- cookie 带上它就会扩散到所有子域
  if (!isHostPrefix && cookie.domain.startsWith('.')) details.domain = cookie.domain;
  if (cookie.expirationDate !== undefined) {
    details.expirationDate = cookie.expirationDate;
  }
  return details;
}

function discoverChromiumProfiles(
  spec: ChromiumBrowserSpec,
  userDataDir: string
): LocalBrowserCookieSource[] {
  if (!fs.existsSync(userDataDir)) return [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(userDataDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const profileNames = entries
    .filter(
      (entry) =>
        entry.isDirectory() && (entry.name === 'Default' || /^Profile \d+$/.test(entry.name))
    )
    .map((entry) => entry.name)
    .sort((a, b) => {
      if (a === 'Default') return -1;
      if (b === 'Default') return 1;
      return a.localeCompare(b, undefined, { numeric: true });
    });

  const sources: LocalBrowserCookieSource[] = [];
  for (const profile of profileNames) {
    const profileDir = path.join(userDataDir, profile);
    const networkDb = path.join(profileDir, 'Network', 'Cookies');
    const legacyDb = path.join(profileDir, 'Cookies');
    const cookieDbPath = fs.existsSync(networkDb)
      ? networkDb
      : fs.existsSync(legacyDb)
        ? legacyDb
        : null;
    if (!cookieDbPath) continue;
    sources.push({
      id: `${spec.browser}:${profile}`,
      browser: spec.browser,
      browserLabel: spec.label,
      profile,
      cookieDbPath,
    });
  }
  return sources;
}

export function discoverLocalBrowserCookieSources(options?: {
  platform?: NodeJS.Platform;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
}): LocalBrowserCookieSource[] {
  const platform = options?.platform ?? process.platform;
  const homeDir = options?.homeDir ?? os.homedir();
  const env = options?.env ?? process.env;
  const sources: LocalBrowserCookieSource[] = [];

  for (const spec of CHROMIUM_BROWSER_SPECS) {
    let userDataDir: string | null = null;
    if (platform === 'darwin' && spec.darwinRel) {
      userDataDir = path.join(homeDir, 'Library', 'Application Support', spec.darwinRel);
    } else if (platform === 'linux' && spec.linuxRel) {
      const configRoot = env.XDG_CONFIG_HOME || path.join(homeDir, '.config');
      userDataDir = path.join(configRoot, spec.linuxRel);
    } else if (platform === 'win32' && spec.winRel) {
      const localAppData = env.LOCALAPPDATA || path.join(homeDir, 'AppData', 'Local');
      userDataDir = path.join(localAppData, spec.winRel);
    }
    if (!userDataDir) continue;
    sources.push(...discoverChromiumProfiles(spec, userDataDir));
  }

  if (platform === 'darwin') {
    const safariPaths = [
      path.join(
        homeDir,
        'Library',
        'Containers',
        'com.apple.Safari',
        'Data',
        'Library',
        'Cookies',
        'Cookies.binarycookies'
      ),
      path.join(homeDir, 'Library', 'Cookies', 'Cookies.binarycookies'),
    ];
    for (const safariPath of safariPaths) {
      if (fs.existsSync(safariPath)) {
        sources.push({
          id: 'safari:Default',
          browser: 'safari',
          browserLabel: 'Safari',
          profile: 'Default',
          cookieDbPath: safariPath,
        });
        break;
      }
    }
  }

  return sources;
}

/**
 * 复制目标 SQLite Cookie 库（含 -wal / -shm 旁路文件）到隔离临时目录后只读打开，
 * 避免锁住正在运行的浏览器数据库，且在 finally 中彻底删除临时副本。
 */
export function readChromiumCookiesViaTempCopy(cookieDbPath: string): {
  rows: RawChromiumCookieRow[];
  dbVersion: number;
} {
  if (!fs.existsSync(cookieDbPath)) {
    throw new CookieImportError('profile-not-found', 'Browser cookie database not found.');
  }

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'enso-cookies-'));
  const tempDbPath = path.join(tempDir, 'Cookies');
  let db: Database.Database | null = null;

  try {
    try {
      fs.copyFileSync(cookieDbPath, tempDbPath);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === 'EBUSY') {
        throw new CookieImportError('db-locked', 'Browser cookie database is locked.');
      }
      throw new CookieImportError('db-unreadable', 'Could not read browser cookie database.');
    }

    for (const suffix of ['-wal', '-shm']) {
      const sidecar = `${cookieDbPath}${suffix}`;
      if (fs.existsSync(sidecar)) {
        try {
          fs.copyFileSync(sidecar, `${tempDbPath}${suffix}`);
        } catch {
          // 旁路文件复制失败不阻断主库读取
        }
      }
    }

    try {
      const DatabaseCtor = loadBetterSqlite3();
      db = new DatabaseCtor(tempDbPath, { readonly: true, fileMustExist: true });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (/SQLITE_BUSY|SQLITE_LOCKED|database is locked/i.test(msg)) {
        throw new CookieImportError('db-locked', 'Browser cookie database is locked.');
      }
      throw new CookieImportError('db-unreadable', 'Failed to open browser cookie database.');
    }

    let dbVersion = 0;
    try {
      const metaRow = db.prepare("SELECT value FROM meta WHERE key = 'version'").get() as
        | { value?: string | number }
        | undefined;
      if (metaRow?.value !== undefined) {
        const parsed = Number(metaRow.value);
        if (Number.isFinite(parsed)) dbVersion = parsed;
      }
    } catch {
      // 某些精简数据库无 meta 表
    }

    const columns = new Set(
      (db.prepare('PRAGMA table_info(cookies)').all() as Array<{ name?: string }>).map(
        (c) => c.name ?? ''
      )
    );
    if (!columns.has('host_key') || !columns.has('name')) {
      throw new CookieImportError('db-unreadable', 'Unexpected browser cookie schema.');
    }

    const hasSameSite = columns.has('samesite');
    // 分区 cookie（CHIPS）只属于某个顶层站点；Electron 写不了分区键，导入会变成全站可用并覆盖同名项
    const sql = `SELECT host_key, name, value, encrypted_value, path, expires_utc, is_secure, is_httponly, ${
      hasSameSite ? 'samesite' : '-1 AS samesite'
    } FROM cookies${columns.has('top_frame_site_key') ? " WHERE top_frame_site_key = ''" : ''}`;

    const rows = db.prepare(sql).all() as RawChromiumCookieRow[];
    return { rows, dbVersion };
  } finally {
    try {
      db?.close();
    } catch {}
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {}
  }
}

function readNullTerminatedAscii(buf: Buffer, offset: number, limit: number): string {
  if (offset < 0 || offset >= limit) return '';
  let end = offset;
  while (end < limit && buf[end] !== 0) end += 1;
  return buf.subarray(offset, end).toString('utf8');
}

/**
 * 解析 macOS Safari `Cookies.binarycookies` 二进制格式。
 */
export function parseSafariBinaryCookies(buffer: Buffer): DecryptedCookieRecord[] {
  if (buffer.length < 8 || buffer.subarray(0, 4).toString('ascii') !== 'cook') {
    throw new CookieImportError('safari-unreadable', 'Invalid Safari binarycookies format.');
  }

  const pageCount = buffer.readUInt32BE(4);
  const headerEnd = 8 + pageCount * 4;
  if (headerEnd > buffer.length) {
    throw new CookieImportError('safari-unreadable', 'Truncated Safari binarycookies header.');
  }

  const pageSizes: number[] = [];
  for (let i = 0; i < pageCount; i += 1) {
    pageSizes.push(buffer.readUInt32BE(8 + i * 4));
  }

  const results: DecryptedCookieRecord[] = [];
  let pageStart = headerEnd;
  for (const pageSize of pageSizes) {
    const pageEnd = pageStart + pageSize;
    if (pageSize < 8 || pageEnd > buffer.length) break;
    const page = buffer.subarray(pageStart, pageEnd);
    pageStart = pageEnd;

    // 每页以大端 0x00000100 开头，后接小端 cookie 数量
    if (page.readUInt32BE(0) !== 0x00000100) continue;
    const cookieCount = page.readUInt32LE(4);
    if (8 + cookieCount * 4 > page.length) continue;

    for (let i = 0; i < cookieCount; i += 1) {
      const cookieOffset = page.readUInt32LE(8 + i * 4);
      if (cookieOffset + 56 > page.length) continue;
      const cookieSize = page.readUInt32LE(cookieOffset);
      const cookieEnd = Math.min(page.length, cookieOffset + cookieSize);
      if (cookieSize < 56 || cookieEnd <= cookieOffset + 56) continue;

      const flags = page.readUInt32LE(cookieOffset + 8);
      const urlOffset = page.readUInt32LE(cookieOffset + 16);
      const nameOffset = page.readUInt32LE(cookieOffset + 20);
      const pathOffset = page.readUInt32LE(cookieOffset + 24);
      const valueOffset = page.readUInt32LE(cookieOffset + 28);
      const expirationMac = page.readDoubleLE(cookieOffset + 40);

      const domain = readNullTerminatedAscii(page, cookieOffset + urlOffset, cookieEnd);
      const name = readNullTerminatedAscii(page, cookieOffset + nameOffset, cookieEnd);
      const cookiePath = readNullTerminatedAscii(page, cookieOffset + pathOffset, cookieEnd) || '/';
      const value = readNullTerminatedAscii(page, cookieOffset + valueOffset, cookieEnd);
      if (!domain || !name) continue;

      const expirationDate =
        Number.isFinite(expirationMac) && expirationMac > 0
          ? Math.floor(expirationMac + MAC_EPOCH_OFFSET_SECONDS)
          : undefined;

      results.push({
        domain,
        name,
        value,
        path: cookiePath,
        expirationDate,
        secure: (flags & 1) !== 0,
        httpOnly: (flags & 4) !== 0,
        sameSite: 'unspecified',
      });
    }
  }
  return results;
}

export type KeychainPasswordReader = (
  browser: Exclude<LocalBrowserKind, 'safari'>
) => Promise<string>;

async function defaultReadMacKeychainPassword(
  browser: Exclude<LocalBrowserKind, 'safari'>
): Promise<string> {
  const spec = CHROMIUM_BROWSER_SPECS.find((entry) => entry.browser === browser);
  const entries = spec?.keychainEntries ?? [];
  if (entries.length === 0) {
    throw new CookieImportError('unsupported-browser', `Unsupported browser: ${browser}`);
  }

  for (const entry of entries) {
    const argVariants = entry.account
      ? [
          ['find-generic-password', '-w', '-s', entry.service, '-a', entry.account],
          ['find-generic-password', '-w', '-s', entry.service],
        ]
      : [['find-generic-password', '-w', '-s', entry.service]];

    for (const args of argVariants) {
      try {
        const { stdout } = await execFileAsync('/usr/bin/security', args, {
          timeout: KEYCHAIN_PROMPT_TIMEOUT_MS,
        });
        const secret = stdout.replace(/\r?\n$/, '');
        if (secret.length > 0) return secret;
      } catch (error) {
        const err = error as { stderr?: string; code?: number | string; killed?: boolean };
        const stderr = typeof err.stderr === 'string' ? err.stderr : '';
        if (err.code === 'ENOENT') {
          throw new CookieImportError(
            'keychain-unavailable',
            'macOS Keychain CLI (security) is unavailable.'
          );
        }
        // 拒绝或没应答就停：继续试下一条只会再弹一次授权框
        if (
          err.killed === true ||
          /denied|not allowed|canceled|cancelled|authorization/i.test(stderr) ||
          err.code === 128 ||
          err.code === 36 ||
          err.code === 51
        ) {
          throw new CookieImportError(
            'keychain-denied',
            'Keychain permission was denied when reading browser safe storage.'
          );
        }
      }
    }
  }

  throw new CookieImportError(
    'keychain-unavailable',
    'Could not find browser safe storage password in Keychain.'
  );
}

export interface CookieImportDeps {
  platform?: NodeJS.Platform;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  discoverSources?: () => LocalBrowserCookieSource[];
  readKeychainPassword?: KeychainPasswordReader;
  nowSeconds?: () => number;
}

function failResult(
  domain: string,
  browser: string,
  errorCode: BrowserCookieImportErrorCode,
  error: string,
  profile?: string
): BrowserCookieImportResult {
  return {
    ok: false,
    imported: 0,
    skipped: 0,
    browser,
    ...(profile ? { profile } : {}),
    domain,
    errorCode,
    error,
  };
}

/**
 * 从本机已安装浏览器按需导入目标域名（及子域）Cookie 到 EnsoCode 内嵌浏览器 session。
 * 绝不记录密钥、Keychain 口令或解密后的 cookie 值。
 */
export async function importDomainCookies(
  targetSession: BrowserCookieSessionLike,
  request: BrowserCookieImportRequest,
  deps: CookieImportDeps = {}
): Promise<BrowserCookieImportResult> {
  const platform = deps.platform ?? process.platform;
  const normalizedDomain = normalizeCookieDomain(request.domain);
  if (!normalizedDomain) {
    return failResult(
      request.domain,
      request.browser ?? '',
      'invalid-domain',
      'Target domain must be a valid HTTP(S) hostname.'
    );
  }

  const sources = deps.discoverSources
    ? deps.discoverSources()
    : discoverLocalBrowserCookieSources({
        platform,
        homeDir: deps.homeDir,
        env: deps.env,
      });

  let source: LocalBrowserCookieSource | undefined;
  if (request.sourceId) {
    source = sources.find((s) => s.id === request.sourceId);
  } else if (request.browser) {
    const byBrowser = sources.filter((s) => s.browser === request.browser);
    source = request.profile
      ? byBrowser.find((s) => s.profile === request.profile)
      : (byBrowser.find((s) => s.profile === 'Default') ?? byBrowser[0]);
  } else {
    source = sources[0];
  }

  if (!source) {
    return failResult(
      normalizedDomain,
      request.browser ?? '',
      request.sourceId || request.profile ? 'profile-not-found' : 'browser-not-found',
      'No matching local browser profile was found.',
      request.profile
    );
  }

  const includeSubdomains = request.includeSubdomains !== false;
  const nowSec = deps.nowSeconds ? deps.nowSeconds() : Math.floor(Date.now() / 1000);

  let decryptedRecords: DecryptedCookieRecord[] = [];
  let preSkipped = 0;
  let undecryptable = 0;

  try {
    if (source.browser === 'safari') {
      if (platform !== 'darwin') {
        return failResult(
          normalizedDomain,
          source.browserLabel,
          'unsupported-os',
          'Safari cookie import is only supported on macOS.',
          source.profile
        );
      }
      let rawBuffer: Buffer;
      try {
        rawBuffer = fs.readFileSync(source.cookieDbPath);
      } catch {
        return failResult(
          normalizedDomain,
          source.browserLabel,
          'safari-unreadable',
          'Safari cookies could not be read (Full Disk Access may be required).',
          source.profile
        );
      }
      decryptedRecords = parseSafariBinaryCookies(rawBuffer).filter((rec) =>
        matchesCookieDomain(rec.domain, normalizedDomain, includeSubdomains)
      );
    } else {
      const { rows, dbVersion } = readChromiumCookiesViaTempCopy(source.cookieDbPath);
      const matchingRows = rows.filter((row) =>
        matchesCookieDomain(row.host_key, normalizedDomain, includeSubdomains)
      );

      if (matchingRows.length > 0) {
        const needsDecryption = matchingRows.some(
          (row) => row.encrypted_value && row.encrypted_value.length > 0
        );
        let key: Buffer | null = null;
        if (needsDecryption) {
          if (platform === 'darwin') {
            const readPassword = deps.readKeychainPassword ?? defaultReadMacKeychainPassword;
            const password = await readPassword(source.browser);
            key = deriveChromiumCookieKey(password, 'darwin');
          } else if (platform === 'linux') {
            const hasV11 = matchingRows.some(
              (row) =>
                row.encrypted_value &&
                Buffer.from(row.encrypted_value).subarray(0, 3).toString('ascii') === 'v11'
            );
            if (hasV11 && deps.readKeychainPassword) {
              const password = await deps.readKeychainPassword(source.browser);
              key = deriveChromiumCookieKey(password, 'linux');
            } else {
              key = deriveChromiumCookieKey(CHROMIUM_LINUX_V10_PASSWORD, 'linux');
            }
          } else {
            // Windows / 其他平台无原生 DPAPI 解密器时仅允许明文 cookie；全加密则返回结构化错误
            const hasAnyPlaintext = matchingRows.some(
              (row) => typeof row.value === 'string' && row.value.length > 0
            );
            if (!hasAnyPlaintext) {
              return failResult(
                normalizedDomain,
                source.browserLabel,
                'unsupported-os',
                `Encrypted cookie decryption is not supported on ${platform}.`,
                source.profile
              );
            }
          }
        }

        for (const row of matchingRows) {
          const expirationDate = chromiumExpiresUtcToUnixSeconds(row.expires_utc);
          if (expirationDate !== undefined && expirationDate <= nowSec) {
            preSkipped += 1;
            continue;
          }

          let cookieValue: string | null = null;
          if (row.encrypted_value && row.encrypted_value.length > 0) {
            if (key) {
              cookieValue = decryptChromiumCookieValue({
                value: row.value,
                encryptedValue: row.encrypted_value,
                hostKey: row.host_key,
                key,
                dbVersion,
              });
            } else if (row.value) {
              cookieValue = row.value;
            }
          } else if (typeof row.value === 'string') {
            cookieValue = row.value;
          }

          if (cookieValue === null) {
            preSkipped += 1;
            undecryptable += 1;
            continue;
          }

          decryptedRecords.push({
            domain: row.host_key,
            name: row.name,
            value: cookieValue,
            path: row.path || '/',
            expirationDate,
            secure: Boolean(row.is_secure),
            httpOnly: Boolean(row.is_httponly),
            sameSite: mapChromiumSameSite(row.samesite),
          });
        }
      }
    }
  } catch (error) {
    if (error instanceof CookieImportError) {
      return failResult(
        normalizedDomain,
        source.browserLabel,
        error.code,
        error.message,
        source.profile
      );
    }
    return failResult(
      normalizedDomain,
      source.browserLabel,
      'decrypt-failed',
      'Failed to import cookies from local browser.',
      source.profile
    );
  }

  let imported = 0;
  let skipped = preSkipped;
  for (const record of decryptedRecords) {
    if (record.expirationDate !== undefined && record.expirationDate <= nowSec) {
      skipped += 1;
      continue;
    }
    try {
      await targetSession.cookies.set(toElectronCookieDetails(record));
      imported += 1;
    } catch {
      skipped += 1;
    }
  }

  if (imported === 0 && undecryptable > 0) {
    return {
      ...failResult(
        normalizedDomain,
        source.browserLabel,
        'decrypt-failed',
        'Cookies were found but could not be decrypted.',
        source.profile
      ),
      skipped,
    };
  }
  if (imported > 0) {
    await targetSession.cookies.flushStore?.().catch(() => {});
  }

  return {
    ok: true,
    imported,
    skipped,
    browser: source.browserLabel,
    profile: source.profile,
    domain: normalizedDomain,
  };
}
