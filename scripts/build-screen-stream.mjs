#!/usr/bin/env node
// 编译原生远程桌面硬编守护进程 native/screen-stream，输出到 native/screen-stream/dist/
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  exeName,
  platformArchForTarget,
  resolveBuildTarget,
  verifyScreenStreamBinary,
} from './screen-stream.mjs';

const root = path.resolve(import.meta.dirname, '..');
const crate = path.join(root, 'native/screen-stream');
const target = resolveBuildTarget(process.argv[2]);
const meta = platformArchForTarget(target);
const targetPlatform = meta?.platform ?? (target.includes('windows') ? 'win32' : process.platform);
const name = exeName(targetPlatform);

execFileSync('cargo', ['build', '--release', '--locked', '--target', target], {
  cwd: crate,
  stdio: 'inherit',
});

const built = path.join(crate, 'target', target, 'release', name);
const bytes = readFileSync(built);
if (meta) {
  verifyScreenStreamBinary(bytes, meta.platform, meta.arch);
}

const dist = path.join(crate, 'dist');
rmSync(dist, { recursive: true, force: true });
mkdirSync(dist, { recursive: true });
const out = path.join(dist, name);
writeFileSync(out, bytes);
if (targetPlatform !== 'win32') {
  chmodSync(out, 0o755);
}
console.log(`[screen-stream] built ${out} (${target}, ${bytes.length} bytes)`);
