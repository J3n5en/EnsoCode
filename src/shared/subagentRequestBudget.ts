/**
 * 子代理单次 Run 的模型请求软预算（设置项 subagentRequestBudget）。
 * 只数这次 Run 里子代理自己发出的模型请求；收到新消息开新 Run 就重新计数。0 表示关闭。
 */
export const DEFAULT_SUBAGENT_REQUEST_BUDGET = 200;

/** 协议与类型声明用：非负整数，0 = 不计额度；其他值返回 null。 */
export function parseSubagentRequestBudget(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) return null;
  return value;
}

/** 设置里的值：脏值回落默认，不降级成关闭。 */
export function normalizeSubagentRequestBudget(value: unknown): number {
  return parseSubagentRequestBudget(value) ?? DEFAULT_SUBAGENT_REQUEST_BUDGET;
}

/**
 * 一次 Run 实际生效的额度：全局 0 关闭一切；否则子代理类型声明了合法值就用它，没声明用全局值。
 */
export function effectiveSubagentRequestBudget(globalValue: unknown, declared?: unknown): number {
  const global = normalizeSubagentRequestBudget(globalValue);
  if (global <= 0) return 0;
  return parseSubagentRequestBudget(declared) ?? global;
}
