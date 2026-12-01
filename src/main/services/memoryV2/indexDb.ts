import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { tokenizeForFtsIndex } from './fts';

/**
 * Memory v2 轻量 SQLite 索引与状态库（`<memoryV2Root>/index.db`）。
 *
 * 与 v1 的本质区别：
 * - Markdown 文件才是唯一权威源；本库只存可 100ms 无损重建的 FTS5 索引 + 后台运行态（游标/锁/Tombstone/Diff/引用统计）。
 * - 零 sqlite-vec、零向量 BLOB、零 KG 实体与关系表。
 */
export const MEMORY_V2_INDEX_SCHEMA_VERSION = 5;

function parseStringArraySafe(raw: string | undefined): string[] {
  if (!raw || raw === '[]') return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}

export function openMemoryV2IndexDb(dbPath: string): Database.Database {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');
  db.pragma('temp_store = MEMORY');
  db.pragma('cache_size = -16000');
  db.pragma('busy_timeout = 5000');

  const currentVersion = Number(db.pragma('user_version', { simple: true }) ?? 0);
  if (currentVersion < MEMORY_V2_INDEX_SCHEMA_VERSION) {
    db.transaction(() => {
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
          derived_json  TEXT NOT NULL DEFAULT '[]',
          content_hash  TEXT NOT NULL,
          created_at    TEXT NOT NULL,
          updated_at    TEXT NOT NULL,
          usage_count   INTEGER NOT NULL DEFAULT 0,
          appearances   INTEGER NOT NULL DEFAULT 0,
          last_used_at  TEXT
        );
        CREATE INDEX IF NOT EXISTS docs_space ON docs (space_id, category, updated_at DESC);
        CREATE INDEX IF NOT EXISTS docs_hash ON docs (space_id, content_hash);

        CREATE VIRTUAL TABLE IF NOT EXISTS docs_fts USING fts5(
          title_tok,
          keywords_tok,
          body_tok,
          tokenize='unicode61 remove_diacritics 2',
          content='',
          contentless_delete=1,
          detail=column
        );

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
          id              TEXT PRIMARY KEY,
          space_id        TEXT NOT NULL,
          trigger         TEXT NOT NULL,
          created_at      TEXT NOT NULL,
          reverted_at     TEXT,
          summary         TEXT NOT NULL,
          operations_json TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS memory_diffs_created ON memory_diffs (created_at DESC);

        -- 轻量 KV 元数据（如 lastDreamAt、v1MigratedAt）
        CREATE TABLE IF NOT EXISTS meta (
          key   TEXT PRIMARY KEY,
          value TEXT NOT NULL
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
      // v4 -> v5：重建为 contentless + detail=column 且 rowid 与 docs.rowid 严格绑定的 FTS5（O(log N) 删行、O(1) delete-all、减半磁盘写）
      if (currentVersion > 0 && currentVersion < 5) {
        db.exec(`
          DROP TABLE IF EXISTS docs_fts;
          CREATE VIRTUAL TABLE docs_fts USING fts5(
            title_tok,
            keywords_tok,
            body_tok,
            tokenize='unicode61 remove_diacritics 2',
            content='',
            contentless_delete=1,
            detail=column
          );
        `);
        const existingDocs = db
          .prepare('SELECT rowid, title, abstract, keywords_json, aliases_json, body FROM docs')
          .all() as {
          rowid: number;
          title: string;
          abstract: string;
          keywords_json: string;
          aliases_json: string;
          body: string;
        }[];
        const insertFts = db.prepare(
          'INSERT INTO docs_fts (rowid, title_tok, keywords_tok, body_tok) VALUES (?, ?, ?, ?)'
        );
        for (let i = 0; i < existingDocs.length; i++) {
          const d = existingDocs[i];
          const keywords = parseStringArraySafe(d.keywords_json);
          const aliases = parseStringArraySafe(d.aliases_json);
          const kwSrc =
            aliases.length > 0
              ? `${keywords.join(' ')} ${aliases.join(' ')} ${d.abstract}`
              : `${keywords.join(' ')} ${d.abstract}`;
          insertFts.run(
            d.rowid,
            tokenizeForFtsIndex(d.title),
            tokenizeForFtsIndex(kwSrc),
            tokenizeForFtsIndex(d.body)
          );
        }
      }
      db.pragma(`user_version = ${MEMORY_V2_INDEX_SCHEMA_VERSION}`);
    }).immediate();
  }

  return db;
}
