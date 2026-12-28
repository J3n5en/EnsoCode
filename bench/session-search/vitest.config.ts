import path from 'node:path';
import { defineConfig } from 'vitest/config';

const repoRoot = path.resolve(import.meta.dirname, '../..');

export default defineConfig({
  root: repoRoot,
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
