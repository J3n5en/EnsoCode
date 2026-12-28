import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import type Database from 'better-sqlite3';

let BetterSqlite3: typeof Database | undefined;
function loadBetterSqlite3(): typeof Database {
  BetterSqlite3 ??= createRequire(import.meta.url)('better-sqlite3') as typeof Database;
  return BetterSqlite3;
}

/**
 * Memory v2 轻量 SQLite 索引与状态库（`<memoryV2Root>/index.db`）。
 *
 * 与 v1 的本质区别：
 * - Markdown 文件才是唯一权威源；本库只存可 50ms 无损重建的文档快照表 + 后台运行态（游标/锁/Tombstone/Diff/引用统计）；
 * - 检索由内存增量 BM25F 倒排索引完成，v6 起移除已无读者的只写 shadow table `docs_fts`，
 *   消除冗余写入与潜在重复 posting 风险，同时加速写盘与全量重建。
 * - 零 sqlite-vec、零向量 BLOB、零 KG 实体与关系表。
 */
export const MEMORY_V2_INDEX_SCHEMA_VERSION = 12;

/** v10 起会话原文落索引前脱敏；更早版本的会话 FTS 可能含密钥原文 */
const SESSION_FTS_REDACTED_SINCE_VERSION = 10;

export function openMemoryV2IndexDb(dbPath: string): Database.Database {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const DatabaseCtor = loadBetterSqlite3();
  const db = new DatabaseCtor(dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');
  db.pragma('temp_store = MEMORY');
  db.pragma('cache_size = -2000');
  db.pragma('busy_timeout = 5000');
  db.pragma('journal_size_limit = 67108864');

  const currentVersion = Number(db.pragma('user_version', { simple: true }) ?? 0);
  if (currentVersion < MEMORY_V2_INDEX_SCHEMA_VERSION) {
    const purgeSessionFts =
      currentVersion > 0 && currentVersion < SESSION_FTS_REDACTED_SINCE_VERSION;
    // v12 起会话 FTS 改为 contentless + 独立 session_turns 表（避免 text/search_tokens 双份存储），
    // 且追加式索引需要 indexed_offset 等元数据；旧会话索引直接从权威 jsonl 后台重建。
    const resetSessionFts = currentVersion > 0 && currentVersion < 12;
    // 删掉的旧行要清零，不能以空闲页形式留在库文件里
    if (purgeSessionFts) db.pragma('secure_delete = ON');
    db.transaction(() => {
      // v9 -> v10：丢弃未脱敏的会话 FTS（.jsonl 是权威源，下次检索按脱敏原文增量重建）
      // v11 -> v12：旧会话 FTS 表结构不再兼容，重建为 contentless FTS + session_turns
      if (purgeSessionFts || resetSessionFts) {
        db.exec(`
          DROP TABLE IF EXISTS session_turns_fts;
          DROP TABLE IF EXISTS session_turns;
          DROP TABLE IF EXISTS session_fts_files;
        `);
      }
      db.exec(`
        CREATE TABLE IF NOT EXISTS docs (
          id            TEXT PRIMARY KEY,
          space_id      TEXT NOT NULL,
          rel_path      TEXT NOT NULL,
          category      TEXT NOT NULL,
          title         TEXT NOT NULL,
          abstract      TEXT NOT NULL,
          keywords_json TEXT NOT NULL DEFAULT '[]',
          aliases_json  TEXT NOT NULL DEFAULT '[]',
          links_json    TEXT NOT NULL DEFAULT '[]',
          body          TEXT NOT NULL,
          source        TEXT NOT NULL DEFAULT 'observed',
          status        TEXT NOT NULL DEFAULT 'active',
          superseded_by TEXT,
          verified_at   TEXT,
          derived_json  TEXT NOT NULL DEFAULT '[]',
          code_anchors_json TEXT NOT NULL DEFAULT '[]',
          content_hash  TEXT NOT NULL,
          created_at    TEXT NOT NULL,
          updated_at    TEXT NOT NULL,
          usage_count   INTEGER NOT NULL DEFAULT 0,
          appearances   INTEGER NOT NULL DEFAULT 0,
          last_used_at  TEXT
        );
        CREATE INDEX IF NOT EXISTS docs_space ON docs (space_id, category, updated_at DESC);
        CREATE INDEX IF NOT EXISTS docs_hash ON docs (space_id, content_hash);

        -- 同步删除墓碑：防止删除前启动的后台异步 Dreaming 完成后把已删内容换 ID 复活
        CREATE TABLE IF NOT EXISTS tombstones (
          id                INTEGER PRIMARY KEY AUTOINCREMENT,
          space_id          TEXT NOT NULL,
          rel_path          TEXT NOT NULL,
          content_hash      TEXT NOT NULL,
          topic_fingerprint TEXT NOT NULL,
          reason            TEXT,
          deleted_at        TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS tombstones_space_path ON tombstones (space_id, rel_path);
        CREATE INDEX IF NOT EXISTS tombstones_space_hash ON tombstones (space_id, content_hash);
        CREATE INDEX IF NOT EXISTS tombstones_space_fp ON tombstones (space_id, topic_fingerprint);

        -- Codex 风格两阶段 Dreaming 状态：增量游标 + Stage 1 摘要
        CREATE TABLE IF NOT EXISTS session_cursors (
          session_id         TEXT PRIMARY KEY,
          space_id           TEXT NOT NULL,
          session_file       TEXT NOT NULL,
          last_entry_id      TEXT,
          processed_entry_id TEXT,
          stage1_status      TEXT NOT NULL DEFAULT 'pending',
          rollout_summary    TEXT,
          raw_memory         TEXT,
          consumed_in_s2     INTEGER NOT NULL DEFAULT 0,
          updated_at         TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS session_cursors_pending ON session_cursors (space_id, consumed_in_s2, stage1_status);

        -- Stage 2 单锁租约（防止并发整理互相覆盖）
        CREATE TABLE IF NOT EXISTS dream_leases (
          lock_name   TEXT PRIMARY KEY,
          owner       TEXT NOT NULL,
          acquired_at TEXT NOT NULL,
          expires_at  TEXT NOT NULL
        );

        -- OpenViking 风格可审计、可一键撤回的变更记录
        CREATE TABLE IF NOT EXISTS memory_diffs (
          id                TEXT PRIMARY KEY,
          space_id          TEXT NOT NULL,
          trigger           TEXT NOT NULL,
          created_at        TEXT NOT NULL,
          reverted_at       TEXT,
          reverted_ops_json TEXT NOT NULL DEFAULT '[]',
          summary           TEXT NOT NULL,
          operations_json   TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS memory_diffs_created ON memory_diffs (created_at DESC);

        -- 自动/手动睡眠整理执行历史（持久化成功与失败原因，消除静默失败）
        CREATE TABLE IF NOT EXISTS dream_runs (
          id               TEXT PRIMARY KEY,
          ok               INTEGER NOT NULL,
          mode             TEXT NOT NULL,
          trigger          TEXT NOT NULL,
          reason           TEXT,
          error            TEXT,
          summary          TEXT NOT NULL,
          sessions_scanned INTEGER NOT NULL DEFAULT 0,
          stage1_extracted INTEGER NOT NULL DEFAULT 0,
          stage1_noop      INTEGER NOT NULL DEFAULT 0,
          stage2_applied   INTEGER NOT NULL DEFAULT 0,
          diff_id          TEXT,
          created_at       TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS dream_runs_created ON dream_runs (created_at DESC);

        -- 轻量 KV 元数据（如 lastDreamAt、v1MigratedAt）
        CREATE TABLE IF NOT EXISTS meta (
          key   TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );

        -- L2 会话原文增量 FTS5 索引（.jsonl 仍是权威源，可无损重建；删会话时同步删除防隐私残留）
        CREATE TABLE IF NOT EXISTS session_fts_files (
          session_id TEXT PRIMARY KEY,
          space_id   TEXT NOT NULL,
          file_path  TEXT NOT NULL,
          mtime_ms   REAL NOT NULL,
          size       INTEGER NOT NULL,
          indexed_offset INTEGER NOT NULL DEFAULT 0,
          indexed_size   INTEGER NOT NULL DEFAULT 0,
          last_entry_id  TEXT,
          next_seq       INTEGER NOT NULL DEFAULT 0,
          inode          TEXT,
          prefix_hash    TEXT,
          tail_hash      TEXT
        );
        CREATE INDEX IF NOT EXISTS session_fts_files_space ON session_fts_files (space_id);

        CREATE TABLE IF NOT EXISTS session_turns (
          id         INTEGER PRIMARY KEY AUTOINCREMENT,
          session_id TEXT NOT NULL,
          space_id   TEXT NOT NULL,
          entry_id   TEXT NOT NULL DEFAULT '',
          seq        INTEGER NOT NULL,
          role       TEXT NOT NULL,
          ts         TEXT NOT NULL DEFAULT '',
          text       TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS session_turns_session_seq ON session_turns (session_id, seq);

        CREATE VIRTUAL TABLE IF NOT EXISTS session_turns_fts USING fts5(
          search_tokens,
          tokenize='unicode61',
          content='',
          contentless_delete=1
        );
      `);
      // v1 -> v2：增量补齐 processed_entry_id（已存在的老索引库无损升级）
      const cols = new Set(
        (db.prepare('PRAGMA table_info(session_cursors)').all() as { name: string }[]).map(
          (c) => c.name
        )
      );
      if (!cols.has('processed_entry_id')) {
        db.exec('ALTER TABLE session_cursors ADD COLUMN processed_entry_id TEXT');
      }
      // v2 -> v3：补齐站内 Wiki 互链列 links_json
      const docCols = new Set(
        (db.prepare('PRAGMA table_info(docs)').all() as { name: string }[]).map((c) => c.name)
      );
      if (!docCols.has('links_json')) {
        db.exec("ALTER TABLE docs ADD COLUMN links_json TEXT NOT NULL DEFAULT '[]'");
      }
      // v3 -> v4：补齐检索曝光计数 appearances 与同义词别名 aliases_json
      if (!docCols.has('aliases_json')) {
        db.exec("ALTER TABLE docs ADD COLUMN aliases_json TEXT NOT NULL DEFAULT '[]'");
      }
      if (!docCols.has('appearances')) {
        db.exec('ALTER TABLE docs ADD COLUMN appearances INTEGER NOT NULL DEFAULT 0');
      }
      // v7 -> v8：补齐生命周期状态 status、替代路径 superseded_by 与核验时间 verified_at
      if (!docCols.has('status')) {
        db.exec("ALTER TABLE docs ADD COLUMN status TEXT NOT NULL DEFAULT 'active'");
      }
      if (!docCols.has('superseded_by')) {
        db.exec('ALTER TABLE docs ADD COLUMN superseded_by TEXT');
      }
      if (!docCols.has('verified_at')) {
        db.exec('ALTER TABLE docs ADD COLUMN verified_at TEXT');
      }
      // v8 -> v9：补齐防漂移代码锚点 code_anchors_json
      if (!docCols.has('code_anchors_json')) {
        db.exec("ALTER TABLE docs ADD COLUMN code_anchors_json TEXT NOT NULL DEFAULT '[]'");
      }
      // v10 -> v11：补齐 memory_diffs 逐条撤回下标列 reverted_ops_json
      const diffCols = new Set(
        (db.prepare('PRAGMA table_info(memory_diffs)').all() as { name: string }[]).map(
          (c) => c.name
        )
      );
      if (!diffCols.has('reverted_ops_json')) {
        db.exec("ALTER TABLE memory_diffs ADD COLUMN reverted_ops_json TEXT NOT NULL DEFAULT '[]'");
      }
      // v5 -> v6：移除已无读者的只写 FTS5 表 docs_fts（检索由内存 BM25F 倒排索引承担）
      if (currentVersion > 0 && currentVersion < 6) {
        db.exec('DROP TABLE IF EXISTS docs_fts;');
      }
      db.pragma(`user_version = ${MEMORY_V2_INDEX_SCHEMA_VERSION}`);
    }).immediate();
    if (purgeSessionFts) db.pragma('secure_delete = OFF');
  }

  return db;
}
