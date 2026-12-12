import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import {
  type BudgetedMcpServer,
  budgetSizeLabel,
  type DeclaredTool,
  type DirectToolBudget,
  type DirectToolBudgetPlan,
  declaredToolsBytes,
  planDirectToolBudget,
  resolveDirectToolBudget,
} from '@shared/mcpToolBudget';
import { mcpNamespaceName } from './mcpNames';

export interface NamedServer {
  name: string;
}

/**
 * 把摊平的工具列表按服务器分组（toolsFor 一次返回所有服务器的工具）。
 * 归属认工具自带的 namespace，退路是工具名前缀 `mcp__<server>__`——降级必须整台走，认错服务器就是把
 * 另一台的工具撤掉。前缀取最长匹配：`mcp__a__b__x` 属于 a__b，不属于 a。
 */
export function groupMcpToolsByServer<S extends NamedServer>(
  servers: readonly S[],
  tools: readonly ToolDefinition[]
): BudgetedMcpServer<S>[] {
  const groups = new Map<string, ToolDefinition[]>(servers.map((server) => [server.name, []]));
  const unattributed: ToolDefinition[] = [];
  for (const tool of tools) {
    const namespace = (tool.namespace as { name?: unknown } | undefined)?.name;
    const owner =
      (typeof namespace === 'string'
        ? servers.find((server) => mcpNamespaceName(server.name) === namespace)
        : undefined) ?? longestPrefixOwner(servers, tool.name);
    if (owner) groups.get(owner.name)?.push(tool);
    else unattributed.push(tool);
  }
  const grouped = servers.map((server) => ({ server, tools: groups.get(server.name) ?? [] }));
  // 认不出来的工具挂在第一台服务器上：它们确实会声明出去，预算必须把它们算进去，
  // 否则一台都认不出时预算会误判成 0 个 MCP 工具
  const first = grouped[0];
  if (unattributed.length > 0 && first) first.tools = [...first.tools, ...unattributed];
  return grouped;
}

function longestPrefixOwner<S extends NamedServer>(
  servers: readonly S[],
  toolName: string
): S | undefined {
  let owner: S | undefined;
  let ownerLength = -1;
  for (const server of servers) {
    const prefix = `${mcpNamespaceName(server.name)}__`;
    if (toolName.startsWith(prefix) && prefix.length > ownerLength) {
      owner = server;
      ownerLength = prefix.length;
    }
  }
  return owner;
}

export interface DirectMcpBudgetOutcome<S, T extends DeclaredTool = DeclaredTool> {
  /** 保持直连的服务器 */
  keep: S[];
  /** 整台降级为按需的服务器 */
  demoted: S[];
  plan: DirectToolBudgetPlan<S>;
  /** 降级后应声明给模型的工具（已剔掉降级服务器的工具） */
  declaredTools: T[];
  /** 降级后仍声明给模型的 MCP 工具 */
  keepTools: ToolDefinition[];
  /** 一次性提示（没有降级时为 undefined） */
  notice?: string;
}

/**
 * 会话装配时的直连工具预算：把最终要声明的工具交给它，超预算就整台服务器降级。
 * `reach` 决定提示里教模型怎么用降级的工具（codemode 脚本或 tool_search）。
 */
export function applyDirectMcpBudget<S extends NamedServer, T extends DeclaredTool>(input: {
  /** 本次会话最终要声明的全部工具（内置 + 直连 MCP） */
  declaredTools: readonly T[];
  /** 其中来自 MCP 的那些（用于按服务器归账） */
  mcpTools: readonly ToolDefinition[];
  servers: readonly S[];
  reach: 'codemode' | 'tool_search';
  budget?: DirectToolBudget;
  env?: Readonly<Record<string, string | undefined>>;
}): DirectMcpBudgetOutcome<S, T> {
  const budget = input.budget ?? resolveDirectToolBudget(input.env);
  const mcpNames = new Set(input.mcpTools.map((tool) => tool.name));
  const baselineTools = input.declaredTools.filter((tool) => !mcpNames.has(tool.name));
  const plan = planDirectToolBudget({
    baselineTools,
    servers: groupMcpToolsByServer(input.servers, input.mcpTools),
    budget,
  });
  // 撤哪些工具只认预算里的归账，不再按名字另判一次：两处口径不一就会撤错或漏撤
  const droppedNames = new Set(
    plan.demoted.flatMap((entry) => entry.tools.map((tool) => tool.name))
  );
  const keepTools = input.mcpTools.filter((tool) => !droppedNames.has(tool.name));
  return {
    keep: plan.keep.map((entry) => entry.server),
    demoted: plan.demoted.map((entry) => entry.server),
    plan,
    declaredTools: input.declaredTools.filter((tool) => !droppedNames.has(tool.name)),
    keepTools,
    ...(plan.demoted.length > 0 ? { notice: mcpBudgetNotice(plan, input.reach, budget) } : {}),
  };
}

/**
 * 降级提示的 provider：本进程只挂一次；恢复出来的会话历史里已有同一段（上次进程挂过）就不再挂，
 * 否则 worker 每次重建会话都会在首个工具结果上再塞一遍。
 */
export function mcpBudgetNoticeOnce(
  notice: string,
  history: () => readonly unknown[]
): () => string[] {
  let taken = false;
  return () => {
    if (taken) return [];
    taken = true;
    return history().some((message) => messageMentions(message, notice)) ? [] : [notice];
  };
}

function messageMentions(message: unknown, text: string): boolean {
  const content = (message as { content?: unknown } | null)?.content;
  if (typeof content === 'string') return content.includes(text);
  if (!Array.isArray(content)) return false;
  return content.some((part) => {
    const partText = (part as { text?: unknown } | null)?.text;
    return typeof partText === 'string' && partText.includes(text);
  });
}

/** 降级提示：哪个服务器走了、为什么、怎么改回去。模型与用户看的是同一段话 */
export function mcpBudgetNotice<S extends NamedServer>(
  plan: DirectToolBudgetPlan<S>,
  reach: 'codemode' | 'tool_search',
  budget: DirectToolBudget
): string {
  const demoted = plan.demoted
    .map(
      (entry) =>
        `${entry.server.name} (${entry.tools.length} tools, ${budgetSizeLabel(
          declaredToolsBytes(entry.tools)
        )})`
    )
    .join(', ');
  const reachLine =
    reach === 'codemode'
      ? 'Reach their tools from `codemode` scripts (`searchTools(query, { namespace })`, `describeNamespace(name)`).'
      : 'Load their tools with `tool_search`, then call them directly.';
  return (
    `Direct tool budget exceeded: this session would declare ${plan.before.tools} tools / ` +
    `${budgetSizeLabel(plan.before.bytes)}, over the budget of ${budget.maxTools} tools / ` +
    `${budgetSizeLabel(budget.maxBytes)}. Providers refuse too many tools (OpenAI's hard limit is ` +
    `128) and can answer with server_error or an empty stream instead of an error. ` +
    `These MCP servers are loaded on demand instead of declared: ${demoted}. ${reachLine} ` +
    `To declare one directly again, set other servers to On demand in Settings → MCP Servers or ` +
    `raise the budget with ENSO_DIRECT_TOOL_BUDGET="${plan.before.tools}/${plan.before.bytes}" ` +
    `(this session's full set), then start a new conversation. ` +
    `Tools declared now: ${plan.after.tools} / ${budgetSizeLabel(plan.after.bytes)}.`
  );
}
