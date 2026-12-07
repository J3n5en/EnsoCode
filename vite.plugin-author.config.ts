import { builtinModules } from 'node:module';
import path from 'node:path';
import { defineConfig } from 'vite';

const root = import.meta.dirname;
const outDir = path.resolve(root, 'out/plugin-author');
const external = new Set(builtinModules.flatMap((name) => [name, `node:${name}`]));

export default defineConfig({
  resolve: {
    alias: {
      '@shared': path.resolve(root, 'src/shared'),
    },
  },
  build: {
    ssr: true,
    target: 'node22',
    outDir,
    emptyOutDir: true,
    minify: false,
    sourcemap: false,
    rollupOptions: {
      input: path.resolve(root, 'src/server/pluginAuthorCli.ts'),
      external: (id) => external.has(id),
      output: {
        format: 'es',
        entryFileNames: 'plugin-author.mjs',
        inlineDynamicImports: true,
      },
    },
  },
});
