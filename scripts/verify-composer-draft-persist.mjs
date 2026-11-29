#!/usr/bin/env node
// 输入框草稿按会话持久化的真机验证。
//   VITE_ENSO_EXPOSE_STORES=1 pnpm build && (cd packages/phone && pnpm build) \
//     && node scripts/verify-composer-draft-persist.mjs [--shot /tmp/x.png] [--no-pwa] [--plain-electron]
// 隔离 userData 的桌面实例（ENSO_VERIFY=1，模型是 scripts/fake-provider-issue-27.mjs）：
//   1. 两个会话各输入一段草稿（不发送），重载窗口后各自恢复、互不串；
//   2. SIGTERM 正常退出再用同一份 userData 启动，两段草稿仍在，截图；
//   3. 会话一发送，模型收到后重载：会话一输入框为空、localStorage 条目已删，会话二不受影响；
//   4. 本地 relay-go 配对无头浏览器（/desk 完整模式），PWA 里写一段草稿，刷新页面后恢复。
// 3 分钟硬超时；结束时杀掉子进程并删掉隔离目录。退出码：全过 0，否则 1。

import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { uiElementElectron } from './verify-electron.mjs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const shotArg = process.argv.indexOf('--shot');
const SHOT = shotArg > 0 ? process.argv[shotArg + 1] : '/tmp/composer-draft-restored.png';
const PWA = !process.argv.includes('--no-pwa');
// 受限沙箱里 LSUIElement 克隆可能被拒（sandbox_extension_issue_file_to_process）：退回原版 Electron
const PLAIN_ELECTRON = process.argv.includes('--plain-electron');
const OUT = mkdtempSync(path.join(os.tmpdir(), 'enso-draft-persist-'));
const USER_DATA = path.join(OUT, 'userData');
const PROJ = path.join(OUT, 'proj');
const KEEP = process.env.KEEP_OUT === '1';
mkdirSync(USER_DATA, { recursive: true });
mkdirSync(PROJ, { recursive: true });

const DRAFT_ONE = 'alpha 会话一的草稿';
const DRAFT_TWO = 'beta 会话二的草稿';
const DRAFT_PWA = 'gamma 手机上的草稿';
const PREFIX = 'enso-composer-draft:';

const children = new Set();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const START = Date.now();
const log = (line) => console.log(`+${((Date.now() - START) / 1000).toFixed(1)}s ${line}`);
const results = [];
const check = (ok, label, detail) => {
  results.push({ ok: Boolean(ok), label });
  console.log(
    `${ok ? 'PASS' : 'FAIL'} ${label}${!ok && detail !== undefined ? ` —— ${JSON.stringify(detail)}` : ''}`
  );
};

function shutdown(code) {
  for (const child of children) {
    try {
      child.kill('SIGKILL');
    } catch {}
  }
  if (KEEP) console.log(`kept ${OUT}`);
  else rmSync(OUT, { recursive: true, force: true });
  process.exit(code);
}

const hardTimeout = setTimeout(() => {
  console.error('hard timeout (180s)');
  shutdown(1);
}, 180_000);
hardTimeout.unref();

async function waitFor(fn, { timeout = 30_000, interval = 300, label = 'condition' } = {}) {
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
  throw new Error(
    `timeout waiting for ${label}${last instanceof Error ? `: ${last.message}` : last ? `: ${JSON.stringify(last).slice(0, 300)}` : ''}`
  );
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
      ws.onerror = () => reject(new Error(`ws open failed ${wsUrl}`));
    });
    return new Cdp(ws);
  }

  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    ws.onmessage = (event) => {
      const message = JSON.parse(event.data);
      // /desk 的离开守卫在刷新时弹 beforeunload 确认：替用户点「离开」
      if (message.method === 'Page.javascriptDialogOpening') {
        this.send('Page.handleJavaScriptDialog', { accept: true }).catch(() => {});
        return;
      }
      const done = message.id && this.pending.get(message.id);
      if (!done) return;
      this.pending.delete(message.id);
      done(message);
    };
  }

  send(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = ++this.id;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`cdp ${method} timeout`));
      }, 20_000);
      this.pending.set(id, (message) => {
        clearTimeout(timer);
        if (message.error) reject(new Error(`${method}: ${message.error.message}`));
        else resolve(message.result);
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
        result.exceptionDetails.exception?.description ?? JSON.stringify(result.exceptionDetails)
      );
    }
    return result.result?.value;
  }

  close() {
    this.ws.close();
  }
}

/** 桌面直接是 document；PWA 的远程渲染端在 iframe.main 里 */
const FRAME_DOC = `(document.querySelector('iframe.main')?.contentDocument ?? document)`;
const EDITOR = `[data-enso="composer"] [contenteditable="true"]`;

function frame(cdp, source) {
  return cdp.eval(`(async () => {
    const doc = ${FRAME_DOC};
    const view = doc.defaultView;
    if (!view) return { error: 'no view' };
    return await (async () => { ${source} })();
  })()`);
}

const editorText = (cdp) =>
  frame(cdp, `return doc.querySelector(${JSON.stringify(EDITOR)})?.textContent ?? null;`);
const storedDraft = (cdp, id) =>
  frame(cdp, `return view.localStorage.getItem(${JSON.stringify(PREFIX + id)});`);

async function typeInto(cdp, text) {
  const focused = await frame(
    cdp,
    `const editor = doc.querySelector(${JSON.stringify(EDITOR)}); editor?.focus(); return !!editor;`
  );
  if (focused !== true) throw new Error('composer missing');
  await cdp.send('Input.insertText', { text });
  await sleep(150);
}

async function pressEnter(cdp) {
  await cdp.send('Input.dispatchKeyEvent', {
    type: 'keyDown',
    key: 'Enter',
    code: 'Enter',
    text: '\r',
    windowsVirtualKeyCode: 13,
  });
  await cdp.send('Input.dispatchKeyEvent', {
    type: 'keyUp',
    key: 'Enter',
    code: 'Enter',
    windowsVirtualKeyCode: 13,
  });
}

function prepareProject() {
  writeFileSync(path.join(PROJ, 'README.md'), 'draft persist target\n');
  const git = (args) => {
    const result = spawnSync('git', args, { cwd: PROJ, encoding: 'utf8' });
    if (result.status !== 0) throw new Error(`git ${args.join(' ')} ${result.stderr}`);
  };
  git(['init', '-q']);
  git(['add', '-A']);
  git(['-c', 'user.email=a@b', '-c', 'user.name=t', 'commit', '-qm', 'init']);
}

function writeSettings(providerPort) {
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
    language: 'zh',
    theme: 'light',
    projects: [{ id: randomUUID(), name: 'draft-persist', path: PROJ }],
  };
  writeFileSync(
    path.join(USER_DATA, 'settings.json'),
    JSON.stringify({ 'enso-settings': { state, version: 18 } })
  );
}

async function startProvider() {
  const port = await freePort();
  const fd = openSync(path.join(OUT, 'provider.log'), 'a');
  const child = spawn(process.execPath, [path.join(ROOT, 'scripts/fake-provider-issue-27.mjs')], {
    env: { ...process.env, FAKE_PROVIDER_PORT: String(port) },
    stdio: ['ignore', fd, fd],
  });
  children.add(child);
  await waitFor(async () => (await fetch(`http://127.0.0.1:${port}/__requests`)).ok, {
    label: 'fake provider',
  });
  return {
    port,
    async userTexts() {
      const { requests } = await (await fetch(`http://127.0.0.1:${port}/__requests`)).json();
      return requests.map((r) => r.lastUserText);
    },
  };
}

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** 隔离 userData 的桌面实例（ENSO_VERIFY：不进 Dock、窗口不弹出），返回主进程与主窗口 CDP */
async function launchDesktop(label) {
  const cdpPort = await freePort();
  const stock = createRequire(path.join(ROOT, 'package.json'))('electron');
  const electron = PLAIN_ELECTRON ? stock : uiElementElectron(stock);
  const clean = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^(ENSO_|ELECTRON_)/.test(key))
  );
  const fd = openSync(path.join(OUT, `desktop-${label}.log`), 'a');
  const child = spawn(electron, ['.'], {
    cwd: ROOT,
    env: {
      ...clean,
      ENSO_USER_DATA_DIR: USER_DATA,
      ENSO_CDP_PORT: String(cdpPort),
      ENSO_VERIFY: '1',
    },
    stdio: ['ignore', fd, fd],
  });
  children.add(child);
  const target = await waitFor(
    async () => {
      const list = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json();
      return list.find((t) => t.type === 'page' && /\/renderer\/index\.html/.test(t.url));
    },
    { timeout: 60_000, label: 'desktop main window' }
  );
  const cdp = await Cdp.open(target.webSocketDebuggerUrl);
  await cdp.send('Runtime.enable');
  await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true });
  await waitWorkbench(cdp);
  return { child, cdp };
}

async function waitWorkbench(cdp) {
  await waitFor(
    () =>
      cdp.eval(
        `document.readyState === 'complete' && !!document.querySelector('[data-enso="workbench"]') && !!window.__stores?.sessions`
      ),
    { timeout: 40_000, label: 'desktop workbench (build with VITE_ENSO_EXPOSE_STORES=1)' }
  );
}

/** SIGTERM 给 Electron 主进程：走应用自己的退出，Chromium 把 localStorage 落盘 */
async function quitDesktop(instance) {
  instance.cdp.close();
  instance.child.kill('SIGTERM');
  await waitFor(() => !alive(instance.child.pid), { timeout: 60_000, label: 'electron exit' });
  children.delete(instance.child);
}

async function reloadDesktop(cdp) {
  await cdp.send('Page.reload', { ignoreCache: false });
  await sleep(500);
  await waitWorkbench(cdp);
}

/** 切到某个会话，等输入框换成它的内容 */
async function openConversation(cdp, id) {
  await cdp.eval(`window.__stores.sessions.getState().selectConversation(${JSON.stringify(id)})`);
  await waitFor(
    () =>
      cdp.eval(
        `window.__stores.sessions.getState().activeId === ${JSON.stringify(id)} && !!document.querySelector(${JSON.stringify(EDITOR)})`
      ),
    { label: `open ${id}` }
  );
  await sleep(300);
}

async function expectDrafts(cdp, ids, stage) {
  await openConversation(cdp, ids.one);
  const one = await editorText(cdp);
  await openConversation(cdp, ids.two);
  const two = await editorText(cdp);
  check(one === DRAFT_ONE, `${stage}：会话一恢复自己的草稿`, one);
  check(two === DRAFT_TWO, `${stage}：会话二恢复自己的草稿`, two);
}

async function startRelay() {
  const src = path.join(OUT, 'relay-src');
  cpSync(path.join(ROOT, 'packages/relay-go'), src, { recursive: true });
  rmSync(path.join(src, 'frontend'), { recursive: true, force: true });
  cpSync(path.join(ROOT, 'packages/phone/dist'), path.join(src, 'frontend'), { recursive: true });
  const bin = path.join(OUT, 'enso-relay');
  execFileSync('go', ['build', '-o', bin, '.'], { cwd: src, stdio: 'ignore', timeout: 90_000 });
  const port = await freePort();
  const fd = openSync(path.join(OUT, 'relay.log'), 'a');
  const child = spawn(
    bin,
    [
      '--listen',
      `127.0.0.1:${port}`,
      '--db',
      path.join(OUT, 'relay.sqlite'),
      '--auto-update=false',
    ],
    { stdio: ['ignore', fd, fd] }
  );
  children.add(child);
  const origin = `http://127.0.0.1:${port}`;
  await waitFor(() => fetch(`${origin}/`).then((r) => r.ok), { label: 'relay' });
  return origin;
}

const HEADLESS_SHELL = path.join(
  os.homedir(),
  'Library/Caches/ms-playwright/chromium_headless_shell-1234/chrome-headless-shell-mac-arm64/chrome-headless-shell'
);

async function launchBrowser() {
  if (!existsSync(HEADLESS_SHELL)) throw new Error(`missing chromium ${HEADLESS_SHELL}`);
  const debugPort = await freePort();
  const userDir = path.join(OUT, 'chrome-pwa');
  mkdirSync(userDir, { recursive: true });
  const fd = openSync(path.join(OUT, 'chromium.log'), 'a');
  const child = spawn(
    HEADLESS_SHELL,
    [
      `--remote-debugging-port=${debugPort}`,
      `--user-data-dir=${userDir}`,
      '--window-size=1280,860',
      '--no-first-run',
      'about:blank',
    ],
    { stdio: ['ignore', fd, fd] }
  );
  children.add(child);
  const pageTarget = await waitFor(
    async () => {
      const list = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json();
      return list.find((t) => t.type === 'page');
    },
    { label: 'chromium' }
  );
  const cdp = await Cdp.open(pageTarget.webSocketDebuggerUrl);
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true });
  // 同机 WebRTC 直连会绕过中继；只走中继，和手机一致
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
    source: 'window.RTCPeerConnection = undefined;',
  });
  return cdp;
}

async function waitRemoteRenderer(cdp) {
  await waitFor(
    () =>
      cdp.eval(
        `!!document.querySelector('iframe.main')?.contentDocument?.querySelector('[data-enso="workbench"]')`
      ),
    { timeout: 40_000, label: 'remote renderer' }
  );
  await waitFor(() => cdp.eval(`!document.querySelector('iframe.snapshot')`), {
    timeout: 40_000,
    label: 'snapshot gone',
  });
}

async function openDesk(cdp, origin, invite) {
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: 390,
    height: 844,
    deviceScaleFactor: 2,
    mobile: true,
  });
  await cdp.send('Page.navigate', { url: `${origin}/?mode=phone` });
  await waitFor(() => cdp.eval('document.readyState === "complete"'), { label: 'index' });
  await cdp.eval(`localStorage.setItem('enso-phone-ui-mode', 'desk'); true`);
  await cdp.send('Page.navigate', { url: `${origin}/?mode=phone` });
  await waitFor(() => cdp.eval(`!!document.querySelector('input')`), { label: 'pair input' });
  await cdp.eval(`(() => {
    const input = document.querySelector('input');
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    setter.call(input, ${JSON.stringify(invite)});
    input.dispatchEvent(new Event('input', { bubbles: true }));
    [...document.querySelectorAll('button')].find((b) => /配对/.test(b.textContent ?? '') && b.offsetParent !== null)?.click();
    return true;
  })()`);
  await waitFor(async () => !!(await cdp.eval('localStorage.getItem("enso-phone-devices")')), {
    label: 'pairing',
  });
  await cdp.eval(`localStorage.setItem('enso-phone-ui-mode', 'desk'); true`);
  await cdp.send('Page.navigate', { url: `${origin}/` });
  await waitFor(async () => (await cdp.eval('location.pathname')).startsWith('/desk'), {
    label: 'redirect to /desk',
  });
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: 1280,
    height: 860,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await waitRemoteRenderer(cdp);
}

/** PWA 侧栏里按标题点开会话 */
async function openRemoteConversation(cdp, title) {
  await waitFor(
    () =>
      frame(
        cdp,
        `const row = [...doc.querySelectorAll('[data-enso="session-row"]')].find((el) => el.textContent?.includes(${JSON.stringify(title)}));
        if (!row) return false;
        row.click();
        return true;`
      ),
    { label: `PWA row ${title}`, timeout: 20_000 }
  );
  await waitFor(() => frame(cdp, `return !!doc.querySelector(${JSON.stringify(EDITOR)});`), {
    label: 'PWA composer',
  });
  await sleep(500);
}

async function main() {
  console.log(`out ${OUT}`);
  prepareProject();
  const provider = await startProvider();
  writeSettings(provider.port);

  let desktop = await launchDesktop('first');
  log('desktop ready');
  const ids = await desktop.cdp.eval(`(async () => {
    const settings = window.__stores.settings.getState();
    const project =
      settings.projects.find((p) => p.path === ${JSON.stringify(PROJ)}) ??
      (await settings.addProject(${JSON.stringify(PROJ)}));
    const sessions = window.__stores.sessions.getState();
    const one = await sessions.newConversation(project.id);
    window.__stores.sessions.getState().renameConversation(one, '草稿会话一');
    const two = await window.__stores.sessions.getState().newConversation(project.id);
    window.__stores.sessions.getState().renameConversation(two, '草稿会话二');
    return { one, two, project: project.id };
  })()`);
  if (!ids?.one || !ids?.two) throw new Error(`newConversation ${JSON.stringify(ids)}`);
  log(`conversations ${ids.one} ${ids.two}`);

  await openConversation(desktop.cdp, ids.one);
  await typeInto(desktop.cdp, DRAFT_ONE);
  await openConversation(desktop.cdp, ids.two);
  check((await editorText(desktop.cdp)) === '', '切到会话二时输入框是空的，会话一的草稿没带过来');
  await typeInto(desktop.cdp, DRAFT_TWO);
  const rawOne = await storedDraft(desktop.cdp, ids.one);
  const rawTwo = await storedDraft(desktop.cdp, ids.two);
  check(
    rawOne?.includes(DRAFT_ONE) && !rawOne.includes(DRAFT_TWO),
    '输入即写进 localStorage，会话一的键只有会话一的草稿',
    rawOne
  );
  check(
    rawTwo?.includes(DRAFT_TWO) && !rawTwo.includes(DRAFT_ONE),
    '会话二的键只有会话二的草稿',
    rawTwo
  );

  // 1. 重载窗口
  await reloadDesktop(desktop.cdp);
  log('reloaded');
  await expectDrafts(desktop.cdp, ids, '重载后');

  // 2. 正常退出再启动
  await quitDesktop(desktop);
  log('desktop quit');
  desktop = await launchDesktop('second');
  log('desktop relaunched');
  await expectDrafts(desktop.cdp, ids, '重启后');
  await openConversation(desktop.cdp, ids.one);
  await desktop.cdp.eval(`(() => {
    const style = document.createElement('style');
    style.textContent = '*,*::before,*::after{animation:none!important;transition:none!important;caret-color:transparent!important}';
    document.head.appendChild(style);
    return true;
  })()`);
  await sleep(400);
  const shot = await desktop.cdp.send('Page.captureScreenshot', { format: 'png' });
  writeFileSync(SHOT, Buffer.from(shot.data, 'base64'));
  log(`screenshot → ${SHOT}`);

  // 3. 发送后重载
  await typeInto(desktop.cdp, '');
  await pressEnter(desktop.cdp);
  await waitFor(async () => (await provider.userTexts()).some((t) => t.includes(DRAFT_ONE)), {
    label: 'draft one reached provider',
  });
  check(true, '会话一的草稿发给了模型');
  check((await storedDraft(desktop.cdp, ids.one)) === null, '发送后会话一的 localStorage 条目已删');
  await reloadDesktop(desktop.cdp);
  await openConversation(desktop.cdp, ids.one);
  check((await editorText(desktop.cdp)) === '', '发送后重载，会话一输入框为空，已发内容没被恢复');
  await openConversation(desktop.cdp, ids.two);
  check((await editorText(desktop.cdp)) === DRAFT_TWO, '发送后重载，会话二的草稿不受影响');

  // 性能：9 万字草稿里逐字输入，量每次按键的同步耗时，再把 localStorage 写换成空操作对照
  const perfId = await desktop.cdp.eval(
    `window.__stores.sessions.getState().newConversation(${JSON.stringify(ids.project)})`
  );
  await openConversation(desktop.cdp, perfId);
  await typeInto(desktop.cdp, '长'.repeat(90_000));
  const perf = await desktop.cdp.eval(`(() => {
    const editor = document.querySelector(${JSON.stringify(EDITOR)});
    editor.focus();
    const sel = getSelection();
    sel.selectAllChildren(editor);
    sel.collapseToEnd();
    const run = () => {
      const start = performance.now();
      for (let i = 0; i < 40; i++) document.execCommand('insertText', false, 'x');
      return (performance.now() - start) / 40;
    };
    const withStorage = run();
    const setItem = Storage.prototype.setItem;
    Storage.prototype.setItem = function () {};
    const withoutStorage = run();
    Storage.prototype.setItem = setItem;
    const stored = localStorage.getItem(${JSON.stringify(PREFIX)} + ${JSON.stringify(perfId)});
    return { withStorage, withoutStorage, storedChars: stored?.length ?? 0 };
  })()`);
  log(
    `perf 90k-char draft: ${perf.withStorage.toFixed(2)} ms/key with storage, ${perf.withoutStorage.toFixed(2)} ms/key without; stored ${perf.storedChars} chars`
  );
  // 基线是编辑器自己遍历 9 万字的开销（与本功能无关）；这里只看草稿落盘多出来的那部分
  check(
    perf.withStorage - perf.withoutStorage < 2,
    '9 万字草稿里每次按键的 localStorage 写入多花不到 2ms',
    perf
  );
  await desktop.cdp.eval(`(() => {
    const editor = document.querySelector(${JSON.stringify(EDITOR)});
    editor.focus();
    getSelection().selectAllChildren(editor);
    document.execCommand('delete');
    return true;
  })()`);

  // 4. PWA 刷新
  if (PWA) {
    const origin = await startRelay();
    await desktop.cdp.eval(`window.electronAPI.pair.setRelayUrl(${JSON.stringify(origin)})`);
    const pairing = await desktop.cdp.eval('window.electronAPI.pair.start()');
    if (!pairing?.ok || !pairing.inviteUri)
      throw new Error(`pair.start ${JSON.stringify(pairing)}`);
    const pwa = await launchBrowser();
    await openDesk(pwa, origin, pairing.inviteUri);
    log('PWA ready');
    await openRemoteConversation(pwa, '草稿会话二');
    const before = await editorText(pwa);
    check(before === '', 'PWA 的草稿存在本机浏览器里，不带桌面那份', before);
    await typeInto(pwa, DRAFT_PWA);
    check((await storedDraft(pwa, ids.two))?.includes(DRAFT_PWA), 'PWA 输入写进本机 localStorage');
    await pwa.send('Page.reload', { ignoreCache: false });
    await sleep(1000);
    await waitRemoteRenderer(pwa);
    log('PWA reloaded');
    await openRemoteConversation(pwa, '草稿会话二');
    const after = await editorText(pwa);
    check(after === DRAFT_PWA, 'PWA 刷新后恢复草稿', after);
    await openRemoteConversation(pwa, '草稿会话一');
    check((await editorText(pwa)) === '', 'PWA 里会话一没串进会话二的草稿');
    await openConversation(desktop.cdp, ids.two);
    check((await editorText(desktop.cdp)) === DRAFT_TWO, 'PWA 写草稿不影响桌面同一会话的草稿');
    pwa.close();
  }
  await quitDesktop(desktop);
}

process.on('SIGINT', () => shutdown(130));
main()
  .then(() => {
    const failed = results.filter((entry) => !entry.ok);
    console.log(`\n${results.length - failed.length}/${results.length} passed`);
    shutdown(failed.length === 0 ? 0 : 1);
  })
  .catch((error) => {
    console.error(error instanceof Error ? error.stack : error);
    shutdown(2);
  });
