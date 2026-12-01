import { execSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runPerfBenchmark } from './perf';
import { runQualityEval } from './quality';
import { scanCommittedEvalDir } from './sanitize';
import type { EvalRunReport, OpPerfStats } from './types';

interface CliOptions {
  json: boolean;
  qualityOnly: boolean;
  perfOnly: boolean;
  checkSanitizationOnly: boolean;
  includeLocal: boolean;
  verbose: boolean;
  runs: number;
  scales: number[];
}

function parseArgs(argv: readonly string[]): CliOptions {
  const opts: CliOptions = {
    json: false,
    qualityOnly: false,
    perfOnly: false,
    checkSanitizationOnly: false,
    includeLocal: true,
    verbose: false,
    runs: 7,
    scales: [200, 1500],
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--json') opts.json = true;
    else if (arg === '--quality-only') opts.qualityOnly = true;
    else if (arg === '--perf-only') opts.perfOnly = true;
    else if (arg === '--check-sanitization') opts.checkSanitizationOnly = true;
    else if (arg === '--no-local') opts.includeLocal = false;
    else if (arg === '--verbose') opts.verbose = true;
    else if (arg === '--runs' && argv[i + 1]) {
      const n = Number(argv[++i]);
      if (Number.isFinite(n) && n >= 1) opts.runs = Math.floor(n);
    } else if (arg === '--scales' && argv[i + 1]) {
      const parsed = argv[++i]
        .split(',')
        .map((s) => Number(s.trim()))
        .filter((n) => Number.isFinite(n) && n >= 20);
      if (parsed.length > 0) opts.scales = parsed.map((n) => Math.floor(n));
    }
  }
  return opts;
}

function getGitHead(): string {
  try {
    return execSync('git rev-parse --short=9 HEAD', { encoding: 'utf8' }).trim();
  } catch {
    return 'unknown';
  }
}

function pct(v: number): string {
  return `${(v * 100).toFixed(1)}%`;
}

function formatOpRow(op: OpPerfStats): string {
  const name = `${op.operation} (${op.scaleLabel})`.padEnd(32);
  const p50 = `${op.p50Ms.toFixed(3)}ms`.padStart(10);
  const p95 = `${op.p95Ms.toFixed(3)}ms`.padStart(10);
  const meanVal = `${op.meanMs.toFixed(3)}ms`.padStart(10);
  const range =
    `[${op.roundRangeP50Ms[0].toFixed(3)}..${op.roundRangeP50Ms[1].toFixed(3)}]`.padStart(18);
  const ops = `${op.opsPerSecMedian.toFixed(1)}/s`.padStart(11);
  const ok = op.errors === 0 && op.workVerified ? 'OK' : `ERR(${op.errors})`;
  return `  ${name} p50=${p50} p95=${p95} mean=${meanVal} rP50=${range} thr=${ops} [${ok}]`;
}

function printHumanReport(report: EvalRunReport, verbose: boolean): void {
  console.log(`\n=== EnsoCode Memory v2 Eval & Perf Suite (HEAD ${report.gitHead}) ===`);
  console.log(
    `Sanitization guard: ${report.sanitization.ok ? 'PASS' : 'FAIL'} (${report.sanitization.filesScanned} files scanned, ${report.sanitization.violations.length} violations)`
  );
  if (!report.sanitization.ok) {
    for (const v of report.sanitization.violations) {
      console.log(`  ! ${v.file}:${v.line} [${v.rule}] ${v.sample}`);
    }
  }

  if (report.quality) {
    const q = report.quality;
    const s = q.summary;
    console.log(
      `\n--- Quality (${q.datasetName} | corpus=${q.corpusDocCount} docs | cases=${q.totalCases} | local=${q.localFilesLoaded.length}) ---`
    );
    console.log(
      `  Retrieval (${q.positiveRetrievalCases} pos / ${q.negativeRetrievalCases} neg): Recall@5=${pct(s.recallAt5)}  MRR@5=${pct(s.mrrAt5)}  nDCG@5=${pct(s.ndcgAt5)}  Refusal=${pct(s.refusalAccuracy)} (FPR=${pct(s.falsePositiveRate)})`
    );
    console.log(
      `  Sub-scores: Paraphrase Recall@5=${pct(s.paraphraseRecallAt5)} | Wiki 1-hop Recall@5=${pct(s.wiki1HopRecallAt5)} | Recency Top1=${pct(s.recencyTop1Accuracy)} | Intent Top1=${pct(s.intentTop1Accuracy)}`
    );
    console.log(
      `  Write Dedup: Detected=${q.dedup.collisionDetected}/${q.dedup.collisionTotal} (${pct(s.dedupDetectionRate)}) | Controls=${q.dedup.controlPassed}/${q.dedup.controlTotal} (${pct(s.dedupControlPassRate)})`
    );
    console.log(
      `  Stale Lifecycle: Search-Protected=${q.staleLifecycle.protectionPassed}/${q.staleLifecycle.protectionTotal} (${pct(s.staleProtectionPassRate)}) | Controls=${q.staleLifecycle.controlPassed}/${q.staleLifecycle.controlTotal} (${pct(s.staleControlPassRate)})`
    );
    console.log(
      `  Conflict Exposure: Protected/Exposed=${q.conflictExposure.conflictPassed}/${q.conflictExposure.conflictTotal} (${pct(s.conflictExposurePassRate)}) | Controls=${q.conflictExposure.controlPassed}/${q.conflictExposure.controlTotal} (${pct(s.conflictControlPassRate)})`
    );

    console.log('\n  Retrieval Breakdown:');
    for (const [cat, m] of Object.entries(q.byCategory)) {
      const extra =
        m.top1Accuracy !== undefined
          ? ` top1=${pct(m.top1Accuracy)}`
          : m.refusalAccuracy !== undefined
            ? ` refusal=${pct(m.refusalAccuracy)}`
            : '';
      console.log(
        `    ${cat.padEnd(22)} n=${String(m.count).padStart(2)}  R@5=${pct(m.recallAt5).padStart(6)}  MRR@5=${pct(m.mrrAt5).padStart(6)}  nDCG@5=${pct(m.ndcgAt5).padStart(6)}${extra}`
      );
    }

    if (verbose && q.failures.length > 0) {
      console.log(`\n  Failing Cases (${q.failures.length}):`);
      for (const f of q.failures) {
        console.log(`    - [${f.category}] ${f.id}: ${f.detail}`);
      }
    }
  }

  if (report.perf) {
    const p = report.perf;
    console.log(
      `\n--- Performance (${p.runs} runs + ${p.warmupRuns} warmup | Node ${p.host.nodeVersion} | ${p.host.cpuCount} CPUs | load1m=${p.host.loadAvg1m}) ---`
    );
    for (const scale of p.scales) {
      for (const op of scale.operations) {
        console.log(formatOpRow(op));
      }
    }
    console.log(
      formatOpRow(p.sessionSearch.stats) +
        ` (${p.sessionSearch.transcriptFiles} files, ${(p.sessionSearch.totalBytes / 1024).toFixed(0)} KiB)`
    );
    console.log(`  Integrity: totalErrors=${p.totalErrors} allWorkVerified=${p.allWorkVerified}`);
  }
  console.log('');
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  const evalDir = path.dirname(fileURLToPath(import.meta.url));
  const sanitization = scanCommittedEvalDir(evalDir);

  if (!sanitization.ok) {
    const report: EvalRunReport = {
      schemaVersion: 1,
      timestamp: new Date().toISOString(),
      gitHead: getGitHead(),
      sanitization,
    };
    if (opts.json) console.log(JSON.stringify(report, null, 2));
    else printHumanReport(report, opts.verbose);
    process.exitCode = 1;
    return;
  }

  if (opts.checkSanitizationOnly) {
    const report: EvalRunReport = {
      schemaVersion: 1,
      timestamp: new Date().toISOString(),
      gitHead: getGitHead(),
      sanitization,
    };
    if (opts.json) console.log(JSON.stringify(report, null, 2));
    else printHumanReport(report, opts.verbose);
    return;
  }

  const report: EvalRunReport = {
    schemaVersion: 1,
    timestamp: new Date().toISOString(),
    gitHead: getGitHead(),
    sanitization,
  };

  if (!opts.perfOnly) {
    report.quality = await runQualityEval(evalDir, { includeLocal: opts.includeLocal });
  }
  if (!opts.qualityOnly) {
    report.perf = runPerfBenchmark({
      runs: opts.runs,
      scales: opts.scales,
    });
  }

  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    printHumanReport(report, opts.verbose);
  }
}

await main();
