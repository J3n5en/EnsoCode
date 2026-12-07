#!/usr/bin/env node
// $ 技能补全弹窗的真机验证：候选不再截断到 10 条、限高内部滚动、键盘上下选择把当前项滚进可视区。
//   VITE_ENSO_EXPOSE_STORES=1 pnpm build && node scripts/verify-skill-completion-scroll.mjs [--plain-electron]
// 隔离 userData 的桌面实例（ENSO_VERIFY=1 + scripts/fake-provider-issue-27.mjs），设置里预置 30 个技能，
// 判定 30 条全出现、列表有内滚动、按 20 次 ↓ 后选中项在可视区内；没有匹配时弹窗不出现。
// 3 分钟硬超时；结束时杀掉子进程并删掉隔离目录。退出码：全过 0，否则 1。

import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, openSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { uiElementElectron } from './verify-electron.mjs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const PLAIN_ELECTRON = process.argv.includes('--plain-electron');
const OUT = mkdtempSync(path.join(os.tmpdir(), 'enso-skill-scroll-'));
const USER_DATA = path.join(OUT, 'userData');
const PROJ = path.join(OUT, 'proj');
const KEEP = process.env.KEEP_OUT === '1';
mkdirSync(USER_DATA, { recursive: true });
mkdirSync(PROJ, { recursive: true });

const SKILL_COUNT = 30;
const SHOT_WIDE = '/tmp/skill-completion-wide.png';
const SHOT_SCROLLED = '/tmp/skill-completion-scrolled.png';
const SHOT_NARROW = '/tmp/skill-completion-narrow.png';
const EDITOR = `[data-enso="composer"] [contenteditable="true"]`;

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
  writeFileSync(path.join(PROJ, 'README.md'), 'skill completion target\n');
  const git = (args) => {
    const result = spawnSync('git', args, { cwd: PROJ, encoding: 'utf8' });
    if (result.status !== 0) throw new Error(`git ${args.join(' ')} ${result.stderr}`);
  };
  git(['init', '-q']);
  git(['add', '-A']);
  git(['-c', 'user.email=a@b', '-c', 'user.name=t', 'commit', '-qm', 'init']);
}

function writeSettings(providerPort) {
  const skills = Array.from({ length: SKILL_COUNT }, (_, i) => {
    const name = `skill-${String(i + 1).padStart(2, '0')}`;
    return {
      id: `sk-${name}`,
      name,
      description: `验证用技能 ${name}`,
      path: path.join(PROJ, '.agents/skills', name),
      source: 'verify',
      enabled: true,
    };
  });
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
    skills,
    projects: [{ id: randomUUID(), name: 'skill-scroll', path: PROJ }],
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
  const stock = createRequire(path.join(ROOT, 'package.json'))('electron');
  const electron = PLAIN_ELECTRON ? stock : uiElementElectron(stock);
  const clean = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^(ENSO_|ELECTRON_)/.test(key))
  );
  const fd = openSync(path.join(OUT, 'desktop.log'), 'a');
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

async function focusEditor(cdp) {
  const focused = await cdp.eval(
    `(() => { const editor = document.querySelector(${JSON.stringify(EDITOR)}); editor?.focus(); return !!editor; })()`
  );
  if (focused !== true) throw new Error('composer missing');
}

async function clearEditor(cdp) {
  await focusEditor(cdp);
  await cdp.eval(
    `(() => { const editor = document.querySelector(${JSON.stringify(EDITOR)}); const range = document.createRange(); range.selectNodeContents(editor); const sel = getSelection(); sel.removeAllRanges(); sel.addRange(range); return true; })()`
  );
  await key(cdp, 'Backspace', 'Backspace', 8, { text: '' });
  await sleep(200);
}

async function key(cdp, keyName, code, virtualKeyCode, extra = {}) {
  const base = { key: keyName, code, windowsVirtualKeyCode: virtualKeyCode, ...extra };
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', ...base });
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
}

async function typeInto(cdp, text) {
  await focusEditor(cdp);
  await cdp.send('Input.insertText', { text });
  await sleep(250);
}

/** 补全弹窗状态：条数、是否内滚动、选中项是否在可视区内 */
const popupState = (cdp) =>
  cdp.eval(`(() => {
    const list = document.querySelector('[data-enso="composer"]')?.parentElement?.querySelector('[role="listbox"]')
      ?? document.querySelector('[role="listbox"]');
    if (!list) return { present: false };
    const options = [...list.querySelectorAll('[role="option"]')];
    const active = options.findIndex((option) => option.getAttribute('aria-selected') === 'true');
    const activeRect = active >= 0 ? options[active].getBoundingClientRect() : null;
    const listRect = list.getBoundingClientRect();
    return {
      present: true,
      count: options.length,
      names: options.map((option) => option.querySelector('span')?.textContent ?? ''),
      scrollTop: list.scrollTop,
      clientHeight: list.clientHeight,
      scrollHeight: list.scrollHeight,
      activeIndex: active,
      activeVisible:
        !!activeRect &&
        activeRect.top >= listRect.top - 1 &&
        activeRect.bottom <= listRect.bottom + 1,
      first: options[0]?.textContent?.trim() ?? null,
      last: options.at(-1)?.textContent?.trim() ?? null,
    };
  })()`);

async function screenshot(cdp, file, viewport) {
  if (viewport) {
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: viewport.width,
      height: viewport.height,
      deviceScaleFactor: 2,
      mobile: false,
    });
    await sleep(300);
  }
  await cdp.eval(`(() => {
    const style = document.createElement('style');
    style.textContent = '*,*::before,*::after{animation:none!important;transition:none!important;caret-color:transparent!important}';
    document.head.appendChild(style);
    return true;
  })()`);
  await sleep(300);
  const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
  writeFileSync(file, Buffer.from(shot.data, 'base64'));
  log(`screenshot → ${file}`);
}

async function main() {
  console.log(`out ${OUT}`);
  prepareProject();
  const provider = await startProvider();
  writeSettings(provider.port);
  const desktop = await launchDesktop();
  const { cdp } = desktop;
  log('desktop ready');

  const projectId = await cdp.eval(`(async () => {
    const settings = window.__stores.settings.getState();
    const project =
      settings.projects.find((p) => p.path === ${JSON.stringify(PROJ)}) ??
      (await settings.addProject(${JSON.stringify(PROJ)}));
    return project.id;
  })()`);
  const conversationId = await cdp.eval(
    `window.__stores.sessions.getState().newConversation(${JSON.stringify(projectId)})`
  );
  if (!conversationId) throw new Error('newConversation failed');
  await openConversation(cdp, conversationId);

  // 30 条候选：全部出现，且列表限高内滚动
  await typeInto(cdp, '$');
  const all = await waitFor(
    async () => {
      const state = await popupState(cdp);
      return state.present ? state : false;
    },
    { label: 'skill completion popup', timeout: 15_000 }
  );
  check(
    all.count > 10 &&
      ['$skill-01', `$skill-${SKILL_COUNT}`].every((name) => all.names.includes(name)),
    `预置的 ${SKILL_COUNT} 条技能全部列出，候选总数 ${all.count} 条（旧行为截到 10 条）`,
    { count: all.count, missing: all.names.slice(0, 5) }
  );
  check(all.scrollHeight > all.clientHeight, '候选超高时列表限高、内部滚动', {
    clientHeight: all.clientHeight,
    scrollHeight: all.scrollHeight,
  });
  await screenshot(cdp, SHOT_WIDE, { width: 1280, height: 800 });

  // 键盘越过第 10 项：滚动位置更新，选中项仍在可视区
  for (let i = 0; i < 20; i++) await key(cdp, 'ArrowDown', 'ArrowDown', 40);
  await sleep(400);
  const scrolled = await popupState(cdp);
  check(scrolled.activeIndex === 20, '按 20 次 ↓ 后选中第 21 项', scrolled.activeIndex);
  check(scrolled.scrollTop > 0, '键盘越过第 10 项后列表滚动位置更新', {
    scrollTop: scrolled.scrollTop,
  });
  check(scrolled.activeVisible === true, '选中项被滚进可视区', scrolled);
  await screenshot(cdp, SHOT_SCROLLED, { width: 1280, height: 800 });
  await screenshot(cdp, SHOT_NARROW, { width: 800, height: 700 });

  // 边界：1 条候选照常出现；0 条时弹窗不出现
  await clearEditor(cdp);
  await typeInto(cdp, '$skill-07');
  const single = await popupState(cdp);
  check(single.present === true && single.count === 1, '只有 1 条候选时弹窗照常出现', single);
  await clearEditor(cdp);
  await typeInto(cdp, '$no-such-skill');
  await sleep(400);
  const none = await popupState(cdp);
  check(none.present === false, '没有匹配候选时弹窗不出现', none);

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
