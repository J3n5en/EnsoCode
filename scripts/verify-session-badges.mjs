#!/usr/bin/env node
// 插件会话徽标真机验证：隔离 dev 实例（ENSO_VERIFY=1、临时 userData、假模型服务、独立 CDP 端口）。
// 装 scripts/fixtures/session-badge-plugin（常驻，按会话标题挂徽标、写元数据），
// 断言侧栏会话行出现徽标、99+ 截断、点击可打开插件侧栏页、元数据落盘，停用后徽标消失。
//   node scripts/verify-session-badges.mjs [--keep]
// 截图：/tmp/session-badges-sidebar.png（侧栏）、/tmp/session-badges-disabled.png（停用后）
// 不碰真实 userData，不连 9222，不抢焦点。
import { spawn, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { createServer as createNetServer } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { uiElementElectron } from './verify-electron.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const KEEP = process.argv.includes('--keep');
const OUT = mkdtempSync('/tmp/enso-session-badges-');
const ENV = path.join(OUT, 'user-data');
const PROJ = path.join(OUT, 'project');
const PLUGIN_ID = 'enso.badgeverify';
const SHOT = '/tmp/session-badges-sidebar.png';
const SHOT_OFF = '/tmp/session-badges-disabled.png';
const START = Date.now();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const note = (line) => console.log(`+${((Date.now() - START) / 1000).toFixed(1)}s ${line}`);
const results = [];
const check = (ok, label, detail) => {
  results.push({ ok: Boolean(ok), label });
  console.log(
    `${ok ? 'PASS' : 'FAIL'} ${label}${!ok && detail ? ` —— ${JSON.stringify(detail)}` : ''}`
  );
};

setTimeout(() => {
  console.error('FAIL session-badges: 4 分钟硬超时');
  process.exit(2);
}, 240_000).unref();

async function waitFor(fn, label, timeout = 60_000, interval = 300) {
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

function listen(handler) {
  return freePort().then(
    (port) =>
      new Promise((resolve) => {
        const server = createServer(handler);
        server.listen(port, '127.0.0.1', () => resolve({ server, port }));
      })
  );
}

// 假模型：一律回 ok
function provider(req, res) {
  req.resume();
  req.on('end', () => {
    if ((req.url ?? '').includes('/v1/models')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'fake-model-1' }] }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    const events = [
      {
        type: 'message_start',
        message: {
          id: `msg_${Date.now()}`,
          type: 'message',
          role: 'assistant',
          model: 'fake-model-1',
          content: [],
          stop_reason: null,
          usage: { input_tokens: 10, output_tokens: 5 },
        },
      },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 5 } },
      { type: 'message_stop' },
    ];
    for (const event of events)
      res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    res.end();
  });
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
    150_000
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
  const shot = async (file, clip) => {
    const reply = await send('Page.captureScreenshot', {
      format: 'png',
      ...(clip ? { clip: { ...clip, scale: 2 } } : {}),
    });
    writeFileSync(file, Buffer.from(reply.result.data, 'base64'));
  };
  await waitFor(
    () =>
      evaluate(
        'Boolean(window.__stores?.sessions?.getState && window.__stores?.settings?.getState)'
      ),
    'renderer stores',
    90_000
  );
  return { evaluate, shot, close: () => ws.close() };
}

function electronMain(rootPid) {
  const rows = spawnSync('ps', ['-ax', '-o', 'pid=,ppid=,command='], { encoding: 'utf8' })
    .stdout.split('\n')
    .map((line) => line.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/))
    .filter(Boolean)
    .map(([, pid, ppid, command]) => ({ pid: Number(pid), ppid: Number(ppid), command }));
  const mine = new Set([rootPid]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const row of rows)
      if (mine.has(row.ppid) && !mine.has(row.pid)) {
        mine.add(row.pid);
        grew = true;
      }
  }
  return rows.find(
    (row) => mine.has(row.pid) && /Electron/.test(row.command) && !/--type=/.test(row.command)
  )?.pid;
}

async function main() {
  mkdirSync(ENV, { recursive: true });
  mkdirSync(PROJ, { recursive: true });
  writeFileSync(path.join(PROJ, 'README.md'), 'isolated project\n');
  const model = await listen(provider);
  const zip = path.join(OUT, 'plugin.zip');
  const zipped = spawnSync('zip', ['-qr', zip, '.'], {
    cwd: path.join(ROOT, 'scripts/fixtures/session-badge-plugin'),
  });
  if (zipped.status !== 0) throw new Error('zip failed');
  const zipBytes = readFileSync(zip);
  const pluginServer = await listen((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/zip' });
    res.end(zipBytes);
  });
  writeFileSync(
    path.join(ENV, 'settings.json'),
    JSON.stringify({
      'enso-settings': {
        state: {
          providers: [
            {
              id: 'pv-A',
              name: 'Provider A',
              api: 'anthropic-messages',
              apiKey: 'sk-fake-A',
              baseUrl: `http://127.0.0.1:${model.port}`,
              enabled: true,
              models: [{ id: 'fake-model-1' }],
            },
          ],
          defaultModel: { providerId: 'pv-A', modelId: 'fake-model-1' },
          onboarded: true,
          theme: 'light',
          language: 'en',
        },
        version: 2,
      },
    })
  );
  note(`out: ${OUT}`);

  const cdpPort = await freePort();
  const rendererPort = await freePort();
  if (cdpPort === 9222) throw new Error('拒绝使用 9222');
  const stock = createRequire(path.join(ROOT, 'package.json'))('electron');
  // --stock-electron：受限沙箱里拷出来的 UIElement 副本起不来时用原版二进制
  const electron = process.argv.includes('--stock-electron') ? stock : uiElementElectron(stock);
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^(ENSO_|ELECTRON_)/.test(key))
  );
  const log = openSync(path.join(OUT, 'dev.log'), 'a');
  const child = spawn('pnpm', ['dev'], {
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
  const stop = () => {
    try {
      process.kill(-child.pid, 'SIGTERM');
    } catch {}
  };
  try {
    const page = await cdpPage(cdpPort, rendererPort);
    note(`renderer ready (electron main pid=${electronMain(child.pid)})`);

    const ids = await page.evaluate(`(async () => {
      const S = () => window.__stores.sessions.getState();
      const SET = () => window.__stores.settings.getState();
      const project = SET().projects?.find((p) => p.path === ${JSON.stringify(PROJ)}) ?? (await SET().addProject(${JSON.stringify(PROJ)}));
      const out = [];
      for (const title of ['Badge Plain', 'Badge Beta', 'Badge Alpha']) {
        const id = await S().newConversation(project.id);
        S().selectConversation(id);
        const error = await S().send('hi', { providerId: 'pv-A', modelId: 'fake-model-1', cwd: project.path }, undefined, id);
        if (error) return 'error: ' + error;
        S().renameConversation(id, title);
        out.push(id);
      }
      return out;
    })()`);
    check(Array.isArray(ids) && ids.length === 3, '建好 3 个会话', ids);
    const [plain, beta, alpha] = ids;

    const installed = await page.evaluate(`(async () => {
      const api = window.electronAPI.extensionPlugins;
      const staged = await api.stageFromUrl(${JSON.stringify(`http://127.0.0.1:${pluginServer.port}/plugin.zip`)});
      if (!staged.ok) return { step: 'stage', ...staged };
      const perms = staged.preview?.manifest?.permissions ?? staged.preview?.permissions ?? null;
      const committed = await api.commit(staged.preview.token);
      if (!committed.ok) return { step: 'commit', ...committed };
      const enabled = await api.setEnabled(${JSON.stringify(PLUGIN_ID)}, true);
      return { step: 'enable', perms, ...enabled };
    })()`);
    check(installed?.ok, '安装并启用徽标插件', installed);

    const badgesByTitle = () =>
      page.evaluate(`(() => Object.fromEntries(
        [...document.querySelectorAll('[data-enso="session-row"]')].map((row) => [
          row.querySelector('.truncate')?.textContent?.trim() ?? '',
          [...row.querySelectorAll('[data-enso="session-plugin-badges"] > *')].map((el) => ({
            text: el.textContent,
            title: el.getAttribute('title'),
            button: el.tagName === 'BUTTON',
          })),
        ])
      ))()`);
    const seen = await waitFor(
      async () => {
        const rows = await badgesByTitle();
        return rows['Badge Alpha']?.length === 3 && rows['Badge Beta']?.length === 2 ? rows : null;
      },
      '侧栏出现徽标',
      30_000
    ).catch(async (error) => {
      note(`badges not seen: ${JSON.stringify(await badgesByTitle())}`);
      throw error;
    });
    note(`rows: ${JSON.stringify(seen)}`);
    check(
      JSON.stringify(seen['Badge Alpha'].map((b) => b.text)) ===
        JSON.stringify(['3', 'Review', 'PR #12']),
      'Alpha 三枚徽标按清单槽位顺序',
      seen['Badge Alpha']
    );
    check(seen['Badge Beta'][0].text === '99+', 'count 120 显示 99+', seen['Badge Beta']);
    check((seen['Badge Plain'] ?? []).length === 0, '没挂徽标的会话不显示', seen['Badge Plain']);
    check(
      seen['Badge Alpha'][0].title === 'Badge Verify · 未读' &&
        seen['Badge Alpha'][1].title === '看板：Review 列',
      'tooltip 缺省「插件名 · 槽位」，可自定义',
      seen['Badge Alpha']
    );
    check(
      seen['Badge Alpha'][1].button && !seen['Badge Alpha'][0].button,
      '声明了 view 的槽位可点，其余不可点',
      seen['Badge Alpha']
    );

    const rect = await page.evaluate(`(() => {
      const rows = [...document.querySelectorAll('[data-enso="session-row"]')];
      const boxes = rows.map((r) => r.getBoundingClientRect());
      const top = Math.min(...boxes.map((b) => b.top));
      const bottom = Math.max(...boxes.map((b) => b.bottom));
      const left = Math.min(...boxes.map((b) => b.left));
      const right = Math.max(...boxes.map((b) => b.right));
      return { x: Math.max(0, left - 12), y: Math.max(0, top - 40), width: right - left + 24, height: bottom - top + 60 };
    })()`);
    await page.shot(SHOT, rect);
    await page.shot(SHOT.replace('.png', '-full.png'));
    note(`screenshot ${SHOT}`);

    // 点 Review 徽标：切到 Alpha 并打开插件侧栏页
    await page.evaluate(`(() => {
      window.__stores.sessions.getState().selectConversation(${JSON.stringify(plain)});
      const row = [...document.querySelectorAll('[data-enso="session-row"]')].find((r) =>
        r.querySelector('.truncate')?.textContent?.trim() === 'Badge Alpha');
      row.querySelector('[data-enso="session-plugin-badges"] button').click();
    })()`);
    const opened = await waitFor(
      () =>
        page.evaluate(`(() => {
          const S = window.__stores.sessions.getState();
          const active = S.activeId;
          const frame = document.querySelector('iframe[title="看板"]');
          return active === ${JSON.stringify(alpha)} && frame ? { active, frame: frame.tagName } : null;
        })()`),
      '点击徽标切会话并打开插件页',
      15_000
    ).catch(() => null);
    check(opened, '点击可点徽标切到该会话并打开插件侧栏页', opened);
    if (opened) await page.shot(SHOT.replace('.png', '-clicked.png'));

    const metaFile = path.join(ENV, 'extension-plugins', 'session-metadata', `${PLUGIN_ID}.json`);
    const metaPath = await waitFor(
      () => {
        const found = spawnSync('find', [ENV, '-path', `*session-metadata/${PLUGIN_ID}.json`], {
          encoding: 'utf8',
        })
          .stdout.trim()
          .split('\n')
          .filter(Boolean)[0];
        return found || (existsSync(metaFile) ? metaFile : null);
      },
      '元数据落盘',
      10_000
    ).catch(() => null);
    const meta = metaPath ? JSON.parse(readFileSync(metaPath, 'utf8')) : null;
    note(`metadata ${metaPath}: ${JSON.stringify(meta)}`);
    check(
      meta?.version === 1 &&
        meta.sessions?.[alpha]?.column === 'Review' &&
        meta.sessions?.[beta]?.column === 'Doing',
      '元数据按插件按会话落盘',
      meta
    );

    const disabled = await page.evaluate(
      `window.electronAPI.extensionPlugins.setEnabled(${JSON.stringify(PLUGIN_ID)}, false)`
    );
    check(disabled?.ok, '停用插件', disabled);
    const gone = await waitFor(
      async () => {
        const rows = await badgesByTitle();
        return Object.values(rows).every((list) => list.length === 0) ? rows : null;
      },
      '停用后徽标消失',
      10_000
    ).catch(() => null);
    check(gone, '停用后侧栏徽标全部消失', gone);
    await page.shot(SHOT_OFF, rect);
    check(metaPath && existsSync(metaPath), '停用保留元数据文件');
    page.close();
  } finally {
    stop();
    model.server.close();
    pluginServer.server.close();
  }
  const failed = results.filter((r) => !r.ok);
  console.log(
    `\n${results.length - failed.length}/${results.length} passed; screenshots ${SHOT}, ${SHOT_OFF}`
  );
  if (!KEEP && failed.length === 0) rmSync(OUT, { recursive: true, force: true });
  return failed.length === 0 ? 0 : 1;
}

main()
  .then((code) => process.exit(code))
  .catch((error) => {
    console.error(error instanceof Error ? error.stack : error);
    console.error(`out: ${OUT}`);
    process.exit(2);
  });
