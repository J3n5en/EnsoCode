#!/usr/bin/env node
// 远端旧缓存回写已清除 goal 的真机验证：隔离 dev 实例（ENSO_VERIFY=1、临时 userData、假模型服务）。
// 1. 派出会话 c-cleared 的 goal 已被 Main 清掉；模拟远端带旧内存（goal 还是 active 的创建快照）写回，
//    磁盘上 goal 仍不存在，同一次写回里的标题改动照常落盘，Main 记一条 info 日志；
// 2. 确认号为 0（乐观水合清零）或超过当前序号的写回整份拒收；
// 3. c-mismatch 派发记录已是 goal-complete、行上 goal 还是 active：侧栏显示「目标未关闭」角标并截图。
//   node scripts/verify-goal-stale-writeback.mjs [--shot /tmp/goal-mismatch-badge.png] [--keep]
// 整体 3 分钟硬超时；退出时杀掉自己起的进程并删掉隔离目录。不碰真实 userData。

import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { createServer as createNetServer } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { uiElementElectron } from './verify-electron.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const KEEP = process.argv.includes('--keep');
// 受限沙箱里 LSUIElement 克隆可能被拒（sandbox_extension_issue_file_to_process）：退回原版 Electron
const PLAIN_ELECTRON = process.argv.includes('--plain-electron');
const shotArg = process.argv.indexOf('--shot');
const SHOT = shotArg > 0 ? process.argv[shotArg + 1] : '/tmp/goal-mismatch-badge.png';
const OUT = mkdtempSync('/tmp/enso-goal-writeback-');
const ENV = path.join(OUT, 'user-data');
const PROJ = path.join(OUT, 'project');
const SETTINGS = path.join(ENV, 'settings.json');
const HARD_TIMEOUT_MS = 180_000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const START = Date.now();
const note = (line) => console.log(`+${((Date.now() - START) / 1000).toFixed(1)}s ${line}`);
const results = [];
const check = (ok, label, detail) => {
  results.push({ ok: Boolean(ok), label });
  console.log(
    `${ok ? 'PASS' : 'FAIL'} ${label}${!ok && detail ? ` —— ${JSON.stringify(detail)}` : ''}`
  );
};

async function waitFor(fn, label, timeout = 30_000, interval = 300) {
  const deadline = Date.now() + timeout;
  for (;;) {
    try {
      const value = await fn();
      if (value) return value;
    } catch {}
    if (Date.now() > deadline) throw new Error(`timeout: ${label}`);
    await sleep(interval);
  }
}

const freePort = () =>
  new Promise((resolve, reject) => {
    const server = createNetServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });

// 这次验证不跑模型；假服务只为让 provider 配置指向本机，绝不连外部
async function startProvider() {
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ data: [{ id: 'fake-model-1' }] }));
  });
  const port = await freePort();
  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
  return { server, port };
}

const NOW = Date.now();
const GOAL = { text: '修好构建', status: 'active', autoTurns: 0, noProgressRuns: 0 };
const row = (id, title, extra = {}) => ({
  id,
  projectId: 'proj-goal',
  title,
  createdAt: NOW - 3_600_000,
  lastActiveAt: NOW - 60_000,
  messages: [],
  status: 'idle',
  started: false,
  driver: 'main',
  queuedMessages: [],
  ...extra,
});
const record = (conversationId) => ({
  conversationId,
  projectId: 'proj-goal',
  secretaryConversationId: 'sec-conv',
  createdAt: NOW - 3_600_000,
  turn: 1,
  lastState: 'idle',
  lastEventAt: NOW - 60_000,
  lastResult: { kind: 'goal-complete', turn: 1, at: NOW - 60_000 },
  // 自动归档同一次结果只做一次：标成已做过，会话留在侧栏上供截图
  autoArchiveResultAt: NOW - 60_000,
});

function seed(providerPort) {
  mkdirSync(path.join(ENV, 'secretary'), { recursive: true });
  mkdirSync(PROJ, { recursive: true });
  writeFileSync(path.join(PROJ, 'README.md'), 'isolated project\n');
  writeFileSync(
    SETTINGS,
    JSON.stringify({
      'enso-settings': {
        state: {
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
          theme: 'light',
          language: 'zh-CN',
          secretaryEnabled: true,
          projects: [{ id: 'proj-goal', name: 'goal-demo', path: PROJ }],
        },
        version: 2,
      },
      'enso-conversations': {
        state: {
          conversations: {
            'c-cleared': row('c-cleared', '已完成·goal 已清'),
            'c-mismatch': row('c-mismatch', '已完成·goal 未关闭', { goal: GOAL }),
          },
          order: ['c-cleared', 'c-mismatch'],
          activeId: null,
        },
        version: 2,
      },
    })
  );
  writeFileSync(
    path.join(ENV, 'secretary', 'dispatch.json'),
    JSON.stringify({
      version: 1,
      dispatched: { 'c-cleared': record('c-cleared'), 'c-mismatch': record('c-mismatch') },
      named: [],
      proposals: {},
      outbox: [],
    })
  );
}

async function cdpPage(cdpPort, rendererPort) {
  const target = await waitFor(
    async () => {
      const list = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json();
      return list.find(
        (t) => t.type === 'page' && t.url.startsWith(`http://127.0.0.1:${rendererPort}/`)
      );
    },
    'renderer page',
    120_000
  );
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = reject;
  });
  let id = 0;
  const pending = new Map();
  ws.onmessage = (event) => {
    const message = JSON.parse(event.data);
    pending.get(message.id)?.(message);
    pending.delete(message.id);
  };
  const send = (method, params = {}) =>
    new Promise((resolve) => {
      const next = ++id;
      pending.set(next, resolve);
      ws.send(JSON.stringify({ id: next, method, params }));
    });
  await send('Emulation.setFocusEmulationEnabled', { enabled: true });
  const evaluate = async (expression) => {
    const reply = await send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (reply.result?.exceptionDetails)
      throw new Error(reply.result.exceptionDetails.exception?.description ?? 'eval failed');
    return reply.result?.result?.value;
  };
  await waitFor(
    () => evaluate('Boolean(window.__stores?.sessions?.getState && window.electronAPI?.settings)'),
    'renderer stores',
    60_000
  );
  return { evaluate, send, close: () => ws.close() };
}

function descendants(rootPid) {
  const rows = spawnSync('ps', ['-ax', '-o', 'pid=,ppid=,command='], { encoding: 'utf8' })
    .stdout.split('\n')
    .map((line) => line.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/))
    .filter(Boolean)
    .map(([, pid, ppid, command]) => ({ pid: Number(pid), ppid: Number(ppid), command }));
  const mine = new Set([rootPid]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const entry of rows)
      if (mine.has(entry.ppid) && !mine.has(entry.pid)) {
        mine.add(entry.pid);
        grew = true;
      }
  }
  return rows.filter((entry) => mine.has(entry.pid));
}

let child = null;
let provider = null;
let page = null;

function cleanup() {
  page?.close();
  if (child?.pid) {
    for (const entry of descendants(child.pid).reverse()) {
      try {
        process.kill(entry.pid, 'SIGKILL');
      } catch {}
    }
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {}
  }
  provider?.server.close();
  if (!KEEP) rmSync(OUT, { recursive: true, force: true });
}

const hardTimer = setTimeout(() => {
  console.error(`hard timeout ${HARD_TIMEOUT_MS / 1000}s`);
  cleanup();
  process.exit(3);
}, HARD_TIMEOUT_MS);

const diskRows = () =>
  JSON.parse(readFileSync(SETTINGS, 'utf8'))['enso-conversations'].state.conversations;
const logText = () => readFileSync(path.join(OUT, 'dev.log'), 'utf8');

async function main() {
  provider = await startProvider();
  seed(provider.port);
  const cdpPort = await freePort();
  const rendererPort = await freePort();
  const stock = createRequire(path.join(ROOT, 'package.json'))('electron');
  const electron = PLAIN_ELECTRON ? stock : uiElementElectron(stock);
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^(ENSO_|ELECTRON_)/.test(key))
  );
  const log = openSync(path.join(OUT, 'dev.log'), 'a');
  child = spawn('pnpm', ['dev'], {
    cwd: ROOT,
    env: {
      ...env,
      ENSO_USER_DATA_DIR: ENV,
      ENSO_CDP_PORT: String(cdpPort),
      ENSO_RENDERER_PORT: String(rendererPort),
      ENSO_VERIFY: '1',
      ELECTRON_EXEC_PATH: electron,
    },
    detached: true,
    stdio: ['ignore', log, log],
  });
  note(`launch pnpm dev pid=${child.pid} cdp=${cdpPort}`);
  page = await cdpPage(cdpPort, rendererPort);
  note('renderer ready');

  await waitFor(
    () => page.evaluate(`Boolean(window.__stores.sessions.getState().conversations['c-mismatch'])`),
    'seeded conversations hydrated'
  );
  check(!('goal' in diskRows()['c-cleared']), '起点：磁盘上 c-cleared 没有 goal');

  // 项目来自 source-authority 投影，settings 里预置不生效：启动后正常添加，再把种子会话与派发记录指过去
  const projectId = await page.evaluate(`(async () => {
    const project = await window.__stores.settings.getState().addProject(${JSON.stringify(PROJ)});
    window.__stores.sessions.setState((s) => {
      const conversations = { ...s.conversations };
      for (const id of ['c-cleared', 'c-mismatch'])
        conversations[id] = { ...conversations[id], projectId: project.id };
      return { conversations };
    });
    return project.id;
  })()`);
  await waitFor(
    () => diskRows()['c-mismatch'].projectId === projectId,
    'rows point at the added project'
  );
  const dispatchFile = path.join(ENV, 'secretary', 'dispatch.json');
  const dispatch = JSON.parse(readFileSync(dispatchFile, 'utf8'));
  for (const entry of Object.values(dispatch.dispatched)) entry.projectId = projectId;
  writeFileSync(dispatchFile, JSON.stringify(dispatch));
  note(`project ${projectId} added; rows and dispatch records repointed`);

  // 1. 把这个渲染端的内存做成远端旧缓存：goal 是创建时的快照，标题是远端的新改动，
  //    走 store 正常持久化写回（带真实确认号）
  await page.evaluate(`(() => {
    window.__stores.sessions.setState((s) => ({
      conversations: {
        ...s.conversations,
        'c-cleared': { ...s.conversations['c-cleared'], goal: ${JSON.stringify(GOAL)}, title: 'renamed-by-remote' },
      },
    }));
  })()`);
  note('stale memory written back through the persist path');
  const afterStale = await waitFor(() => {
    const rows = diskRows();
    return rows['c-cleared'].title === 'renamed-by-remote' ? rows : null;
  }, 'title lands on disk');
  check(
    !('goal' in afterStale['c-cleared']),
    '旧内存写回后磁盘上 c-cleared 仍没有 goal',
    afterStale['c-cleared'].goal
  );
  check(afterStale['c-cleared'].title === 'renamed-by-remote', '同一次写回的标题改动照常落盘');
  await waitFor(() => logText().includes('丢弃写回里派出会话的 goal 差量'), 'drop log', 10_000);
  const dropLine = logText()
    .split('\n')
    .find((line) => line.includes('丢弃写回里派出会话的 goal 差量'));
  note(`main log: ${dropLine?.trim()}`);
  check(
    /sender=\d+ ack=\d+ seq=\d+ ids=c-cleared/.test(dropLine ?? ''),
    'Main 记 info：带 sender、ack、seq 与会话 id'
  );
  const memoryGoal = await waitFor(
    () =>
      page.evaluate(
        `window.__stores.sessions.getState().conversations['c-cleared'].goal === undefined ? 'cleared' : null`
      ),
    'renderer memory corrected',
    10_000
  ).catch(() => 'still-set');
  check(memoryGoal === 'cleared', '写回方内存被 Main 推回的磁盘值纠正，goal 不再挂在界面上');

  // 2. 乐观水合清零的确认号、超过当前序号的确认号：整份拒收
  const rejected = await page.evaluate(`(async () => {
    const { value, seq } = await window.electronAPI.settings.readConversations();
    const stale = structuredClone(value);
    stale.state.conversations['c-cleared'].title = 'should-not-land';
    await window.electronAPI.settings.writeKey('enso-conversations', stale, 0);
    await window.electronAPI.settings.writeKey('enso-conversations', stale, seq + 1000);
    return seq;
  })()`);
  await sleep(1_500);
  check(
    diskRows()['c-cleared'].title === 'renamed-by-remote',
    '确认号 0 与超前确认号的写回都没落盘'
  );
  const rejectLines = logText()
    .split('\n')
    .filter((line) => line.includes('拒收确认号不在本次启动周期内的写回'));
  note(`main log: ${rejectLines.map((line) => line.trim()).join(' | ')}`);
  check(
    rejectLines.some((line) => line.includes('ack=0 ')) &&
      rejectLines.some((line) => line.includes(`ack=${rejected + 1000} `)),
    'Main 两次拒收都记了 info'
  );

  // 3. 侧栏「目标未关闭」角标
  // 改过 dispatch.json 后用一次待办写入触发秘书状态推送（verify-secretary 同款）
  await page.evaluate(
    `window.electronAPI.secretary.mutateTodo({ action: 'add', text: '验收占位待办' })`
  );
  const badge = await waitFor(
    () =>
      page.evaluate(`(() => {
        const chip = document.querySelector('[data-enso=sidebar-goal-mismatch]');
        const rowEl = chip?.closest('[data-enso=session-row]');
        return chip ? { text: chip.textContent, row: rowEl?.textContent ?? '' } : null;
      })()`),
    'goal mismatch badge',
    45_000,
    500
  ).catch(() => null);
  if (!badge)
    note(
      `secretary cards: ${await page.evaluate(`JSON.stringify(Object.values(window.__stores?.secretary?.getState?.().states ?? {}).flatMap((s) => [...s.board.running, ...s.board.needsYou, ...s.board.done]).map((c) => ({ id: c.conversationId, kind: c.kind, goalMismatch: c.goalMismatch })))`)}`
    );
  check(badge?.text === '目标未关闭', '侧栏显示「目标未关闭」角标', badge);
  check(badge?.row.includes('已完成·goal 未关闭'), '角标挂在 c-mismatch 那一行', badge);
  // c-mismatch 在「活跃中」与项目列表各出现一次，两处都带角标；c-cleared 一处也不带
  const rows = await page.evaluate(`JSON.stringify(
    [...document.querySelectorAll('[data-enso=session-row]')].map((el) => ({
      text: el.textContent,
      badge: Boolean(el.querySelector('[data-enso=sidebar-goal-mismatch]')),
    }))
  )`);
  const parsed = JSON.parse(rows);
  const cleared = parsed.filter((entry) => entry.text.includes('renamed-by-remote'));
  const mismatch = parsed.filter((entry) => entry.text.includes('已完成·goal 未关闭'));
  check(
    cleared.length > 0 && cleared.every((entry) => !entry.badge),
    'goal 已清的会话没有角标',
    cleared
  );
  check(
    mismatch.length > 0 && mismatch.every((entry) => entry.badge),
    'c-mismatch 出现的每一行都带角标',
    mismatch
  );

  await page.evaluate(`(() => {
    const style = document.createElement('style');
    style.textContent = '*,*::before,*::after{animation:none!important;transition:none!important;caret-color:transparent!important}';
    document.head.appendChild(style);
  })()`);
  await sleep(500);
  const clip = await page.evaluate(`(() => {
    const chip = document.querySelector('[data-enso=sidebar-goal-mismatch]');
    const rowEl = chip?.closest('[data-enso=session-row]');
    const rect = rowEl?.getBoundingClientRect();
    const width = Math.min(window.innerWidth, Math.max(360, (rect?.right ?? 320) + 24));
    return { x: 0, y: 0, width, height: window.innerHeight, scale: 1 };
  })()`);
  const shot = await page.send('Page.captureScreenshot', { format: 'png', clip });
  writeFileSync(SHOT, Buffer.from(shot.result.data, 'base64'));
  note(`screenshot → ${SHOT}`);
}

main()
  .then(() => {
    const failed = results.filter((entry) => !entry.ok);
    console.log(`\n${results.length - failed.length}/${results.length} passed`);
    clearTimeout(hardTimer);
    cleanup();
    process.exit(failed.length === 0 ? 0 : 1);
  })
  .catch((error) => {
    console.error(error instanceof Error ? error.stack : error);
    try {
      console.error(logText().split('\n').slice(-40).join('\n'));
    } catch {}
    clearTimeout(hardTimer);
    cleanup();
    process.exit(2);
  });
