import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { searchSessionTranscripts } from '../../src/main/services/memoryV2/sessionSearch';
import { MemoryV2Store } from '../../src/main/services/memoryV2/store';
import { mean, median, percentile, round3 } from './metrics';
import type { OpPerfStats, PerfBenchmarkResult, PerfScaleResult } from './types';

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const TOPICS: readonly {
  folder: string;
  slugPrefix: string;
  enTerm: string;
  cnTerm: string;
  extraKeywords: string[];
  snippet: string;
}[] = [
  {
    folder: 'decisions',
    slugPrefix: 'sqlite-wal',
    enTerm: 'SQLite WAL busy_timeout',
    cnTerm: '本地索引库并发锁',
    extraKeywords: ['SQLite', 'WAL', 'FTS5', 'unicode61', '并发'],
    snippet:
      'Keep PRAGMA journal_mode = WAL and busy_timeout = 5000 for concurrent reader/writer workloads across worker threads.',
  },
  {
    folder: 'experiences',
    slugPrefix: 'ipc-timeout',
    enTerm: 'Electron IPC contextBridge',
    cnTerm: '主进程通信超时排查',
    extraKeywords: ['Electron', 'IPC', 'preload', 'cancelAll', '超时'],
    snippet:
      'Invoke cancelAll on child exit so pending IPC promises fail closed immediately instead of stalling for 10s.',
  },
  {
    folder: 'release',
    slugPrefix: 'macos-notarize',
    enTerm: 'codesign notarytool stapler',
    cnTerm: '签名公证发布流水线',
    extraKeywords: ['codesign', 'notarytool', 'stapler', 'macOS', '公证'],
    snippet:
      'Run hardened runtime codesign before xcrun notarytool submit --wait and verify stapler validation.',
  },
  {
    folder: 'infra',
    slugPrefix: 'docker-cgroup',
    enTerm: 'Dockerfile alpine cgroup OOM',
    cnTerm: '容器分层缓存与内存限额',
    extraKeywords: ['Docker', 'alpine', 'OOM', 'cgroup', '缓存'],
    snippet:
      'Copy pnpm-lock.yaml before source files for Docker layer cache hits and align V8 max-old-space-size to cgroup memory.',
  },
  {
    folder: 'preferences',
    slugPrefix: 'biome-workflow',
    enTerm: 'Biome Vitest pnpm test:changed',
    cnTerm: '代码格式化与增量单测偏好',
    extraKeywords: ['Biome', 'Vitest', 'pnpm', 'test:changed', '规范'],
    snippet:
      'Run pnpm typecheck && pnpm lint && pnpm test:changed before committing minimal atomic changes.',
  },
  {
    folder: 'architecture',
    slugPrefix: 'sse-stream',
    enTerm: 'SSE EventSource X-Accel-Buffering',
    cnTerm: '流式推送与代理防缓冲',
    extraKeywords: ['SSE', 'Nginx', 'streaming', 'reconnect', '流式'],
    snippet:
      'Disable reverse proxy buffering with X-Accel-Buffering: no and resume dropped streams using Last-Event-ID.',
  },
  {
    folder: 'experiences',
    slugPrefix: 'redis-watchdog',
    enTerm: 'Redis watchdog PEXPIRE circuit breaker',
    cnTerm: '分布式锁续期与熔断限流',
    extraKeywords: ['Redis', 'watchdog', '熔断', '限流', '分布式锁'],
    snippet:
      'Renew distributed lock leases every 10s via token-verified PEXPIRE and trip circuit breaker on downstream saturation.',
  },
  {
    folder: 'decisions',
    slugPrefix: 'otel-ringbuf',
    enTerm: 'OpenTelemetry ring buffer backpressure',
    cnTerm: '链路追踪与背压丢弃策略',
    extraKeywords: ['OpenTelemetry', 'traceId', 'backpressure', 'ring buffer', '追踪'],
    snippet:
      'Emit structured JSON spans with traceId into a bounded 2048-frame ring buffer that drops oldest frames under load.',
  },
];

function spaceDistributionFor(docCount: number): { spaceId: string; count: number }[] {
  if (docCount <= 250) {
    const g = Math.max(10, Math.floor(docCount * 0.1));
    const p1 = Math.floor(docCount * 0.35);
    const p2 = Math.floor(docCount * 0.3);
    const b1 = docCount - g - p1 - p2;
    return [
      { spaceId: 'global', count: g },
      { spaceId: 'proj:alpha', count: p1 },
      { spaceId: 'proj:beta', count: p2 },
      { spaceId: 'bot:triage', count: b1 },
    ];
  }
  const g = Math.floor(docCount * 0.06);
  const p1 = Math.floor(docCount * 0.24);
  const p2 = Math.floor(docCount * 0.22);
  const p3 = Math.floor(docCount * 0.2);
  const p4 = Math.floor(docCount * 0.16);
  const b1 = docCount - g - p1 - p2 - p3 - p4;
  return [
    { spaceId: 'global', count: g },
    { spaceId: 'proj:alpha', count: p1 },
    { spaceId: 'proj:beta', count: p2 },
    { spaceId: 'proj:gamma', count: p3 },
    { spaceId: 'proj:delta', count: p4 },
    { spaceId: 'bot:triage', count: b1 },
  ];
}

function populateSyntheticStore(
  store: MemoryV2Store,
  docCount: number,
  seed: number
): { spaceIds: string[]; sampleRelPaths: { spaceId: string; relPath: string }[] } {
  const rng = mulberry32(seed);
  const dist = spaceDistributionFor(docCount);
  const refNowMs = Date.parse('2026-12-01T12:00:00.000Z');
  const sampleRelPaths: { spaceId: string; relPath: string }[] = [];

  for (const { spaceId, count } of dist) {
    // 1 profile.md per space
    store.writeDoc({
      spaceId,
      relPath: 'profile.md',
      title: `Profile (${spaceId})`,
      abstract: `Standing rules and defaults for ${spaceId}.`,
      keywords: ['profile', spaceId, 'rules', 'defaults'],
      body: `Workspace ${spaceId} standing defaults: concise Chinese answers, minimal diffs, deterministic unit tests.`,
      source: 'user_stated',
      allowResurrect: true,
      now: new Date(refNowMs - 5 * 86_400_000),
    });

    for (let i = 1; i < count; i++) {
      const topic = TOPICS[(i + Math.floor(rng() * 3)) % TOPICS.length];
      const relPath = `${topic.folder}/${topic.slugPrefix}-${String(i).padStart(4, '0')}.md`;
      const prevLink =
        i > 1
          ? `See also [[${TOPICS[(i - 1) % TOPICS.length].folder}/${TOPICS[(i - 1) % TOPICS.length].slugPrefix}-${String(i - 1).padStart(4, '0')}.md]].`
          : '';
      const ageDays = Math.floor(rng() * 120);
      const res = store.writeDoc({
        spaceId,
        relPath,
        title: `${topic.cnTerm} #${i} (${topic.enTerm})`,
        abstract: `${topic.cnTerm} 要点 #${i}: ${topic.enTerm}`,
        keywords: [...topic.extraKeywords, `item-${i}`],
        body: [
          `# ${topic.cnTerm} #${i}`,
          '',
          topic.snippet,
          `Module shard ${spaceId} batch-${i % 17} uses anchor token synth_${i % 29}.`,
          `补充说明：针对 ${topic.cnTerm} 的排查与决策记录（编号 ${i}），确保压测与线上行为一致。`,
          prevLink,
        ]
          .filter(Boolean)
          .join('\n'),
        source: i % 4 === 0 ? 'user_stated' : 'observed',
        allowResurrect: true,
        now: new Date(refNowMs - ageDays * 86_400_000),
      });
      if (res.status !== 'written') {
        throw new Error(`Synthetic seed failed for ${spaceId}/${relPath}: ${res.reason}`);
      }
      if (sampleRelPaths.length < 24 && i % 5 === 1) {
        sampleRelPaths.push({ spaceId, relPath });
      }
    }
  }

  return { spaceIds: dist.map((d) => d.spaceId), sampleRelPaths };
}

function summarizeOpStats(input: {
  operation: OpPerfStats['operation'];
  scaleLabel: string;
  runs: number;
  opsPerRun: number;
  allLatenciesMs: number[];
  roundP50sMs: number[];
  roundOpsPerSec: number[];
  errors: number;
  workVerified: boolean;
  workCount: number;
}): OpPerfStats {
  const sortedLat = [...input.allLatenciesMs].sort((a, b) => a - b);
  const sortedRoundP50 = [...input.roundP50sMs].sort((a, b) => a - b);
  const sortedOpsSec = [...input.roundOpsPerSec].sort((a, b) => a - b);
  return {
    operation: input.operation,
    scaleLabel: input.scaleLabel,
    runs: input.runs,
    opsPerRun: input.opsPerRun,
    totalOps: input.allLatenciesMs.length,
    errors: input.errors,
    workVerified: input.workVerified,
    workCount: input.workCount,
    p50Ms: round3(percentile(sortedLat, 50)),
    p95Ms: round3(percentile(sortedLat, 95)),
    meanMs: round3(mean(sortedLat)),
    minMs: round3(sortedLat[0] ?? 0),
    maxMs: round3(sortedLat[sortedLat.length - 1] ?? 0),
    roundMedianP50Ms: round3(median(sortedRoundP50)),
    roundRangeP50Ms: [
      round3(sortedRoundP50[0] ?? 0),
      round3(sortedRoundP50[sortedRoundP50.length - 1] ?? 0),
    ],
    opsPerSecMedian: round3(median(sortedOpsSec)),
    opsPerSecRange: [
      round3(sortedOpsSec[0] ?? 0),
      round3(sortedOpsSec[sortedOpsSec.length - 1] ?? 0),
    ],
  };
}

function benchScale(docCount: number, runs: number, warmupRuns: number): PerfScaleResult {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `enso-perf-${docCount}-`));
  const store = new MemoryV2Store(dir);
  const scaleLabel = `${docCount}docs`;

  try {
    const { spaceIds, sampleRelPaths } = populateSyntheticStore(store, docCount, 42_000 + docCount);
    const spaceCount = spaceIds.length;

    // Build deterministic search query workload (48 positive + 12 negative = 60 ops/run)
    const searchWorkload: { query: string; expectHits: boolean }[] = [];
    const posQueries = [
      'SQLite WAL busy_timeout',
      '本地索引库并发锁',
      'Electron IPC contextBridge cancelAll',
      '主进程通信超时排查',
      'codesign notarytool stapler',
      '签名公证发布流水线',
      'Dockerfile alpine cgroup OOM',
      '容器分层缓存与内存限额',
      'Biome Vitest pnpm test:changed',
      '代码格式化与增量单测偏好',
      'SSE EventSource X-Accel-Buffering',
      '流式推送与代理防缓冲',
      'Redis watchdog PEXPIRE 熔断',
      '分布式锁续期与熔断限流',
      'OpenTelemetry ring buffer backpressure',
      '链路追踪与背压丢弃策略',
    ];
    const negQueries = [
      'Formula 1 Pirelli tire degradation',
      'sourdough levain hydration fermentation',
      '古典小提琴松香琴弦保养',
      'Kepler exoplanet transit photometry',
    ];
    for (let r = 0; r < 3; r++) {
      for (const q of posQueries) searchWorkload.push({ query: q, expectHits: true });
      for (const q of negQueries) searchWorkload.push({ query: q, expectHits: false });
    }

    // 1. search benchmark
    const searchAllLat: number[] = [];
    const searchRoundP50: number[] = [];
    const searchRoundOps: number[] = [];
    let searchErrors = 0;
    let searchWorkCount = 0;

    for (let round = -warmupRuns; round < runs; round++) {
      const roundLat: number[] = [];
      const roundStart = performance.now();
      for (const item of searchWorkload) {
        const t0 = performance.now();
        try {
          const hits = store.search({ query: item.query, spaceIds, limit: 8 });
          const dt = performance.now() - t0;
          if (round >= 0) {
            roundLat.push(dt);
            searchAllLat.push(dt);
            searchWorkCount += hits.length;
            if (item.expectHits && hits.length === 0) searchErrors += 1;
            if (!item.expectHits && hits.length > 0) searchErrors += 1;
          }
        } catch {
          if (round >= 0) searchErrors += 1;
        }
      }
      const roundTotalMs = Math.max(0.001, performance.now() - roundStart);
      if (round >= 0) {
        searchRoundP50.push(percentile(roundLat, 50));
        searchRoundOps.push((searchWorkload.length / roundTotalMs) * 1000);
      }
    }

    // 2. writeDoc benchmark (20 writes/run: 10 in-place updates + 10 scratch overwrites)
    const writeOpsPerRun = 20;
    const writeAllLat: number[] = [];
    const writeRoundP50: number[] = [];
    const writeRoundOps: number[] = [];
    let writeErrors = 0;
    let writeWorkCount = 0;
    const scratchPaths = Array.from({ length: 10 }, (_, i) => ({
      spaceId: 'proj:alpha',
      relPath: `experiences/bench-scratch-${i}.md`,
    }));

    for (let round = -warmupRuns; round < runs; round++) {
      const roundLat: number[] = [];
      const roundStart = performance.now();
      for (let i = 0; i < writeOpsPerRun; i++) {
        const target = i < 10 ? sampleRelPaths[i % sampleRelPaths.length] : scratchPaths[i - 10];
        const t0 = performance.now();
        try {
          const res = store.writeDoc({
            spaceId: target.spaceId,
            relPath: target.relPath,
            title: `Bench Write ${round}-${i}`,
            abstract: `Updated benchmark entry round ${round} op ${i}`,
            keywords: ['SQLite', 'WAL', 'bench', `r${round}`],
            body: `Benchmark payload for ${target.relPath} round=${round} op=${i} keeping realistic size and SQLite WAL notes.`,
            source: 'observed',
            allowResurrect: true,
          });
          const dt = performance.now() - t0;
          if (round >= 0) {
            roundLat.push(dt);
            writeAllLat.push(dt);
            if (res.status !== 'written') {
              writeErrors += 1;
            } else {
              writeWorkCount += 1;
            }
          }
        } catch {
          if (round >= 0) writeErrors += 1;
        }
      }
      const roundTotalMs = Math.max(0.001, performance.now() - roundStart);
      if (round >= 0) {
        writeRoundP50.push(percentile(roundLat, 50));
        writeRoundOps.push((writeOpsPerRun / roundTotalMs) * 1000);
      }
    }
    // Remove scratch docs so rebuildIndexFromDisk measures exact target docCount
    for (const sc of scratchPaths) {
      store.deleteDoc(sc.spaceId, sc.relPath, 'bench_cleanup');
    }

    // 3. getHotSnapshot benchmark (40 calls/run across 4 spaces)
    const snapshotOpsPerRun = 40;
    const snapshotSpaces = spaceIds.slice(0, 4).map((spaceId) => ({ spaceId, label: spaceId }));
    const snapAllLat: number[] = [];
    const snapRoundP50: number[] = [];
    const snapRoundOps: number[] = [];
    let snapErrors = 0;
    let snapWorkCount = 0;

    for (let round = -warmupRuns; round < runs; round++) {
      const roundLat: number[] = [];
      const roundStart = performance.now();
      for (let i = 0; i < snapshotOpsPerRun; i++) {
        const t0 = performance.now();
        try {
          const snap = store.getHotSnapshot(snapshotSpaces);
          const dt = performance.now() - t0;
          if (round >= 0) {
            roundLat.push(dt);
            snapAllLat.push(dt);
            if (!snap.text.includes('<long_term_memory>') || snap.estimatedTokens <= 0) {
              snapErrors += 1;
            } else {
              snapWorkCount += snap.estimatedTokens;
            }
          }
        } catch {
          if (round >= 0) snapErrors += 1;
        }
      }
      const roundTotalMs = Math.max(0.001, performance.now() - roundStart);
      if (round >= 0) {
        snapRoundP50.push(percentile(roundLat, 50));
        snapRoundOps.push((snapshotOpsPerRun / roundTotalMs) * 1000);
      }
    }

    // 4. rebuildIndexFromDisk benchmark (1 full rebuild per run)
    const rebuildAllLat: number[] = [];
    const rebuildRoundP50: number[] = [];
    const rebuildRoundOps: number[] = [];
    let rebuildErrors = 0;
    let rebuildWorkCount = 0;

    for (let round = -Math.min(1, warmupRuns); round < runs; round++) {
      const t0 = performance.now();
      try {
        const res = store.rebuildIndexFromDisk();
        const dt = performance.now() - t0;
        if (round >= 0) {
          rebuildAllLat.push(dt);
          rebuildRoundP50.push(dt);
          rebuildRoundOps.push(1000 / Math.max(0.001, dt));
          rebuildWorkCount += res.indexed;
          if (res.indexed !== docCount || res.spaces !== spaceCount) {
            rebuildErrors += 1;
          }
        }
      } catch {
        if (round >= 0) rebuildErrors += 1;
      }
    }

    return {
      docCount,
      spaceCount,
      operations: [
        summarizeOpStats({
          operation: 'search',
          scaleLabel,
          runs,
          opsPerRun: searchWorkload.length,
          allLatenciesMs: searchAllLat,
          roundP50sMs: searchRoundP50,
          roundOpsPerSec: searchRoundOps,
          errors: searchErrors,
          workVerified: searchErrors === 0 && searchWorkCount > 0,
          workCount: searchWorkCount,
        }),
        summarizeOpStats({
          operation: 'writeDoc',
          scaleLabel,
          runs,
          opsPerRun: writeOpsPerRun,
          allLatenciesMs: writeAllLat,
          roundP50sMs: writeRoundP50,
          roundOpsPerSec: writeRoundOps,
          errors: writeErrors,
          workVerified: writeErrors === 0 && writeWorkCount === runs * writeOpsPerRun,
          workCount: writeWorkCount,
        }),
        summarizeOpStats({
          operation: 'getHotSnapshot',
          scaleLabel,
          runs,
          opsPerRun: snapshotOpsPerRun,
          allLatenciesMs: snapAllLat,
          roundP50sMs: snapRoundP50,
          roundOpsPerSec: snapRoundOps,
          errors: snapErrors,
          workVerified: snapErrors === 0 && snapWorkCount > 0,
          workCount: snapWorkCount,
        }),
        summarizeOpStats({
          operation: 'rebuildIndexFromDisk',
          scaleLabel,
          runs,
          opsPerRun: 1,
          allLatenciesMs: rebuildAllLat,
          roundP50sMs: rebuildRoundP50,
          roundOpsPerSec: rebuildRoundOps,
          errors: rebuildErrors,
          workVerified: rebuildErrors === 0 && rebuildWorkCount === runs * docCount,
          workCount: rebuildWorkCount,
        }),
      ],
    };
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function benchSessionSearch(
  transcriptCount: number,
  runs: number,
  warmupRuns: number
): Promise<PerfBenchmarkResult['sessionSearch']> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'enso-perf-sessions-'));
  const rng = mulberry32(99_001);
  let totalBytes = 0;

  try {
    const anchors = [
      'SQLITE_BUSY database is locked during WAL checkpoint',
      'codesign hardened runtime xcrun notarytool submit failed with status Invalid',
      'EventEmitter MaxListenersExceededWarning leaked on websocket reconnect',
      'Vite server.proxy changeOrigin fixed OPTIONS preflight CORS error',
      'Docker exit code 137 OOMKilled fixed via max-old-space-size=1536',
      'PostgreSQL CREATE INDEX CONCURRENTLY prevented order table lock',
      'Redis watchdog PEXPIRE renewed lock lease every 10 seconds',
      'Nginx X-Accel-Buffering no fixed SSE token streaming stall',
    ];

    const fillerLines = [
      'Checked module imports and verified TypeScript compiler flags across workspace packages.',
      'Reviewed diff hunk in renderer store reducer and confirmed sequence ordering invariants.',
      'Updated unit test fixture with deterministic reference timestamps and temp directory cleanup.',
      '检查了构建脚本参数，确认打包产物目录没有残留临时文件。',
      '对照日志确认子进程重启后挂起的请求能够正常超时释放。',
    ];

    for (let f = 0; f < transcriptCount; f++) {
      const lines: string[] = [];
      const turns = 70 + Math.floor(rng() * 50);
      const baseTs = Date.parse('2026-11-01T00:00:00.000Z') + f * 3_600_000;
      for (let t = 0; t < turns; t++) {
        const role = t % 2 === 0 ? 'user' : 'assistant';
        let content = `${fillerLines[(f + t) % fillerLines.length]} [turn=${t} session=s-${f}]`;
        if (t === 0 && role === 'user') {
          content = `<long_term_memory>\nSynthetic injected snapshot memory_anchor_ignore_me\n</long_term_memory>\n${content}`;
        }
        if (t === Math.floor(turns / 2)) {
          content = `${anchors[f % anchors.length]} — ${content}`;
        }
        lines.push(
          JSON.stringify({
            id: `e-${f}-${t}`,
            type: 'message',
            timestamp: new Date(baseTs + t * 15_000).toISOString(),
            message: { role, content },
          })
        );
      }
      const payload = `${lines.join('\n')}\n`;
      totalBytes += Buffer.byteLength(payload, 'utf8');
      const filePath = path.join(dir, `session-${String(f).padStart(3, '0')}.jsonl`);
      fs.writeFileSync(filePath, payload, 'utf8');
    }

    const workload: { query: string; expectHits: boolean }[] = [
      { query: 'SQLITE_BUSY WAL checkpoint', expectHits: true },
      { query: 'notarytool submit Invalid', expectHits: true },
      { query: 'MaxListenersExceededWarning websocket', expectHits: true },
      { query: 'server.proxy OPTIONS preflight CORS', expectHits: true },
      { query: 'OOMKilled max-old-space-size 1536', expectHits: true },
      { query: 'PostgreSQL CONCURRENTLY order table', expectHits: true },
      { query: 'Redis watchdog PEXPIRE lease', expectHits: true },
      { query: 'Nginx X-Accel-Buffering SSE stall', expectHits: true },
      { query: 'SQLITE_BUSY database locked', expectHits: true },
      { query: 'codesign hardened runtime notarytool', expectHits: true },
      { query: 'EventEmitter reconnect leaked', expectHits: true },
      { query: 'Vite changeOrigin CORS', expectHits: true },
      { query: 'Docker exit code 137', expectHits: true },
      { query: 'CREATE INDEX CONCURRENTLY', expectHits: true },
      { query: 'PEXPIRE renewed lock', expectHits: true },
      { query: 'token streaming stall Nginx', expectHits: true },
      { query: 'memory_anchor_ignore_me', expectHits: false },
      { query: 'Formula 1 Pirelli tire degradation', expectHits: false },
      { query: 'sourdough levain hydration bulk', expectHits: false },
      { query: 'Kepler exoplanet transit lightcurve', expectHits: false },
    ];

    const allLat: number[] = [];
    const roundP50: number[] = [];
    const roundOps: number[] = [];
    let errors = 0;
    let workCount = 0;

    for (let round = -warmupRuns; round < runs; round++) {
      const roundLat: number[] = [];
      const roundStart = performance.now();
      for (const item of workload) {
        const t0 = performance.now();
        try {
          const { hits } = await searchSessionTranscripts({
            sessionsDir: dir,
            query: item.query,
            limit: 6,
          });
          const dt = performance.now() - t0;
          if (round >= 0) {
            roundLat.push(dt);
            allLat.push(dt);
            workCount += hits.length;
            if (item.expectHits && hits.length === 0) errors += 1;
            if (!item.expectHits && hits.length > 0) errors += 1;
          }
        } catch {
          if (round >= 0) errors += 1;
        }
      }
      const roundTotalMs = Math.max(0.001, performance.now() - roundStart);
      if (round >= 0) {
        roundP50.push(percentile(roundLat, 50));
        roundOps.push((workload.length / roundTotalMs) * 1000);
      }
    }

    return {
      transcriptFiles: transcriptCount,
      totalBytes,
      stats: summarizeOpStats({
        operation: 'session_search',
        scaleLabel: `${transcriptCount}jsonl`,
        runs,
        opsPerRun: workload.length,
        allLatenciesMs: allLat,
        roundP50sMs: roundP50,
        roundOpsPerSec: roundOps,
        errors,
        workVerified: errors === 0 && workCount > 0,
        workCount,
      }),
    };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

export async function runPerfBenchmark(opts: {
  scales?: number[];
  runs?: number;
  warmupRuns?: number;
  transcriptCount?: number;
}): Promise<PerfBenchmarkResult> {
  const scales = opts.scales && opts.scales.length > 0 ? opts.scales : [200, 1500];
  const runs = Math.max(5, opts.runs ?? 7);
  const warmupRuns = Math.max(1, opts.warmupRuns ?? 2);
  const transcriptCount = opts.transcriptCount ?? 40;

  const scaleResults = scales.map((docCount) => benchScale(docCount, runs, warmupRuns));
  const sessionSearch = await benchSessionSearch(transcriptCount, runs, warmupRuns);

  const allOps = [...scaleResults.flatMap((s) => s.operations), sessionSearch.stats];
  const totalErrors = allOps.reduce((sum, op) => sum + op.errors, 0);
  const allWorkVerified = allOps.every((op) => op.workVerified);

  return {
    runs,
    warmupRuns,
    host: {
      nodeVersion: process.version,
      platform: process.platform,
      arch: process.arch,
      cpuCount: os.cpus().length,
      loadAvg1m: round3(os.loadavg()[0] ?? 0),
    },
    scales: scaleResults,
    sessionSearch,
    totalErrors,
    allWorkVerified,
  };
}
