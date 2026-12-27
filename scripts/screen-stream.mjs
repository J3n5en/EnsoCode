import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { machOArchs } from '../src/tooling/packagedArch.mjs';
import { isX64Exe } from './win-lock-service.mjs';

export const RESOURCE_DIR = 'screen-stream';

export function exeName(platform = process.platform) {
  return platform === 'win32' ? 'enso-screen-stream.exe' : 'enso-screen-stream';
}

export function targetFor(platform, arch) {
  if (platform === 'darwin' && arch === 'arm64') return 'aarch64-apple-darwin';
  if (platform === 'darwin' && arch === 'x64') return 'x86_64-apple-darwin';
  if (platform === 'win32' && arch === 'x64') return 'x86_64-pc-windows-msvc';
  return null;
}

export function resolveBuildTarget(arg, platform = process.platform, arch = process.arch) {
  if (arg?.includes('-')) return arg;
  const resolvedArch = arg || arch;
  const target = targetFor(platform, resolvedArch);
  if (!target) {
    throw new Error(`unsupported screen-stream target: ${platform}/${resolvedArch}`);
  }
  return target;
}

export function platformArchForTarget(target) {
  if (target === 'aarch64-apple-darwin') return { platform: 'darwin', arch: 'arm64' };
  if (target === 'x86_64-apple-darwin') return { platform: 'darwin', arch: 'x64' };
  if (target === 'x86_64-pc-windows-msvc') return { platform: 'win32', arch: 'x64' };
  return null;
}

export function verifyScreenStreamBinary(bytes, platform, arch) {
  if (platform === 'win32') {
    if (!isX64Exe(bytes)) {
      throw new Error('the screen stream binary is not a Windows x64 program');
    }
    return;
  }
  if (platform === 'darwin') {
    const archs = machOArchs(bytes);
    if (!archs?.includes(arch)) {
      throw new Error(
        `the screen stream binary is not a macOS ${arch} Mach-O (found: ${archs?.join(', ') ?? 'non-Mach-O'})`
      );
    }
  }
}

/** 源文件缺了 electron-builder 只打一行警告，所以打完包在这里拦 */
export function verifyPackagedScreenStream(resources, platform, arch) {
  const dir = path.join(resources, RESOURCE_DIR);
  if (platform !== 'darwin' && platform !== 'win32') {
    if (existsSync(dir)) {
      throw new Error(`the screen stream helper is not expected in a ${platform} package`);
    }
    return;
  }
  const exe = path.join(dir, exeName(platform));
  if (!existsSync(exe)) {
    throw new Error(
      `screen stream helper missing: run node scripts/build-screen-stream.mjs ${arch} first`
    );
  }
  verifyScreenStreamBinary(readFileSync(exe), platform, arch);
}
