import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { LockServiceChangeResult } from '@shared/computer/remoteScreen';
import { getInstalledServiceExePath, holdFile } from './pipe';

/** 与 native/win-lock-service/src/logic/cli.rs 的退出码一致 */
const REASONS: Readonly<Record<number, 'cancelled' | 'tampered'>> = {
  2: 'cancelled',
  3: 'tampered',
};

export interface LockServiceSetup {
  change(on: boolean): Promise<LockServiceChangeResult>;
  /** 已安装到 Program Files 的服务版本号落后于当前安装包时返回 true（按显式 semver 比对，不受重编时间戳影响） */
  isInstalledOutdated(): Promise<boolean>;
}

interface SetupDeps {
  resourcesPath: string;
  appPath: string;
  /** 允许连接服务的程序，也就是正在运行的 EnsoCode */
  client: string;
  run?: (file: string, args: string[]) => Promise<number | string>;
  hold?: (file: string) => Promise<() => void>;
  resolveInstalledExe?: () => Promise<string | null>;
  readInstalledVersion?: (file: string) => Promise<string | null>;
}

const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)\b/;

function parseSemver(raw: string): [number, number, number] | null {
  const m = raw.trim().match(SEMVER_RE);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

function compareSemver(a: [number, number, number], b: [number, number, number]): number {
  if (a[0] !== b[0]) return a[0] - b[0];
  if (a[1] !== b[1]) return a[1] - b[1];
  return a[2] - b[2];
}

function defaultReadInstalledVersion(file: string): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(file, ['version'], { windowsHide: true, timeout: 3_000 }, (error, stdout) => {
      if (error || typeof stdout !== 'string') {
        resolve(null);
        return;
      }
      resolve(stdout.trim().match(SEMVER_RE)?.[0] ?? null);
    });
  });
}

function run(file: string, args: string[]): Promise<number | string> {
  return new Promise((resolve) => {
    // 退出码在 error.code 里；没能启动时那里是 'EACCES' 之类的字符串
    execFile(file, args, { windowsHide: true }, (error) => resolve(error ? (error.code ?? 1) : 0));
  });
}

/** 安装包里的 SHA-256 与版本号由打包时写进 app.asar；没有哈希（开发版）就当没带这个组件 */
function expectedMeta(
  appPath: string
): { sha256: string; version: [number, number, number] | null } | null {
  try {
    const parsed = JSON.parse(
      readFileSync(join(appPath, 'out/main/lock-service.json'), 'utf8')
    ) as { sha256?: unknown; version?: unknown };
    if (typeof parsed.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(parsed.sha256)) {
      return null;
    }
    const version = typeof parsed.version === 'string' ? parseSemver(parsed.version) : null;
    return { sha256: parsed.sha256, version };
  } catch {
    return null;
  }
}

export function createLockServiceSetup(deps: SetupDeps): LockServiceSetup | null {
  const exe = join(deps.resourcesPath, 'win-lock-service', 'enso-lock-screen.exe');
  const meta = expectedMeta(deps.appPath);
  if (!meta || !existsSync(exe)) return null;
  const { sha256, version: bundledVersion } = meta;
  const start = deps.run ?? run;
  const hold = deps.hold ?? holdFile;
  const resolveInstalled = deps.resolveInstalledExe ?? getInstalledServiceExePath;
  const readVersion = deps.readInstalledVersion ?? defaultReadInstalledVersion;
  let running: Promise<unknown> = Promise.resolve();
  let cachedVersion: {
    path: string;
    mtimeMs: number;
    size: number;
    version: [number, number, number] | null;
  } | null = null;
  return {
    async isInstalledOutdated() {
      if (!bundledVersion) return false;
      const installed = await resolveInstalled().catch(() => null);
      if (!installed) return false;
      try {
        const stat = statSync(installed);
        if (
          cachedVersion &&
          cachedVersion.path === installed &&
          cachedVersion.mtimeMs === stat.mtimeMs &&
          cachedVersion.size === stat.size
        ) {
          return (
            cachedVersion.version !== null &&
            compareSemver(cachedVersion.version, bundledVersion) < 0
          );
        }
        const raw = await readVersion(installed).catch(() => null);
        const actual = raw ? parseSemver(raw) : null;
        cachedVersion = {
          path: installed,
          mtimeMs: stat.mtimeMs,
          size: stat.size,
          version: actual,
        };
        return actual !== null && compareSemver(actual, bundledVersion) < 0;
      } catch {
        return false;
      }
    },
    change(on) {
      const next = running.then(async (): Promise<LockServiceChangeResult> => {
        // 先占住再核对，一直占到装完：核对之后换不掉它
        const release = await hold(exe).catch(() => null);
        if (!release) return { ok: false, reason: 'failed' };
        let code: number | string;
        try {
          if (createHash('sha256').update(readFileSync(exe)).digest('hex') !== sha256) {
            return { ok: false, reason: 'tampered' };
          }
          const args = on ? ['setup-install', sha256, deps.client] : ['setup-uninstall'];
          code = await start(exe, args);
        } catch {
          return { ok: false, reason: 'failed' };
        } finally {
          release();
        }
        if (code === 0) return { ok: true };
        const reason = typeof code === 'string' ? 'blocked' : (REASONS[code] ?? 'failed');
        console.warn(`[remote-screen] lock screen service setup: ${reason} (${code})`);
        return { ok: false, reason };
      });
      running = next;
      return next;
    },
  };
}
