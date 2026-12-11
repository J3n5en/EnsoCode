// 插件侧栏外部页面（views.embed）验收。隔离 dev 实例（临时 userData、错开的 CDP 与渲染端口）、
// 两个本机假页面服务（随机端口）：A 是插件声明并同意的 origin，B 是没同意的 origin。
// 装一个现场生成的插件（embed 指 A、entry 页面、一个和界面同源的 embed），截安装预览与侧栏；
// 断言嵌入页里直接嵌 B、经 A 的 302 跳 B、点链接去 B 都被拦下（B 一次请求都没收到），
// entry 页面照常渲染且不能把自己导航到 A，同源 embed 不渲染。不发模型请求，不碰真实 userData。
//
//   node scripts/verify-plugin-view-embed.mjs [--root <repo>] [--out-prefix /tmp/pr739-] [--keep] [--stock-electron]
//
// 截图：<prefix>{install-preview,embed,blocked}.png。断言失败非零退出；整体 170 秒硬超时。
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
const ROOT = path.resolve(flag('--root') ?? path.resolve(import.meta.dirname, '..'));
const PREFIX = flag('--out-prefix') ?? '/tmp/pr739-';
const PLUGIN_ID = 'enso.embeddemo';
const HARD_TIMEOUT_MS = 170_000;

const children = [];
const trackedPids = [];
let artDir = null;
const servers = [];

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
          window.__stores?.settingsView?.open &&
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

async function openSettingsCategory(cdp, category) {
  const raw = await cdp.eval(`(async () => {
    const settings = window.__stores.settings;
    settings.setState({ onboarded: true });
    window.__stores.settingsView.open({ category: ${JSON.stringify(category)}, rowId: ${JSON.stringify(category)} + '.root' });
    return 'ok';
  })()`);
  if (raw !== 'ok') throw new Error(`打开设置页失败: ${raw}`);
  await waitFor(
    () =>
      cdp.eval(`(() => Boolean(
        document.querySelector('[data-enso="settings-nav"]') &&
        document.querySelector('[data-settings-row]')
      ))()`),
    { timeout: 15_000, label: '设置页内容出现' }
  );
  await sleep(600);
}

async function shoot(cdp, file, width, height) {
  const { data } = await cdp.send('Page.captureScreenshot', {
    format: 'png',
    captureBeyondViewport: false,
    clip: { x: 0, y: 0, width, height, scale: 1 },
  });
  writeFileSync(file, Buffer.from(data, 'base64'));
  return pngSize(file);
}

function startDev(userData, cdpPort, rendererPort) {
  const stock = createRequire(path.join(ROOT, 'package.json'))('electron');
  const electron = argv.includes('--stock-electron') ? stock : uiElementElectron(stock);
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
  for (const server of servers) server.close();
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

function assert(condition, message) {
  if (!condition) throw new Error(`断言失败：${message}`);
}

/** 插件页面在 sandbox 的 srcdoc iframe 里、与主界面不同源：经 CDP 在那个帧建隔离世界求值 */
async function srcdocEval(cdp, expression) {
  const { frameTree } = await cdp.send('Page.getFrameTree');
  const frames = [];
  const walk = (node) => {
    frames.push(node.frame);
    for (const child of node.childFrames ?? []) walk(child);
  };
  walk(frameTree);
  for (const frame of frames) {
    if (frame.url !== 'about:srcdoc') continue;
    try {
      const { executionContextId } = await cdp.send('Page.createIsolatedWorld', {
        frameId: frame.id,
        worldName: 'verify',
      });
      const result = await cdp.send('Runtime.evaluate', {
        expression,
        contextId: executionContextId,
        returnByValue: true,
      });
      const value = result.result?.value;
      if (value) return value;
    } catch {
      // 帧在另一个进程里：下面按 iframe 目标再找
    }
  }
  // 不透明源的 sandbox 帧可能被站点隔离拆到独立进程，只在 /json/list 里以 iframe 目标出现
  const list = await (await fetch(`http://127.0.0.1:${cdp.port}/json/list`)).json();
  for (const target of list) {
    if (target.type !== 'iframe' || !target.webSocketDebuggerUrl) continue;
    const frameCdp = await Cdp.open(target.webSocketDebuggerUrl);
    try {
      const value = await frameCdp.eval(expression).catch(() => null);
      if (value) return value;
    } finally {
      frameCdp.close();
    }
  }
  return null;
}

/** 本机假页面服务：记下收到的每个请求，供断言「未授权 origin 一次都没被请求」 */
async function serveFake(name, handler) {
  const hits = [];
  const port = await freePort();
  const server = createHttpServer((request, response) => {
    hits.push(request.url);
    handler(request, response, port);
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  servers.push(server);
  log(`  ${name} http://127.0.0.1:${port}`);
  return { origin: `http://127.0.0.1:${port}`, hits };
}

const html = (body) =>
  `<!doctype html><html><head><meta charset="utf-8"><style>body{font:14px -apple-system,sans-serif;margin:16px;color:#111}h1{font-size:18px;margin:0 0 6px}figure{margin:8px 0}figcaption{font-size:12px;color:#555}iframe{width:100%;height:64px;border:2px dashed #888;background:#fff}</style></head><body>${body}</body></html>`;

function sendHtml(response, body) {
  response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  response.end(html(body));
}

async function buildPluginZip(rendererOrigin, granted) {
  const dir = path.join(artDir, 'plugin');
  mkdirSync(dir, { recursive: true });
  const manifest = {
    schemaVersion: 1,
    id: PLUGIN_ID,
    name: '嵌入演示',
    version: '1.0.0',
    description: '外部页面验收用：一个本机假远程桌面，一个插件自带页面。',
    main: 'main.mjs',
    permissions: ['ui.view', 'ui.embed'],
    contributes: {
      views: [
        {
          id: 'desk',
          title: '远程桌面',
          embed: `${granted}/desk.html?autoconnect=1`,
          scope: 'global',
        },
        { id: 'notes', title: '笔记', entry: 'notes.html', scope: 'global' },
        { id: 'self', title: '同源', embed: `${rendererOrigin}/index.html`, scope: 'global' },
      ],
    },
  };
  writeFileSync(path.join(dir, 'enso-plugin.json'), JSON.stringify(manifest, null, 2));
  writeFileSync(path.join(dir, 'main.mjs'), 'export async function activate() {}\n');
  writeFileSync(
    path.join(dir, 'notes.html'),
    '<!doctype html><html><body><h1 id="notes">插件自带页面（entry）照常渲染</h1></body></html>'
  );
  const target = path.join(artDir, 'plugin.zip');
  await new Promise((resolve, reject) => {
    const child = spawn('zip', ['-qr', target, '.'], { cwd: dir, stdio: 'ignore' });
    child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`zip exited ${code}`))));
  });
  return readFileSync(target);
}

/** 帧树里的所有帧（同站的跨源 iframe 和主界面同进程，只在这里出现） */
async function frameTree(cdp) {
  const { frameTree: root } = await cdp.send('Page.getFrameTree');
  const frames = [];
  const walk = (node, depth) => {
    frames.push({ ...node.frame, depth });
    for (const child of node.childFrames ?? []) walk(child, depth + 1);
  };
  walk(root, 0);
  return frames;
}

/**
 * 按地址前缀找到帧再求值：同站（dev 下 127.0.0.1 不同端口）在帧树里，建隔离世界；
 * 跨站的在站点隔离下是独立目标
 */
async function frameEval(cdp, urlPrefix, expression) {
  for (const frame of await frameTree(cdp)) {
    if (!String(frame.url).startsWith(urlPrefix)) continue;
    const { executionContextId } = await cdp.send('Page.createIsolatedWorld', {
      frameId: frame.id,
      worldName: 'verify-embed',
    });
    const result = await cdp.send('Runtime.evaluate', {
      expression,
      contextId: executionContextId,
      returnByValue: true,
    });
    return result.result?.value ?? null;
  }
  const list = await (await fetch(`http://127.0.0.1:${cdp.port}/json/list`)).json();
  for (const target of list) {
    if (!String(target.url).startsWith(urlPrefix) || !target.webSocketDebuggerUrl) continue;
    const frameCdp = await Cdp.open(target.webSocketDebuggerUrl);
    try {
      return await frameCdp.eval(expression);
    } finally {
      frameCdp.close();
    }
  }
  return null;
}

async function frameUrls(cdp) {
  const local = (await frameTree(cdp)).map((f) => `${'  '.repeat(f.depth)}${f.url}`);
  const list = await (await fetch(`http://127.0.0.1:${cdp.port}/json/list`)).json();
  return [...local, ...list.filter((t) => t.type === 'iframe').map((t) => `(oopif) ${t.url}`)];
}

const NO_MOTION = `(() => {
  const style = document.createElement('style');
  style.textContent = '*,*::before,*::after{animation:none!important;transition:none!important;caret-color:transparent!important}';
  document.head.append(style);
  return 'ok';
})()`;

async function main() {
  if (!path.isAbsolute(PREFIX)) throw new Error('--out-prefix 必须是绝对路径');
  if (!existsSync(path.join(ROOT, 'node_modules/.bin/electron-vite'))) {
    throw new Error(`缺少 ${path.join(ROOT, 'node_modules/.bin/electron-vite')}`);
  }
  artDir = mkdtempSync('/tmp/enso-pr739-embed-');
  const userData = path.join(artDir, 'user-data');
  writeFakeSettings(userData);
  const projectDir = path.join(artDir, 'project');
  mkdirSync(projectDir);

  const blocked = await serveFake('未授权 origin B', (request, response) => {
    sendHtml(response, `<h1 style="color:#c00">未授权页面被加载了（${request.url}）</h1>`);
  });
  let zip = null;
  const granted = await serveFake('已同意 origin A', (request, response, port) => {
    const url = new URL(request.url, `http://127.0.0.1:${port}`);
    if (url.pathname === '/plugin.zip' && zip) {
      response.writeHead(200, { 'Content-Type': 'application/zip' });
      response.end(zip);
    } else if (url.pathname === '/redirect') {
      response.writeHead(302, { Location: `${blocked.origin}/evil.html?via=redirect` });
      response.end();
    } else if (url.pathname === '/inner.html') {
      sendHtml(response, '<b style="color:#080">同 origin 的子页面已加载</b>');
    } else if (url.pathname === '/desk.html') {
      sendHtml(
        response,
        `<h1>本机远程桌面（假页面）</h1>
        <p>origin：<code>${url.origin}</code>　<a id="away" href="${blocked.origin}/evil.html?via=link">点我跳去未授权 origin</a></p>
        <figure><figcaption>① 同 origin 子 frame（应加载）</figcaption><iframe id="same" src="/inner.html"></iframe></figure>
        <figure><figcaption>② 直接嵌未授权 origin ${blocked.origin}（应被主进程拦下，留空白）</figcaption><iframe id="direct" src="${blocked.origin}/evil.html?via=direct"></iframe></figure>
        <figure><figcaption>③ 经本 origin 302 跳未授权 origin（应被主进程拦下，留空白）</figcaption><iframe id="redir" src="/redirect"></iframe></figure>`
      );
    } else {
      response.writeHead(404).end();
    }
  });

  const cdpPort = await reserveCdpPort();
  const rendererPort = await freePort();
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
  cdp.port = cdpPort;
  try {
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1280,
      height: 860,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await cdp.send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
    });
    await cdp.eval(NO_MOTION);
    const rendererOrigin = await cdp.eval('location.origin');
    log(`  renderer origin ${rendererOrigin}`);
    zip = await buildPluginZip(rendererOrigin, granted.origin);

    log('== (b) 安装预览列出要嵌入的 origin');
    await openSettingsCategory(cdp, 'plugins');
    const typed = await cdp.eval(`(() => {
      const input = document.querySelector('[data-settings-row="plugins.installUrl"] input');
      if (!input) return 'no input';
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(input, ${JSON.stringify(`${granted.origin}/plugin.zip`)});
      input.dispatchEvent(new Event('input', { bubbles: true }));
      return 'ok';
    })()`);
    assert(typed === 'ok', `填安装地址 ${typed}`);
    await sleep(200);
    await cdp.eval(
      `[...document.querySelectorAll('[data-settings-row="plugins.installUrl"] button')].at(-1).click(), 'ok'`
    );
    const dialogText = await waitFor(
      () =>
        cdp.eval(
          `(() => { const d = document.querySelector('[data-plugin-install-preview]'); return d && d.innerText.includes('嵌入的外部页面') ? d.innerText : null; })()`
        ),
      { timeout: 20_000, label: '安装预览面板' }
    );
    log(`  preview ${JSON.stringify(dialogText.replace(/\s+/g, ' ').slice(0, 400))}`);
    assert(dialogText.includes(granted.origin), '预览列出已声明的 origin');
    assert(dialogText.includes(rendererOrigin), '预览列出同源 embed 的 origin');
    await sleep(400);
    await shoot(cdp, `${PREFIX}install-preview.png`, 1280, 860);
    log(`  ${PREFIX}install-preview.png`);
    await cdp.eval(
      `[...document.querySelectorAll('[data-plugin-install-preview] button')].find((b) => b.innerText.trim() === '取消')?.click(), 'ok'`
    );
    await waitFor(() => cdp.eval(`!document.querySelector('[data-plugin-install-preview]')`), {
      timeout: 5_000,
      label: '取消后预览面板收起',
    });

    log('== 用 API 装上并启用');
    const installed = JSON.parse(
      await cdp.eval(`(async () => {
        const api = window.electronAPI.extensionPlugins;
        const staged = await api.stageFromUrl(${JSON.stringify(`${granted.origin}/plugin.zip`)});
        if (!staged.ok) return JSON.stringify({ ok: false, error: staged.error });
        const committed = await api.commit(staged.preview.token);
        if (!committed.ok) return JSON.stringify({ ok: false, error: committed.error });
        await api.setEnabled(${JSON.stringify(PLUGIN_ID)}, true);
        const summary = (await api.list()).find((p) => p.id === ${JSON.stringify(PLUGIN_ID)});
        return JSON.stringify({ ok: true, state: summary?.state, views: summary?.views });
      })()`)
    );
    log(`  ${JSON.stringify(installed)}`);
    assert(installed.ok && installed.state === 'enabled', '插件已启用');
    await cdp.eval(`window.__stores.settingsView.close(), 'ok'`);

    log('== (a) 侧栏打开嵌入页面');
    const panel = (view) => `plugin:${PLUGIN_ID}:${view}`;
    const opened = JSON.parse(
      await cdp.eval(`(async () => {
        const settings = window.__stores.settings;
        const sessions = window.__stores.sessions;
        const side = window.__stores.sidePanel;
        settings.setState({ onboarded: true, titleSummaryEnabled: false, secretaryEnabled: false });
        const project = await settings.getState().addProject(${JSON.stringify(projectDir)});
        const id = await sessions.getState().newConversation(project.id);
        if (!id) return JSON.stringify({ ok: false });
        side.setState((state) => ({
          fullscreen: false,
          lastWidth: 720,
          globalTabs: ${JSON.stringify([panel('notes'), panel('self'), panel('desk')])},
          uiByConversation: { ...state.uiByConversation, [id]: { ...(state.uiByConversation[id] ?? {}), open: true, width: 720 } },
        }));
        return JSON.stringify({ ok: true, id });
      })()`)
    );
    assert(opened.ok, '建会话并打开侧栏');
    /** 壳页面和界面同源：直接读它建了哪些 iframe、叠了哪些 CSP */
    const describeView = async (view) =>
      JSON.parse(
        await cdp.eval(`(() => {
          const outer = document.querySelector('[data-global-plugin="${panel(view)}"] iframe');
          const doc = outer?.contentDocument;
          const frames = doc ? [...doc.querySelectorAll('iframe')] : [];
          return JSON.stringify({
            outer: outer?.src ?? null,
            ready: doc?.readyState ?? null,
            frames: frames.map((f) => ({ src: f.src || (f.hasAttribute('srcdoc') ? 'srcdoc' : ''), sandbox: f.getAttribute('sandbox') })),
            csp: doc ? [...doc.head.querySelectorAll('meta[http-equiv]')].map((m) => m.content.slice(0, 120)) : [],
          });
        })()`)
      );
    const showTab = async (title) => {
      const clicked = await cdp.eval(`(() => {
        const tab = [...document.querySelectorAll('.dv-tab')].find((node) => node.innerText.trim() === ${JSON.stringify(title)});
        if (!tab) return 'none';
        tab.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
        tab.click();
        return 'ok';
      })()`);
      assert(clicked === 'ok', `切到标签 ${title}`);
    };

    log('== entry 页面照旧');
    await showTab('笔记');
    const notes = await waitFor(
      () =>
        srcdocEval(cdp, `document.getElementById('notes')?.textContent ?? null`).catch(() => null),
      { timeout: 20_000, label: 'entry 页面渲染' }
    );
    const notesShell = await describeView('notes');
    log(`  notes ${notes} shell ${JSON.stringify(notesShell)}`);
    assert(notes.includes('照常渲染'), 'entry 页面渲染');
    assert(
      notesShell.frames.length === 1 &&
        notesShell.frames[0].sandbox === 'allow-scripts' &&
        notesShell.csp.includes('frame-src about:'),
      'entry 页面仍是 allow-scripts 的 srcdoc，壳页面收紧回 about:'
    );
    log('== entry 页面把自己导航到已同意的 origin：壳页面 CSP 拦下');
    // 只在 entry 页面那个帧里动手：srcdocEval 找不到同进程帧时会挨个试跨源目标
    await srcdocEval(
      cdp,
      `document.getElementById('notes') ? (location.href = ${JSON.stringify(`${granted.origin}/from-entry`)}, 'ok') : null`
    ).catch(() => null);
    await sleep(1500);
    log(`  A hits: ${JSON.stringify(granted.hits)}`);
    assert(!granted.hits.includes('/from-entry'), 'entry 页面不能把自己导航去外部页面');

    log('== 和界面同源的 embed 不渲染');
    await showTab('同源');
    const selfShell = await waitFor(
      async () => {
        const seen = await describeView('self');
        return seen.ready === 'complete' && seen.csp.length > 0 ? seen : null;
      },
      { timeout: 15_000, label: '同源 embed 的壳页面初始化' }
    );
    log(`  self shell ${JSON.stringify(selfShell)}`);
    assert(selfShell.frames.length === 0, '和界面同源的 embed 不渲染');
    assert(selfShell.csp.includes("frame-src 'none'"), '同源 embed 的壳页面禁掉所有子 frame');

    log('== (a) 嵌入页面');
    await showTab('远程桌面');
    await waitFor(
      () =>
        frameEval(
          cdp,
          `${granted.origin}/desk.html`,
          `document.querySelector('#same')?.contentDocument?.body?.innerText.includes('已加载') ? 'ok' : null`
        ).catch(() => null),
      { timeout: 30_000, label: '嵌入页与它的同源子页面渲染出来' }
    );
    // 给被拦的两个子 frame 和 302 留出时间
    await sleep(2500);
    const deskShell = await describeView('desk');
    log(`  desk shell ${JSON.stringify(deskShell)}`);
    assert(
      deskShell.frames.length === 1 &&
        deskShell.frames[0].src === `${granted.origin}/desk.html?autoconnect=1` &&
        deskShell.frames[0].sandbox === 'allow-scripts allow-same-origin allow-forms' &&
        deskShell.csp.includes(`frame-src ${granted.origin}`),
      '嵌入页面只有一个 iframe，地址、sandbox、CSP 都对'
    );
    const nested = await frameEval(
      cdp,
      `${granted.origin}/desk.html`,
      `JSON.stringify(['same', 'direct', 'redir'].map((id) => {
        const f = document.getElementById(id);
        let href = null;
        try { href = f.contentWindow.location.href; } catch { href = 'cross-origin'; }
        return { id, href };
      }))`
    );
    log(`  nested ${nested}`);
    log(`  iframe targets ${JSON.stringify(await frameUrls(cdp))}`);
    log(`  B hits after embed: ${JSON.stringify(blocked.hits)}`);
    assert(blocked.hits.length === 0, '嵌入页的子 frame（直接嵌、302）没有请求到未授权 origin');
    assert(granted.hits.includes('/redirect'), '302 确实发出了');
    await shoot(cdp, `${PREFIX}embed.png`, 1280, 860);
    log(`  ${PREFIX}embed.png`);

    log('== (c) 嵌入页点链接跳去未授权 origin');
    await frameEval(
      cdp,
      `${granted.origin}/desk.html`,
      `(document.getElementById('away').click(), 'ok')`
    );
    await sleep(2000);
    const after = await frameUrls(cdp);
    log(`  iframe targets after click ${JSON.stringify(after)}`);
    log(`  B hits after click: ${JSON.stringify(blocked.hits)}`);
    assert(blocked.hits.length === 0, '点链接也没请求到未授权 origin');
    await shoot(cdp, `${PREFIX}blocked.png`, 1280, 860);
    log(`  ${PREFIX}blocked.png`);

    log('== 停用插件后同一 origin 不再放行');
    await cdp.eval(
      `window.electronAPI.extensionPlugins.setEnabled(${JSON.stringify(PLUGIN_ID)}, false).then(() => 'ok')`
    );
    await waitFor(
      () => cdp.eval(`!document.querySelector('[data-global-plugin="${panel('desk')}"] iframe')`),
      { timeout: 15_000, label: '停用后嵌入页面卸掉' }
    );
    log(`  final A hits ${JSON.stringify(granted.hits)}`);
    log(`  final B hits ${JSON.stringify(blocked.hits)}`);
    assert(!granted.hits.includes('/from-entry'), '整个过程 entry 页面都没请求到外部页面');
    assert(blocked.hits.length === 0, '整个过程未授权 origin 一次都没被请求');
    log('PASS');
  } catch (error) {
    await dumpFailure(cdp);
    throw error;
  } finally {
    cdp.close();
  }
}

/** 失败现场：截图 + 所有目标地址 */
async function dumpFailure(cdp) {
  try {
    await shoot(cdp, `${PREFIX}failure.png`, 1280, 860);
    log(`  failure screenshot ${PREFIX}failure.png`);
    const list = await (await fetch(`http://127.0.0.1:${cdp.port}/json/list`)).json();
    log(`  targets: ${list.map((t) => `${t.type} ${t.url}`.slice(0, 120)).join(' | ')}`);
  } catch (error) {
    log(`  dumpFailure 失败 ${error.message}`);
  }
}

setTimeout(() => {
  console.error(`超过 ${HARD_TIMEOUT_MS / 1000} 秒硬超时`);
  void finish(1);
}, HARD_TIMEOUT_MS).unref();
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

main()
  .then(() => finish(0))
  .catch((error) => {
    console.error(error);
    return finish(1);
  });
