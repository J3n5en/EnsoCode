#!/usr/bin/env node
// 状态栏两个浮层的截图：「会话统计」弹层（出字速率曲线 + 参考费用）与上下文明细（本步输入 + 压缩次数）。
//   node scripts/verify-statsline-overlays.mjs [--keep] [--plain-electron]
// 受限沙箱里 LSUIElement 克隆会被拒（sandbox_extension_issue_file_to_process）：加 --plain-electron 用原版 Electron。
// 隔离 dev 实例（ENSO_VERIFY=1、临时 userData、自选 CDP/renderer 端口），不发模型请求：
// 会话消息与上下文占用经 CDP 直接写进渲染层 store（30 步 assistant 用量/计时/费用 + 压缩 2 次）。
// 产出 /tmp/statsline-session-stats{,-dark}.png、/tmp/statsline-context{,-dark}.png。
// 3 分钟内结束；退出时杀掉本次起的整个进程组并删掉临时目录。

import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import path from 'node:path';
import { uiElementElectron } from './verify-electron.mjs';
import { mergeOwnedPids, ownedProcessGroups } from './verify-secretary-isolation.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const KEEP = process.argv.includes('--keep');
const PLAIN_ELECTRON = process.argv.includes('--plain-electron');
const children = [];
const trackedPids = [];
let artDir = null;
let devLogTail = '';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const START = Date.now();
const log = (line) => console.log(`+${((Date.now() - START) / 1000).toFixed(1)}s ${line}`);

function listProcesses() {
  const listed = spawnSync('ps', ['-ax', '-o', 'pid=,ppid=,pgid='], { encoding: 'utf8' });
  return listed.stdout
    .split('\n')
    .map((line) => line.trim().split(/\s+/).map(Number))
    .filter(([pid, ppid, pgid]) => pid && ppid && pgid)
    .map(([pid, ppid, pgid]) => ({ pid, ppid, pgid }));
}

function rememberOwned() {
  const processes = listProcesses();
  const owned = mergeOwnedPids(
    trackedPids,
    processes,
    children.map((c) => c.pid)
  );
  trackedPids.splice(0, trackedPids.length, ...owned);
  return { processes, owned };
}

function signalOwned(signal) {
  const { processes, owned } = rememberOwned();
  const selfGroup = processes.find((p) => p.pid === process.pid)?.pgid;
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

async function waitFor(fn, { timeout = 30_000, interval = 250, label = 'condition' } = {}) {
  const deadline = Date.now() + timeout;
  let last;
  while (Date.now() < deadline) {
    try {
      last = await fn();
      if (last) return last;
    } catch (error) {
      last = error;
    }
    await sleep(interval);
  }
  throw new Error(
    `等待超时 ${label}: ${last instanceof Error ? last.message : JSON.stringify(last)}`
  );
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

class Cdp {
  static async open(url) {
    const ws = new WebSocket(url);
    await new Promise((resolve, reject) => {
      ws.onopen = resolve;
      ws.onerror = () => reject(new Error(`ws 连接失败 ${url}`));
    });
    return new Cdp(ws);
  }
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    ws.onmessage = (event) => {
      const message = JSON.parse(event.data);
      const done = message.id && this.pending.get(message.id);
      if (!done) return;
      this.pending.delete(message.id);
      done(message);
    };
  }
  send(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = ++this.id;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`cdp ${method} 超时`));
      }, 20_000);
      this.pending.set(id, (message) => {
        clearTimeout(timer);
        if (message.error) reject(new Error(`${method}: ${message.error.message}`));
        else resolve(message.result ?? {});
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async eval(expression) {
    const result = await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.exception?.description ?? 'eval 失败');
    }
    return result.result?.value;
  }
  close() {
    this.ws.close();
  }
}

/** 30 步 assistant：输出 / 首 token / 流式时长 / 费用各不相同，缓存读随上下文增长 */
function fakeMessages(now) {
  let seed = 7;
  const rand = () => {
    seed = (seed * 16807) % 2147483647;
    return seed / 2147483647;
  };
  const asks = [
    '把状态栏的速度段改成按流式时长算',
    '补上参考费用的显示',
    '上下文明细里加一行本步输入',
    '再看一下压缩次数怎么统计',
    '跑一遍相关测试',
    '整理提交说明',
  ];
  const messages = [];
  let at = now - 38 * 60_000;
  let cacheRead = 14_000;
  for (let step = 0; step < 30; step++) {
    if (step % 5 === 0) {
      messages.push({
        role: 'user',
        content: [{ type: 'text', text: asks[step / 5] }],
        timestamp: at,
      });
      at += 4_000;
    }
    const output = Math.round(90 + rand() * 1400);
    // 最后一步压在峰值之下，曲线上峰值（实心）与最近一步（空心）两个标记都画出来
    const rate = step === 29 ? 61 : 38 + rand() * 55;
    const ttft = Math.round(450 + rand() * 1300);
    const stream = Math.round((output / rate) * 1000);
    const input = Math.round(150 + rand() * 1800);
    const cacheWrite = Math.round(rand() * 1600);
    cacheRead += Math.round(800 + rand() * 1700);
    const cost =
      Math.round((0.004 + output * 0.000015 + cacheRead * 0.0000003 + input * 0.000003) * 1e4) /
      1e4;
    const stepStartMs = at;
    messages.push({
      role: 'assistant',
      content: [{ type: 'text', text: `第 ${step + 1} 步：已检查相关文件并更新实现。` }],
      model: 'fake-model-1',
      timestamp: stepStartMs,
      usage: { input, output, cacheRead, cacheWrite, cost },
      timing: {
        stepStartMs,
        firstTokenMs: stepStartMs + ttft,
        completedMs: stepStartMs + ttft + stream,
      },
      stopReason: step % 5 === 4 ? 'stop' : 'toolUse',
    });
    at = stepStartMs + ttft + stream + Math.round(600 + rand() * 4000);
  }
  return messages;
}

function fakeOccupancy(now) {
  const part = (kind, items) => ({ kind, tokens: items.reduce((s, i) => s + i.tokens, 0), items });
  const parts = [
    part('system', [{ name: 'system prompt', tag: 'system', tokens: 3_900 }]),
    part('memory', [
      { name: 'AGENTS.md', tag: 'project', tokens: 2_100 },
      { name: 'reminders', tag: 'reminder', tokens: 600 },
    ]),
    part('tools', [
      { name: 'bash', tag: 'builtin', tokens: 1_800 },
      { name: 'apply_patch', tag: 'builtin', tokens: 1_400 },
      { name: 'read', tag: 'builtin', tokens: 900 },
      { name: 'github', tag: 'mcp', n: 12, tokens: 3_300 },
    ]),
    part('skills', [{ name: 'skills', tag: 'skills', n: 9, tokens: 1_700 }]),
    part('files', [
      { name: 'src/renderer/components/chat/StatsLine.tsx', tag: 'read', tokens: 7_400 },
      { name: 'src/shared/sessionStats.ts', tag: 'read', tokens: 2_600 },
      { name: 'src/renderer/components/chat/ContextInspector.tsx', tag: 'read', tokens: 3_100 },
    ]),
    part('results', [
      { name: 'bash', tag: 'result', n: 14, tokens: 6_200 },
      { name: 'grep', tag: 'result', n: 9, tokens: 2_800 },
    ]),
    part('chat', [
      { name: 'summary', tag: 'compacted', tokens: 4_300 },
      { name: '5', tag: 'turn', tokens: 5_100 },
      { name: '6', tag: 'turn', tokens: 8_600 },
    ]),
  ];
  const used = parts.reduce((s, p) => s + p.tokens, 0);
  return {
    buckets: {
      system: 3_900,
      instructions: 2_100,
      skills: 1_700,
      tools: 7_400,
      conversation: 41_700,
      compaction: 4_300,
      projectMemory: 0,
      reminders: 600,
    },
    used,
    estimated: true,
    compactedMessageCount: 46,
    compactionModelMismatch: false,
    contextWindow: 200_000,
    percent: Math.round((used / 200_000) * 100),
    compactionEntryId: 'cmp-2',
    compactionTokensAfter: 31_000,
    parts,
    compactionCount: 2,
    lastCompactionAt: now - 17 * 60_000,
  };
}

function writeSettings(userData) {
  mkdirSync(userData, { recursive: true });
  const state = {
    providers: [
      {
        id: 'pv-A',
        name: 'Provider A',
        api: 'anthropic-messages',
        apiKey: 'sk-fake-A',
        baseUrl: 'http://127.0.0.1:9',
        enabled: true,
        models: [{ id: 'fake-model-1', label: 'Fake Model' }],
      },
    ],
    defaultModel: { providerId: 'pv-A', modelId: 'fake-model-1' },
    onboarded: true,
    theme: 'light',
    language: 'zh-CN',
    statusLineSegments: ['model', 'context', 'tokens', 'speed', 'cache', 'turns', 'duration'],
  };
  writeFileSync(
    path.join(userData, 'settings.json'),
    JSON.stringify({ 'enso-settings': { state, version: 18 } })
  );
}

function startDev(userData, cdpPort, rendererPort) {
  const stock = createRequire(path.join(ROOT, 'package.json'))('electron');
  const electron = PLAIN_ELECTRON ? stock : uiElementElectron(stock);
  const clean = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^(ENSO_|ELECTRON_)/.test(key))
  );
  const child = spawn('pnpm', ['dev'], {
    cwd: ROOT,
    detached: true,
    env: {
      ...clean,
      ENSO_USER_DATA_DIR: userData,
      ENSO_CDP_PORT: String(cdpPort),
      ENSO_RENDERER_PORT: String(rendererPort),
      ENSO_VERIFY: '1',
      ELECTRON_EXEC_PATH: electron,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const chunks = [];
  const collect = (buf) => {
    chunks.push(buf);
    if (chunks.length > 300) chunks.shift();
    devLogTail = Buffer.concat(chunks).toString('utf8').slice(-3000);
  };
  child.stdout.on('data', collect);
  child.stderr.on('data', collect);
  children.push(child);
}

async function connect(cdpPort) {
  const target = await waitFor(
    async () => {
      rememberOwned();
      const list = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json();
      return list.find((t) => t.type === 'page' && String(t.url).includes('index.html'));
    },
    { timeout: 100_000, interval: 500, label: '隔离实例主窗口' }
  );
  const cdp = await Cdp.open(target.webSocketDebuggerUrl);
  await cdp.send('Runtime.enable');
  await cdp.send('Page.enable');
  await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true });
  await waitFor(
    () =>
      cdp.eval(
        `document.readyState === 'complete' && !!window.__stores?.sessions && !!document.querySelector('[data-enso="workbench"]')`
      ),
    { timeout: 40_000, label: 'workbench' }
  );
  return cdp;
}

async function seed(cdp, projectPath) {
  const now = Date.now();
  const spec = JSON.stringify({
    projectPath,
    messages: fakeMessages(now),
    occupancy: fakeOccupancy(now),
  });
  const id = await cdp.eval(`(async () => {
    const spec = ${spec};
    const settings = window.__stores.settings;
    const sessions = window.__stores.sessions;
    const project = await settings.getState().addProject(spec.projectPath);
    const id = await sessions.getState().newConversation(project.id);
    sessions.getState().renameConversation(id, '状态栏统计改进');
    sessions.setState((state) => ({
      activeId: id,
      conversations: {
        ...state.conversations,
        [id]: {
          ...state.conversations[id],
          messages: spec.messages,
          occupancy: spec.occupancy,
          contextWindow: 200000,
          lastProviderId: 'pv-A',
          lastModelId: 'fake-model-1',
          status: 'idle',
        },
      },
    }));
    return id;
  })()`);
  if (!id) throw new Error('newConversation 返回空');
  await waitFor(() => cdp.eval(`!!document.querySelector('[data-enso="status-line"]')`), {
    label: '状态栏',
  });
  return id;
}

async function freeze(cdp) {
  await cdp.eval(`(() => {
    let style = document.getElementById('verify-freeze');
    if (!style) {
      style = document.createElement('style');
      style.id = 'verify-freeze';
      document.documentElement.appendChild(style);
    }
    style.textContent = '*,*::before,*::after{transition:none!important;animation:none!important;caret-color:transparent!important}';
    return true;
  })()`);
}

async function viewport(cdp, width, height) {
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width,
    height,
    deviceScaleFactor: 2,
    mobile: false,
  });
  await waitFor(() => cdp.eval(`window.innerWidth === ${width}`), { label: `视口 ${width}` });
}

async function setSidePanel(cdp, id, open, width) {
  await cdp.eval(`(() => {
    const id = ${JSON.stringify(id)};
    window.__stores.sidePanel.setState((state) => ({
      fullscreen: false,
      lastWidth: ${width},
      uiByConversation: { ...state.uiByConversation, [id]: { ...(state.uiByConversation[id] ?? {}), open: ${open}, width: ${width} } },
    }));
    return true;
  })()`);
  await sleep(300);
}

async function setTheme(cdp, theme) {
  await cdp.eval(`window.__stores.settings.getState().setTheme(${JSON.stringify(theme)}); true`);
  await waitFor(
    () => cdp.eval(`document.documentElement.classList.contains('dark') === ${theme === 'dark'}`),
    { timeout: 5_000, label: `主题 ${theme}` }
  );
}

async function closePopovers(cdp) {
  for (let i = 0; i < 3; i++) {
    const open = await cdp.eval(`!!document.querySelector('[data-slot="popover-popup"]')`);
    if (!open) return;
    await cdp.send('Input.dispatchKeyEvent', {
      type: 'keyDown',
      key: 'Escape',
      code: 'Escape',
      windowsVirtualKeyCode: 27,
    });
    await cdp.send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key: 'Escape',
      code: 'Escape',
      windowsVirtualKeyCode: 27,
    });
    await sleep(200);
  }
}

/** 真实鼠标点 selector 命中的元素中心，等弹层里出现 mustHave */
async function openPopover(cdp, findExpr, mustHave) {
  const box = await waitFor(
    () =>
      cdp.eval(`(() => {
        const el = ${findExpr};
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return r.width > 0 ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : null;
      })()`),
    { timeout: 10_000, label: '弹层触发点' }
  );
  for (const [type, buttons] of [
    ['mouseMoved', 0],
    ['mousePressed', 1],
    ['mouseReleased', 0],
  ]) {
    await cdp.send('Input.dispatchMouseEvent', {
      type,
      x: box.x,
      y: box.y,
      button: 'left',
      buttons,
      clickCount: 1,
    });
  }
  const opened = () =>
    cdp.eval(
      `[...document.querySelectorAll('[data-slot="popover-popup"]')].some((p) => ${mustHave.map((s) => `p.querySelector(${JSON.stringify(s)})`).join(' && ')})`
    );
  const byMouse = await waitFor(opened, { timeout: 1_500, label: '鼠标打开' }).catch(() => false);
  if (!byMouse) {
    // 隐藏窗口里合成鼠标事件可能不落到页面：退回 DOM click（同一个触发器）
    log('鼠标未打开弹层，改用 DOM click');
    await cdp.eval(`(${findExpr})?.click(); true`);
    await waitFor(opened, { timeout: 8_000, label: `弹层 ${mustHave.join(',')}` });
  }
  await sleep(250);
}

async function shoot(cdp, file) {
  const clip = await cdp.eval(`(() => {
    const popup = document.querySelector('[data-slot="popover-popup"]').getBoundingClientRect();
    const line = document.querySelector('[data-enso="status-line"]').getBoundingClientRect();
    const pad = 20;
    const left = Math.max(0, Math.min(popup.left, line.left) - pad);
    const top = Math.max(0, Math.min(popup.top, line.top) - pad);
    const right = Math.min(innerWidth, Math.max(popup.right, line.right) + pad);
    const bottom = Math.min(innerHeight, Math.max(popup.bottom, line.bottom) + pad);
    return { x: left, y: top, width: right - left, height: bottom - top, scale: 1 };
  })()`);
  const { data } = await cdp.send('Page.captureScreenshot', { format: 'png', clip });
  writeFileSync(file, Buffer.from(data, 'base64'));
  log(`${file} ${Math.round(clip.width)}x${Math.round(clip.height)}`);
}

const ROW = `document.querySelector('[data-enso="status-line"] > div:not([aria-hidden])')`;

async function captureTheme(cdp, id, suffix) {
  // 上下文明细：宽栏，点行内的上下文段
  await closePopovers(cdp);
  await setSidePanel(cdp, id, false, 480);
  await viewport(cdp, 1280, 900);
  await freeze(cdp);
  await openPopover(
    cdp,
    `[...(${ROW}?.querySelectorAll('button[data-slot="popover-trigger"]') ?? [])][0]`,
    ['[data-slot="context-input-split"]', '[data-slot="context-compaction-history"]']
  );
  await shoot(cdp, `/tmp/statsline-context${suffix}.png`);
  await closePopovers(cdp);

  // 会话统计：侧栏拉宽把会话列挤窄，状态栏收起成「会话统计」按钮
  await setSidePanel(cdp, id, true, 860);
  await waitFor(() => cdp.eval(`!!document.querySelector('[data-slot="status-line-details"]')`), {
    timeout: 8_000,
    label: '状态栏收起',
  });
  await freeze(cdp);
  await openPopover(cdp, `document.querySelector('[data-slot="status-line-details"]')`, [
    '[data-slot="throughput-sparkline"]',
    '[data-slot="cost-detail"]',
  ]);
  await shoot(cdp, `/tmp/statsline-session-stats${suffix}.png`);
  await closePopovers(cdp);
}

async function main() {
  artDir = mkdtempSync('/tmp/enso-statsline-');
  const userData = path.join(artDir, 'user-data');
  const projectPath = path.join(artDir, 'project');
  mkdirSync(projectPath, { recursive: true });
  writeFileSync(path.join(projectPath, 'README.md'), 'statsline overlays verify\n');
  writeSettings(userData);
  let cdpPort = await freePort();
  if (cdpPort === 9222) cdpPort = await freePort();
  const rendererPort = await freePort();
  log(`userData ${userData} cdp ${cdpPort} renderer ${rendererPort}`);
  startDev(userData, cdpPort, rendererPort);
  const cdp = await connect(cdpPort);
  log('workbench ready');
  try {
    const id = await seed(cdp, projectPath);
    log(`会话 ${id}`);
    await captureTheme(cdp, id, '');
    await setTheme(cdp, 'dark');
    await captureTheme(cdp, id, '-dark');
  } catch (error) {
    const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' }).catch(() => ({}));
    if (data) writeFileSync('/tmp/statsline-debug.png', Buffer.from(data, 'base64'));
    const dom = await cdp
      .eval(`(() => {
        const line = document.querySelector('[data-enso="status-line"]');
        const triggers = [...(line?.querySelectorAll('button') ?? [])].map((b) => ({
          slot: b.dataset.slot, label: b.getAttribute('aria-label'), text: b.textContent.slice(0, 40),
          rect: (({ left, top, width, height }) => ({ left, top, width, height }))(b.getBoundingClientRect()),
          hit: (() => { const r = b.getBoundingClientRect(); const h = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); return h ? h.tagName + '.' + String(h.className).slice(0, 60) : null; })(),
        }));
        return { triggers, popups: document.querySelectorAll('[data-slot="popover-popup"]').length, popupText: document.querySelector('[data-slot="popover-popup"]')?.textContent.slice(0, 300) };
      })()`)
      .catch((e) => String(e));
    console.error(JSON.stringify(dom, null, 1));
    throw error;
  } finally {
    cdp.close();
  }
}

let finishing = null;
function finish(code) {
  finishing ??= (async () => {
    signalOwned('SIGTERM');
    await sleep(800);
    signalOwned('SIGKILL');
    if (artDir && !KEEP) rmSync(artDir, { recursive: true, force: true });
    else if (artDir) log(`保留 ${artDir}`);
  })().finally(() => process.exit(code));
  return finishing;
}

process.on('SIGINT', () => void finish(130));
process.on('SIGTERM', () => void finish(143));
setTimeout(() => {
  console.error('内部超时 170s');
  console.error(devLogTail);
  void finish(124);
}, 170_000).unref();

main()
  .then(() => finish(0))
  .catch((error) => {
    console.error(error);
    console.error(devLogTail);
    return finish(1);
  });
