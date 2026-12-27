#!/usr/bin/env node
// 独立远程控屏窗口真机验收：真 Electron 无边框窗口 + 真 ScreenLiveView + 假 remoteScreen API。
//   node scripts/verify-remote-screen-window.mjs
// 拍三张：正常（1280×800）、最大化铺满、窄窗口（900×620），写到 /tmp/remote-window-*.png；
// 同时断言顶栏铺满、Windows 不再为原生按钮让位、macOS 红绿灯 inset、窗口按钮齐全、drag/no-drag 生效。
// 不起主应用、不读真实屏幕、不连远端；隔离 userData，不抢焦点；总时长硬超时 3 分钟。
import { spawn } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const REPO = path.resolve(import.meta.dirname, '..');
mkdirSync(path.join(REPO, 'node_modules/.cache'), { recursive: true });
const WORK = mkdtempSync(path.join(REPO, 'node_modules/.cache/verify-remote-screen-window-'));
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
  { find: '@main', replacement: path.join(REPO, 'src/main') },
  { find: '@', replacement: path.join(REPO, 'src/renderer') },
];
cpSync(path.join(REPO, 'scripts/verify-remote-screen-window'), path.join(WORK, 'page'), {
  recursive: true,
});
const write = (name, text) => writeFileSync(path.join(WORK, name), text);
write(
  'index.html',
  '<!doctype html><html lang="zh" class="dark"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head><body><div id="root"></div><script type="module" src="./main.tsx"></script></body></html>'
);
write(
  'style.css',
  `@import "${REPO}/src/renderer/styles/globals.css";\n@source "${REPO}/src/renderer";\n`
);
write(
  'i18n.ts',
  `import { translate } from '@shared/i18n';\nconst t = (key: string, params?: Record<string, string | number>) => translate('zh', key, params);\nexport const useI18n = () => ({ t, locale: 'zh' });\n`
);
write('main.tsx', "import './style.css';\nvoid import('./page/window.tsx');\n");

const [{ build }, { default: react }, { default: tailwindcss }] = await Promise.all([
  import('vite'),
  import('@vitejs/plugin-react'),
  import('@tailwindcss/vite'),
]);
const common = {
  configFile: false,
  root: WORK,
  logLevel: 'error',
  resolve: { alias },
  // 主窗口模式要挂真 App，diff 预览带 module worker（iife 不支持 code-splitting）
  worker: { format: 'es' },
};
await build({
  ...common,
  base: './',
  plugins: [react(), tailwindcss()],
  build: { outDir: path.join(WORK, 'dist'), chunkSizeWarningLimit: 20_000 },
});
const external = ['electron'];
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
      VERIFY_PAGE: path.join(WORK, 'dist/index.html'),
      ...(process.env.VERIFY_DEBUG ? { VERIFY_DEBUG: process.env.VERIFY_DEBUG } : {}),
      ...(process.env.VERIFY_SHOW ? { VERIFY_SHOW: process.env.VERIFY_SHOW } : {}),
    },
  }
);
// 真正的拖拽命中区要看 ELECTRON_DEBUG_DRAGGABLE_REGIONS=1 的日志：计算样式把顶层 no-drag
// 写成 drag 也可能是 0 个矩形。但这个调试器在 Electron 45.3.1 上会把主进程打满 CPU 并挂住，
// 不能常开；见 docs/postmortem 里「顶栏 no-drag 根抹掉拖拽命中区」那篇。
const budget = Number(process.env.VERIFY_TIMEOUT_MS ?? 180_000);
const timer = setTimeout(() => {
  console.error(`超时（${Math.round(budget / 1000)} 秒）`);
  child?.kill('SIGKILL');
  process.exit(1);
}, budget);
child.on('exit', (code) => {
  clearTimeout(timer);
  process.exit(code ?? 1);
});
