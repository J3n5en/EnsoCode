const encoder = new TextEncoder();
const utf8Bytes = (text: string): number => encoder.encode(text).byteLength;

/** agy 内部按 ceil(UTF-8 bytes / 3) 估算定制与 MCP 工具 token 占用。 */
export function agyToolTokens(text: string): number {
  return Math.ceil(utf8Bytes(text) / 3);
}

/** `mcp_enso_` 占 9 个字符；agy 暴露给模型的函数名上限为 64 个字符。 */
export const AGY_FUNCTION_NAME_MAX = 64;
export const AGY_ENSO_PREFIX = 'mcp_enso_';
export const AGY_TOOL_NAME_MAX = AGY_FUNCTION_NAME_MAX - AGY_ENSO_PREFIX.length;

/** 默认 token 预算（约 30 KB UTF-8，给用户自身的 agy MCP 配置留足余量）。 */
export const AGY_DEFAULT_TOOL_TOKEN_BUDGET = 10_000;

export const MIN_DESCRIPTION_BYTES = 24;
const CONTRACT_WEIGHT = 11;
const TOOL_WEIGHT = 2.5;
const DECORATIVE_SCHEMA_KEYS = new Set(['$schema', 'title', 'examples']);
const SCHEMA_MAP_KEYS = new Set([
  'properties',
  '$defs',
  'definitions',
  'patternProperties',
  'dependentSchemas',
]);
const DROPPED_SCHEMA_KEYS = new Set([
  '$schema',
  '$id',
  '$comment',
  '$anchor',
  'deprecated',
  'readOnly',
  'writeOnly',
  'contentMediaType',
  'contentEncoding',
]);

// JS 正则中 Google RE2 不支持的语法：前后行断言 (?= (?! (?<= (?<! 与反向引用 \1..\9 / \k<name>
const NON_RE2_PATTERN = /\(\?(?:=|!|<=|<!)|\\[1-9]|\\k<[^>]+>/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** FNV-1a 64-bit（纯同步无 node:crypto 依赖，保证 shared 层可在 renderer / worker / server 任意运行） */
function fnv1aHex(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= code ^ (i & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
}

export interface ShortenedToolMap<T extends { name: string; description: string }> {
  tools: T[];
  /** agy 侧看到的短名 → Enso 侧真实工具原名 */
  toOriginal: ReadonlyMap<string, string>;
}

/** 将超过 55 字符的工具名缩短到 64 字符 `mcp_enso_<name>` 限制以内，并在描述开头注明原名。 */
export function shortenAgyToolNames<T extends { name: string; description: string }>(
  tools: readonly T[],
  maxLen = AGY_TOOL_NAME_MAX
): ShortenedToolMap<T> {
  const taken = new Set<string>();
  for (const tool of tools) {
    if (tool.name.length <= maxLen) taken.add(tool.name);
  }
  const toOriginal = new Map<string, string>();
  const mapped = tools.map((tool) => {
    if (tool.name.length <= maxLen) {
      toOriginal.set(tool.name, tool.name);
      return tool;
    }
    const digest = `${fnv1aHex(tool.name)}${fnv1aHex(`${tool.name}#2`)}`;
    let chosen = '';
    for (let hashLen = 8; hashLen <= 24; hashLen += 4) {
      const remain = maxLen - hashLen - 2;
      if (remain < 4) break;
      const head = Math.floor(remain / 3);
      const tail = remain - head;
      const candidate = `${tool.name.slice(0, head)}_${digest.slice(0, hashLen)}_${tool.name.slice(tool.name.length - tail)}`;
      if (!taken.has(candidate)) {
        chosen = candidate;
        break;
      }
    }
    if (!chosen) chosen = `${digest.slice(0, Math.min(maxLen, digest.length))}`;
    taken.add(chosen);
    toOriginal.set(chosen, tool.name);
    const note = `Original tool name: ${tool.name}.`;
    const description = tool.description ? `${note} ${tool.description}` : note;
    return { ...tool, name: chosen, description };
  });
  return { tools: mapped, toOriginal };
}

function resolveLocalRef(
  root: Record<string, unknown>,
  ref: string
): Record<string, unknown> | undefined {
  if (!ref.startsWith('#/')) return undefined;
  const parts = ref
    .slice(2)
    .split('/')
    .map((seg) => seg.replace(/~1/g, '/').replace(/~0/g, '~'));
  let cur: unknown = root;
  for (const part of parts) {
    if (!isRecord(cur) || !Object.hasOwn(cur, part)) return undefined;
    cur = cur[part];
  }
  return isRecord(cur) ? cur : undefined;
}

function summarizeVariant(branch: unknown): string {
  if (!isRecord(branch)) return 'unknown';
  if (branch.const !== undefined) return JSON.stringify(branch.const);
  if (Array.isArray(branch.enum))
    return `enum(${branch.enum.map((v) => JSON.stringify(v)).join('|')})`;
  const type = typeof branch.type === 'string' ? branch.type : '';
  if (isRecord(branch.properties)) {
    const keys = Object.keys(branch.properties);
    if (keys.length > 0) return `{${keys.slice(0, 8).join(', ')}${keys.length > 8 ? ', …' : ''}}`;
  }
  return type || 'any';
}

function appendHint(existing: unknown, hint: string): string {
  const base = typeof existing === 'string' ? existing.trim() : '';
  if (!base) return hint;
  if (base.includes(hint)) return base;
  return `${base} (${hint})`;
}

/**
 * 清洗并展开工具 JSON Schema，消除 agy / CloudCode 不兼容结构：
 * - 展开本地 `$ref`（`#/$defs/...`、`#/definitions/...`）与 `allOf`
 * - `const` 转为单元素 `enum`（空字符串 enum 剔除，防 Google Schema 400）
 * - `oneOf` 归一为 `anyOf`，复杂对象联合补充 `Variants:` 说明
 * - `type: 'array'` 缺失 `items` 时补 `items: {}`
 * - 非 RE2 兼容的 `pattern`（断言、反向引用）降级进 `description`
 * - 过滤未在显式 `properties` 中声明的悬空 `required` 字段
 */
export function sanitizeAgyToolSchema(rawSchema: unknown): Record<string, unknown> {
  if (!isRecord(rawSchema)) return { type: 'object' };
  const root = rawSchema;
  let refCount = 0;
  const MAX_REFS = 256;
  const MAX_DEPTH = 32;

  const cleanNode = (node: unknown, stack: readonly string[], depth: number): unknown => {
    if (Array.isArray(node)) {
      return node.map((item) => cleanNode(item, stack, depth + 1));
    }
    if (!isRecord(node) || depth > MAX_DEPTH) return node;

    let merged: Record<string, unknown> = { ...node };

    if (typeof merged.$ref === 'string' && !stack.includes(merged.$ref) && refCount < MAX_REFS) {
      const target = resolveLocalRef(root, merged.$ref);
      const refKey = merged.$ref;
      delete merged.$ref;
      if (target) {
        refCount += 1;
        const resolved = cleanNode(target, [...stack, refKey], depth + 1);
        if (isRecord(resolved)) merged = { ...resolved, ...merged };
      }
    } else if (typeof merged.$ref === 'string') {
      delete merged.$ref;
    }

    if (Array.isArray(merged.allOf)) {
      const branches = merged.allOf;
      delete merged.allOf;
      const combinedProps: Record<string, unknown> = isRecord(merged.properties)
        ? { ...merged.properties }
        : {};
      const combinedReq = new Set<string>(
        Array.isArray(merged.required)
          ? merged.required.filter((k): k is string => typeof k === 'string')
          : []
      );
      for (const item of branches) {
        const cleaned = cleanNode(item, stack, depth + 1);
        if (!isRecord(cleaned)) continue;
        if (isRecord(cleaned.properties)) Object.assign(combinedProps, cleaned.properties);
        if (Array.isArray(cleaned.required)) {
          for (const req of cleaned.required) {
            if (typeof req === 'string') combinedReq.add(req);
          }
        }
        for (const [k, v] of Object.entries(cleaned)) {
          if (k === 'properties' || k === 'required') continue;
          if (merged[k] === undefined) merged[k] = v;
        }
      }
      if (Object.keys(combinedProps).length > 0) merged.properties = combinedProps;
      if (combinedReq.size > 0) merged.required = [...combinedReq];
    }

    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(merged)) {
      if (DROPPED_SCHEMA_KEYS.has(key)) continue;
      if (depth === 0 && (key === '$defs' || key === 'definitions')) continue;
      if (key === 'properties' && isRecord(val)) {
        out.properties = Object.fromEntries(
          Object.entries(val).map(([propName, propSchema]) => [
            propName,
            cleanNode(propSchema, stack, depth + 1),
          ])
        );
        continue;
      }
      if (SCHEMA_MAP_KEYS.has(key) && isRecord(val)) {
        out[key] = Object.fromEntries(
          Object.entries(val).map(([k, v]) => [k, cleanNode(v, stack, depth + 1)])
        );
        continue;
      }
      if (key === 'const') {
        if (val !== '') out.enum = [val];
        continue;
      }
      if (key === 'oneOf' && Array.isArray(val)) {
        out.anyOf = val.map((item) => cleanNode(item, stack, depth + 1));
        continue;
      }
      if (key === 'pattern' && typeof val === 'string' && NON_RE2_PATTERN.test(val)) {
        out.description = appendHint(merged.description ?? out.description, `Pattern: ${val}`);
        continue;
      }
      out[key] = cleanNode(val, stack, depth + 1);
    }

    if (Array.isArray(out.anyOf) && out.anyOf.length > 0) {
      const nonNull = out.anyOf.filter(
        (b) => !(isRecord(b) && (b.type === 'null' || b.const === null))
      );
      const hasNull = nonNull.length !== out.anyOf.length;
      if (nonNull.length === 1 && isRecord(nonNull[0])) {
        const single = { ...nonNull[0] };
        delete out.anyOf;
        for (const [k, v] of Object.entries(single)) {
          if (out[k] === undefined) out[k] = v;
        }
        if (hasNull && typeof out.type === 'string') {
          out.type = [out.type, 'null'];
        }
      } else if (nonNull.some((b) => isRecord(b) && isRecord(b.properties))) {
        const summary = `Variants: ${out.anyOf.map(summarizeVariant).join(' | ')}`;
        out.description = appendHint(out.description, summary);
      }
    }

    if (Array.isArray(out.enum)) {
      const nonEmpty = out.enum.filter((item) => item !== '');
      if (nonEmpty.length > 0) out.enum = nonEmpty;
      else delete out.enum;
    }

    const isArrayType =
      out.type === 'array' || (Array.isArray(out.type) && out.type.includes('array'));
    if (isArrayType && out.items === undefined) {
      out.items = {};
    }

    if (Array.isArray(out.required)) {
      const stringReqs = out.required.filter((k): k is string => typeof k === 'string');
      if (isRecord(out.properties)) {
        const validReqs = stringReqs.filter((k) => Object.hasOwn(out.properties as object, k));
        if (validReqs.length > 0) out.required = validReqs;
        else delete out.required;
      } else if (stringReqs.length > 0) {
        out.required = stringReqs;
      } else {
        delete out.required;
      }
    }

    return out;
  };

  const cleaned = cleanNode(root, [], 0);
  return isRecord(cleaned) ? { type: 'object', ...cleaned } : { type: 'object' };
}

function isContractNode(node: Record<string, unknown>): boolean {
  const desc = typeof node.description === 'string' ? node.description : '';
  if (/\b(?:Variants|Accepts anyOf):/.test(desc)) return true;
  const types = Array.isArray(node.type) ? node.type : [node.type];
  return (
    types.includes('object') &&
    (!isRecord(node.properties) || Object.keys(node.properties).length === 0)
  );
}

export function cutDescription(text: string, maxBytes: number): string | null {
  if (utf8Bytes(text) <= maxBytes) return text;
  const withoutExamples = text.replace(/\s*\bExamples?:[\s\S]*$/i, '').trimEnd();
  if (withoutExamples && utf8Bytes(withoutExamples) <= maxBytes) return withoutExamples;
  const ellipsisBytes = utf8Bytes('…');
  const room = maxBytes - ellipsisBytes;
  if (room < 4) return null;
  let out = '';
  let used = 0;
  for (const ch of withoutExamples || text) {
    const b = utf8Bytes(ch);
    if (used + b > room) break;
    out += ch;
    used += b;
  }
  const stops = ['. ', '; ', '。', '；'].map((sep) => out.lastIndexOf(sep));
  const bestStop = Math.max(...stops);
  if (bestStop > out.length / 2) {
    out = out.slice(0, bestStop + 1);
  }
  return `${out.trimEnd()}…`;
}

function trimDescription(text: string, maxBytes: number): string | null {
  if (utf8Bytes(text) <= maxBytes) return text;
  return maxBytes < MIN_DESCRIPTION_BYTES ? null : cutDescription(text, maxBytes);
}

function walkSchemaForBudget(
  node: unknown,
  cap: (target: Record<string, unknown>) => number,
  stripDecor: boolean
): unknown {
  if (Array.isArray(node)) {
    return node.map((item) => walkSchemaForBudget(item, cap, stripDecor));
  }
  if (!isRecord(node)) return node;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node)) {
    if (stripDecor && DECORATIVE_SCHEMA_KEYS.has(key)) continue;
    if (key === 'description' && typeof value === 'string') {
      const limit = cap(node);
      const next = limit === Number.POSITIVE_INFINITY ? value : trimDescription(value, limit);
      if (next) out.description = next;
      continue;
    }
    if (SCHEMA_MAP_KEYS.has(key) && isRecord(value)) {
      out[key] = Object.fromEntries(
        Object.entries(value).map(([propName, sub]) => [
          propName,
          walkSchemaForBudget(sub, cap, stripDecor),
        ])
      );
      continue;
    }
    if (key === 'enum' || key === 'const' || key === 'default' || key === 'required') {
      out[key] = value;
      continue;
    }
    out[key] = walkSchemaForBudget(value, cap, stripDecor);
  }
  return out;
}

export interface BudgetableTool {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
}

function shapeTools<T extends BudgetableTool>(
  tools: readonly T[],
  options: { strip: boolean; L?: number; lean?: boolean }
): T[] {
  const { strip, L, lean } = options;
  const plainCap =
    L === undefined ? Number.POSITIVE_INFINITY : lean ? MIN_DESCRIPTION_BYTES - 1 : L;
  const propCap =
    L === undefined
      ? () => Number.POSITIVE_INFINITY
      : (node: Record<string, unknown>) =>
          isContractNode(node) ? Math.floor(CONTRACT_WEIGHT * L) : plainCap;

  return tools.map((tool) => {
    const out = { ...tool };
    if (isRecord(tool.inputSchema)) {
      out.inputSchema = walkSchemaForBudget(tool.inputSchema, propCap, strip) as Record<
        string,
        unknown
      >;
    }
    if (typeof tool.description === 'string') {
      const max = L === undefined ? Number.POSITIVE_INFINITY : Math.floor(TOOL_WEIGHT * L);
      const trimmed =
        max === Number.POSITIVE_INFINITY
          ? tool.description
          : trimDescription(tool.description, max);
      if (trimmed) out.description = trimmed;
      else out.description = '';
    }
    return out;
  });
}

function highestFitting(lo: number, hi: number, fits: (n: number) => boolean): number {
  let low = lo;
  let high = hi;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (fits(mid)) low = mid;
    else high = mid - 1;
  }
  return low;
}

function totalToolTokens(tools: readonly BudgetableTool[]): number {
  let total = 0;
  for (const tool of tools) total += agyToolTokens(JSON.stringify(tool));
  return total;
}

/**
 * 4 档阶梯 + 二分加权压缩工具描述以适配 agy 的 token 预算：
 * 0. 原样装得下则不改；
 * 1. 剥掉 `$schema` / `title` / `examples` 装饰关键字；
 * 2. 二分查找最大基准字节 `L`，普通属性 `1*L`、工具主描述 `2.5*L`、契约型属性 `11*L`；
 * 3. 若 `L < 24`，进入 `lean` 模式：删掉 >23B 的普通属性描述，把预算全部分给工具主描述和契约属性。
 */
export function fitAgyTools<T extends BudgetableTool>(
  tools: readonly T[],
  budgetTokens = AGY_DEFAULT_TOOL_TOKEN_BUDGET
): T[] {
  if (tools.length === 0 || totalToolTokens(tools) <= budgetTokens) return [...tools];
  const stripped = shapeTools(tools, { strip: true });
  if (totalToolTokens(stripped) <= budgetTokens) return stripped;

  const atLevel = (L: number) => shapeTools(tools, { strip: true, L });
  if (totalToolTokens(atLevel(0)) > budgetTokens) return atLevel(0);

  const L = highestFitting(0, 4_000, (n) => totalToolTokens(atLevel(n)) <= budgetTokens);
  if (L >= MIN_DESCRIPTION_BYTES) return atLevel(L);

  const leanAt = (n: number) => shapeTools(tools, { strip: true, L: n, lean: true });
  if (totalToolTokens(leanAt(0)) > budgetTokens) return atLevel(L);
  const bestLean = highestFitting(0, 4_000, (n) => totalToolTokens(leanAt(n)) <= budgetTokens);
  return leanAt(bestLean);
}
