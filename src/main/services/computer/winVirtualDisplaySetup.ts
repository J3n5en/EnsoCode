import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type {
  VirtualDisplayDriverChangeResult,
  VirtualDisplayDriverStatus,
} from '@shared/computer/remoteScreen';

export const SUDOVDA_VDISPLAY_URL =
  'https://github.com/Zayrick/sunshine-vdisplay/releases/download/v0.1.0/vdisplay-v0.1.0-windows-x64.zip';
export const SUDOVDA_VDISPLAY_ZIP_SHA256 =
  '638579cecdf4675f5eb956e1ca5962a32eb747181b9303ead5b6041dfb1272e5';

const DOWNLOAD_TIMEOUT_MS = 60_000;
const STATUS_SETTLE_ATTEMPTS = 15;
const STATUS_SETTLE_INTERVAL_MS = 200;

export interface RunCommandResult {
  code: number | string;
  stderr: string;
}

export interface WinVirtualDisplaySetupDeps {
  platform?: NodeJS.Platform;
  arch?: string;
  cacheDir: string;
  expectedSha256?: string;
  isDriverReady: () => boolean;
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

function defaultExtractZip(zipPath: string, destDir: string): Promise<boolean> {
  return new Promise((resolve) => {
    const safeZip = zipPath.replace(/'/g, "''");
    const safeDest = destDir.replace(/'/g, "''");
    execFile(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `Expand-Archive -LiteralPath '${safeZip}' -DestinationPath '${safeDest}' -Force`,
      ],
      { windowsHide: true, timeout: 30_000 },
      (err) => resolve(!err)
    );
  });
}

function defaultRunExe(exePath: string, args: string[]): Promise<RunCommandResult> {
  return new Promise((resolve) => {
    execFile(exePath, args, { windowsHide: true, timeout: 120_000 }, (err, _stdout, stderr) => {
      resolve({
        code: err ? (err.code ?? 1) : 0,
        stderr: typeof stderr === 'string' ? stderr : '',
      });
    });
  });
}

function sha256Hex(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

function isCancelledResult(res: RunCommandResult): boolean {
  if (res.code === 1223 || res.code === 'EACCES') return true;
  return /1223|cancel|canceled|cancelled|elevation/i.test(res.stderr);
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

  const ensureHelperExe = async (): Promise<
    { ok: true; exePath: string } | { ok: false; reason: 'download-failed' | 'tampered' | 'failed' }
  > => {
    mkdirSync(deps.cacheDir, { recursive: true });
    const zipPath = join(deps.cacheDir, 'vdisplay-windows-x64.zip');
    const exePath = join(deps.cacheDir, 'vdisplay.exe');

    const hasValidZip = existsSync(zipPath) && sha256Hex(readFileSync(zipPath)) === expectedSha256;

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
      const extracted = await extractZip(zipPath, deps.cacheDir);
      if (!extracted || !existsSync(exePath)) {
        return { ok: false, reason: 'failed' };
      }
    }
    return { ok: true, exePath };
  };

  return {
    status(): VirtualDisplayDriverStatus {
      if (!supported) return 'unsupported';
      return deps.isDriverReady() ? 'installed' : 'missing';
    },

    change(on: boolean): Promise<VirtualDisplayDriverChangeResult> {
      if (!supported) return Promise.resolve({ ok: false, reason: 'failed' });
      const next = tail.then(async (): Promise<VirtualDisplayDriverChangeResult> => {
        if (deps.isDriverReady() === on) return { ok: true };
        const helper = await ensureHelperExe();
        if (!helper.ok) return helper;
        const result = await runExe(helper.exePath, [on ? 'install-driver' : 'uninstall-driver']);
        if (result.code !== 0) {
          if (isCancelledResult(result)) return { ok: false, reason: 'cancelled' };
          console.warn(
            `[remote-screen] SudoVDA driver ${on ? 'install' : 'uninstall'} failed (${result.code}): ${result.stderr}`
          );
          return { ok: false, reason: 'failed' };
        }
        for (let i = 0; i < STATUS_SETTLE_ATTEMPTS; i += 1) {
          if (deps.isDriverReady() === on) return { ok: true };
          await sleep(STATUS_SETTLE_INTERVAL_MS);
        }
        return deps.isDriverReady() === on ? { ok: true } : { ok: false, reason: 'failed' };
      });
      tail = next.catch(() => undefined);
      return next;
    },
  };
}
