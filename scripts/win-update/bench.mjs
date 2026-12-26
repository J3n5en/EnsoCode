/**
 * 量 Windows 上「点重启更新 → 新窗口出现」的分段耗时。只能在 Windows 上跑，会真的装、卸 EnsoCode：
 *   node scripts/win-update/bench.mjs --rounds 5 --out result.json before=<安装包> after=<安装包>
 *
 * 安装包里没有任何计时代码，全部从外面看：每 15ms 扫一次进程表、几个关键文件和新进程的窗口。
 */
import { existsSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import {
  INSTALL_DIR,
  installSilently,
  killApp,
  launchWithUpdateReady,
  serveUpdate,
  UNINSTALLER,
  UPDATER_CACHE,
  uninstallSilently,
} from './app.mjs';
import { PHASES, phaseDurations, renderMarkdown } from './report.mjs';
import { hasVisibleWindow, listProcesses } from './win32.mjs';

const POLL_MS = 15;
const UPDATE_TIMEOUT_MS = 240_000;
const SETTLE_MS = 5_000;
const CACHED_INSTALLER = path.join(UPDATER_CACHE, 'installer.exe');

function changeTime(file) {
  try {
    return statSync(file).ctimeMs;
  } catch {
    return null;
  }
}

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
async function watchUpdate(restartToUpdate) {
  const at = {};
  const mark = (name, now) => {
    at[name] ??= now;
  };
  const before = listProcesses();
  const oldApp = new Set(before.filter((p) => p.name === 'EnsoCode.exe').map((p) => p.pid));
  const knownPids = new Set(before.map((p) => p.pid));
  const knownTemp = new Set(readdirSync(tmpdir()));
  const cacheBefore = changeTime(CACHED_INSTALLER);
  /** @type {Map<number, { name: string, parent: number, start: number, end: number | null }>} */
  const spawned = new Map();

  const clicked = Date.now();
  mark('click', clicked);
  restartToUpdate();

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
      if (existsSync(path.join(dir, '7z-out'))) mark('extractStart', now);
    }
    if (at.uninstallEnd && hasEntries(INSTALL_DIR)) mark('placeStart', now);
    if (at.placeStart && changeTime(CACHED_INSTALLER) !== cacheBefore) mark('cacheStart', now);
    if (at.placeStart && existsSync(UNINSTALLER)) mark('filesReady', now);

    const newApp = [...spawned].filter(
      ([, process]) => process.name === 'EnsoCode.exe' && process.end === null
    );
    if (at.filesReady && newApp.length) {
      mark('newAppStart', newApp[0][1].start);
      if (hasVisibleWindow(new Set(newApp.map(([pid]) => pid)), 300)) mark('newWindow', now);
    }
    if (at.newWindow && at.installerEnd) break;
  }

  const family = new Set();
  for (const [pid, process] of spawned) {
    if (/^EnsoCode-Setup|^old-uninstaller/i.test(process.name)) family.add(pid);
  }
  const helpers = [...spawned.values()]
    .filter((process) => family.has(process.parent) && !/^old-uninstaller/i.test(process.name))
    .map(({ name, start, end }) => ({ name, at: start - clicked, ms: end && end - start }));
  return { at, helpers };
}

async function measure(installer) {
  killApp();
  await sleep(1000);
  await uninstallSilently();
  await installSilently(installer);
  const feed = await serveUpdate(installer);
  try {
    const app = await launchWithUpdateReady(feed.url);
    await sleep(SETTLE_MS);
    const { at, helpers } = await watchUpdate(app.restartToUpdate);
    app.disconnect();
    return { phases: phaseDurations(at, helpers), at, helpers };
  } finally {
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
  const split = item.indexOf('=');
  return { label: item.slice(0, split), installer: path.resolve(item.slice(split + 1)) };
});
const rounds = Number(values.rounds);
if (!variants.length || !(rounds > 0))
  throw new Error('usage: bench.mjs --rounds N label=installer…');

const runs = [];
for (let round = 1; round <= rounds; round += 1) {
  // 奇偶轮换先后，免得总是同一个包吃到冷缓存
  for (const variant of round % 2 ? variants : [...variants].reverse()) {
    const result = await measure(variant.installer);
    runs.push({ round, label: variant.label, ...result });
    const line = PHASES.map(({ key }) => `${key}=${result.phases[key] ?? '-'}`).join(' ');
    console.log(`#${round} ${variant.label}: ${line}`);
  }
}
killApp();
writeFileSync(values.out, JSON.stringify({ title: values.title, runs }, null, 2));
const markdown = renderMarkdown(values.title, runs);
console.log(markdown);
writeFileSync(values.out.replace(/\.json$/, '.md'), markdown);
