import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { findArchMismatches } from '../src/tooling/packagedArch.mjs';
import stripPackagedNatives from '../src/tooling/stripPackagedNatives.mjs';
import { copyRtkDistribution } from './rtk.mjs';
import { verifyPackagedScreenStream } from './screen-stream.mjs';
import { verifyPackagedLockService } from './win-lock-service.mjs';

const ARCH_NAME = ['ia32', 'x64', 'armv7l', 'arm64', 'universal'];
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function archName(arch) {
  if (typeof arch === 'string') return arch;
  return ARCH_NAME[arch] ?? String(arch);
}

function packagedResourcesDir(context) {
  if (context.electronPlatformName === 'darwin') {
    return path.join(
      context.appOutDir,
      `${context.packager.appInfo.productFilename}.app`,
      'Contents',
      'Resources'
    );
  }
  return path.join(context.appOutDir, 'resources');
}

export default async function afterPack(context) {
  await stripPackagedNatives(context);
  await copyRtkDistribution(
    root,
    path.join(packagedResourcesDir(context), 'rtk'),
    context.electronPlatformName,
    archName(context.arch)
  );
  verifyPackagedLockService(root, packagedResourcesDir(context), context.electronPlatformName);
  verifyPackagedScreenStream(
    packagedResourcesDir(context),
    context.electronPlatformName,
    archName(context.arch)
  );
  // mac 会在 Apple 芯片上交叉打 x64：签名前拦住混进包里的别架构二进制
  if (context.electronPlatformName === 'darwin') {
    const arch = archName(context.arch);
    const mismatches = findArchMismatches(context.appOutDir, arch);
    if (mismatches.length) {
      const list = mismatches.map(({ file, archs }) => `  ${file} (${archs.join(', ')})`);
      throw new Error(`packaged app has binaries without ${arch}:\n${list.join('\n')}`);
    }
  }
}
