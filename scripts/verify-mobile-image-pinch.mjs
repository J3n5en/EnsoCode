#!/usr/bin/env node
// 消息图片全屏预览（ZoomableImage）在手机上能双指缩放、缩放后单指拖动，页面本身不被缩放；桌面滚轮缩放。
//   node scripts/verify-mobile-image-pinch.mjs [--before|--after] [--ref=<git-ref>] [--keep]
// Linux 可跑：自己起 Xvfb，Electron 当浏览器，直接讲 CDP。vite 只挂真实 ZoomableImage + globals.css，
// 页面 viewport meta 从手机壳 packages/phone/index.html 原样读取（maximum-scale=1，浏览器自带的页面缩放失效）。
// 截图：/tmp/image-pinch-{before,after}-{mobile,desktop}.png
// --before：未修组件过不了的断言打印 EXPECTED-FAILURE，截图照拍，非零退出。
// --ref：挂 <git-ref> 里的 ZoomableImage.tsx 而不是工作区的（修复已在工作区时复现旧行为：--before --ref=HEAD）。
// --keep：不杀 Electron / Xvfb、不删 node_modules/.cache 下的临时目录。整体 180s 硬超时。
import { spawn, spawnSync } from 'node:child_process';
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer as createNetServer } from 'node:net';
import path from 'node:path';

const startedAt = Date.now();
const REPO = path.resolve(import.meta.dirname, '..');
const PHASE = process.argv.includes('--before') ? 'before' : 'after';
const KEEP = process.argv.includes('--keep');
const REF = process.argv.find((arg) => arg.startsWith('--ref='))?.slice('--ref='.length) ?? null;
const COMPONENT = 'src/renderer/components/chat/ZoomableImage.tsx';
const ELECTRON = path.join(REPO, 'node_modules/electron/dist/electron');
const XVFB = '/usr/bin/Xvfb';
const SHOT = {
  mobile: `/tmp/image-pinch-${PHASE}-mobile.png`,
  desktop: `/tmp/image-pinch-${PHASE}-desktop.png`,
};
const MOBILE = { width: 390, height: 844, deviceScaleFactor: 3, mobile: true };
const DESKTOP = { width: 1280, height: 860, deviceScaleFactor: 1, mobile: false };
const TRIGGER = 'button[title="pinch-test"]';

mkdirSync(path.join(REPO, 'node_modules', '.cache'), { recursive: true });
const HARNESS = mkdtempSync(
  path.join(REPO, 'node_modules', '.cache', 'verify-mobile-image-pinch-')
);

const children = [];
const results = [];
let vite = null;
let socket = null;

const log = (message) =>
  console.log(`[${((Date.now() - startedAt) / 1000).toFixed(1)}s] ${message}`);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const round = (value) => (typeof value === 'number' ? Math.round(value * 100) / 100 : value);

// ---------- 进程：每个子进程自成进程组，退出时连同后代一起杀 ----------

function descendants(roots) {
  const listed = spawnSync('ps', ['-ax', '-o', 'pid=,ppid='], { encoding: 'utf8' });
  const byParent = new Map();
  for (const line of listed.stdout?.split('\n') ?? []) {
    const [pid, ppid] = line.trim().split(/\s+/).map(Number);
    if (!pid) continue;
    byParent.set(ppid, [...(byParent.get(ppid) ?? []), pid]);
  }
  const found = new Set(roots);
  const queue = [...roots];
  while (queue.length > 0) {
    for (const pid of byParent.get(queue.shift()) ?? []) {
      if (!found.has(pid)) {
        found.add(pid);
        queue.push(pid);
      }
    }
  }
  return [...found];
}

function killOwned(signal) {
  const roots = children.flatMap(({ child }) => (child.pid ? [child.pid] : []));
  for (const pid of roots) {
    try {
      process.kill(-pid, signal);
    } catch {
      // 这一组已经没人
    }
  }
  for (const pid of descendants(roots)) {
    if (pid === process.pid) continue;
    try {
      process.kill(pid, signal);
    } catch {
      // 已经退出
    }
  }
}

function removeHarness() {
  if (HARNESS.includes(`${path.sep}node_modules${path.sep}.cache${path.sep}`)) {
    rmSync(HARNESS, { recursive: true, force: true });
  }
}

function start(name, command, args, env) {
  const logFile = path.join(HARNESS, `${name}.log`);
  const fd = openSync(logFile, 'a');
  const child = spawn(command, args, {
    cwd: HARNESS,
    env,
    detached: true,
    stdio: ['ignore', fd, fd],
  });
  closeSync(fd);
  children.push({ name, child, logFile });
  return child;
}

function tail(name) {
  const entry = children.find((item) => item.name === name);
  if (!entry || !existsSync(entry.logFile)) return '';
  return readFileSync(entry.logFile, 'utf8').slice(-1500);
}

process.on('exit', () => {
  if (KEEP) return;
  killOwned('SIGKILL');
  removeHarness();
});

setTimeout(() => {
  console.error(`\nFAIL image-pinch: 180s 硬超时 (${Date.now() - startedAt}ms)`);
  if (!KEEP) {
    killOwned('SIGKILL');
    removeHarness();
  }
  process.exit(2);
}, 180_000).unref();

let finishing = null;
function finish(code) {
  finishing ??= (async () => {
    socket?.close();
    await vite?.close().catch(() => {});
    if (KEEP) {
      log(`--keep: ${HARNESS}; pids ${children.map(({ name, child }) => `${name}=${child.pid}`)}`);
      for (const { child } of children) child.unref();
    } else {
      killOwned('SIGTERM');
      await sleep(500);
      killOwned('SIGKILL');
      removeHarness();
    }
    process.exitCode = code;
    setTimeout(() => process.exit(code), 3000).unref();
  })();
  return finishing;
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

async function until(probe, timeoutMs, intervalMs = 100) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await probe();
    if (value) return value;
    await sleep(intervalMs);
  }
  return null;
}

// ---------- 断言：unfixed 标记的是未修组件过不了的那几条 ----------

function check(label, ok, detail, { unfixed = false } = {}) {
  let status = ok ? 'PASS' : 'FAIL';
  if (!ok && unfixed && PHASE === 'before') status = 'EXPECTED-FAILURE';
  const note = ok && unfixed && PHASE === 'before' ? '  (--before 本应失败：修复已在工作区？)' : '';
  results.push({ label, status });
  log(`${status.padEnd(16)} ${label}  ${detail}${note}`);
}

// ---------- 页面：真实 ZoomableImage + 手机壳的 viewport meta ----------

function shellViewportMeta() {
  const file = path.join(REPO, 'packages/phone/index.html');
  const html = readFileSync(file, 'utf8');
  const meta = /<meta\s+name="viewport"\s+content="([^"]+)"/.exec(html)?.[1];
  if (!meta) throw new Error('packages/phone/index.html 里没找到 viewport meta');
  return meta;
}

const ENTRY = `import './harness.css';
import React from 'react';
import { createRoot } from 'react-dom/client';
import { ZoomableImage } from '@/components/chat/ZoomableImage';

function makeImage() {
  const canvas = document.createElement('canvas');
  canvas.width = 1600;
  canvas.height = 1200;
  const g = canvas.getContext('2d');
  const grad = g.createLinearGradient(0, 0, 1600, 1200);
  grad.addColorStop(0, '#1e3a8a');
  grad.addColorStop(1, '#f59e0b');
  g.fillStyle = grad;
  g.fillRect(0, 0, 1600, 1200);
  g.strokeStyle = 'rgba(255,255,255,0.55)';
  g.lineWidth = 2;
  g.font = '18px sans-serif';
  g.fillStyle = '#fff';
  for (let x = 0; x <= 1600; x += 100) { g.beginPath(); g.moveTo(x, 0); g.lineTo(x, 1200); g.stroke(); }
  for (let y = 0; y <= 1200; y += 100) { g.beginPath(); g.moveTo(0, y); g.lineTo(1600, y); g.stroke(); }
  for (let x = 0; x < 1600; x += 100) for (let y = 0; y < 1200; y += 100) g.fillText(x / 100 + ',' + y / 100, x + 8, y + 24);
  g.font = 'bold 72px sans-serif';
  g.fillText('pinch-test 1600x1200', 360, 640);
  return canvas.toDataURL('image/png');
}

window.__harness = {
  ready: false,
  twoFingerMoves: 0,
  open() { document.querySelector('${TRIGGER}')?.click(); },
};
window.addEventListener('touchmove', (event) => {
  if (event.touches.length === 2) window.__harness.twoFingerMoves += 1;
}, { capture: true, passive: true });

createRoot(document.getElementById('root')).render(
  React.createElement('main', { className: 'min-h-dvh bg-background p-4 text-foreground' },
    React.createElement('p', { className: 'mb-3 text-sm' }, 'image pinch harness'),
    React.createElement(ZoomableImage, {
      src: makeImage(),
      title: 'pinch-test',
      alt: 'pinch-test',
      className: 'h-auto w-64 rounded-md',
      frameClassName: 'block',
    })
  )
);
window.__harness.ready = true;
`;

async function startVite(meta) {
  writeFileSync(
    path.join(HARNESS, 'index.html'),
    `<!doctype html><html lang="zh"><head><meta charset="utf-8" /><meta name="viewport" content="${meta}" /></head><body><div id="root"></div><script type="module" src="/main.tsx"></script></body></html>`
  );
  writeFileSync(
    path.join(HARNESS, 'harness.css'),
    `@import "${path.join(REPO, 'src/renderer/styles/globals.css')}";\n@source "${path.join(REPO, 'src/renderer')}";\n`
  );
  writeFileSync(
    path.join(HARNESS, 'i18n-stub.ts'),
    'export const useI18n = () => ({ t: (key: string) => key });\n'
  );
  writeFileSync(path.join(HARNESS, 'main.tsx'), ENTRY);
  const alias = [
    { find: /^@\/i18n$/, replacement: path.join(HARNESS, 'i18n-stub.ts') },
    { find: '@shared', replacement: path.join(REPO, 'src/shared') },
    { find: '@', replacement: path.join(REPO, 'src/renderer') },
  ];
  if (REF) {
    const shown = spawnSync('git', ['show', `${REF}:${COMPONENT}`], {
      cwd: REPO,
      encoding: 'utf8',
    });
    if (shown.status !== 0) throw new Error(`git show ${REF}:${COMPONENT} 失败 ${shown.stderr}`);
    const file = path.join(HARNESS, 'ZoomableImage.ref.tsx');
    writeFileSync(file, shown.stdout);
    alias.unshift({ find: /^@\/components\/chat\/ZoomableImage$/, replacement: file });
  }
  const [{ createServer }, { default: react }, { default: tailwindcss }] = await Promise.all([
    import('vite'),
    import('@vitejs/plugin-react'),
    import('@tailwindcss/vite'),
  ]);
  const port = await freePort();
  vite = await createServer({
    configFile: false,
    root: HARNESS,
    cacheDir: path.join(HARNESS, '.vite'),
    logLevel: 'warn',
    plugins: [react(), tailwindcss()],
    resolve: { alias },
    server: { host: '127.0.0.1', port, strictPort: true, fs: { allow: [REPO] } },
  });
  await vite.listen();
  return `http://127.0.0.1:${port}/index.html`;
}

// ---------- Xvfb + Electron ----------

async function startXvfb() {
  for (let attempt = 0; attempt < 12; attempt++) {
    const display = 120 + Math.floor(Math.random() * 600);
    if (existsSync(`/tmp/.X${display}-lock`) || existsSync(`/tmp/.X11-unix/X${display}`)) continue;
    const child = start(`xvfb-${display}`, XVFB, [
      `:${display}`,
      '-screen',
      '0',
      '1400x1000x24',
      '-nolisten',
      'tcp',
    ]);
    const up = await until(
      () => (child.exitCode !== null ? 'exited' : existsSync(`/tmp/.X11-unix/X${display}`) && 'up'),
      5000
    );
    if (up === 'up') return display;
  }
  throw new Error('Xvfb 起不来（12 个 display 都失败）');
}

async function startElectron(display, url) {
  const app = path.join(HARNESS, 'electron-app');
  mkdirSync(app, { recursive: true });
  writeFileSync(path.join(app, 'package.json'), '{"name":"image-pinch-harness","main":"main.cjs"}');
  writeFileSync(
    path.join(app, 'main.cjs'),
    `const { app, BrowserWindow } = require('electron');
app.whenReady().then(() => {
  const win = new BrowserWindow({ width: 1400, height: 1000, show: true, webPreferences: { backgroundThrottling: false } });
  win.loadURL(process.env.PINCH_URL);
  win.focus();
});
app.on('window-all-closed', () => app.quit());
`
  );
  let port = await freePort();
  while (port === 9222) port = await freePort();
  const env = { ...process.env, DISPLAY: `:${display}`, PINCH_URL: url };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = start(
    'electron',
    ELECTRON,
    [
      '--no-sandbox',
      '--disable-gpu',
      '--disable-dev-shm-usage',
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${path.join(HARNESS, 'electron-profile')}`,
      app,
    ],
    env
  );
  const target = await until(async () => {
    if (child.exitCode !== null) throw new Error(`Electron 提前退出 ${child.exitCode}`);
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      return list.find((page) => page.type === 'page' && page.url.startsWith(url));
    } catch {
      return null;
    }
  }, 40_000);
  if (!target) throw new Error('Electron CDP 页面目标没出现');
  log(`   electron pid ${child.pid} cdp 127.0.0.1:${port}`);
  return target.webSocketDebuggerUrl;
}

// ---------- CDP ----------

async function connect(wsUrl) {
  socket = new WebSocket(wsUrl);
  const pending = new Map();
  let nextId = 0;
  socket.onmessage = (event) => {
    const message = JSON.parse(event.data);
    pending.get(message.id)?.(message);
    pending.delete(message.id);
  };
  await new Promise((resolve, reject) => {
    socket.onopen = resolve;
    socket.onerror = reject;
  });
  const send = async (method, params = {}) => {
    const id = ++nextId;
    const reply = await new Promise((resolve) => {
      pending.set(id, resolve);
      socket.send(JSON.stringify({ id, method, params }));
    });
    if (reply.error) throw new Error(`${method}: ${reply.error.message}`);
    return reply.result;
  };
  const evaluate = async (expression) => {
    const result = await send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (result.exceptionDetails) {
      throw new Error(`eval: ${result.exceptionDetails.exception?.description ?? expression}`);
    }
    return result.result?.value;
  };
  await send('Runtime.enable');
  await send('Page.enable');
  await send('Emulation.setFocusEmulationEnabled', { enabled: true });
  return { send, evaluate };
}

// 修复后的契约选择器优先；未修组件退回旧遮罩（data-enso-float 的 fixed 按钮）和它里面的 img
const STATE_JS = `(() => {
  const root = document.querySelector('[data-enso="image-lightbox"]');
  const overlay = root ?? document.querySelector('[data-enso-float]');
  const base = {
    vvScale: window.visualViewport ? window.visualViewport.scale : null,
    innerWidth,
    innerHeight,
    twoFingerMoves: window.__harness ? window.__harness.twoFingerMoves : 0,
    meta: document.querySelector('meta[name="viewport"]')?.content ?? null,
  };
  if (!overlay) return { ...base, open: false };
  const contractImg = document.querySelector('[data-enso="image-lightbox-image"]');
  const img = contractImg ?? overlay.querySelector('img');
  const o = overlay.getBoundingClientRect();
  const state = {
    ...base,
    open: true,
    contractRoot: Boolean(root),
    contractImg: Boolean(contractImg),
    role: overlay.getAttribute('role'),
    dataZoom: overlay.getAttribute('data-zoom'),
    touchAction: getComputedStyle(overlay).touchAction,
    center: { x: o.left + o.width / 2, y: o.top + o.height / 2 },
    img: null,
  };
  if (!img) return state;
  const r = img.getBoundingClientRect();
  state.img = {
    x: r.left, y: r.top, w: r.width, h: r.height,
    layoutW: img.offsetWidth, layoutH: img.offsetHeight,
    loaded: img.complete && img.naturalWidth > 0,
    transform: img.style.transform || '',
  };
  return state;
})()`;

function parseTransform(transform) {
  const translate = /translate3d\(\s*(-?[\d.]+)px,\s*(-?[\d.]+)px/.exec(transform);
  const scale = /scale\(\s*(-?[\d.]+)/.exec(transform);
  return {
    tx: translate ? Number(translate[1]) : null,
    ty: translate ? Number(translate[2]) : null,
    scale: scale ? Number(scale[1]) : null,
  };
}

function describe(state) {
  if (!state?.open) return 'lightbox=closed';
  const img = state.img;
  const t = parseTransform(img?.transform ?? '');
  const visual = img?.layoutW ? img.w / img.layoutW : null;
  return `data-zoom=${state.dataZoom} transformScale=${t.scale} visualScale=${round(visual)} translate=${t.tx},${t.ty} vv.scale=${state.vvScale}`;
}

async function main() {
  const meta = shellViewportMeta();
  log(`== image pinch (${PHASE}) harness ${HARNESS}`);
  log(`   phone shell viewport meta: ${meta}`);
  log(`   component: ${REF ? `${COMPONENT} @ ${REF}` : `${COMPONENT} (working tree)`}`);
  const url = await startVite(meta);
  const display = await startXvfb();
  log(`   vite ${url}  Xvfb :${display}`);
  const { send, evaluate } = await connect(await startElectron(display, url));

  const readState = () => evaluate(STATE_JS);
  const settled = async () => {
    let previous = JSON.stringify(await readState());
    for (let i = 0; i < 12; i++) {
      await sleep(120);
      const next = await readState();
      if (JSON.stringify(next) === previous) return next;
      previous = JSON.stringify(next);
    }
    return JSON.parse(previous);
  };
  const loaded = (state) => (state.open && state.img?.loaded && state.img.w > 0 ? state : null);

  // dep 预构建可能在首屏后整页重载一次：标记存活 1.2s 才算就绪
  for (let attempt = 0; attempt < 4; attempt++) {
    const ready = await until(
      () =>
        evaluate(
          `Boolean(window.__harness?.ready && document.querySelector('${TRIGGER} img')?.complete)`
        ),
      60_000,
      200
    );
    if (!ready) throw new Error(`harness 页面没就绪\n${tail('electron')}`);
    await evaluate('window.__pinchMark = true');
    await sleep(1200);
    if (await evaluate('window.__pinchMark === true')) break;
  }
  await evaluate(`(() => {
    const style = document.createElement('style');
    style.textContent = '*,*::before,*::after{animation:none!important;transition:none!important}';
    document.head.appendChild(style);
  })()`);

  const point = (x, y, id) => ({ x, y, id, radiusX: 2, radiusY: 2, force: 1 });
  const touch = async (type, touchPoints) => {
    await send('Input.dispatchTouchEvent', { type, touchPoints });
    await sleep(20);
  };
  const pinch = async (cx, cy, from, to, steps = 6) => {
    await touch('touchStart', [point(cx - from / 2, cy, 0), point(cx + from / 2, cy, 1)]);
    for (let i = 1; i <= steps; i++) {
      const d = from + ((to - from) * i) / steps;
      await touch('touchMove', [point(cx - d / 2, cy, 0), point(cx + d / 2, cy, 1)]);
    }
    await touch('touchEnd', []);
  };
  const drag = async (x, y, dx, dy, steps = 6) => {
    await touch('touchStart', [point(x, y, 0)]);
    for (let i = 1; i <= steps; i++) {
      await touch('touchMove', [point(x + (dx * i) / steps, y + (dy * i) / steps, 0)]);
    }
    await touch('touchEnd', []);
  };
  // Input.synthesizeTapGesture 在这台 Linux Electron 上只发 touch/pointer 不补 click，真 touchStart/End 才会
  const tap = async (x, y) => {
    await touch('touchStart', [point(x, y, 0)]);
    await sleep(40);
    await touch('touchEnd', []);
  };
  const mouseClick = async (x, y) => {
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
    await send('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x,
      y,
      button: 'left',
      clickCount: 1,
    });
    await send('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x,
      y,
      button: 'left',
      clickCount: 1,
    });
  };
  const pressEscape = async () => {
    const key = {
      key: 'Escape',
      code: 'Escape',
      windowsVirtualKeyCode: 27,
      nativeVirtualKeyCode: 27,
    };
    await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...key });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', ...key });
    return (
      (await until(async () => ((await readState()).open ? null : 'closed'), 2000)) === 'closed'
    );
  };
  const trigger = () =>
    evaluate(`(() => {
      const el = document.querySelector('${TRIGGER}');
      if (!el) return null;
      const r = el.getBoundingClientRect();
      const x = r.left + r.width / 2;
      const y = r.top + r.height / 2;
      const hit = document.elementFromPoint(x, y);
      return { x, y, w: r.width, h: r.height, hitsSelf: Boolean(hit && el.contains(hit)), inView: r.bottom <= innerHeight && r.right <= innerWidth };
    })()`);
  const open = async (input) => {
    const box = await trigger();
    if (!box) return { via: 'no-trigger', state: await readState() };
    if (input === 'touch') {
      await tap(box.x, box.y);
    } else {
      await mouseClick(box.x, box.y);
    }
    let state = await until(async () => loaded(await readState()), 3000);
    if (state) return { via: input === 'touch' ? 'tap' : 'click', state: await settled() };
    await evaluate('window.__harness.open()');
    state = await until(async () => loaded(await readState()), 3000);
    return { via: 'hook', state: state ? await settled() : await readState() };
  };
  const screenshot = async (file) => {
    const shot = await send('Page.captureScreenshot', { format: 'png' });
    writeFileSync(file, Buffer.from(shot.data, 'base64'));
    log(`   screenshot ${file} (${Buffer.byteLength(shot.data, 'base64')} bytes)`);
  };
  const centerOf = (img) => ({ x: img.x + img.w / 2, y: img.y + img.h / 2 });

  // ===== 手机：390×844 dpr3，触摸模拟 =====
  log('== mobile 390x844 dpr3 touch');
  await send('Emulation.setDeviceMetricsOverride', MOBILE);
  await send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  await send('Emulation.setEmulatedMedia', {
    features: [
      { name: 'hover', value: 'none' },
      { name: 'pointer', value: 'coarse' },
    ],
  });
  await until(() => evaluate(`innerWidth === ${MOBILE.width}`), 5000);

  const mobileTrigger = await trigger();
  check(
    'mobile/trigger-visible',
    Boolean(mobileTrigger?.hitsSelf && mobileTrigger.inView && mobileTrigger.w > 0),
    `trigger=${JSON.stringify(mobileTrigger && { w: round(mobileTrigger.w), h: round(mobileTrigger.h), hitsSelf: mobileTrigger.hitsSelf })}`
  );

  const opened = await open('touch');
  const s0 = opened.state;
  check('mobile/opens', Boolean(loaded(s0)), `via=${opened.via} ${describe(s0)}`);
  if (!loaded(s0)) throw new Error('手机上打不开预览，后面的断言没法做');
  check(
    'mobile/dom-contract',
    s0.contractRoot && s0.contractImg && s0.role === 'dialog' && s0.touchAction === 'none',
    `[data-enso=image-lightbox]=${s0.contractRoot} [data-enso=image-lightbox-image]=${s0.contractImg} role=${s0.role} touch-action=${s0.touchAction}`,
    { unfixed: true }
  );
  check('mobile/initial-zoom-1', Number(s0.dataZoom) === 1 && s0.dataZoom !== null, describe(s0), {
    unfixed: true,
  });

  const pinchAt = centerOf(s0.img);
  const movesBefore = s0.twoFingerMoves;
  await pinch(pinchAt.x, pinchAt.y, 80, 300);
  const s1 = await settled();
  const z1 = Number(s1.dataZoom);
  const t1 = parseTransform(s1.img?.transform ?? '');
  const visual1 = s1.img ? s1.img.w / s1.img.layoutW : 0;
  check(
    'harness/two-finger-moves-delivered',
    s1.twoFingerMoves - movesBefore >= 5,
    `twoFingerTouchmove=${s1.twoFingerMoves - movesBefore} (pinch 80px→300px at ${round(pinchAt.x)},${round(pinchAt.y)})`
  );
  check('mobile/pinch-out-zooms', s1.open && z1 >= 1.8, describe(s1), { unfixed: true });
  check(
    'mobile/transform-follows-zoom',
    t1.scale !== null &&
      t1.scale >= 1.8 &&
      Math.abs(t1.scale - z1) <= 0.01 &&
      Math.abs(visual1 - z1) <= 0.05,
    `transformScale=${t1.scale} data-zoom=${s1.dataZoom} visualScale=${round(visual1)} (rendered ${round(s1.img?.w)}px / layout ${s1.img?.layoutW}px)`,
    { unfixed: true }
  );
  check('mobile/page-not-zoomed', s1.vvScale === 1, `visualViewport.scale=${s1.vvScale}`);

  const panFrom = centerOf(s1.img);
  await drag(panFrom.x, panFrom.y, -60, -40);
  const s2 = await settled();
  const t2 = parseTransform(s2.img?.transform ?? '');
  const dx = (t2.tx ?? 0) - (t1.tx ?? 0);
  const dy = (t2.ty ?? 0) - (t1.ty ?? 0);
  check(
    'mobile/one-finger-pan',
    s2.open && t2.tx !== null && Math.hypot(dx, dy) >= 20 && dx * -60 + dy * -40 > 0,
    `drag=-60,-40 translate ${t1.tx},${t1.ty} → ${t2.tx},${t2.ty} (Δ ${round(dx)},${round(dy)}) open=${s2.open}`,
    { unfixed: true }
  );
  await screenshot(SHOT.mobile);

  // 往右下拖 5 次共 1500px，图片必须仍盖住预览中心（平移被夹在图片范围内）
  for (let i = 0; i < 5; i++) await drag(MOBILE.width / 2 - 150, 150, 300, 300);
  const s3 = await settled();
  const t3 = parseTransform(s3.img?.transform ?? '');
  const covers =
    s3.open &&
    s3.img &&
    s3.img.x <= s3.center.x &&
    s3.img.x + s3.img.w >= s3.center.x &&
    s3.img.y <= s3.center.y &&
    s3.img.y + s3.img.h >= s3.center.y;
  check(
    'mobile/pan-clamped',
    Boolean(covers),
    `after 5×(+300,+300) translate=${t3.tx},${t3.ty} img=${round(s3.img?.x)},${round(s3.img?.y)} ${round(s3.img?.w)}x${round(s3.img?.h)} center=${round(s3.center?.x)},${round(s3.center?.y)} open=${s3.open}`
  );
  check('mobile/page-not-zoomed-after-pan', s3.vvScale === 1, `visualViewport.scale=${s3.vvScale}`);

  check('mobile/escape-closes', await pressEscape(), describe(await readState()));
  const reopened = await open('touch');
  check(
    'mobile/reopen-resets-zoom',
    Number(reopened.state.dataZoom) === 1 && reopened.state.dataZoom !== null,
    `via=${reopened.via} ${describe(reopened.state)}`,
    { unfixed: true }
  );

  const backdrop = await evaluate(`(() => {
    const overlay = document.querySelector('[data-enso="image-lightbox"]') ?? document.querySelector('[data-enso-float]');
    const points = [[innerWidth / 2, 30], [20, 30], [innerWidth / 2, innerHeight - 30], [20, innerHeight / 2]];
    const hit = points.find(([x, y]) => document.elementFromPoint(x, y) === overlay);
    return hit ? { x: hit[0], y: hit[1], onOverlay: true } : { x: points[0][0], y: points[0][1], onOverlay: false };
  })()`);
  await tap(backdrop.x, backdrop.y);
  const closedByTap = await until(async () => ((await readState()).open ? null : 'closed'), 2000);
  check(
    'mobile/backdrop-tap-closes',
    closedByTap === 'closed',
    `tap ${round(backdrop.x)},${round(backdrop.y)} onOverlay=${backdrop.onOverlay}`
  );

  // ===== 桌面：1280×860，鼠标滚轮 =====
  log('== desktop 1280x860 mouse');
  await send('Emulation.setTouchEmulationEnabled', { enabled: false });
  await send('Emulation.setDeviceMetricsOverride', DESKTOP);
  await send('Emulation.setEmulatedMedia', {
    features: [
      { name: 'hover', value: 'hover' },
      { name: 'pointer', value: 'fine' },
    ],
  });
  await until(() => evaluate(`innerWidth === ${DESKTOP.width}`), 5000);
  if ((await readState()).open) await pressEscape();
  const mouse = await open('mouse');
  const d0 = mouse.state;
  check('desktop/opens', Boolean(loaded(d0)), `via=${mouse.via} ${describe(d0)}`);
  if (!loaded(d0)) throw new Error('桌面上打不开预览');
  const wheelAt = centerOf(d0.img);
  await send('Input.dispatchMouseEvent', {
    type: 'mouseWheel',
    x: wheelAt.x,
    y: wheelAt.y,
    deltaX: 0,
    deltaY: -240,
  });
  const d1 = await settled();
  const visualD1 = d1.img ? d1.img.w / d1.img.layoutW : 0;
  check(
    'desktop/wheel-zooms',
    d1.open && Number(d1.dataZoom) > 1 && visualD1 > 1.05,
    `wheel deltaY=-240 at ${round(wheelAt.x)},${round(wheelAt.y)} ${describe(d1)}`,
    { unfixed: true }
  );
  await screenshot(SHOT.desktop);
  check('desktop/escape-closes', await pressEscape(), describe(await readState()));
}

function summarize() {
  const count = (status) => results.filter((item) => item.status === status).length;
  const pass = count('PASS');
  const expected = count('EXPECTED-FAILURE');
  const fail = count('FAIL');
  log(
    `== summary (${PHASE}): ${pass} PASS, ${expected} EXPECTED-FAILURE, ${fail} FAIL, ${Date.now() - startedAt}ms`
  );
  if (PHASE === 'before' && expected === 0 && fail === 0) {
    log('   --before 没复现任何失败：修复看来已经在工作区里');
  }
  return expected + fail > 0 ? 1 : 0;
}

process.on('SIGINT', () => void finish(130));
process.on('SIGTERM', () => void finish(143));

main()
  .then(() => finish(summarize()))
  .catch(async (error) => {
    console.error(`\nFAIL ${error.message}`);
    summarize();
    await finish(1);
  });
