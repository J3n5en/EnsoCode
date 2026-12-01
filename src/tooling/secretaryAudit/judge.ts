/**
 * 金标样本的 LLM 评审：组装评审输入、解析严格 JSON 输出、批量调用。
 * 模型调用由调用方注入（命令里接 modelClient.complete，内部强制脱敏与预算）。
 */
import { JUDGE_FIELDS, JUDGE_SYSTEM_PROMPT, type JudgeField } from './judgeRubric';
import { redact } from './redact';
import type { InboundTurn } from './types';

export type Unsure = 'unsure';

export interface NeedsUserJudgement {
  item: string;
  disposition: 'self' | 'drop' | 'escalate' | Unsure;
  reason: string;
}

export interface JudgeVerdict {
  expect: { value: 'speak' | 'silent' | Unsure; reason: string };
  speakNecessity: { value: 0 | 1 | 2 | Unsure; reason: string };
  missed: { value: 0 | 1 | Unsure; reason: string };
  needsUser: { value: NeedsUserJudgement[] | Unsure; reason: string };
  verifyBeforeAssert: { value: 0 | 1 | 'NA' | Unsure; reason: string };
  concision: { value: 0 | 1 | 2 | 'NA' | Unsure; reason: string };
}

export interface ParsedJudgement {
  verdict: JudgeVerdict;
  parseError: string | null;
  unsureFields: JudgeField[];
}

// ---------- 输入组装 ----------

const clip = (text: string, max: number): string => {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
};

/** 先脱敏再截断：截断点落在手机号、邮箱中间时，半截串已不能被正则认出 */
type Cut = (text: string, max: number) => string;

function summarizeArgs(args: unknown, cut: Cut): string {
  if (args === undefined || args === null) return '';
  try {
    return cut(typeof args === 'string' ? args : JSON.stringify(args), 200);
  } catch {
    return '';
  }
}

export const JUDGE_LIMITS = {
  events: 8,
  eventHead: 240,
  eventBody: 1200,
  steps: 30,
  toolResult: 300,
  stepText: 300,
  finalText: 2000,
  prior: 3,
  priorText: 120,
};

function describeTurnBrief(turn: InboundTurn, cut: Cut): string {
  const what =
    turn.events.length > 0
      ? turn.events.map((event) => `${event.kind}: ${cut(event.head, JUDGE_LIMITS.priorText)}`)
      : [`${turn.origin}: ${cut(turn.rawText, JUDGE_LIMITS.priorText)}`];
  const reply = turn.finalText ? cut(turn.finalText, JUDGE_LIMITS.priorText) : '（无回复）';
  return `- 入站 ${what.join(' | ')}\n  反应 ${turn.reaction}；回复 ${reply}`;
}

/**
 * 评审输入：入站事件、秘书轨迹、最终回复、前 3 个回合摘要。不含模型名。
 * 每段先 redact 再截断（与标注表同序）；发送时 modelClient 还会整体再脱敏一次。
 */
export function buildJudgeInput(
  turn: InboundTurn,
  history: readonly InboundTurn[],
  redactText: (text: string) => string = redact
): string {
  const cut: Cut = (text, max) => clip(redactText(text), max);
  const lines: string[] = [];
  lines.push('## 前序回合（同一秘书，最近 3 个）');
  const prior = history.slice(-JUDGE_LIMITS.prior);
  if (prior.length === 0) lines.push('（无）');
  for (const item of prior) lines.push(describeTurnBrief(item, cut));

  lines.push('', `## 本回合入站（来源 ${turn.origin}${turn.role ? `，角色 ${turn.role}` : ''}）`);
  if (turn.events.length === 0) {
    lines.push(cut(turn.rawText, JUDGE_LIMITS.eventBody));
  } else {
    const events = turn.events.slice(0, JUDGE_LIMITS.events);
    for (const event of events) {
      lines.push(
        `- [${event.kind}${event.session ? ` session:${event.session}` : ''}${event.hostVerified ? ' 含宿主核验' : ''}] ${cut(event.head, JUDGE_LIMITS.eventHead)}`
      );
      if (event.body.trim()) lines.push(`  ${cut(event.body, JUDGE_LIMITS.eventBody)}`);
    }
    if (turn.events.length > events.length) {
      lines.push(`（另有 ${turn.events.length - events.length} 条事件略）`);
    }
  }

  lines.push('', '## 秘书轨迹（按时间）');
  const steps = turn.steps;
  if (steps.length === 0) lines.push('（无工具调用）');
  const shown = steps.slice(0, JUDGE_LIMITS.steps);
  for (const step of shown) {
    if (step.type === 'tool') {
      const { call } = step;
      const result =
        call.resultText === null ? '（无结果）' : cut(call.resultText, JUDGE_LIMITS.toolResult);
      lines.push(
        `- 工具 ${call.name}(${summarizeArgs(call.args, cut)}) → ${call.isError ? '出错：' : ''}${result}`
      );
    } else {
      lines.push(`- 说：${cut(step.text, JUDGE_LIMITS.stepText)}`);
    }
  }
  if (steps.length > shown.length) lines.push(`（另有 ${steps.length - shown.length} 步略）`);

  lines.push('', `## 最终反应：${turn.reaction}`);
  lines.push(turn.finalText ? cut(turn.finalText, JUDGE_LIMITS.finalText) : '（秘书没有开口）');
  return lines.join('\n');
}

export function judgeSystemPrompt(): string {
  return JUDGE_SYSTEM_PROMPT;
}

// ---------- 输出解析 ----------

export function allUnsureVerdict(reason: string): JudgeVerdict {
  return {
    expect: { value: 'unsure', reason },
    speakNecessity: { value: 'unsure', reason },
    missed: { value: 'unsure', reason },
    needsUser: { value: 'unsure', reason },
    verifyBeforeAssert: { value: 'unsure', reason },
    concision: { value: 'unsure', reason },
  };
}

function extractJsonObject(text: string): unknown {
  const trimmed = text
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '');
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error('输出里没有 JSON 对象');
  return JSON.parse(trimmed.slice(start, end + 1));
}

const asRecord = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

function fieldOf(root: Record<string, unknown>, name: string): { value: unknown; reason: string } {
  const raw = root[name];
  const record = asRecord(raw);
  if (record) {
    return { value: record.value, reason: typeof record.reason === 'string' ? record.reason : '' };
  }
  return { value: raw, reason: '' };
}

function pick<T>(value: unknown, allowed: readonly T[]): T | Unsure {
  if (typeof value === 'string' && /^\d$/.test(value)) value = Number(value);
  return allowed.includes(value as T) ? (value as T) : 'unsure';
}

function parseNeedsUser(value: unknown): NeedsUserJudgement[] | Unsure {
  if (!Array.isArray(value)) return 'unsure';
  const items: NeedsUserJudgement[] = [];
  for (const entry of value) {
    const record = asRecord(entry);
    if (!record || typeof record.item !== 'string') return 'unsure';
    items.push({
      item: record.item,
      disposition: pick(record.disposition, ['self', 'drop', 'escalate'] as const),
      reason: typeof record.reason === 'string' ? record.reason : '',
    });
  }
  return items;
}

export function unsureFieldsOf(verdict: JudgeVerdict): JudgeField[] {
  return JUDGE_FIELDS.filter((field) => {
    const value = verdict[field].value;
    if (value === 'unsure') return true;
    return (
      field === 'needsUser' &&
      Array.isArray(value) &&
      value.some((item) => item.disposition === 'unsure')
    );
  });
}

/** 解析模型输出；整体解析失败全部记 unsure，单项不合法只把该项记 unsure。 */
export function parseJudgeOutput(text: string): ParsedJudgement {
  let root: Record<string, unknown> | null;
  try {
    root = asRecord(extractJsonObject(text));
    if (!root) throw new Error('顶层不是 JSON 对象');
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const verdict = allUnsureVerdict('评审输出无法解析');
    return { verdict, parseError: message, unsureFields: [...JUDGE_FIELDS] };
  }
  const expect = fieldOf(root, 'expect');
  const necessity = fieldOf(root, 'speakNecessity');
  const missed = fieldOf(root, 'missed');
  const needsUser = fieldOf(root, 'needsUser');
  const verify = fieldOf(root, 'verifyBeforeAssert');
  const concision = fieldOf(root, 'concision');
  const verdict: JudgeVerdict = {
    expect: { value: pick(expect.value, ['speak', 'silent'] as const), reason: expect.reason },
    speakNecessity: { value: pick(necessity.value, [0, 1, 2] as const), reason: necessity.reason },
    missed: { value: pick(missed.value, [0, 1] as const), reason: missed.reason },
    needsUser: { value: parseNeedsUser(needsUser.value), reason: needsUser.reason },
    verifyBeforeAssert: { value: pick(verify.value, [0, 1, 'NA'] as const), reason: verify.reason },
    concision: { value: pick(concision.value, [0, 1, 2, 'NA'] as const), reason: concision.reason },
  };
  return { verdict, parseError: null, unsureFields: unsureFieldsOf(verdict) };
}

// ---------- 批量评审 ----------

export interface JudgeSample {
  id: string;
  key: string;
  turn: InboundTurn;
  history: InboundTurn[];
}

export interface JudgeCallResult {
  text: string;
  cost: number;
  model: string | null;
  latencyMs: number;
}

export type JudgeCall = (request: { system: string; user: string }) => Promise<JudgeCallResult>;

export interface JudgeRow {
  runId: string;
  id: string;
  key: string;
  status: 'provisional';
  rubric: string;
  verdict: JudgeVerdict;
  unsureFields: JudgeField[];
  /** 任一项 unsure 即进「待人工」，不默认归为对或错 */
  needsHuman: boolean;
  parseError: string | null;
  callError: string | null;
  model: string | null;
  cost: number;
  latencyMs: number;
}

export interface JudgeRunSummary {
  rows: JudgeRow[];
  skipped: { id: string; reason: string }[];
  cost: number;
  stoppedBy: string | null;
}

/** 预算超限、local-only、模型配置缺失：后续样本也必然失败，停下不再调用。 */
function isFatalStop(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const names = ['BudgetExceeded', 'LocalOnlyRefused', 'ModelConfigError'];
  return (
    names.includes(error.name) ||
    names.includes(error.constructor?.name ?? '') ||
    /local[-_ ]?only|LOCAL_ONLY/i.test(error.message)
  );
}

export async function judgeSamples(
  samples: readonly JudgeSample[],
  call: JudgeCall,
  options: { runId: string; rubric: string; concurrency?: number; onRow?: (row: JudgeRow) => void }
): Promise<JudgeRunSummary> {
  const rows: JudgeRow[] = [];
  const skipped: { id: string; reason: string }[] = [];
  let stoppedBy: string | null = null;
  let cursor = 0;
  const system = judgeSystemPrompt();

  const worker = async (): Promise<void> => {
    while (cursor < samples.length) {
      const sample = samples[cursor];
      cursor += 1;
      if (stoppedBy) {
        skipped.push({ id: sample.id, reason: stoppedBy });
        continue;
      }
      let parsed: ParsedJudgement;
      let callError: string | null = null;
      let result: JudgeCallResult | null = null;
      try {
        result = await call({ system, user: buildJudgeInput(sample.turn, sample.history) });
        parsed = parseJudgeOutput(result.text);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (isFatalStop(error)) {
          stoppedBy = message;
          skipped.push({ id: sample.id, reason: message });
          continue;
        }
        callError = message;
        parsed = {
          verdict: allUnsureVerdict('评审调用失败'),
          parseError: null,
          unsureFields: [...JUDGE_FIELDS],
        };
      }
      const row: JudgeRow = {
        runId: options.runId,
        id: sample.id,
        key: sample.key,
        status: 'provisional',
        rubric: options.rubric,
        verdict: parsed.verdict,
        unsureFields: parsed.unsureFields,
        needsHuman: parsed.unsureFields.length > 0,
        parseError: parsed.parseError,
        callError,
        model: result?.model ?? null,
        cost: result?.cost ?? 0,
        latencyMs: result?.latencyMs ?? 0,
      };
      rows.push(row);
      options.onRow?.(row);
    }
  };

  const concurrency = Math.max(1, Math.min(options.concurrency ?? 3, samples.length || 1));
  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  const order = new Map(samples.map((sample, index) => [sample.id, index]));
  rows.sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
  return { rows, skipped, cost: rows.reduce((sum, row) => sum + row.cost, 0), stoppedBy };
}

/** 从助手消息里取纯文本（兼容 pi-ai AssistantMessage 与纯字符串）。 */
export function assistantText(message: unknown): string {
  if (typeof message === 'string') return message;
  const record = asRecord(message);
  if (!record) return '';
  const content = record.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => {
      const item = asRecord(part);
      return item && item.type === 'text' && typeof item.text === 'string' ? item.text : '';
    })
    .join('');
}
