import type { MemoryV2Doc } from '@shared/memory/v2';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { formatBoundedWorkspaceCatalog } from '../../../main/services/memoryV2/dream';
import { MemoryTelemetry } from './MemoryTelemetry';
import type { SpaceDocSummary } from './memoryPalette';

const UPDATED = '2026-12-02T00:00:00.000Z';

function memoryDoc(
  relPath: string,
  category: MemoryV2Doc['category'],
  source: MemoryV2Doc['source'],
  usageCount: number,
  appearances: number
): MemoryV2Doc {
  return {
    id: `proj:alpha/${relPath}`,
    spaceId: 'proj:alpha',
    relPath,
    category,
    title: relPath,
    abstract: `${relPath} abstract`,
    keywords: [],
    body: `${relPath} body`,
    source,
    createdAt: UPDATED,
    updatedAt: UPDATED,
    usageCount,
    appearances,
    lastUsedAt: null,
  };
}

const DOCS: MemoryV2Doc[] = [
  memoryDoc('decisions/x.md', 'decisions', 'observed', 0, 6),
  memoryDoc('preferences/y.md', 'preferences', 'observed', 0, 6),
  memoryDoc('profile.md', 'profile', 'observed', 0, 6),
  memoryDoc('experiences/z.md', 'experiences', 'observed', 0, 6),
  memoryDoc('experiences/u.md', 'experiences', 'user_stated', 0, 6),
  memoryDoc('experiences/w.md', 'experiences', 'observed', 2, 6),
];

function titlesWithBadge(html: string, titles: readonly string[]): string[] {
  return titles.filter((title) => {
    const start = html.indexOf(`>${title}<`);
    if (start < 0) return false;
    const rest = titles
      .map((other) => html.indexOf(`>${other}<`, start + title.length))
      .filter((index) => index > start);
    const end = rest.length > 0 ? Math.min(...rest) : html.length;
    return html.slice(start, end).includes('高曝光未精读');
  });
}

describe('MemoryTelemetry low adoption matches Dream', () => {
  it('高曝光未精读徽章与 Dream [LOW_ADOPTION] 都只落在 experiences/z.md', () => {
    const summaries: SpaceDocSummary[] = DOCS.map((doc) => ({
      ...doc,
      spaceLabel: 'Alpha',
    }));
    const html = renderToStaticMarkup(
      createElement(MemoryTelemetry, {
        docs: summaries,
        stats: null,
        diffs: [],
        undoingId: null,
        onUndoDiff: () => {},
        onOpenDoc: () => {},
        onSearchKeyword: () => {},
        onJumpCategory: () => {},
      })
    );
    const catalog = formatBoundedWorkspaceCatalog(DOCS, Date.parse(UPDATED));
    const dreamFlagged = DOCS.map((doc) => doc.relPath).filter((relPath) => {
      const line = catalog.split('\n').find((entry) => entry.includes(relPath)) ?? '';
      return line.includes('[LOW_ADOPTION');
    });
    const uiFlagged = titlesWithBadge(
      html,
      DOCS.map((doc) => doc.title)
    );
    expect(uiFlagged).toEqual(['experiences/z.md']);
    expect(dreamFlagged).toEqual(['experiences/z.md']);
  });

  it('静态健康体检降噪：仅孤岛时显示核心健康，存在断链与核验过期时暴露一键自动修复与清理断链按钮', () => {
    // 1. 仅存在孤岛（无硬故障）-> 显示核心健康，不展示待修复告警
    const orphanOnlyHtml = renderToStaticMarkup(
      createElement(MemoryTelemetry, {
        docs: DOCS.map((doc) => ({ ...doc, spaceLabel: 'Alpha' })),
        stats: null,
        diffs: [],
        undoingId: null,
        onUndoDiff: () => {},
        onOpenDoc: () => {},
        onSearchKeyword: () => {},
        onJumpCategory: () => {},
        onAutoFixLint: () => {},
        onCleanBrokenLinks: () => {},
      })
    );
    expect(orphanOnlyHtml).toContain('核心健康');
    expect(orphanOnlyHtml).toContain('后台参考');
    expect(orphanOnlyHtml).not.toContain('项待修复');
    expect(orphanOnlyHtml).not.toContain('AI 自动修复');

    // 2. 存在断链与同日核验过期 -> 只统计硬故障并展示自动修复与清理断链按钮，同日核验展示时分
    const brokenAndStale: SpaceDocSummary[] = [
      {
        ...memoryDoc('decisions/a.md', 'decisions', 'observed', 0, 0),
        spaceLabel: 'EnsoCode',
        links: ['decisions/missing.md'],
      },
      {
        ...memoryDoc('decisions/b.md', 'decisions', 'observed', 0, 0),
        spaceLabel: 'EnsoCode',
        verifiedAt: '2026-12-06T02:15:00.000Z',
        updatedAt: '2026-12-06T06:40:00.000Z',
      },
    ];
    const actionableHtml = renderToStaticMarkup(
      createElement(MemoryTelemetry, {
        docs: brokenAndStale,
        stats: null,
        diffs: [],
        undoingId: null,
        onUndoDiff: () => {},
        onOpenDoc: () => {},
        onSearchKeyword: () => {},
        onJumpCategory: () => {},
        onAutoFixLint: () => {},
        onCleanBrokenLinks: () => {},
      })
    );
    expect(actionableHtml).toContain('2 项待修复');
    expect(actionableHtml).toContain('清理断链 (1)');
    expect(actionableHtml).toContain('AI 自动修复');
    expect(actionableHtml).toContain('早于同日更新');
    expect(actionableHtml).toContain('EnsoCode');
  });
});
