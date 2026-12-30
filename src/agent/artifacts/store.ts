import { createHash, randomUUID } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { reconcileHtmlElementOffset } from '@shared/artifactSource';
import {
  ARTIFACT_FORK_COPY_CAP_BYTES,
  ARTIFACT_MAX_BINARY_BYTES,
  ARTIFACT_MAX_TEXT_BYTES,
  ARTIFACT_MAX_VERSIONS_PER_FILE,
  ARTIFACT_META_DIR,
  type ArtifactApprovalStatus,
  type ArtifactCommentReply,
  type ArtifactCommentThread,
  type ArtifactMetadata,
  type ArtifactReadResult,
  type ArtifactSelection,
  type ArtifactSnapshot,
  type ArtifactVersionSummary,
  artifactMimeType,
  classifyArtifactKind,
  isArtifactSessionIdSafe,
  isBinaryArtifactKind,
  isScratchArtifactPath,
  normalizeArtifactRelPath,
  parseArtifactSelection,
  parseUrlArtifactJson,
} from '@shared/artifacts';

const META_FILE = 'meta.json';
const COMMENTS_FILE = 'comments.json';
const PARENT_REF_FILE = 'parent-ref.json';
const VERSIONS_DIR = 'versions';

interface ParentArtifactRef {
  sourceConversationId: string;
  readOnly: true;
  createdAt: number;
}

export function artifactsBaseDir(agentDataDir: string): string {
  return path.join(path.resolve(agentDataDir), 'artifacts');
}

export function artifactSessionDir(agentDataDir: string, conversationId: string): string | null {
  if (!isArtifactSessionIdSafe(conversationId)) return null;
  return path.join(artifactsBaseDir(agentDataDir), conversationId);
}

export function ensureArtifactSessionDir(agentDataDir: string, conversationId: string): string {
  const dir = artifactSessionDir(agentDataDir, conversationId);
  if (!dir) throw new Error(`Invalid conversationId for artifact directory: ${conversationId}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function isSymlinkPath(target: string): boolean {
  try {
    return lstatSync(target).isSymbolicLink();
  } catch {
    return false;
  }
}

export function resolveArtifactFilePath(
  agentDataDir: string,
  conversationId: string,
  rawRelPath: string
): { dir: string; relPath: string; absolutePath: string } | null {
  const dir = artifactSessionDir(agentDataDir, conversationId);
  const relPath = normalizeArtifactRelPath(rawRelPath);
  if (!dir || !relPath) return null;
  const baseDir = artifactsBaseDir(agentDataDir);
  const resolvedRoot = path.resolve(dir);
  const absolutePath = path.resolve(resolvedRoot, relPath);
  if (!absolutePath.startsWith(`${resolvedRoot}${path.sep}`)) return null;
  if (isSymlinkPath(resolvedRoot)) return null;
  let cursor = resolvedRoot;
  for (const segment of relPath.split('/')) {
    cursor = path.join(cursor, segment);
    if (isSymlinkPath(cursor)) return null;
  }
  if (existsSync(resolvedRoot)) {
    const realRoot = realpathSync(resolvedRoot);
    if (existsSync(baseDir)) {
      const realBase = realpathSync(baseDir);
      if (!realRoot.startsWith(`${realBase}${path.sep}`)) return null;
    }
    let probe = absolutePath;
    while (!existsSync(probe) && probe !== resolvedRoot) {
      probe = path.dirname(probe);
    }
    if (existsSync(probe)) {
      const realProbe = realpathSync(probe);
      if (realProbe !== realRoot && !realProbe.startsWith(`${realRoot}${path.sep}`)) {
        return null;
      }
    }
  }
  return { dir: resolvedRoot, relPath, absolutePath };
}

function metaFilePath(dir: string): string {
  return path.join(dir, ARTIFACT_META_DIR, META_FILE);
}

function commentsFilePath(dir: string): string {
  return path.join(dir, ARTIFACT_META_DIR, COMMENTS_FILE);
}

function parentRefFilePath(dir: string): string {
  return path.join(dir, ARTIFACT_META_DIR, PARENT_REF_FILE);
}

function versionBucketDir(dir: string, relPath: string): string {
  const key = createHash('sha256').update(relPath).digest('hex').slice(0, 16);
  return path.join(dir, ARTIFACT_META_DIR, VERSIONS_DIR, key);
}

function versionIndexPath(dir: string, relPath: string): string {
  return path.join(versionBucketDir(dir, relPath), 'index.json');
}

function versionContentPath(dir: string, relPath: string, version: number): string {
  return path.join(versionBucketDir(dir, relPath), `v${version}`);
}

function writeFileAtomic(filePath: string, data: Buffer | string): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  if (typeof data === 'string') writeFileSync(tmp, data, 'utf8');
  else writeFileSync(tmp, data);
  renameSync(tmp, filePath);
}

function writeJsonAtomic(filePath: string, data: unknown): void {
  writeFileAtomic(filePath, JSON.stringify(data, null, 2));
}

export function readArtifactMetaMap(dir: string): Record<string, ArtifactMetadata> {
  try {
    const raw = readFileSync(metaFilePath(dir), 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return parsed as Record<string, ArtifactMetadata>;
  } catch {
    return {};
  }
}

export function writeArtifactMetaMap(dir: string, map: Record<string, ArtifactMetadata>): void {
  writeJsonAtomic(metaFilePath(dir), map);
}

export function readVersionIndex(dir: string, relPath: string): ArtifactVersionSummary[] {
  try {
    const raw = readFileSync(versionIndexPath(dir, relPath), 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is ArtifactVersionSummary =>
        Boolean(item) &&
        typeof item === 'object' &&
        typeof (item as ArtifactVersionSummary).version === 'number' &&
        Number.isInteger((item as ArtifactVersionSummary).version) &&
        (item as ArtifactVersionSummary).version >= 1
    );
  } catch {
    return [];
  }
}

function recordVersionSnapshot(
  dir: string,
  relPath: string,
  version: number,
  content: Buffer | string,
  source: ArtifactVersionSummary['source'],
  note?: string
): void {
  const bucket = versionBucketDir(dir, relPath);
  mkdirSync(bucket, { recursive: true });
  const buf = typeof content === 'string' ? Buffer.from(content, 'utf8') : content;
  writeFileAtomic(versionContentPath(dir, relPath, version), buf);
  const existing = readVersionIndex(dir, relPath).filter((item) => item.version !== version);
  existing.push({
    version,
    size: buf.byteLength,
    createdAt: Date.now(),
    source,
    ...(note ? { note } : {}),
  });
  existing.sort((a, b) => a.version - b.version);
  while (existing.length > ARTIFACT_MAX_VERSIONS_PER_FILE) {
    const dropped = existing.shift();
    if (dropped) {
      try {
        rmSync(versionContentPath(dir, relPath, dropped.version), { force: true });
      } catch {}
    }
  }
  writeJsonAtomic(versionIndexPath(dir, relPath), existing);
}

export function readArtifactThreadsMap(dir: string): Record<string, ArtifactCommentThread[]> {
  try {
    const raw = readFileSync(commentsFilePath(dir), 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, ArtifactCommentThread[]> = {};
    for (const [key, list] of Object.entries(parsed)) {
      if (!Array.isArray(list)) continue;
      out[key] = list.filter(
        (item): item is ArtifactCommentThread =>
          Boolean(item) &&
          typeof item === 'object' &&
          typeof (item as ArtifactCommentThread).id === 'string' &&
          Array.isArray((item as ArtifactCommentThread).replies) &&
          parseArtifactSelection((item as ArtifactCommentThread).selection) !== null
      );
    }
    return out;
  } catch {
    return {};
  }
}

export function writeArtifactThreadsMap(
  dir: string,
  map: Record<string, ArtifactCommentThread[]>
): void {
  writeJsonAtomic(commentsFilePath(dir), map);
}

export function readParentArtifactRef(dir: string): ParentArtifactRef | null {
  try {
    const raw = readFileSync(parentRefFilePath(dir), 'utf8');
    const parsed = JSON.parse(raw) as Partial<ParentArtifactRef>;
    if (
      typeof parsed?.sourceConversationId === 'string' &&
      isArtifactSessionIdSafe(parsed.sourceConversationId)
    ) {
      return {
        sourceConversationId: parsed.sourceConversationId,
        readOnly: true,
        createdAt: typeof parsed.createdAt === 'number' ? parsed.createdAt : 0,
      };
    }
    return null;
  } catch {
    return null;
  }
}

export function setParentArtifactRef(
  agentDataDir: string,
  conversationId: string,
  sourceConversationId: string
): void {
  if (!isArtifactSessionIdSafe(sourceConversationId)) return;
  const dir = ensureArtifactSessionDir(agentDataDir, conversationId);
  writeJsonAtomic(parentRefFilePath(dir), {
    sourceConversationId,
    readOnly: true,
    createdAt: Date.now(),
  } satisfies ParentArtifactRef);
}

function defaultMetadata(mtimeMs: number): ArtifactMetadata {
  return {
    summary: '',
    userFacing: true,
    requestFeedback: false,
    version: 1,
    createdAt: mtimeMs,
    updatedAt: mtimeMs,
    reviewState: 'none',
  };
}

function walkArtifactFiles(root: string, prefix = ''): string[] {
  const target = prefix ? path.join(root, prefix) : root;
  if (!existsSync(target)) return [];
  const results: string[] = [];
  let entries: string[];
  try {
    entries = readdirSync(target);
  } catch {
    return [];
  }
  for (const name of entries) {
    if (name === ARTIFACT_META_DIR || name.startsWith('.')) continue;
    const rel = prefix ? `${prefix}/${name}` : name;
    const full = path.join(root, rel);
    let lst: ReturnType<typeof lstatSync>;
    try {
      lst = lstatSync(full);
    } catch {
      continue;
    }
    if (lst.isSymbolicLink()) continue;
    if (lst.isDirectory()) {
      results.push(...walkArtifactFiles(root, rel));
    } else if (lst.isFile()) {
      results.push(rel);
    }
  }
  return results;
}

function buildSingleSnapshot(
  dir: string,
  relPath: string,
  conversationId: string,
  metaMap: Record<string, ArtifactMetadata>,
  threadsMap: Record<string, ArtifactCommentThread[]>,
  readOnly: boolean
): ArtifactSnapshot | null {
  const absolutePath = path.join(dir, relPath);
  let st: ReturnType<typeof statSync>;
  try {
    st = statSync(absolutePath);
  } catch {
    return null;
  }
  const kind = classifyArtifactKind(relPath);
  const meta = metaMap[relPath];
  const metadata: ArtifactMetadata = meta
    ? { ...meta, updatedAt: Math.max(meta.updatedAt, Math.floor(st.mtimeMs)) }
    : defaultMetadata(Math.floor(st.mtimeMs));
  let urlPayload: ArtifactSnapshot['urlPayload'];
  if (kind === 'url' && st.size <= 64 * 1024) {
    try {
      urlPayload = parseUrlArtifactJson(readFileSync(absolutePath, 'utf8')) ?? undefined;
    } catch {}
  }
  const threads = threadsMap[relPath] ?? [];
  const openThreads = threads.filter((t) => t.status !== 'resolved');
  const changedCount = openThreads.filter((t) => t.status === 'changed').length;
  const versions = readVersionIndex(dir, relPath);
  return {
    conversationId,
    relPath,
    absolutePath,
    name: path.basename(relPath),
    kind,
    size: st.size,
    mtimeMs: Math.floor(st.mtimeMs),
    metadata,
    ...(urlPayload ? { urlPayload } : {}),
    commentCount: openThreads.length,
    changedCommentCount: changedCount,
    versionCount: Math.max(versions.length, metadata.version > 0 ? 1 : 0),
    ...(readOnly ? { readOnly: true } : {}),
  };
}

function listDirSnapshots(
  dir: string,
  conversationId: string,
  readOnly: boolean
): ArtifactSnapshot[] {
  if (!existsSync(dir)) return [];
  const metaMap = readArtifactMetaMap(dir);
  const threadsMap = readArtifactThreadsMap(dir);
  const files = walkArtifactFiles(dir);
  const snapshots: ArtifactSnapshot[] = [];
  for (const relPath of files) {
    const meta = metaMap[relPath];
    if (isScratchArtifactPath(relPath) && meta?.userFacing !== true) continue;
    const snap = buildSingleSnapshot(dir, relPath, conversationId, metaMap, threadsMap, readOnly);
    if (snap) snapshots.push(snap);
  }
  return snapshots;
}

export function listArtifactSnapshots(
  agentDataDir: string,
  conversationId: string
): ArtifactSnapshot[] {
  const dir = artifactSessionDir(agentDataDir, conversationId);
  if (!dir) return [];
  const own = listDirSnapshots(dir, conversationId, false);
  const parentRef = readParentArtifactRef(dir);
  if (!parentRef) {
    return own.sort((a, b) => b.mtimeMs - a.mtimeMs || a.relPath.localeCompare(b.relPath));
  }
  const ownPaths = new Set(own.map((item) => item.relPath));
  const parentDir = artifactSessionDir(agentDataDir, parentRef.sourceConversationId);
  const inherited = parentDir
    ? listDirSnapshots(parentDir, conversationId, true).filter(
        (item) => !ownPaths.has(item.relPath)
      )
    : [];
  return [...own, ...inherited].sort(
    (a, b) => b.mtimeMs - a.mtimeMs || a.relPath.localeCompare(b.relPath)
  );
}

export interface WriteArtifactInput {
  agentDataDir: string;
  conversationId: string;
  relPath: string;
  content: string;
  title?: string;
  summary?: string;
  userFacing?: boolean;
  requestFeedback?: boolean;
  source?: ArtifactVersionSummary['source'];
  versionNote?: string;
}

/** 产物内容更新后，顺带重定位该 HTML 产物上挂着的源码偏移评论锚点 */
function reconcileHtmlThreadsOnWrite(dir: string, relPath: string, html: string): void {
  if (classifyArtifactKind(relPath) !== 'html') return;
  const map = readArtifactThreadsMap(dir);
  const threads = map[relPath];
  if (!threads || threads.length === 0) return;
  let mutated = false;
  for (const thread of threads) {
    if (thread.selection.kind !== 'html_element') continue;
    const res = reconcileHtmlElementOffset(html, {
      tagName: thread.selection.tagName,
      sourceOffset: thread.selection.sourceOffset,
      quote: thread.selection.quote,
    });
    if (res.found) {
      if (
        thread.selection.sourceOffset !== res.sourceOffset ||
        thread.selection.sourceLine !== res.sourceLine ||
        thread.selection.missing
      ) {
        thread.selection = {
          ...thread.selection,
          sourceOffset: res.sourceOffset,
          sourceLine: res.sourceLine,
          missing: undefined,
        };
        mutated = true;
      }
    } else if (!thread.selection.missing) {
      thread.selection = { ...thread.selection, missing: true };
      mutated = true;
    }
  }
  if (mutated) writeArtifactThreadsMap(dir, map);
}

export function writeArtifact(input: WriteArtifactInput): ArtifactSnapshot {
  const resolved = resolveArtifactFilePath(input.agentDataDir, input.conversationId, input.relPath);
  if (!resolved) {
    throw new Error(`Invalid artifact path: "${input.relPath}"`);
  }
  mkdirSync(path.dirname(resolved.absolutePath), { recursive: true });
  const metaMap = readArtifactMetaMap(resolved.dir);
  const prev = metaMap[resolved.relPath];
  // 若文件已由 apply_patch 等工具创建但尚无 v1 快照，先补录改动前版本为 v1
  if (!prev && existsSync(resolved.absolutePath)) {
    try {
      const priorBytes = readFileSync(resolved.absolutePath);
      recordVersionSnapshot(resolved.dir, resolved.relPath, 1, priorBytes, 'agent', 'Initial file');
    } catch {}
  }
  writeFileAtomic(resolved.absolutePath, input.content);
  const now = Date.now();
  const existingVersions = readVersionIndex(resolved.dir, resolved.relPath);
  const maxRecorded = existingVersions.at(-1)?.version ?? 0;
  const nextVersion = Math.max(prev ? prev.version + 1 : 1, maxRecorded + 1);
  recordVersionSnapshot(
    resolved.dir,
    resolved.relPath,
    nextVersion,
    input.content,
    input.source ?? 'agent',
    input.versionNote
  );
  const wasReviewed =
    prev?.reviewState === 'reviewed' || prev?.approvalStatus === 'changes_requested';
  const requestFeedback = input.requestFeedback ?? prev?.requestFeedback ?? false;
  const nextMeta: ArtifactMetadata = {
    ...(input.title !== undefined
      ? input.title.trim()
        ? { title: input.title.trim() }
        : {}
      : prev?.title
        ? { title: prev.title }
        : {}),
    summary: input.summary !== undefined ? input.summary.trim() : (prev?.summary ?? ''),
    userFacing: input.userFacing ?? prev?.userFacing ?? true,
    requestFeedback,
    version: nextVersion,
    createdAt: prev?.createdAt ?? now,
    updatedAt: now,
    reviewState: requestFeedback
      ? 'pending_review'
      : wasReviewed
        ? 'modified'
        : (prev?.reviewState ?? 'none'),
    ...(requestFeedback
      ? { approvalStatus: 'pending' as const }
      : wasReviewed
        ? {}
        : prev?.approvalStatus
          ? { approvalStatus: prev.approvalStatus }
          : {}),
  };
  metaMap[resolved.relPath] = nextMeta;
  writeArtifactMetaMap(resolved.dir, metaMap);
  reconcileHtmlThreadsOnWrite(resolved.dir, resolved.relPath, input.content);
  const found = buildSingleSnapshot(
    resolved.dir,
    resolved.relPath,
    input.conversationId,
    metaMap,
    readArtifactThreadsMap(resolved.dir),
    false
  );
  if (!found) {
    throw new Error(`Failed to snapshot written artifact: ${resolved.relPath}`);
  }
  return found;
}

export function listArtifactVersions(
  agentDataDir: string,
  conversationId: string,
  rawRelPath: string
): ArtifactVersionSummary[] {
  const resolved = resolveArtifactFilePath(agentDataDir, conversationId, rawRelPath);
  if (!resolved) return [];
  const list = readVersionIndex(resolved.dir, resolved.relPath);
  if (list.length > 0) return list;
  const fallbackFromFile = (filePath: string): ArtifactVersionSummary[] => {
    try {
      const st = statSync(filePath);
      return [
        {
          version: 1,
          size: st.size,
          createdAt: Math.floor(st.mtimeMs),
          source: 'agent',
        },
      ];
    } catch {
      return [];
    }
  };
  if (existsSync(resolved.absolutePath)) {
    return fallbackFromFile(resolved.absolutePath);
  }
  const parentRef = readParentArtifactRef(resolved.dir);
  if (parentRef) {
    const parentResolved = resolveArtifactFilePath(
      agentDataDir,
      parentRef.sourceConversationId,
      resolved.relPath
    );
    if (parentResolved) {
      const parentList = readVersionIndex(parentResolved.dir, parentResolved.relPath);
      if (parentList.length > 0) return parentList;
      if (existsSync(parentResolved.absolutePath))
        return fallbackFromFile(parentResolved.absolutePath);
    }
  }
  return [];
}

export function restoreArtifactVersion(
  agentDataDir: string,
  conversationId: string,
  rawRelPath: string,
  targetVersion: number
): ArtifactSnapshot | null {
  const resolved = resolveArtifactFilePath(agentDataDir, conversationId, rawRelPath);
  if (!resolved || !Number.isInteger(targetVersion) || targetVersion < 1) return null;
  const snapPath = versionContentPath(resolved.dir, resolved.relPath, targetVersion);
  if (!existsSync(snapPath)) return null;
  const content = readFileSync(snapPath, 'utf8');
  return writeArtifact({
    agentDataDir,
    conversationId,
    relPath: resolved.relPath,
    content,
    source: 'restore',
    versionNote: `Restored from v${targetVersion}`,
  });
}

export function deleteArtifact(
  agentDataDir: string,
  conversationId: string,
  rawRelPath: string
): boolean {
  const resolved = resolveArtifactFilePath(agentDataDir, conversationId, rawRelPath);
  if (!resolved) return false;
  const existed = existsSync(resolved.absolutePath);
  if (existed) rmSync(resolved.absolutePath, { force: true });
  const metaMap = readArtifactMetaMap(resolved.dir);
  if (resolved.relPath in metaMap) {
    delete metaMap[resolved.relPath];
    writeArtifactMetaMap(resolved.dir, metaMap);
  }
  const threadsMap = readArtifactThreadsMap(resolved.dir);
  if (resolved.relPath in threadsMap) {
    delete threadsMap[resolved.relPath];
    writeArtifactThreadsMap(resolved.dir, threadsMap);
  }
  try {
    rmSync(versionBucketDir(resolved.dir, resolved.relPath), { recursive: true, force: true });
  } catch {}
  return existed;
}

export function readArtifact(
  agentDataDir: string,
  conversationId: string,
  rawRelPath: string,
  requestedVersion?: number
): ArtifactReadResult {
  const relPath = normalizeArtifactRelPath(rawRelPath);
  if (!relPath) return { ok: false, error: 'Invalid artifact path' };
  const snapshots = listArtifactSnapshots(agentDataDir, conversationId);
  const snapshot = snapshots.find((item) => item.relPath === relPath);
  if (!snapshot) return { ok: false, error: 'Artifact not found' };

  let targetPath = snapshot.absolutePath;
  let resolvedVersion = snapshot.metadata.version;
  if (
    requestedVersion !== undefined &&
    Number.isInteger(requestedVersion) &&
    requestedVersion >= 1 &&
    requestedVersion !== snapshot.metadata.version
  ) {
    const ownerDir = path.dirname(snapshot.absolutePath);
    const rootDir = snapshot.readOnly
      ? path.resolve(
          ownerDir,
          ...relPath
            .split('/')
            .slice(0, -1)
            .map(() => '..')
        )
      : (artifactSessionDir(agentDataDir, conversationId) ?? ownerDir);
    const vPath = versionContentPath(rootDir, relPath, requestedVersion);
    if (!existsSync(vPath)) {
      return { ok: false, error: `Version v${requestedVersion} not found` };
    }
    targetPath = vPath;
    resolvedVersion = requestedVersion;
  }

  let size: number;
  try {
    size = statSync(targetPath).size;
  } catch {
    return { ok: false, error: 'Artifact file unreadable' };
  }
  const binary = isBinaryArtifactKind(snapshot.kind);
  const maxBytes = binary ? ARTIFACT_MAX_BINARY_BYTES : ARTIFACT_MAX_TEXT_BYTES;
  if (size > maxBytes) {
    if (binary) {
      return {
        ok: false,
        error: `Artifact exceeds preview size limit (${Math.round(maxBytes / 1024 / 1024)} MB)`,
      };
    }
    const buf = readFileSync(targetPath);
    return {
      ok: true,
      snapshot,
      version: resolvedVersion,
      encoding: 'utf8',
      content: buf.subarray(0, maxBytes).toString('utf8'),
      truncated: true,
    };
  }
  try {
    if (binary) {
      const base64 = readFileSync(targetPath).toString('base64');
      const mime = artifactMimeType(snapshot.relPath);
      return {
        ok: true,
        snapshot,
        version: resolvedVersion,
        encoding: 'dataurl',
        content: `data:${mime};base64,${base64}`,
      };
    }
    const content = readFileSync(targetPath, 'utf8');
    return { ok: true, snapshot, version: resolvedVersion, encoding: 'utf8', content };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : 'Failed to read artifact',
    };
  }
}

export function listCommentThreads(
  agentDataDir: string,
  conversationId: string,
  rawRelPath?: string,
  includeResolved = true
): ArtifactCommentThread[] {
  const dir = artifactSessionDir(agentDataDir, conversationId);
  if (!dir) return [];
  const map = readArtifactThreadsMap(dir);
  let threads: ArtifactCommentThread[];
  if (rawRelPath !== undefined) {
    const relPath = normalizeArtifactRelPath(rawRelPath);
    if (!relPath) return [];
    threads = map[relPath] ?? [];
  } else {
    threads = Object.values(map).flat();
  }
  return includeResolved ? threads : threads.filter((t) => t.status !== 'resolved');
}

export function createCommentThread(params: {
  agentDataDir: string;
  conversationId: string;
  relPath: string;
  body: string;
  selection: ArtifactSelection;
  approvalStatus?: ArtifactApprovalStatus;
}): ArtifactCommentThread | null {
  const resolved = resolveArtifactFilePath(
    params.agentDataDir,
    params.conversationId,
    params.relPath
  );
  if (!resolved || !existsSync(resolved.absolutePath)) return null;
  const selection = parseArtifactSelection(params.selection);
  const body = params.body.trim();
  if (!selection || !body) return null;
  const metaMap = readArtifactMetaMap(resolved.dir);
  const headVersion = metaMap[resolved.relPath]?.version ?? 1;
  const map = readArtifactThreadsMap(resolved.dir);
  const list = map[resolved.relPath] ?? [];
  const now = Date.now();
  const reply: ArtifactCommentReply = {
    id: `msg_${randomUUID().slice(0, 12)}`,
    author: 'user',
    body,
    createdAt: now,
  };
  const thread: ArtifactCommentThread = {
    id: `thr_${randomUUID().slice(0, 12)}`,
    relPath: resolved.relPath,
    selection,
    status: 'draft',
    ...(params.approvalStatus ? { approvalStatus: params.approvalStatus } : {}),
    version: headVersion,
    replies: [reply],
    createdAt: now,
    updatedAt: now,
  };
  list.push(thread);
  map[resolved.relPath] = list;
  writeArtifactThreadsMap(resolved.dir, map);
  return thread;
}

export function replyCommentThread(params: {
  agentDataDir: string;
  conversationId: string;
  relPath: string;
  threadId: string;
  author: 'user' | 'agent';
  body: string;
}): ArtifactCommentThread | null {
  const resolved = resolveArtifactFilePath(
    params.agentDataDir,
    params.conversationId,
    params.relPath
  );
  const body = params.body.trim();
  if (!resolved || !body) return null;
  const map = readArtifactThreadsMap(resolved.dir);
  const list = map[resolved.relPath];
  const thread = list?.find((item) => item.id === params.threadId);
  if (!thread) return null;
  const now = Date.now();
  thread.replies.push({
    id: `msg_${randomUUID().slice(0, 12)}`,
    author: params.author,
    body,
    createdAt: now,
  });
  if (params.author === 'user' && (thread.status === 'changed' || thread.status === 'resolved')) {
    thread.status = 'draft';
    thread.resolvedAt = undefined;
  }
  thread.updatedAt = now;
  writeArtifactThreadsMap(resolved.dir, map);
  return thread;
}

/** Agent 只能标「已改待验收（changed）」，最终 resolve 权归用户 */
export function markCommentThreadChanged(params: {
  agentDataDir: string;
  conversationId: string;
  relPath: string;
  threadId: string;
  note?: string;
}): ArtifactCommentThread | null {
  const resolved = resolveArtifactFilePath(
    params.agentDataDir,
    params.conversationId,
    params.relPath
  );
  if (!resolved) return null;
  const map = readArtifactThreadsMap(resolved.dir);
  const thread = map[resolved.relPath]?.find((item) => item.id === params.threadId);
  if (!thread || thread.status === 'resolved') return null;
  const headVersion = readArtifactMetaMap(resolved.dir)[resolved.relPath]?.version ?? 1;
  const now = Date.now();
  if (params.note?.trim()) {
    thread.replies.push({
      id: `msg_${randomUUID().slice(0, 12)}`,
      author: 'agent',
      body: params.note.trim(),
      createdAt: now,
    });
  }
  thread.status = 'changed';
  thread.afterVersion = headVersion;
  thread.updatedAt = now;
  writeArtifactThreadsMap(resolved.dir, map);
  return thread;
}

export function setCommentThreadResolved(params: {
  agentDataDir: string;
  conversationId: string;
  relPath: string;
  threadId: string;
  resolved: boolean;
}): ArtifactCommentThread | null {
  const target = resolveArtifactFilePath(
    params.agentDataDir,
    params.conversationId,
    params.relPath
  );
  if (!target) return null;
  const map = readArtifactThreadsMap(target.dir);
  const thread = map[target.relPath]?.find((item) => item.id === params.threadId);
  if (!thread) return null;
  const now = Date.now();
  thread.status = params.resolved ? 'resolved' : 'draft';
  thread.resolvedAt = params.resolved ? now : undefined;
  thread.updatedAt = now;
  writeArtifactThreadsMap(target.dir, map);
  return thread;
}

export function deleteCommentThread(
  agentDataDir: string,
  conversationId: string,
  rawRelPath: string,
  threadId: string
): boolean {
  const resolved = resolveArtifactFilePath(agentDataDir, conversationId, rawRelPath);
  if (!resolved) return false;
  const map = readArtifactThreadsMap(resolved.dir);
  const list = map[resolved.relPath];
  if (!list) return false;
  const next = list.filter((item) => item.id !== threadId);
  if (next.length === list.length) return false;
  if (next.length === 0) delete map[resolved.relPath];
  else map[resolved.relPath] = next;
  writeArtifactThreadsMap(resolved.dir, map);
  return true;
}

export function updateArtifactReviewState(params: {
  agentDataDir: string;
  conversationId: string;
  relPath: string;
  approvalStatus: ArtifactApprovalStatus;
  submitDraftThreads?: boolean;
}): { snapshot: ArtifactSnapshot | null; submittedThreads: ArtifactCommentThread[] } {
  const resolved = resolveArtifactFilePath(
    params.agentDataDir,
    params.conversationId,
    params.relPath
  );
  if (!resolved || !existsSync(resolved.absolutePath))
    return { snapshot: null, submittedThreads: [] };
  const metaMap = readArtifactMetaMap(resolved.dir);
  const headVersion = metaMap[resolved.relPath]?.version ?? 1;
  const threadsMap = readArtifactThreadsMap(resolved.dir);
  const submittedThreads: ArtifactCommentThread[] = [];
  if (params.submitDraftThreads) {
    const list = threadsMap[resolved.relPath] ?? [];
    const now = Date.now();
    for (const thread of list) {
      if (thread.status === 'draft') {
        thread.status = 'waiting';
        thread.beforeVersion = headVersion;
        thread.approvalStatus = params.approvalStatus;
        thread.updatedAt = now;
        submittedThreads.push(thread);
      }
    }
    if (submittedThreads.length > 0) {
      threadsMap[resolved.relPath] = list;
      writeArtifactThreadsMap(resolved.dir, threadsMap);
    }
  }
  const prev = metaMap[resolved.relPath] ?? defaultMetadata(Date.now());
  metaMap[resolved.relPath] = {
    ...prev,
    approvalStatus: params.approvalStatus,
    reviewState: 'reviewed',
    updatedAt: Date.now(),
  };
  writeArtifactMetaMap(resolved.dir, metaMap);
  const snapshot =
    listArtifactSnapshots(params.agentDataDir, params.conversationId).find(
      (item) => item.relPath === resolved.relPath
    ) ?? null;
  return { snapshot, submittedThreads };
}

export function removeConversationArtifactDir(agentDataDir: string, conversationId: string): void {
  const dir = artifactSessionDir(agentDataDir, conversationId);
  if (!dir || !existsSync(dir)) return;
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {}
}

export function forkArtifactDir(
  agentDataDir: string,
  sourceConversationId: string,
  targetConversationId: string,
  options?: { maxCopyBytes?: number; readOnlyOnly?: boolean }
): { mode: 'empty' | 'copied' | 'referenced'; fileCount: number } {
  const srcDir = artifactSessionDir(agentDataDir, sourceConversationId);
  const dstDir = artifactSessionDir(agentDataDir, targetConversationId);
  if (!srcDir || !dstDir || !existsSync(srcDir)) return { mode: 'empty', fileCount: 0 };
  const files = walkArtifactFiles(srcDir);
  if (files.length === 0) {
    const srcRef = readParentArtifactRef(srcDir);
    if (srcRef) {
      setParentArtifactRef(agentDataDir, targetConversationId, srcRef.sourceConversationId);
      return { mode: 'referenced', fileCount: 0 };
    }
    return { mode: 'empty', fileCount: 0 };
  }
  if (options?.readOnlyOnly) {
    setParentArtifactRef(agentDataDir, targetConversationId, sourceConversationId);
    return { mode: 'referenced', fileCount: files.length };
  }
  const cap = options?.maxCopyBytes ?? ARTIFACT_FORK_COPY_CAP_BYTES;
  let totalBytes = 0;
  for (const rel of files) {
    try {
      totalBytes += statSync(path.join(srcDir, rel)).size;
    } catch {}
  }
  if (totalBytes > cap) {
    setParentArtifactRef(agentDataDir, targetConversationId, sourceConversationId);
    return { mode: 'referenced', fileCount: files.length };
  }
  mkdirSync(dstDir, { recursive: true });
  for (const rel of files) {
    const dest = path.join(dstDir, rel);
    mkdirSync(path.dirname(dest), { recursive: true });
    copyFileSync(path.join(srcDir, rel), dest);
    const srcBucket = versionBucketDir(srcDir, rel);
    if (existsSync(srcBucket) && !isSymlinkPath(srcBucket)) {
      const dstBucket = versionBucketDir(dstDir, rel);
      mkdirSync(dstBucket, { recursive: true });
      for (const entry of readdirSync(srcBucket)) {
        const srcEntry = path.join(srcBucket, entry);
        try {
          if (!lstatSync(srcEntry).isFile()) continue;
          copyFileSync(srcEntry, path.join(dstBucket, entry));
        } catch {}
      }
    }
  }
  const metaMap = readArtifactMetaMap(srcDir);
  if (Object.keys(metaMap).length > 0) {
    writeArtifactMetaMap(dstDir, metaMap);
  }
  const threadsMap = readArtifactThreadsMap(srcDir);
  if (Object.keys(threadsMap).length > 0) {
    writeArtifactThreadsMap(dstDir, threadsMap);
  }
  return { mode: 'copied', fileCount: files.length };
}
