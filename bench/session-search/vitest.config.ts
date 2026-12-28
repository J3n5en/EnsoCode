import path from 'node:path';
import { defineConfig } from 'vitest/config';

const repoRoot = path.resolve(import.meta.dirname, '../..');

const nodeWorkerStub = {
  name: 'enso:node-worker-stub',
  enforce: 'pre' as const,
  resolveId(id: string) {
    if (!id.endsWith('?nodeWorker')) return null;
    return `\0node-worker:${id.slice(0, -'?nodeWorker'.length)}`;
  },
  load(id: string) {
    if (!id.startsWith('\0node-worker:')) return null;
    const spec = id.slice('\0node-worker:'.length);
    const target = spec.includes('sessionSearchIndexWorker')
      ? path.resolve(repoRoot, 'src/main/services/memoryV2/sessionSearchIndexWorkerBootstrap.mjs')
      : spec;
    return [
      "import { Worker } from 'node:worker_threads';",
      `export default function (options) { return new Worker(${JSON.stringify(target)}, options); }`,
    ].join('\n');
  },
};

export default defineConfig({
  root: repoRoot,
  plugins: [nodeWorkerStub],
  resolve: {
    alias: {
      '@shared': path.resolve(repoRoot, 'src/shared'),
      '@': path.resolve(repoRoot, 'src/renderer'),
      '@enso/pair': path.resolve(repoRoot, 'packages/pair/src/index.ts'),
      '@platform': path.resolve(repoRoot, 'test/stubs/platform.ts'),
      electron: path.resolve(repoRoot, 'test/stubs/electron.ts'),
      '@electron-toolkit/utils': path.resolve(repoRoot, 'test/stubs/electron-toolkit-utils.ts'),
      'react/jsx-dev-runtime': path.resolve(repoRoot, 'test/stubs/react-jsx-dev-runtime.ts'),
    },
  },
  test: {
    environment: 'node',
    setupFiles: ['test/setup.ts'],
    include: ['bench/session-search/**/*.bench.ts'],
    fileParallelism: false,
    maxWorkers: 1,
    minWorkers: 1,
    testTimeout: 0,
    hookTimeout: 0,
  },
});
