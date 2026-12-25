import {
  type Api,
  type AssistantMessage,
  type AssistantMessageEventStream,
  type Context,
  createAssistantMessageEventStream,
  type JsonObject,
  type Model,
  type ToolCall,
} from '@earendil-works/pi-ai';
import type { ModelRuntime } from '@earendil-works/pi-coding-agent';

export interface JsonRepairResult {
  ok: true;
  value: JsonObject;
  repaired: boolean;
}

export interface JsonRepairFailure {
  ok: false;
  error: string;
}

export type RepairToolArgumentsResult = JsonRepairResult | JsonRepairFailure;

function isJsonObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function tryParseObject(text: string): JsonObject | undefined {
  try {
    const parsed: unknown = JSON.parse(text);
    return isJsonObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Strip outer markdown code fences (```json ... ```) if present. */
function stripCodeFence(text: string): string {
  const trimmed = text.trim();
  const match = /^```(?:json|jsonc|javascript|js)?\s*\r?\n([\s\S]*?)\r?\n```$/i.exec(trimmed);
  if (match) return match[1]!.trim();
  const singleLine = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  return singleLine ? singleLine[1]!.trim() : trimmed;
}

/**
 * Single-pass tokenizer-style normalizer for common LLM JSON slips:
 * - removes // and /* *\/ comments outside strings
 * - converts single-quoted strings to double-quoted strings
 * - escapes literal newlines/tabs/control chars inside strings
 * - quotes unquoted object keys (`{foo: 1}` -> `{"foo": 1}`)
 * - converts Python bare literals `True`/`False`/`None` outside strings
 */
function normalizeJsonLike(input: string): { text: string; unclosedString: boolean } {
  let out = '';
  let i = 0;
  const n = input.length;

  const isIdentStart = (ch: string) => /[A-Za-z_$]/.test(ch);
  const isIdentChar = (ch: string) => /[A-Za-z0-9_$-]/.test(ch);

  while (i < n) {
    const ch = input[i]!;

    // Double-quoted string: preserve escapes, escape raw control chars.
    if (ch === '"') {
      out += '"';
      i++;
      let closed = false;
      while (i < n) {
        const c = input[i]!;
        if (c === '\\') {
          if (i + 1 < n) {
            out += c + input[i + 1]!;
            i += 2;
          } else {
            out += '\\\\';
            i++;
          }
          continue;
        }
        if (c === '"') {
          out += '"';
          i++;
          closed = true;
          break;
        }
        if (c === '\n') {
          out += '\\n';
          i++;
        } else if (c === '\r') {
          out += '\\r';
          i++;
        } else if (c === '\t') {
          out += '\\t';
          i++;
        } else if (c.charCodeAt(0) < 0x20) {
          out += `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`;
          i++;
        } else {
          out += c;
          i++;
        }
      }
      if (!closed) return { text: out, unclosedString: true };
      continue;
    }

    // Single-quoted string -> double-quoted JSON string.
    if (ch === "'") {
      out += '"';
      i++;
      let closed = false;
      while (i < n) {
        const c = input[i]!;
        if (c === '\\') {
          if (i + 1 < n) {
            const next = input[i + 1]!;
            // Unescape \' inside double-quoted string; keep other escapes.
            out += next === "'" ? "'" : c + next;
            i += 2;
          } else {
            out += '\\\\';
            i++;
          }
          continue;
        }
        if (c === "'") {
          out += '"';
          i++;
          closed = true;
          break;
        }
        if (c === '"') {
          out += '\\"';
          i++;
        } else if (c === '\n') {
          out += '\\n';
          i++;
        } else if (c === '\r') {
          out += '\\r';
          i++;
        } else if (c === '\t') {
          out += '\\t';
          i++;
        } else if (c.charCodeAt(0) < 0x20) {
          out += `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`;
          i++;
        } else {
          out += c;
          i++;
        }
      }
      if (!closed) return { text: out, unclosedString: true };
      continue;
    }

    // Line comment //
    if (ch === '/' && input[i + 1] === '/') {
      i += 2;
      while (i < n && input[i] !== '\n') i++;
      continue;
    }

    // Block comment /* ... */
    if (ch === '/' && input[i + 1] === '*') {
      i += 2;
      while (i + 1 < n && !(input[i] === '*' && input[i + 1] === '/')) i++;
      i = Math.min(n, i + 2);
      continue;
    }

    // Identifier outside strings: unquoted object key or Python boolean/None.
    if (isIdentStart(ch)) {
      let end = i + 1;
      while (end < n && isIdentChar(input[end]!)) end++;
      const word = input.slice(i, end);

      // Peek past whitespace to see if this is an object key followed by ':'
      let after = end;
      while (after < n && /\s/.test(input[after]!)) after++;
      const prevSignificant = out.trimEnd().slice(-1);
      if (input[after] === ':' && (prevSignificant === '{' || prevSignificant === ',')) {
        out += JSON.stringify(word);
        i = end;
        continue;
      }

      if (word === 'True') out += 'true';
      else if (word === 'False') out += 'false';
      else if (word === 'None') out += 'null';
      else out += word;
      i = end;
      continue;
    }

    out += ch;
    i++;
  }

  return { text: out, unclosedString: false };
}

/** Remove trailing commas before `}` or `]` outside string literals. */
function stripTrailingCommas(input: string): string {
  let out = '';
  let inString = false;
  let escaped = false;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === ',') {
      let j = i + 1;
      while (j < input.length && /\s/.test(input[j]!)) j++;
      if (input[j] === '}' || input[j] === ']') continue;
    }
    out += ch;
  }
  return out;
}

/**
 * Extract the first top-level JSON object slice or balance missing closing brackets/braces
 * when all string literals are properly closed.
 */
function balanceObjectBraces(input: string): string {
  const start = input.indexOf('{');
  if (start < 0) return input;

  const stack: string[] = [];
  let inString = false;
  let escaped = false;

  for (let i = start; i < input.length; i++) {
    const ch = input[i]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === '{') {
      stack.push('}');
    } else if (ch === '[') {
      stack.push(']');
    } else if (ch === '}' || ch === ']') {
      if (stack.length > 0 && stack[stack.length - 1] === ch) {
        stack.pop();
        if (stack.length === 0) {
          // Drop any trailing stray tokens/braces after the balanced root object.
          return input.slice(start, i + 1);
        }
      }
    }
  }

  if (inString) return input;
  if (stack.length > 0 && stack.length <= 4) {
    return input.slice(start) + stack.reverse().join('');
  }
  return input.slice(start);
}

/**
 * Lightweight deterministic repair for malformed JSON tool arguments.
 * Only accepts a repaired result when it parses into a plain JSON object without
 * guessing missing string contents from mid-string truncations.
 */
export function repairToolArgumentsJson(raw: string): RepairToolArgumentsResult {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { ok: true, value: {}, repaired: raw.length > 0 };
  }

  const direct = tryParseObject(trimmed);
  if (direct) {
    return { ok: true, value: direct, repaired: false };
  }

  const unfenced = stripCodeFence(trimmed);
  const directUnfenced = tryParseObject(unfenced);
  if (directUnfenced) {
    return { ok: true, value: directUnfenced, repaired: true };
  }

  const normalized = normalizeJsonLike(unfenced);
  if (normalized.unclosedString) {
    return { ok: false, error: 'Unterminated string literal in tool call arguments.' };
  }

  const noTrailing = stripTrailingCommas(normalized.text);
  const parsedNormalized = tryParseObject(noTrailing);
  if (parsedNormalized) {
    return { ok: true, value: parsedNormalized, repaired: true };
  }

  const balanced = stripTrailingCommas(balanceObjectBraces(noTrailing));
  const parsedBalanced = tryParseObject(balanced);
  if (parsedBalanced) {
    return { ok: true, value: parsedBalanced, repaired: true };
  }

  return { ok: false, error: 'Unable to deterministically repair malformed JSON tool arguments.' };
}

function splitNameTokens(name: string): string[] {
  const trimmed = name.trim();
  if (!trimmed) return [];
  const withSpaces = trimmed
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/[-_.\s/:]+/g, ' ');
  return withSpaces
    .trim()
    .split(/\s+/)
    .filter((token) => token.length > 0)
    .map((token) => token.toLowerCase());
}

/**
 * Resolve a model-emitted tool name against the active declared tool catalog only,
 * tolerating case and separator variations (snake_case, kebab-case, camelCase, PascalCase, dots).
 * Ambiguous matches return undefined rather than guessing.
 */
export function resolveToolNameAlias(
  rawName: string,
  activeToolNames: readonly string[]
): string | undefined {
  if (!rawName || activeToolNames.length === 0) return undefined;
  if (activeToolNames.includes(rawName)) return rawName;

  const trimmed = rawName.trim();
  if (!trimmed) return undefined;
  if (activeToolNames.includes(trimmed)) return trimmed;

  const uniqueMatch = (keyOf: (name: string) => string): string | undefined => {
    const target = keyOf(trimmed);
    if (!target) return undefined;
    let matched: string | undefined;
    for (const candidate of activeToolNames) {
      if (keyOf(candidate) !== target) continue;
      if (matched !== undefined && matched !== candidate) return undefined;
      matched = candidate;
    }
    return matched;
  };

  // Level 1: exact case-insensitive match
  const byLower = uniqueMatch((n) => n.trim().toLowerCase());
  if (byLower) return byLower;

  // Level 2: canonical token sequence (handles camelCase <-> snake_case <-> kebab-case <-> dot.case)
  const byTokens = uniqueMatch((n) => splitNameTokens(n).join('_'));
  if (byTokens) return byTokens;

  // Level 3: separator-stripped lowercase (handles `applypatch` <-> `apply_patch`)
  return uniqueMatch((n) => splitNameTokens(n).join(''));
}

export interface RepairedToolCallOutcome {
  toolCall: ToolCall;
  nameRepaired: boolean;
  argsRepaired: boolean;
}

/**
 * Deterministically repair a single ToolCall against the active declared tool catalog.
 * - Aliases case/separator variants to the exact declared tool name when unambiguous.
 * - Repairs malformed JSON arguments when `argumentsError` is set and raw JSON text is available.
 */
export function repairToolCall(
  toolCall: ToolCall,
  rawArgsText: string | undefined,
  activeToolNames: readonly string[]
): RepairedToolCallOutcome {
  let nextName = toolCall.name;
  let nameRepaired = false;
  if (activeToolNames.length > 0) {
    const aliased = resolveToolNameAlias(toolCall.name, activeToolNames);
    if (aliased && aliased !== toolCall.name) {
      nextName = aliased;
      nameRepaired = true;
    }
  }

  let nextArguments = toolCall.arguments;
  let nextArgumentsError = toolCall.argumentsError;
  let argsRepaired = false;

  if (toolCall.argumentsError && rawArgsText !== undefined) {
    const repaired = repairToolArgumentsJson(rawArgsText);
    if (repaired.ok) {
      nextArguments = repaired.value;
      nextArgumentsError = undefined;
      argsRepaired = true;
    }
  }

  if (!nameRepaired && !argsRepaired) {
    return { toolCall, nameRepaired: false, argsRepaired: false };
  }

  const repairedCall: ToolCall = {
    ...toolCall,
    name: nextName,
    arguments: nextArguments,
  };
  if (nextArgumentsError === undefined) {
    delete repairedCall.argumentsError;
  } else {
    repairedCall.argumentsError = nextArgumentsError;
  }
  return { toolCall: repairedCall, nameRepaired, argsRepaired };
}

/** Extract the active declared tool names from a pi-ai Context (top-level tools + system message deltas). */
export function activeToolNamesFromContext(context: Context): string[] {
  const active = new Set<string>();
  for (const tool of context.tools ?? []) {
    if (tool?.name) active.add(tool.name);
  }
  for (const msg of context.messages) {
    if (msg.role !== 'system') continue;
    for (const tool of msg.toolsAdded ?? []) {
      if (tool?.name) active.add(tool.name);
    }
    for (const ref of msg.toolsRemoved ?? []) {
      if (ref?.name) active.delete(ref.name);
    }
  }
  return [...active];
}

function repairMessageToolCalls(
  message: AssistantMessage,
  rawArgsByIndex: ReadonlyMap<number, string>,
  activeToolNames: readonly string[]
): AssistantMessage {
  // Never rewrite arguments on length-truncated responses: let outputLimitRecovery reject & split them.
  if (message.stopReason === 'length') return message;
  let changed = false;
  const content = message.content.map((block, index) => {
    if (block.type !== 'toolCall') return block;
    const outcome = repairToolCall(block, rawArgsByIndex.get(index), activeToolNames);
    if (!outcome.nameRepaired && !outcome.argsRepaired) return block;
    changed = true;
    return outcome.toolCall;
  });
  return changed ? { ...message, content } : message;
}

type StreamMethod = (
  model: Model<Api>,
  context: Context,
  options?: unknown
) => AssistantMessageEventStream;

export function wrapStreamWithToolCallRepair(inner: StreamMethod): StreamMethod {
  return (model, context, options) => {
    const activeToolNames = activeToolNamesFromContext(context);
    const input = inner(model, context, options);
    const out = createAssistantMessageEventStream();
    const rawArgsByIndex = new Map<number, string>();

    void (async () => {
      try {
        for await (const event of input) {
          if (event.type === 'toolcall_start') {
            rawArgsByIndex.set(event.contentIndex, '');
            out.push(event);
            continue;
          }
          if (event.type === 'toolcall_delta') {
            rawArgsByIndex.set(
              event.contentIndex,
              (rawArgsByIndex.get(event.contentIndex) ?? '') + event.delta
            );
            out.push(event);
            continue;
          }
          if (event.type === 'toolcall_end') {
            const rawArgs = rawArgsByIndex.get(event.contentIndex);
            const repaired = repairToolCall(event.toolCall, rawArgs, activeToolNames);
            if (repaired.nameRepaired || repaired.argsRepaired) {
              const partialContent = event.partial.content.map((block, idx) =>
                idx === event.contentIndex ? repaired.toolCall : block
              );
              out.push({
                ...event,
                toolCall: repaired.toolCall,
                partial: { ...event.partial, content: partialContent },
              });
            } else {
              out.push(event);
            }
            continue;
          }
          if (event.type === 'done') {
            const repairedMessage = repairMessageToolCalls(
              event.message,
              rawArgsByIndex,
              activeToolNames
            );
            out.push({ ...event, message: repairedMessage });
            out.end(repairedMessage);
            return;
          }
          if (event.type === 'error') {
            out.push(event);
            out.end(event.error);
            return;
          }
          out.push(event);
        }
        const final = await input.result();
        out.end(repairMessageToolCalls(final, rawArgsByIndex, activeToolNames));
      } catch (error) {
        const message: AssistantMessage = {
          role: 'assistant',
          api: model.api,
          provider: model.provider,
          model: model.id,
          content: [],
          timestamp: Date.now(),
          stopReason: 'error',
          errorMessage: error instanceof Error ? error.message : String(error),
          usage: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
        };
        out.push({ type: 'error', reason: 'error', error: message });
        out.end(message);
      }
    })();

    return out;
  };
}

const installed = new WeakSet<ModelRuntime>();

/**
 * Install deterministic tool-call repair on a ModelRuntime (`stream` and `streamSimple`).
 * Skips virtual models so repair runs once on the resolved concrete model stream.
 */
export function installToolCallRepair(runtime: ModelRuntime): void {
  if (installed.has(runtime)) return;
  installed.add(runtime);
  const target = runtime as unknown as {
    stream?: StreamMethod;
    streamSimple?: StreamMethod;
  };
  for (const name of ['stream', 'streamSimple'] as const) {
    const method = target[name];
    if (typeof method !== 'function') continue;
    const original = method.bind(runtime);
    const wrapped = wrapStreamWithToolCallRepair(original);
    target[name] = (model, context, options) =>
      model.api === 'pi-virtual'
        ? original(model, context, options)
        : wrapped(model, context, options);
  }
}
