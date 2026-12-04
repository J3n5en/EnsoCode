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
});
