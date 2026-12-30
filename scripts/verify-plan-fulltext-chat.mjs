#!/usr/bin/env node
// 待审批计划「全文展示在聊天时间线」验收：隔离 userData + 注入待审批计划会话，热切换设置检查两种状态。
//   VITE_ENSO_EXPOSE_STORES=1 pnpm build
//   xvfb-run -a node scripts/verify-plan-fulltext-chat.mjs [--keep]
//
// 截图：/tmp/plan-fulltext-off.png（关闭=现状：审批框限高折叠）
//       /tmp/plan-fulltext-on.png（开启=审批框紧凑条 + 聊天页全文卡片）

import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, openSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { uiElementElectron } from './verify-electron.mjs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const KEEP = process.argv.includes('--keep');
const OUT = mkdtempSync('/tmp/enso-plan-fulltext-');
const USER_DATA = path.join(OUT, 'userData');
const PROJ = path.join(OUT, 'proj');
const SHOTS = {
  off: '/tmp/plan-fulltext-off.png',
  on: '/tmp/plan-fulltext-on.png',
};
const VIEWPORT = { width: 1440, height: 1400 };

const children = new Set();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const START = Date.now();
const log = (line) => console.log(`+${((Date.now() - START) / 1000).toFixed(1)}s ${line}`);
const results = [];
const check = (ok, label, detail) => {
  results.push({ ok: Boolean(ok), label });
  console.log(
    `${ok ? 'PASS' : 'FAIL'} ${label}${!ok && detail !== undefined ? ` —— ${JSON.stringify(detail).slice(0, 400)}` : ''}`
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
  console.error('hard timeout (180s)');
  shutdown(2);
}, 180_000).unref();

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

async function screenshot(cdp, file) {
  const shot = await cdp.send('Page.captureScreenshot', {
    format: 'png',
    clip: { x: 0, y: 0, width: VIEWPORT.width, height: VIEWPORT.height, scale: 1 },
  });
  writeFileSync(file, Buffer.from(shot.data, 'base64'));
  log(`screenshot → ${file}`);
}

const PLAN_TITLE = 'Refactor login module';
const PLAN_MARKER = 'PLAN_FULLTEXT_UNIQUE_BODY';
const PLAN_TEXT = [
  `## ${PLAN_TITLE}: goal and acceptance`,
  '',
  `Marker: ${PLAN_MARKER}`,
  '',
  'Goal: split the login flow into a testable auth service and login screen while keeping the existing session format compatible.',
  '',
  '### Steps',
  '1. Map every existing login entry, session restore path, and logout flow.',
  '2. Add an auth service module for password checks, token refresh, and error mapping.',
  '3. Keep the login screen focused on form state and messages instead of session objects.',
  '4. Add fallback and retry messages for expired tokens, refresh failures, and offline states.',
  '5. Route legacy session migration through the auth service so old sessions still restore.',
  '6. Add unit tests for successful login, wrong password, expired token, and logout cleanup.',
  '7. Add end-to-end verification for executing the approved plan and reporting results.',
  '8. Update docs for the login flow and session fields, including compatibility boundaries.',
  '',
  '### Verification',
  '- Run typecheck, lint, and related unit tests.',
  '- Manually verify login, refresh, logout, and legacy session restore.',
  '- Confirm other approvals (tool approvals etc.) are unchanged.',
].join('\n');

function fixtureMessages() {
  const at = Date.now() - 60_000;
  return [
    {
      role: 'user',
      entryId: 'plan-user-1',
      timestamp: at,
      content: [
        { type: 'text', text: 'Plan a refactor of the login module and submit the full plan.' },
      ],
    },
    {
      role: 'assistant',
      timestamp: at + 1000,
      stopReason: 'toolUse',
      content: [
        {
          type: 'toolCall',
          id: 'submit-plan-1',
          name: 'submit_plan',
          arguments: { title: PLAN_TITLE, plan: PLAN_TEXT },
        },
      ],
    },
    {
      role: 'toolResult',
      toolCallId: 'submit-plan-1',
      toolName: 'submit_plan',
      timestamp: at + 2000,
      content: [{ type: 'text', text: 'Plan submitted for user review. Stop here and wait.' }],
    },
  ];
}

function writeFakeSettings(userData) {
  spawnSync('mkdir', ['-p', userData]);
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
    language: 'en',
    planApprovalFullText: false,
  };
  writeFileSync(
    path.join(userData, 'settings.json'),
    JSON.stringify({ 'enso-settings': { state, version: 18 } })
  );
}

async function main() {
  spawnSync('mkdir', ['-p', USER_DATA, PROJ]);
  writeFileSync(path.join(PROJ, 'README.md'), '# plan fulltext verify\n');
  writeFakeSettings(USER_DATA);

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
  await cdp.send('Page.enable');
  await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true });
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: VIEWPORT.width,
    height: VIEWPORT.height,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await waitFor(
    () =>
      cdp.eval(
        `document.readyState === 'complete' && !!document.querySelector('[data-enso="workbench"]') && !!window.__stores?.sessions && !!window.__stores?.settings`
      ),
    'workbench (build with VITE_ENSO_EXPOSE_STORES=1)'
  );

  const id = await cdp.eval(`(async () => {
    const settings = window.__stores.settings;
    const sessions = window.__stores.sessions;
    settings.setState({
      onboarded: true,
      language: 'en',
      planApprovalFullText: false,
      collapseCompletedActivity: false,
      collapseLiveActivity: false,
      compactReadOnlyTools: false,
      autoCollapseTurns: false,
      expandLiveReasoning: true,
    });
    const existing = settings.getState().projects.find((p) => p.path === ${JSON.stringify(PROJ)});
    const project = existing ?? (await settings.getState().addProject(${JSON.stringify(PROJ)}));
    const id = await sessions.getState().newConversation(project.id);
    if (!id) throw new Error('newConversation returned empty');
    sessions.setState((state) => ({
      activeId: id,
      conversations: {
        ...state.conversations,
        [id]: {
          ...state.conversations[id],
          title: 'Plan fulltext verify',
          messages: ${JSON.stringify(fixtureMessages())},
          planState: {
            active: true,
            pending: {
              planId: 'plan-1',
              title: ${JSON.stringify(PLAN_TITLE)},
              text: ${JSON.stringify(PLAN_TEXT)},
            },
            resolutions: {},
          },
        },
      },
    }));
    return id;
  })()`);
  log(`conversation ${id}`);

  await waitFor(
    () =>
      cdp.eval(
        `!!document.querySelector('[data-enso="timeline"]') && !!document.querySelector('[data-enso="plan-review"]')`
      ),
    'timeline and plan review bar render',
    30_000
  );
  await waitFor(
    () =>
      cdp.eval(`(() => {
        const user = document.querySelector('[data-enso="message-user"]');
        const row = document.querySelector('[data-enso="plan-row"]');
        if (!user || !row) return false;
        const userBox = user.getBoundingClientRect();
        const rowBox = row.getBoundingClientRect();
        return (
          userBox.height > 0 &&
          rowBox.height > 0 &&
          getComputedStyle(user).visibility !== 'hidden' &&
          getComputedStyle(row).visibility !== 'hidden'
        );
      })()`),
    'timeline rows laid out',
    15_000
  );
  await cdp.eval(`(() => {
    const style = document.createElement('style');
    style.textContent = '*,*::before,*::after{animation:none!important;transition:none!important}';
    document.head.appendChild(style);
    return true;
  })()`);
  await sleep(600);

  const offState = await cdp.eval(`(() => {
    const review = document.querySelector('[data-enso="plan-review"]');
    const preview = review?.querySelector('[data-enso="plan-preview"]');
    const row = document.querySelector('[data-enso="plan-row"]');
    const full = document.querySelector('[data-enso="plan-full"]');
    return {
      reviewView: review?.getAttribute('data-plan-view') ?? null,
      hasPreview: Boolean(preview),
      previewClass: preview?.className ?? '',
      previewText: preview?.textContent ?? '',
      rowText: row?.textContent ?? '',
      hasFull: Boolean(full),
    };
  })()`);
  log(
    `offState ${JSON.stringify({ ...offState, previewText: offState.previewText.slice(0, 80) })}`
  );
  check(offState.reviewView === 'collapsible', '关闭时审批框保持可折叠', offState);
  check(offState.hasPreview, '关闭时审批框内有限高预览', offState);
  check(
    offState.previewClass.includes('max-h-72') &&
      offState.previewClass.includes('overflow-y-auto') &&
      offState.previewClass.includes('select-text'),
    '关闭时预览限高可滚动且可划选',
    offState
  );
  check(offState.previewText.includes(PLAN_MARKER), '关闭时审批框预览含计划正文', offState);
  check(!offState.hasFull, '关闭时聊天页不渲染全文卡片', offState);
  check(!offState.rowText.includes(PLAN_MARKER), '关闭时时间线计划行保持折叠', offState);
  await screenshot(cdp, SHOTS.off);

  await cdp.eval(`window.__stores.settings.getState().setPlanApprovalFullText(true)`);
  await waitFor(
    () => cdp.eval(`!!document.querySelector('[data-enso="plan-full"]')`),
    'hot switch: full plan card in timeline'
  );
  await sleep(400);

  const onState = await cdp.eval(`(() => {
    const review = document.querySelector('[data-enso="plan-review"]');
    const preview = review?.querySelector('[data-enso="plan-preview"]');
    const full = document.querySelector('[data-enso="plan-full"]');
    const bodyText = document.body.innerText;
    const markerCount = bodyText.split(${JSON.stringify(PLAN_MARKER)}).length - 1;
    const selectable = full
      ? [...full.querySelectorAll('*')].some((node) => getComputedStyle(node).userSelect === 'text')
      : false;
    return {
      reviewView: review?.getAttribute('data-plan-view') ?? null,
      reviewHasPreview: Boolean(preview),
      reviewText: review?.textContent ?? '',
      reviewButtons: review ? [...review.querySelectorAll('button')].map((button) => button.textContent?.trim() ?? '') : [],
      hasFull: Boolean(full),
      fullView: full?.getAttribute('data-plan-view') ?? null,
      fullClass: full?.className ?? '',
      fullText: full?.textContent ?? '',
      fullHeight: full ? Math.round(full.getBoundingClientRect().height) : 0,
      selectable,
      markerCount,
      bodyHasPlan: bodyText.includes(${JSON.stringify(PLAN_MARKER)}),
    };
  })()`);
  log(
    `onState ${JSON.stringify({
      ...onState,
      fullText: onState.fullText.slice(0, 100),
      reviewText: onState.reviewText.slice(0, 100),
    })}`
  );
  check(onState.reviewView === 'compact', '开启后审批框最小化为紧凑条', onState);
  check(!onState.reviewHasPreview, '开启后审批框不再渲染计划预览', onState);
  check(!onState.reviewText.includes(PLAN_MARKER), '开启后审批框不塞计划全文', onState);
  check(
    onState.reviewButtons.some((text) => text.includes('Approve and execute')) &&
      onState.reviewButtons.some((text) => text.includes('Request changes')) &&
      onState.reviewButtons.some((text) => text.includes('Discard and exit plan mode')),
    '开启后审批操作仍可用',
    onState.reviewButtons
  );
  check(onState.hasFull && onState.fullView === 'full', '开启后聊天时间线渲染全文卡片', onState);
  check(onState.fullText.includes(PLAN_MARKER), '全文卡片包含完整计划正文', onState);
  check(onState.fullClass.includes('select-text'), '全文卡片显式 select-text', onState);
  check(
    !onState.fullClass.includes('max-h-72') && !onState.fullClass.includes('overflow-y-auto'),
    '全文卡片不限高不内部滚动',
    onState
  );
  check(onState.selectable, '全文卡片文本可划选', onState);
  check(onState.fullHeight > 400, '全文卡片高度超过旧限高折叠框', onState.fullHeight);
  check(onState.markerCount === 1, '计划正文只展示一份', onState.markerCount);
  await screenshot(cdp, SHOTS.on);

  await cdp.eval(`window.__stores.settings.getState().setPlanApprovalFullText(false)`);
  await waitFor(
    () =>
      cdp.eval(
        `!document.querySelector('[data-enso="plan-full"]') && document.querySelector('[data-enso="plan-review"]')?.getAttribute('data-plan-view') === 'collapsible' && !!document.querySelector('[data-enso="plan-review"] [data-enso="plan-preview"]')`
      ),
    'hot switch back: collapsible approval bar restored'
  );
  check(true, '已打开会话热切换回关闭状态即时恢复审批框预览');

  cdp.close();
  const failed = results.filter((r) => !r.ok);
  log(`${results.length - failed.length}/${results.length} checks passed`);
  shutdown(failed.length === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error(error);
  shutdown(1);
});
