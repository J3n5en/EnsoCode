import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { formatMemoryLintForDream, lintMemoryWorkspace } from '@shared/memory/lint';
import {
  extractMarkdownHeadings,
  isDatedLogMemoryPath,
  isMemoryV2Status,
  isMemoryVerificationFresh,
  isOversizedTopicDoc,
  type MemoryV2DiffOp,
  type MemoryV2Doc,
  type MemoryV2DreamProgress,
  type MemoryV2DreamResult,
  type MemoryV2Source,
  type MemoryV2Status,
  normalizeCodeAnchors,
  normalizeMemoryRelPath,
} from '@shared/memory/v2';
import { redactSecrets } from '@shared/redactSecrets';
import {
  type Complete,
  type CompleteMessage,
  looseParse,
  type TranscriptMessage,
} from '../memory/distill';
import { formatCodeAnchorDriftForDream, lintCodeAnchors } from './codeAnchorLint';
import {
  acquireDreamLease,
  collectWikiLinkTargets,
  DREAM_LARGE_AGGREGATE_CHARS,
  DREAM_MAX_NEW_DOCS_PER_CYCLE,
  DREAM_SPACE_MERGE_PRESSURE,
  DREAM_SPACE_SOFT_CAP,
  DREAM_TOPIC_SOFT_MAX_CHARS,
  detectHighAuthorityConflictGuard,
  formatBoundedWorkspaceCatalog,
  isLowValueOrBloatingUpsert,
  isPlaceholderDeleteReason,
  isSinglePrLogMemoryPath,
  releaseDreamLease,
  runDreamStage1Pending,
  shouldBlockHighAuthorityDelete,
  shouldBlockHighAuthorityDeprecate,
} from './dream';
import { searchSessionTranscripts, sessionFilesInSpaces } from './sessionSearch';
import type { MemoryV2Store } from './store';

/**
 * 深度 Agentic Dream 引擎（默认关闭，按需开启或手动触发）：
 * 对齐 Anthropic《The components of agent memory》中的离线多轮整理 Agent 思路：
 * - 多轮自主决策循环（硬上限 MAX_AGENTIC_STEPS = 12 步，单步最多 6 个并行动作）；
 * - 可按需读取旧记忆正文、检索 L2 原始会话证据，并针对项目空间调用「只读沙箱代码工具」
 *   （code_find / code_grep / code_read）核验代码库现状，主动发现并修正过时路径/架构决策；
 * - 严格守住所有安全与防膨胀边界：单锁 dream_leases、Tombstone 禁复活、空间软上限、
 *   路径越界/符号链接逃逸拦截、敏感文件（.env / 密钥）屏蔽、所有写入归档进可一键撤回 Diff。
 */

export const MAX_AGENTIC_STEPS = 12;
const MAX_ACTIONS_PER_STEP = 6;
const MAX_TOOL_OUTPUT_CHARS = 3_200;
/** 深度整理 `memory_read` 单页正文切片上限（低于 MAX_TOOL_OUTPUT_CHARS，确保头部大纲与尾部翻页标记不被二次截断） */
export const AGENTIC_MEMORY_READ_CHUNK_CHARS = 2_400;
/** 定向整理含超大 `[LARGE_AGGREGATE]` 文件的单一空间时，单轮新建专题上限（仍受 24 篇空间软上限硬约束） */
export const DREAM_LARGE_SPLIT_MAX_NEW_DOCS = 4;
/** 翻页页脚 `[CHUNK a..b/n | hasMore=true, nextOffset=b — ...]` 的预留长度 */
const CHUNK_FOOTER_RESERVE = 160;

/** 按 UTF-16 长度截断并加省略号，切点不落在代理对中间 */
function clipChars(text: string, max: number): string {
  if (text.length <= max) return text;
  let cut = max - 1;
  const prev = text.charCodeAt(cut - 1);
  if (prev >= 0xd800 && prev <= 0xdbff) cut -= 1;
  return `${text.slice(0, cut)}…`;
}
const CODE_READ_MAX_LINES = 120;
const CODE_READ_MAX_CHARS = 8_000;
const CODE_FIND_MAX_RESULTS = 30;
const CODE_FIND_MAX_VISITED = 2_000;
const CODE_GREP_MAX_RESULTS = 20;
const CODE_GREP_MAX_FILE_BYTES = 256 * 1024;

const IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'out',
  'build',
  '.next',
  '.nuxt',
  '.turbo',
  'coverage',
  '.cache',
  'target',
  'vendor',
  '__pycache__',
  '.venv',
  'venv',
]);

const SENSITIVE_FILE_RE =
  /(^|\/)(\.env(\..*)?|\.npmrc|\.netrc|id_rsa(\..*)?|id_ed25519(\..*)?|.*\.(pem|key|p12|pfx|jks|keystore|sqlite|sqlite3|db)|.*secrets?\.[^/]+|.*credentials?\.[^/]+)$/i;

function sha256Body(body: string): string {
  return createHash('sha256').update(body.trim(), 'utf8').digest('hex');
}

function resolveCanonicalRoot(projectRoot: string | null | undefined): string | null {
  if (!projectRoot?.trim()) return null;
  try {
    const real = fs.realpathSync(projectRoot);
    return fs.statSync(real).isDirectory() ? real : null;
  } catch {
    return null;
  }
}

function isSensitiveRelPath(relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
  return SENSITIVE_FILE_RE.test(normalized);
}

/** 严格解析并校验目标路径是否位于 projectRoot 之内（防 ../ 与 symlink 逃逸 + 屏蔽密钥文件） */
export function resolveSafeProjectPath(
  projectRoot: string,
  relPath: string
): { ok: true; fullPath: string; relPath: string } | { ok: false; error: string } {
  const rootReal = resolveCanonicalRoot(projectRoot);
  if (!rootReal) return { ok: false, error: 'Project root is unavailable.' };
  const cleaned = relPath.replace(/\\/g, '/').trim();
  if (!cleaned || cleaned.includes('\0') || path.isAbsolute(cleaned)) {
    return { ok: false, error: 'Path must be a safe relative path inside the project root.' };
  }
  const candidate = path.resolve(rootReal, cleaned);
  if (candidate !== rootReal && !candidate.startsWith(`${rootReal}${path.sep}`)) {
    return { ok: false, error: 'Path escapes the project root.' };
  }
  if (!fs.existsSync(candidate)) {
    return { ok: false, error: `Path does not exist: ${cleaned}` };
  }
  let realTarget: string;
  try {
    realTarget = fs.realpathSync(candidate);
  } catch {
    return { ok: false, error: `Cannot resolve path: ${cleaned}` };
  }
  if (realTarget !== rootReal && !realTarget.startsWith(`${rootReal}${path.sep}`)) {
    return { ok: false, error: 'Symlink target escapes the project root.' };
  }
  const safeRel = path.relative(rootReal, realTarget).replace(/\\/g, '/');
  if (isSensitiveRelPath(safeRel)) {
    return { ok: false, error: 'Access to sensitive/secret files is blocked.' };
  }
  return { ok: true, fullPath: realTarget, relPath: safeRel };
}

/** 只读沙箱工具：按子串/后缀查找项目文件 */
export function sandboxCodeFind(projectRoot: string, pattern: string): string[] {
  const rootReal = resolveCanonicalRoot(projectRoot);
  if (!rootReal) return [];
  const needle = pattern.trim().toLowerCase().replace(/^\*+/, '').replace(/\*+$/, '');
  const results: string[] = [];
  let visited = 0;

  const walk = (dir: string) => {
    if (results.length >= CODE_FIND_MAX_RESULTS || visited >= CODE_FIND_MAX_VISITED) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (results.length >= CODE_FIND_MAX_RESULTS || visited >= CODE_FIND_MAX_VISITED) return;
      if (ent.isSymbolicLink()) continue;
      if (IGNORED_DIRS.has(ent.name)) continue;
      if (ent.name.startsWith('.') && ent.name !== '.github') continue;
      visited += 1;
      const full = path.join(dir, ent.name);
      const rel = path.relative(rootReal, full).replace(/\\/g, '/');
      if (ent.isDirectory()) {
        walk(full);
      } else if (ent.isFile()) {
        if (isSensitiveRelPath(rel)) continue;
        if (!needle || rel.toLowerCase().includes(needle)) {
          results.push(rel);
        }
      }
    }
  };

  walk(rootReal);
  return results;
}

/** 只读沙箱工具：在项目代码库内有界全文检索（跳过二进制/大文件/密钥） */
export function sandboxCodeGrep(
  projectRoot: string,
  query: string,
  subdir?: string
): { file: string; line: number; text: string }[] {
  const rootReal = resolveCanonicalRoot(projectRoot);
  const needle = query.trim().toLowerCase();
  if (!rootReal || needle.length < 2) return [];

  let startDir = rootReal;
  if (subdir?.trim()) {
    const checked = resolveSafeProjectPath(rootReal, subdir);
    if (!checked.ok) return [];
    if (!fs.statSync(checked.fullPath).isDirectory()) return [];
    startDir = checked.fullPath;
  }

  const hits: { file: string; line: number; text: string }[] = [];
  let visited = 0;

  const walk = (dir: string) => {
    if (hits.length >= CODE_GREP_MAX_RESULTS || visited >= CODE_FIND_MAX_VISITED) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (hits.length >= CODE_GREP_MAX_RESULTS || visited >= CODE_FIND_MAX_VISITED) return;
      if (ent.isSymbolicLink()) continue;
      if (IGNORED_DIRS.has(ent.name)) continue;
      if (ent.name.startsWith('.') && ent.name !== '.github') continue;
      visited += 1;
      const full = path.join(dir, ent.name);
      const rel = path.relative(rootReal, full).replace(/\\/g, '/');
      if (ent.isDirectory()) {
        walk(full);
        continue;
      }
      if (!ent.isFile() || isSensitiveRelPath(rel)) continue;
      let stat: fs.Stats;
      try {
        stat = fs.statSync(full);
      } catch {
        continue;
      }
      if (stat.size === 0 || stat.size > CODE_GREP_MAX_FILE_BYTES) continue;
      let buf: Buffer;
      try {
        buf = fs.readFileSync(full);
      } catch {
        continue;
      }
      // 简单二进制文件检测（含 NUL 字节则跳过）
      if (buf.subarray(0, Math.min(buf.length, 512)).includes(0)) continue;
      const text = buf.toString('utf8');
      if (!text.toLowerCase().includes(needle)) continue;
      const lines = text.split('\n');
      for (let i = 0; i < lines.length; i++) {
        if (hits.length >= CODE_GREP_MAX_RESULTS) break;
        if (lines[i].toLowerCase().includes(needle)) {
          hits.push({
            file: rel,
            line: i + 1,
            text: redactSecrets(lines[i].trim()).slice(0, 220),
          });
        }
      }
    }
  };

  walk(startDir);
  return hits;
}

/** 只读沙箱工具：读取项目内指定文件的有界行区间 */
export function sandboxCodeRead(
  projectRoot: string,
  relPath: string,
  startLine = 1,
  endLine = 120
): { ok: true; path: string; totalLines: number; content: string } | { ok: false; error: string } {
  const checked = resolveSafeProjectPath(projectRoot, relPath);
  if (!checked.ok) return checked;
  let stat: fs.Stats;
  try {
    stat = fs.statSync(checked.fullPath);
  } catch {
    return { ok: false, error: 'Cannot stat file.' };
  }
  if (!stat.isFile()) return { ok: false, error: 'Target is not a regular file.' };
  if (stat.size > CODE_GREP_MAX_FILE_BYTES * 2) {
    return { ok: false, error: 'File is too large for read-only memory verification.' };
  }
  const buf = fs.readFileSync(checked.fullPath);
  if (buf.subarray(0, Math.min(buf.length, 512)).includes(0)) {
    return { ok: false, error: 'Binary file cannot be read.' };
  }
  const lines = buf.toString('utf8').split('\n');
  const from = Math.max(1, Math.floor(startLine));
  const to = Math.min(
    lines.length,
    Math.max(from, Math.min(Math.floor(endLine), from + CODE_READ_MAX_LINES - 1))
  );
  const numbered = lines
    .slice(from - 1, to)
    .map((line, idx) => `${from + idx}: ${line}`)
    .join('\n');
  return {
    ok: true,
    path: checked.relPath,
    totalLines: lines.length,
    content: redactSecrets(numbered).slice(0, CODE_READ_MAX_CHARS),
  };
}

export function buildAgenticSystemPrompt(hasCodeTools: boolean): string {
  const codeToolDocs = hasCodeTools
    ? `
Codebase Ground-Truth Verification Tools (READ-ONLY, sandboxed to this project repository):
- {"action":"code_find","pattern":"<substring or filename>"} — check if files/modules mentioned in memories still exist or moved.
- {"action":"code_grep","query":"<symbol or string>","subdir":"<optional relative subdir>"} — search live code to verify whether an architectural decision, flag, or file path is still true.
- {"action":"code_read","path":"<relative file path>","startLine":1,"endLine":100} — inspect exact lines in the repository to verify facts before writing/correcting a memory.`
    : '';

  return `You are an offline Agentic Memory Consolidator maintaining a compact, accurate, cross-linked Markdown Wiki for an AI coding assistant.

Unlike single-shot summarizers, you operate in a bounded multi-turn tool loop (max ${MAX_AGENTIC_STEPS} steps).
You MUST verify uncertain claims before writing, repair outdated memories that contradict the current codebase or newer sessions, connect related topics with \`[[other/topic.md]]\` Wiki links, and prune stale 0-hit noise.

Available tools (return ONLY a single JSON object per turn — either {"action":...} or {"actions":[...]} with at most ${MAX_ACTIONS_PER_STEP} actions):
Memory & Evidence Tools:
- {"action":"memory_list"} — list full catalog of existing memories in this space (paths, abstracts, links, reads, retrievals, [DEPRECATED], [VERIFIED], [STALE_VERIFICATION], [DATED_LOG], [OVERSIZED_TOPIC], [STALE_CANDIDATE], [LOW_ADOPTION], [LARGE_AGGREGATE]).
- {"action":"memory_read","path":"<relPath>","offset":0} — read an existing memory file. Long files return a bounded chunk with [CHUNK start..end/total | hasMore=true, nextOffset=N]; pass offset=N on the next step to page through the rest before splitting or pruning.
- {"action":"memory_write","path":"<relPath>","title":"...","abstract":"<=120 chars","keywords":["中文","English",...],"body":"markdown with [[other/topic.md]] links","reason":"why","contested":false,"status":"active","supersededBy":"<optional replacement relPath>","verified":false} — create or update a memory in place. Set "contested":true when preserving a "## Pending Conflict" section; set "status":"deprecated" + "supersededBy" when preserving a superseded historical decision instead of deleting (for an existing file being marked "deprecated", you may OMIT "body" — the host preserves the original body verbatim); set "verified":true after confirming facts against current code or evidence. Allowed paths: profile.md, context.md, preferences/<slug>.md, decisions/<slug>.md, experiences/<slug>.md, or clean 1-3 level domain folders like release/<slug>.md, architecture/<slug>.md.
- {"action":"memory_delete","path":"<relPath>","reason":"why"} — delete obsolete, contradicted, or duplicate memory. NEVER delete source="user_stated" unless the user explicitly asked to forget it.
- {"action":"session_search","query":"<keywords>","after":"<optional ISO date>","before":"<optional ISO date>"} — search raw L2 session transcripts to double-check exact commands, flags, or user wording.${codeToolDocs}
- {"action":"finish","summary":"1 concise sentence in the user's primary language describing what was verified and changed"} — end the session.

Strict rules:
1. MERGE FIRST & STAY CONCISE: Keep the space <= ${DREAM_SPACE_SOFT_CAP} files (at most ${DREAM_MAX_NEW_DOCS_PER_CYCLE} new files per run; prefer updating existing files in place). Keep each topic file focused (soft target <= ${DREAM_TOPIC_SOFT_MAX_CHARS} chars): rewrite rules concisely instead of appending per-PR case logs or ephemeral review chatter.
2. SLIM [LARGE_AGGREGATE] / [OVERSIZED_TOPIC] & FOLD [DATED_LOG]:
   - NEVER create new date-stamped diary, single-PR journal, or PR-batch files (e.g. YYYY-MM-DD-*.md, *-pr-batch-*.md, pr-85-*.md). NEVER append per-PR journal entries or PR index tables (\`| #85 | ... |\`) into topic files.
   - Skip no-change rule re-confirmations: if a session only confirms an existing rule without new facts or changes, do NOT rewrite that file.
   - For existing [DATED_LOG] files: fold incrementally instead of reading every file first! Read 2-4 dated logs, then in the SAME {"actions":[...]} batch write/update the target topic file first and immediately follow with {"action":"memory_write","path":"<dated-log>","status":"deprecated","supersededBy":"<target/topic.md>","reason":"folded"} (omitting "body" so the host preserves the original text verbatim and saves steps/tokens). Do NOT leave dated logs active after extracting their content into topic files.
   - For [OVERSIZED_TOPIC: ...] (> 3000c) or [LARGE_AGGREGATE: ...] (> ${DREAM_LARGE_AGGREGATE_CHARS}c): NEVER append to them. Distill and rewrite concisely toward <= ${DREAM_TOPIC_SOFT_MAX_CHARS} chars by dropping one-off PR numbers/event logs while keeping every durable rule, command, and invariant intact.
3. CONFLICT DISCIPLINE (PROTECT HIGH-AUTHORITY MEMORIES): For high-authority memories (source="user_stated", decisions/*, preferences/*, profile.md):
   - Only overwrite in place when a newer session contains an explicit user reversal ("改为/换成/改用/不再使用/废弃/推翻/actually switch to/stop using"), and concisely note the superseded choice.
   - If a newer session contradicts a high-authority memory WITHOUT clear explicit user reversal (e.g. an experimental session or conflicting observation), DO NOT silently erase the prior constraint. Preserve it, append/maintain a concise "## Pending Conflict" section documenting both sides with date/session context, and set "contested": true.
4. PRUNE [STALE_CANDIDATE] & TIGHTEN [LOW_ADOPTION]: Files marked [LOW_ADOPTION: N retrievals, 0 reads] are retrieved repeatedly by search but never opened by the agent (likely overly broad keywords or vague prose). Inspect and tighten their title/keywords/body into concrete facts, merge into a sharper topic, or delete obsolete non-user_stated noise.
5. VERIFY BEFORE TRUSTING & RESOLVE WORKSPACE LINT:${hasCodeTools ? ' When an existing memory or new signal mentions specific file paths, scripts, or architecture, use code_find/code_grep/code_read to confirm it matches reality. Stamp "verified": true on notes you directly verified against the codebase. Fix stale paths in place, deprecate superseded decisions with "status":"deprecated" + "supersededBy", or delete defunct notes.' : ' Read relevant existing memories before modifying them so you never lose valid prior constraints.'} When WORKSPACE LINT reports CODE ANCHOR DRIFT (\`[CHANGED]\`/\`[MISSING]\`), prioritize inspecting and updating or deprecating those drifted memories first; also address broken links, stale syntheses, stale verifications, deprecated notes missing supersededBy, or unlinked mentions concisely.
6. WIKI CROSS-LINKS: Actively link 1-3 closely related catalog notes with \`[[target/file.md]]\` using exact relative paths.
7. Preserve exact commands, flags, and file paths verbatim. Include 4-6 clean bilingual (Chinese + English) keywords without 1-2 char truncated fragments.
8. Be token-efficient: batch read/verify calls together using {"actions":[...]}, and call {"action":"finish","summary":"..."} as soon as consolidation is complete. If nothing needs changing, finish immediately.
9. Output ONLY valid JSON — no prose outside JSON.`;
}

interface ParsedAgentAction {
  action: string;
  [key: string]: unknown;
}

function parseAgentActions(raw: string): ParsedAgentAction[] {
  const parsed = looseParse(raw);
  if (!parsed || typeof parsed !== 'object') return [];
  if (Array.isArray(parsed)) {
    return parsed
      .filter((x): x is ParsedAgentAction =>
        Boolean(
          x && typeof x === 'object' && typeof (x as { action?: unknown }).action === 'string'
        )
      )
      .slice(0, MAX_ACTIONS_PER_STEP);
  }
  const obj = parsed as Record<string, unknown>;
  if (Array.isArray(obj.actions)) {
    return obj.actions
      .filter((x): x is ParsedAgentAction =>
        Boolean(
          x && typeof x === 'object' && typeof (x as { action?: unknown }).action === 'string'
        )
      )
      .slice(0, MAX_ACTIONS_PER_STEP);
  }
  if (typeof obj.action === 'string') {
    return [obj as ParsedAgentAction];
  }
  return [];
}

function formatCatalog(store: MemoryV2Store, spaceId: string, nowMs: number): string {
  return formatBoundedWorkspaceCatalog(store.listDocs(spaceId), nowMs);
}

export interface AgenticDreamStepProgress {
  currentStep: number;
  maxSteps: number;
  codeChecks: number;
  appliedChanges: number;
  lastAction?: string;
}

export interface AgenticDreamOptions {
  sessionsDir: string;
  projectRoot?: string | null;
  nowMs?: number;
  maxSteps?: number;
  maxNewDocsPerCycle?: number;
  allowWithoutSignals?: boolean;
  onStepProgress?: (step: AgenticDreamStepProgress) => void;
}

/**
 * 为深度整理 `memory_read` 构造支持 `offset` 分段翻页的安全输出：
 * - 普通短文档（offset=0 且放得进本页预算）一次返回全文；
 * - 超长文档（如 2 万字 `v1-decisions.md`）按换行符边界切片，并在首页附带章节大纲，尾部返回 `nextOffset` 便于多步翻页拆解。
 * 本页正文预算 = 工具截断上限 − 头部 − 页脚预留，头部字段各自限长，保证页脚不会被 MAX_TOOL_OUTPUT_CHARS 截掉；
 * 切点不落在代理对中间。
 */
export function formatAgenticMemoryReadChunk(
  doc: Pick<
    MemoryV2Doc,
    | 'relPath'
    | 'title'
    | 'abstract'
    | 'keywords'
    | 'source'
    | 'status'
    | 'supersededBy'
    | 'verifiedAt'
    | 'usageCount'
    | 'appearances'
    | 'body'
  > & { updatedAt?: string },
  rawOffset?: unknown,
  chunkChars = AGENTIC_MEMORY_READ_CHUNK_CHARS
): string {
  const totalChars = doc.body.length;
  const offset =
    typeof rawOffset === 'number' && Number.isFinite(rawOffset)
      ? Math.max(0, Math.min(totalChars, Math.floor(rawOffset)))
      : 0;

  let largeHeader = '';
  if (totalChars > DREAM_LARGE_AGGREGATE_CHARS) {
    largeHeader = `\n[LARGE_AGGREGATE: ${totalChars} chars]`;
    if (offset === 0) {
      const headings = extractMarkdownHeadings(doc.body, 15);
      if (headings.length > 0) {
        largeHeader += `\nheadings: ${clipChars(headings.join(' | '), 360)}`;
      }
    }
  }

  const lifecycleMeta = [
    doc.status === 'deprecated'
      ? `status: deprecated${doc.supersededBy ? ` -> ${doc.supersededBy}` : ''}`
      : null,
    doc.verifiedAt
      ? `verified: ${doc.verifiedAt.slice(0, 10)} (${doc.updatedAt && isMemoryVerificationFresh({ verifiedAt: doc.verifiedAt, updatedAt: doc.updatedAt }) ? 'fresh' : 'stale'})`
      : null,
  ]
    .filter(Boolean)
    .join(' | ');
  const lifecycleLine = lifecycleMeta ? `\n${lifecycleMeta}` : '';

  const header = `FILE: ${doc.relPath}\ntitle: ${clipChars(doc.title, 160)}\nabstract: ${clipChars(doc.abstract, 160)}\nkeywords: ${clipChars(doc.keywords.join(', '), 240)}\nsource: ${doc.source} | reads: ${doc.usageCount} | retrievals: ${doc.appearances ?? 0}${lifecycleLine}${largeHeader}`;
  const budget = Math.max(
    200,
    Math.min(chunkChars, MAX_TOOL_OUTPUT_CHARS - header.length - 4 - CHUNK_FOOTER_RESERVE)
  );

  if (offset === 0 && totalChars <= budget) {
    return `${header}\n\n${doc.body}`;
  }

  if (offset >= totalChars) {
    return `${header}\n\n[CHUNK ${totalChars}..${totalChars}/${totalChars} | EOF]`;
  }

  const maxEnd = Math.min(totalChars, offset + budget);
  let end = maxEnd;
  if (maxEnd < totalChars) {
    const nl = doc.body.lastIndexOf('\n', maxEnd - 1);
    if (nl > offset + Math.floor(budget * 0.65)) {
      end = nl + 1;
    } else {
      const prev = doc.body.charCodeAt(end - 1);
      if (prev >= 0xd800 && prev <= 0xdbff) end -= 1;
    }
  }
  const slice = doc.body.slice(offset, end);
  const hasMore = end < totalChars;
  const footer = hasMore
    ? `[CHUNK ${offset}..${end}/${totalChars} | hasMore=true, nextOffset=${end} — call memory_read with offset=${end} to continue]`
    : `[CHUNK ${offset}..${end}/${totalChars} | EOF]`;
  return `${header}\n\n${slice}\n\n${footer}`;
}

export interface AgenticDreamSpaceResult {
  applied: number;
  diffId: string | null;
  summary: string;
  stepsExecuted: number;
  codeChecks: number;
}

/**
 * 单个空间执行多轮深度 Agentic Dream：
 * 自动获取单锁 → 多轮工具调用（记忆读写 + L2 会话溯源 + 项目代码库只读核验）→ 归档可撤回 Diff → 释放锁。
 */
export async function runAgenticDream(
  store: MemoryV2Store,
  spaceId: string,
  complete: Complete,
  opts: AgenticDreamOptions
): Promise<AgenticDreamSpaceResult> {
  const lockName = `dream:${spaceId}`;
  const owner = randomUUID();
  if (!acquireDreamLease(store, lockName, owner)) {
    return {
      applied: 0,
      diffId: null,
      summary: 'Skipped: another consolidation is running.',
      stepsExecuted: 0,
      codeChecks: 0,
    };
  }

  try {
    // 整理周期开始即捕获空间代次：agentic 循环多轮等 LLM，期间空间被删时写回会因代次过期被拒
    const spaceGeneration = store.spaceGeneration(spaceId);
    const pendingRows = store.db
      .prepare(
        `SELECT session_id, session_file, rollout_summary, raw_memory, updated_at
         FROM session_cursors
         WHERE space_id = ? AND stage1_status = 'done' AND consumed_in_s2 = 0
         ORDER BY updated_at ASC
         LIMIT 20`
      )
      .all(spaceId) as {
      session_id: string;
      session_file: string;
      rollout_summary: string | null;
      raw_memory: string | null;
      updated_at: string;
    }[];

    const existingDocs = store.listDocs(spaceId);
    if (pendingRows.length === 0 && (!opts.allowWithoutSignals || existingDocs.length === 0)) {
      return {
        applied: 0,
        diffId: null,
        summary: 'No new signals or existing docs to consolidate.',
        stepsExecuted: 0,
        codeChecks: 0,
      };
    }

    const nowMs = opts.nowMs ?? Date.now();
    const maxSteps = Math.max(1, Math.min(MAX_AGENTIC_STEPS, opts.maxSteps ?? MAX_AGENTIC_STEPS));
    const projectRoot = resolveCanonicalRoot(opts.projectRoot);
    const hasCodeTools = Boolean(projectRoot);
    const systemPrompt = buildAgenticSystemPrompt(hasCodeTools);

    const existingPathSet = new Set(existingDocs.map((d) => d.relPath));
    const observedContentHashes = new Map<string, string>(
      existingDocs.map((d) => [d.relPath, sha256Body(d.body)])
    );
    const linkTargets = collectWikiLinkTargets(store.listDocs());
    const activeDatedLogs = existingDocs.filter(
      (d) => d.status !== 'deprecated' && isDatedLogMemoryPath(d.relPath)
    );
    const hasActiveDatedLogs = activeDatedLogs.length > 0;
    const oversizedDocs = existingDocs.filter((d) => isOversizedTopicDoc(d));
    let currentDocCount = existingDocs.filter((d) => d.status !== 'deprecated').length;
    let newDocsCreatedThisCycle = 0;
    const maxNewDocs = Math.max(
      1,
      Math.min(
        DREAM_LARGE_SPLIT_MAX_NEW_DOCS,
        Math.floor(opts.maxNewDocsPerCycle ?? DREAM_MAX_NEW_DOCS_PER_CYCLE)
      )
    );

    const sessionIds = pendingRows.map((r) => r.session_id);
    const diffOps: MemoryV2DiffOp[] = [];
    let stepsExecuted = 0;
    let codeChecks = 0;
    let finalSummary = '';

    const budgetNote =
      existingDocs.length >= DREAM_SPACE_MERGE_PRESSURE
        ? `BUDGET WARNING: Workspace currently has ${existingDocs.length}/${DREAM_SPACE_SOFT_CAP} files. Merge or prune obsolete [STALE_CANDIDATE] files (at most ${maxNewDocs} new files this run).`
        : `Workspace files: ${existingDocs.length}/${DREAM_SPACE_SOFT_CAP} (at most ${maxNewDocs} new files this run).`;

    const idleAuditDirective = (() => {
      if (activeDatedLogs.length > 0) {
        const listed = activeDatedLogs.map((d) => d.relPath).join(', ');
        return (
          `PRIORITY CLEANUP MISSION: No new session signals, but this space has ${activeDatedLogs.length} active legacy [DATED_LOG] diary files: ${listed}.\n` +
          `Do NOT call finish early while these dated logs remain active! Work in small batches: read 2-4 dated logs, then in the SAME {"actions":[...]} batch write/update the clean replacement topic file(s) and immediately mark each folded dated log {"action":"memory_write","path":"<dated-log>","status":"deprecated","supersededBy":"<target/topic.md>","reason":"folded"} (omit "body" on deprecated writes — the host preserves original text verbatim). ` +
          `If a dated log's durable facts are ALREADY covered by an existing non-dated topic file in the catalog (e.g. created in an earlier run), mark that dated log deprecated immediately pointing to that topic.`
        );
      }
      if (oversizedDocs.length > 0) {
        return `(No new session signals — audit and slim oversized notes (${oversizedDocs.map((d) => d.relPath).join(', ')}), fix any WORKSPACE LINT issues, and add missing [[Wiki]] cross-links.)`;
      }
      return hasCodeTools
        ? '(No new session signals — perform a codebase-verified audit of existing memories: repair outdated paths/decisions, add missing [[Wiki]] cross-links, and prune obsolete [STALE_CANDIDATE] noise.)'
        : '(No new session signals — audit existing memories: resolve WORKSPACE LINT issues, add missing [[Wiki]] cross-links, and prune obsolete [STALE_CANDIDATE] noise.)';
    })();

    const rawSignalsText =
      pendingRows.length > 0
        ? pendingRows
            .map(
              (r, i) =>
                `### SESSION ${i + 1} (${r.session_id} · ${r.updated_at})\nSummary: ${r.rollout_summary ?? ''}\nSignals:\n${r.raw_memory ?? ''}`
            )
            .join('\n\n')
        : '';
    const signalsSection = rawSignalsText || idleAuditDirective;

    const workspaceLintSection = formatMemoryLintForDream(lintMemoryWorkspace(existingDocs));
    const codeAnchorDriftSection = projectRoot
      ? formatCodeAnchorDriftForDream(lintCodeAnchors(existingDocs, projectRoot))
      : '';
    const lintSection = [workspaceLintSection, codeAnchorDriftSection].filter(Boolean).join('\n\n');

    const initialContext = [
      `SPACE: ${spaceId}`,
      hasCodeTools
        ? 'CODEBASE VERIFICATION: ENABLED (read-only sandbox active)'
        : 'CODEBASE VERIFICATION: UNAVAILABLE (non-project space)',
      budgetNote,
      '',
      '## CURRENT MEMORY CATALOG',
      formatCatalog(store, spaceId, nowMs),
      ...(lintSection
        ? ['', '## WORKSPACE LINT (deterministic static health check)', lintSection]
        : []),
      '',
      '## NEW SESSION SIGNALS',
      signalsSection,
    ].join('\n');

    // 严格 append-only 多轮 messages 数组：
    // - Turn 0 固定放入完整目录与信号（绝不截断/改写），配合 cacheRetention='short' + 固定 cacheSessionId，
    //   让同一空间内 1..N 轮工具调用与多条记忆整理稳定复用 Prompt Cache（省 ~60–75% 输入费用）。
    const cacheSessionId = `memory-deep-dream:${spaceId}:${owner.slice(0, 8)}`;
    const messages: CompleteMessage[] = [
      {
        role: 'user',
        content: `${initialContext}\n\n[STEP 1/${maxSteps} — Choose your next JSON action(s).]`,
      },
    ];

    const executeAction = async (
      act: ParsedAgentAction
    ): Promise<{ done: boolean; output: string }> => {
      switch (act.action) {
        case 'finish': {
          const s =
            typeof act.summary === 'string' && act.summary.trim()
              ? act.summary.trim()
              : 'Deep consolidation complete.';
          finalSummary = s;
          return { done: true, output: `Finished: ${s}` };
        }
        case 'memory_list': {
          return { done: false, output: formatCatalog(store, spaceId, nowMs) };
        }
        case 'memory_read': {
          const p = typeof act.path === 'string' ? act.path : '';
          const norm = normalizeMemoryRelPath(p);
          if (!norm) return { done: false, output: `Error: invalid memory path "${p}".` };
          const doc = store.readDoc(spaceId, norm);
          if (!doc) return { done: false, output: `Not found: ${norm}` };
          observedContentHashes.set(norm, sha256Body(doc.body));
          return {
            done: false,
            output: formatAgenticMemoryReadChunk(doc, act.offset),
          };
        }
        case 'memory_write': {
          const p = typeof act.path === 'string' ? act.path : '';
          const norm = normalizeMemoryRelPath(p);
          if (!norm) return { done: false, output: `Error: invalid memory path "${p}".` };

          const rawStatus =
            typeof act.status === 'string' ? act.status.trim().toLowerCase() : undefined;
          const requestedStatus: MemoryV2Status | undefined = isMemoryV2Status(rawStatus)
            ? rawStatus
            : undefined;
          const isNewFile = !existingPathSet.has(norm);
          const existingDoc = isNewFile ? null : store.readDoc(spaceId, norm);
          const rawBody = typeof act.body === 'string' ? act.body.trim() : '';
          // 对已有文档仅做 status="deprecated" 归档时允许省略 body，宿主直接保留原正文，省 token 且不丢历史
          const body =
            rawBody || (requestedStatus === 'deprecated' && existingDoc ? existingDoc.body : '');
          if (!body) return { done: false, output: 'Error: body is required for memory_write.' };

          if (isNewFile && isDatedLogMemoryPath(norm)) {
            return {
              done: false,
              output: `Rejected: dated diary/batch path "${norm}" is disallowed. Write durable rules into a clean topic path (e.g. decisions/<topic>.md, preferences/<topic>.md, experiences/<topic>.md) instead.`,
            };
          }
          if (isNewFile && isSinglePrLogMemoryPath(norm)) {
            return {
              done: false,
              output:
                'Blocked: do not create single-PR journal files; distill cross-session rules into an existing topic file instead.',
            };
          }
          // 存在存量 [DATED_LOG] 时放开 24 篇软上限对新建干净承接主题的死锁（仍受单轮 maxNewDocs 硬限约束）
          if (
            isNewFile &&
            (newDocsCreatedThisCycle >= maxNewDocs ||
              (!hasActiveDatedLogs && currentDocCount >= DREAM_SPACE_SOFT_CAP))
          ) {
            return {
              done: false,
              output: `Rejected: space budget cap reached (newDocs=${newDocsCreatedThisCycle}/${maxNewDocs}, total=${currentDocCount}/${DREAM_SPACE_SOFT_CAP}). Update an existing file or delete a stale file first.`,
            };
          }

          const keywords = Array.isArray(act.keywords)
            ? act.keywords.map((k) => String(k).trim()).filter(Boolean)
            : undefined;
          const rawReason = typeof act.reason === 'string' ? act.reason.trim() : undefined;
          let finalTitle = typeof act.title === 'string' ? act.title.trim() : undefined;
          let finalAbstract = typeof act.abstract === 'string' ? act.abstract.trim() : undefined;
          let finalKeywords = keywords;
          let finalBody = body;
          let finalSource: MemoryV2Source =
            existingDoc?.source === 'user_stated' ? 'user_stated' : 'observed';
          let finalReason = rawReason;
          let conflictGuarded = false;

          const rawSuperseded =
            typeof act.supersededBy === 'string'
              ? act.supersededBy
              : typeof act.superseded_by === 'string'
                ? act.superseded_by
                : '';
          const supersededBy = rawSuperseded
            ? (normalizeMemoryRelPath(rawSuperseded) ?? undefined)
            : undefined;
          const requestedVerify = act.verified === true;

          const validReplacement =
            supersededBy && existingPathSet.has(supersededBy) ? supersededBy : undefined;
          if (
            existingDoc &&
            requestedStatus === 'deprecated' &&
            shouldBlockHighAuthorityDeprecate(
              existingDoc,
              rawReason,
              rawSignalsText,
              validReplacement
            )
          ) {
            return {
              done: false,
              output: isDatedLogMemoryPath(existingDoc.relPath)
                ? `Blocked: to deprecate legacy dated log "${norm}", first write/update its replacement topic file and pass a valid existing non-dated "supersededBy" path.`
                : `Blocked: cannot deprecate high-authority memory "${norm}" without an explicit user reversal or forget request.`,
            };
          }

          const isAuthorizedDatedFold = Boolean(
            existingDoc &&
              requestedStatus === 'deprecated' &&
              validReplacement &&
              isDatedLogMemoryPath(existingDoc.relPath)
          );
          if (existingDoc && isAuthorizedDatedFold) {
            // 归并旧日记只改状态与替代指向，正文原样保留，替代主题未必已收齐其中的规则
            finalBody = existingDoc.body;
          } else if (existingDoc) {
            const guard = detectHighAuthorityConflictGuard({
              existing: existingDoc,
              proposedBody: body,
              reason: rawReason,
              signalContext: rawSignalsText,
              contested: act.contested === true,
              sessionIds,
              nowIso: new Date(nowMs).toISOString(),
              linkTargets,
            });
            finalBody = guard.body;
            finalSource = guard.preservedSource;
            conflictGuarded = guard.guarded;
            if (guard.guarded) {
              finalTitle = existingDoc.title;
              finalAbstract = existingDoc.abstract;
              finalKeywords = [...new Set([...existingDoc.keywords, ...(keywords ?? [])])];
              finalReason = finalReason
                ? `${finalReason} [conflict-guarded]`
                : 'conflict-guarded: preserved high-authority memory under Pending Conflict';
            } else if (guard.contested && !finalReason?.includes('contested')) {
              finalReason = finalReason ? `${finalReason} [contested]` : 'contested';
            }
          }

          const isStatusTransitionToDeprecated = Boolean(
            existingDoc && requestedStatus === 'deprecated' && existingDoc.status !== 'deprecated'
          );
          if (!isStatusTransitionToDeprecated) {
            const valueGate = isLowValueOrBloatingUpsert({
              existing: existingDoc,
              proposedBody: finalBody,
              reason: finalReason,
              contested: act.contested === true || conflictGuarded,
              metadata: {
                title: finalTitle,
                abstract: finalAbstract,
                keywords: finalKeywords,
                status: requestedStatus,
                supersededBy: validReplacement,
                verify: requestedVerify,
              },
            });
            if (valueGate.blocked) {
              if (valueGate.code === 'noop_update') {
                return {
                  done: false,
                  output: 'Skipped: no substantive change to existing memory.',
                };
              }
              return {
                done: false,
                output:
                  'Blocked: target doc is already oversized (>3000 chars); slim/distill it shorter instead of appending.',
              };
            }
          }

          const requestedCodeAnchors =
            act.codeAnchors !== undefined
              ? normalizeCodeAnchors(act.codeAnchors)
              : act.code_anchors !== undefined
                ? normalizeCodeAnchors(act.code_anchors)
                : undefined;
          const expectedContentHash = existingDoc
            ? (observedContentHashes.get(norm) ?? sha256Body(existingDoc.body))
            : undefined;

          const res = store.writeDoc({
            spaceId,
            relPath: norm,
            title: finalTitle,
            abstract: finalAbstract,
            keywords: finalKeywords,
            body: finalBody,
            source: finalSource,
            ...(requestedStatus ? { status: requestedStatus } : {}),
            ...(supersededBy ? { supersededBy } : {}),
            ...(!conflictGuarded && requestedVerify ? { verify: true } : {}),
            ...(requestedCodeAnchors !== undefined ? { codeAnchors: requestedCodeAnchors } : {}),
            derivedFrom: sessionIds,
            allowResurrect: false,
            expectedSpaceGeneration: spaceGeneration,
            ...(expectedContentHash ? { expectedContentHash } : {}),
          });
          if (res.status !== 'written') {
            return { done: false, output: `Blocked (${res.status}): ${res.reason}` };
          }
          observedContentHashes.set(res.doc.relPath, sha256Body(res.doc.body));
          if (isNewFile) {
            existingPathSet.add(res.doc.relPath);
            if (res.doc.status !== 'deprecated') currentDocCount += 1;
            newDocsCreatedThisCycle += 1;
          } else if (existingDoc?.status !== 'deprecated' && res.doc.status === 'deprecated') {
            currentDocCount = Math.max(0, currentDocCount - 1);
          }
          diffOps.push({
            op: res.beforeMarkdown === null ? 'add' : 'update',
            spaceId,
            relPath: res.doc.relPath,
            title: res.doc.title,
            beforeMarkdown: res.beforeMarkdown,
            afterMarkdown: res.afterMarkdown,
            reason: finalReason,
          });
          return {
            done: false,
            output: conflictGuarded
              ? `OK: updated ${res.doc.relPath} (conflict guard preserved prior high-authority constraint under ## Pending Conflict)`
              : `OK: ${res.beforeMarkdown === null ? 'created' : 'updated'} ${res.doc.relPath}`,
          };
        }
        case 'memory_delete': {
          const p = typeof act.path === 'string' ? act.path : '';
          const norm = normalizeMemoryRelPath(p);
          if (!norm) return { done: false, output: `Error: invalid memory path "${p}".` };
          const prev = store.readDoc(spaceId, norm);
          const reason =
            typeof act.reason === 'string' && act.reason.trim()
              ? act.reason.trim()
              : 'deep_dream_prune';
          if (isPlaceholderDeleteReason(reason)) {
            return { done: false, output: `Skipped placeholder delete for ${norm}.` };
          }
          if (prev && shouldBlockHighAuthorityDelete(prev, reason, rawSignalsText)) {
            return {
              done: false,
              output: `Blocked: cannot delete user_stated memory "${norm}" without an explicit user forget request (reason: ${reason}). Keep it intact or record any conflicting observation under ## Pending Conflict via memory_write.`,
            };
          }
          const del = store.deleteDoc(spaceId, norm, reason);
          if (!del.deleted) return { done: false, output: `Not found: ${norm}` };
          existingPathSet.delete(norm);
          observedContentHashes.delete(norm);
          if (prev?.status !== 'deprecated') {
            currentDocCount = Math.max(0, currentDocCount - 1);
          }
          diffOps.push({
            op: 'delete',
            spaceId,
            relPath: norm,
            title: prev?.title ?? norm,
            beforeMarkdown: del.beforeMarkdown,
            afterMarkdown: null,
            reason,
          });
          return { done: false, output: `OK: deleted ${norm}` };
        }
        case 'session_search': {
          const q = typeof act.query === 'string' ? act.query.trim() : '';
          if (!q) return { done: false, output: 'Error: query is required.' };
          const { hits } = await searchSessionTranscripts({
            sessionsDir: opts.sessionsDir,
            query: q,
            after: typeof act.after === 'string' ? act.after : undefined,
            before: typeof act.before === 'string' ? act.before : undefined,
            allowedFiles: sessionFilesInSpaces(store, [spaceId]),
            limit: 6,
          });
          if (hits.length === 0) return { done: false, output: `No session matches for "${q}".` };
          return {
            done: false,
            output: hits
              .map((h) => `[${h.sessionId} · ${h.role}] ${redactSecrets(h.snippet)}`)
              .join('\n'),
          };
        }
        case 'code_find': {
          if (!projectRoot)
            return { done: false, output: 'Unavailable: no project codebase for this space.' };
          codeChecks += 1;
          const pattern = typeof act.pattern === 'string' ? act.pattern : '';
          const files = sandboxCodeFind(projectRoot, pattern);
          return {
            done: false,
            output:
              files.length > 0
                ? `Found ${files.length} files:\n${files.join('\n')}`
                : `No files matched "${pattern}".`,
          };
        }
        case 'code_grep': {
          if (!projectRoot)
            return { done: false, output: 'Unavailable: no project codebase for this space.' };
          codeChecks += 1;
          const query = typeof act.query === 'string' ? act.query : '';
          const subdir = typeof act.subdir === 'string' ? act.subdir : undefined;
          const hits = sandboxCodeGrep(projectRoot, query, subdir);
          return {
            done: false,
            output:
              hits.length > 0
                ? hits.map((h) => `${h.file}:${h.line}: ${h.text}`).join('\n')
                : `No code matches for "${query}".`,
          };
        }
        case 'code_read': {
          if (!projectRoot)
            return { done: false, output: 'Unavailable: no project codebase for this space.' };
          codeChecks += 1;
          const p = typeof act.path === 'string' ? act.path : '';
          const startLine =
            typeof act.startLine === 'number' && Number.isFinite(act.startLine) ? act.startLine : 1;
          const endLine =
            typeof act.endLine === 'number' && Number.isFinite(act.endLine)
              ? act.endLine
              : startLine + 99;
          const res = sandboxCodeRead(projectRoot, p, startLine, endLine);
          if (!res.ok) return { done: false, output: `Blocked/Error: ${res.error}` };
          return {
            done: false,
            output: `CODE ${res.path} (${res.totalLines} lines total):\n${res.content}`,
          };
        }
        default:
          return { done: false, output: `Unknown action "${act.action}".` };
      }
    };

    let consecutiveParseFailures = 0;
    for (let step = 1; step <= maxSteps; step++) {
      stepsExecuted = step;
      opts.onStepProgress?.({
        currentStep: step,
        maxSteps,
        codeChecks,
        appliedChanges: diffOps.length,
      });
      const latestUserPrompt = messages[messages.length - 1]?.content ?? initialContext;
      const raw = await complete(systemPrompt, latestUserPrompt, {
        maxTokens: 4096,
        stage: 'consolidate',
        messages: [...messages],
        cacheSessionId,
        cacheRetention: 'short',
      });

      const actions = parseAgentActions(raw);
      if (actions.length === 0) {
        consecutiveParseFailures += 1;
        if (consecutiveParseFailures >= 2 || step >= maxSteps) {
          break;
        }
        messages.push({ role: 'assistant', content: raw.slice(0, 600) || '(empty)' });
        messages.push({
          role: 'user',
          content: `[STEP ${step + 1}/${maxSteps} — Your previous response was not valid JSON or was truncated. Return ONLY a compact valid JSON object with 1-3 actions (omit "body" when setting status="deprecated" on an existing file).]`,
        });
        continue;
      }
      consecutiveParseFailures = 0;

      let finished = false;
      let lastActionLabel: string | undefined;
      const stepLogs: string[] = [];
      for (const act of actions) {
        const res = await executeAction(act);
        const label =
          typeof act.path === 'string'
            ? `${act.action}(${act.path})`
            : typeof act.query === 'string'
              ? `${act.action}(${act.query})`
              : typeof act.pattern === 'string'
                ? `${act.action}(${act.pattern})`
                : act.action;
        lastActionLabel = label;
        stepLogs.push(`> ${label}\n${res.output.slice(0, MAX_TOOL_OUTPUT_CHARS)}`);
        if (res.done) {
          finished = true;
          break;
        }
      }

      opts.onStepProgress?.({
        currentStep: step,
        maxSteps,
        codeChecks,
        appliedChanges: diffOps.length,
        lastAction: lastActionLabel,
      });

      if (finished) break;

      const nextStep = step + 1;
      const nextHint =
        nextStep === maxSteps
          ? `[STEP ${nextStep}/${maxSteps} — FINAL STEP: apply any last edits or call {"action":"finish","summary":"..."} now.]`
          : `[STEP ${nextStep}/${maxSteps} — Choose your next JSON action(s).]`;
      messages.push({ role: 'assistant', content: raw });
      messages.push({
        role: 'user',
        content: `## STEP ${step} TOOL RESULTS\n${stepLogs.join('\n\n')}\n\n${nextHint}`,
      });
    }

    // 标记本轮已消化的 Stage 1 摘要
    if (sessionIds.length > 0) {
      const placeholders = sessionIds.map(() => '?').join(',');
      store.db
        .prepare(
          `UPDATE session_cursors SET consumed_in_s2 = 1 WHERE session_id IN (${placeholders})`
        )
        .run(...sessionIds);
    }

    const summary =
      finalSummary ||
      (diffOps.length > 0
        ? `深度整理更新 ${diffOps.length} 处记忆（核验代码 ${codeChecks} 次）`
        : `深度核验完成（${stepsExecuted} 步，核验代码 ${codeChecks} 次），无需改动`);

    let diffId: string | null = null;
    if (diffOps.length > 0) {
      const diff = store.recordDiff({
        spaceId,
        trigger: 'dream',
        summary: `[深度整理] ${summary}`,
        operations: diffOps,
      });
      diffId = diff.id;
    }
    store.setMeta('last_dream_at', new Date().toISOString());

    return {
      applied: diffOps.length,
      diffId,
      summary,
      stepsExecuted,
      codeChecks,
    };
  } finally {
    releaseDreamLease(store, lockName, owner);
  }
}

/**
 * 端到端深度 Agentic Dream 周期：
 * 1. 先批量跑 Stage 1 提取（同空间多会话合批）；
 * 2. 对产生新信号的 space 跑多轮 Agentic Dream（项目空间自动挂载只读代码核验沙箱）；
 * 3. 当用户手动触发且无新增待整理会话时（auditExistingWhenIdle=true），对最多 3 个已有记忆的空间做一次代码现状核验与 Wiki 整理。
 */
export async function runAgenticDreamCycle(
  store: MemoryV2Store,
  readTranscript: (sessionFile: string) => Promise<TranscriptMessage[]>,
  complete: Complete,
  opts: {
    sessionsDir: string;
    projectRootResolver?: (spaceId: string) => string | null;
    auditExistingWhenIdle?: boolean;
    /** 仅针对指定单一空间执行深度整理（手动定向瘦身/核验，无新会话时也强制执行） */
    targetSpaceId?: string;
    maxStepsPerSpace?: number;
    onProgress?: (progress: MemoryV2DreamProgress) => void;
  }
): Promise<MemoryV2DreamResult> {
  const startedAt = new Date().toISOString();
  const maxSteps = Math.max(
    1,
    Math.min(MAX_AGENTIC_STEPS, opts.maxStepsPerSpace ?? MAX_AGENTIC_STEPS)
  );
  const emit = (patch: Partial<MemoryV2DreamProgress>) => {
    opts.onProgress?.({
      mode: 'deep',
      phase: 'stage1',
      completedSpaces: 0,
      totalSpaces: 0,
      currentStep: 0,
      maxSteps,
      codeChecks: 0,
      appliedChanges: 0,
      startedAt,
      ...patch,
    });
  };

  emit({ phase: 'stage1' });
  const s1 = await runDreamStage1Pending(store, readTranscript, complete);

  const explicitSpaceId = opts.targetSpaceId?.trim() || undefined;
  let targetSpaces = explicitSpaceId ? [explicitSpaceId] : [...s1.dirtySpaceIds];
  const allowWithoutSignals =
    Boolean(explicitSpaceId) || (targetSpaces.length === 0 && Boolean(opts.auditExistingWhenIdle));
  if (!explicitSpaceId && allowWithoutSignals) {
    const spaces = store
      .listSpaces()
      .filter((sp) => sp.docCount > 0)
      // 优先整理含存量日期流水账的空间，其次有本地代码库的空间，最后按文档数排序
      .sort((a, b) => {
        const aDated = a.docs.some(
          (d) => d.status !== 'deprecated' && isDatedLogMemoryPath(d.relPath)
        );
        const bDated = b.docs.some(
          (d) => d.status !== 'deprecated' && isDatedLogMemoryPath(d.relPath)
        );
        if (aDated !== bDated) return aDated ? -1 : 1;
        const aHasCode = Boolean(opts.projectRootResolver?.(a.spaceId));
        const bHasCode = Boolean(opts.projectRootResolver?.(b.spaceId));
        if (aHasCode !== bHasCode) return aHasCode ? -1 : 1;
        return b.docCount - a.docCount;
      })
      .slice(0, 3);
    targetSpaces = spaces.map((sp) => sp.spaceId);
  }

  let stage2Applied = 0;
  let lastDiffId: string | null = null;
  let totalSteps = 0;
  let totalCodeChecks = 0;
  const summaries: string[] = [];

  if (targetSpaces.length > 0) {
    emit({
      phase: 'verifying',
      completedSpaces: 0,
      totalSpaces: targetSpaces.length,
      currentSpaceId: targetSpaces[0],
      currentStep: 0,
    });
  }

  for (let i = 0; i < targetSpaces.length; i++) {
    const spaceId = targetSpaces[i];
    const projectRoot = opts.projectRootResolver?.(spaceId) ?? null;
    const baseApplied = stage2Applied;
    const baseCodeChecks = totalCodeChecks;
    const spaceDocs = store.listDocs(spaceId);
    const needsSplitQuota =
      spaceDocs.some((d) => d.status !== 'deprecated' && isDatedLogMemoryPath(d.relPath)) ||
      (Boolean(explicitSpaceId) &&
        spaceDocs.some((d) => d.body.length > DREAM_LARGE_AGGREGATE_CHARS));
    const res = await runAgenticDream(store, spaceId, complete, {
      sessionsDir: opts.sessionsDir,
      projectRoot,
      maxSteps: opts.maxStepsPerSpace,
      maxNewDocsPerCycle: needsSplitQuota
        ? DREAM_LARGE_SPLIT_MAX_NEW_DOCS
        : DREAM_MAX_NEW_DOCS_PER_CYCLE,
      allowWithoutSignals,
      onStepProgress: (step) => {
        emit({
          phase: 'verifying',
          completedSpaces: i,
          totalSpaces: targetSpaces.length,
          currentSpaceId: spaceId,
          currentStep: step.currentStep,
          maxSteps: step.maxSteps,
          codeChecks: baseCodeChecks + step.codeChecks,
          appliedChanges: baseApplied + step.appliedChanges,
          lastAction: step.lastAction,
        });
      },
    });
    stage2Applied += res.applied;
    totalSteps += res.stepsExecuted;
    totalCodeChecks += res.codeChecks;
    if (res.diffId) lastDiffId = res.diffId;
    if (res.summary) summaries.push(`${spaceId}: ${res.summary}`);
    emit({
      phase: i + 1 >= targetSpaces.length ? 'finalizing' : 'verifying',
      completedSpaces: i + 1,
      totalSpaces: targetSpaces.length,
      currentSpaceId: spaceId,
      currentStep: res.stepsExecuted,
      maxSteps,
      codeChecks: totalCodeChecks,
      appliedChanges: stage2Applied,
    });
  }

  if (targetSpaces.length === 0) {
    if (s1.sessionsScanned > 0) {
      store.setMeta('last_dream_at', new Date().toISOString());
    }
    emit({ phase: 'finalizing', completedSpaces: 0, totalSpaces: 0 });
  }

  return {
    ok: true,
    mode: 'deep',
    stepsExecuted: totalSteps,
    codeChecks: totalCodeChecks,
    sessionsScanned: s1.sessionsScanned,
    stage1Extracted: s1.stage1Extracted,
    stage1Noop: s1.stage1Noop,
    stage2Applied,
    diffId: lastDiffId,
    summary:
      summaries.length > 0
        ? summaries.join(' | ')
        : targetSpaces.length === 0
          ? '没有可核验的待整理会话或记忆文档。'
          : '深度整理已完成，记忆库已与最新状态一致。',
  };
}
