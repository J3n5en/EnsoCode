#!/usr/bin/env node
// pi 扩展 ctx.ui.confirm / select / input 的真机验收（PR #723）。
// 隔离实例（生产构建 out/，ENSO_VERIFY=1、临时 userData、假模型服务、关动画），在隔离的 agentDir 里装一个
// 真实的全局 pi 扩展：它注册 /probe 命令，依次调 confirm、select、input，把收到的返回值写进结果文件。
// 脚本在卡片出现时截图，再像用户一样点按钮或打字，断言扩展收到的值：
//   confirm 点「是」→ true；select 点 production → 'production'；input 打字回车 → 原样文本；
//   confirm 点「取消」→ false。
//
//   pnpm build && node scripts/verify-extension-ui.mjs [--out-prefix /tmp/pr723-] [--keep] [--stock-electron]
//
// 截图：<prefix>confirm.png、<prefix>select.png、<prefix>input.png。
// 整体 3 分钟硬超时；退出时杀掉自己起的进程并删掉隔离目录。不碰真实 userData。

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import path from 'node:path';
import { uiElementElectron } from './verify-electron.mjs';
import { mergeOwnedPids, ownedProcessGroups } from './verify-secretary-isolation.mjs';

const argv = process.argv.slice(2);
const KEEP = argv.includes('--keep');
const ROOT = path.resolve(import.meta.dirname, '..');
const PREFIX = flag('--out-prefix') ?? '/tmp/pr723-';
const HARD_TIMEOUT_MS = 180_000;

const children = [];
const trackedPids = [];
let artDir = null;
let providerServer = null;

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

async function waitFor(fn, { timeout = 30_000, interval = 200, label = 'condition' } = {}) {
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

async function shoot(cdp, file, viewport) {
  const { data } = await cdp.send('Page.captureScreenshot', {
    format: 'png',
    captureBeyondViewport: false,
    clip: { x: 0, y: 0, width: viewport.width, height: viewport.height, scale: 1 },
  });
  writeFileSync(file, Buffer.from(data, 'base64'));
  return pngSize(file);
}

/** 全局扩展（<agentDir>/extensions）不需要项目代码信任；结果按行追加，脚本轮询 */
function extensionSource(resultsFile) {
  return `import { appendFileSync } from 'node:fs';

const OUT = ${JSON.stringify(resultsFile)};

export default function (pi) {
  pi.registerCommand('probe', {
    description: 'PR723 ctx.ui probe',
    handler: async (args, ctx) => {
      const kind = String(args ?? '').trim();
      let result;
      if (kind === 'confirm' || kind === 'confirm-cancel') {
        result = await ctx.ui.confirm('部署到生产环境？', '会覆盖线上的 v2.3.1，确认继续吗？');
      } else if (kind === 'select') {
        result = await ctx.ui.select('选一个部署目标', ['staging', 'production', 'preview']);
      } else if (kind === 'input') {
        result = await ctx.ui.input('给这次发布起个名字', '例如 v2.4.0-rc1');
      }
      appendFileSync(
        OUT,
        JSON.stringify({ kind, hasUI: ctx.hasUI, result: result === undefined ? null : result, type: typeof result }) + '\\n'
      );
    },
  });
}
`;
}

/** Anthropic messages 的假服务：标题生成等辅助请求一律回一句短文本 */
async function startProvider() {
  const requests = [];
  const server = createHttpServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      requests.push(req.url);
      if ((req.url ?? '').includes('/v1/models')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'fake-model-1' }] }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      send('message_start', {
        type: 'message_start',
        message: {
          id: 'msg_fake',
          type: 'message',
          role: 'assistant',
          model: 'fake-model-1',
          content: [],
          stop_reason: null,
          usage: { input_tokens: 1, output_tokens: 1 },
        },
      });
      send('content_block_start', {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'text', text: '' },
      });
      send('content_block_delta', {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text: '扩展提问验收' },
      });
      send('content_block_stop', { type: 'content_block_stop', index: 0 });
      send('message_delta', {
        type: 'message_delta',
        delta: { stop_reason: 'end_turn' },
        usage: { output_tokens: 1 },
      });
      send('message_stop', { type: 'message_stop' });
      res.end();
    });
  });
  const port = await freePort();
  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
  return { server, port, requests };
}

function writeSettings(userData, providerPort) {
  mkdirSync(userData, { recursive: true });
  const state = {
    providers: [
      {
        id: 'pv-A',
        name: 'Provider A',
        api: 'anthropic-messages',
        apiKey: 'sk-fake-A',
        baseUrl: `http://127.0.0.1:${providerPort}`,
        enabled: true,
        models: [{ id: 'fake-model-1' }],
      },
    ],
    defaultModel: { providerId: 'pv-A', modelId: 'fake-model-1' },
    onboarded: true,
    theme: 'light',
    language: 'zh-CN',
  };
  writeFileSync(
    path.join(userData, 'settings.json'),
    JSON.stringify({ 'enso-settings': { state, version: 18 } })
  );
}

function readResults(file) {
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

const NO_MOTION = `(() => {
  if (document.getElementById('pr723-no-motion')) return true;
  const style = document.createElement('style');
  style.id = 'pr723-no-motion';
  style.textContent = '*,*::before,*::after{animation:none!important;transition:none!important;caret-color:transparent!important}';
  document.head.appendChild(style);
  return true;
})()`;

const ASK_STATE = `(() => {
  const ask = document.querySelector('[data-enso="ask"]');
  if (!ask) return null;
  return {
    text: ask.innerText,
    buttons: [...ask.querySelectorAll('button')].map((b) => (b.innerText || '').trim()).filter(Boolean),
    input: ask.querySelector('input') ? { placeholder: ask.querySelector('input').placeholder } : null,
    cancel: Boolean(ask.querySelector('[data-enso="ask-cancel"]')),
  };
})()`;

async function sendProbe(cdp, conversationId, projectPath, kind) {
  const error = await cdp.eval(`(async () => {
    const S = window.__stores.sessions.getState();
    return await S.send(${JSON.stringify(`/probe ${kind}`)}, { providerId: 'pv-A', modelId: 'fake-model-1', cwd: ${JSON.stringify(projectPath)} }, undefined, ${JSON.stringify(conversationId)});
  })()`);
  if (error) throw new Error(`发送 /probe ${kind} 失败：${error}`);
}

async function waitAsk(cdp, label) {
  return waitFor(
    async () => {
      const state = await cdp.eval(ASK_STATE);
      return state && state.buttons.length > 0 ? state : null;
    },
    { timeout: 60_000, interval: 250, label: `${label} 卡片出现` }
  );
}

async function waitAskGone(cdp, label) {
  await waitFor(async () => (await cdp.eval(ASK_STATE)) === null, {
    timeout: 15_000,
    label: `${label} 卡片撤掉`,
  });
}

async function clickAskButton(cdp, text) {
  const ok = await cdp.eval(`(() => {
    const ask = document.querySelector('[data-enso="ask"]');
    const button = ask && [...ask.querySelectorAll('button')].find((b) => (b.innerText || '').split('\\n').map((line) => line.trim()).includes(${JSON.stringify(text)}));
    if (!button) return false;
    button.click();
    return true;
  })()`);
  if (!ok) throw new Error(`卡片上没有按钮「${text}」`);
}

async function waitResult(file, count, label) {
  return waitFor(
    () => {
      const results = readResults(file);
      return results.length >= count ? results[count - 1] : null;
    },
    { timeout: 20_000, label: `${label} 扩展收到返回值` }
  );
}

async function shootAsk(cdp, file) {
  await cdp.eval(NO_MOTION);
  await sleep(300);
  const size = await cdp.eval('({ w: window.innerWidth, h: window.innerHeight })');
  const png = await shoot(cdp, file, { width: size.w, height: size.h });
  log(`截图 ${file} ${png.width}x${png.height}`);
}

async function main() {
  if (!path.isAbsolute(PREFIX)) throw new Error('--out-prefix 必须是绝对路径');
  // 跑生产构建：本机负载高时 electron-vite dev 冷编译常常超过硬超时
  if (!existsSync(path.join(ROOT, 'out/renderer/index.html'))) {
    throw new Error('先 pnpm build（验收跑生产构建 out/）');
  }
  artDir = mkdtempSync('/tmp/enso-extension-ui-');
  const userData = path.join(artDir, 'user-data');
  const projectPath = path.join(artDir, 'project');
  const resultsFile = path.join(artDir, 'results.jsonl');
  mkdirSync(projectPath, { recursive: true });
  writeFileSync(path.join(projectPath, 'README.md'), 'extension ui verify\n');
  const provider = await startProvider();
  providerServer = provider.server;
  writeSettings(userData, provider.port);
  const extensionsDir = path.join(userData, 'agent', 'pi-agent', 'extensions');
  mkdirSync(extensionsDir, { recursive: true });
  writeFileSync(path.join(extensionsDir, 'pr723-probe.ts'), extensionSource(resultsFile));

  const cdpPort = await reserveCdpPort();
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
    { timeout: 120_000, interval: 500, label: '隔离 CDP 页面' }
  );

  const cdp = await waitForStablePage(cdpPort);
  try {
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1280,
      height: 800,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await cdp.eval(NO_MOTION);
    const conversationId = await cdp.eval(`(async () => {
      const S = () => window.__stores.sessions.getState();
      const SET = () => window.__stores.settings.getState();
      SET().setState?.({ language: 'zh-CN' });
      const project = await SET().addProject(${JSON.stringify(projectPath)});
      const id = await S().newConversation(project.id);
      S().selectConversation(id);
      return id;
    })()`);
    assert.ok(conversationId, '建会话');
    log(`会话 ${conversationId}`);

    // 1. confirm：Yes/No 两个按钮 + 取消，没有输入框；点「是」→ true
    await sendProbe(cdp, conversationId, projectPath, 'confirm');
    const confirm = await waitAsk(cdp, 'confirm');
    log(`confirm 卡片 ${JSON.stringify(confirm)}`);
    assert.ok(confirm.text.includes('部署到生产环境？') && confirm.text.includes('v2.3.1'));
    assert.ok(
      confirm.buttons.some((b) => b.includes('是')) && confirm.buttons.some((b) => b.includes('否'))
    );
    assert.equal(confirm.input, null, 'confirm 卡片没有输入框');
    assert.ok(confirm.cancel, 'confirm 卡片有取消');
    await shootAsk(cdp, `${PREFIX}confirm.png`);
    await clickAskButton(cdp, '是');
    const r1 = await waitResult(resultsFile, 1, 'confirm');
    log(`confirm → ${JSON.stringify(r1)}`);
    assert.deepEqual(r1, { kind: 'confirm', hasUI: true, result: true, type: 'boolean' });
    await waitAskGone(cdp, 'confirm');

    // 2. select：三个选项 + 取消；点 production → 'production'
    await sendProbe(cdp, conversationId, projectPath, 'select');
    const select = await waitAsk(cdp, 'select');
    log(`select 卡片 ${JSON.stringify(select)}`);
    for (const option of ['staging', 'production', 'preview']) {
      assert.ok(
        select.buttons.some((b) => b.includes(option)),
        `select 有选项 ${option}`
      );
    }
    assert.equal(select.input, null, 'select 卡片没有输入框');
    assert.ok(select.cancel, 'select 卡片有取消');
    await shootAsk(cdp, `${PREFIX}select.png`);
    await clickAskButton(cdp, 'production');
    const r2 = await waitResult(resultsFile, 2, 'select');
    log(`select → ${JSON.stringify(r2)}`);
    assert.deepEqual(r2, { kind: 'select', hasUI: true, result: 'production', type: 'string' });
    await waitAskGone(cdp, 'select');

    // 3. input：输入框带扩展的 placeholder + 取消；打字回车 → 原样文本（含首尾空格）
    await sendProbe(cdp, conversationId, projectPath, 'input');
    const input = await waitAsk(cdp, 'input');
    log(`input 卡片 ${JSON.stringify(input)}`);
    assert.equal(input.input?.placeholder, '例如 v2.4.0-rc1');
    assert.ok(input.cancel, 'input 卡片有取消');
    const typed = ' v2.4.0 春季版 ';
    await cdp.eval(
      `(() => { document.querySelector('[data-enso="ask"] input').focus(); return true; })()`
    );
    await cdp.send('Input.insertText', { text: typed });
    await sleep(200);
    await shootAsk(cdp, `${PREFIX}input.png`);
    await cdp.send('Input.dispatchKeyEvent', {
      type: 'keyDown',
      key: 'Enter',
      code: 'Enter',
      windowsVirtualKeyCode: 13,
    });
    await cdp.send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key: 'Enter',
      code: 'Enter',
      windowsVirtualKeyCode: 13,
    });
    const r3 = await waitResult(resultsFile, 3, 'input');
    log(`input → ${JSON.stringify(r3)}`);
    assert.deepEqual(r3, { kind: 'input', hasUI: true, result: typed, type: 'string' });
    await waitAskGone(cdp, 'input');

    // 4. confirm 点「取消」→ false
    await sendProbe(cdp, conversationId, projectPath, 'confirm-cancel');
    await waitAsk(cdp, 'confirm-cancel');
    await clickAskButton(cdp, '取消');
    const r4 = await waitResult(resultsFile, 4, 'confirm-cancel');
    log(`confirm 取消 → ${JSON.stringify(r4)}`);
    assert.deepEqual(r4, { kind: 'confirm-cancel', hasUI: true, result: false, type: 'boolean' });
    await waitAskGone(cdp, 'confirm-cancel');

    log(`假服务收到请求 ${provider.requests.length} 个`);
    log('PASS');
  } finally {
    cdp.close();
  }
}

function startDev(userData, cdpPort) {
  const stock = createRequire(path.join(ROOT, 'package.json'))('electron');
  // LSUIElement 克隆在某些沙箱里起不来（sandbox_extension 报 Operation not permitted），--stock-electron 改用原版
  const electron = argv.includes('--stock-electron') ? stock : uiElementElectron(stock);
  const clean = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^(ENSO_|ELECTRON_)/.test(key))
  );
  const child = spawn(electron, [ROOT], {
    cwd: ROOT,
    detached: true,
    env: {
      ...clean,
      ENSO_USER_DATA_DIR: userData,
      ENSO_CDP_PORT: String(cdpPort),
      ENSO_VERIFY: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const logPath = path.join(artDir, 'dev.log');
  const chunks = [];
  const collect = (buf) => {
    chunks.push(buf);
    if (chunks.length > 200) chunks.shift();
  };
  child.stdout.on('data', collect);
  child.stderr.on('data', collect);
  child.on('exit', () => {
    try {
      writeFileSync(logPath, Buffer.concat(chunks));
    } catch {
      // 目录可能已经删了
    }
  });
  children.push(child);
  return child;
}

async function cleanup() {
  providerServer?.close();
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
  void finish(1);
});

setTimeout(() => {
  console.error(`超过 ${HARD_TIMEOUT_MS / 1000}s 硬超时`);
  void finish(124);
}, HARD_TIMEOUT_MS).unref();

main()
  .then(() => finish(0))
  .catch((error) => {
    console.error(error);
    return finish(1);
  });
