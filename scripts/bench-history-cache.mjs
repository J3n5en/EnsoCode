#!/usr/bin/env node
// 会话历史缓存轻量优化基准：长会话、多代、>24MB 大文件的冷读/重复读取耗时与 JSON.stringify 次数。
// 用法：node scripts/bench-history-cache.mjs
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const result = spawnSync(
  process.execPath,
  [
    path.join(ROOT, 'node_modules/vitest/vitest.mjs'),
    'run',
    'src/main/services/sessionHistoryRead.bench.test.ts',
    '--reporter=verbose',
  ],
  {
    cwd: ROOT,
    stdio: 'inherit',
    env: { ...process.env, HISTORY_CACHE_BENCH: '1' },
  }
);
process.exit(result.status ?? 1);
