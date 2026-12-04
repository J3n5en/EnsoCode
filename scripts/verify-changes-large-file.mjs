// 大文件 apply_patch 在改动面板 Session 模式的验收。
// 隔离 dev 实例（临时 userData、ENSO_VERIFY=1、假模型、独立 CDP 端口、关动画）。
// 临时工作区放约 1 万行文件，假模型用 apply_patch 改第 5000 行，打开改动面板。
// 断言没有「原始快照已截断」，并且能看到这处 diff。不连 9222，不读真实 userData。
//
//   node scripts/verify-changes-large-file.mjs [--root <repo>] [--keep]
//
// 截图：/tmp/changes-full-baseline-session-diff.png
// 硬超时 3 分钟。断言失败非零退出。--keep 保留临时目录。

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import path from 'node:path';
import { mergeOwnedPids, ownedProcessGroups } from './verify-secretary-isolation.mjs';

const argv = process.argv.slice(2);
const KEEP = argv.includes('--keep');
const ROOT = path.resolve(flag('--root') ?? path.resolve(import.meta.dirname, '..'));
const SHOT = '/tmp/changes-full-baseline-session-diff.png';
const VIEWPORT = { width: 1440, height: 900 };
const HARD_MS = 180_000;
const LINE_COUNT = 10_000;
const CHANGED_LINE = 5_000;
const REL = 'src/wide.ts';

const children = [];
const trackedPids = [];
let artDir = null;
let fakeServer = null;
let devLogTail = '';
let patched = false;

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

function lineOf(n, marker = 'row') {
  const id = String(n).padStart(5, '0');
  return `    const value${id} = "${marker}-${id}-${'x'.repeat(56)}";`;
}

function sourceFile() {
  return `${Array.from({ length: LINE_COUNT }, (_, index) => lineOf(index + 1)).join('\n')}\n`;
}

function patchDocument() {
  return [
    '*** Begin Patch',
    `*** Update File: ${REL}`,
    '@@',
    `-${lineOf(CHANGED_LINE)}`,
    `+${lineOf(CHANGED_LINE, 'changed')}`,
    '*** End Patch',
  ].join('\n');
}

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
  return /不属于|对不上|拒绝连接 9222|Unable to find helper app/.test(message);
}

async function waitFor(fn, { timeout = 30_000, interval = 250, label = 'condition' } = {}) {
  const deadline = Date.now() + timeout;
  let last;
  let spins = 0;
  const cap = Math.ceil(timeout / interval) + 2;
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

async function reservePort() {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const port = await freePort();
    if (port !== 9222) return port;
  }
  throw new Error('挑不到端口（拒绝 9222）');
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

  send(method, params = {}, timeout = 20_000) {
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

function messageText(message) {
  if (!message) return '';
  if (typeof message.content === 'string') return message.content;
  return (message.content ?? [])
    .map((part) =>
      part?.type === 'tool_result' ? JSON.stringify(part.content) : (part?.text ?? '')
    )
    .join('\n');
}

function isToolResult(message) {
  return (
    Array.isArray(message?.content) && message.content.some((part) => part?.type === 'tool_result')
  );
}

function sse(res, blocks, stop) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  });
  const events = [
    {
      type: 'message_start',
      message: {
        id: `msg_${Date.now()}`,
        type: 'message',
        role: 'assistant',
        model: 'fake-model-1',
        content: [],
        stop_reason: null,
        usage: { input_tokens: 10, output_tokens: 5 },
      },
    },
  ];
  blocks.forEach((block, index) => {
    if (block.type === 'text') {
      events.push({
        type: 'content_block_start',
        index,
        content_block: { type: 'text', text: '' },
      });
      events.push({
        type: 'content_block_delta',
        index,
        delta: { type: 'text_delta', text: block.text },
      });
    } else {
      events.push({
        type: 'content_block_start',
        index,
        content_block: {
          type: 'tool_use',
          id: `toolu_${Date.now()}_${index}`,
          name: block.name,
          input: {},
        },
      });
      events.push({
        type: 'content_block_delta',
        index,
        delta: { type: 'input_json_delta', partial_json: JSON.stringify(block.input) },
      });
    }
    events.push({ type: 'content_block_stop', index });
  });
  events.push({
    type: 'message_delta',
    delta: { stop_reason: stop },
    usage: { output_tokens: 5 },
  });
  events.push({ type: 'message_stop' });
  for (const event of events) res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
  res.end();
}

function startFakeProvider() {
  const server = createHttpServer((req, res) => {
    const body = [];
    req.on('data', (chunk) => body.push(chunk));
    req.on('end', () => {
      const url = req.url || '';
      if (url.includes('/v1/models')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'fake-model-1' }] }));
        return;
      }
      if (req.method !== 'POST') {
        res.writeHead(404).end();
        return;
      }
      let parsed = null;
      try {
        parsed = JSON.parse(Buffer.concat(body).toString('utf8'));
      } catch {
        parsed = null;
      }
      const messages = Array.isArray(parsed?.messages) ? parsed.messages : [];
      const last = messages.at(-1);
      const text = messageText(last);
      const tools = (parsed?.tools ?? []).map((tool) => tool?.name).filter(Boolean);
      const wantsPatch = text.includes('PATCH-WIDE') && !isToolResult(last) && !patched;
      log(
        `provider tools=${tools.includes('apply_patch') ? 'apply_patch' : tools.slice(0, 6).join(',')} patch=${wantsPatch} result=${isToolResult(last)}`
      );
      if (wantsPatch) {
        patched = true;
        sse(
          res,
          [{ type: 'tool_use', name: 'apply_patch', input: { input: patchDocument() } }],
          'tool_use'
        );
        return;
      }
      const reply = isToolResult(last) ? '已改第 5000 行。' : 'ok';
      sse(res, [{ type: 'text', text: reply }], 'end_turn');
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      fakeServer = server;
      resolve(port);
    });
  });
}

function writeFakeSettings(userData, baseUrl) {
  mkdirSync(userData, { recursive: true });
  const state = {
    providers: [
      {
        id: 'pv-A',
        name: 'Provider A',
        api: 'anthropic-messages',
        apiKey: 'sk-fake-A',
        baseUrl,
        enabled: true,
        models: [{ id: 'fake-model-1' }],
      },
    ],
    defaultModel: { providerId: 'pv-A', modelId: 'fake-model-1' },
    onboarded: true,
    theme: 'light',
    language: 'zh-CN',
    editMode: 'apply_patch',
    titleSummaryEnabled: false,
    autoCollapseTurns: false,
    collapseLiveActivity: false,
  };
  writeFileSync(
    path.join(userData, 'settings.json'),
    JSON.stringify({ 'enso-settings': { state, version: 18 } })
  );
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
        return streak >= 2 ? page : null;
      },
      { timeout: 90_000, interval: 400, label: 'renderer 就绪' }
    );
  } catch (error) {
    page?.close();
    throw error;
  }
}

function startDev(userData, cdpPort, rendererPort, electron) {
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
    if (chunks.length > 200) chunks.shift();
    devLogTail = Buffer.concat(chunks).toString('utf8').slice(-3000);
  };
  child.stdout.on('data', collect);
  child.stderr.on('data', collect);
  children.push(child);
  return child;
}

async function cleanup() {
  signalOwned('SIGTERM');
  await sleep(600);
  signalOwned('SIGKILL');
  await sleep(200);
  if (fakeServer) {
    await new Promise((resolve) => fakeServer.close(() => resolve()));
    fakeServer = null;
  }
  if (!artDir) return;
  if (KEEP) {
    log(`保留 ${artDir}`);
    return;
  }
  rmSync(artDir, { recursive: true, force: true });
  log(`已删除 ${artDir}`);
}

async function boot(cdp, projectPath) {
  const raw = await cdp.eval(`(async () => {
    const settings = window.__stores.settings;
    const sessions = window.__stores.sessions;
    settings.setState({
      onboarded: true,
      language: 'zh-CN',
      theme: 'light',
      editMode: 'apply_patch',
      titleSummaryEnabled: false,
      autoCollapseTurns: false,
      collapseLiveActivity: false,
    });
    const project = await settings.getState().addProject(${JSON.stringify(projectPath)});
    const id = await sessions.getState().newConversation(project.id);
    if (!id) return JSON.stringify({ ok: false, error: 'newConversation 返回空' });
    sessions.getState().selectConversation(id);
    sessions.getState().setApprovalMode(id, 'full');
    const mode = settings.getState().editMode;
    return JSON.stringify({ ok: true, id, projectId: project.id, cwd: project.path, editMode: mode });
  })()`);
  const parsed = JSON.parse(raw);
  if (!parsed.ok) throw new Error(parsed.error || '建会话失败');
  if (parsed.editMode !== 'apply_patch') throw new Error(`editMode=${parsed.editMode}`);
  return parsed;
}

async function sendTurn(cdp, id, cwd) {
  const raw = await cdp.eval(`(async () => {
    const err = await window.__stores.sessions.getState().send('PATCH-WIDE', {
      providerId: 'pv-A',
      modelId: 'fake-model-1',
      cwd: ${JSON.stringify(cwd)},
    }, undefined, ${JSON.stringify(id)});
    const row = window.__stores.sessions.getState().conversations[${JSON.stringify(id)}];
    return JSON.stringify({
      err: err ?? null,
      status: row?.status ?? null,
      error: row?.error ?? null,
      approval: row?.approvalMode ?? null,
    });
  })()`);
  const parsed = JSON.parse(raw);
  if (parsed.err) throw new Error(`send 被拒绝: ${parsed.err}`);
  return parsed;
}

function liveExpr(id) {
  return `(() => {
    const row = window.__stores.sessions.getState().conversations[${JSON.stringify(id)}];
    const tools = (row?.messages ?? []).filter((message) => message.role === 'toolResult' || message.role === 'tool');
    return {
      status: row?.status ?? null,
      error: row?.error ?? null,
      messages: row?.messages?.length ?? 0,
      toolNames: (row?.messages ?? []).map((message) => message.toolName || message.name || message.role).slice(-6),
    };
  })()`;
}

async function openChanges(cdp, id, projectId) {
  const raw = await cdp.eval(`(() => {
    const side = window.__stores.sidePanel.getState();
    side.ensureOpen(${JSON.stringify(id)});
    side.setChangesMode(${JSON.stringify(id)}, 'all');
    window.__stores.sidePanel.setState((state) => ({
      lastWidth: 920,
      fullscreen: false,
      uiByConversation: {
        ...state.uiByConversation,
        [${JSON.stringify(id)}]: { ...(state.uiByConversation[${JSON.stringify(id)}] ?? {}), open: true, width: 920 },
      },
    }));
    const api = window.__dockviewApi;
    if (!api?.addPanel) return JSON.stringify({ ok: false, error: 'dock 还没挂上' });
    const existing = api.getPanel?.('changes');
    if (existing?.api?.setActive) existing.api.setActive();
    else if (existing?.focus) existing.focus();
    else {
      api.addPanel({
        id: 'changes',
        component: 'changes',
        title: 'Changes',
        params: { conversationId: ${JSON.stringify(id)}, projectId: ${JSON.stringify(projectId)} },
      });
    }
    return JSON.stringify({ ok: true });
  })()`);
  const parsed = JSON.parse(raw);
  if (!parsed.ok) throw new Error(parsed.error || '打开改动面板失败');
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

async function applyViewport(cdp) {
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: VIEWPORT.width,
    height: VIEWPORT.height,
    deviceScaleFactor: 1,
    mobile: false,
  });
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

function panelDebugExpr(id) {
  return `(() => {
    const side = document.querySelector('[data-enso="side-panel"]');
    const row = window.__stores.sessions.getState().conversations[${JSON.stringify(id)}];
    const tools = [];
    for (const message of row?.messages ?? []) {
      const changes = message.fileChanges || message.details?.fileChanges || [];
      if (!message.toolName && !message.name && !changes.length) continue;
      tools.push({
        role: message.role ?? null,
        name: message.toolName || message.name || null,
        state: message.state ?? null,
        changes: Array.isArray(changes) ? changes.length : 0,
        hunks: Array.isArray(changes) ? changes.reduce((sum, change) => sum + (change.hunks?.length || 0), 0) : 0,
        truncated: Array.isArray(changes) ? changes.some((change) => change.truncated) : false,
      });
    }
    const text = side ? (side.innerText || '') : '';
    const rect = side ? side.getBoundingClientRect() : null;
    return JSON.stringify({
      side: Boolean(side),
      width: rect ? Math.round(rect.width) : 0,
      height: rect ? Math.round(rect.height) : 0,
      len: text.length,
      sample: text.slice(0, 1200),
      tools,
    });
  })()`;
}

async function shoot(cdp) {
  const { data } = await cdp.send('Page.captureScreenshot', {
    format: 'png',
    captureBeyondViewport: false,
    clip: { x: 0, y: 0, width: VIEWPORT.width, height: VIEWPORT.height, scale: 1 },
  });
  writeFileSync(SHOT, Buffer.from(data, 'base64'));
  const buf = readFileSync(SHOT);
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20), bytes: buf.length };
}

async function main() {
  const stockElectron = createRequire(path.join(ROOT, 'package.json'))('electron');
  const original = sourceFile();
  const bytes = Buffer.byteLength(original);
  assert.ok(bytes >= 600_000 && bytes <= 1_000_000, `文件大小 ${bytes} 不在 600KB–1MB`);
  artDir = mkdtempSync('/tmp/enso-changes-large-');
  const userData = path.join(artDir, 'user-data');
  const projectPath = path.join(artDir, 'project');
  mkdirSync(path.join(projectPath, 'src'), { recursive: true });
  writeFileSync(path.join(projectPath, REL), original);
  const providerPort = await startFakeProvider();
  writeFakeSettings(userData, `http://127.0.0.1:${providerPort}`);
  log(`root ${ROOT}`);
  log(`userData ${userData}`);
  log(`provider ${providerPort}`);
  log(`file bytes ${bytes}`);
  let electron = stockElectron;
  let cdpPort = 0;
  let rendererPort = 0;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    cdpPort = await reservePort();
    rendererPort = await reservePort();
    devLogTail = '';
    log(
      `cdp ${cdpPort} renderer ${rendererPort} electron=${electron === stockElectron ? 'stock' : 'clone'}`
    );
    startDev(userData, cdpPort, rendererPort, electron);
    try {
      await waitFor(
        async () => {
          rememberOwned();
          if (devLogTail.includes('Unable to find helper app')) {
            throw new Error('Unable to find helper app');
          }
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
        { timeout: 90_000, interval: 500, label: '隔离 CDP 页面' }
      );
      break;
    } catch (error) {
      const helper = /Unable to find helper app/.test(
        error instanceof Error ? error.message : String(error)
      );
      signalOwned('SIGTERM');
      await sleep(400);
      signalOwned('SIGKILL');
      await sleep(300);
      children.length = 0;
      trackedPids.length = 0;
      if (!helper || electron === stockElectron || attempt === 1) throw error;
      log('LSUIElement 克隆缺少 helper，改用原版 Electron');
      electron = stockElectron;
    }
  }

  const cdp = await waitForStablePage(cdpPort);
  let session = null;
  try {
    await applyViewport(cdp);
    await freezeMotion(cdp);
    session = await boot(cdp, projectPath);
    log(`会话 ${session.id} editMode=${session.editMode} approval 将设为 full`);
    const sent = await sendTurn(cdp, session.id, session.cwd);
    log(`send status=${sent.status} approval=${sent.approval}`);
    await waitFor(
      async () => {
        const live = await cdp.eval(liveExpr(session.id));
        if (live.status === 'failed') {
          throw new Error(`回合失败 ${live.error} tools=${live.toolNames}`);
        }
        return live.status === 'idle' && live.messages >= 2 ? live : null;
      },
      { timeout: 60_000, interval: 400, label: 'apply_patch 回合结束' }
    );
    const disk = readFileSync(path.join(projectPath, REL), 'utf8');
    assert.ok(disk.includes(lineOf(CHANGED_LINE, 'changed')), '磁盘上没有改后的第 5000 行');
    assert.equal(disk.includes(lineOf(CHANGED_LINE)), false);
    await waitFor(
      async () => {
        try {
          await openChanges(cdp, session.id, session.projectId);
          return true;
        } catch (error) {
          if (String(error.message).includes('dock')) return null;
          throw error;
        }
      },
      { timeout: 15_000, interval: 300, label: '改动面板' }
    );
    const text = await waitFor(
      async () => {
        const body = await cdp.eval(panelTextExpr());
        if (typeof body !== 'string') return null;
        if (body.includes('原始快照已截断')) {
          throw new Error('面板显示原始快照已截断');
        }
        if (body.includes('Diff unavailable because the original snapshot was truncated.')) {
          throw new Error('面板显示英文截断提示');
        }
        if (!body.includes('changed-05000')) return null;
        if (!body.includes('wide.ts')) return null;
        return body;
      },
      { timeout: 20_000, interval: 400, label: '会话 diff' }
    );
    void text;
  } catch (error) {
    try {
      log(`面板状态 ${await cdp.eval(panelDebugExpr(session.id))}`);
      const png = await shoot(cdp);
      log(`失败截图 ${SHOT} ${png.width}x${png.height}`);
    } catch (shotError) {
      log(`失败取证也没做成: ${shotError instanceof Error ? shotError.message : shotError}`);
    }
    throw error;
  } finally {
    // 成功路径在下面截图；这里只保证失败时 CDP 还开着。成功时不能提前关。
  }
  try {
    if (!session) throw new Error('会话没建起来');
    const text = await cdp.eval(panelTextExpr());
    assert.equal(text.includes('原始快照已截断'), false);
    const at = text.indexOf('changed-05000');
    log(`diff 片段 ${text.slice(Math.max(0, at - 80), at + 80).replace(/\s+/g, ' ')}`);
    const png = await shoot(cdp);
    log(`${SHOT} ${png.width}x${png.height} ${png.bytes}B`);
    assert.equal(png.width, VIEWPORT.width);
    assert.ok(png.height >= 800, `截图高度 ${png.height}`);
  } finally {
    cdp.close();
  }
}

const hard = setTimeout(() => {
  console.error('硬超时 3 分钟');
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
