import { execSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runPerfBenchmark } from './perf';
import { runQualityEval } from './quality';
import { runSanitizationSelfTest, scanCommittedEvalDir } from './sanitize';
import type { EvalRunReport, EvalSuiteName, OpPerfStats, QualityEvalResult } from './types';

interface CliOptions {
  json: boolean;
  suite: EvalSuiteName;
  qualityOnly: boolean;
  perfOnly: boolean;
  checkSanitizationOnly: boolean;
  includeLocal: boolean;
  verbose: boolean;
  runs: number;
  scales: number[];
  /** null = no date filter; otherwise pass text2date ranges with the end widened by this many days */
  text2datePadDays: number | null;
}

function parseSuite(raw: string): EvalSuiteName {
  if (raw === 'gold' || raw === 'adversarial' || raw === 'temporal' || raw === 'all') return raw;
  throw new Error(
    `Invalid --suite value "${raw}". Expected one of: gold, adversarial, temporal, all.`
  );
}

function parseArgs(argv: readonly string[]): CliOptions {
  const opts: CliOptions = {
    json: false,
    suite: 'gold',
    qualityOnly: false,
    perfOnly: false,
    checkSanitizationOnly: false,
    includeLocal: true,
    verbose: false,
    runs: 7,
    scales: [200, 1500],
    text2datePadDays: null,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--json') opts.json = true;
    else if (arg === '--quality-only') opts.qualityOnly = true;
    else if (arg === '--perf-only') opts.perfOnly = true;
    else if (arg === '--check-sanitization') opts.checkSanitizationOnly = true;
    else if (arg === '--no-local') opts.includeLocal = false;
    else if (arg === '--verbose') opts.verbose = true;
    else if (arg === '--text2date') opts.text2datePadDays ??= 0;
    else if (arg === '--text2date-pad-days' && argv[i + 1]) {
      const n = Number(argv[++i]);
      if (!Number.isInteger(n) || n < 0) {
        throw new Error(`Invalid --text2date-pad-days "${argv[i]}". Expected an integer >= 0.`);
      }
      opts.text2datePadDays = n;
    } else if (arg === '--suite' && argv[i + 1]) {
      opts.suite = parseSuite(argv[++i]);
    } else if (arg.startsWith('--suite=')) {
      opts.suite = parseSuite(arg.slice('--suite='.length));
    } else if (arg === '--runs' && argv[i + 1]) {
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

function printQualitySection(q: QualityEvalResult, verbose: boolean): void {
  const s = q.summary;
  console.log(
    `\n--- Quality (${q.datasetName} | corpus=${q.corpusDocCount} docs | cases=${q.totalCases} | local=${q.localFilesLoaded.length}) ---`
  );
  if (q.dateFilter) {
    console.log(
      `  Date filter: ${q.dateFilter.source} (pad ${q.dateFilter.padDays}d) applied to ${q.dateFilter.filteredCases}/${q.dateFilter.totalCases} retrieval cases`
    );
  }
  const refusal =
    q.negativeRetrievalCases > 0
      ? `  Refusal=${pct(s.refusalAccuracy)} (FPR=${pct(s.falsePositiveRate)})`
      : '';
  console.log(
    `  Retrieval (${q.positiveRetrievalCases} pos / ${q.negativeRetrievalCases} neg): Recall@5=${pct(s.recallAt5)}  MRR@5=${pct(s.mrrAt5)}  nDCG@5=${pct(s.ndcgAt5)}${refusal}`
  );
  if (q.byCategory.paraphrase_alias || q.byCategory.wiki_1hop) {
    console.log(
      `  Sub-scores: Paraphrase Recall@5=${pct(s.paraphraseRecallAt5)} | Wiki 1-hop Recall@5=${pct(s.wiki1HopRecallAt5)} | Recency Top1=${pct(s.recencyTop1Accuracy)} | Intent Top1=${pct(s.intentTop1Accuracy)}`
    );
  }
  if (q.dedup.collisionTotal + q.dedup.controlTotal > 0) {
    console.log(
      `  Write Dedup: Detected=${q.dedup.collisionDetected}/${q.dedup.collisionTotal} (${pct(s.dedupDetectionRate)}) | Controls=${q.dedup.controlPassed}/${q.dedup.controlTotal} (${pct(s.dedupControlPassRate)})`
    );
  }
  if (q.staleLifecycle.protectionTotal + q.staleLifecycle.controlTotal > 0) {
    console.log(
      `  Stale Lifecycle: Search-Protected=${q.staleLifecycle.protectionPassed}/${q.staleLifecycle.protectionTotal} (${pct(s.staleProtectionPassRate)}) | Controls=${q.staleLifecycle.controlPassed}/${q.staleLifecycle.controlTotal} (${pct(s.staleControlPassRate)})`
    );
  }
  if (q.conflictExposure.conflictTotal + q.conflictExposure.controlTotal > 0) {
    console.log(
      `  Conflict Exposure: Protected/Exposed=${q.conflictExposure.conflictPassed}/${q.conflictExposure.conflictTotal} (${pct(s.conflictExposurePassRate)}) | Controls=${q.conflictExposure.controlPassed}/${q.conflictExposure.controlTotal} (${pct(s.conflictControlPassRate)})`
    );
  }
  if (q.lifecycle) {
    console.log(
      `  Lifecycle & Index Consistency: Passed=${q.lifecycle.passed}/${q.lifecycle.total} (${pct(q.lifecycle.passRate)})`
    );
  }

  console.log('\n  Retrieval Breakdown:');
  for (const [cat, m] of Object.entries(q.byCategory)) {
    if (!m) continue;
    const extra =
      m.top1Accuracy !== undefined
        ? ` top1=${pct(m.top1Accuracy)}`
        : m.refusalAccuracy !== undefined
          ? ` refusal=${pct(m.refusalAccuracy)} fpr=${pct(m.falsePositiveRate ?? 0)}`
          : '';
    console.log(
      `    ${cat.padEnd(24)} n=${String(m.count).padStart(2)}  R@5=${pct(m.recallAt5).padStart(6)}  MRR@5=${pct(m.mrrAt5).padStart(6)}  nDCG@5=${pct(m.ndcgAt5).padStart(6)}${extra}`
    );
  }

  if (q.scaleQuality) {
    const sq = q.scaleQuality;
    const sign = (n: number) => (n >= 0 ? `+${pct(n)}` : pct(n));
    console.log(
      `\n  Scale Quality (${sq.actualDocCount} docs = ${q.corpusDocCount} core + ${sq.distractorsAdded} distractors | ${sq.positiveCases} pos / ${sq.negativeCases} neg):`
    );
    console.log(
      `    Recall@5=${pct(sq.recallAt5)} (${sign(sq.recallAt5Delta)})  MRR@5=${pct(sq.mrrAt5)}  nDCG@5=${pct(sq.ndcgAt5)}  Refusal=${pct(sq.refusalAccuracy)} (${sign(sq.refusalAccuracyDelta)})  FPR=${pct(sq.falsePositiveRate)}`
    );
    if (verbose && sq.failures.length > 0) {
      console.log(`    Scale-1500 Failing Cases (${sq.failures.length}):`);
      for (const f of sq.failures) {
        console.log(`      - [${f.category}] ${f.id}: ${f.detail}`);
      }
    }
  }

  if (verbose && q.failures.length > 0) {
    console.log(`\n  Failing Cases (${q.failures.length}):`);
    for (const f of q.failures) {
      console.log(`    - [${f.category}] ${f.id}: ${f.detail}`);
    }
  }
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
  if (report.sanitization.selfTest) {
    const st = report.sanitization.selfTest;
    console.log(
      `Sanitization self-test: ${st.ok ? 'PASS' : 'FAIL'} (gitignore=${st.gitIgnoreOk ? 'PASS' : 'FAIL'}, leakRules=${st.rulesChecked}, cleanControl=${st.cleanControlOk ? 'PASS' : 'FAIL'})`
    );
    if (!st.ok) {
      for (const f of st.failures) {
        console.log(`  ! ${f}`);
      }
    }
  }

  if (report.quality) {
    printQualitySection(report.quality, verbose);
  }
  if (report.adversarialQuality) {
    printQualitySection(report.adversarialQuality, verbose);
  }
  if (report.temporalQuality) {
    printQualitySection(report.temporalQuality, verbose);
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
  const runSelfTest =
    opts.checkSanitizationOnly || opts.suite === 'adversarial' || opts.suite === 'all';
  if (runSelfTest) {
    sanitization.selfTest = runSanitizationSelfTest(evalDir);
    if (!sanitization.selfTest.ok) {
      sanitization.ok = false;
    }
  }

  if (!sanitization.ok) {
    const report: EvalRunReport = {
      schemaVersion: 1,
      suite: opts.suite,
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
      suite: opts.suite,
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
    suite: opts.suite,
    timestamp: new Date().toISOString(),
    gitHead: getGitHead(),
    sanitization,
  };

  if (!opts.perfOnly) {
    const text2date =
      opts.text2datePadDays === null ? undefined : { padDays: opts.text2datePadDays };
    if (opts.suite !== 'all') {
      report.quality = await runQualityEval(evalDir, {
        includeLocal: opts.suite === 'gold' && opts.includeLocal,
        suite: opts.suite,
        text2date,
      });
    } else {
      report.quality = await runQualityEval(evalDir, {
        includeLocal: opts.includeLocal,
        suite: 'gold',
        text2date,
      });
      report.adversarialQuality = await runQualityEval(evalDir, {
        includeLocal: false,
        suite: 'adversarial',
        text2date,
      });
      report.temporalQuality = await runQualityEval(evalDir, {
        includeLocal: false,
        suite: 'temporal',
        text2date,
      });
    }
  }
  if (!opts.qualityOnly) {
    report.perf = await runPerfBenchmark({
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
