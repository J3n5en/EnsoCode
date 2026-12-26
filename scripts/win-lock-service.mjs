import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

export const EXE_NAME = 'enso-lock-screen.exe';
/** 打进 app.asar 的哈希，安装前用它核对 exe */
export const HASH_FILE = 'out/main/lock-service.json';

export const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

/** Windows 的 x64 程序：MZ 头、PE 签名、机器类型 8664 */
export function isX64Exe(bytes) {
  if (bytes.length < 64 || bytes.toString('latin1', 0, 2) !== 'MZ') return false;
  const pe = bytes.readUInt32LE(60);
  return (
    pe + 6 <= bytes.length &&
    bytes.toString('latin1', pe, pe + 4) === 'PE\0\0' &&
    bytes.readUInt16LE(pe + 4) === 0x8664
  );
}

/** 源文件缺了 electron-builder 只打一行警告，所以打完包在这里拦 */
export function verifyPackagedLockService(root, resources, platform) {
  const dir = path.join(resources, 'win-lock-service');
  if (platform !== 'win32') {
    if (existsSync(dir))
      throw new Error(`the Windows lock screen service is in a ${platform} package`);
    return;
  }
  const exe = path.join(dir, EXE_NAME);
  const hashFile = path.join(root, HASH_FILE);
  if (!existsSync(exe) || !existsSync(hashFile)) {
    throw new Error(
      'lock screen service missing: run node scripts/build-win-lock-service.mjs first'
    );
  }
  const bytes = readFileSync(exe);
  if (!isX64Exe(bytes)) throw new Error('the lock screen service is not a Windows x64 program');
  if (JSON.parse(readFileSync(hashFile, 'utf8')).sha256 !== sha256(bytes)) {
    throw new Error('the packaged lock screen service does not match its recorded hash');
  }
}
