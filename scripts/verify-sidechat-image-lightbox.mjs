#!/usr/bin/env node
// 消息图片全屏预览（ZoomableImage 的 ImageLightbox）在「旁路对话」（侧栏 Btw tab）里是否相对视口居中。
//   node scripts/verify-sidechat-image-lightbox.mjs [--keep] [--json=/tmp/x.json]
// 隔离实例：临时 userData + 假 Anthropic 提供商 + Xvfb + CDP，跑真 renderer。
// 旁路对话与主对话各点开一次图片，量预览层相对视口的四边内缩、图片中心偏差，
// 并报告预览层祖先链上会改 containing block 的属性（transform/filter/contain/…）。
// 截图：/tmp/sidechat-image-<phase>-{main,side}-{desktop,mobile}[-title-row].png
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import path from 'node:path';

const REPO = path.resolve(import.meta.dirname, '..');
const argv = process.argv.slice(2);
const KEEP = argv.includes('--keep');
const JSON_OUT = argv.find((arg) => arg.startsWith('--json='))?.slice('--json='.length) ?? null;
/** 截图前缀：修复前跑一次 --phase=before，修复后跑 --phase=after，两套图不会互相覆盖 */
const PHASE = argv.find((arg) => arg.startsWith('--phase='))?.slice('--phase='.length) ?? 'run';
const ELECTRON = createRequire(path.join(REPO, 'package.json'))('electron');
const XVFB = '/usr/bin/Xvfb';
const PROVIDER = { id: 'pv-A', modelId: 'fake-model-1' };
const VIEWPORTS = [
  { id: 'desktop', width: 1440, height: 900, deviceScaleFactor: 1, mobile: false },
  { id: 'mobile', width: 390, height: 844, deviceScaleFactor: 2, mobile: true },
];
const IMAGE = { width: 480, height: 360 };

const startedAt = Date.now();
const ART_DIR = mkdtempSync(path.join(REPO, 'node_modules', '.cache', 'verify-sidechat-'));
const children = [];
const results = [];
const measurements = {};
let fakeServer = null;
let cdp = null;
let finishing = null;

const log = (line) => console.log(line);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const round = (value) => (typeof value === 'number' ? Math.round(value * 100) / 100 : value);

function check(label, ok, detail, { unfixed = false } = {}) {
  const status = ok ? 'PASS' : unfixed ? 'FAIL(before)' : 'FAIL';
  results.push({ label, status, detail });
  log(`${status.padEnd(12)} ${label}  ${detail}`);
}

// ---------- 进程 ----------

function descendants(roots) {
  const listed = spawnSync('ps', ['-ax', '-o', 'pid=,ppid='], { encoding: 'utf8' });
  const byParent = new Map();
  for (const line of listed.stdout?.split('\n') ?? []) {
    const [pid, ppid] = line.trim().split(/\s+/).map(Number);
    if (!pid) continue;
    byParent.set(ppid, [...(byParent.get(ppid) ?? []), pid]);
  }
  const found = new Set(roots);
  const queue = [...roots];
  while (queue.length > 0) {
    for (const pid of byParent.get(queue.shift()) ?? []) {
      if (!found.has(pid)) {
        found.add(pid);
        queue.push(pid);
      }
    }
  }
  return [...found];
}

function killOwned(signal) {
  const roots = children.flatMap(({ child }) => (child.pid ? [child.pid] : []));
  for (const pid of roots) {
    try {
      process.kill(-pid, signal);
    } catch {
      // 这一组已经没人
    }
  }
  for (const pid of descendants(roots)) {
    if (pid === process.pid) continue;
    try {
      process.kill(pid, signal);
    } catch {
      // 已经退出
    }
  }
}

function start(name, command, args, env, cwd = ART_DIR) {
  const logFile = path.join(ART_DIR, `${name}.log`);
  const child = spawn(command, args, {
    cwd,
    env,
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const chunks = [];
  const collect = (buf) => {
    chunks.push(buf);
    if (chunks.length > 600) chunks.shift();
    writeFileSync(logFile, Buffer.concat(chunks).toString('utf8'));
  };
  child.stdout?.on('data', collect);
  child.stderr?.on('data', collect);
  children.push({ name, child, logFile });
  return child;
}

function tail(name) {
  const entry = children.find((item) => item.name === name);
  if (!entry || !existsSync(entry.logFile)) return '';
  return readFileSync(entry.logFile, 'utf8').slice(-2500);
}

function cleanupArtifacts() {
  if (KEEP) {
    log(`--keep: 保留 ${ART_DIR}`);
    return;
  }
  if (ART_DIR.includes(`${path.sep}node_modules${path.sep}.cache${path.sep}`)) {
    rmSync(ART_DIR, { recursive: true, force: true });
  }
}

function finish(code) {
  finishing ??= (async () => {
    try {
      cdp?.close();
    } catch {}
    if (fakeServer) {
      await new Promise((resolve) => fakeServer.close(() => resolve()));
      fakeServer = null;
    }
    if (KEEP) {
      for (const { child } of children) child.unref();
    } else {
      killOwned('SIGTERM');
      await sleep(600);
      killOwned('SIGKILL');
      cleanupArtifacts();
    }
    if (JSON_OUT) writeFileSync(JSON_OUT, JSON.stringify({ results, measurements }, null, 2));
    const failed = results.filter((entry) => entry.status !== 'PASS').length;
    log(
      `\n${results.length - failed} PASS / ${failed} FAIL  (${((Date.now() - startedAt) / 1000).toFixed(1)}s)`
    );
    process.exitCode = code ?? (failed === 0 ? 0 : 1);
    setTimeout(() => process.exit(process.exitCode), 4000).unref();
  })();
  return finishing;
}

setTimeout(() => {
  log('\nFAIL sidechat-image-lightbox: 240s 硬超时');
  log(tail('dev'));
  void finish(2);
}, 240_000).unref();

process.on('uncaughtException', (error) => {
  log(`\nFAIL 未捕获异常: ${error?.stack ?? error}`);
  log(tail('dev'));
  void finish(2);
});
process.on('exit', () => {
  if (!KEEP) killOwned('SIGKILL');
});

// ---------- 端口 / Xvfb ----------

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

async function until(probe, timeoutMs, intervalMs = 150) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    try {
      last = await probe();
      if (last) return last;
    } catch (error) {
      last = error;
    }
    await sleep(intervalMs);
  }
  return null;
}

async function startXvfb() {
  for (let attempt = 0; attempt < 16; attempt++) {
    const display = 120 + Math.floor(Math.random() * 600);
    if (existsSync(`/tmp/.X${display}-lock`) || existsSync(`/tmp/.X11-unix/X${display}`)) continue;
    const child = start(`xvfb-${display}`, XVFB, [
      `:${display}`,
      '-screen',
      '0',
      '1600x1200x24',
      '-nolisten',
      'tcp',
    ]);
    const up = await until(
      () => (child.exitCode !== null ? 'exited' : existsSync(`/tmp/.X11-unix/X${display}`) && 'up'),
      5000
    );
    if (up === 'up') return display;
  }
  throw new Error('Xvfb 起不来');
}

// ---------- 假提供商 ----------

function sseWrite(res, event) {
  res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
}

function textEvents(text) {
  return [
    {
      type: 'message_start',
      message: {
        id: `msg_${Date.now()}`,
        type: 'message',
        role: 'assistant',
        model: PROVIDER.modelId,
        content: [],
        stop_reason: null,
        usage: { input_tokens: 8, output_tokens: 2 },
      },
    },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } },
    { type: 'message_stop' },
  ];
}

function startFakeProvider() {
  const server = createHttpServer((req, res) => {
    req.on('data', () => {});
    req.on('end', () => {
      const url = req.url || '';
      if (url.includes('/v1/models')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: PROVIDER.modelId }] }));
        return;
      }
      if (req.method !== 'POST') {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      for (const event of textEvents('旁路看图的验收回复。')) sseWrite(res, event);
      res.end();
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      fakeServer = server;
      resolve(server.address().port);
    });
  });
}

// ---------- 隔离配置 ----------

function writeFakeSettings(userData, baseUrl) {
  mkdirSync(userData, { recursive: true });
  const state = {
    providers: [
      {
        id: PROVIDER.id,
        name: 'Provider A',
        api: 'anthropic-messages',
        apiKey: 'sk-fake-A',
        baseUrl,
        enabled: true,
        models: [{ id: PROVIDER.modelId }],
      },
    ],
    defaultModel: { providerId: PROVIDER.id, modelId: PROVIDER.modelId },
    onboarded: true,
    theme: 'system',
    language: 'zh-CN',
    titleSummaryEnabled: false,
    secretaryEnabled: false,
    autoCollapseTurns: false,
    collapseLiveActivity: false,
  };
  writeFileSync(
    path.join(userData, 'settings.json'),
    JSON.stringify({ 'enso-settings': { state, version: 19 } })
  );
}

/** 480x360 棋盘图，正中画十字，肉眼就能判断预览层有没有居中 */
const IMAGE_SNIPPET = `
  const canvas = document.createElement('canvas');
  canvas.width = ${IMAGE.width};
  canvas.height = ${IMAGE.height};
  const g = canvas.getContext('2d');
  g.fillStyle = '#0f172a';
  g.fillRect(0, 0, canvas.width, canvas.height);
  for (let x = 0; x < canvas.width; x += 40) {
    for (let y = 0; y < canvas.height; y += 40) {
      g.fillStyle = ((x / 40 + y / 40) | 0) % 2 ? '#1d4ed8' : '#1e293b';
      g.fillRect(x, y, 40, 40);
    }
  }
  g.strokeStyle = '#f59e0b';
  g.lineWidth = 3;
  g.beginPath();
  g.moveTo(canvas.width / 2, 0);
  g.lineTo(canvas.width / 2, canvas.height);
  g.moveTo(0, canvas.height / 2);
  g.lineTo(canvas.width, canvas.height / 2);
  g.stroke();
  return canvas.toDataURL('image/png').split(',')[1];
`;

// ---------- CDP ----------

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

async function pageTarget(port) {
  const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  return (
    list.find((entry) => entry.type === 'page' && String(entry.url).includes('index.html')) ?? null
  );
}

const READY_EXPR = `(() => Boolean(
  window.__stores?.sessions?.getState &&
  window.__stores?.settings?.getState &&
  window.__stores?.sidePanel?.getState &&
  window.electronAPI &&
  document.readyState === 'complete' &&
  document.getElementById('root')
))()`;

async function connectPage(port) {
  const target = await until(() => pageTarget(port), 150_000, 400);
  if (!target?.webSocketDebuggerUrl) throw new Error('没有 index.html 页面目标');
  const page = await Cdp.open(target.webSocketDebuggerUrl);
  await page.send('Runtime.enable');
  await page.send('Page.enable');
  await page.send('Emulation.setFocusEmulationEnabled', { enabled: true });
  const ready = await until(
    async () => ((await page.eval(READY_EXPR)) === true ? true : null),
    180_000,
    400
  );
  if (!ready) throw new Error('renderer 没就绪');
  return page;
}

async function applyViewport(page, viewport) {
  // 覆盖偶尔会被丢掉（切视口后 renderer 自己 resize），对不上就重新下发，别带着上一个视口继续量
  for (let attempt = 0; attempt < 4; attempt++) {
    await page.send('Emulation.setDeviceMetricsOverride', {
      width: viewport.width,
      height: viewport.height,
      deviceScaleFactor: viewport.deviceScaleFactor,
      mobile: viewport.mobile,
    });
    const size = await until(async () => {
      const current = await page.eval(`(() => {
        window.dispatchEvent(new Event('resize'));
        return { w: window.innerWidth, h: window.innerHeight };
      })()`);
      return Math.abs(current.w - viewport.width) <= 2 && Math.abs(current.h - viewport.height) <= 2
        ? current
        : null;
    }, 4000);
    if (size) return size;
  }
  throw new Error(`视口没变成 ${viewport.width}x${viewport.height}`);
}

/** 截图失败只记一行：它不影响任何断言，别让一次 captureScreenshot 超时把整轮结果吞掉 */
async function screenshot(page, name) {
  const file = `/tmp/sidechat-image-${name}.png`;
  // captureScreenshot 在软件渲染下偶尔一挂就是几十秒，重试比一次超时把图丢掉好
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const shot = await page.send(
        'Page.captureScreenshot',
        { format: 'png', captureBeyondViewport: false },
        10_000
      );
      writeFileSync(file, Buffer.from(shot.data, 'base64'));
      return file;
    } catch (error) {
      if (attempt === 2) {
        log(`   截图失败 ${file}: ${error.message}`);
        return null;
      }
      await sleep(500);
    }
  }
  return null;
}

async function clickAt(page, point) {
  for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) {
    await page.send('Input.dispatchMouseEvent', {
      type,
      x: point.x,
      y: point.y,
      button: type === 'mouseMoved' ? 'none' : 'left',
      clickCount: type === 'mouseMoved' ? 0 : 1,
    });
  }
}

async function pressEscape(page) {
  for (const type of ['keyDown', 'keyUp']) {
    await page.send('Input.dispatchKeyEvent', {
      type,
      key: 'Escape',
      code: 'Escape',
      windowsVirtualKeyCode: 27,
      nativeVirtualKeyCode: 27,
    });
  }
}

// ---------- 测量 ----------

const PROBE_ANCESTORS = `(() => {
  const el = document.querySelector('[data-enso="image-lightbox"]');
  if (!el) return [];
  const out = [];
  let node = el.parentElement;
  let depth = 0;
  while (node && depth < 40) {
    const cs = getComputedStyle(node);
    const why = [];
    if (cs.transform && cs.transform !== 'none') why.push('transform=' + cs.transform);
    if (cs.filter && cs.filter !== 'none') why.push('filter=' + cs.filter);
    if (cs.backdropFilter && cs.backdropFilter !== 'none') why.push('backdrop-filter=' + cs.backdropFilter);
    if (cs.perspective && cs.perspective !== 'none') why.push('perspective=' + cs.perspective);
    if (cs.contain && cs.contain !== 'none') why.push('contain=' + cs.contain);
    if (cs.containerType && cs.containerType !== 'normal') why.push('container-type=' + cs.containerType);
    if (cs.willChange && cs.willChange !== 'auto' && /transform|filter|perspective/.test(cs.willChange)) why.push('will-change=' + cs.willChange);
    if (cs.clipPath && cs.clipPath !== 'none') why.push('clip-path');
    if (why.length > 0) {
      const r = node.getBoundingClientRect();
      out.push({
        tag: node.tagName.toLowerCase(),
        slot: node.getAttribute('data-slot') || node.getAttribute('data-enso') || null,
        position: cs.position,
        why,
        rect: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) },
      });
    }
    node = node.parentElement;
    depth += 1;
  }
  return out;
})()`;

const MEASURE = `(() => {
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const el = document.querySelector('[data-enso="image-lightbox"]');
  if (!el) return null;
  const rect = el.getBoundingClientRect();
  const img = el.querySelector('[data-enso="image-lightbox-image"]');
  const imageRect = img ? img.getBoundingClientRect() : null;
  const cs = getComputedStyle(el);
  const parent = el.parentElement;
  return {
    viewport: { w: vw, h: vh },
    position: cs.position,
    offsetParent: parent
      ? {
          tag: parent.tagName.toLowerCase(),
          slot: parent.getAttribute('data-slot') || parent.getAttribute('data-enso') || null,
          position: getComputedStyle(parent).position,
        }
      : null,
    lightbox: { x: rect.x, y: rect.y, w: rect.width, h: rect.height },
    inset: { left: rect.left, top: rect.top, right: vw - rect.right, bottom: vh - rect.bottom },
    image: imageRect
      ? {
          w: imageRect.width,
          h: imageRect.height,
          centerOffsetX: imageRect.x + imageRect.width / 2 - vw / 2,
          centerOffsetY: imageRect.y + imageRect.height / 2 - vh / 2,
        }
      : null,
    panel: (() => {
      const node = document.querySelector('[data-enso="side-panel"]');
      if (!node) return null;
      const r = node.getBoundingClientRect();
      if (r.width < 8 || r.height < 8) return null;
      return { x: r.x, y: r.y, w: r.width, h: r.height };
    })(),
    /** 命中测试：预览层打开时，这些点应该都落在预览层里（模态真的盖住整窗） */
    hit: (() => {
      const describe = (node) => {
        if (!node) return 'none';
        if (node.closest?.('[data-enso="image-lightbox"]')) return 'lightbox';
        return (
          node.tagName.toLowerCase() +
          (node.getAttribute?.('data-enso') ? '[' + node.getAttribute('data-enso') + ']' : '') +
          (node.getAttribute?.('data-slot') ? '[' + node.getAttribute('data-slot') + ']' : '')
        );
      };
      const panel = document.querySelector('[data-enso="side-panel"]');
      const panelRect = panel ? panel.getBoundingClientRect() : null;
      const panelPoint =
        panelRect && panelRect.width > 8
          ? { x: panelRect.x + panelRect.width / 2, y: panelRect.y + panelRect.height / 2 }
          : null;
      return {
        topLeft: describe(document.elementFromPoint(4, 4)),
        bottomLeft: describe(document.elementFromPoint(4, vh - 4)),
        center: describe(document.elementFromPoint(vw / 2, vh / 2)),
        panel: panelPoint
          ? describe(document.elementFromPoint(panelPoint.x, panelPoint.y))
          : 'no-panel',
      };
    })(),
  };
})()`;

function summarize(measurement) {
  if (!measurement) return '没有预览层';
  const { inset, viewport, image, offsetParent } = measurement;
  const off = Math.max(
    Math.abs(inset.left),
    Math.abs(inset.top),
    Math.abs(inset.right),
    Math.abs(inset.bottom)
  );
  return [
    `视口 ${viewport.w}x${viewport.h}`,
    `预览层 ${round(measurement.lightbox.w)}x${round(measurement.lightbox.h)}`,
    `内缩 L${round(inset.left)} T${round(inset.top)} R${round(inset.right)} B${round(inset.bottom)}`,
    `最大偏差 ${round(off)}px`,
    image ? `图片中心偏移 ${round(image.centerOffsetX)},${round(image.centerOffsetY)}` : '无图片',
    offsetParent ? `定位父级 ${offsetParent.tag}[${offsetParent.slot ?? '-'}]` : '定位父级 html',
    `命中 中心=${measurement.hit?.center ?? '-'} 侧栏=${measurement.hit?.panel ?? '-'}`,
  ].join(' | ');
}

// ---------- 页面动作 ----------

async function bootConversation(page, projectPath) {
  const raw = await page.eval(`(async () => {
    const settings = window.__stores.settings;
    const sessions = window.__stores.sessions;
    settings.setState({ onboarded: true, language: 'zh-CN', titleSummaryEnabled: false });
    const project = await settings.getState().addProject(${JSON.stringify(projectPath)});
    const id = await sessions.getState().newConversation(project.id);
    if (!id) return JSON.stringify({ ok: false, error: 'newConversation 返回空' });
    return JSON.stringify({ ok: true, id, projectId: project.id, cwd: project.path });
  })()`);
  const parsed = JSON.parse(raw);
  if (!parsed.ok) throw new Error(parsed.error || '建会话失败');
  return parsed;
}

async function sendWithImage(page, conversationId, cwd, text) {
  const raw = await page.eval(`(async () => {
    const base64 = (() => {${IMAGE_SNIPPET}})();
    const err = await window.__stores.sessions.getState().send(
      ${JSON.stringify(text)},
      { providerId: ${JSON.stringify(PROVIDER.id)}, modelId: ${JSON.stringify(PROVIDER.modelId)}, cwd: ${JSON.stringify(cwd)} },
      [{ data: base64, mimeType: 'image/png' }],
      ${JSON.stringify(conversationId)}
    );
    return JSON.stringify({ err: err ?? null });
  })()`);
  const parsed = JSON.parse(raw);
  if (parsed.err) throw new Error(`send 被拒绝: ${parsed.err}`);
}

/** title-row 外壳（mac/win/web）给侧栏内容层挂的 clip-path，Linux 上没有，按源码原样取来做对照 */
function titleRowClipPath() {
  const source = readFileSync(
    path.join(REPO, 'src/renderer/components/sidepanel/SidePanel.tsx'),
    'utf8'
  );
  const match = /const TITLE_ROW_SEAM_CLIP =\s*\n?\s*'([^']+)'/.exec(source);
  if (!match) throw new Error('SidePanel.tsx 里没找到 TITLE_ROW_SEAM_CLIP');
  return match[1];
}

const APPLY_CLIP = (clip) => `(() => {
  const aside = document.querySelector('[data-enso="side-panel"]');
  if (!aside) return null;
  const target = [...aside.querySelectorAll('div')].find(
    (node) =>
      node.className.includes('h-full') &&
      node.className.includes('flex-col') &&
      node.className.includes('relative')
  );
  if (!target) return null;
  target.setAttribute('data-verify-clip', '1');
  target.style.clipPath = ${JSON.stringify(clip)};
  return target.className;
})()`;

const CLEAR_CLIP = `(() => {
  const target = document.querySelector('[data-verify-clip="1"]');
  if (target) {
    target.style.clipPath = '';
    target.removeAttribute('data-verify-clip');
  }
  return true;
})()`;

async function dumpState(page, label) {
  const state = await page.eval(`(() => {
    const sessions = window.__stores.sessions.getState();
    const active = sessions.conversations[sessions.activeId] || null;
    const list = Object.values(sessions.conversations).map((c) => ({
      id: c.id,
      btwParentId: c.btwParentId ?? null,
      status: c.status,
      started: c.started === true,
      messages: (c.messages ?? []).length,
      imageParts: (c.messages ?? []).reduce(
        (n, m) => n + (m.content ?? []).filter((p) => p.type === 'image').length,
        0
      ),
    }));
    const scope = (sel) => {
      const node = document.querySelector(sel);
      if (!node) return null;
      return {
        buttons: node.querySelectorAll('button').length,
        withImg: [...node.querySelectorAll('button')].filter((b) => b.querySelector('img')).length,
        imgs: node.querySelectorAll('img').length,
        text: (node.textContent || '').slice(0, 120),
      };
    };
    return {
      activeId: sessions.activeId,
      activeMessages: active ? (active.messages ?? []).length : null,
      conversations: list,
      timeline: scope('[data-enso="timeline"]'),
      sidePanel: scope('[data-enso="side-panel"]'),
      userBubbles: document.querySelectorAll('[data-enso="message-user"]').length,
      tabs: [...document.querySelectorAll('.dv-tab')].map((t) => (t.textContent || '').trim()),
    };
  })()`);
  log(`   [dump ${label}] ${JSON.stringify(state)}`);
  return state;
}

async function imageTriggerPoint(page, scopeSelector) {
  return page.eval(`(() => {
    const scope = document.querySelector(${JSON.stringify(scopeSelector)});
    if (!scope) return null;
    const buttons = [...scope.querySelectorAll('button')].filter((b) => {
      const img = b.querySelector('img');
      if (!img) return false;
      const rect = b.getBoundingClientRect();
      return rect.width > 8 && rect.height > 8;
    });
    const node = buttons.at(-1);
    if (!node) return null;
    node.scrollIntoView({ block: 'center' });
    const rect = node.getBoundingClientRect();
    return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
  })()`);
}

async function openBtwTab(page) {
  await page.eval(`(() => { document.activeElement?.blur?.(); return true; })()`);
  for (const type of ['keyDown', 'keyUp']) {
    await page.send('Input.dispatchKeyEvent', {
      type,
      key: 'b',
      code: 'KeyB',
      windowsVirtualKeyCode: 66,
      nativeVirtualKeyCode: 66,
      modifiers: 10,
    });
  }
}

async function btwSessionId(page, parentId) {
  return page.eval(`(() => {
    const conversations = window.__stores.sessions.getState().conversations;
    const entry = Object.values(conversations).find((c) => c.btwParentId === ${JSON.stringify(parentId)});
    return entry ? entry.id : null;
  })()`);
}

async function measureLightbox(page) {
  const measurement = await page.eval(MEASURE);
  const ancestors = await page.eval(PROBE_ANCESTORS);
  return { measurement, ancestors };
}

function assertCentered(label, measurement, ancestors) {
  if (!measurement) {
    check(`${label} 预览层出现`, false, '点开后没有 [data-enso="image-lightbox"]');
    return;
  }
  const off = Math.max(
    Math.abs(measurement.inset.left),
    Math.abs(measurement.inset.top),
    Math.abs(measurement.inset.right),
    Math.abs(measurement.inset.bottom)
  );
  const centerOff = measurement.image
    ? Math.max(Math.abs(measurement.image.centerOffsetX), Math.abs(measurement.image.centerOffsetY))
    : Number.POSITIVE_INFINITY;
  check(`${label} 预览层铺满视口`, off <= 1, summarize(measurement), { unfixed: true });
  check(`${label} 图片相对视口居中`, centerOff <= 2, `中心偏差 ${round(centerOff)}px`, {
    unfixed: true,
  });
  const hit = measurement.hit;
  check(
    `${label} 预览层盖住整窗（含侧栏区）`,
    hit.topLeft === 'lightbox' && hit.bottomLeft === 'lightbox' && hit.center.includes('lightbox'),
    `命中 TL=${hit.topLeft} BL=${hit.bottomLeft} 中心=${hit.center} 侧栏=${hit.panel}`,
    { unfixed: true }
  );
  if (measurement.panel) {
    check(`${label} 侧栏区也被预览层盖住`, hit.panel === 'lightbox', `侧栏中心命中 ${hit.panel}`, {
      unfixed: true,
    });
  }
  // 只作诊断打印，不算断言：实测 container-type: inline-size（时间线根的 @container）
  // 并不会把 position: fixed 的 containing block 抢走，写成断言会是假阳性。
  const culprits = ancestors.filter((entry) => entry.why.length > 0);
  log(
    `   祖先诊断 ${culprits.length === 0 ? '无 transform/filter/contain/clip-path' : culprits.map((entry) => `${entry.tag}[${entry.slot ?? '-'}] ${entry.why.join(',')}`).join(' / ')}`
  );
}

// ---------- 主流程 ----------

async function bootApp() {
  const display = await startXvfb();
  log(`   Xvfb :${display}`);
  const providerPort = await startFakeProvider();
  log(`   假提供商 127.0.0.1:${providerPort}`);
  const userData = path.join(ART_DIR, 'user-data');
  writeFakeSettings(userData, `http://127.0.0.1:${providerPort}`);
  const projectPath = path.join(ART_DIR, 'project');
  mkdirSync(projectPath, { recursive: true });
  writeFileSync(path.join(projectPath, 'README.md'), 'sidechat image lightbox verify\n');

  let cdpPort = await freePort();
  while (cdpPort === 9222) cdpPort = await freePort();
  const clean = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^(ENSO_|ELECTRON_|VITE_)/.test(key))
  );
  const env = {
    ...clean,
    DISPLAY: `:${display}`,
    ENSO_USER_DATA_DIR: userData,
    ENSO_CDP_PORT: String(cdpPort),
    ENSO_VERIFY: '1',
    VITE_ENSO_EXPOSE_STORES: '1',
    ELECTRON_EXEC_PATH: ELECTRON,
  };
  // 本机没有 pnpm 可执行文件，直接跑 `pnpm dev` 等同的 electron-vite dev（predev 的 rtk:prepare 预先做过）
  start('dev', path.join(REPO, 'node_modules', '.bin', 'electron-vite'), ['dev'], env, REPO);
  log(`   electron-vite dev (cdp 127.0.0.1:${cdpPort})`);
  const page = await connectPage(cdpPort);
  cdp = page;
  const session = await bootConversation(page, projectPath);
  log(`   conversation ${session.id}`);
  return { page, session, projectPath };
}

async function runViewport(page, session, projectPath, viewport) {
  log(`\n=== 视口 ${viewport.width}x${viewport.height} (${viewport.id}) ===`);
  await applyViewport(page, viewport);
  await sleep(800);

  if (!session.mainImageSent) {
    await sendWithImage(page, session.id, projectPath, '主对话带图');
    session.mainImageSent = true;
  }
  const mainPoint = await until(() => imageTriggerPoint(page, '[data-enso="timeline"]'), 30_000);
  if (!mainPoint) {
    await dumpState(page, `main-${viewport.id}`);
    check(`[${viewport.id}] 主对话 图片缩略图出现`, false, 'timeline 里没有可点的图片按钮');
  } else {
    await clickAt(page, mainPoint);
    const opened = await until(
      () =>
        page
          .eval(`Boolean(document.querySelector('[data-enso="image-lightbox"]'))`)
          .then((open) => (open ? true : null)),
      8_000
    );
    if (!opened) {
      check(`[${viewport.id}] 主对话 预览层出现`, false, '点开后没有预览层');
    } else {
      await sleep(250);
      const { measurement, ancestors } = await measureLightbox(page);
      measurements[`main_${viewport.id}`] = { measurement, ancestors };
      assertCentered(`[${viewport.id}] 主对话`, measurement, ancestors);
      log(`   截图 ${await screenshot(page, `${PHASE}-main-${viewport.id}`)}`);
      await pressEscape(page);
      await until(
        () =>
          page
            .eval(`Boolean(document.querySelector('[data-enso="image-lightbox"]'))`)
            .then((open) => (open ? null : true)),
        5_000
      );
    }
  }

  if (!session.btwId) {
    await openBtwTab(page);
    const found = await until(() => btwSessionId(page, session.id), 30_000);
    if (!found) {
      await dumpState(page, `btw-${viewport.id}`);
      throw new Error('没等到旁路会话');
    }
    session.btwId = found;
    log(`   旁路会话 ${session.btwId}`);
  }
  await until(
    () =>
      page
        .eval(
          `Boolean(document.querySelector('[data-enso="side-panel"]')?.getClientRects().length)`
        )
        .then((open) => (open ? true : null)),
    15_000
  );

  if (!session.btwImageSent) {
    await sendWithImage(page, session.btwId, projectPath, '旁路带图');
    session.btwImageSent = true;
  }
  const sidePoint = await until(() => imageTriggerPoint(page, '[data-enso="side-panel"]'), 40_000);
  if (!sidePoint) {
    await dumpState(page, `side-${viewport.id}`);
    check(`[${viewport.id}] 旁路对话 图片缩略图出现`, false, '侧栏里没有可点的图片按钮');
    return;
  }
  await clickAt(page, sidePoint);
  const opened = await until(
    () =>
      page
        .eval(`Boolean(document.querySelector('[data-enso="image-lightbox"]'))`)
        .then((open) => (open ? true : null)),
    8_000
  );
  if (!opened) {
    check(`[${viewport.id}] 旁路对话 预览层出现`, false, '点开后没有预览层');
    return;
  }
  await sleep(250);
  const { measurement, ancestors } = await measureLightbox(page);
  measurements[`side_${viewport.id}`] = { measurement, ancestors };
  assertCentered(`[${viewport.id}] 旁路对话`, measurement, ancestors);
  log(`   截图 ${await screenshot(page, `${PHASE}-side-${viewport.id}`)}`);

  // 对照实验：mac / win / web 的 title-row 外壳给侧栏内容层挂 clip-path，Linux 没有这一层。
  // 按源码原样挂上去，量同一个预览层会不会被侧栏的形状裁掉。
  // 只有侧栏是「窄侧列」时裁切才看得出来：窄视口下侧栏变成整宽抽屉，clip 形状不再和视口有差异，
  // 那种情况不做断言，否则这条会随抽屉有没有生效随机翻转。
  const sideIsColumn =
    measurement.panel !== null && measurement.panel.w < measurement.viewport.w * 0.6;
  const clip = titleRowClipPath();
  const applied = await page.eval(APPLY_CLIP(clip));
  if (!applied) {
    check(`[${viewport.id}] 旁路对话 title-row 对照实验可执行`, false, '找不到侧栏内容层');
  } else if (!sideIsColumn) {
    log(
      `   跳过 title-row 裁切对照：侧栏整宽（${round(measurement.panel?.w ?? 0)}px / 视口 ${measurement.viewport.w}px）`
    );
    await sleep(250);
    await page.eval(CLEAR_CLIP);
  } else {
    await sleep(250);
    const clipped = await measureLightbox(page);
    measurements[`side_${viewport.id}_titleRow`] = clipped;
    check(
      `[${viewport.id}] 旁路对话 title-row clip-path 下预览层不被裁`,
      clipped.measurement?.hit.center === 'lightbox',
      `侧栏 ${round(measurement.panel.w)}px 命中 中心=${clipped.measurement?.hit.center ?? '-'} 左下=${clipped.measurement?.hit.bottomLeft ?? '-'} | clip=${clip.slice(0, 40)}…`,
      { unfixed: true }
    );
    log(`   截图 ${await screenshot(page, `${PHASE}-side-${viewport.id}-title-row`)}`);
    await page.eval(CLEAR_CLIP);
  }

  await pressEscape(page);
  await until(
    () =>
      page
        .eval(`Boolean(document.querySelector('[data-enso="image-lightbox"]'))`)
        .then((open) => (open ? null : true)),
    5_000
  );
}

async function main() {
  const { page, session, projectPath } = await bootApp();
  for (const viewport of VIEWPORTS) {
    await runViewport(page, session, projectPath, viewport);
  }
  await finish();
}

void main();
