#!/usr/bin/env node
// 手机远程控屏的缩放：在真实排版引擎里量画面实际宽高、边界和点击落点。
//   node scripts/verify-remote-screen-zoom.mjs                      Chromium 竖屏+横屏，WebRTC+JPEG
//   node scripts/verify-remote-screen-zoom.mjs --simulator=<udid>   已启动的 iOS 模拟器 Safari（当前朝向）
//   node scripts/verify-remote-screen-zoom.mjs --serve              只起页面，加 ?watch 可手动操作并打印测量值
// 可选：--transport=webrtc|jpeg  --only=display:1/fit|gestures|guide|slim|follow|dot|mouse|ball  --tag=before  --max-seconds=180
//   mouse 用 CDP 发浏览器鼠标事件；gestures、guide、slim、follow、dot、ball 发真实触摸，只在 Chromium 里跑；截图在 /tmp/touch-guide-<朝向>-<名>.png
//   、/tmp/slim-toolbar-<朝向>-<名>.png、/tmp/follow-cursor-[dot-]<朝向>-<名>.png 和 /tmp/edge-ball-<朝向>-<名>.png
// 截图：/tmp/rs-zoom-<tag>-<引擎>-<朝向>-<传输>-3x-{display,window}.png。有失败项时退出码 1。
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createNetServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';

const REPO = path.resolve(import.meta.dirname, '..');
const arg = (name) =>
  process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? null;
const SIMULATOR = arg('simulator');
const SERVE = process.argv.includes('--serve');
const TAG = arg('tag') ?? 'after';
const TRANSPORTS = arg('transport') ? [arg('transport')] : ['webrtc', 'jpeg'];
const ONLY = arg('only');
const PAGE_TIMEOUT_MS = 240_000;
const CHROMIUM = path.join(
  os.homedir(),
  'Library/Caches/ms-playwright/chromium_headless_shell-1234/chrome-headless-shell-mac-arm64/chrome-headless-shell'
);

mkdirSync(path.join(REPO, 'node_modules/.cache'), { recursive: true });
const WORK = mkdtempSync(path.join(REPO, 'node_modules/.cache/verify-remote-screen-zoom-'));
let browser = null;
let takeShot = async () => {};
let touch = null;
let mouse = null;
let reduceMotion = async () => {};
let onReport = () => {};
let progress = '';

process.on('exit', () => {
  browser?.kill('SIGKILL');
  rmSync(WORK, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => process.exit(1));
const MAX_SECONDS = Number(arg('max-seconds'));
if (MAX_SECONDS > 0) {
  setTimeout(() => {
    console.error(`超过 ${MAX_SECONDS} 秒，中止；最后进度：${progress}`);
    process.exit(1);
  }, MAX_SECONDS * 1000);
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = createNetServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

async function body(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

const hostApi = {
  name: 'remote-screen-zoom-host',
  configurePreviewServer(server) {
    server.middlewares.use(async (req, res, next) => {
      const url = new URL(req.url, 'http://x');
      if (!url.pathname.startsWith('/__')) return next();
      const text = await body(req);
      if (url.pathname === '/__shot') await takeShot(url.searchParams.get('name'));
      if (url.pathname === '/__touch') await touch(JSON.parse(text));
      if (url.pathname === '/__mouse') await mouse(JSON.parse(text));
      if (url.pathname === '/__calm') await reduceMotion(text === 'on');
      if (url.pathname === '/__log') console.log(text);
      if (url.pathname === '/__progress') progress = text;
      if (url.pathname === '/__report') onReport(JSON.parse(text));
      res.end('ok');
    });
  },
};

async function startPage() {
  // viewport 与手机壳一致
  const shell = readFileSync(path.join(REPO, 'packages/phone/index.html'), 'utf8');
  const viewport = /name="viewport"\s+content="([^"]+)"/.exec(shell)?.[1];
  if (!viewport) throw new Error('packages/phone/index.html 里没找到 viewport');
  writeFileSync(
    path.join(WORK, 'index.html'),
    `<!doctype html><html lang="zh" class="dark"><head><meta charset="utf-8"><meta name="viewport" content="${viewport}"></head><body><div id="root"></div><script type="module" src="./main.tsx"></script></body></html>`
  );
  writeFileSync(
    path.join(WORK, 'style.css'),
    `@import "${REPO}/src/renderer/styles/globals.css";\n@source "${REPO}/src/renderer";\n`
  );
  writeFileSync(
    path.join(WORK, 'i18n.ts'),
    `import { translate } from '@shared/i18n';\nconst t = (key: string, params?: Record<string, string | number>) => translate('zh', key, params);\nexport const useI18n = () => ({ t, locale: 'zh' });\n`
  );
  writeFileSync(
    path.join(WORK, 'main.tsx'),
    `import './style.css';\nimport '${REPO}/scripts/verify-remote-screen-zoom/page.tsx';\n`
  );
  const [{ build, preview }, { default: react }, { default: tailwindcss }] = await Promise.all([
    import('vite'),
    import('@vitejs/plugin-react'),
    import('@tailwindcss/vite'),
  ]);
  const port = Number(arg('port')) || (await freePort());
  const config = {
    configFile: false,
    root: WORK,
    logLevel: 'warn',
    plugins: [react(), tailwindcss(), hostApi],
    resolve: {
      alias: [
        { find: /^@\/i18n$/, replacement: path.join(WORK, 'i18n.ts') },
        { find: '@shared', replacement: path.join(REPO, 'src/shared') },
        { find: '@enso/pair', replacement: path.join(REPO, 'packages/pair/src/index.ts') },
        { find: '@', replacement: path.join(REPO, 'src/renderer') },
      ],
    },
    build: { outDir: path.join(WORK, 'dist'), minify: false, chunkSizeWarningLimit: 20_000 },
    preview: { host: '127.0.0.1', port, strictPort: true },
  };
  await build(config);
  await preview(config);
  return `http://127.0.0.1:${port}/index.html`;
}

async function startChromium() {
  if (!existsSync(CHROMIUM)) throw new Error(`缺 Chromium：${CHROMIUM}`);
  const port = await freePort();
  browser = spawn(
    CHROMIUM,
    [`--remote-debugging-port=${port}`, `--user-data-dir=${WORK}/profile`, 'about:blank'],
    { stdio: 'ignore' }
  );
  let target;
  for (let i = 0; i < 100 && !target; i++) {
    await new Promise((r) => setTimeout(r, 100));
    target = await fetch(`http://127.0.0.1:${port}/json/list`)
      .then((r) => r.json())
      .then((list) => list.find((t) => t.type === 'page'))
      .catch(() => null);
  }
  if (!target) throw new Error('Chromium 没起来');
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = reject;
  });
  let id = 0;
  const waiting = new Map();
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    waiting.get(msg.id)?.(msg);
    waiting.delete(msg.id);
    if (msg.method === 'Runtime.exceptionThrown') {
      console.error('页面异常', msg.params.exceptionDetails.exception?.description);
    }
  };
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const n = ++id;
      waiting.set(n, (m) => (m.error ? reject(new Error(m.error.message)) : resolve(m.result)));
      ws.send(JSON.stringify({ id: n, method, params }));
    });
  await send('Runtime.enable');
  return send;
}

async function runPage(url, open) {
  const report = new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`页面 ${url} 超时；最后进度：${progress || '页面没跑起来'}`)),
      PAGE_TIMEOUT_MS
    );
    onReport = (r) => {
      clearTimeout(timer);
      resolve(r);
    };
  });
  await open(url);
  const r = await report;
  const failed = r.results.filter((x) => !x.ok);
  console.log(
    `\n## ${r.label}  ${r.view}@${r.dpr}  ${r.results.length - failed.length}/${r.results.length} 通过\n   ${r.ua}`
  );
  for (const x of r.results) console.log(`${x.ok ? 'PASS' : 'FAIL'} ${x.label}  ${x.detail}`);
  return failed.length + (r.results.length === 0 ? 1 : 0);
}

const page = await startPage();
if (SERVE) {
  console.log(`${page}?watch&transport=webrtc`);
} else {
  let failures = 0;
  const query = (transport, label) =>
    `${page}?${new URLSearchParams({ transport, label, ...(ONLY ? { only: ONLY } : {}), ...(touch ? { touch: '1' } : {}) })}`;
  if (SIMULATOR) {
    for (const transport of TRANSPORTS) {
      const label = `safari-${arg('orientation') ?? 'portrait'}-${transport}`;
      takeShot = async (name) => {
        const file = `/tmp/rs-zoom-${TAG}-${label}-${name}.png`;
        execFileSync('xcrun', ['simctl', 'io', SIMULATOR, 'screenshot', file], { stdio: 'ignore' });
        console.log(`截图 ${file}`);
      };
      failures += await runPage(query(transport, label), async (url) => {
        execFileSync('xcrun', ['simctl', 'openurl', SIMULATOR, url]);
      });
    }
  } else {
    const send = await startChromium();
    await send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
    reduceMotion = (on) =>
      send('Emulation.setEmulatedMedia', {
        features: [{ name: 'prefers-reduced-motion', value: on ? 'reduce' : '' }],
      });
    // 页面的往返会拖慢节奏，一串操作在这边按时间发完
    const play = async (method, steps) => {
      const acks = [];
      for (const { wait = 0, ...event } of steps) {
        if (wait) await new Promise((r) => setTimeout(r, wait));
        acks.push(send(method, event));
      }
      await Promise.all(acks);
    };
    touch = (steps) => play('Input.dispatchTouchEvent', steps);
    mouse = (steps) =>
      play(
        'Input.dispatchMouseEvent',
        steps.map((step) => ({
          button: step.type === 'mouseMoved' && !step.buttons ? 'none' : 'left',
          clickCount: step.type === 'mouseMoved' ? 0 : 1,
          ...step,
        }))
      );
    for (const [orientation, width, height] of [
      ['portrait', 440, 956],
      ['landscape', 956, 440],
    ]) {
      await send('Emulation.setDeviceMetricsOverride', {
        width,
        height,
        deviceScaleFactor: 3,
        mobile: true,
      });
      for (const transport of TRANSPORTS) {
        const label = `chromium-${orientation}-${transport}`;
        takeShot = async (name) => {
          const { data } = await send('Page.captureScreenshot', { format: 'png' });
          const file =
            ONLY === 'guide'
              ? `/tmp/touch-guide-${orientation}-${name}.png`
              : ONLY === 'slim'
                ? `/tmp/slim-toolbar-${arg('tag') ? `${TAG}-` : ''}${orientation}-${name}.png`
                : ONLY === 'follow' || ONLY === 'dot'
                  ? `/tmp/follow-cursor-${ONLY === 'dot' ? 'dot-' : ''}${orientation}-${name}.png`
                  : ONLY === 'ball'
                    ? `/tmp/edge-ball-${orientation}-${name}.png`
                    : `/tmp/rs-zoom-${TAG}-${label}-${name}.png`;
          writeFileSync(file, Buffer.from(data, 'base64'));
          console.log(`截图 ${file}`);
        };
        failures += await runPage(query(transport, label), (url) => send('Page.navigate', { url }));
      }
    }
  }
  console.log(failures ? `\n${failures} 项失败` : '\n全部通过');
  process.exit(failures ? 1 : 0);
}
