import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { afterEach, describe, expect, it } from 'vitest';
import { readSessionBranch } from './sessionJsonlReader';

describe('readSessionBranch', () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function writeJsonl(name: string, lines: string[], trailingNewline = true): string {
    const dir = mkdtempSync(join(tmpdir(), 'enso-jsonl-'));
    dirs.push(dir);
    const file = join(dir, name);
    const content = lines.join('\n') + (trailingNewline && lines.length > 0 ? '\n' : '');
    writeFileSync(file, content, 'utf8');
    return file;
  }

  it('matches SessionManager.open().getBranch() on linear and branched trees', () => {
    const file = writeJsonl('branched.jsonl', [
      JSON.stringify({
        type: 'session',
        version: 3,
        id: 'sess-1',
        timestamp: '2026-01-01T00:00:00.000Z',
        cwd: '/tmp/proj',
      }),
      JSON.stringify({
        type: 'message',
        id: 'e1',
        parentId: null,
        timestamp: '2026-01-01T00:00:01.000Z',
        message: { role: 'user', content: [{ type: 'text', text: 'root' }], timestamp: 1 },
      }),
      JSON.stringify({
        type: 'message',
        id: 'e2-old',
        parentId: 'e1',
        timestamp: '2026-01-01T00:00:02.000Z',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'abandoned' }],
          timestamp: 2,
        },
      }),
      JSON.stringify({
        type: 'custom',
        id: 'e3',
        parentId: 'e1',
        timestamp: '2026-01-01T00:00:03.000Z',
        customType: 'enso-agent-session',
        data: { kind: 'meta' },
      }),
      JSON.stringify({
        type: 'message',
        id: 'e4',
        parentId: 'e3',
        timestamp: '2026-01-01T00:00:04.000Z',
        message: { role: 'assistant', content: [{ type: 'text', text: 'active' }], timestamp: 4 },
      }),
    ]);

    const expected = SessionManager.open(file).getBranch();
    const actual = readSessionBranch(file);
    expect(actual).toEqual(expected);
    expect(actual.map((e) => e.id)).toEqual(['e1', 'e3', 'e4']);

    // Explicit fromId selects alternate branch identically
    expect(readSessionBranch(file, 'e2-old')).toEqual(
      SessionManager.open(file).getBranch('e2-old')
    );
  });

  it('skips blank and malformed JSONL lines and does not mutate files lacking trailing newline', () => {
    const lines = [
      '',
      'not-json-at-all',
      JSON.stringify({
        type: 'session',
        version: 3,
        id: 'sess-2',
        timestamp: '2026-01-01T00:00:00.000Z',
        cwd: '/tmp/proj',
      }),
      '   ',
      '{broken json',
      JSON.stringify({
        type: 'message',
        id: 'm1',
        parentId: null,
        timestamp: '2026-01-01T00:00:01.000Z',
        message: { role: 'user', content: [{ type: 'text', text: 'hi' }], timestamp: 1 },
      }),
    ];
    const file = writeJsonl('no-newline.jsonl', lines, false);
    const before = readFileSync(file, 'utf8');

    const branch = readSessionBranch(file);
    expect(branch.map((e) => e.id)).toEqual(['m1']);
    // Read-only guarantee: file on disk must not be modified
    expect(readFileSync(file, 'utf8')).toBe(before);
  });

  it('returns [] for missing or empty files and throws for non-empty invalid files', () => {
    expect(readSessionBranch(join(tmpdir(), 'does-not-exist-enso.jsonl'))).toEqual([]);

    const emptyFile = writeJsonl('empty.jsonl', [], false);
    expect(readSessionBranch(emptyFile)).toEqual([]);

    const invalidFile = writeJsonl('invalid.jsonl', [
      JSON.stringify({ type: 'message', id: 'm1' }),
    ]);
    expect(() => readSessionBranch(invalidFile)).toThrow(/not a valid session/i);

    const garbageFile = writeJsonl('garbage.jsonl', ['just random text']);
    expect(() => readSessionBranch(garbageFile)).toThrow(/not a valid session/i);
  });

  it('migrates v1 and v2 entries in memory without modifying disk', () => {
    const file = writeJsonl('v1.jsonl', [
      JSON.stringify({
        type: 'session',
        id: 'sess-v1',
        timestamp: '2026-01-01T00:00:00.000Z',
        cwd: '/tmp/proj',
      }),
      JSON.stringify({
        type: 'message',
        timestamp: '2026-01-01T00:00:01.000Z',
        message: { role: 'hookMessage', content: 'from hook', timestamp: 1 },
      }),
      JSON.stringify({
        type: 'compaction',
        timestamp: '2026-01-01T00:00:02.000Z',
        summary: 'sum',
        tokensBefore: 100,
        firstKeptEntryIndex: 1,
      }),
    ]);
    const before = readFileSync(file, 'utf8');

    const branch = readSessionBranch(file);
    expect(branch).toHaveLength(2);
    expect(branch[0]?.type).toBe('message');
    if (branch[0]?.type === 'message') {
      expect(branch[0].message.role).toBe('custom');
    }
    expect(branch[1]?.type).toBe('compaction');
    if (branch[1]?.type === 'compaction') {
      expect(branch[1].firstKeptEntryId).toBe(branch[0]?.id);
    }
    expect(readFileSync(file, 'utf8')).toBe(before);
  });

  it('guards against cyclic parentId chains', () => {
    const file = writeJsonl('cycle.jsonl', [
      JSON.stringify({
        type: 'session',
        version: 3,
        id: 'sess-cycle',
        timestamp: '2026-01-01T00:00:00.000Z',
        cwd: '/tmp/proj',
      }),
      JSON.stringify({
        type: 'message',
        id: 'a',
        parentId: 'b',
        timestamp: '2026-01-01T00:00:01.000Z',
        message: { role: 'user', content: [], timestamp: 1 },
      }),
      JSON.stringify({
        type: 'message',
        id: 'b',
        parentId: 'a',
        timestamp: '2026-01-01T00:00:02.000Z',
        message: { role: 'assistant', content: [], timestamp: 2 },
      }),
    ]);

    const branch = readSessionBranch(file);
    expect(branch.map((e) => e.id)).toEqual(['a', 'b']);
  });
});
