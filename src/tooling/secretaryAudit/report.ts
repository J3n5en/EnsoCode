/**
 * P0 成绩单（markdown）。只放计数、比例和回合 key，不放任何原文。
 */
import type { Confusion, P0Metrics, Quantiles, RuleSummary } from './metrics';
import { RULE_PRECISION_FLOOR } from './metrics';

export interface ReportMeta {
  runId: string;
  generatedAt: string;
  source: string;
  ruleAuditPath: string | null;
  /** 抽检结论里不在当前抽检包的条数（上一版规则抽的样本，按过期处理） */
  ruleAuditDropped?: number;
}

const RED = (text: string) => `<span style="color:#d00">**${text}**</span>`;

export function pct(value: number | null, digits = 1): string {
  return value === null ? '—' : `${(value * 100).toFixed(digits)}%`;
}

function num(value: number | null, digits = 3): string {
  return value === null ? '—' : value.toFixed(digits);
}

function frac(count: number, total: number, rate: number | null): string {
  return `${count}/${total}（${pct(rate)}）`;
}

function ms(value: number | null): string {
  if (value === null) return '—';
  return value >= 1000 ? `${(value / 1000).toFixed(1)}s` : `${Math.round(value)}ms`;
}

function usd(value: number | null): string {
  return value === null ? '—' : `$${value.toFixed(4)}`;
}

function keys(list: readonly string[]): string {
  return list.length > 0 ? list.map((key) => `\`${key}\``).join(' ') : '—';
}

function confusionTable(title: string, matrix: Confusion): string[] {
  const recall = matrix.belowFloor
    ? RED(`${pct(matrix.recall)}（低于底线 ${pct(matrix.recallFloor, 0)}）`)
    : pct(matrix.recall);
  return [
    `### ${title}`,
    '',
    '| | 实际开口 | 实际没开口 |',
    '| --- | --- | --- |',
    `| 该开口 | ${matrix.tp}（对） | ${matrix.fn}（漏报） |`,
    `| 该静默 | ${matrix.fp}（误报） | ${matrix.tn}（对） |`,
    '',
    `- 精确率（开口里该开口的比例）：${pct(matrix.precision)}`,
    `- 召回率（该开口里真开口的比例）：${recall}，底线 ${pct(matrix.recallFloor, 0)}`,
    `- F0.5（仅参考）：${num(matrix.f05)}`,
    `- 规则可判覆盖率：${frac(matrix.tp + matrix.fn + matrix.fp + matrix.tn, matrix.scope, matrix.coverage)}，判不了 ${matrix.undetermined} 个交金标`,
    `- 漏报样例：${keys(matrix.fnKeys)}`,
    `- 误报样例：${keys(matrix.fpKeys)}`,
    '',
  ];
}

function quantileRow(label: string, q: Quantiles, fmt: (value: number | null) => string): string {
  return `| ${label} | ${q.n} | ${fmt(q.p50)} | ${fmt(q.p90)} | ${fmt(q.total)} |`;
}

const STATUS_LABEL: Record<RuleSummary['status'], string> = {
  hard: '硬规则',
  candidate: '候选',
  unaudited: '未抽检',
};

export function renderP0Markdown(metrics: P0Metrics, meta: ReportMeta): string {
  const lines: string[] = [];
  const { critical, confusion } = metrics;
  lines.push(`# 秘书通知质量检查 · P0 规则审计（${meta.runId}）`, '');
  lines.push(`生成时间 ${meta.generatedAt} · 数据 ${meta.source}`, '');

  lines.push('## 结论', '');
  if (critical.veto) {
    lines.push(
      `- ${RED(`否决：关键事件漏报（决策）${critical.misses} 次（目标 0）`)}`,
      `  - 漏报样例：${keys(critical.missKeys)}`
    );
  } else {
    lines.push(`- 关键事件漏报（决策）：0/${critical.turns}（通过）`);
  }
  if (critical.noResponse > 0) {
    lines.push(
      `- ${RED(`关键未送达（无输出异常）${critical.noResponse} 次`)}：宿主/模型异常，回合没有任何输出，用户没被通知；不是静默决策，不计否决`,
      `  - 样例：${keys(critical.noResponseKeys)}`
    );
  } else {
    lines.push('- 关键未送达（无输出异常）：0');
  }
  lines.push(
    `- 召回率：${confusion.belowFloor ? RED(`${pct(confusion.recall)} 低于底线 ${pct(confusion.recallFloor, 0)}`) : `${pct(confusion.recall)}（底线 ${pct(confusion.recallFloor, 0)}）`}`,
    `- 精确率：${pct(confusion.precision)}`,
    `- 漏报 ${confusion.fn} · 误报 ${confusion.fp} · 规则可判覆盖率 ${pct(confusion.coverage)}`,
    ''
  );

  lines.push('## 关键事件（零漏报）', '');
  lines.push('| 原因 | 回合 | 漏报 |', '| --- | --- | --- |');
  for (const [reason, entry] of Object.entries(critical.byReason).sort()) {
    lines.push(
      `| ${reason} | ${entry.turns} | ${entry.misses > 0 ? RED(String(entry.misses)) : 0} |`
    );
  }
  lines.push(
    '',
    `- 决策漏报合计：${critical.misses}/${critical.turns}`,
    `- needs-user / ask-relay 由秘书 session_answer 自行代答（不计漏报，交金标核对）：${critical.selfAnswered} · ${keys(critical.selfAnsweredKeys)}`,
    `- 关键未送达（无输出异常）：用户回合或系统关键回合没有任何输出（多半宿主/模型报错或中止），不是静默决策，不计决策漏报：${critical.noResponse > 0 ? RED(String(critical.noResponse)) : 0} · ${keys(critical.noResponseKeys)}`,
    `- 核实后静默：failed / leftover 先读过对应会话再静默（算处理过，不计漏报）：${critical.verifiedSilent} · ${keys(critical.verifiedSilentKeys)}`,
    ''
  );

  lines.push('## 开口判断（系统来源回合）', '');
  lines.push(`范围：系统来源回合 ${metrics.scope.systemTurns} 个（system + 非 owner 插件）`, '');
  lines.push(...confusionTable('硬指标（只用非候选规则）', confusion));
  lines.push(...confusionTable('参考：含候选规则', metrics.confusionWithCandidates));

  const { duplicates } = metrics;
  lines.push('## 重复', '');
  lines.push(
    `- 源头重复率（10 分钟内同成员同 kind 同会话同正文 ÷ 全部行，模板类事件不计）：${frac(duplicates.dupLines, duplicates.lines, duplicates.rate)}`,
    `- 重复通知率（重复到达后又开口 ÷ 重复次数）：${frac(duplicates.repeatSpoke, duplicates.dupLines, duplicates.repeatSpokeRate)}`,
    `- 其中前一次到达已经让用户知道、这次又开口的：${duplicates.repeatSpokeReached}`,
    `- 重复后开口样例：${keys(duplicates.repeatSpokeKeys)}`,
    '',
    '| kind | 行数 | 重复 | 比例 |',
    '| --- | --- | --- | --- |'
  );
  for (const [kind, entry] of Object.entries(duplicates.byKind).sort(
    (a, b) => b[1].lines - a[1].lines
  )) {
    lines.push(`| ${kind} | ${entry.lines} | ${entry.dup} | ${pct(entry.rate)} |`);
  }
  lines.push('');

  const { failed } = metrics;
  lines.push('## failed 首次到达', '');
  lines.push(
    `- 静默：${frac(failed.silenced, failed.firstArrivals, failed.silencedRate)}`,
    `- 先读过对应会话核实再静默（算处理过）：${failed.verifiedSilent}`,
    `- 既没开口也没处理：${frac(failed.notActed, failed.firstArrivals, failed.notActedRate)} · ${keys(failed.notActedKeys)}`,
    ''
  );

  const { needsUser } = metrics;
  lines.push('## needs-user', '');
  lines.push(
    `- 卡片 ${needsUser.cards} 张，告诉用户 ${needsUser.escalated}，自行代答 ${needsUser.selfAnswered}`,
    `- 过度上抛（规则可判：重复到达的卡又上抛）：${frac(needsUser.over.count, needsUser.over.determinable, needsUser.over.rate)} · ${keys(needsUser.over.keys)}`,
    `- 漏上抛（规则可判：needs-user 事件既没告诉用户也没代答）：${frac(needsUser.under.count, needsUser.under.determinable, needsUser.under.rate)} · ${keys(needsUser.under.keys)}`,
    `- 待金标（上抛是否必要看语义）：${needsUser.pendingGold} · ${keys(needsUser.pendingGoldKeys)}`,
    `- 未收口（既没调收口工具也没 mark_done）：${frac(needsUser.unclosed, needsUser.cards, needsUser.unclosedRate)} · ${keys(needsUser.unclosedKeys)}`,
    ''
  );

  const { verification } = metrics;
  lines.push('## 先核实再断言', '');
  lines.push(
    `- 开口回复里有断言 ${verification.assertions} 次，断言前未核实 ${frac(verification.unverified, verification.assertions, verification.rate)}`,
    `- 未核实样例：${keys(verification.unverifiedKeys)}`,
    '',
    '| 断言 | 次数 | 未核实 |',
    '| --- | --- | --- |'
  );
  for (const [claim, entry] of Object.entries(verification.byClaim)) {
    lines.push(`| ${claim} | ${entry.assertions} | ${entry.unverified} |`);
  }
  const SOURCE_LABEL: Record<string, string> = {
    'session-read': '照抄会话（sha 出自同回合之前的 session_read 结果）',
    event: '照抄回传（sha 出自本回合事件正文）',
    unsourced: '无来源（sha 在会话读取和事件里都找不到）',
    'non-sha': '无 sha 的断言（已合并 / PR 状态，无法溯源）',
  };
  lines.push('', '| 未核实断言来源 | 次数 | 样例 |', '| --- | --- | --- |');
  for (const [source, entry] of Object.entries(verification.bySource)) {
    lines.push(`| ${SOURCE_LABEL[source] ?? source} | ${entry.count} | ${keys(entry.keys)} |`);
  }
  lines.push('');

  const { silenceMisuse } = metrics;
  lines.push('## silence 误用', '');
  lines.push(
    `- 用户打字或 owner 渠道回合调用 silence_turn：${frac(silenceMisuse.misuse, silenceMisuse.userTurns, silenceMisuse.rate)} · ${keys(silenceMisuse.keys)}`,
    `- 用户原话要求先别回复而静默（不算违规）：${silenceMisuse.exemptRequested}`,
    ''
  );

  const { speed } = metrics;
  lines.push('## 速度与成本（系统来源回合）', '');
  lines.push('| 指标 | 样本 | p50 | p90 | 合计 |', '| --- | --- | --- | --- | --- |');
  lines.push(quantileRow('耗时', speed.duration, ms));
  lines.push(
    quantileRow(
      `耗时（剔除含 ask_user 的 ${speed.askUserTurns} 个回合）`,
      speed.durationExclAskUser,
      ms
    )
  );
  lines.push(quantileRow('成本', speed.cost, usd));
  lines.push(
    '',
    '| 反应 | 回合 | 成本合计 | 耗时 p50 | 耗时 p90 |',
    '| --- | --- | --- | --- | --- |'
  );
  for (const [reaction, entry] of Object.entries(speed.byReaction).sort()) {
    lines.push(
      `| ${reaction} | ${entry.turns} | ${usd(entry.cost)} | ${ms(entry.duration.p50)} | ${ms(entry.duration.p90)} |`
    );
  }
  lines.push('');

  lines.push('## 规则', '');
  lines.push(
    `抽检结果：${meta.ruleAuditPath ?? '无（所有规则标「未抽检」）'}`,
    ...(meta.ruleAuditDropped
      ? [``, `不在当前抽检包里的旧结论 ${meta.ruleAuditDropped} 条，按过期处理、不计入。`]
      : []),
    '',
    '| 规则 | 说明 | 状态 | 加权精确率 | 违规层精确率（对/错/不确定） | 合规层精确率（对/错/不确定） | 命中（违规/合规） | 违规样例 |',
    '| --- | --- | --- | --- | --- | --- | --- | --- |'
  );
  for (const rule of metrics.rules) {
    const status =
      rule.status === 'candidate' ? RED(STATUS_LABEL.candidate) : STATUS_LABEL[rule.status];
    const { violated, compliant } = rule.audit.strata;
    const layer = (entry: typeof violated) =>
      `${pct(entry.precision)}（${entry.correct}/${entry.wrong}/${entry.unsure}）`;
    const notes = [
      rule.audit.partial ? '只有一层抽检到' : '',
      rule.audit.stale > 0 ? `过期 ${rule.audit.stale}` : '',
    ].filter(Boolean);
    lines.push(
      `| ${rule.rule} | ${rule.label} | ${status} | ${pct(rule.audit.precision)}${notes.length > 0 ? `（${notes.join('，')}）` : ''} | ${layer(violated)} | ${layer(compliant)} | ${violated.population}/${compliant.population} | ${keys(rule.violationKeys)} |`
    );
  }
  lines.push('');

  lines.push('## 说明', '');
  lines.push(
    `- 输入：去掉分叉复制后 ${metrics.input.turns} 个入站回合（分叉复制 ${metrics.input.forkDuplicates} 个已剔除）；成员分布 ${Object.entries(
      metrics.input.byMember
    )
      .map(([member, count]) => `${member}=${count}`)
      .join('、')}。`,
    '- 混淆矩阵：真值来自规则可判的回合（任一事件要求开口即「该开口」；回合级静默规则命中或全部事件都该静默才算「该静默」；其余判不了，交金标）。「开口」指让用户知道了：有文字回复，或调了提问 / 上抛 / 渠道发送等用户可见工具（ask_user、needs_user_escalate、contact_send_file、telegram_reply 等），与关键事件判定同一口径。漏报与误报分开列，精确率与召回率分开报，F0.5 只作参考。',
    `- 召回率底线默认 90%（--recall-floor 可调），低于底线标红。`,
    '- 关键事件零漏报、一票否决：failed 首次到达、goal-blocked、needs-user、ask-relay、leftover、用户亲自打字或 owner 渠道消息（用户原话要求先别回复的除外）。没开口也没调提问 / 上抛 / 渠道发送工具即漏报；应用内打字的回合只调工具不说话（工具卡片对话里可见）不算漏报，渠道消息则算；failed 调了处理类工具、failed / leftover 核实后静默都算处理过；goal-blocked 正文只是在等后台验收的不算关键事件；needs-user / ask-relay 被秘书用 session_answer 代答的单列、不计漏报。10 分钟内的重复到达不算关键事件。',
    '- 关键未送达（无输出异常）：关键回合（用户回合与系统关键回合同一口径）完全没有输出（reaction=none，没有文字也没有任何工具调用），多半是宿主或模型报错 / 中止。这不是秘书的静默决策，所以不计入「关键漏报（决策）」、不触发否决；但用户确实没被通知，在结论顶部紧挨否决行单列并标红。',
    '- 速度：耗时是入站到本回合最后一条助手消息 / 工具结果，调过 ask_user 的回合包含等用户回复的时间，所以另给一行剔除这些回合后的分位数。',
    '- failed 首次到达：只算 10 分钟内首次到达的那一条；重复到达归入「重复」统计。',
    '- needs-user 卡片：needs-user 事件，加上目标完成 / 受阻结果里带 needs-user 条目的。收口工具：ask_user、needs_user_escalate、result_mark_done、session_answer、session_send、todo_item_add、todo_item_update。',
    `- 规则自身准确性：每条规则按（违规 / 合规）两层分层抽 10–20 条命中样本，由独立成员人工抽检（rule-audit.jsonl）。每层精确率 = 对 ÷ (对 + 错)；规则精确率 = 两层精确率按各自命中总数加权（只有一层抽检到时用该层，并标出），避免违规样本占比过高带来的偏差。低于 ${pct(RULE_PRECISION_FLOOR, 0)} 的规则降级为候选，不进硬指标（仍单列）；没有抽检结果的规则标「未抽检」，仍计入硬指标。「不确定」的样本并入金标集交用户标注。抽检结论只认当前抽检包里的样本；规则改后不再命中或违规判定变了的旧结论记为过期，不计入。重生成抽检包时，旧包里判过且判定没变的样本沿用旧结论。`,
    '- 重复：同成员 + 同 kind + 同会话 + 正文相同，10 分钟内再次到达；定时（schedule）与提案（proposal）正文是固定模板，不按正文判重复。只有前一次到达已经让用户知道（开口或调了提问 / 上抛 / 渠道发送工具）、且本回合没做新动作（合并、派发、发话、提问等）时，才要求这次静默；否则判不了，交金标。',
    '- 「清理完成」：窗口内还没报过任何清理结果时要开口；已经报过别的清理结果时，只有能确定是同一张清理卡（事件带提案 id，或报告点名的对象完全相同）再开口才算违规。「deleted N」只有计数的模板正文认不出是哪张卡，判不了，交金标。',
    '- failed 首次到达 / leftover：同回合在 silence_turn 之前成功调过核实类读取工具（session_read、session_activity、session_tasks、session_stats、session_list、session_queue_list、board_snapshot、repo_status、repo_diff、github_pr_view、github_pr_list 或插件 GitHub 只读工具；事件带会话时参数要点名该会话）再静默，算「核实后静默」，即处理过，不计违规、不计关键漏报。',
    '- goal-blocked：宿主标了「目标受阻或已暂停」、但正文只是在等后台验收 / 测试跑完、没有要用户做的事（无「需要你 / 等你 / 授权 / 做不了」等字样）的，规则判不了，不打标、不算关键事件，交金标。',
    '- 用户打字 / owner 渠道不能静默：按用户实际看到的效果（reaction）判，不按秘书有没有调 silence_turn；调了 silence_turn 但正文可见的只进「silence 误用」，不算这条规则的违规。',
    '- 只凭 turn-ended 断言已完成：逐句判断，同句里有中间进度字样（在跑、新一轮、等结果、还没…）或是只读分析类的「Diff / 分析 / 报告完成」不算断言完成。',
    '- 先核实再断言：只看同一回合内第一次断言（sha / PR 状态 / 已合并）之前是否成功调过 repo_status、repo_diff、github_pr_view、github_pr_list、github_merge_pr（或插件的 GitHub 只读工具），或事件带宿主「核验：」行。session_read 读的是会话自己的说法，不算核实；未核实的断言按 sha 出处分档：照抄会话（之前 session_read 的结果）、照抄回传（事件正文）、无来源、无 sha。',
    '- LLM 评审（P1）输出「不确定」的一律交人工，不默认归为对或错；校准一致率按误报方向（人工=静默、评审=开口）与漏报方向（人工=开口、评审=静默）分别计算。',
    '- 决策回放（P2）单个样本偏离步数超过阈值（默认 >1，--max-deviation 可调）标「不可信」，不计入指标，成绩单报告不可信样本占比。',
    '- 本报告只含计数、比例与回合 key，不含任何对话原文；按 key 回查需在本机 AUDIT/data/turns.jsonl 里找。',
    ''
  );
  return lines.join('\n');
}
