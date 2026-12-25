import { describe, expect, it } from 'vitest';
import {
  appendRecentProgressToSnapshot,
  buildFrozenMemorySnapshot,
  diffMemorySnapshots,
  extractSnapshotDocKeys,
  formatRecentProgressSection,
  MEMORY_V2_CHRONOLOGY_GUIDANCE,
  MEMORY_V2_LOOKUP_GUIDANCE,
  MEMORY_V2_STANDING_PROMPT,
  parseSnapshotIndexEntries,
  renderIndexMarkdown,
} from './v2';

describe('Memory v2 snapshot guidance (A1 & B9)', () => {
  it('includes B9 lookup layers and A1 chronology rules in standing prompt and frozen snapshot', () => {
    const idx = renderIndexMarkdown('proj:demo', [
      {
        relPath: 'decisions/cache.md',
        category: 'decisions',
        title: 'Prompt cache strategy',
        abstract: 'Keep system prompt frozen across turns',
        updatedAt: '2026-12-20T00:00:00.000Z',
        usageCount: 3,
      },
    ]);
    const snap = buildFrozenMemorySnapshot([
      { spaceId: 'proj:demo', label: 'Demo', indexMarkdown: idx },
    ]);

    for (const text of [MEMORY_V2_STANDING_PROMPT, snap]) {
      // B9: all lookup layers + snippet != full file
      expect(text).toContain(MEMORY_V2_LOOKUP_GUIDANCE);
      expect(text).toContain('memory_search');
      expect(text).toContain('memory_read');
      expect(text).toContain('not full files');
      expect(text).toContain('session_search');
      expect(text).toContain('transcript_read');
      expect(text).toContain('toolCallId');
      expect(text).toContain('readArtifact');
      expect(text).toContain('grepArtifact');
      // A1: chronology rules
      expect(text).toContain(MEMORY_V2_CHRONOLOGY_GUIDANCE);
      expect(text).toContain('<turn_context>');
      expect(text).toContain('not completed');
    }
  });
});

describe('Memory v2 recent progress formatting (B6)', () => {
  it('formats at most 3 newest session summaries with dates and falls back cleanly when empty', () => {
    expect(formatRecentProgressSection(undefined)).toBe('');
    expect(formatRecentProgressSection([])).toBe('');
    expect(
      formatRecentProgressSection([
        { sessionId: 'empty', updatedAt: '2026-12-24T10:00:00Z', summary: '   ' },
      ])
    ).toBe('');

    const section = formatRecentProgressSection([
      { sessionId: 's1', updatedAt: '2026-12-18T08:00:00Z', summary: 'Oldest work item' },
      {
        sessionId: 's3',
        updatedAt: '2026-12-24T12:00:00Z',
        summary: 'Latest\nmultiline   progress',
      },
      { sessionId: 's2', updatedAt: '2026-12-21T09:30:00Z', summary: 'Middle milestone' },
      { sessionId: 's4', updatedAt: '2026-12-22T15:00:00Z', summary: 'Second newest work' },
    ]);

    expect(section).toContain('### Recent Progress (last 3 sessions)');
    const lines = section.split('\n');
    expect(lines).toHaveLength(4);
    expect(lines[1]).toBe('- [2026-12-24] Latest multiline progress');
    expect(lines[2]).toBe('- [2026-12-22] Second newest work');
    expect(lines[3]).toBe('- [2026-12-21] Middle milestone');
    expect(section).not.toContain('Oldest work item');
  });

  it('integrates recentProgress via buildFrozenMemorySnapshot and appendRecentProgressToSnapshot within maxLines', () => {
    const recentProgress = [
      {
        sessionId: 's1',
        updatedAt: '2026-12-24T00:00:00Z',
        summary: 'Shipped B6 progress summary',
      },
    ];
    const snapOnlyRecent = buildFrozenMemorySnapshot([], { recentProgress });
    expect(snapOnlyRecent).toContain('<long_term_memory>');
    expect(snapOnlyRecent).toContain('### Recent Progress (last 1 session)');
    expect(snapOnlyRecent).toContain('- [2026-12-24] Shipped B6 progress summary');

    const idx = renderIndexMarkdown('proj:demo', [
      {
        relPath: 'decisions/storage.md',
        category: 'decisions',
        title: 'Storage decision',
        abstract: 'Markdown files are canonical',
        updatedAt: '2026-12-20T00:00:00Z',
        usageCount: 2,
      },
    ]);
    const base = buildFrozenMemorySnapshot([
      { spaceId: 'proj:demo', label: 'Demo', indexMarkdown: idx },
    ]);
    const combined = appendRecentProgressToSnapshot(base, recentProgress, 30);
    expect(combined).toContain('Storage decision');
    expect(combined).toContain('### Recent Progress (last 1 session)');
    expect(combined.split('\n').length).toBeLessThanOrEqual(30);
    expect(appendRecentProgressToSnapshot(base, [])).toBe(base);
  });
});

describe('Memory v2 snapshot parsing and delta diff (B4 & B5)', () => {
  it('parses indexed paths and produces title+path-only delta when snapshot changes', () => {
    const frozen = buildFrozenMemorySnapshot([
      {
        spaceId: 'global',
        label: 'Global',
        indexMarkdown: renderIndexMarkdown('global', [
          {
            relPath: 'preferences/style.md',
            category: 'preferences',
            title: 'Code style',
            abstract: 'Prefer concise functions',
            updatedAt: '2026-12-20T00:00:00Z',
            usageCount: 1,
          },
          {
            relPath: 'experiences/old-workaround.md',
            category: 'experiences',
            title: 'Old workaround',
            abstract: 'Temporary hack',
            updatedAt: '2026-12-19T00:00:00Z',
            usageCount: 0,
          },
        ]),
      },
    ]);

    const entries = parseSnapshotIndexEntries(frozen);
    expect(entries.map((e) => `${e.spaceId}/${e.relPath}`)).toEqual([
      'global/preferences/style.md',
      'global/experiences/old-workaround.md',
    ]);
    const keys = extractSnapshotDocKeys(frozen);
    expect(keys.has('global/preferences/style.md')).toBe(true);
    expect(keys.has('preferences/style.md')).toBe(true);

    expect(diffMemorySnapshots(frozen, frozen).text).toBe('');

    const fresh = buildFrozenMemorySnapshot([
      {
        spaceId: 'global',
        label: 'Global',
        indexMarkdown: renderIndexMarkdown('global', [
          {
            relPath: 'preferences/style.md',
            category: 'preferences',
            title: 'Code style (updated)',
            abstract: 'Prefer concise pure functions',
            updatedAt: '2026-12-25T00:00:00Z',
            usageCount: 2,
          },
          {
            relPath: 'decisions/cache.md',
            category: 'decisions',
            title: 'KV cache policy',
            abstract: 'SECRET_ABSTRACT_NOT_IN_DELTA',
            updatedAt: '2026-12-25T00:00:00Z',
            usageCount: 1,
          },
        ]),
      },
    ]);

    const delta = diffMemorySnapshots(frozen, fresh);
    expect(delta.added).toHaveLength(1);
    expect(delta.updated).toHaveLength(1);
    expect(delta.removed).toHaveLength(1);
    expect(delta.text).toContain('<memory_snapshot_delta>');
    expect(delta.text).toContain('`decisions/cache.md` (global): KV cache policy');
    expect(delta.text).toContain('`preferences/style.md` (global): Code style (updated)');
    expect(delta.text).toContain('`experiences/old-workaround.md` (global): Old workaround');
    expect(delta.text).not.toContain('SECRET_ABSTRACT_NOT_IN_DELTA');
  });
});
