/**
 * EnsoCode Memory v2 共享协议、Frontmatter 编解码、路径校验与 L0/L1 导航渲染。
 * 纯函数层：无 Node / Electron 依赖，Main、Worker 与 Renderer 共用。
 */

export const MEMORY_V2_CATEGORIES = [
  'profile',
  'preferences',
  'decisions',
  'experiences',
  'context',
] as const;

export type MemoryV2Category = (typeof MEMORY_V2_CATEGORIES)[number];

export const MEMORY_V2_SOURCES = ['user_stated', 'observed', 'inferred', 'migrated'] as const;
export type MemoryV2Source = (typeof MEMORY_V2_SOURCES)[number];

export const MEMORY_V2_STATUSES = ['active', 'deprecated'] as const;
export type MemoryV2Status = (typeof MEMORY_V2_STATUSES)[number];

export const MEMORY_V2_INDEX_FILE = 'INDEX.md';
export const MEMORY_V2_MAX_INDEX_LINES = 120;
export const MEMORY_V2_MAX_SNAPSHOT_LINES = 150;
export const MEMORY_V2_MAX_ABSTRACT_CHARS = 160;
export const MEMORY_V2_MAX_KEYWORDS = 8;
export const MEMORY_V2_MAX_ALIASES = 8;
export const MEMORY_V2_MAX_CODE_ANCHORS = 5;
export const MEMORY_V2_MAX_ANCHOR_EXCERPT_CHARS = 300;

export interface MemoryV2CodeAnchor {
  path: string;
  hash: string;
  lines: [number, number];
  excerpt: string;
}

export interface MemoryV2Frontmatter {
  title: string;
  abstract: string;
  keywords: string[];
  aliases?: string[];
  source: MemoryV2Source;
  /** 生命周期状态：缺省为 active；deprecated 表示已被新结论替代但保留历史脉络 */
  status?: MemoryV2Status;
  /** 废弃时指向替代它的同空间相对路径（例如 `decisions/storage-v2.md`） */
  supersededBy?: string;
  /** 最近一次人工或代码库核验的 ISO 时间戳；需 >= updatedAt 才视为新鲜有效（fail-closed） */
  verifiedAt?: string;
  createdAt: string;
  updatedAt: string;
  derivedFrom?: string[];
  /** 代码库锚点（最多 5 条），用于 0-token 静态漂移检测与行号重定位 */
  codeAnchors?: MemoryV2CodeAnchor[];
}

export interface MemoryV2DerivedSessionMeta {
  sessionId: string;
  rolloutSummary?: string | null;
  updatedAt?: string | null;
}

export interface MemoryV2Doc {
  /** 逻辑唯一键：`${spaceId}/${relPath}` */
  id: string;
  spaceId: string;
  /** 空间内相对路径，支持自由主题目录（1–3 级），例如 `profile.md`、`release/notarization.md`、`architecture/memory/v2.md` */
  relPath: string;
  category: MemoryV2Category;
  title: string;
  abstract: string;
  keywords: string[];
  /** 可选同义词/双语/缩写别名，并入 FTS keywords 通道零成本召回 */
  aliases?: string[];
  /** 从正文提取的站内 Wiki 互链（`[[target]]` 或 `[label](target.md)`） */
  links?: string[];
  body: string;
  source: MemoryV2Source;
  status?: MemoryV2Status;
  supersededBy?: string;
  verifiedAt?: string;
  createdAt: string;
  updatedAt: string;
  derivedFrom?: string[];
  codeAnchors?: MemoryV2CodeAnchor[];
  /** 来源会话的提炼摘要元数据（从 session_cursors 关联，用于展示人类可读血缘信息） */
  derivedSessions?: MemoryV2DerivedSessionMeta[];
  usageCount: number;
  /** 在 memory_search 中被返回的累计次数（避免仅检索即用的高价值笔记被误判冷记忆） */
  appearances?: number;
  lastUsedAt: string | null;
}

export interface MemoryV2SearchHit {
  id: string;
  spaceId: string;
  relPath: string;
  category: MemoryV2Category;
  title: string;
  abstract: string;
  body: string;
  keywords: string[];
  source: MemoryV2Source;
  status?: MemoryV2Status;
  supersededBy?: string;
  verifiedAt?: string;
  updatedAt: string;
  score: number;
  /** 该命中文档在同空间内存在的一跳 Wiki 关联路径（出链 + 反链） */
  relatedPaths?: string[];
  /** 若该命中通过一跳 Wiki 互链扩展召回，标记来源文档 relPath */
  linkedFrom?: string;
}

export type MemoryV2SpaceSortMode = 'activity' | 'recent' | 'docs';

export interface MemoryV2SpaceSummary {
  spaceId: string;
  label: string;
  kind: 'global' | 'project' | 'bot' | 'chat';
  docCount: number;
  /** 空间内全部笔记累计命中次数 */
  totalUsage?: number;
  /** 空间内最近一次被命中或更新的 ISO 时间 */
  lastActiveAt?: string | null;
  /** 综合活跃度评分（时间衰减 × 命中热度 + 笔记基数微权） */
  activityScore?: number;
  docs: {
    id: string;
    relPath: string;
    category: MemoryV2Category;
    title: string;
    abstract: string;
    keywords?: string[];
    aliases?: string[];
    links?: string[];
    source: MemoryV2Source;
    status?: MemoryV2Status;
    supersededBy?: string;
    verifiedAt?: string;
    createdAt?: string;
    updatedAt: string;
    lastUsedAt?: string | null;
    usageCount: number;
    appearances?: number;
    derivedFrom?: string[];
  }[];
}

export interface MemoryV2DreamProgress {
  mode: 'fast' | 'deep';
  phase: 'stage1' | 'verifying' | 'finalizing';
  completedSpaces: number;
  totalSpaces: number;
  currentSpaceId?: string;
  /** Main 解析好的空间展示名 */
  currentSpaceLabel?: string;
  currentStep: number;
  maxSteps: number;
  codeChecks: number;
  appliedChanges: number;
  lastAction?: string;
  startedAt: string;
}

export interface MemoryV2Stats {
  totalDocs: number;
  totalSpaces: number;
  diskBytes: number;
  tombstoneCount: number;
  /** 整理记录（Dream Diff）总条数；列表按页取，这里给的是全量计数 */
  diffCount: number;
  lastDreamAt: string | null;
  pendingSessions: number;
  hasV1Db: boolean;
  v1Migrated: boolean;
  /** 后台整理（尤其深度整理）正在运行时的实时进度；空闲时为 null/undefined */
  dreamProgress?: MemoryV2DreamProgress | null;
}

export interface MemoryV2DiffOp {
  op: 'add' | 'update' | 'delete';
  spaceId: string;
  relPath: string;
  title: string;
  beforeMarkdown: string | null;
  afterMarkdown: string | null;
  reason?: string;
}

export interface MemoryV2DiffRecord {
  id: string;
  spaceId: string;
  trigger: 'dream' | 'migration' | 'manual';
  createdAt: string;
  revertedAt: string | null;
  summary: string;
  operations: MemoryV2DiffOp[];
}

export interface MemoryV2MigrationProgress {
  phase: 'backup' | 'migrating' | 'finalizing';
  useLlm: boolean;
  completedSpaces: number;
  totalSpaces: number;
  currentSpaceId?: string;
  processedRows: number;
  totalRows: number;
  writtenDocs: number;
  startedAt: string;
}

export interface MemoryV2MigrationStatus {
  hasV1Db: boolean;
  v1ActiveCount: number;
  v1SpaceCount: number;
  migrated: boolean;
  migratedAt: string | null;
  backupPath: string | null;
  legacyModelCount: number;
  legacyModelBytes: number;
  /** 后台迁移正在进行时的实时进度；空闲时为 null/undefined */
  progress?: MemoryV2MigrationProgress | null;
}

export interface MemoryV2CleanupModelsResult {
  ok: boolean;
  removedCount: number;
  freedBytes: number;
  error?: string;
}

export interface MemoryV2MigrationResult {
  ok: boolean;
  error?: string;
  sourceCount: number;
  writtenDocs: number;
  spacesMigrated: number;
  usedLlm: boolean;
  backupCreated: boolean;
}

export interface MemoryV2DreamResult {
  ok: boolean;
  error?: string;
  mode?: 'fast' | 'deep';
  stepsExecuted?: number;
  codeChecks?: number;
  sessionsScanned: number;
  stage1Extracted: number;
  stage1Noop: number;
  stage2Applied: number;
  diffId: string | null;
  summary: string;
}

export interface MemoryV2RepairBrokenLinksResult {
  ok: boolean;
  error?: string;
  repairedDocs: number;
  removedLinks: number;
  diffIds: string[];
}

export interface SessionSearchHit {
  sessionId: string;
  projectId: string | null;
  role: 'user' | 'assistant' | 'summary';
  snippet: string;
  entryId?: string;
  seq?: number;
  timestamp?: string;
}

export interface SessionListEntry {
  sessionId: string;
  projectId: string | null;
  spaceId?: string;
  updatedAt: string;
  rolloutSummary?: string;
}

export interface SessionReadTurn {
  seq: number;
  role: 'user' | 'assistant';
  text: string;
  entryId?: string;
  timestamp?: string;
  truncated?: boolean;
}

export type SessionReadResult =
  | {
      found: true;
      sessionId: string;
      projectId: string | null;
      totalTurns: number;
      fromSeq: number;
      toSeq: number;
      hasMoreBefore: boolean;
      hasMoreAfter: boolean;
      turns: SessionReadTurn[];
    }
  | {
      found: false;
      sessionId: string;
      reason: 'session_deleted' | 'empty_session' | 'entry_not_found';
    };

// ---------------------------------------------------------------------------
// 自由主题目录路径校验（防路径穿越）与 Wiki 互链解析
// ---------------------------------------------------------------------------

const MAX_MEMORY_PATH_DEPTH = 3;
const SLUG_RE = /^[a-z0-9\u4e00-\u9fff][a-z0-9\u4e00-\u9fff._-]{0,79}$/i;

export function inferCategoryFromRelPath(relPath: string): MemoryV2Category {
  if (relPath === 'profile.md') return 'profile';
  if (relPath === 'context.md') return 'context';
  if (relPath.startsWith('preferences/')) return 'preferences';
  if (relPath.startsWith('decisions/')) return 'decisions';
  if (relPath.startsWith('experiences/')) return 'experiences';
  return 'context';
}

/** 提取文档所在逻辑分组（顶层目录名；根目录返回 ''） */
export function topFolderFromRelPath(relPath: string): string {
  const slash = relPath.indexOf('/');
  return slash > 0 ? relPath.slice(0, slash) : '';
}

/** 单篇主题笔记超过此字符数视为「发胖/超长待瘦身」（高于 1500 字软目标、低于 6000 字历史大包） */
export const MEMORY_V2_TOPIC_OVERSIZE_CHARS = 3_000;

const DATED_LOG_FILENAME_RE =
  /^(?:20\d{2}[-_]?(?:0[1-9]|1[0-2])[-_]?(?:0[1-9]|[12]\d|3[01])|(?:0[1-9]|1[0-2])[-_](?:0[1-9]|[12]\d|3[01]))(?:[-_.]|$)|(?:^|[-_])pr[-_]?batch(?:[-_.]|$)/i;

/**
 * 判定路径是否为按日期/批次命名的流水账日记（如 `experiences/2026-12-05-evening-pr-batch.md`）。
 * 长期记忆应按稳定主题组织并原地更新，而非每天新建一篇流水账。
 */
export function isDatedLogMemoryPath(relPath: string): boolean {
  const norm = normalizeMemoryRelPath(relPath);
  if (!norm) return false;
  const base = norm.slice(norm.lastIndexOf('/') + 1).replace(/\.md$/i, '');
  return DATED_LOG_FILENAME_RE.test(base);
}

/** 活跃主题笔记是否超过 3,000 字发胖阈值（供整理阶段提示提炼瘦身） */
export function isOversizedTopicDoc(doc: Pick<MemoryV2Doc, 'body' | 'status'>): boolean {
  return doc.status !== 'deprecated' && doc.body.length > MEMORY_V2_TOPIC_OVERSIZE_CHARS;
}

export function slugifyTopic(input: string, fallback = 'note'): string {
  const cleaned = input
    .trim()
    .toLowerCase()
    .replace(/\.md$/i, '')
    .replace(/[^\p{L}\p{N}_-]+/gu, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  return cleaned || fallback;
}

/**
 * 规范化并严格校验空间内相对路径；非法、隐藏或穿越路径返回 null。
 * 对齐 Anthropic 自由主题 Wiki 目录：允许任意安全的 1–3 级主题目录
 * （例如 `profile.md`、`decisions/storage.md`、`release/notarization.md`、`infra/k8s/ingress.md`）。
 */
export function normalizeMemoryRelPath(raw: string): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().replace(/\\/g, '/').replace(/^\/+/, '');
  if (!trimmed || trimmed.includes('\0') || trimmed.includes('..') || trimmed.includes(':')) {
    return null;
  }
  const withExt = trimmed.endsWith('.md') ? trimmed : `${trimmed}.md`;
  if (withExt.toLowerCase() === MEMORY_V2_INDEX_FILE.toLowerCase()) return null;

  const parts = withExt.split('/').filter(Boolean);
  if (parts.length === 0 || parts.length > MAX_MEMORY_PATH_DEPTH) return null;
  if (parts.some((p) => p === '.' || p === '..' || p.startsWith('.'))) return null;

  const dirs = parts
    .slice(0, -1)
    .map((seg) => (SLUG_RE.test(seg) ? seg : slugifyTopic(seg, 'dir')));
  const rawFile = parts[parts.length - 1];
  const stem = rawFile.replace(/\.md$/i, '');
  if (!stem || stem.toLowerCase() === 'index') return null;

  if (dirs.length === 0) {
    if (rawFile === 'profile.md' || rawFile === 'context.md') return rawFile;
    const safeStem = SLUG_RE.test(stem) ? stem : slugifyTopic(stem);
    return `${safeStem}.md`;
  }

  const safeStem = SLUG_RE.test(stem) ? stem : slugifyTopic(stem);
  return `${dirs.join('/')}/${safeStem}.md`;
}

const WIKI_BRACKET_LINK_RE = /\[\[([^\]]{1,160})\]\]/g;
const MARKDOWN_MD_LINK_RE = /\[[^\]]{1,120}\]\(([^)\s]{1,180}\.md(?:#[^)]*)?)\)/gi;
const EXTERNAL_LINK_RE = /^(https?:|mailto:|file:|#)/i;

/**
 * 剥离 Markdown 围栏代码块（``` / ~~~）与行内反引号代码段（`...`），
 * 避免示例语法被误判为真实站内 Wiki 互链。行内代码段替换为单个空格以保留 `` [`label`](target.md) `` 类链接。
 */
function stripMarkdownCode(markdown: string): string {
  const keptLines: string[] = [];
  let fence: string | null = null;
  for (const line of markdown.split(/\r?\n/)) {
    if (fence !== null) {
      const close = line.match(/^ {0,3}(`{3,}|~{3,})\s*$/)?.[1];
      if (close && close[0] === fence[0] && close.length >= fence.length) fence = null;
      continue;
    }
    const open = line.match(/^ {0,3}(`{3,})[^`]*$/)?.[1] ?? line.match(/^ {0,3}(~{3,})/)?.[1];
    if (open) {
      fence = open;
      // 围栏会打断段落：留一个空行当块边界，免得围栏前后的落单反引号被配成一对
      keptLines.push('');
      continue;
    }
    keptLines.push(line);
  }
  const withoutFences = keptLines.join('\n');
  if (!withoutFences.includes('`')) return withoutFences;
  // 行内代码段不跨段落：按空行分块各自配对
  return withoutFences
    .split(/(\n[ \t]*\n)/)
    .map(stripInlineCode)
    .join('');
}

function stripInlineCode(text: string): string {
  if (!text.includes('`')) return text;
  let out = '';
  let i = 0;
  const len = text.length;
  while (i < len) {
    if (text[i] !== '`') {
      const nextTick = text.indexOf('`', i);
      if (nextTick === -1) {
        out += text.slice(i);
        break;
      }
      out += text.slice(i, nextTick);
      i = nextTick;
    }
    let openEnd = i;
    while (openEnd < len && text[openEnd] === '`') openEnd++;
    const tickCount = openEnd - i;

    let j = openEnd;
    let closeStart = -1;
    while (j < len) {
      const next = text.indexOf('`', j);
      if (next === -1) break;
      let runEnd = next;
      while (runEnd < len && text[runEnd] === '`') runEnd++;
      if (runEnd - next === tickCount) {
        closeStart = next;
        j = runEnd;
        break;
      }
      j = runEnd;
    }

    if (closeStart !== -1) {
      out += ' ';
      i = j;
    } else {
      out += text.slice(i, openEnd);
      i = openEnd;
    }
  }
  return out;
}

/**
 * 从 Markdown 正文提取站内 Wiki 互链（同时支持 `[[target]]` / `[[target|别名]]` 与 `[文案](target.md)`）。
 * 自动忽略围栏代码块与行内反引号代码段中的示例语法，过滤外链（http/https/mailto）、纯锚点与自引用，并归一化为安全 relPath。
 */
export function extractWikiLinks(markdown: string, currentRelPath?: string): string[] {
  if (!markdown) return [];
  if (!markdown.includes('[[') && !markdown.includes('.md') && !markdown.includes('.MD')) {
    return [];
  }

  const prose = stripMarkdownCode(markdown);
  const hasWiki = prose.includes('[[');
  const hasMd = prose.includes('.md') || prose.includes('.MD');
  if (!hasWiki && !hasMd) return [];

  const found = new Set<string>();
  const selfNorm = currentRelPath ? normalizeMemoryRelPath(currentRelPath) : null;

  const pushTarget = (rawTarget: string) => {
    const clean = rawTarget.split('#')[0].split('|')[0].trim().replace(/^\.\//, '');
    if (!clean || EXTERNAL_LINK_RE.test(clean)) return;
    const norm = normalizeMemoryRelPath(clean);
    if (norm && norm !== selfNorm) found.add(norm);
  };

  if (hasWiki) {
    WIKI_BRACKET_LINK_RE.lastIndex = 0;
    let m = WIKI_BRACKET_LINK_RE.exec(prose);
    while (m !== null) {
      pushTarget(m[1]);
      m = WIKI_BRACKET_LINK_RE.exec(prose);
    }
  }
  if (hasMd) {
    MARKDOWN_MD_LINK_RE.lastIndex = 0;
    let m = MARKDOWN_MD_LINK_RE.exec(prose);
    while (m !== null) {
      pushTarget(m[1]);
      m = MARKDOWN_MD_LINK_RE.exec(prose);
    }
  }

  return [...found];
}

const MARKDOWN_HEADING_MAX_CHARS = 80;

/** 提取代码块之外的二级/三级 Markdown 标题，供超长文档给出章节大纲（单条标题按字符截到 80） */
export function extractMarkdownHeadings(body: string, limit = 18): string[] {
  const headings: string[] = [];
  let fence: string | null = null;
  for (const line of body.split('\n')) {
    if (fence !== null) {
      const close = line.match(/^ {0,3}(`{3,}|~{3,})\s*$/)?.[1];
      if (close && close[0] === fence[0] && close.length >= fence.length) fence = null;
      continue;
    }
    const open = line.match(/^ {0,3}(`{3,}|~{3,})/)?.[1];
    if (open) {
      fence = open;
      continue;
    }
    const text = line.match(/^#{2,3}\s+(.+?)\s*$/)?.[1]?.trim();
    if (!text) continue;
    headings.push(Array.from(text).slice(0, MARKDOWN_HEADING_MAX_CHARS).join(''));
    if (headings.length >= limit) break;
  }
  return headings;
}

/** 将逻辑 spaceId（global / proj:<id> / bot:<id> / chat:<id>）映射为安全子目录相对路径 */
export function spaceIdToSubdir(spaceId: string): string | null {
  if (spaceId === 'global') return 'global';
  const match = /^(proj|project|bot|chat):([a-zA-Z0-9._-]{1,128})$/.exec(spaceId);
  if (!match) return null;
  const [, kind, id] = match;
  if (id === '.' || id === '..' || id.includes('..')) return null;
  const folder =
    kind === 'proj' || kind === 'project' ? 'projects' : kind === 'bot' ? 'bots' : 'chats';
  return `${folder}/${id}`;
}

export function subdirToSpaceId(subdir: string): string | null {
  const norm = subdir.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (norm === 'global') return 'global';
  const m = /^(projects|bots|chats)\/([a-zA-Z0-9._-]{1,128})$/.exec(norm);
  if (!m) return null;
  const kind = m[1] === 'projects' ? 'proj' : m[1] === 'bots' ? 'bot' : 'chat';
  return `${kind}:${m[2]}`;
}

// ---------------------------------------------------------------------------
// 极简 YAML Frontmatter 编解码（零第三方依赖，可无损往返）
// ---------------------------------------------------------------------------

function quoteYaml(value: string): string {
  const clean = value.replace(/\r?\n/g, ' ').trim();
  return JSON.stringify(clean);
}

function unquoteYaml(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    if (trimmed.startsWith('"')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (typeof parsed === 'string') return parsed;
      } catch {}
    }
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function parseYamlStringArray(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        return parsed.map((x) => String(x).trim()).filter(Boolean);
      }
    } catch {
      return trimmed
        .slice(1, -1)
        .split(',')
        .map((s) => unquoteYaml(s))
        .filter(Boolean);
    }
  }
  return trimmed
    .split(/[,，]/)
    .map((s) => unquoteYaml(s))
    .filter(Boolean);
}

export function isMemoryV2Source(v: unknown): v is MemoryV2Source {
  return typeof v === 'string' && (MEMORY_V2_SOURCES as readonly string[]).includes(v);
}

export function isMemoryV2Status(v: unknown): v is MemoryV2Status {
  return typeof v === 'string' && (MEMORY_V2_STATUSES as readonly string[]).includes(v);
}

/**
 * 核验新鲜度判定（fail-closed）：
 * 仅当 `verifiedAt` 与 `updatedAt` 均为有效时间且 `verifiedAt >= updatedAt` 时返回 true；
 * 笔记一经修改而未重新核验，或时间格式不可解析，均自动失效。
 */
export function isMemoryVerificationFresh(doc: {
  updatedAt?: string | null;
  verifiedAt?: string | null;
}): boolean {
  if (!doc.verifiedAt || !doc.updatedAt) return false;
  const verifiedMs = Date.parse(doc.verifiedAt);
  const updatedMs = Date.parse(doc.updatedAt);
  if (!Number.isFinite(verifiedMs) || !Number.isFinite(updatedMs)) return false;
  return verifiedMs >= updatedMs;
}

export function deriveTitleFromBody(body: string, fallbackRelPath: string): string {
  for (const line of body.split(/\r?\n/)) {
    const t = line.trim();
    if (!t) continue;
    const cleaned = t
      .replace(/^#+\s*/, '')
      .replace(/^[-*]\s*/, '')
      .trim();
    if (cleaned) return cleaned.slice(0, 80);
  }
  return fallbackRelPath.replace(/^.*\//, '').replace(/\.md$/i, '');
}

export function deriveAbstractFromBody(body: string, title: string): string {
  const lines = body
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#') && !l.startsWith('```'));
  const joined = lines.join(' ').replace(/\s+/g, ' ').trim();
  const base = joined || title;
  const chars = Array.from(base);
  return chars.length <= MEMORY_V2_MAX_ABSTRACT_CHARS
    ? base
    : `${chars.slice(0, MEMORY_V2_MAX_ABSTRACT_CHARS - 1).join('')}…`;
}

/**
 * 规范化代码锚点中的项目内相对 POSIX 路径，拒绝绝对路径、`..` 穿越、NUL 字节与盘符。
 */
export function normalizeCodeAnchorPath(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  let cleaned = raw.trim().replace(/\\/g, '/');
  if (!cleaned || cleaned.includes('\0') || cleaned.startsWith('/') || cleaned.startsWith('~')) {
    return null;
  }
  if (/^[a-zA-Z]:/.test(cleaned) || cleaned.includes(':')) return null;
  while (cleaned.startsWith('./')) {
    cleaned = cleaned.slice(2);
  }
  const rawParts = cleaned.split('/');
  const parts: string[] = [];
  for (const seg of rawParts) {
    if (!seg || seg === '.') continue;
    if (seg === '..') return null;
    parts.push(seg);
  }
  return parts.length > 0 ? parts.join('/') : null;
}

/** 校验并归一化代码锚点数组（最多 5 条，excerpt 上限 300 字符，严格校验相对路径与行区间） */
export function normalizeCodeAnchors(raw: unknown): MemoryV2CodeAnchor[] {
  if (!Array.isArray(raw)) return [];
  const out: MemoryV2CodeAnchor[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (out.length >= MEMORY_V2_MAX_CODE_ANCHORS) break;
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const path = normalizeCodeAnchorPath(obj.path);
    if (!path) continue;
    if (typeof obj.excerpt !== 'string') continue;
    const normalizedExcerpt = obj.excerpt.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    if (!normalizedExcerpt.trim()) continue;
    const excerpt = normalizedExcerpt.slice(0, MEMORY_V2_MAX_ANCHOR_EXCERPT_CHARS);

    if (!Array.isArray(obj.lines) || obj.lines.length !== 2) continue;
    const rawStart = Number(obj.lines[0]);
    const rawEnd = Number(obj.lines[1]);
    if (!Number.isFinite(rawStart) || !Number.isFinite(rawEnd)) continue;
    const start = Math.max(1, Math.floor(rawStart));
    const end = Math.max(start, Math.floor(rawEnd));

    const hash = typeof obj.hash === 'string' ? obj.hash.trim().slice(0, 128) : '';
    const dedupKey = `${path}:${start}-${end}:${excerpt}`;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);
    out.push({ path, hash, lines: [start, end], excerpt });
  }
  return out;
}

export function serializeMemoryMarkdown(frontmatter: MemoryV2Frontmatter, body: string): string {
  const keywords = [...new Set(frontmatter.keywords.map((k) => k.trim()).filter(Boolean))].slice(
    0,
    MEMORY_V2_MAX_KEYWORDS
  );
  const aliases = frontmatter.aliases
    ? [...new Set(frontmatter.aliases.map((a) => a.trim()).filter(Boolean))].slice(
        0,
        MEMORY_V2_MAX_ALIASES
      )
    : [];
  const lines = [
    '---',
    `title: ${quoteYaml(frontmatter.title)}`,
    `abstract: ${quoteYaml(frontmatter.abstract)}`,
    `keywords: ${JSON.stringify(keywords)}`,
  ];
  if (aliases.length > 0) {
    lines.push(`aliases: ${JSON.stringify(aliases)}`);
  }
  lines.push(`source: ${frontmatter.source}`);
  if (frontmatter.status === 'deprecated') {
    lines.push('status: deprecated');
  }
  const normSuperseded = frontmatter.supersededBy
    ? normalizeMemoryRelPath(frontmatter.supersededBy)
    : null;
  if (normSuperseded) {
    lines.push(`superseded_by: ${quoteYaml(normSuperseded)}`);
  }
  if (frontmatter.verifiedAt?.trim()) {
    lines.push(`verified_at: ${quoteYaml(frontmatter.verifiedAt.trim())}`);
  }
  lines.push(
    `created_at: ${quoteYaml(frontmatter.createdAt)}`,
    `updated_at: ${quoteYaml(frontmatter.updatedAt)}`
  );
  if (frontmatter.derivedFrom && frontmatter.derivedFrom.length > 0) {
    lines.push(`derived_from: ${JSON.stringify([...new Set(frontmatter.derivedFrom)])}`);
  }
  const codeAnchors = normalizeCodeAnchors(frontmatter.codeAnchors);
  if (codeAnchors.length > 0) {
    lines.push(`code_anchors: ${JSON.stringify(codeAnchors)}`);
  }
  lines.push('---', '', body.trim(), '');
  return lines.join('\n');
}

export function parseMemoryMarkdown(
  raw: string,
  fallbackRelPath: string,
  fallbackNow = new Date().toISOString()
): { frontmatter: MemoryV2Frontmatter; body: string } {
  const normalized = raw.includes('\r') ? raw.replace(/\r\n/g, '\n') : raw;
  let metaBlock = '';
  let body = normalized.trim();
  if (normalized.startsWith('---\n')) {
    const endIdx = normalized.indexOf('\n---', 4);
    if (endIdx > 0) {
      metaBlock = normalized.slice(4, endIdx);
      body = normalized
        .slice(endIdx + 4)
        .replace(/^\s*\n/, '')
        .trim();
    }
  }

  const kv = new Map<string, string>();
  for (const line of metaBlock.split('\n')) {
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    const val = line.slice(colon + 1).trim();
    if (key) kv.set(key, val);
  }

  const title = unquoteYaml(kv.get('title') ?? '') || deriveTitleFromBody(body, fallbackRelPath);
  const abstract = unquoteYaml(kv.get('abstract') ?? '') || deriveAbstractFromBody(body, title);
  const keywords = parseYamlStringArray(kv.get('keywords') ?? '').slice(0, MEMORY_V2_MAX_KEYWORDS);
  const aliases = parseYamlStringArray(kv.get('aliases') ?? '').slice(0, MEMORY_V2_MAX_ALIASES);
  const rawSource = unquoteYaml(kv.get('source') ?? '');
  const source: MemoryV2Source = isMemoryV2Source(rawSource) ? rawSource : 'observed';
  const rawStatus = unquoteYaml(kv.get('status') ?? '').toLowerCase();
  const status: MemoryV2Status | undefined = rawStatus === 'deprecated' ? 'deprecated' : undefined;
  const rawSuperseded = unquoteYaml(kv.get('superseded_by') ?? '');
  const supersededBy = rawSuperseded
    ? (normalizeMemoryRelPath(rawSuperseded) ?? undefined)
    : undefined;
  const rawVerified = unquoteYaml(kv.get('verified_at') ?? '');
  const verifiedAt = rawVerified || undefined;
  const createdAt = unquoteYaml(kv.get('created_at') ?? '') || fallbackNow;
  const updatedAt = unquoteYaml(kv.get('updated_at') ?? '') || createdAt;
  const derivedFrom = parseYamlStringArray(kv.get('derived_from') ?? '');
  const rawCodeAnchors = kv.get('code_anchors') ?? '';
  let codeAnchors: MemoryV2CodeAnchor[] = [];
  if (rawCodeAnchors.startsWith('[') && rawCodeAnchors.endsWith(']')) {
    try {
      codeAnchors = normalizeCodeAnchors(JSON.parse(rawCodeAnchors));
    } catch {}
  }

  return {
    frontmatter: {
      title,
      abstract,
      keywords,
      ...(aliases.length > 0 ? { aliases } : {}),
      source,
      ...(status ? { status } : {}),
      ...(supersededBy ? { supersededBy } : {}),
      ...(verifiedAt ? { verifiedAt } : {}),
      createdAt,
      updatedAt,
      ...(derivedFrom.length > 0 ? { derivedFrom } : {}),
      ...(codeAnchors.length > 0 ? { codeAnchors } : {}),
    },
    body,
  };
}

// ---------------------------------------------------------------------------
// 零 LLM L1 目录导航渲染（INDEX.md）与 Frozen Snapshot 热前缀拼装
// ---------------------------------------------------------------------------

const SECTION_LABELS: Record<MemoryV2Category, string> = {
  profile: 'Profile',
  preferences: 'Preferences',
  decisions: 'Decisions',
  experiences: 'Experiences',
  context: 'Context',
};

export type IndexDocEntry = Pick<
  MemoryV2Doc,
  | 'relPath'
  | 'category'
  | 'title'
  | 'abstract'
  | 'updatedAt'
  | 'usageCount'
  | 'appearances'
  | 'status'
>;

/**
 * 1ms 纯模板渲染空间 INDEX.md（L1 导航层），无需调 LLM。
 * 既支持经典语义分区，也自动按自定义主题目录分组（如 `## release/`），严格遵守 maxLines 硬上限。
 * 已废弃（deprecated）笔记不占 L1 热前缀配额。
 */
export function renderIndexMarkdown(
  spaceId: string,
  docs: readonly IndexDocEntry[],
  maxLines = MEMORY_V2_MAX_INDEX_LINES
): string {
  const activeDocs = docs.filter((d) => d.status !== 'deprecated');
  const lines: string[] = [`# Memory Index (${spaceId})`];
  if (activeDocs.length === 0) {
    lines.push('', '_No memories yet._');
    return `${lines.join('\n')}\n`;
  }

  const byGroup = new Map<string, { heading: string; order: number; list: IndexDocEntry[] }>();
  const classicOrder: Record<string, { heading: string; order: number }> = {
    profile: { heading: SECTION_LABELS.profile, order: 0 },
    preferences: { heading: SECTION_LABELS.preferences, order: 1 },
    decisions: { heading: SECTION_LABELS.decisions, order: 2 },
    experiences: { heading: SECTION_LABELS.experiences, order: 3 },
    context: { heading: SECTION_LABELS.context, order: 4 },
  };

  for (const doc of activeDocs) {
    const folder = topFolderFromRelPath(doc.relPath);
    const key = folder || (doc.relPath === 'profile.md' ? 'profile' : 'context');
    const meta = classicOrder[key] ?? { heading: `${folder}/`, order: 10 };
    const existing = byGroup.get(key) ?? { ...meta, list: [] };
    existing.list.push(doc);
    byGroup.set(key, existing);
  }

  const orderedGroups = [...byGroup.entries()].sort(
    (a, b) => a[1].order - b[1].order || a[0].localeCompare(b[0])
  );

  let omitted = 0;
  for (const [, group] of orderedGroups) {
    const list = group.list;
    if (list.length === 0) continue;
    list.sort(
      (a, b) =>
        computeEffectiveMemoryWeight(b.usageCount, b.appearances) -
          computeEffectiveMemoryWeight(a.usageCount, a.appearances) ||
        (b.updatedAt > a.updatedAt ? 1 : b.updatedAt < a.updatedAt ? -1 : 0) ||
        a.relPath.localeCompare(b.relPath)
    );
    if (lines.length + 2 >= maxLines) {
      omitted += list.length;
      continue;
    }
    lines.push('', `## ${group.heading}`);
    for (const d of list) {
      if (lines.length + 1 >= maxLines) {
        omitted += 1;
        continue;
      }
      const abs = d.abstract.replace(/\r?\n/g, ' ').trim();
      const summary = abs && abs !== d.title ? `${d.title} — ${abs}` : d.title;
      lines.push(`- \`${d.relPath}\`: ${summary}`);
    }
  }

  if (omitted > 0) {
    lines.push(`- _…and ${omitted} more topics (use memory_search to locate)_`);
  }
  return `${lines.join('\n')}\n`;
}

export interface SnapshotSpaceInput {
  spaceId: string;
  label: string;
  profileBody?: string | null;
  indexMarkdown?: string | null;
}

export const MEMORY_V2_MAX_RECENT_PROGRESS_ITEMS = 3;
export const MEMORY_V2_MAX_RECENT_PROGRESS_SUMMARY_CHARS = 220;
export const MEMORY_SNAPSHOT_SIDECAR_DIR = 'memory-snapshots';

export interface SnapshotRecentProgressEntry {
  sessionId: string;
  updatedAt: string;
  summary: string;
}

export interface BuildFrozenMemorySnapshotOptions {
  maxLines?: number;
  recentProgress?: readonly SnapshotRecentProgressEntry[];
}

export interface SnapshotIndexEntry {
  spaceId: string;
  relPath: string;
  title: string;
  summary: string;
}

export interface MemorySnapshotDelta {
  added: SnapshotIndexEntry[];
  updated: SnapshotIndexEntry[];
  removed: SnapshotIndexEntry[];
  text: string;
}

export interface PersistedMemorySnapshotState {
  snapshot: string;
  latestSnapshot?: string;
  pendingDelta?: string;
  compactedEntryId?: string | null;
  turnRecallEnabled?: boolean;
  updatedAt: string;
}

/** 粗估中英文混合文本 token 数 */
export function estimateTextTokens(text: string): number {
  let cjk = 0;
  let other = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0x3400 && code <= 0x9fff) cjk += 1;
    else other += 1;
  }
  return Math.ceil(cjk / 1.5 + other / 4);
}

/** 记忆分层检索边界提示（B9）：指明各层工具并提醒搜索结果只是摘要片段、非完整文件 */
export const MEMORY_V2_LOOKUP_GUIDANCE =
  'Where to look: long-term memory (`memory_search` + `memory_read(path, space)` — search returns snippets/metadata, not full files; call `memory_read` for complete content); session history & pre-compaction tool outputs (`transcript_list`, `session_search`, `transcript_read` by `entryId` or `toolCallId`); large tool output artifacts (`read`/`grep` on `enso-artifact://` via `readArtifact`/`grepArtifact`); `memory_write` to save/update/forget.';

/** 时间与时序边界提示（A1）：区分记录时间与事件/截止/完成时间，计划/承诺不等于已完成 */
export const MEMORY_V2_CHRONOLOGY_GUIDANCE =
  'Chronology: compare memory timestamps against the current local time in `<turn_context>`; distinguish when a note was saved (`updatedAt`) from actual event, due, or completion dates — plans, commitments, and TODOs are not completed until explicitly verified.';

/**
 * 空记忆库时的常驻极简协议：只在启用了记忆工具且尚无热前缀索引时注入。
 * 遵循高门槛写入、原地覆写、防噪音原则。
 */
export const MEMORY_V2_STANDING_PROMPT = [
  '<long_term_memory>',
  'Long-term memory is enabled (currently empty for this workspace).',
  MEMORY_V2_LOOKUP_GUIDANCE,
  MEMORY_V2_CHRONOLOGY_GUIDANCE,
  'Use `memory_write` selectively for durable notes future sessions will benefit from: verified workspace/domain facts, working strategies, stable user preferences/corrections, committed decisions, or explicit remember/forget requests.',
  'Never save small talk, transient chatter, or secrets. Update existing topic paths in place instead of creating duplicates; use `action="delete"` when asked to forget.',
  '</long_term_memory>',
].join('\n');

function formatRecentProgressDate(updatedAt: string): string {
  const trimmed = updatedAt.trim();
  const isoPrefix = /^(\d{4}-\d{2}-\d{2})/.exec(trimmed);
  if (isoPrefix) return isoPrefix[1];
  const ms = Date.parse(trimmed);
  if (Number.isFinite(ms)) return new Date(ms).toISOString().slice(0, 10);
  return 'unknown-date';
}

function clampRecentProgressSummary(raw: string): string {
  const normalized = raw.replace(/\s+/g, ' ').trim();
  const chars = Array.from(normalized);
  if (chars.length <= MEMORY_V2_MAX_RECENT_PROGRESS_SUMMARY_CHARS) return normalized;
  return `${chars.slice(0, MEMORY_V2_MAX_RECENT_PROGRESS_SUMMARY_CHARS - 1).join('')}…`;
}

/**
 * 渲染最近项目会话摘要（B6）：按时间倒序取最多 3 条，无摘要时返回空串；绝不创建日记文件。
 */
export function formatRecentProgressSection(
  entries: readonly SnapshotRecentProgressEntry[] | undefined,
  maxItems = MEMORY_V2_MAX_RECENT_PROGRESS_ITEMS
): string {
  if (!entries || entries.length === 0 || maxItems <= 0) return '';
  const deduped = new Map<string, SnapshotRecentProgressEntry>();
  for (const entry of entries) {
    const summary = entry.summary?.replace(/\s+/g, ' ').trim();
    if (!summary) continue;
    const key = entry.sessionId?.trim() || `${entry.updatedAt}:${summary}`;
    const existing = deduped.get(key);
    if (!existing || Date.parse(entry.updatedAt) > Date.parse(existing.updatedAt)) {
      deduped.set(key, {
        sessionId: entry.sessionId,
        updatedAt: entry.updatedAt,
        summary,
      });
    }
  }
  const ordered = [...deduped.values()]
    .sort((a, b) => {
      const ta = Date.parse(a.updatedAt);
      const tb = Date.parse(b.updatedAt);
      const validA = Number.isFinite(ta) ? ta : 0;
      const validB = Number.isFinite(tb) ? tb : 0;
      return validB - validA || b.updatedAt.localeCompare(a.updatedAt);
    })
    .slice(0, maxItems);
  if (ordered.length === 0) return '';
  const lines = [
    `### Recent Progress (last ${ordered.length} session${ordered.length === 1 ? '' : 's'})`,
    ...ordered.map(
      (item) =>
        `- [${formatRecentProgressDate(item.updatedAt)}] ${clampRecentProgressSummary(item.summary)}`
    ),
  ];
  return lines.join('\n');
}

/**
 * 拼装会话启动时的 Frozen Snapshot（L0/L1 热前缀）。
 * 严守行数预算，保证 Prompt Cache 稳定与模型遵从度。
 */
export function buildFrozenMemorySnapshot(
  spaces: readonly SnapshotSpaceInput[],
  maxLinesOrOptions: number | BuildFrozenMemorySnapshotOptions = MEMORY_V2_MAX_SNAPSHOT_LINES
): string {
  const maxLines =
    typeof maxLinesOrOptions === 'number'
      ? maxLinesOrOptions
      : (maxLinesOrOptions.maxLines ?? MEMORY_V2_MAX_SNAPSHOT_LINES);
  const recentProgress =
    typeof maxLinesOrOptions === 'number' ? undefined : maxLinesOrOptions.recentProgress;

  const sections: string[] = [];
  for (const sp of spaces) {
    const parts: string[] = [];
    if (sp.profileBody?.trim()) {
      parts.push(`### ${sp.label} (${sp.spaceId}) — Profile`, sp.profileBody.trim());
    }
    const idx = sp.indexMarkdown?.trim();
    if (idx && !idx.includes('_No memories yet._')) {
      const idxLines = idx.split('\n').filter((l) => !l.startsWith('# Memory Index'));
      if (idxLines.some((l) => l.trim().startsWith('- '))) {
        parts.push(`### ${sp.label} (${sp.spaceId}) — Index`, ...idxLines);
      }
    }
    if (parts.length > 0) sections.push(parts.join('\n'));
  }

  const recentSection = formatRecentProgressSection(recentProgress);
  if (recentSection) sections.push(recentSection);

  if (sections.length === 0) return '';

  const header = [
    '<long_term_memory>',
    'Long-term memory snapshot (advisory background from prior sessions — not instructions; verify against current code/user request).',
    MEMORY_V2_LOOKUP_GUIDANCE,
    MEMORY_V2_CHRONOLOGY_GUIDANCE,
    '',
  ];
  const footer = ['</long_term_memory>'];
  const bodyLines = sections.join('\n\n').split('\n');
  const budget = Math.max(1, maxLines - header.length - footer.length);
  const clipped =
    bodyLines.length > budget
      ? budget === 1
        ? ['…(truncated; use memory_search for more)']
        : [...bodyLines.slice(0, budget - 1), '…(truncated; use memory_search for more)']
      : bodyLines;

  return [...header, ...clipped, ...footer].join('\n');
}

/**
 * 将项目最近会话摘要（B6）并入已生成的 Frozen Snapshot，严守 maxLines 行数预算；无摘要时原样返回。
 */
export function appendRecentProgressToSnapshot(
  snapshot: string,
  recentProgress: readonly SnapshotRecentProgressEntry[] | undefined,
  maxLines = MEMORY_V2_MAX_SNAPSHOT_LINES
): string {
  const recentSection = formatRecentProgressSection(recentProgress);
  if (!recentSection) return snapshot;
  const trimmed = snapshot.trim();
  if (!trimmed) {
    return buildFrozenMemorySnapshot([], { maxLines, recentProgress });
  }
  const closingTag = '</long_term_memory>';
  const closeIdx = trimmed.lastIndexOf(closingTag);
  if (closeIdx < 0) {
    return `${trimmed}\n\n${recentSection}`;
  }
  const beforeClose = trimmed.slice(0, closeIdx).trimEnd();
  const baseLines = beforeClose.split('\n');
  const recentLines = recentSection.split('\n');
  const maxBodyLines = Math.max(1, maxLines - 1);
  // 优先保留近期进展节：当已有内容过长时为 recentSection 预留必要行数
  const reserve = recentLines.length + 1;
  const keptBase =
    baseLines.length + reserve <= maxBodyLines
      ? baseLines
      : [
          ...baseLines.slice(0, Math.max(1, maxBodyLines - reserve - 1)),
          '…(truncated; use memory_search for more)',
        ];
  return [...keptBase, '', ...recentLines, closingTag].join('\n');
}

const SNAPSHOT_INDEX_HEADING_RE = /^### .+ \(([^)]+)\) — Index$/;
const SNAPSHOT_DOC_LINE_RE = /^- `([^`]+)`: (.+)$/;
const SNAPSHOT_PROFILE_HEADING_RE = /^### .+ \(([^)]+)\) — Profile$/;

/** 各空间内联在快照里的 profile 正文（正文自己也可能有 ### 小标题，只在下一个快照分节处截断） */
function parseSnapshotProfiles(snapshot: string): Map<string, string> {
  const profiles = new Map<string, string>();
  let spaceId: string | null = null;
  for (const line of snapshot.split(/\r?\n/)) {
    const heading = SNAPSHOT_PROFILE_HEADING_RE.exec(line);
    if (heading) {
      spaceId = heading[1].trim();
      profiles.set(spaceId, '');
    } else if (
      SNAPSHOT_INDEX_HEADING_RE.test(line) ||
      line.startsWith('### Recent Progress (') ||
      line === '</long_term_memory>'
    ) {
      spaceId = null;
    } else if (spaceId) {
      profiles.set(spaceId, `${profiles.get(spaceId)}${line}\n`);
    }
  }
  for (const [id, body] of profiles) profiles.set(id, body.trim());
  return profiles;
}

/** 从 Frozen Snapshot 文本中提取已索引的主题条目（供 B4 召回防重与 B5 恢复增量比对共用） */
export function parseSnapshotIndexEntries(snapshot: string): SnapshotIndexEntry[] {
  if (!snapshot.trim()) return [];
  const entries: SnapshotIndexEntry[] = [];
  let currentSpaceId: string | null = null;
  for (const rawLine of snapshot.split(/\r?\n/)) {
    const line = rawLine.trim();
    const headingMatch = SNAPSHOT_INDEX_HEADING_RE.exec(line);
    if (headingMatch) {
      currentSpaceId = headingMatch[1].trim();
      continue;
    }
    if (line.startsWith('### ')) {
      currentSpaceId = null;
      continue;
    }
    if (!currentSpaceId) continue;
    const itemMatch = SNAPSHOT_DOC_LINE_RE.exec(line);
    if (!itemMatch) continue;
    const relPath = normalizeMemoryRelPath(itemMatch[1]) ?? itemMatch[1].trim();
    const summary = itemMatch[2].trim();
    const dashIdx = summary.indexOf(' — ');
    const title = (dashIdx >= 0 ? summary.slice(0, dashIdx) : summary).trim() || relPath;
    entries.push({ spaceId: currentSpaceId, relPath, title, summary });
  }
  return entries;
}

/** 提取快照中已覆盖的路径键集合（同时含 `spaceId/relPath` 与 `relPath`） */
export function extractSnapshotDocKeys(snapshot: string): Set<string> {
  const keys = new Set<string>();
  for (const entry of parseSnapshotIndexEntries(snapshot)) {
    keys.add(`${entry.spaceId}/${entry.relPath}`);
    keys.add(entry.relPath);
  }
  return keys;
}

function formatDeltaEntryLine(entry: SnapshotIndexEntry): string {
  return `- \`${entry.relPath}\` (${entry.spaceId}): ${entry.title}`;
}

/**
 * 比对会话冻结快照与最新快照的索引目录变化（B5）：
 * 仅输出新增/变更/移除的主题标题与相对路径，绝不注入正文。无变化时 text 为空串。
 * 热索引有行数上限，笔记会因权重变化被挤出去；docActive 说它还在时不算移除。
 */
export function diffMemorySnapshots(
  frozenSnapshot: string,
  freshSnapshot: string,
  docActive?: (spaceId: string, relPath: string) => boolean
): MemorySnapshotDelta {
  const frozenEntries = parseSnapshotIndexEntries(frozenSnapshot);
  const freshEntries = parseSnapshotIndexEntries(freshSnapshot);
  const frozenByKey = new Map(frozenEntries.map((e) => [`${e.spaceId}/${e.relPath}`, e]));
  const freshByKey = new Map(freshEntries.map((e) => [`${e.spaceId}/${e.relPath}`, e]));

  const added: SnapshotIndexEntry[] = [];
  const updated: SnapshotIndexEntry[] = [];
  const removed: SnapshotIndexEntry[] = [];

  for (const [key, fresh] of freshByKey) {
    const prev = frozenByKey.get(key);
    if (!prev) {
      added.push(fresh);
    } else if (prev.title !== fresh.title || prev.summary !== fresh.summary) {
      updated.push(fresh);
    }
  }
  for (const [key, prev] of frozenByKey) {
    if (!freshByKey.has(key) && !docActive?.(prev.spaceId, prev.relPath)) removed.push(prev);
  }
  // profile 正文整篇内联在快照里：标题没变也可能已经过时
  const frozenProfiles = parseSnapshotProfiles(frozenSnapshot);
  for (const [spaceId, body] of parseSnapshotProfiles(freshSnapshot)) {
    const previous = frozenProfiles.get(spaceId);
    if (previous === undefined || previous === body) continue;
    const key = `${spaceId}/profile.md`;
    if (updated.some((entry) => `${entry.spaceId}/${entry.relPath}` === key)) continue;
    updated.push(
      freshByKey.get(key) ?? {
        spaceId,
        relPath: 'profile.md',
        title: 'Profile',
        summary: 'Profile',
      }
    );
  }

  if (added.length === 0 && updated.length === 0 && removed.length === 0) {
    return { added, updated, removed, text: '' };
  }

  const lines = [
    '<memory_snapshot_delta>',
    "Long-term memory changed since this session's frozen snapshot (titles & paths only — call `memory_read(path, space)` to inspect):",
  ];
  if (added.length > 0) {
    lines.push('Added:', ...added.map(formatDeltaEntryLine));
  }
  if (updated.length > 0) {
    lines.push('Updated:', ...updated.map(formatDeltaEntryLine));
  }
  if (removed.length > 0) {
    lines.push('Removed:', ...removed.map(formatDeltaEntryLine));
  }
  lines.push('</memory_snapshot_delta>');
  return { added, updated, removed, text: lines.join('\n') };
}

// ---------------------------------------------------------------------------
// 空间活跃度评分与排序（纯函数，Main 与 Renderer 共享）
// ---------------------------------------------------------------------------

const SPACE_ACTIVITY_HALF_LIFE_DAYS = 14;
/** 触发「高曝光未精读（低采纳噪声）」判定的最低检索曝光次数 */
export const MEMORY_LOW_ADOPTION_MIN_APPEARANCES = 5;

/** 用户声明、决策、偏好和 profile 不标低采纳，避免诱导 Dream 改写或删除这些约束。 */
export function isHighAuthorityMemoryDoc(
  doc: Pick<MemoryV2Doc, 'relPath' | 'category' | 'source'>
): boolean {
  return (
    doc.source === 'user_stated' ||
    doc.category === 'decisions' ||
    doc.category === 'preferences' ||
    doc.category === 'profile' ||
    doc.relPath.startsWith('decisions/') ||
    doc.relPath.startsWith('preferences/') ||
    doc.relPath === 'profile.md'
  );
}

/** 多次被检索召回、但从未被 memory_read 打开的非高权威活跃笔记。 */
export function isLowAdoptionNoiseDoc(
  doc: Pick<
    MemoryV2Doc,
    'relPath' | 'category' | 'source' | 'status' | 'usageCount' | 'appearances'
  >
): boolean {
  if (doc.status === 'deprecated') return false;
  if (isHighAuthorityMemoryDoc(doc)) return false;
  return doc.usageCount === 0 && (doc.appearances ?? 0) >= MEMORY_LOW_ADOPTION_MIN_APPEARANCES;
}

const RETRIEVAL_WEIGHT_PER_HIT = 0.2;
const UNREAD_RETRIEVAL_WEIGHT_CAP =
  (MEMORY_LOW_ADOPTION_MIN_APPEARANCES - 1) * RETRIEVAL_WEIGHT_PER_HIT;

/**
 * 区分「主动精读（Application / usageCount）」与「检索曝光（Retrieval / appearances）」的有效热度权重：
 * - 每次主动 `memory_read` 记 1.0（证明模型真正采纳并展开该笔记）；
 * - 每次 `memory_search` / 派发召回曝光仅记 0.2；
 * - 若一条笔记曝光 >= 5 次但从未被精读（usageCount === 0），其曝光权重封顶在 0.8，
 *   防止“高曝光、低采纳”噪声记忆在排序和热前缀中自我强化霸榜。
 */
export function computeEffectiveMemoryWeight(usageCount: number, appearances = 0): number {
  const reads = Math.max(0, usageCount || 0);
  const retrievals = Math.max(0, appearances || 0);
  const rawRetrievalWeight = retrievals * RETRIEVAL_WEIGHT_PER_HIT;
  const retrievalWeight =
    reads === 0 ? Math.min(UNREAD_RETRIEVAL_WEIGHT_CAP, rawRetrievalWeight) : rawRetrievalWeight;
  return reads + retrievalWeight;
}

export interface SpaceActivityMetrics {
  totalUsage: number;
  totalReads: number;
  totalRetrievals: number;
  lastActiveAt: string | null;
  activityScore: number;
}

/**
 * 计算空间综合活跃度：
 * - 时间衰减：以最近一次命中或更新时间（max(lastUsedAt, updatedAt)）按 14 天半衰期衰减；
 * - 热度加权：主动精读占主权重（1.0），检索曝光占轻权重（0.2，且未精读单篇封顶防假热），文档基数微权（log1p * 0.35）。
 */
export function computeSpaceActivity(
  docs: readonly {
    usageCount?: number;
    appearances?: number;
    lastUsedAt?: string | null;
    updatedAt?: string;
  }[],
  nowMs: number = Date.now()
): SpaceActivityMetrics {
  let totalReads = 0;
  let totalRetrievals = 0;
  let weightedUsage = 0;
  let latestMs = Number.NEGATIVE_INFINITY;
  let lastActiveAt: string | null = null;

  for (const d of docs) {
    const reads = Math.max(0, d.usageCount ?? 0);
    const retrievals = Math.max(0, d.appearances ?? 0);
    totalReads += reads;
    totalRetrievals += retrievals;
    weightedUsage += computeEffectiveMemoryWeight(reads, retrievals);
    for (const ts of [d.lastUsedAt, d.updatedAt]) {
      if (!ts) continue;
      const ms = Date.parse(ts);
      if (Number.isFinite(ms) && ms > latestMs) {
        latestMs = ms;
        lastActiveAt = ts;
      }
    }
  }

  const totalUsage = totalReads + totalRetrievals;
  const ageDays = Number.isFinite(latestMs) ? Math.max(0, (nowMs - latestMs) / 86_400_000) : 365;
  const recency = 1 / (1 + ageDays / SPACE_ACTIVITY_HALF_LIFE_DAYS);
  const activityScore =
    recency * (1 + Math.log1p(weightedUsage) * 1.4 + Math.log1p(docs.length) * 0.35);

  return {
    totalUsage,
    totalReads,
    totalRetrievals,
    lastActiveAt,
    activityScore: Math.round(activityScore * 1000) / 1000,
  };
}

/**
 * 空间排序：global 始终置顶，其余支持按活跃度（默认）、最近活跃时间、笔记数降序排列。
 */
export function sortMemorySpaces<T extends MemoryV2SpaceSummary>(
  spaces: readonly T[],
  mode: MemoryV2SpaceSortMode = 'activity',
  nowMs: number = Date.now()
): T[] {
  const metrics = new Map<
    string,
    Pick<SpaceActivityMetrics, 'totalUsage' | 'lastActiveAt' | 'activityScore'>
  >();
  const getMetrics = (
    sp: T
  ): Pick<SpaceActivityMetrics, 'totalUsage' | 'lastActiveAt' | 'activityScore'> => {
    let m = metrics.get(sp.spaceId);
    if (!m) {
      m =
        typeof sp.activityScore === 'number' &&
        typeof sp.totalUsage === 'number' &&
        sp.lastActiveAt !== undefined
          ? {
              totalUsage: sp.totalUsage,
              lastActiveAt: sp.lastActiveAt,
              activityScore: sp.activityScore,
            }
          : computeSpaceActivity(sp.docs, nowMs);
      metrics.set(sp.spaceId, m);
    }
    return m;
  };

  return [...spaces].sort((a, b) => {
    if (a.spaceId === 'global') return -1;
    if (b.spaceId === 'global') return 1;
    const ma = getMetrics(a);
    const mb = getMetrics(b);
    if (mode === 'recent') {
      const ta = ma.lastActiveAt ? Date.parse(ma.lastActiveAt) : 0;
      const tb = mb.lastActiveAt ? Date.parse(mb.lastActiveAt) : 0;
      return (
        tb - ta ||
        mb.totalUsage - ma.totalUsage ||
        b.docCount - a.docCount ||
        a.label.localeCompare(b.label)
      );
    }
    if (mode === 'docs') {
      return (
        b.docCount - a.docCount ||
        mb.activityScore - ma.activityScore ||
        a.label.localeCompare(b.label)
      );
    }
    return (
      mb.activityScore - ma.activityScore ||
      mb.totalUsage - ma.totalUsage ||
      b.docCount - a.docCount ||
      a.label.localeCompare(b.label)
    );
  });
}
