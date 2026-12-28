#!/usr/bin/env node
// 编译 Windows 锁屏服务，放到 electron-builder 取它的地方，并记下哈希。
// 要在 `pnpm build` 之后跑（哈希写进 out/）。Windows 上用 cargo，别的系统用 cargo-xwin 交叉编译。
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { EXE_NAME, HASH_FILE, isX64Exe, sha256 } from './win-lock-service.mjs';

const TARGET = 'x86_64-pc-windows-msvc';
const root = path.resolve(import.meta.dirname, '..');
const crate = path.join(root, 'native/win-lock-service');
const cargoToml = readFileSync(path.join(crate, 'Cargo.toml'), 'utf8');
const crateVersion = cargoToml.match(/^version\s*=\s*"(\d+\.\d+\.\d+)"/m)?.[1];
if (!crateVersion) throw new Error('cannot read version from native/win-lock-service/Cargo.toml');

const build = ['build', '--release', '--locked', '--target', TARGET];
execFileSync('cargo', process.platform === 'win32' ? build : ['xwin', ...build], {
  cwd: crate,
  stdio: 'inherit',
});
const bytes = readFileSync(path.join(crate, 'target', TARGET, 'release', EXE_NAME));
if (!isX64Exe(bytes)) throw new Error('cargo did not produce a Windows x64 program');
if (!bytes.includes('requestedExecutionLevel')) throw new Error('the service has no manifest');

const dist = path.join(crate, 'dist');
rmSync(dist, { recursive: true, force: true });
mkdirSync(dist);
writeFileSync(path.join(dist, EXE_NAME), bytes);
const hashFile = path.join(root, HASH_FILE);
mkdirSync(path.dirname(hashFile), { recursive: true });
const digest = sha256(bytes);
writeFileSync(hashFile, `${JSON.stringify({ sha256: digest, version: crateVersion })}\n`);
console.log(`${EXE_NAME} v${crateVersion} ${bytes.length} bytes, sha256 ${digest}`);
