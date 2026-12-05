// 背景图 + 透明度下打开设置页，工作区（尤其右侧面板）不能透上来。隔离 dev 实例（ENSO_VERIFY=1、临时 userData），
// 先建会话并打开右侧面板，明暗两套主题各截一张，并探测设置层底下工作区是否仍在绘制。不发模型请求，不碰真实 userData。
//
//   node scripts/verify-settings-bg-bleed.mjs [--root <repo>] [--out-prefix /tmp/settings-bg-bleed-] [--keep]
//
// 截图：<prefix><theme>.png。工作区仍在绘制时非零退出。整体 3 分钟硬超时。

import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import path from 'node:path';
import { deflateSync } from 'node:zlib';
import { uiElementElectron } from './verify-electron.mjs';
import { mergeOwnedPids, ownedProcessGroups } from './verify-secretary-isolation.mjs';

const argv = process.argv.slice(2);
const KEEP = argv.includes('--keep');
const ROOT = path.resolve(flag('--root') ?? path.resolve(import.meta.dirname, '..'));
const PREFIX = flag('--out-prefix') ?? '/tmp/settings-bg-bleed-';
const HARD_TIMEOUT_MS = 180_000;
const THEMES = ['light', 'dark'];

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

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function listProcesses() {
  const listed = spawnSync('ps', ['-ax', '-o', 'pid=,ppid=,pgid='], { encoding: 'utf8' });
  if (listed.status !== 0) return [];
  const processes = [];
  for (const line of listed.stdout.split('\n')) {
    const [pid, ppid, pgid] = line.trim().split(/\s+/).map(Number);
    if (pid && ppid && pgid) processes.push({ pid, ppid, pgid });
  }
  return processes;
}

function signalOwned(signal) {
  const processes = listProcesses();
  const roots = children.flatMap((child) => (Number.isInteger(child.pid) ? [child.pid] : []));
  const owned = mergeOwnedPids(trackedPids, processes, roots);
  trackedPids.length = 0;
  trackedPids.push(...owned);
  const selfGroup = processes.find((proc) => proc.pid === process.pid)?.pgid;
  for (const pgid of ownedProcessGroups(processes, owned)) {
    if (pgid === selfGroup) continue;
    try {
      process.kill(-pgid, signal);
    } catch {}
  }
  for (const pid of owned) {
    if (pid === process.pid) continue;
    try {
      process.kill(pid, signal);
    } catch {}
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
  }

  send(method, params = {}, timeout = 30_000) {
    return new Promise((resolve, reject) => {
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
      throw new Error(result.exceptionDetails.exception?.description ?? 'evaluate 失败');
    }
    return result.result?.value;
  }

  close() {
    this.ws.close();
  }
}

/** 高对比度斜向渐变 PNG：侧栏文字叠在上面一眼能看出来 */
function writeWallpaper(file) {
  const size = 256;
  const raw = Buffer.alloc((size * 3 + 1) * size);
  for (let y = 0; y < size; y += 1) {
    const row = y * (size * 3 + 1);
    for (let x = 0; x < size; x += 1) {
      const at = row + 1 + x * 3;
      raw[at] = (x * 255) / size;
      raw[at + 1] = 90;
      raw[at + 2] = (y * 255) / size;
    }
  }
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([len, body, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header[8] = 8;
  header[9] = 2;
  writeFileSync(
    file,
    Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      chunk('IHDR', header),
      chunk('IDAT', deflateSync(raw)),
      chunk('IEND', Buffer.alloc(0)),
    ])
  );
}

function crc32(buf) {
  let crc = ~0;
  for (const byte of buf) {
    crc ^= byte;
    for (let k = 0; k < 8; k += 1) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return ~crc >>> 0;
}

function writeFakeSettings(userData, wallpaper) {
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
    theme: 'light',
    language: 'zh-CN',
    backgroundImageEnabled: true,
    backgroundSourceType: 'file',
    backgroundImagePath: wallpaper,
    backgroundOpacity: 0.6,
    backgroundMask: 0.3,
  };
  writeFileSync(
    path.join(userData, 'settings.json'),
    JSON.stringify({ 'enso-settings': { state, version: 18 } })
  );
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
  await cdp.send('Runtime.enable');
  await cdp.send('Page.enable');
  // 验收窗口从不显示：开焦点模拟，页面才按可见且聚焦运行（否则 rAF 与 WAAPI 停摆）
  await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true });
  return cdp;
}

async function waitForStablePage(port) {
  let page = null;
  let targetId = null;
  let streak = 0;
  let lastState = null;
  return waitFor(
    async () => {
      const target = await pageTarget(port);
      lastState = { target: Boolean(target) };
      if (!target) return null;
      if (!page || target.id !== targetId) {
        page?.close();
        page = await connectPage(port);
        targetId = target.id;
        streak = 0;
      }
      const ready = await page.eval(`(() => Boolean(
        window.__stores?.settings?.getState &&
        window.__stores?.settingsView?.open &&
        document.readyState === 'complete' &&
        document.querySelector('[data-enso="workbench"]')
      ))()`);
      streak = ready === true ? streak + 1 : 0;
      lastState = { ready, url: target.url };
      return streak >= 3 ? page : null;
    },
    { timeout: 100_000, interval: 400, label: 'renderer 就绪' }
  ).catch((error) => {
    throw new Error(`${error.message} ${JSON.stringify(lastState)}`);
  });
}

/**
 * 设置层底下工作区里仍在绘制的元素：visibility 可见、自身与祖先不透明度 > 0、有尺寸，
 * 且有文字或自身铺了不透明度 > 0 的底色。右侧面板单独统计。
 */
const PROBE = `(() => {
  const workbench = document.querySelector('[data-enso="workbench"]');
  const settings = document.querySelector('[data-enso="settings-view"]');
  const wallpaper = document.querySelector('[data-slot="background-media"]');
  const side = document.querySelector('[data-enso="side-panel"]');
  /** 命中该元素、声明了 visibility 的样式规则（含 @layer 内层） */
  const visibilityRules = (node) => {
    const found = [];
    const walk = (rules) => {
      for (const rule of rules) {
        if (rule.cssRules) walk(rule.cssRules);
        if (!rule.selectorText || !rule.style?.visibility) continue;
        try {
          if (node.matches(rule.selectorText)) found.push(rule.selectorText + ' → ' + rule.style.visibility);
        } catch {}
      }
    };
    for (const sheet of document.styleSheets) {
      try {
        walk(sheet.cssRules);
      } catch {}
    }
    const inline = node.style.visibility;
    return inline ? [...found, 'inline → ' + inline] : found;
  };
  const painted = [];
  for (const el of workbench?.querySelectorAll('*') ?? []) {
    const style = getComputedStyle(el);
    if (style.visibility !== 'visible' || style.display === 'none') continue;
    const text = [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim());
    const bg = style.backgroundColor;
    const filled = bg && bg !== 'transparent' && !/(\\/ 0\\)|, 0\\))$/.test(bg);
    if (!text && !filled) continue;
    let alpha = 1;
    for (let node = el; node && node !== document.body; node = node.parentElement) {
      alpha *= Number(getComputedStyle(node).opacity);
    }
    if (alpha <= 0) continue;
    const rect = el.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) continue;
    // 祖先链上第一个把 visibility 改回 visible 的元素：工作区整层 hidden 本该一路继承下来
    let reopened = null;
    for (let node = el; node && node !== workbench; node = node.parentElement) {
      const parent = node.parentElement;
      if (parent && getComputedStyle(parent).visibility === 'hidden') {
        reopened = {
          tag: node.tagName,
          cls: String(node.className).slice(0, 80),
          rules: visibilityRules(node),
        };
        break;
      }
    }
    painted.push({
      side: Boolean(side?.contains(el)),
      what: text ? el.textContent.trim().slice(0, 24) : bg,
      cls: String(el.className).slice(0, 60),
      reopened,
    });
  }
  const sideRect = side?.getBoundingClientRect();
  return JSON.stringify({
    settingsOpen: Boolean(settings),
    workbenchVisibility: workbench ? getComputedStyle(workbench).visibility : null,
    wallpaper: Boolean(wallpaper),
    bgImageClass: document.documentElement.classList.contains('bg-image-enabled'),
    dark: document.documentElement.classList.contains('dark'),
    sideWidth: sideRect ? Math.round(sideRect.width) : 0,
    paintedCount: painted.length,
    sidePainted: painted.filter((p) => p.side).slice(0, 8),
    otherPainted: painted.filter((p) => !p.side).slice(0, 8),
  });
})()`;

async function bootSession(cdp, projectPath) {
  const raw = await cdp.eval(`(async () => {
    const settings = window.__stores.settings;
    const sessions = window.__stores.sessions;
    const side = window.__stores.sidePanel;
    settings.setState({ titleSummaryEnabled: false, secretaryEnabled: false });
    const project = await settings.getState().addProject(${JSON.stringify(projectPath)});
    const id = await sessions.getState().newConversation(project.id);
    if (!id) return 'newConversation 返回空';
    side.setState((state) => ({
      fullscreen: false,
      uiByConversation: {
        ...state.uiByConversation,
        [id]: { ...(state.uiByConversation[id] ?? {}), open: true, width: 420 },
      },
    }));
    return 'ok';
  })()`);
  if (raw !== 'ok') throw new Error(`建会话失败: ${raw}`);
  await waitFor(
    () =>
      cdp.eval(
        `(document.querySelector('[data-enso="side-panel"]')?.getBoundingClientRect().width ?? 0) > 200`
      ),
    { timeout: 15_000, label: '右侧面板展开' }
  );
}

async function shoot(cdp, file) {
  const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' });
  writeFileSync(file, Buffer.from(data, 'base64'));
}

function startDev(userData, cdpPort) {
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
      ENSO_VERIFY: '1',
      ELECTRON_EXEC_PATH: electron,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const chunks = [];
  const collect = (buf) => {
    chunks.push(buf);
    if (chunks.length > 200) chunks.shift();
  };
  child.stdout.on('data', collect);
  child.stderr.on('data', collect);
  child.on('exit', () => {
    try {
      writeFileSync(path.join(artDir, 'dev.log'), Buffer.concat(chunks));
    } catch {}
  });
  children.push(child);
}

async function main() {
  if (!path.isAbsolute(PREFIX)) throw new Error('--out-prefix 必须是绝对路径');
  artDir = mkdtempSync('/tmp/enso-settings-bg-bleed-');
  const userData = path.join(artDir, 'user-data');
  const wallpaper = path.join(artDir, 'wallpaper.png');
  const projectPath = path.join(artDir, 'project');
  mkdirSync(projectPath);
  writeFileSync(path.join(projectPath, 'README.md'), '# demo\n');
  writeWallpaper(wallpaper);
  writeFakeSettings(userData, wallpaper);
  let cdpPort = await freePort();
  while (cdpPort === 9222) cdpPort = await freePort();
  console.log(`root ${ROOT}\nuserData ${userData}\ncdp ${cdpPort}`);
  startDev(userData, cdpPort);
  await waitFor(() => pageTarget(cdpPort), { timeout: 100_000, interval: 500, label: 'CDP 页面' });
  const cdp = await waitForStablePage(cdpPort);
  const failures = [];
  try {
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1280,
      height: 800,
      deviceScaleFactor: 1,
      mobile: false,
    });
    // 关 CSS 过渡/动画；工作区↔设置的 WAAPI 切换只有 180ms，照真实路径跑完后再测稳态
    await cdp.eval(`(() => {
      const style = document.createElement('style');
      style.textContent = '*,*::before,*::after{transition:none!important;animation:none!important}';
      document.head.appendChild(style);
    })()`);
    await bootSession(cdp, projectPath);
    await sleep(1500);
    for (const theme of THEMES) {
      await cdp.eval(`(() => {
        window.__stores.settingsView.close();
        window.__stores.settings.getState().setTheme(${JSON.stringify(theme)});
      })()`);
      await sleep(300);
      await cdp.eval('window.__stores.settingsView.open()');
      try {
        await waitFor(
          () => cdp.eval(`Boolean(document.querySelector('[data-enso="settings-nav"]'))`),
          { timeout: 40_000, label: '设置页出现' }
        );
      } catch (error) {
        await shoot(cdp, `${PREFIX}${theme}-timeout.png`);
        throw error;
      }
      await sleep(800);
      const probe = JSON.parse(await cdp.eval(PROBE));
      console.log(`${theme}: ${JSON.stringify(probe)}`);
      const file = `${PREFIX}${theme}.png`;
      await shoot(cdp, file);
      console.log(`  ${file}`);
      if (!probe.bgImageClass || !probe.wallpaper) failures.push(`${theme}: 背景图没生效`);
      if (probe.sideWidth < 200) failures.push(`${theme}: 右侧面板没打开，复现条件不成立`);
      if (probe.paintedCount > 0)
        failures.push(`${theme}: 设置页下工作区仍绘制 ${probe.paintedCount} 处`);
    }
    // 回归：关掉设置页后右侧面板内容照常显示
    await cdp.eval('window.__stores.settingsView.close()');
    await sleep(800);
    const sideShown = await cdp.eval(`(() => {
      const view = document.querySelector('[data-enso="side-panel"] .dv-view.visible');
      return view ? getComputedStyle(view).visibility : 'missing';
    })()`);
    console.log(`settings closed: side panel view ${sideShown}`);
    if (sideShown !== 'visible') failures.push(`关闭设置页后右侧面板视图 ${sideShown}`);
  } finally {
    cdp.close();
  }
  if (failures.length) throw new Error(failures.join('\n'));
  console.log('PASS');
}

async function cleanup() {
  signalOwned('SIGTERM');
  await sleep(800);
  signalOwned('SIGKILL');
  if (!artDir) return;
  if (KEEP) console.log(`保留 ${artDir}`);
  else rmSync(artDir, { recursive: true, force: true });
}

let finishing = null;
function finish(code) {
  finishing ??= cleanup()
    .catch((error) => console.error(error))
    .finally(() => process.exit(code));
  return finishing;
}

setTimeout(() => {
  console.error(`硬超时 ${HARD_TIMEOUT_MS}ms`);
  void finish(124);
}, HARD_TIMEOUT_MS).unref();
process.on('SIGINT', () => void finish(130));
process.on('SIGTERM', () => void finish(143));
if (!existsSync(path.join(ROOT, 'node_modules/.bin/electron-vite'))) {
  console.error('缺少 node_modules');
  process.exit(1);
}
main()
  .then(() => finish(0))
  .catch((error) => {
    console.error(error);
    return finish(1);
  });
