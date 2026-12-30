export type ArtifactKind =
  | 'markdown'
  | 'html'
  | 'image'
  | 'pdf'
  | 'url'
  | 'video'
  | 'audio'
  | 'code';

export type ArtifactApprovalStatus = 'pending' | 'approved' | 'changes_requested';
export type ArtifactReviewState = 'none' | 'pending_review' | 'reviewed' | 'modified';
export type ArtifactWidthMode = 'default' | 'wide' | 'full';
export type ArtifactCommentStatus = 'draft' | 'waiting' | 'changed' | 'resolved';

export interface ArtifactMetadata {
  title?: string;
  summary: string;
  userFacing: boolean;
  requestFeedback: boolean;
  version: number;
  createdAt: number;
  updatedAt: number;
  approvalStatus?: ArtifactApprovalStatus;
  reviewState?: ArtifactReviewState;
}

export interface ArtifactVersionSummary {
  version: number;
  size: number;
  createdAt: number;
  source: 'agent' | 'user' | 'restore';
  note?: string;
}

export interface UrlArtifactPayload {
  url: string;
  title: string;
  description?: string;
}

export interface ArtifactSnapshot {
  conversationId: string;
  relPath: string;
  absolutePath: string;
  name: string;
  kind: ArtifactKind;
  size: number;
  mtimeMs: number;
  metadata: ArtifactMetadata;
  urlPayload?: UrlArtifactPayload;
  /** 未解决评论线程数 */
  commentCount: number;
  /** 待验收（agent 已标 changed）线程数 */
  changedCommentCount: number;
  /** 历史版本总数 */
  versionCount: number;
  readOnly?: boolean;
}

export type ArtifactSelection =
  | {
      kind: 'text';
      startLine?: number;
      endLine?: number;
      quote: string;
      beforeText?: string;
      afterText?: string;
    }
  | {
      kind: 'image';
      /** 归一化坐标 0..1 */
      x: number;
      y: number;
      width: number;
      height: number;
      croppedDataUrl?: string;
    }
  | {
      kind: 'html_element';
      /** HTML 开始标签在源码中的 UTF-16 偏移（data-enso-src） */
      sourceOffset?: number;
      /** 源码行号（1-based，供模型直接定位） */
      sourceLine?: number;
      selector: string;
      tagName: string;
      quote: string;
      /** 框选多个元素时记录额外偏移 */
      extraOffsets?: number[];
      /** 产物改版后原元素已找不到 */
      missing?: boolean;
    }
  | {
      kind: 'full_file';
    };

export interface ArtifactCommentReply {
  id: string;
  author: 'user' | 'agent';
  body: string;
  createdAt: number;
}

export interface ArtifactCommentThread {
  id: string;
  relPath: string;
  selection: ArtifactSelection;
  status: ArtifactCommentStatus;
  approvalStatus?: ArtifactApprovalStatus;
  /** 创建该线程时的产物版本 */
  version: number;
  /** 提交批次前的版本，用于「改前/改后」一键 Compare */
  beforeVersion?: number;
  /** Agent 标为 changed 时的版本 */
  afterVersion?: number;
  replies: ArtifactCommentReply[];
  createdAt: number;
  updatedAt: number;
  resolvedAt?: number;
}

export interface ArtifactChangedEvent {
  conversationId: string;
  snapshots: ArtifactSnapshot[];
}

export type ArtifactReadResult =
  | {
      ok: true;
      snapshot: ArtifactSnapshot;
      /** 当前读取的版本号（历史版本或最新版本） */
      version: number;
      encoding: 'utf8' | 'dataurl';
      content: string;
      truncated?: boolean;
    }
  | { ok: false; error: string };

export type ArtifactExportResult =
  | { ok: true; savedPath?: string; canceled?: boolean }
  | { ok: false; error: string };

export type ArtifactOpenWindowResult = { ok: true } | { ok: false; error: string };

export type ArtifactSaveEditResult =
  | { ok: true; snapshot: ArtifactSnapshot }
  | { ok: false; error: string };

export type ArtifactReviewSubmitResult =
  | {
      ok: true;
      prompt: string;
      images: Array<{ data: string; mimeType: string }>;
      snapshots: ArtifactSnapshot[];
      threads: ArtifactCommentThread[];
    }
  | { ok: false; error: string };

export type ArtifactProceedResult =
  | {
      ok: true;
      prompt: string;
      snapshots: ArtifactSnapshot[];
    }
  | { ok: false; error: string };

export interface ArtifactToolDetails {
  kind: 'artifact';
  action:
    | 'create'
    | 'update'
    | 'patch'
    | 'url'
    | 'delete'
    | 'list'
    | 'read'
    | 'list_versions'
    | 'restore_version'
    | 'read_comments'
    | 'reply_comment'
    | 'mark_comment_changed';
  snapshot?: ArtifactSnapshot;
  snapshots?: ArtifactSnapshot[];
  threadId?: string;
}

export const ARTIFACT_META_DIR = '.enso-artifacts';
export const ARTIFACT_SCRATCH_DIR = 'scratch';
export const ARTIFACT_MAX_TEXT_BYTES = 2 * 1024 * 1024;
export const ARTIFACT_MAX_BINARY_BYTES = 25 * 1024 * 1024;
export const ARTIFACT_FORK_COPY_CAP_BYTES = 50 * 1024 * 1024;
export const ARTIFACT_MAX_VERSIONS_PER_FILE = 40;

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.bmp', '.ico']);
const VIDEO_EXTS = new Set(['.mp4', '.webm', '.mov', '.m4v']);
const AUDIO_EXTS = new Set(['.mp3', '.wav', '.ogg', '.m4a', '.aac', '.flac']);

const MIME_BY_EXT: Record<string, string> = {
  '.md': 'text/markdown',
  '.mdx': 'text/markdown',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.json': 'application/json',
  '.txt': 'text/plain',
  '.css': 'text/css',
  '.js': 'text/javascript',
  '.ts': 'text/typescript',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.pdf': 'application/pdf',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.m4v': 'video/mp4',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.flac': 'audio/flac',
};

function lowerExt(relPath: string): string {
  const base = relPath.split('/').pop() ?? relPath;
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot).toLowerCase() : '';
}

/** URL 书签产物的标准路径推导：模型与时间线卡片共用，避免缺省 path 或省略 .url.json 时不匹配 */
export function resolveUrlArtifactPath(title: string, rawPath?: string): string {
  const slug = title
    .trim()
    .replace(/[^A-Za-z0-9\u4e00-\u9fa5._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  const target = rawPath?.trim() || `${slug || 'bookmark'}.url.json`;
  return target.toLowerCase().endsWith('.url.json') ? target : `${target}.url.json`;
}

export function classifyArtifactKind(relPath: string): ArtifactKind {
  const lower = relPath.toLowerCase();
  if (lower.endsWith('.url.json')) return 'url';
  const ext = lowerExt(lower);
  if (ext === '.md' || ext === '.mdx') return 'markdown';
  if (ext === '.html' || ext === '.htm') return 'html';
  if (ext === '.pdf') return 'pdf';
  if (IMAGE_EXTS.has(ext)) return 'image';
  if (VIDEO_EXTS.has(ext)) return 'video';
  if (AUDIO_EXTS.has(ext)) return 'audio';
  return 'code';
}

export function artifactMimeType(relPath: string): string {
  return MIME_BY_EXT[lowerExt(relPath)] ?? 'application/octet-stream';
}

export function isBinaryArtifactKind(kind: ArtifactKind): boolean {
  return kind === 'image' || kind === 'pdf' || kind === 'video' || kind === 'audio';
}

export function isArtifactSessionIdSafe(id: string): boolean {
  if (!id || id.length > 160) return false;
  if (id === '.' || id === '..' || id.includes('..')) return false;
  return /^[A-Za-z0-9._:@-]+$/.test(id);
}

/** 归一化产物相对路径，拒绝穿越、绝对路径、控制字符和内部元数据目录 */
export function normalizeArtifactRelPath(raw: string): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().replaceAll('\\', '/');
  if (!trimmed || trimmed.length > 512) return null;
  if (trimmed.startsWith('/') || /^[A-Za-z]:/.test(trimmed)) return null;
  for (let i = 0; i < trimmed.length; i += 1) {
    if (trimmed.charCodeAt(i) < 32) return null;
  }
  const parts = trimmed.split('/').filter((segment) => segment.length > 0);
  if (parts.length === 0) return null;
  for (const segment of parts) {
    if (segment === '.' || segment === '..') return null;
  }
  if (parts[0] === ARTIFACT_META_DIR) return null;
  return parts.join('/');
}

export function isScratchArtifactPath(relPath: string): boolean {
  return relPath === ARTIFACT_SCRATCH_DIR || relPath.startsWith(`${ARTIFACT_SCRATCH_DIR}/`);
}

export function parseUrlArtifactJson(raw: string): UrlArtifactPayload | null {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const record = parsed as Record<string, unknown>;
    if (typeof record.url !== 'string' || typeof record.title !== 'string') return null;
    const urlStr = record.url.trim();
    const title = record.title.trim();
    if (!urlStr || !title) return null;
    const u = new URL(urlStr);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    const description =
      typeof record.description === 'string' && record.description.trim()
        ? record.description.trim()
        : undefined;
    return { url: u.href, title, ...(description ? { description } : {}) };
  } catch {
    return null;
  }
}

export function artifactDisplayTitle(
  snapshot: Pick<ArtifactSnapshot, 'name' | 'metadata' | 'urlPayload'>
): string {
  const custom = snapshot.metadata.title?.trim();
  if (custom) return custom;
  if (snapshot.urlPayload?.title) return snapshot.urlPayload.title;
  return snapshot.name;
}

export function urlHostname(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return url;
  }
}

function clampUnit(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return Math.min(1, Math.max(0, value));
}

export function parseArtifactSelection(value: unknown): ArtifactSelection | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const r = value as Record<string, unknown>;
  switch (r.kind) {
    case 'full_file':
      return { kind: 'full_file' };
    case 'text': {
      if (typeof r.quote !== 'string') return null;
      const startLine =
        typeof r.startLine === 'number' && Number.isInteger(r.startLine) && r.startLine >= 1
          ? r.startLine
          : undefined;
      const endLine =
        typeof r.endLine === 'number' && Number.isInteger(r.endLine) && r.endLine >= 1
          ? r.endLine
          : undefined;
      return {
        kind: 'text',
        quote: r.quote.slice(0, 4000),
        ...(startLine !== undefined ? { startLine } : {}),
        ...(endLine !== undefined ? { endLine } : {}),
        ...(typeof r.beforeText === 'string' ? { beforeText: r.beforeText.slice(0, 200) } : {}),
        ...(typeof r.afterText === 'string' ? { afterText: r.afterText.slice(0, 200) } : {}),
      };
    }
    case 'image': {
      const x = clampUnit(r.x);
      const y = clampUnit(r.y);
      const width = clampUnit(r.width);
      const height = clampUnit(r.height);
      if (x === null || y === null || width === null || height === null) return null;
      const croppedDataUrl =
        typeof r.croppedDataUrl === 'string' &&
        r.croppedDataUrl.startsWith('data:image/') &&
        r.croppedDataUrl.length <= 2 * 1024 * 1024
          ? r.croppedDataUrl
          : undefined;
      return {
        kind: 'image',
        x,
        y,
        width,
        height,
        ...(croppedDataUrl ? { croppedDataUrl } : {}),
      };
    }
    case 'html_element': {
      if (typeof r.selector !== 'string' || typeof r.tagName !== 'string') return null;
      const sourceOffset =
        typeof r.sourceOffset === 'number' &&
        Number.isInteger(r.sourceOffset) &&
        r.sourceOffset >= 0
          ? r.sourceOffset
          : undefined;
      const sourceLine =
        typeof r.sourceLine === 'number' && Number.isInteger(r.sourceLine) && r.sourceLine >= 1
          ? r.sourceLine
          : undefined;
      const extraOffsets = Array.isArray(r.extraOffsets)
        ? r.extraOffsets
            .filter((n): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 0)
            .slice(0, 50)
        : undefined;
      return {
        kind: 'html_element',
        ...(sourceOffset !== undefined ? { sourceOffset } : {}),
        ...(sourceLine !== undefined ? { sourceLine } : {}),
        selector: r.selector.slice(0, 500),
        tagName: r.tagName.slice(0, 64),
        quote: typeof r.quote === 'string' ? r.quote.slice(0, 2000) : '',
        ...(extraOffsets && extraOffsets.length > 0 ? { extraOffsets } : {}),
        ...(r.missing === true ? { missing: true } : {}),
      };
    }
    default:
      return null;
  }
}

export interface ParsedArtifactReviewMessage {
  kind: 'review';
  relPath: string;
  title: string;
  approvalStatus: ArtifactApprovalStatus;
  comments: Array<{ threadId?: string; quote?: string; locator?: string; body: string }>;
  note?: string;
}

export interface ParsedArtifactProceedMessage {
  kind: 'proceed';
  relPath: string;
  title: string;
  note?: string;
}

function escapeAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function unescapeAttr(value: string): string {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

export function describeSelectionLocator(sel: ArtifactSelection): {
  locator: string;
  quote: string;
} {
  if (sel.kind === 'text') {
    const locator =
      sel.startLine !== undefined
        ? `Lines ${sel.startLine}-${sel.endLine ?? sel.startLine}`
        : 'Selected text';
    return { locator, quote: sel.quote.trim() };
  }
  if (sel.kind === 'html_element') {
    const pos =
      sel.sourceLine !== undefined
        ? `line ${sel.sourceLine}`
        : sel.sourceOffset !== undefined
          ? `offset ${sel.sourceOffset}`
          : sel.selector;
    const extra = sel.extraOffsets?.length ? ` +${sel.extraOffsets.length} more` : '';
    return {
      locator: `Element <${sel.tagName}> (${pos}${extra})`,
      quote: sel.quote.trim(),
    };
  }
  if (sel.kind === 'image') {
    return {
      locator: `Image region (${Math.round(sel.x * 100)}%, ${Math.round(sel.y * 100)}%, ${Math.round(sel.width * 100)}%×${Math.round(sel.height * 100)}%)`,
      quote: '',
    };
  }
  return { locator: 'Full artifact', quote: '' };
}

export function formatArtifactReviewMessage(params: {
  relPath: string;
  title: string;
  approvalStatus: ArtifactApprovalStatus;
  threads: readonly ArtifactCommentThread[];
  note?: string;
}): string {
  const lines: string[] = [];
  lines.push(
    `<artifact-review path="${escapeAttr(params.relPath)}" title="${escapeAttr(params.title)}" approval="${params.approvalStatus}">`
  );
  if (params.note?.trim()) {
    lines.push(`Overall note: ${params.note.trim()}`);
  }
  for (const thread of params.threads) {
    const latest = thread.replies.at(-1);
    if (!latest) continue;
    const { locator, quote } = describeSelectionLocator(thread.selection);
    const q = quote ? ` "${quote.replace(/\s+/g, ' ').slice(0, 240)}"` : '';
    lines.push(`- [${thread.id} | ${locator}]${q}: ${latest.body.trim()}`);
  }
  lines.push('</artifact-review>');
  return lines.join('\n');
}

export function formatArtifactProceedMessage(params: {
  relPath: string;
  title: string;
  note?: string;
}): string {
  const body = params.note?.trim() || 'Approved artifact — please proceed.';
  return `<artifact-proceed path="${escapeAttr(params.relPath)}" title="${escapeAttr(params.title)}">\n${body}\n</artifact-proceed>`;
}

const REVIEW_BLOCK_RE =
  /^<artifact-review\s+path="([^"]+)"\s+title="([^"]*)"\s+approval="(pending|approved|changes_requested)">\n([\s\S]*?)\n<\/artifact-review>$/;

const PROCEED_BLOCK_RE =
  /^<artifact-proceed\s+path="([^"]+)"\s+title="([^"]*)">\n([\s\S]*?)\n<\/artifact-proceed>$/;

export function parseArtifactUserMessage(
  text: string
): ParsedArtifactReviewMessage | ParsedArtifactProceedMessage | null {
  const trimmed = text.trim();
  const reviewMatch = REVIEW_BLOCK_RE.exec(trimmed);
  if (reviewMatch) {
    const [, rawPath, rawTitle, approval, body] = reviewMatch;
    const comments: ParsedArtifactReviewMessage['comments'] = [];
    let note: string | undefined;
    for (const line of body.split('\n')) {
      if (line.startsWith('Overall note: ')) {
        note = line.slice('Overall note: '.length).trim();
        continue;
      }
      const itemMatch = /^- \[([^\]]+)\](?: "([^"]*)")?: (.*)$/.exec(line);
      if (itemMatch) {
        const rawTag = itemMatch[1];
        const pipe = rawTag.indexOf(' | ');
        const threadId = pipe >= 0 ? rawTag.slice(0, pipe).trim() : undefined;
        const locator = pipe >= 0 ? rawTag.slice(pipe + 3).trim() : rawTag;
        comments.push({
          ...(threadId ? { threadId } : {}),
          locator,
          ...(itemMatch[2] ? { quote: itemMatch[2] } : {}),
          body: itemMatch[3],
        });
      }
    }
    return {
      kind: 'review',
      relPath: unescapeAttr(rawPath),
      title: unescapeAttr(rawTitle),
      approvalStatus: approval as ArtifactApprovalStatus,
      comments,
      ...(note ? { note } : {}),
    };
  }
  const proceedMatch = PROCEED_BLOCK_RE.exec(trimmed);
  if (proceedMatch) {
    const [, rawPath, rawTitle, body] = proceedMatch;
    return {
      kind: 'proceed',
      relPath: unescapeAttr(rawPath),
      title: unescapeAttr(rawTitle),
      note: body.trim() || undefined,
    };
  }
  return null;
}

/** 匹配回复中的内嵌产物标签：<artifact-embed path="..."> 或 <agent-embed src="file:///..."> */
export const ARTIFACT_EMBED_TAG_RE =
  /<(?:artifact-embed|agent-embed)\s+(?:path|src)="([^"]+)"(?:\s*\/\s*>|\s*><\/(?:artifact-embed|agent-embed)>)/g;

export function extractEmbedTargetPath(rawAttr: string): string | null {
  const trimmed = rawAttr.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('file://')) {
    const decoded = decodeURIComponent(trimmed.replace(/^file:\/\//, ''));
    const idx = decoded.indexOf('/artifacts/');
    if (idx >= 0) {
      const rest = decoded.slice(idx + '/artifacts/'.length);
      const slash = rest.indexOf('/');
      if (slash >= 0) return normalizeArtifactRelPath(rest.slice(slash + 1));
    }
    const base = decoded.split('/').pop();
    return base ? normalizeArtifactRelPath(base) : null;
  }
  return normalizeArtifactRelPath(trimmed);
}
