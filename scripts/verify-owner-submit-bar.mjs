// 宿主确认条（enso.submitAsOwner）真机验收。隔离 dev 实例（临时 userData、ENSO_VERIFY=1、错开的 CDP
// 与渲染端口、假模型），装一个现场生成的插件：侧栏页面一打开就调 enso.submitAsOwner。断言：
//   1. 确认条画在宿主 DOM 里、插件 iframe 外面；页面脚本碰不到宿主 DOM；
//   2. 宿主页面里脚本合成的点击（element.click()）不会发送，页面的 Promise 仍在等；
//   3. 浅色、深色各截一张；
//   4. 用 CDP 发真实鼠标点击「发送」（isTrusted）：请求到 Main，普通会话不是秘书会话，被拒并显示原因。
// 不发模型请求，不碰真实 userData。
//
//   node scripts/verify-owner-submit-bar.mjs [--out-prefix /tmp/owner-submit-bar-] [--keep] [--stock-electron]
//
// 截图：<prefix>{light,dark,rejected}.png。断言失败非零退出；整体 180 秒硬超时。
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
const PREFIX = flag('--out-prefix') ?? '/tmp/owner-submit-bar-';
const PLUGIN_ID = 'enso.ownerdemo';
const HARD_TIMEOUT_MS = 180_000;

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

async function waitFor(
  fn,
  { timeout = 30_000, interval = 200, label = 'condition', onTimeout = null } = {}
) {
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
  await onTimeout?.().catch(() => {});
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

async function buildPluginZip() {
  const dir = path.join(artDir, 'plugin');
  mkdirSync(dir, { recursive: true });
  const manifest = {
    schemaVersion: 1,
    id: PLUGIN_ID,
    name: '周报表单',
    version: '1.0.0',
    description: '确认条验收用：页面打开就请求以 owner 身份提交给秘书。',
    main: 'main.mjs',
    permissions: ['ui.view'],
    contributes: {
      views: [{ id: 'form', title: '周报表单', entry: 'form.html', scope: 'global' }],
    },
  };
  writeFileSync(path.join(dir, 'enso-plugin.json'), JSON.stringify(manifest, null, 2));
  writeFileSync(path.join(dir, 'main.mjs'), 'export async function activate() {}\n');
  writeFileSync(
    path.join(dir, 'form.html'),
    `<!doctype html><html><body style="font:13px -apple-system,sans-serif;margin:12px">
<h3 id="form">周报表单</h3><div id="result">pending</div><div id="host">-</div>
<script>
  try { document.getElementById('host').textContent = window.top.document ? 'reachable' : 'none'; }
  catch { document.getElementById('host').textContent = 'blocked'; }
  window.enso
    .submitAsOwner({ formId: 'weekly', summary: '发本周周报（3 项：发布、修复、评审）', payload: { items: ['发布 0.3.15', '修复插件投递来源', '评审 #820'] } })
    .then((r) => { document.getElementById('result').textContent = 'resolved ' + JSON.stringify(r); })
    .catch((e) => { document.getElementById('result').textContent = 'rejected ' + e.message; });
</script></body></html>`
  );
  const target = path.join(artDir, 'plugin.zip');
  await new Promise((resolve, reject) => {
    const child = spawn('zip', ['-qr', target, '.'], { cwd: dir, stdio: 'ignore' });
    child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`zip exited ${code}`))));
  });
  return readFileSync(target);
}

const NO_MOTION = `(() => {
  const style = document.createElement('style');
  style.textContent = '*,*::before,*::after{animation:none!important;transition:none!important;caret-color:transparent!important}';
  document.head.append(style);
  return 'ok';
})()`;

const BAR = `document.querySelector('[role="alertdialog"]')`;

async function setTheme(cdp, theme) {
  await cdp.eval(`(window.__stores.settings.getState().setTheme(${JSON.stringify(theme)}), 'ok')`);
  await waitFor(
    () => cdp.eval(`document.documentElement.classList.contains('dark') === ${theme === 'dark'}`),
    { timeout: 10_000, label: `切到${theme}` }
  );
  await sleep(500);
}

async function main() {
  if (!path.isAbsolute(PREFIX)) throw new Error('--out-prefix 必须是绝对路径');
  if (!existsSync(path.join(ROOT, 'node_modules/.bin/electron-vite'))) {
    throw new Error(`缺少 ${path.join(ROOT, 'node_modules/.bin/electron-vite')}`);
  }
  artDir = mkdtempSync('/tmp/enso-owner-submit-');
  const userData = path.join(artDir, 'user-data');
  writeFakeSettings(userData);
  const projectDir = path.join(artDir, 'project');
  mkdirSync(projectDir);

  const zip = await buildPluginZip();
  const zipPort = await freePort();
  const server = createHttpServer((request, response) => {
    if (request.url === '/plugin.zip') {
      response.writeHead(200, { 'Content-Type': 'application/zip' });
      response.end(zip);
    } else response.writeHead(404).end();
  });
  await new Promise((resolve) => server.listen(zipPort, '127.0.0.1', resolve));
  servers.push(server);
  const zipUrl = `http://127.0.0.1:${zipPort}/plugin.zip`;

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
      height: 800,
      deviceScaleFactor: 2,
      mobile: false,
    });
    await cdp.eval(NO_MOTION);

    log('== 装上并启用插件');
    const installed = JSON.parse(
      await cdp.eval(`(async () => {
        const api = window.electronAPI.extensionPlugins;
        const staged = await api.stageFromUrl(${JSON.stringify(zipUrl)});
        if (!staged.ok) return JSON.stringify({ ok: false, error: staged.error });
        const committed = await api.commit(staged.preview.token);
        if (!committed.ok) return JSON.stringify({ ok: false, error: committed.error });
        await api.setEnabled(${JSON.stringify(PLUGIN_ID)}, true);
        const summary = (await api.list()).find((p) => p.id === ${JSON.stringify(PLUGIN_ID)});
        return JSON.stringify({ ok: true, state: summary?.state });
      })()`)
    );
    log(`  ${JSON.stringify(installed)}`);
    assert(installed.ok && installed.state === 'enabled', '插件已启用');

    log('== 普通会话里打开侧栏页面');
    const panel = `plugin:${PLUGIN_ID}:form`;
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
          lastWidth: 520,
          globalTabs: ${JSON.stringify([panel])},
          uiByConversation: { ...state.uiByConversation, [id]: { ...(state.uiByConversation[id] ?? {}), open: true, width: 520 } },
        }));
        return JSON.stringify({ ok: true, id });
      })()`)
    );
    assert(opened.ok, '建会话并打开侧栏');

    log('== 1. 确认条在宿主 DOM、iframe 外面；页面碰不到宿主 DOM');
    const bar = await waitFor(
      () =>
        cdp.eval(`(() => {
          const bar = ${BAR};
          if (!bar) return null;
          return JSON.stringify({
            text: bar.innerText,
            inHost: bar.ownerDocument === document,
            beforeIframe: Boolean(bar.nextElementSibling && bar.nextElementSibling.tagName === 'IFRAME'),
          });
        })()`),
      { timeout: 40_000, label: '确认条出现' }
    );
    log(`  bar ${bar}`);
    const barInfo = JSON.parse(bar);
    assert(barInfo.inHost && barInfo.beforeIframe, '确认条是宿主 DOM，位于插件 iframe 外面');
    assert(barInfo.text.includes('提交给秘书：发本周周报'), '确认条显示摘要');
    const pageState = () =>
      srcdocEval(
        cdp,
        `document.getElementById('form') ? JSON.stringify({ result: document.getElementById('result').textContent, host: document.getElementById('host').textContent }) : null`
      );
    const initial = JSON.parse(await waitFor(pageState, { timeout: 15_000, label: '页面渲染' }));
    log(`  page ${JSON.stringify(initial)}`);
    assert(initial.host === 'blocked', '插件页面访问 window.top.document 被同源策略拦下');
    assert(initial.result === 'pending', '没点之前页面的 Promise 还在等');

    log('== 2. 宿主页面里脚本合成的点击不发送');
    await cdp.eval(`(() => {
      const send = [...${BAR}.querySelectorAll('button')].find((b) => b.innerText.trim() === '发送');
      send.click();
      send.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      return 'ok';
    })()`);
    await sleep(1200);
    const afterScript = JSON.parse(await pageState());
    log(`  page ${JSON.stringify(afterScript)}`);
    assert(afterScript.result === 'pending', '合成点击后页面仍在等，没有投递');
    assert(await cdp.eval(`Boolean(${BAR})`), '确认条仍在');

    log('== 3. 浅色、深色截图');
    await cdp.eval(
      `([...${BAR}.querySelectorAll('button')].find((b) => b.innerText.trim() === '查看数据').click(), 'ok')`
    );
    await sleep(300);
    for (const theme of ['light', 'dark']) {
      await setTheme(cdp, theme);
      const file = `${PREFIX}${theme}.png`;
      await shoot(cdp, file, 1280, 800);
      log(`  ${file}`);
    }
    await setTheme(cdp, 'light');

    log('== 4. 真实鼠标点击「发送」：到达 Main，普通会话被拒');
    const rect = JSON.parse(
      await cdp.eval(`(() => {
        const send = [...${BAR}.querySelectorAll('button')].find((b) => b.innerText.trim() === '发送');
        const r = send.getBoundingClientRect();
        return JSON.stringify({ x: r.x + r.width / 2, y: r.y + r.height / 2 });
      })()`)
    );
    await cdp.eval(
      `(window.__clicks = [], document.addEventListener('click', (e) => window.__clicks.push({ trusted: e.isTrusted, x: e.clientX, y: e.clientY, tag: e.target.outerHTML.slice(0, 120) }), true), 'ok')`
    );
    log(
      `  click at ${JSON.stringify(rect)} hit ${await cdp.eval(`document.elementFromPoint(${rect.x}, ${rect.y})?.outerHTML.slice(0, 160)`)}`
    );
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: rect.x, y: rect.y });
    for (const type of ['mousePressed', 'mouseReleased'])
      await cdp.send('Input.dispatchMouseEvent', {
        type,
        x: rect.x,
        y: rect.y,
        button: 'left',
        clickCount: 1,
      });
    const rejected = JSON.parse(
      await waitFor(
        async () => {
          const state = JSON.parse(await pageState());
          return state.result.startsWith('rejected') ? JSON.stringify(state) : null;
        },
        {
          timeout: 15_000,
          label: '页面收到 Main 的拒绝',
          onTimeout: async () =>
            log(
              `  clicks ${await cdp.eval('JSON.stringify(window.__clicks)')} bar ${await cdp.eval(`${BAR}?.innerText`)}`
            ),
        }
      )
    );
    log(`  page ${JSON.stringify(rejected)}`);
    assert(rejected.result.includes('只能提交给秘书会话'), 'Main 按会话拒绝：不是秘书会话');
    await waitFor(
      async () => (await cdp.eval(`${BAR}?.innerText ?? ''`)).includes('只能提交给秘书会话'),
      { timeout: 5_000, label: '确认条显示拒绝原因' }
    );
    await shoot(cdp, `${PREFIX}rejected.png`, 1280, 800);
    log(`  ${PREFIX}rejected.png`);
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
