// 插件设置页验收。隔离 dev 实例（临时 userData、错开的 CDP 与渲染端口）装
// scripts/fixtures/settings-page-plugin，打开它在设置侧栏里的子项并截图；
// 停用后断言入口消失、内容回到插件列表。不发模型请求，不碰真实 userData。
//
//   node scripts/verify-plugin-settings-page.mjs [--root <repo>] [--out-prefix /tmp/plugin-settings-page-] [--keep] [--stock-electron]
//
// 截图：<prefix><case>.png。断言失败非零退出。--keep 保留临时 userData。
// --stock-electron：受限沙箱里拷出来的 UIElement 副本起不来时用原版二进制。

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
const PREFIX = flag('--out-prefix') ?? '/tmp/plugin-settings-page-';
const PLUGIN_ID = 'enso.settingsdemo';
const PAGE_TITLE = '账号登录';

const children = [];
const trackedPids = [];
let artDir = null;
let pluginServer = null;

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
  pluginServer?.close();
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

async function servePluginZip() {
  const source = path.join(ROOT, 'scripts/fixtures/settings-page-plugin');
  const target = path.join(artDir, 'settings-page-plugin.zip');
  await new Promise((resolve, reject) => {
    const child = spawn('zip', ['-qr', target, '.'], { cwd: source, stdio: 'ignore' });
    child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`zip exited ${code}`))));
  });
  const zip = readFileSync(target);
  const port = await freePort();
  pluginServer = createHttpServer((request, response) => {
    if (request.url !== '/settings-page-plugin.zip') {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, { 'Content-Type': 'application/zip' });
    response.end(zip);
  });
  await new Promise((resolve, reject) => {
    pluginServer.once('error', reject);
    pluginServer.listen(port, '127.0.0.1', resolve);
  });
  return `http://127.0.0.1:${port}/settings-page-plugin.zip`;
}

async function installPlugin(cdp, zipUrl) {
  const raw = await cdp.eval(`(async () => {
    const api = window.electronAPI.extensionPlugins;
    const staged = await api.stageFromUrl(${JSON.stringify(zipUrl)});
    if (!staged.ok) return JSON.stringify({ ok: false, step: 'stage', error: staged.error });
    const committed = await api.commit(staged.preview.token);
    if (!committed.ok) return JSON.stringify({ ok: false, step: 'commit', error: committed.error });
    const enabled = await api.setEnabled(${JSON.stringify(PLUGIN_ID)}, true);
    if (enabled && enabled.ok === false) return JSON.stringify({ ok: false, step: 'enable', error: enabled.error });
    const summary = (await api.list()).find((p) => p.id === ${JSON.stringify(PLUGIN_ID)});
    return JSON.stringify({ ok: true, state: summary?.state, settingsPage: summary?.settingsPage ?? null });
  })()`);
  const result = JSON.parse(raw);
  if (!result.ok) throw new Error(`装插件失败 ${raw}`);
  if (result.state !== 'enabled' || result.settingsPage?.title !== PAGE_TITLE)
    throw new Error(`插件摘要不对 ${raw}`);
  log(`  installed ${PLUGIN_ID} settingsPage=${JSON.stringify(result.settingsPage)}`);
}

const NAV_ENTRY = `document.querySelector('[data-enso="settings-plugin-page"][data-plugin-id="${PLUGIN_ID}"]')`;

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

/** 失败现场：截图 + 帧树 + 设置页容器的 DOM，方便判断是没渲染还是够不着 */
async function dumpFailure(cdp) {
  try {
    await shoot(cdp, `${PREFIX}failure.png`, 1280, 860);
    log(`  failure screenshot ${PREFIX}failure.png`);
    const { frameTree } = await cdp.send('Page.getFrameTree');
    const urls = [];
    const walk = (node, depth) => {
      urls.push(`${'  '.repeat(depth)}${node.frame.url}`);
      for (const child of node.childFrames ?? []) walk(child, depth + 1);
    };
    walk(frameTree, 0);
    log(`  frames:\n${urls.join('\n')}`);
    const list = await (await fetch(`http://127.0.0.1:${cdp.port}/json/list`)).json();
    log(`  targets: ${list.map((t) => `${t.type} ${t.url}`.slice(0, 120)).join(' | ')}`);
    const html = await cdp.eval(
      `document.querySelector('[data-enso="plugin-settings-page-view"]')?.outerHTML?.slice(0, 600) ?? '(no view container)'`
    );
    log(`  view: ${html}`);
  } catch (error) {
    log(`  dumpFailure 失败 ${error.message}`);
  }
}

async function main() {
  if (!path.isAbsolute(PREFIX)) throw new Error('--out-prefix 必须是绝对路径');
  if (!existsSync(path.join(ROOT, 'package.json'))) throw new Error(`找不到仓库 ${ROOT}`);
  if (!existsSync(path.join(ROOT, 'node_modules/.bin/electron-vite'))) {
    throw new Error(`缺少 ${path.join(ROOT, 'node_modules/.bin/electron-vite')}`);
  }
  mkdirSync(path.dirname(PREFIX), { recursive: true });
  artDir = mkdtempSync('/tmp/enso-plugin-settings-page-');
  const userData = path.join(artDir, 'user-data');
  writeFakeSettings(userData);

  const cdpPort = await reserveCdpPort();
  const rendererPort = await freePort();
  log(`root ${ROOT}`);
  log(`userData ${userData}`);
  log(`cdp ${cdpPort} renderer ${rendererPort}`);
  const zipUrl = await servePluginZip();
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
    await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true });

    log('== 安装示例插件');
    await installPlugin(cdp, zipUrl);

    log('== 打开插件设置页');
    await openSettingsCategory(cdp, 'plugins');
    await waitFor(() => cdp.eval(`Boolean(${NAV_ENTRY})`), {
      timeout: 15_000,
      label: '侧栏出现插件设置页入口',
    });
    await cdp.eval(`(${NAV_ENTRY}).click(), 'ok'`);
    await waitFor(
      () =>
        srcdocEval(
          cdp,
          `document.body?.innerText.includes('扫码登录') ? document.body.innerText : null`
        ).catch(() => null),
      { timeout: 20_000, label: '插件页面在沙箱里渲染出来' }
    );
    const renderedFile = `${PREFIX}rendered.png`;
    await shoot(cdp, renderedFile, 1280, 860);
    log(`  ${renderedFile}`);
    // 插件 HTML 换掉了 srcdoc 的文档，meta 不一定还在：按行为断言——不透明源，且 CSP 拦网络请求。
    // 不用 eval 判断：CDP 的 Runtime.evaluate 求值期间会临时放开字符串生成代码。
    const isolation = JSON.parse(
      await srcdocEval(
        cdp,
        `new Promise((resolve) => {
          const done = (violated) => resolve(JSON.stringify({ origin: self.origin, violated }));
          document.addEventListener('securitypolicyviolation', (event) => done(event.violatedDirective), { once: true });
          fetch('http://127.0.0.1:9/csp-probe').catch(() => {});
          setTimeout(() => done(null), 3000);
        })`
      )
    );
    log(`  inner isolation ${JSON.stringify(isolation)}`);
    assert(isolation.origin === 'null', '内层页面是不透明源');
    assert(
      typeof isolation.violated === 'string' &&
        /^(connect-src|default-src)/.test(isolation.violated),
      '内层页面受宿主 CSP 约束（网络请求被拦）'
    );
    const page = await cdp.eval(`(() => {
      const content = document.querySelector('[data-enso="settings-content"]');
      const outer = content.querySelector('[data-enso="plugin-settings-page-view"] iframe');
      const inner = outer?.contentDocument?.querySelector('iframe');
      return JSON.stringify({
        text: content.innerText,
        outerTitle: outer?.title ?? null,
        innerSandbox: inner?.getAttribute('sandbox') ?? null,
        navActive: (${NAV_ENTRY}).className.includes('shadow-xs'),
      });
    })()`);
    const seen = JSON.parse(page);
    log(`  ${JSON.stringify({ ...seen, text: seen.text.slice(0, 160) })}`);
    assert(seen.text.includes('访问令牌') && seen.text.includes('区域'), '配置项表单在页面里');
    assert(seen.outerTitle === PAGE_TITLE, 'iframe 标题是设置页标题');
    assert(seen.innerSandbox === 'allow-scripts', '内层 iframe 只有 allow-scripts');
    assert(seen.navActive, '侧栏子项处于选中态');

    log('== 页面里调本插件方法');
    await srcdocEval(cdp, `(document.getElementById('login')?.click(), 'ok')`);
    const called = await waitFor(
      () =>
        srcdocEval(
          cdp,
          `(document.getElementById('status')?.textContent ?? '').startsWith('已登录') ? document.getElementById('status').textContent : null`
        ).catch(() => null),
      { timeout: 10_000, label: 'enso.call 回到页面' }
    );
    log(`  status ${called}`);
    const file = `${PREFIX}page.png`;
    await shoot(cdp, file, 1280, 860);
    log(`  ${file}`);

    log('== 停用插件');
    await cdp.eval(
      `window.electronAPI.extensionPlugins.setEnabled(${JSON.stringify(PLUGIN_ID)}, false).then(() => 'ok')`
    );
    await waitFor(() => cdp.eval(`!${NAV_ENTRY}`), { timeout: 15_000, label: '入口消失' });
    await waitFor(
      () =>
        cdp.eval(
          `!document.querySelector('[data-enso="plugin-settings-page-view"]') && Boolean(document.querySelector('[data-plugin-id="${PLUGIN_ID}"]'))`
        ),
      { timeout: 15_000, label: '内容回到插件列表' }
    );
    await sleep(400);
    const disabledFile = `${PREFIX}disabled.png`;
    await shoot(cdp, disabledFile, 1280, 860);
    log(`  ${disabledFile}`);

    log('== 卸载插件');
    await cdp.eval(
      `window.electronAPI.extensionPlugins.uninstall(${JSON.stringify(PLUGIN_ID)}).then(() => 'ok')`
    );
    await waitFor(
      () =>
        cdp.eval(
          `(async () => !(await window.electronAPI.extensionPlugins.list()).some((p) => p.id === ${JSON.stringify(PLUGIN_ID)}) && !${NAV_ENTRY})()`
        ),
      { timeout: 15_000, label: '卸载后入口不在' }
    );
    log('PASS');
  } catch (error) {
    await dumpFailure(cdp);
    throw error;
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
  void finish(1);
});

main()
  .then(() => finish(0))
  .catch((error) => {
    console.error(error);
    return finish(1);
  });
