import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { LockServiceChangeResult } from '@shared/computer/remoteScreen';
import { holdFile } from './pipe';

/** 与 native/win-lock-service/src/logic/cli.rs 的退出码一致 */
const REASONS: Readonly<Record<number, 'cancelled' | 'tampered'>> = {
  2: 'cancelled',
  3: 'tampered',
};

export interface LockServiceSetup {
  change(on: boolean): Promise<LockServiceChangeResult>;
}

interface SetupDeps {
  resourcesPath: string;
  appPath: string;
  /** 允许连接服务的程序，也就是正在运行的 EnsoCode */
  client: string;
  run?: (file: string, args: string[]) => Promise<number | string>;
  hold?: (file: string) => Promise<() => void>;
}

function run(file: string, args: string[]): Promise<number | string> {
  return new Promise((resolve) => {
    // 退出码在 error.code 里；没能启动时那里是 'EACCES' 之类的字符串
    execFile(file, args, { windowsHide: true }, (error) => resolve(error ? (error.code ?? 1) : 0));
  });
}

/** 安装包里的 SHA-256 由打包时写进 app.asar；没有它（开发版）就当没带这个组件 */
function expectedHash(appPath: string): string | null {
  try {
    const { sha256 } = JSON.parse(
      readFileSync(join(appPath, 'out/main/lock-service.json'), 'utf8')
    ) as { sha256?: unknown };
    return typeof sha256 === 'string' && /^[0-9a-f]{64}$/.test(sha256) ? sha256 : null;
  } catch {
    return null;
  }
}

export function createLockServiceSetup(deps: SetupDeps): LockServiceSetup | null {
  const exe = join(deps.resourcesPath, 'win-lock-service', 'enso-lock-screen.exe');
  const sha256 = expectedHash(deps.appPath);
  if (!sha256 || !existsSync(exe)) return null;
  const start = deps.run ?? run;
  const hold = deps.hold ?? holdFile;
  let running: Promise<unknown> = Promise.resolve();
  return {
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
