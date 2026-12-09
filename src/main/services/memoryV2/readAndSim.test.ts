import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { formatBoundedMemoryReadContent, MEMORY_READ_MAX_CHARS, MemoryV2Service } from './service';
import { MemoryV2Store } from './store';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Progressive memory_read (offset & heading)', () => {
  it('formatBoundedMemoryReadContent 支持 offset 逐页翻读、heading 直跳与 contentHash', () => {
    const sections = [
      '# 总览',
      '概览说明内容。'.repeat(120),
      '```bash',
      '## Fake Heading Inside Code',
      'echo hello',
      '```',
      '## Release Notarization Checklist',
      '公证与签名详细步骤说明。'.repeat(180),
      '### Rollback Plan',
      '回滚策略与验证步骤。'.repeat(60),
    ].join('\n\n');

    const expectedHash = sha256(sections.trim());

    // 1. 分页遍历直到 hasMore === false
    const page1 = formatBoundedMemoryReadContent(sections, { maxChars: 1200 });
    expect(page1.truncated).toBe(true);
    expect(page1.offset).toBe(0);
    expect(page1.hasMore).toBe(true);
    expect(page1.nextOffset).toBeGreaterThan(0);
    expect(page1.totalChars).toBe(sections.length);
    expect(page1.contentHash).toBe(expectedHash);
    expect(page1.content.length).toBeLessThanOrEqual(1200);

    let cursor = page1.nextOffset;
    let pages = 1;
    let sawRollback = page1.content.includes('### Rollback Plan');
    while (cursor !== null && pages < 20) {
      const page = formatBoundedMemoryReadContent(sections, { maxChars: 1200, offset: cursor });
      expect(page.offset).toBe(cursor);
      expect(page.contentHash).toBe(expectedHash);
      expect(page.content.length).toBeLessThanOrEqual(1200);
      if (page.content.includes('### Rollback Plan')) sawRollback = true;
      if (!page.hasMore) {
        expect(page.truncated).toBe(false);
        expect(page.nextOffset).toBeNull();
        break;
      }
      expect(page.nextOffset).toBeGreaterThan(cursor);
      cursor = page.nextOffset;
      pages += 1;
    }
    expect(pages).toBeGreaterThan(1);
    expect(sawRollback).toBe(true);

    // 2. heading 大小写不敏感子串直跳（支持 # / ## / ###，忽略代码块中的伪标题）
    const byHeading = formatBoundedMemoryReadContent(sections, {
      maxChars: 1200,
      heading: 'notarization',
    });
    expect(byHeading.offset).toBe(sections.indexOf('## Release Notarization Checklist'));
    expect(byHeading.content.startsWith('## Release Notarization Checklist')).toBe(true);
    expect(byHeading.contentHash).toBe(expectedHash);

    const byH3 = formatBoundedMemoryReadContent(sections, {
      maxChars: 1200,
      heading: 'rollback plan',
    });
    expect(byH3.offset).toBe(sections.indexOf('### Rollback Plan'));
    expect(byH3.content.startsWith('### Rollback Plan')).toBe(true);
    expect(byH3.hasMore).toBe(false);
    expect(byH3.nextOffset).toBeNull();

    // 代码块里的伪标题不会被命中，明确告知未找到并列出可用标题，不静默从头读正文
    const fakeHeading = formatBoundedMemoryReadContent(sections, {
      maxChars: 1200,
      heading: 'Fake Heading Inside Code',
    });
    expect(fakeHeading.headingNotFound).toBe(true);
    expect(fakeHeading.content).toContain('heading not found');
    expect(fakeHeading.content).not.toContain('概览说明内容');
    expect(fakeHeading.headings).toEqual(['Release Notarization Checklist', 'Rollback Plan']);
  });

  it('MemoryV2Service.invokeTool(read) 透传 offset/heading 并返回 nextOffset/hasMore/contentHash', async () => {
    const dir = makeTempDir('enso-prog-read-');
    const svc = new MemoryV2Service({
      memoryRoot: () => dir,
      sessionsDir: () => path.join(dir, 'sessions'),
      llmResolver: async () => null,
      transcriptReader: async () => [],
      onChanged: () => {},
      isAutoDreamEnabled: () => false,
    });

    const longBody = [
      '## Part One',
      '第一部分详细背景。'.repeat(700),
      '## Target Section Alpha',
      '目标章节核心结论：必须启用硬性校验。'.repeat(120),
    ].join('\n\n');
    expect(longBody.length).toBeGreaterThan(MEMORY_READ_MAX_CHARS);

    svc.getStore().writeDoc({
      spaceId: 'proj:p1',
      relPath: 'decisions/long-spec.md',
      title: '长规范文档',
      body: longBody,
      source: 'observed',
      allowResurrect: true,
    });

    const first = (await svc.invokeTool(
      'read',
      { path: 'decisions/long-spec.md' },
      { projectId: 'p1' }
    )) as {
      found: boolean;
      truncated?: boolean;
      totalChars: number;
      offset: number;
      nextOffset: number | null;
      hasMore: boolean;
      contentHash: string;
      content: string;
    };
    expect(first.found).toBe(true);
    expect(first.truncated).toBe(true);
    expect(first.offset).toBe(0);
    expect(first.hasMore).toBe(true);
    expect(first.nextOffset).toBeGreaterThan(0);
    expect(first.contentHash).toBe(sha256(longBody.trim()));

    const second = (await svc.invokeTool(
      'read',
      { path: 'decisions/long-spec.md', offset: first.nextOffset },
      { projectId: 'p1' }
    )) as typeof first;
    expect(second.found).toBe(true);
    expect(second.offset).toBe(first.nextOffset);
    expect(second.contentHash).toBe(first.contentHash);
    expect(second.content).toContain('Target Section Alpha');

    const jumped = (await svc.invokeTool(
      'read',
      { path: 'decisions/long-spec.md', heading: 'target section alpha' },
      { projectId: 'p1' }
    )) as typeof first;
    expect(jumped.found).toBe(true);
    expect(jumped.offset).toBe(longBody.indexOf('## Target Section Alpha'));
    expect(jumped.content.startsWith('## Target Section Alpha')).toBe(true);
    expect(jumped.hasMore).toBe(false);
    expect(jumped.nextOffset).toBeNull();
    expect(jumped.truncated).toBeUndefined();

    const missing = (await svc.invokeTool(
      'read',
      { path: 'decisions/long-spec.md', heading: 'no such section' },
      { projectId: 'p1' }
    )) as typeof first & { headingNotFound?: boolean; headings?: string[] };
    expect(missing.found).toBe(true);
    expect(missing.headingNotFound).toBe(true);
    expect(missing.content).toContain('heading not found: "no such section"');
    expect(missing.content).toContain('Target Section Alpha');
    expect(missing.content).not.toContain('第一部分详细背景');
    expect(missing.headings).toEqual(['Part One', 'Target Section Alpha']);
    expect(missing.offset).toBe(0);
    expect(missing.nextOffset).toBe(0);
    expect(missing.hasMore).toBe(true);

    svc.close();
  });
});

describe('MemoryV2Store optimistic lock (expectedContentHash)', () => {
  it('expectedContentHash 匹配时成功更新，不匹配时返回 blocked 且不修改磁盘与 DB', () => {
    const dir = makeTempDir('enso-opt-lock-');
    const store = new MemoryV2Store(dir);

    const initialBody = '版本 1：统一使用 SQLite WAL 模式。';
    const created = store.writeDoc({
      spaceId: 'proj:lock',
      relPath: 'decisions/db.md',
      title: '数据库并发策略',
      body: initialBody,
      source: 'user_stated',
      allowResurrect: true,
    });
    expect(created.status).toBe('written');

    const v1Hash = sha256(initialBody.trim());
    const filePath = path.join(dir, 'projects', 'lock', 'decisions', 'db.md');
    const diskBefore = fs.readFileSync(filePath, 'utf8');

    // 不匹配的 expectedContentHash 被阻断
    const blocked = store.writeDoc({
      spaceId: 'proj:lock',
      relPath: 'decisions/db.md',
      title: '数据库并发策略',
      body: '版本 2（冲突覆盖）：改为内存表。',
      source: 'user_stated',
      allowResurrect: true,
      expectedContentHash: 'deadbeef00000000',
    });
    expect(blocked).toEqual({
      status: 'blocked',
      reason: 'Concurrent modification detected (contentHash mismatch).',
    });

    // 磁盘与 DB 均未被修改
    expect(fs.readFileSync(filePath, 'utf8')).toBe(diskBefore);
    expect(store.readDoc('proj:lock', 'decisions/db.md')?.body).toBe(initialBody);

    // 匹配的 expectedContentHash 放行写入
    const v2Body = '版本 2：SQLite WAL + 乐观锁 contentHash。';
    const updated = store.writeDoc({
      spaceId: 'proj:lock',
      relPath: 'decisions/db.md',
      title: '数据库并发策略',
      body: v2Body,
      source: 'user_stated',
      allowResurrect: true,
      expectedContentHash: v1Hash,
    });
    expect(updated.status).toBe('written');
    expect(store.readDoc('proj:lock', 'decisions/db.md')?.body).toBe(v2Body);

    store.close();
  });
});

describe('MemoryV2Store relPath FTS tokenization', () => {
  it('将 relPath 路径段分词并入 keywords 索引，搜目录/文件名即可召回', () => {
    const dir = makeTempDir('enso-relpath-fts-');
    const store = new MemoryV2Store(dir);

    store.writeDoc({
      spaceId: 'proj:rel',
      relPath: 'release/mac-notarization_pipeline.md',
      title: '苹果打包签名流程',
      abstract: '打包后提交审核并校验票据',
      keywords: ['codesign', 'staple'],
      body: '使用 xcrun 提交构建产物并附加校验票据。',
      allowResurrect: true,
    });
    store.writeDoc({
      spaceId: 'proj:rel',
      relPath: 'decisions/sqlite-cache.md',
      title: '本地缓存方案',
      abstract: '采用内存 LRU 与 SQLite',
      keywords: ['sqlite', 'lru'],
      body: '缓存高频读取对象减少磁盘开销。',
      allowResurrect: true,
    });

    // 正文/标题/keywords 中均无 notarization 和 release，仅靠 relPath 路径段即可命中
    const hitsNotarization = store.search({
      query: 'notarization',
      spaceIds: ['proj:rel'],
      recordAppearances: false,
    });
    expect(hitsNotarization.map((h) => h.relPath)).toEqual([
      'release/mac-notarization_pipeline.md',
    ]);

    const hitsRelease = store.search({
      query: 'release pipeline',
      spaceIds: ['proj:rel'],
      recordAppearances: false,
    });
    expect(hitsRelease.map((h) => h.relPath)).toEqual(['release/mac-notarization_pipeline.md']);

    // 索引已加载后增量写入的新文档同样支持 relPath 分词召回
    store.writeDoc({
      spaceId: 'proj:rel',
      relPath: 'telemetry/crash_reporter.md',
      title: '异常上报策略',
      abstract: '采样上传堆栈',
      keywords: ['sentry'],
      body: '仅上报脱敏后的调用栈。',
      allowResurrect: true,
    });
    const hitsTelemetry = store.search({
      query: 'telemetry reporter',
      spaceIds: ['proj:rel'],
      recordAppearances: false,
    });
    expect(hitsTelemetry.map((h) => h.relPath)).toEqual(['telemetry/crash_reporter.md']);

    store.close();
  });
});
