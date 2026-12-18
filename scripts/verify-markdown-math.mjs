#!/usr/bin/env node
// 对话正文 LaTeX 公式的真机验收（隔离 userData + fake provider，不碰真实账号与数据）。
//
//   VITE_ENSO_EXPOSE_STORES=1 pnpm build && node scripts/verify-markdown-math.mjs [--keep]
// 无头 Linux 需要虚拟显示：xvfb-run -a node scripts/verify-markdown-math.mjs
//
// 断言：行内/块级公式渲染成 KaTeX 且字体从本地包加载、代码里的 $ 不触发公式、
// 货币符号不被误判、未闭合的 $ 保留字面、明暗主题下公式颜色跟随正文。
// 截图：/tmp/markdown-math-light.png /tmp/markdown-math-dark.png

import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, openSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { uiElementElectron } from './verify-electron.mjs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const KEEP = process.argv.includes('--keep');
const OUT = mkdtempSync(path.join(os.tmpdir(), 'enso-markdown-math-'));
const USER_DATA = path.join(OUT, 'userData');
const PROJ = path.join(OUT, 'proj');
const SHOTS = {
  light: '/tmp/markdown-math-light.png',
  dark: '/tmp/markdown-math-dark.png',
};

const REPLY = [
  '## Formula rendering',
  '',
  'Inline mass-energy $E = mc^2$ and a fraction $\\frac{a+b}{c}$.',
  '',
  '$$',
  '\\int_0^1 x^2 \\, dx = \\frac{1}{3}',
  '$$',
  '',
  'Price $100 to $200 stays plain text, not math.',
  '',
  'Inline code `$x^2$` and fenced code do not trigger math either:',
  '',
  '```ts',
  'const price = "$100 to $200";',
  '```',
  '',
  'A half-written formula $x^2 + 1 stays literal while streaming.',
].join('\n');

const children = new Set();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const START = Date.now();
const log = (line) => console.log(`+${((Date.now() - START) / 1000).toFixed(1)}s ${line}`);
const results = [];
const check = (ok, label, detail) => {
  results.push({ ok: Boolean(ok), label });
  console.log(
    `${ok ? 'PASS' : 'FAIL'} ${label}${!ok && detail !== undefined ? ` —— ${JSON.stringify(detail).slice(0, 300)}` : ''}`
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

setTimeout(() => {
  console.error('hard timeout (240s)');
  shutdown(2);
}, 240_000).unref();

async function waitFor(probe, label, timeout = 60_000, interval = 250) {
  const deadline = Date.now() + timeout;
  let last;
  while (Date.now() < deadline) {
    try {
      last = await probe();
      if (last) return last;
    } catch (error) {
      last = error;
    }
    await sleep(interval);
  }
  const detail =
    last instanceof Error
      ? `: ${last.message}`
      : last
        ? `: ${JSON.stringify(last).slice(0, 300)}`
        : '';
  throw new Error(`timeout waiting for ${label}${detail}`);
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

const EDITOR = '[data-enso="composer"] [contenteditable="true"]';

async function typeAndSend(cdp, text) {
  const focused = await cdp.eval(`(() => {
    const editor = document.querySelector(${JSON.stringify(EDITOR)});
    editor?.focus();
    return !!editor;
  })()`);
  if (focused !== true) throw new Error('composer missing');
  await cdp.send('Input.insertText', { text });
  await sleep(300);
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

async function screenshot(cdp, file) {
  const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
  writeFileSync(file, Buffer.from(shot.data, 'base64'));
  log(`screenshot → ${file}`);
}

async function main() {
  spawnSync('mkdir', ['-p', USER_DATA, PROJ]);
  writeFileSync(path.join(PROJ, 'README.md'), '# math project\n');

  const providerPort = await freePort();
  const providerLog = openSync(path.join(OUT, 'provider.log'), 'a');
  const provider = spawn(
    process.execPath,
    [path.join(ROOT, 'scripts/fake-provider-issue-27.mjs')],
    {
      env: { ...process.env, FAKE_PROVIDER_PORT: String(providerPort) },
      stdio: ['ignore', providerLog, providerLog],
    }
  );
  children.add(provider);
  await waitFor(
    async () => (await fetch(`http://127.0.0.1:${providerPort}/__requests`)).ok,
    'fake provider'
  );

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
    language: 'en',
    theme: 'light',
    projects: [{ id: randomUUID(), name: 'markdown-math', path: PROJ }],
  };
  writeFileSync(
    path.join(USER_DATA, 'settings.json'),
    JSON.stringify({ 'enso-settings': { state, version: 18 } })
  );

  const cdpPort = await freePort();
  const stock = createRequire(path.join(ROOT, 'package.json'))('electron');
  const electron = uiElementElectron(stock);
  const clean = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^(ENSO_|ELECTRON_)/.test(key))
  );
  const desktopLog = openSync(path.join(OUT, 'desktop.log'), 'a');
  const child = spawn(electron, ['.'], {
    cwd: ROOT,
    env: {
      ...clean,
      ENSO_USER_DATA_DIR: USER_DATA,
      ENSO_CDP_PORT: String(cdpPort),
      ENSO_VERIFY: '1',
    },
    stdio: ['ignore', desktopLog, desktopLog],
  });
  children.add(child);

  const target = await waitFor(async () => {
    const list = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json();
    return list.find((t) => t.type === 'page' && /\/renderer\/index\.html/.test(t.url));
  }, 'desktop main window');
  const cdp = await Cdp.open(target.webSocketDebuggerUrl);
  await cdp.send('Runtime.enable');
  await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true });
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: 1180,
    height: 860,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await waitFor(
    () =>
      cdp.eval(
        `document.readyState === 'complete' && !!document.querySelector('[data-enso="workbench"]') && !!window.__stores?.sessions`
      ),
    'workbench (build with VITE_ENSO_EXPOSE_STORES=1)'
  );

  await cdp.eval(`(async () => {
    const settings = window.__stores.settings.getState();
    const existing = settings.projects.find((p) => p.path === ${JSON.stringify(PROJ)});
    const project = existing ?? (await settings.addProject(${JSON.stringify(PROJ)}));
    const sessions = window.__stores.sessions.getState();
    const id = await sessions.newConversation(project.id);
    window.__stores.sessions.getState().renameConversation(id, 'LaTeX math');
    window.__stores.sessions.getState().selectConversation(id);
    return id;
  })()`);
  await sleep(500);

  await typeAndSend(cdp, `[[reply:${REPLY}]]`);

  await waitFor(
    () =>
      cdp.eval(
        `!!document.querySelector('[data-testid="virtuoso-item-list"] .katex-display') && document.querySelectorAll('[data-testid="virtuoso-item-list"] .katex').length >= 3`
      ),
    'assistant math rendered',
    90_000
  );
  await sleep(800);
  await cdp.eval('document.fonts.ready.then(() => true)');

  const stats = await cdp.eval(`(() => {
    const list = document.querySelector('[data-testid="virtuoso-item-list"]');
    const text = list?.innerText ?? '';
    const katex = list?.querySelectorAll('.katex') ?? [];
    const fonts = [...document.fonts]
      .filter((f) => f.family.includes('KaTeX'))
      .map((f) => f.family + ':' + f.status);
    const glyph = list?.querySelector('.katex-html .mord');
    const rect = glyph?.getBoundingClientRect();
    return {
      katex: katex.length,
      display: list?.querySelectorAll('.katex-display').length ?? 0,
      preKatex: document.querySelectorAll('pre .katex').length,
      code: [...document.querySelectorAll('pre code')].map((el) => el.textContent ?? ''),
      hasCurrency: text.includes('Price $100 to $200 stays plain text'),
      hasUnclosed: text.includes('A half-written formula $x^2 + 1 stays literal'),
      hasInlineCode: [...document.querySelectorAll('code')].some((el) => el.textContent === '$x^2$'),
      fonts: [...new Set(fonts)],
      glyphWidth: rect?.width ?? 0,
      glyphHeight: rect?.height ?? 0,
      fontFamily: glyph ? getComputedStyle(glyph).fontFamily : '',
    };
  })()`);
  log(`stats ${JSON.stringify(stats)}`);

  check(stats.katex >= 3, '行内与块级公式渲染成 KaTeX', stats.katex);
  check(stats.display >= 1, '块级 $$...$$ 渲染成 katex-display', stats.display);
  check(stats.preKatex === 0, '围栏代码块里的 $ 不触发公式', stats.preKatex);
  check(
    stats.code.some((code) => code.includes('$100 to $200')),
    '围栏代码块原文保持不变',
    stats.code
  );
  check(stats.hasInlineCode, '行内代码里的 $x^2$ 保持行内代码', stats.hasInlineCode);
  check(stats.hasCurrency, '货币符号 $100 to $200 未被误判成公式', stats.hasCurrency);
  check(stats.hasUnclosed, '未闭合的 $ 保持字面，不吞掉后续内容', stats.hasUnclosed);
  check(stats.glyphWidth > 0 && stats.glyphHeight > 0, '公式字形有真实尺寸', stats);
  check(
    stats.fonts.includes('KaTeX_Main:loaded') && /^KaTeX_/.test(stats.fontFamily),
    'KaTeX 字体从本地包加载成功',
    { fonts: stats.fonts, fontFamily: stats.fontFamily }
  );

  await cdp.eval(`(() => {
    const style = document.createElement('style');
    style.textContent = '*,*::before,*::after{animation:none!important;transition:none!important;caret-color:transparent!important}';
    document.head.appendChild(style);
    window.__stores.settings.getState().setTheme('light');
    document.querySelector('.katex-display')?.scrollIntoView({ block: 'center' });
    return true;
  })()`);
  await sleep(500);
  const lightColor = await cdp.eval(`getComputedStyle(document.querySelector('.katex')).color`);
  await screenshot(cdp, SHOTS.light);

  await cdp.eval(`(() => {
    window.__stores.settings.getState().setTheme('dark');
    document.querySelector('.katex-display')?.scrollIntoView({ block: 'center' });
    return true;
  })()`);
  await sleep(500);
  const darkColor = await cdp.eval(`getComputedStyle(document.querySelector('.katex')).color`);
  await screenshot(cdp, SHOTS.dark);
  check(lightColor !== darkColor, '明暗主题下公式颜色跟随正文变化', { lightColor, darkColor });

  cdp.close();
  const failed = results.filter((r) => !r.ok);
  log(`${results.length - failed.length}/${results.length} checks passed`);
  shutdown(failed.length === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error(error);
  shutdown(1);
});
