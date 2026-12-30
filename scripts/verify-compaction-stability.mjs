#!/usr/bin/env node
// 上下文压缩状态切换稳定性验收：隔离 userData + 注入长对话，
// 依次模拟 queued → running → reconcile(summary 插入) → done(notice 钉住)，
// 逐帧采样 scrollTop / scrollHeight / 行位置，并截图。
//
//   VITE_ENSO_EXPOSE_STORES=1 pnpm build
//   xvfb-run -a node scripts/verify-compaction-stability.mjs [--keep]
//
// 截图：/tmp/compaction-*.png

import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, openSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { uiElementElectron } from './verify-electron.mjs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const KEEP = process.argv.includes('--keep');
const OUT = mkdtempSync('/tmp/enso-compaction-stability-');
const USER_DATA = path.join(OUT, 'userData');
const PROJ = path.join(OUT, 'proj');
const SHOTS = {
  beforeBottom: '/tmp/compaction-before-bottom.png',
  running: '/tmp/compaction-running.png',
  doneBottom: '/tmp/compaction-done-bottom.png',
  midBefore: '/tmp/compaction-mid-before.png',
  midDone: '/tmp/compaction-mid-done.png',
};
const VIEWPORT = { width: 1100, height: 850 };
const SCRATCH = '/tmp/compaction-stability-visible';

const children = new Set();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const START = Date.now();
const log = (line) => console.log(`+${((Date.now() - START) / 1000).toFixed(1)}s ${line}`);
const results = [];
const check = (ok, label, detail) => {
  results.push({ ok: Boolean(ok), label });
  console.log(
    `${ok ? 'PASS' : 'FAIL'} ${label}${!ok && detail !== undefined ? ` —— ${JSON.stringify(detail).slice(0, 600)}` : ''}`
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

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(signal, () => shutdown(130));
}

setTimeout(() => {
  console.error('hard timeout (180s)');
  shutdown(2);
}, 180_000).unref();

async function waitFor(probe, label, timeout = 60_000, interval = 200) {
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
        ? `: ${JSON.stringify(last).slice(0, 400)}`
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
      }, 30_000);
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

const longText = (label, lines) =>
  Array.from(
    { length: lines },
    (_, i) => `${label} 第 ${i + 1} 行：这是一段用于撑开聊天时间线的正文内容。`
  ).join('\n');

function fixtureMessages() {
  const base = Date.now() - 300_000;
  const messages = [];
  for (let i = 0; i < 10; i++) {
    messages.push({
      role: 'user',
      messageId: `msg-u-${i}`,
      entryId: `u-${i}`,
      timestamp: base + i * 8000,
      content: [{ type: 'text', text: `问题 ${i + 1}：${longText('用户', 2)}` }],
    });
    messages.push({
      role: 'assistant',
      messageId: `msg-a-${i}`,
      model: 'sim-model',
      timestamp: base + i * 8000 + 3000,
      stopReason: 'stop',
      content: [{ type: 'text', text: `${longText(`回答 ${i + 1}`, 8)}` }],
    });
  }
  return messages;
}

async function main() {
  spawnSync('mkdir', ['-p', USER_DATA, PROJ, SCRATCH]);
  writeFileSync(path.join(PROJ, 'README.md'), '# compaction stability verify\n');
  writeFakeSettings(USER_DATA);

  const cdpPort = await freePort();
  const stock = createRequire(path.join(ROOT, 'package.json'))('electron');
  const electron = uiElementElectron(stock);
  const clean = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^(ENSO_|ELECTRON_)/.test(key))
  );
  const desktopLog = openSync(path.join(OUT, 'desktop.log'), 'a');
  const child = spawn(
    electron,
    [
      '--disable-renderer-backgrounding',
      '--disable-background-timer-throttling',
      '--disable-backgrounding-occluded-windows',
      '.',
    ],
    {
      cwd: ROOT,
      env: {
        ...clean,
        ENSO_USER_DATA_DIR: USER_DATA,
        ENSO_CDP_PORT: String(cdpPort),
        ENSO_VERIFY: '1',
        ENSO_VERIFY_SHOW: '1',
      },
      stdio: ['ignore', desktopLog, desktopLog],
    }
  );
  children.add(child);

  const target = await waitFor(async () => {
    const list = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json();
    return list.find((t) => t.type === 'page' && /\/renderer\/index\.html/.test(t.url));
  }, 'desktop main window');
  const cdp = await Cdp.open(target.webSocketDebuggerUrl);
  await cdp.send('Runtime.enable');
  await cdp.send('Page.enable');
  await cdp.send('Page.bringToFront');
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

  const messages = fixtureMessages();
  const id = await cdp.eval(`(async () => {
    const settings = window.__stores.settings;
    const sessions = window.__stores.sessions;
    settings.setState({
      onboarded: true,
      language: 'zh-CN',
      collapseCompletedActivity: false,
      collapseLiveActivity: false,
      compactReadOnlyTools: false,
      autoCollapseTurns: false,
      autoCollapseOldTurns: false,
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
          title: '压缩稳定性验收',
          started: true,
          status: 'idle',
          historyBaseIndex: 0,
          messages: ${JSON.stringify(messages)},
          compaction: undefined,
          compactionNoticeAt: undefined,
        },
      },
    }));
    return id;
  })()`);
  log(`conversation ${id}`);

  await waitFor(
    () =>
      cdp.eval(
        `!!document.querySelector('[data-enso="timeline"]') && document.querySelectorAll('[data-nav-key]').length >= 6`
      ),
    'timeline rows render',
    30_000
  );
  await sleep(1200);

  // 在页面里装逐帧采样器
  await cdp.eval(`(() => {
    const style = document.createElement('style');
    style.textContent = '*,*::before,*::after{animation:none!important;transition:none!important}';
    document.head.appendChild(style);
    const probe = {
      live: false,
      step: 'boot',
      frame: 0,
      samples: [],
      raf: 0,
    };
    window.__compactionProbe = probe;
    const round = (n) => Math.round(n * 10) / 10;
    const ids = new WeakMap();
    let nextId = 1;
    const elemId = (el) => {
      let id = ids.get(el);
      if (!id) { id = nextId++; ids.set(el, id); }
      return id;
    };
    const sample = () => {
      const host = document.querySelector('[data-enso="timeline"]');
      const scroller = host?.querySelector('[data-virtuoso-scroller]');
      if (!scroller) return;
      const view = scroller.getBoundingClientRect();
      const rows = [...scroller.querySelectorAll('[data-nav-key]')].map((el) => {
        const r = el.getBoundingClientRect();
        const text = (el.textContent ?? '').replace(/\\s+/g, ' ').trim();
        const progress = /正在压缩|本轮结束后压缩/.test(text);
        const notice = /上下文已压缩|已验证上下文已压缩|记忆上下文已压缩/.test(text);
        return {
          key: el.getAttribute('data-nav-key'),
          id: elemId(el),
          top: round(r.top - view.top),
          bottom: round(r.bottom - view.top),
          h: round(r.height),
          progress,
          notice,
          text: text.slice(0, 60),
        };
      });
      probe.samples.push({
        f: probe.frame++,
        t: Math.round(performance.now()),
        step: probe.step,
        st: round(scroller.scrollTop),
        sh: scroller.scrollHeight,
        ch: scroller.clientHeight,
        gap: round(scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight),
        rowCount: rows.length,
        rows,
      });
    };
    probe.start = () => {
      probe.live = true;
      probe.frame = 0;
      probe.samples = [];
      const tick = () => {
        if (!probe.live) return;
        probe.raf = requestAnimationFrame(() => {
          if (!probe.live) return;
          // 等本帧布局 / ResizeObserver / paint 完成后再采样，记录用户实际看到的画面
          setTimeout(() => {
            if (!probe.live) return;
            sample();
            tick();
          }, 0);
        });
      };
      tick();
    };
    probe.stop = () => {
      probe.live = false;
      cancelAnimationFrame(probe.raf);
    };
    return true;
  })()`);

  const frames = (n) =>
    cdp.eval(`new Promise((resolve) => {
      let left = ${n};
      const tick = () => { if (--left <= 0) resolve(true); else requestAnimationFrame(tick); };
      requestAnimationFrame(tick);
    })`);

  const setStep = (step) => cdp.eval(`window.__compactionProbe.step = ${JSON.stringify(step)}`);

  const scrollBottom = () =>
    cdp.eval(`(() => {
      const host = document.querySelector('[data-enso="timeline"]');
      const scroller = host?.querySelector('[data-virtuoso-scroller]');
      if (!scroller) return false;
      scroller.scrollTop = scroller.scrollHeight;
      return true;
    })()`);

  const queueCompaction = (state) =>
    cdp.eval(`(() => {
      window.__stores.sessions.setState((state) => {
        const conv = state.conversations[${JSON.stringify(currentId)}];
        return { conversations: { ...state.conversations, [${JSON.stringify(currentId)}]: { ...conv, compaction: ${JSON.stringify(state)} } } };
      });
      return true;
    })()`);

  const reconcileMessages = (cutIndex) =>
    cdp.eval(`(() => {
      const summary = {
        role: 'compactionSummary',
        messageId: 'compaction-summary-1',
        content: [{ type: 'text', text: 'COMPACT SUMMARY: 前 9 轮对话已压缩为摘要。' }],
        tokensBefore: 42000,
        timestamp: Date.now(),
      };
      window.__stores.sessions.setState((state) => {
        const conv = state.conversations[${JSON.stringify(currentId)}];
        const next = [...conv.messages];
        const at = Math.max(0, Math.min(next.length, ${cutIndex}));
        next.splice(at, 0, summary);
        return {
          conversations: {
            ...state.conversations,
            [${JSON.stringify(currentId)}]: { ...conv, messages: next, historyBaseIndex: 0 },
          },
        };
      });
      return true;
    })()`);

  const finishCompaction = () =>
    cdp.eval(`(() => {
      window.__stores.sessions.setState((state) => {
        const conv = state.conversations[${JSON.stringify(currentId)}];
        return {
          conversations: {
            ...state.conversations,
            [${JSON.stringify(currentId)}]: {
              ...conv,
              compaction: undefined,
              compactionNoticeAt: (conv.historyBaseIndex ?? 0) + (conv.messages?.length ?? 0),
            },
          },
        };
      });
      return true;
    })()`);

  let currentId = id;

  // 1) 贴底场景
  await scrollBottom();
  await sleep(500);
  await cdp.eval(`window.__compactionProbe.start()`);
  await setStep('before');
  await frames(8);
  await screenshot(cdp, SHOTS.beforeBottom);

  await setStep('queued');
  await queueCompaction('queued');
  await frames(16);
  await setStep('running');
  await queueCompaction('running');
  await frames(16);
  await screenshot(cdp, SHOTS.running);
  await setStep('reconcile');
  await reconcileMessages(16);
  await frames(16);
  await setStep('done');
  await finishCompaction();
  await frames(24);
  await screenshot(cdp, SHOTS.doneBottom);
  await cdp.eval(`window.__compactionProbe.stop()`);
  const bottomSamples = await cdp
    .eval(`JSON.stringify(window.__compactionProbe.samples)`)
    .then(JSON.parse);
  writeFileSync('/tmp/compaction-stability-bottom.json', JSON.stringify(bottomSamples, null, 2));

  // 2) 中途上滑阅读场景
  currentId = await cdp.eval(`(async () => {
    const settings = window.__stores.settings;
    const sessions = window.__stores.sessions;
    const project = settings.getState().projects.find((p) => p.path === ${JSON.stringify(PROJ)});
    if (!project) throw new Error('missing project');
    const nextId = await sessions.getState().newConversation(project.id);
    if (!nextId) throw new Error('newConversation returned empty');
    sessions.setState((state) => ({
      activeId: nextId,
      conversations: {
        ...state.conversations,
        [nextId]: {
          ...state.conversations[nextId],
          title: '压缩稳定性验收（上滑）',
          started: true,
          status: 'idle',
          historyBaseIndex: 0,
          messages: ${JSON.stringify(messages)},
          compaction: undefined,
          compactionNoticeAt: undefined,
        },
      },
    }));
    return nextId;
  })()`);
  log(`mid conversation ${currentId}`);
  await waitFor(
    () =>
      cdp.eval(
        `!!document.querySelector('[data-enso="timeline"]') && document.querySelectorAll('[data-nav-key]').length >= 6 && !document.querySelector('[data-enso="timeline"]')?.textContent.includes('上下文已压缩')`
      ),
    'timeline remount',
    30_000
  );
  await sleep(800);
  // 用户滚动到中间：先滚轮标记用户意图，再设 scrollTop，等 userScrolling 过期
  await cdp.eval(`(() => {
    const host = document.querySelector('[data-enso="timeline"]');
    const scroller = host?.querySelector('[data-virtuoso-scroller]');
    if (!scroller) return false;
    host.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: -120 }));
    scroller.scrollTop = Math.max(0, Math.round(scroller.scrollHeight * 0.35));
    return true;
  })()`);
  await sleep(900);
  await setStep('mid-before');
  await cdp.eval(`window.__compactionProbe.start()`);
  await frames(8);
  await screenshot(cdp, SHOTS.midBefore);
  await setStep('mid-queued');
  await queueCompaction('queued');
  await frames(12);
  await setStep('mid-running');
  await queueCompaction('running');
  await frames(12);
  await setStep('mid-reconcile');
  await reconcileMessages(2);
  await frames(16);
  await setStep('mid-done');
  await finishCompaction();
  await frames(24);
  await screenshot(cdp, SHOTS.midDone);
  await cdp.eval(`window.__compactionProbe.stop()`);
  const midSamples = await cdp
    .eval(`JSON.stringify(window.__compactionProbe.samples)`)
    .then(JSON.parse);
  writeFileSync('/tmp/compaction-stability-mid.json', JSON.stringify(midSamples, null, 2));

  cdp.close();

  // 报告并断言：每个阶段内 scrollTop 与稳定行位置不应跳变
  function summarize(label, samples) {
    const byStep = new Map();
    for (const s of samples) {
      if (!byStep.has(s.step)) byStep.set(s.step, []);
      byStep.get(s.step).push(s);
    }
    console.log(`\n=== ${label} ===`);
    for (const [step, list] of byStep) {
      const sts = [...new Set(list.map((s) => s.st))];
      const shs = [...new Set(list.map((s) => s.sh))];
      const rows = [...new Set(list.map((s) => s.rowCount))];
      const progress = list.some((s) => s.rows.some((r) => r.progress));
      const notice = list.some((s) => s.rows.some((r) => r.notice));
      console.log(
        `${step.padEnd(12)} scrollTop=[${sts.join(',')}] scrollHeight=[${shs.join(',')}] rows=[${rows.join(',')}] gap=[${[...new Set(list.map((s) => s.gap))].join(',')}] progress=${progress} notice=${notice}`
      );
    }
    // 同一步骤内 scrollTop / scrollHeight 的最大波动
    let maxWithinStepSt = 0;
    let maxWithinStepSh = 0;
    for (const list of byStep.values()) {
      const sts = list.map((s) => s.st);
      const shs = list.map((s) => s.sh);
      maxWithinStepSt = Math.max(maxWithinStepSt, Math.max(...sts) - Math.min(...sts));
      maxWithinStepSh = Math.max(maxWithinStepSh, Math.max(...shs) - Math.min(...shs));
    }
    // 稳定行的位置波动：取在 before 步骤可见、后续每步都可见的中间行
    const steps = [...byStep.keys()];
    const first = byStep.get(steps[0]);
    const candidates = first[0]?.rows.filter((r) => r.top >= 80 && r.bottom <= 650) ?? [];
    let maxRowShift = 0;
    let anchorKey = null;
    for (const cand of candidates) {
      let minTop = Infinity;
      let maxTop = -Infinity;
      let presentAll = true;
      for (const step of steps) {
        const tops = byStep
          .get(step)
          .map((s) => s.rows.find((r) => r.key === cand.key)?.top)
          .filter((v) => v !== undefined);
        if (tops.length === 0) {
          presentAll = false;
          break;
        }
        minTop = Math.min(minTop, ...tops);
        maxTop = Math.max(maxTop, ...tops);
      }
      if (presentAll && maxTop - minTop > maxRowShift) {
        maxRowShift = maxTop - minTop;
        anchorKey = cand.key;
      }
    }
    const allGaps = samples.map((s) => s.gap);
    const maxGap = Math.max(...allGaps);
    const firstSample = byStep.get(steps[0])?.at(-1);
    const visible = (sample, row) =>
      row.top >= 0 && row.bottom <= (sample?.ch ?? Number.POSITIVE_INFINITY);
    const firstVisible = new Map(
      (firstSample?.rows ?? [])
        .filter((row) => visible(firstSample, row))
        .map((row) => [row.text, row])
    );
    let remounts = 0;
    for (const step of steps.slice(1)) {
      const sample = byStep.get(step).at(-1);
      for (const row of sample?.rows ?? []) {
        if (!visible(sample, row)) continue;
        const before = firstVisible.get(row.text);
        if (before && (before.id !== row.id || before.key !== row.key)) remounts += 1;
      }
    }
    return { maxWithinStepSt, maxWithinStepSh, maxRowShift, anchorKey, maxGap, remounts };
  }

  const bottom = summarize('贴底场景', bottomSamples);
  const mid = summarize('上滑中途场景', midSamples);
  writeFileSync('/tmp/compaction-stability-report.json', JSON.stringify({ bottom, mid }, null, 2));
  console.log('\nsummary', JSON.stringify({ bottom, mid }));

  // 基础功能断言：三阶段状态行都能渲染
  const bottomSteps = new Set(bottomSamples.map((s) => s.step));
  const sawProgress = bottomSamples.some((s) => s.rows.some((r) => r.progress));
  const sawNotice = bottomSamples.some((s) => s.rows.some((r) => r.notice));
  check(bottomSteps.has('running'), '运行阶段被采样');
  check(sawProgress, '压缩中状态行出现');
  check(sawNotice, '压缩完成提示行出现');
  check(bottom.maxWithinStepSt <= 2, '贴底场景阶段内 scrollTop 无抖动', bottom);
  check(bottom.maxGap <= 2, '贴底场景新增状态行同帧贴底，无裁切帧', bottom);
  check(bottom.remounts === 0, '贴底场景保留消息行不重挂', bottom);
  check(mid.maxRowShift <= 2, '上滑场景稳定行位置无跳动', mid);
  check(mid.remounts === 0, '上滑场景保留消息行不重挂', mid);

  const failed = results.filter((r) => !r.ok);
  log(`${results.length - failed.length}/${results.length} checks passed`);
  shutdown(failed.length === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error(error);
  shutdown(1);
});
