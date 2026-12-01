import { execSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { defineConfig, type Plugin } from 'vite';
import { injectShellManifest, shellFiles, stampShellVersion } from './src/shellPrecache.ts';
import { startupImageLinks } from './src/startupImages.ts';

/**
 * 构建时固化 commit 短哈希，抽屉与诊断展示版本用（非 git 环境降级为 dev）。
 * ENSO_PHONE_COMMIT 可覆盖：premium relay 部署传入「最后一次改动手机端输入的提交」，
 * 输入不变时产物逐字节一致，部署前的哈希比对才能跳过无变化的重启。
 */
const commit = (() => {
  const override = process.env.ENSO_PHONE_COMMIT?.trim();
  if (override) return override;
  try {
    const hash = execSync('git rev-parse --short HEAD', { stdio: ['ignore', 'pipe', 'ignore'] })
      .toString()
      .trim();
    const dirty = execSync('git status --porcelain', { stdio: ['ignore', 'pipe', 'ignore'] })
      .toString()
      .trim();
    return dirty ? `${hash}-dirty` : hash;
  } catch {
    return 'dev';
  }
})();

/** iOS 启动图（public/splash，scripts/startup-images.ts 生成） */
const startupImages = (): Plugin => ({
  name: 'enso-startup-images',
  transformIndexHtml: (html) => html.replace('</head>', `  ${startupImageLinks()}\n  </head>`),
});

/** 构建完把壳清单和版本写进 sw.js，页面记下自己的版本（见 src/shellPrecache.ts） */
const shellPrecache = (): Plugin => {
  let outDir = '';
  return {
    name: 'enso-shell-precache',
    apply: 'build',
    configResolved(config) {
      outDir = path.resolve(config.root, config.build.outDir);
    },
    closeBundle() {
      const read = (name: string) => fs.readFileSync(path.join(outDir, name), 'utf8');
      const index = read('index.html');
      const short = createHash('sha256').update(index).digest('hex').slice(0, 16);
      fs.writeFileSync(path.join(outDir, 'index.html'), stampShellVersion(index, short));
      fs.writeFileSync(
        path.join(outDir, 'sw.js'),
        injectShellManifest(read('sw.js'), short, shellFiles(index))
      );
    },
  };
};

export default defineConfig({
  define: { __COMMIT__: JSON.stringify(commit) },
  plugins: [startupImages(), shellPrecache()],
  resolve: {
    alias: [
      {
        find: '@enso/pair',
        replacement: path.resolve(import.meta.dirname, '../pair/src/index.ts'),
      },
      { find: '@shared', replacement: path.resolve(import.meta.dirname, '../../src/shared') },
    ],
  },
  server: { host: true, port: 5174 },
  build: {
    target: 'es2022',
  },
});
