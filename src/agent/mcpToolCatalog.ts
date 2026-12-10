import type { ToolDefinition, ToolInfo } from '@earendil-works/pi-coding-agent';

export const TOOL_SEARCH_TOOL_NAME = 'tool_search';
export const CALL_TOOL_NAME = 'call_tool';
export const DEFAULT_TOOL_SEARCH_LIMIT = 8;
export const MAX_TOOL_SEARCH_LIMIT = 32;

const encoder = new TextEncoder();
const wordSegmenter = new Intl.Segmenter(undefined, { granularity: 'word' });

const STOP_WORDS = new Set([
  'a',
  'an',
  'and',
  'are',
  'as',
  'at',
  'be',
  'by',
  'for',
  'from',
  'in',
  'is',
  'it',
  'of',
  'on',
  'or',
  'that',
  'the',
  'this',
  'to',
  'with',
]);

const NAME_WEIGHT = 3;
const NAMESPACE_WEIGHT = 0.5;
const BM25_K1 = 1.2;
const BM25_B = 0.75;

export interface CatalogToolInfo {
  name: string;
  description: string;
  parameters?: unknown;
  exposure?: ToolInfo['exposure'];
  namespace?: ToolInfo['namespace'];
}

export interface ToolSearchMatch {
  name: string;
  description: string;
  parameters: unknown;
  score: number;
}

export interface ToolSchemaSizeEntry {
  name: string;
  bytes: number;
}

export interface ToolSchemaBudgetReport {
  totalBytes: number;
  entries: ToolSchemaSizeEntry[];
}

export interface McpCatalogToolsDeps {
  getTools: () => readonly CatalogToolInfo[];
  forbiddenTools?: ReadonlySet<string>;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function parseJson(value: string): unknown {
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return undefined;
  }
}

/** 只有按需暴露（deferred / codemode）的工具才属于 tool_search + call_tool 的代理域 */
export function isDeferredToolExposure(exposure: unknown): boolean {
  return exposure === 'deferred' || exposure === 'codemode';
}

function stem(term: string): string {
  if (term.length > 4 && term.endsWith('ies')) return `${term.slice(0, -3)}y`;
  if (term.length > 4 && /(ches|shes|sses|xes|zes)$/.test(term)) return term.slice(0, -2);
  if (term.length > 3 && term.endsWith('s') && !term.endsWith('ss')) return term.slice(0, -1);
  return term;
}

function tokenize(text: string): string[] {
  const normalized = text
    .normalize('NFC')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ');
  const words = /^[a-z0-9 ]*$/.test(normalized)
    ? normalized.split(' ')
    : Array.from(wordSegmenter.segment(normalized), (segment) =>
        segment.isWordLike ? segment.segment : ''
      );
  return words
    .filter((word) => word.length > 0 && !STOP_WORDS.has(word))
    .map((word) => (/^[a-z0-9]+$/.test(word) ? stem(word) : word));
}

function normalizeIdentifier(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_$]/g, '_');
}

function isExactNameQuery(normalizedQuery: string, toolName: string): boolean {
  if (!normalizedQuery) return false;
  const normalized = normalizeIdentifier(toolName);
  return normalized === normalizedQuery || normalized.endsWith(`__${normalizedQuery}`);
}

function collectSchemaText(schema: unknown, parts: string[], seen: Set<unknown>): void {
  if (!isRecord(schema) || seen.has(schema)) return;
  seen.add(schema);
  if (typeof schema.description === 'string') parts.push(schema.description);
  if (isRecord(schema.properties)) {
    for (const [key, prop] of Object.entries(schema.properties)) {
      parts.push(key);
      collectSchemaText(prop, parts, seen);
    }
  }
  collectSchemaText(schema.items, parts, seen);
  for (const key of ['anyOf', 'oneOf', 'allOf'] as const) {
    const variants = schema[key];
    if (Array.isArray(variants)) {
      for (const variant of variants) collectSchemaText(variant, parts, seen);
    }
  }
}

interface IndexedTool {
  tool: CatalogToolInfo;
  index: number;
  nameTerms: Set<string>;
  localNameTerms: string[];
  textCounts: Map<string, number>;
  textLength: number;
  namespaceTerms: Set<string>;
}

function indexTool(tool: CatalogToolInfo, index: number): IndexedTool {
  const parts = [tool.description ?? ''];
  collectSchemaText(tool.parameters, parts, new Set());
  const textCounts = new Map<string, number>();
  for (const term of tokenize(parts.filter((part) => part.trim()).join(' '))) {
    textCounts.set(term, (textCounts.get(term) ?? 0) + 1);
  }
  const segments = tool.name.split('__');
  const namespaceText = tool.namespace
    ? [
        tool.namespace.name,
        tool.namespace.description ?? '',
        tool.namespace.instructions ?? '',
      ].join(' ')
    : '';
  return {
    tool,
    index,
    nameTerms: new Set(tokenize(tool.name)),
    localNameTerms: [...new Set(tokenize(segments[segments.length - 1] ?? ''))],
    textCounts,
    textLength: [...textCounts.values()].reduce((sum, count) => sum + count, 0),
    namespaceTerms: new Set(tokenize(namespaceText)),
  };
}

/**
 * 在按需工具目录中检索匹配项（不修改顶部 active tools）。
 * query === '*' 时按注册顺序列出前 limit 个候选工具。
 */
export function searchDeferredTools(
  tools: readonly CatalogToolInfo[],
  query: string,
  options?: { limit?: number; forbidden?: ReadonlySet<string> }
): { matches: ToolSearchMatch[]; totalCandidates: number } {
  const limit = Math.min(
    MAX_TOOL_SEARCH_LIMIT,
    Math.max(1, Math.trunc(options?.limit ?? DEFAULT_TOOL_SEARCH_LIMIT))
  );
  const forbidden = options?.forbidden;
  const candidates = tools.filter(
    (tool) =>
      isDeferredToolExposure(tool.exposure) &&
      tool.name !== TOOL_SEARCH_TOOL_NAME &&
      tool.name !== CALL_TOOL_NAME &&
      !forbidden?.has(tool.name)
  );
  const trimmed = query.trim();
  if (!trimmed || candidates.length === 0) {
    return { matches: [], totalCandidates: candidates.length };
  }
  if (trimmed === '*') {
    return {
      matches: candidates.slice(0, limit).map((tool) => ({
        name: tool.name,
        description: tool.description ?? '',
        parameters: tool.parameters ?? { type: 'object', properties: {} },
        score: 1,
      })),
      totalCandidates: candidates.length,
    };
  }
  const queryTerms = new Set(tokenize(trimmed));
  if (queryTerms.size === 0) {
    return { matches: [], totalCandidates: candidates.length };
  }
  const indexed = candidates.map(indexTool);
  const averageLength = indexed.reduce((sum, doc) => sum + doc.textLength, 0) / indexed.length || 1;
  const idf = new Map(
    [...queryTerms].map((term) => {
      const frequency = indexed.filter(
        (doc) => doc.nameTerms.has(term) || doc.textCounts.has(term) || doc.namespaceTerms.has(term)
      ).length;
      return [term, Math.log(1 + (indexed.length - frequency + 0.5) / (frequency + 0.5))];
    })
  );
  const fullNameBonus = [...idf.values()].reduce((sum, value) => sum + value, 0);
  const exactQuery = normalizeIdentifier(trimmed);
  const ranked: Array<{
    tool: CatalogToolInfo;
    index: number;
    score: number;
    covered: number;
    exact: boolean;
  }> = [];

  for (const doc of indexed) {
    const norm = BM25_K1 * (1 - BM25_B + (BM25_B * doc.textLength) / averageLength);
    let score = 0;
    let covered = 0;
    for (const term of queryTerms) {
      const count = doc.textCounts.get(term) ?? 0;
      const weight =
        (doc.nameTerms.has(term) ? NAME_WEIGHT : 0) +
        (doc.namespaceTerms.has(term) ? NAMESPACE_WEIGHT : 0) +
        (count * (BM25_K1 + 1)) / (count + norm);
      if (weight > 0) covered++;
      score += (idf.get(term) ?? 0) * weight;
    }
    const exact = isExactNameQuery(exactQuery, doc.tool.name);
    if (score === 0 && !exact) continue;
    if (doc.localNameTerms.length > 0 && doc.localNameTerms.every((term) => queryTerms.has(term))) {
      score += fullNameBonus;
    }
    ranked.push({ tool: doc.tool, index: doc.index, score, covered, exact });
  }

  ranked.sort(
    (a, b) =>
      Number(b.exact) - Number(a.exact) ||
      b.covered - a.covered ||
      b.score - a.score ||
      a.index - b.index
  );

  return {
    matches: ranked.slice(0, limit).map(({ tool, score }) => ({
      name: tool.name,
      description: tool.description ?? '',
      parameters: tool.parameters ?? { type: 'object', properties: {} },
      score,
    })),
    totalCandidates: candidates.length,
  };
}

/** 将搜索到的 deferred 工具定义格式化进当前 turn context，不改动顶部 tool schema */
export function formatToolSearchResult(
  query: string,
  matches: readonly ToolSearchMatch[],
  totalCandidates: number
): string {
  if (matches.length === 0) {
    if (totalCandidates === 0) {
      return 'No deferred tools are currently available.';
    }
    return `No matching deferred tools found for "${query.trim()}". Use query "*" to list available deferred tools.`;
  }
  const header =
    `Found ${matches.length} deferred tool${matches.length === 1 ? '' : 's'} ` +
    `(out of ${totalCandidates}). Top-level tool schemas remain unchanged. ` +
    `Invoke any matching tool via \`${CALL_TOOL_NAME}\` with \`{ "name": "<tool_name>", "arguments": { ... } }\`:`;
  const blocks = matches.map((match) => {
    const schema = JSON.stringify(match.parameters ?? { type: 'object', properties: {} });
    const desc = match.description.trim() || '(no description)';
    return `### ${match.name}\nDescription: ${desc}\nParameters schema:\n${schema}`;
  });
  return `${header}\n\n${blocks.join('\n\n')}`;
}

/** tool_search 入参归一化（在 schema 校验之前执行） */
export function prepareToolSearchArguments(raw: unknown): Record<string, unknown> {
  const source = typeof raw === 'string' ? parseJson(raw) : raw;
  if (!isRecord(source)) return {};
  const out: Record<string, unknown> = { ...source };
  if (typeof out.query === 'string') {
    out.query = out.query.trim();
  }
  if (out.limit === null || out.limit === '') {
    delete out.limit;
  } else if (typeof out.limit === 'string') {
    const parsed = Number(out.limit.trim());
    if (Number.isFinite(parsed) && parsed >= 1) {
      out.limit = Math.min(MAX_TOOL_SEARCH_LIMIT, Math.trunc(parsed));
    }
  } else if (typeof out.limit === 'number' && Number.isFinite(out.limit) && out.limit >= 1) {
    out.limit = Math.min(MAX_TOOL_SEARCH_LIMIT, Math.trunc(out.limit));
  }
  return out;
}

/** call_tool 入参归一化（在 schema 校验之前执行）：支持 args 别名与 JSON 字符串 arguments */
export function prepareCallToolArguments(raw: unknown): Record<string, unknown> {
  const source = typeof raw === 'string' ? parseJson(raw) : raw;
  if (!isRecord(source)) return {};
  const out: Record<string, unknown> = { ...source };
  if (typeof out.name === 'string') {
    out.name = out.name.trim();
  }
  if (out.arguments === undefined && out.args !== undefined) {
    out.arguments = out.args;
    delete out.args;
  }
  if (out.arguments === undefined || out.arguments === null) {
    out.arguments = {};
  } else if (typeof out.arguments === 'string') {
    const trimmed = out.arguments.trim();
    if (!trimmed) {
      out.arguments = {};
    } else {
      const parsed = parseJson(trimmed);
      if (isRecord(parsed)) out.arguments = parsed;
    }
  }
  return out;
}

function outcomeErrorText(content: unknown, fallback: string): string {
  if (!Array.isArray(content)) return fallback;
  const text = content
    .filter(
      (part): part is { type: 'text'; text: string } =>
        isRecord(part) && part.type === 'text' && typeof part.text === 'string'
    )
    .map((part) => part.text.trim())
    .filter(Boolean)
    .join('\n');
  return text || fallback;
}

const TOOL_SEARCH_PARAMETERS = {
  type: 'object',
  properties: {
    query: {
      type: 'string',
      minLength: 1,
      description: 'Search query (keywords, exact tool name, or "*" to list deferred tools).',
    },
    limit: {
      type: 'integer',
      minimum: 1,
      maximum: MAX_TOOL_SEARCH_LIMIT,
      description: `Maximum number of matching tools to return (default ${DEFAULT_TOOL_SEARCH_LIMIT}).`,
    },
  },
  required: ['query'],
  additionalProperties: false,
} as unknown as ToolDefinition['parameters'];

const CALL_TOOL_PARAMETERS = {
  type: 'object',
  properties: {
    name: {
      type: 'string',
      minLength: 1,
      description: `Exact name of a deferred tool discovered via ${TOOL_SEARCH_TOOL_NAME}.`,
    },
    arguments: {
      type: 'object',
      additionalProperties: true,
      description: "Arguments object matching the target tool's input schema.",
    },
  },
  required: ['name'],
  additionalProperties: false,
} as unknown as ToolDefinition['parameters'];

/**
 * 创建缓存安全的 `tool_search` + `call_tool` 工具对：
 * - `tool_search` 仅在当前 turn context 返回匹配工具的完整参数 schema，不调用 `setActiveTools`
 * - `call_tool` 校验目标工具属于允许的 deferred 域后，经 `ctx.executeTool` 走完整校验与审批管线并还原结果/错误
 */
export function createMcpCatalogTools(deps: McpCatalogToolsDeps): [ToolDefinition, ToolDefinition] {
  const toolSearch: ToolDefinition = {
    name: TOOL_SEARCH_TOOL_NAME,
    label: 'Tool search',
    description:
      'Search deferred tools (such as on-demand MCP server tools) and return their parameter schemas in turn context without modifying top-level tool declarations. ' +
      `Then call a discovered tool with \`${CALL_TOOL_NAME}\`.`,
    promptSnippet: 'Search deferred tools and inspect their schemas before calling via call_tool',
    parameters: TOOL_SEARCH_PARAMETERS,
    exposure: 'model-only',
    reachesTools: () => 'all',
    prepareArguments: prepareToolSearchArguments as unknown as ToolDefinition['prepareArguments'],
    async execute(_toolCallId, rawParams) {
      const params = prepareToolSearchArguments(rawParams);
      const query = typeof params.query === 'string' ? params.query : '';
      if (!query) throw new Error('query must be a non-empty string');
      const limit =
        typeof params.limit === 'number' && Number.isInteger(params.limit) && params.limit > 0
          ? params.limit
          : DEFAULT_TOOL_SEARCH_LIMIT;
      const { matches, totalCandidates } = searchDeferredTools(deps.getTools(), query, {
        limit,
        forbidden: deps.forbiddenTools,
      });
      const text = formatToolSearchResult(query, matches, totalCandidates);
      return {
        content: [{ type: 'text', text }],
        details: {
          matches: matches.map((match) => match.name),
          totalCandidates,
        },
      };
    },
  };

  const callTool: ToolDefinition = {
    name: CALL_TOOL_NAME,
    label: 'Call tool',
    description:
      `Invoke a deferred tool discovered via \`${TOOL_SEARCH_TOOL_NAME}\` without mutating top-level tool schemas. ` +
      "Pass the exact tool name and an arguments object matching that tool's schema.",
    promptSnippet: 'Invoke a deferred tool discovered via tool_search',
    parameters: CALL_TOOL_PARAMETERS,
    exposure: 'model-only',
    reachesTools: (input) => (typeof input.name === 'string' && input.name ? [input.name] : 'all'),
    prepareArguments: prepareCallToolArguments as unknown as ToolDefinition['prepareArguments'],
    async execute(_toolCallId, rawParams, signal, onUpdate, ctx) {
      const params = prepareCallToolArguments(rawParams);
      const name = typeof params.name === 'string' ? params.name : '';
      if (!name) throw new Error('name must be a non-empty string');
      const args = params.arguments;
      if (!isRecord(args)) {
        throw new Error(`"arguments" for "${name}" must be a JSON object.`);
      }
      if (
        name === CALL_TOOL_NAME ||
        name === TOOL_SEARCH_TOOL_NAME ||
        deps.forbiddenTools?.has(name)
      ) {
        throw new Error(`Tool "${name}" cannot be called through ${CALL_TOOL_NAME}.`);
      }
      const target = deps.getTools().find((tool) => tool.name === name);
      if (!target) {
        throw new Error(
          `Unknown tool "${name}". Use ${TOOL_SEARCH_TOOL_NAME} to discover available deferred tools.`
        );
      }
      if (!isDeferredToolExposure(target.exposure)) {
        throw new Error(
          `Tool "${name}" is already available directly; call it directly instead of through ${CALL_TOOL_NAME}.`
        );
      }
      if (!ctx?.executeTool) {
        throw new Error(`${CALL_TOOL_NAME} runtime is unavailable in this execution context.`);
      }
      const outcome = await ctx.executeTool(name, args, { signal, onUpdate });
      if (outcome.isError) {
        throw new Error(outcomeErrorText(outcome.result.content, `Tool "${name}" failed.`));
      }
      return {
        content: outcome.result.content,
        details: {
          toolName: name,
          ...(outcome.result.details !== undefined ? { toolDetails: outcome.result.details } : {}),
        },
      };
    },
  };

  return [toolSearch, callTool];
}

/** 计算工具集合的序列化 JSON schema 字节大小（UTF-8），用于 Prompt Cache 预算防回归 */
export function measureToolSchemaBytes(
  tools: readonly { name: string; description?: string; parameters?: unknown }[]
): ToolSchemaBudgetReport {
  const entries: ToolSchemaSizeEntry[] = tools.map((tool) => {
    const payload = {
      name: tool.name,
      description: tool.description ?? '',
      parameters: tool.parameters ?? { type: 'object', properties: {} },
    };
    return {
      name: tool.name,
      bytes: encoder.encode(JSON.stringify(payload)).byteLength,
    };
  });
  return {
    totalBytes: entries.reduce((sum, entry) => sum + entry.bytes, 0),
    entries,
  };
}
