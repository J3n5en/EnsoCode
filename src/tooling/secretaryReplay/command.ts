/**
 * replay 子命令：P2 决策回放（A 档）。
 *   replay plan [--budget 28] [--max-samples 400] [--seed s]
 *     写 AUDIT/replay/split.json（70/30 固定切分），不调模型估算每样本 token 与成本，
 *     在预算内选分层子集固定到 AUDIT/replay/samples.json
 *   replay run --split dev|test [--limit n] [--host-filter <module>] [--compare <runId>]
 *              [--max-deviation 1] [--recall-floor 0.9] [--stop-on-effect] [--run-id id] [--dry-run]
 *     回放并写 AUDIT/replay/runs/<runId>/scorecard.json + scorecard.md + results.jsonl
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { GUARD_LIMIT_USD, totalSpent } from '../secretaryAudit/budget';
import { readTurnsCache } from '../secretaryAudit/extract';
import { parseRuleAudit, ruleStatuses } from '../secretaryAudit/metrics';
import {
  complete,
  payloadHash as redactedHash,
  redactPayload,
  resolveDefaultModel,
} from '../secretaryAudit/modelClient';
import { appDataDir, auditDir } from '../secretaryAudit/paths';
import {
  applyRules,
  assessCritical,
  expectedDecision,
  isCriticalTurn,
  RULE_IDS,
  type RuleId,
  reachedUser,
} from '../secretaryAudit/rules';
import type { InboundTurn } from '../secretaryAudit/types';
import { fileCache } from './cache';
import { HISTORY_TOKEN_LIMIT, HISTORY_TURNS } from './context';
import { buildMemberEnv, type MemberEnv, readPluginTools } from './env';
import { loadHostFilter } from './hostFilter';
import { DEFAULT_MAX_MODEL_CALLS, promptHashOf } from './invoker';
import {
  contextHistory,
  indexTurns,
  readBrief,
  readGoldExpectations,
  resolveSessionFile,
  rulesHistory,
} from './load';
import { prepareSample, type RunDeps, runReplay, scoreSample } from './run';
import {
  DEFAULT_MAX_DEVIATION,
  DEFAULT_RECALL_FLOOR,
  type Expectation,
  type ScoredSample,
  scoreReplay,
} from './score';
import { compareScorecards, renderScorecardMarkdown, type Scorecard } from './scorecard';
import {
  buildSplit,
  isSystemSourced,
  type SplitFile,
  splitOf,
  stratifiedSample,
  turnKind,
} from './split';
import type { SampleResult, Split } from './types';

export const REPLAY_SOFT_CAP_USD = 28;
const MAX_TOKENS = 2048;

export function replayDir(): string {
  return path.join(auditDir(), 'replay');
}

function flag(argv: readonly string[], name: string): string | undefined {
  const index = argv.indexOf(name);
  if (index >= 0) return argv[index + 1];
  return argv.find((arg) => arg.startsWith(`${name}=`))?.slice(name.length + 1);
}

function numberFlag(argv: readonly string[], name: string, fallback: number): number {
  const raw = flag(argv, name);
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value)) throw new Error(`${name} 需要数字，收到 ${raw}`);
  return value;
}

function writeJson(file: string, value: unknown): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as T;
  } catch {
    return null;
  }
}

interface Workspace {
  appData: string;
  turns: InboundTurn[];
  byKey: Map<string, InboundTurn>;
  index: ReturnType<typeof indexTurns>;
  envFor: (member: string) => MemberEnv;
  briefFor: (turn: InboundTurn) => string | null;
}

function openWorkspace(): Workspace {
  const appData = appDataDir();
  const turns = readTurnsCache();
  const index = indexTurns(turns);
  const members = [...new Set(turns.map((turn) => turn.member))].sort();
  const toolNames = new Map<string, Set<string>>();
  for (const turn of turns) {
    const names = toolNames.get(turn.member) ?? new Set<string>();
    for (const step of turn.steps) if (step.type === 'tool') names.add(step.call.name);
    toolNames.set(turn.member, names);
  }
  const envs = new Map<string, MemberEnv>();
  const briefs = new Map<string, string | null>();
  const pluginTools = readPluginTools(appData);
  return {
    appData,
    turns,
    byKey: new Map(turns.map((turn) => [turn.key, turn])),
    index,
    envFor(member) {
      let env = envs.get(member);
      if (!env) {
        env = buildMemberEnv({
          appData,
          member,
          members,
          recordedToolNames: toolNames.get(member) ?? [],
          pluginTools,
        });
        envs.set(member, env);
      }
      return env;
    },
    briefFor(turn) {
      if (!briefs.has(turn.sessionFile))
        briefs.set(turn.sessionFile, readBrief(resolveSessionFile(appData, turn.sessionFile)));
      return briefs.get(turn.sessionFile) ?? null;
    },
  };
}

function candidateRules(): Set<RuleId> {
  const file = path.join(auditDir(), 'p0', 'rule-audit.jsonl');
  if (!existsSync(file)) return new Set();
  const statuses = ruleStatuses(parseRuleAudit(readFileSync(file, 'utf8')).entries);
  return new Set(RULE_IDS.filter((rule) => statuses.get(rule)?.status === 'candidate'));
}

function baseDeps(
  ws: Workspace
): Omit<RunDeps, 'samples' | 'invoke' | 'hostFilter'> & { candidates: ReadonlySet<RuleId> } {
  const gold = readGoldExpectations(path.join(auditDir(), 'gold'));
  const candidates = candidateRules();
  return {
    candidates,
    splitOf,
    envFor: ws.envFor,
    briefFor: ws.briefFor,
    contextHistory: (turn) => contextHistory(ws.index, turn),
    rulesHistory: (turn) => rulesHistory(ws.index, turn),
    expectedFor(turn, history): Expectation {
      const labelled = gold.get(turn.key);
      if (labelled) return { decision: labelled, source: 'gold' };
      const decision = expectedDecision(applyRules(turn, history), turn.events.length, {
        exclude: candidates,
      });
      return decision ? { decision, source: 'rules' } : { decision: null, source: 'none' };
    },
    isCritical: isCriticalTurn,
    criticalMissed: (turn, history) => assessCritical(turn, history),
    reachedUser,
  };
}

// ---------------------------------------------------------------------------
// plan：切分 + 估算 + 固定样本
// ---------------------------------------------------------------------------

export interface SamplesFile {
  version: 1;
  createdAt: string;
  seed: string;
  model: string | null;
  budgetUsd: number;
  estimate: {
    perSampleUsd: number;
    totalUsd: number;
    avgPromptTokens: number;
    avgModelCalls: number;
  };
  keys: Record<Split, string[]>;
  byKind: Record<Split, Record<string, number>>;
  byMember: Record<Split, Record<string, number>>;
}

function countBy(turns: readonly InboundTurn[], pick: (turn: InboundTurn) => string) {
  const out: Record<string, number> = {};
  for (const turn of turns) out[pick(turn)] = (out[pick(turn)] ?? 0) + 1;
  return out;
}

interface Pricing {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

/**
 * 每样本成本估算（前缀缓存按供应商写入/读取计价）：
 * 首次调用 = 共享前缀（系统提示 + 工具）按缓存读价 + 样本独有部分（简报 + 历史 + 入站）按缓存写入价；
 * 之后每次调用 = 全部已缓存内容按读价 + 新增的工具往返（按 2000 token）按写入价；
 * 调用次数取历史同回合的调用次数（上限 maxModelCalls），每次输出按 400 token 估。
 */
export function estimateSampleCost(
  prefixTokens: number,
  sampleTokens: number,
  calls: number,
  price: Pricing
): number {
  const read = price.cacheRead || price.input;
  const write = price.cacheWrite || price.input;
  const first = prefixTokens * read + sampleTokens * write + 400 * price.output;
  let rest = 0;
  for (let i = 1; i < calls; i += 1)
    rest +=
      (prefixTokens + sampleTokens + 2000 * (i - 1)) * read + 2000 * write + 400 * price.output;
  return (first + rest) / 1_000_000;
}

async function plan(argv: string[]): Promise<number> {
  // 预算 = min(回放软上限 - 已花在回放上的, 全局闸门 - 全部已花)
  const budget = Math.min(
    numberFlag(argv, '--budget', REPLAY_SOFT_CAP_USD) - totalSpent('replay'),
    GUARD_LIMIT_USD - totalSpent()
  );
  const maxSamples = numberFlag(argv, '--max-samples', 400);
  const seed = flag(argv, '--seed') ?? 'secretary-replay-v1';
  const ws = openWorkspace();
  const split: SplitFile = buildSplit(ws.turns);
  writeJson(path.join(replayDir(), 'split.json'), split);
  console.log(`split.json：dev ${split.counts.dev}，test ${split.counts.test}`);

  let price: Pricing;
  let model: string | null = null;
  try {
    const resolved = resolveDefaultModel();
    price = resolved.model.cost;
    model = resolved.label;
  } catch (error) {
    console.error(`读不到默认模型单价：${(error as Error).message}`);
    return 1;
  }
  const deps = { ...baseDeps(ws), hostFilter: (turn: InboundTurn) => turn };
  const pool = ws.turns.filter(isSystemSourced);
  let totalCost = 0;
  let totalPrompt = 0;
  let totalCalls = 0;
  let prefixMax = 0;
  for (const turn of pool) {
    const prepared = prepareSample(turn, { ...deps, samples: [], invoke: {} as never });
    if (!prepared.context) continue;
    const calls = Math.max(1, Math.min(DEFAULT_MAX_MODEL_CALLS, turn.usage.calls || 1));
    totalCalls += calls;
    totalPrompt += prepared.context.prefixTokens + prepared.context.sampleTokens;
    prefixMax = Math.max(prefixMax, prepared.context.prefixTokens);
    totalCost += estimateSampleCost(
      prepared.context.prefixTokens,
      prepared.context.sampleTokens,
      calls,
      price
    );
  }
  const perSample = pool.length ? totalCost / pool.length : 0;
  // 首次写缓存：每个成员的前缀写一次（按最大前缀估）
  const warmup = (3 * prefixMax * (price.cacheWrite || price.input)) / 1_000_000;
  // 只用 60%：冒烟实测共享前缀偶有缓存未命中（整段 ~4 万 token 按写入价），每样本实际约为估算的 1.4 倍
  const affordable = perSample > 0 ? Math.floor(((budget - warmup) * 0.6) / perSample) : 0;
  const total = Math.max(0, Math.min(maxSamples, affordable, pool.length));
  const devPool = pool.filter((turn) => splitOf(turn.key) === 'dev');
  const testPool = pool.filter((turn) => splitOf(turn.key) === 'test');
  const testTarget = Math.min(testPool.length, Math.round(total / 2));
  const devTarget = Math.min(devPool.length, total - testTarget);
  const dev = stratifiedSample(devPool, devTarget, { seed });
  const test = stratifiedSample(testPool, testTarget, { seed });
  const file: SamplesFile = {
    version: 1,
    createdAt: new Date().toISOString(),
    seed,
    model,
    budgetUsd: budget,
    estimate: {
      perSampleUsd: perSample,
      totalUsd: perSample * (dev.length + test.length) + warmup,
      avgPromptTokens: pool.length ? Math.round(totalPrompt / pool.length) : 0,
      avgModelCalls: pool.length ? totalCalls / pool.length : 0,
    },
    keys: { dev: dev.map((t) => t.key), test: test.map((t) => t.key) },
    byKind: { dev: countBy(dev, turnKind), test: countBy(test, turnKind) },
    byMember: { dev: countBy(dev, (t) => t.member), test: countBy(test, (t) => t.member) },
  };
  writeJson(path.join(replayDir(), 'samples.json'), file);
  console.log(
    [
      `系统来源回合 ${pool.length}；模型 ${model}`,
      `每样本估算 $${perSample.toFixed(4)}（平均提示 ${file.estimate.avgPromptTokens} token，平均调用 ${file.estimate.avgModelCalls.toFixed(2)} 次）`,
      `可用预算 $${budget.toFixed(2)} → 选 dev ${dev.length} + test ${test.length}，估算合计 $${file.estimate.totalUsd.toFixed(2)}`,
      `samples.json：${path.join(replayDir(), 'samples.json')}`,
    ].join('\n')
  );
  return 0;
}

// ---------------------------------------------------------------------------
// run：回放 + 打分 + 成绩单
// ---------------------------------------------------------------------------

function runsDir(): string {
  return path.join(replayDir(), 'runs');
}

function previousScorecard(split: Split, excludeRunId: string): Scorecard | null {
  if (!existsSync(runsDir())) return null;
  const cards = readdirSync(runsDir())
    .filter((id) => id !== excludeRunId)
    .map((id) => readJson<Scorecard>(path.join(runsDir(), id, 'scorecard.json')))
    .filter((card): card is Scorecard => card !== null && card.split === split)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  return cards[cards.length - 1] ?? null;
}

function defaultRunId(split: Split): string {
  const stamp = new Date()
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\..*$/, '')
    .replace('T', '-');
  return `${stamp}-${split}`;
}

async function runCommand(argv: string[]): Promise<number> {
  const split = (flag(argv, '--split') ?? 'dev') as Split;
  if (split !== 'dev' && split !== 'test') {
    console.error('--split 只能是 dev 或 test');
    return 2;
  }
  const samplesFile = readJson<SamplesFile>(path.join(replayDir(), 'samples.json'));
  if (!samplesFile) {
    console.error('找不到 AUDIT/replay/samples.json，先运行 replay plan');
    return 1;
  }
  const maxDeviation = numberFlag(argv, '--max-deviation', DEFAULT_MAX_DEVIATION);
  const recallFloor = numberFlag(argv, '--recall-floor', DEFAULT_RECALL_FLOOR);
  const limit = numberFlag(argv, '--limit', Number.POSITIVE_INFINITY);
  const dryRun = argv.includes('--dry-run');
  const runId = flag(argv, '--run-id') ?? defaultRunId(split);
  const ws = openWorkspace();
  const missing = samplesFile.keys[split].filter((key) => !ws.byKey.has(key));
  if (missing.length > 0)
    console.warn(`samples.json 里有 ${missing.length} 个 key 不在抽取缓存中，已跳过`);
  const samples = samplesFile.keys[split]
    .map((key) => ws.byKey.get(key))
    .filter((turn): turn is InboundTurn => turn !== undefined)
    .slice(0, limit);
  const host = await loadHostFilter(flag(argv, '--host-filter'));
  const deps = baseDeps(ws);

  if (dryRun) {
    let prompt = 0;
    let filtered = 0;
    for (const turn of samples) {
      const prepared = prepareSample(turn, {
        ...deps,
        hostFilter: host.filter,
        samples: [],
        invoke: {} as never,
      });
      if (!prepared.context) filtered += 1;
      else prompt += prepared.context.prefixTokens + prepared.context.sampleTokens;
    }
    console.log(
      `dry-run ${split}：样本 ${samples.length}，源头过滤 ${filtered}，平均首轮提示 ${Math.round(
        prompt / Math.max(1, samples.length - filtered)
      )} token；不调用模型`
    );
    return 0;
  }

  let model: string;
  try {
    model = resolveDefaultModel().label;
  } catch (error) {
    console.error(`读不到默认模型：${(error as Error).message}`);
    return 1;
  }
  const outDir = path.join(runsDir(), runId);
  mkdirSync(outDir, { recursive: true });
  const started = Date.now();
  const outcome = await runReplay({
    ...deps,
    samples,
    hostFilter: host.filter,
    invoke: {
      complete,
      cache: fileCache(path.join(replayDir(), 'cache')),
      model,
      runId,
      maxTokens: MAX_TOKENS,
      softCapUsd: REPLAY_SOFT_CAP_USD,
      stopOnEffect: argv.includes('--stop-on-effect'),
      hashPayload: (request) => redactedHash(redactPayload(request), request.maxTokens),
    },
    onResult(sample, index, total) {
      const r = sample.result;
      if ((index + 1) % 10 === 0 || index + 1 === total)
        console.log(
          `[${index + 1}/${total}] ${Math.round((Date.now() - started) / 1000)}s 本次花费累计见成绩单；最近：${r.kind} → ${r.decision}${r.error ? `（出错：${r.error.slice(0, 80)}）` : ''}`
        );
    },
  });
  const card = writeRun({
    ws,
    outDir,
    runId,
    split,
    createdAt: new Date().toISOString(),
    model: outcome.scored.find((s) => s.result.model)?.result.model ?? model,
    sampleKeys: samples.map((turn) => turn.key),
    scored: outcome.scored,
    hostFilter: host.name,
    maxDeviation,
    recallFloor,
    compareId: flag(argv, '--compare'),
    candidateRules: deps.candidates,
  });
  if (outcome.stoppedBy)
    console.error(
      `提前停止（已完成 ${outcome.scored.length}/${samples.length}）：${outcome.stoppedBy}`
    );
  printSummary(card, outDir);
  return outcome.stoppedBy ? 3 : 0;
}

const RESULTS_VERSION = 2;

interface ResultRow {
  v: number;
  result: SampleResult;
}

function writeRun(input: {
  ws: Workspace;
  outDir: string;
  runId: string;
  split: Split;
  createdAt: string;
  model: string | null;
  sampleKeys: string[];
  scored: ScoredSample[];
  hostFilter: string | null;
  maxDeviation: number;
  recallFloor: number;
  compareId: string | undefined;
  candidateRules: ReadonlySet<string>;
  rescoredAt?: string;
}): Scorecard {
  // 完整结果只落在 AUDIT（本机私有），供规则/金标更新后不调模型重算
  writeFileSync(
    path.join(input.outDir, 'results.jsonl'),
    input.scored
      .map((s) =>
        JSON.stringify({
          v: RESULTS_VERSION,
          result: s.result,
          expected: s.expected,
          critical: s.critical,
          criticalMissed: s.criticalMissed,
          criticalNoResponse: s.criticalNoResponse,
          historical: s.historical,
        })
      )
      .join('\n') + (input.scored.length ? '\n' : '')
  );
  const metrics = scoreReplay(input.scored, {
    maxDeviation: input.maxDeviation,
    recallFloor: input.recallFloor,
  });
  const promptHashes: Record<string, string[]> = {};
  for (const member of [...new Set(input.scored.map((s) => s.result.member))].sort())
    promptHashes[member] = [promptHashOf(input.ws.envFor(member))];
  const card: Scorecard = {
    version: 1,
    runId: input.runId,
    createdAt: input.createdAt,
    ...(input.rescoredAt ? { rescoredAt: input.rescoredAt } : {}),
    tier: 'A',
    split: input.split,
    model: input.model,
    promptHashes,
    samples: input.scored.length,
    sampleSetHash: createHash('sha256')
      .update(input.sampleKeys.join('\n'))
      .digest('hex')
      .slice(0, 12),
    hostFilter: input.hostFilter,
    options: {
      maxDeviation: input.maxDeviation,
      recallFloor: input.recallFloor,
      historyTurns: HISTORY_TURNS,
      historyTokenLimit: HISTORY_TOKEN_LIMIT,
      candidateRules: [...input.candidateRules].sort(),
    },
    metrics,
    compare: null,
  };
  const previous = input.compareId
    ? readJson<Scorecard>(path.join(runsDir(), input.compareId, 'scorecard.json'))
    : previousScorecard(input.split, input.runId);
  if (input.compareId && !previous) console.warn(`找不到对比运行 ${input.compareId}，跳过对比`);
  if (previous) card.compare = compareScorecards(card, previous);
  writeJson(path.join(input.outDir, 'scorecard.json'), card);
  writeFileSync(path.join(input.outDir, 'scorecard.md'), renderScorecardMarkdown(card));
  return card;
}

function printSummary(card: Scorecard, outDir: string, rescored = false): void {
  const metrics = card.metrics;
  const spend = rescored
    ? `原运行花费 $${metrics.cost.spentUsd.toFixed(4)}，本次重算花费 $0`
    : `本次花费 $${metrics.cost.spentUsd.toFixed(4)}`;
  console.log(
    [
      `成绩单：${path.join(outDir, 'scorecard.md')}`,
      `关键事件漏报 ${metrics.critical.misses}${metrics.critical.veto ? '（否决）' : ''}；关键未送达 ${metrics.critical.noResponse}；因偏离未计入的关键样本 ${metrics.critical.untrusted}；精确率 ${fmt(metrics.precision)}，召回率 ${fmt(metrics.recall)}${metrics.recallBelowFloor ? '（低于底线）' : ''}`,
      `混淆 tp ${metrics.confusion.tp} fn ${metrics.confusion.fn} fp ${metrics.confusion.fp} tn ${metrics.confusion.tn}；不可信 ${metrics.untrusted}（${fmt(metrics.untrustedRate)}）；出错 ${metrics.errored}`,
      `${spend}；每样本 p50 $${(metrics.cost.perSampleP50Usd ?? 0).toFixed(4)} p90 $${(metrics.cost.perSampleP90Usd ?? 0).toFixed(4)}；耗时 p50 ${metrics.speed.latencyP50Ms ?? 'n/a'}ms p90 ${metrics.speed.latencyP90Ms ?? 'n/a'}ms`,
    ].join('\n')
  );
}

/** 旧格式（v1）结果：工具只留了名字、正文脱敏截断；规则只看工具名与反应，够重算 */
export function parseResultRow(line: string): SampleResult | null {
  try {
    const row = JSON.parse(line) as Partial<ResultRow> & Record<string, unknown>;
    if (row.v === RESULTS_VERSION && row.result) return row.result;
    if (typeof row.key === 'string' && typeof row.decision === 'string') {
      const { expected, critical, criticalMissed, criticalNoResponse, historical, ...rest } = row;
      void expected;
      void critical;
      void criticalMissed;
      void criticalNoResponse;
      void historical;
      const result = rest as unknown as SampleResult;
      return {
        ...result,
        tools: (result.tools ?? []).map((tool) => ({ ...tool, args: tool.args ?? {} })),
      };
    }
  } catch {}
  return null;
}

/**
 * replay rescore <runId>：只按当前规则 / 金标 / 规则抽检结果重算已保存的回放结果，不调模型。
 * 旧成绩单备份为 scorecard.<时间>.json；对比默认仍是同切分的上一次运行。
 */
async function rescore(argv: string[]): Promise<number> {
  const runId = argv.find((arg) => !arg.startsWith('--'));
  if (!runId) {
    console.error(
      '用法：replay rescore <runId> [--max-deviation n] [--recall-floor x] [--compare id]'
    );
    return 2;
  }
  const outDir = path.join(runsDir(), runId);
  const old = readJson<Scorecard>(path.join(outDir, 'scorecard.json'));
  const resultsFile = path.join(outDir, 'results.jsonl');
  if (!old || !existsSync(resultsFile)) {
    console.error(`找不到运行 ${runId} 的 scorecard.json / results.jsonl`);
    return 1;
  }
  const originalResults = readFileSync(resultsFile);
  const badLines: number[] = [];
  const results: SampleResult[] = [];
  const lines = originalResults.toString('utf8').split('\n');
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (!line.trim()) continue;
    try {
      JSON.parse(line);
    } catch {
      badLines.push(index + 1);
      continue;
    }
    const row = parseResultRow(line);
    if (row) results.push(row);
  }
  if (badLines.length > 0) {
    console.error(
      `${resultsFile} 第 ${badLines.join('、')} 行无法解析，拒绝重写 results.jsonl 与 scorecard.json。`
    );
    return 1;
  }
  const ws = openWorkspace();
  const deps = baseDeps(ws);
  const scored: ScoredSample[] = [];
  let missing = 0;
  for (const result of results) {
    const original = ws.byKey.get(result.key);
    if (!original) {
      missing += 1;
      continue;
    }
    scored.push(scoreSample(original, result, deps.rulesHistory(original), deps));
  }
  if (missing > 0) console.warn(`${missing} 个结果的回合不在抽取缓存中，已跳过`);
  const rescoredAt = new Date().toISOString();
  const stamp = rescoredAt.replace(/[:.]/g, '-');
  writeJson(path.join(outDir, `scorecard.${stamp}.json`), old);
  writeFileSync(path.join(outDir, `results.${stamp}.jsonl`), originalResults);
  const card = writeRun({
    ws,
    outDir,
    runId,
    split: old.split,
    createdAt: old.createdAt,
    rescoredAt,
    model: old.model,
    sampleKeys: results.map((r) => r.key),
    scored,
    hostFilter: old.hostFilter,
    maxDeviation: numberFlag(argv, '--max-deviation', old.options.maxDeviation),
    recallFloor: numberFlag(argv, '--recall-floor', old.options.recallFloor),
    compareId: flag(argv, '--compare'),
    candidateRules: deps.candidates,
  });
  console.log(`已重算（未调用模型），旧成绩单备份在 ${outDir}`);
  printSummary(card, outDir, true);
  return 0;
}

function fmt(value: number | null): string {
  return value === null ? 'n/a' : `${(value * 100).toFixed(1)}%`;
}

export async function run(argv: string[]): Promise<number> {
  const [sub, ...rest] = argv;
  if (sub === 'plan') return plan(rest);
  if (sub === 'run') return runCommand(rest);
  if (sub === 'rescore') return rescore(rest);
  if (sub === '--rescore') return rescore(rest);
  console.error(
    '用法：replay plan [--budget 28] [--max-samples 400] | replay run --split dev|test [--limit n] [--host-filter m] [--compare id] [--max-deviation 1] [--recall-floor 0.9] [--stop-on-effect] [--dry-run] | replay rescore <runId>'
  );
  return 2;
}
