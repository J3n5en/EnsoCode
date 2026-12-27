#!/usr/bin/env node
// 编译原生远程桌面硬编守护进程 native/screen-stream，输出到 native/screen-stream/dist/
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const crate = path.join(root, 'native/screen-stream');
const targetArg = process.argv[2];
const isWin = targetArg ? targetArg.includes('windows') : process.platform === 'win32';
const exeName = isWin ? 'enso-screen-stream.exe' : 'enso-screen-stream';

const args = ['build', '--release', '--locked'];
if (targetArg) args.push('--target', targetArg);
execFileSync('cargo', args, { cwd: crate, stdio: 'inherit' });

const built = targetArg
  ? path.join(crate, 'target', targetArg, 'release', exeName)
  : path.join(crate, 'target', 'release', exeName);
const dist = path.join(crate, 'dist');
rmSync(dist, { recursive: true, force: true });
mkdirSync(dist, { recursive: true });
copyFileSync(built, path.join(dist, exeName));
console.log(`[screen-stream] built ${path.join(dist, exeName)}`);
