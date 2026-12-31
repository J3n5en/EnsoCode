import { describe, expect, it, vi } from 'vitest';

vi.mock('@/i18n', () => ({
  useI18n: () => ({ t: (s: string) => s }),
}));

import {
  extractGrepQuery,
  getSearchWebToolKind,
  parseGrepOutput,
  parseWebSearchOutput,
} from './SearchWebOutput';

describe('SearchWebOutput parsers', () => {
  it('recognizes search/web tool names', () => {
    expect(getSearchWebToolKind('grep')).toBe('grep');
    expect(getSearchWebToolKind('grep_search')).toBe('grep');
    expect(getSearchWebToolKind('find')).toBe('find');
    expect(getSearchWebToolKind('ls')).toBe('ls');
    expect(getSearchWebToolKind('web_search')).toBe('web_search');
    expect(getSearchWebToolKind('web_fetch')).toBe('web_fetch');
    expect(getSearchWebToolKind('bash')).toBeNull();
  });

  it('groups grep matches by file and preserves context and notes', () => {
    const raw = [
      'src/renderer/lib/toolCards/render.ts:44: export function usesToolCard(name: string)',
      'src/renderer/lib/toolCards/render.ts-45-   return false;',
      'src/renderer/components/chat/TimelineRow.tsx:1838: const card = usesToolCard(item.name);',
      '[Truncated to 2 matches]',
    ].join('\n');
    const parsed = parseGrepOutput(raw);
    expect(parsed.totalMatches).toBe(2);
    expect(parsed.groups).toHaveLength(2);
    expect(parsed.groups[0].path).toBe('src/renderer/lib/toolCards/render.ts');
    expect(parsed.groups[0].matches).toEqual([
      { line: 44, content: ' export function usesToolCard(name: string)', isContext: false },
      { line: 45, content: '   return false;', isContext: true },
    ]);
    expect(parsed.notes).toEqual(['[Truncated to 2 matches]']);
  });

  it('extracts quoted query from grep summary', () => {
    expect(extractGrepQuery('"usesToolCard" in src/renderer')).toBe('usesToolCard');
    expect(extractGrepQuery('plain summary')).toBeNull();
  });

  it('parses numbered dash and markdown web_search outputs', () => {
    const raw = [
      '1. Tailwind CSS v4 Theme Variables — https://tailwindcss.com/docs/theme',
      'Official guide for CSS theme variables in v4.',
      '2. [Base UI Styling Guide](https://base-ui.com/docs)',
    ].join('\n');
    const parsed = parseWebSearchOutput(raw);
    expect(parsed.items).toHaveLength(2);
    expect(parsed.items[0]).toEqual({
      index: 1,
      title: 'Tailwind CSS v4 Theme Variables',
      url: 'https://tailwindcss.com/docs/theme',
      host: 'tailwindcss.com',
      snippet: 'Official guide for CSS theme variables in v4.',
    });
    expect(parsed.items[1]).toEqual({
      index: 2,
      title: 'Base UI Styling Guide',
      url: 'https://base-ui.com/docs',
      host: 'base-ui.com',
    });
  });
});
