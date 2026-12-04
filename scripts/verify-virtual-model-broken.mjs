// 虚拟模型失效标记验收。隔离 dev 实例（隔离 userData + ENSO_VERIFY=1 + 假服务商数据），
// 截图 1：设置页里主模型/快模型/备用失效的虚拟模型标出「模型不可用，请另选」；
// 截图 2：删除服务商确认弹窗列出受影响的虚拟模型。不发真实模型请求，不碰真实 userData。
//
//   node scripts/verify-virtual-model-broken.mjs [--root <repo>] [--out-prefix /tmp/virtual-model-broken-] [--keep]
//
// 截图：<prefix><case>.png。断言失败非零退出。--keep 保留临时 userData。3 分钟硬超时。

import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import path from 'node:path';
import { mergeOwnedPids, ownedProcessGroups } from './verify-secretary-isolation.mjs';

const argv = process.argv.slice(2);
const KEEP = argv.includes('--keep');
const ROOT = path.resolve(flag('--root') ?? path.resolve(import.meta.dirname, '..'));
const PREFIX = flag('--out-prefix') ?? '/tmp/virtual-model-broken-';

// 3 分钟硬超时：卡死也直接收尸退出
const HARD_TIMEOUT = setTimeout(() => {
  console.error('硬超时 180s，强制退出');
  process.exit(2);
}, 180_000);
HARD_TIMEOUT.unref?.();

const children = [];
const trackedPids = [];
let artDir = null;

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
        name: '供应商甲',
        api: 'anthropic-messages',
        apiKey: 'sk-fake-A',
        baseUrl: 'http://127.0.0.1:9',
        enabled: true,
        models: [
          { id: 'fake-model-1' },
          { id: 'fake-model-2' },
          { id: 'fake-fast' },
        ],
      },
    ],
    defaultModel: { providerId: 'pv-A', modelId: 'fake-model-1' },
    virtualModels: [
      {
        id: 'vm-broken',
        name: 'Broken Auto',
        enabled: true,
        primary: { providerId: 'pv-gone', modelId: 'removed-model' },
        fast: { providerId: 'pv-A', modelId: 'no-such-model' },
        fallbacks: [{ providerId: 'pv-A', modelId: 'gone-fallback' }],
      },
      {
        id: 'vm-healthy',
        name: 'Healthy Auto',
        enabled: true,
        primary: { providerId: 'pv-A', modelId: 'fake-model-1' },
        fast: { providerId: 'pv-A', modelId: 'fake-fast' },
        fallbacks: [{ providerId: 'pv-A', modelId: 'fake-model-2' }],
      },
    ],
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

function startDev(userData, cdpPort) {
  // 只用 CDP 截图，不需要 LSUIElement 克隆：直接给 electron 二进制，省掉一次 258MB 的
  // app 克隆（克隆残留会导致 ELECTRON_EXEC_PATH 指向不存在的可执行文件，Electron 静默起不来）
  const electron = createRequire(path.join(ROOT, 'package.json'))('electron');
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

async function main() {
  if (!path.isAbsolute(PREFIX)) throw new Error('--out-prefix 必须是绝对路径');
  if (!existsSync(path.join(ROOT, 'package.json'))) throw new Error(`找不到仓库 ${ROOT}`);
  if (!existsSync(path.join(ROOT, 'node_modules/.bin/electron-vite'))) {
    throw new Error(`缺少 ${path.join(ROOT, 'node_modules/.bin/electron-vite')}`);
  }
  mkdirSync(path.dirname(PREFIX), { recursive: true });
  artDir = mkdtempSync('/tmp/enso-settings-search-');
  const userData = path.join(artDir, 'user-data');
  writeFakeSettings(userData);

  // electron-vite dev 固定占 5173：被别的实例占着时渲染进程起不来，直接判失败而不是干等
  const busy = listenPids(5173);
  if (busy.length > 0) throw new Error(`5173 已被占用（pid ${busy.join(',')}），先停掉其他 dev 实例`);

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
    { timeout: 120_000, interval: 500, label: '隔离 CDP 页面' }
  );

  const cdp = await waitForStablePage(cdpPort);
  try {
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1280,
      height: 860,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true });
    // 关动画，截图稳定
    await cdp.eval(`(() => {
      const style = document.createElement('style');
      style.textContent = '*,*::before,*::after{animation:none!important;transition:none!important;caret-color:transparent!important}';
      document.head.appendChild(style);
      return 'ok';
    })()`);

    const failures = [];
    const scrollTo = async (selector) => {
      const found = await cdp.eval(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return false;
        el.scrollIntoView({ block: 'center' });
        return true;
      })()`);
      if (!found) throw new Error(`找不到 ${selector}`);
      await sleep(300);
    };
    const countText = (needle) =>
      cdp.eval(`(() => (document.body.innerText.match(/${needle}/g) || []).length)()`);

    // ── 场景 1：设置页虚拟模型卡片的失效标记 ─────────────────────
    await openSettingsCategory(cdp, 'providers');
    await scrollTo('[data-settings-row="providers.virtual-models"]');
    await sleep(500);
    const noteCount = await countText('模型不可用，请另选');
    log(`失效标记出现 ${noteCount} 次`);
    if (noteCount < 3) failures.push(`设置页失效标记应至少 3 处（主/快/备用），实际 ${noteCount}`);
    const file1 = `${PREFIX}settings.png`;
    await shoot(cdp, file1, 1280, 860);
    log(`  ${file1}`);

    // ── 场景 2：删除服务商确认弹窗列出受影响虚拟模型 ─────────────
    // 供应商行按「编辑服务商」按钮锁定：虚拟模型卡片的 picker 里也显示服务商名，
    // 只按文本找会先命中虚拟模型卡片
    const findRowJs = `(() => {
      const rows = [...document.querySelectorAll('[data-slot="settings-expandable"]')];
      return rows.find((el) =>
        el.textContent.includes('供应商甲') &&
        [...el.querySelectorAll('button[aria-label]')].some((b) =>
          /编辑服务商|Edit Provider/.test(b.getAttribute('aria-label') || '')
        )
      ) ?? null;
    })()`;
    const clickedExpand = await cdp.eval(`(() => {
      const row = ${findRowJs};
      if (!row) return 'no-row';
      const expander = row.querySelector('button[aria-expanded]');
      if (!expander) return 'no-expander';
      if (expander.getAttribute('aria-expanded') !== 'true') expander.click();
      return 'ok';
    })()`);
    if (clickedExpand !== 'ok') throw new Error(`展开供应商行失败: ${clickedExpand}`);
    await sleep(400);
    const clickedRemove = await cdp.eval(`(() => {
      const row = ${findRowJs};
      if (!row) return 'no-row';
      const buttons = [...row.querySelectorAll('button[aria-label]')];
      // 供应商行的移除按钮是 icon-only，aria-label 是「移除/Remove」（区别于卡片里的「删除/Delete」）
      const remove = buttons.find((b) => /^(移除|Remove)$/.test((b.getAttribute('aria-label') || '').trim()));
      if (!remove) return JSON.stringify({ error: 'no-remove', labels: buttons.map((b) => b.getAttribute('aria-label')) });
      remove.click();
      return JSON.stringify({
        ok: true,
        clicked: remove.getAttribute('aria-label'),
        disabled: remove.disabled,
        labels: buttons.map((b) => b.getAttribute('aria-label')),
      });
    })()`);
    const removeProbe = JSON.parse(clickedRemove);
    if (!removeProbe.ok) throw new Error(`点删除按钮失败: ${clickedRemove}`);
    log(`点中「${removeProbe.clicked}」disabled=${removeProbe.disabled}；行内按钮: ${removeProbe.labels.join(' | ')}`);
    await waitFor(
      () => cdp.eval(`(() => Boolean(document.querySelector('[data-slot="alert-dialog-popup"]')))()`),
      { timeout: 10_000, label: '删除确认弹窗出现' }
    ).catch(async (error) => {
      const diag = await cdp.eval(`(() => JSON.stringify({
        slots: [...new Set([...document.querySelectorAll('[data-slot]')].map((el) => el.getAttribute('data-slot')))],
        text: document.body.innerText.slice(0, 700),
      }))()`);
      console.error(`诊断: ${diag}`);
      throw error;
    });
    const dialogText = await cdp.eval(`(() => {
      const el = document.querySelector('[data-slot="alert-dialog-popup"]');
      return el ? el.textContent : '';
    })()`);
    log(`弹窗文案: ${dialogText.slice(0, 200)}`);
    if (!dialogText.includes('Broken Auto')) failures.push('弹窗未列出受影响虚拟模型 Broken Auto');
    if (!dialogText.includes('Healthy Auto')) failures.push('弹窗未列出受影响虚拟模型 Healthy Auto');
    if (!dialogText.includes('保持原样')) failures.push('弹窗缺少「配置保持原样」说明');
    const file2 = `${PREFIX}remove-confirm.png`;
    await shoot(cdp, file2, 1280, 860);
    log(`  ${file2}`);
    // 关掉弹窗，绝不能真删
    await cdp.eval(`(() => {
      const popup = document.querySelector('[data-slot="alert-dialog-popup"]');
      const cancel = popup && [...popup.querySelectorAll('button')].find((b) => !/移除|删除|Remove/.test(b.textContent));
      if (cancel) cancel.click();
      return 'ok';
    })()`);
    await sleep(300);
    const stillThere = await cdp.eval(`(() => document.body.innerText.includes('供应商甲'))()`);
    if (!stillThere) failures.push('供应商甲不应被删除，但页面上找不到了');

    if (failures.length > 0) {
      for (const failure of failures) console.error(`FAIL ${failure}`);
      throw new Error(`${failures.length} 条断言失败`);
    }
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
