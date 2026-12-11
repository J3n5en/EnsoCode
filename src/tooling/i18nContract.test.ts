import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { zhTranslations } from '@shared/i18n';
import { describe, expect, it } from 'vitest';

const RENDERER = path.resolve(__dirname, '../renderer');

/**
 * 历史遗留尚未补齐中文译文的字面量 key 白名单（只减不增）。
 * 新增用户可见文案调用 t('...') 时必须同步在 src/shared/i18n.ts 补充中文翻译。
 */
const LEGACY_UNTRANSLATED_KEYS = new Set([
  '(no output yet) — Some programs buffer output without a terminal and flush in blocks or on exit.',
  'Copy loaded log',
  'Could not read CSS for this element',
  'Disk log reached size limit; further output is not recorded to disk.',
  'Edit & Fork',
  'Failed to send',
  'File name',
  'Find',
  'Follow latest output',
  'Fork a new session before this message and edit the prompt',
  'Full log',
  'Instructions',
  'Invalid search pattern',
  'Jump to latest',
  'Jump to start',
  'Load earlier',
  'Load more',
  'Log unavailable ({{error}})',
  'Match case',
  'No matches',
  'Note not sent',
  'Open full log',
  'Open full log in side panel',
  'Repeats',
  'Search file contents',
  'Search file names',
  'Search full log (Cmd/Ctrl+F)',
  'Search full log… (Enter to search)',
  'Searching…',
  'Send annotations to chat',
  'Show the arguments',
  'Showing tail preview — open full log to browse and search the entire output.',
  'Showing {{from}} – {{to}} of {{total}}',
  'Suggested follow-ups',
  'The note stays in the queue.',
  "Turn on design mode in this note's browser tab to open it",
  'Type to search this workspace.',
  'Use regular expression',
  'User',
  '{{bytes}} newer bytes not loaded',
  '… (+{{count}} chars)',
]);

function rendererFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...rendererFiles(full));
    else if (/\.(ts|tsx)$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) out.push(full);
  }
  return out;
}

function unescapeJsString(raw: string): string {
  return raw.replace(/\\(.)/g, (_m, ch: string) => {
    if (ch === 'n') return '\n';
    if (ch === 'r') return '\r';
    if (ch === 't') return '\t';
    return ch;
  });
}

function collectLiteralTranslationKeys(): Map<string, string[]> {
  const byKey = new Map<string, string[]>();
  for (const file of rendererFiles(RENDERER)) {
    const rel = path.relative(RENDERER, file).replaceAll('\\', '/');
    const source = readFileSync(file, 'utf8');
    for (const match of source.matchAll(/\bt\(\s*'((?:\\.|[^'\\])+)'/g)) {
      const key = unescapeJsString(match[1]);
      const list = byKey.get(key) ?? [];
      list.push(rel);
      byKey.set(key, list);
    }
    for (const match of source.matchAll(/\bt\(\s*"((?:\\.|[^"\\])+)"/g)) {
      const key = unescapeJsString(match[1]);
      const list = byKey.get(key) ?? [];
      list.push(rel);
      byKey.set(key, list);
    }
  }
  return byKey;
}

describe('i18n 译文完整性契约', () => {
  const used = collectLiteralTranslationKeys();

  it('新增字面量 t(...) 必须在 src/shared/i18n.ts 的 zhTranslations 中有中文译文', () => {
    const missing: string[] = [];
    for (const [key, files] of used.entries()) {
      if (Object.hasOwn(zhTranslations, key) || LEGACY_UNTRANSLATED_KEYS.has(key)) continue;
      missing.push(`${JSON.stringify(key)} (${files[0]})`);
    }
    expect(missing.sort()).toEqual([]);
  });

  it('已补齐译文或已不再使用的历史白名单条目须及时清理', () => {
    const stale = [...LEGACY_UNTRANSLATED_KEYS].filter(
      (key) => Object.hasOwn(zhTranslations, key) || !used.has(key)
    );
    expect(stale).toEqual([]);
  });
});
