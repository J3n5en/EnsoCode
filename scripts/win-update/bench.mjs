/**
 * 量 Windows 上「点重启更新 → 新窗口出现」的分段耗时。只在 GitHub 托管的 Windows 上跑，会真的装、卸 EnsoCode：
 *   node scripts/win-update/bench.mjs --rounds 5 --out result.json 名字=<旧版安装包>,<新版安装包>[,preextract]…
 *
 * 第三个字段写 preextract 时，先按 PR 2 的做法在点击前跑一遍 `Setup.exe --enso-preextract /S`，
 * 用它和同一条升级路径（不预解压）交替对比。
 * 安装包里没有任何计时代码，全部从外面看：每 15ms 扫一次进程表、几个关键文件和新进程的窗口。
 */
import assert from 'node:assert/strict';
import { existsSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import {
  INSTALL_DIR,
  installedVersion,
  installSilently,
  killApp,
  launchWithUpdateReady,
  preextract,
  readStageRecord,
  serveUpdate,
  UNINSTALLER,
  uninstallSilently,
} from './app.mjs';
import { PHASES, phaseDurations, renderMarkdown } from './report.mjs';
import { hasVisibleWindow, listProcesses } from './win32.mjs';

const POLL_MS = 15;
const UPDATE_TIMEOUT_MS = 240_000;
const SETTLE_MS = 5_000;
const FROM_VERSION = '99.0.1';
const TO_VERSION = '99.0.2';

function hasEntries(dir) {
  try {
    return readdirSync(dir).length > 0;
  } catch {
    return false;
  }
}

/** NSIS 的 $PLUGINSDIR 是 %TEMP%\nsXXXX.tmp */
function newPluginDirs(known) {
  return readdirSync(tmpdir())
    .filter((name) => /^ns.*\.tmp$/i.test(name) && !known.has(name))
    .map((name) => path.join(tmpdir(), name));
}

/** 记下每个里程碑第一次成立的时刻，直到新窗口出现且安装器退出 */
async function watchUpdate(app) {
  const at = {};
  const mark = (name, now) => {
    at[name] ??= now;
  };
  const before = listProcesses();
  const oldApp = new Set(before.filter((p) => p.name === 'EnsoCode.exe').map((p) => p.pid));
  assert.ok(oldApp.has(app.pid), 'old app exited before restart');
  const knownPids = new Set(before.map((p) => p.pid));
  const knownTemp = new Set(readdirSync(tmpdir()));
  /** @type {Map<number, { name: string, parent: number, start: number, end: number | null }>} */
  const spawned = new Map();

  const clicked = Date.now();
  mark('click', clicked);
  app.restartToUpdate();

  while (true) {
    await sleep(POLL_MS);
    const now = Date.now();
    if (now - clicked > UPDATE_TIMEOUT_MS) {
      throw new Error(`update did not finish: ${JSON.stringify({ at, spawned: [...spawned] })}`);
    }
    const running = listProcesses();
    const alive = new Set(running.map((p) => p.pid));
    for (const { pid, parent, name } of running) {
      if (knownPids.has(pid) || spawned.has(pid)) continue;
      spawned.set(pid, { name, parent, start: now, end: null });
    }
    for (const [pid, process] of spawned) {
      if (process.end === null && !alive.has(pid)) process.end = now;
    }
    const find = (test) => [...spawned].find(([, process]) => test(process.name));
    const installer = find((name) => /^EnsoCode-Setup/i.test(name));
    const uninstaller = find((name) => name === 'old-uninstaller.exe');

    if (![...oldApp].some((pid) => alive.has(pid))) mark('oldAppGone', now);
    if (installer) {
      mark('installerStart', now);
      if (hasVisibleWindow(new Set([installer[0]]), 100)) mark('progressWindow', now);
      if (installer[1].end) mark('installerEnd', installer[1].end);
    }
    if (uninstaller) {
      mark('uninstallStart', uninstaller[1].start);
      if (uninstaller[1].end) mark('uninstallEnd', uninstaller[1].end);
    }
    for (const dir of newPluginDirs(knownTemp)) {
      if (existsSync(path.join(dir, 'app-64.7z'))) mark('extractStart', now);
    }
    if (at.uninstallEnd && hasEntries(INSTALL_DIR)) mark('placeStart', now);
    if (at.placeStart && existsSync(UNINSTALLER)) mark('filesReady', now);

    const newApp = [...spawned].filter(
      ([, process]) => process.name === 'EnsoCode.exe' && process.end === null
    );
    if (at.filesReady && newApp.length) {
      mark('newAppStart', newApp[0][1].start);
      if (hasVisibleWindow(new Set(newApp.map(([pid]) => pid)), 300)) mark('newWindow', now);
    }
    if (at.newWindow && at.installerEnd && at.oldAppGone) break;
  }
  assert.ok(at.progressWindow, `installer progress window missing: ${JSON.stringify(at)}`);

  const family = new Set();
  for (const [pid, process] of spawned) {
    if (/^EnsoCode-Setup|^old-uninstaller/i.test(process.name)) family.add(pid);
  }
  const helpers = [...spawned.values()]
    .filter((process) => family.has(process.parent) && !/^old-uninstaller/i.test(process.name))
    .map(({ name, start, end }) => ({ name, at: start - clicked, ms: end && end - start }));
  return { at, helpers };
}

async function measure({ from, to, pre }) {
  killApp();
  await sleep(1000);
  await uninstallSilently();
  await installSilently(from);
  const fromVersion = installedVersion();
  assert.equal(fromVersion, FROM_VERSION);
  const feed = await serveUpdate(to, TO_VERSION);
  let app;
  try {
    app = await launchWithUpdateReady(feed.url);
    assert.equal(app.version, TO_VERSION);
    // PR 2 会在下载完成后、用户点重启之前跑这一遍；这里用同样的命令行模拟
    let preextractMs;
    if (pre) {
      const started = Date.now();
      assert.equal(await preextract(to), 0);
      preextractMs = Date.now() - started;
      assert.ok(readStageRecord(), 'pre-extraction left no record');
    }
    await sleep(SETTLE_MS);
    const { at, helpers } = await watchUpdate(app);
    const toVersion = installedVersion();
    assert.equal(toVersion, TO_VERSION);
    return {
      fromVersion,
      toVersion,
      preextractMs,
      phases: phaseDurations(at, helpers, { preextractMs }),
      at,
      helpers,
    };
  } finally {
    app?.disconnect();
    feed.close();
  }
}

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    rounds: { type: 'string', default: '5' },
    out: { type: 'string', default: 'win-update-bench.json' },
    title: { type: 'string', default: '' },
  },
});
const variants = positionals.map((item) => {
  const [label, installers = ''] = item.split('=');
  const [from = '', to = '', mode = ''] = installers.split(',').map((file) => file.trim());
  if (!from || !to) throw new Error(`expected name=old.exe,new.exe[,preextract], got ${item}`);
  assert.equal(mode === '' || mode === 'preextract', true, `unknown variant flag ${mode}`);
  assert.equal(path.basename(from), `EnsoCode-Setup-${FROM_VERSION}.exe`);
  assert.equal(path.basename(to), `EnsoCode-Setup-${TO_VERSION}.exe`);
  return { label, from: path.resolve(from), to: path.resolve(to), pre: mode === 'preextract' };
});
const rounds = Number(values.rounds);
if (!variants.length || !Number.isSafeInteger(rounds) || rounds < 1)
  throw new Error('usage: bench.mjs --rounds N name=old.exe,new.exe…');

const runs = [];
for (let round = 1; round <= rounds; round += 1) {
  // 奇偶轮换先后，免得总是同一个包吃到冷缓存
  for (const variant of round % 2 ? variants : [...variants].reverse()) {
    const result = await measure(variant);
    runs.push({ round, label: variant.label, ...result });
    const line = PHASES.map(({ key }) => `${key}=${result.phases[key]}`).join(' ');
    console.log(`#${round} ${variant.label}: ${line}`);
  }
}
killApp();
writeFileSync(values.out, JSON.stringify({ title: values.title, runs }, null, 2));
const markdown = renderMarkdown(`${values.title} · ${FROM_VERSION} → ${TO_VERSION}`, runs);
console.log(markdown);
writeFileSync(values.out.replace(/\.json$/, '.md'), markdown);
