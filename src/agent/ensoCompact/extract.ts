import { textOf, toolCallBlocks } from './serialize';
import type {
  AgentMessage,
  CompactFacts,
  ExtractedIdentifiers,
  FileOpsLike,
  GapAuditItem,
  GapAuditOptions,
  GapAuditResult,
} from './types';

export type {
  AgentMessage,
  CompactFacts,
  ExtractedIdentifiers,
  FileOpsLike,
  GapAuditItem,
  GapAuditOptions,
  GapAuditResult,
} from './types';

export const MAX_EXTRACTED_IDENTIFIERS = 200;

const IDENTIFIER_CATEGORY_LIMITS = {
  branches: 20,
  commits: 20,
  urls: 25,
  errorCodes: 25,
  ports: 15,
  paths: 45,
  symbols: 50,
} as const;

/** 匹配多段相对/绝对路径（不限于 src/app/lib），扩展名首字符为字母以排除版本号，排除 URL 协议头 */
const GENERAL_PATH_RE =
  /(?:^|[\s`'"([,=])((?:\.{1,2}\/|\/)?(?:[\w@.-]+\/)+[\w.-]+\.[A-Za-z][A-Za-z0-9]{0,9})(?=[\s`'")\],;:!?]|\.(?:[\s`'")\],;:!?]|$)|$)/g;
/** 半角 . 只在后接空白或结尾时断句，package.json / v2.0 里的点属于约束正文 */
const HARD_LINE_RE =
  /(?:^|[\n。!！;；]|\.(?=\s))\s*(?:[-*]\s*)?((?:MUST|必须|不要|禁止|Do not|Don't|never|永远不要)\b(?:[^\n.。!！;；]|\.(?!\s|$)){2,200})/gi;
const GOAL_RE = /(?:Goal|目标)\s*[:：]\s*([^\n.]{3,160})/i;
const ERROR_RE = /\b(?:Error|TypeError|ReferenceError|FAILED|Exception)\b[:\s][^\n]{3,200}/i;
const HASHLINE_HEADER = /^\[(.+)#[0-9A-Fa-f]{4}\]/;
const MODIFY_TOOLS = new Set(['edit', 'write']);

const URL_RE = /\b(?:https?:\/\/[^\s<>'"`)\]]+|enso-(?:artifact|task-log):\/\/[A-Za-z0-9._-]+)/g;
const GIT_BRANCH_CMD_RE =
  /\bgit\s+(?:checkout(?:\s+-[bB])?|switch(?:\s+-[cC])?|branch(?:\s+-[fFmMdD])?)\s+([A-Za-z0-9][A-Za-z0-9._/-]{1,80})/g;
const GIT_BRANCH_REF_RE =
  /(?:^|[\s`'"(])(?:origin\/)?((?:feat|fix|chore|refactor|release|hotfix|ci|docs|exp|perf|review|swarm|backup)\/[A-Za-z0-9._/-]{1,80})(?=[\s`'"):,;!?]|$)/g;
const BRANCH_LABEL_RE = /\b(?:branch|分支)\s*[:：=]\s*`?([A-Za-z0-9][A-Za-z0-9._/-]{1,80})`?/gi;
const COMMIT_CONTEXT_RE =
  /\b(?:commit|sha|rev|cherry-pick|revert|base|head)\s*[:#@]?\s*([0-9a-f]{7,40})\b/gi;
const COMMIT_RANGE_RE = /\b([0-9a-f]{7,40})\.\.([0-9a-f]{7,40})\b/gi;
const STANDALONE_SHA_RE = /(?<![A-Za-z0-9_/#.-])([0-9a-f]{7,40})(?![A-Za-z0-9_.-])/g;
const ERROR_CODE_RE =
  /\b(?:ERR_[A-Z0-9_]{2,40}|E[A-Z]{2,}[A-Z0-9_]{0,24}|TS\d{4,5}|SQLITE_[A-Z0-9_]{2,32}|HTTP_?[45]\d{2})\b/g;
const HTTP_STATUS_RE = /\b(?:HTTP|status(?:\s+code)?)\s+([45]\d{2})\b/gi;
const HOST_PORT_RE = /\b((?:localhost|127\.0\.0\.1|0\.0\.0\.0):(\d{2,5}))\b/gi;
const PORT_LABEL_RE = /\b(?:--port[=\s]+|port\s*[:=]\s*|port\s+)(\d{2,5})\b/gi;
const BACKTICK_SYMBOL_RE = /`([A-Za-z_$][A-Za-z0-9_$]{2,60}(?:\.[A-Za-z_$][A-Za-z0-9_$]{1,40})?)`/g;
const DECL_SYMBOL_RE =
  /\b(?:export\s+)?(?:async\s+)?(?:function|class|interface|type)\s+([A-Za-z_$][A-Za-z0-9_$]{2,60})\b/g;

const CODE_FILE_EXT_RE =
  /\.(?:ts|tsx|js|jsx|mjs|cjs|json|md|yml|yaml|toml|css|scss|html|py|go|rs|java|kt|swift|c|cc|cpp|h|hpp|sh|sql|txt|log)$/i;
const UUID_SEGMENT_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STOP_ERROR_WORDS = new Set(['ERROR', 'ERRORS', 'END', 'ENV', 'EOF', 'EDIT', 'EXEC', 'EXIT']);
const AUTO_NOTIFICATION_RE = /^\s*<(?:agent-notification|background-task-update)>/;

function uniq(items: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    const key = item.trim();
    if (!key) continue;
    const norm = key.toLowerCase();
    if (seen.has(norm)) continue;
    seen.add(norm);
    out.push(key);
  }
  return out;
}

function stripTrailingPunct(value: string): string {
  return value.replace(/[.,;:!?)]+$/, '');
}

function isValidPort(raw: string): boolean {
  const port = Number(raw);
  return Number.isInteger(port) && port >= 1 && port <= 65_535;
}

function looksLikeHexSha(token: string): boolean {
  if (token.length < 7 || token.length > 40) return false;
  return /[0-9]/.test(token) && /[a-f]/i.test(token);
}

function looksLikeKeySymbol(token: string): boolean {
  if (token.length < 3) return false;
  // 排除纯小写普通英文单词，保留 camelCase / PascalCase / snake_case / UPPER_CASE / member.access
  return (
    token.includes('.') ||
    token.includes('_') ||
    /[a-z][A-Z]/.test(token) ||
    /^[A-Z][a-z]+[A-Z]/.test(token) ||
    /^[A-Z][A-Z0-9_]{2,}$/.test(token)
  );
}

function isUrlPrefix(text: string, matchIndex: number): boolean {
  const before = text.slice(Math.max(0, matchIndex - 12), matchIndex);
  return /https?:\/\/\S*$/.test(before) || /enso-(?:artifact|task-log):\/\/\S*$/.test(before);
}

function pathsIn(text: string, args?: Record<string, unknown>): string[] {
  const found: string[] = [];
  for (const key of ['path', 'file', 'file_path', 'target']) {
    const value = args?.[key];
    if (typeof value === 'string' && /[./]/.test(value)) found.push(value);
  }
  GENERAL_PATH_RE.lastIndex = 0;
  let match: RegExpExecArray | null = GENERAL_PATH_RE.exec(text);
  while (match) {
    const candidate = match[1];
    const start = match.index + match[0].indexOf(candidate);
    if (
      candidate &&
      !isUrlPrefix(text, start) &&
      !/^https?:\/\//i.test(candidate) &&
      !candidate.startsWith('//')
    ) {
      found.push(candidate);
    }
    match = GENERAL_PATH_RE.exec(text);
  }
  return found;
}

function collectTextIdentifiers(
  text: string,
  buckets: {
    branches: string[];
    commits: string[];
    urls: string[];
    errorCodes: string[];
    ports: string[];
    symbols: string[];
  }
): void {
  if (!text) return;

  URL_RE.lastIndex = 0;
  for (let m = URL_RE.exec(text); m; m = URL_RE.exec(text)) {
    const cleaned = stripTrailingPunct(m[0]);
    if (cleaned) buckets.urls.push(cleaned);
  }

  for (const re of [GIT_BRANCH_CMD_RE, GIT_BRANCH_REF_RE, BRANCH_LABEL_RE]) {
    re.lastIndex = 0;
    for (let m = re.exec(text); m; m = re.exec(text)) {
      const branch = stripTrailingPunct(m[1] ?? '');
      if (branch && !CODE_FILE_EXT_RE.test(branch) && !branch.startsWith('-')) {
        buckets.branches.push(branch);
      }
    }
  }

  COMMIT_CONTEXT_RE.lastIndex = 0;
  for (let m = COMMIT_CONTEXT_RE.exec(text); m; m = COMMIT_CONTEXT_RE.exec(text)) {
    if (m[1] && looksLikeHexSha(m[1])) buckets.commits.push(m[1]);
  }
  COMMIT_RANGE_RE.lastIndex = 0;
  for (let m = COMMIT_RANGE_RE.exec(text); m; m = COMMIT_RANGE_RE.exec(text)) {
    if (m[1] && looksLikeHexSha(m[1])) buckets.commits.push(m[1]);
    if (m[2] && looksLikeHexSha(m[2])) buckets.commits.push(m[2]);
  }
  STANDALONE_SHA_RE.lastIndex = 0;
  for (let m = STANDALONE_SHA_RE.exec(text); m; m = STANDALONE_SHA_RE.exec(text)) {
    const token = m[1];
    if (!token || !looksLikeHexSha(token)) continue;
    const around = text.slice(Math.max(0, m.index - 10), m.index + token.length + 10);
    if (UUID_SEGMENT_RE.test(around.trim())) continue;
    buckets.commits.push(token);
  }

  ERROR_CODE_RE.lastIndex = 0;
  for (let m = ERROR_CODE_RE.exec(text); m; m = ERROR_CODE_RE.exec(text)) {
    const code = m[0];
    if (code && !STOP_ERROR_WORDS.has(code)) buckets.errorCodes.push(code);
  }
  HTTP_STATUS_RE.lastIndex = 0;
  for (let m = HTTP_STATUS_RE.exec(text); m; m = HTTP_STATUS_RE.exec(text)) {
    if (m[1]) buckets.errorCodes.push(`HTTP ${m[1]}`);
  }

  HOST_PORT_RE.lastIndex = 0;
  for (let m = HOST_PORT_RE.exec(text); m; m = HOST_PORT_RE.exec(text)) {
    if (m[1] && m[2] && isValidPort(m[2])) buckets.ports.push(m[1]);
  }
  PORT_LABEL_RE.lastIndex = 0;
  for (let m = PORT_LABEL_RE.exec(text); m; m = PORT_LABEL_RE.exec(text)) {
    if (m[1] && isValidPort(m[1])) buckets.ports.push(`port:${m[1]}`);
  }

  for (const re of [BACKTICK_SYMBOL_RE, DECL_SYMBOL_RE]) {
    re.lastIndex = 0;
    for (let m = re.exec(text); m; m = re.exec(text)) {
      const sym = m[1];
      if (sym && looksLikeKeySymbol(sym)) buckets.symbols.push(sym);
    }
  }
}

function argsText(args: Record<string, unknown> | undefined): string {
  if (!args) return '';
  const parts: string[] = [];
  for (const key of ['command', 'url', 'query', 'pattern']) {
    const v = args[key];
    if (typeof v === 'string' && v.trim()) parts.push(v);
  }
  return parts.join('\n');
}

/** edit/write 的目标路径；Hashline edit 无 path 时取 input 首行 `[path#TAG]`。 */
function targetPath(args: Record<string, unknown> | undefined): string | undefined {
  if (typeof args?.path === 'string') return args.path;
  if (typeof args?.input === 'string') return HASHLINE_HEADER.exec(args.input)?.[1];
  return undefined;
}

function appliedPatchPaths(message: AgentMessage): string[] {
  const value = message as { toolName?: unknown; details?: unknown };
  if (value.toolName !== 'apply_patch' || !value.details || typeof value.details !== 'object') {
    return [];
  }
  const details = value.details as Record<string, unknown>;
  if (details.kind !== 'apply_patch' || !Array.isArray(details.fileChanges)) return [];
  return details.fileChanges.flatMap((change) => {
    if (!change || typeof change !== 'object') return [];
    const path = (change as Record<string, unknown>).path;
    return typeof path === 'string' && path ? [path] : [];
  });
}

function todoItems(
  args: Record<string, unknown> | undefined
): Array<{ content: string; status: string }> {
  if (!Array.isArray(args?.todos)) return [];
  return args.todos.flatMap((t) => {
    const rec = t as { content?: unknown; status?: unknown };
    return typeof rec.content === 'string' && typeof rec.status === 'string'
      ? [{ content: rec.content, status: rec.status }]
      : [];
  });
}

export function flattenIdentifiers(
  extracted: ExtractedIdentifiers,
  max: number = MAX_EXTRACTED_IDENTIFIERS
): string[] {
  const ordered = [
    ...extracted.branches,
    ...extracted.commits,
    ...extracted.errorCodes,
    ...extracted.urls,
    ...extracted.ports,
    ...extracted.paths,
    ...extracted.symbols,
  ];
  return uniq(ordered).slice(0, Math.max(0, max));
}

export function extractIdentifiers(
  messages: AgentMessage[],
  fileOps?: FileOpsLike
): ExtractedIdentifiers {
  const paths: string[] = [
    ...(fileOps?.written ?? []),
    ...(fileOps?.edited ?? []),
    ...(fileOps?.read ?? []),
  ];
  const buckets = {
    branches: [] as string[],
    commits: [] as string[],
    urls: [] as string[],
    errorCodes: [] as string[],
    ports: [] as string[],
    symbols: [] as string[],
  };

  for (const message of messages) {
    const { role, content } = message as { role: string; content?: unknown };
    const text = textOf(content);
    if (role === 'user') {
      if (AUTO_NOTIFICATION_RE.test(text)) continue;
      paths.push(...pathsIn(text));
      collectTextIdentifiers(text, buckets);
    } else if (role === 'assistant') {
      paths.push(...pathsIn(text));
      collectTextIdentifiers(text, buckets);
      for (const call of toolCallBlocks(content)) {
        paths.push(...pathsIn('', call.arguments));
        const target = MODIFY_TOOLS.has(call.name) ? targetPath(call.arguments) : undefined;
        if (target) paths.push(target);
        const cmdText = argsText(call.arguments);
        if (cmdText) {
          paths.push(...pathsIn(cmdText));
          collectTextIdentifiers(cmdText, buckets);
        }
      }
    } else if (role === 'toolResult') {
      paths.push(...appliedPatchPaths(message));
      paths.push(...pathsIn(text));
      collectTextIdentifiers(text, buckets);
    }
  }

  return {
    paths: uniq(paths).slice(0, IDENTIFIER_CATEGORY_LIMITS.paths),
    branches: uniq(buckets.branches).slice(0, IDENTIFIER_CATEGORY_LIMITS.branches),
    commits: uniq(buckets.commits).slice(0, IDENTIFIER_CATEGORY_LIMITS.commits),
    urls: uniq(buckets.urls).slice(0, IDENTIFIER_CATEGORY_LIMITS.urls),
    errorCodes: uniq(buckets.errorCodes).slice(0, IDENTIFIER_CATEGORY_LIMITS.errorCodes),
    ports: uniq(buckets.ports).slice(0, IDENTIFIER_CATEGORY_LIMITS.ports),
    symbols: uniq(buckets.symbols).slice(0, IDENTIFIER_CATEGORY_LIMITS.symbols),
  };
}

export function extractCompactFacts(messages: AgentMessage[], fileOps?: FileOpsLike): CompactFacts {
  const constraints: string[] = [];
  const errors: string[] = [];
  const files: string[] = [];
  const readFiles: string[] = [...(fileOps?.read ?? [])];
  const modifiedFiles: string[] = [...(fileOps?.written ?? []), ...(fileOps?.edited ?? [])];
  const openLoops: string[] = [];
  let lastTodos: Array<{ content: string; status: string }> = [];
  let goal = '';
  let lastUser = '';

  for (const message of messages) {
    const { role, content } = message as { role: string; content?: unknown };
    const text = textOf(content);
    if (role === 'user') {
      // 自动唤醒沿用 SDK user 消息通路，但命令/代理输出不是用户决策或授权
      if (AUTO_NOTIFICATION_RE.test(text)) continue;
      lastUser = text.trim();
      const goalMatch = GOAL_RE.exec(text);
      if (goalMatch?.[1]) goal = goalMatch[1].trim();
      HARD_LINE_RE.lastIndex = 0;
      let hard = HARD_LINE_RE.exec(text);
      while (hard) {
        if (hard[1]) constraints.push(hard[1].trim());
        hard = HARD_LINE_RE.exec(text);
      }
      files.push(...pathsIn(text));
      if (/\b(?:still|blocked|TODO|未完成|卡住)\b/i.test(text)) {
        openLoops.push(text.slice(0, 160));
      }
    } else if (role === 'assistant') {
      const err = ERROR_RE.exec(text);
      if (err) errors.push(err[0].trim());
      for (const call of toolCallBlocks(content)) {
        files.push(...pathsIn('', call.arguments));
        if (call.name === 'read' && typeof call.arguments?.path === 'string')
          readFiles.push(call.arguments.path);
        if (MODIFY_TOOLS.has(call.name)) {
          const target = targetPath(call.arguments);
          if (target) {
            modifiedFiles.push(target);
            files.push(target);
          }
        }
        if (call.name === 'todo') {
          const items = todoItems(call.arguments);
          if (items.length) lastTodos = items;
        }
      }
    } else if (role === 'toolResult') {
      const patched = appliedPatchPaths(message);
      modifiedFiles.push(...patched);
      files.push(...patched);
      if ((message as { isError?: boolean }).isError === true) {
        const line = text.trim().slice(0, 200);
        if (line) errors.push(line);
      }
    }
  }

  if (!goal && lastUser && lastUser.length >= 24) goal = lastUser.slice(0, 160);
  const modified = uniq(modifiedFiles);
  const modifiedSet = new Set(modified.map((f) => f.toLowerCase()));
  const extractedIdentifiers = extractIdentifiers(messages, fileOps);
  const identifiers = flattenIdentifiers(extractedIdentifiers, MAX_EXTRACTED_IDENTIFIERS);
  return {
    goal,
    constraints: uniq(constraints).slice(0, 12),
    errors: uniq(errors).slice(0, 8),
    files: uniq(files).slice(0, 24),
    readFiles: uniq(readFiles)
      .filter((f) => !modifiedSet.has(f.toLowerCase()))
      .slice(0, 40),
    modifiedFiles: modified.slice(0, 40),
    completedTodos: lastTodos.filter((t) => t.status === 'completed').map((t) => t.content),
    activeTodos: lastTodos.filter((t) => t.status !== 'completed').map((t) => t.content),
    openLoops: uniq(openLoops).slice(0, 8),
    identifiers,
    extractedIdentifiers,
  };
}

function normalizeText(text: string): string {
  return text.toLowerCase().replace(/\s+/g, ' ').trim();
}

function summaryContainsIdentifier(summaryLower: string, identifier: string): boolean {
  const norm = identifier.trim().toLowerCase();
  if (!norm) return true;
  if (summaryLower.includes(norm)) return true;
  // port:5173 -> 若摘要已提及端口号 5173（如 localhost:5173 或 port 5173），视为已覆盖
  const portMatch = /^port:(\d{2,5})$/.exec(norm);
  if (portMatch?.[1] && new RegExp(`\\b${portMatch[1]}\\b`).test(summaryLower)) return true;
  // 40 位提交哈希 -> 摘要包含其 7 位短前缀即视为已覆盖
  if (/^[0-9a-f]{10,40}$/.test(norm) && summaryLower.includes(norm.slice(0, 7))) return true;
  return false;
}

function summaryContainsConstraint(summaryNorm: string, constraint: string): boolean {
  const norm = normalizeText(constraint);
  if (!norm) return true;
  if (summaryNorm.includes(norm)) return true;
  // 去掉开头语气词后检查主体短语
  const core = norm.replace(/^(?:must|必须|不要|禁止|do not|don't|never|永远不要)\s*/i, '').trim();
  if (core.length >= 6 && summaryNorm.includes(core)) return true;
  return false;
}

function verifiedInSource(sourceLower: string | undefined, value: string): boolean {
  if (!sourceLower) return true;
  const norm = value.trim().toLowerCase();
  if (!norm) return false;
  if (sourceLower.includes(norm)) return true;
  const portMatch = /^port:(\d{2,5})$/.exec(norm);
  if (portMatch?.[1] && sourceLower.includes(portMatch[1])) return true;
  const httpMatch = /^http (\d{3})$/.exec(norm);
  if (httpMatch?.[1] && sourceLower.includes(httpMatch[1])) return true;
  return false;
}

/**
 * 代码校验的缺口审计：检查哪些已提取标识符、用户硬约束、未完成任务与已改文件被摘要遗漏，
 * 过滤掉原文无依据或已被反证推翻的项，仅保留未推翻的真实遗漏。
 */
export function auditSummaryGaps(
  summary: string,
  facts: CompactFacts,
  options: GapAuditOptions = {}
): GapAuditResult {
  const summaryLower = summary.toLowerCase();
  const summaryNorm = normalizeText(summary);
  const sourceLower = options.sourceText ? options.sourceText.toLowerCase() : undefined;
  const maxIdentifiers = options.maxOmittedIdentifiers ?? 24;
  const keep = (item: GapAuditItem): boolean => {
    if (options.isRefuted?.(item)) return false;
    return true;
  };

  const omittedConstraints = facts.constraints.filter((c) => {
    if (summaryContainsConstraint(summaryNorm, c)) return false;
    if (sourceLower && !normalizeText(options.sourceText ?? '').includes(normalizeText(c))) {
      return false;
    }
    return keep({ kind: 'constraint', value: c });
  });

  const omittedActiveTodos = facts.activeTodos.filter((todo) => {
    if (summaryNorm.includes(normalizeText(todo))) return false;
    return keep({ kind: 'active_todo', value: todo });
  });

  const omittedModifiedFiles = facts.modifiedFiles.filter((file) => {
    if (summaryContainsIdentifier(summaryLower, file)) return false;
    return keep({ kind: 'modified_file', value: file });
  });

  const modifiedLower = new Set(facts.modifiedFiles.map((f) => f.toLowerCase()));
  const rawIdentifiers =
    facts.identifiers ??
    (facts.extractedIdentifiers
      ? flattenIdentifiers(facts.extractedIdentifiers, MAX_EXTRACTED_IDENTIFIERS)
      : []);

  const omittedIdentifiers: string[] = [];
  for (const id of rawIdentifiers) {
    if (omittedIdentifiers.length >= maxIdentifiers) break;
    if (modifiedLower.has(id.toLowerCase())) continue;
    if (summaryContainsIdentifier(summaryLower, id)) continue;
    if (!verifiedInSource(sourceLower, id)) continue;
    if (!keep({ kind: 'identifier', value: id })) continue;
    omittedIdentifiers.push(id);
  }

  const hasGaps =
    omittedConstraints.length > 0 ||
    omittedIdentifiers.length > 0 ||
    omittedActiveTodos.length > 0 ||
    omittedModifiedFiles.length > 0;

  return {
    omittedConstraints,
    omittedIdentifiers,
    omittedActiveTodos,
    omittedModifiedFiles,
    hasGaps,
  };
}
