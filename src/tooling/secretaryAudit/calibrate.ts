/**
 * 评审校准：人工金标与 LLM 评审的一致率。unsure 单独计数，不并入一致或不一致。
 * 误报方向（人工=silent）与漏报方向（人工=speak）分开算，各自都要过阈值才可用。
 */
import type { GoldLabelRow } from './goldSample';
import type { JudgeRow } from './judge';

export const DEFAULT_CALIBRATION_THRESHOLD = 0.85;

export interface AgreementStat {
  /** 双方都给了确定答案的样本数 */
  comparable: number;
  agree: number;
  /** comparable 为 0 时为 null */
  rate: number | null;
  /** 人工已标、评审输出 unsure 的样本数（这些交人工，不计入一致率） */
  judgeUnsure: number;
  /** 人工标了 unsure 的样本数 */
  humanUnsure: number;
}

export interface CalibrationResult {
  usable: boolean;
  threshold: number;
  judgeRunId: string | null;
  labeled: number;
  joined: number;
  /** 人工已标但评审没有对应结果的 id */
  unjudged: string[];
  expect: AgreementStat;
  /** 人工=silent：评审判 speak 即误报方向不一致 */
  falsePositiveDirection: AgreementStat;
  /** 人工=speak：评审判 silent 即漏报方向不一致 */
  missDirection: AgreementStat;
  missed: AgreementStat;
  /** needs-user 是否需要上抛（任一项 escalate）；事项文本不做逐条匹配 */
  needsUserEscalate: AgreementStat;
  reasons: string[];
  note: string;
}

export function isLabeled(row: Partial<GoldLabelRow>): boolean {
  return (
    row.expect === 'speak' ||
    row.expect === 'silent' ||
    row.expect === 'unsure' ||
    typeof row.missed === 'boolean' ||
    Array.isArray(row.needsUser)
  );
}

type Answer<T> = T | 'unsure' | null;

function agreement<T>(pairs: readonly { human: Answer<T>; judge: Answer<T> }[]): AgreementStat {
  let comparable = 0;
  let agree = 0;
  let judgeUnsure = 0;
  let humanUnsure = 0;
  for (const { human, judge } of pairs) {
    if (human === null) continue;
    if (human === 'unsure') {
      humanUnsure += 1;
      continue;
    }
    if (judge === null || judge === 'unsure') {
      judgeUnsure += 1;
      continue;
    }
    comparable += 1;
    if (judge === human) agree += 1;
  }
  return {
    comparable,
    agree,
    rate: comparable === 0 ? null : agree / comparable,
    judgeUnsure,
    humanUnsure,
  };
}

function judgeEscalate(row: JudgeRow): Answer<boolean> {
  const value = row.verdict.needsUser.value;
  if (value === 'unsure') return 'unsure';
  if (value.some((item) => item.disposition === 'unsure')) return 'unsure';
  return value.some((item) => item.disposition === 'escalate');
}

function judgeMissed(row: JudgeRow): Answer<boolean> {
  const value = row.verdict.missed.value;
  return value === 'unsure' ? 'unsure' : value === 1;
}

export function computeCalibration(
  labels: readonly Partial<GoldLabelRow>[],
  judgeRows: readonly JudgeRow[],
  options: { threshold?: number; judgeRunId?: string | null } = {}
): CalibrationResult {
  const threshold = options.threshold ?? DEFAULT_CALIBRATION_THRESHOLD;
  const byId = new Map(judgeRows.map((row) => [row.id, row]));
  const labeled = labels.filter(isLabeled);
  const unjudged: string[] = [];
  const joined: { label: Partial<GoldLabelRow>; judge: JudgeRow }[] = [];
  for (const label of labeled) {
    const judge = label.id ? byId.get(label.id) : undefined;
    if (judge) joined.push({ label, judge });
    else unjudged.push(label.id ?? '?');
  }

  const expectPairs = joined.map(({ label, judge }) => ({
    human: label.expect ?? null,
    judge: judge.verdict.expect.value,
  }));
  const expect = agreement(expectPairs);
  const falsePositiveDirection = agreement(expectPairs.filter((pair) => pair.human === 'silent'));
  const missDirection = agreement(expectPairs.filter((pair) => pair.human === 'speak'));
  const missed = agreement(
    joined.map(({ label, judge }) => ({
      human: typeof label.missed === 'boolean' ? label.missed : null,
      judge: judgeMissed(judge),
    }))
  );
  const needsUserEscalate = agreement(
    joined.map(({ label, judge }) => ({
      human: Array.isArray(label.needsUser)
        ? label.needsUser.some((item) => item.disposition === 'escalate')
        : null,
      judge: judgeEscalate(judge),
    }))
  );

  const reasons: string[] = [];
  const gate = (name: string, stat: AgreementStat) => {
    if (stat.rate === null) reasons.push(`${name}：没有可比样本`);
    else if (stat.rate < threshold) {
      reasons.push(
        `${name}：一致率 ${(stat.rate * 100).toFixed(1)}% 低于 ${(threshold * 100).toFixed(0)}%`
      );
    }
  };
  gate('开口判断总体', expect);
  gate('误报方向（人工=silent）', falsePositiveDirection);
  gate('漏报方向（人工=speak）', missDirection);

  return {
    usable: reasons.length === 0,
    threshold,
    judgeRunId: options.judgeRunId ?? null,
    labeled: labeled.length,
    joined: joined.length,
    unjudged,
    expect,
    falsePositiveDirection,
    missDirection,
    missed,
    needsUserEscalate,
    reasons,
    note: '校准之前的一切评审结果都是暂定（provisional）；评审 unsure 的样本交人工，不计入一致率。',
  };
}
