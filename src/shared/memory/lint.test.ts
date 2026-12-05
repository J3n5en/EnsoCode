import { describe, expect, it } from 'vitest';
import { formatMemoryLintForDream, lintMemoryWorkspace, type MemoryV2LintDocInput } from './lint';

const doc = (
  overrides: Partial<MemoryV2LintDocInput> & { relPath: string }
): MemoryV2LintDocInput => {
  const spaceId = overrides.spaceId ?? 'proj:a';
  return {
    id: `${spaceId}/${overrides.relPath}`,
    spaceId,
    title: overrides.title ?? overrides.relPath,
    updatedAt: overrides.updatedAt ?? '2026-12-01T10:00:00.000Z',
    ...overrides,
  };
};

describe('lintMemoryWorkspace', () => {
  it('检测断链（wiki 与 superseded_by），按空间隔离且忽略自链', () => {
    const report = lintMemoryWorkspace([
      doc({
        spaceId: 'proj:a',
        relPath: 'decisions/storage.md',
        title: '存储架构',
        links: ['decisions/missing.md', 'decisions/storage.md', 'decisions/other-space.md'],
      }),
      doc({
        spaceId: 'proj:a',
        relPath: 'decisions/old.md',
        title: '旧方案',
        status: 'deprecated',
        supersededBy: 'decisions/gone.md',
      }),
      doc({
        spaceId: 'proj:b',
        relPath: 'decisions/other-space.md',
        title: '另一空间的笔记',
      }),
    ]);

    expect(report.brokenLinks).toEqual([
      {
        spaceId: 'proj:a',
        relPath: 'decisions/storage.md',
        title: '存储架构',
        target: 'decisions/missing.md',
        kind: 'wiki',
      },
      {
        spaceId: 'proj:a',
        relPath: 'decisions/storage.md',
        title: '存储架构',
        target: 'decisions/other-space.md',
        kind: 'wiki',
      },
      {
        spaceId: 'proj:a',
        relPath: 'decisions/old.md',
        title: '旧方案',
        target: 'decisions/gone.md',
        kind: 'superseded_by',
      },
    ]);
  });

  it('孤岛笔记仅在空间活跃笔记 >=3 篇时触发，豁免 profile.md / context.md / deprecated 与有出入链笔记', () => {
    // 少于 3 篇活跃笔记不报孤岛
    const small = lintMemoryWorkspace([
      doc({ relPath: 'decisions/a.md', title: 'A' }),
      doc({ relPath: 'decisions/b.md', title: 'B' }),
    ]);
    expect(small.orphans).toEqual([]);

    // >=3 篇活跃笔记：profile / context / deprecated / 有入链或出链的均不报，真正孤岛被检出
    const report = lintMemoryWorkspace([
      doc({ relPath: 'profile.md', title: 'Profile' }),
      doc({ relPath: 'context.md', title: 'Context' }),
      doc({ relPath: 'decisions/a.md', title: 'A', links: ['decisions/b.md'] }),
      doc({ relPath: 'decisions/b.md', title: 'B' }),
      doc({ relPath: 'experiences/lonely.md', title: 'Lonely Note' }),
      doc({
        relPath: 'decisions/old.md',
        title: 'Old',
        status: 'deprecated',
        supersededBy: 'decisions/a.md',
      }),
    ]);

    expect(report.orphans).toEqual([
      {
        spaceId: 'proj:a',
        relPath: 'experiences/lonely.md',
        title: 'Lonely Note',
      },
    ]);
  });

  it('检测下游汇总漂移（遵守 24h 宽限期，跳过 deprecated 节点）', () => {
    const report = lintMemoryWorkspace([
      doc({
        relPath: 'architecture/overview.md',
        title: '架构总览',
        links: ['decisions/fresh.md', 'decisions/within-grace.md', 'decisions/old-dep.md'],
        updatedAt: '2026-12-01T10:00:00.000Z',
      }),
      doc({
        relPath: 'decisions/fresh.md',
        title: '最新存储决策',
        updatedAt: '2026-12-03T12:00:00.000Z',
      }),
      doc({
        relPath: 'decisions/within-grace.md',
        title: '同日微调',
        updatedAt: '2026-12-01T20:00:00.000Z',
      }),
      doc({
        relPath: 'decisions/old-dep.md',
        title: '已废弃节点',
        status: 'deprecated',
        supersededBy: 'decisions/fresh.md',
        updatedAt: '2026-12-05T10:00:00.000Z',
      }),
    ]);

    expect(report.staleSyntheses).toHaveLength(1);
    expect(report.staleSyntheses[0]).toMatchObject({
      relPath: 'architecture/overview.md',
      targetRelPath: 'decisions/fresh.md',
    });
  });

  it('检测核验新鲜度失效与缺少 superseded_by 的已废弃笔记', () => {
    const report = lintMemoryWorkspace([
      doc({
        relPath: 'decisions/fresh-verified.md',
        title: '新鲜核验',
        verifiedAt: '2026-12-02T10:00:00.000Z',
        updatedAt: '2026-12-02T10:00:00.000Z',
      }),
      doc({
        relPath: 'decisions/stale-verified.md',
        title: '核验已过期',
        verifiedAt: '2026-12-01T10:00:00.000Z',
        updatedAt: '2026-12-02T10:00:00.000Z',
      }),
      doc({
        relPath: 'decisions/dep-no-target.md',
        title: '无替代路径废弃',
        status: 'deprecated',
        verifiedAt: '2026-11-01T10:00:00.000Z',
        updatedAt: '2026-12-02T10:00:00.000Z',
      }),
    ]);

    expect(report.staleVerifications).toEqual([
      {
        spaceId: 'proj:a',
        relPath: 'decisions/stale-verified.md',
        title: '核验已过期',
        verifiedAt: '2026-12-01T10:00:00.000Z',
        updatedAt: '2026-12-02T10:00:00.000Z',
      },
    ]);
    expect(report.deprecatedWithoutReplacement).toEqual([
      {
        spaceId: 'proj:a',
        relPath: 'decisions/dep-no-target.md',
        title: '无替代路径废弃',
      },
    ]);
  });

  it('检测纯文本未链接提及，但跳过代码块、行内代码、已有链接、URL 与 ASCII 子串误匹配', () => {
    const report = lintMemoryWorkspace([
      doc({
        relPath: 'decisions/notary-flow.md',
        title: 'NotaryTool',
        aliases: ['苹果公证'],
        body: 'macOS release notarization details.',
      }),
      doc({
        relPath: 'decisions/atlas-bus.md',
        title: 'Atlas',
        body: 'Internal event bus.',
      }),
      doc({
        relPath: 'experiences/release.md',
        title: '发版排障',
        body: [
          '在发版前必须先完成 苹果公证 步骤。',
          '下面只在代码块与行内代码中出现，不应误报：',
          '```bash',
          'Atlas --check',
          '```',
          '使用 `Atlas` 命令或访问 https://example.com/Atlas 也不算。',
          '词边界保护：Atlasian 不应触发误匹配。',
        ].join('\n'),
      }),
      doc({
        relPath: 'experiences/already-linked.md',
        title: '已链接笔记',
        links: ['decisions/notary-flow.md'],
        body: '参考 [[decisions/notary-flow.md]] 中的 NotaryTool 配置。',
      }),
    ]);

    expect(report.unlinkedMentions).toEqual([
      {
        spaceId: 'proj:a',
        relPath: 'experiences/release.md',
        title: '发版排障',
        targetRelPath: 'decisions/notary-flow.md',
        targetTitle: 'NotaryTool',
        matchedTerm: '苹果公证',
      },
    ]);
  });

  it('formatMemoryLintForDream 健康时返回空串，有问题时输出紧凑分组并截断长列表', () => {
    const clean = lintMemoryWorkspace([doc({ relPath: 'profile.md', title: 'Profile' })]);
    expect(formatMemoryLintForDream(clean)).toBe('');

    const dirty = lintMemoryWorkspace([
      doc({
        relPath: 'decisions/a.md',
        title: 'A',
        links: ['missing-1.md', 'missing-2.md', 'missing-3.md'],
        verifiedAt: '2026-11-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
      }),
      doc({
        relPath: 'decisions/old.md',
        title: 'Old',
        status: 'deprecated',
      }),
    ]);

    const formatted = formatMemoryLintForDream(dirty, 2);
    expect(formatted).toContain('Broken links (3):');
    expect(formatted).toContain('... +1 more');
    expect(formatted).toContain('Stale verifications (1):');
    expect(formatted).toContain('Deprecated missing superseded_by (1):');
  });
});
