import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  buildFrozenMemorySnapshot,
  extractWikiLinks,
  isDatedLogMemoryPath,
  isLowAdoptionNoiseDoc,
  isMemoryVerificationFresh,
  normalizeMemoryRelPath,
  parseMemoryMarkdown,
  renderIndexMarkdown,
  serializeMemoryMarkdown,
} from '@shared/memory/v2';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Complete } from '../memory/distill';
import {
  AGENTIC_MEMORY_READ_CHUNK_CHARS,
  formatAgenticMemoryReadChunk,
  runAgenticDream,
  runAgenticDreamCycle,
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
  shouldBlockHighAuthorityDeprecate,
  sliceMessagesAfter,
  stripInjectedMemoryBlocks,
} from './dream';
import {
  detectQueryIntent,
  parseSearchQuery,
  QUERY_INTENT_BOOST,
  tokenizeForFtsIndex,
} from './fts';
import { MEMORY_V2_INDEX_SCHEMA_VERSION, openMemoryV2IndexDb } from './indexDb';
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
import { resolveSafeProjectPath } from './projectSandbox';
import {
  AUTO_DREAM_MIN_COOLDOWN_MS,
  AUTO_DREAM_THRESHOLD,
  decideDreamRun,
  formatBoundedMemoryReadContent,
  IDLE_DREAM_DAILY_CAP,
  MEMORY_READ_MAX_CHARS,
  MemoryV2Service,
} from './service';
import { searchSessionTranscripts } from './sessionSearch';
import { computeRecencyMultiplier, MemoryV2Store, sanitizeMemoryKeywords } from './store';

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

  it('extractWikiLinks 忽略围栏代码块与行内反引号代码段中的示例链接，同时保留正文真实链接', () => {
    const md = [
      '语法对比：`[[x.md]]` vs `[[x]]`，以及 `` `[[double.md]]` `` 和 `[inline](inline.md)`。',
      '```markdown',
      '[[foo.md]]',
      '[a](bar.md)',
      '```',
      '~~~md',
      '[[tilde-foo.md]]',
      '[b](tilde-bar.md)',
      '~~~',
      '正文真实链接：[[decisions/memory-v2.md]] 与 [`架构`](architecture/overview.md)。',
    ].join('\n');
    expect(extractWikiLinks(md)).toEqual(['decisions/memory-v2.md', 'architecture/overview.md']);
  });

  it('extractWikiLinks 不把不同段落里的落单反引号配成代码段吞掉中间的真实链接', () => {
    const md = [
      '分隔符用 ` 字符。',
      '',
      '真实链接 [[decisions/memory-v2.md]]。',
      '',
      '结尾再提一次 ` 字符。',
    ].join('\n');
    expect(extractWikiLinks(md)).toEqual(['decisions/memory-v2.md']);

    const aroundFence = [
      '前文 ` 落单',
      '```',
      'code',
      '```',
      '[[decisions/a.md]] 后文 ` 落单',
    ].join('\n');
    expect(extractWikiLinks(aroundFence)).toEqual(['decisions/a.md']);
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

describe('MemoryV2Store: Markdown authority, BM25F search, Tombstone & rebuild', () => {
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

    // 2 字中文词「主库」直接走 BM25F 倒排索引命中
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

describe('检索只给摘要，打开全文才算精读', () => {
  const BODY = 'BODY_ONLY_zephyr_9f3c hidden operational constraint stays out of cards';

  function openService(dir: string): MemoryV2Service {
    return new MemoryV2Service({
      memoryRoot: () => dir,
      sessionsDir: () => path.join(dir, 'sessions'),
      llmResolver: async () => null,
      transcriptReader: async () => [],
      onChanged: () => {},
      isAutoDreamEnabled: () => false,
    });
  }

  it('memory_search 返回路径、标题、摘要、关键词和 space，不含正文，也不增加 usageCount', async () => {
    const dir = makeTempDir('enso-search-summary-');
    const svc = openService(dir);
    svc.getStore().writeDoc({
      spaceId: 'proj:alpha',
      relPath: 'experiences/zephyr.md',
      title: 'Zephyr relay note',
      abstract: 'Index line for the zephyr relay',
      keywords: ['zephyrquartz'],
      body: BODY,
      source: 'observed',
      allowResurrect: true,
    });

    const searchRes = (await svc.invokeTool(
      'search',
      { query: 'zephyrquartz' },
      { projectId: 'alpha' }
    )) as { hits: Array<Record<string, unknown>> };
    expect(searchRes.hits).toHaveLength(1);
    const hit = searchRes.hits[0];
    const serialized = JSON.stringify(hit);
    expect(serialized).not.toContain(BODY);
    expect(hit).not.toHaveProperty('content');
    expect(hit).toMatchObject({
      path: 'experiences/zephyr.md',
      title: 'Zephyr relay note',
      abstract: 'Index line for the zephyr relay',
      keywords: ['zephyrquartz'],
      space: 'project',
    });

    const stored = svc.getStore().readDoc('proj:alpha', 'experiences/zephyr.md');
    expect(stored?.usageCount).toBe(0);
    expect(stored?.appearances).toBe(1);

    const readRes = (await svc.invokeTool(
      'read',
      { path: 'experiences/zephyr.md', spaceId: 'project' },
      { projectId: 'alpha' }
    )) as { found: boolean; content: string };
    expect(readRes.found).toBe(true);
    expect(readRes.content).toContain(BODY);
    expect(svc.getStore().readDoc('proj:alpha', 'experiences/zephyr.md')?.usageCount).toBe(1);
    svc.close();
  });

  it('项目空间命中带 space=project，全局命中带 global，秘书看到的其它项目带 projectId 且不带 space', async () => {
    const dir = makeTempDir('enso-search-space-');
    const svc = openService(dir);
    const store = svc.getStore();
    store.writeDoc({
      spaceId: 'proj:alpha',
      relPath: 'experiences/local-zephyr.md',
      title: 'Local zephyr',
      abstract: 'Project-local zephyr note',
      keywords: ['zephyrquartz'],
      body: 'local body',
      source: 'observed',
      allowResurrect: true,
    });
    store.writeDoc({
      spaceId: 'global',
      relPath: 'experiences/global-zephyr.md',
      title: 'Global zephyr',
      abstract: 'Global zephyr note',
      keywords: ['zephyrquartz'],
      body: 'global body',
      source: 'observed',
      allowResurrect: true,
    });
    store.writeDoc({
      spaceId: 'proj:other',
      relPath: 'experiences/other-zephyr.md',
      title: 'Other project zephyr',
      abstract: 'Visible project zephyr note',
      keywords: ['zephyrquartz'],
      body: 'other body',
      source: 'observed',
      allowResurrect: true,
    });

    const mixed = (await svc.invokeTool(
      'search',
      { query: 'zephyrquartz' },
      { projectId: 'alpha' }
    )) as {
      hits: Array<Record<string, unknown>>;
    };
    const projectHit = mixed.hits.find((h) => h.path === 'experiences/local-zephyr.md');
    const globalHit = mixed.hits.find((h) => h.path === 'experiences/global-zephyr.md');
    expect(projectHit).toMatchObject({ space: 'project' });
    expect(projectHit).not.toHaveProperty('projectId');
    expect(globalHit).toMatchObject({ space: 'global' });

    const readRes = (await svc.invokeTool(
      'read',
      { path: 'experiences/local-zephyr.md', spaceId: projectHit?.space },
      { projectId: 'alpha' }
    )) as { found: boolean; content: string };
    expect(readRes.found).toBe(true);
    expect(readRes.content).toContain('local body');

    const foreign = (await svc.invokeTool(
      'search',
      { query: 'zephyrquartz', projectId: 'other' },
      { projectId: 'home', secretary: { projectIds: ['other'], sessionId: 'sec-1' } }
    )) as { hits: Array<Record<string, unknown>> };
    expect(foreign.hits).toHaveLength(1);
    expect(foreign.hits[0]).toMatchObject({
      path: 'experiences/other-zephyr.md',
      projectId: 'other',
    });
    expect(foreign.hits[0]).not.toHaveProperty('space');
    svc.close();
  });

  it('热前缀注入的 profile.md 每次计入一次精读，其它笔记不计入，且快照缓存不被 usage 写坏', () => {
    const dir = makeTempDir('enso-hot-read-');
    const svc = openService(dir);
    const store = svc.getStore();
    const profileBody = 'PROFILE_BODY_keep_identity_rules_9c2';
    store.writeDoc({
      spaceId: 'proj:alpha',
      relPath: 'profile.md',
      title: 'Project profile',
      abstract: 'Identity rules',
      body: profileBody,
      source: 'user_stated',
      allowResurrect: true,
    });
    store.writeDoc({
      spaceId: 'proj:alpha',
      relPath: 'experiences/other.md',
      title: 'Other note',
      abstract: 'Not injected as a body',
      keywords: ['othernote'],
      body: 'OTHER_BODY_not_a_read_4aa',
      source: 'observed',
      allowResurrect: true,
    });

    const spaces = [
      { spaceId: 'global', label: 'global' },
      { spaceId: 'proj:alpha', label: 'proj:alpha' },
    ];
    const cached = store.getHotSnapshot(spaces);
    const text = svc.getHotSnapshot({ projectId: 'alpha' });
    expect(text).toContain(profileBody);
    expect(store.readDoc('proj:alpha', 'profile.md')?.usageCount).toBe(1);
    expect(store.readDoc('proj:alpha', 'experiences/other.md')?.usageCount).toBe(0);

    svc.getHotSnapshot({ projectId: 'alpha' });
    expect(store.readDoc('proj:alpha', 'profile.md')?.usageCount).toBe(2);
    expect(store.readDoc('proj:alpha', 'experiences/other.md')?.usageCount).toBe(0);
    expect(store.getHotSnapshot(spaces)).toBe(cached);
    svc.close();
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

    markSessionPendingDream(store, {
      sessionId: 'sess-2',
      spaceId: 'project:enso',
      sessionFile: 'sess-2.jsonl',
    });
    const s1 = await runDreamStage1(
      store,
      {
        sessionId: 'sess-2',
        spaceId: 'project:enso',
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
    markSessionPendingDream(store, {
      sessionId: 'sess-big',
      spaceId: 'proj:demo',
      sessionFile: 'big.jsonl',
    });
    await runDreamStage1(
      store,
      {
        sessionId: 'sess-big',
        spaceId: 'proj:demo',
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

  it('自动睡眠整理与深度整理周期解耦：6 会话走快速整理，满 24 小时才升级为深度整理', async () => {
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

    // 刚跑过深度整理（1 小时前）：累积 AUTO_DREAM_THRESHOLD (6) 个新会话应只触发 fast，而不是 deep
    service
      .getStore()
      .setMeta('last_deep_dream_at', new Date(Date.now() - 3_600_000).toISOString());
    for (let i = 1; i <= AUTO_DREAM_THRESHOLD; i++) {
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
      sessionId: `s-${AUTO_DREAM_THRESHOLD + 1}`,
      sessionFile: path.join(sessionsDir, `s-${AUTO_DREAM_THRESHOLD + 1}.jsonl`),
      projectId: 'enso',
      toEntryId: `e-${AUTO_DREAM_THRESHOLD + 1}`,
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

  it('memory_read 不传 offset/heading 读短文档时返回形状与分页前一致', async () => {
    const dir = makeTempDir('enso-read-compat-');
    const svc = new MemoryV2Service({
      memoryRoot: () => dir,
      sessionsDir: () => path.join(dir, 'sessions'),
      llmResolver: async () => null,
      transcriptReader: async () => [],
      onChanged: () => {},
      isAutoDreamEnabled: () => false,
    });
    svc.getStore().writeDoc({
      spaceId: 'proj:compat',
      relPath: 'decisions/short.md',
      title: '短决策',
      body: '保持极简。',
      source: 'observed',
      allowResurrect: true,
    });
    const res = (await svc.invokeTool(
      'read',
      { path: 'decisions/short.md' },
      { projectId: 'compat' }
    )) as Record<string, unknown>;
    expect(res.content).toBe('保持极简。');
    for (const key of [
      'truncated',
      'totalChars',
      'offset',
      'nextOffset',
      'hasMore',
      'contentHash',
      'headings',
    ]) {
      expect(res).not.toHaveProperty(key);
    }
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

  it('memory_search 与 recallForDispatch 仅累计检索曝光 appearances，memory_read 才累计精读 usageCount，UI searchDocs 保持只读', async () => {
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

    // 1. 设置页 UI 搜索既不刷 usageCount 也不刷 appearances
    const uiHits = svc.searchDocs('Cosmos 阻尼', ['proj:hits'], 5);
    expect(uiHits.length).toBe(5);
    expect(
      svc
        .getStore()
        .listDocs('proj:hits')
        .every((d) => d.usageCount === 0 && (d.appearances ?? 0) === 0 && d.lastUsedAt === null)
    ).toBe(true);

    // 2. Agent memory_search 仅对 Top-3 累加 appearances，绝不污染 usageCount
    const searchRes = (await svc.invokeTool(
      'search',
      { query: 'Cosmos 阻尼', limit: 5 },
      { projectId: 'hits' }
    )) as { hits: Array<{ id: string; path: string }>; total: number };
    expect(searchRes.total).toBe(5);
    const top3Ids = new Set(searchRes.hits.slice(0, 3).map((h) => h.id));
    for (const d of svc.getStore().listDocs('proj:hits')) {
      expect(d.usageCount).toBe(0);
      expect(d.appearances ?? 0).toBe(top3Ids.has(d.id) ? 1 : 0);
      expect(Boolean(d.lastUsedAt)).toBe(top3Ids.has(d.id));
    }

    // 3. 秘书派发召回也仅累加 appearances
    const dispatchHits = svc.recallForDispatch({
      query: 'Cosmos 阻尼',
      spaceIds: ['proj:hits'],
      limit: 2,
    });
    expect(dispatchHits.length).toBe(2);
    const totalAppearances = svc
      .getStore()
      .listDocs('proj:hits')
      .reduce((sum, d) => sum + (d.appearances ?? 0), 0);
    const totalReadsBeforeOpen = svc
      .getStore()
      .listDocs('proj:hits')
      .reduce((sum, d) => sum + d.usageCount, 0);
    expect(totalAppearances).toBe(5);
    expect(totalReadsBeforeOpen).toBe(0);

    // 4. 只有 Agent 主动调用 memory_read 精读时才递增 usageCount
    const readRes = (await svc.invokeTool(
      'read',
      { path: searchRes.hits[0].path },
      { projectId: 'hits' }
    )) as { found: boolean };
    expect(readRes.found).toBe(true);
    const openedDoc = svc.getStore().readDoc('proj:hits', searchRes.hits[0].path);
    expect(openedDoc?.usageCount).toBe(1);
    expect(openedDoc?.appearances).toBeGreaterThanOrEqual(1);
    svc.close();
  });

  it('区分精读与检索曝光权重：主动精读高于纯高曝光，且高曝光未精读记标 [LOW_ADOPTION]（user_stated 豁免）', () => {
    const dir = makeTempDir('enso-low-adoption-');
    const store = new MemoryV2Store(dir);
    const now = new Date('2026-12-02T00:00:00.000Z');

    // A: 反复被搜出 12 次但从未被精读的观察噪声
    store.writeDoc({
      spaceId: 'proj:adopt',
      relPath: 'experiences/noisy-broad.md',
      title: '宽泛通用总结',
      keywords: ['deploy', '发布'],
      body: '每次发布前注意检查日志。',
      source: 'observed',
      allowResurrect: true,
      now,
    });
    for (let i = 0; i < 12; i++) {
      store.recordAppearances(['proj:adopt/experiences/noisy-broad.md'], now);
    }

    // B: 同样匹配关键词，仅曝光 1 次但被主动精读 2 次的精确约束
    store.writeDoc({
      spaceId: 'proj:adopt',
      relPath: 'experiences/exact-deploy.md',
      title: '精确发布命令',
      keywords: ['deploy', '发布'],
      body: '每次发布前注意检查日志，执行 pnpm release:check。',
      source: 'observed',
      allowResurrect: true,
      now,
    });
    store.recordAppearances(['proj:adopt/experiences/exact-deploy.md'], now);
    store.readDoc('proj:adopt', 'experiences/exact-deploy.md', { recordUsage: true });
    store.readDoc('proj:adopt', 'experiences/exact-deploy.md', { recordUsage: true });

    // C: 用户显式声明的高曝光未精读记忆不应被标成低采纳噪声
    store.writeDoc({
      spaceId: 'proj:adopt',
      relPath: 'preferences/user-rule.md',
      title: '用户硬规范',
      keywords: ['deploy', '发布'],
      body: '不要自动推送 tag。',
      source: 'user_stated',
      allowResurrect: true,
      now,
    });
    for (let i = 0; i < 8; i++) {
      store.recordAppearances(['proj:adopt/preferences/user-rule.md'], now);
    }

    // 1. 检索排序：精读 2 次的精确笔记应排在纯曝光 12 次的噪声前面
    const hits = store.search({
      query: 'deploy 发布 检查日志',
      spaceIds: ['proj:adopt'],
      limit: 5,
      recordAppearances: false,
      nowMs: now.getTime(),
    });
    expect(hits[0]?.relPath).toBe('experiences/exact-deploy.md');

    // 2. 整理目录：区分 reads / retrievals，且仅对非 user_stated 的高曝光未精读贴 [LOW_ADOPTION]
    const catalog = formatBoundedWorkspaceCatalog(store.listDocs('proj:adopt'), now.getTime());
    expect(catalog).toContain('reads=0 | retrievals=12');
    expect(catalog).toContain('[LOW_ADOPTION: 12 retrievals, 0 reads]');
    expect(catalog).toContain('reads=2 | retrievals=1');
    const userLine = catalog.split('\n').find((l) => l.includes('preferences/user-rule.md')) ?? '';
    expect(userLine).toContain('reads=0 | retrievals=8');
    expect(userLine).not.toContain('[LOW_ADOPTION');
    expect(DREAM_STAGE2_SYSTEM_PROMPT).toContain('[LOW_ADOPTION');
    store.close();
  });

  it('高权威路径（decisions/preferences/profile）即使高曝光未精读也不贴 [LOW_ADOPTION]，避免诱导 Dream 改写或删除', () => {
    const dir = makeTempDir('enso-low-adoption-authority-');
    const store = new MemoryV2Store(dir);
    const now = new Date('2026-12-02T00:00:00.000Z');
    const paths = [
      'decisions/storage.md',
      'preferences/workflow.md',
      'profile.md',
      'experiences/broad.md',
    ];
    for (const relPath of paths) {
      store.writeDoc({
        spaceId: 'proj:auth',
        relPath,
        title: relPath,
        keywords: ['deploy', '发布'],
        body: `${relPath} 的内容`,
        source: 'observed',
        allowResurrect: true,
        now,
      });
      for (let i = 0; i < 9; i++) store.recordAppearances([`proj:auth/${relPath}`], now);
    }

    const lines = formatBoundedWorkspaceCatalog(store.listDocs('proj:auth'), now.getTime()).split(
      '\n'
    );
    const lineOf = (relPath: string) => lines.find((l) => l.startsWith(`- ${relPath} |`)) ?? '';
    expect(lineOf('decisions/storage.md')).toContain('reads=0 | retrievals=9');
    expect(lineOf('decisions/storage.md')).not.toContain('[LOW_ADOPTION');
    expect(lineOf('preferences/workflow.md')).not.toContain('[LOW_ADOPTION');
    expect(lineOf('profile.md')).not.toContain('[LOW_ADOPTION');
    expect(lineOf('experiences/broad.md')).toContain('[LOW_ADOPTION: 9 retrievals, 0 reads]');
    store.close();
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
    const cooledDown = now - AUTO_DREAM_MIN_COOLDOWN_MS;
    expect(decideDreamRun({ ...base, pendingCount: 0, lastFastAt: now - 99 * HOUR, now })).toEqual({
      kind: 'none',
    });
    expect(
      decideDreamRun({
        ...base,
        pendingCount: AUTO_DREAM_THRESHOLD - 1,
        lastFastAt: cooledDown,
        now,
      })
    ).toEqual({
      kind: 'none',
    });
    expect(
      decideDreamRun({ ...base, pendingCount: AUTO_DREAM_THRESHOLD, lastFastAt: cooledDown, now })
    ).toEqual({
      kind: 'fast',
    });
    // 4h 成功冷却期内，即使会话数达标也不自动触发 fast
    expect(
      decideDreamRun({ ...base, pendingCount: AUTO_DREAM_THRESHOLD, lastFastAt: recent, now })
    ).toEqual({
      kind: 'none',
    });
    expect(
      decideDreamRun({
        ...base,
        pendingCount: 99,
        lastFastAt: now - AUTO_DREAM_MIN_COOLDOWN_MS + 1,
        now,
      })
    ).toEqual({
      kind: 'none',
    });
    expect(
      decideDreamRun({
        ...base,
        pendingCount: AUTO_DREAM_THRESHOLD,
        lastFastAt: cooledDown,
        cooldownUntil: now + 1,
        now,
      })
    ).toEqual({ kind: 'none' });
    expect(
      decideDreamRun({
        ...base,
        pendingCount: AUTO_DREAM_THRESHOLD,
        lastFastAt: cooledDown,
        cooldownUntil: now,
        now,
      })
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
    const deep = {
      ...base,
      deepEnabled: true,
      lastFastAt: cooledDown,
      lastDeepAt: cooledDown,
      now,
    };
    expect(decideDreamRun({ ...deep, pendingCount: 9 })).toEqual({ kind: 'fast' });
    expect(decideDreamRun({ ...deep, pendingCount: 10 })).toEqual({ kind: 'deep' });
    // 4h 成功冷却期内不重复触发 deep；若 fast 也在冷却期内则返回 none
    expect(
      decideDreamRun({ ...deep, pendingCount: 10, lastDeepAt: recent, lastFastAt: recent })
    ).toEqual({ kind: 'none' });
    expect(
      decideDreamRun({
        ...deep,
        pendingCount: 10,
        lastDeepAt: now - AUTO_DREAM_MIN_COOLDOWN_MS + 1,
      })
    ).toEqual({ kind: 'fast' });
    expect(decideDreamRun({ ...deep, pendingCount: 1, lastDeepAt: now - 24 * HOUR })).toEqual({
      kind: 'deep',
    });
    expect(decideDreamRun({ ...deep, deepEnabled: false, pendingCount: 10 })).toEqual({
      kind: 'fast',
    });
  });

  it('4h 成功冷却期内自动整理被抑制，手动 runDreamNow() 不受限', async () => {
    const { svc, calls, markPending } = makeIdleService({ value: true });
    const now = Date.now();
    svc.getStore().setMeta('last_dream_at', new Date(now - HOUR).toISOString());
    for (let i = 0; i < AUTO_DREAM_THRESHOLD; i++) {
      markPending(`cool-${i}`);
    }

    expect(await svc.runIdleDreamTick(now)).toBeNull();
    expect(calls.extract).toBe(0);

    const res = await svc.runDreamNow({ mode: 'fast' });
    expect(res.ok).toBe(true);
    expect(res.sessionsScanned).toBe(AUTO_DREAM_THRESHOLD);
    expect(calls.extract).toBeGreaterThan(0);
    svc.close();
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

    const ran: boolean[] = [];
    for (let i = 0; i <= IDLE_DREAM_DAILY_CAP; i++) {
      const tickNow = day1 + i * 60_000;
      svc.getStore().setMeta('last_dream_at', new Date(tickNow - 13 * HOUR).toISOString());
      markPending(`day1-${i}`);
      ran.push((await svc.runIdleDreamTick(tickNow)) !== null);
    }
    expect(ran).toEqual([...Array(IDLE_DREAM_DAILY_CAP).fill(true), false]);
    expect(calls.extract).toBe(IDLE_DREAM_DAILY_CAP);
    expect(svc.getStats().pendingSessions).toBe(1);

    svc.getStore().setMeta('last_dream_at', new Date(day2 - 13 * HOUR).toISOString());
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

describe('Memory v2 Core Quality & Performance Upgrades', () => {
  it('Schema v3 -> v4 无损迁移：补齐 appearances 与 aliases_json 并保留既有文档', () => {
    const dir = makeTempDir('enso-schema-v4-');
    const dbPath = path.join(dir, 'index.db');
    const legacy = new Database(dbPath);
    legacy.exec(`
      CREATE TABLE docs (
        id TEXT PRIMARY KEY,
        space_id TEXT NOT NULL,
        rel_path TEXT NOT NULL,
        category TEXT NOT NULL,
        title TEXT NOT NULL,
        abstract TEXT NOT NULL,
        keywords_json TEXT NOT NULL DEFAULT '[]',
        links_json TEXT NOT NULL DEFAULT '[]',
        body TEXT NOT NULL,
        source TEXT NOT NULL DEFAULT 'observed',
        derived_json TEXT NOT NULL DEFAULT '[]',
        content_hash TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        usage_count INTEGER NOT NULL DEFAULT 0,
        last_used_at TEXT
      );
      CREATE VIRTUAL TABLE docs_fts USING fts5(
        doc_id UNINDEXED, space_id UNINDEXED, title_tok, keywords_tok, body_tok,
        tokenize='unicode61 remove_diacritics 2'
      );
      CREATE TABLE tombstones (
        id INTEGER PRIMARY KEY AUTOINCREMENT, space_id TEXT NOT NULL, rel_path TEXT NOT NULL,
        content_hash TEXT NOT NULL, topic_fingerprint TEXT NOT NULL, reason TEXT, deleted_at TEXT NOT NULL
      );
      CREATE TABLE session_cursors (
        session_id TEXT PRIMARY KEY, space_id TEXT NOT NULL, session_file TEXT NOT NULL,
        last_entry_id TEXT, processed_entry_id TEXT, stage1_status TEXT NOT NULL DEFAULT 'pending',
        rollout_summary TEXT, raw_memory TEXT, consumed_in_s2 INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL
      );
      CREATE TABLE dream_leases (
        lock_name TEXT PRIMARY KEY, owner TEXT NOT NULL, acquired_at TEXT NOT NULL, expires_at TEXT NOT NULL
      );
      CREATE TABLE memory_diffs (
        id TEXT PRIMARY KEY, space_id TEXT NOT NULL, trigger TEXT NOT NULL, created_at TEXT NOT NULL,
        reverted_at TEXT, summary TEXT NOT NULL, operations_json TEXT NOT NULL
      );
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO docs (id, space_id, rel_path, category, title, abstract, keywords_json, links_json, body, source, derived_json, content_hash, created_at, updated_at, usage_count, last_used_at)
      VALUES ('proj:mig/decisions/db.md', 'proj:mig', 'decisions/db.md', 'decisions', 'SQLite 选型', '采用本地 SQLite', '["sqlite"]', '[]', '本地存储采用 SQLite。', 'observed', '[]', 'hash1', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', 2, NULL);
      PRAGMA user_version = 3;
    `);
    legacy.close();

    const upgraded = openMemoryV2IndexDb(dbPath);
    expect(upgraded.pragma('user_version', { simple: true })).toBe(MEMORY_V2_INDEX_SCHEMA_VERSION);
    const colNames = new Set(
      (upgraded.prepare('PRAGMA table_info(docs)').all() as { name: string }[]).map((c) => c.name)
    );
    expect(colNames.has('appearances')).toBe(true);
    expect(colNames.has('aliases_json')).toBe(true);
    const row = upgraded
      .prepare('SELECT usage_count, appearances, aliases_json FROM docs WHERE id = ?')
      .get('proj:mig/decisions/db.md') as {
      usage_count: number;
      appearances: number;
      aliases_json: string;
    };
    expect(row).toEqual({ usage_count: 2, appearances: 0, aliases_json: '[]' });
    upgraded.close();
  });

  it('search() 批量记录 appearances 与 lastUsedAt，支持 recordAppearances:false 且重建索引无损保留', () => {
    const dir = makeTempDir('enso-appearances-');
    const store = new MemoryV2Store(dir);
    store.writeDoc({
      spaceId: 'proj:app',
      relPath: 'decisions/sqlite-wal.md',
      title: 'SQLite WAL 并发配置',
      keywords: ['sqlite', 'wal', 'busy_timeout'],
      body: '所有本地 SQLite 连接必须开启 WAL 与 busy_timeout=5000。',
      source: 'observed',
      allowResurrect: true,
    });
    store.writeDoc({
      spaceId: 'proj:app',
      relPath: 'experiences/sqlite-lock.md',
      title: 'SQLite 锁冲突排障',
      keywords: ['sqlite', 'wal', 'lock'],
      body: '遇到 SQLITE_BUSY 先检查 WAL 模式是否启用。',
      source: 'observed',
      allowResurrect: true,
    });

    // 只读检索不增加 appearances
    const dryHits = store.search({
      query: 'SQLite WAL',
      spaceIds: ['proj:app'],
      recordAppearances: false,
    });
    expect(dryHits).toHaveLength(2);
    expect(store.readDoc('proj:app', 'decisions/sqlite-wal.md')?.appearances).toBe(0);

    // 默认检索批量记录 appearances 与 lastUsedAt，不混淆显式 readDoc 的 usageCount
    const hits = store.search({ query: 'SQLite WAL', spaceIds: ['proj:app'] });
    expect(hits).toHaveLength(2);
    const doc1 = store.readDoc('proj:app', 'decisions/sqlite-wal.md');
    const doc2 = store.readDoc('proj:app', 'experiences/sqlite-lock.md');
    expect(doc1?.appearances).toBe(1);
    expect(doc1?.usageCount).toBe(0);
    expect(doc1?.lastUsedAt).toBeTruthy();
    expect(doc2?.appearances).toBe(1);

    // 原地更新与 rebuildIndexFromDisk 均保留 appearances
    store.writeDoc({
      spaceId: 'proj:app',
      relPath: 'decisions/sqlite-wal.md',
      title: 'SQLite WAL 并发配置',
      keywords: ['sqlite', 'wal', 'busy_timeout'],
      body: '所有本地 SQLite 连接必须开启 WAL 与 busy_timeout=5000（已确认）。',
      source: 'observed',
      allowResurrect: true,
    });
    store.rebuildIndexFromDisk();
    expect(store.readDoc('proj:app', 'decisions/sqlite-wal.md')?.appearances).toBe(1);
    store.close();
  });

  it('分类感知时间衰减：新决策压过一年前高命中旧笔记，且 experiences 比 decisions 衰减更快', () => {
    const nowMs = Date.parse('2026-12-01T00:00:00.000Z');
    const halfYearAgo = '2026-06-01T00:00:00.000Z';
    expect(computeRecencyMultiplier('profile', halfYearAgo, nowMs)).toBeGreaterThan(
      computeRecencyMultiplier('decisions', halfYearAgo, nowMs)
    );
    expect(computeRecencyMultiplier('decisions', halfYearAgo, nowMs)).toBeGreaterThan(
      computeRecencyMultiplier('experiences', halfYearAgo, nowMs)
    );
    expect(computeRecencyMultiplier('experiences', halfYearAgo, nowMs)).toBeGreaterThan(
      computeRecencyMultiplier('context', halfYearAgo, nowMs)
    );

    const dir = makeTempDir('enso-recency-');
    const store = new MemoryV2Store(dir);
    const oneYearAgo = new Date('2025-12-01T00:00:00.000Z');
    const oneDayAgo = new Date('2026-11-30T00:00:00.000Z');

    store.writeDoc({
      spaceId: 'proj:rec',
      relPath: 'decisions/cache-old.md',
      title: '缓存架构方案',
      abstract: '服务端本地缓存架构方案说明',
      keywords: ['缓存架构', 'cache', 'architecture'],
      body: '缓存架构采用 Redis 集群实现分布式缓存。',
      source: 'observed',
      allowResurrect: true,
      now: oneYearAgo,
    });
    // 给旧笔记模拟 10 次历史读取命中
    for (let i = 0; i < 10; i++) {
      store.readDoc('proj:rec', 'decisions/cache-old.md', { recordUsage: true });
    }

    store.writeDoc({
      spaceId: 'proj:rec',
      relPath: 'decisions/cache-new.md',
      title: '缓存架构方案',
      abstract: '服务端本地缓存架构方案说明',
      keywords: ['缓存架构', 'cache', 'architecture'],
      body: '缓存架构改为本地内存 LRU 方案，移除集群依赖。',
      source: 'user_stated',
      allowResurrect: true,
      now: oneDayAgo,
    });

    const hits = store.search({
      query: '缓存架构方案',
      spaceIds: ['proj:rec'],
      nowMs,
      recordAppearances: false,
    });
    expect(hits.map((h) => h.relPath)).toEqual([
      'decisions/cache-new.md',
      'decisions/cache-old.md',
    ]);
    store.close();
  });

  it('aliases 无损 YAML 往返、零成本 FTS 同义词/双语召回与重建保留', () => {
    const raw = serializeMemoryMarkdown(
      {
        title: 'macOS Notarization',
        abstract: 'Apple notarization steps for DMG',
        keywords: ['notarization', 'dmg'],
        aliases: ['苹果公证', 'codesign', 'apple-notary'],
        source: 'user_stated',
        createdAt: '2026-11-29T10:00:00.000Z',
        updatedAt: '2026-11-29T11:00:00.000Z',
      },
      'Run notarytool submit on the signed DMG.'
    );
    const parsed = parseMemoryMarkdown(raw, 'release/notary.md');
    expect(parsed.frontmatter.aliases).toEqual(['苹果公证', 'codesign', 'apple-notary']);

    const dir = makeTempDir('enso-aliases-');
    const store = new MemoryV2Store(dir);
    store.writeDoc({
      spaceId: 'proj:rel',
      relPath: 'release/notary.md',
      title: 'macOS Notarization',
      abstract: 'Submit DMG to Apple notary service',
      keywords: ['notarization', 'dmg'],
      aliases: ['苹果公证', 'codesign', '签名公证'],
      body: 'Run xcrun notarytool submit after building the DMG artifact.',
      source: 'user_stated',
      allowResurrect: true,
    });

    const hits = store.search({
      query: '苹果公证',
      spaceIds: ['proj:rel'],
      recordAppearances: false,
    });
    expect(hits).toHaveLength(1);
    expect(hits[0].relPath).toBe('release/notary.md');

    store.rebuildIndexFromDisk();
    const afterRebuild = store.search({
      query: 'codesign',
      spaceIds: ['proj:rel'],
      recordAppearances: false,
    });
    expect(afterRebuild).toHaveLength(1);
    expect(store.readDoc('proj:rel', 'release/notary.md')?.aliases).toEqual([
      '苹果公证',
      'codesign',
      '签名公证',
    ]);
    store.close();
  });

  it('1-hop Wiki 互链召回（正链 + 反链），且无关查询保持 100% 拒答', () => {
    const dir = makeTempDir('enso-wiki-hop-');
    const store = new MemoryV2Store(dir);
    store.writeDoc({
      spaceId: 'proj:wiki',
      relPath: 'release/notarization.md',
      title: 'macOS 公证流程',
      keywords: ['notarization', '公证', 'dmg'],
      body: '打包公证前请确认证书配置，详见 [[infra/signing/apple.md|苹果证书]]。',
      source: 'user_stated',
      allowResurrect: true,
    });
    store.writeDoc({
      spaceId: 'proj:wiki',
      relPath: 'infra/signing/apple.md',
      title: 'Developer ID 证书与 Team ID',
      keywords: ['Developer ID', 'Team ID', 'keychain'],
      body: 'CI 使用独立 keychain 导入 Developer ID Application 证书与 Team ID。',
      source: 'user_stated',
      allowResurrect: true,
    });

    // 正向 1-hop：命中 notarization.md，自动低权拉出被链接的 apple.md
    const forward = store.search({
      query: 'macOS notarization 公证',
      spaceIds: ['proj:wiki'],
      recordAppearances: false,
    });
    expect(forward.map((h) => h.relPath)).toEqual([
      'release/notarization.md',
      'infra/signing/apple.md',
    ]);
    expect(forward[0].relatedPaths).toEqual(['infra/signing/apple.md']);
    expect(forward[1].linkedFrom).toBe('release/notarization.md');
    expect(forward[0].score).toBeGreaterThan(forward[1].score);

    // 反向 1-hop：命中 apple.md，自动反链拉出引用它的 notarization.md
    const reverse = store.search({
      query: 'Developer ID keychain',
      spaceIds: ['proj:wiki'],
      recordAppearances: false,
    });
    expect(reverse.map((h) => h.relPath)).toEqual([
      'infra/signing/apple.md',
      'release/notarization.md',
    ]);
    expect(reverse[1].linkedFrom).toBe('infra/signing/apple.md');

    // includeLinked: false 关闭互链扩展，只返回直接命中
    const directOnly = store.search({
      query: 'macOS notarization 公证',
      spaceIds: ['proj:wiki'],
      includeLinked: false,
      recordAppearances: false,
    });
    expect(directOnly.map((h) => h.relPath)).toEqual(['release/notarization.md']);

    // 严守拒答：无关查询绝不因图结构复活空结果
    const unrelated = store.search({
      query: 'Kubernetes Helm Ingress TLS cert-manager',
      spaceIds: ['proj:wiki'],
      recordAppearances: false,
    });
    expect(unrelated).toEqual([]);
    store.close();
  });

  it('零成本查询意图加权与 category/updatedAfter/updatedBefore 精确过滤', async () => {
    expect(detectQueryIntent('为什么决定不用 Redis')).toEqual({
      categories: ['decisions'],
      boost: QUERY_INTENT_BOOST,
    });
    expect(detectQueryIntent('我的代码规范和回复偏好')).toEqual({
      categories: ['preferences'],
      boost: QUERY_INTENT_BOOST,
    });
    expect(detectQueryIntent('上次构建报错怎么修')).toEqual({
      categories: ['experiences'],
      boost: QUERY_INTENT_BOOST,
    });
    expect(detectQueryIntent('Redis connection pool')).toEqual({ categories: [], boost: 1 });

    const dir = makeTempDir('enso-intent-filter-');
    const store = new MemoryV2Store(dir);
    const sameDate = new Date('2026-10-15T12:00:00.000Z');
    const olderDate = new Date('2026-03-01T12:00:00.000Z');

    store.writeDoc({
      spaceId: 'proj:intent',
      relPath: 'decisions/redis-choice.md',
      title: 'Redis 缓存选型',
      abstract: 'Redis 缓存架构选型说明',
      keywords: ['Redis', '缓存', '选型'],
      body: '本地桌面端不采用 Redis 缓存服务，直接用内存与 SQLite。',
      source: 'user_stated',
      allowResurrect: true,
      now: sameDate,
    });
    store.writeDoc({
      spaceId: 'proj:intent',
      relPath: 'experiences/redis-error.md',
      title: 'Redis 缓存报错修复',
      abstract: 'Redis 缓存连接报错排查记录',
      keywords: ['Redis', '缓存', '报错'],
      body: '测试环境连接 Redis 缓存报错 ECONNREFUSED 时的排查修复步骤。',
      source: 'observed',
      allowResurrect: true,
      now: olderDate,
    });

    // 决策类查询优先命中 decisions/
    const decisionHits = store.search({
      query: '为什么不用 Redis 缓存',
      spaceIds: ['proj:intent'],
      nowMs: Date.parse('2026-10-20T00:00:00.000Z'),
      recordAppearances: false,
    });
    expect(decisionHits[0].relPath).toBe('decisions/redis-choice.md');

    // 排障类查询在同日基准下优先命中 experiences/
    const expHits = store.search({
      query: 'Redis 缓存报错怎么修',
      spaceIds: ['proj:intent'],
      nowMs: Date.parse('2026-10-20T00:00:00.000Z'),
      recordAppearances: false,
    });
    expect(expHits[0].relPath).toBe('experiences/redis-error.md');

    // 显式 category 过滤
    const onlyExp = store.search({
      query: 'Redis 缓存',
      spaceIds: ['proj:intent'],
      category: 'experiences',
      recordAppearances: false,
    });
    expect(onlyExp.map((h) => h.relPath)).toEqual(['experiences/redis-error.md']);

    // 日期范围过滤（updatedAfter / updatedBefore 均含边界）
    const afterSummer = store.search({
      query: 'Redis 缓存',
      spaceIds: ['proj:intent'],
      updatedAfter: '2026-06-01',
      recordAppearances: false,
    });
    expect(afterSummer.map((h) => h.relPath)).toEqual(['decisions/redis-choice.md']);

    const beforeSummer = store.search({
      query: 'Redis 缓存',
      spaceIds: ['proj:intent'],
      updatedBefore: '2026-03-01',
      recordAppearances: false,
    });
    expect(beforeSummer.map((h) => h.relPath)).toEqual(['experiences/redis-error.md']);

    // 带意图词的无关查询仍保持 0 命中拒答
    expect(
      store.search({
        query: '为什么决定不用 QuantumBanana999',
        spaceIds: ['proj:intent'],
        recordAppearances: false,
      })
    ).toEqual([]);
    store.close();
  });

  it('写入新路径时零门槛毫秒级同主题去重提示（覆盖 <100 字短决策），原地更新与无关主题不误报', async () => {
    const root = makeTempDir('enso-dedup-root-');
    const svc = new MemoryV2Service({
      memoryRoot: () => root,
      sessionsDir: () => root,
      llmResolver: async () => null,
      transcriptReader: async () => [],
      onChanged: () => {},
      isAutoDreamEnabled: () => false,
    });

    // 先写入一条短决策（< 100 字符）
    const first = (await svc.invokeTool(
      'write',
      {
        path: 'decisions/local-db.md',
        title: '本地数据库选型 SQLite',
        keywords: ['SQLite', '本地数据库', 'storage'],
        content: '桌面端统一采用 better-sqlite3 作为本地数据库。',
      },
      { projectId: 'demo' }
    )) as { status: string; similarExisting?: { path: string }[] };
    expect(first.status).toBe('created');
    expect(first.similarExisting).toBeUndefined();

    // 以新路径写入同主题短决策（< 100 字）-> 返回 created + similarExisting 提示就地合并
    const dup = (await svc.invokeTool(
      'write',
      {
        path: 'decisions/sqlite-storage.md',
        title: 'SQLite 本地数据库决策',
        content: '决定使用 better-sqlite3 做本地数据库。',
      },
      { projectId: 'demo' }
    )) as { status: string; similarExisting?: { path: string; title: string; score: number }[] };
    expect(dup.status).toBe('created');
    expect(dup.similarExisting?.length).toBeGreaterThan(0);
    expect(dup.similarExisting?.[0].path).toBe('decisions/local-db.md');

    // 原地更新已有路径 -> 不附带 similarExisting
    const upd = (await svc.invokeTool(
      'write',
      {
        path: 'decisions/local-db.md',
        title: '本地数据库选型 SQLite',
        content: '桌面端统一采用 better-sqlite3 + WAL 模式。',
      },
      { projectId: 'demo' }
    )) as { status: string; similarExisting?: unknown };
    expect(upd.status).toBe('updated');
    expect(upd.similarExisting).toBeUndefined();

    // 写入完全无关主题 -> 不误报 similarExisting
    const unrelated = (await svc.invokeTool(
      'write',
      {
        path: 'preferences/theme.md',
        title: '深色主题偏好',
        content: '界面默认开启深色主题。',
      },
      { projectId: 'demo' }
    )) as { status: string; similarExisting?: unknown };
    expect(unrelated.status).toBe('created');
    expect(unrelated.similarExisting).toBeUndefined();

    // 通过 service.invokeTool('search') 验证过滤参数透传与 appearances 累加
    const searchRes = (await svc.invokeTool(
      'search',
      { query: 'SQLite 本地数据库', category: 'decisions', limit: 5 },
      { projectId: 'demo' }
    )) as { hits: { path: string }[]; total: number };
    expect(searchRes.total).toBeGreaterThan(0);
    expect(svc.getStore().readDoc('proj:demo', 'decisions/local-db.md')?.appearances).toBe(1);
    svc.close();
  });

  it('getHotSnapshot 内存缓存命中并在内部写入或磁盘外部修改后自动失效', () => {
    const dir = makeTempDir('enso-snap-cache-');
    const store = new MemoryV2Store(dir);
    store.writeDoc({
      spaceId: 'global',
      relPath: 'profile.md',
      title: '用户画像',
      body: '偏好简洁中文回复。',
      source: 'user_stated',
      allowResurrect: true,
    });

    const snap1 = store.getHotSnapshot([{ spaceId: 'global', label: 'Global' }]);
    const snap2 = store.getHotSnapshot([{ spaceId: 'global', label: 'Global' }]);
    expect(snap1.text).toContain('偏好简洁中文回复');
    // 命中缓存直接返回同一引用对象
    expect(snap2).toBe(snap1);

    // 内部写入立即失效缓存
    store.writeDoc({
      spaceId: 'global',
      relPath: 'profile.md',
      title: '用户画像',
      body: '偏好简洁中文回复，代码审查注重边界条件。',
      source: 'user_stated',
      allowResurrect: true,
    });
    const snap3 = store.getHotSnapshot([{ spaceId: 'global', label: 'Global' }]);
    expect(snap3.text).toContain('边界条件');

    // 外部编辑器直接改盘 -> stat mtime/size 变更自动失效缓存
    const profilePath = path.join(dir, 'global', 'profile.md');
    fs.writeFileSync(
      profilePath,
      '---\ntitle: "用户画像"\nabstract: "外部更新"\nkeywords: ["画像"]\nsource: user_stated\ncreated_at: "2026-11-01T00:00:00.000Z"\nupdated_at: "2026-12-01T00:00:00.000Z"\n---\n\n外部编辑器更新的新规则：优先复用现有工具函数。\n',
      'utf8'
    );
    const snap4 = store.getHotSnapshot([{ spaceId: 'global', label: 'Global' }]);
    expect(snap4.text).toContain('优先复用现有工具函数');
    store.close();
  });

  it('Schema v4 -> v6 无损迁移：移除只写 docs_fts、保留既有 docs 行并支持内存倒排检索', () => {
    const dir = makeTempDir('enso-schema-v6-');
    const dbPath = path.join(dir, 'index.db');
    const v4 = new Database(dbPath);
    v4.exec(`
      CREATE TABLE docs (
        id TEXT PRIMARY KEY, space_id TEXT NOT NULL, rel_path TEXT NOT NULL,
        category TEXT NOT NULL, title TEXT NOT NULL, abstract TEXT NOT NULL,
        keywords_json TEXT NOT NULL DEFAULT '[]', aliases_json TEXT NOT NULL DEFAULT '[]',
        links_json TEXT NOT NULL DEFAULT '[]', body TEXT NOT NULL,
        source TEXT NOT NULL DEFAULT 'observed', derived_json TEXT NOT NULL DEFAULT '[]',
        content_hash TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
        usage_count INTEGER NOT NULL DEFAULT 0, appearances INTEGER NOT NULL DEFAULT 0, last_used_at TEXT
      );
      CREATE VIRTUAL TABLE docs_fts USING fts5(
        doc_id UNINDEXED, space_id UNINDEXED, title_tok, keywords_tok, body_tok,
        tokenize='unicode61 remove_diacritics 2'
      );
      CREATE TABLE tombstones (
        id INTEGER PRIMARY KEY AUTOINCREMENT, space_id TEXT NOT NULL, rel_path TEXT NOT NULL,
        content_hash TEXT NOT NULL, topic_fingerprint TEXT NOT NULL, reason TEXT, deleted_at TEXT NOT NULL
      );
      CREATE TABLE session_cursors (
        session_id TEXT PRIMARY KEY, space_id TEXT NOT NULL, session_file TEXT NOT NULL,
        last_entry_id TEXT, processed_entry_id TEXT, stage1_status TEXT NOT NULL DEFAULT 'pending',
        rollout_summary TEXT, raw_memory TEXT, consumed_in_s2 INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL
      );
      CREATE TABLE dream_leases (
        lock_name TEXT PRIMARY KEY, owner TEXT NOT NULL, acquired_at TEXT NOT NULL, expires_at TEXT NOT NULL
      );
      CREATE TABLE memory_diffs (
        id TEXT PRIMARY KEY, space_id TEXT NOT NULL, trigger TEXT NOT NULL, created_at TEXT NOT NULL,
        reverted_at TEXT, summary TEXT NOT NULL, operations_json TEXT NOT NULL
      );
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO docs (rowid, id, space_id, rel_path, category, title, abstract, keywords_json, aliases_json, links_json, body, source, derived_json, content_hash, created_at, updated_at, usage_count, appearances, last_used_at)
      VALUES (7, 'proj:v6/decisions/db.md', 'proj:v6', 'decisions/db.md', 'decisions', 'SQLite WAL 引擎', '本地索引库', '["SQLite","WAL"]', '[]', '[]', '采用 WAL 模式。', 'user_stated', '[]', 'h1', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', 3, 2, NULL);
      PRAGMA user_version = 4;
    `);
    v4.close();

    // 验证 tokenizeForFtsIndex 不再产出未使用的 3-gram
    const toks = tokenizeForFtsIndex('本地索引库').split(' ');
    expect(toks).toContain('本地');
    expect(toks).toContain('索引');
    expect(toks).not.toContain('本地索');

    const upgraded = openMemoryV2IndexDb(dbPath);
    expect(upgraded.pragma('user_version', { simple: true })).toBe(MEMORY_V2_INDEX_SCHEMA_VERSION);
    const ftsTable = upgraded
      .prepare("SELECT name FROM sqlite_master WHERE name = 'docs_fts'")
      .get();
    expect(ftsTable).toBeUndefined();
    const preserved = upgraded
      .prepare('SELECT rowid, id, usage_count, appearances FROM docs WHERE rowid = 7')
      .get() as { rowid: number; id: string; usage_count: number; appearances: number } | undefined;
    expect(preserved).toEqual({
      rowid: 7,
      id: 'proj:v6/decisions/db.md',
      usage_count: 3,
      appearances: 2,
    });
    upgraded.close();

    // 升级后打开 MemoryV2Store 立即可检索迁移保留的文档
    const store = new MemoryV2Store(dir);
    const hits = store.search({
      query: 'SQLite WAL',
      spaceIds: ['proj:v6'],
      recordAppearances: false,
    });
    expect(hits).toHaveLength(1);
    expect(hits[0].relPath).toBe('decisions/db.md');
    store.close();
  });

  it('曝光缓冲在 search 后即时可见，并在 close() 落盘后跨重启持久保留', () => {
    const dir = makeTempDir('enso-buffered-app-');
    let store = new MemoryV2Store(dir);
    store.writeDoc({
      spaceId: 'proj:buf',
      relPath: 'experiences/cache-hit.md',
      title: 'SQLite WAL 缓冲测试',
      keywords: ['sqlite', 'wal', 'buffer'],
      body: '验证检索曝光计数在内存缓冲且关闭时落盘。',
      source: 'observed',
      allowResurrect: true,
    });

    for (let i = 0; i < 3; i++) {
      const hits = store.search({ query: 'SQLite WAL 缓冲', spaceIds: ['proj:buf'] });
      expect(hits).toHaveLength(1);
    }

    // 未关闭前 readDoc 与 listDocs 立即看到缓冲增量
    expect(store.readDoc('proj:buf', 'experiences/cache-hit.md')?.appearances).toBe(3);
    expect(store.listDocs('proj:buf')[0]?.appearances).toBe(3);

    // close() 批量刷回 SQLite，重新打开后计数完整保留
    store.close();
    store = new MemoryV2Store(dir);
    expect(store.readDoc('proj:buf', 'experiences/cache-hit.md')?.appearances).toBe(3);
    expect(store.readDoc('proj:buf', 'experiences/cache-hit.md')?.lastUsedAt).toBeTruthy();
    store.close();
  });

  it('意图壳词剥离 + 零硬编码同义词表：仅通过显式 aliases/双语 keywords 跨语种召回，且无关查询 0% 误报', () => {
    // 剥离壳词后不产生跨界垃圾 2-gram（如「么决」「定用」「错怎」）
    const parsed = parseSearchQuery('为什么决定用 Biome');
    expect(parsed.substantiveTerms).toEqual(['biome']);
    expect(parsed.intent.categories).toEqual(['decisions']);

    const dir = makeTempDir('enso-concept-exp-');
    const store = new MemoryV2Store(dir);
    store.writeDoc({
      spaceId: 'proj:bi',
      relPath: 'preferences/code-review.md',
      title: 'Code Review & PR Diff Hygiene',
      keywords: ['PR', 'diff', 'code review', 'minimal'],
      body: 'Keep pull request diffs minimal and strictly scoped to the ticket.',
      source: 'user_stated',
      allowResurrect: true,
    });
    store.writeDoc({
      spaceId: 'proj:bi',
      relPath: 'infra/docker-layer.md',
      title: 'Multi-Stage Dockerfile Alpine Layer Optimization',
      keywords: ['Dockerfile', 'layer cache', 'slim'],
      aliases: ['容器镜像', '分层缓存'],
      body: 'Copy lockfile before source tree to preserve layer cache and keep image slim.',
      source: 'observed',
      allowResurrect: true,
    });
    store.writeDoc({
      spaceId: 'proj:bi',
      relPath: 'experiences/hydration-mismatch.md',
      title: 'Fixing React SSR Hydration Mismatch on Dates',
      keywords: ['SSR', 'hydration mismatch', 'Date', 'timezone', '服务端渲染', '水合不一致'],
      body: 'Defer locale Date formatting to client effect to prevent hydration mismatch warnings.',
      source: 'observed',
      allowResurrect: true,
    });

    // 零硬编码同义词表：未声明 aliases/中文关键词的纯英文文档，纯中文查询应诚实返回空集
    expect(
      store.search({
        query: '合并请求改动范围审查要求',
        spaceIds: ['proj:bi'],
        recordAppearances: false,
      })
    ).toEqual([]);

    // 显式声明 aliases 或双语 keywords 的英文文档，纯中文自然查询可精准召回
    expect(
      store.search({
        query: '容器镜像分层缓存瘦身优化',
        spaceIds: ['proj:bi'],
        recordAppearances: false,
      })[0]?.relPath
    ).toBe('infra/docker-layer.md');
    expect(
      store.search({
        query: '服务端渲染日期水合不一致警告',
        spaceIds: ['proj:bi'],
        recordAppearances: false,
      })[0]?.relPath
    ).toBe('experiences/hydration-mismatch.md');

    // 单泛词/跨领域碰撞与带意图壳词的无关查询严格 0 命中
    expect(
      store.search({
        query: 'sourdough levain hydration percentage bulk fermentation',
        spaceIds: ['proj:bi'],
        recordAppearances: false,
      })
    ).toEqual([]);
    expect(
      store.search({
        query: '为什么决定冬季去冰岛雷克雅未克看北极光旅行',
        spaceIds: ['proj:bi'],
        recordAppearances: false,
      })
    ).toEqual([]);
    store.close();
  });

  it('热度时间衰减 + decisions 衰减 + user_stated 权威加权：新决策稳定压过百天前高命中旧决策', () => {
    const dir = makeTempDir('enso-usage-decay-');
    const store = new MemoryV2Store(dir);
    const nowMs = Date.parse('2026-12-01T12:00:00.000Z');
    const oldDate = new Date(nowMs - 110 * 86_400_000);
    const newDate = new Date(nowMs - 2 * 86_400_000);

    const oldWrite = store.writeDoc({
      spaceId: 'proj:rank',
      relPath: 'decisions/bundler-old.md',
      title: '前端打包构建工具方案（旧版 Webpack）',
      keywords: ['打包', '构建工具', 'Webpack', 'bundler'],
      body: '早期打包构建工具方案采用 Webpack 5。',
      source: 'observed',
      allowResurrect: true,
      now: oldDate,
    });
    expect(oldWrite.status).toBe('written');
    // 给 110 天前的旧决策注入 22 次历史命中（last_used_at 同样停留在 110 天前）
    store.db
      .prepare('UPDATE docs SET usage_count = 22, last_used_at = ? WHERE id = ?')
      .run(oldDate.toISOString(), 'proj:rank/decisions/bundler-old.md');

    store.writeDoc({
      spaceId: 'proj:rank',
      relPath: 'decisions/bundler-new.md',
      title: '前端打包构建工具方案（新版 Vite）',
      keywords: ['打包', '构建工具', 'Vite', 'bundler'],
      body: '最新打包构建工具方案切换为 Vite + Rollup。',
      source: 'user_stated',
      allowResurrect: true,
      now: newDate,
    });

    const hits = store.search({
      query: '前端打包构建工具方案',
      spaceIds: ['proj:rank'],
      nowMs,
      recordAppearances: false,
    });
    expect(hits[0]?.relPath).toBe('decisions/bundler-new.md');
    store.close();
  });

  it('1-hop Wiki 扩展保序：高分主命中的关联邻居不被弱直出拉平覆盖', () => {
    const dir = makeTempDir('enso-wiki-order-');
    const store = new MemoryV2Store(dir);
    const nowMs = Date.parse('2026-12-01T12:00:00.000Z');

    store.writeDoc({
      spaceId: 'proj:w',
      relPath: 'context.md',
      title: 'Atlas CLI Architecture Overview',
      keywords: ['Atlas CLI', 'architecture', 'overview', 'orchestration'],
      body: 'Build orchestration lives in [[decisions/monorepo-build.md]].',
      source: 'observed',
      allowResurrect: true,
      now: new Date(nowMs - 15 * 86_400_000),
    });
    store.writeDoc({
      spaceId: 'proj:w',
      relPath: 'decisions/monorepo-build.md',
      title: 'Turborepo Build Graph',
      keywords: ['Turborepo', 'monorepo'],
      body: 'Incremental task graph across workspace packages.',
      source: 'observed',
      allowResurrect: true,
      now: new Date(nowMs - 25 * 86_400_000),
    });
    store.writeDoc({
      spaceId: 'proj:w',
      relPath: 'release/pipeline.md',
      title: 'Release Pipeline',
      keywords: ['Atlas', 'pipeline'],
      body: 'Calls [[release/signing.md]] and [[infra/cache.md]].',
      source: 'observed',
      allowResurrect: true,
      now: new Date(nowMs - 10 * 86_400_000),
    });
    store.writeDoc({
      spaceId: 'proj:w',
      relPath: 'release/signing.md',
      title: 'Signing Steps',
      keywords: ['signing'],
      body: 'Developer ID signing steps.',
      source: 'observed',
      allowResurrect: true,
      now: new Date(nowMs - 2 * 86_400_000),
    });
    store.writeDoc({
      spaceId: 'proj:w',
      relPath: 'infra/cache.md',
      title: 'CI Cache',
      keywords: ['cache'],
      body: 'Store caching steps.',
      source: 'observed',
      allowResurrect: true,
      now: new Date(nowMs - 3 * 86_400_000),
    });

    const hits = store.search({
      query: 'Atlas CLI architecture overview build orchestration',
      spaceIds: ['proj:w'],
      nowMs,
      limit: 5,
      recordAppearances: false,
    });
    expect(hits[0]?.relPath).toBe('context.md');
    const monoIdx = hits.findIndex((h) => h.relPath === 'decisions/monorepo-build.md');
    const signIdx = hits.findIndex((h) => h.relPath === 'release/signing.md');
    expect(monoIdx).toBeGreaterThan(0);
    expect(monoIdx).toBeLessThan(5);
    if (signIdx >= 0) {
      expect(monoIdx).toBeLessThan(signIdx);
    }
    store.close();
  });

  it('writeDoc 高权威冲突护栏：observed 不可静默覆写 user_stated，新建冲突兄弟文档暴露 conflict 元数据', () => {
    const dir = makeTempDir('enso-write-guard-');
    const store = new MemoryV2Store(dir);

    store.writeDoc({
      spaceId: 'proj:guard',
      relPath: 'decisions/pkg-manager.md',
      title: '包管理器固定使用 pnpm',
      keywords: ['pnpm', 'npm', 'yarn', '包管理器'],
      body: '仓库强制使用 pnpm，禁止使用 npm 或 yarn。',
      source: 'user_stated',
      allowResurrect: true,
    });

    // Case A：同路径 observed 写入（allowResurrect: false）-> 保留原文与 user_stated，幂等追加 Pending Conflict
    const overwrite = store.writeDoc({
      spaceId: 'proj:guard',
      relPath: 'decisions/pkg-manager.md',
      title: '包管理器改用 yarn',
      keywords: ['yarn', '包管理器'],
      body: '观察到某次会话运行了 yarn，建议改用 yarn。',
      source: 'observed',
      allowResurrect: false,
    });
    expect(overwrite.status).toBe('written');
    if (overwrite.status === 'written') {
      expect(overwrite.conflictExposed).toBe(true);
      expect(overwrite.conflict?.kind).toBe('overwrite_user_stated');
      expect(overwrite.doc.source).toBe('user_stated');
      expect(overwrite.doc.body).toContain('仓库强制使用 pnpm');
      expect(overwrite.doc.body).toContain('## Pending Conflict');
      expect(overwrite.doc.body).toContain('建议改用 yarn');
    }

    // 幂等性：重复写入同一冲突观察不产生重复条目
    const repeat = store.writeDoc({
      spaceId: 'proj:guard',
      relPath: 'decisions/pkg-manager.md',
      title: '包管理器改用 yarn',
      body: '观察到某次会话运行了 yarn，建议改用 yarn。',
      source: 'observed',
      allowResurrect: false,
    });
    if (repeat.status === 'written') {
      const bulletCount = (repeat.doc.body.match(/Unconfirmed conflicting observation:/g) ?? [])
        .length;
      expect(bulletCount).toBe(1);
    }

    // Case B：在 decisions/ 新建与 user_stated 同主题冲突的 observed 兄弟文档 -> 暴露 conflictWith 与 similarExisting
    const sibling = store.writeDoc({
      spaceId: 'proj:guard',
      relPath: 'decisions/npm-install-note.md',
      title: '依赖安装改用 npm install',
      keywords: ['npm', 'pnpm', '包管理器'],
      body: '某次测试使用 npm install，考虑切换 npm。',
      source: 'observed',
      allowResurrect: false,
    });
    expect(sibling.status).toBe('written');
    if (sibling.status === 'written') {
      expect(sibling.conflictExposed).toBe(true);
      expect(sibling.conflict?.kind).toBe('sibling_user_stated');
      expect(sibling.conflictWith).toContain('decisions/pkg-manager.md');
      expect(sibling.similarExisting?.some((s) => s.path === 'decisions/pkg-manager.md')).toBe(
        true
      );
    }

    // Control：显式 user_stated + allowResurrect: true 正常覆写，不触发冲突护栏
    const explicit = store.writeDoc({
      spaceId: 'proj:guard',
      relPath: 'decisions/pkg-manager.md',
      title: '包管理器更新为 pnpm 10',
      keywords: ['pnpm', '包管理器'],
      body: '用户明确升级并固定使用 pnpm 10。',
      source: 'user_stated',
      allowResurrect: true,
    });
    expect(explicit.status).toBe('written');
    if (explicit.status === 'written') {
      expect(explicit.conflictExposed).toBeUndefined();
      expect(explicit.doc.source).toBe('user_stated');
      expect(explicit.doc.body).toContain('pnpm 10');
    }
    store.close();
  });

  it('writeDoc：observed 写入保留 user_stated 原文但删掉 Pending Conflict 时，挂起冲突原样保留', () => {
    const dir = makeTempDir('enso-write-guard-conflict-');
    const store = new MemoryV2Store(dir);
    const base = {
      spaceId: 'proj:guard',
      relPath: 'preferences/reply-language.md',
      title: '回复语言',
      keywords: ['中文', '回复'],
    };
    const conflict =
      '## Pending Conflict\n- [2026-12-01] Unconfirmed conflicting observation: 改用英文';
    store.writeDoc({
      ...base,
      body: `- 回复一律使用中文。\n\n${conflict}`,
      source: 'user_stated',
      allowResurrect: true,
    });

    store.writeDoc({ ...base, body: '- 回复一律使用中文。', source: 'observed' });
    const afterObserved = store.readDoc('proj:guard', 'preferences/reply-language.md');
    expect(afterObserved?.source).toBe('user_stated');
    expect(afterObserved?.body).toContain('- 回复一律使用中文。');
    expect(afterObserved?.body).toContain(conflict);

    store.writeDoc({
      ...base,
      body: '- 回复一律使用中文。',
      source: 'user_stated',
      allowResurrect: true,
    });
    const afterUser = store.readDoc('proj:guard', 'preferences/reply-language.md');
    expect(afterUser?.body).not.toContain('## Pending Conflict');
    store.close();
  });

  it('writeDoc：observed 写入自带 Pending Conflict 节时，旧冲突条目原样保留', () => {
    const dir = makeTempDir('enso-write-guard-conflict-replace-');
    const store = new MemoryV2Store(dir);
    const base = {
      spaceId: 'proj:guard',
      relPath: 'preferences/reply-language.md',
      title: '回复语言',
      keywords: ['中文', '回复'],
    };
    const oldEntry = '- [2026-12-01] Unconfirmed conflicting observation: 改用英文';
    const newEntry = '- [2026-12-10] 某次会话要求日文回复';
    store.writeDoc({
      ...base,
      body: `- 回复一律使用中文。\n\n## Pending Conflict\n${oldEntry}`,
      source: 'user_stated',
      allowResurrect: true,
    });

    store.writeDoc({
      ...base,
      body: `- 回复一律使用中文。\n\n## Pending Conflict\n${newEntry}`,
      source: 'observed',
    });
    const afterObserved = store.readDoc('proj:guard', 'preferences/reply-language.md');
    expect(afterObserved?.source).toBe('user_stated');
    expect(afterObserved?.body).toContain('- 回复一律使用中文。');
    expect(afterObserved?.body).toContain(oldEntry);
    expect(afterObserved?.body).toContain(newEntry);
    expect(afterObserved?.body.match(/## Pending Conflict/g)).toHaveLength(1);

    const userBody = `- 回复一律使用中文。\n\n## Pending Conflict\n${newEntry}`;
    store.writeDoc({ ...base, body: userBody, source: 'user_stated', allowResurrect: true });
    expect(store.readDoc('proj:guard', 'preferences/reply-language.md')?.body).toBe(userBody);
    store.close();
  });

  it('内存增量倒排索引在 write / update / delete / rebuildIndexFromDisk 全生命周期保持严格一致', () => {
    const dir = makeTempDir('enso-memidx-sync-');
    const store = new MemoryV2Store(dir);

    store.writeDoc({
      spaceId: 'proj:sync',
      relPath: 'decisions/alpha.md',
      title: 'Alpha Protocol',
      keywords: ['alpha', 'quartz'],
      body: 'Initial protocol uses quartz engine.',
      source: 'user_stated',
      allowResurrect: true,
    });

    // 首次检索触发内存索引加载
    expect(
      store.search({ query: 'quartz', spaceIds: ['proj:sync'], recordAppearances: false })
    ).toHaveLength(1);

    // 原地更新替换旧词 -> 旧词立即不可查，新词立即可查
    store.writeDoc({
      spaceId: 'proj:sync',
      relPath: 'decisions/alpha.md',
      title: 'Alpha Protocol',
      keywords: ['alpha', 'obsidian'],
      body: 'Updated protocol migrated to obsidian engine.',
      source: 'user_stated',
      allowResurrect: true,
    });
    expect(
      store.search({ query: 'quartz', spaceIds: ['proj:sync'], recordAppearances: false })
    ).toEqual([]);
    expect(
      store.search({ query: 'obsidian', spaceIds: ['proj:sync'], recordAppearances: false })[0]
        ?.relPath
    ).toBe('decisions/alpha.md');

    // 删除后立即从内存索引消失
    store.deleteDoc('proj:sync', 'decisions/alpha.md');
    expect(
      store.search({ query: 'obsidian', spaceIds: ['proj:sync'], recordAppearances: false })
    ).toEqual([]);

    // 写入外部磁盘文件后 rebuildIndexFromDisk 完整恢复内存与 SQLite 索引
    const extPath = path.join(dir, 'projects', 'sync', 'decisions', 'external.md');
    fs.mkdirSync(path.dirname(extPath), { recursive: true });
    fs.writeFileSync(
      extPath,
      '---\ntitle: "External Note"\nabstract: "Disk written"\nkeywords: ["cobalt"]\nsource: observed\ncreated_at: "2026-11-01T00:00:00.000Z"\nupdated_at: "2026-11-01T00:00:00.000Z"\n---\n\nDirect disk cobalt payload.\n',
      'utf8'
    );
    const rebuilt = store.rebuildIndexFromDisk();
    expect(rebuilt.indexed).toBe(1);
    expect(
      store.search({ query: 'cobalt', spaceIds: ['proj:sync'], recordAppearances: false })[0]
        ?.relPath
    ).toBe('decisions/external.md');
    store.close();
  });

  it('readDoc() 在外部仅修改 YAML frontmatter（正文不变）时同步 SQLite、内存索引与 INDEX.md', () => {
    const dir = makeTempDir('enso-fm-edit-');
    const store = new MemoryV2Store(dir);
    store.writeDoc({
      spaceId: 'proj:fm',
      relPath: 'decisions/cache.md',
      title: 'Old Caching Policy',
      abstract: 'Original alpha cache policy',
      keywords: ['oldtokenalpha', 'caching'],
      aliases: ['legacyaliasalpha'],
      body: 'Shared immutable body describing local disk persistence.',
      source: 'user_stated',
      allowResurrect: true,
    });

    // 预热内存倒排索引
    expect(
      store.search({ query: 'oldtokenalpha', spaceIds: ['proj:fm'], recordAppearances: false })
    ).toHaveLength(1);

    // 外部直接仅修改 frontmatter（body 完全不变）
    const mdPath = path.join(dir, 'projects', 'fm', 'decisions', 'cache.md');
    const raw = fs.readFileSync(mdPath, 'utf8');
    const updatedRaw = raw
      .replace('Old Caching Policy', 'New Caching Policy')
      .replace('Original alpha cache policy', 'Refreshed beta cache policy')
      .replace('oldtokenalpha', 'newtokenbeta')
      .replace('legacyaliasalpha', 'freshaliasbeta');
    fs.writeFileSync(mdPath, updatedRaw, 'utf8');

    const doc = store.readDoc('proj:fm', 'decisions/cache.md');
    expect(doc?.title).toBe('New Caching Policy');
    expect(doc?.keywords).toContain('newtokenbeta');

    // 旧词立刻消失，新词与新别名立即可搜，INDEX.md 已同步
    expect(
      store.search({ query: 'oldtokenalpha', spaceIds: ['proj:fm'], recordAppearances: false })
    ).toEqual([]);
    expect(
      store.search({ query: 'newtokenbeta', spaceIds: ['proj:fm'], recordAppearances: false })[0]
        ?.relPath
    ).toBe('decisions/cache.md');
    expect(
      store.search({ query: 'freshaliasbeta', spaceIds: ['proj:fm'], recordAppearances: false })[0]
        ?.relPath
    ).toBe('decisions/cache.md');
    const indexMd = fs.readFileSync(path.join(dir, 'projects', 'fm', 'INDEX.md'), 'utf8');
    expect(indexMd).toContain('New Caching Policy');
    store.close();
  });

  it('pendingAppearances 通过 unref 防抖定时器自动落盘，无需等待 close() 或达到 256 篇', async () => {
    const dir = makeTempDir('enso-app-timer-');
    const store = new MemoryV2Store(dir, { appearanceFlushDebounceMs: 30 });
    store.writeDoc({
      spaceId: 'proj:timer',
      relPath: 'experiences/small-ws.md',
      title: 'Small Workspace Survival',
      keywords: ['chronos', 'debounce'],
      body: 'Single doc workspace must persist search appearances before crash.',
      source: 'observed',
      allowResurrect: true,
    });

    const hits = store.search({ query: 'chronos', spaceIds: ['proj:timer'] });
    expect(hits).toHaveLength(1);

    // 紧接着同步检查 SQLite 尚未落盘（search 保持 0ms 无同步写库）
    const checkDb = new Database(path.join(dir, 'index.db'), { readonly: true });
    const immediate = checkDb
      .prepare("SELECT appearances FROM docs WHERE id = 'proj:timer/experiences/small-ws.md'")
      .get() as { appearances: number };
    expect(immediate.appearances).toBe(0);

    // 等待防抖定时器自动刷盘（未调用 close() 或 flushPendingAppearances()）
    await new Promise((resolve) => setTimeout(resolve, 90));
    const afterTimer = checkDb
      .prepare("SELECT appearances FROM docs WHERE id = 'proj:timer/experiences/small-ws.md'")
      .get() as { appearances: number };
    expect(afterTimer.appearances).toBe(1);

    checkDb.close();
    store.close();
  });

  it('多实例并发打开同一 rootDir 时，PRAGMA data_version 自动失效陈旧内存索引并保证更新无重复', () => {
    const dir = makeTempDir('enso-multi-inst-');
    const s1 = new MemoryV2Store(dir);
    const s2 = new MemoryV2Store(dir);

    s1.writeDoc({
      spaceId: 'proj:shared',
      relPath: 'decisions/first.md',
      title: 'First Entry',
      keywords: ['firstanchor'],
      body: 'Written by instance s1.',
      source: 'user_stated',
      allowResurrect: true,
    });

    // 预热 s1 内存索引
    expect(
      s1.search({ query: 'firstanchor', spaceIds: ['proj:shared'], recordAppearances: false })
    ).toHaveLength(1);

    // s2 写入第二篇文档 -> s1 必须立即在 search / listDocs 中看到
    s2.writeDoc({
      spaceId: 'proj:shared',
      relPath: 'decisions/second.md',
      title: 'Second Entry',
      keywords: ['oldbeta99'],
      body: 'Written by instance s2 with oldbeta99.',
      source: 'observed',
      allowResurrect: true,
    });
    expect(
      s1.search({ query: 'oldbeta99', spaceIds: ['proj:shared'], recordAppearances: false })[0]
        ?.relPath
    ).toBe('decisions/second.md');
    expect(s1.listDocs('proj:shared')).toHaveLength(2);

    // s1 更新 s2 创建的文档 -> 旧词彻底消失，新词在两个实例都立即可见
    s1.writeDoc({
      spaceId: 'proj:shared',
      relPath: 'decisions/second.md',
      title: 'Second Entry Updated',
      keywords: ['newbeta88'],
      body: 'Updated by instance s1 with newbeta88.',
      source: 'observed',
      allowResurrect: true,
    });
    expect(
      s2.search({ query: 'oldbeta99', spaceIds: ['proj:shared'], recordAppearances: false })
    ).toEqual([]);
    expect(
      s2.search({ query: 'newbeta88', spaceIds: ['proj:shared'], recordAppearances: false })[0]
        ?.relPath
    ).toBe('decisions/second.md');

    // s2 删除文档 -> s1 立刻不可搜
    s2.deleteDoc('proj:shared', 'decisions/second.md');
    expect(
      s1.search({ query: 'newbeta88', spaceIds: ['proj:shared'], recordAppearances: false })
    ).toEqual([]);

    s1.close();
    s2.close();
  });

  it('原则性 IR 门控：杜绝中文长句分母膨胀与缺失核心实体时的泛词误召回', () => {
    const dir = makeTempDir('enso-ir-principled-');
    const store = new MemoryV2Store(dir);

    store.writeDoc({
      spaceId: 'proj:ir',
      relPath: 'infra/webp-pipeline.md',
      title: 'WebP Asset Pipeline',
      keywords: ['webp', 'image', 'pipeline'],
      body: 'Convert uploaded PNG images to WebP inside the static asset pipeline.',
      source: 'observed',
      allowResurrect: true,
    });
    store.writeDoc({
      spaceId: 'proj:ir',
      relPath: 'experiences/playwright-waits.md',
      title: 'Playwright Flaky Test Waits',
      keywords: ['playwright', 'flaky', 'test', 'e2e'],
      body: 'Replace fixed sleep in Playwright E2E tests with locator auto-waiting to stop flaky failures.',
      source: 'observed',
      allowResurrect: true,
    });
    store.writeDoc({
      spaceId: 'proj:ir',
      relPath: 'decisions/pg-migration.md',
      title: 'PostgreSQL Zero-Downtime Migration',
      keywords: ['postgresql', 'migration', 'lock', 'table'],
      body: 'Add nullable columns first during PostgreSQL schema migration to avoid table lock.',
      source: 'user_stated',
      allowResurrect: true,
    });
    store.writeDoc({
      spaceId: 'proj:ir',
      relPath: 'experiences/react-dom-leak.md',
      title: 'React Detached DOM Memory Leak',
      keywords: ['react', 'detached', 'dom', 'memory leak'],
      aliases: ['内存泄漏'],
      body: 'Clean up ResizeObserver refs on unmount to eliminate React detached DOM memory leak.',
      source: 'observed',
      allowResurrect: true,
    });

    // 1. 缺失核心实体时，仅命中泛词（pipeline）绝不跨领域误召回 WebP 图片流水线
    expect(
      store.search({
        query: 'Jenkinsfile declarative pipeline agent docker timeout',
        spaceIds: ['proj:ir'],
        recordAppearances: false,
      })
    ).toEqual([]);

    // 2. 缺失核心实体（df=0）时，仅凭一对泛词（flaky+test / lock+table）必须拒答
    expect(
      store.search({
        query: 'Selenium WebDriver explicit wait flaky test timeout',
        spaceIds: ['proj:ir'],
        recordAppearances: false,
      })
    ).toEqual([]);
    expect(
      store.search({
        query: 'Terraform DynamoDB state lock table consistency check',
        spaceIds: ['proj:ir'],
        recordAppearances: false,
      })
    ).toEqual([]);

    // 3. 自然中文与中英混合长句经连续 CJK 分母压缩，不被重叠 2-gram 淹没，结合实词或 aliases 准确召回
    const pgHits = store.search({
      query: 'PostgreSQL 生产库零停机迁移加列需要注意什么',
      spaceIds: ['proj:ir'],
      recordAppearances: false,
    });
    expect(pgHits[0]?.relPath).toBe('decisions/pg-migration.md');

    const leakHits = store.search({
      query: '前端页面开久了内存泄漏一直涨怎么定位',
      spaceIds: ['proj:ir'],
      recordAppearances: false,
    });
    expect(leakHits[0]?.relPath).toBe('experiences/react-dom-leak.md');

    // 4. parseSearchQuery 支持关闭意图壳词剥离
    const rawParsed = parseSearchQuery('nginx error fix 规则 偏好', {
      stripIntentScaffolding: false,
    });
    expect(rawParsed.substantiveTerms).toEqual(
      expect.arrayContaining(['nginx', 'error', 'fix', '规则', '偏好'])
    );
    expect(rawParsed.optionalCueTerms).toEqual([]);

    store.close();
  });

  it('生命周期与核验新鲜度：Frontmatter 无损往返、修改自动失效、INDEX 剔除 deprecated', () => {
    const t1 = new Date('2026-12-01T10:00:00.000Z');
    const t2 = new Date('2026-12-02T10:00:00.000Z');
    const md = serializeMemoryMarkdown(
      {
        title: '旧认证方案',
        abstract: '已由 OAuth2 取代',
        keywords: ['auth', 'legacy'],
        source: 'user_stated',
        status: 'deprecated',
        supersededBy: 'decisions/oauth2.md',
        verifiedAt: t1.toISOString(),
        createdAt: t1.toISOString(),
        updatedAt: t1.toISOString(),
      },
      '历史 Cookie 认证方案。'
    );
    const parsed = parseMemoryMarkdown(md, 'decisions/legacy-auth.md');
    expect(parsed.frontmatter.status).toBe('deprecated');
    expect(parsed.frontmatter.supersededBy).toBe('decisions/oauth2.md');
    expect(parsed.frontmatter.verifiedAt).toBe(t1.toISOString());
    expect(
      isMemoryVerificationFresh({
        verifiedAt: parsed.frontmatter.verifiedAt,
        updatedAt: parsed.frontmatter.updatedAt,
      })
    ).toBe(true);
    expect(
      isMemoryVerificationFresh({
        verifiedAt: t1.toISOString(),
        updatedAt: t2.toISOString(),
      })
    ).toBe(false);

    const dir = makeTempDir('enso-lifecycle-roundtrip-');
    const store = new MemoryV2Store(dir);
    const w1 = store.writeDoc({
      spaceId: 'proj:life',
      relPath: 'decisions/cache.md',
      title: '缓存策略',
      body: '采用 LRU 缓存。',
      source: 'user_stated',
      verify: true,
      allowResurrect: true,
      now: t1,
    });
    expect(w1.status).toBe('written');
    if (w1.status === 'written') {
      expect(w1.doc.verifiedAt).toBe(t1.toISOString());
      expect(isMemoryVerificationFresh(w1.doc)).toBe(true);
    }

    // 后续编辑不传 verify: true -> 保留历史 verifiedAt，但 updatedAt 前进导致自动失效（fail-closed）
    const w2 = store.writeDoc({
      spaceId: 'proj:life',
      relPath: 'decisions/cache.md',
      title: '缓存策略',
      body: '采用两级 LRU + 磁盘缓存。',
      source: 'user_stated',
      allowResurrect: true,
      now: t2,
    });
    expect(w2.status).toBe('written');
    if (w2.status === 'written') {
      expect(w2.doc.verifiedAt).toBe(t1.toISOString());
      expect(isMemoryVerificationFresh(w2.doc)).toBe(false);
    }

    // deprecated 笔记不进入 L1 热前缀 INDEX.md
    store.writeDoc({
      spaceId: 'proj:life',
      relPath: 'decisions/old-cache.md',
      title: '旧缓存策略',
      body: '已废弃。',
      source: 'observed',
      status: 'deprecated',
      supersededBy: 'decisions/cache.md',
      allowResurrect: true,
      now: t2,
    });
    const idx = renderIndexMarkdown(
      'proj:life',
      store.listDocs('proj:life').map((d) => ({
        relPath: d.relPath,
        category: d.category,
        title: d.title,
        abstract: d.abstract,
        status: d.status,
        usageCount: d.usageCount,
        appearances: d.appearances,
        updatedAt: d.updatedAt,
      }))
    );
    expect(idx).toContain('decisions/cache.md');
    expect(idx).not.toContain('decisions/old-cache.md');

    // 从磁盘全量重建索引后，status / supersededBy / verifiedAt 无损保留
    store.rebuildIndexFromDisk();
    const oldAfterRebuild = store.readDoc('proj:life', 'decisions/old-cache.md');
    expect(oldAfterRebuild?.status).toBe('deprecated');
    expect(oldAfterRebuild?.supersededBy).toBe('decisions/cache.md');
    const cacheAfterRebuild = store.readDoc('proj:life', 'decisions/cache.md');
    expect(cacheAfterRebuild?.verifiedAt).toBe(t1.toISOString());
    store.close();
  });

  it('SQLite 索引库 v7 -> v8 幂等升级：自动补齐 status / superseded_by / verified_at 列', () => {
    const dir = makeTempDir('enso-schema-v7-v8-');
    const dbPath = path.join(dir, 'index.db');
    const legacyDb = new Database(dbPath);
    legacyDb.exec(`
      CREATE TABLE docs (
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
      INSERT INTO docs (id, space_id, rel_path, category, title, abstract, keywords_json, body, source, content_hash, created_at, updated_at)
      VALUES ('proj:m/decisions/a.md', 'proj:m', 'decisions/a.md', 'decisions', 'A', 'abs', '[]', 'body', 'observed', 'hash1', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z');
      PRAGMA user_version = 7;
    `);
    legacyDb.close();

    const upgraded = openMemoryV2IndexDb(dbPath);
    expect(upgraded.pragma('user_version', { simple: true })).toBe(MEMORY_V2_INDEX_SCHEMA_VERSION);
    const row = upgraded
      .prepare('SELECT status, superseded_by, verified_at FROM docs WHERE id = ?')
      .get('proj:m/decisions/a.md') as {
      status: string;
      superseded_by: string | null;
      verified_at: string | null;
    };
    expect(row).toEqual({ status: 'active', superseded_by: null, verified_at: null });
    upgraded.close();
  });

  it('SQLite 索引库 v8 -> v9：补 code_anchors_json，重复启动与半途迁移都幂等，旧版写法仍可写入', () => {
    const dir = makeTempDir('enso-schema-v8-v9-');
    const dbPath = path.join(dir, 'index.db');
    const seeded = openMemoryV2IndexDb(dbPath);
    seeded.exec(`
      ALTER TABLE docs DROP COLUMN code_anchors_json;
      INSERT INTO docs (id, space_id, rel_path, category, title, abstract, body, source, content_hash, created_at, updated_at)
      VALUES ('proj:m/decisions/a.md', 'proj:m', 'decisions/a.md', 'decisions', 'A', 'abs', 'body', 'observed', 'hash1', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z');
      PRAGMA user_version = 8;
    `);
    seeded.close();

    const readAnchors = (db: ReturnType<typeof openMemoryV2IndexDb>) =>
      db.prepare('SELECT code_anchors_json FROM docs WHERE id = ?').get('proj:m/decisions/a.md');

    const upgraded = openMemoryV2IndexDb(dbPath);
    expect(upgraded.pragma('user_version', { simple: true })).toBe(MEMORY_V2_INDEX_SCHEMA_VERSION);
    expect(readAnchors(upgraded)).toEqual({ code_anchors_json: '[]' });
    // 模拟迁移提交前崩溃：列已存在但 user_version 仍为 8
    upgraded.pragma('user_version = 8');
    upgraded.close();

    const reopened = openMemoryV2IndexDb(dbPath);
    expect(reopened.pragma('user_version', { simple: true })).toBe(MEMORY_V2_INDEX_SCHEMA_VERSION);
    expect(readAnchors(reopened)).toEqual({ code_anchors_json: '[]' });
    // 回退到旧版（v8 写法不带 code_anchors_json）后对 v9 库写入不报错
    reopened
      .prepare(
        `INSERT INTO docs (id, space_id, rel_path, category, title, abstract, body, source, content_hash, created_at, updated_at)
         VALUES ('proj:m/decisions/b.md', 'proj:m', 'decisions/b.md', 'decisions', 'B', 'abs', 'body', 'observed', 'hash2', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z')`
      )
      .run();
    reopened.close();

    const again = openMemoryV2IndexDb(dbPath);
    expect(again.prepare('SELECT COUNT(*) AS n FROM docs').get()).toEqual({ n: 2 });
    again.close();
  });

  it('检索生命周期语义：默认隐藏 deprecated、includeDeprecated 降权、排除 1-hop 扩展、新鲜核验微幅提权', () => {
    const dir = makeTempDir('enso-lifecycle-search-');
    const store = new MemoryV2Store(dir);
    const now = new Date('2026-12-05T10:00:00.000Z');

    // 1. active vs deprecated 同词竞争
    store.writeDoc({
      spaceId: 'proj:ls',
      relPath: 'decisions/auth-new.md',
      title: 'Quartz Auth Protocol',
      keywords: ['quartz', 'auth', 'protocol'],
      body: 'Current Quartz Auth Protocol specification. Historical note [[decisions/auth-old.md]].',
      source: 'observed',
      allowResurrect: true,
      now,
    });
    store.writeDoc({
      spaceId: 'proj:ls',
      relPath: 'decisions/auth-old.md',
      title: 'Quartz Auth Protocol Legacy',
      keywords: ['quartz', 'auth', 'protocol', 'legacy'],
      body: 'Deprecated Quartz Auth Protocol legacy draft.',
      source: 'observed',
      status: 'deprecated',
      supersededBy: 'decisions/auth-new.md',
      allowResurrect: true,
      now,
    });

    // 默认检索隐藏 deprecated
    const defaultHits = store.search({
      query: 'Quartz Auth Protocol',
      spaceIds: ['proj:ls'],
      nowMs: now.getTime(),
      recordAppearances: false,
    });
    expect(defaultHits.map((h) => h.relPath)).toEqual(['decisions/auth-new.md']);

    // includeDeprecated=true 返回 deprecated，但 0.25x 降权在 active 之后
    const uiHits = store.search({
      query: 'Quartz Auth Protocol',
      spaceIds: ['proj:ls'],
      includeDeprecated: true,
      nowMs: now.getTime(),
      recordAppearances: false,
    });
    expect(uiHits.map((h) => h.relPath)).toEqual([
      'decisions/auth-new.md',
      'decisions/auth-old.md',
    ]);
    expect(uiHits[1]?.status).toBe('deprecated');
    expect(uiHits[1]?.supersededBy).toBe('decisions/auth-new.md');
    expect(uiHits[0]!.score).toBeGreaterThan(uiHits[1]!.score * 2);

    // 1-hop Wiki 扩展绝不把 deprecated 邻居拉入结果（即使 includeDeprecated=true）
    store.writeDoc({
      spaceId: 'proj:ls',
      relPath: 'experiences/seed-note.md',
      title: 'Kestrel Seed Pipeline',
      keywords: ['kestrel', 'pipeline'],
      body: 'Seed references [[decisions/dep-neighbor.md]] for old context.',
      source: 'observed',
      allowResurrect: true,
      now,
    });
    store.writeDoc({
      spaceId: 'proj:ls',
      relPath: 'decisions/dep-neighbor.md',
      title: 'Unrelated Obsolete Draft',
      keywords: ['obsolete'],
      body: 'Totally different topic.',
      source: 'observed',
      status: 'deprecated',
      supersededBy: 'experiences/seed-note.md',
      allowResurrect: true,
      now,
    });
    const hopHits = store.search({
      query: 'Kestrel Seed Pipeline',
      spaceIds: ['proj:ls'],
      includeDeprecated: true,
      nowMs: now.getTime(),
      recordAppearances: false,
    });
    expect(hopHits.map((h) => h.relPath)).toEqual(['experiences/seed-note.md']);

    // 新鲜核验（1.08x）压过同分未核验文档
    store.writeDoc({
      spaceId: 'proj:ls',
      relPath: 'experiences/verify-a.md',
      title: 'Zephyr Build Rule',
      keywords: ['zephyr', 'build', 'rule'],
      body: 'Zephyr build rule details.',
      source: 'observed',
      allowResurrect: true,
      now,
    });
    store.writeDoc({
      spaceId: 'proj:ls',
      relPath: 'experiences/verify-b.md',
      title: 'Zephyr Build Rule',
      keywords: ['zephyr', 'build', 'rule'],
      body: 'Zephyr build rule details.',
      source: 'observed',
      verify: true,
      allowResurrect: true,
      now,
    });
    const verifyHits = store.search({
      query: 'Zephyr Build Rule',
      spaceIds: ['proj:ls'],
      nowMs: now.getTime(),
      recordAppearances: false,
    });
    expect(verifyHits[0]?.relPath).toBe('experiences/verify-b.md');
    expect(verifyHits[0]!.score).toBeGreaterThan(verifyHits[1]!.score);
    store.close();
  });

  it('Dream 目录标注、冷记忆豁免、WORKSPACE LINT 注入与高权威废弃护栏', async () => {
    const dir = makeTempDir('enso-dream-lifecycle-');
    const store = new MemoryV2Store(dir);
    const tOld = new Date('2026-10-01T10:00:00.000Z');
    const tNow = new Date('2026-12-05T10:00:00.000Z');

    store.writeDoc({
      spaceId: 'proj:dl',
      relPath: 'decisions/strict-pnpm.md',
      title: '强制使用 pnpm',
      keywords: ['pnpm', '包管理器'],
      body: '仓库必须使用 pnpm 管理依赖。',
      source: 'user_stated',
      verify: true,
      allowResurrect: true,
      now: tOld,
    });
    store.writeDoc({
      spaceId: 'proj:dl',
      relPath: 'experiences/broken-ref.md',
      title: '断链排查笔记',
      keywords: ['broken', 'link'],
      body: '记录一次排查，误链接了 [[decisions/broken-link.md]]。',
      source: 'observed',
      allowResurrect: true,
      now: tOld,
    });
    store.writeDoc({
      spaceId: 'proj:dl',
      relPath: 'decisions/old-yarn.md',
      title: '旧 Yarn 方案',
      keywords: ['yarn'],
      body: '历史方案。',
      source: 'observed',
      status: 'deprecated',
      supersededBy: 'decisions/strict-pnpm.md',
      allowResurrect: true,
      now: tOld,
    });
    store.db
      .prepare('UPDATE docs SET appearances = 10 WHERE id = ?')
      .run('proj:dl/decisions/old-yarn.md');

    const docs = store.listDocs('proj:dl');
    const depDoc = docs.find((d) => d.relPath === 'decisions/old-yarn.md')!;
    expect(isStaleCandidateDoc(depDoc, tNow.getTime())).toBe(false);
    expect(isLowAdoptionNoiseDoc(depDoc)).toBe(false);

    const catalog = formatBoundedWorkspaceCatalog(docs, tNow.getTime());
    expect(catalog).toContain('[VERIFIED]');
    expect(catalog).toContain('[DEPRECATED -> decisions/strict-pnpm.md]');

    // 高权威废弃护栏：无明确用户推翻时拦截；有明确用户推翻时放行
    const strictDoc = docs.find((d) => d.relPath === 'decisions/strict-pnpm.md')!;
    expect(shouldBlockHighAuthorityDeprecate(strictDoc, 'cleanup', 'routine run')).toBe(true);
    expect(
      shouldBlockHighAuthorityDeprecate(strictDoc, '用户明确改为 bun', '用户要求废弃 pnpm 改用 bun')
    ).toBe(false);

    // Agentic Dream：注入 WORKSPACE LINT，拦截无推翻废弃 user_stated，放行 verified 标记
    const capturedPrompts: string[] = [];
    let step = 0;
    const mockComplete: Complete = async (_sys, userPrompt, opts) => {
      const promptText =
        opts?.messages && opts.messages.length > 0
          ? opts.messages.map((m) => m.content).join('\n---\n')
          : userPrompt;
      capturedPrompts.push(promptText);
      step += 1;
      if (step === 1) {
        return JSON.stringify({
          action: 'memory_write',
          path: 'decisions/strict-pnpm.md',
          title: '强制使用 pnpm',
          body: '尝试静默废弃。',
          status: 'deprecated',
          supersededBy: 'decisions/bun.md',
          reason: 'routine cleanup',
        });
      }
      if (step === 2) {
        return JSON.stringify({
          action: 'memory_write',
          path: 'experiences/broken-ref.md',
          title: '断链排查笔记',
          body: '记录一次排查，已修复断链并关联 [[decisions/strict-pnpm.md]]。',
          verified: true,
          reason: 'repaired broken link',
        });
      }
      return JSON.stringify({ action: 'finish', summary: '已修复断链并重新核验。' });
    };

    const res = await runAgenticDream(store, 'proj:dl', mockComplete, {
      sessionsDir: dir,
      nowMs: tNow.getTime(),
      allowWithoutSignals: true,
      maxSteps: 4,
    });
    expect(capturedPrompts[0]).toContain('## WORKSPACE LINT');
    expect(capturedPrompts[0]).toContain('decisions/broken-link.md');
    expect(capturedPrompts[1]).toContain('Blocked: cannot deprecate high-authority memory');
    expect(res.applied).toBe(1);
    const updatedStrict = store.readDoc('proj:dl', 'decisions/strict-pnpm.md')!;
    expect(updatedStrict.status ?? 'active').toBe('active');
    const updatedExp = store.readDoc('proj:dl', 'experiences/broken-ref.md')!;
    expect(updatedExp.body).toContain('已修复断链');
    expect(isMemoryVerificationFresh(updatedExp)).toBe(true);
    store.close();
  });

  it('高权威废弃护栏不被模型自写的 reason 解锁（deprecated / superseded / 废弃 是动作本身的措辞）', async () => {
    const dir = makeTempDir('enso-dream-deprecate-reason-');
    const store = new MemoryV2Store(dir);
    const tOld = new Date('2026-10-01T10:00:00.000Z');
    const tNow = new Date('2026-12-05T10:00:00.000Z');
    store.writeDoc({
      spaceId: 'proj:dr',
      relPath: 'decisions/strict-pnpm.md',
      title: '强制使用 pnpm',
      keywords: ['pnpm', '包管理器'],
      body: '仓库必须使用 pnpm 管理依赖。',
      source: 'user_stated',
      allowResurrect: true,
      now: tOld,
    });
    const strictDoc = store.readDoc('proj:dr', 'decisions/strict-pnpm.md')!;

    for (const reason of [
      'deprecated: superseded by decisions/bun.md',
      'Superseded by the newer bun decision',
      '废弃旧方案，改由 decisions/bun.md 替代',
    ]) {
      expect(shouldBlockHighAuthorityDeprecate(strictDoc, reason, 'routine run')).toBe(true);
    }
    // 会话信号里有用户本人的推翻仍放行
    expect(
      shouldBlockHighAuthorityDeprecate(
        strictDoc,
        'superseded',
        '用户：以后改用 bun，不再使用 pnpm'
      )
    ).toBe(false);

    let step = 0;
    const mockComplete: Complete = async () => {
      step += 1;
      if (step === 1) {
        return JSON.stringify({
          action: 'memory_write',
          path: 'decisions/strict-pnpm.md',
          title: '强制使用 pnpm',
          body: '仓库必须使用 pnpm 管理依赖。',
          status: 'deprecated',
          supersededBy: 'decisions/bun.md',
          reason: 'deprecated: superseded by decisions/bun.md',
        });
      }
      return JSON.stringify({ action: 'finish', summary: '完成。' });
    };
    await runAgenticDream(store, 'proj:dr', mockComplete, {
      sessionsDir: dir,
      nowMs: tNow.getTime(),
      allowWithoutSignals: true,
      maxSteps: 3,
    });
    expect(store.readDoc('proj:dr', 'decisions/strict-pnpm.md')!.status ?? 'active').toBe('active');
    store.close();
  });

  it('从磁盘全量重建索引后 INDEX.md 仍剔除 deprecated 笔记（spaceCatalog 保留 status）', () => {
    const dir = makeTempDir('enso-lifecycle-rebuild-index-');
    const store = new MemoryV2Store(dir);
    const now = new Date('2026-12-05T10:00:00.000Z');
    store.writeDoc({
      spaceId: 'proj:rb',
      relPath: 'decisions/current.md',
      title: '当前方案',
      body: '现行方案。',
      source: 'user_stated',
      allowResurrect: true,
      now,
    });
    store.writeDoc({
      spaceId: 'proj:rb',
      relPath: 'decisions/retired.md',
      title: '已废弃方案',
      body: '历史方案。',
      source: 'observed',
      status: 'deprecated',
      supersededBy: 'decisions/current.md',
      allowResurrect: true,
      now,
    });
    const indexPath = path.join(dir, 'projects', 'rb', 'INDEX.md');
    expect(fs.readFileSync(indexPath, 'utf8')).not.toContain('decisions/retired.md');

    store.rebuildIndexFromDisk();

    const rebuiltIndex = fs.readFileSync(indexPath, 'utf8');
    expect(rebuiltIndex).toContain('decisions/current.md');
    expect(rebuiltIndex).not.toContain('decisions/retired.md');
    store.close();
  });

  it('MemoryV2Service.repairBrokenLinks 零 Token 清理断链并保留原 source、新鲜核验态且支持一键撤回', () => {
    const root = makeTempDir('enso-repair-broken-');
    const svc = new MemoryV2Service({
      memoryRoot: () => root,
      sessionsDir: () => path.join(root, 'sessions'),
      llmResolver: async () => null,
      transcriptReader: async () => [],
      onChanged: () => {},
      isAutoDreamEnabled: () => false,
    });
    const store = svc.getStore();
    const t = new Date('2026-12-06T08:00:00.000Z');

    store.writeDoc({
      spaceId: 'proj:fix',
      relPath: 'decisions/valid.md',
      title: '有效决策',
      body: '保持有效。',
      source: 'user_stated',
      allowResurrect: true,
      now: t,
    });
    store.writeDoc({
      spaceId: 'proj:fix',
      relPath: 'experiences/with-broken.md',
      title: '含断链经验',
      body: '关联 [[decisions/valid.md]] 与已删除的 [[decisions/deleted.md]]。',
      source: 'observed',
      verify: true,
      allowResurrect: true,
      now: t,
    });
    store.writeDoc({
      spaceId: 'proj:fix',
      relPath: 'decisions/old-broken-sup.md',
      title: '失效替代链',
      body: '历史草稿。',
      source: 'observed',
      status: 'deprecated',
      supersededBy: 'decisions/nonexistent.md',
      allowResurrect: true,
      now: t,
    });

    const res = svc.repairBrokenLinks();
    expect(res.ok).toBe(true);
    expect(res.repairedDocs).toBe(2);
    expect(res.removedLinks).toBe(2);
    expect(res.diffIds).toHaveLength(1);

    const fixedExp = svc.readDoc('proj:fix', 'experiences/with-broken.md')!;
    expect(fixedExp.source).toBe('observed');
    expect(fixedExp.body).toContain('[[decisions/valid.md]]');
    expect(fixedExp.body).not.toContain('[[decisions/deleted.md]]');
    expect(fixedExp.body).toContain('decisions/deleted.md');
    expect(isMemoryVerificationFresh(fixedExp)).toBe(true);

    const fixedDep = svc.readDoc('proj:fix', 'decisions/old-broken-sup.md')!;
    expect(fixedDep.status).toBe('deprecated');
    expect(fixedDep.supersededBy).toBeUndefined();

    // 幂等：再次清理无剩余断链
    const again = svc.repairBrokenLinks();
    expect(again).toEqual({ ok: true, repairedDocs: 0, removedLinks: 0, diffIds: [] });

    // 可一键撤回恢复原内容
    const undone = svc.undoDiff(res.diffIds[0]);
    expect(undone.ok).toBe(true);
    const restoredExp = svc.readDoc('proj:fix', 'experiences/with-broken.md')!;
    expect(restoredExp.body).toContain('[[decisions/deleted.md]]');
    svc.close();
  });

  function makeRepairService(prefix: string): MemoryV2Service {
    const root = makeTempDir(prefix);
    return new MemoryV2Service({
      memoryRoot: () => root,
      sessionsDir: () => path.join(root, 'sessions'),
      llmResolver: async () => null,
      transcriptReader: async () => [],
      onChanged: () => {},
      isAutoDreamEnabled: () => false,
    });
  }

  it('repairBrokenLinks 撤回后恢复被清空的 superseded_by 与原核验新鲜态', () => {
    const svc = makeRepairService('enso-repair-undo-meta-');
    const store = svc.getStore();
    const t = new Date('2026-12-06T08:00:00.000Z');
    store.writeDoc({
      spaceId: 'proj:fix',
      relPath: 'decisions/old-broken-sup.md',
      title: '失效替代链',
      body: '历史草稿，参见 [[decisions/gone.md]]。',
      source: 'observed',
      status: 'deprecated',
      supersededBy: 'decisions/nonexistent.md',
      verify: true,
      allowResurrect: true,
      now: t,
    });

    const res = svc.repairBrokenLinks();
    expect(res.repairedDocs).toBe(1);
    expect(svc.readDoc('proj:fix', 'decisions/old-broken-sup.md')!.supersededBy).toBeUndefined();

    expect(svc.undoDiff(res.diffIds[0]).ok).toBe(true);
    const restored = svc.readDoc('proj:fix', 'decisions/old-broken-sup.md')!;
    expect(restored.status).toBe('deprecated');
    expect(restored.supersededBy).toBe('decisions/nonexistent.md');
    expect(restored.body).toContain('[[decisions/gone.md]]');
    expect(isMemoryVerificationFresh(restored)).toBe(true);
    svc.close();
  });

  it('repairBrokenLinks 不清除用户删除记忆留下的墓碑', () => {
    const svc = makeRepairService('enso-repair-tombstone-');
    const store = svc.getStore();
    const deletedBody = '关联 decisions/deleted.md 的说明。';
    store.writeDoc({
      spaceId: 'proj:fix',
      relPath: 'experiences/with-broken.md',
      title: '含断链经验',
      body: '关联 [[decisions/deleted.md]] 的说明。',
      source: 'observed',
      allowResurrect: true,
    });
    store.writeDoc({
      spaceId: 'proj:fix',
      relPath: 'experiences/user-deleted.md',
      title: '用户删掉的经验',
      body: deletedBody,
      source: 'observed',
      allowResurrect: true,
    });
    expect(svc.deleteDocFromUi('proj:fix', 'experiences/user-deleted.md').ok).toBe(true);
    expect(store.isBlockedByTombstone('proj:fix', 'experiences/user-deleted.md', deletedBody)).toBe(
      true
    );

    svc.repairBrokenLinks();

    expect(store.isBlockedByTombstone('proj:fix', 'experiences/user-deleted.md', deletedBody)).toBe(
      true
    );
    svc.close();
  });

  it('repairBrokenLinks 中途写入失败时已改的记忆仍可一键撤回', () => {
    const svc = makeRepairService('enso-repair-partial-');
    const store = svc.getStore();
    for (const name of ['a', 'b']) {
      store.writeDoc({
        spaceId: 'proj:fix',
        relPath: `experiences/${name}.md`,
        title: `经验 ${name}`,
        body: `${name} 关联 [[decisions/missing-${name}.md]]。`,
        source: 'observed',
        allowResurrect: true,
      });
    }

    const realWrite = store.writeDoc.bind(store);
    let calls = 0;
    const spy = vi.spyOn(store, 'writeDoc').mockImplementation((input) => {
      calls += 1;
      if (calls === 2) throw new Error('disk full');
      return realWrite(input);
    });
    const res = svc.repairBrokenLinks();
    spy.mockRestore();

    expect(res.ok).toBe(false);
    expect(res.error).toContain('disk full');
    expect(res.repairedDocs).toBe(1);
    expect(res.diffIds).toHaveLength(1);

    expect(svc.undoDiff(res.diffIds[0]).ok).toBe(true);
    for (const name of ['a', 'b']) {
      expect(svc.readDoc('proj:fix', `experiences/${name}.md`)!.body).toContain(
        `[[decisions/missing-${name}.md]]`
      );
    }
    svc.close();
  });

  it('源头止血与存量日记归并：拦截新建日期/批次流水账、提示超长发胖、允许 Agentic Dream 无损废弃旧日记', async () => {
    expect(isDatedLogMemoryPath('experiences/2026-12-05-evening-pr-batch.md')).toBe(true);
    expect(isDatedLogMemoryPath('experiences/12-05-summary.md')).toBe(true);
    expect(isDatedLogMemoryPath('experiences/pr-batch-860.md')).toBe(true);
    expect(isDatedLogMemoryPath('decisions/storage.md')).toBe(false);
    expect(isDatedLogMemoryPath('experiences/oauth-2026-migration.md')).toBe(false);

    const root = makeTempDir('enso-hygiene-guard-');
    const svc = new MemoryV2Service({
      memoryRoot: () => root,
      sessionsDir: () => path.join(root, 'sessions'),
      llmResolver: async () => null,
      transcriptReader: async () => [],
      onChanged: () => {},
      isAutoDreamEnabled: () => false,
    });

    // 1. memory_write 工具拒绝新建按日期/批次命名的流水账
    const rejected = (await svc.invokeTool(
      'write',
      {
        path: 'experiences/2026-12-06-daily-recap.md',
        title: '12-06 流水账',
        content: '今天做了三件事。',
      },
      'proj:hygiene'
    )) as { status: string; error?: string };
    expect(rejected.status).toBe('rejected');
    expect(rejected.error).toContain('Dated diary/batch paths');

    // 2. 写入超长活跃主题（>3000 字）返回 oversizedWarning 提醒瘦身
    const big = (await svc.invokeTool(
      'write',
      {
        path: 'preferences/pr-workflow.md',
        title: 'PR 流程',
        content: '长期规则。'.repeat(700),
      },
      'proj:hygiene'
    )) as { status: string; oversizedWarning?: string };
    expect(big.status).toBe('created');
    expect(big.oversizedWarning).toContain('3000c');

    // 3. 存量旧日记（即便是 user_stated）在目录标注 [DATED_LOG]，Agentic Dream 可提炼后无损标为 deprecated
    const store = svc.getStore();
    store.writeDoc({
      spaceId: 'proj:hygiene',
      relPath: 'experiences/2026-12-01-pr-batch-notes.md',
      title: '12-01 流水账',
      body: '记录 PR 合并规则与若干临时排查。',
      source: 'user_stated',
      allowResurrect: true,
    });

    const catalog = formatBoundedWorkspaceCatalog(store.listDocs('proj:hygiene'));
    expect(catalog).toContain('[DATED_LOG]');
    expect(catalog).toContain('[OVERSIZED_TOPIC:');

    let step = 0;
    const prompts: string[] = [];
    const mockComplete: Complete = async (_sys, userPrompt, opts) => {
      prompts.push(opts?.messages ? opts.messages.map((m) => m.content).join('\n') : userPrompt);
      step += 1;
      if (step === 1) {
        // 试图新建另一篇流水账 -> 被拦截
        return JSON.stringify({
          action: 'memory_write',
          path: 'experiences/2026-12-07-new-log.md',
          title: '新日记',
          body: '不应创建。',
        });
      }
      if (step === 2) {
        // 试图不指定已存在替代主题直接废弃旧日记 -> 被拦截
        return JSON.stringify({
          action: 'memory_write',
          path: 'experiences/2026-12-01-pr-batch-notes.md',
          title: '12-01 流水账',
          body: '归档。',
          status: 'deprecated',
        });
      }
      if (step === 3) {
        // 先归并入正式主题（preferences/pr-workflow.md 已存在），再无损废弃旧日记
        return JSON.stringify({
          action: 'memory_write',
          path: 'experiences/2026-12-01-pr-batch-notes.md',
          title: '12-01 流水账',
          body: '已提炼归并至 [[preferences/pr-workflow.md]]。',
          status: 'deprecated',
          supersededBy: 'preferences/pr-workflow.md',
          reason: 'fold legacy dated log into durable topic',
        });
      }
      return JSON.stringify({ action: 'finish', summary: '已归并历史流水账。' });
    };

    const res = await runAgenticDream(store, 'proj:hygiene', mockComplete, {
      sessionsDir: root,
      allowWithoutSignals: true,
      maxSteps: 5,
    });
    expect(prompts[1]).toContain('Rejected: dated diary/batch path');
    expect(prompts[2]).toContain('Blocked: to deprecate legacy dated log');
    expect(res.applied).toBe(1);
    const folded = store.readDoc('proj:hygiene', 'experiences/2026-12-01-pr-batch-notes.md')!;
    expect(folded.status).toBe('deprecated');
    expect(folded.supersededBy).toBe('preferences/pr-workflow.md');
    expect(folded.body).not.toContain('## Pending Conflict');
    svc.close();
  });

  it('满 24 篇含流水账不死锁，且空闲全局深度整理优先选中含流水账的非代码库空间', async () => {
    const dir = makeTempDir('enso-dated-cap-priority-');
    const store = new MemoryV2Store(dir);

    // 4 个带代码库的普通项目空间（不含流水账）
    for (let i = 1; i <= 4; i++) {
      store.writeDoc({
        spaceId: `proj:code-${i}`,
        relPath: 'decisions/arch.md',
        title: `Code Space ${i}`,
        body: `Architecture note ${i}`,
        source: 'observed',
        allowResurrect: true,
      });
    }
    // 1 个无代码库的秘书空间，已达 25 篇活跃笔记且含日期流水账
    for (let i = 1; i <= 24; i++) {
      store.writeDoc({
        spaceId: 'proj:secretary',
        relPath: `decisions/topic-${i}.md`,
        title: `Topic ${i}`,
        body: `Body ${i}`,
        source: 'observed',
        allowResurrect: true,
      });
    }
    store.writeDoc({
      spaceId: 'proj:secretary',
      relPath: 'experiences/2026-12-05-evening-pr-batch.md',
      title: '12-05 晚流水账',
      body: '记录若干发版与工具经验。',
      source: 'user_stated',
      allowResurrect: true,
    });

    const visitedSpaces: string[] = [];
    let secStep = 0;
    const mockComplete: Complete = async (_sys, userPrompt, opts) => {
      const text = opts?.messages ? opts.messages.map((m) => m.content).join('\n') : userPrompt;
      const m = text.match(/^SPACE:\s*(\S+)/m);
      const sp = m?.[1] ?? '';
      if (sp && !visitedSpaces.includes(sp)) visitedSpaces.push(sp);

      if (sp === 'proj:secretary') {
        secStep += 1;
        if (secStep === 1) {
          // 确认无新信号且含流水账时，明确下发了 PRIORITY CLEANUP MISSION 而非仅代码核验
          expect(text).toContain('PRIORITY CLEANUP MISSION');
          expect(text).toContain('experiences/2026-12-05-evening-pr-batch.md');
          // 模拟首次输出被截断为非法 JSON -> 引擎应自修复重试而非静默退出
          return '{"actions":[{"action":"memory_write","path":"experiences/release-tooling.md","body":"truncated';
        }
        if (secStep === 2) {
          expect(text).toContain('not valid JSON or was truncated');
          // 同一回合内：先新建干净承接主题（即使已满 24 篇），紧接着无 body 废弃旧日记并保留原正文
          return JSON.stringify({
            actions: [
              {
                action: 'memory_write',
                path: 'experiences/release-tooling.md',
                title: '发版与工具经验',
                body: '提炼后的发版与工具规则。',
              },
              {
                action: 'memory_write',
                path: 'experiences/2026-12-05-evening-pr-batch.md',
                status: 'deprecated',
                supersededBy: 'experiences/release-tooling.md',
                reason: 'folded into release-tooling',
              },
            ],
          });
        }
      }
      return JSON.stringify({ action: 'finish', summary: 'done' });
    };

    const res = await runAgenticDreamCycle(store, async () => [], mockComplete, {
      sessionsDir: dir,
      auditExistingWhenIdle: true,
      projectRootResolver: (spaceId) => (spaceId.startsWith('proj:code-') ? dir : null),
    });

    expect(res.ok).toBe(true);
    // 即使 proj:secretary 没有本地代码库，也因为含流水账排在第 1 位被选中
    expect(visitedSpaces[0]).toBe('proj:secretary');
    expect(store.readDoc('proj:secretary', 'experiences/release-tooling.md')).not.toBeNull();
    const dep = store.readDoc('proj:secretary', 'experiences/2026-12-05-evening-pr-batch.md')!;
    expect(dep.status).toBe('deprecated');
    expect(dep.supersededBy).toBe('experiences/release-tooling.md');
    expect(dep.body).toBe('记录若干发版与工具经验。');
    store.close();
  });
});
