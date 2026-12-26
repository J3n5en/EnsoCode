import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { isDcgRuleExemptible } from '@shared/dcgRuleMemory';
import {
  DCG_EXPLANATION_MAX,
  DCG_GUARD_DECISIONS,
  DCG_MATCHED_MAX,
  DCG_SEVERITIES,
  type DcgGuardHit,
  type DcgSeverity,
  TEMP_ROOT_RULE_ID,
} from '@shared/types/dcg';
import { type ShellStatement, type ShellStep, shellSteps } from './shell/compound';
import { restoreSubstitutions, splitSubshells, substitutionsIn } from './shell/syntax';

export { TEMP_ROOT_RULE_ID };
export type CommandGuardHit = DcgGuardHit;

/** dcg 只认两种 shell 方言；MCP 这类没有自己方言的命令串由调用方显式指定 */
export type DcgDialect = 'posix' | 'ps';

/** 命令守卫：命中返回规则与原因；出错 / 超时 / 不适用一律 null（fail-open，交回原审批逻辑） */
export type CommandGuard = (
  tool: string,
  command: string,
  signal?: AbortSignal,
  options?: { failClosedOnError?: boolean; dialect?: DcgDialect }
) => Promise<CommandGuardHit | null>;

export function dcgDialect(tool: string): DcgDialect | null {
  if (tool === 'bash') return 'posix';
  if (tool === 'powershell') return 'ps';
  return null;
}

/**
 * MCP 工具没有自己的 shell 方言：命令入参按本机默认 shell 解析，
 * 复用同一条 dcg 规则，不另写一份危险命令清单。
 */
export function mcpCommandDialect(): DcgDialect {
  return process.platform === 'win32' ? 'ps' : 'posix';
}

/** warn 只提示不拦；缺省 decision 视同 deny */
export const isBlockingGuardHit = (hit: CommandGuardHit): boolean => hit.decision !== 'warn';

export const DCG_INVALID_VERDICT_RULE_ID = 'enso.dcg:invalid-verdict';
const INVALID_OUTPUT_REASON = 'dcg returned invalid output; confirmation required.';
const ABNORMAL_ALLOW_REASON =
  'dcg exited abnormally despite allow decision; confirmation required.';
const MALFORMED_WARNING_REASON = 'dcg returned malformed warning; confirmation required.';
const UNKNOWN_DECISION_REASON = 'dcg returned an unknown decision; confirmation required.';
const MISSING_DETAILS_REASON = 'dcg required confirmation without details.';

/** matched_span 是 command 的 UTF-8 字节区间 */
function matchedText(command: unknown, span: unknown): string | undefined {
  if (typeof command !== 'string' || !Array.isArray(span) || span.length !== 2) return undefined;
  const [start, end] = span;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end <= start)
    return undefined;
  const bytes = Buffer.from(command);
  if (end > bytes.length) return undefined;
  const text = bytes.subarray(start, end).toString().trim();
  return text ? text.slice(0, DCG_MATCHED_MAX) : undefined;
}

function extraFields(record: Record<string, unknown>) {
  const { severity, explanation } = record;
  const matched = matchedText(record.command, record.matched_span);
  return {
    ...((DCG_SEVERITIES as readonly unknown[]).includes(severity)
      ? { severity: severity as DcgSeverity }
      : {}),
    ...(typeof explanation === 'string' && explanation.trim()
      ? { explanation: explanation.trim().slice(0, DCG_EXPLANATION_MAX) }
      : {}),
    ...(matched ? { matched } : {}),
  };
}

const nonEmptyString = (value: unknown): string | null =>
  typeof value === 'string' && value.length > 0 ? value : null;

/**
 * 按 robot JSON 的 decision 判定：
 * - 仅 exitCode=0 且 decision="allow" 放行（null）；
 * - warn 需完整 rule_id/reason 才按提示放行，否则升级为 ask；
 * - deny / ask 按原档拦截或确认，缺字段用不可豁免内置规则兜底；
 * - 未知/格式错的 decision、坏 JSON 或非零退出码一律按 ask 走确认（fail-closed，绝不默认放行）。
 * 进程被超时或用户中止杀掉（exitCode === null）时返回 null。
 */
export function parseDcgVerdict(exitCode: number | null, stdout: string): CommandGuardHit | null {
  if (exitCode === null) return null;
  try {
    const value: unknown = JSON.parse(stdout);
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return {
        ruleId: DCG_INVALID_VERDICT_RULE_ID,
        reason: INVALID_OUTPUT_REASON,
        decision: 'ask',
      };
    }
    const record = value as Record<string, unknown>;
    const { decision } = record;
    if (decision === 'allow') {
      return exitCode === 0
        ? null
        : { ruleId: DCG_INVALID_VERDICT_RULE_ID, reason: ABNORMAL_ALLOW_REASON, decision: 'ask' };
    }
    const ruleId = nonEmptyString(record.rule_id);
    const reason = nonEmptyString(record.reason);
    const extras = extraFields(record);
    if (decision === 'warn') {
      if (!ruleId || !reason) {
        return {
          ruleId: DCG_INVALID_VERDICT_RULE_ID,
          reason: MALFORMED_WARNING_REASON,
          decision: 'ask',
        };
      }
      return { ruleId, reason, decision: 'warn', ...extras };
    }
    if ((DCG_GUARD_DECISIONS as readonly unknown[]).includes(decision)) {
      return {
        ruleId: ruleId ?? DCG_INVALID_VERDICT_RULE_ID,
        reason: reason ?? MISSING_DETAILS_REASON,
        decision: decision as CommandGuardHit['decision'],
        ...extras,
      };
    }
    return {
      ruleId: ruleId ?? DCG_INVALID_VERDICT_RULE_ID,
      reason: reason ?? UNKNOWN_DECISION_REASON,
      decision: 'ask',
      ...extras,
    };
  } catch {
    return { ruleId: DCG_INVALID_VERDICT_RULE_ID, reason: INVALID_OUTPUT_REASON, decision: 'ask' };
  }
}

const MAX_OUTPUT = 64 * 1024;

/** 用户按规则记忆的豁免：仅对普通可豁免规则的 deny 生效；绝不绕过 ask、不可豁免规则，也不吞 warn 提醒 */
export function withDcgExemptions(
  guard: CommandGuard,
  exemptRules: readonly string[]
): CommandGuard {
  const allowed = exemptRules.filter(isDcgRuleExemptible);
  if (allowed.length === 0) return guard;
  const exempt = new Set(allowed);
  return async (tool, command, signal, options) => {
    const hit = await guard(tool, command, signal, options);
    if (!hit) return null;
    const isDeny = hit.decision === undefined || hit.decision === 'deny';
    return isDeny && exempt.has(hit.ruleId) ? null : hit;
  };
}

export const TEMP_ROOT_REASON =
  'Deletes in the shared system Temp folder root, which holds files of other apps; delete only inside the session temp folder.';

const BASE_TEMP_TOKENS = [
  String.raw`\$env:(?:TEMP|TMP)`,
  String.raw`\$\{env:(?:TEMP|TMP)\}`,
  '%(?:TEMP|TMP)%',
  String.raw`(?:\$env:LOCALAPPDATA|\$\{env:LOCALAPPDATA\}|%LOCALAPPDATA%)[\\/]+Temp`,
  String.raw`(?:~|\$HOME|\$env:USERPROFILE|%USERPROFILE%|[A-Z]:[\\/]+Users[\\/]+[^\\/\s'"]+)[\\/]+AppData[\\/]+Local[\\/]+Temp`,
  String.raw`[A-Z]:[\\/]+Windows[\\/]+Temp`,
  String.raw`\[(?:System\.)?IO\.Path\]::GetTempPath\(\)`,
  // macOS / Linux：/tmp、/var/tmp、/private/tmp 与 $TMPDIR；./tmp、build/tmp 这类项目内路径不算
  String.raw`(?<![\w.~$/-])(?:/private)?(?:/var)?/tmp`,
  String.raw`\$TMPDIR`,
  // ${TMPDIR}、${TMPDIR:-/tmp}、${TMPDIR%/} 等带修饰的展开都按 Temp 根算
  String.raw`\$\{TMPDIR(?:[^\w}][^}]*)?\}`,
];
/** ${VAR:-…} / ${VAR=…} 的默认值是 POSIX Temp 根时，VAR 未设置即展开成 Temp 根 */
const POSIX_DEFAULT_TEMP_ROOTS = [
  String.raw`(?:/private)?(?:/var)?/tmp`,
  String.raw`\$TMPDIR`,
  String.raw`\$\{TMPDIR\}`,
];
const PATH_STOP = String.raw`\s'"\x60;|,)&}`;
const DELETE_VERB =
  /(?:^|[\s;|&({'"])(?:Remove-Item|ri|rm|rmdir|rd|del|erase)(?=\s|$)|\.Delete\s*\(|(?:^|[\s;|&({'"])find\s+[\s\S]*(?:-delete(?=\s|$)|-exec(?:dir)?\s+(?:rm|unlink|shred)\b)/i;
const SHELL_INTERPRETER =
  /(?:^|[\s;|&({'"])(?:(?:[A-Za-z]:)?[\\/][^\s;|&({'"]*[\\/])?(?:sh|bash|zsh|dash|fish|ksh|pwsh|powershell|cmd)(?:\.exe)?(?=\s|$)/i;
const MAX_CD_LENGTH = 1_024;
const STARTS_WITH_CD = /^[({\s]*(?:cd|pushd|Set-Location|sl)(?![^\s)}])/i;
const CD_STMT = /^(?:cd|pushd|Set-Location|sl)(?:\s+([\s\S]+))?$/i;
const TEMP_ENV_MUTATION =
  /(?:^|[\s;|&({'"])(?:(?:export|declare|local|typeset|readonly)\s+[^;\n]*\b(?:TMPDIR|TEMP|TMP|LOCALAPPDATA)\b|(?:TMPDIR|TEMP|TMP|LOCALAPPDATA)=|unset\s+[^;\n]*\b(?:TMPDIR|TEMP|TMP|LOCALAPPDATA)\b|\$env:(?:TEMP|TMP|LOCALAPPDATA)\s*=|(?:Set-Item|Remove-Item|Clear-Item|si|ri|del)\s+(?:[^;\n]*[\s'"])?(?<![$])Env:[\\/]?(?:TEMP|TMP|LOCALAPPDATA)\b)/i;
const SYMLINK_CREATION =
  /(?:^|[\s;|&({'"])(?:ln|mklink)(?=\s|$)|(?:SymbolicLink|Junction|HardLink)\b/i;
const UNSAFE_SUBPATH_META = /[*?[\]{},;$`%~]/;

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function normalizedTmpDir(raw?: string): string | null {
  const candidate = (raw ?? tmpdir()).trim().replace(/[\\/]+$/, '');
  if (!candidate || !path.isAbsolute(candidate)) return null;
  if (path.parse(path.resolve(candidate)).root === path.resolve(candidate)) return null;
  return candidate;
}

/** tmpDir 为 null：不加本机运行时 Temp 路径（判远端命令用） */
function tempTokensFor(tmpDir?: string | null): string {
  const extra = tmpDir === null ? null : normalizedTmpDir(tmpDir);
  const tokens = [...BASE_TEMP_TOKENS];
  const defaultRoots = [...POSIX_DEFAULT_TEMP_ROOTS];
  if (extra && !/^\/(?:private\/)?(?:var\/)?tmp$/i.test(extra)) {
    const escaped = escapeRegExp(extra).replace(/(?:\\\/|\\\\)+/g, '[\\\\/]+');
    tokens.push(String.raw`(?<![\w.~$/-])${escaped}`);
    defaultRoots.push(escaped);
  }
  tokens.push(String.raw`\$\{[A-Za-z_]\w*:?[-=](?:${defaultRoots.join('|')})[\\/]*\}`);
  return tokens.join('|');
}

interface TempRootMatcher {
  rootRef: RegExp;
  tempPath: RegExp;
  tempPathInWord: RegExp;
  rootPrefix: RegExp;
}

const GENERIC_TEMP_PREFIXES = new Set(['tmp', 'temp', 'temporary', 'com']);
/** 通配、花括号展开与 extglob 的 !(…)、@(…)、+(…)（?(…)、*(…) 已由 ? / * 覆盖） */
const GLOB_META = /[*?[\]{}]|[!@+]\(/;
/** 路径段里的 extglob 组整体保留（组内可含 | 与空格），不在 | 处截断 */
const EXTGLOB_GROUP = String.raw`[!@?*+]\([^)]*\)`;

/**
 * 判断系统 Temp 根第一层带通配的路径段是否带有明确字面前缀（如 emily_*.cjs、enso-*）：
 * 拒绝无前缀/过短前缀、点或横线开头、未闭合花括号、含变量替换或 .. 穿越，以及 tmp/temp/com 等泛用临时前缀。
 */
function hasSpecificTempWildcardPrefix(segment: string): boolean {
  if (!segment || /[$\x60%~()\\/]/.test(segment) || segment.includes('..')) return false;
  let braceDepth = 0;
  for (const ch of segment) {
    if (ch === '{') braceDepth++;
    else if (ch === '}') {
      if (braceDepth === 0) return false;
      braceDepth--;
    }
  }
  if (braceDepth !== 0) return false;
  const firstMeta = segment.search(GLOB_META);
  if (firstMeta <= 0) return false;
  const prefix = segment.slice(0, firstMeta);
  if (/^[.-]/.test(prefix)) return false;
  const core = prefix.replace(/[._-]+$/, '');
  if (!core || core.replace(/[^\p{L}\p{N}]/gu, '').length < 3) return false;
  return !GENERIC_TEMP_PREFIXES.has(core.toLowerCase());
}

/** 路径段经 shell 展开后可能是 ..：字面 ..、花括号里带 ..（{..,}），或能匹配 .. 的点开头通配（bash 3.2 的 .?、.*、.[.]、.@(.)、.!(x)） */
function mayExpandToParent(segment: string): boolean {
  if (segment === '..') return true;
  if (/[{}]/.test(segment) && segment.includes('..')) return true;
  return /^\.(?:[*?]|\[(?![!^]\.\])|[!@+]\()/.test(segment);
}

/** Temp 根下的相对路径段可能落回根或根下大片内容：去掉 . 与空段后为空、任一段可能展开成 ..、第一层是无明确前缀的通配 */
function reachesTempRootBroadly(segments: readonly string[]): boolean {
  const parts = segments.filter((part) => part !== '' && part !== '.');
  if (parts.length === 0) return true;
  if (parts.some(mayExpandToParent)) return true;
  return GLOB_META.test(parts[0]) && !hasSpecificTempWildcardPrefix(parts[0]);
}

function hasBroadTempRootPath(stmt: string, matcher: TempRootMatcher): boolean {
  const paths = Array.from(stmt.matchAll(matcher.tempPath), (m) => m[1].replace(/['"]/g, ''));
  // 按 shell 单词再扫一遍：引号里带空格的段（"/tmp/a b/../"*）在原文里会被空白截断
  for (const word of tokenizeShell(stmt) ?? []) {
    for (const m of word.matchAll(matcher.tempPathInWord)) paths.push(m[1]);
  }
  return paths.some((p) => reachesTempRootBroadly(p.split(/[\\/]+/)));
}

function buildTempRootMatcher(tmpDir?: string | null): TempRootMatcher {
  const tokens = tempTokensFor(tmpDir);
  // 1) Temp 根本身或根/. 2) 根下某一段整段由变量/命令替换展开（/tmp/$X）：可能为空或 ..，无法确定不是根
  const rootRef = new RegExp(
    [
      String.raw`(?:${tokens})(?:[\\/]+\.?)?(?=$|[${PATH_STOP}*])`,
      String.raw`(?:${tokens})(?:[\\/]+[^\\/${PATH_STOP}]+)*[\\/]+[$\x60%]`,
    ].join('|'),
    'i'
  );
  // 根后的整段路径（含引号、花括号与逗号，交给 reachesTempRootBroadly 按段判）；放在前瞻里，让同一参数里后续的 Temp 根引用也各自命中
  const pathAfter = (stop: string) =>
    new RegExp(
      String.raw`(?:${tokens})(?=([\\/](?:${EXTGLOB_GROUP}|[^${stop}\x60;|&)<>])*))`,
      'gi'
    );
  const tempPath = pathAfter(String.raw`\s`);
  const tempPathInWord = pathAfter('');
  const rootPrefix = new RegExp(String.raw`^(?:${tokens})(?=$|[\\/])`, 'i');
  return { rootRef, tempPath, tempPathInWord, rootPrefix };
}

/** 按引号外 ; / && / || / 后台 & / 换行 拆分为独立语句；管道 | 默认保持在同一语句内，pipes 为 true 时也按 | 拆 */
function splitShellStatements(text: string, pipes = false): string[] {
  return readShellStatements(text, pipes).flatMap(({ text: stmt }) => (stmt ? [stmt] : []));
}

/** 同 splitShellStatements，并带上每条语句后面的分隔符；连续分隔符之间的空语句也保留 */
function readShellStatements(text: string, pipes = false): ShellStatement[] {
  const statements: ShellStatement[] = [];
  let current = '';
  let quote: "'" | '"' | null = null;
  const flush = (end: string) => {
    statements.push({ text: current.trim(), end });
    current = '';
  };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote === "'") {
      current += ch;
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      current += ch;
      if (ch === '\\' && i + 1 < text.length) current += text[++i];
      else if (ch === '"') quote = null;
      continue;
    }
    if (ch === '\\' && i + 1 < text.length) {
      current += ch + text[++i];
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === '\n' || ch === ';') {
      const end = ch === ';' ? (/^;(?:;&|[;&|])?/.exec(text.slice(i, i + 3))?.[0] ?? ch) : ch;
      flush(end);
      i += end.length - 1;
      continue;
    }
    if ((ch === '&' && text[i + 1] === '&') || (ch === '|' && text[i + 1] === '|')) {
      flush(ch + ch);
      i++;
      continue;
    }
    if (pipes && ch === '|') {
      flush(ch);
      continue;
    }
    // 后台执行符号 &（排除重定向 >&、<&、&>）同样作为语句分隔
    if (ch === '&' && text[i - 1] !== '>' && text[i - 1] !== '<' && text[i + 1] !== '>') {
      flush(ch);
      continue;
    }
    current += ch;
  }
  flush('');
  return statements;
}

function tokenizeShell(stmt: string): string[] | null {
  const tokens: string[] = [];
  let current = '';
  let hasToken = false;
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < stmt.length; i++) {
    const ch = stmt[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      else current += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '\\' && i + 1 < stmt.length && /["\\$`\n]/.test(stmt[i + 1])) {
        current += stmt[++i];
      } else if (ch === '"') {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '\\' && i + 1 < stmt.length) {
      // Windows 路径里的反斜杠保留原样（如 C:\Users\...），仅转义空白与引号
      const next = stmt[i + 1];
      if (/[\s'"]/.test(next)) {
        current += next;
        i++;
      } else {
        current += ch;
      }
      hasToken = true;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(current);
        current = '';
        hasToken = false;
      }
      continue;
    }
    current += ch;
    hasToken = true;
  }
  if (quote !== null) return null;
  if (hasToken) tokens.push(current);
  return tokens;
}

/** 去掉子 shell / 命令组的外层括号；结尾的 ) 或 } 只在多于同类开括号时才剥，保留 ${TMPDIR}、!(x) 自身的闭合 */
function stripOuterGroup(stmt: string): string {
  let out = stmt.replace(/^[({\s]+/, '').trimEnd();
  const count = (ch: string) => out.split(ch).length - 1;
  while (out.endsWith(')') || out.endsWith('}')) {
    const close = out.slice(-1);
    if (count(close) <= count(close === ')' ? '(' : '{')) break;
    out = out.slice(0, -1).trimEnd();
  }
  return out;
}

function cdTargetOf(stmt: string): string | null {
  if (!STARTS_WITH_CD.test(stmt)) return null;
  // 目标就在开头，不必读完整段；否则层层嵌套的 cd $(cd $(… 每层都要重读余下全文
  const match = CD_STMT.exec(stripOuterGroup(stmt.slice(0, MAX_CD_LENGTH)));
  if (!match) return null;
  const rest = match[1]?.trim();
  if (!rest) return '~';
  const tokens = tokenizeShell(rest);
  if (!tokens) return null;
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok === '--') return tokens[i + 1] ?? null;
    if (/^-(?:Path|LiteralPath)$/i.test(tok)) return tokens[i + 1] ?? null;
    if (tok.startsWith('-')) continue;
    return tok;
  }
  return null;
}

interface ParsedDeleteCommand {
  cmd: string;
  targets: string[];
  hasFilterOption: boolean;
}

/**
 * cd 之后 cwd 位于 Temp 根下第几层：≤0 为 Temp 根本身或其上层，null 为不在 Temp 内。
 * 绝对目标从 Temp 根起算，相对目标从当前层起算；. 不变，.. 及可能展开成 .. 的段退一层，含变量的段可能为空或 ..，按回到根算。
 */
function cdTempDepth(
  target: string,
  matcher: TempRootMatcher,
  current: number | null
): number | null {
  const root = matcher.rootPrefix.exec(target);
  let depth: number;
  let rest: string;
  if (root) {
    depth = 0;
    rest = target.slice(root[0].length);
  } else if (current !== null && !/^(?:[\\/~$%-]|[A-Za-z]:)/.test(target)) {
    depth = current;
    rest = target;
  } else {
    return null;
  }
  for (const segment of rest.split(/[\\/]+/)) {
    if (segment === '' || segment === '.') continue;
    if (/[$\x60%]/.test(segment)) return 0;
    depth += mayExpandToParent(segment) ? -1 : 1;
  }
  return depth;
}

function parseDeleteStatement(
  stmt: string,
  dialect: 'posix' | 'ps' | 'any'
): ParsedDeleteCommand | null {
  const tokens = tokenizeShell(stmt);
  if (!tokens || tokens.length < 2) return null;
  let i = 0;
  if (dialect !== 'ps') {
    while (i < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=[^$`()]*$/.test(tokens[i])) i++;
  }
  const cmd = tokens[i++];
  if (!cmd) return null;
  let afterDoubleDash = false;
  let hasFilterOption = false;
  const targets: string[] = [];
  for (; i < tokens.length; i++) {
    const tok = tokens[i];
    if (!afterDoubleDash && tok === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && tok.startsWith('-')) {
      if (dialect !== 'posix' && /^-(?:Path|LiteralPath)$/i.test(tok)) {
        if (i + 1 >= tokens.length) return null;
        targets.push(tokens[++i]);
        continue;
      }
      if (dialect !== 'posix' && /^-(?:Include|Exclude|Filter)$/i.test(tok)) {
        hasFilterOption = true;
      }
      continue;
    }
    targets.push(tok);
  }
  return { cmd, targets, hasFilterOption };
}

/** cwd 在 Temp 根下 depth 层时的删除：在根（≤0）里删 .、宽通配或由管道 / xargs 喂目标都算删根；更深时只拦能退回上层的 .. */
function deletesTempRootFromCwd(stmt: string, depth: number): boolean {
  return splitShellStatements(stmt, true).some((segment) => {
    if (!DELETE_VERB.test(segment)) return false;
    const parsed = parseDeleteStatement(stripOuterGroup(segment), 'any');
    // `find -delete`、`ls | xargs rm`、`Get-ChildItem | Remove-Item` 等无显式目标的删除作用于 cwd 内容
    if (!parsed || parsed.targets.length === 0 || /^(?:\S*[\\/])?xargs$/.test(parsed.cmd)) {
      return depth <= 0;
    }
    return parsed.targets.some((target) => {
      // 含变量/命令替换/波浪号（如 $(ls)、$PWD/*、~+/*）都可能解析回当前 Temp 根，保守拦截
      if (depth <= 0 && /[$`%~()]/.test(target)) return true;
      // 明确的纯字面绝对路径（如 /var/log/a.txt 或 C:\foo）不依赖 cwd
      if (/^(?:[\\/]|[A-Za-z]:[\\/])/.test(target)) return false;
      const segments = target.split(/[\\/]+/);
      return depth > 0 ? segments.some(mayExpandToParent) : reachesTempRootBroadly(segments);
    });
  });
}

const SSH_OPTS_WITH_ARG = new Set('BbcDEeFIiJLlmOopQRSWw');
const POSIX_SHELL_CMD = /^(?:\S*\/)?(?:sh|bash|zsh|dash|ksh)$/;
const MAX_NESTED_SCRIPT_DEPTH = 6;

/** ssh 的远端命令或 sh -c 的脚本：拆出来按独立脚本判定，不让同段脚本里别的命令的路径算到 rm 头上 */
function nestedScriptOf(stmt: string): { script: string; remote: boolean } | null {
  const tokens = tokenizeShell(stmt);
  if (!tokens) return null;
  let i = 0;
  while (i < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i])) i++;
  const cmd = tokens[i++];
  if (cmd === undefined) return null;
  if (/^(?:\S*\/)?ssh$/.test(cmd)) {
    for (; i < tokens.length; i++) {
      const tok = tokens[i];
      if (tok === '--') {
        i++;
        break;
      }
      if (!tok.startsWith('-') || tok === '-') break;
      for (let j = 1; j < tok.length; j++) {
        if (!SSH_OPTS_WITH_ARG.has(tok[j])) continue;
        if (j === tok.length - 1) i++;
        break;
      }
    }
    if (i >= tokens.length) return null;
    // 远端 shell 会把 host 之后的参数用空格拼起来重新解析
    return { script: tokens.slice(i + 1).join(' '), remote: true };
  }
  if (!POSIX_SHELL_CMD.test(cmd)) return null;
  let sawC = false;
  for (; i < tokens.length; i++) {
    const tok = tokens[i];
    if (!tok.startsWith('-') || tok === '-' || tok === '--') break;
    if (/^-[A-Za-z]*c[A-Za-z]*$/.test(tok)) sawC = true;
    else if (tok === '-o' || tok === '+o') i++;
  }
  if (tokens[i] === '--') i++;
  // 脚本后还有位置参数（sh -c 'rm -rf "$1"' _ /tmp）时路径在外层，退回整句判定
  return sawC && i === tokens.length - 1 ? { script: tokens[i], remote: false } : null;
}

const REMOTE_TEMP_ROOT_MATCHER = buildTempRootMatcher(null);

/** 整条替换就是命令本身：它的输出会被当成命令执行 */
const RUNS_SUBSTITUTION_OUTPUT = /^[({\s]*"?\$\(/;
/** 只把参数当文字记下来的命令：提交说明、PR 与 issue 正文；写在替换里时前面可以先 cd */
const TEXT_ARGUMENT_CMD =
  /^[({\s]*(?:cd\s[^;&|\n]+(?:&&|;)\s*)?(?:[A-Za-z_]\w*=\S*\s+)*(?:git(?:\s+(?:-[Cc]\s+\S+|--?[a-z][\w=./-]*))*\s+(?:commit|tag|notes|merge)|(?:gh|glab)\s+(?:pr|mr|issue|release))\s/;

interface ScanScope {
  matcher: TempRootMatcher;
  dialect: DcgDialect;
  /** cwd 在 Temp 根下第几层，见 cdTempDepth */
  tempDepth: number | null;
  /** 嵌套脚本层数 */
  depth: number;
}

function scanTempRootDeletes(command: string, scope: ScanScope): boolean {
  const { matcher, dialect, depth } = scope;
  const nestable = depth < MAX_NESTED_SCRIPT_DEPTH;
  const { text, substitutions } = splitSubshells(command, {
    extract: nestable && dialect === 'posix',
    runsBody: (head) => SHELL_INTERPRETER.test(head),
  });
  const checked = new Set<string>();
  const statements = readShellStatements(text);
  const steps = dialect === 'posix' ? shellSteps(statements) : linearSteps(statements);
  return walkTempDepth(steps, matcher, scope.tempDepth, (statement, stmt, tempDepth) => {
    const inner = substitutionsIn(statement, substitutions);
    // 替换在子 shell 里执行：沿用当前 cwd，里面的 cd 不带出来
    for (const { script } of inner) {
      // 循环体、函数体与未闭合 heredoc 之后的替换会读到多次，同一脚本只判一次
      const key = `${tempDepth}:${script}`;
      if (checked.has(key)) continue;
      checked.add(key);
      if (scanTempRootDeletes(script, { ...scope, tempDepth, depth: depth + 1 })) return true;
    }
    const full = restoreSubstitutions(stmt, substitutions);
    const nested = nestable ? nestedScriptOf(full) : null;
    if (nested) {
      // 远端路径属于远端机器：按 POSIX 共享 Temp 根判，不套本机 Temp 路径与本机 cwd
      const target = nested.remote
        ? { matcher: REMOTE_TEMP_ROOT_MATCHER, tempDepth: null }
        : { matcher, tempDepth };
      return scanTempRootDeletes(nested.script, { dialect, ...target, depth: depth + 1 });
    }
    // 替换的输出可能成为删除目标或被当成脚本执行时，连同替换原文一起判
    const usesOutput =
      DELETE_VERB.test(stmt) ||
      RUNS_SUBSTITUTION_OUTPUT.test(stmt) ||
      inner.some(
        ({ quoted, breaksOut, script }) =>
          quoted && (breaksOut || !(TEXT_ARGUMENT_CMD.test(stmt) || TEXT_ARGUMENT_CMD.test(script)))
      );
    if (!usesOutput || !DELETE_VERB.test(full)) return false;
    if (matcher.rootRef.test(full) || hasBroadTempRootPath(full, matcher)) return true;
    return tempDepth !== null && deletesTempRootFromCwd(full, tempDepth);
  });
}

/** PowerShell 没有 POSIX 的关键字与子 shell：逐条语句顺序看 */
function linearSteps(statements: readonly ShellStatement[]): ShellStep[] {
  return statements.flatMap(({ text }): ShellStep[] =>
    text
      ? [
          { op: 'command', name: '', text, piped: false },
          { op: 'end', statement: text, text },
        ]
      : []
  );
}

/** 两种可能的 cwd 取离 Temp 根更近的；不在 Temp 里（null）不构成危险 */
function nearerRoot(a: number | null, b: number | null): number | null {
  if (a === null || b === null) return a ?? b;
  return Math.min(a, b);
}

interface CwdFrame {
  kind: Extract<ShellStep, { op: 'open' }>['kind'];
  at: number;
  /** 进入时的 cwd */
  entry: number | null;
  /** 外层当前命令开始时的 cwd */
  element: number | null;
  /** 换到下一个分支、或一个分支都不执行时的 cwd */
  alternative: number | null;
  /** 已读完的分支结束时的 cwd */
  finished: number | null;
  optional: boolean;
  defines?: string;
  bodyAt?: number;
  /** 函数调用：执行完回到哪一步 */
  call?: { returnTo: number; seen: number | null | undefined };
}

/**
 * 按执行顺序跟踪 cwd 在 Temp 根下第几层，对每条语句调用 check，返回是否有一条命中。
 * 分支与循环体不一定执行，取各种可能里离根最近的；循环体最多走两遍，函数体在定义处与每次调用处各走一遍。
 */
function walkTempDepth(
  steps: readonly ShellStep[],
  matcher: TempRootMatcher,
  startDepth: number | null,
  check: (statement: string, text: string, tempDepth: number | null) => boolean
): boolean {
  const frames: CwdFrame[] = [];
  const functions = new Map<string, number>();
  const active = new Set<number>();
  const checked = new Set<string>();
  // 重走循环体与函数体的总步数上限，防止互相调用的函数指数级展开
  let budget = steps.length * 4 + 1_000;
  let cwd = startDepth;
  let element = startDepth;
  // 当前语句里各条命令开始时的 cwd；undefined 表示还没有命令
  let seen: number | null | undefined;
  let call: (CwdFrame['call'] & { optional: boolean }) | undefined;

  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    const frame = frames.at(-1);
    budget--;
    if (step.op === 'command') {
      seen = seen === undefined ? cwd : nearerRoot(seen, cwd);
      element = cwd;
      const target = cdTargetOf(step.text);
      if (target !== null) {
        const next = cdTempDepth(target, matcher, cwd);
        cwd = step.piped ? nearerRoot(cwd, next) : next;
        continue;
      }
      const body = functions.get(step.name);
      if (body === undefined || active.has(body) || budget <= 0) continue;
      active.add(body);
      call = { returnTo: i, seen, optional: step.piped };
      i = body - 1;
    } else if (step.op === 'open') {
      const plain = step.kind === 'subshell' || step.kind === 'group';
      frames.push({
        kind: step.kind,
        at: i,
        entry: cwd,
        element,
        alternative: plain ? null : cwd,
        finished: null,
        optional: call ? call.optional : step.optional,
        defines: call ? undefined : step.defines,
        call,
      });
      call = undefined;
    } else if (step.op === 'pipe') {
      cwd = nearerRoot(cwd, element);
    } else if (step.op === 'end') {
      const depth = seen === undefined ? cwd : seen;
      seen = undefined;
      const key = `${i}:${depth}`;
      if (checked.has(key)) continue;
      checked.add(key);
      if (check(step.statement, step.text, depth)) return true;
    } else if (!frame) {
    } else if (step.op === 'body') {
      frame.alternative = cwd;
      frame.bodyAt ??= i;
    } else if (step.op === 'next') {
      frame.finished = nearerRoot(frame.finished, cwd);
      cwd = step.falls ? nearerRoot(frame.alternative, cwd) : frame.alternative;
      if (step.last) frame.alternative = null;
    } else {
      const { kind, bodyAt, entry } = frame;
      const again = nearerRoot(frame.alternative, cwd);
      if (kind === 'loop' && bodyAt !== undefined && again !== frame.alternative && budget > 0) {
        frame.alternative = again;
        frame.bodyAt = undefined;
        cwd = again;
        i = bodyAt;
        continue;
      }
      frames.pop();
      cwd = kind === 'subshell' ? entry : nearerRoot(frame.finished, again);
      if (frame.optional) cwd = nearerRoot(cwd, entry);
      element = kind === 'subshell' ? frame.element : entry;
      if (frame.defines !== undefined) {
        functions.set(frame.defines, frame.at);
        cwd = entry;
      }
      if (frame.call) {
        active.delete(frame.at);
        ({ returnTo: i, seen } = frame.call);
      }
    }
  }
  return false;
}

/** 命令里有删除动作且作用于系统 Temp 根：按语句判定，不跨无关命令误拼，也不吞掉 cd /tmp && rm -rf * */
export function deletesTempRoot(
  command: string,
  opts?: { tmpDir?: string; dialect?: DcgDialect }
): boolean {
  return scanTempRootDeletes(command, {
    matcher: buildTempRootMatcher(opts?.tmpDir),
    dialect: opts?.dialect ?? 'posix',
    tempDepth: null,
    depth: 0,
  });
}

const TEMP_SUBPATH_GENERAL_RULES: ReadonlySet<string> = new Set([
  'core.filesystem:rm-rf-general',
  'core.filesystem:rm-r-f-separate',
  'core.filesystem:rm-recursive-force-long',
  'core.filesystem:rm-recursive-general',
  'core.filesystem:unlink-general',
  'core.filesystem:powershell-remove-item-recursive',
]);
/** macOS os.tmpdir() 下会话专属目录可能触发 root-home 规则：绝不开放通用 /tmp 豁免，只允许精确命中会话专属目录 */
const SESSION_TEMP_ONLY_RULES: ReadonlySet<string> = new Set([
  'core.filesystem:rm-rf-root-home',
  'core.filesystem:rm-r-f-separate-root-home',
  'core.filesystem:rm-recursive-force-root-home',
]);

export type TempSubpathExemptScope = 'temp-subpath' | 'session-only';

export const isTempSubpathExemptibleHit = (hit: CommandGuardHit): TempSubpathExemptScope | null => {
  if (hit.decision !== undefined && hit.decision !== 'deny') return null;
  if (TEMP_SUBPATH_GENERAL_RULES.has(hit.ruleId)) return 'temp-subpath';
  if (SESSION_TEMP_ONLY_RULES.has(hit.ruleId)) return 'session-only';
  return null;
};

const POSIX_DELETE_CMDS = new Set(['rm', 'rmdir', 'unlink']);
const PS_DELETE_CMDS = new Set(['remove-item', 'ri', 'rd', 'del', 'erase']);

export interface SafeTempStripOptions {
  tmpDir?: string;
  envTmpDir?: string;
  sessionTempDir?: string | null;
  /** true 时仅允许会话专属临时目录本身或其纯字面子路径（用于 root-home 规则收紧） */
  sessionOnly?: boolean;
}

function matchTempPrefix(
  target: string,
  dialect: 'posix' | 'ps',
  opts?: SafeTempStripOptions
): { rest: string; exactOwned?: boolean } | null {
  const sessionDir = opts?.sessionTempDir?.trim().replace(/[\\/]+$/, '');
  if (sessionDir && path.isAbsolute(sessionDir)) {
    const normSession = sessionDir.replace(/\\/g, '/');
    const normTarget = target.replace(/\\/g, '/').replace(/\/+$/, '');
    const fold = dialect === 'ps' || process.platform !== 'linux';
    const a = fold ? normTarget.toLowerCase() : normTarget;
    const b = fold ? normSession.toLowerCase() : normSession;
    if (a === b) return { rest: '', exactOwned: true };
    if (a.startsWith(`${b}/`)) return { rest: normTarget.slice(normSession.length + 1) };
  }
  if (opts?.sessionOnly) return null;

  const prefixPatterns: RegExp[] = [];
  if (dialect === 'posix') {
    prefixPatterns.push(/^\/(?:private\/)?(?:var\/)?tmp\//);
    // 只有当前进程环境里 TMPDIR 非空且是合法绝对路径时，才允许 $TMPDIR/<subpath>（防 Linux 空 TMPDIR 退化成 /<subpath>）
    const envTmp = normalizedTmpDir(opts?.envTmpDir ?? process.env.TMPDIR ?? '');
    if (envTmp) {
      prefixPatterns.push(/^\$(?:TMPDIR|\{TMPDIR\})\//);
    }
  } else {
    prefixPatterns.push(
      /^(?:\$env:(?:TEMP|TMP)|\$\{env:(?:TEMP|TMP)\}|%(?:TEMP|TMP)%)[\\/]/i,
      /^(?:\$env:LOCALAPPDATA|\$\{env:LOCALAPPDATA\}|%LOCALAPPDATA%)[\\/]+Temp[\\/]/i
    );
  }

  const runtimeTmp = normalizedTmpDir(opts?.tmpDir);
  if (runtimeTmp) {
    const escaped = escapeRegExp(runtimeTmp).replace(/(?:\\\/|\\\\)+/g, '[\\\\/]');
    prefixPatterns.push(new RegExp(`^${escaped}[\\\\/]`, dialect === 'ps' ? 'i' : ''));
  }

  for (const re of prefixPatterns) {
    const m = re.exec(target);
    if (m) return { rest: target.slice(m[0].length) };
  }
  return null;
}

function isSafeTempSubpath(
  target: string,
  dialect: 'posix' | 'ps',
  opts?: SafeTempStripOptions
): boolean {
  if (!target) return false;
  const matched = matchTempPrefix(target, dialect, opts);
  if (!matched) return false;
  if (matched.exactOwned) return true;
  const rest = matched.rest.replace(/[\\/]+$/, '');
  if (!rest) return false;
  // 严禁任何通配符、花括号展开、逗号数组、变量/命令替换与波浪号：只放行纯字面具体子路径
  if (UNSAFE_SUBPATH_META.test(rest)) return false;
  const segments = rest.split(/[\\/]+/);
  if (segments.length === 0) return false;
  if (segments.some((seg) => seg === '' || seg === '.' || seg.includes('..'))) return false;
  return true;
}

function isPureSafeTempDeleteStatement(
  stmt: string,
  dialect: 'posix' | 'ps',
  opts?: SafeTempStripOptions
): boolean {
  // 管道、后台 &、重定向、命令替换、子 shell 一律保守不放行
  if (/[|&<>`()]|\$\(/.test(stmt)) return false;
  const parsed = parseDeleteStatement(stmt, dialect);
  if (!parsed || parsed.hasFilterOption || parsed.targets.length === 0) return false;
  if (dialect === 'posix' && !POSIX_DELETE_CMDS.has(parsed.cmd)) return false;
  if (dialect === 'ps' && !PS_DELETE_CMDS.has(parsed.cmd.toLowerCase())) return false;
  return parsed.targets.every((target) => isSafeTempSubpath(target, dialect, opts));
}

/**
 * 完全放行模式下，从命令中剥离已严格验证的「明确临时子目录/文件删除」语句：
 * - 若任何删除语句不是明确临时子路径（或命中 Temp 根删除），整体返回 null（照常拦截）；
 * - 含 heredoc、修改临时目录环境变量或创建符号链接时保守返回 null（防止剥离丢内容或路径劫持）；
 * - 若全部删除语句都安全，返回其余非删除语句原文 `remaining` 供守卫复检。
 */
export function stripSafeTempSubpathDeletes(
  tool: string,
  command: string,
  opts?: SafeTempStripOptions
): { remaining: string } | null {
  const dialect = dcgDialect(tool);
  if (!dialect || deletesTempRoot(command, { ...opts, dialect })) return null;
  if (command.includes('<<')) {
    const { hasHeredoc, substitutions } = splitSubshells(command, {
      extract: dialect === 'posix',
      runsBody: () => false,
    });
    if (hasHeredoc || substitutions.some(({ raw }) => raw.includes('<<'))) return null;
  }
  if (TEMP_ENV_MUTATION.test(command) || SYMLINK_CREATION.test(command)) return null;
  const statements = splitShellStatements(command);
  const remaining: string[] = [];
  let stripped = 0;
  for (const stmt of statements) {
    if (!DELETE_VERB.test(stmt)) {
      remaining.push(stmt);
      continue;
    }
    if (!isPureSafeTempDeleteStatement(stmt, dialect, opts)) return null;
    stripped++;
  }
  if (stripped === 0) return null;
  return { remaining: remaining.join('\n') };
}

/** 内置 Temp 根删除规则先于 dcg 判定；仅在开启受保护操作确认或 dcg 时挂载 */
export function withTempRootGuard(inner: CommandGuard | undefined): CommandGuard {
  return (tool, command, signal, options) => {
    const dialect = options?.dialect ?? dcgDialect(tool);
    if (dialect && deletesTempRoot(command, { dialect })) {
      return Promise.resolve({ ruleId: TEMP_ROOT_RULE_ID, reason: TEMP_ROOT_REASON });
    }
    return inner ? inner(tool, command, signal, options) : Promise.resolve(null);
  };
}

/** 会话级命令守卫装配：受保护操作确认与 dcg 均关闭时不挂载，避免 full 档暗中弹窗 */
export function resolveSessionCommandGuard(options: {
  protectedFloor: boolean;
  dcgPath?: string;
  dcgExtraPacks?: readonly string[];
  dcgExemptRules?: readonly string[];
}): CommandGuard | undefined {
  const dcg = options.dcgPath
    ? withDcgExemptions(
        createDcgGuard(options.dcgPath, undefined, options.dcgExtraPacks ?? []),
        options.dcgExemptRules ?? []
      )
    : undefined;
  if (!options.protectedFloor && !dcg) return undefined;
  return withTempRootGuard(dcg);
}

const DCG_RECHECK_UNAVAILABLE_REASON =
  'Command guard could not finish rechecking the remaining command; confirm before running.';

export function createDcgGuard(
  binaryPath: string,
  timeoutMs = 1500,
  extraPacks: readonly string[] = []
): CommandGuard {
  return (tool, command, signal, options) => {
    const dialect = options?.dialect ?? dcgDialect(tool);
    const failClosed = options?.failClosedOnError === true;
    const errorResult = (): CommandGuardHit | null =>
      failClosed
        ? {
            ruleId: DCG_INVALID_VERDICT_RULE_ID,
            reason: DCG_RECHECK_UNAVAILABLE_REASON,
            decision: 'ask',
          }
        : null;
    if (!dialect || !command.trim()) return Promise.resolve(null);
    if (signal?.aborted) return Promise.resolve(errorResult());
    return new Promise((resolve) => {
      let stdout = '';
      let settled = false;
      const argv = ['--robot', 'test', '--dialect', dialect];
      // --with-packs 只能由 0.17.2+ 二进制识别；版本门控在 Main 侧下发前完成
      if (extraPacks.length > 0) argv.push('--with-packs', extraPacks.join(','));
      argv.push(command);
      const child = spawn(binaryPath, argv, {
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
        env: { ...process.env, DCG_ROBOT: '1' },
      });
      const finish = (hit: CommandGuardHit | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        resolve(hit);
      };
      const onAbort = () => {
        child.kill('SIGKILL');
        finish(errorResult());
      };
      const timer = setTimeout(onAbort, timeoutMs);
      signal?.addEventListener('abort', onAbort, { once: true });
      child.stdout.on('data', (chunk: Buffer) => {
        stdout = (stdout + chunk.toString()).slice(0, MAX_OUTPUT);
      });
      child.on('error', () => finish(errorResult()));
      child.on('close', (code) =>
        finish(code === null ? errorResult() : parseDcgVerdict(code, stdout))
      );
    });
  };
}
