#!/usr/bin/env node
// 秘书拖动排序的真机验收：隔离 userData + 两个秘书的 fixture + CDP 可信鼠标事件拖动，
// 断言顺序变化、secretaries.json 落盘、重启后保持。
//   node scripts/verify-secretary-drag-order.mjs [--before|--after] [--recent]
//   node scripts/verify-secretary-drag-order.mjs --reuse --no-drag --restart --expect <id,id>
// --before：断言拖动不改变顺序（改动前的行为），截图照拍，失败非零退出。
// --recent：先切到「最近」视图再拖，验证项目拖拽被禁用的视图里秘书照常可拖。
// --reuse/--no-drag/--restart/--expect：不重铺 fixture、不拖动，只在新进程里读顺序交给断言，
// 用来验证「重启后顺序保持」——单实例锁和端口都跟上一个实例无关。
// 截图：/tmp/secretary-order-<phase>[-recent][-restart]-{1-before,2-dragging,3-after}.png
import { spawn } from 'node:child_process';
import {
  chmodSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import WebSocket from 'ws';

const REPO = path.resolve(import.meta.dirname, '..');
const PHASE = process.argv.includes('--before') ? 'before' : 'after';
const RECENT = process.argv.includes('--recent');
const REUSE = process.argv.includes('--reuse');
const NO_DRAG = process.argv.includes('--no-drag');
const RESTART = process.argv.includes('--restart');
const expectIndex = process.argv.indexOf('--expect');
const EXPECT = expectIndex > 0 ? (process.argv[expectIndex + 1] ?? '') : '';
// 同机可能同时跑着别的验收实例：CDP 端口与渲染端口都按本次启动的日志认，别抓错窗口
const PORT = Number(process.env.ENSO_VERIFY_CDP_PORT ?? 9451);
const DISPLAY_NUM = 99;
const USER_DATA = '/tmp/enso-sec-order';
const SHOT = (step) =>
  `/tmp/secretary-order-${PHASE}${RECENT ? '-recent' : ''}${RESTART ? '-restart' : ''}-${step}.png`;

const startedAt = Date.now();
const log = (message) =>
  console.log(`[${((Date.now() - startedAt) / 1000).toFixed(1)}s] ${message}`);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// 卡住也要有人收尸：任何一段等待超时都按失败退出，不让进程挂在后台
setTimeout(() => {
  console.error(
    `\nFAIL secretary-drag-order: 超时 ${((Date.now() - startedAt) / 1000).toFixed(0)}s`
  );
  for (const child of children) {
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      // 已退出
    }
  }
  process.exit(1);
}, 6 * 60_000).unref();

const children = [];
const failures = [];
const check = (ok, label, detail) => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${label}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures.push(label);
};

/** 两个秘书的 fixture：默认秘书在根目录，第二个在 members 下；都没有会话，不连任何模型 */
const SECRETARIES = [
  { id: 'default', name: 'Rui', color: '#d97757' },
  { id: 's-demo0001', name: 'Yan', color: '#4a86c8' },
];

function seedUserData() {
  rmSync(USER_DATA, { recursive: true, force: true });
  mkdirSync(path.join(USER_DATA, 'secretary'), { recursive: true });
  writeFileSync(
    path.join(USER_DATA, 'settings.json'),
    JSON.stringify(
      { 'enso-settings': { state: { secretaryEnabled: true, language: 'en' } } },
      null,
      2
    )
  );
  writeFileSync(
    path.join(USER_DATA, 'secretary', 'secretaries.json'),
    JSON.stringify({
      version: 1,
      secretaries: SECRETARIES.map((entry, index) => ({
        id: entry.id,
        createdAt: index,
        order: index,
      })),
    })
  );
  for (const entry of SECRETARIES) {
    const dir =
      entry.id === 'default'
        ? path.join(USER_DATA, 'secretary')
        : path.join(USER_DATA, 'secretary', 'members', entry.id);
    mkdirSync(path.join(dir, 'workspace'), { recursive: true });
    writeFileSync(
      path.join(dir, 'profile.json'),
      JSON.stringify({ name: entry.name, avatar: { color: entry.color }, updatedAt: 1 })
    );
  }
}

function startXvfb() {
  if (process.platform !== 'linux' || process.env.DISPLAY) return;
  // 已有同号 Xvfb 时它会自己退出，直接复用那个 DISPLAY
  const xvfb = spawn('Xvfb', [`:${DISPLAY_NUM}`, '-screen', '0', '1600x1000x24'], {
    stdio: 'ignore',
    detached: true,
  });
  children.push(xvfb);
  process.env.DISPLAY = `:${DISPLAY_NUM}`;
  return xvfb;
}

function startApp(tag) {
  const logFile = `/tmp/enso-sec-order-${tag}.log`;
  // 旧日志里还留着上一轮的服务端口：先删，免得把上一轮的端口当成本轮的
  rmSync(logFile, { force: true });
  // predev 里写的是 `pnpm rtk:prepare`：没装 pnpm 的机器上补一个走 corepack 的 shim
  const shimDir = '/tmp/enso-pnpm-shim';
  mkdirSync(shimDir, { recursive: true });
  const shim = path.join(shimDir, 'pnpm');
  if (!existsSync(shim)) {
    writeFileSync(shim, '#!/bin/sh\nexec corepack pnpm "$@"\n');
    chmodSync(shim, 0o755);
  }
  const env = {
    ...process.env,
    ENSO_USER_DATA_DIR: USER_DATA,
    ENSO_CDP_PORT: String(PORT),
    PATH: `${shimDir}:${process.env.PATH ?? ''}`,
  };
  const child = spawn('corepack', ['pnpm', 'dev'], {
    cwd: REPO,
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env,
  });
  // 实时落盘：脚本被 SIGKILL 收尾时也留得下现场
  const sink = createWriteStream(logFile);
  child.stdout.pipe(sink);
  child.stderr.pipe(sink);
  children.push(child);
  return { child, logFile };
}

function stopApp(app) {
  if (!app || app.child.exitCode !== null) return;
  try {
    process.kill(-app.child.pid, 'SIGTERM');
  } catch {
    // 已经退出
  }
}

/** electron-vite 打印的渲染服务地址；只认本次启动的这一份日志 */
async function waitForRendererPort(app, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const match = readFileSync(app.logFile, 'utf8').match(/localhost:(\d+)/u);
      if (match) return match[1];
    } catch {
      // 日志还没落
    }
    await sleep(300);
  }
  return null;
}

async function waitForCdp(timeoutMs, rendererPort) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${PORT}/json/list`);
      const targets = await response.json();
      const page = targets.find(
        (target) =>
          target.type === 'page' &&
          !target.url.startsWith('devtools://') &&
          (!rendererPort || new URL(target.url).port === rendererPort)
      );
      if (page?.webSocketDebuggerUrl) return page.webSocketDebuggerUrl;
    } catch {
      // 还没起来
    }
    await sleep(500);
  }
  throw new Error('CDP target not found');
}

function connect(url) {
  const socket = new WebSocket(url);
  const pending = new Map();
  let seq = 0;
  socket.on('message', (raw) => {
    const message = JSON.parse(String(raw));
    const waiter = pending.get(message.id);
    if (!waiter) return;
    pending.delete(message.id);
    if (message.error) waiter.reject(new Error(message.error.message));
    else waiter.resolve(message.result);
  });
  const ready = new Promise((resolve, reject) => {
    socket.on('open', resolve);
    socket.on('error', reject);
    setTimeout(() => reject(new Error('CDP socket did not open')), 20_000).unref();
  });
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      seq += 1;
      pending.set(seq, { resolve, reject });
      socket.send(JSON.stringify({ id: seq, method, params }));
    });
  return { socket, ready, send };
}

const ORDER_EXPR = `[...document.querySelectorAll('[data-enso="secretary-section"]')].map((el) => el.dataset.secretaryId)`;
const ROW_RECTS_EXPR = `(() => [...document.querySelectorAll('[data-enso="secretary-section"]')].map((el) => {
  const row = el.querySelector('[data-enso="secretary-row"]').getBoundingClientRect();
  return { id: el.dataset.secretaryId, x: Math.round(row.x + 44), y: Math.round(row.y + row.height / 2) };
}))()`;

async function main() {
  log(`phase=${PHASE} userData=${USER_DATA}${RESTART ? ' (restart check)' : ''}`);
  if (!REUSE) seedUserData();
  startXvfb();

  const app = startApp('run1');
  log('等待渲染服务端口…');
  const rendererPort = await waitForRendererPort(app, 150_000);
  log(`渲染服务端口=${rendererPort}`);
  log('等待 CDP 页面…');
  const wsUrl = await waitForCdp(150_000, rendererPort);
  log(`CDP 页面=${wsUrl.slice(-12)}`);
  const cdp = connect(wsUrl);
  await cdp.ready;
  log('CDP 已连接');
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  const evaluate = async (expression) => {
    const result = await cdp.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    return result.result?.value;
  };
  const shot = async (step) => {
    const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' });
    writeFileSync(SHOT(step), Buffer.from(data, 'base64'));
    log(`screenshot ${SHOT(step)}`);
  };

  const deadline = Date.now() + 150_000;
  let order = [];
  while (Date.now() < deadline) {
    const crasH = await evaluate(
      `(() => { const el = document.querySelector('vite-error-overlay'); return el ? el.shadowRoot.textContent.slice(0, 400) : ''; })()`
    ).catch(() => '');
    if (crasH) {
      await shot('0-blocked');
      throw new Error(`renderer failed to boot: ${crasH.replace(/\s+/gu, ' ')}`);
    }
    order = await evaluate(ORDER_EXPR).catch(() => []);
    if (order?.length === 2) break;
    await sleep(500);
  }
  check(order?.length === 2, '侧栏渲染出两个秘书分区', JSON.stringify(order));
  if (order?.length !== 2) {
    const body = await evaluate('document.body.innerText.slice(0, 600)').catch(() => '');
    log(`page text: ${body}`);
    await shot('0-blocked');
    throw new Error('secretary sections not rendered');
  }
  await sleep(600);
  // 首启的引导浮层会盖住侧栏并吃掉指针事件，先关掉再截图拖动
  const dismissed = await evaluate(
    `(() => { const el = document.querySelector('[data-enso-float] button[aria-label="Close"]'); if (!el) return 'absent'; el.click(); return 'clicked'; })()`
  );
  if (dismissed === 'clicked') {
    log('关闭首启引导浮层');
    await sleep(400);
  }
  if (RECENT) {
    // 「最近」视图里项目重排被禁用，秘书块不受视图过滤，顺序应照常可拖
    const switched = await evaluate(
      `(() => { const chips = document.querySelectorAll('[data-enso="group-chip"]'); const recent = chips[1]; if (!recent) return 'absent'; recent.click(); return recent.dataset.selected === 'true' ? 'selected' : 'clicked'; })()`
    );
    log(`切到最近视图：${switched}`);
    await sleep(500);
  }
  await shot('1-before');
  const before = await evaluate(ORDER_EXPR);
  log(`拖前顺序 DOM=${JSON.stringify(before)}`);

  const expected = EXPECT.split(',')
    .map((id) => id.trim())
    .filter(Boolean);
  if (NO_DRAG) {
    check(
      expected.length > 0 && JSON.stringify(before) === JSON.stringify(expected),
      `新进程启动后顺序为 ${EXPECT}`,
      JSON.stringify(before)
    );
    cdp.socket.close();
    stopApp(app);
    return;
  }

  // 从第一个秘书的人物卡拖到第二个的位置，分段移动以越过 6px 激活阈值
  const rects = await evaluate(ROW_RECTS_EXPR);
  const from = rects[0];
  const to = rects[1];
  log(`拖动 ${from.id}(${from.x},${from.y}) → ${to.id}(${to.x},${to.y})`);
  const mouse = (type, x, y, extra = {}) =>
    cdp.send('Input.dispatchMouseEvent', {
      type,
      x,
      y,
      button: 'left',
      buttons: type === 'mouseReleased' ? 0 : 1,
      clickCount: 1,
      pointerType: 'mouse',
      ...extra,
    });
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mouseMoved',
    x: from.x,
    y: from.y,
    button: 'none',
    buttons: 0,
    pointerType: 'mouse',
  });
  await mouse('mousePressed', from.x, from.y);
  for (let step = 1; step <= 12; step += 1) {
    await mouse(
      'mouseMoved',
      Math.round(from.x + ((to.x - from.x) * step) / 12),
      Math.round(from.y + ((to.y - from.y) * step) / 12)
    );
    await sleep(30);
  }
  await sleep(150);
  await shot('2-dragging');
  await mouse('mouseReleased', to.x, to.y);
  await sleep(900);
  await shot('3-after');

  const after = await evaluate(ORDER_EXPR);
  log(`松手后顺序 DOM=${JSON.stringify(after)}`);
  const registryFile = path.join(USER_DATA, 'secretary', 'secretaries.json');
  const persisted = () =>
    JSON.parse(readFileSync(registryFile, 'utf8'))
      .secretaries.sort((a, b) => a.order - b.order)
      .map((entry) => entry.id);
  await sleep(400);
  const saved = persisted();
  log(`落盘顺序=${JSON.stringify(saved)}`);

  const expectReordered = PHASE === 'after';
  const expectOrder = [before[1], before[0]];
  check(
    JSON.stringify(after) === JSON.stringify(expectReordered ? expectOrder : before),
    expectReordered ? '拖动后 DOM 顺序变成反序' : '拖动不改变顺序（改动前）',
    JSON.stringify(after)
  );
  check(
    JSON.stringify(saved) === JSON.stringify(expectReordered ? expectOrder : before),
    expectReordered ? 'secretaries.json 的 order 跟着改写' : 'secretaries.json 不变（改动前）',
    JSON.stringify(saved)
  );

  if (expectReordered) {
    log(
      `重启验证：node scripts/verify-secretary-drag-order.mjs${RECENT ? ' --recent' : ''} --reuse --no-drag --restart --expect ${saved.join(',')}`
    );
  }

  cdp.socket.close();
  stopApp(app);
}

main()
  .catch((error) => {
    console.error(`\nFAIL secretary-drag-order: ${error.message}`);
    failures.push(error.message);
  })
  .finally(async () => {
    await sleep(500);
    for (const child of children) {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        // 已退出
      }
    }
    console.log(
      failures.length === 0
        ? `\nPASS secretary-drag-order (${PHASE}) in ${((Date.now() - startedAt) / 1000).toFixed(1)}s`
        : `\nFAIL secretary-drag-order (${PHASE}): ${failures.join('; ')}`
    );
    process.exit(failures.length === 0 ? 0 : 1);
  });
