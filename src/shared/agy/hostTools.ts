import { agyToolTokens, fitAgyTools, sanitizeAgyToolSchema } from './toolBudget';

/**
 * agy 自带读写、命令、搜索、联网工具；Enso 只把它没有的工具挂到 Host MCP 上。
 * codemode / tool_search / 后台任务 / 探后折叠是 Enso 自己 harness 的工具，对 agy 没有意义。
 * recall / turn_discard / turn_recall 只作用于 pi 的上下文（连续记忆的压缩观察、本轮出入上下文），
 * agy 自己持有对话上下文，pi 那份上下文不进 agy，调了也改变不了 agy 看到的东西。
 */
const NOT_EXPOSED_ALWAYS = new Set([
  'tool_search',
  'explore_mark',
  'explore_fold',
  'recall',
  'turn_discard',
  'turn_recall',
]);

const NOT_EXPOSED_NATIVE_MODE = new Set([
  'codemode',
  'read',
  'write',
  'edit',
  'apply_patch',
  'bash',
  'grep',
  'find',
  'ls',
  'web_search',
  'web_search_exa',
  'web_fetch',
  'task_output',
  'task_stop',
  'task_settle',
]);

/**
 * agy 对 ACP 注入的 MCP 工具有一个声明预算：只启用放得下的那部分，其余既不直调也不能经
 * call_mcp_tool 转调（报 `tool <x> is not enabled for server enso`）。ACP 注入的服务器没有原生懒加载
 * （agy 的 tools.eager / force_all_tools_eager 只在它自己的 mcp_config.json 里），所以 Enso 只把核心
 * 工具直接挂出去，其余走 enso_tool_search / enso_tool_call。这里的预算只是核心工具的安全网。
 * agy 1.5.18 实测（tools/list 条目 JSON 字节）：
 * - 21 个工具、36,907 B 全部启用，再加一个 1,837 B 的就不启用（Gemini 默认模型）；
 * - 45 个工具、39,839 B 启用，两个 6 KB 的被挤掉（Gemini 4 Hydrogen）；
 * - 43 个工具、39,047 B 启用，篇幅在参数 description 里也照算（Claude Sonnet 4.6）；
 * - 预算在服务器间共享：enso 占满时，第二个 ACP 注入的 30 KB 服务器 0 个启用，用户 agy 配置里的
 *   browse 也不能直调；server 上的额外字段、工具 `_meta` 提示都换不来懒加载。
 * 等大的工具里挑谁看不出规律，大工具先被挤掉。看着是按 token 或篇幅计、不按字节精确卡；
 * 取 30,000 B，比实测下限低约 19%，并给用户自己配置的 MCP 服务器留点余地。
 */
export const AGY_HOST_MCP_BUDGET_BYTES = 30_000;
/**
 * 真实用户机器往往装有数十个全局 Skill、GEMINI.md 以及 cua-driver / browse 等自有 MCP（共享 agy 的 20,000 token 定制池）。
 * 默认预算下把 enso 直挂工具描述二分拟合到 14 KB（~4,600 tokens），留出 >15,000 tokens 余量，防止 subagent 等大工具被 agy 静默踢掉。
 */
export const AGY_EAGER_FIT_TARGET_BYTES = 14_000;
/** agy 超预算时按单工具体积从大到小剔除：把 subagent 单体控制在 1.5 KB 以内，避免成为首个被踢目标 */
const SUBAGENT_MAX_EAGER_BYTES = 1_500;

/**
 * 秘书最常用、篇幅又小的 op。懒加载时每个都得先 enso_tool_search 查 schema：多一次 agy 安全预审（MCP 工具
 * 不在 agy_tool_safety 白名单里），再多一次带全量上下文的主模型请求。本机 2 天 agy 秘书会话实测：
 * silence_turn 70 次、cleanup_apply/list 65 次、session_list/archive/read 49 次、result_mark_done 6 次，
 * 55 次 enso_tool_search 里 49 次出在秘书会话。这几个直挂共约 8.6 KB。
 * session_create（4.7 KB）、session_send（3.5 KB）篇幅大，每轮都带的成本不一定抵得过省下的查询，仍走懒加载。
 */
const SECRETARY_HOT = [
  'silence_turn',
  'cleanup_apply',
  'cleanup_list',
  'session_list',
  'session_archive',
  'session_read',
  'result_mark_done',
];

/**
 * agy 直接看到的 Enso 核心工具，越靠前越优先，同一档按会话工具表原顺序。
 * 其余（插件、接管的 MCP、内置浏览器、ImageGen…）都走懒加载：只挂 enso_tool_search / enso_tool_call，
 * agy 先查再调。agy 1.5.18 对 ACP 注入的服务器一律 eager，不给原生懒加载（见 PR 说明）。
 */
const TAKEOVER_CODING_CORE: ReadonlyArray<string> = [
  'read',
  'edit',
  'write',
  'apply_patch',
  'bash',
  'grep',
  'find',
  'ls',
  'web_search',
  'web_search_exa',
  'web_fetch',
  'task_output',
  'task_stop',
  'task_settle',
];

const CORE_BASE: ReadonlyArray<string | RegExp> = [
  'subagent',
  'workflow',
  'ask_user',
  ...SECRETARY_HOT,
  'todo',
  /^goal_/,
  'remind_me',
  /^reminder_/,
  /^memory_/,
  'session_search',
  'transcript_list',
  'transcript_read',
  'image_view',
  'computer',
];

const TAKEOVER_CORE: ReadonlyArray<string | RegExp> = [
  'subagent',
  'workflow',
  'ask_user',
  'artifact',
  'codemode',
  ...TAKEOVER_CODING_CORE,
  ...SECRETARY_HOT,
  'todo',
  /^memory_/,
];

export const ENSO_TOOL_SEARCH = 'enso_tool_search';
export const ENSO_TOOL_CALL = 'enso_tool_call';
const META_TOOLS = new Set([ENSO_TOOL_SEARCH, ENSO_TOOL_CALL]);

function coreRank(name: string, takeoverTools: boolean): number {
  const table = takeoverTools ? TAKEOVER_CORE : CORE_BASE;
  return table.findIndex((entry) =>
    typeof entry === 'string' ? entry === name : entry.test(name)
  );
}

export interface ExposableTool {
  name: string;
  description?: string;
  parameters?: unknown;
}

export interface HostMcpToolEntry {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface AgyHostToolSet {
  /** tools/list 里的工具：核心工具，有懒加载工具时再加两个元工具。顺序就是 tools/list 顺序 */
  eager: HostMcpToolEntry[];
  /** 经 enso_tool_search / enso_tool_call 才够得着的工具 */
  lazy: HostMcpToolEntry[];
}

export function exposedToAgy(name: string, takeoverTools = false): boolean {
  if (NOT_EXPOSED_ALWAYS.has(name) || META_TOOLS.has(name)) return false;
  if (!takeoverTools && NOT_EXPOSED_NATIVE_MODE.has(name)) return false;
  return true;
}

const encoder = new TextEncoder();

/** 这个工具在 tools/list 响应里占多少字节（UTF-8） */
export function hostMcpToolBytes(tool: HostMcpToolEntry): number {
  return encoder.encode(JSON.stringify(tool)).byteLength;
}

const META_ENTRIES: HostMcpToolEntry[] = [
  {
    name: ENSO_TOOL_SEARCH,
    description:
      'Find EnsoCode tools that are not listed directly: plugin tools (chat apps, GitHub, scheduling, swarms…) and MCP servers EnsoCode connects to. Without a query, lists every such tool with a one-line description. With a query (words, or an exact tool name), returns the matching tools with their full input schema. Then call one with enso_tool_call.',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Words to match against tool names and descriptions, or an exact tool name',
        },
      },
    },
  },
  {
    name: ENSO_TOOL_CALL,
    description:
      "Call an EnsoCode tool found with enso_tool_search. Pass its exact name, and its arguments as an object matching that tool's input schema.",
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Exact tool name from enso_tool_search' },
        arguments: { type: 'object', description: 'Arguments for that tool' },
      },
      required: ['name'],
    },
  },
];

const MUST_KEEP_EAGER = new Set(['subagent', 'workflow', 'ask_user']);

/**
 * 分出 agy 直接看到的核心工具和懒加载的其余工具。工具描述原样给，不加任何「你运行在…」之类的说明。
 * 预算是安全网：核心工具按优先级放进预算（先给两个元工具留位），放不下的转懒加载，不会凭空消失。
 * 参数 schema 统一经过 sanitizeAgyToolSchema 清洗，避免 $ref / 无 items 数组 / 非 RE2 正则导致 400。
 */
export interface AgyHostToolsOptions {
  takeoverTools?: boolean;
}

export function agyHostTools(
  tools: readonly ExposableTool[],
  budget = AGY_HOST_MCP_BUDGET_BYTES,
  options?: AgyHostToolsOptions
): AgyHostToolSet {
  const takeoverTools = options?.takeoverTools === true;
  const seen = new Set<string>();
  const candidates: HostMcpToolEntry[] = [];
  for (const tool of tools) {
    if (!tool?.name || !exposedToAgy(tool.name, takeoverTools) || seen.has(tool.name)) continue;
    seen.add(tool.name);
    const schema =
      tool.parameters && typeof tool.parameters === 'object' && !Array.isArray(tool.parameters)
        ? sanitizeAgyToolSchema(tool.parameters)
        : { type: 'object' };
    candidates.push({
      name: tool.name,
      description: tool.description ?? '',
      // 和 hostMcp 的 tools/list 同形，量出来的就是发出去的
      inputSchema: schema,
    });
  }
  const coreEntries = candidates
    .map((tool, index) => ({ tool, index, rank: coreRank(tool.name, takeoverTools) }))
    .filter((entry) => entry.rank >= 0)
    .sort((a, b) => a.rank - b.rank || a.index - b.index);
  const meta = META_ENTRIES.reduce((sum, tool) => sum + hostMcpToolBytes(tool), 0);

  // 接管模式下有近二十个核心+编码工具同台：对 subagent 先压到 <= 1.5 KB，并在总体积超预算时整体走 fitAgyTools 二分压缩描述
  let fittedCore = coreEntries.map((entry) => {
    const tool = entry.tool;
    if (
      takeoverTools &&
      tool.name === 'subagent' &&
      hostMcpToolBytes(tool) > SUBAGENT_MAX_EAGER_BYTES
    ) {
      const [compactSubagent] = fitAgyTools([tool], Math.floor(SUBAGENT_MAX_EAGER_BYTES / 3));
      if (compactSubagent) return compactSubagent;
    }
    return tool;
  });

  if (takeoverTools && budget > meta && Number.isFinite(budget)) {
    const targetBytes = budget === AGY_HOST_MCP_BUDGET_BYTES ? AGY_EAGER_FIT_TARGET_BYTES : budget;
    const rawCoreBytes = fittedCore.reduce((sum, tool) => sum + hostMcpToolBytes(tool), 0);
    if (targetBytes > meta && rawCoreBytes + meta > targetBytes) {
      const roomTokens = Math.max(1, Math.floor((targetBytes - meta) / 3));
      fittedCore = fitAgyTools(fittedCore, roomTokens);
    }
  }

  const eager: HostMcpToolEntry[] = [];
  const eagerSources = new Set<HostMcpToolEntry>();
  let used = meta;
  for (let i = 0; i < fittedCore.length; i += 1) {
    const sourceTool = coreEntries[i]!.tool;
    let candidate = fittedCore[i]!;
    let size = hostMcpToolBytes(candidate);
    // 若高优 subagent 单工具因挂载了超多模型枚举独自撑爆预算（eager 为空），二分裁剪描述保住直挂
    if (
      eager.length === 0 &&
      used + size > budget &&
      MUST_KEEP_EAGER.has(candidate.name) &&
      budget > used
    ) {
      const roomTokens = Math.floor((budget - used) / 3);
      const [fitted] = fitAgyTools([candidate], Math.max(1, roomTokens));
      if (fitted && agyToolTokens(JSON.stringify(fitted)) <= roomTokens) {
        const fittedBytes = hostMcpToolBytes(fitted);
        if (used + fittedBytes <= budget) {
          candidate = fitted;
          size = fittedBytes;
        }
      }
    }
    if (used + size > budget) continue;
    used += size;
    eager.push(candidate);
    eagerSources.add(sourceTool);
  }
  const lazy = candidates.filter((tool) => !eagerSources.has(tool));
  if (lazy.length > 0 && meta <= budget) {
    eager.push(...META_ENTRIES.map((tool) => structuredClone(tool)));
  }
  return { eager, lazy };
}

const ONE_LINE = 140;
const SEARCH_LIMIT = 10;

function oneLine(text: string): string {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length <= ONE_LINE ? line : `${line.slice(0, ONE_LINE - 1)}…`;
}

/**
 * enso_tool_search 的结果文字：
 * - 无 query 列所有懒加载工具名字 + 一行描述；
 * - 有 query 时同时检索 lazy 与 eagerFallback（排除元工具本身）：若某直挂工具因用户全局定制项挤满 agy 20K 预算被踢掉，
 *   模型搜名字仍能拿到 schema 并经 enso_tool_call 兜底执行，绝不死锁。
 */
export function searchLazyTools(
  lazy: readonly HostMcpToolEntry[],
  query: unknown,
  eagerFallback: readonly HostMcpToolEntry[] = []
): string {
  const text = typeof query === 'string' ? query.trim() : '';
  if (!text) {
    if (lazy.length === 0) return 'No other EnsoCode tools are available.';
    return [
      `${lazy.length} EnsoCode tools. Search a name or words to get the input schema, then call it with ${ENSO_TOOL_CALL}.`,
      ...lazy.map((tool) => `- ${tool.name}: ${oneLine(tool.description)}`),
    ].join('\n');
  }
  const needle = text.toLowerCase();
  const words = needle.split(/[\s,]+/).filter(Boolean);
  const scoreList = (list: readonly HostMcpToolEntry[], nameOnly: boolean) =>
    list
      .map((tool, index) => {
        const name = tool.name.toLowerCase();
        const description = tool.description.toLowerCase();
        let score = name === needle || words.includes(name) ? 100 : 0;
        for (const word of words) {
          if (name.includes(word)) score += 3;
          else if (!nameOnly && description.includes(word)) score += 1;
        }
        return { tool, index, score };
      })
      .filter((entry) => entry.score > 0);

  const lazyHits = scoreList(lazy, false);
  // 仅当查询词命中某个 eager 工具名（例如模型搜 "subagent" 找被预算挤掉的工具）或 lazy 无任何命中时，才并入 eager 兜底结果
  const eagerPool = eagerFallback.filter((tool) => !META_TOOLS.has(tool.name));
  const eagerHits = scoreList(eagerPool, lazyHits.length > 0).map((entry) => ({
    ...entry,
    index: lazy.length + entry.index,
  }));
  const scored = [...lazyHits, ...eagerHits]
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .slice(0, SEARCH_LIMIT)
    .map((entry) => entry.tool);
  if (scored.length === 0) {
    return `No EnsoCode tool matches "${text}". Call ${ENSO_TOOL_SEARCH} without a query to list them all.`;
  }
  return JSON.stringify(scored, null, 1);
}

/**
 * enso_tool_call 的参数：`{ name, arguments }`。arguments 缺省为 `{}`；模型把它写成 JSON 字符串时先解开，
 * 在工具自己的参数校验之前归一化。
 */
export function lazyCallOf(
  args: Record<string, unknown>
): { name: string; arguments: Record<string, unknown> } | { error: string } {
  const name = typeof args.name === 'string' ? args.name.trim() : '';
  if (!name) return { error: `${ENSO_TOOL_CALL} needs the exact tool name in "name".` };
  let value: unknown = args.arguments ?? {};
  if (typeof value === 'string') {
    try {
      value = value.trim() ? JSON.parse(value) : {};
    } catch {
      return { error: `"arguments" for ${name} must be a JSON object.` };
    }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { error: `"arguments" for ${name} must be a JSON object.` };
  }
  return { name, arguments: value as Record<string, unknown> };
}

/** pi 工具结果 → MCP content：文字和图片照传，其余块丢掉。 */
export function mcpContent(content: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(content)) return [];
  const out: Array<Record<string, unknown>> = [];
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    const row = block as { type?: unknown; text?: unknown; data?: unknown; mimeType?: unknown };
    if (row.type === 'text' && typeof row.text === 'string') {
      out.push({ type: 'text', text: row.text });
    } else if (row.type === 'image' && typeof row.data === 'string') {
      out.push({
        type: 'image',
        data: row.data,
        mimeType: typeof row.mimeType === 'string' ? row.mimeType : 'image/png',
      });
    }
  }
  return out;
}

/** agy 给我们自己 MCP 工具的卡片名：`mcp_enso_<tool>`。Enso 自己画卡，这张丢掉。 */
export function isEnsoMcpCardName(name: string, server = 'enso'): boolean {
  return name.startsWith(`mcp_${server}_`);
}

const PROXIED_TITLE = /^MCP Tool (?<tool>[A-Za-z0-9_-]+)\??$/;
const CALL_MCP_TOOL_TITLE = /^Run(?:ning)? call_mcp_tool\??$/;
const SAFE_MCP_IDENT = /^[A-Za-z0-9_-]+$/;

function plainRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export interface ProxiedMcpCall {
  server: string;
  tool: string;
  arguments: Record<string, unknown>;
}

/**
 * 识别 agy 内置 `call_mcp_tool({ ServerName, ToolName, Arguments })` 代理调用（含 agy 1.5.12+ 预算溢出回退与 1.5.26+ 懒加载）。
 * 注意 agy 会把 `call_mcp_tool` 标为 `kind: "execute"`，必须通过无 `CommandLine` 且具备合法 `ServerName`/`ToolName` 区分于 shell 命令。
 */
export function extractProxiedMcpCall(call: {
  name?: string;
  title?: string;
  rawInput?: unknown;
}): ProxiedMcpCall | undefined {
  if (call.name !== undefined && call.name !== 'call_mcp_tool') return undefined;
  const raw = plainRecord(call.rawInput);
  if (!raw || typeof raw.CommandLine === 'string' || typeof raw.command === 'string') {
    return undefined;
  }
  const server = typeof raw.ServerName === 'string' ? raw.ServerName.trim() : '';
  const tool = typeof raw.ToolName === 'string' ? raw.ToolName.trim() : '';
  if (!SAFE_MCP_IDENT.test(server) || !SAFE_MCP_IDENT.test(tool)) return undefined;

  const trimmedTitle = call.title?.trim() ?? '';
  const titledTool = PROXIED_TITLE.exec(trimmedTitle)?.groups?.tool;
  if (titledTool !== undefined) {
    if (titledTool !== tool) return undefined;
  } else if (call.name !== 'call_mcp_tool' && !CALL_MCP_TOOL_TITLE.test(trimmedTitle)) {
    return undefined;
  }
  if (
    call.name === 'call_mcp_tool' &&
    trimmedTitle !== '' &&
    titledTool === undefined &&
    !CALL_MCP_TOOL_TITLE.test(trimmedTitle)
  ) {
    return undefined;
  }

  const innerArgs = plainRecord(raw.Arguments) ?? {};
  return { server, tool, arguments: innerArgs };
}

/**
 * agy 经 `call_mcp_tool` 转调的我们自己的工具（对齐 t3code AntigravityAcpSupport）：
 * 返回目标工具名（若转调的是 `enso_tool_call` 且参数里指名了具体 Enso 工具，仍返回 `enso_tool_call` 供白名单识别），不是则 undefined。
 */
export function ensoProxiedTool(
  call: { name?: string; title?: string; rawInput?: unknown },
  server = 'enso'
): string | undefined {
  const proxied = extractProxiedMcpCall(call);
  return proxied?.server === server ? proxied.tool : undefined;
}

function unwrapQuotedKey(key: string): string {
  if (key.length >= 2 && key.startsWith('"') && key.endsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(key);
      if (typeof parsed === 'string') return parsed;
    } catch {
      // keep original key
    }
  }
  return key;
}

function unwrapQuotedKeysDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(unwrapQuotedKeysDeep);
  const obj = plainRecord(value);
  if (!obj) return value;
  const entries = Object.entries(obj).map(
    ([key, entry]) => [key, unwrapQuotedKeysDeep(entry)] as const
  );
  const unwrapped = entries.map(([key, entry]) => [unwrapQuotedKey(key), entry] as const);
  // 若解包后发生键名冲突则保留原键名，防止静默覆盖丢值（对齐 t3code antigravityToolCall.ts）
  const uniqueCount = new Set(unwrapped.map(([key]) => key)).size;
  return Object.fromEntries(uniqueCount === entries.length ? unwrapped : entries);
}

export function schemaDeclaresProperty(
  inputSchema: Record<string, unknown> | undefined,
  propName: string
): boolean {
  const props = plainRecord(inputSchema?.properties);
  return Boolean(props && Object.hasOwn(props, propName));
}

/**
 * 清洗 agy 发往 Host MCP 的工具参数：
 * 1. 递归解包 agy 偶发包裹的双层 JSON 引号键名（如 `"\"a@b\""` → `"a@b"`）；
 * 2. 剥离 agy 私自注入的顶层 `toolSummary`（除非目标工具自身 inputSchema 显式声明了 `toolSummary`），防止破坏严格 schema 校验。
 */
export function sanitizeAgyMcpCallArgs(
  rawArgs: unknown,
  inputSchema?: Record<string, unknown>
): Record<string, unknown> {
  const unwrapped = plainRecord(unwrapQuotedKeysDeep(rawArgs)) ?? {};
  if ('toolSummary' in unwrapped && !schemaDeclaresProperty(inputSchema, 'toolSummary')) {
    const { toolSummary: _summary, ...rest } = unwrapped;
    return rest;
  }
  return unwrapped;
}
