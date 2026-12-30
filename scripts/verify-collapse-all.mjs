#!/usr/bin/env node
// 会话级「全部收起」真机验收：隔离 userData + 注入两轮已完成对话，
// 断言按钮只在轮次「收起」旁出现，点一次折叠全部轮次，再点「全部展开」恢复。
//
//   VITE_ENSO_EXPOSE_STORES=1 pnpm build
//   xvfb-run -a node scripts/verify-collapse-all.mjs [--keep]
//
// 截图：/tmp/collapse-all-turns-expanded.png /tmp/collapse-all-turns-collapsed.png
//       /tmp/collapse-all-turns-reexpanded.png

import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, openSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { uiElementElectron } from './verify-electron.mjs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const KEEP = process.argv.includes('--keep');
const OUT = mkdtempSync('/tmp/enso-collapse-all-');
const USER_DATA = path.join(OUT, 'userData');
const PROJ = path.join(OUT, 'proj');
const SHOTS = {
  expanded: '/tmp/collapse-all-turns-expanded.png',
  collapsed: '/tmp/collapse-all-turns-collapsed.png',
  reexpanded: '/tmp/collapse-all-turns-reexpanded.png',
};
const VIEWPORT = { width: 1440, height: 1300 };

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

const longMessage = (label) =>
  Array.from(
    { length: 15 },
    (_, i) =>
      `${label} 第 ${i + 1} 行：这里是一段很长的聊天消息，用来验证折叠块底部出现「收起」按钮。`
  ).join('\n');

function fixtureMessages() {
  const at = Date.now() - 120_000;
  const toolOutput = Array.from(
    { length: 4 },
    (_, i) => `tool output line ${i + 1}: collapse-all verification`
  ).join('\n');
  return [
    {
      role: 'user',
      entryId: 'u1',
      timestamp: at,
      content: [{ type: 'text', text: longMessage('第一段长消息') }],
    },
    {
      role: 'assistant',
      timestamp: at + 1000,
      stopReason: 'toolUse',
      content: [
        { type: 'thinking', text: '第一段思考过程：先检查配置，再跑工具。' },
        {
          type: 'toolCall',
          id: 'bash-1',
          name: 'bash',
          arguments: { command: 'echo collapse-all' },
        },
      ],
    },
    {
      role: 'toolResult',
      toolCallId: 'bash-1',
      toolName: 'bash',
      timestamp: at + 2000,
      content: [{ type: 'text', text: toolOutput }],
    },
    {
      role: 'assistant',
      timestamp: at + 3000,
      stopReason: 'stop',
      content: [{ type: 'text', text: '第一轮回答：展开的长消息、思考和工具输出都已就位。' }],
    },
    {
      role: 'user',
      entryId: 'u2',
      timestamp: at + 4000,
      content: [{ type: 'text', text: longMessage('第二段长消息') }],
    },
    {
      role: 'assistant',
      timestamp: at + 5000,
      stopReason: 'stop',
      content: [
        { type: 'thinking', text: '第二段思考过程：再看一遍日志。' },
        { type: 'text', text: '第二轮回答：点「全部收起」后应恢复到收起状态。' },
      ],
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
    language: 'zh-CN',
  };
  writeFileSync(
    path.join(userData, 'settings.json'),
    JSON.stringify({ 'enso-settings': { state, version: 18 } })
  );
}

async function main() {
  spawnSync('mkdir', ['-p', USER_DATA, PROJ]);
  writeFileSync(path.join(PROJ, 'README.md'), '# collapse-all verify\n');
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
      language: 'zh-CN',
      collapseCompletedActivity: false,
      collapseLiveActivity: false,
      compactReadOnlyTools: false,
      autoCollapseTurns: true,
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
          title: '全部收起验收',
          messages: ${JSON.stringify(fixtureMessages())},
        },
      },
    }));
    return id;
  })()`);
  log(`conversation ${id}`);

  await waitFor(
    () =>
      cdp.eval(
        `!!document.querySelector('[data-enso="timeline"]') && document.querySelectorAll('[data-enso="message-user"]').length >= 2`
      ),
    'two turns render',
    30_000
  );
  await cdp.eval(`(() => {
    const style = document.createElement('style');
    style.textContent = '*,*::before,*::after{animation:none!important;transition:none!important}';
    document.head.appendChild(style);
    const scroller = document.querySelector('[data-enso="timeline"] [data-virtuoso-scroller], [data-enso="timeline"] .overflow-y-auto');
    if (scroller) {
      scroller.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: -1 }));
      scroller.scrollTop = 0;
    }
    return true;
  })()`);
  await sleep(300);

  const expandFirstTurn = await cdp.eval(`(() => {
    const button = [...document.querySelectorAll('[data-enso="message-user"] button')]
      .find((node) => node.textContent?.trim() === '展开');
    if (!button) return false;
    button.click();
    return true;
  })()`);
  check(expandFirstTurn, '先展开第一轮，形成多轮均展开的初始状态');
  await waitFor(
    () =>
      cdp.eval(
        `document.querySelectorAll('[data-enso="turn-collapse"]').length >= 2 && document.querySelectorAll('[data-enso="turn-collapse-all"]').length === 1`
      ),
    'turn collapse buttons render'
  );
  await sleep(300);

  const expandedState = await cdp.eval(`(() => {
    const timeline = document.querySelector('[data-enso="timeline"]');
    const bulk = [...timeline.querySelectorAll('[data-enso="turn-collapse-all"]')];
    const turnButtons = [...timeline.querySelectorAll('[data-enso="turn-collapse"]')];
    const bulkButton = bulk[0];
    const row = bulkButton?.parentElement;
    return {
      bulkCount: bulk.length,
      bulkText: bulkButton?.textContent ?? '',
      bulkNextToTurnButton: Boolean(row?.querySelector('[data-enso="turn-collapse"]')),
      turnButtonTexts: turnButtons.map((node) => node.textContent),
      floating: Boolean(document.querySelector('[data-enso="collapse-all"]')),
      collapsedTurnBars: [...timeline.querySelectorAll('[data-enso="message-user"] button')].filter(
        (node) => node.textContent?.trim() === '展开'
      ).length,
      keepsReplies:
        timeline.textContent.includes('第一轮回答') && timeline.textContent.includes('第二轮回答'),
    };
  })()`);
  log(`expandedState ${JSON.stringify(expandedState)}`);
  check(expandedState.bulkCount === 1, '只有一个会话级批量按钮', expandedState);
  check(expandedState.bulkText === '全部收起', '批量按钮文案为「全部收起」', expandedState);
  check(expandedState.bulkNextToTurnButton, '批量按钮与轮次「收起」在同一按钮行', expandedState);
  check(
    expandedState.turnButtonTexts.every((text) => text === '收起'),
    '单轮按钮文案保持「收起」',
    expandedState
  );
  check(expandedState.floating === false, '右上角没有浮动「全部收起」入口', expandedState);
  check(expandedState.collapsedTurnBars === 0, '两轮均已展开', expandedState);
  check(expandedState.keepsReplies, '两轮回答均可见', expandedState);
  await screenshot(cdp, SHOTS.expanded);

  const clickResult = await cdp.eval(`(() => {
    const button = document.querySelector('[data-enso="timeline"] [data-enso="turn-collapse-all"]');
    if (!button) return '';
    button.click();
    return button.textContent ?? '';
  })()`);
  check(clickResult === '全部收起', '点击「全部收起」按钮', clickResult);
  await sleep(600);

  const collapsedState = await cdp.eval(`(() => {
    const timeline = document.querySelector('[data-enso="timeline"]');
    const bulk = [...timeline.querySelectorAll('[data-enso="turn-collapse-all"]')];
    const bulkButton = bulk[0];
    const row = bulkButton?.parentElement;
    return {
      bulkCount: bulk.length,
      bulkText: bulkButton?.textContent ?? '',
      bulkNextToExpand: Boolean(row?.querySelector('button[title="展开"]')),
      turnCollapseButtons: timeline.querySelectorAll('[data-enso="turn-collapse"]').length,
      collapsedTurnBars: [...timeline.querySelectorAll('[data-enso="message-user"] button')].filter(
        (node) => node.textContent?.trim() === '展开'
      ).length,
      floating: Boolean(document.querySelector('[data-enso="collapse-all"]')),
      keepsReplies:
        timeline.textContent.includes('第一轮回答') && timeline.textContent.includes('第二轮回答'),
      keepsQuestions:
        timeline.textContent.includes('第一段长消息') &&
        timeline.textContent.includes('第二段长消息'),
    };
  })()`);
  log(`collapsedState ${JSON.stringify(collapsedState)}`);
  check(collapsedState.bulkCount === 1, '折叠后仍只有一个批量按钮', collapsedState);
  check(collapsedState.bulkText === '全部展开', '按钮切换为「全部展开」', collapsedState);
  check(collapsedState.bulkNextToExpand, '「全部展开」与轮次「展开」并排', collapsedState);
  check(
    collapsedState.turnCollapseButtons === 0,
    '所有轮次都已折叠，不再显示「收起」',
    collapsedState
  );
  check(collapsedState.collapsedTurnBars === 2, '两轮都只剩用户消息与展开入口', collapsedState);
  check(collapsedState.keepsReplies === false, '助手回复已隐藏', collapsedState);
  check(collapsedState.keepsQuestions === true, '用户消息保留', collapsedState);
  check(collapsedState.floating === false, '右上角仍无浮动入口', collapsedState);
  await screenshot(cdp, SHOTS.collapsed);

  const clickExpand = await cdp.eval(`(() => {
    const button = document.querySelector('[data-enso="timeline"] [data-enso="turn-collapse-all"]');
    if (!button) return '';
    button.click();
    return button.textContent ?? '';
  })()`);
  check(clickExpand === '全部展开', '点击「全部展开」按钮', clickExpand);
  await sleep(600);

  const reexpandedState = await cdp.eval(`(() => {
    const timeline = document.querySelector('[data-enso="timeline"]');
    const bulk = [...timeline.querySelectorAll('[data-enso="turn-collapse-all"]')];
    return {
      bulkCount: bulk.length,
      bulkText: bulk[0]?.textContent ?? '',
      turnCollapseButtons: timeline.querySelectorAll('[data-enso="turn-collapse"]').length,
      collapsedTurnBars: [...timeline.querySelectorAll('[data-enso="message-user"] button')].filter(
        (node) => node.textContent?.trim() === '展开'
      ).length,
      floating: Boolean(document.querySelector('[data-enso="collapse-all"]')),
      keepsReplies:
        timeline.textContent.includes('第一轮回答') && timeline.textContent.includes('第二轮回答'),
    };
  })()`);
  log(`reexpandedState ${JSON.stringify(reexpandedState)}`);
  check(reexpandedState.bulkCount === 1, '展开后仍只有一个批量按钮', reexpandedState);
  check(reexpandedState.bulkText === '全部收起', '按钮恢复为「全部收起」', reexpandedState);
  check(reexpandedState.turnCollapseButtons === 2, '两轮都恢复「收起」入口', reexpandedState);
  check(reexpandedState.collapsedTurnBars === 0, '两轮都已展开', reexpandedState);
  check(reexpandedState.keepsReplies === true, '两轮回答恢复可见', reexpandedState);
  check(reexpandedState.floating === false, '右上角仍无浮动入口', reexpandedState);
  await screenshot(cdp, SHOTS.reexpanded);

  cdp.close();
  const failed = results.filter((r) => !r.ok);
  log(`${results.length - failed.length}/${results.length} checks passed`);
  shutdown(failed.length === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error(error);
  shutdown(1);
});
