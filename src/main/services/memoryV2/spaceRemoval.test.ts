import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { MemoryV2Service } from './service';
import type { MemoryV2Store } from './store';

const tempDirs: string[] = [];

function makeTempUserData(): string {
  const dir = fs.mkdtempSync(path.join(tmpdir(), 'enso-mem-space-removal-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

/** 隔离 userData：v2 根目录是 `<userData>/memory/v2`，与真实 profile 完全分开 */
function makeService(userData: string): MemoryV2Service {
  return new MemoryV2Service({
    memoryRoot: () => path.join(userData, 'memory'),
    sessionsDir: () => path.join(userData, 'agent', 'sessions'),
    llmResolver: async () => null,
    transcriptReader: async () => [],
    onChanged: () => {},
    isAutoDreamEnabled: () => false,
  });
}

function seedSpace(store: MemoryV2Store, spaceId: string, marker: string): void {
  writeDocOrFail(store, spaceId, 'profile.md', `# ${marker}\n\n${marker} 的长期偏好。`);
  writeDocOrFail(
    store,
    spaceId,
    `decisions/${marker}.md`,
    `# ${marker} 决策\n\n采用 ${marker} 方案。`
  );
  const sessionFile = `/tmp/${marker}.jsonl`;
  store.db
    .prepare(
      `INSERT INTO session_cursors (session_id, space_id, session_file, updated_at)
       VALUES (?, ?, ?, ?)`
    )
    .run(`sess-${marker}`, spaceId, sessionFile, new Date().toISOString());
  // L2 会话原文索引（main 新增）：删空间时也必须一起清，否则原文仍可从 FTS 里被召回
  store.db
    .prepare(
      `INSERT INTO session_fts_files (session_id, space_id, file_path, mtime_ms, size)
       VALUES (?, ?, ?, ?, ?)`
    )
    .run(`sess-${marker}`, spaceId, sessionFile, 0, 128);
  const turn = store.db
    .prepare(
      `INSERT INTO session_turns (session_id, space_id, entry_id, seq, role, ts, text)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
    .run(`sess-${marker}`, spaceId, 'e1', 0, 'user', '', `${marker} 原文`);
  store.db
    .prepare('INSERT INTO session_turns_fts (rowid, search_tokens) VALUES (?, ?)')
    .run(turn.lastInsertRowid, marker);
  store.recordDiff({
    spaceId,
    trigger: 'dream',
    summary: `${marker} diff`,
    operations: [
      {
        op: 'update',
        spaceId,
        relPath: 'profile.md',
        title: marker,
        beforeMarkdown: null,
        afterMarkdown: `# ${marker}`,
      },
    ],
  });
}

function writeDocOrFail(
  store: MemoryV2Store,
  spaceId: string,
  relPath: string,
  body: string
): void {
  const result = store.writeDoc({ spaceId, relPath, body, source: 'user_stated' });
  expect(result.status, `${spaceId}/${relPath}: ${JSON.stringify(result)}`).toBe('written');
}

function rowsFor(store: MemoryV2Store, table: string, spaceId: string): number {
  const row = store.db
    .prepare(`SELECT count(*) AS c FROM ${table} WHERE space_id = ?`)
    .get(spaceId) as {
    c: number;
  };
  return row.c;
}

describe('删除记忆空间（Bot / 聊天 / 项目被删）', () => {
  it('只清被删空间的目录、索引、游标与 Diff，其他空间仍可读可检索', () => {
    const userData = makeTempUserData();
    const svc = makeService(userData);
    const store = svc.getStore();
    seedSpace(store, 'bot:b1', 'botnote');
    seedSpace(store, 'proj:p1', 'projnote');
    writeDocOrFail(store, 'global', 'profile.md', '# 全局\n\n始终用中文回复。');
    // 空间删除路径必然会产生的墓碑
    store.deleteDoc('bot:b1', 'decisions/botnote.md');
    const v2Root = path.join(userData, 'memory', 'v2');
    expect(fs.existsSync(path.join(v2Root, 'bots', 'b1'))).toBe(true);
    // 先把热快照与内存 BM25F 索引焐热：删除后必须都命中不到，不能靠旧缓存/旧索引还回来
    expect(store.getHotSnapshot([{ spaceId: 'bot:b1' }]).text).toContain('botnote');
    expect(store.search({ query: 'botnote 方案', spaceIds: ['bot:b1'] }).length).toBeGreaterThan(0);

    const result = svc.removeSpace('bot:b1');
    expect(result.removed).toBe(true);

    // 目录与 Markdown 快照彻底不存在
    expect(fs.existsSync(path.join(v2Root, 'bots', 'b1'))).toBe(false);
    // 空了的分组目录一并收掉
    expect(fs.existsSync(path.join(v2Root, 'bots'))).toBe(false);
    // 索引行、FTS、墓碑、游标、Diff 全部清空
    for (const table of [
      'docs',
      'tombstones',
      'session_cursors',
      'memory_diffs',
      'session_turns',
      'session_fts_files',
    ]) {
      expect(rowsFor(store, table, 'bot:b1'), table).toBe(0);
    }
    const ftsTotal = (
      store.db.prepare('SELECT count(*) AS c FROM session_turns_fts').get() as { c: number }
    ).c;
    const turnsTotal = (
      store.db.prepare('SELECT count(*) AS c FROM session_turns').get() as { c: number }
    ).c;
    expect(ftsTotal).toBe(turnsTotal);
    expect(store.listDocs('bot:b1')).toEqual([]);
    expect(store.search({ query: 'botnote 方案', spaceIds: ['bot:b1'] })).toEqual([]);
    expect(store.getHotSnapshot([{ spaceId: 'bot:b1' }]).text).toBe('');

    // 其他空间原样保留：目录、索引、检索、热快照
    expect(fs.existsSync(path.join(v2Root, 'projects', 'p1', 'profile.md'))).toBe(true);
    expect(store.listDocs('proj:p1').length).toBe(2);
    expect(rowsFor(store, 'session_cursors', 'proj:p1')).toBe(1);
    expect(rowsFor(store, 'memory_diffs', 'proj:p1')).toBe(1);
    expect(store.search({ query: 'projnote 方案', spaceIds: ['proj:p1'] }).length).toBeGreaterThan(
      0
    );
    expect(svc.getHotSnapshot({ projectId: 'p1' })).toContain('projnote');
    expect(fs.existsSync(path.join(v2Root, 'global', 'profile.md'))).toBe(true);
    expect(store.search({ query: '中文回复', spaceIds: ['global'] }).length).toBeGreaterThan(0);
    store.close();
  });

  it('删除后在途 Dreaming 的迟到写入被拒绝，不会把目录重建出来', () => {
    const userData = makeTempUserData();
    const svc = makeService(userData);
    const store = svc.getStore();
    seedSpace(store, 'chat:c1', 'chatnote');

    // Dreaming 在整理周期开始捕获 generation；等 LLM 期间空间被删，写回时 generation 已过期
    const captured = store.spaceGeneration('chat:c1');
    svc.removeSpace('chat:c1');

    const late = store.writeDoc({
      spaceId: 'chat:c1',
      relPath: 'profile.md',
      body: '# 迟到写回\n\n不该复活。',
      source: 'observed',
      expectedSpaceGeneration: captured,
    });
    expect(late.status).toBe('rejected');
    expect(fs.existsSync(path.join(userData, 'memory', 'v2', 'chats', 'c1'))).toBe(false);
    store.close();
  });

  it('非法 spaceId 抛错而不是猜一个目录：路径穿越不会波及其他空间', () => {
    const userData = makeTempUserData();
    const svc = makeService(userData);
    const store = svc.getStore();
    seedSpace(store, 'proj:p1', 'projnote');
    const v2Root = path.join(userData, 'memory', 'v2');

    for (const bad of ['../global', 'bot:..', 'proj:p1/../../global', '', 'nonsense']) {
      expect(() => svc.removeSpace(bad), bad).toThrow();
    }
    expect(fs.existsSync(path.join(v2Root, 'global'))).toBe(false);
    expect(store.listDocs('proj:p1').length).toBe(2);
    store.close();
  });

  it('删除不存在的空间是空操作', () => {
    const userData = makeTempUserData();
    const svc = makeService(userData);
    expect(svc.removeSpace('bot:missing')).toEqual({ removed: false, docs: 0 });
    svc.getStore().close();
  });
});

describe('删除后同 id 空间重建', () => {
  it('删掉项目/成员后又重新建同 id 空间：写入不被误伤，目录正常重建', () => {
    const userData = makeTempUserData();
    const svc = makeService(userData);
    const store = svc.getStore();
    seedSpace(store, 'proj:p1', 'projnote');

    svc.removeSpace('proj:p1');

    // 用户重新添加了同一个 id 的项目：新会话在这里写入自己的记忆
    const result = store.writeDoc({
      spaceId: 'proj:p1',
      relPath: 'profile.md',
      body: '# 新项目\n\n同 id 重建后的记忆。',
      source: 'user_stated',
    });
    expect(result.status).toBe('written');
    expect(fs.existsSync(path.join(userData, 'memory', 'v2', 'projects', 'p1'))).toBe(true);
    expect(store.search({ query: '同 id 重建', spaceIds: ['proj:p1'] }).length).toBeGreaterThan(0);
    store.close();
  });

  it('删除时刻已在跑的 Dreaming 带过期 generation 写回：被拒且不重建目录', () => {
    const userData = makeTempUserData();
    const svc = makeService(userData);
    const store = svc.getStore();
    seedSpace(store, 'chat:c1', 'chatnote');

    // Dreaming 在自己的整理周期开始时捕获 generation，随后在 LLM 等待期间空间被删
    const captured = store.spaceGeneration('chat:c1');
    svc.removeSpace('chat:c1');

    const late = store.writeDoc({
      spaceId: 'chat:c1',
      relPath: 'profile.md',
      body: '# 迟到写回\n\n不该复活。',
      source: 'observed',
      expectedSpaceGeneration: captured,
    });
    expect(late.status).toBe('rejected');
    expect(fs.existsSync(path.join(userData, 'memory', 'v2', 'chats', 'c1'))).toBe(false);

    // 但 generation 与当前一致的写入（新一轮 dreaming 或重建后的整理）照常通过
    const fresh = store.writeDoc({
      spaceId: 'chat:c1',
      relPath: 'profile.md',
      body: '# 新一轮整理\n\n这一代可以写。',
      source: 'observed',
      expectedSpaceGeneration: store.spaceGeneration('chat:c1'),
    });
    expect(fresh.status).toBe('written');
    store.close();
  });
});
