// 「秘书侧栏打开时，设置 → Enso 插件 → 插件市场 点了没反应」的隔离复现。
// 隔离 dev 实例（临时 userData、拒绝 9222、真 IPC 启用秘书）：建秘书会话并展开右侧栏，
// 打开设置的 Enso 插件页，再点「插件市场」按钮，断言市场弹窗出现；收起侧栏点同一个按钮做对照。
// 同时报告：按钮矩形、该点上的命中元素与层级链、该点被哪些窗口拖拽区（-webkit-app-region:drag）
// 盖住。根因就是最后一项：Electron 的拖拽区不看遮挡，点在被盖住的那一条里会被当成拖窗口，
// 渲染进程连 pointerdown 都收不到。
//
// 点击有两种：--show-window 时窗口真的显示，走 xdotool 真机事件（才经过原生视图层与拖拽区判定），
// 先用设置页空白处校准「窗口 + 窗口相对坐标」确实落进应用，再点按钮；不开时走 CDP 注入，
// 只到渲染进程，用来区分「渲染层没响应」和「被原生拖拽区吃掉」。
// xdotool 只有 X11 有，--show-window 仅限 Linux；mac 上走 CDP 注入，此时拦住 bug 的是
// 「按钮中心不在任何拖拽区里」那条断言（CDP 注入不过原生拖拽区，点击本身总能打开市场）。
// 启动/清理/隔离逻辑复制自 verify-secretary-panel-blank.mjs。
//
//   node scripts/verify-plugin-market-with-secretary.mjs [--show-window] [--out-prefix /tmp/plugin-market-]
//                                                        [--root <repo>] [--keep] [--timeout <秒>]
//
// 截图：<prefix>with-side-panel.png、<prefix>without-side-panel.png、<prefix>market-open.png。
// 断言失败非零退出；整体 240 秒硬超时。不碰真实 userData。
// 注意：-webkit-app-region 的拖拽区只在桌面外壳的顶栏行布局（mac / Windows / 网页）里声明，
// Linux 的窗口外壳没有这一段，所以在 Linux 上跑不会触发这条断言，需要在 mac 上跑或临时把
// useWindowChromeKind 指向 'mac'。

import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import path from 'node:path';
import { uiElementElectron } from './verify-electron.mjs';
import { mergeOwnedPids, ownedProcessGroups } from './verify-secretary-isolation.mjs';

const argv = process.argv.slice(2);
const KEEP = argv.includes('--keep');
/**
 * ENSO_VERIFY=1 的实例窗口从不 show（见 docs/engineering-reference/big-question/cdp-hidden-window-input.md），
 * 那样既没有 X 窗口可以真点，原生视图也是隐藏的。需要真机点击时用 --show-window。
 */
const SHOW_WINDOW = argv.includes('--show-window');
if (SHOW_WINDOW && process.platform !== 'linux') {
  throw new Error('--show-window 依赖 xdotool / X11，只能在 Linux 上用；mac 上去掉它走 CDP 注入');
}
/** 真机点击（xdotool）只在窗口真的显示时可用，否则走 CDP 注入 */
const CLICK_MODE = SHOW_WINDOW ? 'x11' : 'cdp';
const CLICK_LABEL = SHOW_WINDOW ? 'x11 真机点击' : 'CDP 注入点击';
const ROOT = path.resolve(flag('--root') ?? path.resolve(import.meta.dirname, '..'));
const OUT_PREFIX = flag('--out-prefix') ?? '/tmp/plugin-market-';
const HARD_TIMEOUT_MS = Number(flag('--timeout') ?? 240) * 1000;

const VIEWPORT = { width: 1400, height: 900 };

const children = [];
const trackedPids = [];
let artDir = null;
let devLogTail = '';

function flag(name) {
  const index = argv.indexOf(name);
  if (index === -1) return null;
  const value = argv[index + 1];
  if (!value || value.startsWith('--')) throw new Error(`${name} 缺少参数`);
  return value;
}

function log(line) {
  console.log(line);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function listProcesses() {
  const listed = spawnSync('ps', ['-ax', '-o', 'pid=,ppid=,pgid='], { encoding: 'utf8' });
  if (listed.status !== 0) return [];
  const processes = [];
  for (const line of listed.stdout.split('\n')) {
    const [pid, ppid, pgid] = line.trim().split(/\s+/).map(Number);
    if (!pid || !ppid || !pgid) continue;
    processes.push({ pid, ppid, pgid });
  }
  return processes;
}

function rememberOwned() {
  const processes = listProcesses();
  const roots = children.flatMap((child) => (Number.isInteger(child.pid) ? [child.pid] : []));
  const owned = mergeOwnedPids(trackedPids, processes, roots);
  trackedPids.length = 0;
  trackedPids.push(...owned);
  return { processes, owned: new Set(owned) };
}

function signalOwned(signal) {
  const { processes, owned } = rememberOwned();
  const selfGroup = processes.find((proc) => proc.pid === process.pid)?.pgid;
  for (const pgid of ownedProcessGroups(processes, [...owned])) {
    if (pgid === selfGroup) continue;
    try {
      process.kill(-pgid, signal);
    } catch {
      // 进程组已经没了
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

function isFatalIsolation(error) {
  const message = error instanceof Error ? error.message : String(error);
  return /不属于|对不上|拒绝连接 9222/.test(message);
}

async function waitFor(fn, { timeout = 30_000, interval = 200, label = 'condition' } = {}) {
  const deadline = Date.now() + timeout;
  let last;
  while (Date.now() < deadline) {
    try {
      last = await fn();
      if (last) return last;
    } catch (error) {
      if (isFatalIsolation(error)) throw error;
      last = error;
    }
    await sleep(interval);
  }
  const detail = last instanceof Error ? last.message : JSON.stringify(last);
  throw new Error(`等待超时 ${label}${detail ? `: ${detail}` : ''}`);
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

async function reservePort(rejectPort) {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const port = await freePort();
    if (port !== rejectPort) return port;
  }
  throw new Error(`挑不到端口（拒绝 ${rejectPort}）`);
}

function listenPids(port) {
  const listed = spawnSync('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'], {
    encoding: 'utf8',
  });
  if (listed.status !== 0) return [];
  return [
    ...new Set(
      listed.stdout
        .split('\n')
        .map((line) => Number(line.trim()))
        .filter(Boolean)
    ),
  ];
}

function processEnvText(pid) {
  const listed = spawnSync('ps', ['-Eww', '-p', String(pid)], { encoding: 'utf8' });
  return listed.status === 0 ? listed.stdout : '';
}

function processHasUserData(pid, userData) {
  if (processEnvText(pid).includes(userData)) return true;
  const opened = spawnSync('lsof', ['-nP', '-p', String(pid)], { encoding: 'utf8' });
  return opened.status === 0 && opened.stdout.includes(userData);
}

function assertIsolatedListener(port, userData) {
  if (port === 9222) throw new Error('拒绝连接 9222');
  const pids = listenPids(port);
  if (pids.length === 0) throw new Error(`端口 ${port} 没有监听进程`);
  const { processes, owned } = rememberOwned();
  const byPid = new Map(processes.map((proc) => [proc.pid, proc]));
  for (const pid of pids) {
    if (!owned.has(pid)) throw new Error(`端口 ${port} 的监听进程 ${pid} 不属于本次实例`);
    const chain = [];
    let current = pid;
    const seen = new Set();
    while (current && owned.has(current) && !seen.has(current)) {
      seen.add(current);
      chain.push(current);
      current = byPid.get(current)?.ppid;
    }
    if (!chain.some((candidate) => processHasUserData(candidate, userData))) {
      throw new Error(`端口 ${port} 的进程 ${pid} 对不上临时 userData`);
    }
  }
  return pids;
}

class Cdp {
  static async open(wsUrl) {
    const ws = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      ws.onopen = resolve;
      ws.onerror = () => reject(new Error(`ws 连接失败 ${wsUrl}`));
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
    ws.onclose = () => {
      for (const done of this.pending.values()) done({ error: { message: 'CDP socket closed' } });
      this.pending.clear();
    };
  }

  send(method, params = {}, timeout = 30_000) {
    return new Promise((resolve, reject) => {
      if (this.ws.readyState !== WebSocket.OPEN) {
        reject(new Error(`CDP 已关闭 ${method}`));
        return;
      }
      const id = ++this.id;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`cdp ${method} 超时`));
      }, timeout);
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
      throw new Error(
        result.exceptionDetails.exception?.description ??
          result.exceptionDetails.text ??
          'evaluate 失败'
      );
    }
    return result.result?.value;
  }

  close() {
    this.ws.close();
  }
}

function writeSettings(userData) {
  mkdirSync(userData, { recursive: true });
  const state = {
    providers: [],
    onboarded: true,
    theme: 'system',
    language: 'zh-CN',
    titleSummaryEnabled: false,
    secretaryEnabled: true,
  };
  writeFileSync(
    path.join(userData, 'settings.json'),
    JSON.stringify({ 'enso-settings': { state, version: 18 } })
  );
}

function pngSize(file) {
  const buf = readFileSync(file);
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

async function pageTarget(port) {
  const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  return (
    list.find((entry) => entry.type === 'page' && String(entry.url).includes('index.html')) ?? null
  );
}

async function connectPage(port) {
  const target = await pageTarget(port);
  if (!target?.webSocketDebuggerUrl) throw new Error('没有 index.html 页面目标');
  const cdp = await Cdp.open(target.webSocketDebuggerUrl);
  cdp.targetId = target.id;
  await cdp.send('Runtime.enable');
  await cdp.send('Page.enable');
  await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true });
  return cdp;
}

async function waitForStablePage(port) {
  let page = null;
  let targetId = null;
  let streak = 0;
  try {
    return await waitFor(
      async () => {
        rememberOwned();
        const target = await pageTarget(port);
        if (!target) {
          streak = 0;
          return null;
        }
        if (!page || target.id !== targetId) {
          page?.close();
          page = await connectPage(port);
          targetId = target.id;
          streak = 0;
        }
        const ready = await page.eval(`(() => Boolean(
          window.__stores?.sessions?.getState &&
          window.__stores?.settings?.getState &&
          window.__stores?.sidePanel?.getState &&
          window.__stores?.secretary?.getState &&
          window.electronAPI &&
          document.readyState === 'complete' &&
          document.getElementById('root')
        ))()`);
        streak = ready === true ? streak + 1 : 0;
        return streak >= 3 ? page : null;
      },
      { timeout: 120_000, interval: 400, label: 'renderer 就绪' }
    );
  } catch (error) {
    page?.close();
    throw error;
  }
}

async function applyViewport(cdp) {
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: VIEWPORT.width,
    height: VIEWPORT.height,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true });
  return waitFor(
    async () => {
      const size = await cdp.eval(`(() => {
        window.dispatchEvent(new Event('resize'));
        return { w: window.innerWidth, h: window.innerHeight, v: document.visibilityState };
      })()`);
      const close =
        Math.abs(size.w - VIEWPORT.width) <= 2 && Math.abs(size.h - VIEWPORT.height) <= 2;
      return close ? size : null;
    },
    { timeout: 8_000, label: `视口 ${VIEWPORT.width}x${VIEWPORT.height}` }
  );
}

async function freezeMotion(cdp) {
  await cdp.eval(`(() => {
    let style = document.getElementById('enso-verify-freeze');
    if (!style) {
      style = document.createElement('style');
      style.id = 'enso-verify-freeze';
      document.documentElement.appendChild(style);
    }
    style.textContent = '*,*::before,*::after{animation:none!important;transition:none!important}';
    return true;
  })()`);
}

function startDev(userData, cdpPort, rendererPort) {
  const electron = uiElementElectron(createRequire(path.join(ROOT, 'package.json'))('electron'));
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
      ...(SHOW_WINDOW ? {} : { ENSO_VERIFY: '1' }),
      ELECTRON_EXEC_PATH: electron,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const chunks = [];
  const collect = (buf) => {
    chunks.push(buf);
    if (chunks.length > 400) chunks.shift();
    devLogTail = Buffer.concat(chunks).toString('utf8').slice(-4000);
  };
  child.stdout.on('data', collect);
  child.stderr.on('data', collect);
  children.push(child);
  return child;
}

async function cleanup() {
  signalOwned('SIGTERM');
  await sleep(800);
  signalOwned('SIGKILL');
  await sleep(200);
  if (!artDir) return;
  if (KEEP) {
    log(`保留 ${artDir}`);
    return;
  }
  rmSync(artDir, { recursive: true, force: true });
  log(`已删除 ${artDir}`);
}

/** 真 IPC 启用秘书、存档案、建秘书会话并打开右侧栏；秘书面板由 SidePanel 自己补上并激活 */
async function bootSecretaryConversation(cdp) {
  const raw = await cdp.eval(`(async () => {
    const until = async (fn, ms) => {
      const end = Date.now() + ms;
      while (Date.now() < end) {
        try { const value = await fn(); if (value) return value; } catch {}
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      return null;
    };
    const S = window.__stores;
    localStorage.removeItem('enso-side-panel');
    S.settings.setState({ onboarded: true, language: 'zh-CN', titleSummaryEnabled: false, secretaryEnabled: true });
    const secretaryProject = () => S.settings.getState().projects.find((p) => p.kind === 'secretary');
    let createdVia = 'auto';
    let secretaryId;
    if (!(await until(secretaryProject, 20000))) {
      const created = await window.electronAPI.secretary.create();
      if (!created?.ok) return JSON.stringify({ ok: false, error: 'secretary.create: ' + JSON.stringify(created) });
      secretaryId = created.secretaryId;
      createdVia = 'create';
      if (!(await until(secretaryProject, 20000))) return JSON.stringify({ ok: false, error: '秘书隐藏项目没出现' });
    }
    const saved = await window.electronAPI.secretary.saveProfile({
      name: '爱酱',
      avatar: { color: '#7c6af7' },
      visibleProjectIds: 'all',
      maxRunningDispatches: 3,
      patrolEnabled: false,
      replyLanguage: 'ui',
      style: 'concise',
      notify: 'off',
      addressAs: null,
      dailyBriefAt: null,
    }, secretaryId);
    if (!saved?.ok) return JSON.stringify({ ok: false, error: 'saveProfile: ' + JSON.stringify(saved) });
    const ready = await until(() => {
      const sec = S.secretary.getState().secretary;
      return sec?.projectId && sec.profile ? sec : null;
    }, 20000);
    if (!ready) return JSON.stringify({ ok: false, error: '秘书档案没推到 renderer' });
    const id = await S.secretary.getState().newSecretaryConversation();
    if (!id) return JSON.stringify({ ok: false, error: 'newSecretaryConversation 返回空' });
    await until(() => S.sessions.getState().activeId === id, 10000);
    S.sidePanel.setState((state) => ({
      fullscreen: false,
      lastWidth: 560,
      uiByConversation: {
        ...state.uiByConversation,
        [id]: { ...(state.uiByConversation[id] ?? {}), open: true, width: 560 },
      },
      fullscreenByConversation: { ...state.fullscreenByConversation, [id]: false },
    }));
    return JSON.stringify({
      ok: true,
      id,
      createdVia,
      projectId: ready.projectId,
      pluginIds: ready.profile.pluginIds ?? [],
    });
  })()`);
  const parsed = JSON.parse(raw);
  if (!parsed.ok) throw new Error(parsed.error || '建秘书会话失败');
  return parsed;
}

/** X 窗口的所有者进程：同 class 的窗口可能不只是本实例（开发机常开着正式版） */
function windowOwnerPid(id) {
  const prop = spawnSync('xprop', ['-id', id, '_NET_WM_PID'], { encoding: 'utf8' });
  const match = prop.stdout.match(/_NET_WM_PID[^=]*=\s*(\d+)/);
  return match ? Number(match[1]) : null;
}

/**
 * X11 下的窗口几何（没有窗口管理器时窗口没有装饰，X 原点即内容区原点）。
 * 挑出真正显示着的那个应用窗口：同一进程里还会有一两个同 class 的辅助窗口，
 * 按面积和 Map State 挑，否则点在了不显示的那个上，会得出「点击没反应」的假结论。
 */
function windowGeometry() {
  // 窗口标题是 "enso-code"（由 WM_CLASS 决定），不是 "EnsoCode"；electron 还会留几个
  // 200x200 的辅助窗口，所以按面积挑最大的那个。必须再按 _NET_WM_PID 限定到本次 spawn 的
  // 进程树——开发机上还开着正式版 EnsoCode，它的窗口同 class，点错了就在别人窗口里乱点。
  const { owned } = rememberOwned();
  const found = spawnSync('xdotool', ['search', '--class', 'enso-code'], { encoding: 'utf8' });
  const candidates = found.stdout
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  let best = null;
  for (const id of candidates) {
    const pid = windowOwnerPid(id);
    if (pid === null || !owned.has(pid)) continue;
    const info = spawnSync('xwininfo', ['-id', id], { encoding: 'utf8' });
    const field = (label) => {
      const match = info.stdout.match(new RegExp(`${label}:\\s+(-?\\d+)`));
      return match ? Number(match[1]) : Number.NaN;
    };
    const candidate = {
      id,
      pid,
      x: field('Absolute upper-left X'),
      y: field('Absolute upper-left Y'),
      width: field('Width'),
      height: field('Height'),
      viewable: /Map State:\s+IsViewable/.test(info.stdout),
    };
    if (!candidate.viewable || !(candidate.width > 800)) continue;
    if (!best || candidate.width * candidate.height > best.width * best.height) best = candidate;
  }
  if (!best) {
    throw new Error(`没有本次实例显示着的 enso-code 窗口: ${found.stdout || found.stderr}`);
  }
  return best;
}

async function settleWindow(cdp) {
  const state = await waitFor(
    async () => {
      const geometry = windowGeometry();
      const size = await cdp.eval(`({ w: window.innerWidth, h: window.innerHeight })`);
      const sized = size.w > 800 && size.h > 600;
      return sized ? { geometry, css: size } : null;
    },
    { timeout: 20_000, interval: 400, label: '窗口尺寸稳定' }
  );
  log(
    `窗口 id=${state.geometry.id} 原点=(${state.geometry.x},${state.geometry.y}) 尺寸=${state.geometry.width}x${state.geometry.height} css=${JSON.stringify(state.css)}`
  );
  return state;
}

/**
 * 设置页「插件市场」按钮的几何与可命中性：按钮矩形、矩形中心的元素、以及该点往上 8 层的
 * position / z-index / pointer-events / visibility 链。命中元素不是按钮本身就说明点击被别的东西吃了。
 */
function probeExpr() {
  return `(() => {
    const box = (el) => {
      const r = el.getBoundingClientRect();
      return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) };
    };
    const name = (el) =>
      el.getAttribute('data-enso') ||
      el.getAttribute('data-slot') ||
      el.getAttribute('data-global-plugin') ||
      el.tagName.toLowerCase();
    const chain = (el) => {
      const out = [];
      let node = el;
      for (let i = 0; node && i < 8; i += 1, node = node.parentElement) {
        const cs = getComputedStyle(node);
        out.push([name(node), cs.position, cs.zIndex, cs.pointerEvents, cs.visibility].join(' | '));
      }
      return out;
    };
    const markets = [...document.querySelectorAll('[data-enso="settings-view"] button')].filter((b) =>
      /插件市场|Marketplace/.test(b.textContent || '')
    );
    const button = markets[0] ?? null;
    const rect = button ? box(button) : null;
    const point = rect ? { x: rect.x + Math.round(rect.w / 2), y: rect.y + Math.round(rect.h / 2) } : null;
    const hit = point ? document.elementFromPoint(point.x, point.y) : null;
    // 该点上的整摞元素：最上面的那个不是按钮时，用它找遮挡者（含 pointer-events:none 与透明层）
    const stack = point
      ? document.elementsFromPoint(point.x, point.y).slice(0, 6).map((el) => name(el))
      : [];
    const aside = document.querySelector('[data-enso="side-panel"]');
    const layer = document.querySelector('[data-enso="settings-view"]');
    const dialog = document.querySelector('[data-slot="dialog-popup"]');
    // Electron 的拖拽区不看遮挡：元素只要声明 -webkit-app-region:drag 就进窗口拖拽区，
    // 点在上面会被当成拖窗口，渲染进程收不到这次点击。把盖住按钮中心的拖拽区都找出来
    const dragBand = point
      ? [...document.querySelectorAll('*')]
          .filter((el) => {
            const region =
              getComputedStyle(el).webkitAppRegion || el.style?.webkitAppRegion || 'no-drag';
            return region === 'drag';
          })
          .map((el) => ({
            name: name(el),
            visibility: getComputedStyle(el).visibility,
            ...box(el),
          }))
          .filter(
            (b) =>
              b.w > 0 &&
              b.h > 0 &&
              b.visibility === 'visible' &&
              point.x >= b.x &&
              point.x <= b.x + b.w &&
              point.y >= b.y &&
              point.y <= b.y + b.h
          )
      : [];
    return {
      markets: markets.length,
      rect,
      point,
      hitsButton: Boolean(button && hit && (hit === button || button.contains(hit))),
      hit: hit ? { name: name(hit), chain: chain(hit) } : null,
      stack,
      buttonChain: button ? chain(button) : null,
      aside: aside ? { box: box(aside), visibility: getComputedStyle(aside).visibility } : null,
      titleRow: aside?.getAttribute('data-title-row') ?? null,
      tabBar: (() => {
        const bar = aside?.querySelector('.dv-tabs-and-actions-container');
        if (!bar) return null;
        const style = getComputedStyle(bar);
        return {
          ...box(bar),
          visibility: style.visibility,
          appRegion: style.webkitAppRegion ?? 'n/a',
        };
      })(),
      dragBand,
      layer: layer ? { box: box(layer), zIndex: getComputedStyle(layer).zIndex, inert: layer.hasAttribute('inert') } : null,
      dialog: dialog ? { text: (dialog.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 80) } : null,
    };
  })()`;
}

async function openPluginsSettings(cdp) {
  const raw = await cdp.eval(`(() => {
    const S = window.__stores;
    S.settings.setState({ onboarded: true, language: 'zh-CN' });
    S.settingsView.open({ category: 'plugins', rowId: 'plugins.enso' });
    return 'ok';
  })()`);
  if (raw !== 'ok') throw new Error(`打开设置页失败: ${raw}`);
  await waitFor(
    () =>
      cdp.eval(`(() => [...document.querySelectorAll('[data-enso="settings-view"] button')].some((b) =>
        /插件市场|Marketplace/.test(b.textContent || '')
      ))()`),
    { timeout: 20_000, label: '插件市场按钮出现' }
  );
  await sleep(800);
}

/**
 * 像用户一样点：移动 → 按下 → 抬起，坐标取按钮矩形中心。
 * mode=cdp 走 CDP 注入（到渲染进程为止）；mode=x11 走 xdotool 真机事件，
 * 才经过 Electron 的原生视图层与 -webkit-app-region 判定。
 */
async function clickAt(cdp, point, mode = 'cdp') {
  if (mode === 'x11') {
    const xdotool = (args) => spawnSync('xdotool', args, { encoding: 'utf8', timeout: 5_000 });
    const installProbe = () =>
      cdp.eval(`(() => {
        window.__clickProbe = [];
        const push = (event) => {
          if (window.__clickProbe.length > 40) return;
          window.__clickProbe.push([
            event.type,
            Math.round(event.clientX),
            Math.round(event.clientY),
            event.target?.tagName ?? '',
          ]);
        };
        for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
          window.addEventListener(type, push, true);
        }
        return true;
      })()`);
    const readProbe = async () => (await cdp.eval('window.__clickProbe ?? null')) ?? [];
    const pressedAt = (events, x, y) =>
      events.some(
        (entry) =>
          entry[0] === 'pointerdown' && Math.abs(entry[1] - x) <= 2 && Math.abs(entry[2] - y) <= 2
      );
    const clickWindowPoint = (id, x, y) => {
      xdotool(['mousemove', '--window', id, String(x), String(y)]);
      xdotool(['click', '--clearmodifiers', '1']);
    };
    // 校准点：设置页右下角的空白处，按下它没有任何副作用。
    // 按下事件到了说明这套「窗口 + 窗口相对坐标」确实落在应用上；
    // 校准失败只可能是窗口挑错了（同 class 有辅助窗口、应用会自己挪窗口），换一个坐标重试。
    const CALIBRATE = { x: 700, y: 620 };
    let geometry = null;
    for (let attempt = 1; attempt <= 6 && !geometry; attempt += 1) {
      const candidate = windowGeometry();
      xdotool(['windowactivate', '--sync', candidate.id]);
      xdotool(['windowfocus', '--sync', candidate.id]);
      await sleep(200);
      await installProbe();
      clickWindowPoint(candidate.id, CALIBRATE.x, CALIBRATE.y);
      await sleep(400);
      const events = await readProbe();
      const ok = pressedAt(events, CALIBRATE.x, CALIBRATE.y);
      log(
        `校准 ${attempt}: 窗口 ${candidate.id} 原点=(${candidate.x},${candidate.y}) ` +
          `空白处按下到达=${ok} 事件=${JSON.stringify(events)}`
      );
      if (ok) geometry = candidate;
      else await sleep(500);
    }
    if (!geometry) throw new Error('真机点击没能落进应用窗口：校准点收不到按下事件');
    await installProbe();
    clickWindowPoint(geometry.id, point.x, point.y);
    await sleep(400);
    const events = await readProbe();
    log(`按下事件到达=${pressedAt(events, point.x, point.y)}`);
    log(`渲染进程收到的事件=${JSON.stringify(events)}`);
    return;
  }
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mouseMoved',
    x: point.x,
    y: point.y,
    button: 'none',
    buttons: 0,
  });
  await sleep(40);
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mousePressed',
    x: point.x,
    y: point.y,
    button: 'left',
    buttons: 1,
    clickCount: 1,
  });
  await sleep(60);
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mouseReleased',
    x: point.x,
    y: point.y,
    button: 'left',
    buttons: 0,
    clickCount: 1,
  });
}

function describe(m) {
  const lines = [];
  lines.push(
    `按钮数=${m.markets} 矩形=${JSON.stringify(m.rect)} 命中点=${JSON.stringify(m.point)}`
  );
  lines.push(`命中按钮自身=${m.hitsButton}`);
  if (m.hit) lines.push(`命中元素=${m.hit.name} 链=${JSON.stringify(m.hit.chain)}`);
  lines.push(`该点元素摞=${JSON.stringify(m.stack)}`);
  if (m.aside) lines.push(`右侧栏=${JSON.stringify(m.aside)} titleRow=${m.titleRow}`);
  if (m.tabBar) lines.push(`面板 tab 条=${JSON.stringify(m.tabBar)}`);
  lines.push(`盖住按钮中心的拖拽区=${JSON.stringify(m.dragBand)}`);
  if (m.layer) lines.push(`设置层=${JSON.stringify(m.layer)}`);
  lines.push(`市场弹窗=${JSON.stringify(m.dialog)}`);
  return lines.join('\n');
}

/** 截图失败不阻断断言：xvfb 上 captureScreenshot 偶尔不返回 */
async function shoot(cdp, file) {
  for (const params of [
    { format: 'png', captureBeyondViewport: false },
    { format: 'png', captureBeyondViewport: true },
  ]) {
    try {
      const { data } = await cdp.send('Page.captureScreenshot', params, 12_000);
      writeFileSync(file, Buffer.from(data, 'base64'));
      return pngSize(file);
    } catch (error) {
      log(`截图 ${path.basename(file)} 失败: ${error.message}`);
    }
  }
  return null;
}

/** 点一次插件市场按钮，返回 { probe, opened, dialogText } */
async function clickMarketplace(cdp, label, mode = 'cdp') {
  const probe = await cdp.eval(probeExpr());
  log(`[${label}] ${describe(probe)}`);
  if (!probe.point) return { probe, opened: false, dialogText: null };
  await clickAt(cdp, probe.point, mode);
  await sleep(900);
  const after = await cdp.eval(probeExpr());
  const opened = Boolean(after.dialog && /插件市场|Marketplace/.test(after.dialog.text));
  log(`[${label}] 点击后弹窗=${JSON.stringify(after.dialog)} → opened=${opened}`);
  return { probe, after, opened, dialogText: after.dialog?.text ?? null };
}

/** 关掉市场弹窗，避免影响下一步的坐标与命中 */
async function closeMarket(cdp) {
  await cdp.eval(`(() => {
    const popup = document.querySelector('[data-slot="dialog-popup"]');
    const close = popup?.querySelector('[data-slot="dialog-close"], button[aria-label="Close"]');
    if (close) { close.click(); return 'close-button'; }
    return 'none';
  })()`);
  await sleep(500);
}

async function setSidePanelOpen(cdp, open) {
  await cdp.eval(`(() => {
    const S = window.__stores;
    const id = S.sessions.getState().activeId;
    S.sidePanel.setState((state) => ({
      uiByConversation: {
        ...state.uiByConversation,
        [id]: { ...(state.uiByConversation[id] ?? {}), open: ${open} },
      },
    }));
    return true;
  })()`);
  await sleep(700);
}

async function main() {
  if (!existsSync(path.join(ROOT, 'package.json'))) throw new Error(`找不到仓库 ${ROOT}`);
  if (!existsSync(path.join(ROOT, 'node_modules/.bin/electron-vite'))) {
    throw new Error(`缺少 ${path.join(ROOT, 'node_modules/.bin/electron-vite')}`);
  }
  artDir = mkdtempSync('/tmp/enso-plugin-market-');
  const userData = path.join(artDir, 'user-data');
  writeSettings(userData);
  const cdpPort = await reservePort(9222);
  const rendererPort = await reservePort(9222);
  log(`root ${ROOT}`);
  log(`userData ${userData}`);
  log(`cdp ${cdpPort} renderer ${rendererPort}`);
  startDev(userData, cdpPort, rendererPort);

  await waitFor(
    async () => {
      rememberOwned();
      try {
        const target = await pageTarget(cdpPort);
        if (!target) return null;
        assertIsolatedListener(cdpPort, userData);
        return target;
      } catch (error) {
        if (String(error.message).includes('不属于') || String(error.message).includes('对不上'))
          throw error;
        return null;
      }
    },
    { timeout: 120_000, interval: 500, label: '隔离 CDP 页面' }
  );

  const cdp = await waitForStablePage(cdpPort);
  try {
    if (SHOW_WINDOW) {
      // 真机点击要一个真实可见的窗口：布局就用窗口本身的尺寸，不再用 Emulation 覆盖
      await settleWindow(cdp);
    } else {
      const size = await applyViewport(cdp);
      if (size.v !== 'visible') throw new Error(`visibility=${size.v}，焦点模拟没生效`);
    }
    await freezeMotion(cdp);
    const scene = await bootSecretaryConversation(cdp);
    log(`秘书会话 ${scene.id} via=${scene.createdVia} project=${scene.projectId}`);

    // 场景成立：右侧栏展开、秘书面板内容可见
    const baseline = await waitFor(
      () =>
        cdp.eval(`(() => {
        const aside = document.querySelector('[data-enso="side-panel"]');
        const panel = document.querySelector('[data-enso="secretary-panel"]');
        if (!aside || !panel) return null;
        const a = aside.getBoundingClientRect();
        const p = panel.getBoundingClientRect();
        return a.width > 200 && p.width > 200 && p.height > 200
          ? { aside: Math.round(a.width), panel: Math.round(p.width) }
          : null;
      })()`),
      { timeout: 20_000, interval: 300, label: '秘书面板可见' }
    );
    log(`基线 侧栏=${baseline.aside} 秘书面板=${baseline.panel}`);

    const failures = [];
    await openPluginsSettings(cdp);
    // 用户报的是真机点击：x11 事件要过原生视图层与 -webkit-app-region 判定，
    // CDP 注入只到渲染进程。两者都跑一遍，才能分辨「渲染层没响应」和「被原生拖拽区吃掉」
    const withPanel = await clickMarketplace(cdp, `秘书侧栏开着 / ${CLICK_LABEL}`, CLICK_MODE);
    log(
      `截图 ${OUT_PREFIX}with-side-panel.png ${JSON.stringify(await shoot(cdp, `${OUT_PREFIX}with-side-panel.png`))}`
    );
    let viaInjection = false;
    if (withPanel.opened) {
      log(
        `截图 ${OUT_PREFIX}market-open.png ${JSON.stringify(await shoot(cdp, `${OUT_PREFIX}market-open.png`))}`
      );
      await closeMarket(cdp);
    } else if (CLICK_MODE === 'x11') {
      const injected = await clickMarketplace(cdp, '秘书侧栏开着 / CDP 注入点击（对照）', 'cdp');
      viaInjection = injected.opened;
      if (injected.opened) {
        log(
          `截图 ${OUT_PREFIX}market-open.png ${JSON.stringify(await shoot(cdp, `${OUT_PREFIX}market-open.png`))}`
        );
        await closeMarket(cdp);
      }
    }
    if (!withPanel.probe.hitsButton) {
      failures.push(`按钮中心命中的不是按钮: ${JSON.stringify(withPanel.probe.hit)}`);
    }
    if (withPanel.probe.dragBand.length > 0) {
      failures.push(
        `按钮中心落在窗口拖拽区里，按下去会变成拖窗口: ${JSON.stringify(withPanel.probe.dragBand)}`
      );
    }
    if (!withPanel.opened) {
      failures.push(
        `秘书侧栏开着时点「插件市场」没有打开市场${viaInjection ? '（CDP 注入能打开，说明点击没到渲染进程）' : ''}`
      );
    }

    await setSidePanelOpen(cdp, false);
    const withoutPanel = await clickMarketplace(cdp, `秘书侧栏收起 / ${CLICK_LABEL}`, CLICK_MODE);
    log(
      `截图 ${OUT_PREFIX}without-side-panel.png ${JSON.stringify(await shoot(cdp, `${OUT_PREFIX}without-side-panel.png`))}`
    );
    if (!withoutPanel.opened) {
      failures.push('对照：秘书侧栏收起后点「插件市场」也打不开，场景本身不成立');
    }

    // 反向守卫：设置页关掉后，面板重新升进顶栏行，tab 条那一段必须还是窗口拖拽区，
    // 否则修法就过头了——mac 用户按着顶栏那一段会拖不动窗口
    await cdp.eval(`(() => {
      window.__stores.settingsView.close();
      return true;
    })()`);
    await sleep(800);
    const lifted = await cdp.eval(probeExpr());
    log(`[设置页关闭 / 面板升进顶栏行] ${describe(lifted)}`);
    if (lifted.titleRow === null) {
      failures.push('设置页关掉后面板没回到顶栏行布局，反向守卫失去意义');
    } else if (lifted.tabBar?.appRegion !== 'drag') {
      failures.push(`设置页关掉后 tab 条没有恢复拖拽区（appRegion=${lifted.tabBar?.appRegion}）`);
    }

    if (failures.length > 0) {
      for (const failure of failures) console.error(`FAIL: ${failure}`);
      return 1;
    }
    log('PASS: 秘书侧栏开着时点「插件市场」能打开市场，且按钮中心不在窗口拖拽区里');
    return 0;
  } finally {
    cdp.close();
  }
}
let finishing = null;
function finish(code) {
  if (!finishing) {
    finishing = cleanup()
      .catch((error) => {
        console.error(error);
        code = 1;
      })
      .finally(() => process.exit(code));
  }
  return finishing;
}

process.on('SIGINT', () => void finish(130));
process.on('SIGTERM', () => void finish(143));
process.on('uncaughtException', (error) => {
  console.error(error);
  if (devLogTail) console.error(devLogTail);
  void finish(1);
});
process.on('unhandledRejection', (error) => {
  console.error(error);
  if (devLogTail) console.error(devLogTail);
  void finish(1);
});

setTimeout(() => {
  console.error(`硬超时 ${HARD_TIMEOUT_MS / 1000}s`);
  if (devLogTail) console.error(devLogTail);
  void finish(124);
}, HARD_TIMEOUT_MS);

main()
  .then((code) => finish(code))
  .catch((error) => {
    console.error(error);
    if (devLogTail) console.error(devLogTail);
    return finish(2);
  });
