#!/usr/bin/env node
// 电脑锁屏时的手机控屏：暂停、提示、解锁后恢复。
//   node scripts/verify-remote-screen-lock.mjs          跑完打印每项结果，有失败时退出码 1
//   node scripts/verify-remote-screen-lock.mjs --hold   手机窗口显示出来（不抢焦点），每一步停下等截图：
//                                                       touch /tmp/remote-screen-lock-next 继续
// 不碰真实屏幕：桌面是一个隐藏网页，锁屏和解锁只是往 powerMonitor 上补发事件，采集中断靠关掉那个网页。
// 手机界面、控屏控制器、锁屏监听、采集页和 WebRTC 都是真代码。
import { spawn } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const REPO = path.resolve(import.meta.dirname, '..');
const HOLD = process.argv.includes('--hold');
mkdirSync(path.join(REPO, 'node_modules/.cache'), { recursive: true });
const WORK = mkdtempSync(path.join(REPO, 'node_modules/.cache/verify-remote-screen-lock-'));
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
cpSync(path.join(REPO, 'scripts/verify-remote-screen-lock'), path.join(WORK, 'page'), {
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
write('main.tsx', `import './style.css';\nimport './page/phone.tsx';\n`);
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
      VERIFY_HOLD: HOLD ? '1' : '',
    },
  }
);
const timer = setTimeout(
  () => {
    console.error('超时');
    process.exit(1);
  },
  HOLD ? 900_000 : 120_000
);
child.on('exit', (code) => {
  clearTimeout(timer);
  process.exit(code ?? 1);
});
