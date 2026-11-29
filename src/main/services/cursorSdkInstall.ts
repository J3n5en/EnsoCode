import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { app, net } from '@platform';
import {
  CURSOR_SDK_PACKAGES,
  type CursorSdkPackageSpec,
  cursorSdkPlatformPackage,
} from '@shared/cursorSdk/constants';
import type { CursorSdkStatus } from '@shared/types/cursorSdk';
import {
  CURSOR_SDK_READY_MARKER,
  cursorSdkBaseDir,
  cursorSdkInstallDir,
  isCursorSdkInstalled,
  resetCursorSdkLoaderForTests,
} from '../../agent/cursorSdk/sdkLoader';

export { CURSOR_SDK_PACKAGES, cursorSdkPlatformPackage };

const TAR_BLOCK = 512;
/** 卡住的 registry 要能超时，才会落到下一个镜像；正文 ~5 MB，慢链路也给足时间 */
const RESPONSE_TIMEOUT_MS = 20_000;
const BODY_TIMEOUT_MS = 300_000;
const DEFAULT_REGISTRIES = [
  'https://registry.npmjs.org',
  'https://registry.npmmirror.com',
] as const;

export function cursorSdkAgentDataDir(): string {
  return path.join(app.getPath('userData'), 'agent');
}

export function cursorSdkStatus(
  agentDataDir: string = cursorSdkAgentDataDir(),
  platform: string = process.platform,
  arch: string = process.arch
): CursorSdkStatus {
  const supported = cursorSdkPlatformPackage(platform, arch) !== null;
  return {
    supported,
    installed: supported && isCursorSdkInstalled(agentDataDir, platform, arch),
    version: CURSOR_SDK_PACKAGES.version,
  };
}

export async function installCursorSdk(
  opts: {
    agentDataDir?: string;
    platform?: string;
    arch?: string;
    registries?: readonly string[];
    packagesOverride?: readonly CursorSdkPackageSpec[];
    fetch?: (url: string, init: { signal: AbortSignal }) => Promise<Response>;
    timeouts?: { responseMs: number; bodyMs: number };
  } = {}
): Promise<string> {
  const agentDataDir = opts.agentDataDir ?? cursorSdkAgentDataDir();
  const platform = opts.platform ?? process.platform;
  const arch = opts.arch ?? process.arch;
  const platformPkg = cursorSdkPlatformPackage(platform, arch);
  if (!platformPkg) {
    throw new Error(`Cursor SDK is unsupported on ${platform}-${arch}`);
  }

  const packages = opts.packagesOverride ?? [...CURSOR_SDK_PACKAGES.common, platformPkg];
  const configuredRegistry = process.env.npm_config_registry?.trim().replace(/\/+$/, '');
  const registries =
    opts.registries ??
    (configuredRegistry
      ? [configuredRegistry, ...DEFAULT_REGISTRIES.filter((r) => r !== configuredRegistry)]
      : DEFAULT_REGISTRIES);
  const fetchImpl =
    opts.fetch ?? ((url: string, init: { signal: AbortSignal }) => net.fetch(url, init));
  const timeouts = opts.timeouts ?? { responseMs: RESPONSE_TIMEOUT_MS, bodyMs: BODY_TIMEOUT_MS };

  const base = cursorSdkBaseDir(agentDataDir);
  fs.mkdirSync(base, { recursive: true });
  const tmp = path.join(base, `.tmp-${randomUUID()}`);
  fs.mkdirSync(tmp, { recursive: true });

  try {
    await Promise.all(
      packages.map(async (pkg) => {
        const bytes = await downloadVerifiedTarball(pkg, registries, fetchImpl, timeouts);
        const pkgDest = safeJoinPackageDest(path.join(tmp, 'node_modules'), pkg.name);
        fs.mkdirSync(pkgDest, { recursive: true });
        unpackNpmTar(gunzipSync(bytes), pkgDest, platform !== 'win32');
      })
    );

    fs.writeFileSync(path.join(tmp, CURSOR_SDK_READY_MARKER), new Date().toISOString(), 'utf8');
    const dest = cursorSdkInstallDir(agentDataDir, CURSOR_SDK_PACKAGES.version);
    // 新版先就位再删旧版：同版本先挪开留作回滚，新版 rename 失败就挪回来，用户手里始终有一版 SDK
    const previous = fs.existsSync(dest) ? path.join(base, `.old-${randomUUID()}`) : undefined;
    if (previous) fs.renameSync(dest, previous);
    try {
      fs.renameSync(tmp, dest);
    } catch (error) {
      if (previous) fs.renameSync(previous, dest);
      throw error;
    }
    for (const entry of fs.readdirSync(base)) {
      if (entry !== path.basename(dest) && !entry.startsWith('.tmp-')) {
        fs.rmSync(path.join(base, entry), { recursive: true, force: true });
      }
    }
    resetCursorSdkLoaderForTests();
    return dest;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

export async function uninstallCursorSdk(
  agentDataDir: string = cursorSdkAgentDataDir()
): Promise<void> {
  resetCursorSdkLoaderForTests();
  await fs.promises.rm(cursorSdkBaseDir(agentDataDir), {
    recursive: true,
    force: true,
    maxRetries: 3,
    retryDelay: 100,
  });
}

async function downloadVerifiedTarball(
  pkg: CursorSdkPackageSpec,
  registries: readonly string[],
  fetchImpl: (url: string, init: { signal: AbortSignal }) => Promise<Response>,
  timeouts: { responseMs: number; bodyMs: number }
): Promise<Buffer> {
  let lastError: unknown;
  for (const rawRegistry of registries) {
    const registry = rawRegistry.replace(/\/+$/, '');
    const url = `${registry}${pkg.tarballPath}`;
    const controller = new AbortController();
    const abortAfter = (ms: number, phase: string) =>
      setTimeout(
        () => controller.abort(new Error(`${pkg.name} ${phase} timed out from ${registry}`)),
        ms
      );
    let timer = abortAfter(timeouts.responseMs, 'response');
    try {
      const response = await fetchImpl(url, { signal: controller.signal });
      if (!response.ok) {
        throw new Error(`${pkg.name} download failed from ${registry}: HTTP ${response.status}`);
      }
      clearTimeout(timer);
      timer = abortAfter(timeouts.bodyMs, 'download');
      const bytes = Buffer.from(await response.arrayBuffer());
      verifySha512Integrity(bytes, pkg.integrity, pkg.name);
      return bytes;
    } catch (error) {
      lastError = controller.signal.aborted ? controller.signal.reason : error;
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastError instanceof Error ? lastError : new Error(`Failed to download ${pkg.name}`);
}

function verifySha512Integrity(body: Buffer, integrity: string, pkgName: string): void {
  const match = /^sha512-(.+)$/.exec(integrity);
  if (!match) throw new Error(`Unsupported integrity format for ${pkgName}: ${integrity}`);
  const actual = createHash('sha512').update(body).digest('base64');
  if (actual !== match[1]) {
    throw new Error(`${pkgName} tarball integrity mismatch`);
  }
}

function safeJoinPackageDest(nodeModulesRoot: string, pkgName: string): string {
  const parts = pkgName.split('/');
  if (
    parts.length < 1 ||
    parts.length > 2 ||
    parts.some((p) => !p || p === '.' || p === '..' || p.includes('\\') || p.includes('\0'))
  ) {
    throw new Error(`Package name escapes node_modules: ${pkgName}`);
  }
  const base = path.resolve(nodeModulesRoot);
  const resolved = path.resolve(base, ...parts);
  if (!resolved.startsWith(base + path.sep)) {
    throw new Error(`Package path escapes node_modules: ${pkgName}`);
  }
  return resolved;
}

function unpackNpmTar(tar: Buffer, dest: string, chmodBinaries: boolean): void {
  const base = path.resolve(dest);
  let offset = 0;
  while (offset + TAR_BLOCK <= tar.length) {
    const header = tar.subarray(offset, offset + TAR_BLOCK);
    offset += TAR_BLOCK;
    if (header.every((byte) => byte === 0)) break;
    const name = tarEntryName(header);
    const size = Number.parseInt(readOctal(header.subarray(124, 136)), 8) || 0;
    const type = String.fromCharCode(header[156] ?? 0);
    const data = tar.subarray(offset, offset + size);
    offset += Math.ceil(size / TAR_BLOCK) * TAR_BLOCK;

    if (!name.startsWith('package/')) continue;
    const rel = name.slice('package/'.length);
    if (!rel || rel.endsWith('/')) continue;
    if (type !== '0' && type !== '\0' && type !== '') continue;

    const out = path.resolve(base, rel);
    if (out === base || !out.startsWith(base + path.sep)) {
      throw new Error(`Tar entry escapes package dir: ${rel}`);
    }
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, data);
    if (chmodBinaries && (rel.startsWith('bin/') || rel.includes('/bin/'))) {
      fs.chmodSync(out, 0o755);
    }
  }
}

function tarEntryName(header: Buffer): string {
  const prefix = cString(header.subarray(345, 500));
  const name = cString(header.subarray(0, 100));
  return prefix ? `${prefix}/${name}` : name;
}

function cString(buf: Buffer): string {
  const end = buf.indexOf(0);
  return buf
    .subarray(0, end === -1 ? buf.length : end)
    .toString('utf8')
    .trim();
}

function readOctal(buf: Buffer): string {
  return buf.toString('utf8').replace(/\0/g, '').trim();
}
