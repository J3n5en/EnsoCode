#!/usr/bin/env node
// 纯净模式 foldTimeline 基准：生成 300 轮对话（1200 条消息）时间线，
// 各跑 30 次对比纯净模式关闭/开启时的耗时与输出节点数。
// 用法：node scripts/bench-pure-mode-fold.mjs
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const result = spawnSync(
  process.execPath,
  [
    path.join(ROOT, 'node_modules/vitest/vitest.mjs'),
    'run',
    'src/renderer/stores/sessions/timeline.pureMode.bench.test.ts',
    '--reporter=verbose',
  ],
  {
    cwd: ROOT,
    stdio: 'inherit',
    env: { ...process.env, PURE_MODE_BENCH: '1' },
  }
);
process.exit(result.status ?? 1);
