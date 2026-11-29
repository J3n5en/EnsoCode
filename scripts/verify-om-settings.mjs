#!/usr/bin/env node
// 设置 → 运行时 → 上下文压缩策略：选「持续记忆」后的二级选项真机截图。
// 隔离 userData（mk-env）+ ENSO_VERIFY=1，不碰真实数据，也不连 9222。
//   node scripts/verify-om-settings.mjs [--keep]
// 截图：/tmp/om-settings-ratio.png、/tmp/om-settings-calibrated.png
// 整体 3 分钟硬超时（含 dev 冷启动）；所有等待都有上限；截图前关掉动画。
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
const KEEP = keepRequested(process.env, process.argv);
const ENV = mkdtempSync('/tmp/om-settings-env-');
const SHOT = (name) => `/tmp/om-settings-${name}.png`;
const PICKER = '[data-settings-row="general.smartCompactEnabled"]';
const children = [];
const trackedPids = [];
const failures = [];
let portLease = null;
let CDP_PORT = 0;
let RENDERER_PORT = 0;

const log = (message) =>
  console.log(`[${((Date.now() - startedAt) / 1000).toFixed(1)}s] ${message}`);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

setTimeout(() => {
  console.error(`\nFAIL om-settings: 3 分钟硬超时 (${Date.now() - startedAt}ms)`);
  try {
    signalOwned('SIGKILL');
  } catch {
    // 进程表读不到就直接退出
  }
  if (!KEEP) removeIsolate();
  process.exit(2);
}, 180_000).unref();

function removeIsolate() {
  for (const dir of [ENV, `${ENV}-proj`]) rmSync(dir, { recursive: true, force: true });
}

function check(ok, label, detail) {
  log(`  ${ok ? 'PASS' : 'FAIL'} ${label}${ok ? '' : ` ${JSON.stringify(detail)}`}`);
  if (!ok) failures.push({ label, detail });
}

function signalOwned(signal) {
  const listed = spawnSync('ps', ['-ax', '-o', 'pid=,ppid=,pgid='], { encoding: 'utf8' });
  const processes = [];
  for (const line of listed.status === 0 ? listed.stdout.split('\n') : []) {
    const [pid, ppid, pgid] = line.trim().split(/\s+/).map(Number);
    if (pid && ppid && pgid) processes.push({ pid, ppid, pgid });
  }
  const roots = children.flatMap((child) => (Number.isInteger(child.pid) ? [child.pid] : []));
  const owned = mergeOwnedPids(trackedPids, processes, roots);
  trackedPids.splice(0, trackedPids.length, ...owned);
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

let finishing = null;
function finish(code) {
  finishing ??= (async () => {
    await portLease?.release();
    signalOwned('SIGTERM');
    await sleep(800);
    signalOwned('SIGKILL');
    if (KEEP) log(`  kept ${ENV}`);
    else {
      removeIsolate();
      log(`  removed ${ENV}`);
    }
    process.exit(code);
  })();
  return finishing;
}

async function connect() {
  const list = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();
  const target = list.find((page) => page.type === 'page' && page.url.includes('index.html'));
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
  socket.onclose = () => {
    for (const resolve of pending.values()) resolve({ error: { message: 'CDP socket closed' } });
    pending.clear();
  };
  const send = (method, params = {}) =>
    new Promise((resolve) => {
      if (socket.readyState !== WebSocket.OPEN)
        return resolve({ error: { message: 'CDP socket closed' } });
      const next = ++id;
      pending.set(next, resolve);
      socket.send(JSON.stringify({ id: next, method, params }));
    });
  await send('Runtime.enable');
  await send('Page.enable');
  const evaluate = async (expression) => {
    const reply = await send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (reply.error) throw new Error(`cdp ${reply.error.message}`);
    const details = reply.result?.exceptionDetails;
    if (details) throw new Error(`eval failed: ${details.exception?.description ?? 'unknown'}`);
    return reply.result?.result?.value;
  };
  return { send, evaluate, close: () => socket.close() };
}

async function startDev() {
  const child = spawn('pnpm', ['dev'], {
    cwd: REPO,
    env: {
      ...process.env,
      ENSO_USER_DATA_DIR: ENV,
      ENSO_CDP_PORT: String(CDP_PORT),
      ENSO_RENDERER_PORT: String(RENDERER_PORT),
      ENSO_VERIFY: '1',
      // OM_VERIFY_STOCK_ELECTRON=1：不复制 Electron.app（受限沙箱里复制件拿不到 sandbox extension）
      ...(process.env.OM_VERIFY_STOCK_ELECTRON === '1'
        ? {}
        : { ELECTRON_EXEC_PATH: uiElementElectron(createRequire(import.meta.url)('electron')) }),
    },
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const tail = [];
  const collect = (buf) => {
    tail.push(buf.toString('utf8'));
    if (tail.length > 200) tail.shift();
  };
  child.stdout.on('data', collect);
  child.stderr.on('data', collect);
  child.tail = tail;
  children.push(child);
  let exited = null;
  child.once('exit', (code) => {
    exited = code ?? 'signal';
  });
  await waitFor(
    async () => {
      if (exited !== null) throw new Error(`pnpm dev exited ${exited} before CDP was ready`);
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
  const portFile = path.join(ENV, 'DevToolsActivePort');
  await waitFor(() => existsSync(portFile), 'isolated DevToolsActivePort', 20_000);
  const line = readFileSync(portFile, 'utf8').split(/\r?\n/)[0].trim();
  if (Number(line) !== CDP_PORT) throw new Error(`DevToolsActivePort ${line} 不是 ${CDP_PORT}`);
}

async function waitForRenderer() {
  let page = null;
  return waitFor(
    async () => {
      try {
        page ??= await connect();
        const ready = await page.evaluate(
          `Boolean(window.__stores?.settings?.getState && document.readyState === 'complete')`
        );
        return ready ? page : false;
      } catch {
        page?.close();
        page = null;
        return false;
      }
    },
    'renderer ready',
    45_000,
    300
  );
}

/** 关动画：注入全局样式 + 减少动态效果，截图不拍到过渡中间帧 */
async function freezeMotion(cdp) {
  await cdp.send('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
  });
  await cdp.evaluate(`(() => {
    const style = document.createElement('style');
    style.textContent = '*,*::before,*::after{transition:none!important;animation:none!important;caret-color:transparent!important}';
    document.head.appendChild(style);
  })()`);
}

async function readPicker(cdp) {
  return JSON.parse(
    await cdp.evaluate(`(async () => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      for (let i = 0; i < 40 && !document.querySelector('${PICKER}'); i++) await sleep(100);
      const picker = document.querySelector('${PICKER}');
      picker?.scrollIntoView({ block: 'start' });
      await sleep(120);
      const r = picker?.getBoundingClientRect();
      const trigger = document.querySelector('[data-continuous-memory-trigger]');
      const text = (sel) => document.querySelector(sel)?.innerText ?? null;
      return JSON.stringify({
        rect: r ? { x: r.x, y: r.y, width: r.width, height: r.height } : null,
        mode: trigger?.getAttribute('data-continuous-memory-trigger') ?? null,
        ratio: text('[data-settings-row="runtime.continuous-memory-ratio"]'),
        tokens: text('[data-settings-row="runtime.continuous-memory-tokens"]'),
      });
    })()`)
  );
}

async function shot(cdp, name, rect) {
  const clip = {
    x: Math.max(0, rect.x - 8),
    y: Math.max(0, rect.y - 8),
    width: rect.width + 16,
    height: rect.height + 16,
    scale: 1,
  };
  const result = await cdp.send('Page.captureScreenshot', { format: 'png', clip });
  if (!result.result?.data) throw new Error(`screenshot ${name} failed`);
  writeFileSync(SHOT(name), Buffer.from(result.result.data, 'base64'));
  log(`  shot ${SHOT(name)}`);
}

async function main() {
  for (let attempt = 1; attempt <= 5; attempt++) {
    portLease = await reservePorts({ cdp: undefined, renderer: undefined }, listenLoopback);
    if (portLease.ports.cdp !== 9222) break;
    await portLease.release();
    portLease = null;
  }
  if (!portLease) throw new Error('拒绝使用 9222');
  CDP_PORT = portLease.ports.cdp;
  RENDERER_PORT = portLease.ports.renderer;
  log(`== om settings  env=${ENV} cdp=${CDP_PORT} renderer=${RENDERER_PORT}`);
  const mk = spawnSync(process.execPath, ['.agents/skills/enso-cdp/scripts/mk-env.mjs', ENV, '1'], {
    cwd: REPO,
    stdio: 'inherit',
  });
  if (mk.status !== 0) throw new Error(`mk-env exited ${mk.status}`);
  await portLease.release();
  portLease = null;
  await startDev();
  const cdp = await waitForRenderer();
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: 1280,
    height: 900,
    deviceScaleFactor: 2,
    mobile: false,
  });
  await freezeMotion(cdp);
  await cdp.evaluate(`(async () => {
    const settings = window.__stores.settings.getState();
    settings.setLanguage('zh');
    settings.setCompactStrategy('continuous-memory');
    settings.setContinuousMemoryTrigger({ mode: 'ratio', ratio: 0.5, tokens: 81000 });
    const view = await import('/stores/appView.ts');
    view.openSettings({ category: 'runtime' });
  })()`);

  const ratio = await readPicker(cdp);
  check(ratio.mode === 'ratio', '持续记忆展开二级选项，默认按窗口比例', ratio);
  check(
    Boolean(ratio.ratio?.includes('50 万') && ratio.ratio.includes('10 万')),
    '比例行显示 1M / 200K 窗口换算',
    ratio.ratio
  );
  check(ratio.tokens === null, '比例模式不显示固定阈值', ratio.tokens);
  if (ratio.rect) await shot(cdp, 'ratio', ratio.rect);

  await cdp.evaluate(`(() => {
    document.querySelector('[data-settings-row="runtime.continuous-memory-trigger"] [role="radio"]:not([aria-checked="true"])')?.click();
  })()`);
  const calibrated = await waitFor(
    async () => {
      const state = await readPicker(cdp);
      return state.mode === 'calibrated' ? state : null;
    },
    'calibrated mode',
    5_000
  ).catch(() => null);
  check(calibrated?.mode === 'calibrated', '点「固定阈值」切到 calibrated', calibrated);
  check(Boolean(calibrated?.tokens) && calibrated?.ratio === null, '只显示固定阈值行', calibrated);
  const stored = await cdp.evaluate(
    `JSON.stringify(window.__stores.settings.getState().continuousMemoryTrigger)`
  );
  check(JSON.parse(stored).mode === 'calibrated', '设置已写入 store', stored);
  if (calibrated?.rect) await shot(cdp, 'calibrated', calibrated.rect);

  await cdp.evaluate(`window.__stores.settings.getState().setCompactStrategy('smart')`);
  await sleep(200);
  const collapsed = await readPicker(cdp);
  check(collapsed.mode === null, '切到智能压缩后二级选项收起', collapsed);
  cdp.close();

  log(`== ${failures.length ? 'FAIL' : 'PASS'} 用时 ${Date.now() - startedAt}ms`);
  await finish(failures.length ? 1 : 0);
}

process.on('SIGINT', () => void finish(130));
process.on('SIGTERM', () => void finish(143));
main().catch(async (error) => {
  console.error(`\nFAIL ${error.message}`);
  for (const child of children) console.error(child.tail?.join('').slice(-2000));
  await finish(1);
});
