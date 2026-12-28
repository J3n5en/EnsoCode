import path from 'node:path';
import { defineConfig } from 'vitest/config';

const repoRoot = path.resolve(import.meta.dirname, '../..');

const modulePathStub = {
  name: 'enso:module-path-stub',
  enforce: 'pre' as const,
  resolveId(id: string, importer?: string) {
    if (!id.endsWith('?modulePath')) return null;
    const spec = id.slice(0, -'?modulePath'.length);
    const abs =
      spec.startsWith('.') && importer
        ? path.resolve(path.dirname(importer), spec)
        : path.resolve(repoRoot, spec);
    return `\0module-path:${abs}`;
  },
  load(id: string) {
    if (!id.startsWith('\0module-path:')) return null;
    const abs = id.slice('\0module-path:'.length);
    const target = abs.includes('sessionSearchIndexWorker')
      ? path.resolve(repoRoot, 'src/main/services/memoryV2/sessionSearchIndexWorkerBootstrap.mjs')
      : abs;
    return `export default ${JSON.stringify(target)};`;
  },
};

export default defineConfig({
  root: repoRoot,
  plugins: [modulePathStub],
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
