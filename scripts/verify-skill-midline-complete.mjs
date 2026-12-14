#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const OUT = mkdtempSync(path.join(os.tmpdir(), 'enso-skill-midline-'));
const USER_DATA = path.join(OUT, 'userData');
const PROJ = path.join(OUT, 'proj');
const HOME = path.join(OUT, 'home');
const KEEP = process.env.KEEP_OUT === '1';
const SHOT_OPEN = '/tmp/skill-midline-open.png';
const SHOT_ESC = '/tmp/skill-midline-esc.png';
const EDITOR = '[data-enso="composer"] [role="combobox"]';
const PREFIX = '帮我看下 ';
const TAIL = '这段';
mkdirSync(USER_DATA, { recursive: true });
mkdirSync(PROJ, { recursive: true });
mkdirSync(HOME, { recursive: true });

const PRESET_SKILLS = [
  { name: 'sketch', description: '验证用技能 sketch' },
  { name: 'skiff', description: '验证用技能 skiff' },
  { name: 'android-reverse-engineering', description: '验证用技能 android' },
];
const SK_PRESET_NAMES = ['/skill:sketch', '/skill:skiff'];

const children = new Set();
let shuttingDown = false;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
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
  if (shuttingDown) return;
  shuttingDown = true;
  for (const child of children) {
    try {
      child.kill('SIGKILL');
    } catch {}
  }
  if (KEEP) console.log(`kept ${OUT}`);
  else rmSync(OUT, { recursive: true, force: true });
  process.exit(code);
}

for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
  process.on(signal, () => shutdown(1));
}

function resolveOpencapture() {
  const fromEnv = process.env.OPENCAPTURE_BIN;
  if (fromEnv) return fromEnv;
  const root = path.join(
    os.homedir(),
    'Library/Application Support/enso-code/extension-plugins/packages/enso.opencapture'
  );
  let newest = null;
  let entries = [];
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {}
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const bin = path.join(root, entry.name, 'bin', 'run');
    if (!existsSync(bin)) continue;
    const mtimeMs = statSync(bin).mtimeMs;
    if (!newest || mtimeMs > newest.mtimeMs) newest = { bin, mtimeMs };
  }
  if (newest) return newest.bin;
  console.error(`opencapture: no bin/run under ${root}; set OPENCAPTURE_BIN`);
  shutdown(1);
}

const OPENCAPTURE = resolveOpencapture();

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
      if (message.id === undefined) return;
      const job = this.pending.get(message.id);
      if (!job) return;
      this.pending.delete(message.id);
      if (message.error) job.reject(new Error(message.error.message));
      else job.resolve(message.result);
    };
  }

  send(method, params = {}) {
    const id = ++this.id;
    this.ws.send(JSON.stringify({ id, method, params }));
    return new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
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

function prepareProject() {
  writeFileSync(path.join(PROJ, 'README.md'), 'skill midline target\n');
  for (const skill of PRESET_SKILLS) {
    for (const root of [
      path.join(HOME, '.agents', 'skills'),
      path.join(HOME, '.claude', 'skills'),
      path.join(HOME, '.codex', 'skills'),
      path.join(HOME, '.cursor', 'skills'),
      path.join(HOME, '.pi', 'skills'),
      path.join(PROJ, '.agents', 'skills'),
      path.join(PROJ, '.pi', 'skills'),
    ]) {
      const dir = path.join(root, skill.name);
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        path.join(dir, 'SKILL.md'),
        `---\nname: ${skill.name}\ndescription: ${skill.description}\n---\n# ${skill.name}\n`
      );
    }
  }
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
    projectSkills: false,
    loadLocalSkills: true,
    disabledBuiltinSkills: ['builtin:enso-config', 'builtin:enso-plugin'],
    skills: [
      ...PRESET_SKILLS.map((skill) => ({
        id: `sk-${skill.name}`,
        name: skill.name,
        description: skill.description,
        path: path.join(PROJ, '.agents', 'skills', skill.name),
        source: 'verify',
        enabled: true,
      })),
    ],
    projects: [{ id: randomUUID(), name: 'skill-midline', path: PROJ }],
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
  return { port };
}

async function launchDesktop() {
  const cdpPort = await freePort();
  const electron = createRequire(path.join(ROOT, 'package.json'))('electron');
  const clean = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^(ENSO_|ELECTRON_)/.test(key))
  );
  const fd = openSync(path.join(OUT, 'desktop.log'), 'a');
  const child = spawn(electron, ['--use-mock-keychain', '.'], {
    cwd: ROOT,
    env: {
      ...clean,
      ENSO_USER_DATA_DIR: USER_DATA,
      ENSO_CDP_PORT: String(cdpPort),
      ENSO_VERIFY: '1',
      ENSO_VERIFY_SHOW: '1',
      HOME,
      XDG_CONFIG_HOME: path.join(HOME, '.config'),
      XDG_DATA_HOME: path.join(HOME, '.local', 'share'),
      XDG_CACHE_HOME: path.join(HOME, '.cache'),
    },
    stdio: ['ignore', fd, fd],
  });
  children.add(child);
  const target = await waitFor(
    async () => {
      const list = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json();
      return list.find((item) => item.type === 'page' && /\/renderer\/index\.html/.test(item.url));
    },
    { timeout: 60_000, label: 'desktop main window' }
  );
  const cdp = await Cdp.open(target.webSocketDebuggerUrl);
  await cdp.send('Runtime.enable');
  await cdp.send('Page.enable');
  await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true });
  await waitFor(
    () =>
      cdp.eval(
        `document.readyState === 'complete' && !!document.querySelector('[data-enso="workbench"]') && !!window.__stores?.sessions`
      ),
    { timeout: 40_000, label: 'desktop workbench (build with VITE_ENSO_EXPOSE_STORES=1)' }
  );
  return { child, cdp };
}

async function openConversation(cdp, id) {
  await cdp.eval(`window.__stores.sessions.getState().selectConversation(${JSON.stringify(id)})`);
  await waitFor(
    () =>
      cdp.eval(
        `window.__stores.sessions.getState().activeId === ${JSON.stringify(id)} && !!document.querySelector(${JSON.stringify(EDITOR)})`
      ),
    { label: `open ${id}` }
  );
  await sleep(400);
}

async function key(cdp, keyName, code, virtualKeyCode) {
  const base = { key: keyName, code, windowsVirtualKeyCode: virtualKeyCode };
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', ...base });
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
}

async function editorSnapshot(cdp) {
  return cdp.eval(`(() => {
    const editor = document.querySelector(${JSON.stringify(EDITOR)});
    const list = document.querySelector('[role="listbox"]');
    const options = list ? [...list.querySelectorAll('[role="option"]')] : [];
    return {
      text: editor ? (editor.innerText || '').replace(/\\u00a0/g, ' ') : null,
      names: options.map((option) => option.querySelector('span')?.textContent ?? ''),
    };
  })()`);
}

async function placeCaretAfter(cdp, marker) {
  const placed = await cdp.eval(`(() => {
    const editor = document.querySelector(${JSON.stringify(EDITOR)});
    if (!editor) return false;
    const walker = document.createTreeWalker(editor, NodeFilter.SHOW_TEXT);
    const marker = ${JSON.stringify(marker)};
    let node = walker.nextNode();
    while (node) {
      const index = node.textContent.indexOf(marker);
      if (index >= 0) {
        let offset = index + marker.length;
        const next = node.textContent[offset];
        if (next === ' ' || next === '\\u00a0') offset += 1;
        const range = document.createRange();
        range.setStart(node, offset);
        range.collapse(true);
        const selection = getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
        editor.focus();
        return true;
      }
      node = walker.nextNode();
    }
    return false;
  })()`);
  if (placed !== true) throw new Error(`caret not placed after ${marker}`);
}

async function selectText(cdp, marker) {
  const selected = await cdp.eval(`(() => {
    const editor = document.querySelector(${JSON.stringify(EDITOR)});
    if (!editor) return false;
    const walker = document.createTreeWalker(editor, NodeFilter.SHOW_TEXT);
    const marker = ${JSON.stringify(marker)};
    let node = walker.nextNode();
    while (node) {
      const index = node.textContent.indexOf(marker);
      if (index >= 0) {
        const range = document.createRange();
        range.setStart(node, index);
        range.setEnd(node, index + marker.length);
        const selection = getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
        editor.focus();
        return true;
      }
      node = walker.nextNode();
    }
  })()`);
  if (selected !== true) throw new Error(`not selected ${marker}`);
}

async function quietMotion(cdp) {
  await cdp.eval(`(() => {
    const style = document.createElement('style');
    style.textContent = '*,*::before,*::after{animation:none!important;transition:none!important;caret-color:transparent!important}';
    document.head.appendChild(style);
    return true;
  })()`);
  await sleep(200);
}

async function forceCompositorFrame(cdp) {
  await cdp.send('Page.captureScreenshot', { format: 'png' });
  await cdp.eval(
    `new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))`
  );
}

async function screenshot(cdp, windowId, file) {
  await quietMotion(cdp);
  await forceCompositorFrame(cdp);
  const result = spawnSync(
    OPENCAPTURE,
    ['screenshot', '--window', String(windowId), '--cursor', 'hidden', '-o', file, '--json'],
    { encoding: 'utf8', timeout: 20_000 }
  );
  if (result.error || result.status !== 0) {
    throw new Error(
      `opencapture screenshot failed: ${result.stderr || result.stdout || result.error?.message}`
    );
  }
  log(`screenshot → ${file}`);
}

function listCaptureWindows() {
  const result = spawnSync(OPENCAPTURE, ['record', '--list', '--json'], {
    encoding: 'utf8',
    timeout: 20_000,
  });
  if (result.error || result.status !== 0) {
    throw new Error(
      `opencapture list failed: ${result.stderr || result.stdout || result.error?.message}`
    );
  }
  const parsed = JSON.parse(result.stdout);
  if (!Array.isArray(parsed.windows)) throw new Error('opencapture list: missing windows');
  return parsed.windows;
}

function pickNewElectronWindow(before, after) {
  const seen = new Set(before.map((item) => item.id));
  const added = after.filter((item) => item.app === 'Electron' && !seen.has(item.id));
  if (added.length === 0) return null;
  return added.reduce((best, item) => {
    const area = item.width * item.height;
    return area > best.width * best.height ? item : best;
  });
}

async function main() {
  console.log(`out ${OUT}`);
  prepareProject();
  const provider = await startProvider();
  writeSettings(provider.port);
  const windowsBefore = listCaptureWindows();
  const desktop = await launchDesktop();
  const { cdp } = desktop;
  log('desktop ready');
  const windowDeadline = Date.now() + 8_000;
  let windowsAfter = [];
  let verifyWindow = null;
  while (Date.now() < windowDeadline) {
    windowsAfter = listCaptureWindows();
    verifyWindow = pickNewElectronWindow(windowsBefore, windowsAfter);
    if (verifyWindow) break;
    await sleep(300);
  }
  if (!verifyWindow) {
    const seen = new Set(windowsBefore.map((item) => item.id));
    check(
      false,
      'opencapture 找到本次启动的 Electron 窗口',
      windowsAfter
        .filter((item) => !seen.has(item.id))
        .map((item) => ({
          id: item.id,
          app: item.app,
          title: item.title,
          width: item.width,
          height: item.height,
        }))
    );
    throw new Error('opencapture: no new Electron window');
  }
  log(
    `opencapture window id=${verifyWindow.id} app=${verifyWindow.app} ${verifyWindow.width}x${verifyWindow.height}`
  );

  const projectId = await cdp.eval(`(async () => {
    const settings = window.__stores.settings.getState();
    const project =
      settings.projects.find((item) => item.path === ${JSON.stringify(PROJ)}) ??
      (await settings.addProject(${JSON.stringify(PROJ)}));
    return project.id;
  })()`);
  const conversationId = await cdp.eval(
    `window.__stores.sessions.getState().newConversation(${JSON.stringify(projectId)})`
  );
  if (!conversationId) throw new Error('newConversation failed');
  await openConversation(cdp, conversationId);

  const editor = await cdp.eval(
    `(() => { const editor = document.querySelector(${JSON.stringify(EDITOR)}); editor?.focus(); return !!editor; })()`
  );
  if (editor !== true) throw new Error('composer missing');
  await cdp.send('Input.insertText', { text: `${PREFIX}${TAIL}` });
  await sleep(200);
  await placeCaretAfter(cdp, PREFIX);
  await cdp.send('Input.insertText', { text: '/sk' });

  const open = await waitFor(
    async () => {
      const state = await editorSnapshot(cdp);
      return state.names.some((name) => name.includes('/skill:sketch')) ? state : false;
    },
    { timeout: 10_000, label: 'mid-line skill popup' }
  );
  check(
    open.text?.includes(PREFIX.trim()) &&
      open.text.includes('/sk') &&
      open.text.includes(TAIL) &&
      open.names.every((name) => name.startsWith('/skill:')),
    '文本中间弹出技能联想，前后正文还在，列表只有 /skill:',
    open
  );
  check(
    open.names.length === SK_PRESET_NAMES.length &&
      SK_PRESET_NAMES.every((name) => open.names.includes(name)),
    '中间 /sk 的候选只含名字带 sk 的预置技能',
    open.names
  );
  await screenshot(cdp, verifyWindow.id, SHOT_OPEN);

  await key(cdp, 'Escape', 'Escape', 27);
  const closed = await waitFor(
    async () => {
      const state = await editorSnapshot(cdp);
      return state.names.length === 0 ? state : false;
    },
    { timeout: 5_000, label: 'popup closed after Escape' }
  );
  const closedText = (closed.text ?? '').replace(/\s+/g, ' ').trim();
  check(
    closedText === `${PREFIX}/sk${TAIL}`,
    'Esc 后正文正好是「帮我看下 /sk这段」，且没有联想',
    closed
  );
  await screenshot(cdp, verifyWindow.id, SHOT_ESC);
  await placeCaretAfter(cdp, '/sk');
  await cdp.send('Input.insertText', { text: 'e' });
  const stayDeadline = Date.now() + 1_200;
  let typed;
  while (Date.now() < stayDeadline) {
    typed = await editorSnapshot(cdp);
    if (typed.names.length > 0) break;
    await sleep(150);
  }
  check(
    typed.names.length === 0 && typed.text?.includes('/ske') && !typed.text?.includes('/sket'),
    'Esc 后打 e 成 /ske（仍能命中 sketch）也不弹出',
    typed
  );

  await selectText(cdp, '/ske');
  await key(cdp, 'Backspace', 'Backspace', 8);
  const gone = await waitFor(
    async () => {
      const state = await editorSnapshot(cdp);
      const text = (state.text ?? '').replace(/\s+/g, ' ').trim();
      return text === `${PREFIX}${TAIL}` ? state : false;
    },
    { timeout: 5_000, label: 'deleted /ske' }
  );
  check(gone.names.length === 0, '删掉 /ske 后没有联想', gone);
  await placeCaretAfter(cdp, PREFIX);
  await cdp.send('Input.insertText', { text: '/sk' });
  const again = await waitFor(
    async () => {
      const state = await editorSnapshot(cdp);
      return state.names.some((name) => name.includes('/skill:sketch')) ? state : false;
    },
    { timeout: 5_000, label: 'popup returns after retyping /sk' }
  );
  check(
    again.text?.includes('/sk') &&
      again.text?.includes(TAIL) &&
      again.names.includes('/skill:sketch') &&
      again.names.includes('/skill:skiff') &&
      again.names.every((name) => name.startsWith('/skill:')),
    '删掉 /ske 再打 /sk，联想重新出现',
    again
  );

  desktop.cdp.close();
  desktop.child.kill('SIGTERM');
  const failed = results.filter((result) => !result.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  shutdown(failed.length === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error(error);
  shutdown(1);
});
