#!/usr/bin/env node
// 插件通知去重 / 限流 / 点开目标校验 / 推手机开关的真机验收。
// 隔离 userData（mk-env）+ ENSO_VERIFY（系统通知不真弹）+ 本地 zip 插件，不碰真实数据，也不连 9222。
//   node scripts/verify-plugin-notify.mjs [--keep]
// 截图：/tmp/plugin-notify-settings-{on,off}.png。整体 3 分钟硬超时（含 dev 冷启动）。
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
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
const PLUGIN_ID = 'verify.notify';
const SHOT = (name) => `/tmp/plugin-notify-settings-${name}.png`;
const ART = mkdtempSync('/tmp/plugin-notify-');
const ENV = `${ART}-env`;

const children = [];
const trackedPids = [];
const failures = [];
let portLease = null;
let pluginServer = null;

const log = (message) =>
  console.log(`[${((Date.now() - startedAt) / 1000).toFixed(1)}s] ${message}`);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

setTimeout(() => {
  console.error('\nFAIL plugin-notify: 3 分钟硬超时');
  signalOwned('SIGKILL');
  if (!KEEP) removeIsolate();
  process.exit(2);
}, 180_000).unref();

function removeIsolate() {
  for (const dir of [ENV, ART])
    if (dir.startsWith('/tmp/')) rmSync(dir, { recursive: true, force: true });
}

function check(ok, label, detail) {
  log(`  ${ok ? 'PASS' : 'FAIL'} ${label}${ok ? '' : ` ${JSON.stringify(detail)}`}`);
  if (!ok) failures.push({ label, detail });
}

function signalOwned(signal) {
  const listed = spawnSync('ps', ['-ax', '-o', 'pid=,ppid=,pgid='], { encoding: 'utf8' });
  const processes = (listed.stdout ?? '')
    .split('\n')
    .map((line) => line.trim().split(/\s+/).map(Number))
    .filter(([pid, ppid, pgid]) => pid && ppid && pgid)
    .map(([pid, ppid, pgid]) => ({ pid, ppid, pgid }));
  const roots = children.flatMap(({ child }) => (Number.isInteger(child.pid) ? [child.pid] : []));
  const owned = mergeOwnedPids(trackedPids, processes, roots);
  trackedPids.splice(0, trackedPids.length, ...owned);
  const selfGroup = processes.find((proc) => proc.pid === process.pid)?.pgid;
  for (const pgid of ownedProcessGroups(processes, owned)) {
    if (pgid === selfGroup) continue;
    try {
      process.kill(-pgid, signal);
    } catch {}
  }
  for (const pid of owned) {
    if (pid === process.pid) continue;
    try {
      process.kill(pid, signal);
    } catch {}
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
    try {
      last = await probe();
    } catch {
      last = false;
    }
    if (last) return last;
    await sleep(intervalMs);
  }
  throw new Error(`timeout waiting for ${label}`);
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
  finishing ??= (async () => {
    await portLease?.release();
    pluginServer?.close();
    signalOwned('SIGTERM');
    await sleep(800);
    signalOwned('SIGKILL');
    if (KEEP) log(`  kept ${ART}`);
    else removeIsolate();
    process.exit(code);
  })();
  return finishing;
}

async function connect(cdpPort) {
  const list = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json();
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
      expression: `(async () => { const sleep = (ms) => new Promise((r) => setTimeout(r, ms)); ${expression} })()`,
      returnByValue: true,
      awaitPromise: true,
    });
    const details = reply.result?.exceptionDetails;
    if (reply.error || details)
      throw new Error(`eval failed: ${reply.error?.message ?? details.exception?.description}`);
    return reply.result?.result?.value;
  };
  return {
    send,
    evaluate,
    async shot(file) {
      const shot = await send('Page.captureScreenshot', { format: 'png' });
      writeFileSync(file, Buffer.from(shot.result.data, 'base64'));
      log(`  shot ${file}`);
    },
    close: () => socket.close(),
  };
}

const MAIN = `export function activate(enso) {
  const send = (options) =>
    enso.ui.notify('构建完成', 'main #128', options).then((r) => r.status, (e) => e.code);
  enso.renderer.handle('burst', async () => {
    const out = [await send({ key: 'build' }), await send({ key: 'build' })];
    for (let i = 0; i < 10; i++) out.push(await send());
    return out;
  });
  enso.renderer.handle('targets', async () => [
    await send({ key: 'a', open: { sessionId: 'someone-else' } }),
    await send({ key: 'b', open: { viewId: 'missing' } }),
    await send({ key: 'c', open: { viewId: 'inbox' } }),
  ]);
}
`;

async function servePlugin(port) {
  const source = path.join(ART, 'plugin');
  mkdirSync(source, { recursive: true });
  writeFileSync(
    path.join(source, 'enso-plugin.json'),
    JSON.stringify({
      schemaVersion: 1,
      id: PLUGIN_ID,
      name: 'Notify Verify',
      version: '1.0.0',
      main: 'main.mjs',
      permissions: ['ui.notify', 'ui.view'],
      contributes: {
        views: [{ id: 'inbox', title: '收件箱', entry: 'view.html' }],
      },
    })
  );
  writeFileSync(path.join(source, 'main.mjs'), MAIN);
  writeFileSync(path.join(source, 'view.html'), '<p>inbox</p>');
  const zipFile = path.join(ART, 'plugin.zip');
  const zipped = spawnSync('zip', ['-qr', zipFile, '.'], { cwd: source });
  if (zipped.status !== 0) throw new Error('zip failed');
  const zip = readFileSync(zipFile);
  pluginServer = createHttpServer((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'application/zip' });
    response.end(zip);
  });
  await new Promise((resolve) => pluginServer.listen(port, '127.0.0.1', resolve));
  return `http://127.0.0.1:${port}/plugin.zip`;
}

async function main() {
  for (let attempt = 1; ; attempt++) {
    portLease = await reservePorts({ cdp: null, plugin: null, renderer: null }, listenLoopback);
    if (portLease.ports.cdp !== 9222) break;
    await portLease.release();
    if (attempt === 5) throw new Error('拒绝使用 9222');
  }
  const { cdp: cdpPort, plugin: pluginPort, renderer: rendererPort } = portLease.ports;
  log(`== plugin notify  dir ${ART}  cdp=${cdpPort}`);
  spawnSync(process.execPath, ['.agents/skills/enso-cdp/scripts/mk-env.mjs', ENV, '1'], {
    cwd: REPO,
    stdio: 'inherit',
  });
  if (!existsSync(path.join(ENV, 'settings.json'))) throw new Error('mk-env failed');
  await portLease.release('plugin');
  const zipUrl = await servePlugin(pluginPort);
  await portLease.release('cdp');
  await portLease.release('renderer');
  start('dev', 'pnpm', ['dev'], {
    ENSO_USER_DATA_DIR: ENV,
    ENSO_CDP_PORT: String(cdpPort),
    ENSO_RENDERER_PORT: String(rendererPort),
    ENSO_VERIFY: '1',
    // 沙箱里复制 Electron.app 会被拒，PLUGIN_NOTIFY_STOCK_ELECTRON=1 直接用原装 Electron
    ELECTRON_EXEC_PATH:
      process.env.PLUGIN_NOTIFY_STOCK_ELECTRON === '1'
        ? createRequire(import.meta.url)('electron')
        : uiElementElectron(createRequire(import.meta.url)('electron')),
  });
  await waitFor(
    async () => {
      const list = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json();
      return list.some((entry) => entry.type === 'page' && entry.url.includes('index.html'));
    },
    'dev CDP page',
    120_000,
    400
  );
  const portLine = readFileSync(path.join(ENV, 'DevToolsActivePort'), 'utf8').split('\n')[0];
  if (Number(portLine) !== cdpPort) throw new Error(`DevToolsActivePort ${portLine} ≠ ${cdpPort}`);
  // 冷启动时 vite 可能重新预构建依赖并整页刷新：在页面上打个记号，连续 6 秒记号还在才算稳定
  const cdp = await waitFor(
    async () => {
      const page = await connect(cdpPort);
      try {
        const ready = await page.evaluate(
          `if (!window.electronAPI?.extensionPlugins || document.readyState !== 'complete') return false;
           window.__notifyVerifyMark = true; return true;`
        );
        if (ready) {
          await sleep(6000);
          if (await page.evaluate(`return window.__notifyVerifyMark === true;`)) return page;
        }
      } catch {}
      page.close();
      return false;
    },
    'renderer ready',
    60_000,
    300
  );

  const call = (method) =>
    cdp.evaluate(`
      const r = await window.electronAPI.extensionPlugins.call({
        pluginId: ${JSON.stringify(PLUGIN_ID)}, method: 'renderer.call',
        payload: { method: ${JSON.stringify(method)}, args: {} }, sessionId: null,
      });
      return r.ok ? r.value : { error: r.error };`);

  log('== 安装并启用插件');
  const installed = await cdp.evaluate(`
    const api = window.electronAPI.extensionPlugins;
    const staged = await api.stageFromUrl(${JSON.stringify(zipUrl)});
    if (!staged.ok) return { step: 'stage', error: staged.error };
    const committed = await api.commit(staged.preview.token);
    if (!committed.ok) return { step: 'commit', error: committed.error };
    const enabled = await api.setEnabled(${JSON.stringify(PLUGIN_ID)}, true);
    if (!enabled.ok) return { step: 'enable', error: enabled.error };
    return { ok: true, summary: (await api.list()).find((p) => p.id === ${JSON.stringify(PLUGIN_ID)}) };`);
  check(installed?.ok === true, '插件装上并启用', installed);
  check(
    installed?.summary?.phonePush === true,
    '申请了 ui.notify 的插件缺省推手机',
    installed?.summary
  );

  log('== 去重与限流（真宿主进程）');
  const burst = await call('burst');
  const expected = ['sent', 'deduplicated', ...Array(9).fill('sent'), 'rate_limited'];
  check(
    JSON.stringify(burst) === JSON.stringify(expected),
    '同 key 去重、连发第 11 条被限流',
    burst
  );

  log('== 点开目标校验');
  const targets = await call('targets');
  check(
    JSON.stringify(targets) === JSON.stringify(['NOT_FOUND', 'INVALID_ARGS', 'NO_SESSION']),
    '看不到的会话 NOT_FOUND、未声明的 viewId INVALID_ARGS、无会话的 viewId NO_SESSION（先于限流校验）',
    targets
  );

  log('== 设置页按插件开关推手机');
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: 1280,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false,
  });
  const row = await cdp.evaluate(`
    const phoneSwitch = () => [...document.querySelectorAll('[role=switch]')].find((s) => s.closest('div')?.parentElement?.textContent.includes('通知推到手机') && !s.closest('div')?.parentElement?.textContent.includes('Notify Verify'));
    window.__phoneSwitch = phoneSwitch;
    const view = await import('/stores/appView.ts');
    view.openSettings({ category: 'plugins' });
    const until = async (fn, ms) => { const end = Date.now() + ms; while (Date.now() < end) { const v = fn(); if (v) return v; await sleep(100); } return null; };
    const card = await until(() => [...document.querySelectorAll('[data-slot=settings-expandable]')]
      .find((row) => row.textContent.includes(${JSON.stringify(PLUGIN_ID)}))
      ?.querySelector('button[aria-expanded]'), 8000);
    if (!card) return { error: 'plugin card missing' };
    if (card.getAttribute('aria-expanded') === 'false') card.click();
    const toggle = await until(() => phoneSwitch(), 5000);
    if (!toggle) return { error: 'toggle missing' };
    toggle.scrollIntoView({ block: 'center' });
    await sleep(300);
    return { checked: toggle.getAttribute('aria-checked') ?? toggle.getAttribute('data-state') };`);
  check(row && !row.error, '插件详情里有「通知推到手机」开关', row);
  await cdp.shot(SHOT('on'));
  const after = await cdp.evaluate(`
    window.__phoneSwitch().click();
    const api = window.electronAPI.extensionPlugins;
    for (let i = 0; i < 30; i++) {
      const p = (await api.list()).find((x) => x.id === ${JSON.stringify(PLUGIN_ID)});
      if (p?.phonePush === false) { await sleep(300); return p.phonePush; }
      await sleep(100);
    }
    return 'unchanged';`);
  check(after === false, '点开关后插件 phonePush 变 false', after);
  const registry = JSON.parse(
    readFileSync(path.join(ENV, 'extension-plugins', 'registry.json'), 'utf8')
  );
  check(
    registry.plugins.find((p) => p.id === PLUGIN_ID)?.phonePush === false,
    'registry.json 落盘 phonePush:false',
    registry.plugins
  );
  await cdp.shot(SHOT('off'));
  cdp.close();

  log(`\n== 断言失败 ${failures.length} 条，耗时 ${Date.now() - startedAt}ms`);
  await finish(failures.length > 0 ? 1 : 0);
}

process.on('SIGINT', () => void finish(130));
process.on('SIGTERM', () => void finish(143));
main().catch(async (error) => {
  console.error(`\nFAIL ${error.message}`);
  for (const { name, chunks } of children)
    console.error(`--- ${name} ---\n${chunks.join('').slice(-3000)}`);
  await finish(1);
});
