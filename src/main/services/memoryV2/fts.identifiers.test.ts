import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { evaluateConceptGate, parseSearchQuery, tokenizeForFtsIndex, tokenizeToArray } from './fts';
import { MemoryV2Store } from './store';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(tmpdir(), 'enso-fts-ident-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Memory v2 FTS dual-track code identifier tokenization', () => {
  it('splits camelCase and PascalCase while preserving the full lowercased identifier', () => {
    expect(tokenizeToArray('searchSessionTranscripts')).toEqual([
      'searchsessiontranscripts',
      'search',
      'session',
      'transcripts',
    ]);
    expect(tokenizeToArray('ParseSearchQuery')).toEqual([
      'parsesearchquery',
      'parse',
      'search',
      'query',
    ]);
    expect(tokenizeForFtsIndex('searchSessionTranscripts')).toBe(
      'searchsessiontranscripts search session transcripts'
    );
  });

  it('splits acronym boundaries (UPPER -> Upper+lower and lower -> UPPER)', () => {
    expect(tokenizeToArray('HTTPServer')).toEqual(['httpserver', 'http', 'server']);
    expect(tokenizeToArray('getUserID')).toEqual(['getuserid', 'get', 'user', 'id']);
    expect(tokenizeToArray('XMLHttpRequest')).toEqual(['xmlhttprequest', 'xml', 'http', 'request']);
  });

  it('splits snake_case and mixed snake_case + camelCase while keeping full token', () => {
    expect(tokenizeToArray('validate_permission')).toEqual([
      'validate_permission',
      'validate',
      'permission',
    ]);
    expect(tokenizeToArray('MAX_RETRY_COUNT')).toEqual([
      'max_retry_count',
      'max',
      'retry',
      'count',
    ]);
    expect(tokenizeToArray('get_userID')).toEqual(['get_userid', 'get', 'user', 'id']);
    expect(tokenizeToArray('_private_fn_')).toEqual(['private_fn', 'private', 'fn']);
  });

  it('splits alpha-digit boundaries without losing short version prefixes like v2/s3', () => {
    expect(tokenizeToArray('MemoryV2Store')).toEqual(['memoryv2store', 'memory', 'v2', 'store']);
    expect(tokenizeToArray('S3Bucket')).toEqual(['s3bucket', 's3', 'bucket']);
    expect(tokenizeToArray('http2Server')).toEqual(['http2server', 'http', 'server']);
    expect(tokenizeToArray('es2022Module')).toEqual(['es2022module', 'es', '2022', 'module']);
  });

  it('suppresses 1-char noise and avoids duplicating plain non-compound words', () => {
    expect(tokenizeToArray('isATest')).toEqual(['isatest', 'is', 'test']);
    expect(tokenizeToArray('aB')).toEqual(['ab']);
    expect(tokenizeToArray('x_y')).toEqual(['x_y']);
    expect(tokenizeToArray('Biome')).toEqual(['biome']);
    expect(tokenizeToArray('README')).toEqual(['readme']);
    expect(tokenizeToArray('src/main/services/memoryV2/fts.ts')).toEqual([
      'src',
      'main',
      'services',
      'memoryv2',
      'memory',
      'v2',
      'fts',
      'ts',
    ]);
  });

  it('preserves CJK 2-grams alongside dual-track code identifiers', () => {
    const tokens = tokenizeToArray('用 MemoryV2Store 做本地存储');
    expect(tokens).toEqual([
      '用',
      'memoryv2store',
      'memory',
      'v2',
      'store',
      '做本',
      '本地',
      '地存',
      '存储',
    ]);
  });

  it('keeps query-side concept-gate denominators clean for single code identifiers', () => {
    for (const ident of ['MemoryV2Store', 'searchSessionTranscripts', 'validate_permission']) {
      const parsed = parseSearchQuery(ident);
      expect(parsed.queryUnits).toEqual([ident.toLowerCase()]);
      expect(parsed.conceptGroups).toHaveLength(1);
      expect(parsed.conceptGroups[0]).toMatchObject({
        token: ident.toLowerCase(),
        isStrong: true,
        weight: 1,
        kind: 'ascii',
      });
    }

    // Intent-scaffolding stripping still preserves the identifier as the sole concept
    const withIntent = parseSearchQuery('为什么决定用 MemoryV2Store');
    expect(withIntent.intent.categories).toEqual(['decisions']);
    expect(withIntent.substantiveTerms).toEqual(['memoryv2store']);

    // Natural-language query passes concept gate against dual-track indexed identifier doc
    const docTokens = new Set(
      tokenizeToArray('Use MemoryV2Store and searchSessionTranscripts with validate_permission.')
    );
    for (const q of ['memory store', 'session transcripts', 'validate permission']) {
      const parsed = parseSearchQuery(q);
      const gate = evaluateConceptGate(parsed.conceptGroups, (tok) => docTokens.has(tok));
      expect(gate.pass).toBe(true);
      expect(gate.coverage).toBe(1);
    }

    // Exact identifier query does NOT false-positive on a doc that only shares a single sub-word
    const unrelatedTokens = new Set(tokenizeToArray('How to search files in VSCode'));
    const exactParsed = parseSearchQuery('searchSessionTranscripts');
    const unrelatedGate = evaluateConceptGate(exactParsed.conceptGroups, (tok) =>
      unrelatedTokens.has(tok)
    );
    expect(unrelatedGate.pass).toBe(false);
    expect(unrelatedGate.matchedCount).toBe(0);
  });

  it('matches code identifiers via both natural-language and exact queries in MemoryV2Store', () => {
    const dir = makeTempDir();
    const store = new MemoryV2Store(dir);
    try {
      store.writeDoc({
        spaceId: 'proj:fts',
        relPath: 'architecture/memory-store.md',
        title: 'MemoryV2Store indexing notes',
        keywords: ['MemoryV2Store', 'searchSessionTranscripts', 'validate_permission'],
        body: 'MemoryV2Store indexes docs; searchSessionTranscripts scans jsonl; validate_permission enforces policy.',
        source: 'observed',
        allowResurrect: true,
      });
      store.writeDoc({
        spaceId: 'proj:fts',
        relPath: 'notes/unrelated.md',
        title: 'Search files in editor',
        keywords: ['editor', 'search'],
        body: 'Use ripgrep to search files quickly in the editor.',
        source: 'observed',
        allowResurrect: true,
      });

      for (const query of [
        'memory store',
        'session transcripts',
        'validate permission',
        'MemoryV2Store',
        'searchSessionTranscripts',
        'validate_permission',
      ]) {
        const hits = store.search({
          query,
          spaceIds: ['proj:fts'],
          recordAppearances: false,
        });
        expect(hits.length).toBeGreaterThanOrEqual(1);
        expect(hits[0].relPath).toBe('architecture/memory-store.md');
      }

      // Exact camelCase query must not pull in unrelated doc that only contains "search"
      const exactHits = store.search({
        query: 'searchSessionTranscripts',
        spaceIds: ['proj:fts'],
        recordAppearances: false,
      });
      expect(exactHits.map((h) => h.relPath)).toEqual(['architecture/memory-store.md']);

      // Completely unrelated query returns empty
      const empty = store.search({
        query: 'HTTPServer getUserID',
        spaceIds: ['proj:fts'],
        recordAppearances: false,
      });
      expect(empty).toEqual([]);
    } finally {
      store.close();
    }
  });
});
