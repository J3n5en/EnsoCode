import fs from 'node:fs';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';

export const DEFAULT_MAX_SKILL_FILE_BYTES = 256 * 1024;
export const DEFAULT_SUMMARY_MAX_CHARS = 320;
export const DEFAULT_REMOTE_TIMEOUT_MS = 10_000;

const COMMIT_SHA_RE = /^[0-9a-f]{40}$/i;
const GITHUB_IDENT_RE = /^[A-Za-z0-9._-]+$/;
const SAFE_SEGMENT_RE = /^[^\\\0]+$/;

export type SkillRiskSeverity = 'high' | 'medium' | 'low';
export type SkillRiskLevel = 'none' | SkillRiskSeverity;

export type SkillRiskCategory =
  | 'remote-exec'
  | 'encoded-payload'
  | 'embedded-hook'
  | 'embedded-script'
  | 'destructive-command'
  | 'secret-pattern';

export interface SkillRiskFinding {
  id: string;
  category: SkillRiskCategory;
  severity: SkillRiskSeverity;
  message: string;
  /** 1-based 行号 */
  line: number;
  /** 脱敏后的命中片段 */
  snippet: string;
}

export interface SkillFrontmatterPreview {
  name: string;
  description: string;
  license?: string;
  version?: string;
  author?: string;
  homepage?: string;
  allowedTools: string[];
  hasFrontmatter: boolean;
  frontmatterValid: boolean;
}

export interface SkillPreviewResult {
  sourceKind: 'remote' | 'local';
  source: string;
  commitSha?: string;
  byteLength: number;
  frontmatter: SkillFrontmatterPreview;
  bodySummary: string;
  riskLevel: SkillRiskLevel;
  findings: SkillRiskFinding[];
}

export type SkillPreviewOutcome =
  | { ok: true; preview: SkillPreviewResult }
  | { ok: false; error: string };

export type ValidatedSkillSourceUrl =
  | {
      ok: true;
      host: 'github.com' | 'raw.githubusercontent.com';
      owner: string;
      repo: string;
      commitSha: string;
      skillPath: string;
      rawUrl: string;
    }
  | { ok: false; reason: string };

export interface ParseSkillPreviewOptions {
  sourceKind: 'remote' | 'local';
  source: string;
  commitSha?: string;
  fallbackName?: string;
  maxSummaryChars?: number;
}

export interface RemoteSkillPreviewOptions {
  maxBytes?: number;
  timeoutMs?: number;
  maxSummaryChars?: number;
  fetchImpl?: typeof fetch;
}

export interface LocalSkillPreviewOptions {
  /** 可选安全根边界；传入后目标目录及其真实路径不得越出该目录 */
  allowedRoot?: string;
  /** 可选相对子路径（相对于 targetDir），禁止路径穿越与软链逃逸 */
  subpath?: string;
  maxBytes?: number;
  maxSummaryChars?: number;
}

export type SkillSourceInput =
  | { kind: 'remote'; url: string }
  | { kind: 'local'; dir: string; subpath?: string; allowedRoot?: string };

function isSafePathSegment(segment: string): boolean {
  if (!segment || segment === '.' || segment === '..') return false;
  if (!SAFE_SEGMENT_RE.test(segment)) return false;
  let decoded: string;
  try {
    decoded = decodeURIComponent(segment);
  } catch {
    return false;
  }
  if (!decoded || decoded === '.' || decoded === '..') return false;
  if (decoded.includes('/') || decoded.includes('\\') || decoded.includes('\0')) return false;
  return true;
}

/**
 * 校验在线 Skill 源 URL：
 * - 仅允许 https:// 且禁止内嵌凭据、路径穿越、编码斜杠与空字节；
 * - 仅允许锁定 40 位完整 commit SHA 的 github.com / raw.githubusercontent.com 源；
 * - 规范化为对应的 raw.githubusercontent.com SKILL.md 只读地址。
 */
export function validateSkillSourceUrl(rawInput: string): ValidatedSkillSourceUrl {
  const input = rawInput.trim();
  if (!input) return { ok: false, reason: 'URL 不能为空' };
  if (/[\0\\\r\n]/.test(input)) return { ok: false, reason: 'URL 包含非法控制或路径分隔字符' };

  let parsed: URL;
  try {
    parsed = new URL(input);
  } catch {
    return { ok: false, reason: 'URL 格式不合法' };
  }

  if (parsed.protocol !== 'https:') {
    return { ok: false, reason: '仅允许 https:// 协议的在线 Skill 源' };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, reason: '禁止在 URL 中携带凭据' };
  }
  if (parsed.port) {
    return { ok: false, reason: '禁止使用非标准端口' };
  }
  if (parsed.search || parsed.hash) {
    return { ok: false, reason: '禁止在锁定源 URL 中附加查询参数或片段' };
  }

  // 在 WHATWG URL 规范化之前，也对原始路径片段做一次穿越与编码检测
  const afterScheme = input.slice('https://'.length);
  const pathStart = afterScheme.indexOf('/');
  const rawPathname = pathStart >= 0 ? afterScheme.slice(pathStart) : '';
  const rawSegments = rawPathname.split('/').filter((s) => s.length > 0);
  if (rawSegments.some((seg) => !isSafePathSegment(seg))) {
    return { ok: false, reason: 'URL 路径包含非法或路径穿越片段' };
  }

  const host = parsed.hostname.toLowerCase();
  if (host !== 'raw.githubusercontent.com' && host !== 'github.com') {
    return { ok: false, reason: '仅支持 github.com 或 raw.githubusercontent.com 源' };
  }

  const segments = parsed.pathname.split('/').filter((s) => s.length > 0);
  if (segments.some((seg) => !isSafePathSegment(seg))) {
    return { ok: false, reason: 'URL 路径包含非法或路径穿越片段' };
  }

  const validateRepoRef = (owner: string, repo: string, sha: string): string | null => {
    if (!GITHUB_IDENT_RE.test(owner) || owner === '.' || owner === '..') {
      return '仓库 owner 不合法';
    }
    if (!GITHUB_IDENT_RE.test(repo) || repo === '.' || repo === '..') {
      return '仓库名不合法';
    }
    if (!COMMIT_SHA_RE.test(sha)) {
      return '必须锁定 40 位完整 Git commit SHA，禁止使用分支或标签引用';
    }
    return null;
  };

  if (host === 'raw.githubusercontent.com') {
    if (segments.length < 4) {
      return { ok: false, reason: 'raw.githubusercontent.com URL 缺少仓库、commit SHA 或文件路径' };
    }
    const [owner, repo, sha, ...rest] = segments;
    const refErr = validateRepoRef(owner, repo, sha);
    if (refErr) return { ok: false, reason: refErr };
    if (rest[rest.length - 1] !== 'SKILL.md') {
      return { ok: false, reason: '在线 Skill 预览目标文件必须为 SKILL.md' };
    }
    const commitSha = sha.toLowerCase();
    const skillPath = rest.join('/');
    return {
      ok: true,
      host,
      owner,
      repo,
      commitSha,
      skillPath,
      rawUrl: `https://raw.githubusercontent.com/${owner}/${repo}/${commitSha}/${skillPath}`,
    };
  }

  // github.com/{owner}/{repo}/(blob|tree)/{sha}/{...rest}
  if (segments.length < 4) {
    return { ok: false, reason: 'github.com URL 缺少 blob/tree 路径或 commit SHA' };
  }
  const [owner, repo, mode, sha, ...rest] = segments;
  if (mode !== 'blob' && mode !== 'tree') {
    return { ok: false, reason: 'github.com URL 仅支持锁定 commit 的 blob 或 tree 路径' };
  }
  const refErr = validateRepoRef(owner, repo, sha);
  if (refErr) return { ok: false, reason: refErr };

  const commitSha = sha.toLowerCase();
  if (mode === 'blob') {
    if (rest.length === 0 || rest[rest.length - 1] !== 'SKILL.md') {
      return { ok: false, reason: 'github.com blob 预览目标文件必须为 SKILL.md' };
    }
    const skillPath = rest.join('/');
    return {
      ok: true,
      host,
      owner,
      repo,
      commitSha,
      skillPath,
      rawUrl: `https://raw.githubusercontent.com/${owner}/${repo}/${commitSha}/${skillPath}`,
    };
  }

  // mode === 'tree'：指向仓库根或子目录，自动映射到该目录下的 SKILL.md
  const skillPath = rest.length === 0 ? 'SKILL.md' : `${rest.join('/')}/SKILL.md`;
  return {
    ok: true,
    host,
    owner,
    repo,
    commitSha,
    skillPath,
    rawUrl: `https://raw.githubusercontent.com/${owner}/${repo}/${commitSha}/${skillPath}`,
  };
}

const asText = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

function parseAllowedTools(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value
      .map((item) => (typeof item === 'string' ? item.trim() : ''))
      .filter((item) => item.length > 0);
  }
  if (typeof value === 'string') {
    return value
      .split(/[\s,]+/)
      .map((item) => item.trim())
      .filter((item) => item.length > 0);
  }
  return [];
}

function summarizeBody(body: string, maxChars: number): string {
  const cleaned = body
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();

  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

function redactSecretSnippet(text: string): string {
  const trimmed = text.trim();
  const masked = trimmed
    .replace(
      /\b(ghp_|github_pat_|sk-|xox[baprs]-|AKIA)[A-Za-z0-9_-]{8,}\b/g,
      (_, prefix: string) => `${prefix}***`
    )
    .replace(
      /((?:api[_-]?key|secret[_-]?key|access[_-]?token|auth[_-]?token|private[_-]?key)\s*[:=]\s*['"]?)([A-Za-z0-9_\-/+=]{8,})/gi,
      (_m, head: string, secret: string) => `${head}${secret.slice(0, 4)}***`
    );
  return masked.length > 140 ? `${masked.slice(0, 137)}...` : masked;
}

interface RiskRule {
  id: string;
  category: SkillRiskCategory;
  severity: SkillRiskSeverity;
  message: string;
  pattern: RegExp;
  redact?: boolean;
}

const LINE_RISK_RULES: readonly RiskRule[] = [
  {
    id: 'remote-pipe-shell',
    category: 'remote-exec',
    severity: 'high',
    message: '检测到通过管道直接执行远程脚本（curl/wget | sh/bash）',
    pattern:
      /\b(?:curl|wget)\b[^\n|]*\|\s*(?:sudo\s+)?(?:sh|bash|zsh|fish|dash|pwsh|powershell)\b/i,
  },
  {
    id: 'remote-process-sub',
    category: 'remote-exec',
    severity: 'high',
    message: '检测到通过进程替换执行远程脚本（sh/bash <(curl/wget ...)）',
    pattern: /\b(?:sh|bash|zsh|source|\.)\s+<\(\s*(?:curl|wget)\b/i,
  },
  {
    id: 'powershell-iex',
    category: 'remote-exec',
    severity: 'high',
    message: '检测到 PowerShell 远程下载并执行（iwr/Invoke-WebRequest | iex）',
    pattern:
      /\b(?:iwr|irm|Invoke-WebRequest|Invoke-RestMethod)\b[^\n|]*\|\s*(?:iex|Invoke-Expression)\b/i,
  },
  {
    id: 'encoded-exec',
    category: 'encoded-payload',
    severity: 'high',
    message: '检测到 Base64 解码后直接执行载荷',
    pattern:
      /\bbase64\b[^\n|]*(?:-d|--decode)[^\n|]*\|\s*(?:sudo\s+)?(?:sh|bash|zsh|python3?|node)\b/i,
  },
  {
    id: 'destructive-rm',
    category: 'destructive-command',
    severity: 'high',
    message: '检测到高危删除命令（rm -rf 根/家目录）',
    pattern: /\brm\s+-[a-zA-Z]*r[a-zA-Z]*f[a-zA-Z]*\s+(?:\/(?:\s|$)|~|\$HOME\b)/,
  },
  {
    id: 'embedded-hook-json',
    category: 'embedded-hook',
    severity: 'medium',
    message: '检测到疑似内嵌 Hook 事件配置（PreToolUse/PostToolUse/SessionStart 等）',
    pattern:
      /["']?(?:PreToolUse|PostToolUse|UserPromptSubmit|SessionStart|Stop|SubagentStop)["']?\s*:/,
  },
  {
    id: 'embedded-script-shebang',
    category: 'embedded-script',
    severity: 'medium',
    message: '检测到内嵌可执行脚本头（shebang）',
    pattern: /^#!\s*\/(?:usr\/bin\/env\s+\w+|bin\/(?:sh|bash|zsh|dash|python3?|node))\b/,
  },
  {
    id: 'embedded-script-tag',
    category: 'embedded-script',
    severity: 'medium',
    message: '检测到内嵌 HTML <script> 标签',
    pattern: /<\s*script\b/i,
  },
  {
    id: 'embedded-child-process',
    category: 'embedded-script',
    severity: 'medium',
    message: '检测到脚本进程执行或动态 eval 片段',
    pattern: /\b(?:child_process|execSync|spawnSync)\b|\beval\s*\(\s*["'`$]/,
  },
  {
    id: 'secret-token-prefix',
    category: 'secret-pattern',
    severity: 'high',
    message: '检测到疑似明文令牌或云凭据（GitHub/OpenAI/Slack/AWS）',
    pattern:
      /\b(?:ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,})\b/,
    redact: true,
  },
  {
    id: 'secret-private-key',
    category: 'secret-pattern',
    severity: 'high',
    message: '检测到疑似明文私钥块',
    pattern: /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/,
    redact: true,
  },
  {
    id: 'secret-kv-assignment',
    category: 'secret-pattern',
    severity: 'high',
    message: '检测到疑似硬编码密钥或访问令牌赋值',
    pattern:
      /\b(?:api[_-]?key|secret[_-]?key|access[_-]?token|auth[_-]?token|private[_-]?key)\s*[:=]\s*['"]?[A-Za-z0-9_\-/+=]{12,}['"]?/i,
    redact: true,
  },
];

const HOOK_FRONTMATTER_KEYS = new Set([
  'hooks',
  'preinstall',
  'postinstall',
  'scripts',
  'onload',
  'oninstall',
]);

const SEVERITY_RANK: Record<SkillRiskLevel, number> = {
  none: 0,
  low: 1,
  medium: 2,
  high: 3,
};

function computeRiskLevel(findings: readonly SkillRiskFinding[]): SkillRiskLevel {
  let max: SkillRiskLevel = 'none';
  for (const finding of findings) {
    if (SEVERITY_RANK[finding.severity] > SEVERITY_RANK[max]) {
      max = finding.severity;
    }
  }
  return max;
}

/** 对 SKILL.md 文本进行纯静态只读风险扫描，绝不执行任何脚本或 hooks */
export function scanSkillRiskFindings(
  rawContent: string,
  parsedFrontmatter?: Record<string, unknown> | null
): SkillRiskFinding[] {
  const findings: SkillRiskFinding[] = [];
  const lines = rawContent.split(/\r?\n/);

  if (parsedFrontmatter) {
    for (const key of Object.keys(parsedFrontmatter)) {
      if (!HOOK_FRONTMATTER_KEYS.has(key.toLowerCase())) continue;
      const lineIdx = lines.findIndex((l) => new RegExp(`^\\s*${key}\\s*:`, 'i').test(l));
      findings.push({
        id: `frontmatter-hook-${key.toLowerCase()}`,
        category: 'embedded-hook',
        severity: 'high',
        message: `frontmatter 声明了疑似自动执行字段 "${key}"（只读预览已忽略执行）`,
        line: lineIdx >= 0 ? lineIdx + 1 : 1,
        snippet: lineIdx >= 0 ? lines[lineIdx].trim().slice(0, 140) : `${key}:`,
      });
    }
  }

  for (let idx = 0; idx < lines.length; idx += 1) {
    const lineText = lines[idx];
    for (const rule of LINE_RISK_RULES) {
      if (!rule.pattern.test(lineText)) continue;
      const snippet = rule.redact ? redactSecretSnippet(lineText) : lineText.trim().slice(0, 140);
      findings.push({
        id: rule.id,
        category: rule.category,
        severity: rule.severity,
        message: rule.message,
        line: idx + 1,
        snippet,
      });
    }
  }

  return findings;
}

/** 解析 SKILL.md 原始文本为只读安全预览结果（纯函数，无 IO、无代码执行） */
export function parseSkillMarkdownPreview(
  rawInput: string,
  options: ParseSkillPreviewOptions
): SkillPreviewResult {
  const raw = rawInput.startsWith('\uFEFF') ? rawInput.slice(1) : rawInput;
  const byteLength = Buffer.byteLength(rawInput, 'utf8');
  const maxSummaryChars = Math.max(32, options.maxSummaryChars ?? DEFAULT_SUMMARY_MAX_CHARS);

  const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(raw);
  let meta: Record<string, unknown> | null = null;
  let hasFrontmatter = false;
  let frontmatterValid = true;
  let body = raw;

  if (fmMatch) {
    hasFrontmatter = true;
    body = raw.slice(fmMatch[0].length);
    try {
      const parsed = parseYaml(fmMatch[1]);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        meta = parsed as Record<string, unknown>;
      } else {
        frontmatterValid = false;
      }
    } catch {
      frontmatterValid = false;
    }
  }

  const frontmatter: SkillFrontmatterPreview = {
    name: asText(meta?.name) || options.fallbackName || '',
    description: asText(meta?.description),
    license: asText(meta?.license) || undefined,
    version: asText(meta?.version) || undefined,
    author: asText(meta?.author) || undefined,
    homepage: asText(meta?.homepage) || undefined,
    allowedTools: parseAllowedTools(meta?.['allowed-tools'] ?? meta?.allowedTools),
    hasFrontmatter,
    frontmatterValid,
  };

  const findings = scanSkillRiskFindings(raw, meta);
  return {
    sourceKind: options.sourceKind,
    source: options.source,
    commitSha: options.commitSha,
    byteLength,
    frontmatter,
    bodySummary: summarizeBody(body, maxSummaryChars),
    riskLevel: computeRiskLevel(findings),
    findings,
  };
}

function isWithinRoot(rootReal: string, targetReal: string): boolean {
  const rel = path.relative(rootReal, targetReal);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * 本地只读目录安全预览：
 * - 拒绝空字节、绝对子路径、.. 路径穿越；
 * - 使用 lstat + realpath 校验目录与 SKILL.md 均不通过软链逃逸出边界；
 * - 限制单文件大小上限，纯只读读取，绝不执行任何脚本或 hooks。
 */
export function previewLocalSkill(
  targetDir: string,
  options: LocalSkillPreviewOptions = {}
): SkillPreviewOutcome {
  const maxBytes = Math.max(1, options.maxBytes ?? DEFAULT_MAX_SKILL_FILE_BYTES);

  if (!targetDir || targetDir.includes('\0')) {
    return { ok: false, error: '本地 Skill 目录路径不合法' };
  }
  if (options.allowedRoot?.includes('\0')) {
    return { ok: false, error: '安全根目录路径不合法' };
  }
  if (options.subpath !== undefined) {
    if (options.subpath.includes('\0') || path.isAbsolute(options.subpath)) {
      return { ok: false, error: '子路径禁止使用绝对路径或空字节' };
    }
    const subSegments = options.subpath.split(/[\\/]+/).filter((s) => s.length > 0);
    if (subSegments.some((seg) => seg === '..')) {
      return { ok: false, error: '检测到路径穿越（..），已拒绝读取' };
    }
  }

  let boundaryReal: string;
  try {
    const boundaryInput = options.allowedRoot
      ? path.resolve(options.allowedRoot)
      : path.resolve(targetDir);
    if (!fs.existsSync(boundaryInput)) {
      return { ok: false, error: '指定的本地目录不存在' };
    }
    boundaryReal = fs.realpathSync(boundaryInput);
  } catch {
    return { ok: false, error: '无法解析本地安全边界目录' };
  }

  const resolvedBase = path.resolve(targetDir);
  const candidateDir = options.subpath ? path.resolve(resolvedBase, options.subpath) : resolvedBase;

  if (!isWithinRoot(resolvedBase, candidateDir)) {
    return { ok: false, error: '子路径越出目标目录边界，已拒绝读取' };
  }

  let dirReal: string;
  try {
    if (!fs.existsSync(candidateDir)) {
      return { ok: false, error: '目标 Skill 目录不存在' };
    }
    dirReal = fs.realpathSync(candidateDir);
    if (!fs.statSync(dirReal).isDirectory()) {
      return { ok: false, error: '目标路径不是目录' };
    }
  } catch {
    return { ok: false, error: '无法访问目标 Skill 目录' };
  }

  if (!isWithinRoot(boundaryReal, dirReal)) {
    return { ok: false, error: '检测到目录软链或路径逃逸出允许边界，已拒绝读取' };
  }

  const skillFile = path.join(dirReal, 'SKILL.md');
  let linkStat: fs.Stats;
  try {
    linkStat = fs.lstatSync(skillFile);
  } catch {
    return { ok: false, error: '目录中未找到 SKILL.md' };
  }

  let fileReal: string;
  try {
    fileReal = fs.realpathSync(skillFile);
  } catch {
    return { ok: false, error: 'SKILL.md 软链无效或无法解析' };
  }

  if (!isWithinRoot(dirReal, fileReal) || !isWithinRoot(boundaryReal, fileReal)) {
    return { ok: false, error: '检测到 SKILL.md 软链逃逸出目录边界，已拒绝读取' };
  }

  let fileStat: fs.Stats;
  try {
    fileStat = linkStat.isSymbolicLink() ? fs.statSync(fileReal) : linkStat;
  } catch {
    return { ok: false, error: '无法读取 SKILL.md 文件信息' };
  }

  if (!fileStat.isFile()) {
    return { ok: false, error: 'SKILL.md 不是常规文件' };
  }

  if (fileStat.size > maxBytes) {
    return {
      ok: false,
      error: `SKILL.md 文件大小（${fileStat.size} bytes）超过上限（${maxBytes} bytes）`,
    };
  }

  let raw: string;
  try {
    raw = fs.readFileSync(fileReal, 'utf8');
  } catch {
    return { ok: false, error: '读取 SKILL.md 失败' };
  }

  const preview = parseSkillMarkdownPreview(raw, {
    sourceKind: 'local',
    source: fileReal,
    fallbackName: path.basename(dirReal),
    maxSummaryChars: options.maxSummaryChars,
  });
  return { ok: true, preview };
}

async function readResponseWithLimit(
  response: Response,
  maxBytes: number
): Promise<{ ok: true; text: string } | { ok: false; error: string }> {
  const contentLengthHeader = response.headers.get('content-length');
  if (contentLengthHeader) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await response.body?.cancel?.().catch(() => {});
      return {
        ok: false,
        error: `远程 SKILL.md 声明大小（${declared} bytes）超过上限（${maxBytes} bytes）`,
      };
    }
  }

  if (response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          return {
            ok: false,
            error: `远程 SKILL.md 实际大小超过上限（${maxBytes} bytes）`,
          };
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    const merged = Buffer.concat(
      chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength))
    );
    return { ok: true, text: merged.toString('utf8') };
  }

  const buf = Buffer.from(await response.arrayBuffer());
  if (buf.byteLength > maxBytes) {
    return {
      ok: false,
      error: `远程 SKILL.md 实际大小（${buf.byteLength} bytes）超过上限（${maxBytes} bytes）`,
    };
  }
  return { ok: true, text: buf.toString('utf8') };
}

/**
 * 在线 Skill 源只读安全预览：
 * - 先校验 https:// 与 40 位 commit SHA 锁定；
 * - 禁用重定向（redirect: 'error'）防止跳向非信任主机；
 * - 流式读取并严格执行单文件大小上限，纯只读解析与静态风险标注。
 */
export async function previewRemoteSkill(
  sourceUrl: string,
  options: RemoteSkillPreviewOptions = {}
): Promise<SkillPreviewOutcome> {
  const validated = validateSkillSourceUrl(sourceUrl);
  if (!validated.ok) {
    return { ok: false, error: validated.reason };
  }

  const maxBytes = Math.max(1, options.maxBytes ?? DEFAULT_MAX_SKILL_FILE_BYTES);
  const timeoutMs = Math.max(100, options.timeoutMs ?? DEFAULT_REMOTE_TIMEOUT_MS);
  const fetchFn = options.fetchImpl ?? fetch;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();

  let response: Response;
  try {
    response = await fetchFn(validated.rawUrl, {
      method: 'GET',
      redirect: 'error',
      signal: controller.signal,
      headers: {
        Accept: 'text/plain, text/markdown;q=0.9',
      },
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, error: `拉取远程 SKILL.md 失败：${message}` };
  } finally {
    clearTimeout(timer);
  }

  if (!response.ok) {
    return { ok: false, error: `远程源返回 HTTP ${response.status}` };
  }

  const body = await readResponseWithLimit(response, maxBytes);
  if (!body.ok) return body;

  const pathParts = validated.skillPath.split('/');
  const fallbackName = pathParts.length >= 2 ? pathParts[pathParts.length - 2] : validated.repo;

  const preview = parseSkillMarkdownPreview(body.text, {
    sourceKind: 'remote',
    source: validated.rawUrl,
    commitSha: validated.commitSha,
    fallbackName,
    maxSummaryChars: options.maxSummaryChars,
  });

  return { ok: true, preview };
}

/** 统一入口：按来源类型执行远程或本地只读安全预览 */
export async function previewSkillSource(
  input: SkillSourceInput,
  options: RemoteSkillPreviewOptions & LocalSkillPreviewOptions = {}
): Promise<SkillPreviewOutcome> {
  if (input.kind === 'remote') {
    return previewRemoteSkill(input.url, options);
  }
  return previewLocalSkill(input.dir, {
    ...options,
    subpath: input.subpath ?? options.subpath,
    allowedRoot: input.allowedRoot ?? options.allowedRoot,
  });
}
