import type { ReplayMetrics } from './score';
import type { Split } from './types';

export interface Scorecard {
  version: 1;
  runId: string;
  createdAt: string;
  tier: 'A' | 'B';
  split: Split;
  model: string | null;
  /** 每个成员的提示哈希（系统提示 + 工具 schema） */
  promptHashes: Record<string, string[]>;
  samples: number;
  sampleSetHash: string;
  hostFilter: string | null;
  options: {
    maxDeviation: number;
    recallFloor: number;
    historyTurns: number;
    historyTokenLimit: number;
    /** 按 rule-audit 抽检精确率 < 95% 降级为候选、不参与期望的规则 */
    candidateRules?: string[];
  };
  metrics: ReplayMetrics;
  compare: ScorecardComparison | null;
}

export interface MetricDelta {
  metric: string;
  previous: number | null;
  current: number | null;
  delta: number | null;
}

export interface ScorecardComparison {
  runId: string;
  sameSampleSet: boolean;
  samePrompt: boolean;
  deltas: MetricDelta[];
}

const COMPARED: [string, (m: ReplayMetrics) => number | null][] = [
  ['precision', (m) => m.precision],
  ['recall', (m) => m.recall],
  ['f05', (m) => m.f05],
  ['confusion.fn', (m) => m.confusion.fn],
  ['confusion.fp', (m) => m.confusion.fp],
  ['critical.misses', (m) => m.critical.misses],
  ['critical.noResponse', (m) => m.critical.noResponse],
  ['untrustedRate', (m) => m.untrustedRate],
  ['deviation.rate', (m) => m.deviation.rate],
  ['stubCalls', (m) => m.stubCalls],
  ['vsHistorical.agree', (m) => m.vsHistorical.agree],
  ['speed.latencyP50Ms', (m) => m.speed.latencyP50Ms],
  ['speed.latencyP90Ms', (m) => m.speed.latencyP90Ms],
  ['cost.perSampleP50Usd', (m) => m.cost.perSampleP50Usd],
  ['cost.perSampleP90Usd', (m) => m.cost.perSampleP90Usd],
  ['cost.usageUsd', (m) => m.cost.usageUsd],
  ['cost.spentUsd', (m) => m.cost.spentUsd],
];

export function compareScorecards(
  current: Pick<Scorecard, 'metrics' | 'sampleSetHash' | 'promptHashes'>,
  previous: Scorecard
): ScorecardComparison {
  return {
    runId: previous.runId,
    sameSampleSet: previous.sampleSetHash === current.sampleSetHash,
    samePrompt: JSON.stringify(previous.promptHashes) === JSON.stringify(current.promptHashes),
    deltas: COMPARED.map(([metric, pick]) => {
      const before = pick(previous.metrics);
      const after = pick(current.metrics);
      return {
        metric,
        previous: before,
        current: after,
        delta: before === null || after === null ? null : after - before,
      };
    }),
  };
}

function pct(value: number | null): string {
  return value === null ? 'n/a' : `${(value * 100).toFixed(1)}%`;
}
function num(value: number | null, digits = 0): string {
  return value === null ? 'n/a' : value.toFixed(digits);
}
function usd(value: number | null): string {
  return value === null ? 'n/a' : `$${value.toFixed(4)}`;
}
function signed(value: number | null, digits: number): string {
  if (value === null) return 'n/a';
  const text = value.toFixed(digits);
  return value > 0 ? `+${text}` : text;
}

export function renderScorecardMarkdown(card: Scorecard): string {
  const m = card.metrics;
  const lines: string[] = [];
  lines.push(`# 秘书决策回放成绩单 ${card.runId}`, '');
  lines.push(
    m.critical.veto
      ? `> **[否决] 关键事件漏报 ${m.critical.misses} 条（目标 0）**：${m.critical.missKeys.join(', ')}`
      : `> 关键事件漏报 0 条（可信关键样本 ${m.critical.total}）`
  );
  lines.push(
    `> **[待核] 因偏离不可信、未计入的关键样本 ${m.critical.untrusted} 条**${
      m.critical.untrustedKeys.length > 0 ? `：${m.critical.untrustedKeys.join(', ')}` : ''
    }`
  );
  if (m.critical.noResponse > 0)
    lines.push(
      `> **[关键未送达] 无输出异常 ${m.critical.noResponse} 条（不计否决，但用户确实没被通知）**：${m.critical.noResponseKeys.join(', ')}`
    );
  lines.push(
    m.recallBelowFloor
      ? `> **[低于底线] 召回率 ${pct(m.recall)} < ${pct(m.recallFloor)}**`
      : `> 召回率 ${pct(m.recall)}（底线 ${pct(m.recallFloor)}）`
  );
  lines.push('');
  lines.push('## 概况', '');
  lines.push('| 项 | 值 |', '| --- | --- |');
  lines.push(`| 档位 / 切分 | ${card.tier} / ${card.split} |`);
  lines.push(`| 模型 | ${card.model ?? 'n/a'} |`);
  lines.push(
    `| 提示哈希 | ${Object.entries(card.promptHashes)
      .map(([member, hashes]) => `${member}: ${hashes.join('/')}`)
      .join('; ')} |`
  );
  lines.push(`| 样本集哈希 | ${card.sampleSetHash} |`);
  lines.push(`| 宿主过滤 | ${card.hostFilter ?? '无（恒等）'} |`);
  lines.push(
    `| 候选规则（不进期望） | ${card.options.candidateRules?.length ? card.options.candidateRules.join(', ') : '无'} |`
  );
  lines.push(
    `| 样本 | ${m.samples}（源头过滤 ${m.filtered}，出错 ${m.errored}，不可信 ${m.untrusted}，可信 ${m.trusted}） |`
  );
  lines.push(
    `| 期望来源 | 金标 ${m.expectedSources.gold}，规则 ${m.expectedSources.rules}，判不了 ${m.expectedSources.none} |`
  );
  lines.push(
    `| 回放决策 | 开口 ${m.decisions.speak}，处理 ${m.decisions.act}，静默 ${m.decisions.silent}，无动作 ${m.decisions.none} |`
  );
  lines.push('');
  lines.push(`## 混淆矩阵（可判样本 ${m.evaluable}）`, '');
  lines.push('| 期望 \\ 回放 | 开口 | 静默 |', '| --- | --- | --- |');
  lines.push(`| 该开口 | ${m.confusion.tp} | ${m.confusion.fn}（漏报） |`);
  lines.push(`| 该静默 | ${m.confusion.fp}（误报） | ${m.confusion.tn} |`);
  lines.push('');
  lines.push(`- 精确率（误报方向）：${pct(m.precision)}`);
  lines.push(
    `- 召回率（漏报方向）：${pct(m.recall)}${m.recallBelowFloor ? ' **[低于底线]**' : ''}`
  );
  lines.push(`- F0.5（仅参考）：${num(m.f05, 3)}`);
  lines.push(
    `- silence 误用：关键事件上调用 silence_turn ${m.silenceMisuse.onCritical}，silence_turn 与正文同发 ${m.silenceMisuse.withText}`
  );
  lines.push('');
  lines.push('## 按事件类型', '');
  lines.push(
    '| kind | 样本 | 回放开口 | 可判 | 漏报 | 误报 |',
    '| --- | --- | --- | --- | --- | --- |'
  );
  for (const row of m.byKind)
    lines.push(
      `| ${row.kind} | ${row.n} | ${row.replaySpeak} | ${row.expectedKnown} | ${row.fn} | ${row.fp} |`
    );
  lines.push('');
  lines.push('## 与历史实际反应对比', '');
  lines.push(
    `可比 ${m.vsHistorical.compared}，一致 ${m.vsHistorical.agree}（${pct(
      m.vsHistorical.compared ? m.vsHistorical.agree / m.vsHistorical.compared : null
    )}）；历史开口→回放静默 ${m.vsHistorical.speakToSilent}，历史静默→回放开口 ${m.vsHistorical.silentToSpeak}`
  );
  lines.push('');
  lines.push('## 回放可信度', '');
  lines.push(
    `- 不可信样本（偏离步数 > ${m.maxDeviation}，或跑满步数上限仍未收尾记「未决」）：${m.untrusted}，占 ${pct(m.untrustedRate)}，不计入指标`
  );
  lines.push(
    `- 有偏离的样本 ${m.deviation.samplesWithDeviation}（${pct(m.deviation.rate)}），偏离步数合计 ${m.deviation.totalSteps}`
  );
  lines.push(
    `- 副作用桩调用 ${m.stubCalls}；未决（跑满模型调用上限仍未写出最终文字或 silence_turn）${m.stepCapHits}`
  );
  lines.push('');
  lines.push('## 速度与成本', '');
  lines.push('| 项 | p50 | p90 |', '| --- | --- | --- |');
  lines.push(
    `| 每样本模型耗时 | ${num(m.speed.latencyP50Ms)} ms | ${num(m.speed.latencyP90Ms)} ms |`
  );
  lines.push(
    `| 每样本成本（usage.cost） | ${usd(m.cost.perSampleP50Usd)} | ${usd(m.cost.perSampleP90Usd)} |`
  );
  lines.push('');
  lines.push(
    `本次实际花费 ${usd(m.cost.spentUsd)}（缓存命中不计）；全部样本按 usage 折算 ${usd(m.cost.usageUsd)}；模型调用 ${m.cost.modelCalls}，缓存命中 ${m.cost.cacheHits}`
  );
  lines.push('');
  if (card.compare) {
    const c = card.compare;
    lines.push(`## 对比上次运行 ${c.runId}`, '');
    if (!c.sameSampleSet) lines.push('> 注意：样本集不同，变化量只作粗略参考。', '');
    if (!c.samePrompt) lines.push('> 提示哈希不同：系统提示或工具定义有变化。', '');
    lines.push('| 指标 | 上次 | 本次 | 变化 |', '| --- | --- | --- | --- |');
    for (const d of c.deltas) {
      const digits = d.metric.includes('Usd') ? 4 : d.metric.includes('Ms') ? 0 : 3;
      lines.push(
        `| ${d.metric} | ${num(d.previous, digits)} | ${num(d.current, digits)} | ${signed(d.delta, digits)} |`
      );
    }
    lines.push('');
  }
  lines.push('## 说明', '');
  lines.push(
    '- 范围：系统来源回合（宿主系统事件 + 非 owner 插件投递），剔除分叉复制；按回合 key 的 sha256 固定 70/30 切分 dev/test，dev 用于调优，最终看 test。'
  );
  lines.push(
    '- 期望：有金标（AUDIT/gold/labels.jsonl 的 expect）优先用金标，否则用 P0 规则 expectedDecision；两者都判不了的样本不进混淆矩阵，只计入「判不了」。'
  );
  lines.push(
    '- 规则自身准确性：按 AUDIT/p0/rule-audit.jsonl 的人工抽检，精确率（correct ÷ (correct+wrong)）低于 95% 的规则降级为「候选」，不参与期望（上表「候选规则」），因此它命中的样本若无金标就记为「判不了」；抽检 unsure 的样本并入金标集交用户标注。金标或抽检更新后用 `replay rescore <runId>` 重算，不调模型。'
  );
  lines.push(
    '- 与 P1 评审的关系：P2 的期望只来自金标与规则，不用 LLM 评审结果；评审输出 unsure 的一律交人工，校准一致率按误报方向（人工=静默、评审=开口）与漏报方向（人工=开口、评审=静默）分别计算，各自过 85% 才算可用。'
  );
  lines.push(
    '- 开口/静默口径与 P0 一致（rules.reachedUser）：回放写出最终文字，或调了 ask_user、needs_user_escalate、contact_send_file、Telegram 回复等用户看得到的工具，记为「开口」；调 silence_turn、只回静默标记、只调其他工具或什么都没做记为「静默」。历史反应同口径。关键事件是否漏报用 rules.assessCritical 判回放轨迹：failed 只用处理类工具处理、needs-user/ask-relay 用 session_answer 代答都算没漏。'
  );
  lines.push(
    '- 两个方向分开看：精确率衡量误报（该静默却开口），召回率衡量漏报（该开口却静默）；F0.5 只作参考。召回率低于底线（默认 0.90，可用 --recall-floor 配置）醒目标红。'
  );
  lines.push(
    '- 关键事件零漏报一票否决：failed 首次到达、goal-blocked、needs-user、ask-relay、leftover、用户亲自打字或 owner 渠道消息（判定用 rules.ts 的 isCriticalTurn），回放静默即记漏报，>0 即否决；被宿主过滤在源头拦下的关键事件同样算漏报。'
  );
  lines.push(
    '- 关键未送达（无输出异常）：关键事件上回放完全没有输出（没有文字、没有工具调用，rules.assessCritical 的 noResponse），与 P0 同口径单列、标红，不计决策漏报、不触发否决——这是模型/宿主异常导致用户没收到，不是秘书的静默决策，但用户确实没被通知。'
  );
  lines.push(
    `- 回放偏离：只读工具按 secretaryRequestKey 命中样本回合自己的录制结果；未命中时退回同名工具最近一次结果（或返回无录制），每次记一步偏离。单个样本偏离步数 > ${m.maxDeviation}（--max-deviation 配置）标「不可信」，不计入质量指标，上面单列占比。`
  );
  lines.push(
    '- 有副作用的工具（建会话、发送、合并、清理、待办/日程写入、记忆写入、上抛、ask_user、清单未声明只读的插件工具等）一律打桩：只记录调用、返回 ok 形状，不执行。A 档桩后继续，直到模型写出最终文字或调 silence_turn 才算做出决策（「开口」与 P0 同口径：reaction=speak）；每样本最多 6 次模型调用，跑满仍未收尾记「未决」并计入不可信。加 --stop-on-effect 时按「一调副作用工具即停」回放，决策记为处理（tools-only，不算开口）。插件工具用本机插件清单里的 schema 与 readOnly 声明，只读的按录制回放。'
  );
  lines.push(
    '- 上下文：当前代码的系统提示与工具 schema、该代的 <secretary-brief>、事件前同一会话文件最近 10 个回合（合计上限 15k token，超出从最旧整回合丢弃，单个历史工具结果截到 4000 字符）、该入站消息。'
  );
  lines.push(
    '- 成本：「实际花费」只算本次真的发出的模型调用；缓存命中按录制时的 usage 计入分位数与折算成本，便于跨次对比。所有调用经 modelClient 脱敏并计入全局花费账本。'
  );
  lines.push('');
  return lines.join('\n');
}
