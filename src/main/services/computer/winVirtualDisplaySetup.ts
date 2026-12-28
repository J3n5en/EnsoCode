import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type {
  VirtualDisplayDriverChangeResult,
  VirtualDisplayDriverStatus,
} from '@shared/computer/remoteScreen';

export const SUDOVDA_VDISPLAY_URL =
  'https://github.com/Zayrick/sunshine-vdisplay/releases/download/v0.1.0/vdisplay-v0.1.0-windows-x64.zip';
export const SUDOVDA_VDISPLAY_ZIP_SHA256 =
  '638579cecdf4675f5eb956e1ca5962a32eb747181b9303ead5b6041dfb1272e5';

const DOWNLOAD_TIMEOUT_MS = 60_000;
const STATUS_SETTLE_ATTEMPTS = 30;
const STATUS_SETTLE_INTERVAL_MS = 250;
const LOG_TAIL_BYTES = 8192;

export interface RunCommandResult {
  code: number | string;
  stdout: string;
  stderr: string;
}

export interface WinVirtualDisplaySetupDeps {
  platform?: NodeJS.Platform;
  arch?: string;
  cacheDir: string;
  expectedSha256?: string;
  isDriverReady: () => boolean | null;
  downloadZip?: (url: string) => Promise<Buffer>;
  extractZip?: (zipPath: string, destDir: string) => Promise<boolean>;
  runExe?: (exePath: string, args: string[]) => Promise<RunCommandResult>;
  sleep?: (ms: number) => Promise<void>;
}

export interface WinVirtualDisplaySetup {
  status(): VirtualDisplayDriverStatus;
  change(on: boolean): Promise<VirtualDisplayDriverChangeResult>;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function defaultDownloadZip(url: string): Promise<Buffer> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DOWNLOAD_TIMEOUT_MS);
  try {
    const res = await fetch(url, { redirect: 'follow', signal: controller.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return Buffer.from(await res.arrayBuffer());
  } finally {
    clearTimeout(timer);
  }
}

function runQuietly(file: string, args: string[], timeout: number): Promise<boolean> {
  return new Promise((resolve) => {
    execFile(file, args, { windowsHide: true, timeout }, (err) => resolve(!err));
  });
}

async function defaultExtractZip(zipPath: string, destDir: string): Promise<boolean> {
  // Windows 10 1803+/11 ships bsdtar; try it first so extraction does not depend on PowerShell policies.
  if (await runQuietly('tar.exe', ['-xf', zipPath, '-C', destDir], 30_000)) return true;
  const safeZip = zipPath.replace(/'/g, "''");
  const safeDest = destDir.replace(/'/g, "''");
  return runQuietly(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      `Expand-Archive -LiteralPath '${safeZip}' -DestinationPath '${safeDest}' -Force`,
    ],
    30_000
  );
}

function defaultRunExe(exePath: string, args: string[]): Promise<RunCommandResult> {
  return new Promise((resolve) => {
    execFile(exePath, args, { windowsHide: true, timeout: 120_000 }, (err, stdout, stderr) => {
      resolve({
        code: err ? (err.code ?? 1) : 0,
        stdout: typeof stdout === 'string' ? stdout : '',
        stderr: typeof stderr === 'string' ? stderr : '',
      });
    });
  });
}

interface LogSnapshot {
  sizes: Array<{ path: string; size: number | null }>;
}

function logPaths(exePath: string): string[] {
  return [join(dirname(exePath), 'vdisplay.log'), join(tmpdir(), 'vdisplay.log')];
}

function snapshotLog(exePath: string): LogSnapshot {
  return {
    sizes: logPaths(exePath).map((path) => {
      try {
        return { path, size: statSync(path).size };
      } catch {
        return { path, size: null };
      }
    }),
  };
}

function readLogDelta(exePath: string, snapshot: LogSnapshot): string {
  const chunks: string[] = [];
  for (const path of logPaths(exePath)) {
    const previousSize = snapshot.sizes.find((entry) => entry.path === path)?.size ?? null;
    let data: Buffer;
    try {
      data = readFileSync(path);
    } catch {
      continue;
    }
    const appended =
      previousSize !== null && data.length >= previousSize ? data.subarray(previousSize) : data;
    if (appended.length === 0) continue;
    chunks.push(appended.subarray(Math.max(0, appended.length - LOG_TAIL_BYTES)).toString('utf8'));
  }
  return chunks.join('\n');
}

function sha256Hex(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

function classifyFailure(output: string): 'cancelled' | 'reboot-required' | 'failed' {
  if (/0x800704c7|cancel(?:l)?ed|operation was canceled|取消/i.test(output)) {
    return 'cancelled';
  }
  if (/reboot|did not appear|device did not appear|重启/i.test(output)) {
    return 'reboot-required';
  }
  return 'failed';
}

/**
 * Windows x64 SudoVDA 专属虚拟屏驱动管理器：
 * 按需下载并校验固定 SHA-256 的独立安装工具（vdisplay.exe），
 * 由系统 UAC 提权执行 `install-driver` / `uninstall-driver`，不在主安装包静默写入自签名根证书。
 */
export function createWinVirtualDisplaySetup(
  deps: WinVirtualDisplaySetupDeps
): WinVirtualDisplaySetup {
  const platform = deps.platform ?? process.platform;
  const arch = deps.arch ?? process.arch;
  const supported = platform === 'win32' && arch === 'x64';
  const expectedSha256 = deps.expectedSha256 ?? SUDOVDA_VDISPLAY_ZIP_SHA256;
  const downloadZip = deps.downloadZip ?? defaultDownloadZip;
  const extractZip = deps.extractZip ?? defaultExtractZip;
  const runExe = deps.runExe ?? defaultRunExe;
  const sleep = deps.sleep ?? defaultSleep;

  let tail: Promise<unknown> = Promise.resolve();

  const probeDriverReady = (): boolean | null => {
    try {
      return deps.isDriverReady();
    } catch (error) {
      console.warn('[remote-screen] SudoVDA driver readiness check failed', error);
      return null;
    }
  };

  const ensureHelperExe = async (): Promise<
    | { ok: true; exePath: string }
    | { ok: false; reason: 'download-failed' | 'tampered' | 'extract-failed' | 'failed' }
  > => {
    try {
      mkdirSync(deps.cacheDir, { recursive: true });
      const zipPath = join(deps.cacheDir, 'vdisplay-windows-x64.zip');
      const exePath = join(deps.cacheDir, 'vdisplay.exe');

      const hasValidZip =
        existsSync(zipPath) && sha256Hex(readFileSync(zipPath)) === expectedSha256;

      if (!hasValidZip || !existsSync(exePath)) {
        if (!hasValidZip) {
          let data: Buffer;
          try {
            data = await downloadZip(SUDOVDA_VDISPLAY_URL);
          } catch {
            return { ok: false, reason: 'download-failed' };
          }
          if (sha256Hex(data) !== expectedSha256) {
            try {
              rmSync(zipPath, { force: true });
            } catch {}
            return { ok: false, reason: 'tampered' };
          }
          writeFileSync(zipPath, data);
        }
        let extracted = false;
        try {
          extracted = await extractZip(zipPath, deps.cacheDir);
        } catch (error) {
          console.warn('[remote-screen] failed to extract vdisplay helper', error);
        }
        if (!extracted || !existsSync(exePath)) {
          return { ok: false, reason: 'extract-failed' };
        }
      }
      return { ok: true, exePath };
    } catch (error) {
      console.warn('[remote-screen] failed to prepare vdisplay helper', error);
      return { ok: false, reason: 'failed' };
    }
  };

  return {
    status(): VirtualDisplayDriverStatus {
      if (!supported) return 'unsupported';
      return probeDriverReady() === true ? 'installed' : 'missing';
    },

    change(on: boolean): Promise<VirtualDisplayDriverChangeResult> {
      if (!supported) return Promise.resolve({ ok: false, reason: 'failed' });
      const next = tail.then(async (): Promise<VirtualDisplayDriverChangeResult> => {
        try {
          const current = probeDriverReady();
          if (current === null) return { ok: false, reason: 'failed' };
          if (current === on) return { ok: true };
          const helper = await ensureHelperExe();
          if (!helper.ok) return helper;
          const logSnapshot = snapshotLog(helper.exePath);
          const result = await runExe(helper.exePath, [on ? 'install-driver' : 'uninstall-driver']);
          const logAppended = readLogDelta(helper.exePath, logSnapshot);
          if (result.code !== 0) {
            const output = [result.stdout, result.stderr, logAppended].filter(Boolean).join('\n');
            const reason =
              result.code === 1223 || result.code === '1223' || result.code === 'EACCES'
                ? 'cancelled'
                : classifyFailure(output);
            console.warn(
              `[remote-screen] SudoVDA driver ${on ? 'install' : 'uninstall'} failed (${result.code}, ${reason}): ${output.trim()}`
            );
            return { ok: false, reason };
          }
          for (let i = 0; i < STATUS_SETTLE_ATTEMPTS; i += 1) {
            if (probeDriverReady() === on) return { ok: true };
            await sleep(STATUS_SETTLE_INTERVAL_MS);
          }
          if (probeDriverReady() === on) return { ok: true };
          const output = [result.stdout, result.stderr, logAppended].filter(Boolean).join('\n');
          const reason =
            classifyFailure(output) === 'reboot-required' ? 'reboot-required' : 'failed';
          if (output) {
            console.warn(
              `[remote-screen] SudoVDA driver ${on ? 'install' : 'uninstall'} settled (${reason}) but state did not change: ${output.trim()}`
            );
          }
          return { ok: false, reason };
        } catch (error) {
          console.warn('[remote-screen] SudoVDA driver change failed', error);
          return { ok: false, reason: 'failed' };
        }
      });
      tail = next.catch(() => undefined);
      return next;
    },
  };
}
