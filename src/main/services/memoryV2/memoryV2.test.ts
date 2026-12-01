import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  buildFrozenMemorySnapshot,
  extractWikiLinks,
  normalizeMemoryRelPath,
  parseMemoryMarkdown,
  renderIndexMarkdown,
  serializeMemoryMarkdown,
} from '@shared/memory/v2';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import type { Complete } from '../memory/distill';
import {
  AGENTIC_MEMORY_READ_CHUNK_CHARS,
  formatAgenticMemoryReadChunk,
  resolveSafeProjectPath,
  runAgenticDream,
  sandboxCodeFind,
  sandboxCodeGrep,
  sandboxCodeRead,
} from './agenticDream';
import {
  buildStage1CompactTranscript,
  DREAM_CATALOG_MAX_ENTRIES,
  DREAM_LARGE_AGGREGATE_CHARS,
  DREAM_MAX_NEW_DOCS_PER_CYCLE,
  DREAM_STAGE1_SYSTEM_PROMPT,
  DREAM_STAGE2_SYSTEM_PROMPT,
  formatBoundedWorkspaceCatalog,
  isEmptyTranscript,
  isPlaceholderDeleteReason,
  isStaleCandidateDoc,
  markSessionPendingDream,
  runDreamCycle,
  runDreamStage1,
  runDreamStage2,
  sliceMessagesAfter,
  stripInjectedMemoryBlocks,
} from './dream';
import {
  cleanupLegacyV1Models,
  getV1MigrationStatus,
  inspectLegacyV1Models,
  MIGRATE_MAX_ROWS_PER_SPACE,
  migrateV1ToV2,
  resolveNonCollidingMigrationPath,
  selectHighSignalV1Rows,
  type V1MemoryRow,
} from './migrateV1';
import {
  decideDreamRun,
  formatBoundedMemoryReadContent,
  IDLE_DREAM_DAILY_CAP,
  MEMORY_READ_MAX_CHARS,
  MemoryV2Service,
} from './service';
import { searchSessionTranscripts } from './sessionSearch';
import { MemoryV2Store, sanitizeMemoryKeywords } from './store';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'enso-mem-v2-test-'): string {
  const dir = fs.mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('shared/memory/v2 pure helpers', () => {
  it('严格校验相对路径：允许 1-3 级自由语义目录，拦截路径穿越、隐藏目录、超深层级与 INDEX.md', () => {
    expect(normalizeMemoryRelPath('profile.md')).toBe('profile.md');
    expect(normalizeMemoryRelPath('decisions/memory-v2.md')).toBe('decisions/memory-v2.md');
    expect(normalizeMemoryRelPath('preferences/code-style')).toBe('preferences/code-style.md');
    expect(normalizeMemoryRelPath('release/notarization.md')).toBe('release/notarization.md');
    expect(normalizeMemoryRelPath('infra/k8s/ingress.md')).toBe('infra/k8s/ingress.md');
    expect(normalizeMemoryRelPath('../etc/passwd')).toBeNull();
    expect(normalizeMemoryRelPath('decisions/../../secret.md')).toBeNull();
    expect(normalizeMemoryRelPath('INDEX.md')).toBeNull();
    expect(normalizeMemoryRelPath('.hidden/foo.md')).toBeNull();
    expect(normalizeMemoryRelPath('a/b/c/d.md')).toBeNull();
    expect(normalizeMemoryRelPath('bad\0path.md')).toBeNull();
  });

  it('extractWikiLinks 解析 [[target]]、[[target|alias]] 与相对 Markdown 链接并忽略外链与自链', () => {
    const md = [
      '参见 [[decisions/memory-v2.md]] 和 [[release/notarization|公证流程]]。',
      '另见 [架构说明](architecture/overview.md) 与 [官网](https://example.com/doc.md)。',
      '不要包含自链 [[release/deploy.md]]。',
    ].join('\n');
    expect(extractWikiLinks(md, 'release/deploy.md')).toEqual([
      'decisions/memory-v2.md',
      'release/notarization.md',
      'architecture/overview.md',
    ]);
  });

  it('frontmatter 编解码可无损往返', () => {
    const raw = serializeMemoryMarkdown(
      {
        title: '单测与输出规范',
        abstract: '默认跑 pnpm test:changed，用简洁中文回复',
        keywords: ['pnpm', 'test:changed', '中文', 'testing'],
        source: 'user_stated',
        createdAt: '2026-11-29T10:00:00.000Z',
        updatedAt: '2026-11-29T11:00:00.000Z',
        derivedFrom: ['sess-1'],
      },
      '平时改动只跑 `pnpm test:changed`。\n回复保持简洁中文。'
    );
    const parsed = parseMemoryMarkdown(raw, 'preferences/workflow.md');
    expect(parsed.frontmatter.title).toBe('单测与输出规范');
    expect(parsed.frontmatter.keywords).toEqual(['pnpm', 'test:changed', '中文', 'testing']);
    expect(parsed.frontmatter.source).toBe('user_stated');
    expect(parsed.frontmatter.derivedFrom).toEqual(['sess-1']);
    expect(parsed.body).toContain('pnpm test:changed');
  });

  it('renderIndexMarkdown 与 buildFrozenMemorySnapshot 严格遵守行数预算', () => {
    const docs = Array.from({ length: 40 }, (_, i) => ({
      relPath: `experiences/item-${i}.md`,
      category: 'experiences' as const,
      title: `经验条目 ${i}`,
      abstract: `关于模块 ${i} 的排障要点`,
      updatedAt: '2026-11-29T00:00:00.000Z',
      usageCount: i,
    }));
    const idx = renderIndexMarkdown('project:demo', docs, 15);
    expect(idx.trim().split('\n').length).toBeLessThanOrEqual(15);
    expect(idx).toContain('more topics');

    const snap = buildFrozenMemorySnapshot(
      [{ spaceId: 'project:demo', label: 'Demo', indexMarkdown: idx }],
      25
    );
    expect(snap).toContain('<long_term_memory>');
    expect(snap).toContain('</long_term_memory>');
    expect(snap.split('\n').length).toBeLessThanOrEqual(25);
  });
});

describe('MemoryV2Store: Markdown authority, FTS5, Tombstone & rebuild', () => {
  it('写入自动生成 Markdown + INDEX.md，删掉 index.db 后可 100% 从磁盘无损重建', () => {
    const dir = makeTempDir();
    let store = new MemoryV2Store(dir);
    const w = store.writeDoc({
      spaceId: 'proj:enso',
      relPath: 'decisions/storage.md',
      title: '主库采用 Markdown 权威源',
      abstract: '主库用本地 Markdown，FTS5 作为可重建索引',
      keywords: ['主库', 'Markdown', 'FTS5', 'storage'],
      body: '长期记忆主库采用 Markdown 文件存储，SQLite FTS5 只做加速索引。',
      source: 'user_stated',
      allowResurrect: true,
    });
    expect(w.status).toBe('written');
    expect(fs.existsSync(path.join(dir, 'projects', 'enso', 'decisions', 'storage.md'))).toBe(true);
    expect(fs.existsSync(path.join(dir, 'projects', 'enso', 'INDEX.md'))).toBe(true);

    // 2 字中文词「主库」直接走 FTS5 命中
    const hits = store.search({ query: '主库存储', spaceIds: ['proj:enso'] });
    expect(hits.length).toBe(1);
    expect(hits[0].relPath).toBe('decisions/storage.md');

    // 无关查询干净返回 0 条
    const empty = store.search({
      query: 'Formula 1 Pirelli C3 C4 tire degradation strategy',
      spaceIds: ['proj:enso'],
    });
    expect(empty).toEqual([]);

    // 删除整个 index.db（含 WAL/SHM），重新打开应自动从 Markdown 无损恢复
    store.close();
    for (const f of ['index.db', 'index.db-wal', 'index.db-shm']) {
      const p = path.join(dir, f);
      if (fs.existsSync(p)) fs.unlinkSync(p);
    }

    store = new MemoryV2Store(dir);
    const rebuiltHits = store.search({ query: '主库 Markdown', spaceIds: ['proj:enso'] });
    expect(rebuiltHits.length).toBe(1);
    expect(rebuiltHits[0].title).toBe('主库采用 Markdown 权威源');
    store.close();
  });

  it('Tombstone 阻止后台滞后任务复活已删记忆，但允许用户显式主动重写', () => {
    const dir = makeTempDir();
    const store = new MemoryV2Store(dir);
    store.writeDoc({
      spaceId: 'global',
      relPath: 'preferences/proxy.md',
      title: '本地代理端口',
      body: '本地 HTTP 代理端口 7897。',
      source: 'user_stated',
      allowResurrect: true,
    });

    const del = store.deleteDoc('global', 'preferences/proxy.md');
    expect(del.deleted).toBe(true);
    expect(store.readDoc('global', 'preferences/proxy.md')).toBeNull();

    // 后台滞后任务尝试用新路径写回同样内容 -> 被 Tombstone 拦截
    const zombie = store.writeDoc({
      spaceId: 'global',
      relPath: 'experiences/proxy-copy.md',
      body: '本地 HTTP 代理端口 7897。',
      source: 'observed',
      allowResurrect: false,
    });
    expect(zombie.status).toBe('blocked_by_tombstone');

    // 用户显式重新保存 -> 清除 Tombstone 并写入成功
    const explicit = store.writeDoc({
      spaceId: 'global',
      relPath: 'preferences/proxy.md',
      body: '本地 HTTP 代理端口 7897。',
      source: 'user_stated',
      allowResurrect: true,
    });
    expect(explicit.status).toBe('written');
    store.close();
  });
});

describe('Two-Phase Dreaming & Undoable Diff', () => {
  it('剥离注入的 <long_term_memory> 块、原地覆写冲突决策并支持一键撤销', async () => {
    const dir = makeTempDir();
    const store = new MemoryV2Store(dir);

    // 验证召回反馈环防护
    const stripped = stripInjectedMemoryBlocks([
      {
        role: 'user',
        text: '<long_term_memory>\nold injected memory\n</long_term_memory>\n真实用户消息：改用 SQLite lease。',
      },
    ]);
    expect(stripped[0].text).toBe('真实用户消息：改用 SQLite lease。');

    // 先写入旧决策
    store.writeDoc({
      spaceId: 'project:enso',
      relPath: 'decisions/session-lock.md',
      title: '会话锁用 Redis SETNX',
      body: '分布式会话锁使用 Redis SETNX 实现。',
      keywords: ['Redis', 'SETNX', '会话锁'],
      source: 'observed',
      allowResurrect: true,
    });

    const mockComplete: Complete = async (sys) => {
      if (sys === DREAM_STAGE1_SYSTEM_PROMPT) {
        return JSON.stringify({
          noop: false,
          rollout_summary: '用户废弃 Redis 会话锁，改用 SQLite dream_leases 表。',
          raw_memory: '- 废弃 Redis SETNX，会话锁改为本地 SQLite dream_leases 表。',
        });
      }
      return JSON.stringify({
        summary: '更新会话锁决策：Redis 改为 SQLite dream_leases',
        operations: [
          {
            op: 'upsert',
            path: 'decisions/session-lock.md',
            title: '会话锁改用 SQLite dream_leases',
            abstract: '废弃 Redis，改用本地 SQLite 租约表',
            keywords: ['SQLite', 'dream_leases', '会话锁', 'session lock'],
            body: '桌面端不引入 Redis，会话锁统一改为本地 SQLite `dream_leases` 租约表。',
            reason: '用户已推翻旧的 Redis 方案',
          },
        ],
      });
    };

    const s1 = await runDreamStage1(
      store,
      {
        sessionId: 'sess-2',
        spaceId: 'project:enso',
        sessionFile: 'sess-2.jsonl',
        messages: [{ role: 'user', text: 'Redis 锁不要了，改用 SQLite dream_leases。' }],
      },
      mockComplete
    );
    expect(s1.noop).toBe(false);

    const s2 = await runDreamStage2(store, 'project:enso', mockComplete);
    expect(s2.applied).toBe(1);
    expect(s2.diffId).toBeTruthy();

    // 原地覆写后，新结论生效、旧 Redis 彻底消失
    const updated = store.readDoc('project:enso', 'decisions/session-lock.md');
    expect(updated?.body).toContain('dream_leases');
    expect(updated?.body).not.toContain('SETNX');

    // 一键撤销恢复旧版本
    const undo = store.undoDiff(s2.diffId!);
    expect(undo.ok).toBe(true);
    const restored = store.readDoc('project:enso', 'decisions/session-lock.md');
    expect(restored?.body).toContain('Redis SETNX');
    store.close();
  });

  it('Stage 2 失败未消费的 Stage 1 信号在会话再次增量提取后仍会送进整合，不被覆盖丢失', async () => {
    const dir = makeTempDir();
    const store = new MemoryV2Store(dir);
    const transcripts: Record<string, { role: 'user'; text: string; entryId: string }[]> = {
      'long.jsonl': [{ role: 'user', text: '记住：发版前先跑 pnpm release:check', entryId: 'e1' }],
    };
    const readTranscript = async (file: string) => transcripts[file] ?? [];
    const stage1Outputs = ['- 发版前先跑 pnpm release:check', '- 生产区固定在 ap-northeast-1'];
    let stage1Calls = 0;
    const consolidatePrompts: string[] = [];
    let consolidateOk = false;
    const complete: Complete = async (sys, user) => {
      if (sys === DREAM_STAGE1_SYSTEM_PROMPT) {
        const raw = stage1Outputs[stage1Calls++];
        return JSON.stringify({
          noop: false,
          rollout_summary: `第 ${stage1Calls} 段`,
          raw_memory: raw,
        });
      }
      consolidatePrompts.push(user);
      return consolidateOk ? JSON.stringify({ summary: 'ok', operations: [] }) : 'not json';
    };

    markSessionPendingDream(store, {
      sessionId: 'long',
      spaceId: 'proj:demo',
      sessionFile: 'long.jsonl',
      lastEntryId: 'e1',
    });
    await runDreamCycle(store, readTranscript, complete);

    transcripts['long.jsonl'].push({
      role: 'user',
      text: '另外生产区固定在 ap-northeast-1',
      entryId: 'e2',
    });
    markSessionPendingDream(store, {
      sessionId: 'long',
      spaceId: 'proj:demo',
      sessionFile: 'long.jsonl',
      lastEntryId: 'e2',
    });
    consolidateOk = true;
    await runDreamCycle(store, readTranscript, complete);

    expect(stage1Calls).toBe(2);
    const last = consolidatePrompts.at(-1) ?? '';
    expect(last).toContain('pnpm release:check');
    expect(last).toContain('ap-northeast-1');

    const third = await runDreamCycle(store, readTranscript, complete);
    expect(third.stage2Applied).toBe(0);
    expect(consolidatePrompts).toHaveLength(2);
    store.close();
  });

  it('Stage 1 等模型期间会话被再次标记待整理，新内容在下一轮仍会被提取并与上一段信号一起整合', async () => {
    const dir = makeTempDir();
    const store = new MemoryV2Store(dir);
    const transcript = [
      { role: 'user' as const, text: '记住：数据库迁移只在周二窗口执行', entryId: 'a1' },
    ];
    const readTranscript = async () => [...transcript];
    const stage1Prompts: string[] = [];
    const consolidatePrompts: string[] = [];
    const complete: Complete = async (sys, user) => {
      if (sys === DREAM_STAGE1_SYSTEM_PROMPT) {
        stage1Prompts.push(user);
        if (stage1Prompts.length === 1) {
          transcript.push({ role: 'user', text: '另外灰度比例上限是 5%', entryId: 'a2' });
          markSessionPendingDream(store, {
            sessionId: 'mid',
            spaceId: 'proj:demo',
            sessionFile: 'mid.jsonl',
            lastEntryId: 'a2',
          });
          return JSON.stringify({
            noop: false,
            rollout_summary: '迁移窗口',
            raw_memory: '- 数据库迁移只在周二窗口执行',
          });
        }
        return JSON.stringify({
          noop: false,
          rollout_summary: '灰度上限',
          raw_memory: '- 灰度比例上限是 5%',
        });
      }
      consolidatePrompts.push(user);
      return JSON.stringify({ summary: 'ok', operations: [] });
    };

    markSessionPendingDream(store, {
      sessionId: 'mid',
      spaceId: 'proj:demo',
      sessionFile: 'mid.jsonl',
      lastEntryId: 'a1',
    });
    await runDreamCycle(store, readTranscript, complete);
    await runDreamCycle(store, readTranscript, complete);

    expect(stage1Prompts).toHaveLength(2);
    expect(stage1Prompts[1]).toContain('灰度比例上限是 5%');
    expect(stage1Prompts[1]).not.toContain('周二窗口');
    const lastConsolidated = consolidatePrompts.at(-1) ?? '';
    expect(lastConsolidated).toContain('数据库迁移只在周二窗口执行');
    expect(lastConsolidated).toContain('灰度比例上限是 5%');

    const third = await runDreamCycle(store, readTranscript, complete);
    expect(third.sessionsScanned).toBe(0);
    expect(stage1Prompts).toHaveLength(2);
    store.close();
  });

  it('生产调用不带 lastEntryId：Stage 1 等模型期间的重新标记同样保留待整理，新内容下一轮仍会被提取', async () => {
    const dir = makeTempDir();
    const store = new MemoryV2Store(dir);
    const transcript = [
      { role: 'user' as const, text: '记住：数据库迁移只在周二窗口执行', entryId: 'a1' },
    ];
    const readTranscript = async () => [...transcript];
    const mark = () =>
      markSessionPendingDream(store, {
        sessionId: 'mid',
        spaceId: 'proj:demo',
        sessionFile: 'mid.jsonl',
      });
    const stage1Prompts: string[] = [];
    const consolidatePrompts: string[] = [];
    const complete: Complete = async (sys, user) => {
      if (sys === DREAM_STAGE1_SYSTEM_PROMPT) {
        stage1Prompts.push(user);
        if (stage1Prompts.length === 1) {
          await new Promise((r) => setTimeout(r, 5));
          transcript.push({ role: 'user', text: '另外灰度比例上限是 5%', entryId: 'a2' });
          mark();
          return JSON.stringify({
            noop: false,
            rollout_summary: '迁移窗口',
            raw_memory: '- 数据库迁移只在周二窗口执行',
          });
        }
        return JSON.stringify({
          noop: false,
          rollout_summary: '灰度上限',
          raw_memory: '- 灰度比例上限是 5%',
        });
      }
      consolidatePrompts.push(user);
      return JSON.stringify({ summary: 'ok', operations: [] });
    };

    mark();
    await runDreamCycle(store, readTranscript, complete);
    await runDreamCycle(store, readTranscript, complete);

    expect(stage1Prompts).toHaveLength(2);
    expect(stage1Prompts[1]).toContain('灰度比例上限是 5%');
    expect(stage1Prompts[1]).not.toContain('周二窗口');
    const lastConsolidated = consolidatePrompts.at(-1) ?? '';
    expect(lastConsolidated).toContain('数据库迁移只在周二窗口执行');
    expect(lastConsolidated).toContain('灰度比例上限是 5%');
    store.close();
  });
});

describe('L2 sessionSearch & v1→v2 Migration', () => {
  it('sessionSearch 只读扫描 .jsonl 并跳过注入记忆块', async () => {
    const dir = makeTempDir();
    const sessFile = path.join(dir, 'demo-session.jsonl');
    fs.writeFileSync(
      sessFile,
      [
        JSON.stringify({
          id: 'e1',
          type: 'message',
          message: {
            role: 'user',
            content:
              '<long_term_memory>不要搜到我</long_term_memory>\n上次公证报错是 Apple ID 密码过期。',
          },
        }),
        JSON.stringify({
          id: 'e2',
          type: 'message',
          message: { role: 'assistant', content: '重新生成 app-specific password 后公证通过。' },
        }),
      ].join('\n'),
      'utf8'
    );

    const { hits } = await searchSessionTranscripts({
      sessionsDir: dir,
      query: '公证 Apple ID 密码过期',
    });
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0].snippet).toContain('Apple ID');
    expect(hits[0].snippet).not.toContain('不要搜到我');
  });

  const msgLine = (id: string, text: string) =>
    JSON.stringify({ id, type: 'message', message: { role: 'user', content: text } });

  it('sessionSearch 流式读取 >1.5MB 的大会话，命中在文件末尾也能找到', async () => {
    const dir = makeTempDir();
    const filler = msgLine('pad', `无关填充内容 ${'x'.repeat(2_000)}`);
    const lines = Array.from({ length: 1_000 }, () => filler);
    lines.push(msgLine('tail', '末尾才出现的 notarytool 超时错误码 7000'));
    const file = path.join(dir, 'big.jsonl');
    fs.writeFileSync(file, lines.join('\n'), 'utf8');
    expect(fs.statSync(file).size).toBeGreaterThan(1_500_000);

    const res = await searchSessionTranscripts({ sessionsDir: dir, query: 'notarytool 7000' });
    expect(res.truncated).toBe(false);
    expect(res.hits.map((h) => h.entryId)).toEqual(['tail']);
  });

  it('sessionSearch 空目录与不存在的目录返回空结果不抛错', async () => {
    const dir = makeTempDir();
    await expect(
      searchSessionTranscripts({ sessionsDir: dir, query: 'anything' })
    ).resolves.toEqual({ hits: [], truncated: false });
    await expect(
      searchSessionTranscripts({ sessionsDir: path.join(dir, 'missing'), query: 'anything' })
    ).resolves.toEqual({ hits: [], truncated: false });
  });

  it('sessionSearch 预算耗尽时停止并返回较新会话的部分结果', async () => {
    const dir = makeTempDir();
    const older = path.join(dir, 'older.jsonl');
    const newer = path.join(dir, 'newer.jsonl');
    fs.writeFileSync(older, msgLine('old', 'deploy rollback 旧会话'), 'utf8');
    fs.writeFileSync(newer, msgLine('new', 'deploy rollback 新会话'), 'utf8');
    const now = Date.now() / 1000;
    fs.utimesSync(older, now - 3_600, now - 3_600);
    fs.utimesSync(newer, now, now);

    const full = await searchSessionTranscripts({ sessionsDir: dir, query: 'deploy rollback' });
    expect(full.hits.map((h) => h.entryId).sort()).toEqual(['new', 'old']);
    expect(full.truncated).toBe(false);

    const partial = await searchSessionTranscripts({
      sessionsDir: dir,
      query: 'deploy rollback',
      budget: { maxBytes: 1 },
    });
    expect(partial.hits.map((h) => h.entryId)).toEqual(['new']);
    expect(partial.truncated).toBe(true);
  });

  it('模型侧 session_search 只看当前项目已登记的会话，看不到其它项目', async () => {
    const root = makeTempDir('enso-svc-scope-');
    const sessionsDir = makeTempDir('enso-svc-scope-sessions-');
    const service = new MemoryV2Service({
      memoryRoot: () => root,
      sessionsDir: () => sessionsDir,
      llmResolver: async () => null,
      transcriptReader: async () => [],
      onChanged: () => {},
      isAutoDreamEnabled: () => false,
    });
    for (const projectId of ['alpha', 'beta']) {
      const sessionFile = path.join(sessionsDir, projectId, `${projectId}-s.jsonl`);
      fs.mkdirSync(path.dirname(sessionFile), { recursive: true });
      fs.writeFileSync(sessionFile, msgLine(`e-${projectId}`, `kafka 消费积压 ${projectId}`));
      await service.scheduleSessionDream({ sessionId: `${projectId}-s`, sessionFile, projectId });
    }
    // 未登记到任何 space 的游离会话也不可见
    fs.writeFileSync(path.join(sessionsDir, 'stray.jsonl'), msgLine('e-stray', 'kafka 消费积压'));

    const res = (await service.invokeTool(
      'session_search',
      { query: 'kafka 消费积压' },
      { projectId: 'alpha' }
    )) as { hits: { sessionId: string; projectId: string | null }[] };
    expect(res.hits.map((h) => [h.sessionId, h.projectId])).toEqual([['alpha-s', 'alpha']]);

    const noScope = (await service.invokeTool(
      'session_search',
      { query: 'kafka 消费积压' },
      null
    )) as {
      hits: unknown[];
    };
    expect(noScope.hits).toEqual([]);
    service.close();
  });

  it('Dream 的 session_search 在空间没有登记会话时不回退扫描其它项目', async () => {
    const dir = makeTempDir();
    const sessionsDir = makeTempDir('enso-dream-scope-sessions-');
    const store = new MemoryV2Store(dir);
    // 只有记忆、没有登记会话的空间（如 v1 迁移来的项目）也会被深度 Dream 审计
    store.writeDoc({
      spaceId: 'proj:alpha',
      relPath: 'experiences/kafka.md',
      title: 'kafka',
      body: 'kafka 消费积压排查',
      source: 'observed',
      allowResurrect: true,
    });
    const other = path.join(sessionsDir, 'beta', 'beta-s.jsonl');
    fs.mkdirSync(path.dirname(other), { recursive: true });
    fs.writeFileSync(other, msgLine('e-beta', 'kafka 消费积压 beta 项目私有细节'));

    let turn = 0;
    let searchOutput = '';
    const mockComplete: Complete = async (_sys, user) => {
      turn += 1;
      if (turn === 1) {
        return JSON.stringify({ actions: [{ action: 'session_search', query: 'kafka 消费积压' }] });
      }
      searchOutput = user;
      return JSON.stringify({ action: 'finish', summary: 'done' });
    };

    await runAgenticDream(store, 'proj:alpha', mockComplete, {
      sessionsDir,
      allowWithoutSignals: true,
    });
    expect(searchOutput).toContain('No session matches');
    expect(searchOutput).not.toContain('beta 项目私有细节');
    store.close();
  });

  it('migrateV1ToV2 自动备份旧 memory.db、只迁 active+latest 并写入可撤回 Diff', async () => {
    const memoryRoot = makeTempDir('enso-migrate-root-');
    const v1Db = new Database(path.join(memoryRoot, 'memory.db'));
    v1Db.exec(`
      CREATE TABLE memories (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        content TEXT NOT NULL,
        unit_type TEXT NOT NULL,
        importance REAL NOT NULL,
        space_id TEXT NOT NULL,
        is_latest INTEGER NOT NULL DEFAULT 1,
        lifecycle_state TEXT NOT NULL DEFAULT 'active',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        hit_count INTEGER NOT NULL DEFAULT 0
      );
    `);
    const ins = v1Db.prepare(`
      INSERT INTO memories (id, title, content, unit_type, importance, space_id, is_latest, lifecycle_state, created_at, updated_at, hit_count)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    ins.run(
      'm1',
      '中文回复偏好',
      '始终使用简洁中文回复，不输出多余总结。',
      'preference',
      0.9,
      'global',
      1,
      'active',
      '2026-11-01T00:00:00.000Z',
      '2026-11-01T00:00:00.000Z',
      3
    );
    ins.run(
      'm2-old',
      '旧架构',
      '旧版本使用本地向量。',
      'decision',
      0.8,
      'proj:enso',
      0,
      'active',
      '2026-11-01T00:00:00.000Z',
      '2026-11-01T00:00:00.000Z',
      1
    );
    ins.run(
      'm2-new',
      '新架构',
      '新版本改为 Markdown + FTS5。',
      'decision',
      0.9,
      'proj:enso',
      1,
      'active',
      '2026-11-10T00:00:00.000Z',
      '2026-11-10T00:00:00.000Z',
      5
    );
    v1Db.close();

    const store = new MemoryV2Store(path.join(memoryRoot, 'v2'));
    const beforeStatus = getV1MigrationStatus(memoryRoot, store);
    expect(beforeStatus.hasV1Db).toBe(true);
    expect(beforeStatus.v1ActiveCount).toBe(2); // 旧架构已被 replaces，不计入
    expect(beforeStatus.v1SpaceCount).toBe(2);

    const result = await migrateV1ToV2(memoryRoot, store, { useLlm: false });
    expect(result.ok).toBe(true);
    expect(result.backupCreated).toBe(true);
    expect(result.writtenDocs).toBe(2);
    expect(fs.existsSync(path.join(memoryRoot, 'memory.v1.backup.db'))).toBe(true);

    const hits = store.search({ query: 'Markdown FTS5', spaceIds: ['proj:enso'] });
    expect(hits.length).toBe(1);
    expect(hits[0].title).toBe('新架构');

    const afterStatus = getV1MigrationStatus(memoryRoot, store);
    expect(afterStatus.migrated).toBe(true);
    store.close();
  });

  it('旧版离线模型扫描与一键清理仅删 models / chat-models / llama-gpu-backends，保留 v2 与 v1 备份', () => {
    const userData = makeTempDir('enso-legacy-models-');
    const memoryRoot = path.join(userData, 'memory');
    const gpuDir = path.join(userData, 'llama-gpu-backends');
    const embDir = path.join(memoryRoot, 'models', 'local_qwen3-0.6b-gguf');
    const chatDir = path.join(memoryRoot, 'chat-models', 'gemma-1b');
    const metalDir = path.join(gpuDir, 'mac-arm64-metal');
    fs.mkdirSync(embDir, { recursive: true });
    fs.mkdirSync(chatDir, { recursive: true });
    fs.mkdirSync(metalDir, { recursive: true });
    fs.writeFileSync(path.join(embDir, 'weights.gguf'), Buffer.alloc(4096, 1));
    fs.writeFileSync(path.join(chatDir, 'chat.gguf'), Buffer.alloc(2048, 2));
    fs.writeFileSync(path.join(metalDir, 'llama-addon.node'), Buffer.alloc(1024, 4));
    fs.writeFileSync(path.join(memoryRoot, 'memory.v1.backup.db'), Buffer.alloc(512, 3));

    const store = new MemoryV2Store(path.join(memoryRoot, 'v2'));
    store.writeDoc({
      spaceId: 'global',
      relPath: 'profile.md',
      body: '保持存在',
      source: 'user_stated',
      allowResurrect: true,
    });

    const detected = inspectLegacyV1Models(memoryRoot, gpuDir);
    expect(detected.count).toBe(3);
    expect(detected.bytes).toBe(7168);

    const statusBefore = getV1MigrationStatus(memoryRoot, store, gpuDir);
    expect(statusBefore.legacyModelCount).toBe(3);
    expect(statusBefore.legacyModelBytes).toBe(7168);

    const cleaned = cleanupLegacyV1Models(memoryRoot, gpuDir);
    expect(cleaned).toEqual({ ok: true, removedCount: 3, freedBytes: 7168 });
    expect(fs.existsSync(path.join(memoryRoot, 'models'))).toBe(false);
    expect(fs.existsSync(path.join(memoryRoot, 'chat-models'))).toBe(false);
    expect(fs.existsSync(gpuDir)).toBe(false);
    // 备份与 v2 笔记完好无损
    expect(fs.existsSync(path.join(memoryRoot, 'memory.v1.backup.db'))).toBe(true);
    expect(store.readDoc('global', 'profile.md')?.body).toContain('保持存在');

    const statusAfter = getV1MigrationStatus(memoryRoot, store, gpuDir);
    expect(statusAfter.legacyModelCount).toBe(0);
    expect(statusAfter.legacyModelBytes).toBe(0);
    store.close();
  });

  it('Auto Dreaming 支持时间门槛（距离上次整理超过 12 小时时 1 个待整理会话即可触发）', async () => {
    const memoryRoot = makeTempDir('enso-autodream-');
    let llmCalls = 0;
    const svc = new MemoryV2Service({
      memoryRoot: () => memoryRoot,
      sessionsDir: () => memoryRoot,
      llmResolver: async () => async () => {
        llmCalls += 1;
        return JSON.stringify({ noop: true, rollout_summary: '', raw_memory: '' });
      },
      transcriptReader: async () => [{ role: 'user', text: '记住：以后所有构建都走 pnpm build' }],
      onChanged: () => {},
      isAutoDreamEnabled: () => true,
    });

    // 模拟上次 Dream 发生在 13 小时前（传入带显式信号的消息，确保不被零成本预过滤跳过）
    svc.getStore().setMeta('last_dream_at', new Date(Date.now() - 13 * 3_600_000).toISOString());

    await svc.scheduleSessionDream({
      sessionId: 'sess-overdue',
      sessionFile: path.join(memoryRoot, 'sess-overdue.jsonl'),
      projectId: 'p1',
      toEntryId: 'e1',
    });

    // 等待异步 auto dream 完成
    await new Promise((r) => setTimeout(r, 30));
    expect(llmCalls).toBe(1);
    svc.close();
  });

  it('Stage 1 不靠脆弱关键词正则误杀短事实，而是靠用户优先压缩 + 增量切片 + 同空间多会话合批省 Token', async () => {
    // 1. 仅跳过真正空壳对话；不含“记住/以后”的短高价值事实绝不被误杀
    expect(isEmptyTranscript([{ role: 'user', text: '   ' }])).toBe(true);
    expect(isEmptyTranscript([{ role: 'user', text: '在吗' }])).toBe(true);
    expect(
      isEmptyTranscript([
        { role: 'user', text: '生产库在 ap-northeast-1，发版脚本是 pnpm release:prod' },
      ])
    ).toBe(false);

    // 2. 用户优先压缩：保留用户发言，折叠助手代码块
    const compact = buildStage1CompactTranscript([
      { role: 'user', text: '提交前必须跑 biome check。' },
      {
        role: 'assistant',
        text: `好的，示例代码如下：\n\`\`\`ts\n${'const a = 1;\n'.repeat(80)}\`\`\`\n已记录。`,
      },
    ]);
    expect(compact).toContain('提交前必须跑 biome check');
    expect(compact).toContain('[code omitted]');
    expect(compact.length).toBeLessThan(500);

    // 3. 增量切片只取 processedEntryId 之后
    const delta = sliceMessagesAfter(
      [
        { role: 'user', text: '旧轮次', entryId: 'e1' },
        { role: 'assistant', text: '旧回复', entryId: 'e2' },
        { role: 'user', text: '新轮次：改用 SQLite', entryId: 'e3' },
      ],
      'e2'
    );
    expect(delta).toHaveLength(1);
    expect(delta[0].text).toContain('改用 SQLite');

    // 4. 同空间 3 个会话自动打包成 1 次 Stage 1 LLM 调用（非 3 次）
    const dir = makeTempDir();
    const store = new MemoryV2Store(dir);
    for (const sid of ['s1', 's2', 's3']) {
      markSessionPendingDream(store, {
        sessionId: sid,
        spaceId: 'proj:demo',
        sessionFile: `${sid}.jsonl`,
        lastEntryId: 'e1',
      });
    }
    let stage1Calls = 0;
    const res = await runDreamCycle(
      store,
      async (file) => [
        { role: 'user', text: `来自 ${file} 的真实环境信息：生产区在东京 ap-northeast-1。` },
      ],
      async (sys) => {
        if (sys === DREAM_STAGE1_SYSTEM_PROMPT) {
          stage1Calls += 1;
          return JSON.stringify({ noop: true, rollout_summary: '', raw_memory: '' });
        }
        return JSON.stringify({ summary: 'No changes', operations: [] });
      }
    );
    expect(res.sessionsScanned).toBe(3);
    expect(stage1Calls).toBe(1);
    store.close();
  });

  it('Stage 2 全量目录可见、标注 30 天冷记忆，并硬截断单轮超额新建文件（<= 2 篇）', async () => {
    const dir = makeTempDir();
    const store = new MemoryV2Store(dir);
    const oldDate = new Date(Date.now() - 45 * 86_400_000);

    // 写入 18 篇旧记忆（其中 1 篇是 45 天前 0 引用的 observed 冷记忆，1 篇是 user_stated 受保护）
    for (let i = 1; i <= 17; i++) {
      store.writeDoc({
        spaceId: 'proj:demo',
        relPath: `experiences/topic-${i}.md`,
        title: `主题 ${i}`,
        body: `历史经验 ${i}`,
        source: i === 1 ? 'user_stated' : 'observed',
        allowResurrect: true,
        now: oldDate,
      });
    }
    const docs = store.listDocs('proj:demo');
    expect(isStaleCandidateDoc(docs.find((d) => d.relPath === 'experiences/topic-1.md')!)).toBe(
      false
    );
    expect(isStaleCandidateDoc(docs.find((d) => d.relPath === 'experiences/topic-2.md')!)).toBe(
      true
    );

    // 写入一条 Stage 1 信号
    await runDreamStage1(
      store,
      {
        sessionId: 'sess-big',
        spaceId: 'proj:demo',
        sessionFile: 'big.jsonl',
        messages: [{ role: 'user', text: '记住：我们定案了 4 个新规范。' }],
      },
      async () =>
        JSON.stringify({
          noop: false,
          rollout_summary: '用户拍板新规范',
          raw_memory: '- 新规范 1/2/3/4',
        })
    );

    let capturedUserPrompt = '';
    const res = await runDreamStage2(store, 'proj:demo', async (_sys, user) => {
      capturedUserPrompt = user;
      return JSON.stringify({
        summary: '尝试新建 4 篇 + 更新 1 篇',
        operations: [
          { op: 'upsert', path: 'experiences/topic-17.md', title: '更新 17', body: '已更新 17' },
          { op: 'upsert', path: 'decisions/new-1.md', title: '新 1', body: '正文 1' },
          { op: 'upsert', path: 'decisions/new-2.md', title: '新 2', body: '正文 2' },
          { op: 'upsert', path: 'decisions/new-3.md', title: '新 3', body: '正文 3' },
          { op: 'upsert', path: 'decisions/new-4.md', title: '新 4', body: '正文 4' },
        ],
      });
    });

    // 第 17 篇依然出现在全量目录里，且冷记忆带 STALE_CANDIDATE 标记
    expect(capturedUserPrompt).toContain('experiences/topic-17.md');
    expect(capturedUserPrompt).toContain('[STALE_CANDIDATE: 0 hits >30d]');
    // 1 篇原地更新 + 至多 DREAM_MAX_NEW_DOCS_PER_CYCLE (2) 篇新建 = 3
    expect(res.applied).toBe(1 + DREAM_MAX_NEW_DOCS_PER_CYCLE);
    expect(store.readDoc('proj:demo', 'decisions/new-1.md')).not.toBeNull();
    expect(store.readDoc('proj:demo', 'decisions/new-2.md')).not.toBeNull();
    expect(store.readDoc('proj:demo', 'decisions/new-3.md')).toBeNull();
    store.close();
  });

  it('自由语义目录与 [[Wiki]] 互链随写入落库并在 rebuildIndexFromDisk 后无损恢复', () => {
    const dir = makeTempDir();
    const store = new MemoryV2Store(dir);
    store.writeDoc({
      spaceId: 'proj:enso',
      relPath: 'release/notarization.md',
      title: 'macOS 公证流程',
      body: '打包公证详见 [[infra/signing/apple.md|苹果签名配置]]。',
      source: 'user_stated',
      allowResurrect: true,
    });
    store.writeDoc({
      spaceId: 'proj:enso',
      relPath: 'infra/signing/apple.md',
      title: '苹果签名配置',
      body: 'Developer ID 证书配置。',
      source: 'user_stated',
      allowResurrect: true,
    });

    expect(store.readDoc('proj:enso', 'release/notarization.md')?.links).toEqual([
      'infra/signing/apple.md',
    ]);
    store.rebuildIndexFromDisk();
    const spaces = store.listSpaces();
    const note = spaces[0].docs.find((d) => d.relPath === 'release/notarization.md');
    expect(note?.links).toEqual(['infra/signing/apple.md']);
    store.close();
  });

  it('深度 Agentic Dream：只读代码核验沙箱严格拦截越界与密钥文件', () => {
    const repoDir = makeTempDir('enso-repo-');
    const outsideDir = makeTempDir('enso-outside-');
    fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(repoDir, 'src', 'app.ts'),
      'export const API_ENDPOINT = "https://api.example.com";\nconst secret = "sk-1234567890abcdefghijklmnop";\n'
    );
    fs.writeFileSync(path.join(repoDir, '.env'), 'OPENAI_API_KEY=sk-secret-value\n');
    fs.writeFileSync(path.join(outsideDir, 'outside.txt'), 'secret outside');
    fs.symlinkSync(path.join(outsideDir, 'outside.txt'), path.join(repoDir, 'escape-link.txt'));

    // 越界、符号链接逃逸与 .env 必须拦截
    expect(resolveSafeProjectPath(repoDir, '../outside.txt').ok).toBe(false);
    expect(resolveSafeProjectPath(repoDir, 'escape-link.txt').ok).toBe(false);
    expect(resolveSafeProjectPath(repoDir, '.env').ok).toBe(false);

    // 合法源码可查、可搜、可读且脱敏密钥
    expect(sandboxCodeFind(repoDir, 'app.ts')).toEqual(['src/app.ts']);
    expect(sandboxCodeFind(repoDir, '.env')).toEqual([]);
    const grepHits = sandboxCodeGrep(repoDir, 'API_ENDPOINT');
    expect(grepHits).toHaveLength(1);
    expect(grepHits[0].file).toBe('src/app.ts');

    const readRes = sandboxCodeRead(repoDir, 'src/app.ts', 1, 20);
    expect(readRes.ok).toBe(true);
    if (readRes.ok) {
      expect(readRes.content).toContain('API_ENDPOINT');
      expect(readRes.content).not.toContain('sk-1234567890abcdefghijklmnop');
    }
  });

  it('深度 Agentic Dream：多轮自主核验代码库、修正过期路径、守住 Tombstone 且支持一键撤回', async () => {
    const dir = makeTempDir();
    const repoDir = makeTempDir('enso-agentic-repo-');
    const sessionsDir = makeTempDir('enso-agentic-sessions-');
    fs.mkdirSync(path.join(repoDir, 'src', 'memoryV2'), { recursive: true });
    fs.writeFileSync(
      path.join(repoDir, 'src', 'memoryV2', 'store.ts'),
      'export class MemoryV2Store {}\n'
    );

    const store = new MemoryV2Store(dir);
    // 预置一条过期的架构记忆 + 一条用户显式删除的 Tombstone
    store.writeDoc({
      spaceId: 'proj:enso',
      relPath: 'architecture/memory.md',
      title: '记忆模块入口',
      body: '旧入口在 src/memoryService/index.ts。',
      source: 'observed',
      allowResurrect: true,
    });
    store.writeDoc({
      spaceId: 'proj:enso',
      relPath: 'experiences/noise.md',
      title: '过期噪声',
      body: '临时排障笔记',
      source: 'observed',
      allowResurrect: true,
    });
    store.writeDoc({
      spaceId: 'proj:enso',
      relPath: 'preferences/forbidden.md',
      title: '禁止复活',
      body: '用户已忘掉',
      source: 'user_stated',
      allowResurrect: true,
    });
    store.deleteDoc('proj:enso', 'preferences/forbidden.md', 'user_forgot');

    let turn = 0;
    const seenCacheIds: (string | undefined)[] = [];
    const seenRetentions: (string | undefined)[] = [];
    const seenTurn0Prefixes: string[] = [];
    const seenMsgCounts: number[] = [];
    const mockComplete: Complete = async (_sys, user, opts) => {
      turn += 1;
      seenCacheIds.push(opts?.cacheSessionId);
      seenRetentions.push(opts?.cacheRetention);
      seenMsgCounts.push(opts?.messages?.length ?? 0);
      if (opts?.messages?.[0]) seenTurn0Prefixes.push(opts.messages[0].content);
      if (turn === 1) {
        return JSON.stringify({
          actions: [
            { action: 'memory_read', path: 'architecture/memory.md' },
            { action: 'code_find', pattern: 'store.ts' },
            { action: 'code_read', path: 'src/memoryV2/store.ts', startLine: 1, endLine: 20 },
          ],
        });
      }
      if (turn === 2) {
        // 确认第 1 轮的工具结果已回传给模型，且多轮 messages 严格只追加不改写前缀
        expect(user).toContain('src/memoryV2/store.ts');
        expect(user).toContain('MemoryV2Store');
        return JSON.stringify({
          actions: [
            {
              action: 'memory_write',
              path: 'architecture/memory.md',
              title: '记忆模块入口',
              abstract: '记忆核心已迁移至 src/memoryV2/store.ts',
              keywords: ['MemoryV2Store', '记忆', 'storage'],
              body: '当前记忆存储位于 `src/memoryV2/store.ts`，参见 [[decisions/memory-v2.md]]。',
              reason: 'verified against codebase',
            },
            {
              action: 'memory_write',
              path: 'preferences/forbidden.md',
              title: '尝试复活',
              body: '不应被写入',
            },
            {
              action: 'memory_delete',
              path: 'experiences/noise.md',
              reason: 'obsolete noise',
            },
          ],
        });
      }
      return JSON.stringify({
        action: 'finish',
        summary: '已核验代码库并修正记忆入口，同时清理 1 篇过期噪声',
      });
    };

    const res = await runAgenticDream(store, 'proj:enso', mockComplete, {
      sessionsDir,
      projectRoot: repoDir,
      allowWithoutSignals: true,
    });

    expect(res.stepsExecuted).toBe(3);
    expect(res.codeChecks).toBe(2);
    expect(res.applied).toBe(2); // 1 update + 1 delete；Tombstone 被阻断
    expect(res.diffId).toBeTruthy();

    // 验证多轮 Prompt Cache 复用契约：同一 cacheSessionId、short 保留档、消息只追加且 Turn 0 前缀逐字不变
    expect(new Set(seenCacheIds).size).toBe(1);
    expect(seenCacheIds[0]).toMatch(/^memory-deep-dream:proj:enso:/);
    expect(seenRetentions).toEqual(['short', 'short', 'short']);
    expect(seenMsgCounts).toEqual([1, 3, 5]);
    expect(new Set(seenTurn0Prefixes).size).toBe(1);

    const updated = store.readDoc('proj:enso', 'architecture/memory.md');
    expect(updated?.body).toContain('src/memoryV2/store.ts');
    expect(updated?.links).toEqual(['decisions/memory-v2.md']);
    expect(store.readDoc('proj:enso', 'experiences/noise.md')).toBeNull();
    expect(store.readDoc('proj:enso', 'preferences/forbidden.md')).toBeNull();

    // 一键撤回恢复全部改动
    const undo = store.undoDiff(res.diffId!);
    expect(undo.ok).toBe(true);
    expect(store.readDoc('proj:enso', 'architecture/memory.md')?.body).toContain(
      'src/memoryService/index.ts'
    );
    expect(store.readDoc('proj:enso', 'experiences/noise.md')).not.toBeNull();
    store.close();
  });

  it('自动睡眠整理与深度整理周期解耦：3 会话走快速整理，满 24 小时才升级为深度整理', async () => {
    const root = makeTempDir('enso-svc-cadence-');
    const sessionsDir = makeTempDir('enso-svc-sessions-');
    const triggeredModes: string[] = [];

    const service = new MemoryV2Service({
      memoryRoot: () => root,
      sessionsDir: () => sessionsDir,
      llmResolver: async () => null,
      transcriptReader: async () => [],
      onChanged: () => {},
      isAutoDreamEnabled: () => true,
      isDeepDreamEnabled: () => true,
    });

    const origRunDreamNow = service.runDreamNow.bind(service);
    service.runDreamNow = async (opts = {}) => {
      triggeredModes.push(opts.mode ?? 'auto');
      return {
        ok: true,
        mode: opts.mode === 'deep' ? 'deep' : 'fast',
        sessionsScanned: 0,
        stage1Extracted: 0,
        stage1Noop: 0,
        stage2Applied: 0,
        diffId: null,
        summary: 'mocked',
      };
    };
    void origRunDreamNow;

    // 刚跑过深度整理（1 小时前）：累积 3 个新会话应只触发 fast，而不是 deep
    service
      .getStore()
      .setMeta('last_deep_dream_at', new Date(Date.now() - 3_600_000).toISOString());
    for (let i = 1; i <= 3; i++) {
      await service.scheduleSessionDream({
        sessionId: `s-${i}`,
        sessionFile: path.join(sessionsDir, `s-${i}.jsonl`),
        projectId: 'enso',
        toEntryId: `e-${i}`,
      });
    }
    expect(triggeredModes).toEqual(['fast']);

    // 把上次深度整理回拨到 25 小时前：新会话到达后升级触发 deep
    service
      .getStore()
      .setMeta('last_deep_dream_at', new Date(Date.now() - 25 * 3_600_000).toISOString());
    await service.scheduleSessionDream({
      sessionId: 's-4',
      sessionFile: path.join(sessionsDir, 's-4.jsonl'),
      projectId: 'enso',
      toEntryId: 'e-4',
    });
    expect(triggeredModes).toEqual(['fast', 'deep']);
    service.close();
  });

  it('延迟迁移防覆盖：升级后已在 v2 新建同名文件时，LLM 与离线迁移均避让到 migrated/ 绝不覆盖新版', async () => {
    const pre = new Set(['profile.md', 'decisions/storage.md']);
    const used = new Set<string>();
    expect(resolveNonCollidingMigrationPath('profile.md', pre, used)).toBe(
      'migrated/profile-v1.md'
    );
    expect(resolveNonCollidingMigrationPath('decisions/storage.md', pre, used)).toBe(
      'migrated/decisions/storage-v1.md'
    );
    expect(resolveNonCollidingMigrationPath('decisions/new-topic.md', pre, used)).toBe(
      'decisions/new-topic.md'
    );

    // 端到端验证：v2 已有新版 profile.md，再触发 LLM 迁移且模型输出了 profile.md，必须自动避让不覆盖新版
    const memoryRoot = makeTempDir('enso-mig-safe-');
    const v1Db = new Database(path.join(memoryRoot, 'memory.db'));
    v1Db.exec(`
      CREATE TABLE memories (
        id TEXT PRIMARY KEY,
        title TEXT,
        content TEXT,
        unit_type TEXT,
        importance REAL,
        space_id TEXT,
        is_latest INTEGER,
        lifecycle_state TEXT,
        created_at TEXT,
        updated_at TEXT,
        hit_count INTEGER
      );
      INSERT INTO memories VALUES
        ('u1', '旧画像', '旧版习惯：用英文回复', 'preference', 0.8, 'global', 1, 'active', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', 3);
    `);
    v1Db.close();

    const store = new MemoryV2Store(path.join(memoryRoot, 'v2'));
    store.writeDoc({
      spaceId: 'global',
      relPath: 'profile.md',
      title: '新版画像',
      body: '升级后新写的规则：简洁中文回复',
      source: 'user_stated',
      allowResurrect: true,
    });

    const mockComplete: Complete = async (_sys, user) => {
      // 确认已有文件清单已告知模型
      expect(user).toContain('profile.md');
      // 模拟模型“不听话”仍然试图写入 profile.md，验证代码层硬保底生效
      return JSON.stringify({
        summary: 'migrated',
        operations: [
          {
            op: 'upsert',
            path: 'profile.md',
            title: '旧画像',
            abstract: '旧版习惯',
            body: '旧版习惯：用英文回复',
          },
        ],
      });
    };

    const res = await migrateV1ToV2(memoryRoot, store, { useLlm: true, complete: mockComplete });
    expect(res.ok).toBe(true);
    expect(res.writtenDocs).toBe(1);
    // 新版 profile.md 完好无损，旧版被安全落盘到 migrated/profile-v1.md
    expect(store.readDoc('global', 'profile.md')?.body).toContain('升级后新写的规则');
    expect(store.readDoc('global', 'migrated/profile-v1.md')?.body).toContain('旧版习惯');
    store.close();
  });

  it('千条级大规模迁移优化：信号精选 Top 120 + 大空间离线按类聚合防爆 + 4 路并发与批间目录感知', async () => {
    const nowMs = Date.parse('2026-11-30T12:00:00Z');
    const staleDate = '2026-08-01T00:00:00Z';
    const freshDate = '2026-11-28T00:00:00Z';

    // 1. 验证 selectHighSignalV1Rows：500 条中精选 Top 120，零命中旧 event 被剪枝，命中项与 preference 优先入选
    const syntheticRows: V1MemoryRow[] = [];
    for (let i = 0; i < 400; i++) {
      syntheticRows.push({
        id: `noise-${i}`,
        title: `旧事件 ${i}`,
        content: `临时事件内容 ${i}`,
        unit_type: i % 2 === 0 ? 'event' : 'decision',
        importance: 0.4,
        space_id: 'proj:huge',
        created_at: staleDate,
        updated_at: staleDate,
        hit_count: 0,
      });
    }
    for (let i = 0; i < 20; i++) {
      syntheticRows.push({
        id: `hit-${i}`,
        title: `高频命中记忆 ${i}`,
        content: `经常被召回的约束 ${i}`,
        unit_type: 'decision',
        importance: 0.7,
        space_id: 'proj:huge',
        created_at: staleDate,
        updated_at: staleDate,
        hit_count: 5,
      });
    }
    syntheticRows.push({
      id: 'pref-important',
      title: '中文简洁回复',
      content: '不要输出冗长总结',
      unit_type: 'preference',
      importance: 0.9,
      space_id: 'proj:huge',
      created_at: freshDate,
      updated_at: freshDate,
      hit_count: 0,
    });

    const selected = selectHighSignalV1Rows(syntheticRows, MIGRATE_MAX_ROWS_PER_SPACE, nowMs);
    expect(selected).toHaveLength(MIGRATE_MAX_ROWS_PER_SPACE);
    expect(selected.filter((r) => r.id.startsWith('hit-'))).toHaveLength(20);
    expect(selected.some((r) => r.id === 'pref-important')).toBe(true);
    // 过期 0 命中 event 已被剪枝
    expect(selected.some((r) => r.unit_type === 'event' && r.hit_count === 0)).toBe(false);

    // 2. 验证大空间（150 条）离线导出自动按类聚合成 <= 4 篇档案（绝不吐出 150 个碎文件）
    const memoryRoot = makeTempDir('enso-mig-scale-');
    const v1Db = new Database(path.join(memoryRoot, 'memory.db'));
    v1Db.exec(`
      CREATE TABLE memories (
        id TEXT PRIMARY KEY, title TEXT, content TEXT, unit_type TEXT,
        importance REAL, space_id TEXT, is_latest INTEGER,
        lifecycle_state TEXT, created_at TEXT, updated_at TEXT, hit_count INTEGER
      );
    `);
    const ins = v1Db.prepare('INSERT INTO memories VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)');
    for (let i = 0; i < 150; i++) {
      const types = ['preference', 'decision', 'procedure', 'fact'];
      ins.run(
        `big-${i}`,
        `决策主题 ${i}`,
        `详细约束说明 ${i}`,
        types[i % 4],
        0.75,
        'proj:big',
        'active',
        freshDate,
        freshDate,
        i % 10 === 0 ? 3 : 0
      );
    }
    v1Db.close();

    const offlineStore = new MemoryV2Store(path.join(memoryRoot, 'v2-offline'));
    const offlineRes = await migrateV1ToV2(memoryRoot, offlineStore, { useLlm: false });
    expect(offlineRes.ok).toBe(true);
    expect(offlineRes.writtenDocs).toBeLessThanOrEqual(4);
    expect(offlineStore.listDocs('proj:big').length).toBeLessThanOrEqual(4);
    offlineStore.close();

    // 3. 验证 LLM 浓缩迁移：150 条精选 120 条只发 2 批（60+60），第 2 批感知第 1 批目录并原地合并
    const llmStore = new MemoryV2Store(path.join(memoryRoot, 'v2-llm'));
    const capturedPrompts: string[] = [];
    const llmRes = await migrateV1ToV2(memoryRoot, llmStore, {
      useLlm: true,
      concurrency: 4,
      complete: async (_sys, user) => {
        capturedPrompts.push(user);
        if (capturedPrompts.length === 1) {
          return JSON.stringify({
            summary: 'batch 1',
            operations: [
              {
                op: 'upsert',
                path: 'decisions/core.md',
                title: '核心决策',
                abstract: '第一批核心决策',
                body: '第一批要点',
              },
            ],
          });
        }
        return JSON.stringify({
          summary: 'batch 2 merged',
          operations: [
            {
              op: 'upsert',
              path: 'decisions/core.md',
              title: '核心决策（已合并）',
              abstract: '合并两批后的核心决策',
              body: '第一批 + 第二批合并要点',
            },
          ],
        });
      },
    });
    expect(llmRes.ok).toBe(true);
    expect(capturedPrompts).toHaveLength(2);
    expect(capturedPrompts[1]).toContain('decisions/core.md');
    expect(llmStore.readDoc('proj:big', 'decisions/core.md')?.body).toContain('第一批 + 第二批');
    llmStore.close();
  });

  it('formatBoundedWorkspaceCatalog 强制 60 行目录上限防爆并保留高热度与冷记忆候选', () => {
    const dir = makeTempDir('enso-cat-bound-');
    const store = new MemoryV2Store(dir);
    const oldDate = new Date(Date.now() - 45 * 86_400_000);
    for (let i = 1; i <= 85; i++) {
      store.writeDoc({
        spaceId: 'proj:giant',
        relPath: `experiences/item-${i}.md`,
        title: `条目 ${i}`,
        body: `内容 ${i}`,
        source: 'observed',
        allowResurrect: true,
        now: oldDate,
      });
    }
    const catalog = formatBoundedWorkspaceCatalog(store.listDocs('proj:giant'));
    const lines = catalog.split('\n');
    expect(lines).toHaveLength(DREAM_CATALOG_MAX_ENTRIES + 1);
    expect(lines[lines.length - 1]).toContain('25 more files omitted');
    expect(catalog).toContain('[STALE_CANDIDATE: 0 hits >30d]');
    store.close();
  });

  it('深度整理全程上报实时进度，执行结束后自动清空 dreamProgress', async () => {
    const root = makeTempDir('enso-deep-prog-');
    const sessionsDir = makeTempDir('enso-deep-prog-sessions-');
    const repoDir = makeTempDir('enso-deep-prog-repo-');
    fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repoDir, 'src/app.ts'), 'export const app = 1;\n', 'utf8');

    const observedPhases: string[] = [];
    const observedActions: string[] = [];
    let turn = 0;

    let serviceRef: MemoryV2Service | null = null;
    const service = new MemoryV2Service({
      memoryRoot: () => root,
      sessionsDir: () => sessionsDir,
      projectRootResolver: (sp) => (sp === 'proj:demo' ? repoDir : null),
      llmResolver: async () => async () => {
        turn += 1;
        if (turn === 1) {
          return JSON.stringify({
            actions: [{ action: 'code_find', pattern: 'app.ts' }],
          });
        }
        return JSON.stringify({ action: 'finish', summary: '核验完成' });
      },
      transcriptReader: async () => [],
      onChanged: () => {
        const p = serviceRef?.getStats().dreamProgress;
        if (p) {
          observedPhases.push(p.phase);
          if (p.lastAction) observedActions.push(p.lastAction);
        }
      },
      isAutoDreamEnabled: () => true,
      isDeepDreamEnabled: () => true,
    });
    serviceRef = service;

    service.getStore().writeDoc({
      spaceId: 'proj:demo',
      relPath: 'context.md',
      title: '项目入口',
      body: '入口文件是 src/app.ts',
      source: 'observed',
      allowResurrect: true,
    });

    const res = await service.runDreamNow({ mode: 'deep' });
    expect(res.ok).toBe(true);
    expect(res.mode).toBe('deep');
    expect(observedPhases).toContain('stage1');
    expect(observedPhases).toContain('verifying');
    expect(observedPhases).toContain('finalizing');
    expect(observedActions).toContain('code_find(app.ts)');
    // 结束后进度自动清零，不残留进度条
    expect(service.getStats().dreamProgress).toBeNull();
    service.close();
  });

  it('store.listSpaces 默认按活跃度排序且返回 totalUsage/lastActiveAt/activityScore', () => {
    const dir = makeTempDir('enso-space-sort-');
    const store = new MemoryV2Store(dir);
    const oldDate = new Date(Date.now() - 60 * 86_400_000);
    const nowDate = new Date();

    // 老旧大空间：6 篇文档、0 命中、60 天前
    for (let i = 1; i <= 6; i++) {
      store.writeDoc({
        spaceId: 'proj:stale',
        relPath: `experiences/old-${i}.md`,
        title: `旧记录 ${i}`,
        body: `旧内容 ${i}`,
        source: 'migrated',
        allowResurrect: true,
        now: oldDate,
      });
    }
    // 近期热空间：1 篇文档，被读取命中 4 次
    store.writeDoc({
      spaceId: 'proj:active',
      relPath: 'decisions/hot.md',
      title: '热决策',
      body: '刚刚命中',
      source: 'user_stated',
      allowResurrect: true,
      now: nowDate,
    });
    for (let i = 0; i < 4; i++) {
      store.readDoc('proj:active', 'decisions/hot.md', { recordUsage: true });
    }
    // 全局空间：1 篇老文档，仍必须置顶
    store.writeDoc({
      spaceId: 'global',
      relPath: 'profile.md',
      title: '全局画像',
      body: '规则',
      source: 'user_stated',
      allowResurrect: true,
      now: oldDate,
    });

    const spaces = store.listSpaces();
    expect(spaces.map((s) => s.spaceId)).toEqual(['global', 'proj:active', 'proj:stale']);
    const active = spaces[1];
    expect(active.totalUsage).toBe(4);
    expect(active.lastActiveAt).toBeTruthy();
    expect((active.activityScore ?? 0) > (spaces[2].activityScore ?? 0)).toBe(true);
    store.close();
  });

  it('Stage 2 拦截模型输出的占位/不执行 delete，防止误删已有记忆', async () => {
    expect(isPlaceholderDeleteReason('占位：本操作不执行，仅示意——本次保留不删')).toBe(true);
    expect(isPlaceholderDeleteReason('placeholder dry-run do not delete')).toBe(true);
    expect(isPlaceholderDeleteReason('superseded by newer architecture decision')).toBe(false);

    const dir = makeTempDir('enso-placeholder-del-');
    const store = new MemoryV2Store(dir);
    store.writeDoc({
      spaceId: 'proj:safe',
      relPath: 'decisions/v1-decisions.md',
      title: '历史决策汇总',
      body: '重要历史决策内容',
      source: 'migrated',
      allowResurrect: true,
    });
    store.db
      .prepare(
        `INSERT INTO session_cursors
         (session_id, space_id, session_file, stage1_status, rollout_summary, raw_memory, consumed_in_s2, updated_at)
         VALUES ('s-guard', 'proj:safe', '/tmp/s.jsonl', 'done', '新增部署策略', '- 按需部署', 0, ?)`
      )
      .run(new Date().toISOString());

    const res = await runDreamStage2(store, 'proj:safe', async () =>
      JSON.stringify({
        summary: '更新部署策略',
        operations: [
          {
            op: 'delete',
            path: 'decisions/v1-decisions.md',
            reason: '占位：本操作不执行，仅示意——本次保留不删。',
          },
          {
            op: 'upsert',
            path: 'decisions/deploy.md',
            title: '按需部署',
            abstract: '改为按需触发',
            body: '部署改为按需触发。',
            reason: '新决策',
          },
        ],
      })
    );

    expect(res.applied).toBe(1);
    // 占位 delete 被安全拦截，原文件完好无损
    expect(store.readDoc('proj:safe', 'decisions/v1-decisions.md')).not.toBeNull();
    const deployDoc = store.readDoc('proj:safe', 'decisions/deploy.md');
    expect(deployDoc).not.toBeNull();
    // 血缘来源自动带出 session_cursors 提炼摘要
    expect(deployDoc?.derivedSessions).toEqual([
      expect.objectContaining({
        sessionId: 's-guard',
        rolloutSummary: '新增部署策略',
      }),
    ]);
    store.close();
  });

  it('sanitizeMemoryKeywords 过滤截断碎片与停用词并保留双语有效缩写，writeDoc 自动清洗', () => {
    expect(
      sanitizeMemoryKeywords([
        'di',
        'to',
        'a',
        '好',
        '42',
        '---',
        'PR',
        'pr',
        'UI',
        'Go',
        'v2',
        'FTS5',
        '会话锁',
        '2026',
      ])
    ).toEqual(['PR', 'UI', 'Go', 'v2', 'FTS5', '会话锁', '2026']);

    const dir = makeTempDir('enso-kw-clean-');
    const store = new MemoryV2Store(dir);
    const res = store.writeDoc({
      spaceId: 'global',
      relPath: 'profile.md',
      title: '用户画像',
      keywords: ['di', 'x', 'PR', '沟通风格', 'pr', 'UI'],
      body: '回答简洁，中文为主。',
      source: 'user_stated',
      allowResurrect: true,
    });
    expect(res.status).toBe('written');
    if (res.status === 'written') {
      expect(res.doc.keywords).toEqual(['PR', '沟通风格', 'UI']);
    }
    store.close();
  });

  it('memory_read 对超长历史汇总做安全截断并附带章节大纲，短文档与 store.readDoc 保持原样', async () => {
    const sections = Array.from(
      { length: 25 },
      (_, i) => `## 历史决策 ${i + 1}\n${'详细背景与架构权衡记录。'.repeat(28)}`
    ).join('\n\n');
    expect(sections.length).toBeGreaterThan(MEMORY_READ_MAX_CHARS);

    const bounded = formatBoundedMemoryReadContent(sections);
    expect(bounded.truncated).toBe(true);
    expect(bounded.totalChars).toBe(sections.length);
    expect(bounded.content.length).toBeLessThanOrEqual(MEMORY_READ_MAX_CHARS);
    expect(bounded.content).toContain('truncated:');
    expect(bounded.content).toContain('历史决策 1');
    expect(bounded.headings?.length).toBeGreaterThan(10);

    const dir = makeTempDir('enso-read-bound-');
    const svc = new MemoryV2Service({
      memoryRoot: () => dir,
      sessionsDir: () => path.join(dir, 'sessions'),
      llmResolver: async () => null,
      transcriptReader: async () => [],
      onChanged: () => {},
      isAutoDreamEnabled: () => false,
    });
    svc.getStore().writeDoc({
      spaceId: 'proj:big',
      relPath: 'decisions/v1-decisions.md',
      title: '历史决策汇总',
      body: sections,
      source: 'migrated',
      allowResurrect: true,
    });
    svc.getStore().writeDoc({
      spaceId: 'proj:big',
      relPath: 'decisions/short.md',
      title: '短决策',
      body: '保持极简。',
      source: 'observed',
      allowResurrect: true,
    });

    const bigRes = (await svc.invokeTool(
      'read',
      { path: 'decisions/v1-decisions.md' },
      { projectId: 'big' }
    )) as {
      found: boolean;
      truncated?: boolean;
      totalChars?: number;
      content: string;
      headings?: string[];
    };
    expect(bigRes.found).toBe(true);
    expect(bigRes.truncated).toBe(true);
    expect(bigRes.totalChars).toBe(sections.length);
    expect(bigRes.content.length).toBeLessThanOrEqual(MEMORY_READ_MAX_CHARS);
    expect(bigRes.headings?.length).toBeGreaterThan(0);

    // 底层 store.readDoc 仍保留完整内容，确保设置页编辑与 Dream 不丢数据
    expect(svc.getStore().readDoc('proj:big', 'decisions/v1-decisions.md')?.body.length).toBe(
      sections.length
    );

    const shortRes = (await svc.invokeTool(
      'read',
      { path: 'decisions/short.md' },
      { projectId: 'big' }
    )) as { found: boolean; truncated?: boolean; content: string };
    expect(shortRes.found).toBe(true);
    expect(shortRes.truncated).toBeUndefined();
    expect(shortRes.content).toBe('保持极简。');
    svc.close();
  });

  it('memory_read 截断不切开 UTF-16 代理对（emoji / CJK 扩展 B）', () => {
    const loneSurrogate = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
    for (const body of ['😀'.repeat(4000), `x${'😀'.repeat(4000)}`, `x${'𠀀'.repeat(4000)}`]) {
      const bounded = formatBoundedMemoryReadContent(body);
      expect(bounded.truncated).toBe(true);
      expect(bounded.content).not.toMatch(loneSurrogate);
    }
  });

  it('memory_read 截断结果在章节标题超长时仍守住上限', () => {
    const body = Array.from(
      { length: 20 },
      (_, i) => `## ${`超长章节标题${i}`.repeat(60)}\n${'正文内容。'.repeat(60)}`
    ).join('\n\n');
    const bounded = formatBoundedMemoryReadContent(body);
    expect(bounded.truncated).toBe(true);
    expect(bounded.content.length).toBeLessThanOrEqual(MEMORY_READ_MAX_CHARS);
    expect(JSON.stringify(bounded).length).toBeLessThan(MEMORY_READ_MAX_CHARS * 1.5);
  });

  it('memory_read 章节大纲不把代码块里的 ## 注释当成标题', () => {
    const body = [
      '## 安装',
      '```bash',
      '## install deps',
      'pnpm install',
      '```',
      '~~~',
      '### not a heading either',
      '~~~',
      '## 发布',
      '发布流程说明。'.repeat(1200),
    ].join('\n');
    const bounded = formatBoundedMemoryReadContent(body);
    expect(bounded.truncated).toBe(true);
    expect(bounded.headings).toEqual(['安装', '发布']);
  });

  it('memory_search 与 recallForDispatch 自动累计 Top-3 命中次数，UI searchDocs 保持只读不刷热度', async () => {
    const dir = makeTempDir('enso-search-usage-');
    const svc = new MemoryV2Service({
      memoryRoot: () => dir,
      sessionsDir: () => path.join(dir, 'sessions'),
      llmResolver: async () => null,
      transcriptReader: async () => [],
      onChanged: () => {},
      isAutoDreamEnabled: () => false,
    });

    for (let i = 1; i <= 5; i++) {
      svc.getStore().writeDoc({
        spaceId: 'proj:hits',
        relPath: `decisions/cosmos-${i}.md`,
        title: `Cosmos 阻尼调参 ${i}`,
        keywords: ['Cosmos', '阻尼', 'graph'],
        body: `Cosmos 图谱粒子阻尼方案 ${i}，避免向中心塌缩。`,
        source: 'observed',
        allowResurrect: true,
      });
    }

    // 1. 设置页 UI 搜索不刷 usageCount
    const uiHits = svc.searchDocs('Cosmos 阻尼', ['proj:hits'], 5);
    expect(uiHits.length).toBe(5);
    expect(
      svc
        .getStore()
        .listDocs('proj:hits')
        .every((d) => d.usageCount === 0 && d.lastUsedAt === null)
    ).toBe(true);

    // 2. Agent memory_search 仅对 Top-3 累加命中
    const searchRes = (await svc.invokeTool(
      'search',
      { query: 'Cosmos 阻尼', limit: 5 },
      { projectId: 'hits' }
    )) as { hits: Array<{ id: string }>; total: number };
    expect(searchRes.total).toBe(5);
    const top3Ids = new Set(searchRes.hits.slice(0, 3).map((h) => h.id));
    for (const d of svc.getStore().listDocs('proj:hits')) {
      expect(d.usageCount).toBe(top3Ids.has(d.id) ? 1 : 0);
      expect(Boolean(d.lastUsedAt)).toBe(top3Ids.has(d.id));
    }

    // 3. 秘书派发召回也累加命中
    const dispatchHits = svc.recallForDispatch({
      query: 'Cosmos 阻尼',
      spaceIds: ['proj:hits'],
      limit: 2,
    });
    expect(dispatchHits.length).toBe(2);
    const totalUsage = svc
      .getStore()
      .listDocs('proj:hits')
      .reduce((sum, d) => sum + d.usageCount, 0);
    expect(totalUsage).toBe(5);
    svc.close();
  });

  it('目录标记超大聚合文件 [LARGE_AGGREGATE] 且 Stage1/Stage2 提示词包含去噪与防滚雪球约束', () => {
    const dir = makeTempDir('enso-large-catalog-');
    const store = new MemoryV2Store(dir);
    store.writeDoc({
      spaceId: 'proj:cat',
      relPath: 'decisions/v1-decisions.md',
      title: '历史决策汇总',
      body: '历史条目内容。'.repeat(Math.ceil((DREAM_LARGE_AGGREGATE_CHARS + 500) / 7)),
      source: 'migrated',
      allowResurrect: true,
    });
    const catalog = formatBoundedWorkspaceCatalog(store.listDocs('proj:cat'));
    expect(catalog).toContain('[LARGE_AGGREGATE:');
    expect(DREAM_STAGE1_SYSTEM_PROMPT).toContain('single-PR');
    expect(DREAM_STAGE2_SYSTEM_PROMPT).toContain('NO SNOWBALLING');
    expect(DREAM_STAGE2_SYSTEM_PROMPT).toContain('[LARGE_AGGREGATE');
    expect(DREAM_STAGE2_SYSTEM_PROMPT).toContain('[[target/file.md]]');
    store.close();
  });

  it('深度整理 memory_read 支持 offset 分段翻页读完 10k 长文，且每页不超工具截断上限', () => {
    const body = Array.from(
      { length: 30 },
      (_, i) => `## 专题 ${i + 1}\n${'详细记录背景、原因与验证结论。'.repeat(18)}`
    ).join('\n\n');
    expect(body.length).toBeGreaterThan(DREAM_LARGE_AGGREGATE_CHARS);

    const doc = {
      relPath: 'decisions/v1-decisions.md',
      title: '历史决策汇总',
      abstract: 'v1 迁移汇总',
      keywords: ['v1', '决策'],
      source: 'migrated' as const,
      usageCount: 0,
      body,
    };

    const page1 = formatAgenticMemoryReadChunk(doc, 0);
    expect(page1).toContain(`[LARGE_AGGREGATE: ${body.length} chars]`);
    expect(page1).toContain('headings: 专题 1 | 专题 2');
    expect(page1).toContain('hasMore=true');
    expect(page1.length).toBeLessThan(3_200);

    // 沿 nextOffset 翻页，应能完整覆盖至 EOF，且不会无限循环
    let offset = 0;
    let pages = 0;
    let lastChunk = '';
    while (pages < 20) {
      lastChunk = formatAgenticMemoryReadChunk(doc, offset, AGENTIC_MEMORY_READ_CHUNK_CHARS);
      pages += 1;
      expect(lastChunk.length).toBeLessThan(3_200);
      const nextMatch = lastChunk.match(/nextOffset=(\d+)/);
      if (!nextMatch) break;
      const nextOffset = Number(nextMatch[1]);
      expect(nextOffset).toBeGreaterThan(offset);
      offset = nextOffset;
    }
    expect(pages).toBeGreaterThanOrEqual(3);
    expect(lastChunk).toContain('| EOF]');
    expect(lastChunk).toContain('专题 30');
  });

  it('深度整理 memory_read 头部元数据很长时，翻页标记仍落在工具截断上限之内', () => {
    const body = Array.from(
      { length: 20 },
      (_, i) => `## ${`迁移专题标题${i}`.repeat(4)}\n${'详细记录背景、原因与验证结论。'.repeat(30)}`
    ).join('\n\n');
    const doc = {
      relPath: 'decisions/v1-decisions.md',
      title: '历史决策汇总'.repeat(25),
      abstract: '迁移自 v1 的历史决策大合集'.repeat(12),
      keywords: Array.from({ length: 8 }, (_, i) => `legacy-keyword-${i}-${'x'.repeat(20)}`),
      source: 'migrated' as const,
      usageCount: 0,
      body,
    };
    for (const offset of [0, 3000]) {
      const page = formatAgenticMemoryReadChunk(doc, offset);
      expect(page.length).toBeLessThan(3_200);
      expect(page).toMatch(/nextOffset=\d+/);
    }

    // 短文快路径同样不能让正文尾部被工具截断吞掉
    const shortDoc = { ...doc, body: '短正文。'.repeat(550) };
    const shortPage = formatAgenticMemoryReadChunk(shortDoc, 0);
    expect(shortPage.length).toBeLessThan(3_200);
    expect(shortPage).toMatch(/短正文。$|nextOffset=\d+/);
  });

  it('深度整理 memory_read 翻页不切开 UTF-16 代理对', () => {
    const loneSurrogate = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
    const body = `x${'😀'.repeat(5000)}`;
    const doc = {
      relPath: 'decisions/emoji.md',
      title: 'emoji',
      abstract: 'emoji',
      keywords: ['emoji'],
      source: 'migrated' as const,
      usageCount: 0,
      body,
    };
    let offset = 0;
    let seen = '';
    for (let pages = 0; pages < 20; pages++) {
      const page = formatAgenticMemoryReadChunk(doc, offset);
      expect(page).not.toMatch(loneSurrogate);
      const chunk = page.slice(page.indexOf('\n\n') + 2, page.lastIndexOf('\n\n[CHUNK'));
      seen += chunk;
      const next = page.match(/nextOffset=(\d+)/);
      if (!next) break;
      offset = Number(next[1]);
    }
    expect(seen).toBe(body);
  });

  it('runDreamNow({ mode: deep, spaceId }) 仅定向整理指定空间，支持分页读大文件并放宽拆解新建配额', async () => {
    const dir = makeTempDir('enso-target-space-deep-');
    const hugeBody = Array.from(
      { length: 24 },
      (_, i) => `## 旧决策 ${i + 1}\n${'这是历史迁移的大段记录文本内容。'.repeat(18)}`
    ).join('\n\n');

    let step = 0;
    const seenPrompts: string[] = [];
    const svc = new MemoryV2Service({
      memoryRoot: () => dir,
      sessionsDir: () => path.join(dir, 'sessions'),
      llmResolver: async () => async (_sys, user) => {
        seenPrompts.push(user);
        step += 1;
        if (step === 1) {
          return JSON.stringify({
            action: 'memory_read',
            path: 'decisions/v1-decisions.md',
            offset: 0,
          });
        }
        if (step === 2) {
          const nextMatch = user.match(/nextOffset=(\d+)/);
          const nextOffset = nextMatch ? Number(nextMatch[1]) : 2400;
          return JSON.stringify({
            action: 'memory_read',
            path: 'decisions/v1-decisions.md',
            offset: nextOffset,
          });
        }
        if (step === 3) {
          // 含 LARGE_AGGREGATE 的定向空间单轮允许拆出 3 篇新专题（超过默认 2 篇）
          return JSON.stringify({
            actions: [
              {
                action: 'memory_write',
                path: 'decisions/topic-a.md',
                title: '专题 A',
                abstract: '拆出专题 A',
                body: '从 v1 拆出的专题 A，关联 [[decisions/topic-b.md]]。',
                reason: '拆分巨型汇总',
              },
              {
                action: 'memory_write',
                path: 'decisions/topic-b.md',
                title: '专题 B',
                abstract: '拆出专题 B',
                body: '从 v1 拆出的专题 B。',
                reason: '拆分巨型汇总',
              },
              {
                action: 'memory_write',
                path: 'decisions/topic-c.md',
                title: '专题 C',
                abstract: '拆出专题 C',
                body: '从 v1 拆出的专题 C。',
                reason: '拆分巨型汇总',
              },
            ],
          });
        }
        return JSON.stringify({ action: 'finish', summary: '已定向拆解 3 个专题' });
      },
      transcriptReader: async () => [],
      onChanged: () => {},
      isAutoDreamEnabled: () => false,
    });

    // 其他更大的空间（按默认排序本会排在前面）
    for (let s = 1; s <= 4; s++) {
      for (let d = 1; d <= 5; d++) {
        svc.getStore().writeDoc({
          spaceId: `proj:other-${s}`,
          relPath: `experiences/doc-${d}.md`,
          title: `其他空间 ${s}-${d}`,
          body: '不应被定向整理触碰',
          source: 'observed',
          allowResurrect: true,
        });
      }
    }
    // 目标空间：含 1 篇超大 v1 聚合
    svc.getStore().writeDoc({
      spaceId: 'proj:target',
      relPath: 'decisions/v1-decisions.md',
      title: '历史决策汇总',
      body: hugeBody,
      source: 'migrated',
      allowResurrect: true,
    });

    const res = await svc.runDreamNow({ mode: 'deep', spaceId: 'proj:target' });
    expect(res.ok).toBe(true);
    expect(res.stage2Applied).toBe(3);
    // 只处理了 proj:target，绝不碰其他空间
    expect(seenPrompts[0]).toContain('SPACE: proj:target');
    expect(seenPrompts.some((p) => p.includes('SPACE: proj:other-'))).toBe(false);
    // 第二页工具回包包含翻页后的 CHUNK
    expect(seenPrompts[1]).toContain('hasMore=true, nextOffset=');
    expect(seenPrompts[2]).toContain('[CHUNK ');
    expect(svc.getStore().readDoc('proj:target', 'decisions/topic-c.md')).not.toBeNull();
    svc.close();
  });

  it('Stage2 输出示例不硬编码目录外的 Wiki 链接，防止模型照抄出悬空链接', () => {
    const example = JSON.parse(
      DREAM_STAGE2_SYSTEM_PROMPT.slice(DREAM_STAGE2_SYSTEM_PROMPT.indexOf('{\n  "summary"'))
    ) as { operations: { path: string; body: string }[] };
    const examplePaths = new Set(example.operations.map((op) => op.path));
    for (const op of example.operations) {
      for (const link of extractWikiLinks(op.body, op.path)) {
        expect(examplePaths).toContain(link);
      }
    }
  });
});

describe('Dream 触发：门槛判定、空闲定时检查与并发去重', () => {
  const HOUR = 3_600_000;
  const base = { oldestPendingAt: null, lastDeepAt: null, deepEnabled: false, cooldownUntil: 0 };

  it('decideDreamRun 在会话数与时间门槛的边界上精确判定', () => {
    const now = Date.UTC(2026, 0, 10, 12);
    const recent = now - HOUR;
    expect(decideDreamRun({ ...base, pendingCount: 0, lastFastAt: now - 99 * HOUR, now })).toEqual({
      kind: 'none',
    });
    expect(decideDreamRun({ ...base, pendingCount: 2, lastFastAt: recent, now })).toEqual({
      kind: 'none',
    });
    expect(decideDreamRun({ ...base, pendingCount: 3, lastFastAt: recent, now })).toEqual({
      kind: 'fast',
    });
    expect(
      decideDreamRun({ ...base, pendingCount: 3, lastFastAt: recent, cooldownUntil: now + 1, now })
    ).toEqual({ kind: 'none' });
    expect(
      decideDreamRun({ ...base, pendingCount: 3, lastFastAt: recent, cooldownUntil: now, now })
    ).toEqual({ kind: 'fast' });
    expect(
      decideDreamRun({ ...base, pendingCount: 1, lastFastAt: now - 12 * HOUR + 1, now })
    ).toEqual({ kind: 'none' });
    expect(decideDreamRun({ ...base, pendingCount: 1, lastFastAt: now - 12 * HOUR, now })).toEqual({
      kind: 'fast',
    });
    expect(
      decideDreamRun({
        ...base,
        pendingCount: 1,
        lastFastAt: null,
        oldestPendingAt: now - 12 * HOUR,
        now,
      })
    ).toEqual({ kind: 'fast' });
    const deep = { ...base, deepEnabled: true, lastFastAt: recent, lastDeepAt: recent, now };
    expect(decideDreamRun({ ...deep, pendingCount: 9 })).toEqual({ kind: 'fast' });
    expect(decideDreamRun({ ...deep, pendingCount: 10 })).toEqual({ kind: 'deep' });
    expect(decideDreamRun({ ...deep, pendingCount: 1, lastDeepAt: now - 24 * HOUR })).toEqual({
      kind: 'deep',
    });
    expect(decideDreamRun({ ...deep, deepEnabled: false, pendingCount: 10 })).toEqual({
      kind: 'fast',
    });
  });

  function makeIdleService(enabled: { value: boolean }) {
    const memoryRoot = makeTempDir('enso-idle-dream-');
    const calls = { extract: 0, consolidate: 0 };
    const svc = new MemoryV2Service({
      memoryRoot: () => memoryRoot,
      sessionsDir: () => memoryRoot,
      llmResolver: async () => async (sys) => {
        if (sys === DREAM_STAGE1_SYSTEM_PROMPT) {
          calls.extract += 1;
          return JSON.stringify({ noop: true, rollout_summary: '', raw_memory: '' });
        }
        calls.consolidate += 1;
        return JSON.stringify({ summary: 'ok', operations: [] });
      },
      transcriptReader: async () => [{ role: 'user', text: '记住：构建一律走 pnpm build' }],
      onChanged: () => {},
      isAutoDreamEnabled: () => enabled.value,
    });
    const markPending = (sessionId: string) =>
      markSessionPendingDream(svc.getStore(), {
        sessionId,
        spaceId: 'proj:p1',
        sessionFile: path.join(memoryRoot, `${sessionId}.jsonl`),
        lastEntryId: 'e1',
      });
    return { svc, calls, markPending };
  }

  it('空闲检查：无待整理会话不调用模型；到门槛才整理；开关关闭时什么都不做', async () => {
    const enabled = { value: true };
    const { svc, calls, markPending } = makeIdleService(enabled);
    const now = Date.now();
    svc.getStore().setMeta('last_dream_at', new Date(now - 13 * HOUR).toISOString());

    expect(await svc.runIdleDreamTick(now)).toBeNull();
    expect(calls.extract).toBe(0);

    markPending('s1');
    enabled.value = false;
    expect(await svc.runIdleDreamTick(now)).toBeNull();
    expect(calls.extract).toBe(0);

    enabled.value = true;
    svc.getStore().setMeta('last_dream_at', new Date(now - 12 * HOUR + 60_000).toISOString());
    expect(await svc.runIdleDreamTick(now)).toBeNull();
    expect(calls.extract).toBe(0);

    svc.getStore().setMeta('last_dream_at', new Date(now - 12 * HOUR).toISOString());
    const res = await svc.runIdleDreamTick(now);
    expect(res?.ok).toBe(true);
    expect(res?.sessionsScanned).toBe(1);
    expect(calls.extract).toBe(1);
    expect(svc.getStats().pendingSessions).toBe(0);
    svc.close();
  });

  it('空闲检查每个本地自然日最多自行整理 IDLE_DREAM_DAILY_CAP 次，次日重新计数', async () => {
    const { svc, calls, markPending } = makeIdleService({ value: true });
    const day1 = new Date(2026, 0, 10, 12).getTime();
    const day2 = new Date(2026, 0, 11, 9).getTime();
    svc.getStore().setMeta('last_dream_at', new Date(day1 - 13 * HOUR).toISOString());

    const ran: boolean[] = [];
    for (let i = 0; i <= IDLE_DREAM_DAILY_CAP; i++) {
      markPending(`day1-${i}`);
      ran.push((await svc.runIdleDreamTick(day1 + i * 60_000)) !== null);
    }
    expect(ran).toEqual([...Array(IDLE_DREAM_DAILY_CAP).fill(true), false]);
    expect(calls.extract).toBe(IDLE_DREAM_DAILY_CAP);
    expect(svc.getStats().pendingSessions).toBe(1);

    expect(await svc.runIdleDreamTick(day2)).not.toBeNull();
    expect(calls.extract).toBe(IDLE_DREAM_DAILY_CAP + 1);
    expect(svc.getStats().pendingSessions).toBe(0);
    svc.close();
  });

  it('空闲检查、会话结束与会中信号同时到达只跑一次整理，同一段内容不会重复整合', async () => {
    const memoryRoot = makeTempDir('enso-concurrent-dream-');
    const calls = { extract: 0, consolidate: 0 };
    const signalsSeen: string[] = [];
    const svc = new MemoryV2Service({
      memoryRoot: () => memoryRoot,
      sessionsDir: () => memoryRoot,
      llmResolver: async () => async (sys, user) => {
        if (sys === DREAM_STAGE1_SYSTEM_PROMPT) {
          calls.extract += 1;
          return JSON.stringify({
            noop: false,
            rollout_summary: '定下构建命令',
            raw_memory: '- 构建一律走 pnpm build',
          });
        }
        calls.consolidate += 1;
        signalsSeen.push(user);
        return JSON.stringify({
          summary: 'ok',
          operations: [
            { op: 'upsert', path: 'rules/build.md', title: '构建命令', body: 'pnpm build' },
          ],
        });
      },
      transcriptReader: async () => [
        { role: 'user', text: '记住：构建一律走 pnpm build', entryId: 'e1' },
        { role: 'assistant', text: '好的', entryId: 'e2' },
      ],
      onChanged: () => {},
      isAutoDreamEnabled: () => true,
    });
    svc.getStore().setMeta('last_dream_at', new Date(Date.now() - 13 * HOUR).toISOString());
    const payload = {
      sessionId: 'long',
      sessionFile: path.join(memoryRoot, 'long.jsonl'),
      projectId: 'p1',
    };
    markSessionPendingDream(svc.getStore(), {
      sessionId: 'long',
      spaceId: 'proj:p1',
      sessionFile: payload.sessionFile,
    });

    await Promise.all([
      svc.runIdleDreamTick(),
      svc.scheduleSessionDream({ ...payload, toEntryId: 'e2' }),
      svc.scheduleSessionDream(payload),
      svc.runDreamNow({ mode: 'fast' }),
    ]);

    expect(calls.extract).toBe(1);
    expect(calls.consolidate).toBe(1);
    expect(signalsSeen[0].match(/pnpm build/g)).toHaveLength(1);

    await svc.scheduleSessionDream(payload);
    await svc.runDreamNow({ mode: 'fast' });
    expect(calls.extract).toBe(1);
    expect(calls.consolidate).toBe(1);
    expect(
      svc
        .getStore()
        .listDocs('proj:p1')
        .map((d) => d.relPath)
    ).toEqual(['rules/build.md']);
    svc.close();
  });

  it('自动整理一直失败时进入冷却：会中信号与会话结束不再次次调模型，冷却逐次翻倍，手动整理不受限', async () => {
    const memoryRoot = makeTempDir('enso-dream-backoff-');
    let modelCalls = 0;
    const svc = new MemoryV2Service({
      memoryRoot: () => memoryRoot,
      sessionsDir: () => memoryRoot,
      llmResolver: async () => async () => {
        modelCalls += 1;
        throw new Error('400 Bad Request');
      },
      transcriptReader: async () => [{ role: 'user', text: '记住：构建一律走 pnpm build' }],
      onChanged: () => {},
      isAutoDreamEnabled: () => true,
    });
    // #799 场景：失败不推进 last_dream_at，12h 门槛一直成立
    svc.getStore().setMeta('last_dream_at', new Date(Date.now() - 13 * HOUR).toISOString());
    const payload = {
      sessionId: 'busy',
      sessionFile: path.join(memoryRoot, 'busy.jsonl'),
      projectId: 'p1',
    };
    const settle = () => new Promise((r) => setTimeout(r, 0));

    for (let i = 0; i < 5; i++) {
      await svc.scheduleSessionDream(payload);
      await settle();
    }
    expect(modelCalls).toBe(1);

    const t0 = Date.now();
    expect(await svc.runIdleDreamTick(t0 + 20 * 60_000)).toBeNull();
    expect(modelCalls).toBe(1);

    await expect(svc.runIdleDreamTick(t0 + 31 * 60_000)).rejects.toThrow('400');
    expect(modelCalls).toBe(2);
    expect(await svc.runIdleDreamTick(Date.now() + 31 * 60_000)).toBeNull();
    expect(modelCalls).toBe(2);

    await expect(svc.runDreamNow({ mode: 'fast' })).rejects.toThrow('400');
    expect(modelCalls).toBe(3);
    svc.close();
  });
});
