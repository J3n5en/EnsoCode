#!/usr/bin/env node
// 真机核对「注入点击的进程自己就是前台应用」时，远程控屏的鼠标与打字是否送达（仅 macOS）。
//   node scripts/verify-remote-click-foreground.mjs --app <目录> [--app <目录>…] [--dry]
// <目录> 里要有 package.json、out/（electron-vite build 的产物）和 node_modules。
//
// 走完整链路：渲染层 electronAPI.remoteScreen.input → IPC → RemoteScreenController → CGEvent。
// 实例用独立 userData、ENSO_VERIFY=1，先隐藏启动；另起一个 Electron 进程当「别的应用」。
// 两个窗口都盖着记录板，只记事件、不触发界面。每次注入前核对落点最上层是自己的窗口，
// 且光标还停在上次的位置（有人在动鼠标就中止）。跑完恢复光标与前台应用。
// --dry：不显示窗口、不注入，只核对启动、权限与连线。
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import WebSocket from 'ws';

const require = createRequire(import.meta.url);
const HARD_TIMEOUT_MS = 100_000;
const LIVE_TIMEOUT_MS = 60_000;
const argv = process.argv.slice(2);
const DRY = argv.includes('--dry');
const APPS = argv.flatMap((arg, i) => (arg === '--app' ? [path.resolve(argv[i + 1])] : []));
if (process.platform !== 'darwin' || APPS.length === 0) {
  console.error('用法（macOS）：--app <目录> [--app <目录>…] [--dry]');
  process.exit(2);
}

const ELECTRON = require('electron');
const koffi = require('koffi');
const cg = koffi.load('/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics');
const cf = koffi.load('/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation');
const Point = koffi.struct('VerifyPoint', { x: 'double', y: 'double' });
const CGEventCreate = cg.func('CGEventCreate', 'void *', ['void *']);
const CGEventGetLocation = cg.func('CGEventGetLocation', Point, ['void *']);
const CGWarp = cg.func('CGWarpMouseCursorPosition', 'int32', [Point]);
const CFRelease = cf.func('CFRelease', 'void', ['void *']);
const cursor = () => {
  const event = CGEventCreate(null);
  const at = CGEventGetLocation(event);
  CFRelease(event);
  return at;
};
const run = (file, args) => execFileSync(file, args, { encoding: 'utf8', timeout: 4_000 });
const frontPid = () => {
  const asn = run('/usr/bin/lsappinfo', ['front']).trim();
  const pid = /\bpid"?\s*=\s*(\d+)/u.exec(run('/usr/bin/lsappinfo', ['info', '-only', 'pid', asn]));
  if (!pid) throw new Error('读不到前台应用');
  return Number(pid[1]);
};
const bringToFront = (pid) =>
  run('/usr/bin/osascript', [
    '-e',
    `tell application "System Events" to set frontmost of (first process whose unix id is ${pid}) to true`,
  ]);

const work = mkdtempSync(path.join(tmpdir(), 'enso-click-verify-'));
const children = [];
const origin = { cursor: cursor(), front: frontPid() };
let touched = false;
let cleaned = false;
function cleanup() {
  if (cleaned) return;
  cleaned = true;
  for (const child of children) {
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {}
  }
  if (touched) {
    try {
      bringToFront(origin.front);
    } catch (error) {
      console.error('恢复前台失败', error.message);
    }
    CGWarp(origin.cursor);
    const at = cursor();
    console.log(
      `已恢复：前台 pid ${frontPid()}（原 ${origin.front}），光标 ${at.x.toFixed(0)},${at.y.toFixed(0)}（原 ${origin.cursor.x.toFixed(0)},${origin.cursor.y.toFixed(0)}）`
    );
  }
  rmSync(work, { recursive: true, force: true, maxRetries: 5 });
}
const abort = (why) => {
  console.error(`中止：${why}`);
  cleanup();
  process.exit(1);
};
setTimeout(() => abort('超过硬超时'), HARD_TIMEOUT_MS);
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => abort(signal));

function launch(args, env = {}) {
  // 从 EnsoCode 里运行时，继承来的 ENSO_* / PI_* 会指向用户真实的数据目录
  const inherited = Object.entries(process.env).filter(
    ([key]) => !/^(ENSO_|PI_|ELECTRON_|NODE_OPTIONS$)/u.test(key)
  );
  const childEnv = { ...Object.fromEntries(inherited), ...env };
  const child = spawn(ELECTRON, args, {
    cwd: work,
    detached: true,
    stdio: 'ignore',
    env: childEnv,
  });
  children.push(child);
  return child;
}

async function connect(port, match) {
  for (let i = 0; i < 120; i++) {
    const targets = await fetch(`http://127.0.0.1:${port}/json/list`)
      .then((res) => res.json())
      .catch(() => []);
    const target = targets.find(match);
    if (!target) {
      await sleep(250);
      continue;
    }
    const socket = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => socket.on('open', resolve).on('error', reject));
    let seq = 0;
    const pending = new Map();
    socket.on('message', (raw) => {
      const message = JSON.parse(String(raw));
      pending.get(message.id)?.(message);
      pending.delete(message.id);
    });
    return async (expression) => {
      const id = ++seq;
      const reply = new Promise((resolve) => pending.set(id, resolve));
      const params = { expression, awaitPromise: true, returnByValue: true };
      socket.send(JSON.stringify({ id, method: 'Runtime.evaluate', params }));
      const { result, error } = await reply;
      if (error || result.exceptionDetails) {
        throw new Error(error?.message ?? result.exceptionDetails.exception?.description);
      }
      return result.result.value;
    };
  }
  throw new Error(`端口 ${port} 没有可用页面`);
}

const PAD = `(() => {
  const pad = document.createElement('textarea');
  pad.id = 'verify-pad';
  pad.style.cssText = 'position:fixed;inset:0;width:100%;height:100%;z-index:2147483647;font:20px monospace;background:#fff;color:#111;-webkit-app-region:no-drag;resize:none;pointer-events:auto';
  document.documentElement.append(pad);
  window.__seen = [];
  for (const type of ['mousedown', 'mouseup', 'click', 'dblclick', 'contextmenu', 'wheel', 'mousemove', 'input']) {
    window.addEventListener(type, (e) => {
      if (type === 'contextmenu') e.preventDefault();
      if (type === 'mousemove') {
        if (e.buttons) window.__seen.push('drag-move');
      } else if (type === 'input') window.__seen.push('input:' + e.data);
      else window.__seen.push(type === 'wheel' ? type : type + ':' + e.button + '/' + e.detail);
      e.stopImmediatePropagation();
    }, { capture: true, passive: false });
  }
  return true;
})()`;

async function installPad(page) {
  for (let i = 0; !(await page(`document.readyState === 'complete'`)); i++) {
    if (i > 80) throw new Error('页面没有加载完');
    await sleep(250);
  }
  await page(PAD);
}

async function startTarget() {
  const dir = path.join(work, 'target');
  mkdirSync(dir);
  writeFileSync(path.join(dir, 'package.json'), '{"name":"verify-target","main":"main.cjs"}');
  writeFileSync(
    path.join(dir, 'main.cjs'),
    `const { app, BrowserWindow } = require('electron');
app.setPath('userData', ${JSON.stringify(path.join(dir, 'data'))});
app.setActivationPolicy('accessory');
app.whenReady().then(() => {
  const win = new BrowserWindow({ show: false, x: 800, y: 160, width: 420, height: 320,
    title: 'verify-target', alwaysOnTop: true, acceptFirstMouse: true });
  win.on('page-title-updated', (e) => e.preventDefault());
  win.loadURL('data:text/html,<title>verify-target</title>');
  global.verifyWin = win;
});`
  );
  const child = launch([
    '--inspect=9571',
    '--remote-debugging-port=9572',
    '--use-mock-keychain',
    dir,
  ]);
  const main = await connect(9571, () => true);
  const page = await connect(9572, (t) => t.type === 'page' && t.url.startsWith('data:'));
  await installPad(page);
  return { pid: child.pid, main, page };
}

async function startEnso(dir, index) {
  const data = path.join(work, `data-${index}`);
  mkdirSync(data);
  const settings = { 'enso-settings': { state: { remoteScreenEnabled: true, language: 'zh' } } };
  writeFileSync(path.join(data, 'settings.json'), JSON.stringify(settings));
  const cdp = 9581 + index * 10;
  const child = launch([`--inspect=${cdp + 1}`, dir], {
    ENSO_VERIFY: '1',
    ENSO_USER_DATA_DIR: data,
    ENSO_CDP_PORT: String(cdp),
  });
  const main = await connect(cdp + 1, () => true);
  const page = await connect(cdp, (t) => t.type === 'page' && t.url.includes('index.html'));
  for (let i = 0; !(await page('Boolean(window.electronAPI?.remoteScreen)')); i++) {
    if (i > 60) throw new Error('electronAPI 没有就绪');
    await sleep(250);
  }
  await main(
    `globalThis.verifyElectron = process.getBuiltinModule('module').createRequire(${JSON.stringify(`${dir}/`)})('electron'); true`
  );
  const list = await page('window.electronAPI.remoteScreen.listSources()');
  const windows = await main(
    `verifyElectron.BaseWindow.getAllWindows().map((w) => w.getBounds().width + 'x' + w.getBounds().height + (w.isVisible() ? ' 可见' : ' 隐藏')).join(', ')`
  );
  console.log(
    `${path.basename(dir)}：pid ${child.pid} 开关=${list.enabled} 录屏=${list.permissionGranted} 输入=${list.inputEnabled} 屏幕=${list.displays.map((d) => `${d.width}x${d.height}${d.primary ? '*' : ''}`)} 窗口=${windows}`
  );
  if (!list.enabled || !list.permissionGranted || !list.inputEnabled) throw new Error('权限不足');
  await installPad(page);
  return { name: path.basename(dir), pid: child.pid, main, page };
}

const COMMANDS = {
  单击: (p) => ({ kind: 'tap', ...p }),
  双击: (p) => ({ kind: 'doubleTap', ...p }),
  右键: (p) => ({ kind: 'rightClick', ...p }),
  拖拽: (p) => ({
    kind: 'drag',
    fromFx: p.fx,
    fromFy: p.fy,
    toFx: p.fx + 0.04,
    toFy: p.fy + 0.04,
  }),
  滚轮: (p) => ({ kind: 'scroll', ...p, dx: 0, dy: -60 }),
  打字: () => ({ kind: 'text', text: 'ok' }),
};
const EXPECT = {
  单击: ['mousedown:0/1', 'mouseup:0/1', 'click:0/1'],
  双击: ['click:0/1', 'click:0/2', 'dblclick:0/2'],
  右键: ['mousedown:2/1', 'mouseup:2/1'],
  拖拽: ['mousedown:0/1', 'drag-move', 'mouseup:0/1'],
  滚轮: ['wheel'],
  打字: ['input:o', 'input:k'],
};

async function exercise(enso, target) {
  await enso.main(`(() => {
    const [win] = verifyElectron.BaseWindow.getAllWindows().filter((w) => w.getBounds().width > 500);
    win.setMinimumSize(300, 200);
    win.setBounds({ x: 40, y: 110, width: 700, height: 520 });
    win.show();
    globalThis.verifyWin = win;
  })()`);
  await target.main('verifyWin.showInactive()');
  const start = await enso.page(
    `window.electronAPI.remoteScreen.start({ sourceId: 'primary', fps: 2 })`
  );
  if (!start.ok) throw new Error(`开始控屏失败：${start.error}`);
  const rows = [];
  try {
    let expectedCursor = null;
    for (const [where, win] of [
      ['自己', enso],
      ['别的应用', target],
    ]) {
      for (const [action, make] of Object.entries(COMMANDS)) {
        if (action === '打字' && win !== enso) continue;
        if (frontPid() !== enso.pid) bringToFront(enso.pid);
        await enso.main('verifyWin.focus()');
        if (action === '打字') await enso.page(`document.getElementById('verify-pad').focus()`);
        await sleep(250);
        const front = frontPid();
        if (front !== enso.pid) throw new Error(`前台是 pid ${front}，不是注入进程 ${enso.pid}`);
        const bounds = await win.main('verifyWin.getBounds()');
        const list = await enso.page('window.electronAPI.remoteScreen.listSources()');
        const display = list.displays.find((d) => d.primary);
        const at = { x: bounds.x + 200, y: bounds.y + 180 };
        const top = list.windows.find(
          (w) => at.x >= w.x && at.y >= w.y && at.x < w.x + w.width && at.y < w.y + w.height
        );
        if (!top || top.x !== bounds.x || top.y !== bounds.y || top.width !== bounds.width) {
          throw new Error(`落点最上层不是测试窗口（${top?.app ?? '无'}），不注入`);
        }
        const now = cursor();
        if (expectedCursor && Math.hypot(now.x - expectedCursor.x, now.y - expectedCursor.y) > 3) {
          throw new Error('有人在动鼠标，让出');
        }
        const p = {
          fx: (at.x - display.x) / (display.width - 1),
          fy: (at.y - display.y) / (display.height - 1),
        };
        await win.page('window.__seen = []; true');
        const t0 = performance.now();
        const res = await enso.page(
          `window.electronAPI.remoteScreen.input(${JSON.stringify(start.sessionId)}, ${JSON.stringify(make(p))})`
        );
        const ms = Math.round(performance.now() - t0);
        await sleep(250);
        expectedCursor = cursor();
        const seen = await win.page('window.__seen');
        const got = seen.filter((item, i) => item !== seen[i - 1]);
        rows.push({
          窗口: where,
          动作: action,
          返回: res.ok ? 'ok' : `拒绝：${res.error}`,
          收到: got.join(' ') || '无',
          送达: EXPECT[action].every((item) => got.includes(item)),
          毫秒: ms,
        });
      }
    }
  } finally {
    for (const row of rows) console.log(JSON.stringify(row));
    await enso.page(`window.electronAPI.remoteScreen.stop(${JSON.stringify(start.sessionId)})`);
    await enso.main('verifyWin.hide()');
    await target.main('verifyWin.hide()');
  }
}

try {
  const target = await startTarget();
  const instances = [];
  for (const [index, dir] of APPS.entries()) instances.push(await startEnso(dir, index));
  if (DRY) {
    console.log(`前台没变：${frontPid() === origin.front}`);
    console.log('dry：启动、权限、连线都正常，没有显示窗口，也没有注入');
  } else {
    origin.cursor = cursor();
    origin.front = frontPid();
    touched = true;
    const live = setTimeout(() => abort('占用桌面超时'), LIVE_TIMEOUT_MS);
    const began = Date.now();
    for (const enso of instances) {
      console.log(`\n== ${enso.name}（注入进程 pid ${enso.pid} 在前台）`);
      await exercise(enso, target);
    }
    clearTimeout(live);
    console.log(`\n占用桌面 ${((Date.now() - began) / 1000).toFixed(1)} 秒`);
  }
  cleanup();
  process.exit(0);
} catch (error) {
  abort(error.stack ?? String(error));
}
