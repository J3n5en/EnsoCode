/**
 * p0 子命令：规则审计（不调用模型）。
 *   p0 [--recall-floor 0.9] [--run-id <id>] [--rule-audit <path>]
 *     读 AUDIT/data/turns.jsonl，写 AUDIT/p0/<runId>/report.json 与 report.md
 *   p0 sample-hits [--per-rule 15] [--seed 1]
 *     每条规则按违规 / 合规分层抽命中样本，脱敏后写 AUDIT/p0/rule-hits.jsonl，供人工抽检；
 *     旧包里判过、规则改后判定没变的样本沿用旧结论（reused 字段）。旧包与旧结论另存为
 *     rule-hits.prev-<时间>.jsonl / rule-audit.prev-<时间>.jsonl，新的 rule-audit.jsonl 只保留沿用的结论，
 *     抽检员只需把待判样本的结论追加进去
 */
import { existsSync } from 'node:fs';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { readTurnsCache } from '../extract';
import {
  alignRuleAudit,
  carriedAudit,
  computeP0Metrics,
  DEFAULT_RECALL_FLOOR,
  type P0Metrics,
  type PreviousSample,
  parseRuleAudit,
  parseRuleHitsPack,
  type RuleAuditEntry,
  sampleRuleHits,
} from '../metrics';
import { auditDir, turnsCachePath } from '../paths';
import { redact } from '../redact';
import { pct, renderP0Markdown } from '../report';
import type { InboundTurn } from '../types';

export function p0Dir(): string {
  return path.join(auditDir(), 'p0');
}

export function ruleAuditPath(): string {
  return path.join(p0Dir(), 'rule-audit.jsonl');
}

export function ruleHitsPath(): string {
  return path.join(p0Dir(), 'rule-hits.jsonl');
}

function flag(argv: readonly string[], name: string): string | undefined {
  const index = argv.indexOf(name);
  if (index >= 0) return argv[index + 1];
  const inline = argv.find((arg) => arg.startsWith(`${name}=`));
  return inline?.slice(name.length + 1);
}

function numberFlag(argv: readonly string[], name: string, fallback: number): number {
  const raw = flag(argv, name);
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value)) throw new Error(`${name} 需要数字，收到 ${raw}`);
  return value;
}

function defaultRunId(now = new Date()): string {
  return `p0-${now.toISOString().replace(/[-:]/g, '').replace(/\..+$/, '').replace('T', '-')}`;
}

async function loadTurns(): Promise<InboundTurn[] | null> {
  if (!existsSync(turnsCachePath())) {
    console.error(`没有抽取缓存 ${turnsCachePath()}，先跑 extract 子命令`);
    return null;
  }
  return [...(await readTurnsCache())];
}

async function loadRuleAudit(file: string): Promise<RuleAuditEntry[] | undefined> {
  if (!existsSync(file)) return undefined;
  const { entries, skipped } = parseRuleAudit(await readFile(file, 'utf8'));
  if (skipped > 0) console.warn(`rule-audit.jsonl 有 ${skipped} 行无法解析，已跳过`);
  return entries;
}

async function loadPack(file: string): Promise<PreviousSample[] | undefined> {
  if (!existsSync(file)) return undefined;
  return parseRuleHitsPack(await readFile(file, 'utf8'));
}

function usd(value: number | null): string {
  return value === null ? '—' : `$${value.toFixed(4)}`;
}

export function summaryLines(metrics: P0Metrics): string[] {
  const c = metrics.confusion;
  const d = metrics.duplicates;
  const f = metrics.failed;
  const n = metrics.needsUser;
  const s = metrics.speed;
  return [
    `回合 ${metrics.input.turns}（分叉复制剔除 ${metrics.input.forkDuplicates}），系统来源 ${metrics.scope.systemTurns}，用户 ${metrics.scope.userTurns}`,
    `关键事件漏报（决策）${metrics.critical.misses}/${metrics.critical.turns}${metrics.critical.veto ? '  → 否决' : ''}（代答 ${metrics.critical.selfAnswered}，核实后静默 ${metrics.critical.verifiedSilent}）`,
    `关键未送达（无输出异常，不计否决）${metrics.critical.noResponse}`,
    `混淆矩阵 TP ${c.tp} FN ${c.fn} FP ${c.fp} TN ${c.tn}，判不了 ${c.undetermined}，覆盖率 ${pct(c.coverage)}`,
    `精确率 ${pct(c.precision)} 召回率 ${pct(c.recall)}${c.belowFloor ? `（低于底线 ${pct(c.recallFloor, 0)}）` : ''}`,
    `源头重复 ${d.dupLines}/${d.lines}（${pct(d.rate)}），重复后开口 ${d.repeatSpoke}/${d.dupLines}（前一次已让用户知道的 ${d.repeatSpokeReached}）`,
    `failed 首次到达 ${f.firstArrivals}：静默 ${f.silenced}（${pct(f.silencedRate)}），既没开口也没处理 ${f.notActed}（${pct(f.notActedRate)}）`,
    `  核实后静默（算处理过）${f.verifiedSilent}`,
    `needs-user 卡 ${n.cards}：未收口 ${n.unclosed}（${pct(n.unclosedRate)}），漏上抛 ${n.under.count}/${n.under.determinable}，过度上抛 ${n.over.count}/${n.over.determinable}，待金标 ${n.pendingGold}`,
    `断言未核实 ${metrics.verification.unverified}/${metrics.verification.assertions}（${pct(metrics.verification.rate)}）：${Object.entries(
      metrics.verification.bySource
    )
      .map(([source, entry]) => `${source} ${entry.count}`)
      .join('，')}`,
    `silence 误用 ${metrics.silenceMisuse.misuse}/${metrics.silenceMisuse.userTurns}（用户要求静默 ${metrics.silenceMisuse.exemptRequested}）`,
    `耗时 p50 ${s.duration.p50}ms p90 ${s.duration.p90}ms；成本 p50 ${usd(s.cost.p50)} p90 ${usd(s.cost.p90)} 合计 ${usd(s.cost.total)}`,
    `耗时（剔除含 ask_user 的 ${s.askUserTurns} 个回合）p50 ${s.durationExclAskUser.p50}ms p90 ${s.durationExclAskUser.p90}ms`,
    ...metrics.rules.map((rule) => {
      const a = rule.audit;
      const precision = a.precision !== null ? ` 加权 ${pct(a.precision)}` : '';
      const v = a.strata.violated;
      const c = a.strata.compliant;
      const layers = ` 违规层 ${pct(v.precision)}(${v.correct}/${v.wrong}/${v.unsure}) 合规层 ${pct(c.precision)}(${c.correct}/${c.wrong}/${c.unsure})`;
      const audited = a.correct + a.wrong + a.unsure > 0;
      return `  ${rule.rule}: 命中 ${rule.hits} 违规 ${rule.violations} [${rule.status}${precision}${a.partial ? ' 单层' : ''}]${audited ? layers : ''}${a.stale > 0 ? ` 过期 ${a.stale}` : ''}`;
    }),
  ];
}

async function runReport(argv: readonly string[]): Promise<number> {
  const turns = await loadTurns();
  if (!turns) return 1;
  const recallFloor = numberFlag(argv, '--recall-floor', DEFAULT_RECALL_FLOOR);
  const auditFile = flag(argv, '--rule-audit') ?? ruleAuditPath();
  const rawAudit = await loadRuleAudit(auditFile);
  // 抽检结论对齐到当前抽检包：包外的旧结论（上一版规则抽的样本）不计入
  const pack = await loadPack(flag(argv, '--rule-hits') ?? ruleHitsPath());
  const aligned = rawAudit ? alignRuleAudit(rawAudit, pack) : undefined;
  if (aligned && aligned.dropped > 0) {
    console.warn(`rule-audit.jsonl 有 ${aligned.dropped} 条不在当前抽检包里，按过期处理`);
  }
  const ruleAudit = aligned?.entries;
  const runId = flag(argv, '--run-id') ?? defaultRunId();
  if (!/^[\w.-]+$/.test(runId)) throw new Error(`--run-id 只能含字母数字 . _ -：${runId}`);
  const metrics = computeP0Metrics(turns, { recallFloor, ruleAudit });
  const outDir = path.join(p0Dir(), runId);
  await mkdir(outDir, { recursive: true });
  const meta = {
    runId,
    generatedAt: new Date().toISOString(),
    source: 'AUDIT/data/turns.jsonl',
    ruleAuditPath: ruleAudit ? auditFile : null,
    ruleAuditDropped: aligned?.dropped ?? 0,
  };
  await writeFile(
    path.join(outDir, 'report.json'),
    `${JSON.stringify({ meta, metrics }, null, 2)}\n`
  );
  await writeFile(path.join(outDir, 'report.md'), renderP0Markdown(metrics, meta));
  console.log(summaryLines(metrics).join('\n'));
  console.log(`\n报告：${path.join(outDir, 'report.md')}`);
  return 0;
}

async function runSampleHits(argv: readonly string[]): Promise<number> {
  const turns = await loadTurns();
  if (!turns) return 1;
  const perRule = numberFlag(argv, '--per-rule', 15);
  if (perRule < 1) throw new Error('--per-rule 至少为 1');
  const seed = numberFlag(argv, '--seed', 1);
  const file = ruleHitsPath();
  const previousPack = await loadPack(file);
  const previousAudit = await loadRuleAudit(ruleAuditPath());
  const samples = sampleRuleHits(turns, {
    perRule,
    seed,
    redactText: redact,
    ...(previousPack && previousAudit
      ? { previous: { pack: previousPack, audit: previousAudit } }
      : {}),
  });
  await mkdir(p0Dir(), { recursive: true });
  // 旧结论是对旧包判的：先归档，新结论文件只留沿用的那些，免得判定变了的样本带着旧结论混进新包
  const stamp = defaultRunId().replace(/^p0-/, '');
  if (existsSync(file)) await copyFile(file, path.join(p0Dir(), `rule-hits.prev-${stamp}.jsonl`));
  const auditFile = ruleAuditPath();
  if (existsSync(auditFile)) {
    await copyFile(auditFile, path.join(p0Dir(), `rule-audit.prev-${stamp}.jsonl`));
    const carried = carriedAudit(samples);
    await writeFile(
      auditFile,
      carried.length > 0 ? `${carried.map((entry) => JSON.stringify(entry)).join('\n')}\n` : ''
    );
  }
  const body = samples.map((sample) => JSON.stringify(sample)).join('\n');
  await writeFile(file, samples.length > 0 ? `${body}\n` : '');
  const byRule = new Map<string, { violated: number; compliant: number; reused: number }>();
  for (const sample of samples) {
    const entry = byRule.get(sample.rule) ?? { violated: 0, compliant: 0, reused: 0 };
    entry[sample.stratum] += 1;
    if (sample.reused) entry.reused += 1;
    byRule.set(sample.rule, entry);
  }
  console.log(
    [...byRule.entries()]
      .map(
        ([rule, entry]) =>
          `  ${rule}: 违规层 ${entry.violated} 合规层 ${entry.compliant}（沿用旧结论 ${entry.reused}）`
      )
      .join('\n')
  );
  const reused = samples.filter((sample) => sample.reused).length;
  console.log(
    `抽检包 ${samples.length} 条（沿用旧结论 ${reused}，待判 ${samples.length - reused}）：${file}`
  );
  return 0;
}

export async function run(argv: string[]): Promise<number> {
  if (argv[0] === 'sample-hits') return runSampleHits(argv.slice(1));
  return runReport(argv);
}
