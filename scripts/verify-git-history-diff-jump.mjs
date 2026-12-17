// 真机验收：History 行尾「看这个提交改了什么」入口与 Changes commit 模式。
// 隔离 dev 实例（Xvfb + 临时 userData + 临时 git 仓库 + 独立 CDP 端口）。
// 覆盖：点击入口看 diff（内容对比 git show）、选中态双向一致、工作区模式往返、
// 虚拟滚动裁掉后回 History 定位、键盘 Enter/Space、深色主题；
// 图表对齐 EnsoAI：单行 h-7 + pb-0.5 行距（rem 按 html 的 --font-size-base 换算）/
// 11px 泳道列（首列中心 6）/ 2px 圆角连线与换列贝塞尔 / r=4 圆点（HEAD 空心环、选中填 accent）/
// 8 色板；列表仍是 42.75px 两行 + 原生 title。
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
/** 列表收起行两行高（实测） */
const LIST_ROW_HEIGHT = 42.75;
/**
 * 图表行是 h-7（1.75rem）+ 容器 pb-0.5（0.125rem）的 Tailwind 尺寸；
 * EnsoCode 的 html { font-size: var(--font-size-base) } 默认 14px（不是 16px），
 * 真机像素要按页面实测 rem 换算。圆点 size-2.5 = 0.625rem、viewBox 10 里 r=4 → 0.5rem。
 */
const GRAPH_ROW_REM = 1.75;
const GRAPH_ROW_PITCH_REM = 1.875;
const DOT_SIZE_REM = 0.5;
/** 泳道几何是内联 px，不受 rem 影响：列宽 11、首列中心距左边缘 6、最小列宽 22 */
const LANE_WIDTH = 11;
const LANE_OFFSET = 6;
const MIN_STRIP_WIDTH = 22;
/** fixture 里主干 + 支线最多两列泳道 → 全局泳道列宽 = max(22, 6 + 11 + 6) */
const FIXTURE_MAX_COLUMNS = 2;
const EXPECTED_STRIP_WIDTH = Math.max(
  MIN_STRIP_WIDTH,
  LANE_OFFSET + (FIXTURE_MAX_COLUMNS - 1) * LANE_WIDTH + LANE_OFFSET
);
const GRAPH_PALETTE = [
  'var(--color-blue-500)',
  'var(--color-violet-700)',
  '#EA5C00',
  '#FFB000',
  '#DC267F',
  '#994F00',
  '#40B0A6',
  '#B66DFF',
];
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
  // 一条支线汇进主干：真机图表里出现第二列泳道、换列贝塞尔曲线，以及色板第 2 色
  run(['checkout', '-b', 'side/demo', feature]);
  appendFileSync(path.join(dir, 'src/log.ts'), "export const side = 'side branch';\n");
  const side = commit('chore: side branch');
  run(['checkout', 'main']);
  run(['merge', '--no-ff', '-m', 'chore: merge side branch', 'side/demo']);
  const head = run(['rev-parse', 'HEAD']);
  hashes.push(head);
  const oldestPage2 = hashes[5];
  const spaceTarget = hashes[36];
  // 留一处未提交改动，验证工作区模式跳转与返回
  writeFileSync(
    path.join(dir, 'src/alpha.ts'),
    "export const alpha = 'new alpha';\nexport const keep = 'dirty working tree';\nexport const beta = 'added beta';\n"
  );
  return {
    feature,
    head,
    side,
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

async function moveMouse(cdp, point) {
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y });
}

async function hoverElement(cdp, elementExpr, label) {
  const point = await cdp.eval(elementPointExpr(elementExpr));
  if (!point) throw new Error(`找不到可悬停的${label}`);
  if (point.blocked) throw new Error(`${label}被遮挡 ${JSON.stringify(point)}`);
  await moveMouse(cdp, point);
  return point;
}

/** 用隐藏探针元素把 CSS 变量解析成浏览器计算后的颜色，用来对 computed style */
const probeColorsExpr = `(() => {
  const probe = (variable) => {
    const el = document.createElement('div');
    el.style.cssText = 'position:fixed;left:-9999px;top:-9999px;width:1px;height:1px;background-color:var(' + variable + ')';
    document.body.appendChild(el);
    const value = getComputedStyle(el).backgroundColor;
    el.remove();
    return value;
  };
  return {
    blue500: probe('--color-blue-500'),
    violet700: probe('--color-violet-700'),
    background: probe('--background'),
    accent: probe('--accent'),
  };
})()`;

async function listRowMetrics(cdp, hash) {
  return evalJson(
    cdp,
    `(() => {
      const row = document.querySelector('[data-commit-hash="${hash}"]');
      if (!row) return JSON.stringify({ ok: false });
      const trigger = row.querySelector('button[aria-expanded]');
      const rect = row.getBoundingClientRect();
      const triggerRect = trigger?.getBoundingClientRect() ?? null;
      // 泳道列是带内联 width 的 div；列表行的 aria-hidden svg 只是展开箭头
      const stripSvg = [...row.querySelectorAll('svg[aria-hidden="true"]')].find(
        (svg) => svg.parentElement?.style?.width
      );
      return JSON.stringify({
        ok: true,
        rowHeight: rect.height,
        rowTop: rect.top,
        triggerHeight: triggerRect?.height ?? null,
        triggerTitle: trigger?.getAttribute('title') ?? null,
        hasChevron: Boolean(trigger?.querySelector('svg')),
        hasTime: Boolean(trigger?.querySelector('time')),
        hasStrip: Boolean(stripSvg),
      });
    })()`
  );
}

async function graphMetrics(cdp) {
  return evalJson(
    cdp,
    `(() => {
      const rows = [...document.querySelectorAll('[data-commit-hash]')];
      const colors = ${probeColorsExpr};
      const data = rows.map((row) => {
        const trigger = row.querySelector('button[aria-expanded]');
        const stripSvg = [...row.querySelectorAll('svg[aria-hidden="true"]')].find(
          (svg) => svg.parentElement?.style?.width
        );
        const strip = stripSvg?.parentElement ?? null;
        const stripRect = strip?.getBoundingClientRect() ?? null;
        const svgs = strip ? [...strip.querySelectorAll(':scope > svg')] : [];
        const lineSvg = svgs[0] ?? null;
        const dotSvg = svgs[1] ?? null;
        const circle = dotSvg?.querySelector('circle') ?? null;
        const circleRect = circle?.getBoundingClientRect() ?? null;
        const lineSvgRect = lineSvg?.getBoundingClientRect() ?? null;
        const rowRect = row.getBoundingClientRect();
        const triggerRect = trigger?.getBoundingClientRect() ?? null;
        const paths = lineSvg ? [...lineSvg.querySelectorAll('path')] : [];
        return {
          hash: row.getAttribute('data-commit-hash'),
          rowHeight: rowRect.height,
          rowTop: rowRect.top,
          triggerHeight: triggerRect?.height ?? null,
          triggerTitle: trigger?.getAttribute('title') ?? null,
          expanded: trigger?.getAttribute('aria-expanded') === 'true',
          rowClassHasGroup: row.classList.contains('group'),
          triggerClassHasGroup: Boolean(trigger?.classList?.contains('group')),
          stripInsideTrigger: Boolean(trigger && strip && trigger.contains(strip)),
          stripWithinTrigger: Boolean(
            stripRect &&
              triggerRect &&
              stripRect.left >= triggerRect.left - 0.5 &&
              stripRect.right <= triggerRect.right + 0.5 &&
              stripRect.top >= triggerRect.top - 0.5 &&
              stripRect.bottom <= triggerRect.bottom + 0.5
          ),
          stripHeight: stripRect?.height ?? null,
          lineSvgHeight: lineSvgRect?.height ?? null,
          stripWidth: stripRect?.width ?? null,
          dot: circle ? {
            cx: circleRect.left + circleRect.width / 2 - stripRect.left,
            cy: circleRect.top + circleRect.height / 2 - stripRect.top,
            fromTriggerTop: circleRect.top + circleRect.height / 2 - triggerRect.top,
            size: circleRect.width,
            r: circle.getAttribute('r'),
            fillAttr: circle.getAttribute('fill'),
            strokeAttr: circle.getAttribute('stroke'),
            strokeWidthAttr: circle.getAttribute('stroke-width'),
            computedFill: getComputedStyle(circle).fill,
            computedStroke: getComputedStyle(circle).stroke,
            computedStrokeWidth: getComputedStyle(circle).strokeWidth,
          } : null,
          lines: paths.map((path) => ({
            d: path.getAttribute('d'),
            stroke: path.getAttribute('stroke'),
            strokeWidthAttr: path.getAttribute('stroke-width'),
            computedStroke: getComputedStyle(path).stroke,
            computedStrokeWidth: getComputedStyle(path).strokeWidth,
            computedLinecap: getComputedStyle(path).strokeLinecap,
          })),
          throughColors: [...row.querySelectorAll('span[aria-hidden="true"]')]
            .filter((el) => el.parentElement === row)
            .map((el) => el.style.backgroundColor),
        };
      });
      return JSON.stringify({
        rows: data,
        colors,
        rem: Number.parseFloat(getComputedStyle(document.documentElement).fontSize),
      });
    })()`
  );
}

/** 图表行、泳道、色板、圆点的真机断言；浅色和深色主题共用 */
function assertGraphMetrics(metrics, repo, label) {
  const { rows, colors, rem } = metrics;
  const rowHeight = GRAPH_ROW_REM * rem;
  const pitch = GRAPH_ROW_PITCH_REM * rem;
  const dotSize = DOT_SIZE_REM * rem;
  assert.ok(rows.length >= 4, `${label}: 图表可见行太少（${rows.length}）`);
  const byHash = new Map(rows.map((row) => [row.hash, row]));
  const head = byHash.get(repo.head);
  const side = byHash.get(repo.side);
  const feature = byHash.get(repo.feature);
  assert.ok(head && side && feature, `${label}: 图表里缺少 head/side/feature 行`);
  for (const row of rows) {
    assert.ok(row.stripWidth !== null, `${label}: ${row.hash} 没有泳道列`);
    assert.ok(
      Math.abs(row.stripWidth - EXPECTED_STRIP_WIDTH) < 0.05,
      `${label}: 泳道列宽应按全局 maxColumns 算成 ${EXPECTED_STRIP_WIDTH}px，${row.hash} 实测 ${row.stripWidth}`
    );
    assert.ok(row.dot, `${label}: ${row.hash} 缺少节点圆点`);
    assert.ok(
      Math.abs(row.dot.size - dotSize) < 0.2,
      `${label}: 圆点应渲染为 ${dotSize}px（0.5rem，r=4 in viewBox 10，root rem=${rem}px），${row.hash} 实测 ${row.dot.size}`
    );
    assert.equal(String(row.dot.r), '4', `${label}: 圆点 r 应为 4`);
    assert.equal(row.triggerTitle, null, `${label}: 图表行不应有原生 title`);
    // 泳道列在 trigger 里面：悬停/选中背景要盖住泳道列，且连线 SVG 要撑满 trigger 高度
    assert.equal(row.rowClassHasGroup, false, `${label}: 图表行容器不应再带 group 类`);
    assert.equal(
      row.triggerClassHasGroup,
      true,
      `${label}: 图表行 trigger 应带 group 类（HEAD 圆环的 group-hover 只跟 trigger 走）`
    );
    assert.equal(
      row.stripInsideTrigger,
      true,
      `${label}: 泳道列应是 trigger 的后代，${row.hash} 不在 trigger 内`
    );
    assert.ok(
      row.stripWithinTrigger,
      `${label}: 泳道列应完全落在 trigger 矩形内，${row.hash} stripHeight=${row.stripHeight}`
    );
    assert.ok(
      row.stripHeight !== null && Math.abs(row.stripHeight - row.triggerHeight) < 0.05,
      `${label}: 泳道列高度应撑满 trigger ${row.triggerHeight}px，${row.hash} 实测 ${row.stripHeight}`
    );
    assert.ok(
      row.lineSvgHeight !== null && Math.abs(row.lineSvgHeight - row.triggerHeight) < 0.05,
      `${label}: 连线 SVG 高度应撑满 trigger ${row.triggerHeight}px，${row.hash} 实测 ${row.lineSvgHeight}`
    );
    assert.ok(
      row.dot.fromTriggerTop !== null &&
        Math.abs(row.dot.fromTriggerTop - row.triggerHeight / 2) < 0.3,
      `${label}: 圆点应垂直居中于 trigger（${row.triggerHeight / 2}px），${row.hash} 实测 ${row.dot.fromTriggerTop}`
    );
    assert.ok(
      GRAPH_PALETTE.includes(row.dot.strokeAttr),
      `${label}: 圆点描边不在 8 色板里: ${row.dot.strokeAttr}`
    );
    for (const through of row.throughColors)
      assert.ok(!through.startsWith('oklch'), `${label}: 还在用旧 oklch 配色: ${through}`);
    for (const line of row.lines) {
      assert.equal(line.strokeWidthAttr, '2', `${label}: 连线属性 strokeWidth 应为 2`);
      assert.equal(
        line.computedStrokeWidth,
        '2px',
        `${label}: 连线计算宽度应为 2px，实测 ${line.computedStrokeWidth}`
      );
      assert.equal(
        line.computedLinecap,
        'round',
        `${label}: 连线端帽应为 round，实测 ${line.computedLinecap}`
      );
      assert.ok(
        GRAPH_PALETTE.includes(line.stroke),
        `${label}: 连线颜色不在 8 色板里: ${line.stroke}`
      );
    }
  }
  // 行高 / 行距：单行 h-7 = 1.75rem，容器含 pb-0.5 共 1.875rem，相邻行 top 差 1.875rem
  assert.ok(
    Math.abs(head.triggerHeight - rowHeight) < 0.02,
    `${label}: 图表行高应为 ${rowHeight}px（1.75rem，root rem=${rem}px），实测 ${head.triggerHeight}`
  );
  assert.ok(
    Math.abs(head.rowHeight - pitch) < 0.02,
    `${label}: 图表行容器应为 ${pitch}px（1.875rem，root rem=${rem}px），实测 ${head.rowHeight}`
  );
  assert.ok(
    Math.abs(side.rowTop - head.rowTop - pitch) < 0.02,
    `${label}: 图表行距应为 ${pitch}px，实测 ${side.rowTop - head.rowTop}`
  );
  assert.ok(
    Math.abs(feature.rowTop - side.rowTop - pitch) < 0.02,
    `${label}: 图表行距应为 ${pitch}px，实测 ${feature.rowTop - side.rowTop}`
  );
  // 泳道几何：首列中心 6，第二列中心 6 + 11 = 17
  assert.ok(
    Math.abs(head.dot.cx - LANE_OFFSET) < 0.2,
    `${label}: 首列圆点中心应为 ${LANE_OFFSET}，实测 ${head.dot.cx}`
  );
  assert.ok(
    Math.abs(side.dot.cx - (LANE_OFFSET + LANE_WIDTH)) < 0.2,
    `${label}: 第二列圆点中心应为 17，实测 ${side.dot.cx}`
  );
  // 色板：色号 0 = var(--color-blue-500)，色号 1 = var(--color-violet-700)
  assert.equal(head.dot.strokeAttr, GRAPH_PALETTE[0], `${label}: HEAD 圆点应为色板第 1 色`);
  assert.equal(head.dot.strokeWidthAttr, '2', `${label}: HEAD 空心圆环描边应为 2`);
  assert.equal(
    head.dot.computedStrokeWidth,
    '2px',
    `${label}: HEAD 空心圆环描边应为 2px，实测 ${head.dot.computedStrokeWidth}`
  );
  assert.equal(
    head.dot.computedStroke,
    colors.blue500,
    `${label}: 色板第 1 色应解析为 --color-blue-500 (${colors.blue500})，实测 ${head.dot.computedStroke}`
  );
  assert.equal(
    head.dot.computedFill,
    colors.background,
    `${label}: HEAD 未选中应为空心（填充背景 ${colors.background}），实测 ${head.dot.computedFill}`
  );
  assert.ok(
    head.dot.computedFill !== head.dot.computedStroke,
    `${label}: HEAD 圆环填充不该等于描边色`
  );
  assert.equal(side.dot.strokeAttr, GRAPH_PALETTE[1], `${label}: 支线圆点应为色板第 2 色`);
  assert.equal(side.dot.fillAttr, GRAPH_PALETTE[1], `${label}: 支线圆点填充应为色板第 2 色`);
  assert.equal(
    side.dot.computedFill,
    colors.violet700,
    `${label}: 色板第 2 色应解析为 --color-violet-700 (${colors.violet700})，实测 ${side.dot.computedFill}`
  );
  assert.equal(
    side.dot.computedStroke,
    colors.violet700,
    `${label}: 支线圆点描边应为 --color-violet-700，实测 ${side.dot.computedStroke}`
  );
  assert.equal(side.dot.strokeWidthAttr, '0', `${label}: 实心圆点描边宽度应为 0`);
  assert.equal(feature.dot.fillAttr, GRAPH_PALETTE[0], `${label}: 主干圆点应为色板第 1 色`);
  assert.equal(
    feature.dot.computedFill,
    colors.blue500,
    `${label}: 主干圆点填充应为 --color-blue-500，实测 ${feature.dot.computedFill}`
  );
  // 换列用三次贝塞尔曲线；同列仍是直线
  const headCurve = head.lines.find((line) => line.d.includes('C'));
  assert.ok(headCurve, `${label}: merge 行缺少换列贝塞尔曲线`);
  assert.equal(headCurve.stroke, GRAPH_PALETTE[1], `${label}: 分到第二列的曲线应为色板第 2 色`);
  assert.match(
    headCurve.d,
    /^M 6 50 C 6 75, 17 75, 17 100$/,
    `${label}: 换列曲线路径不对: ${headCurve.d}`
  );
  const featureCurve = feature.lines.find((line) => line.d.includes('C'));
  assert.ok(featureCurve, `${label}: 合流行缺少换列贝塞尔曲线`);
  assert.equal(featureCurve.stroke, GRAPH_PALETTE[1], `${label}: 合流曲线应为色板第 2 色`);
  assert.match(
    featureCurve.d,
    /^M 17 0 C 17 25, 6 25, 6 50$/,
    `${label}: 合流曲线路径不对: ${featureCurve.d}`
  );
  for (const line of side.lines)
    assert.ok(!line.d.includes('C'), `${label}: 支线行不该有换列曲线: ${line.d}`);
  // 穿行整行的 2px 泳道线（主干色号 0）
  const stripes = rows.flatMap((row) => row.throughColors);
  assert.ok(
    stripes.includes(GRAPH_PALETTE[0]),
    `${label}: 穿行整行的 2px 泳道线缺少 ${GRAPH_PALETTE[0]}`
  );
  return {
    rem,
    rowHeight: head.triggerHeight,
    pitch: side.rowTop - head.rowTop,
    dotSize: head.dot.size,
    stripWidth: head.stripWidth,
    laneCenters: [...new Set(rows.map((row) => Math.round(row.dot.cx)))].sort((a, b) => a - b),
    blue500: colors.blue500,
    violet700: colors.violet700,
    background: colors.background,
    accent: colors.accent,
    headFill: head.dot.computedFill,
  };
}

async function dismissTooltip(cdp) {
  await moveMouse(cdp, { x: 4, y: 4 });
  try {
    await waitFor(
      async () =>
        (await cdp.eval(`(() => !document.querySelector('[data-slot="tooltip-popup"]'))()`))
          ? true
          : null,
      { timeout: 3_000, interval: 100, label: '提示浮层收起' }
    );
    return;
  } catch {
    // 指针离开没关掉就按 Esc 收起
  }
  await cdp.send('Input.dispatchKeyEvent', {
    type: 'keyDown',
    key: 'Escape',
    code: 'Escape',
    windowsVirtualKeyCode: 27,
    nativeVirtualKeyCode: 27,
  });
  await cdp.send('Input.dispatchKeyEvent', {
    type: 'keyUp',
    key: 'Escape',
    code: 'Escape',
    windowsVirtualKeyCode: 27,
    nativeVirtualKeyCode: 27,
  });
  await waitFor(
    async () =>
      (await cdp.eval(`(() => !document.querySelector('[data-slot="tooltip-popup"]'))()`))
        ? true
        : null,
    { timeout: 3_000, interval: 100, label: 'Esc 收起提示浮层' }
  );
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

    // 2) History：列表仍是 42.75px 两行 + 原生 title；图表变成 EnsoAI 单行 28px / 行距 30px
    await clickTab(cdp, 'History');
    await waitRow(cdp, repo.feature);
    const listMetrics = await listRowMetrics(cdp, repo.feature);
    assert.ok(listMetrics.ok, '列表里找不到 feature 提交行');
    assert.ok(
      Math.abs(listMetrics.rowHeight - LIST_ROW_HEIGHT) < 0.02,
      `列表收起行高应仍为 ${LIST_ROW_HEIGHT}px，实测 ${listMetrics.rowHeight}px`
    );
    assert.ok(
      listMetrics.triggerTitle?.includes('feat: change alpha'),
      '列表行应保留原生 title 提示'
    );
    assert.ok(listMetrics.hasChevron, '列表行应保留展开箭头');
    assert.ok(listMetrics.hasTime, '列表行应保留第二行（hash / author / date）');
    assert.equal(listMetrics.hasStrip, false, '列表行不该渲染泳道列');
    log(
      `✓ 列表行：高 ${listMetrics.rowHeight}px / 原生 title / 箭头 / 两行（hash·author·date）/ 无泳道列`
    );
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
    const lightGraph = await graphMetrics(cdp);
    const lightSummary = assertGraphMetrics(lightGraph, repo, '浅色');
    log(
      `✓ 图表几何：行高 ${lightSummary.rowHeight}px / 行距 ${lightSummary.pitch}px / 圆点 ${lightSummary.dotSize}px / 泳道列 ${lightSummary.stripWidth}px / 圆点中心 x=${lightSummary.laneCenters.join(',')} / root rem ${lightSummary.rem}px / 连线 2px round + 贝塞尔 / 色板 ${GRAPH_PALETTE[0]}=${lightSummary.blue500} + ${GRAPH_PALETTE[1]}=${lightSummary.violet700}`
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
          stripLeft: stripRect?.left ?? null,
          stripHeight: stripRect?.height ?? null,
          mainLeft: mainRect?.left ?? null,
          mainRight: mainRect?.right ?? null,
          stripRight: stripRect?.right ?? null,
          mainHasGroup: Boolean(main?.classList?.contains('group')),
          rowHasGroup: row.classList.contains('group'),
          badges,
          refsLabel: refs?.getAttribute('aria-label') ?? '',
          refsInsideMain: Boolean(main?.contains(refs)),
          moreText: more?.textContent ?? '',
        });
      })()`
    );
    assert.ok(geometry.ok, '图表里找不到 feature 提交行');
    assert.ok(
      Math.abs(geometry.rowHeight - lightSummary.pitch) < 0.02,
      `图表行容器应为 ${lightSummary.pitch}px，实测 ${geometry.rowHeight}px`
    );
    assert.equal(geometry.entry?.tag, 'BUTTON');
    assert.equal(geometry.entry?.type, 'button');
    assert.equal(geometry.entry?.ariaLabel, 'View diff in Changes');
    assert.ok(geometry.entry.height <= geometry.rowHeight, '入口不应高于提交行');
    assert.ok(geometry.entry.top >= geometry.rowTop, '入口应在行内');
    assert.equal(
      geometry.stripWidth,
      EXPECTED_STRIP_WIDTH,
      `泳道列宽应为 ${EXPECTED_STRIP_WIDTH}，实测 ${geometry.stripWidth}`
    );
    // 图表行：泳道列在 trigger 里面（EnsoAI 同款），悬停/选中背景覆盖泳道列
    assert.equal(geometry.rowHasGroup, false, '图表行容器不应带 group 类');
    assert.equal(geometry.mainHasGroup, true, '图表行 trigger 应带 group 类');
    assert.ok(
      geometry.mainRight > geometry.stripRight &&
        geometry.stripLeft >= geometry.mainLeft - 0.5 &&
        geometry.stripRight <= geometry.mainRight + 0.5,
      `泳道列应在 trigger 内：trigger ${geometry.mainLeft}..${geometry.mainRight}，strip ${geometry.stripLeft}..${geometry.stripRight}`
    );
    assert.ok(
      Math.abs(geometry.stripHeight - lightSummary.rowHeight) < 0.05,
      `泳道列高度应撑满 trigger ${lightSummary.rowHeight}px，实测 ${geometry.stripHeight}`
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
      `✓ 徽标可见 ${geometry.badges.join(',')} ${geometry.moreText}（refs=${geometry.refsLabel}）/ 图表行高 ${lightSummary.rowHeight}px / 行距 ${lightSummary.pitch}px / 泳道列 ${geometry.stripWidth}px / 入口 aria-label=${geometry.entry.ariaLabel}`
    );
    const graphLight = await shoot(cdp, SHOTS.graphLight);
    log(`${SHOTS.graphLight} ${graphLight.width}x${graphLight.height}`);

    // 2.1) 图表行悬停提示：base-ui 浮层有 Hash/Author/Date/Message/References
    await hoverElement(
      cdp,
      `document.querySelector('[data-commit-hash="${repo.feature}"] button[aria-expanded]')`,
      'feature 图表行'
    );
    const tooltipText = await waitFor(
      async () => {
        const text = await cdp.eval(
          `(() => { const popup = document.querySelector('[data-slot="tooltip-popup"]'); return popup ? popup.textContent : null; })()`
        );
        return text ? text : null;
      },
      { timeout: 8_000, interval: 100, label: '图表行悬停提示' }
    );
    for (const expected of [
      'Hash:',
      repo.feature.slice(0, 8),
      'Author:',
      'Verifier',
      'Date:',
      'Message:',
      'feat: change alpha',
      'References:',
      'feature/demo',
      'v1.0.0',
      'origin/main',
    ]) {
      assert.ok(tooltipText.includes(expected), `悬停提示缺少 ${expected}: ${tooltipText}`);
    }
    log(`✓ 图表行悬停提示：${normalizeText(tooltipText).slice(0, 140)}`);
    await dismissTooltip(cdp);

    // 2.2) 选中 HEAD 行：空心圆环填充 accent，展开文件区用 EnsoAI 的 px-3 pb-2 + bg-muted/30
    await clickElement(
      cdp,
      `document.querySelector('[data-commit-hash="${repo.head}"] button[aria-expanded]')`,
      'HEAD 提交行'
    );
    const headSelected = await waitFor(
      async () => {
        const raw = await evalJson(
          cdp,
          `(() => {
            const row = document.querySelector('[data-commit-hash="${repo.head}"]');
            const trigger = row?.querySelector('button[aria-expanded]');
            const dotSvg = row?.querySelectorAll('svg[aria-hidden="true"]')[1] ?? null;
            const circle = dotSvg?.querySelector('circle') ?? null;
            const panel = row?.querySelector('[id$="${repo.head}"]') ?? null;
            const wrapper = panel?.parentElement ?? null;
            if (!trigger || !circle || !panel || !wrapper) return JSON.stringify({ ok: false });
            const strip = [...row.querySelectorAll('svg[aria-hidden="true"]')].find(
              (svg) => svg.parentElement?.style?.width
            )?.parentElement ?? null;
            const stripRect = strip?.getBoundingClientRect() ?? null;
            const triggerRect = trigger.getBoundingClientRect();
            return JSON.stringify({
              ok: true,
              expanded: trigger.getAttribute('aria-expanded'),
              controls: trigger.getAttribute('aria-controls'),
              panelId: panel.id,
              circleFill: getComputedStyle(circle).fill,
              triggerBg: getComputedStyle(trigger).backgroundColor,
              triggerClassHasGroup: Boolean(trigger.classList?.contains('group')),
              stripInsideTrigger: Boolean(strip && trigger.contains(strip)),
              stripCoveredByTrigger: Boolean(
                stripRect &&
                  stripRect.left >= triggerRect.left - 0.5 &&
                  stripRect.right <= triggerRect.right + 0.5 &&
                  stripRect.top >= triggerRect.top - 0.5 &&
                  stripRect.bottom <= triggerRect.bottom + 0.5
              ),
              wrapperClass: wrapper.className,
              panelClass: panel.className,
              tailStripes: [...wrapper.querySelectorAll('span[aria-hidden="true"]')].map(
                (el) => el.style.backgroundColor
              ),
            });
          })()`
        );
        return raw.ok && raw.expanded === 'true' && raw.panelId === raw.controls ? raw : null;
      },
      { timeout: 10_000, interval: 150, label: 'HEAD 行展开' }
    );
    assert.equal(
      headSelected.circleFill,
      lightSummary.accent,
      `选中的 HEAD 空心圆环应填充 accent (${lightSummary.accent})，实测 ${headSelected.circleFill}`
    );
    // 选中行的 trigger 背景要覆盖泳道列（泳道列在 trigger 内）
    assert.equal(
      headSelected.triggerBg,
      lightSummary.accent,
      `选中 HEAD 行 trigger 背景应为 accent (${lightSummary.accent})，实测 ${headSelected.triggerBg}`
    );
    assert.equal(headSelected.triggerClassHasGroup, true, '选中 HEAD 行 trigger 应带 group 类');
    assert.equal(headSelected.stripInsideTrigger, true, '选中 HEAD 行的泳道列应在 trigger 内');
    assert.equal(
      headSelected.stripCoveredByTrigger,
      true,
      '选中 HEAD 行的 trigger 背景矩形应完全覆盖泳道列'
    );
    assert.ok(
      headSelected.wrapperClass.includes('px-3') && headSelected.wrapperClass.includes('pb-2'),
      `图表展开区外层应为 px-3 pb-2，实测 ${headSelected.wrapperClass}`
    );
    for (const cls of ['mt-1', 'space-y-0.5', 'rounded-sm', 'bg-muted/30', 'p-1'])
      assert.ok(
        headSelected.panelClass.includes(cls),
        `图表展开文件区缺少 ${cls}: ${headSelected.panelClass}`
      );
    for (const colour of [GRAPH_PALETTE[0], GRAPH_PALETTE[1]])
      assert.ok(
        headSelected.tailStripes.includes(colour),
        `展开区泳道尾线缺少 ${colour}: ${headSelected.tailStripes.join(',')}`
      );
    log(
      `✓ 选中 HEAD：圆环填充 accent=${headSelected.circleFill} / trigger 背景 ${headSelected.triggerBg}（覆盖泳道列=${headSelected.stripCoveredByTrigger}） / 展开区 ${headSelected.wrapperClass} / 内层 ${headSelected.panelClass}`
    );
    await clickElement(
      cdp,
      `document.querySelector('[data-commit-hash="${repo.head}"] button[aria-expanded]')`,
      'HEAD 提交行'
    );
    await waitFor(
      async () =>
        (await cdp.eval(
          `(() => {
            const row = document.querySelector('[data-commit-hash="${repo.head}"]');
            const trigger = row?.querySelector('button[aria-expanded]');
            const panel = row?.querySelector('[id$="${repo.head}"]') ?? null;
            return Boolean(trigger) && trigger.getAttribute('aria-expanded') === 'false' && !panel;
          })()`
        ))
          ? true
          : null,
      { timeout: 8_000, interval: 150, label: 'HEAD 行收起' }
    );
    await dismissTooltip(cdp);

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

    // 4) 返回 History 列表：该提交仍为选中（展开）态，列表样式保持原样
    await clickTab(cdp, 'History');
    await clickTab(cdp, 'History list');
    await waitRow(cdp, repo.feature);
    const selected = await evalJson(
      cdp,
      `(() => {
        const row = document.querySelector('[data-commit-hash="${repo.feature}"]');
        const button = row?.querySelector('button[aria-expanded]');
        const panel = row?.querySelector('[id$="${repo.feature}"]') ?? null;
        const wrapper = panel?.parentElement ?? null;
        return JSON.stringify({
          expanded: button?.getAttribute('aria-expanded') ?? null,
          triggerTitle: button?.getAttribute('title') ?? null,
          hasChevron: Boolean(button?.querySelector('svg')),
          highlighted: Boolean(row?.innerHTML.includes('bg-brand')),
          wrapperClass: wrapper?.className ?? null,
          panelClass: panel?.className ?? null,
        });
      })()`
    );
    const selectedState = selected;
    assert.equal(selectedState.expanded, 'true', '切回 History 后选中行应保持展开');
    assert.equal(selectedState.highlighted, true, '切回 History 后选中行应保持高亮');
    assert.ok(
      selectedState.triggerTitle?.includes('feat: change alpha'),
      '列表选中行应保留原生 title'
    );
    assert.ok(selectedState.hasChevron, '列表选中行应保留展开箭头');
    assert.ok(
      selectedState.wrapperClass?.includes('py-1'),
      `列表展开区外层应保持 relative py-1，实测 ${selectedState.wrapperClass}`
    );
    assert.ok(
      selectedState.panelClass?.includes('ml-3') &&
        selectedState.panelClass?.includes('border-l') &&
        selectedState.panelClass?.includes('pl-1'),
      `列表展开文件区应保持 ml-3 border-l pl-1，实测 ${selectedState.panelClass}`
    );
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
    const darkList = await listRowMetrics(cdp, repo.feature);
    assert.ok(darkList.ok, '深色列表里找不到 feature 提交行');
    assert.ok(
      Math.abs(darkList.rowHeight - LIST_ROW_HEIGHT) < 0.02,
      `深色列表收起行高应仍为 ${LIST_ROW_HEIGHT}px，实测 ${darkList.rowHeight}px`
    );
    assert.ok(darkList.triggerTitle?.includes('feat: change alpha'), '深色列表行应保留原生 title');
    log(`✓ 深色列表行：高 ${darkList.rowHeight}px / 原生 title`);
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
    const darkGraph = await graphMetrics(cdp);
    const darkSummary = assertGraphMetrics(darkGraph, repo, '深色');
    log(
      `✓ 深色图表几何：行高 ${darkSummary.rowHeight}px / 行距 ${darkSummary.pitch}px / 圆点 ${darkSummary.dotSize}px / 泳道列 ${darkSummary.stripWidth}px / 圆点中心 x=${darkSummary.laneCenters.join(',')} / root rem ${darkSummary.rem}px / 色板 ${darkSummary.blue500} + ${darkSummary.violet700} / HEAD 空心填充 ${darkSummary.headFill}`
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
