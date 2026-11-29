#!/usr/bin/env node
// 秘书待办行：手机触屏上派发/编辑/删除一点就生效，不会穿透成整行展开收起；标题在按钮前截断。
// 隔离 userData + fake provider + ENSO_VERIFY=1 共享验收 Electron 副本，不碰真实数据，也不连 9222。
//   node scripts/verify-todo-row-touch.mjs [--before|--after] [--browser] [--keep]
// 截图：/tmp/todo-row-touch-{before,after}.png（390×844，触摸模拟，关动画）
// --browser：共享验收 Electron 副本起不来时的退路。vite 只挂真实 SecretaryWorkbench + globals.css，
// electronAPI 换成内存假实现，用独立 profile 的无头 Chrome 渲染同一套手机视口与触摸断言。
// --before：断言失败是预期，截图照拍，非零退出。整体 3 分钟硬超时，退出时清掉自己起的进程。
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import path from 'node:path';
import { uiElementElectron } from './verify-electron.mjs';
import {
  keepRequested,
  mergeOwnedPids,
  ownedProcessGroups,
  reservePorts,
} from './verify-secretary-isolation.mjs';

const startedAt = Date.now();
const REPO = path.resolve(import.meta.dirname, '..');
const PHASE = process.argv.includes('--before') ? 'before' : 'after';
const BROWSER = process.argv.includes('--browser');
const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const KEEP = keepRequested(process.env, process.argv);
const SHOT = `/tmp/todo-row-touch-${PHASE}.png`;
const PHONE = { width: 390, height: 844 };
const ART = mkdtempSync('/tmp/todo-row-touch-');
const ENV = `${ART}-env`;
// 浏览器退路的入口要能解析仓库依赖，放进仓库 node_modules 的缓存目录（已 gitignore），退出时删掉
const HARNESS = path.join(REPO, 'node_modules', '.cache', path.basename(ART));
const settingsFile = path.join(ENV, 'settings.json');

// 对着用户截图里的五条：有详情的、旧版长单行（可展开）、短标题（不可展开）
const TODOS = [
  {
    text: '0.3.14 正式版发布一段时间、多数用户已升级后清理旧迁移代码',
    detail: '确认遥测里旧版本占比低于 5% 后再删',
  },
  {
    text: '下一个正式版 v0.3.15 发布后，确认第一个 Beta 版本号是 0.3.16-beta.1（#502 新的 Beta 计数规则第一次实际生效）',
  },
  { text: '装上含 #504 的版本后：在秘书「联系方式 → 主人身份」里填 GitHub 登录名并验证' },
  { text: '等用户决定：手机端是否允许选 agy cli；#685 安全区适配是否一起做' },
  { text: '写周报' },
];

let CDP_PORT = 0;
let FAKE_PORT = 0;
let RENDERER_PORT = 0;
let portLease = null;
const children = [];
const trackedPids = [];
const failures = [];
let viteServer = null;

const log = (message) =>
  console.log(`[${((Date.now() - startedAt) / 1000).toFixed(1)}s] ${message}`);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

setTimeout(() => {
  console.error(`\nFAIL todo-row-touch: 3 分钟硬超时 (${Date.now() - startedAt}ms)`);
  try {
    signalOwned('SIGKILL');
  } catch {
    // 进程表读不到就直接退出
  }
  if (!KEEP) removeIsolate();
  process.exit(2);
}, 180_000).unref();

function removeIsolate() {
  for (const dir of [ENV, `${ENV}-proj`, ART]) {
    if (dir.startsWith('/tmp/')) rmSync(dir, { recursive: true, force: true });
  }
  rmSync(HARNESS, { recursive: true, force: true });
}

function check(ok, label, detail) {
  if (ok) {
    log(`  PASS ${label}`);
    return;
  }
  failures.push({ label, detail });
  log(`  FAIL ${label} ${JSON.stringify(detail)}`);
}

function listProcesses() {
  const listed = spawnSync('ps', ['-ax', '-o', 'pid=,ppid=,pgid='], { encoding: 'utf8' });
  if (listed.status !== 0) return [];
  return listed.stdout.split('\n').flatMap((line) => {
    const [pid, ppid, pgid] = line.trim().split(/\s+/).map(Number);
    return pid && ppid && pgid ? [{ pid, ppid, pgid }] : [];
  });
}

function signalOwned(signal) {
  const processes = listProcesses();
  const roots = children.flatMap(({ child }) => (Number.isInteger(child.pid) ? [child.pid] : []));
  const owned = mergeOwnedPids(trackedPids, processes, roots);
  trackedPids.length = 0;
  trackedPids.push(...owned);
  const selfGroup = processes.find((proc) => proc.pid === process.pid)?.pgid;
  for (const pgid of ownedProcessGroups(processes, owned)) {
    if (pgid === selfGroup) continue;
    try {
      process.kill(-pgid, signal);
    } catch {
      // 这一组已经没人
    }
  }
  for (const pid of owned) {
    if (pid === process.pid) continue;
    try {
      process.kill(pid, signal);
    } catch {
      // 已经退出
    }
  }
}

function listenLoopback(port) {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      const address = server.address();
      resolve({
        port: typeof address === 'object' && address ? address.port : port,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

async function waitFor(probe, label, timeoutMs, intervalMs = 200) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await probe();
    if (last) return last;
    await sleep(intervalMs);
  }
  throw new Error(`timeout waiting for ${label} (last: ${JSON.stringify(last)})`);
}

function start(name, command, args, env) {
  const child = spawn(command, args, {
    cwd: REPO,
    env: { ...process.env, ...env },
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const chunks = [];
  const collect = (buf) => {
    chunks.push(buf.toString('utf8'));
    if (chunks.length > 400) chunks.shift();
  };
  child.stdout.on('data', collect);
  child.stderr.on('data', collect);
  children.push({ name, child, chunks });
}

let finishing = null;
function finish(code) {
  if (!finishing) {
    finishing = (async () => {
      try {
        await portLease?.release();
        await viteServer?.close();
        signalOwned('SIGTERM');
        await sleep(800);
        signalOwned('SIGKILL');
        await sleep(200);
        if (KEEP) log(`  kept ${ART}`);
        else removeIsolate();
      } catch (error) {
        console.error(error);
        code = 1;
      }
      process.exit(code);
    })();
  }
  return finishing;
}

const PRELUDE = `
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 8000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { const v = fn(); if (v) return v; await sleep(80); }
  return null;
};
const rows = () => [...document.querySelectorAll('[data-enso="secretary-todo"]')];
`;

async function connect() {
  const list = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();
  const target = list.find(
    (page) => page.type === 'page' && (BROWSER || page.url.includes('index.html'))
  );
  if (!target) throw new Error('index.html page target not found');
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  const pending = new Map();
  let id = 0;
  socket.onmessage = (event) => {
    const message = JSON.parse(event.data);
    pending.get(message.id)?.(message);
    pending.delete(message.id);
  };
  await new Promise((resolve, reject) => {
    socket.onopen = resolve;
    socket.onerror = reject;
  });
  const send = (method, params = {}) =>
    new Promise((resolve) => {
      const next = ++id;
      pending.set(next, resolve);
      socket.send(JSON.stringify({ id: next, method, params }));
    });
  await send('Runtime.enable');
  await send('Page.enable');
  await send('Emulation.setFocusEmulationEnabled', { enabled: true });
  const evaluate = async (expression) => {
    const reply = await send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (reply.error) throw new Error(`cdp ${reply.error.message}`);
    const details = reply.result?.exceptionDetails;
    if (details) throw new Error(`eval failed: ${details.exception?.description ?? ''}`);
    return reply.result?.result?.value;
  };
  return {
    send,
    evaluate,
    async json(body) {
      const raw = await evaluate(`(async () => { ${PRELUDE} ${body} })()`);
      return raw === undefined ? undefined : JSON.parse(raw);
    },
    close: () => socket.close(),
  };
}

async function prepareEnv() {
  mkdirSync(ART, { recursive: true });
  const made = spawnSync(
    process.execPath,
    ['.agents/skills/enso-cdp/scripts/mk-env.mjs', ENV, '1'],
    { cwd: REPO, stdio: 'inherit' }
  );
  if (made.status !== 0) throw new Error(`mk-env exited ${made.status}`);
  const settings = JSON.parse(readFileSync(settingsFile, 'utf8'));
  settings['enso-settings'].state.secretaryEnabled = true;
  settings['enso-settings'].state.language = 'zh';
  for (const provider of settings['enso-settings'].state.providers ?? []) {
    provider.baseUrl = `http://127.0.0.1:${FAKE_PORT}`;
  }
  writeFileSync(settingsFile, JSON.stringify(settings));
}

async function startDev() {
  start('dev', 'pnpm', ['dev'], {
    ENSO_USER_DATA_DIR: ENV,
    ENSO_CDP_PORT: String(CDP_PORT),
    ENSO_RENDERER_PORT: String(RENDERER_PORT),
    ENSO_VERIFY: '1',
    ELECTRON_EXEC_PATH: uiElementElectron(createRequire(import.meta.url)('electron')),
  });
  const dev = children.find((entry) => entry.name === 'dev').child;
  await waitFor(
    async () => {
      if (dev.exitCode !== null) throw new Error(`pnpm dev 提前退出 ${dev.exitCode}`);
      try {
        const list = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();
        return list.some((entry) => entry.type === 'page' && entry.url.includes('index.html'));
      } catch {
        return false;
      }
    },
    'dev CDP page',
    120_000,
    400
  );
  await waitFor(
    () => existsSync(path.join(ENV, 'DevToolsActivePort')),
    'DevToolsActivePort',
    20_000
  );
  const line = readFileSync(path.join(ENV, 'DevToolsActivePort'), 'utf8').split(/\r?\n/)[0].trim();
  if (CDP_PORT === 9222 || Number(line) !== CDP_PORT) {
    throw new Error(`DevToolsActivePort ${line} 不是本次隔离实例的 ${CDP_PORT}`);
  }
}

async function readyRenderer() {
  return waitFor(
    async () => {
      try {
        const page = await connect();
        const ready = await page.evaluate(`Boolean(
          window.__stores?.settings?.getState &&
          window.__stores?.secretary?.getState &&
          window.electronAPI?.secretary?.mutateTodo &&
          document.readyState === 'complete'
        )`);
        if (ready) return page;
        page.close();
      } catch {
        // 渲染进程还在起
      }
      return false;
    },
    'renderer ready',
    45_000,
    400
  );
}

async function phone(cdp) {
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: PHONE.width,
    height: PHONE.height,
    deviceScaleFactor: 2,
    mobile: true,
  });
  await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  await cdp.send('Emulation.setEmulatedMedia', {
    features: [
      { name: 'hover', value: 'none' },
      { name: 'pointer', value: 'coarse' },
      { name: 'prefers-reduced-motion', value: 'reduce' },
    ],
  });
  await cdp.evaluate(`(() => {
    const style = document.getElementById('enso-verify-freeze') ?? document.createElement('style');
    style.id = 'enso-verify-freeze';
    style.textContent = '*,*::before,*::after{animation:none!important;transition:none!important}';
    document.documentElement.appendChild(style);
    window.dispatchEvent(new Event('resize'));
  })()`);
  return waitFor(
    () =>
      cdp.json(`return JSON.stringify(
        window.innerWidth === ${PHONE.width} && matchMedia('(hover: none)').matches
          ? { w: innerWidth, h: innerHeight, hoverNone: true, coarse: matchMedia('(pointer: coarse)').matches }
          : null
      );`),
    'phone viewport',
    8_000,
    150
  );
}

async function seedElectron(cdp) {
  log('== 建秘书会话 + 五条待办');
  const setup = await cdp.json(`
    const SET = () => window.__stores.settings.getState();
    await until(() => SET().projects.some((p) => p.kind === 'secretary'), 30000);
    const saved = await window.electronAPI.secretary.saveProfile({
      name: '秘书', avatar: { color: '#6366f1' }, visibleProjectIds: 'all',
      maxRunningDispatches: 3, patrolEnabled: false, replyLanguage: 'ui', style: 'concise',
      notify: 'off', addressAs: null, dailyBriefAt: null,
    });
    if (!saved.ok) return JSON.stringify({ ok: false, error: saved.error });
    const secretary = window.__stores.secretary;
    const secretaryId = await secretary.getState().newSecretaryConversation();
    for (const todo of ${JSON.stringify([...TODOS].reverse())}) {
      await window.electronAPI.secretary.mutateTodo({ action: 'add', ...todo }, secretaryId);
    }
    window.__stores.sessions.getState().selectConversation(secretaryId);
    const ready = await until(() => rows().length === ${TODOS.length}, 6000);
    if (!ready) {
      [...document.querySelectorAll('button')]
        .find((b) => b.getAttribute('aria-label') === '折叠/展开右侧面板')
        ?.click();
    }
    await until(() => rows().length === ${TODOS.length}, 8000);
    return JSON.stringify({ ok: rows().length === ${TODOS.length}, secretaryId, rows: rows().length });
  `);
  log(`  ${JSON.stringify(setup)}`);
  if (!setup?.ok) throw new Error(`待办列表没出来 ${JSON.stringify(setup)}`);
}

function harnessEntry() {
  return `
const now = Date.now();
const todos = ${JSON.stringify(TODOS)}.map((todo, index) => ({
  id: 't' + index,
  ...todo,
  createdAt: now - index * 1000,
  updatedAt: now,
  ...(index === 0 ? { dueAt: now + 9 * 86400000 } : {}),
}));
let stores = null;
function mutate(request) {
  const state = stores.secretary.getState();
  const board = state.secretary.board;
  let next = board.todos;
  if (request.action === 'remove') next = next.filter((todo) => todo.id !== request.todoId);
  if (request.action === 'update') {
    next = next.map((todo) => (todo.id === request.todoId ? { ...todo, ...request } : todo));
    if (request.done) next = next.filter((todo) => todo.id !== request.todoId);
  }
  window.__mutations.push(request);
  stores.secretary.setState({ secretary: { ...state.secretary, board: { ...board, todos: next } } });
  return { ok: true };
}
window.__mutations = [];
const fake = (path) =>
  new Proxy(function () {}, {
    get(_target, key) {
      if (key === 'then') return undefined;
      if (key === Symbol.toPrimitive) return () => '';
      return fake([...path, String(key)]);
    },
    apply(_target, _self, args) {
      const name = path.at(-1) ?? '';
      if (/^on[A-Z]/.test(name)) return () => {};
      if (path.join('.') === 'secretary.mutateTodo') return Promise.resolve(mutate(args[0]));
      return Promise.resolve(undefined);
    },
  });
window.electronAPI = fake([]);
const [React, { createRoot }, secretary, settings, workbench, theme] = await Promise.all([
  import('react'),
  import('react-dom/client'),
  import('@/stores/secretary'),
  import('@/stores/settings'),
  import('@/components/secretary/SecretaryWorkbench'),
  import('@/lib/themeStyles'),
]);
stores = { secretary: secretary.useSecretaryStore };
settings.useSettingsStore.setState({ language: 'zh' });
try {
  theme.installThemeStyles();
} catch (error) {
  console.warn('theme', error);
}
const state = secretary.useSecretaryStore.getState();
secretary.useSecretaryStore.setState({
  secretary: { ...state.secretary, enabled: true, board: { needsYou: [], running: [], done: [], todos } },
});
createRoot(document.getElementById('root')).render(
  React.createElement(
    'div',
    { className: 'flex h-dvh flex-col bg-background text-foreground' },
    React.createElement(
      'div',
      { className: 'relative flex min-h-0 flex-1 flex-col overflow-y-auto' },
      React.createElement(workbench.SecretaryWorkbench, { name: '秘书' })
    )
  )
);
window.__harnessReady = true;
`;
}

async function startBrowser() {
  const harness = HARNESS;
  mkdirSync(harness, { recursive: true });
  writeFileSync(
    path.join(harness, 'index.html'),
    '<!doctype html><html lang="zh"><head><meta charset="UTF-8" /><meta name="viewport" content="width=device-width, initial-scale=1.0" /></head><body><div id="root"></div><script type="module" src="/main.tsx"></script></body></html>'
  );
  writeFileSync(
    path.join(harness, 'harness.css'),
    `@import "${path.join(REPO, 'src/renderer/styles/globals.css')}";\n@source "${path.join(REPO, 'src/renderer')}";\n`
  );
  writeFileSync(path.join(harness, 'main.tsx'), `import './harness.css';\n${harnessEntry()}`);
  const [{ createServer: createVite }, { default: react }, { default: tailwindcss }] =
    await Promise.all([
      import('vite'),
      import('@vitejs/plugin-react'),
      import('@tailwindcss/vite'),
    ]);
  viteServer = await createVite({
    configFile: false,
    root: harness,
    logLevel: 'warn',
    plugins: [react(), tailwindcss()],
    define: { 'import.meta.env.VITE_APP_VERSION': JSON.stringify('0.0.0-verify') },
    resolve: {
      alias: {
        '@': path.join(REPO, 'src/renderer'),
        '@shared': path.join(REPO, 'src/shared'),
        '@enso/pair': path.join(REPO, 'packages/pair/src/index.ts'),
      },
    },
    server: {
      host: '127.0.0.1',
      port: RENDERER_PORT,
      strictPort: true,
      fs: { allow: [REPO, ART] },
    },
  });
  await viteServer.listen();
  start('chrome', CHROME, [
    '--headless=new',
    `--remote-debugging-port=${CDP_PORT}`,
    `--user-data-dir=${path.join(ART, 'chrome-profile')}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--lang=zh-CN',
    'about:blank',
  ]);
  const chrome = children.find((entry) => entry.name === 'chrome').child;
  await waitFor(
    async () => {
      if (chrome.exitCode !== null) throw new Error(`Chrome 提前退出 ${chrome.exitCode}`);
      try {
        const list = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();
        return list.some((entry) => entry.type === 'page');
      } catch {
        return false;
      }
    },
    'headless Chrome CDP',
    30_000,
    200
  );
  const cdp = await connect();
  await cdp.send('Page.navigate', { url: `http://127.0.0.1:${RENDERER_PORT}/index.html` });
  await waitFor(
    () =>
      cdp.evaluate(
        `Boolean(window.__harnessReady) && document.querySelectorAll('[data-enso="secretary-todo"]').length === ${TODOS.length}`
      ),
    'harness rows',
    60_000,
    300
  );
  return cdp;
}

async function scene(cdp) {
  log('== 桌面鼠标（hover: hover）：操作平时隐藏、点不到、浮在蒙版上');
  await cdp.send('Emulation.setEmulatedMedia', {
    features: [
      { name: 'hover', value: 'hover' },
      { name: 'pointer', value: 'fine' },
    ],
  });
  const desktop = await cdp.json(`
    await sleep(100);
    return JSON.stringify(rows().map((row) => {
      const style = getComputedStyle(row.querySelector('[data-slot="hover-actions"]'));
      return [style.opacity, style.pointerEvents, style.position].join(' ');
    }));
  `);
  check(
    desktop.every((row) => row === '0 none absolute'),
    '桌面不变：平时 opacity 0、pointer-events none、absolute',
    desktop
  );

  log('== 切手机视口 + 触摸模拟');
  log(`  ${JSON.stringify(await phone(cdp))}`);
  const shown = await cdp.json(`
    const ok = await until(() => rows().length === ${TODOS.length} && rows()[0].getBoundingClientRect().width > 0, 8000);
    if (!ok) {
      [...document.querySelectorAll('button')]
        .find((b) => b.getAttribute('aria-label') === '折叠/展开右侧面板')
        ?.click();
      await until(() => rows()[0]?.getBoundingClientRect().width > 0, 6000);
    }
    rows()[0]?.scrollIntoView({ block: 'start' });
    await sleep(200);
    return JSON.stringify({ width: rows()[0]?.getBoundingClientRect().width ?? 0 });
  `);
  if (!(shown?.width > 0)) throw new Error(`手机视口下待办行不可见 ${JSON.stringify(shown)}`);

  const layout = await cdp.json(`
    return JSON.stringify(rows().map((row) => {
      const layer = row.querySelector('[data-slot="hover-actions"]');
      const title = row.querySelector('[data-enso="secretary-todo-toggle"] span, p');
      const buttons = [...layer.querySelectorAll('button')].map((b) => {
        const r = b.getBoundingClientRect();
        const x = r.x + r.width / 2;
        const y = r.y + r.height / 2;
        const hit = document.elementFromPoint(x, y);
        return { label: b.getAttribute('aria-label'), x, y, hitsSelf: Boolean(hit && b.contains(hit)), hit: hit?.closest('[data-enso]')?.getAttribute('data-enso') ?? hit?.tagName };
      });
      const style = getComputedStyle(layer);
      return {
        opacity: style.opacity,
        pointerEvents: style.pointerEvents,
        titleRight: title.getBoundingClientRect().right,
        layerLeft: layer.getBoundingClientRect().left,
        buttons,
      };
    }));
  `);
  check(
    layout.every((row) => row.opacity === '1'),
    '触屏上每行的操作直接显示',
    layout.map((row) => row.opacity)
  );
  check(
    layout.every((row) => row.buttons.every((b) => b.hitsSelf)),
    '按钮中心点命中按钮本身，不穿透到下面的标题',
    layout.map((row) => row.buttons.map((b) => `${b.label}->${b.hitsSelf ? 'self' : b.hit}`))
  );
  check(
    layout.every((row) => row.titleRight <= row.layerLeft + 0.5),
    '标题右边界不伸进按钮区',
    layout.map((row) => ({ titleRight: row.titleRight, layerLeft: row.layerLeft }))
  );

  log(`== 截图 ${SHOT}`);
  const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
  if (!shot.result?.data) throw new Error('empty screenshot');
  writeFileSync(SHOT, Buffer.from(shot.result.data, 'base64'));

  const tap = async (x, y) => {
    await cdp.send('Input.synthesizeTapGesture', { x, y, gestureSourceType: 'touch' });
    await sleep(350);
  };
  const state = () =>
    cdp.json(`return JSON.stringify({
      count: rows().length,
      expanded: rows().map((row) => row.querySelector('[data-enso="secretary-todo-toggle"]')?.getAttribute('aria-expanded') ?? null),
      editor: Boolean(document.querySelector('[data-enso="secretary-todo-editor"]')),
    });`);

  log('== 真触摸点标题：照旧展开收起');
  const titleBox = await cdp.json(`
    const r = rows()[1].querySelector('[data-enso="secretary-todo-toggle"] span').getBoundingClientRect();
    return JSON.stringify({ x: r.x + 20, y: r.y + r.height / 2 });
  `);
  await tap(titleBox.x, titleBox.y);
  const afterTitle = await state();
  check(afterTitle.expanded[1] === 'true', '点标题展开这一行', afterTitle);
  await tap(titleBox.x, titleBox.y);
  const collapsed = await state();
  check(collapsed.expanded[1] === 'false', '再点标题收起', collapsed);

  log('== 真触摸点删除');
  const del = layout[1].buttons.find((b) => b.label === '删除');
  await tap(del.x, del.y);
  const afterDelete = await state();
  check(
    afterDelete.count === TODOS.length - 1 && afterDelete.expanded.every((v) => v !== 'true'),
    '点删除只删掉这一条，不展开任何行',
    afterDelete
  );

  log('== 真触摸点编辑');
  const refreshed = await cdp.json(`
    const b = rows()[0].querySelector('button[aria-label="编辑"]').getBoundingClientRect();
    return JSON.stringify({ x: b.x + b.width / 2, y: b.y + b.height / 2 });
  `);
  await tap(refreshed.x, refreshed.y);
  const afterEdit = await state();
  check(afterEdit.editor, '点编辑打开编辑框', afterEdit);
}

async function main() {
  for (let attempt = 1; attempt <= 5; attempt++) {
    portLease = await reservePorts({}, listenLoopback);
    if (portLease.ports.cdp !== 9222) break;
    await portLease.release();
    portLease = null;
    if (attempt === 5) throw new Error('拒绝使用 9222');
  }
  CDP_PORT = portLease.ports.cdp;
  FAKE_PORT = portLease.ports.fake;
  RENDERER_PORT = portLease.ports.renderer;
  log(
    `== todo row touch (${PHASE}, ${BROWSER ? 'browser' : 'electron'}) dir ${ART} cdp=${CDP_PORT} renderer=${RENDERER_PORT}`
  );
  let cdp;
  if (BROWSER) {
    await portLease.release();
    cdp = await startBrowser();
  } else {
    await prepareEnv();
    await portLease.release('fake');
    start('fake-provider', process.execPath, ['scripts/fake-provider-issue-27.mjs'], {
      FAKE_PROVIDER_PORT: String(FAKE_PORT),
    });
    await portLease.release('cdp');
    await portLease.release('renderer');
    await startDev();
    cdp = await readyRenderer();
    await seedElectron(cdp);
  }
  try {
    await scene(cdp);
  } finally {
    cdp.close();
  }
  log(`\n== ${PHASE} 断言失败 ${failures.length} 条，耗时 ${Date.now() - startedAt}ms`);
  if (failures.length > 0) {
    console.error(JSON.stringify(failures, null, 2));
    await finish(1);
    return;
  }
  log('PASS');
  await finish(0);
}

process.on('SIGINT', () => void finish(130));
process.on('SIGTERM', () => void finish(143));
process.on('uncaughtException', (error) => {
  console.error(error);
  void finish(1);
});
process.on('unhandledRejection', (error) => {
  console.error(error);
  void finish(1);
});

main().catch(async (error) => {
  console.error(`\nFAIL ${error.message}`);
  for (const { name, chunks } of children) {
    if (chunks.length === 0) continue;
    console.error(`--- ${name} (tail) ---`);
    console.error(chunks.join('').slice(-2000));
  }
  await finish(1);
});
