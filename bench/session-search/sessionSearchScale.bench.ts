import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { describe, expect, it } from 'vitest';
import { openMemoryV2IndexDb } from '../../src/main/services/memoryV2/indexDb';
import {
  clearSessionSearchCache,
  readSessionTranscriptWindow,
  type SessionSearchFile,
  searchSessionTranscripts,
} from '../../src/main/services/memoryV2/sessionSearch';
import {
  shutdownSessionSearchIndexWorker,
  waitForSessionSearchIndexIdle,
} from '../../src/main/services/memoryV2/sessionSearchIndexWorkerClient';
import {
  clearWorkspaceSearchCache,
  queryWorkspaceSearchIndex,
  type WorkspaceSearchReadyRow,
} from '../../src/main/services/workspaceSearchIndex';
import { type BenchDataset, type BenchSession, generateBenchDataset } from './dataset';

const MB = 1024 * 1024;

const QUICK = process.env.BENCH_QUICK === '1';
const RUNS = Number(process.env.BENCH_RUNS ?? (QUICK ? 2 : 5));
const SESSION_COUNT = QUICK ? 20 : 300;
const BIG_MB: [number, number, number] = QUICK ? [2, 1, 0.5] : [50, 25, 15];

const HOT_QUERY = 'permission gate';
const CN_QUERY = '公证 密码过期';
const SYMBOL_QUERY = 'sync_session_fts_index';
const ZERO_QUERY = 'zebraquuxunmatched';
const APPEND_QUERY = 'zephyrquux';
const CONCURRENT_QUERIES = [HOT_QUERY, CN_QUERY, 'notarization', 'syncSessionFtsIndex'];
const UI_QUERY = HOT_QUERY;
const UI_SESSION_COUNTS = [50, 150, 300] as const;

interface Sample {
  wallMs: number;
  maxLagMs: number;
  meanLagMs: number;
  p99LagMs: number;
  blockedMs: number;
  cpuMs: number;
}

type Observation = Record<string, unknown>;

function round(value: number, digits = 2): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function formatJson(value: unknown, indent = 0): string {
  const pad = ' '.repeat(indent);
  const childPad = ' '.repeat(indent + 2);
  if (Array.isArray(value)) {
    if (value.length === 0) return '[]';
    if (value.every((item) => item === null || typeof item !== 'object')) {
      const inline = `[${value.map((item) => JSON.stringify(item)).join(', ')}]`;
      if (indent + inline.length <= 100) return inline;
    }
    const items = value.map((item) => `${childPad}${formatJson(item, indent + 2)}`);
    return `[\n${items.join(',\n')}\n${pad}]`;
  }
  if (value && typeof value === 'object') {
    const entries = Object.entries(value);
    if (entries.length === 0) return '{}';
    const items = entries.map(
      ([key, item]) => `${childPad}${JSON.stringify(key)}: ${formatJson(item, indent + 2)}`
    );
    return `{\n${items.join(',\n')}\n${pad}}`;
  }
  return JSON.stringify(value);
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(sorted.length - 1, Math.max(0, rank - 1))]!;
}

function summarizeSamples(samples: Sample[]) {
  const walls = samples.map((s) => s.wallMs).sort((a, b) => a - b);
  const lags = samples.map((s) => s.maxLagMs).sort((a, b) => a - b);
  const meanLags = samples.map((s) => s.meanLagMs).sort((a, b) => a - b);
  const blocked = samples.map((s) => s.blockedMs).sort((a, b) => a - b);
  const cpus = samples.map((s) => s.cpuMs).sort((a, b) => a - b);
  return {
    runs: samples.length,
    wallMs: {
      p50: round(percentile(walls, 50)),
      p95: round(percentile(walls, 95)),
      min: round(walls[0] ?? 0),
      max: round(walls[walls.length - 1] ?? 0),
      mean: round(walls.reduce((sum, v) => sum + v, 0) / Math.max(1, walls.length)),
      samples: walls.map((v) => round(v)),
    },
    maxEventLoopLagMs: {
      p50: round(percentile(lags, 50)),
      p95: round(percentile(lags, 95)),
      max: round(lags[lags.length - 1] ?? 0),
    },
    meanEventLoopLagMs: {
      p50: round(percentile(meanLags, 50)),
      p95: round(percentile(meanLags, 95)),
    },
    blockedEventLoopMs: {
      p50: round(percentile(blocked, 50)),
      p95: round(percentile(blocked, 95)),
      max: round(blocked[blocked.length - 1] ?? 0),
    },
    cpuMs: {
      p50: round(percentile(cpus, 50)),
      p95: round(percentile(cpus, 95)),
    },
  };
}

function summarizeField(observations: Observation[], key: string) {
  const values = observations
    .map((o) => o[key])
    .filter((v): v is number => typeof v === 'number' && Number.isFinite(v))
    .sort((a, b) => a - b);
  if (values.length === 0) return undefined;
  return {
    p50: round(percentile(values, 50)),
    p95: round(percentile(values, 95)),
    min: round(values[0]!),
    max: round(values[values.length - 1]!),
    mean: round(values.reduce((sum, v) => sum + v, 0) / values.length),
  };
}

async function measureAsync<T>(fn: () => Promise<T>): Promise<{ value: T; sample: Sample }> {
  const intervalMs = 5;
  const hist = monitorEventLoopDelay({ resolution: 1 });
  hist.enable();
  let lastTick = performance.now();
  let maxGapMs = 0;
  let blockedMs = 0;
  const ticker = setInterval(() => {
    const now = performance.now();
    const gap = now - lastTick;
    lastTick = now;
    if (gap > maxGapMs) maxGapMs = gap;
    if (gap > intervalMs + 2) blockedMs += gap - intervalMs;
  }, intervalMs);
  ticker.unref?.();
  const cpu0 = process.cpuUsage();
  const t0 = performance.now();
  try {
    const value = await fn();
    const wallMs = performance.now() - t0;
    const cpu = process.cpuUsage(cpu0);
    // 操作若以长同步段结束，await fn() 的微任务会早于 timers 阶段执行；
    // 先让延迟统计和 interval 回调跑一轮，再关闭，否则会漏记最后一段主线程阻塞。
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
    clearInterval(ticker);
    hist.disable();
    const histMaxMs = Number.isFinite(hist.max) ? hist.max / 1e6 : 0;
    const manualMaxMs = Math.max(0, maxGapMs - intervalMs);
    const maxLagMs = Math.max(histMaxMs, manualMaxMs);
    const meanLagMs = Number.isFinite(hist.mean) ? hist.mean / 1e6 : 0;
    const p99 = hist.percentile(99);
    const p99LagMs = Number.isFinite(p99) ? p99 / 1e6 : 0;
    return {
      value,
      sample: {
        wallMs,
        maxLagMs,
        meanLagMs,
        p99LagMs,
        blockedMs,
        cpuMs: (cpu.user + cpu.system) / 1000,
      },
    };
  } catch (error) {
    clearInterval(ticker);
    hist.disable();
    throw error;
  }
}

async function collectMetric(
  name: string,
  description: string,
  runs: number,
  fn: (runIndex: number) => Promise<Observation>,
  prepare?: (runIndex: number) => void
): Promise<
  {
    name: string;
    description: string;
    observations: Observation[];
  } & ReturnType<typeof summarizeSamples>
> {
  const samples: Sample[] = [];
  const observations: Observation[] = [];
  for (let i = 0; i < runs; i++) {
    prepare?.(i);
    const { value, sample } = await measureAsync(() => fn(i));
    samples.push(sample);
    observations.push(value);
  }
  return { name, description, ...summarizeSamples(samples), observations };
}

function fileSizeIfExists(filePath: string): number {
  try {
    return fs.statSync(filePath).size;
  } catch {
    return 0;
  }
}

function indexFilesSizes(dbPath: string) {
  const dbBytes = fileSizeIfExists(dbPath);
  const walBytes = fileSizeIfExists(`${dbPath}-wal`);
  const shmBytes = fileSizeIfExists(`${dbPath}-shm`);
  return { dbBytes, walBytes, shmBytes, totalBytes: dbBytes + walBytes + shmBytes };
}

function statfsFreeBytes(dir: string): number {
  const stats = fs.statfsSync(dir);
  return Number(stats.bavail) * Number(stats.bsize);
}

function summarizeKinds(sessions: BenchSession[]) {
  const out: Record<string, { count: number; bytes: number }> = {};
  for (const s of sessions) {
    const entry = out[s.kind] ?? { count: 0, bytes: 0 };
    entry.count += 1;
    entry.bytes += s.sizeBytes;
    out[s.kind] = entry;
  }
  return out;
}

function makeAllowedFiles(sessions: BenchSession[]): SessionSearchFile[] {
  return sessions.map((s) => ({
    sessionId: s.sessionId,
    projectId: s.projectId,
    filePath: s.filePath,
    updatedAt: new Date(s.mtimeMs).toISOString(),
  }));
}

function makeReadyRows(sessions: BenchSession[], subsetDir: string): WorkspaceSearchReadyRow[] {
  return sessions.map((s) => ({
    conversationId: `conv-${s.sessionId}`,
    projectId: s.projectId,
    projectName: s.projectName,
    sessionFile: path.join(subsetDir, path.basename(s.filePath)),
  }));
}

function printSummary(result: Record<string, unknown>): void {
  type PrintableMetric = {
    wallMs?: { p50: number; p95: number };
    maxEventLoopLagMs?: { p50: number; p95: number };
    blockedEventLoopMs?: { p50: number; p95: number };
  };
  const metrics = result.metrics as Record<string, PrintableMetric>;
  console.log('\n=== EnsoCode session-search benchmark summary ===');
  const printOne = (name: string, metric: PrintableMetric) => {
    if (!metric.wallMs || !metric.maxEventLoopLagMs) return;
    console.log(
      `${name.padEnd(34)} p50=${String(metric.wallMs.p50).padStart(9)}ms p95=${String(
        metric.wallMs.p95
      ).padStart(
        9
      )}ms  maxLag(p50/p95)=${metric.maxEventLoopLagMs.p50}/${metric.maxEventLoopLagMs.p95}ms  blocked(p50)=${metric.blockedEventLoopMs?.p50 ?? '?'}ms`
    );
  };
  for (const [name, metric] of Object.entries(metrics)) {
    if (name === 'workspace_search_ui') {
      for (const [count, uiMetric] of Object.entries(metric as Record<string, PrintableMetric>)) {
        printOne(`workspace_search_ui_${count}`, uiMetric);
      }
      continue;
    }
    printOne(name, metric);
  }
  console.log('=== end summary ===\n');
}

describe('session search scale benchmark', () => {
  it('measures 300-session dataset baseline', async () => {
    const startedAt = new Date().toISOString();
    const tmpFreeBefore = statfsFreeBytes(os.tmpdir());
    if (!QUICK && tmpFreeBefore < 4 * 1024 * MB) {
      throw new Error(
        `not enough free space in ${os.tmpdir()}: ${(tmpFreeBefore / MB).toFixed(0)}MB (need >= 4096MB)`
      );
    }

    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'enso-bench-session-search-'));
    let db: ReturnType<typeof openMemoryV2IndexDb> | undefined;

    try {
      const dataset: BenchDataset = generateBenchDataset(rootDir, {
        sessionCount: SESSION_COUNT,
        bigMb: BIG_MB,
        quick: QUICK,
      });
      const allowedFiles = makeAllowedFiles(dataset.sessions);
      const bigA = dataset.sessions[0]!;
      const bigB = dataset.sessions[1]!;
      const metrics: Record<string, unknown> = {};

      // -----------------------------------------------------------------
      // b. UI workspace search: Main queryWorkspaceSearchIndex (cached parse/lowercase + scope prefilter)
      // -----------------------------------------------------------------
      const uiMetrics: Record<string, unknown> = {};
      for (const count of UI_SESSION_COUNTS) {
        if (QUICK && count > 50) continue;
        const subsetSessions = dataset.sessions.slice(0, count);
        const subsetDir =
          count === 50 || count === 150 ? dataset.subsetDirs[count] : dataset.sessionsDir;
        const ready = makeReadyRows(subsetSessions, subsetDir);
        const uiColdSamples: Sample[] = [];
        const uiColdObservations: Observation[] = [];
        const uiWarmSamples: Sample[] = [];
        const uiWarmObservations: Observation[] = [];
        const runUiQuery = () =>
          measureAsync(async () => {
            const baseMem = process.memoryUsage();
            let peakRss = baseMem.rss;
            let peakHeapUsed = baseMem.heapUsed;
            const sampleMemory = () => {
              const mem = process.memoryUsage();
              if (mem.rss > peakRss) peakRss = mem.rss;
              if (mem.heapUsed > peakHeapUsed) peakHeapUsed = mem.heapUsed;
            };
            const memTimer = setInterval(sampleMemory, 5);
            memTimer.unref?.();
            try {
              const t0 = performance.now();
              const hits = await queryWorkspaceSearchIndex(
                { query: UI_QUERY, currentProjectId: 'proj-0', scope: 'all' },
                { sessionDir: subsetDir, listReady: () => ready }
              );
              const searchMs = performance.now() - t0;
              sampleMemory();
              const afterMem = process.memoryUsage();
              return {
                listedCount: ready.length,
                docCount: ready.length,
                hits: hits.length,
                searchMs: round(searchMs),
                baseRssMb: round(baseMem.rss / MB, 1),
                baseHeapUsedMb: round(baseMem.heapUsed / MB, 1),
                peakRssDeltaMb: round((peakRss - baseMem.rss) / MB, 1),
                peakHeapDeltaMb: round((peakHeapUsed - baseMem.heapUsed) / MB, 1),
                afterHeapDeltaMb: round((afterMem.heapUsed - baseMem.heapUsed) / MB, 1),
                afterRssDeltaMb: round((afterMem.rss - baseMem.rss) / MB, 1),
              };
            } finally {
              clearInterval(memTimer);
            }
          });
        for (let r = 0; r < RUNS; r++) {
          const maybeGc = (globalThis as { gc?: () => void }).gc;
          maybeGc?.();
          clearWorkspaceSearchCache();
          const cold = await runUiQuery();
          uiColdSamples.push(cold.sample);
          uiColdObservations.push(cold.value);
          const warm = await runUiQuery();
          uiWarmSamples.push(warm.sample);
          uiWarmObservations.push(warm.value);
          if (Number(cold.value.hits) === 0 || Number(warm.value.hits) === 0) {
            throw new Error(`UI workspace query returned zero hits for ${count} sessions`);
          }
        }
        uiMetrics[String(count)] = {
          description: `queryWorkspaceSearchIndex cold (${count} sessions, query="${UI_QUERY}")`,
          ...summarizeSamples(uiColdSamples),
          stages: {
            searchWorkspaceMs: summarizeField(uiColdObservations, 'searchMs'),
          },
          memory: {
            baseRssMb: uiColdObservations[uiColdObservations.length - 1]?.baseRssMb,
            baseHeapUsedMb: uiColdObservations[uiColdObservations.length - 1]?.baseHeapUsedMb,
            peakRssDeltaMb: summarizeField(uiColdObservations, 'peakRssDeltaMb'),
            peakHeapDeltaMb: summarizeField(uiColdObservations, 'peakHeapDeltaMb'),
            afterHeapDeltaMb: summarizeField(uiColdObservations, 'afterHeapDeltaMb'),
          },
          observations: uiColdObservations,
          warm: {
            description: `queryWorkspaceSearchIndex warm cache (${count} sessions, query="${UI_QUERY}")`,
            ...summarizeSamples(uiWarmSamples),
            stages: {
              searchWorkspaceMs: summarizeField(uiWarmObservations, 'searchMs'),
            },
            memory: {
              baseRssMb: uiWarmObservations[uiWarmObservations.length - 1]?.baseRssMb,
              baseHeapUsedMb: uiWarmObservations[uiWarmObservations.length - 1]?.baseHeapUsedMb,
              peakRssDeltaMb: summarizeField(uiWarmObservations, 'peakRssDeltaMb'),
              peakHeapDeltaMb: summarizeField(uiWarmObservations, 'peakHeapDeltaMb'),
              afterHeapDeltaMb: summarizeField(uiWarmObservations, 'afterHeapDeltaMb'),
            },
            observations: uiWarmObservations,
          },
        };
      }
      metrics.workspace_search_ui = uiMetrics;

      // -----------------------------------------------------------------
      // c. transcript_read on 50MB session (last 8 turns, includeTools true)
      // -----------------------------------------------------------------
      const transcriptDefault = await collectMetric(
        'transcript_read_default',
        `readSessionTranscriptWindow(${bigA.sessionId}, limit=8) on ${(bigA.sizeBytes / MB).toFixed(1)}MB session`,
        RUNS,
        async () => {
          const result = await readSessionTranscriptWindow({
            sessionsDir: dataset.sessionsDir,
            allowedFiles,
            sessionId: bigA.sessionId,
            limit: 8,
          });
          if (!result.found) throw new Error('transcript_read default not found');
          return {
            totalTurns: result.totalTurns,
            returnedTurns: result.turns.length,
            returnedChars: result.turns.reduce((sum, turn) => sum + turn.text.length, 0),
            truncated: Boolean(result.turns.some((turn) => turn.truncated)),
          };
        },
        () => clearSessionSearchCache()
      );
      metrics.transcript_read_default = transcriptDefault;

      const transcriptTools = await collectMetric(
        'transcript_read_includeTools',
        `readSessionTranscriptWindow(${bigA.sessionId}, limit=8, includeTools=true) on ${(bigA.sizeBytes / MB).toFixed(1)}MB session`,
        RUNS,
        async () => {
          const result = await readSessionTranscriptWindow({
            sessionsDir: dataset.sessionsDir,
            allowedFiles,
            sessionId: bigA.sessionId,
            limit: 8,
            includeTools: true,
          });
          if (!result.found) throw new Error('transcript_read includeTools not found');
          return {
            totalTurns: result.totalTurns,
            returnedTurns: result.turns.length,
            returnedChars: result.turns.reduce((sum, turn) => sum + turn.text.length, 0),
            toolCalls: result.turns.reduce((sum, turn) => sum + (turn.toolCalls?.length ?? 0), 0),
            toolResults: result.turns.filter((turn) => turn.role === 'toolResult').length,
          };
        },
        () => clearSessionSearchCache()
      );
      metrics.transcript_read_includeTools = transcriptTools;

      // -----------------------------------------------------------------
      // d. FTS index.db size before/after 300 sessions + cold index build
      // -----------------------------------------------------------------
      const dbPath = path.join(rootDir, 'index.db');
      const beforeDb = openMemoryV2IndexDb(dbPath);
      beforeDb.close();
      const indexSizeBefore = indexFilesSizes(dbPath);

      const coldSamples: Sample[] = [];
      const coldBackgroundSamples: Sample[] = [];
      const coldObservations: Observation[] = [];
      let indexSizeAfterColdRaw: ReturnType<typeof indexFilesSizes> | undefined;
      let indexSizeAfterColdCheckpoint: ReturnType<typeof indexFilesSizes> | undefined;
      let indexStatsAfterCold: Record<string, number> | undefined;

      for (let r = 0; r < RUNS; r++) {
        if (db) {
          db.close();
          db = undefined;
        }
        for (const suffix of ['', '-wal', '-shm']) {
          fs.rmSync(`${dbPath}${suffix}`, { force: true });
        }
        const currentDb = openMemoryV2IndexDb(dbPath);
        db = currentDb;
        clearSessionSearchCache();
        const { value, sample } = await measureAsync(() =>
          searchSessionTranscripts({
            sessionsDir: dataset.sessionsDir,
            query: HOT_QUERY,
            allowedFiles,
            db: currentDb,
            limit: 8,
            indexWaitMs: 1_500,
          })
        );
        coldSamples.push(sample);
        const { value: idle, sample: backgroundSample } = await measureAsync(() =>
          waitForSessionSearchIndexIdle(0)
        );
        coldBackgroundSamples.push(backgroundSample);
        const finalStart = performance.now();
        const finalRes = await searchSessionTranscripts({
          sessionsDir: dataset.sessionsDir,
          query: HOT_QUERY,
          allowedFiles,
          db: currentDb,
          limit: 8,
          indexWaitMs: 0,
        });
        const finalQueryMs = performance.now() - finalStart;
        coldObservations.push({
          firstHits: value.hits.length,
          firstTruncated: value.truncated,
          firstStale: Boolean(value.stale),
          backgroundIdle: idle,
          backgroundWaitMs: round(backgroundSample.wallMs),
          finalHits: finalRes.hits.length,
          finalQueryMs: round(finalQueryMs),
        });
        if (finalRes.hits.length === 0) {
          throw new Error('cold first search returned zero hits after background index completed');
        }
        if (r === 0) {
          indexSizeAfterColdRaw = indexFilesSizes(dbPath);
          indexStatsAfterCold = {
            files: (
              currentDb.prepare('SELECT count(*) AS c FROM session_fts_files').get() as {
                c: number;
              }
            ).c,
            turns: (
              currentDb.prepare('SELECT count(*) AS c FROM session_turns').get() as {
                c: number;
              }
            ).c,
          };
          currentDb.pragma('wal_checkpoint(TRUNCATE)');
          indexSizeAfterColdCheckpoint = indexFilesSizes(dbPath);
        }
      }
      if (!db) throw new Error('FTS index database was not opened');
      metrics.cold_first_search = {
        name: 'cold_first_search',
        description: `first session_search on fresh index.db with ${SESSION_COUNT} sessions (bounded wait 1500ms), query="${HOT_QUERY}"`,
        ...summarizeSamples(coldSamples),
        observations: coldObservations,
      };
      metrics.cold_index_background = {
        name: 'cold_index_background',
        description: `wait for background worker to finish full cold FTS index (${SESSION_COUNT} sessions)`,
        ...summarizeSamples(coldBackgroundSamples),
      };

      // -----------------------------------------------------------------
      // a. Agent search metrics on warm FTS index
      // -----------------------------------------------------------------
      clearSessionSearchCache();
      const hotEnglish = await collectMetric(
        'hot_query_english',
        `warm FTS query="${HOT_QUERY}"`,
        RUNS,
        async () => {
          const { hits, truncated } = await searchSessionTranscripts({
            sessionsDir: dataset.sessionsDir,
            query: HOT_QUERY,
            allowedFiles,
            db: db!,
            limit: 8,
          });
          if (hits.length === 0) throw new Error('hot English query returned zero hits');
          return { hits: hits.length, truncated };
        }
      );
      metrics.hot_query_english = hotEnglish;

      const hotChinese = await collectMetric(
        'hot_query_chinese',
        `warm FTS query="${CN_QUERY}"`,
        RUNS,
        async () => {
          const { hits, truncated } = await searchSessionTranscripts({
            sessionsDir: dataset.sessionsDir,
            query: CN_QUERY,
            allowedFiles,
            db: db!,
            limit: 8,
          });
          if (hits.length === 0) throw new Error('hot Chinese query returned zero hits');
          return { hits: hits.length, truncated };
        }
      );
      metrics.hot_query_chinese = hotChinese;

      const symbolQuery = await collectMetric(
        'symbol_query_memory_scan',
        `symbol/underscore query="${SYMBOL_QUERY}" via FTS token phrase`,
        RUNS,
        async () => {
          const { hits, truncated } = await searchSessionTranscripts({
            sessionsDir: dataset.sessionsDir,
            query: SYMBOL_QUERY,
            allowedFiles,
            db: db!,
            limit: 8,
          });
          if (hits.length === 0) throw new Error('symbol query returned zero hits');
          return { hits: hits.length, truncated };
        },
        () => clearSessionSearchCache()
      );
      metrics.symbol_query_memory_scan = symbolQuery;

      const zeroHit = await collectMetric(
        'zero_hit_query',
        `zero-hit query="${ZERO_QUERY}" (FTS zero rows then bounded 4MiB/120ms memory fallback)`,
        RUNS,
        async () => {
          const { hits, truncated } = await searchSessionTranscripts({
            sessionsDir: dataset.sessionsDir,
            query: ZERO_QUERY,
            allowedFiles,
            db: db!,
            limit: 8,
          });
          if (hits.length !== 0) throw new Error('zero-hit query unexpectedly returned hits');
          return { hits: hits.length, truncated };
        },
        () => clearSessionSearchCache()
      );
      metrics.zero_hit_query = zeroHit;

      const concurrentWarm = await collectMetric(
        'concurrent_warm_4way',
        `4 concurrent warm FTS queries: ${CONCURRENT_QUERIES.join(' | ')}`,
        RUNS,
        async () => {
          const results = await Promise.all(
            CONCURRENT_QUERIES.map((query) =>
              searchSessionTranscripts({
                sessionsDir: dataset.sessionsDir,
                query,
                allowedFiles,
                db: db!,
                limit: 8,
              })
            )
          );
          const hitCounts = results.map((r) => r.hits.length);
          if (hitCounts.some((count) => count === 0)) {
            throw new Error(`concurrent query returned zero hits: ${JSON.stringify(hitCounts)}`);
          }
          return { hitCounts, totalHits: hitCounts.reduce((sum, v) => sum + v, 0) };
        }
      );
      metrics.concurrent_warm_4way = concurrentWarm;

      // -----------------------------------------------------------------
      // a. Session B append -> re-search
      // -----------------------------------------------------------------
      const appendSamples: Sample[] = [];
      const appendObservations: Observation[] = [];
      for (let r = 0; r < RUNS; r++) {
        clearSessionSearchCache();
        const appendedLine = `${JSON.stringify({
          type: 'message',
          id: `${bigB.sessionId}-append-${r}`,
          timestamp: new Date(Date.UTC(2026, 11, 28, 0, r)).toISOString(),
          message: {
            role: 'user',
            content: `追加基准标记 ${APPEND_QUERY} run ${r} 中文补充内容`,
          },
        })}\n`;
        fs.appendFileSync(bigB.filePath, appendedLine, 'utf8');
        const { value, sample } = await measureAsync(() =>
          searchSessionTranscripts({
            sessionsDir: dataset.sessionsDir,
            query: APPEND_QUERY,
            allowedFiles,
            db: db!,
            limit: 8,
          })
        );
        appendSamples.push(sample);
        appendObservations.push({
          hits: value.hits.length,
          truncated: value.truncated,
          appendedBytes: Buffer.byteLength(appendedLine),
        });
        if (value.hits.length === 0) {
          throw new Error('append query returned zero hits');
        }
      }
      metrics.append_session_b_research = {
        name: 'append_session_b_research',
        description: `append one message to ${bigB.sessionId} (${(bigB.sizeBytes / MB).toFixed(1)}MB) then search "${APPEND_QUERY}"`,
        ...summarizeSamples(appendSamples),
        observations: appendObservations,
      };

      const indexSizeFinal = indexFilesSizes(dbPath);

      const endTmpFree = statfsFreeBytes(os.tmpdir());
      const result: Record<string, unknown> = {
        config: {
          quick: QUICK,
          sessionCount: SESSION_COUNT,
          bigMb: BIG_MB,
          runs: RUNS,
          seed: '0x5eed1234',
          queries: {
            hot: HOT_QUERY,
            chinese: CN_QUERY,
            symbol: SYMBOL_QUERY,
            zeroHit: ZERO_QUERY,
            append: APPEND_QUERY,
            concurrent: CONCURRENT_QUERIES,
            ui: UI_QUERY,
          },
        },
        environment: {
          startedAt,
          finishedAt: new Date().toISOString(),
          node: process.version,
          platform: process.platform,
          arch: process.arch,
          cpus: os.cpus().length,
          cpuModel: os.cpus()[0]?.model,
          totalMemMb: round(os.totalmem() / MB, 1),
          freeMemMb: round(os.freemem() / MB, 1),
          loadavg: os.loadavg().map((v) => round(v, 2)),
          tmpDir: os.tmpdir(),
          tmpFreeMbBefore: round(tmpFreeBefore / MB, 1),
          tmpFreeMbAfter: round(endTmpFree / MB, 1),
        },
        dataset: {
          rootDir,
          totalBytes: dataset.totalBytes,
          totalMb: round(dataset.totalBytes / MB, 1),
          sessionCount: dataset.sessions.length,
          bigSessionIds: dataset.bigSessionIds,
          bigSessions: dataset.sessions.slice(0, 3).map((session) => ({
            sessionId: session.sessionId,
            sizeBytes: session.sizeBytes,
            sizeMb: round(session.sizeBytes / MB, 1),
          })),
          kinds: summarizeKinds(dataset.sessions),
          generationMs: dataset.generationMs,
        },
        index: {
          before: indexSizeBefore,
          afterColdRaw: indexSizeAfterColdRaw,
          afterColdCheckpoint: indexSizeAfterColdCheckpoint,
          statsAfterCold: indexStatsAfterCold,
          final: indexSizeFinal,
        },
        metrics,
      };

      const outPath = process.env.BENCH_OUT;
      if (outPath) {
        const resolvedOut = path.resolve(outPath);
        fs.mkdirSync(path.dirname(resolvedOut), { recursive: true });
        fs.writeFileSync(resolvedOut, `${formatJson(result)}\n`, 'utf8');
      }
      printSummary(result);
      if (process.env.BENCH_JSON === '1') {
        console.log(formatJson(result));
      }
      expect(Number((result.dataset as { totalBytes: number }).totalBytes)).toBeGreaterThan(0);
    } finally {
      try {
        db?.close();
      } catch {}
      shutdownSessionSearchIndexWorker();
      clearSessionSearchCache();
      clearWorkspaceSearchCache();
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  }, 3_600_000);
});
