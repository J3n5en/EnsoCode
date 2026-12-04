#!/usr/bin/env node
// 测量隔离实例里 settings.json 被整份重写的次数，并按顶层键 / 会话字段归因。
//   VITE_ENSO_EXPOSE_STORES=1 pnpm build && node scripts/verify-settings-write-churn.mjs --label before
// 合成 1043 条会话（918 条归档），不读真实 userData。假模型跑约 90 秒。
// 3 分钟硬超时；结束时杀掉子进程并删掉隔离目录。--self-test 只跑 diff 自检。

import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { uiElementElectron } from './verify-electron.mjs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const START = Date.now();
const HARD_MS = 180_000;
const POLL_MS = 50;
const SESSION_COUNT = 1043;
const ARCHIVED_COUNT = 918;
const TARGET_CONVERSATIONS_BYTES = 2_100_000;

const argValue = (flag, fallback) => {
  const index = process.argv.indexOf(flag);
  return index > 0 ? process.argv[index + 1] : fallback;
};
const LABEL = argValue('--label', 'before');
const MEASURE_MS = Number(argValue('--measure-ms', '90000'));
const SELF_TEST = process.argv.includes('--self-test');
const PLAIN_ELECTRON = process.argv.includes('--plain-electron');
if (!/^[a-z0-9_-]{1,40}$/.test(LABEL)) {
  console.error(`bad --label ${LABEL}`);
  process.exit(1);
}
if (!Number.isFinite(MEASURE_MS) || MEASURE_MS < 1000) {
  console.error(`bad --measure-ms ${MEASURE_MS}`);
  process.exit(1);
}

const OUT_JSON = `/tmp/settings-write-churn-${LABEL}.json`;
const OUT = SELF_TEST ? null : mkdtempSync(path.join(os.tmpdir(), 'enso-settings-churn-'));
const USER_DATA = OUT ? path.join(OUT, 'userData') : null;
const PROJ = OUT ? path.join(OUT, 'proj') : null;
const KEEP = process.env.KEEP_OUT === '1';
if (USER_DATA) mkdirSync(USER_DATA, { recursive: true });
if (PROJ) mkdirSync(PROJ, { recursive: true });

const children = new Set();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const log = (line) => console.log(`+${((Date.now() - START) / 1000).toFixed(1)}s ${line}`);
const loadNow = () => os.loadavg().map((value) => Number(value.toFixed(2)));

const host = { cores: os.cpus().length, loadAtStart: loadNow(), platform: process.platform };
const activity = {
  sends: 0,
  sendErrors: [],
  providerRequests: null,
  providerTail: [],
  sessions: null,
  hook: null,
  measureRequestedMs: MEASURE_MS,
  measureActualMs: 0,
};
const notes = [];

function emptyBucket() {
  return {
    rewrites: 0,
    unchanged: 0,
    byteIdentical: 0,
    formattingOnly: 0,
    topLevel: {},
    sessionFields: {},
    sliceFields: {},
    settingsFields: {},
    sessionsTouched: [],
    intervalsMs: [],
    samples: [],
    lastAt: null,
  };
}

const phases = { boot: emptyBucket(), setup: emptyBucket(), run: emptyBucket() };
let phase = 'boot';
let prevRaw = null;
let prevDoc = null;
const pollGaps = [];
let lastPollAt = 0;
let parseErrors = 0;
let statErrors = 0;
let maxSampleMs = 0;
let seedBytes = null;
let runStartedAt = 0;
let polling = false;
let reportWritten = false;
let stopped = false;

function bump(bag, key) {
  bag[key] = (bag[key] ?? 0) + 1;
}

function unionKeys(left, right) {
  return new Set([...Object.keys(left ?? {}), ...Object.keys(right ?? {})]);
}

function jsonSame(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

function diffSettings(prev, next, bag) {
  const prevState = prev && typeof prev === 'object' ? prev.state : undefined;
  const nextState = next && typeof next === 'object' ? next.state : undefined;
  let hits = 0;
  if (!jsonSame(prev?.version, next?.version)) {
    bump(bag, 'version');
    hits += 1;
  }
  for (const key of unionKeys(prevState, nextState)) {
    if (!jsonSame(prevState?.[key], nextState?.[key])) {
      bump(bag, key);
      hits += 1;
    }
  }
  return hits;
}

function diffConversations(prev, next, sessionFields, sliceFields) {
  const prevState = prev && typeof prev === 'object' ? (prev.state ?? {}) : {};
  const nextState = next && typeof next === 'object' ? (next.state ?? {}) : {};
  let hits = 0;
  if (!jsonSame(prev?.version, next?.version)) {
    bump(sliceFields, 'version');
    hits += 1;
  }
  for (const key of unionKeys(prevState, nextState)) {
    if (key === 'conversations') continue;
    if (!jsonSame(prevState[key], nextState[key])) {
      bump(sliceFields, key);
      hits += 1;
    }
  }
  const prevRows = prevState.conversations ?? {};
  const nextRows = nextState.conversations ?? {};
  const sample = [];
  let touched = 0;
  for (const id of unionKeys(prevRows, nextRows)) {
    if (jsonSame(prevRows[id], nextRows[id])) continue;
    const fields = [];
    for (const key of unionKeys(prevRows[id], nextRows[id])) {
      if (!jsonSame(prevRows[id]?.[key], nextRows[id]?.[key])) fields.push(key);
    }
    if (fields.length === 0) continue;
    touched += 1;
    for (const field of fields) bump(sessionFields, field);
    hits += fields.length;
    if (sample.length < 5) sample.push({ id, fields: fields.slice(0, 12) });
  }
  return { hits, touched, sample, extra: Math.max(0, touched - sample.length) };
}

function diffDocs(prev, next) {
  const topLevel = {};
  const sessionFields = {};
  const sliceFields = {};
  const settingsFields = {};
  let sessionsTouched = 0;
  let sample = [];
  let extra = 0;
  let any = false;
  for (const key of unionKeys(prev, next)) {
    if (jsonSame(prev?.[key], next?.[key])) continue;
    if (key === 'enso-conversations') {
      const diff = diffConversations(prev?.[key], next?.[key], sessionFields, sliceFields);
      if (diff.hits > 0) {
        bump(topLevel, key);
        any = true;
        sessionsTouched = diff.touched;
        sample = diff.sample;
        extra = diff.extra;
      }
      continue;
    }
    if (key === 'enso-settings') {
      const hits = diffSettings(prev?.[key], next?.[key], settingsFields);
      if (hits > 0) {
        bump(topLevel, key);
        any = true;
      }
      continue;
    }
    const nested = {};
    const hits = diffSettings(prev?.[key], next?.[key], nested);
    if (hits > 0) {
      bump(topLevel, key);
      any = true;
      for (const field of Object.keys(nested)) bump(settingsFields, `${key}.${field}`);
    } else if (prev?.[key] !== undefined || next?.[key] !== undefined) {
      bump(topLevel, key);
      any = true;
    }
  }
  return {
    any,
    topLevel,
    sessionFields,
    sliceFields,
    settingsFields,
    sessionsTouched,
    sample,
    extra,
  };
}

function selfCheck() {
  const base = {
    'enso-settings': { version: 19, state: { theme: 'light', projects: [{ id: 'p' }] } },
    'enso-conversations': {
      version: 2,
      state: {
        conversations: {
          a: { title: 'a', lastActiveAt: 1, goal: { text: 'x', status: 'paused' } },
          b: { title: 'b', lastActiveAt: 1 },
        },
        order: ['a', 'b'],
        activeId: null,
      },
    },
  };
  const same = JSON.parse(JSON.stringify(base));
  const sameDiff = diffDocs(base, same);
  if (sameDiff.any) throw new Error(`self-check same ${JSON.stringify(sameDiff)}`);
  const changed = JSON.parse(JSON.stringify(base));
  changed['enso-conversations'].state.conversations.a.lastActiveAt = 2;
  changed['enso-conversations'].state.activeId = 'a';
  changed['enso-settings'].state.theme = 'dark';
  const diff = diffDocs(base, changed);
  if (!diff.any) throw new Error('self-check missed change');
  if (diff.sessionFields.lastActiveAt !== 1)
    throw new Error(`lastActiveAt ${diff.sessionFields.lastActiveAt}`);
  if (diff.sliceFields.activeId !== 1) throw new Error('activeId missing');
  if (diff.settingsFields.theme !== 1) throw new Error('theme missing');
  if (diff.topLevel['enso-conversations'] !== 1 || diff.topLevel['enso-settings'] !== 1) {
    throw new Error(`top ${JSON.stringify(diff.topLevel)}`);
  }
  if (diff.sessionsTouched !== 1) throw new Error(`touched ${diff.sessionsTouched}`);
}

function persistedSkeleton(extra) {
  return {
    messages: [],
    commands: [],
    customEntries: [],
    dispatchMainEvents: {},
    lastSeq: 0,
    spawning: false,
    status: 'idle',
    started: false,
    toolOutputs: {},
    toolStartedAt: {},
    toolDeadlineAt: {},
    toolEnded: {},
    toolTodos: {},
    pendingApprovals: [],
    pendingAsks: [],
    backgroundTasks: [],
    subagents: [],
    occupancy: { buckets: { system: 120, tools: 40 }, used: 180, percent: 1 },
    ...extra,
  };
}

function conversationsStore(goalPad, projectId) {
  const conversations = {};
  const order = [];
  const goalText = `合成目标，只用于写盘测量，不是用户会话。${'测'.repeat(goalPad)}`;
  for (let index = 0; index < SESSION_COUNT; index += 1) {
    const id = `synth-${String(index).padStart(4, '0')}`;
    const archived = index < ARCHIVED_COUNT;
    const createdAt = 1_700_000_000_000 + index * 1000;
    order.push(id);
    conversations[id] = persistedSkeleton({
      id,
      projectId,
      title: `合成会话 ${index}`,
      createdAt,
      lastActiveAt: createdAt + 10,
      lastProviderId: 'pv-A',
      lastModelId: 'fake-model-1',
      approvalMode: 'full',
      ...(archived ? { archived: true, archivedAt: createdAt + 20 } : {}),
      goal: { text: goalText, status: 'paused', autoTurns: 0, noProgressRuns: 0 },
    });
  }
  return { version: 2, state: { conversations, order, activeId: null } };
}

function buildSettings(providerPort, projectId) {
  let low = 0;
  let high = 6000;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    const bytes = Buffer.byteLength(JSON.stringify(conversationsStore(mid, projectId), null, 2));
    if (bytes < TARGET_CONVERSATIONS_BYTES) low = mid + 1;
    else high = mid;
  }
  const conversations = conversationsStore(low, projectId);
  const settings = {
    'enso-settings': {
      version: 19,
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
        language: 'zh',
        theme: 'light',
        titleSummaryEnabled: false,
        projects: [{ id: projectId, name: 'churn-measure', path: PROJ }],
      },
    },
    'enso-conversations': conversations,
  };
  return { settings, goalPad: low };
}

function quantile(values, p) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return sorted[index];
}

function summarizeBucket(bucket, durationMs) {
  const perMinute =
    durationMs > 0 ? Number(((bucket.rewrites * 60_000) / durationMs).toFixed(2)) : 0;
  return {
    rewrites: bucket.rewrites,
    unchangedRewrites: bucket.unchanged,
    byteIdenticalRewrites: bucket.byteIdentical,
    formattingOnlyRewrites: bucket.formattingOnly,
    perMinute,
    intervalMs: {
      min: bucket.intervalsMs.length ? Math.min(...bucket.intervalsMs) : null,
      p50: quantile(bucket.intervalsMs, 0.5),
      p90: quantile(bucket.intervalsMs, 0.9),
      max: bucket.intervalsMs.length ? Math.max(...bucket.intervalsMs) : null,
    },
    sessionsTouched: {
      p50: quantile(bucket.sessionsTouched, 0.5),
      max: bucket.sessionsTouched.length ? Math.max(...bucket.sessionsTouched) : null,
    },
    topLevel: bucket.topLevel,
    sessionFields: bucket.sessionFields,
    sliceFields: bucket.sliceFields,
    settingsFields: bucket.settingsFields,
    samples: bucket.samples,
  };
}

function attributionRows(summary) {
  const rows = [];
  for (const [name, count] of Object.entries(summary.topLevel)) {
    rows.push({ name: `key:${name}`, count, unit: 'rewrites' });
  }
  for (const [name, count] of Object.entries(summary.sessionFields)) {
    rows.push({ name: `session.${name}`, count, unit: 'session-field-hits' });
  }
  for (const [name, count] of Object.entries(summary.sliceFields)) {
    rows.push({ name: `slice.${name}`, count, unit: 'rewrites' });
  }
  for (const [name, count] of Object.entries(summary.settingsFields)) {
    rows.push({ name: `settings.${name}`, count, unit: 'rewrites' });
  }
  rows.sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  return rows;
}

function buildReport() {
  const runDuration = activity.measureActualMs;
  const bootDuration = runStartedAt > 0 ? runStartedAt - START : Date.now() - START;
  const run = summarizeBucket(phases.run, runDuration);
  return {
    label: LABEL,
    claim:
      '使用中 settings.json 大约每 3 秒被整份重写一次。本文件是隔离实例、合成 1043 条会话、约 90 秒假模型活动的一次测量。',
    oneRun: true,
    host: { ...host, loadAtEnd: loadNow() },
    seed: seedBytes,
    pollMs: POLL_MS,
    pollGapMs: {
      p50: quantile(pollGaps, 0.5),
      p90: quantile(pollGaps, 0.9),
      max: pollGaps.length ? Math.max(...pollGaps) : null,
    },
    maxSampleMs,
    parseErrors,
    statErrors,
    durationMs: { bootAndSetup: bootDuration, run: runDuration },
    run,
    setup: summarizeBucket(phases.setup, 0),
    boot: summarizeBucket(phases.boot, bootDuration),
    attributionTop: attributionRows(run).slice(0, 10),
    activity,
    limitations: [
      '一次运行，没有交替重复，不能把间隔说成稳定分布。',
      '轮询 50ms。max poll gap 大于 50ms 时，更密的重写可能被合并成一次。',
      '退出前的 flush 不计入：停表之后才杀进程。',
      'write-key 计数靠页面里替换 electronAPI.settings.writeKey。contextIsolation 下可能失败或替换了但调用不经过它。',
      '会话是合成的 persist 形状，不是用户 settings.json 的拷贝。',
      notes.length ? `运行备注：${notes.join('；')}` : '无额外运行备注。',
    ],
  };
}

function emitReport() {
  if (reportWritten) return;
  reportWritten = true;
  const report = buildReport();
  writeFileSync(OUT_JSON, `${JSON.stringify(report, null, 2)}\n`);
  const top = report.attributionTop.map((row) => `${row.name}=${row.count}(${row.unit})`).join(' ');
  console.log(
    JSON.stringify({
      out: OUT_JSON,
      runRewrites: report.run.rewrites,
      runUnchanged: report.run.unchangedRewrites,
      runMs: report.durationMs.run,
      perMinute: report.run.perMinute,
      intervalP50: report.run.intervalMs.p50,
      providerRequests: activity.providerRequests,
      top,
    })
  );
}

function shutdown(code) {
  if (stopped) return;
  stopped = true;
  polling = false;
  try {
    if (OUT) {
      for (const name of ['desktop.log', 'provider.log']) {
        try {
          const text = readFileSync(path.join(OUT, name), 'utf8');
          writeFileSync(`/tmp/settings-write-churn-${name}`, text.slice(-20_000));
        } catch {
          // log not created
        }
      }
    }
    emitReport();
  } catch (error) {
    console.error(`report failed ${error}`);
  }
  for (const child of children) {
    try {
      child.kill('SIGKILL');
    } catch {
      // already gone
    }
  }
  if (OUT && !KEEP) rmSync(OUT, { recursive: true, force: true });
  else if (OUT) console.log(`kept ${OUT}`);
  process.exit(code);
}

const hardTimeout = setTimeout(() => {
  console.error('hard timeout (180s)');
  notes.push('命中 180 秒硬超时');
  shutdown(1);
}, HARD_MS);
hardTimeout.unref();

function remainingMs() {
  return START + HARD_MS - 12_000 - Date.now();
}

async function waitFor(fn, { timeout = 30_000, interval = 300, label = 'condition' } = {}) {
  const deadline = Date.now() + timeout;
  let last;
  while (Date.now() < deadline) {
    try {
      last = await fn();
      if (last) return last;
    } catch (error) {
      if (error?.fatal) throw error;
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
      const done = message.id && this.pending.get(message.id);
      if (!done) return;
      this.pending.delete(message.id);
      done(message);
    };
  }

  send(method, params = {}, timeoutMs = 20_000) {
    return new Promise((resolve, reject) => {
      const id = ++this.id;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`cdp ${method} timeout`));
      }, timeoutMs);
      this.pending.set(id, (message) => {
        clearTimeout(timer);
        if (message.error) reject(new Error(`${method}: ${message.error.message}`));
        else resolve(message.result);
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async eval(expression, timeoutMs = 20_000) {
    const result = await this.send(
      'Runtime.evaluate',
      { expression, returnByValue: true, awaitPromise: true },
      timeoutMs
    );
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
  writeFileSync(path.join(PROJ, 'README.md'), 'settings write churn target\n');
  const git = (args) => {
    const result = spawnSync('git', args, { cwd: PROJ, encoding: 'utf8' });
    if (result.status !== 0) throw new Error(`git ${args.join(' ')} ${result.stderr}`);
  };
  git(['init', '-q']);
  git(['add', '-A']);
  git(['-c', 'user.email=a@b', '-c', 'user.name=t', 'commit', '-qm', 'init']);
}

function stampOf(file) {
  const stat = statSync(file);
  // mtimeNs 在这份 Node 的 Stats 上没有；inode 会随原子 rename 变，毫秒 mtime 只是附带信号
  return `${stat.ino}:${stat.size}:${stat.mtimeMs}`;
}

function observeFile(file) {
  const started = Date.now();
  let stamp;
  try {
    stamp = stampOf(file);
  } catch (error) {
    statErrors += 1;
    if (statErrors <= 3) notes.push(`stat ${error.code ?? error.message}`);
    return;
  }
  if (stamp === observeFile.lastStamp) {
    maxSampleMs = Math.max(maxSampleMs, Date.now() - started);
    return;
  }
  observeFile.lastStamp = stamp;
  let raw;
  try {
    raw = readFileSync(file, 'utf8');
  } catch (error) {
    parseErrors += 1;
    notes.push(`read ${error.code ?? error.message}`);
    return;
  }
  let doc;
  try {
    doc = JSON.parse(raw);
  } catch (error) {
    parseErrors += 1;
    notes.push(`parse ${error.message}`);
    return;
  }
  if (prevDoc === null) {
    prevRaw = raw;
    prevDoc = doc;
    maxSampleMs = Math.max(maxSampleMs, Date.now() - started);
    return;
  }
  const bucket = phases[phase];
  bucket.rewrites += 1;
  const at = Date.now();
  if (bucket.lastAt !== null) bucket.intervalsMs.push(at - bucket.lastAt);
  bucket.lastAt = at;
  if (raw === prevRaw) {
    bucket.unchanged += 1;
    bucket.byteIdentical += 1;
    prevDoc = doc;
    maxSampleMs = Math.max(maxSampleMs, Date.now() - started);
    return;
  }
  const diff = diffDocs(prevDoc, doc);
  if (!diff.any) {
    bucket.unchanged += 1;
    bucket.formattingOnly += 1;
  } else {
    for (const [key, count] of Object.entries(diff.topLevel))
      bucket.topLevel[key] = (bucket.topLevel[key] ?? 0) + count;
    for (const [key, count] of Object.entries(diff.sessionFields)) {
      bucket.sessionFields[key] = (bucket.sessionFields[key] ?? 0) + count;
    }
    for (const [key, count] of Object.entries(diff.sliceFields)) {
      bucket.sliceFields[key] = (bucket.sliceFields[key] ?? 0) + count;
    }
    for (const [key, count] of Object.entries(diff.settingsFields)) {
      bucket.settingsFields[key] = (bucket.settingsFields[key] ?? 0) + count;
    }
    bucket.sessionsTouched.push(diff.sessionsTouched);
    if (bucket.samples.length < 12) {
      bucket.samples.push({
        atMs: at - START,
        phase,
        topLevel: Object.keys(diff.topLevel),
        slice: Object.keys(diff.sliceFields),
        settings: Object.keys(diff.settingsFields).slice(0, 20),
        sessionsTouched: diff.sessionsTouched,
        extraSessions: diff.extra,
        sessions: diff.sample,
      });
    }
  }
  prevRaw = raw;
  prevDoc = doc;
  maxSampleMs = Math.max(maxSampleMs, Date.now() - started);
}

async function pollLoop(file) {
  polling = true;
  lastPollAt = Date.now();
  while (polling) {
    const gap = Date.now() - lastPollAt;
    if (lastPollAt) pollGaps.push(gap);
    lastPollAt = Date.now();
    try {
      observeFile(file);
    } catch (error) {
      parseErrors += 1;
      notes.push(`observe ${error.message}`);
    }
    const spent = Date.now() - lastPollAt;
    await sleep(Math.max(0, POLL_MS - spent));
  }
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
  return port;
}

async function launchDesktop() {
  const cdpPort = await freePort();
  const stock = createRequire(path.join(ROOT, 'package.json'))('electron');
  const electron = PLAIN_ELECTRON ? stock : uiElementElectron(stock);
  try {
    return await launchElectron(electron, cdpPort);
  } catch (error) {
    const helperMissing = /Unable to find helper app|SIGTRAP/.test(String(error?.message ?? error));
    if (PLAIN_ELECTRON || electron === stock || !helperMissing) throw error;
    notes.push('LSUIElement 克隆缺少 helper，改用原版 Electron');
    log('uiElement electron failed, retrying stock electron');
    return launchElectron(stock, await freePort());
  }
}

async function launchElectron(electron, cdpPort) {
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
  child.on('exit', (code, signal) => {
    log(`electron exit code=${code} signal=${signal}`);
  });
  const target = await waitFor(
    async () => {
      if (child.exitCode !== null || child.signalCode) {
        const tail = readFileSync(path.join(OUT, 'desktop.log'), 'utf8').slice(-2000);
        const error = new Error(
          `electron exited code=${child.exitCode} signal=${child.signalCode}\n${tail}`
        );
        error.fatal = true;
        throw error;
      }
      const list = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json();
      return list.find(
        (entry) => entry.type === 'page' && /\/renderer\/index\.html/.test(entry.url)
      );
    },
    { timeout: 60_000, label: 'desktop main window' }
  );
  const cdp = await Cdp.open(target.webSocketDebuggerUrl);
  await cdp.send('Runtime.enable');
  await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true });
  await waitFor(
    () =>
      cdp.eval(
        `document.readyState === 'complete' && !!document.querySelector('[data-enso="workbench"]') && !!window.__stores?.sessions`
      ),
    { timeout: 60_000, label: 'desktop workbench (build with VITE_ENSO_EXPOSE_STORES=1)' }
  );
  return { child, cdp };
}

async function installWriteKeyHook(cdp) {
  return cdp.eval(`(() => {
    const api = window.electronAPI && window.electronAPI.settings;
    const desc = api ? Object.getOwnPropertyDescriptor(api, 'writeKey') : null;
    const info = {
      hasApi: !!api,
      type: typeof (api && api.writeKey),
      writable: desc ? desc.writable === true : null,
      configurable: desc ? desc.configurable === true : null,
    };
    if (!api || typeof api.writeKey !== 'function') {
      window.__writeKeyHook = 'missing';
      return { ok: false, hook: 'missing', ...info };
    }
    const orig = api.writeKey.bind(api);
    const counts = {};
    const wrapped = function (name, ...rest) {
      const key = typeof name === 'string' ? name : '?';
      counts[key] = (counts[key] || 0) + 1;
      window.__writeKeyCounts = counts;
      return orig(name, ...rest);
    };
    try {
      api.writeKey = wrapped;
      if (api.writeKey !== wrapped) {
        window.__writeKeyHook = 'frozen';
        return { ok: false, hook: 'frozen', ...info };
      }
      window.__writeKeyHook = 'replaced';
      window.__writeKeyCounts = counts;
      return { ok: true, hook: 'replaced', ...info };
    } catch (error) {
      window.__writeKeyHook = 'failed';
      return { ok: false, hook: 'failed', error: String(error), ...info };
    }
  })()`);
}

async function bootSessions(cdp) {
  const created = await cdp.eval(
    `(async () => {
      const settings = window.__stores.settings;
      settings.setState({ onboarded: true, language: 'zh', titleSummaryEnabled: false });
      const project =
        settings.getState().projects.find((item) => item.path === ${JSON.stringify(PROJ)}) ??
        (await settings.getState().addProject(${JSON.stringify(PROJ)}));
      const sessions = window.__stores.sessions.getState();
      const one = await sessions.newConversation(project.id);
      if (one) window.__stores.sessions.getState().renameConversation(one, '测量会话甲');
      const two = await window.__stores.sessions.getState().newConversation(project.id);
      if (two) window.__stores.sessions.getState().renameConversation(two, '测量会话乙');
      return {
        projectId: project.id,
        one,
        two,
        same: one === two,
        projectCount: settings.getState().projects.length,
      };
    })()`,
    40_000
  );
  if (!created?.one || !created?.two || created.same) {
    throw new Error(`newConversation ${JSON.stringify(created)}`);
  }
  return created;
}

async function sendTurn(cdp, id, text) {
  activity.sends += 1;
  const result = await cdp.eval(
    `(async () => {
      const err = await window.__stores.sessions.getState().send(${JSON.stringify(text)}, {
        providerId: 'pv-A',
        modelId: 'fake-model-1',
        cwd: ${JSON.stringify(PROJ)},
      }, undefined, ${JSON.stringify(id)});
      const row = window.__stores.sessions.getState().conversations[${JSON.stringify(id)}];
      return {
        err: err ?? null,
        status: row?.status ?? null,
        error: row?.error ?? null,
        messages: row?.messages?.length ?? 0,
      };
    })()`,
    30_000
  );
  if (result?.err && activity.sendErrors.length < 8) activity.sendErrors.push(String(result.err));
  return result;
}

async function sessionSnap(cdp, ids) {
  return cdp.eval(`(() => {
    const state = window.__stores.sessions.getState();
    const row = (id) => {
      const conversation = state.conversations[id];
      if (!conversation) return null;
      return {
        status: conversation.status ?? null,
        error: conversation.error ?? null,
        messages: conversation.messages?.length ?? 0,
        started: conversation.started === true,
      };
    };
    return { a: row(${JSON.stringify(ids.one)}), b: row(${JSON.stringify(ids.two)}) };
  })()`);
}

async function drive(cdp, ids) {
  const budget = Math.min(MEASURE_MS, Math.max(15_000, remainingMs() - 5_000));
  activity.measureActualMs = budget;
  if (budget < MEASURE_MS)
    notes.push(`测量窗口从 ${MEASURE_MS}ms 缩到 ${budget}ms，给硬超时留余量`);
  const until = Date.now() + budget;
  runStartedAt = Date.now();
  phase = 'run';
  const slow = (label) =>
    `${label} [[tool:bash {"command":"pwd"}]] [[slow:35000]] [[reply:${label} 完成]]`;
  const tick = (n) =>
    `第 ${n} 次补充。[[call:bash {"command":"echo tick-${n}"}]] [[reply:回执 ${n}]]`;
  await sendTurn(cdp, ids.one, slow('查看仓库路径'));
  await sendTurn(cdp, ids.two, tick(1));
  let tickN = 2;
  let slowN = 2;
  while (Date.now() < until) {
    const snap = await sessionSnap(cdp, ids);
    activity.sessions = snap;
    if (snap?.b && snap.b.status !== 'running' && snap.b.status !== 'spawning') {
      await sendTurn(cdp, ids.two, tick(tickN));
      tickN += 1;
    }
    if (
      snap?.a &&
      snap.a.status !== 'running' &&
      snap.a.status !== 'spawning' &&
      Date.now() + 20_000 < until
    ) {
      await sendTurn(cdp, ids.one, slow(`继续查看 ${slowN}`));
      slowN += 1;
    }
    await sleep(4000);
  }
  activity.measureActualMs = Date.now() - runStartedAt;
  activity.sessions = await sessionSnap(cdp, ids);
}

async function readProvider(port) {
  const payload = await (await fetch(`http://127.0.0.1:${port}/__requests`)).json();
  activity.providerRequests = payload.count ?? null;
  activity.providerTail = (payload.requests ?? []).slice(-5).map((request) => ({
    messageCount: request.messageCount,
    toolNames: (request.toolNames ?? []).slice(0, 8),
    lastUserText: String(request.lastUserText ?? '').slice(0, 80),
  }));
}

async function main() {
  selfCheck();
  if (SELF_TEST) {
    console.log('self-test ok');
    process.exit(0);
  }
  log(`out ${OUT}`);
  prepareProject();
  const providerPort = await startProvider();
  const projectId = randomUUID();
  const { settings, goalPad } = buildSettings(providerPort, projectId);
  const file = path.join(USER_DATA, 'settings.json');
  writeFileSync(file, JSON.stringify(settings, null, 2));
  const conversationsBytes = Buffer.byteLength(
    JSON.stringify(settings['enso-conversations'], null, 2)
  );
  seedBytes = {
    settings: statSync(file).size,
    conversationsPretty: conversationsBytes,
    sessions: SESSION_COUNT,
    archived: ARCHIVED_COUNT,
    goalPad,
    projectId,
  };
  log(`seed settings=${seedBytes.settings} conversations=${conversationsBytes} pad=${goalPad}`);
  const poller = pollLoop(file);
  let desktop;
  try {
    desktop = await launchDesktop();
    log('desktop ready');
    activity.hook = await installWriteKeyHook(desktop.cdp);
    log(`writeKey hook ${activity.hook?.hook}`);
    phase = 'setup';
    const ids = await bootSessions(desktop.cdp);
    log(`conversations ${ids.one} ${ids.two}`);
    await drive(desktop.cdp, ids);
    activity.hookCounts = await desktop.cdp.eval(
      `({ hook: window.__writeKeyHook ?? null, counts: window.__writeKeyCounts ?? null })`
    );
    await readProvider(providerPort);
    log(`provider requests ${activity.providerRequests}`);
  } finally {
    polling = false;
    if (runStartedAt) activity.measureActualMs = Date.now() - runStartedAt;
    await poller;
    if (desktop) {
      try {
        desktop.cdp.close();
      } catch {
        // socket already closed
      }
    }
  }
  const failed = !(activity.providerRequests > 0);
  if (failed) notes.push('假模型没有收到请求，这段重写不能当成使用中的基线');
  shutdown(failed ? 1 : 0);
}

main().catch((error) => {
  console.error(error);
  notes.push(String(error?.message ?? error));
  shutdown(1);
});
