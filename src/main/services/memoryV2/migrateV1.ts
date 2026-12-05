import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import {
  type MemoryV2CleanupModelsResult,
  type MemoryV2DiffOp,
  type MemoryV2MigrationProgress,
  type MemoryV2MigrationResult,
  type MemoryV2MigrationStatus,
  normalizeMemoryRelPath,
  slugifyTopic,
  spaceIdToSubdir,
} from '@shared/memory/v2';
import type Database from 'better-sqlite3';
import { type Complete, looseParse } from '../memory/distill';
import { parseStage2Response } from './dream';
import type { MemoryV2Store } from './store';

let BetterSqlite3: typeof Database | undefined;
function loadBetterSqlite3(): typeof Database {
  BetterSqlite3 ??= createRequire(import.meta.url)('better-sqlite3') as typeof Database;
  return BetterSqlite3;
}

/**
 * v1 SQLite (`memory/memory.db`) → v2 Markdown 语义目录无损备份迁移引擎。
 *
 * 原则：
 * 1. 永远先复制备份 `memory.v1.backup.db`（已有备份绝不覆盖），原库只读打开；
 * 2. 只迁 `is_latest = 1 AND lifecycle_state = 'active'`，彻底甩掉 1.1 万碎片实体、向量 BLOB 与过期历史；
 * 3. 支持「智能浓缩迁移（LLM 去噪合并冲突）」与「离线快速导出（零 LLM 规则分组）」双模式；
 * 4. 迁移结果记录到 `memory_diffs`，支持审阅与一键回退。
 */

export interface V1MemoryRow {
  id: string;
  title: string;
  content: string;
  unit_type: string;
  importance: number;
  space_id: string;
  created_at: string;
  updated_at: string;
  hit_count: number;
}

export const MIGRATE_MAX_ROWS_PER_SPACE = 120;
export const MIGRATE_LLM_BATCH_SIZE = 60;
export const MIGRATE_MAX_DOCS_PER_SPACE = 20;
export const MIGRATE_SPACE_CONCURRENCY = 4;
export const MIGRATE_DETERMINISTIC_AGGREGATE_THRESHOLD = 20;
const MIGRATE_ROW_CONTENT_CLIP_CHARS = 420;
const MIGRATE_STALE_PRUNE_DAYS = 30;

const MIGRATE_SYSTEM_PROMPT = `You are migrating legacy flat AI memory records into a clean, compact Markdown memory directory.

Input: A batch of legacy memories from ONE memory space, ordered oldest -> newest.
Tasks:
1. Drop obvious noise, one-off debugging chatter, and redundant duplicates.
2. When a newer memory supersedes an older one, KEEP ONLY THE LATEST TRUTH.
3. Group related items into clean, focused Markdown files:
   - profile.md (for global user identity / standing communication rules)
   - preferences/<slug>.md (standing user/tooling preferences)
   - decisions/<slug>.md (architecture / product decisions + why)
   - experiences/<slug>.md (reusable troubleshooting / lessons / procedures)
   - context.md (project / background facts)
4. Preserve exact commands, paths, and concrete constraints verbatim.
5. Provide 4-6 bilingual (Chinese + English) search keywords per file.
6. Write in the primary language of the source memories.

Return ONLY JSON:
{
  "summary": "1 sentence migration summary",
  "operations": [
    {
      "op": "upsert",
      "path": "decisions/example.md",
      "title": "Short title",
      "abstract": "One-line summary (max 120 chars)",
      "keywords": ["kw1", "kw2"],
      "body": "Clean consolidated markdown body"
    }
  ]
}`;

const V1_BACKUP_NAME = 'memory.v1.backup.db';
const LEGACY_MODEL_DIRS = ['models', 'chat-models'] as const;

function v1DbPath(memoryRoot: string): string {
  return path.join(memoryRoot, 'memory.db');
}

function v1BackupPath(memoryRoot: string): string {
  return path.join(memoryRoot, V1_BACKUP_NAME);
}

function sumDirectoryBytes(dirPath: string): number {
  let total = 0;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    const full = path.join(dirPath, entry.name);
    try {
      const stat = fs.lstatSync(full);
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) total += sumDirectoryBytes(full);
      else if (stat.isFile()) total += stat.size;
    } catch {}
  }
  return total;
}

function scanDirEntries(dirPath: string): { count: number; bytes: number } {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(dirPath);
  } catch {
    return { count: 0, bytes: 0 };
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) return { count: 0, bytes: 0 };
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return { count: 0, bytes: 0 };
  }
  let count = 0;
  let bytes = 0;
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const full = path.join(dirPath, entry.name);
    try {
      const st = fs.lstatSync(full);
      if (st.isSymbolicLink()) continue;
      const size = st.isDirectory() ? sumDirectoryBytes(full) : st.isFile() ? st.size : 0;
      if (size > 0 || st.isDirectory()) {
        count += 1;
        bytes += size;
      }
    } catch {}
  }
  return { count, bytes };
}

function legacyCleanupTargets(memoryRoot: string, gpuBackendsDir?: string): string[] {
  const root = path.resolve(memoryRoot);
  const targets: string[] = [];
  for (const sub of LEGACY_MODEL_DIRS) {
    const target = path.resolve(root, sub);
    if (target.startsWith(`${root}${path.sep}`)) targets.push(target);
  }
  if (gpuBackendsDir && path.basename(path.resolve(gpuBackendsDir)) === 'llama-gpu-backends') {
    targets.push(path.resolve(gpuBackendsDir));
  }
  return targets;
}

/** 扫描旧版 v1 遗留的离线模型（`<memoryRoot>/models`、`chat-models`）与 `llama-gpu-backends` 体积与数量 */
export function inspectLegacyV1Models(
  memoryRoot: string,
  gpuBackendsDir?: string
): { count: number; bytes: number } {
  let count = 0;
  let bytes = 0;
  for (const target of legacyCleanupTargets(memoryRoot, gpuBackendsDir)) {
    const s = scanDirEntries(target);
    count += s.count;
    bytes += s.bytes;
  }
  return { count, bytes };
}

/**
 * 仅删除旧版 v1 离线模型目录（`<memoryRoot>/models`、`chat-models`）与按需下载的 `llama-gpu-backends`，
 * 严守边界：绝不碰 `v2/`、`memory.db` 或 `memory.v1.backup.db`。
 */
export function cleanupLegacyV1Models(
  memoryRoot: string,
  gpuBackendsDir?: string
): MemoryV2CleanupModelsResult {
  const before = inspectLegacyV1Models(memoryRoot, gpuBackendsDir);
  if (before.count === 0 && before.bytes === 0) {
    return { ok: true, removedCount: 0, freedBytes: 0 };
  }
  try {
    for (const target of legacyCleanupTargets(memoryRoot, gpuBackendsDir)) {
      if (!fs.existsSync(target)) continue;
      const stat = fs.lstatSync(target);
      if (stat.isSymbolicLink()) continue;
      fs.rmSync(target, { recursive: true, force: true });
    }
    return { ok: true, removedCount: before.count, freedBytes: before.bytes };
  } catch (error) {
    return {
      ok: false,
      removedCount: 0,
      freedBytes: 0,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

function readV1ActiveRows(dbPath: string): V1MemoryRow[] {
  if (!fs.existsSync(dbPath)) return [];
  const DatabaseCtor = loadBetterSqlite3();
  const db = new DatabaseCtor(dbPath, { readonly: true, fileMustExist: true });
  try {
    const hasTable = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'memories'")
      .get();
    if (!hasTable) return [];
    const cols = new Set(
      (db.prepare('PRAGMA table_info(memories)').all() as { name: string }[]).map((c) => c.name)
    );
    const hitCol = cols.has('hit_count') ? 'hit_count' : '0 AS hit_count';
    return db
      .prepare(
        `SELECT id, title, content, unit_type, importance, space_id, created_at, updated_at, ${hitCol}
         FROM memories
         WHERE is_latest = 1 AND lifecycle_state = 'active'
         ORDER BY space_id ASC, updated_at ASC, id ASC`
      )
      .all() as V1MemoryRow[];
  } catch {
    return [];
  } finally {
    db.close();
  }
}

export function getV1MigrationStatus(
  memoryRoot: string,
  store: MemoryV2Store,
  gpuBackendsDir?: string
): MemoryV2MigrationStatus {
  const dbPath = v1DbPath(memoryRoot);
  const backup = v1BackupPath(memoryRoot);
  const migratedAt = store.getMeta('v1_migrated_at');
  const legacyModels = inspectLegacyV1Models(memoryRoot, gpuBackendsDir);
  if (!fs.existsSync(dbPath)) {
    return {
      hasV1Db: false,
      v1ActiveCount: 0,
      v1SpaceCount: 0,
      migrated: Boolean(migratedAt),
      migratedAt,
      backupPath: fs.existsSync(backup) ? backup : null,
      legacyModelCount: legacyModels.count,
      legacyModelBytes: legacyModels.bytes,
    };
  }
  const rows = readV1ActiveRows(dbPath);
  const spaces = new Set(rows.map((r) => r.space_id).filter((s) => Boolean(spaceIdToSubdir(s))));
  return {
    hasV1Db: rows.length > 0,
    v1ActiveCount: rows.length,
    v1SpaceCount: spaces.size,
    migrated: Boolean(migratedAt),
    migratedAt,
    backupPath: fs.existsSync(backup) ? backup : null,
    legacyModelCount: legacyModels.count,
    legacyModelBytes: legacyModels.bytes,
  };
}

/**
 * 防覆盖路径避让：如果用户在升级后、迁移前已在 v2 新建了同名文件（如 profile.md / context.md），
 * 绝不覆盖新版内容，自动归入 `migrated/` 隔离路径并保证唯一且合法（1–3 级）。
 */
export function resolveNonCollidingMigrationPath(
  desiredRelPath: string,
  preExistingPaths: ReadonlySet<string>,
  usedThisRun: Set<string>
): string {
  const norm = normalizeMemoryRelPath(desiredRelPath) ?? 'migrated/note.md';
  if (!preExistingPaths.has(norm) && !usedThisRun.has(norm)) {
    usedThisRun.add(norm);
    return norm;
  }

  const segs = norm.split('/');
  const fileName = segs[segs.length - 1].replace(/\.md$/i, '');
  // 保持不超过 3 级路径：根目录文件 -> migrated/<stem>-v1.md；子目录文件 -> migrated/<top>/<stem>-v1.md
  const prefix = segs.length === 1 ? 'migrated' : `migrated/${segs[0]}`;
  let candidate = `${prefix}/${fileName}-v1.md`;
  let seq = 2;
  while (preExistingPaths.has(candidate) || usedThisRun.has(candidate)) {
    candidate = `${prefix}/${fileName}-v1-${seq++}.md`;
  }
  const safe = normalizeMemoryRelPath(candidate) ?? `migrated/note-${Date.now()}.md`;
  usedThisRun.add(safe);
  return safe;
}

function normalizeFingerprintKey(row: V1MemoryRow): string {
  const base = `${row.unit_type}:${row.title || row.content.slice(0, 80)}`;
  return base
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '')
    .slice(0, 96);
}

/**
 * 千条级大规模迁移本地信号精选与去重（零 LLM、毫秒级）：
 * 1. 按归一化标题指纹去重（保留更高命中 / 更新时间更晚的记录）；
 * 2. 超 25 条的空间自动剔除 >30 天零命中的临时 event / plan 噪音；
 * 3. 超出单空间上限（默认 120 条）时按综合信号分排序取 Top N（曾被召回命中 > 偏好 > 决策/流程 > 近期高重要度），
 *    再按 updated_at ASC 排回时序以便新结论覆盖旧结论（原始全量记录仍保留在 memory.v1.backup.db 零丢失）。
 */
export function selectHighSignalV1Rows(
  rows: readonly V1MemoryRow[],
  maxPerSpace = MIGRATE_MAX_ROWS_PER_SPACE,
  nowMs = Date.now()
): V1MemoryRow[] {
  if (rows.length === 0) return [];

  // 1. 本地指纹去重：相同主题只留命中最高/最新的一条
  const deduped = new Map<string, V1MemoryRow>();
  for (const row of rows) {
    const key = normalizeFingerprintKey(row) || row.id;
    const prev = deduped.get(key);
    if (!prev) {
      deduped.set(key, row);
      continue;
    }
    const better =
      row.hit_count > prev.hit_count ||
      (row.hit_count === prev.hit_count && row.updated_at > prev.updated_at);
    if (better) deduped.set(key, row);
  }

  let pool = [...deduped.values()];

  // 2. 较大空间剔除 >30 天从未命中的临时 event / plan
  const staleCutoffMs = nowMs - MIGRATE_STALE_PRUNE_DAYS * 86_400_000;
  if (pool.length > 25) {
    const filtered = pool.filter((r) => {
      if (r.hit_count > 0) return true;
      if (r.unit_type !== 'event' && r.unit_type !== 'plan') return true;
      const ms = Date.parse(r.updated_at || r.created_at);
      return Number.isFinite(ms) && ms >= staleCutoffMs;
    });
    if (filtered.length > 0) pool = filtered;
  }

  // 3. 超额空间按综合信号分取 Top maxPerSpace
  if (pool.length > maxPerSpace) {
    const scoreOf = (r: V1MemoryRow): number => {
      let s = (Number.isFinite(r.importance) ? r.importance : 0.5) * 30;
      if (r.hit_count > 0) s += 100 + Math.min(60, r.hit_count * 6);
      if (r.unit_type === 'preference') s += 60;
      else if (r.unit_type === 'decision' || r.unit_type === 'procedure') s += 25;
      else if (r.unit_type === 'learning') s += 18;
      else if (r.unit_type === 'event' || r.unit_type === 'plan') s -= 15;

      const ms = Date.parse(r.updated_at || r.created_at);
      if (Number.isFinite(ms)) {
        const ageDays = Math.max(0, (nowMs - ms) / 86_400_000);
        if (ageDays <= 30) s += 22;
        else if (ageDays <= 90) s += 10;
      }
      return s;
    };

    pool = pool
      .map((row) => ({ row, score: scoreOf(row) }))
      .sort(
        (a, b) =>
          b.score - a.score ||
          b.row.hit_count - a.row.hit_count ||
          b.row.updated_at.localeCompare(a.row.updated_at)
      )
      .slice(0, maxPerSpace)
      .map((x) => x.row);
  }

  // 按时间正序排回，让后续结论自然覆盖早期结论
  return pool.sort((a, b) => a.updated_at.localeCompare(b.updated_at));
}

function unitTypeToRelPath(
  row: V1MemoryRow,
  preExistingPaths: ReadonlySet<string>,
  usedSlugs: Set<string>
): string {
  const baseSlug = slugifyTopic(row.title || row.content.slice(0, 32), 'note');
  const dir =
    row.unit_type === 'preference'
      ? 'preferences'
      : row.unit_type === 'decision'
        ? 'decisions'
        : row.unit_type === 'procedure' || row.unit_type === 'learning'
          ? 'experiences'
          : row.unit_type === 'context'
            ? 'preferences'
            : 'experiences';

  return resolveNonCollidingMigrationPath(`${dir}/${baseSlug}.md`, preExistingPaths, usedSlugs);
}

/**
 * 确定性离线导出：
 * - 小空间（≤20 条）：按条独立生成干净 Markdown；
 * - 大空间（>20 条）：先做信号精选并按 4 大主题聚合成整洁分节档案（最多 4 篇），彻底避免生成数千碎文件；
 * - 全程经过防覆盖避让，绝不覆盖已有 v2 文档。
 */
function migrateSpaceDeterministic(
  store: MemoryV2Store,
  spaceId: string,
  rows: readonly V1MemoryRow[],
  preExistingPaths: ReadonlySet<string>
): MemoryV2DiffOp[] {
  const usedSlugs = new Set<string>();
  const ops: MemoryV2DiffOp[] = [];

  if (rows.length <= MIGRATE_DETERMINISTIC_AGGREGATE_THRESHOLD) {
    for (const row of rows) {
      const relPath = unitTypeToRelPath(row, preExistingPaths, usedSlugs);
      const res = store.writeDoc({
        spaceId,
        relPath,
        title: row.title,
        body: row.content,
        source: 'migrated',
        allowResurrect: true,
        now: new Date(row.updated_at || row.created_at || Date.now()),
      });
      if (res.status === 'written') {
        ops.push({
          op: res.beforeMarkdown === null ? 'add' : 'update',
          spaceId,
          relPath: res.doc.relPath,
          title: res.doc.title,
          beforeMarkdown: res.beforeMarkdown,
          afterMarkdown: res.afterMarkdown,
          reason: `Migrated from v1 (${row.unit_type})`,
        });
      }
    }
    return ops;
  }

  // 大空间按 4 大主题聚合归档，防止 1 条 1 文件炸目录
  const selected = selectHighSignalV1Rows(rows, MIGRATE_MAX_ROWS_PER_SPACE);
  const buckets: {
    relPath: string;
    title: string;
    abstract: string;
    rows: V1MemoryRow[];
  }[] = [
    {
      relPath: 'preferences/v1-preferences.md',
      title: '历史偏好与习惯汇总（v1 迁移）',
      abstract: '从旧版记忆库聚合导出的核心偏好与工作习惯',
      rows: [],
    },
    {
      relPath: 'decisions/v1-decisions.md',
      title: '历史架构与决策汇总（v1 迁移）',
      abstract: '从旧版记忆库聚合导出的关键技术决策与约束',
      rows: [],
    },
    {
      relPath: 'experiences/v1-experiences.md',
      title: '历史经验与排障汇总（v1 迁移）',
      abstract: '从旧版记忆库聚合导出的流程、踩坑与复用经验',
      rows: [],
    },
    {
      relPath: 'context.md',
      title: '历史背景与事实汇总（v1 迁移）',
      abstract: '从旧版记忆库聚合导出的项目事实与背景信息',
      rows: [],
    },
  ];

  for (const r of selected) {
    if (r.unit_type === 'preference') buckets[0].rows.push(r);
    else if (r.unit_type === 'decision') buckets[1].rows.push(r);
    else if (r.unit_type === 'procedure' || r.unit_type === 'learning') buckets[2].rows.push(r);
    else buckets[3].rows.push(r);
  }

  for (const b of buckets) {
    if (b.rows.length === 0) continue;
    const relPath = resolveNonCollidingMigrationPath(b.relPath, preExistingPaths, usedSlugs);
    const body = b.rows
      .map((r) => {
        const dateTag = (r.updated_at || r.created_at || '').slice(0, 10);
        const hitTag = r.hit_count > 0 ? ` · 命中 ${r.hit_count} 次` : '';
        return `### ${r.title || r.unit_type} (${dateTag}${hitTag})\n${r.content.trim()}`;
      })
      .join('\n\n');
    const res = store.writeDoc({
      spaceId,
      relPath,
      title: b.title,
      abstract: `${b.abstract}（精选 ${b.rows.length} 条）`,
      body,
      source: 'migrated',
      allowResurrect: true,
    });
    if (res.status === 'written') {
      ops.push({
        op: res.beforeMarkdown === null ? 'add' : 'update',
        spaceId,
        relPath: res.doc.relPath,
        title: res.doc.title,
        beforeMarkdown: res.beforeMarkdown,
        afterMarkdown: res.afterMarkdown,
        reason: `Aggregated ${b.rows.length} v1 rows (${rows.length} total in space)`,
      });
    }
  }
  return ops;
}

/**
 * 智能浓缩迁移：
 * - 先本地精选 Top 120 高信号记录（≤2 批，每批 60 条紧凑输入）；
 * - 第 2 批自动携带第 1 批已生成文件目录，原地合并避免重复碎片；
 * - 单空间硬收敛 ≤20 篇，且严格守住 preExistingPaths 防覆盖红线。
 */
async function migrateSpaceWithLlm(
  store: MemoryV2Store,
  spaceId: string,
  rows: readonly V1MemoryRow[],
  complete: Complete,
  preExistingPaths: ReadonlySet<string>,
  onBatchProgress?: (batchProcessedRows: number, batchWrittenDocs: number) => void
): Promise<MemoryV2DiffOp[] | null> {
  const selected = selectHighSignalV1Rows(rows, MIGRATE_MAX_ROWS_PER_SPACE);
  const ops: MemoryV2DiffOp[] = [];
  const createdByThisMigration = new Map<string, { title: string; abstract: string }>();
  const usedThisRun = new Set<string>();
  const totalBatches = Math.max(1, Math.ceil(selected.length / MIGRATE_LLM_BATCH_SIZE));

  const existingNote =
    preExistingPaths.size > 0
      ? `PRE-EXISTING V2 FILES (DO NOT overwrite these paths; use distinct topic filenames):\n${[...preExistingPaths].map((p) => `- ${p}`).join('\n')}`
      : '';

  for (let i = 0; i < selected.length; i += MIGRATE_LLM_BATCH_SIZE) {
    const batchIdx = Math.floor(i / MIGRATE_LLM_BATCH_SIZE) + 1;
    const batch = selected.slice(i, i + MIGRATE_LLM_BATCH_SIZE);
    const createdCatalog =
      createdByThisMigration.size > 0
        ? `FILES ALREADY CREATED IN EARLIER BATCH (MERGE INTO THESE PATHS when topic overlaps; keep total files <= ${MIGRATE_MAX_DOCS_PER_SPACE}):\n${[
            ...createdByThisMigration.entries(),
          ]
            .map(([p, meta]) => `- ${p} | ${meta.title} | ${meta.abstract}`)
            .join('\n')}`
        : `TARGET BUDGET: Consolidate into a compact set of <= ${MIGRATE_MAX_DOCS_PER_SPACE} high-signal Markdown files.`;

    const inputText = [
      `SPACE: ${spaceId} (batch ${batchIdx}/${totalBatches} · selected ${selected.length}/${rows.length} high-signal rows)`,
      ...(existingNote ? [existingNote] : []),
      createdCatalog,
      '',
      ...batch.map((r, idx) => {
        const clipped =
          r.content.length > MIGRATE_ROW_CONTENT_CLIP_CHARS
            ? `${r.content.slice(0, MIGRATE_ROW_CONTENT_CLIP_CHARS)}…`
            : r.content;
        return `[${idx + 1}] (${r.unit_type} · updated=${r.updated_at.slice(0, 10)} · hits=${r.hit_count})\nTitle: ${r.title}\n${clipped}`;
      }),
    ].join('\n\n');

    try {
      const raw = await complete(MIGRATE_SYSTEM_PROMPT, inputText, {
        maxTokens: 2500,
        stage: 'consolidate',
      });
      if (!looseParse(raw)) return null;
      const plan = parseStage2Response(raw);
      if (!plan) return null;

      let batchWritten = 0;
      for (const op of plan.operations) {
        if (op.op !== 'upsert' || !op.body) continue;
        const normTarget = normalizeMemoryRelPath(op.path);
        const updatingOwnBatchDoc = Boolean(
          normTarget && createdByThisMigration.has(normTarget) && !preExistingPaths.has(normTarget)
        );
        // 超过单空间文件上限时，只允许原地合并更新本轮已建文件，禁止继续裂变新文件
        if (!updatingOwnBatchDoc && createdByThisMigration.size >= MIGRATE_MAX_DOCS_PER_SPACE) {
          continue;
        }
        const safePath = updatingOwnBatchDoc
          ? normTarget!
          : resolveNonCollidingMigrationPath(op.path, preExistingPaths, usedThisRun);
        const res = store.writeDoc({
          spaceId,
          relPath: safePath,
          title: op.title,
          abstract: op.abstract,
          keywords: op.keywords,
          body: op.body,
          source: 'migrated',
          allowResurrect: true,
        });
        if (res.status === 'written') {
          batchWritten += 1;
          createdByThisMigration.set(res.doc.relPath, {
            title: res.doc.title,
            abstract: res.doc.abstract,
          });
          ops.push({
            op: res.beforeMarkdown === null ? 'add' : 'update',
            spaceId,
            relPath: res.doc.relPath,
            title: res.doc.title,
            beforeMarkdown: res.beforeMarkdown,
            afterMarkdown: res.afterMarkdown,
            reason:
              safePath !== op.path
                ? `Smart-migrated from v1 SQLite (preserved existing ${op.path})`
                : 'Smart-migrated from v1 SQLite',
          });
        }
      }
      // 按原空间比例换算本批已推进的进度条行数
      const proportionalRows = Math.round(
        (batch.length / Math.max(1, selected.length)) * rows.length
      );
      onBatchProgress?.(proportionalRows, batchWritten);
    } catch {
      return null;
    }
  }

  return ops;
}

export async function migrateV1ToV2(
  memoryRoot: string,
  store: MemoryV2Store,
  opts: {
    complete?: Complete | null;
    useLlm?: boolean;
    concurrency?: number;
    onProgress?: (progress: MemoryV2MigrationProgress) => void;
  } = {}
): Promise<MemoryV2MigrationResult> {
  const dbPath = v1DbPath(memoryRoot);
  if (!fs.existsSync(dbPath)) {
    return {
      ok: false,
      error: 'Legacy v1 memory database not found.',
      sourceCount: 0,
      writtenDocs: 0,
      spacesMigrated: 0,
      usedLlm: false,
      backupCreated: false,
    };
  }

  const startedAt = new Date().toISOString();
  const wantLlm = opts.useLlm !== false && Boolean(opts.complete);
  opts.onProgress?.({
    phase: 'backup',
    useLlm: wantLlm,
    completedSpaces: 0,
    totalSpaces: 0,
    processedRows: 0,
    totalRows: 0,
    writtenDocs: 0,
    startedAt,
  });

  // 1. 永远先做只读无损备份（已有备份保留原始备份不被覆盖）
  const backup = v1BackupPath(memoryRoot);
  let backupCreated = false;
  if (!fs.existsSync(backup)) {
    fs.copyFileSync(dbPath, backup);
    backupCreated = true;
  }

  const rows = readV1ActiveRows(dbPath);
  if (rows.length === 0) {
    store.setMeta('v1_migrated_at', new Date().toISOString());
    return {
      ok: true,
      sourceCount: 0,
      writtenDocs: 0,
      spacesMigrated: 0,
      usedLlm: false,
      backupCreated,
    };
  }

  const bySpace = new Map<string, V1MemoryRow[]>();
  for (const r of rows) {
    if (!spaceIdToSubdir(r.space_id)) continue;
    const list = bySpace.get(r.space_id) ?? [];
    list.push(r);
    bySpace.set(r.space_id, list);
  }

  // 大空间优先进入并发池，缩短整体长尾耗时（LPT 调度）
  const entries = [...bySpace.entries()].sort((a, b) => b[1].length - a[1].length);
  const totalSpaces = entries.length;
  const totalRows = entries.reduce((sum, [, list]) => sum + list.length, 0);

  let usedLlm = false;
  let totalWritten = 0;
  let completedSpaces = 0;
  let completedRows = 0;
  const inflightRowsBySpace = new Map<string, number>();

  const emitProgress = (currentSpaceId?: string) => {
    let inflightRows = 0;
    for (const v of inflightRowsBySpace.values()) inflightRows += v;
    opts.onProgress?.({
      phase: completedSpaces >= totalSpaces ? 'finalizing' : 'migrating',
      useLlm: wantLlm,
      completedSpaces,
      totalSpaces,
      currentSpaceId,
      processedRows: Math.min(totalRows, completedRows + inflightRows),
      totalRows,
      writtenDocs: totalWritten,
      startedAt,
    });
  };

  emitProgress(entries[0]?.[0]);

  const workerCount = wantLlm
    ? Math.max(1, Math.min(opts.concurrency ?? MIGRATE_SPACE_CONCURRENCY, entries.length))
    : 1;
  let cursor = 0;

  const runWorker = async () => {
    while (cursor < entries.length) {
      const idx = cursor++;
      const [spaceId, spaceRows] = entries[idx];
      const preExistingPaths = new Set(store.listDocs(spaceId).map((d) => d.relPath));

      let ops: MemoryV2DiffOp[] | null = null;
      if (wantLlm && opts.complete) {
        ops = await migrateSpaceWithLlm(
          store,
          spaceId,
          spaceRows,
          opts.complete,
          preExistingPaths,
          (batchRows, batchWritten) => {
            const prevInflight = inflightRowsBySpace.get(spaceId) ?? 0;
            inflightRowsBySpace.set(spaceId, Math.min(spaceRows.length, prevInflight + batchRows));
            totalWritten += batchWritten;
            emitProgress(spaceId);
          }
        );
        if (ops) usedLlm = true;
      }

      inflightRowsBySpace.delete(spaceId);
      if (!ops) {
        ops = migrateSpaceDeterministic(store, spaceId, spaceRows, preExistingPaths);
        totalWritten += ops.length;
      }

      if (ops.length > 0) {
        store.recordDiff({
          spaceId,
          trigger: 'migration',
          summary: `Migrated ${spaceRows.length} v1 memories into ${ops.length} Markdown files`,
          operations: ops,
        });
      }

      completedSpaces += 1;
      completedRows += spaceRows.length;
      emitProgress(spaceId);
    }
  };

  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));

  store.setMeta('v1_migrated_at', new Date().toISOString());
  return {
    ok: true,
    sourceCount: rows.length,
    writtenDocs: totalWritten,
    spacesMigrated: bySpace.size,
    usedLlm,
    backupCreated,
  };
}
