/**
 * 声明给模型的工具预算：每轮请求的 tools 数组（内置工具 + 直连 MCP 工具）条数与序列化字节。
 *
 * 依据：OpenAI 的 `tools` 上限是 128 条（Responses/Completions 都以 invalid_request_error /
 * array_above_max_length 拒绝更多），中转或网关常把这个 400 变成 server_error 或 0 token 的空流；
 * schema 体积没有文档上限，但体积越大越容易在上游被掐断（实测 195 KB 起断流）。
 * 条数是硬上限，字节数是安全网。
 *
 * 内置工具不能降级，所以预算按「全部声明工具」算：先扣内置，再按整台服务器降级 MCP。
 */

/** 与 /v1/responses 的 function tools 条目同形（用不着 execute） */
export interface DeclaredTool {
  name: string;
  description?: string;
  parameters?: unknown;
}

export interface DirectToolBudget {
  /** 声明给模型的工具条数上限（内置 + 直连 MCP） */
  maxTools: number;
  /** tools 数组序列化后的 UTF-8 字节上限（内置 + 直连 MCP） */
  maxBytes: number;
}

/** 128 = OpenAI 硬上限；150 KB（153,600 B）取实测安全区（178 KB 正常）与断流起点（195 KB）之间的余量 */
export const DEFAULT_DIRECT_TOOL_BUDGET: DirectToolBudget = {
  maxTools: 128,
  maxBytes: 153_600,
};

/** `ENSO_DIRECT_TOOL_BUDGET="96/120000"`（只写条数也认）：坏值整条回退默认，不做部分采信 */
export const DIRECT_TOOL_BUDGET_ENV = 'ENSO_DIRECT_TOOL_BUDGET';

/** 单台服务器工具数超过它就建议改按需加载（设置页标黄提示用） */
export const LARGE_MCP_TOOL_COUNT = 20;

const encoder = new TextEncoder();

/**
 * 这个工具在 tools 数组里占多少字节：量的是发出去的形状，不是估算。
 * 形状取 /v1/responses 的平铺条目（pi 的 openai-responses 序列化：{type,name,description,parameters,strict}）；
 * openai-completions 会多套一层 `function`，每个工具多约 26 字节，量级不影响判断。
 */
export function declaredToolBytes(tool: DeclaredTool): number {
  const entry = {
    type: 'function',
    name: tool.name,
    ...(tool.description ? { description: tool.description } : {}),
    parameters: tool.parameters ?? { type: 'object', properties: {} },
    strict: false,
  };
  return encoder.encode(JSON.stringify(entry)).byteLength;
}

export function declaredToolsBytes(tools: readonly DeclaredTool[]): number {
  return tools.reduce((sum, tool) => sum + declaredToolBytes(tool), 0);
}

export function budgetSizeLabel(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  return kb >= 100 ? `${Math.round(kb)} KB` : `${kb.toFixed(1)} KB`;
}

export function parseDirectToolBudget(value: string | undefined): DirectToolBudget {
  const text = (value ?? '').trim();
  if (!text) return DEFAULT_DIRECT_TOOL_BUDGET;
  const [rawTools, rawBytes] = text.split('/');
  const maxTools = Number(rawTools);
  if (!Number.isInteger(maxTools) || maxTools <= 0) return DEFAULT_DIRECT_TOOL_BUDGET;
  if (rawBytes === undefined || rawBytes.trim() === '') {
    return { maxTools, maxBytes: DEFAULT_DIRECT_TOOL_BUDGET.maxBytes };
  }
  const maxBytes = Number(rawBytes);
  if (!Number.isInteger(maxBytes) || maxBytes <= 0) return DEFAULT_DIRECT_TOOL_BUDGET;
  return { maxTools, maxBytes };
}

export function resolveDirectToolBudget(
  env: Readonly<Record<string, string | undefined>> | undefined = typeof process === 'undefined'
    ? undefined
    : process.env
): DirectToolBudget {
  return parseDirectToolBudget(env?.[DIRECT_TOOL_BUDGET_ENV]);
}

export interface BudgetedMcpServer<S> {
  server: S;
  tools: readonly DeclaredTool[];
}

export interface DirectToolBudgetPlan<S> {
  /** 保持直连的服务器（顺序同入参） */
  keep: BudgetedMcpServer<S>[];
  /** 整台降级为按需的服务器，按降级顺序（体积大的先走） */
  demoted: BudgetedMcpServer<S>[];
  /** 非 MCP 内置工具占用：不可降级，预算先扣它 */
  baseline: { tools: number; bytes: number };
  /** 降级前 / 后声明给模型的全部工具（内置 + MCP） */
  before: { tools: number; bytes: number };
  after: { tools: number; bytes: number };
}

function overBudget(totals: { tools: number; bytes: number }, budget: DirectToolBudget): boolean {
  return totals.tools > budget.maxTools || totals.bytes > budget.maxBytes;
}

/**
 * 按整台服务器降级：谁体积大先降谁，降到条数与字节都进预算为止。
 * 不拆单个工具——半台服务器的工具留一半，模型记不住哪些还能用，不如整台走按需加载。
 */
export function planDirectToolBudget<S>(input: {
  baselineTools: readonly DeclaredTool[];
  servers: readonly BudgetedMcpServer<S>[];
  budget?: DirectToolBudget;
}): DirectToolBudgetPlan<S> {
  const budget = input.budget ?? DEFAULT_DIRECT_TOOL_BUDGET;
  const baseline = {
    tools: input.baselineTools.length,
    bytes: declaredToolsBytes(input.baselineTools),
  };
  const grouped = input.servers.map((entry) => ({
    entry,
    bytes: declaredToolsBytes(entry.tools),
  }));
  const totalsOf = (groups: readonly (typeof grouped)[number][]) => ({
    tools: baseline.tools + groups.reduce((sum, group) => sum + group.entry.tools.length, 0),
    bytes: baseline.bytes + groups.reduce((sum, group) => sum + group.bytes, 0),
  });
  const before = totalsOf(grouped);
  const keep = [...grouped];
  const demoted: (typeof grouped)[number][] = [];
  const biggestFirst = [...grouped].sort(
    (a, b) =>
      b.bytes - a.bytes ||
      b.entry.tools.length - a.entry.tools.length ||
      serverName(a.entry.server).localeCompare(serverName(b.entry.server))
  );
  let current = before;
  for (const candidate of biggestFirst) {
    if (!overBudget(current, budget)) break;
    const index = keep.indexOf(candidate);
    if (index === -1) continue;
    keep.splice(index, 1);
    demoted.push(candidate);
    current = totalsOf(keep);
  }
  return {
    keep: keep.map((group) => group.entry),
    demoted: demoted.map((group) => group.entry),
    baseline,
    before,
    after: current,
  };
}

function serverName(server: unknown): string {
  const name = (server as { name?: unknown } | null)?.name;
  return typeof name === 'string' ? name : '';
}

export type BudgetTone = 'ok' | 'warn' | 'over';

/** 阈值颜色：≥80% 黄、超出红 */
export function budgetTone(used: number, max: number): BudgetTone {
  if (!(max > 0)) return 'ok';
  if (used > max) return 'over';
  return used >= max * 0.8 ? 'warn' : 'ok';
}

/** 这台服务器的工具数是否多到该按需加载 */
export function suggestsOnDemand(toolCount: number | null | undefined): boolean {
  return (toolCount ?? 0) > LARGE_MCP_TOOL_COUNT;
}
