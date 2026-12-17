// 真机验收：History 行尾「看这个提交改了什么」入口与 Changes commit 模式。
// 隔离 dev 实例（Xvfb + 临时 userData + 临时 git 仓库 + 独立 CDP 端口）。
// 覆盖：点击入口看 diff（内容对比 git show）、选中态双向一致、工作区模式往返、
// 虚拟滚动裁掉后回 History 定位、键盘 Enter/Space、42.75px 收起行高与 12px 泳道列、深色主题。
//
//   node scripts/verify-git-history-diff-jump.mjs [--root <repo>] [--keep]
//
// 截图：
//   /tmp/git-history-diff-jump-a-graph-light.png
//   /tmp/git-history-diff-jump-b-commit-light.png
//   /tmp/git-history-diff-jump-c-working-tree-back.png
//   /tmp/git-history-diff-jump-d-history-restored.png
//   /tmp/git-history-diff-jump-e-graph-dark.png
//   /tmp/git-history-diff-jump-f-commit-dark.png
// 硬超时 4 分钟。断言失败非零退出。--keep 保留临时目录。

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import path from 'node:path';
import { uiElementElectron } from './verify-electron.mjs';
import { mergeOwnedPids, ownedProcessGroups } from './verify-secretary-isolation.mjs';

const argv = process.argv.slice(2);
const KEEP = argv.includes('--keep');
const ROOT = path.resolve(flag('--root') ?? path.resolve(import.meta.dirname, '..'));
const VIEWPORT = { width: 1440, height: 900 };
const HARD_MS = 240_000;
const ROW_HEIGHT = 42.75;
const SHOTS = {
  graphLight: '/tmp/git-history-diff-jump-a-graph-light.png',
  commitLight: '/tmp/git-history-diff-jump-b-commit-light.png',
  workingTreeBack: '/tmp/git-history-diff-jump-c-working-tree-back.png',
  restored: '/tmp/git-history-diff-jump-d-history-restored.png',
  graphDark: '/tmp/git-history-diff-jump-e-graph-dark.png',
  commitDark: '/tmp/git-history-diff-jump-f-commit-dark.png',
};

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

async function waitFor(fn, { timeout = 30_000, interval = 250, label = 'condition' } = {}) {
  const deadline = Date.now() + timeout;
  let last;
  const cap = Math.ceil(timeout / interval) + 2;
  let spins = 0;
  while (Date.now() < deadline && spins < cap) {
    spins += 1;
    try {
      last = await fn();
      if (last) return last;
    } catch (error) {
      if (isFatalIsolation(error)) throw error;
      last = error;
    }
    if (devLogTail.includes('Unable to find helper app')) {
      throw new Error('Unable to find helper app');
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
    theme: 'light',
    language: 'en',
    titleSummaryEnabled: false,
    secretaryEnabled: false,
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
  if (port === 9222) throw new Error('拒绝连接 9222');
  const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  return (
    list.find((entry) => entry.type === 'page' && String(entry.url).includes('index.html')) ?? null
  );
}

async function connectPage(port) {
  const target = await pageTarget(port);
  if (!target?.webSocketDebuggerUrl) throw new Error('没有 index.html 页面目标');
  const cdp = await Cdp.open(target.webSocketDebuggerUrl);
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

async function shoot(cdp, file) {
  const { data } = await cdp.send('Page.captureScreenshot', {
    format: 'png',
    captureBeyondViewport: false,
    clip: { x: 0, y: 0, width: VIEWPORT.width, height: VIEWPORT.height, scale: 1 },
  });
  writeFileSync(file, Buffer.from(data, 'base64'));
  return pngSize(file);
}

async function startXvfb() {
  for (let attempt = 0; attempt < 12; attempt += 1) {
    const display = 120 + Math.floor(Math.random() * 600);
    if (existsSync(`/tmp/.X${display}-lock`) || existsSync(`/tmp/.X11-unix/X${display}`)) continue;
    const child = spawn(
      '/usr/bin/Xvfb',
      [
        `:${display}`,
        '-screen',
        '0',
        `${VIEWPORT.width}x${VIEWPORT.height}x24`,
        '-nolisten',
        'tcp',
      ],
      { stdio: 'ignore', detached: true }
    );
    children.push(child);
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) break;
      if (existsSync(`/tmp/.X11-unix/X${display}`)) return display;
      await sleep(80);
    }
  }
  throw new Error('Xvfb 起不来（12 个 display 都失败）');
}

function startDev(userData, cdpPort, rendererPort, display) {
  const electron = uiElementElectron(createRequire(path.join(ROOT, 'package.json'))('electron'));
  const clean = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^(ENSO_|ELECTRON_)/.test(key))
  );
  // 本机没有独立 pnpm（只有 corepack pnpm）；脚本里的 predev 还会再调 pnpm，
  // 所以放一个 shim 进 PATH，内外层都能用
  const shimDir = path.join(artDir, 'bin');
  mkdirSync(shimDir, { recursive: true });
  const pnpmShim = path.join(shimDir, 'pnpm');
  writeFileSync(pnpmShim, '#!/bin/sh\nexec corepack pnpm "$@"\n');
  chmodSync(pnpmShim, 0o755);
  const child = spawn(pnpmShim, ['dev'], {
    cwd: ROOT,
    detached: true,
    env: {
      ...clean,
      PATH: `${shimDir}:${clean.PATH ?? ''}`,
      DISPLAY: `:${display}`,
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
    if (chunks.length > 400) chunks.shift();
    devLogTail = Buffer.concat(chunks).toString('utf8').slice(-4000);
  };
  child.stdout.on('data', collect);
  child.stderr.on('data', collect);
  child.on('error', (error) => {
    devLogTail = `${devLogTail}\nspawn 失败: ${error.message}`.slice(-4000);
  });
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

function makeRepo(dir) {
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Verifier',
    GIT_AUTHOR_EMAIL: 'verify@example.com',
    GIT_COMMITTER_NAME: 'Verifier',
    GIT_COMMITTER_EMAIL: 'verify@example.com',
    GIT_CONFIG_NOSYSTEM: '1',
  };
  const run = (args) => {
    const result = spawnSync('git', args, { cwd: dir, env, encoding: 'utf8' });
    if (result.status !== 0) {
      throw new Error(`git ${args.join(' ')} 失败: ${result.stderr}`);
    }
    return result.stdout.trim();
  };
  mkdirSync(path.join(dir, 'src'), { recursive: true });
  run(['init', '-b', 'main']);
  run(['config', 'user.name', 'Verifier']);
  run(['config', 'user.email', 'verify@example.com']);
  run(['config', 'commit.gpgsign', 'false']);
  const hashes = [];
  const commit = (message) => {
    run(['add', '-A']);
    run(['commit', '-m', message]);
    const hash = run(['rev-parse', 'HEAD']);
    hashes.push(hash);
    return hash;
  };
  writeFileSync(
    path.join(dir, 'src/alpha.ts'),
    "export const alpha = 'old alpha';\nexport const keep = 'unchanged';\n"
  );
  writeFileSync(path.join(dir, 'src/log.ts'), 'export const log = [];\n');
  commit('chore: seed alpha');
  for (let i = 2; i <= 37; i += 1) {
    appendFileSync(path.join(dir, 'src/log.ts'), `export const log${i} = ${i};\n`);
    commit(`chore: log ${i}`);
  }
  writeFileSync(
    path.join(dir, 'src/alpha.ts'),
    "export const alpha = 'new alpha';\nexport const keep = 'unchanged';\nexport const beta = 'added beta';\n"
  );
  const feature = commit('feat: change alpha');
  run(['tag', 'v1.0.0', feature]);
  run(['branch', 'feature/demo', feature]);
  run(['update-ref', 'refs/remotes/origin/main', feature]);
  for (const i of [39, 40]) {
    appendFileSync(path.join(dir, 'src/log.ts'), `export const log${i} = ${i};\n`);
    commit(`chore: log ${i}`);
  }
  const oldestPage2 = hashes[5];
  const spaceTarget = hashes[38];
  // 留一处未提交改动，验证工作区模式跳转与返回
  writeFileSync(
    path.join(dir, 'src/alpha.ts'),
    "export const alpha = 'new alpha';\nexport const keep = 'dirty working tree';\nexport const beta = 'added beta';\n"
  );
  return {
    feature,
    head: hashes.at(-1),
    oldestPage2,
    spaceTarget,
    show: run(['show', '--format=', '--no-color', '--unified=3', feature]),
  };
}

function normalizeText(text) {
  return String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim();
}

function expectedDiffLines(show) {
  return show
    .split('\n')
    .filter(
      (line) =>
        (line.startsWith('+') && !line.startsWith('+++')) ||
        (line.startsWith('-') && !line.startsWith('---'))
    )
    .map((line) => normalizeText(line.slice(1)))
    .filter((line) => line.length >= 8);
}

function panelTextExpr() {
  return `(() => {
    const side = document.querySelector('[data-enso="side-panel"]');
    const root = side || document.body;
    const bits = [];
    const walk = (node) => {
      if (!node) return;
      if (typeof node.textContent === 'string' && node.textContent) bits.push(node.textContent);
      const list = node.querySelectorAll ? node.querySelectorAll('*') : [];
      for (const el of list) if (el.shadowRoot) walk(el.shadowRoot);
    };
    walk(root);
    return bits.join('\\n');
  })()`;
}

async function panelText(cdp) {
  const raw = await cdp.eval(panelTextExpr());
  return normalizeText(raw);
}

async function evalJson(cdp, expression) {
  const raw = await cdp.eval(expression);
  return JSON.parse(raw);
}

async function bootSession(cdp, projectPath) {
  const parsed = await evalJson(
    cdp,
    `(async () => {
      const settings = window.__stores.settings;
      const sessions = window.__stores.sessions;
      const side = window.__stores.sidePanel;
      settings.setState({
        onboarded: true,
        language: 'en',
        titleSummaryEnabled: false,
        secretaryEnabled: false,
      });
      const project = await settings.getState().addProject(${JSON.stringify(projectPath)});
      const id = await sessions.getState().newConversation(project.id);
      if (!id) return JSON.stringify({ ok: false, error: 'newConversation 返回空' });
      sessions.getState().selectConversation(id);
      side.getState().ensureOpen(id);
      side.getState().setChangesMode(id, 'git');
      side.setState((state) => ({
        fullscreen: false,
        lastWidth: 920,
        uiByConversation: {
          ...state.uiByConversation,
          [id]: { ...(state.uiByConversation[id] ?? {}), open: true, width: 920 },
        },
        fullscreenByConversation: { ...state.fullscreenByConversation, [id]: false },
      }));
      return JSON.stringify({ ok: true, id, projectId: project.id, cwd: project.path });
    })()`
  );
  if (!parsed.ok) throw new Error(parsed.error || '建会话失败');
  return parsed;
}

async function openChangesPanel(cdp, id, projectId) {
  await waitFor(
    async () => {
      const parsed = await evalJson(
        cdp,
        `(() => {
          const api = window.__dockviewApi;
          if (!api?.addPanel) return JSON.stringify({ ok: false, error: 'dock 还没挂上' });
          const existing = api.getPanel?.('changes');
          if (existing?.api?.setActive) existing.api.setActive();
          else if (existing?.focus) existing.focus();
          else api.addPanel({
            id: 'changes',
            component: 'changes',
            title: 'Changes',
            params: { conversationId: ${JSON.stringify(id)}, projectId: ${JSON.stringify(projectId)} },
          });
          return JSON.stringify({ ok: true });
        })()`
      );
      if (!parsed.ok) return null;
      const ready = await cdp.eval(
        `(() => Boolean(document.querySelector('[role="tab"]') && document.querySelector('[data-git-group="unstaged"], [data-git-commit-diff]')))()`
      );
      return ready ? true : null;
    },
    { timeout: 30_000, interval: 300, label: '打开改动面板' }
  );
}

async function clickAt(cdp, point) {
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mouseMoved',
    x: point.x,
    y: point.y,
  });
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mousePressed',
    x: point.x,
    y: point.y,
    button: 'left',
    buttons: 1,
    clickCount: 1,
  });
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mouseReleased',
    x: point.x,
    y: point.y,
    button: 'left',
    buttons: 0,
    clickCount: 1,
  });
}

function elementPointExpr(elementExpr) {
  return `(() => {
    const el = ${elementExpr};
    if (!el) return null;
    const rect = el.getBoundingClientRect();
    if (rect.width < 2 || rect.height < 2) return null;
    const x = rect.x + rect.width / 2;
    const y = rect.y + rect.height / 2;
    if (x < 0 || y < 0 || x > window.innerWidth || y > window.innerHeight) return null;
    const hit = document.elementFromPoint(x, y);
    if (hit && hit !== el && !el.contains(hit) && !hit.contains(el)) {
      return { blocked: true, x, y, hit: hit.tagName, label: hit.getAttribute?.('aria-label') ?? '' };
    }
    return { x, y, w: rect.width, h: rect.height };
  })()`;
}

async function clickElement(cdp, elementExpr, label) {
  const point = await cdp.eval(elementPointExpr(elementExpr));
  if (!point) throw new Error(`找不到可点击的${label}`);
  if (point.blocked) throw new Error(`${label}被遮挡 ${JSON.stringify(point)}`);
  await clickAt(cdp, point);
  return point;
}

async function waitClickable(cdp, elementExpr, label, timeout = 10_000) {
  const point = await waitFor(
    async () => {
      const value = await cdp.eval(elementPointExpr(elementExpr));
      return value && !value.blocked ? value : null;
    },
    { timeout, interval: 150, label: `可点击的${label}` }
  );
  await clickAt(cdp, point);
  return point;
}

async function scrollHistoryToBottom(cdp) {
  const parsed = await evalJson(
    cdp,
    `(() => {
      const row = document.querySelector('[data-commit-hash]');
      let node = row?.parentElement ?? null;
      while (node && !(node.scrollHeight > node.clientHeight + 4 && /auto|scroll/.test(getComputedStyle(node).overflowY))) {
        node = node.parentElement;
      }
      if (!node) return JSON.stringify({ ok: false });
      node.scrollTop = node.scrollHeight;
      node.dispatchEvent(new Event('scroll', { bubbles: true }));
      return JSON.stringify({ ok: true, scrollHeight: node.scrollHeight, clientHeight: node.clientHeight });
    })()`
  );
  if (!parsed.ok) throw new Error('找不到历史滚动容器');
  return parsed;
}

async function scrollHistoryToTop(cdp) {
  const parsed = await evalJson(
    cdp,
    `(() => {
      const row = document.querySelector('[data-commit-hash]');
      let node = row?.parentElement ?? null;
      while (node && !(node.scrollHeight > node.clientHeight + 4 && /auto|scroll/.test(getComputedStyle(node).overflowY))) {
        node = node.parentElement;
      }
      if (!node) return JSON.stringify({ ok: false });
      node.scrollTop = 0;
      node.dispatchEvent(new Event('scroll', { bubbles: true }));
      return JSON.stringify({ ok: true });
    })()`
  );
  if (!parsed.ok) throw new Error('找不到历史滚动容器');
  return parsed;
}

function tabExpr(text) {
  // 侧栏 dock 的面板标签（.dv-tab）也是 role=tab，标题同样是 Changes；只找面板内部的视图标签
  return `([...document.querySelectorAll('[role="tab"]')].find((el) => !el.closest('.dv-tab') && (el.textContent || '').trim() === ${JSON.stringify(text)}))`;
}

async function clickTab(cdp, text) {
  await clickElement(cdp, tabExpr(text), `标签「${text}」`);
}

async function tabSelected(cdp, text) {
  return cdp.eval(
    `(() => { const el = ${tabExpr(text)}; return el?.getAttribute('aria-selected') === 'true'; })()`
  );
}

async function waitRow(cdp, hash) {
  await waitFor(
    async () =>
      (await cdp.eval(`(() => Boolean(document.querySelector('[data-commit-hash="${hash}"]')))()`))
        ? true
        : null,
    { timeout: 15_000, interval: 200, label: `提交行 ${hash.slice(0, 7)}` }
  );
}

async function waitCommitDiff(cdp, hash) {
  await waitFor(
    async () =>
      (await cdp.eval(
        `(() => Boolean(document.querySelector('[data-git-commit-diff="${hash}"]')))()`
      ))
        ? true
        : null,
    { timeout: 15_000, interval: 200, label: `commit 模式 ${hash.slice(0, 7)}` }
  );
}

async function pressKey(cdp, key) {
  const spec =
    key === 'Enter'
      ? {
          key: 'Enter',
          code: 'Enter',
          windowsVirtualKeyCode: 13,
          nativeVirtualKeyCode: 13,
          text: '\r',
        }
      : { key: ' ', code: 'Space', windowsVirtualKeyCode: 32, nativeVirtualKeyCode: 32, text: ' ' };
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', ...spec });
  await cdp.send('Input.dispatchKeyEvent', {
    type: 'keyUp',
    key: spec.key,
    code: spec.code,
    windowsVirtualKeyCode: spec.windowsVirtualKeyCode,
    nativeVirtualKeyCode: spec.nativeVirtualKeyCode,
  });
}

async function main() {
  if (!existsSync(path.join(ROOT, 'package.json'))) throw new Error(`找不到仓库 ${ROOT}`);
  artDir = mkdtempSync('/tmp/enso-git-history-diff-');
  const userData = path.join(artDir, 'user-data');
  const projectPath = path.join(artDir, 'project');
  mkdirSync(projectPath, { recursive: true });
  const repo = makeRepo(projectPath);
  const diffLines = expectedDiffLines(repo.show);
  assert.ok(diffLines.length >= 2, `git show 没解析出改动行: ${repo.show}`);
  writeSettings(userData);
  const display = await startXvfb();
  const cdpPort = await reservePort(9222);
  const rendererPort = await reservePort(9222);
  log(`root ${ROOT}`);
  log(`userData ${userData}`);
  log(`xvfb :${display} cdp ${cdpPort} renderer ${rendererPort}`);
  log(`repo feature ${repo.feature.slice(0, 7)} head ${repo.head.slice(0, 7)}`);
  startDev(userData, cdpPort, rendererPort, display);

  await waitFor(
    async () => {
      rememberOwned();
      try {
        const target = await pageTarget(cdpPort);
        if (!target) return null;
        assertIsolatedListener(cdpPort, userData);
        return target;
      } catch (error) {
        if (isFatalIsolation(error)) throw error;
        return null;
      }
    },
    { timeout: 120_000, interval: 500, label: '隔离 CDP 页面' }
  );

  const cdp = await waitForStablePage(cdpPort);
  try {
    const size = await applyViewport(cdp);
    if (size.v !== 'visible') throw new Error(`visibility=${size.v}，焦点模拟没生效`);
    const session = await bootSession(cdp, projectPath);
    log(`会话 ${session.id}`);
    await openChangesPanel(cdp, session.id, session.projectId);

    // 1) 工作区模式：选一个未提交改动文件
    await waitFor(
      async () =>
        (await cdp.eval(
          `(() => Boolean(document.querySelector('button[title="src/alpha.ts"]')))()`
        ))
          ? true
          : null,
      { timeout: 15_000, interval: 200, label: '工作区文件列表' }
    );
    await clickElement(cdp, `document.querySelector('button[title="src/alpha.ts"]')`, '工作区文件');
    await waitFor(
      async () => {
        const text = await panelText(cdp);
        return text.includes('dirty working tree') && text.includes('unchanged') ? true : null;
      },
      { timeout: 15_000, interval: 250, label: '工作区 diff' }
    );
    const pressed = await cdp.eval(
      `(() => document.querySelector('button[title="src/alpha.ts"]')?.getAttribute('aria-pressed'))()`
    );
    assert.equal(pressed, 'true', '工作区选中的文件应为 aria-pressed=true');
    log('✓ 工作区模式加载 diff');

    // 2) History 图表：徽标 + 行尾入口 + 42.75px 行高 + 12px 泳道列
    await clickTab(cdp, 'History');
    await waitRow(cdp, repo.feature);
    await clickTab(cdp, 'History graph');
    await waitFor(
      async () =>
        (await cdp.eval(
          `(() => Boolean(document.querySelector('[data-commit-hash="${repo.feature}"] svg')))()`
        ))
          ? true
          : null,
      { timeout: 10_000, interval: 200, label: '图表行' }
    );
    const geometry = await evalJson(
      cdp,
      `(() => {
        const row = document.querySelector('[data-commit-hash="${repo.feature}"]');
        if (!row) return JSON.stringify({ ok: false });
        const rect = row.getBoundingClientRect();
        const entry = row.querySelector('[data-git-open-diff]');
        const entryRect = entry?.getBoundingClientRect() ?? null;
        const strip = row.querySelector('svg:not(.lucide)')?.parentElement ?? null;
        const stripRect = strip?.getBoundingClientRect() ?? null;
        const main = row.querySelector('button[aria-expanded]');
        const mainRect = main?.getBoundingClientRect() ?? null;
        const badges = [...row.querySelectorAll('[data-git-ref]')].map((el) => el.textContent);
        const refs = row.querySelector('[data-git-refs]');
        const more = row.querySelector('[data-git-refs-more]');
        return JSON.stringify({
          ok: true,
          rowHeight: rect.height,
          rowTop: rect.top,
          entry: entry ? {
            tag: entry.tagName,
            ariaLabel: entry.getAttribute('aria-label'),
            type: entry.getAttribute('type'),
            top: entryRect.top,
            bottom: entryRect.bottom,
            height: entryRect.height,
            width: entryRect.width,
          } : null,
          stripWidth: stripRect?.width ?? null,
          mainLeft: mainRect?.left ?? null,
          stripRight: stripRect?.right ?? null,
          badges,
          refsLabel: refs?.getAttribute('aria-label') ?? '',
          refsInsideMain: Boolean(main?.contains(refs)),
          moreText: more?.textContent ?? '',
        });
      })()`
    );
    assert.ok(geometry.ok, '图表里找不到 feature 提交行');
    assert.ok(
      Math.abs(geometry.rowHeight - ROW_HEIGHT) < 0.02,
      `收起行高应为 ${ROW_HEIGHT}px，实测 ${geometry.rowHeight}px`
    );
    assert.equal(geometry.entry?.tag, 'BUTTON');
    assert.equal(geometry.entry?.type, 'button');
    assert.equal(geometry.entry?.ariaLabel, 'View diff in Changes');
    assert.ok(geometry.entry.height <= geometry.rowHeight, '入口不应高于提交行');
    assert.ok(geometry.entry.top >= geometry.rowTop, '入口应在行内');
    assert.equal(geometry.stripWidth, 12, `泳道列宽应为 12，实测 ${geometry.stripWidth}`);
    assert.ok(
      Math.abs(geometry.mainLeft - geometry.stripRight) < 1,
      `主按钮左边缘应紧接泳道列：mainLeft=${geometry.mainLeft} stripRight=${geometry.stripRight}`
    );
    // 宽布局左列固定 280px，行宽走 #980 的窄列表规则：只留一个徽标，其余收进 +N；
    // 完整名单在 aria-label / title 里，入口不改变这个布局
    assert.ok(geometry.refsInsideMain, '徽标应仍在主按钮内');
    for (const name of ['feature/demo', 'v1.0.0', 'origin/main']) {
      assert.ok(
        geometry.refsLabel.includes(name),
        `徽标 refs 标签缺少 ${name}: ${geometry.refsLabel}`
      );
    }
    const hiddenCount = Number.parseInt(geometry.moreText.replace('+', ''), 10) || 0;
    assert.equal(
      geometry.badges.length + hiddenCount,
      3,
      `可见徽标 ${geometry.badges.length} + 折叠 ${geometry.moreText} 应等于 3 个 ref`
    );
    log(
      `✓ 徽标可见 ${geometry.badges.join(',')} ${geometry.moreText}（refs=${geometry.refsLabel}）/ 行高 ${geometry.rowHeight}px / 泳道列 ${geometry.stripWidth}px / 入口 aria-label=${geometry.entry.ariaLabel}`
    );
    const graphLight = await shoot(cdp, SHOTS.graphLight);
    log(`${SHOTS.graphLight} ${graphLight.width}x${graphLight.height}`);

    // 3) 点入口 → Changes 显示该提交 diff，内容与 git show 一致
    await clickElement(
      cdp,
      `document.querySelector('[data-git-open-diff="${repo.feature}"]')`,
      '看 diff 入口'
    );
    await waitFor(async () => ((await tabSelected(cdp, 'Changes')) ? true : null), {
      timeout: 8_000,
      interval: 150,
      label: '切到改动标签',
    });
    await waitCommitDiff(cdp, repo.feature);
    const commitText = await waitFor(
      async () => {
        const text = await panelText(cdp);
        if (!text.includes('feat: change alpha')) return null;
        return diffLines.every((line) => text.includes(line)) ? text : null;
      },
      { timeout: 20_000, interval: 300, label: 'commit diff 内容' }
    );
    for (const line of diffLines) {
      assert.ok(commitText.includes(line), `diff 缺少与 git show 对应的行: ${line}`);
    }
    const commitFile = await cdp.eval(
      `(() => {
        const button = document.querySelector('button[title="src/alpha.ts"]');
        return button ? button.getAttribute('aria-pressed') : null;
      })()`
    );
    assert.equal(commitFile, 'true', '进入 commit 模式应自动选中第一个改动文件');
    log(`✓ commit diff 与 git show 一致（${diffLines.length} 行）`);
    const commitLight = await shoot(cdp, SHOTS.commitLight);
    log(`${SHOTS.commitLight} ${commitLight.width}x${commitLight.height}`);

    // 4) 返回 History：该提交仍为选中（展开）态
    await clickTab(cdp, 'History');
    await waitRow(cdp, repo.feature);
    const selected = await cdp.eval(
      `(() => {
        const row = document.querySelector('[data-commit-hash="${repo.feature}"]');
        const button = row?.querySelector('button[aria-expanded]');
        return JSON.stringify({
          expanded: button?.getAttribute('aria-expanded') ?? null,
          highlighted: Boolean(row?.innerHTML.includes('bg-brand')),
        });
      })()`
    );
    const selectedState = JSON.parse(selected);
    assert.equal(selectedState.expanded, 'true', '切回 History 后选中行应保持展开');
    assert.equal(selectedState.highlighted, true, '切回 History 后选中行应保持高亮');
    const historyFileSelected = await cdp.eval(
      `(() => document.querySelector('[data-commit-hash="${repo.feature}"] button[title="src/alpha.ts"]')?.getAttribute('aria-pressed'))()`
    );
    assert.equal(
      historyFileSelected,
      'true',
      'Changes 里自动选中的文件回到 History 也应处于选中态'
    );
    log('✓ 切回 History 选中态保留（含 Changes 选中的文件）');

    // 5) 从 commit 模式回到工作区，原选中文件仍在
    await clickTab(cdp, 'Changes');
    await waitCommitDiff(cdp, repo.feature);
    await clickElement(
      cdp,
      `document.querySelector('[data-git-back-to-working-tree]')`,
      '回到工作区按钮'
    );
    await waitFor(
      async () =>
        (await cdp.eval(
          `(() => Boolean(document.querySelector('[data-git-group="unstaged"]') && !document.querySelector('[data-git-commit-diff]')))()`
        ))
          ? true
          : null,
      { timeout: 10_000, interval: 200, label: '回到工作区' }
    );
    await waitFor(
      async () => {
        const text = await panelText(cdp);
        return text.includes('dirty working tree') && text.includes('unchanged') ? true : null;
      },
      { timeout: 15_000, interval: 250, label: '工作区 diff 恢复' }
    );
    const restoredPressed = await cdp.eval(
      `(() => document.querySelector('button[title="src/alpha.ts"]')?.getAttribute('aria-pressed'))()`
    );
    assert.equal(restoredPressed, 'true', '回到工作区后原选中文件应仍选中');
    log('✓ 回到工作区并恢复原选中文件');
    const workingShot = await shoot(cdp, SHOTS.workingTreeBack);
    log(`${SHOTS.workingTreeBack} ${workingShot.width}x${workingShot.height}`);

    // 6) 键盘 Enter / Space
    await clickTab(cdp, 'History');
    const anyExpanded = await cdp.eval(
      `(() => [...document.querySelectorAll('button[aria-expanded="true"]')].filter((b) => b.closest('[data-commit-hash]')).length)()`
    );
    assert.equal(anyExpanded, 0, '回到工作区清除提交选中后，History 不应还有高亮行');
    await waitRow(cdp, repo.feature);
    await cdp.eval(
      `(() => { const el = document.querySelector('[data-git-open-diff="${repo.feature}"]'); el?.focus(); return Boolean(el); })()`
    );
    await waitFor(
      async () =>
        (await cdp.eval(
          `(() => document.activeElement?.matches?.('[data-git-open-diff="${repo.feature}"]') === true)()`
        ))
          ? true
          : null,
      { timeout: 4_000, interval: 100, label: '入口获得焦点' }
    );
    await pressKey(cdp, 'Enter');
    await waitCommitDiff(cdp, repo.feature);
    await waitFor(async () => ((await tabSelected(cdp, 'Changes')) ? true : null), {
      timeout: 8_000,
      interval: 150,
      label: 'Enter 触发跳转',
    });
    log('✓ 入口 Enter 键触发跳转');

    await clickTab(cdp, 'History');
    await waitRow(cdp, repo.spaceTarget);
    await cdp.eval(
      `(() => { const el = document.querySelector('[data-git-open-diff="${repo.spaceTarget}"]'); el?.focus(); return Boolean(el); })()`
    );
    await waitFor(
      async () =>
        (await cdp.eval(
          `(() => document.activeElement?.matches?.('[data-git-open-diff="${repo.spaceTarget}"]') === true)()`
        ))
          ? true
          : null,
      { timeout: 4_000, interval: 100, label: 'Space 目标获得焦点' }
    );
    await pressKey(cdp, 'Space');
    await waitCommitDiff(cdp, repo.spaceTarget);
    log('✓ 入口 Space 键触发跳转');

    // 7) 虚拟滚动裁掉的选中行：加载第二页、滚到底部选中，再回 History 自动定位
    await clickTab(cdp, 'History');
    await waitRow(cdp, repo.feature);
    await waitFor(
      async () =>
        (await cdp.eval(
          `(() => Boolean([...document.querySelectorAll('button')].find((b) => (b.textContent || '').includes('Load more commits'))))()`
        ))
          ? true
          : null,
      { timeout: 10_000, interval: 200, label: '加载更多按钮' }
    );
    await scrollHistoryToBottom(cdp);
    await waitClickable(
      cdp,
      `([...document.querySelectorAll('button')].find((b) => (b.textContent || '').includes('Load more commits')))`,
      '加载更多提交'
    );
    await waitFor(
      async () =>
        (await cdp.eval(
          `(() => ![...document.querySelectorAll('button')].some((b) => (b.textContent || '').includes('Load more commits')))()`
        ))
          ? true
          : null,
      { timeout: 10_000, interval: 200, label: '第二页提交加载' }
    );
    await scrollHistoryToBottom(cdp);
    await waitFor(
      async () =>
        (await cdp.eval(
          `(() => Boolean(document.querySelector('[data-git-open-diff="${repo.oldestPage2}"]')))()`
        ))
          ? true
          : null,
      { timeout: 10_000, interval: 200, label: '第二页旧提交入口' }
    );
    await waitClickable(
      cdp,
      `document.querySelector('[data-git-open-diff="${repo.oldestPage2}"]')`,
      '旧提交看 diff 入口'
    );
    await waitCommitDiff(cdp, repo.oldestPage2);
    await clickTab(cdp, 'History');
    const restored = await waitFor(
      async () => {
        const result = await cdp.eval(
          `(() => {
            const row = document.querySelector('[data-commit-hash="${repo.oldestPage2}"]');
            if (!row) return null;
            const button = row.querySelector('button[aria-expanded]');
            let scroller = row.parentElement;
            while (scroller && !(scroller.scrollHeight > scroller.clientHeight + 4 && /auto|scroll/.test(getComputedStyle(scroller).overflowY))) {
              scroller = scroller.parentElement;
            }
            if (!scroller) return null;
            const rect = row.getBoundingClientRect();
            const view = scroller.getBoundingClientRect();
            return {
              expanded: button?.getAttribute('aria-expanded') === 'true',
              scrollTop: scroller.scrollTop,
              visible: rect.top >= view.top - 2 && rect.bottom <= view.bottom + 2,
              rowTop: Math.round(rect.top),
              viewTop: Math.round(view.top),
              viewBottom: Math.round(view.bottom),
            };
          })()`
        );
        if (!result) return null;
        return result.expanded && result.visible && result.scrollTop > 0 ? result : null;
      },
      { timeout: 20_000, interval: 300, label: '回 History 定位被裁掉的选中行' }
    );
    log(
      `✓ 虚拟滚动定位：scrollTop=${Math.round(restored.scrollTop)} rowTop=${restored.rowTop} 视口=${restored.viewTop}..${restored.viewBottom}`
    );
    const restoredShot = await shoot(cdp, SHOTS.restored);
    log(`${SHOTS.restored} ${restoredShot.width}x${restoredShot.height}`);

    // 8) 深色主题
    await cdp.eval(
      `(() => { window.__stores.settings.getState().setTheme('dark'); return true; })()`
    );
    await waitFor(
      async () =>
        (await cdp.eval(`(() => document.documentElement.classList.contains('dark'))()`))
          ? true
          : null,
      { timeout: 5_000, interval: 100, label: '深色主题生效' }
    );
    // 清掉上一步留下的旧提交选中，让深色 History 截图右侧不残留别的提交 diff
    await clickTab(cdp, 'Changes');
    await waitCommitDiff(cdp, repo.oldestPage2);
    await clickElement(
      cdp,
      `document.querySelector('[data-git-back-to-working-tree]')`,
      '深色下回到工作区'
    );
    await waitFor(
      async () =>
        (await cdp.eval(
          `(() => Boolean(document.querySelector('[data-git-group="unstaged"]') && !document.querySelector('[data-git-commit-diff]')))()`
        ))
          ? true
          : null,
      { timeout: 10_000, interval: 200, label: '深色下回到工作区' }
    );
    await clickTab(cdp, 'History');
    await waitRow(cdp, repo.feature);
    await scrollHistoryToTop(cdp);
    await clickTab(cdp, 'History graph');
    await waitFor(
      async () =>
        (await cdp.eval(
          `(() => Boolean(document.querySelector('[data-commit-hash="${repo.feature}"] svg')))()`
        ))
          ? true
          : null,
      { timeout: 10_000, interval: 200, label: '深色图表行' }
    );
    const graphDark = await shoot(cdp, SHOTS.graphDark);
    log(`${SHOTS.graphDark} ${graphDark.width}x${graphDark.height}`);
    await clickElement(
      cdp,
      `document.querySelector('[data-git-open-diff="${repo.feature}"]')`,
      '深色下的看 diff 入口'
    );
    await waitCommitDiff(cdp, repo.feature);
    await waitFor(
      async () => {
        const text = await panelText(cdp);
        return diffLines.every((line) => text.includes(line)) ? true : null;
      },
      { timeout: 20_000, interval: 300, label: '深色 commit diff' }
    );
    const commitDark = await shoot(cdp, SHOTS.commitDark);
    log(`${SHOTS.commitDark} ${commitDark.width}x${commitDark.height}`);
    log('✓ 深色主题截图完成');
  } catch (error) {
    try {
      const shot = await shoot(cdp, '/tmp/git-history-diff-jump-failure.png');
      log(`失败截图 /tmp/git-history-diff-jump-failure.png ${shot.width}x${shot.height}`);
      log(`面板文本 ${(await panelText(cdp)).slice(0, 1200)}`);
    } catch (shotError) {
      log(`失败取证失败: ${shotError instanceof Error ? shotError.message : shotError}`);
    }
    throw error;
  } finally {
    cdp.close();
  }
}

const hard = setTimeout(() => {
  console.error('硬超时 4 分钟');
  signalOwned('SIGKILL');
  if (artDir && !KEEP) rmSync(artDir, { recursive: true, force: true });
  process.exit(1);
}, HARD_MS);

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.stack || error.message : error);
  if (devLogTail) console.error(`dev 日志尾部:\n${devLogTail}`);
  process.exitCode = 1;
} finally {
  clearTimeout(hard);
  await cleanup();
}
