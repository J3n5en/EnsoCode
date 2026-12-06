import { copyFileSync, mkdirSync } from 'node:fs';
import { builtinModules } from 'node:module';
import path from 'node:path';
import { defineConfig, type Plugin } from 'vite';

const root = import.meta.dirname;
const outDir = path.resolve(root, 'out/plugin-author');
const external = new Set(builtinModules.flatMap((name) => [name, `node:${name}`]));

/** init 从脚本目录向上找 types/enso-plugin.d.ts。打包进 out/，安装包的 asar 才读得到。 */
function copyTypes(): Plugin {
  return {
    name: 'enso:plugin-author-types',
    apply: 'build',
    closeBundle() {
      const destDir = path.join(outDir, 'types');
      mkdirSync(destDir, { recursive: true });
      copyFileSync(
        path.resolve(root, 'types/enso-plugin.d.ts'),
        path.join(destDir, 'enso-plugin.d.ts')
      );
    },
  };
}

export default defineConfig({
  plugins: [copyTypes()],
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
