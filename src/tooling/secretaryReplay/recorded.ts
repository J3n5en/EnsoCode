import { createHash } from 'node:crypto';
import { isSecretaryOp, secretaryRequestKey } from '@shared/secretary/tools';
import type { InboundTurn, ToolCall } from '../secretaryAudit/types';

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/** 秘书 op 用宿主同款 secretaryRequestKey；其余工具用名字 + 键序无关参数的哈希 */
export function callKey(name: string, args: unknown): string {
  if (isSecretaryOp(name)) return secretaryRequestKey(name, args ?? {});
  const digest = createHash('sha256')
    .update(canonicalJson(args ?? {}))
    .digest('hex')
    .slice(0, 16);
  return `${name}:${digest}`;
}

export interface ReplayedResult {
  text: string;
  isError: boolean;
  source: 'exact' | 'fallback' | 'missing';
}

export const MISSING_RESULT_TEXT =
  '{"ok":false,"error":"replay: no recorded result for this tool"}';

function toolCallsOf(turn: InboundTurn): ToolCall[] {
  const calls: ToolCall[] = [];
  for (const step of turn.steps) if (step.type === 'tool') calls.push(step.call);
  return calls;
}

/**
 * 只读工具的录制回放：
 * - 命中：样本回合自己录到的同一请求（同 requestKey），多次同参调用按录制顺序依次返回；
 * - 退回：样本回合或此前回合里同名工具最近一次结果，记一次偏离；
 * - 都没有：返回 missing 错误结果，也记一次偏离。
 */
export class ToolReplayer {
  private readonly exact = new Map<string, ToolCall[]>();
  private readonly consumed = new Map<string, number>();
  private readonly latestByName = new Map<string, ToolCall>();
  deviations = 0;

  constructor(turn: InboundTurn, history: readonly InboundTurn[]) {
    for (const past of history)
      for (const call of toolCallsOf(past)) this.latestByName.set(call.name, call);
    for (const call of toolCallsOf(turn)) {
      const key = callKey(call.name, call.args);
      const list = this.exact.get(key) ?? [];
      list.push(call);
      this.exact.set(key, list);
      this.latestByName.set(call.name, call);
    }
  }

  lookup(name: string, args: unknown): ReplayedResult {
    const key = callKey(name, args);
    const list = this.exact.get(key);
    if (list && list.length > 0) {
      const index = this.consumed.get(key) ?? 0;
      const call = list[Math.min(index, list.length - 1)] as ToolCall;
      this.consumed.set(key, index + 1);
      return { text: call.resultText ?? '', isError: call.isError, source: 'exact' };
    }
    this.deviations += 1;
    const fallback = this.latestByName.get(name);
    if (fallback)
      return { text: fallback.resultText ?? '', isError: fallback.isError, source: 'fallback' };
    return { text: MISSING_RESULT_TEXT, isError: true, source: 'missing' };
  }
}

/** 副作用工具的桩：不执行，只回一个 ok 形状 */
export function stubResult(name: string): string {
  return JSON.stringify({ ok: true, stubbed: true, tool: name });
}
