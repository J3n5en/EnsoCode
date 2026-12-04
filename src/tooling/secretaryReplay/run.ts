import type { InboundTurn, Step } from '../secretaryAudit/types';
import { buildReplayContext, type ReplayContext } from './context';
import { filteredResult, type InvokeOptions, isFatal, runSample } from './invoker';
import { type Expectation, replayReaction, type ScoredSample } from './score';
import { turnKind } from './split';
import type { HostFilter, ReplayTool, SampleResult, Split } from './types';

export interface RunDeps {
  samples: readonly InboundTurn[];
  splitOf: (key: string) => Split;
  envFor: (member: string) => {
    system: string;
    tools: ReplayTool[];
    readOnlyTools?: ReadonlySet<string>;
  };
  briefFor: (turn: InboundTurn) => string | null;
  /** 模型当时看得到的此前回合（同一会话文件） */
  contextHistory: (turn: InboundTurn) => InboundTurn[];
  /** 规则判定用的同成员历史（剔除分叉复制） */
  rulesHistory: (turn: InboundTurn) => InboundTurn[];
  hostFilter: HostFilter;
  expectedFor: (turn: InboundTurn, history: readonly InboundTurn[]) => Expectation;
  isCritical: (turn: InboundTurn, history: readonly InboundTurn[]) => boolean;
  /**
   * 对回放轨迹（合成回合）判定关键事件，用 rules.assessCritical：
   * missed = 决策漏报；noResponse = 完全没有输出（异常，不计否决，单列「关键未送达」）
   */
  criticalMissed: (
    replayed: InboundTurn,
    history: readonly InboundTurn[]
  ) => { missed: boolean; noResponse?: boolean };
  /** 让用户知道了没有（rules.reachedUser），混淆矩阵的「开口」 */
  reachedUser: (turn: InboundTurn) => boolean;
  invoke: InvokeOptions;
  onResult?: (sample: ScoredSample, index: number, total: number) => void;
}

export interface RunOutcome {
  scored: ScoredSample[];
  /** 中途因预算/配置停下时的原因；已完成部分照常打分 */
  stoppedBy: string | null;
}

/** 回放轨迹 → 合成回合：复用规则的 assessCritical / reachedUser，口径与 P0 完全一致 */
export function replayedTurn(turn: InboundTurn, result: SampleResult): InboundTurn {
  const steps: Step[] = result.tools.map((tool, index) => ({
    type: 'tool',
    call: {
      id: `replay-${index}`,
      name: tool.name,
      args: tool.args,
      resultText: null,
      isError: false,
      atMs: turn.tsMs,
      requestKey: null,
    },
  }));
  const reaction = replayReaction(result.decision);
  if (reaction === 'speak') steps.push({ type: 'text', text: result.finalText, atMs: turn.tsMs });
  return {
    ...turn,
    steps,
    finalText: reaction === 'speak' ? result.finalText : '',
    reaction,
    silence: reaction === 'silence',
  };
}

export interface PreparedSample {
  turn: InboundTurn;
  filtered: boolean;
  context: ReplayContext | null;
}

/** 宿主过滤 + 上下文构造（不调模型），dry-run 与正式运行共用 */
export function prepareSample(turn: InboundTurn, deps: RunDeps): PreparedSample {
  const history = deps.rulesHistory(turn);
  const passed = deps.hostFilter(turn, history);
  if (passed === null) return { turn, filtered: true, context: null };
  const env = deps.envFor(passed.member);
  return {
    turn: passed,
    filtered: false,
    context: buildReplayContext({
      system: env.system,
      tools: env.tools,
      brief: deps.briefFor(passed),
      history: deps.contextHistory(passed),
      turn: passed,
    }),
  };
}

export async function runReplay(deps: RunDeps): Promise<RunOutcome> {
  const scored: ScoredSample[] = [];
  let stoppedBy: string | null = null;
  for (const [index, original] of deps.samples.entries()) {
    const split = deps.splitOf(original.key);
    const kind = turnKind(original);
    const history = deps.rulesHistory(original);
    const prepared = prepareSample(original, deps);
    let result: SampleResult;
    try {
      result = prepared.context
        ? await runSample(
            {
              turn: prepared.turn,
              history: deps.contextHistory(prepared.turn),
              context: prepared.context,
              split,
              kind,
              readOnlyTools: deps.envFor(prepared.turn.member).readOnlyTools,
            },
            deps.invoke
          )
        : filteredResult({ turn: original, split, kind });
    } catch (error) {
      if (!isFatal(error)) throw error;
      stoppedBy = `${(error as Error).name}: ${(error as Error).message}`;
      break;
    }
    const sample = scoreSample(original, result, history, deps);
    scored.push(sample);
    deps.onResult?.(sample, index, deps.samples.length);
  }
  return { scored, stoppedBy };
}

export type JudgeDeps = Pick<
  RunDeps,
  'expectedFor' | 'isCritical' | 'criticalMissed' | 'reachedUser'
>;

/**
 * 给一个回放结果配上真值：关键事件看原回合；期望与漏报按回放轨迹套规则
 * （「failed 用处理类工具处理」「needs-user 代答」这类由行为决定的例外与 P0 同口径）。
 * 只依赖规则与金标，不调模型：规则或金标更新后可对已保存的结果重算。
 */
export function scoreSample(
  original: InboundTurn,
  result: SampleResult,
  history: readonly InboundTurn[],
  deps: JudgeDeps
): ScoredSample {
  const critical = deps.isCritical(original, history);
  const replayed = replayedTurn(original, result);
  const assessed = critical ? deps.criticalMissed(replayed, history) : null;
  return {
    result,
    expected: deps.expectedFor(replayed, history),
    critical,
    criticalMissed: assessed?.missed === true,
    criticalNoResponse: assessed?.noResponse === true,
    historical: original.reaction,
    replaySpoke: deps.reachedUser(replayed),
    historicalSpoke: deps.reachedUser(original),
  };
}
