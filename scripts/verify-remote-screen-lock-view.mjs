#!/usr/bin/env node
// Mac 锁屏时手机看锁屏画面、输入密码：真控制器、真锁屏监听、真采集页和真 ScreenLiveView；
// 桌面是隐藏网页，锁屏事件和锁屏画面都是假的，不碰真实屏幕。
//   node scripts/verify-remote-screen-lock-view.mjs                 跑完打印每项结果，失败退出码 1
//   node scripts/verify-remote-screen-lock-view.mjs --shots         顺便把截图写到 /tmp/remote-screen-mac-lock-view-*.png
//                                                                   和 /tmp/remote-screen-win-lock-*.png（Windows 设置页）、/tmp/remote-lock-hint-*.png（锁屏提示）
// 总时长硬超时 3 分钟，退出时清理 Electron 和临时目录。
import { spawn } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const REPO = path.resolve(import.meta.dirname, '..');
const SHOTS = process.argv.includes('--shots');
mkdirSync(path.join(REPO, 'node_modules/.cache'), { recursive: true });
const WORK = mkdtempSync(path.join(REPO, 'node_modules/.cache/verify-remote-screen-lock-view-'));
let child = null;
process.on('exit', () => {
  child?.kill('SIGKILL');
  rmSync(WORK, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => process.exit(1));

const alias = [
  { find: /^@\/i18n$/, replacement: path.join(WORK, 'i18n.ts') },
  { find: '@shared', replacement: path.join(REPO, 'src/shared') },
  { find: '@enso/pair', replacement: path.join(REPO, 'packages/pair/src/index.ts') },
  { find: '@platform', replacement: path.join(WORK, 'platform.ts') },
  { find: '@main', replacement: path.join(REPO, 'src/main') },
  { find: '@', replacement: path.join(REPO, 'src/renderer') },
];
cpSync(path.join(REPO, 'scripts/verify-remote-screen-lock-view'), path.join(WORK, 'page'), {
  recursive: true,
});
const write = (name, text) => writeFileSync(path.join(WORK, name), text);
write(
  'index.html',
  `<!doctype html><html lang="zh" class="dark"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head><body><div id="root"></div><script type="module" src="./main.tsx"></script></body></html>`
);
write(
  'style.css',
  `@import "${REPO}/src/renderer/styles/globals.css";\n@source "${REPO}/src/renderer";\n`
);
write(
  'i18n.ts',
  `import { translate } from '@shared/i18n';\nconst t = (key: string, params?: Record<string, string | number>) => translate('zh', key, params);\nexport const useI18n = () => ({ t, locale: 'zh' });\n`
);
write(
  'main.tsx',
  `import './style.css';\nif (location.search.startsWith('?settings')) void import('./page/settings.tsx');\nelse void import('./page/phone.tsx');\n`
);
write('platform.ts', `export { app } from 'electron';\n`);

const [{ build }, { default: react }, { default: tailwindcss }] = await Promise.all([
  import('vite'),
  import('@vitejs/plugin-react'),
  import('@tailwindcss/vite'),
]);
const common = { configFile: false, root: WORK, logLevel: 'error', resolve: { alias } };
await build({
  ...common,
  base: './',
  plugins: [react(), tailwindcss()],
  build: { outDir: path.join(WORK, 'dist'), chunkSizeWarningLimit: 20_000 },
});
const external = ['electron', 'node-datachannel', 'koffi'];
await build({
  ...common,
  build: {
    outDir: path.join(WORK, 'host'),
    minify: false,
    target: 'node22',
    ssr: path.join(WORK, 'page/host.ts'),
    rollupOptions: { external, output: { format: 'cjs', entryFileNames: 'host.cjs' } },
  },
  ssr: { noExternal: true, external },
});

const userData = path.join(WORK, 'user');
mkdirSync(userData);
child = spawn(
  createRequire(path.join(REPO, 'package.json'))('electron'),
  [path.join(WORK, 'host/host.cjs')],
  {
    stdio: ['ignore', 'inherit', process.env.VERIFY_DEBUG ? 'inherit' : 'ignore'],
    env: {
      PATH: process.env.PATH,
      HOME: userData,
      TMPDIR: process.env.TMPDIR,
      ENSO_VERIFY: '1',
      VERIFY_USER_DATA: userData,
      VERIFY_PHONE: path.join(WORK, 'dist/index.html'),
      VERIFY_SHOTS: SHOTS ? '1' : '',
    },
  }
);
const timer = setTimeout(() => {
  console.error('超时（3 分钟）');
  child?.kill('SIGKILL');
  process.exit(1);
}, 180_000);
child.on('exit', (code) => {
  clearTimeout(timer);
  process.exit(code ?? 1);
});
