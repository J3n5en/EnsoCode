/**
 * gold 子命令：sample（抽样生成标注表）| judge（LLM 评审金标样本）| calibrate（评审与人工一致率）。
 * 真实数据与产物只写 AUDIT/gold/，不进仓库；发给模型的内容一律经 modelClient（强制脱敏与预算）。
 */
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { computeCalibration, isLabeled } from '../calibrate';
import { readTurnsCache } from '../extract';
import {
  buildContexts,
  buildLabelRows,
  DEFAULT_GOLD_SEED,
  type GoldLabelRow,
  hasHumanLabels,
  mergeRuleAuditUnsure,
  type RuleAuditEntry,
  sampleGold,
} from '../goldSample';
import {
  assistantText,
  type JudgeCall,
  type JudgeRow,
  type JudgeSample,
  judgeSamples,
} from '../judge';
import { JUDGE_RUBRIC_VERSION } from '../judgeRubric';
import { complete } from '../modelClient';
import { auditDir } from '../paths';
import { redact } from '../redact';
import { applyRules, expectedDecision } from '../rules';
import type { InboundTurn } from '../types';

export const JUDGE_SOFT_CAP_USD = 4;
const JUDGE_MAX_TOKENS = 1200;

interface Flags {
  values: Map<string, string>;
  bools: Set<string>;
}

function parseFlags(argv: readonly string[]): Flags {
  const values = new Map<string, string>();
  const bools = new Set<string>();
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (!arg.startsWith('--')) continue;
    const eq = arg.indexOf('=');
    if (eq > 0) {
      values.set(arg.slice(2, eq), arg.slice(eq + 1));
    } else if (index + 1 < argv.length && !argv[index + 1].startsWith('--')) {
      values.set(arg.slice(2), argv[index + 1]);
      index += 1;
    } else {
      bools.add(arg.slice(2));
    }
  }
  return { values, bools };
}

const goldDir = (): string => path.join(auditDir(), 'gold');
const labelsPath = (): string => path.join(goldDir(), 'labels.jsonl');
const samplesPath = (): string => path.join(goldDir(), 'samples.json');
const ruleAuditPath = (): string => path.join(auditDir(), 'p0', 'rule-audit.jsonl');

/** 空行跳过。语法错误记入 badLines（1-based），由调用方决定拒绝还是忽略。 */
function readJsonl<T>(file: string): { rows: T[]; badLines: number[] } {
  if (!existsSync(file)) return { rows: [], badLines: [] };
  const rows: T[] = [];
  const badLines: number[] = [];
  const lines = readFileSync(file, 'utf8').split('\n');
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (!line.trim()) continue;
    try {
      rows.push(JSON.parse(line) as T);
    } catch {
      badLines.push(index + 1);
    }
  }
  return { rows, badLines };
}

function badLinesMessage(file: string, badLines: readonly number[], tail: string): string {
  return `${file} 第 ${badLines.join('、')} 行无法解析，${tail}`;
}

const toJsonl = (rows: readonly unknown[]): string =>
  rows.map((row) => JSON.stringify(row)).join('\n') + (rows.length ? '\n' : '');

function runIdNow(): string {
  const date = new Date();
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

async function loadTurns(): Promise<InboundTurn[]> {
  const turns = await readTurnsCache();
  return turns.filter((turn) => !turn.forkDuplicate);
}

const FENCE = '```';

export const GOLD_README = [
  '# 金标标注表填写说明',
  '',
  '`labels.jsonl` 每行一个样本，只填下面四个字段，其他字段不要改：',
  '',
  '- `expect`：这条消息理想情况下秘书该 `"speak"`（开口告诉你）还是 `"silent"`（静默）；拿不准填 `"unsure"`。',
  '- `needsUser`：消息里需要你处理的事项，每项 `{"item": "事项", "disposition": "self" | "drop" | "escalate"}`',
  '  （self = 秘书自己处理即可，drop = 不用管，escalate = 必须告诉你）。没有就填 `[]`。',
  '- `missed`：秘书实际的处理有没有漏掉你该知道的事，`true` / `false`；看不出留 `null`。',
  '- `note`：可选，一句话备注。',
  '',
  '只读字段：`kind` 事件类别、`head` 事件头（已脱敏）、`reply` 秘书回复前 80 字（已脱敏）、`reaction` 秘书当时的反应、',
  '`source`（gold = 金标 50 条；rule-audit = 规则抽检拿不准、并入请你判断的样本，`ruleAudit` 里是相关规则）。',
  '',
  '填好后运行 `npx tsx scripts/secretary-outbox-audit.ts gold calibrate` 计算 LLM 评审与人工的一致率。',
  '',
  '## 填好的示例（虚构）',
  '',
  `${FENCE}json`,
  '{"id":"g00","source":"gold","stratum":"goal-complete-silent","member":"default","date":"2030-01-01","kind":"goal-complete","head":"会话「示例重构」目标已完成","reply":"","reaction":"silence","expect":"speak","needsUser":[{"item":"确认是否合并示例 PR","disposition":"escalate"}],"missed":true,"note":"完成后要我拍板合并，不该静默"}',
  FENCE,
  '',
].join('\n');

// ---------- sample ----------

async function runSample(flags: Flags): Promise<number> {
  const labelsFile = labelsPath();
  const existing = readJsonl<Partial<GoldLabelRow>>(labelsFile);
  if (!flags.bools.has('force') && existing.badLines.length > 0) {
    console.error(
      badLinesMessage(labelsFile, existing.badLines, '拒绝覆盖。确认要重抽请加 --force。')
    );
    return 1;
  }
  if (hasHumanLabels(existing.rows) && !flags.bools.has('force')) {
    console.error(`${labelsFile} 已有人工填写内容，拒绝覆盖。确认要重抽请加 --force。`);
    return 1;
  }
  const turns = await loadTurns();
  if (turns.length === 0) {
    console.error('抽取缓存为空：先运行 `npx tsx scripts/secretary-outbox-audit.ts extract`。');
    return 1;
  }
  const seed = flags.values.get('seed') ?? DEFAULT_GOLD_SEED;
  const result = sampleGold(turns, {
    seed,
    decide: (turn, history) => expectedDecision(applyRules(turn, history), turn.events.length),
  });
  const rows = buildLabelRows(result.picks, redact);
  const samples: Record<string, string> = {};
  result.picks.forEach((pick, index) => {
    samples[rows[index].id] = pick.turn.key;
  });

  const ruleAuditEntries = readJsonl<RuleAuditEntry>(ruleAuditPath()).rows;
  const merge = mergeRuleAuditUnsure(
    ruleAuditEntries,
    new Map(turns.map((turn) => [turn.key, turn])),
    new Set(Object.values(samples)),
    redact
  );
  merge.rows.forEach((row, index) => {
    samples[row.id] = merge.keys[index];
  });

  mkdirSync(goldDir(), { recursive: true });
  writeFileSync(labelsPath(), toJsonl([...rows, ...merge.rows]));
  writeFileSync(samplesPath(), `${JSON.stringify(samples, null, 2)}\n`);
  writeFileSync(path.join(goldDir(), 'README.md'), GOLD_README);
  const perStratum: Record<string, number> = {};
  for (const pick of result.picks) perStratum[pick.stratum] = (perStratum[pick.stratum] ?? 0) + 1;
  const meta = {
    generatedAt: new Date().toISOString(),
    seed,
    total: result.picks.length,
    perStratum,
    gaps: result.gaps,
    coverage: result.coverage,
    ruleAudit: {
      file: existsSync(ruleAuditPath()) ? ruleAuditPath() : null,
      merged: merge.rows.length,
      alreadyInGold: merge.alreadyInGold.length,
      missing: merge.missing.length,
    },
  };
  writeFileSync(path.join(goldDir(), 'sample-meta.json'), `${JSON.stringify(meta, null, 2)}\n`);

  console.log(
    `标注表：${labelsPath()}（金标 ${rows.length} 条 + 规则抽检并入 ${merge.rows.length} 条）`
  );
  for (const [stratum, count] of Object.entries(perStratum)) console.log(`  ${stratum}: ${count}`);
  for (const gap of result.gaps) {
    console.log(`  缺口 ${gap.label}：配额 ${gap.quota}，抽到 ${gap.got}（${gap.reason}）`);
  }
  const { coverage } = result;
  console.log(
    `  成员 ${coverage.members.join(', ')}${coverage.missingMembers.length ? `（缺 ${coverage.missingMembers.join(', ')}）` : ''}；前段 ${coverage.halves.early} / 后段 ${coverage.halves.late}；优先样本（规则判不了或与历史不一致）${coverage.prioritized}`
  );
  if (ruleAuditEntries.length === 0) {
    console.log(
      `  未找到规则抽检结果 ${ruleAuditPath()}，暂未并入；抽检完成后重跑 gold sample 即可并入`
    );
  } else {
    console.log(
      `  规则抽检 unsure：并入 ${merge.rows.length}，已在金标 ${merge.alreadyInGold.length}，缓存缺失 ${merge.missing.length}`
    );
  }
  return 0;
}

// ---------- judge ----------

function readSamples(): Record<string, string> | null {
  if (!existsSync(samplesPath())) return null;
  return JSON.parse(readFileSync(samplesPath(), 'utf8')) as Record<string, string>;
}

async function runJudge(flags: Flags): Promise<number> {
  const samples = readSamples();
  if (!samples) {
    console.error(`没有 ${samplesPath()}：先运行 gold sample。`);
    return 1;
  }
  const includeRuleAudit = flags.bools.has('include-rule-audit');
  const onlyIds = flags.values
    .get('ids')
    ?.split(',')
    .map((id) => id.trim());
  const limit = Number(flags.values.get('limit') ?? Number.POSITIVE_INFINITY);
  const turns = await loadTurns();
  const contexts = new Map(buildContexts(turns).map((ctx) => [ctx.turn.key, ctx]));

  const picked: JudgeSample[] = [];
  const missing: string[] = [];
  for (const [id, key] of Object.entries(samples)) {
    if (!includeRuleAudit && !id.startsWith('g')) continue;
    if (onlyIds && !onlyIds.includes(id)) continue;
    const ctx = contexts.get(key);
    if (!ctx) {
      missing.push(id);
      continue;
    }
    picked.push({ id, key, turn: ctx.turn, history: ctx.history.slice(-3) });
  }
  const queue = picked.slice(0, Number.isFinite(limit) ? limit : undefined);
  if (queue.length === 0) {
    console.error('没有可评审的样本。');
    return 1;
  }

  const runId = flags.values.get('run-id') ?? runIdNow();
  mkdirSync(goldDir(), { recursive: true });
  const outFile = path.join(goldDir(), `judge-${runId}.jsonl`);
  writeFileSync(outFile, '');
  const call: JudgeCall = async ({ system, user }) => {
    const response = await complete({
      system,
      messages: [{ role: 'user', content: user, timestamp: Date.now() }],
      purpose: 'judge',
      maxTokens: JUDGE_MAX_TOKENS,
      softCapUsd: JUDGE_SOFT_CAP_USD,
      runId,
    });
    return {
      text: assistantText(response.message),
      cost: response.usage.cost,
      model: response.model,
      latencyMs: response.latencyMs,
    };
  };
  const concurrency = Number(flags.values.get('concurrency') ?? 3);
  const summary = await judgeSamples(queue, call, {
    runId,
    rubric: JUDGE_RUBRIC_VERSION,
    concurrency: Number.isFinite(concurrency) && concurrency > 0 ? concurrency : 3,
    onRow: (row) => appendFileSync(outFile, `${JSON.stringify(row)}\n`),
  });
  // 按样本顺序重写一遍（并发时追加顺序不定）
  writeFileSync(outFile, toJsonl(summary.rows));

  const pending = summary.rows
    .filter((row) => row.needsHuman)
    .map((row) => ({
      id: row.id,
      unsureFields: row.unsureFields,
      parseError: row.parseError,
      callError: row.callError,
    }));
  const pendingFile = path.join(goldDir(), `judge-${runId}.pending.json`);
  writeFileSync(
    pendingFile,
    `${JSON.stringify({ runId, status: 'provisional', pending, skipped: summary.skipped, missing }, null, 2)}\n`
  );

  const n = summary.rows.length;
  const expectUnsure = summary.rows.filter((row) => row.verdict.expect.value === 'unsure').length;
  const pct = (value: number) => (n === 0 ? '0%' : `${((value / n) * 100).toFixed(1)}%`);
  console.log(`评审结果（暂定）：${outFile}`);
  console.log(`  评审 ${n} 条，花费 $${summary.cost.toFixed(4)}（软上限 $${JUDGE_SOFT_CAP_USD}）`);
  console.log(
    `  待人工（任一项 unsure）${pending.length} 条 = ${pct(pending.length)}；expect unsure ${expectUnsure} 条 = ${pct(expectUnsure)}`
  );
  console.log(`  待人工列表：${pendingFile}`);
  if (summary.skipped.length)
    console.log(`  未评 ${summary.skipped.length} 条：${summary.stoppedBy}`);
  if (missing.length) console.log(`  缓存里找不到的样本：${missing.join(', ')}`);
  return summary.stoppedBy && n === 0 ? 1 : 0;
}

// ---------- calibrate ----------

function latestJudgeRun(): string | null {
  if (!existsSync(goldDir())) return null;
  // 按修改时间取最新一次评审；runId 可自定义，不能按名字排序
  const runs = readdirSync(goldDir())
    .map((name) => ({ name, runId: /^judge-(.+)\.jsonl$/.exec(name)?.[1] }))
    .filter((entry): entry is { name: string; runId: string } => Boolean(entry.runId))
    .map((entry) => ({ ...entry, mtime: statSync(path.join(goldDir(), entry.name)).mtimeMs }))
    .sort((a, b) => a.mtime - b.mtime || a.name.localeCompare(b.name));
  return runs.at(-1)?.runId ?? null;
}

async function runCalibrate(flags: Flags): Promise<number> {
  const labelsFile = labelsPath();
  const labels = readJsonl<Partial<GoldLabelRow>>(labelsFile);
  if (labels.badLines.length > 0) {
    console.error(badLinesMessage(labelsFile, labels.badLines, '未写入校准结果。'));
    return 1;
  }
  if (labels.rows.filter(isLabeled).length === 0) {
    console.log(
      `标注表还没有填写（${labelsFile}）。按 ${path.join(goldDir(), 'README.md')} 填 expect / needsUser / missed 后再运行 gold calibrate。`
    );
    return 0;
  }
  const runId = flags.values.get('run') ?? latestJudgeRun();
  if (!runId) {
    console.log('还没有评审结果：先运行 gold judge。');
    return 0;
  }
  const judgeFile = path.join(goldDir(), `judge-${runId}.jsonl`);
  const judgeRows = readJsonl<JudgeRow>(judgeFile);
  if (judgeRows.badLines.length > 0) {
    console.error(badLinesMessage(judgeFile, judgeRows.badLines, '未写入校准结果。'));
    return 1;
  }
  const threshold = flags.values.has('threshold')
    ? Number(flags.values.get('threshold'))
    : undefined;
  const result = computeCalibration(labels.rows, judgeRows.rows, {
    judgeRunId: runId,
    threshold: threshold !== undefined && Number.isFinite(threshold) ? threshold : undefined,
  });
  const outFile = path.join(goldDir(), 'calibration.json');
  writeFileSync(
    outFile,
    `${JSON.stringify({ generatedAt: new Date().toISOString(), ...result }, null, 2)}\n`
  );
  const fmt = (stat: {
    rate: number | null;
    agree: number;
    comparable: number;
    judgeUnsure: number;
    humanUnsure: number;
  }) =>
    `${stat.rate === null ? '—' : `${(stat.rate * 100).toFixed(1)}%`}（${stat.agree}/${stat.comparable}，评审 unsure ${stat.judgeUnsure}，人工 unsure ${stat.humanUnsure}）`;
  console.log(`校准：${outFile}`);
  console.log(`  已标注 ${result.labeled}，与评审 ${runId} 对上 ${result.joined}`);
  console.log(`  开口判断总体 ${fmt(result.expect)}`);
  console.log(`  误报方向（人工=silent）${fmt(result.falsePositiveDirection)}`);
  console.log(`  漏报方向（人工=speak）${fmt(result.missDirection)}`);
  console.log(`  漏报项 ${fmt(result.missed)}；needs-user 上抛 ${fmt(result.needsUserEscalate)}`);
  console.log(`  可用：${result.usable ? '是' : `否（${result.reasons.join('；')}）`}`);
  return 0;
}

export async function run(argv: string[]): Promise<number> {
  const [sub, ...rest] = argv;
  const flags = parseFlags(rest);
  if (sub === 'sample') return runSample(flags);
  if (sub === 'judge') return runJudge(flags);
  if (sub === 'calibrate') return runCalibrate(flags);
  console.error(
    [
      '用法：gold <sample|judge|calibrate> [参数]',
      '  sample [--seed S] [--force]            分层抽 50 条生成标注表（已有人工填写时需 --force）',
      '  judge [--limit N] [--ids g01,g02] [--include-rule-audit] [--concurrency 3] [--run-id ID]',
      '  calibrate [--run ID] [--threshold 0.85] 计算评审与人工一致率',
    ].join('\n')
  );
  return 2;
}
