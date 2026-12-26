// 工具结果出图验收。隔离 dev 实例（ENSO_VERIFY=1、临时 userData、假 provider、关动画），
// 注入一段含 image_view 成功/失败调用、以及 MCP 截图工具（mcp__chrome_devtools__take_screenshot）
// 返回图片块的历史，证明普通会话与秘书会话里看到的图默认摆在工具行/卡片下面、
// 失败调用只显示错误、点行头可以收起。不发模型请求。隔离逻辑复制自 verify-ask-card-layout.mjs。
//
//   node scripts/verify-image-view-timeline.mjs [--root <repo>] [--keep] [--phone-menu]
//
// --phone-menu：只验手机端（390×844、真触摸事件）长按菜单展开/收起全部图片，桌面各场景不跑。
//
// 截图写到 SHOTS 里的路径。断言失败非零退出。--keep 保留临时 userData。
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import path from 'node:path';
import { uiElementElectron } from './verify-electron.mjs';
import { mergeOwnedPids, ownedProcessGroups } from './verify-secretary-isolation.mjs';

const argv = process.argv.slice(2);
const KEEP = argv.includes('--keep');
const PHONE_MENU = argv.includes('--phone-menu');
const ROOT = path.resolve(flag('--root') ?? path.resolve(import.meta.dirname, '..'));

const SHOTS = {
  desktop: '/tmp/image-view-timeline-desktop.png',
  phone: '/tmp/image-view-timeline-phone.png',
  'secretary-desktop': '/tmp/image-view-timeline-secretary-desktop.png',
  'secretary-phone': '/tmp/image-view-timeline-secretary-phone.png',
  collapsed: '/tmp/image-view-timeline-collapsed.png',
  'setting-collapsed': '/tmp/image-view-timeline-setting-collapsed.png',
  'secretary-setting-collapsed': '/tmp/image-view-timeline-secretary-setting-collapsed.png',
  'menu-collapsed': '/tmp/phone-image-menu-collapsed.png',
  'menu-open': '/tmp/phone-image-menu-open.png',
  'menu-expanded': '/tmp/phone-image-menu-expanded.png',
};
const DESKTOP = { width: 1440, height: 900 };
const PHONE = { width: 390, height: 844 };
const DENIED = '/Users/someone/Desktop/private.png';
const SHOT = '/tmp/login-shot.png';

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

async function reserveCdpPort() {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const port = await freePort();
    if (port !== 9222) return port;
  }
  throw new Error('挑不到 CDP 端口（拒绝 9222）');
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

function writeFakeSettings(userData) {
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
        models: [{ id: 'fake-model-1' }],
      },
    ],
    defaultModel: { providerId: 'pv-A', modelId: 'fake-model-1' },
    onboarded: true,
    theme: 'system',
    language: 'zh-CN',
    pinUnfinishedTodos: true,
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
      { timeout: 90_000, interval: 400, label: 'renderer 就绪' }
    );
  } catch (error) {
    page?.close();
    throw error;
  }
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

async function applyViewport(cdp, viewport) {
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: viewport.width,
    height: viewport.height,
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
        Math.abs(size.w - viewport.width) <= 2 && Math.abs(size.h - viewport.height) <= 2;
      return close ? size : null;
    },
    { timeout: 8_000, label: `视口 ${viewport.width}x${viewport.height}` }
  );
}

async function shoot(cdp, file, viewport) {
  const { data } = await cdp.send('Page.captureScreenshot', {
    format: 'png',
    captureBeyondViewport: false,
    clip: { x: 0, y: 0, width: viewport.width, height: viewport.height, scale: 1 },
  });
  writeFileSync(file, Buffer.from(data, 'base64'));
  return pngSize(file);
}

function startDev(userData, cdpPort) {
  // 克隆放在本次临时目录里：共享缓存里的副本可能正被别的验收占用或已损坏
  const electron = uiElementElectron(createRequire(path.join(ROOT, 'package.json'))('electron'), {
    cacheRoot: path.join(artDir, 'electron'),
  });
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
      ENSO_VERIFY: '1',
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

/** 页面里画一张 1280×720 的「登录页截图」，拿 PNG 字节当 image_view 读到的图 */
async function drawShot(cdp) {
  return cdp.eval(`(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 1280;
    canvas.height = 720;
    const g = canvas.getContext('2d');
    const bg = g.createLinearGradient(0, 0, 1280, 720);
    bg.addColorStop(0, '#1e3a8a');
    bg.addColorStop(1, '#7c3aed');
    g.fillStyle = bg;
    g.fillRect(0, 0, 1280, 720);
    g.fillStyle = '#ffffff';
    g.beginPath();
    g.roundRect(440, 150, 400, 380, 24);
    g.fill();
    g.fillStyle = '#111827';
    g.font = 'bold 36px sans-serif';
    g.fillText('登录 Login', 540, 225);
    g.fillStyle = '#e5e7eb';
    g.fillRect(490, 270, 300, 48);
    g.fillRect(490, 340, 300, 48);
    g.fillStyle = '#2563eb';
    g.fillRect(490, 420, 300, 56);
    g.fillStyle = '#f59e0b';
    g.fillRect(0, 445, 1280, 120);
    g.fillStyle = '#111827';
    g.font = 'bold 30px sans-serif';
    g.fillText('Cookie 横幅挡住了登录按钮', 450, 515);
    return canvas.toDataURL('image/png').split(',')[1];
  })()`);
}

function history(data) {
  const at = Date.now() - 90_000;
  const facts = JSON.stringify({
    path: SHOT,
    size: Math.floor((data.length * 3) / 4),
    width: 1280,
    height: 720,
    mimeType: 'image/png',
  });
  const call = (id, name, args, offset) => ({
    role: 'assistant',
    content: [{ type: 'toolCall', id, name, arguments: args }],
    timestamp: at + offset,
    stopReason: 'toolUse',
  });
  return [
    {
      role: 'user',
      content: [{ type: 'text', text: '看一下登录页截图，按钮是不是被挡住了？' }],
      timestamp: at,
    },
    call('iv-denied', 'image_view', { path: DENIED }, 1000),
    {
      role: 'toolResult',
      toolCallId: 'iv-denied',
      toolName: 'image_view',
      isError: true,
      timestamp: at + 1100,
      content: [
        {
          type: 'text',
          text: `path is out of scope: ${DENIED} is not under the session worktree root, a system temp directory or the app chat image directory`,
        },
      ],
    },
    call('bash-1', 'bash', { command: 'ls /tmp/login-shot*.png' }, 2000),
    {
      role: 'toolResult',
      toolCallId: 'bash-1',
      toolName: 'bash',
      content: [{ type: 'text', text: SHOT }],
      timestamp: at + 2100,
    },
    call('iv-ok', 'image_view', { path: SHOT }, 3000),
    {
      role: 'toolResult',
      toolCallId: 'iv-ok',
      toolName: 'image_view',
      timestamp: at + 3200,
      content: [
        { type: 'text', text: facts },
        { type: 'image', data, mimeType: 'image/png' },
      ],
    },
    // pi 归一化 MCP 工具结果图片后的真实形状：文字 + 图片块 + 缩放提示
    call('shot-1', 'mcp__chrome_devtools__take_screenshot', { pageId: 2 }, 4000),
    {
      role: 'toolResult',
      toolCallId: 'shot-1',
      toolName: 'mcp__chrome_devtools__take_screenshot',
      timestamp: at + 4300,
      content: [
        { type: 'text', text: "Took a screenshot of the current page's viewport." },
        { type: 'image', data, mimeType: 'image/png' },
        {
          type: 'text',
          text: '[Image: original 3840x1874, displayed at 2000x976. Multiply coordinates by 1.92 to map to original image.]',
        },
      ],
    },
    {
      role: 'assistant',
      content: [
        {
          type: 'text',
          text: '截图里登录按钮被底部的 Cookie 横幅挡住了一半，横幅需要下移或可关闭。',
        },
      ],
      timestamp: at + 5000,
      stopReason: 'stop',
    },
  ];
}

/** 两张 image_view 加一段够长的回复，手机视口里能滚动 */
function phoneMenuHistory(data) {
  const [user, , , , , call, result, , , reply] = history(data);
  const again = (message) => JSON.parse(JSON.stringify(message).replaceAll('iv-ok', 'iv-ok-2'));
  const text = Array.from({ length: 14 }, (_, i) => `${i + 1}. 登录页检查项`).join('\n');
  return [
    user,
    call,
    result,
    again(call),
    again(result),
    { ...reply, content: [...reply.content, { type: 'text', text }] },
  ];
}

async function injectScenes(cdp, projectPath, messages) {
  const payload = JSON.stringify({ projectPath, messages });
  const raw = await cdp.eval(`(async () => {
    const spec = ${payload};
    const sessions = window.__stores.sessions;
    const settings = window.__stores.settings;
    const side = window.__stores.sidePanel;
    settings.setState({ onboarded: true, language: 'zh-CN' });
    const plain = await settings.getState().addProject(spec.projectPath);
    // 项目 kind 由 Main 的权威投影决定；用默认秘书自己的隐藏项目，才走秘书会话的卡片渲染
    let sec = null;
    for (let i = 0; i < 50 && !sec; i += 1) {
      sec = settings.getState().projects.find((p) => p.kind === 'secretary') ?? null;
      if (!sec) await new Promise((resolve) => setTimeout(resolve, 200));
    }
    if (!sec) return JSON.stringify({ ok: false, error: '没有秘书项目' });
    const ids = {};
    for (const [name, project] of [['plain', plain], ['secretary', sec]]) {
      const id = await sessions.getState().newConversation(project.id);
      if (!id) return JSON.stringify({ ok: false, error: 'newConversation 返回空' });
      ids[name] = id;
      sessions.setState((state) => ({
        conversations: {
          ...state.conversations,
          [id]: { ...state.conversations[id], title: 'image_view 验收', messages: spec.messages },
        },
      }));
      side.setState((state) => ({
        fullscreen: false,
        uiByConversation: {
          ...state.uiByConversation,
          [id]: { ...(state.uiByConversation[id] ?? {}), open: false },
        },
      }));
    }
    const started = Object.values(ids).some(
      (id) => sessions.getState().conversations[id]?.started === true
    );
    return JSON.stringify({ ok: true, ids, started });
  })()`);
  const parsed = JSON.parse(raw);
  if (!parsed.ok) throw new Error(parsed.error || '注入会话失败');
  if (parsed.started) throw new Error('会话已启动，拒绝继续以免发出模型请求');
  return parsed.ids;
}

async function activate(cdp, id) {
  return cdp.eval(`(() => {
    const id = ${JSON.stringify(id)};
    window.__stores.sessions.setState({ activeId: id });
    const projectId = window.__stores.sessions.getState().conversations[id]?.projectId;
    return window.__stores.settings.getState().projects.find((p) => p.id === projectId)?.kind ?? 'none';
  })()`);
}

/** 时间线里的出图（image_view 与 MCP 截图）与被拒行；scope 为 tool-row（普通会话）或 tool-card（秘书会话） */
function probeExpr(scope) {
  return `(() => {
    const scope = ${JSON.stringify(scope)};
    const visible = (node) => node.getBoundingClientRect().width > 0;
    const rows = [...document.querySelectorAll('[data-enso="' + scope + '"]')].filter(visible);
    const deniedRows = rows.filter((node) => node.textContent.includes('private.png'));
    const imgs = [...document.querySelectorAll('img[src^="data:image/png"]')].filter(visible);
    const scopedImgs = imgs.filter((node) => node.closest('[data-enso="' + scope + '"]'));
    const img = imgs[0] ?? null;
    img?.scrollIntoView({ block: 'center', inline: 'nearest' });
    const box = img ? img.getBoundingClientRect() : null;
    return {
      vw: window.innerWidth,
      rows: rows.length,
      inRow: Boolean(img && img.closest('[data-enso="' + scope + '"]')),
      deniedRows: deniedRows.length,
      deniedImgs: deniedRows.reduce((n, node) => n + node.querySelectorAll('img').length, 0),
      deniedOpen: deniedRows.map((node) => node.getAttribute('data-open') ?? '-'),
      deniedText: deniedRows.map((node) => node.textContent.slice(0, 200)),
      dataImgs: imgs.length,
      scopedImgs: scopedImgs.length,
      allLoaded: imgs.every((node) => node.complete && node.naturalWidth === 1280),
      img: box
        ? { w: Math.round(box.width), h: Math.round(box.height), right: Math.round(box.right), nw: img.naturalWidth, nh: img.naturalHeight, complete: img.complete }
        : null,
    };
  })()`;
}

async function probe(cdp, scope, label) {
  return waitFor(
    async () => {
      const value = await cdp.eval(probeExpr(scope));
      return value.img?.complete && value.img.nw === 1280 && value.allLoaded ? value : null;
    },
    { timeout: 20_000, label }
  );
}

function sceneErrors(name, m, scope) {
  const errors = [];
  if (!m.img) errors.push(`${name}: 没出图`);
  else {
    if (!m.inRow) errors.push(`${name}: 图不在 ${scope} 里`);
    if (!(m.img.h <= 257)) errors.push(`${name}: 缩略图高 ${m.img.h} 超过 256`);
    if (!(m.img.right <= m.vw + 1)) errors.push(`${name}: 缩略图溢出视口`);
    const ratio = m.img.w / m.img.h;
    if (Math.abs(ratio - 1280 / 720) > 0.03)
      errors.push(`${name}: 比例 ${ratio.toFixed(3)} 不是 16:9`);
  }
  if (m.dataImgs !== 2)
    errors.push(`${name}: 页面里有 ${m.dataImgs} 张 data 图，应有 2 张（image_view + MCP 截图）`);
  if (m.scopedImgs !== 2)
    errors.push(`${name}: 只有 ${m.scopedImgs}/${m.dataImgs} 张图落在 ${scope} 里`);
  if (m.deniedRows !== 1) errors.push(`${name}: 被拒那次的行数 ${m.deniedRows}`);
  if (m.deniedImgs !== 0) errors.push(`${name}: 被拒那次出了图`);
  if (scope === 'tool-row' && !m.deniedText.some((text) => text.includes('out of scope')))
    errors.push(`${name}: 被拒那次没显示错误`);
  return errors;
}

async function capture(cdp, name, viewport, scope) {
  await freezeMotion(cdp);
  const size = await applyViewport(cdp, viewport);
  if (size.v !== 'visible') throw new Error(`${name} visibility=${size.v}`);
  await sleep(150);
  const metrics = await probe(cdp, scope, `${name} 出图`);
  await sleep(150);
  const png = await shoot(cdp, SHOTS[name], viewport);
  log(`${SHOTS[name]} ${png.width}x${png.height}`);
  return { name, metrics, errors: sceneErrors(name, metrics, scope) };
}

/** 点图所在行的行头收起，截一张，再点开 */
async function collapseAndRestore(cdp) {
  const toggle = () =>
    cdp.eval(`(() => {
      const row = [...document.querySelectorAll('[data-enso="tool-row"]')].find(
        (node) => node.textContent.includes('login-shot') && !node.textContent.includes('ls /tmp')
      );
      if (!row) return 'no-row';
      row.querySelector('button').click();
      return 'clicked';
    })()`);
  const count = 'document.querySelectorAll(\'img[src^="data:image/png"]\').length';
  assert.equal(await toggle(), 'clicked');
  // 只收起 image_view 那一行：MCP 截图的图还在，图数从 2 掉到 1
  await waitFor(() => cdp.eval(`${count} === 1`), { timeout: 5_000, label: '收起后图消失' });
  await sleep(150);
  const png = await shoot(cdp, SHOTS.collapsed, DESKTOP);
  log(`${SHOTS.collapsed} ${png.width}x${png.height}`);
  assert.equal(await toggle(), 'clicked');
  await waitFor(() => cdp.eval(`${count} === 2`), { timeout: 5_000, label: '再展开后图回来' });
}

/** 关闭自动展开后的整条链路：占位元信息、点占位单张展开、全部收起/全部展开、恢复默认 */
async function verifySettingCollapse(cdp, scope, shotName) {
  const state = () =>
    cdp.eval(`(() => {
      const scope = ${JSON.stringify(scope)};
      const placeholders = [...document.querySelectorAll('[data-enso="image-view-placeholder"]')].filter(
        (node) => node.closest('[data-enso="' + scope + '"]')
      );
      const toggle = document.querySelector('[data-enso="image-view-toggle-all"]');
      return {
        placeholders: placeholders.length,
        text: placeholders.map((node) => node.textContent ?? '').join('|'),
        titles: placeholders.map((node) => node.getAttribute('title') ?? ''),
        toggle: toggle?.textContent ?? null,
        imgs: document.querySelectorAll('img[src^="data:image/png"]').length,
      };
    })()`);
  const settled = (want) =>
    waitFor(
      async () => {
        const current = await state();
        if (
          current.placeholders === want.placeholders &&
          current.imgs === want.imgs &&
          current.toggle?.includes(want.toggle)
        )
          return current;
        return null;
      },
      { timeout: 5_000, label: `${shotName} 状态 ${JSON.stringify(want)}` }
    );
  const click = (selector) =>
    cdp.eval(`(() => {
      const scope = ${JSON.stringify(scope)};
      const global = ${JSON.stringify(selector)} === '[data-enso="image-view-toggle-all"]';
      const node = [...document.querySelectorAll(${JSON.stringify(selector)})].find(
        (entry) => global || entry.closest('[data-enso="' + scope + '"]')
      );
      node?.click();
      return Boolean(node);
    })()`);

  await cdp.eval('window.__stores.settings.getState().setAutoExpandImageViews(false)');
  const collapsed = await settled({ placeholders: 1, imgs: 1, toggle: '全部展开' });
  assert.ok(collapsed.text.includes('login-shot.png'), `占位缺文件名: ${collapsed.text}`);
  assert.ok(collapsed.text.includes('1280 × 720'), `占位缺尺寸: ${collapsed.text}`);
  assert.ok(/\d+(?:\.\d+)?\s?(?:KB|MB|B)/.test(collapsed.text), `占位缺大小: ${collapsed.text}`);
  assert.ok(
    collapsed.titles.some((title) => title.includes('/tmp/login-shot.png')),
    `占位缺路径 title: ${collapsed.titles.join(',')}`
  );
  await sleep(150);
  const png = await shoot(cdp, SHOTS[shotName], DESKTOP);
  log(`${SHOTS[shotName]} ${png.width}x${png.height}`);

  assert.equal(await click('[data-enso="image-view-placeholder"]'), true);
  await settled({ placeholders: 0, imgs: 2, toggle: '全部收起' });
  assert.equal(await click('[data-enso="image-view-toggle-all"]'), true);
  await settled({ placeholders: 1, imgs: 1, toggle: '全部展开' });
  assert.equal(await click('[data-enso="image-view-toggle-all"]'), true);
  await settled({ placeholders: 0, imgs: 2, toggle: '全部收起' });
  await cdp.eval('window.__stores.settings.getState().setAutoExpandImageViews(true)');
  await waitFor(
    async () => {
      const current = await state();
      return current.placeholders === 0 && current.imgs === 2;
    },
    { timeout: 5_000, label: `${shotName} 恢复自动展开` }
  );
}

/** 手机端：没有浮动按钮，长按菜单展开/收起全部；轻点、滚动、点图放大互不干扰 */
async function verifyPhoneMenu(cdp, scope) {
  const secretary = scope === 'tool-card';
  const HEADER = `[data-enso="${scope}"] button`;
  const PLACEHOLDER = '[data-enso="image-view-placeholder"]';
  const state = () =>
    cdp.eval(`(() => ({
      toggle: Boolean(document.querySelector('[data-enso="image-view-toggle-all"]')),
      placeholders: document.querySelectorAll('${PLACEHOLDER}').length,
      imgs: document.querySelectorAll('[data-enso="timeline"] img[src^="data:image/png"]').length,
      menu: [...document.querySelectorAll('[data-slot="context-menu-item"]')].map((n) => n.textContent),
      lightbox: Boolean(document.querySelector('[data-enso="image-lightbox"]')),
    }))()`);
  const expectState = (want, label) =>
    waitFor(
      async () => {
        const now = await state();
        const same = Object.entries(want).every(
          ([key, value]) => JSON.stringify(now[key]) === JSON.stringify(value)
        );
        if (same) return now;
        throw new Error(JSON.stringify(now));
      },
      { timeout: 5_000, label: `${scope} ${label}` }
    ).then(() => log(`  ok ${scope} ${label}`));
  /** 元素中心；被顶栏或输入框挡住时先滚进视口（wheel 表明是用户滚动，不会被拉回底部） */
  const center = (selector, index = 0, text = '') =>
    cdp.eval(`(async () => {
      const node = [...document.querySelectorAll(${JSON.stringify(selector)})].filter(
        (n) => n.textContent.includes(${JSON.stringify(text)}) && n.getBoundingClientRect().width > 0
      )[${index}];
      if (!node) throw new Error('找不到 ' + ${JSON.stringify(selector)});
      const middle = () => {
        const box = node.getBoundingClientRect();
        return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
      };
      const { y } = middle();
      if (!node.closest('[data-slot="context-menu-popup"]') && (y < 90 || y > 700)) {
        node.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: -1 }));
        node.scrollIntoView({ block: 'center' });
        await new Promise((resolve) => setTimeout(resolve, 600));
      }
      return middle();
    })()`);
  const touch = (type, point) =>
    cdp.send('Input.dispatchTouchEvent', { type, touchPoints: point ? [point] : [] });
  const tap = async (point) => {
    await touch('touchStart', point);
    await sleep(60);
    await touch('touchEnd');
    await sleep(350);
  };
  const longPress = async (point) => {
    await touch('touchStart', point);
    await sleep(800);
    await touch('touchEnd');
    await sleep(500);
  };
  const choose = async (label) => tap(await center('[data-slot="context-menu-item"]', 0, label));

  const closed = { placeholders: secretary ? 0 : 2, imgs: 0 };
  await expectState({ toggle: false, ...closed, menu: [] }, '全收起且没有浮动按钮');
  await sleep(200);
  if (!secretary) {
    await center(PLACEHOLDER);
    await sleep(300);
    await shoot(cdp, SHOTS['menu-collapsed'], PHONE);

    await tap(await center(PLACEHOLDER));
    await expectState({ placeholders: 1, imgs: 1, menu: [] }, '轻点只展开一张');
    await longPress(await center(PLACEHOLDER));
    await expectState({ menu: ['展开全部图片', '收起全部图片'] }, '混合状态两项都给');
    await choose('收起全部图片');
    await expectState({ ...closed, menu: [] }, '混合状态收起全部');

    const from = await center(PLACEHOLDER);
    const scrollTop = `(() => {
      const node = document.querySelector('${PLACEHOLDER}');
      return node.getBoundingClientRect().y;
    })()`;
    const before = await cdp.eval(scrollTop);
    await touch('touchStart', from);
    for (let i = 1; i <= 10; i += 1) {
      await touch('touchMove', { x: from.x, y: from.y + i * 8 });
      await sleep(16);
    }
    await sleep(700);
    const moved = await cdp.eval(scrollTop);
    await expectState({ ...closed, menu: [] }, `手指滚动 ${Math.round(moved - before)}px 不弹菜单`);
    await touch('touchEnd');
    assert.ok(Math.abs(moved - before) > 20, '手指拖动没有滚动时间线');
    await sleep(400);
    await expectState({ ...closed, menu: [] }, '滚动松手后不展开');
  }

  await longPress(await center(secretary ? HEADER : PLACEHOLDER));
  await expectState({ ...closed, menu: ['展开全部图片'] }, '长按松手后菜单还在且没有误展开');
  if (!secretary) await shoot(cdp, SHOTS['menu-open'], PHONE);
  await choose('展开全部图片');
  await expectState({ placeholders: 0, imgs: 2, menu: [] }, '展开全部');

  await tap(await center('[data-enso="timeline"] img[src^="data:image/png"]'));
  await expectState({ lightbox: true, menu: [] }, '点图仍放大');
  await tap({ x: 20, y: 60 });
  await expectState({ lightbox: false, imgs: 2 }, '关闭放大');

  await longPress(await center(HEADER, secretary ? 1 : 0));
  await expectState({ imgs: 2, menu: ['收起全部图片'] }, '展开后标题行菜单');
  if (!secretary) await shoot(cdp, SHOTS['menu-expanded'], PHONE);
  await choose('收起全部图片');
  await expectState({ ...closed, menu: [] }, '收起全部');
}

async function main() {
  if (!existsSync(path.join(ROOT, 'package.json'))) throw new Error(`找不到仓库 ${ROOT}`);
  if (!existsSync(path.join(ROOT, 'node_modules/.bin/electron-vite'))) {
    throw new Error(`缺少 ${path.join(ROOT, 'node_modules/.bin/electron-vite')}`);
  }
  artDir = mkdtempSync('/tmp/enso-image-view-');
  const userData = path.join(artDir, 'user-data');
  const projectPath = path.join(artDir, 'project');
  mkdirSync(projectPath, { recursive: true });
  writeFileSync(path.join(projectPath, 'README.md'), 'image_view verify\n');
  writeFakeSettings(userData);

  const cdpPort = await reserveCdpPort();
  log(`root ${ROOT}`);
  log(`userData ${userData}`);
  log(`cdp ${cdpPort}`);
  startDev(userData, cdpPort);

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
    { timeout: 90_000, interval: 500, label: '隔离 CDP 页面' }
  );

  const cdp = await waitForStablePage(cdpPort);
  try {
    await freezeMotion(cdp);
    const data = await drawShot(cdp);
    const ids = await injectScenes(
      cdp,
      projectPath,
      PHONE_MENU ? phoneMenuHistory(data) : history(data)
    );
    log(`会话 ${JSON.stringify(ids)}，图 ${data.length} 个 base64 字符`);
    if (PHONE_MENU) {
      await applyViewport(cdp, PHONE);
      await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
      await cdp.send('Emulation.setEmulatedMedia', {
        features: [
          { name: 'hover', value: 'none' },
          { name: 'pointer', value: 'coarse' },
        ],
      });
      await cdp.eval('window.__stores.settings.getState().setAutoExpandImageViews(false)');
      await activate(cdp, ids.plain);
      await verifyPhoneMenu(cdp, 'tool-row');
      await activate(cdp, ids.secretary);
      await verifyPhoneMenu(cdp, 'tool-card');
      log('PASS');
      return;
    }
    const rows = [];
    await activate(cdp, ids.plain);
    rows.push(await capture(cdp, 'desktop', DESKTOP, 'tool-row'));
    await collapseAndRestore(cdp);
    rows.push(await capture(cdp, 'phone', PHONE, 'tool-row'));
    await applyViewport(cdp, DESKTOP);
    log('普通会话：关闭自动展开 → 占位 / 单张展开 / 全部收起 / 全部展开');
    await verifySettingCollapse(cdp, 'tool-row', 'setting-collapsed');
    log(`秘书会话项目 kind=${await activate(cdp, ids.secretary)}`);
    rows.push(await capture(cdp, 'secretary-desktop', DESKTOP, 'tool-card'));
    rows.push(await capture(cdp, 'secretary-phone', PHONE, 'tool-card'));
    await applyViewport(cdp, DESKTOP);
    log('秘书会话：关闭自动展开 → 占位 / 单张展开 / 全部收起 / 全部展开');
    await verifySettingCollapse(cdp, 'tool-card', 'secretary-setting-collapsed');
    console.table(
      rows.map((row) => ({
        scene: row.name,
        ...row.metrics.img,
        dataImgs: row.metrics.dataImgs,
        scopedImgs: row.metrics.scopedImgs,
        denied: row.metrics.deniedRows,
        deniedOpen: row.metrics.deniedOpen.join(','),
      }))
    );
    assert.deepEqual(
      rows.flatMap((row) => row.errors),
      []
    );
    log('PASS');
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
process.on('SIGALRM', () => void finish(124));
process.on('uncaughtException', (error) => {
  console.error(error);
  if (devLogTail) console.error(devLogTail);
  void finish(1);
});

const internalDeadline = setTimeout(() => {
  console.error('内部超时 170s');
  if (devLogTail) console.error(devLogTail);
  void finish(124);
}, 170_000);
internalDeadline.unref?.();

main()
  .then(() => finish(0))
  .catch((error) => {
    console.error(error);
    if (devLogTail) console.error(devLogTail);
    return finish(1);
  });
