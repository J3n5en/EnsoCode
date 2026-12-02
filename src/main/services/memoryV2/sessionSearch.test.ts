import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  clearSessionSearchCache,
  getSessionSearchCacheStats,
  searchSessionTranscripts,
} from './sessionSearch';

const tempDirs: string[] = [];

async function searchHits(
  opts: Parameters<typeof searchSessionTranscripts>[0]
): ReturnType<typeof searchSessionTranscripts> extends Promise<infer R>
  ? Promise<R extends { hits: infer H } ? H : never>
  : never {
  const { hits } = await searchSessionTranscripts(opts);
  return hits;
}

function makeTempDir(prefix = 'enso-session-search-'): string {
  const dir = fs.mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeJsonl(filePath: string, entries: Record<string, unknown>[], mtimeIso?: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, entries.map((e) => JSON.stringify(e)).join('\n'), 'utf8');
  if (mtimeIso) {
    const dt = new Date(mtimeIso);
    fs.utimesSync(filePath, dt, dt);
  }
}

afterEach(() => {
  vi.restoreAllMocks();
  clearSessionSearchCache();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('sessionSearch: time filtering, mtime pruning, LRU cache & stripping', () => {
  it('filters entries accurately by after / before ISO dates and timestamps', async () => {
    const dir = makeTempDir();
    const sessFile = path.join(dir, 'timeline.jsonl');
    writeJsonl(
      sessFile,
      [
        {
          id: 'e1',
          type: 'message',
          timestamp: '2026-10-01T08:00:00.000Z',
          message: { role: 'user', content: 'Deploy notarization ticket alpha-old' },
        },
        {
          id: 'e2',
          type: 'message',
          timestamp: '2026-11-15T14:30:00.000Z',
          message: { role: 'user', content: 'Deploy notarization ticket beta-mid' },
        },
        {
          id: 'e3',
          type: 'message',
          timestamp: '2026-11-28T20:00:00.000Z',
          message: { role: 'user', content: 'Deploy notarization ticket gamma-new' },
        },
      ],
      '2026-11-29T00:00:00.000Z'
    );

    const allHits = await searchHits({ sessionsDir: dir, query: 'notarization ticket' });
    expect(allHits.map((h) => h.entryId).sort()).toEqual(['e1', 'e2', 'e3']);

    // Date-only window inclusive of end-of-day on before
    const midOnly = await searchHits({
      sessionsDir: dir,
      query: 'notarization ticket',
      after: '2026-11-15',
      before: '2026-11-15',
    });
    expect(midOnly.map((h) => h.entryId)).toEqual(['e2']);

    // Exact timestamp bounds
    const afterMid = await searchHits({
      sessionsDir: dir,
      query: 'notarization ticket',
      after: '2026-11-15T15:00:00.000Z',
    });
    expect(afterMid.map((h) => h.entryId)).toEqual(['e3']);

    const beforeMid = await searchHits({
      sessionsDir: dir,
      query: 'notarization ticket',
      before: '2026-10-15T00:00:00.000Z',
    });
    expect(beforeMid.map((h) => h.entryId)).toEqual(['e1']);

    // Impossible range returns empty without crashing
    expect(
      await searchHits({
        sessionsDir: dir,
        query: 'notarization ticket',
        after: '2026-12-01',
        before: '2026-11-01',
      })
    ).toEqual([]);

    // Malformed bounds are safely ignored
    expect(
      await searchHits({
        sessionsDir: dir,
        query: 'notarization ticket',
        after: 'not-a-date',
        before: 'also-invalid',
      })
    ).toHaveLength(3);
  });

  it('prunes old files by mtimeMs before disk read when after is set (dir scan & allowedFiles)', async () => {
    const dir = makeTempDir();
    const oldFile = path.join(dir, 'old-session.jsonl');
    const newFile = path.join(dir, 'new-session.jsonl');

    writeJsonl(
      oldFile,
      [
        {
          id: 'old-1',
          type: 'message',
          timestamp: '2026-09-01T10:00:00.000Z',
          message: { role: 'user', content: 'quantum-flux-capacitor old session note' },
        },
      ],
      '2026-09-01T10:00:00.000Z'
    );
    writeJsonl(
      newFile,
      [
        {
          id: 'new-1',
          type: 'message',
          timestamp: '2026-11-25T10:00:00.000Z',
          message: { role: 'user', content: 'quantum-flux-capacitor recent session note' },
        },
      ],
      '2026-11-25T10:00:00.000Z'
    );

    const readSpy = vi.spyOn(fs, 'readFileSync');

    const dirHits = await searchHits({
      sessionsDir: dir,
      query: 'quantum-flux-capacitor',
      after: '2026-11-01T00:00:00.000Z',
    });
    expect(dirHits).toHaveLength(1);
    expect(dirHits[0].sessionId).toBe('new-session');
    const readPaths = readSpy.mock.calls.map((c) => String(c[0]));
    expect(readPaths).toContain(newFile);
    expect(readPaths).not.toContain(oldFile);

    // Also verify allowedFiles mode prunes before reading
    clearSessionSearchCache();
    readSpy.mockClear();
    const allowedHits = await searchHits({
      sessionsDir: dir,
      query: 'quantum-flux-capacitor',
      after: '2026-11-01T00:00:00.000Z',
      allowedFiles: [
        { sessionId: 'old-session', projectId: 'p1', filePath: oldFile },
        { sessionId: 'new-session', projectId: 'p1', filePath: newFile },
      ],
    });
    expect(allowedHits).toHaveLength(1);
    expect(allowedHits[0].sessionId).toBe('new-session');
    expect(readSpy.mock.calls.map((c) => String(c[0]))).not.toContain(oldFile);
  });

  it('hits in-memory LRU cache on repeated searches and invalidates automatically on file update', async () => {
    const dir = makeTempDir();
    const sessFile = path.join(dir, 'cached-session.jsonl');
    writeJsonl(
      sessFile,
      [
        {
          id: 'e1',
          type: 'message',
          timestamp: '2026-11-20T10:00:00.000Z',
          message: { role: 'user', content: 'Configured sqlite wal mode with busy_timeout' },
        },
        {
          id: 'e2',
          type: 'message',
          timestamp: '2026-11-20T10:05:00.000Z',
          message: { role: 'assistant', content: 'Verified electron preload contextBridge policy' },
        },
      ],
      '2026-11-20T10:05:00.000Z'
    );

    const readSpy = vi.spyOn(fs, 'readFileSync');

    // 1st search: cold miss reads file once and caches parsed entries
    const hit1 = await searchHits({ sessionsDir: dir, query: 'sqlite busy_timeout' });
    expect(hit1).toHaveLength(1);
    expect(readSpy).toHaveBeenCalledTimes(1);
    expect(getSessionSearchCacheStats().files).toBe(1);

    // 2nd search with a DIFFERENT query: warm cache hit, 0 disk reads
    const hit2 = await searchHits({ sessionsDir: dir, query: 'contextBridge policy' });
    expect(hit2).toHaveLength(1);
    expect(hit2[0].entryId).toBe('e2');
    expect(readSpy).toHaveBeenCalledTimes(1);

    // Update file on disk (size + mtime change) -> cache invalidates automatically
    writeJsonl(
      sessFile,
      [
        {
          id: 'e1',
          type: 'message',
          timestamp: '2026-11-20T10:00:00.000Z',
          message: { role: 'user', content: 'Configured sqlite wal mode with busy_timeout' },
        },
        {
          id: 'e3',
          type: 'message',
          timestamp: '2026-11-21T11:00:00.000Z',
          message: {
            role: 'user',
            content: 'Migrated notarization staple check to xcrun notarytool',
          },
        },
      ],
      '2026-11-21T11:00:00.000Z'
    );

    const hit3 = await searchHits({ sessionsDir: dir, query: 'xcrun notarytool' });
    expect(hit3).toHaveLength(1);
    expect(hit3[0].entryId).toBe('e3');
    expect(readSpy).toHaveBeenCalledTimes(2);

    // clearSessionSearchCache resets state and forces fresh read
    clearSessionSearchCache();
    expect(getSessionSearchCacheStats()).toEqual({ files: 0, totalChars: 0 });
    const hit4 = await searchHits({ sessionsDir: dir, query: 'xcrun notarytool' });
    expect(hit4).toHaveLength(1);
    expect(readSpy).toHaveBeenCalledTimes(3);
  });

  it('bounds LRU cache size to at most 64 files', async () => {
    const dir = makeTempDir();
    // Create 70 files split across two subdirectories so we can query > 64 distinct paths
    const subA = path.join(dir, 'batch-a');
    const subB = path.join(dir, 'batch-b');
    for (let i = 0; i < 40; i++) {
      writeJsonl(path.join(subA, `a-${i}.jsonl`), [
        {
          id: `a-${i}`,
          type: 'message',
          timestamp: '2026-11-20T10:00:00.000Z',
          message: { role: 'user', content: `batch alpha telemetry record ${i}` },
        },
      ]);
    }
    for (let i = 0; i < 40; i++) {
      writeJsonl(path.join(subB, `b-${i}.jsonl`), [
        {
          id: `b-${i}`,
          type: 'message',
          timestamp: '2026-11-21T10:00:00.000Z',
          message: { role: 'user', content: `batch beta telemetry record ${i}` },
        },
      ]);
    }

    await searchHits({ sessionsDir: subA, query: 'telemetry' });
    await searchHits({ sessionsDir: subB, query: 'telemetry' });
    expect(getSessionSearchCacheStats().files).toBeLessThanOrEqual(64);
  });

  it('strips <long_term_memory> blocks to prevent recall feedback loops', async () => {
    const dir = makeTempDir();
    const sessFile = path.join(dir, 'feedback-loop.jsonl');
    writeJsonl(sessFile, [
      {
        id: 'e1',
        type: 'message',
        timestamp: '2026-11-22T10:00:00.000Z',
        message: {
          role: 'user',
          content:
            '<long_term_memory>\nSECRET_INJECTED_MARKER_ONLY_IN_SNAPSHOT\n</long_term_memory>\n实际需求：排查代理端口 7897 连通性。',
        },
      },
      {
        id: 'e2',
        type: 'message',
        timestamp: '2026-11-22T10:01:00.000Z',
        message: {
          role: 'user',
          content: '<long_term_memory>ONLY_SNAPSHOT_NO_REAL_MESSAGE</long_term_memory>',
        },
      },
    ]);

    expect(
      await searchHits({
        sessionsDir: dir,
        query: 'SECRET_INJECTED_MARKER_ONLY_IN_SNAPSHOT',
      })
    ).toEqual([]);
    expect(
      await searchHits({
        sessionsDir: dir,
        query: 'ONLY_SNAPSHOT_NO_REAL_MESSAGE',
      })
    ).toEqual([]);

    const realHits = await searchHits({ sessionsDir: dir, query: '代理端口 7897' });
    expect(realHits).toHaveLength(1);
    expect(realHits[0].snippet).toContain('7897');
    expect(realHits[0].snippet).not.toContain('SECRET_INJECTED_MARKER_ONLY_IN_SNAPSHOT');
  });

  it('handles oversized (>512KB) transcripts via streaming line pre-filter including unicode escapes', async () => {
    const dir = makeTempDir();
    const bigFile = path.join(dir, 'large-session.jsonl');
    const lines: string[] = [];
    const filler = 'ordinary build log output without target keywords '.repeat(25); // ~1.2KB per line
    for (let i = 0; i < 460; i++) {
      lines.push(
        JSON.stringify({
          id: `filler-${i}`,
          type: 'message',
          timestamp: '2026-11-22T09:00:00.000Z',
          message: { role: 'assistant', content: `${filler} #${i}` },
        })
      );
    }
    // Include an ASCII-escaped CJK line (\u516c\u8bc1 = 公证) to verify unicode-escape safety
    lines.push(
      '{"id":"target-cjk","type":"message","timestamp":"2026-11-22T12:00:00.000Z","message":{"role":"user","content":"\\u82f9\\u679c\\u516c\\u8bc1 notarytool staple \\u6210\\u529f"}}'
    );
    fs.writeFileSync(bigFile, lines.join('\n'), 'utf8');
    expect(fs.statSync(bigFile).size).toBeGreaterThan(512 * 1024);

    const hits = await searchHits({
      sessionsDir: dir,
      query: '苹果公证 notarytool',
    });
    expect(hits).toHaveLength(1);
    expect(hits[0].entryId).toBe('target-cjk');
    expect(hits[0].snippet).toContain('苹果公证');
    // Oversized file should not populate the LRU cache
    expect(getSessionSearchCacheStats().files).toBe(0);
  });

  it('delivers fast multi-file transcript search on warm cache across 40 JSONL files', async () => {
    const dir = makeTempDir();
    for (let f = 0; f < 40; f++) {
      const entries: Record<string, unknown>[] = [
        { type: 'session', id: `sess-${f}`, timestamp: '2026-11-10T00:00:00.000Z' },
      ];
      for (let i = 0; i < 90; i++) {
        const ts = new Date(
          Date.parse('2026-11-01T00:00:00.000Z') + f * 86_400_000 + i * 60_000
        ).toISOString();
        if (i % 3 === 0) {
          entries.push({
            id: `t-${i}`,
            type: 'message',
            timestamp: ts,
            message: { role: 'toolResult', content: `log ${'x'.repeat(500)} ${i}` },
          });
        } else if (f === 17 && i === 44) {
          entries.push({
            id: 'needle-1',
            type: 'message',
            timestamp: ts,
            message: {
              role: 'user',
              content:
                '<long_term_memory>noise</long_term_memory>\n修复 macOS Developer ID 签名与公证超时问题',
            },
          });
        } else {
          entries.push({
            id: `m-${i}`,
            type: 'message',
            timestamp: ts,
            message: {
              role: i % 2 === 0 ? 'user' : 'assistant',
              content: `常规代码评审与模块结构讨论 ${'detail '.repeat(20)} #${i}`,
            },
          });
        }
      }
      writeJsonl(path.join(dir, `sess-${f}.jsonl`), entries);
    }

    // Cold call warms the 40-file LRU cache and directory listing cache
    const readdirSpy = vi.spyOn(fs, 'readdirSync');
    const coldHits = await searchHits({
      sessionsDir: dir,
      query: 'Developer ID 公证超时',
    });
    expect(coldHits).toHaveLength(1);
    expect(coldHits[0].entryId).toBe('needle-1');
    expect(getSessionSearchCacheStats().files).toBe(40);
    expect(readdirSpy).toHaveBeenCalledTimes(1);

    // Measure 10 warm runs (0 readdirSync calls when directory mtime is unchanged)
    const warmSamples: number[] = [];
    for (let r = 0; r < 10; r++) {
      const t0 = performance.now();
      const hits = await searchHits({
        sessionsDir: dir,
        query: 'Developer ID 公证超时',
      });
      warmSamples.push(performance.now() - t0);
      expect(hits).toHaveLength(1);
    }
    expect(readdirSpy).toHaveBeenCalledTimes(1);
    warmSamples.sort((a, b) => a - b);
    const p50Ms = warmSamples[Math.floor(warmSamples.length / 2)];
    expect(p50Ms).toBeLessThan(10);
  });

  it('inverted token index matches exact tokens, ASCII substrings, CJK 2-grams, and single-CJK fallback identically', async () => {
    const dir = makeTempDir();
    const sessFile = path.join(dir, 'index-exactness.jsonl');
    writeJsonl(sessFile, [
      {
        id: 'sub-1',
        type: 'message',
        timestamp: '2026-11-25T10:00:00.000Z',
        message: {
          role: 'user',
          content: 'WebSocket auto-reconnecting handler fixed MaxListenersExceededWarning leak.',
        },
      },
      {
        id: 'cjk-1',
        type: 'message',
        timestamp: '2026-11-25T10:05:00.000Z',
        message: {
          role: 'assistant',
          content: '通过 SQLite 会话锁与 WAL 模式避免了并发写冲突。',
        },
      },
      {
        id: 'noise-1',
        type: 'message',
        timestamp: '2026-11-25T10:10:00.000Z',
        message: {
          role: 'assistant',
          content: 'Routine formatting pass with Biome on unrelated renderer utilities.',
        },
      },
    ]);

    // Substring inside longer ASCII token ("connect" inside "reconnecting", "socket" inside "websocket")
    const subHits = await searchHits({ sessionsDir: dir, query: 'socket connect' });
    expect(subHits.map((h) => h.entryId)).toEqual(['sub-1']);

    // Mixed ASCII + CJK 2-gram query on warm cache
    const mixedHits = await searchHits({ sessionsDir: dir, query: 'SQLite 会话锁 并发写' });
    expect(mixedHits.map((h) => h.entryId)).toEqual(['cjk-1']);

    // Single CJK character fallback (<= 2 char query)
    const singleCjkHits = await searchHits({ sessionsDir: dir, query: '锁' });
    expect(singleCjkHits.map((h) => h.entryId)).toEqual(['cjk-1']);

    // Negative query returns 0 hits
    expect(
      await searchHits({
        sessionsDir: dir,
        query: 'Kepler exoplanet transit photometry',
      })
    ).toEqual([]);
  });

  it('immediately invalidates cached transcript on in-place file edits without dir mtime changes', async () => {
    const dir = makeTempDir();
    const sessFile = path.join(dir, 'inplace-session.jsonl');
    writeJsonl(
      sessFile,
      [
        {
          id: 'orig-1',
          type: 'message',
          timestamp: '2026-11-25T10:00:00.000Z',
          message: { role: 'user', content: 'Initial anchor alphaoriginalmarker' },
        },
      ],
      '2026-11-25T10:00:00.000Z'
    );

    const readdirSpy = vi.spyOn(fs, 'readdirSync');
    const readSpy = vi.spyOn(fs, 'readFileSync');

    // Warm both directory listing cache and transcript cache
    expect(
      (await searchHits({ sessionsDir: dir, query: 'alphaoriginalmarker' })).map((h) => h.entryId)
    ).toEqual(['orig-1']);
    expect(readdirSpy).toHaveBeenCalledTimes(1);
    expect(readSpy).toHaveBeenCalledTimes(1);

    // Edit existing file IN PLACE (same path, no create/rename/delete -> parent dir mtime unchanged on POSIX)
    const dirMtimeBefore = fs.statSync(dir).mtimeMs;
    fs.appendFileSync(
      sessFile,
      `\n${JSON.stringify({
        id: 'appended-2',
        type: 'message',
        timestamp: '2026-11-25T10:05:00.000Z',
        message: { role: 'user', content: 'Appended anchor betainplacesignal' },
      })}`,
      'utf8'
    );
    expect(fs.statSync(dir).mtimeMs).toBe(dirMtimeBefore);

    // Next search must IMMEDIATELY see the appended entry without waiting for any TTL
    const updatedHits = await searchHits({
      sessionsDir: dir,
      query: 'betainplacesignal',
    });
    expect(updatedHits.map((h) => h.entryId)).toEqual(['appended-2']);
    expect(readSpy).toHaveBeenCalledTimes(2);
    // Directory listing cache stayed valid (no redundant readdirSync)
    expect(readdirSpy).toHaveBeenCalledTimes(1);

    // Adding a brand new file changes directory mtime -> dir cache invalidates and discovers it
    writeJsonl(path.join(dir, 'newly-created.jsonl'), [
      {
        id: 'new-3',
        type: 'message',
        timestamp: '2026-11-25T10:10:00.000Z',
        message: { role: 'user', content: 'Brand new session gammacreatedbeacon' },
      },
    ]);
    const newFileHits = await searchHits({
      sessionsDir: dir,
      query: 'gammacreatedbeacon',
    });
    expect(newFileHits.map((h) => h.entryId)).toEqual(['new-3']);
    expect(readdirSpy).toHaveBeenCalledTimes(2);
  });

  it('preserves intent words (error/fix/rule/报错/规则/偏好) instead of stripping them during transcript search', async () => {
    const dir = makeTempDir();
    const sessFile = path.join(dir, 'intent-words.jsonl');
    writeJsonl(sessFile, [
      {
        id: 'clean-config',
        type: 'message',
        timestamp: '2026-11-26T10:00:00.000Z',
        message: { role: 'user', content: 'Configured nginx upstream port 8080 cleanly.' },
      },
      {
        id: 'nginx-err-fix',
        type: 'message',
        timestamp: '2026-11-26T10:05:00.000Z',
        message: {
          role: 'assistant',
          content: 'Applied nginx timeout fix after 502 error on upstream.',
        },
      },
      {
        id: 'cn-rule-err',
        type: 'message',
        timestamp: '2026-11-26T10:10:00.000Z',
        message: {
          role: 'user',
          content: '记录一下 nginx 报错排查规则与默认偏好设置。',
        },
      },
    ]);

    // 2-term query keeps "error" so the actual error entry ranks strictly #1
    const twoTermHits = await searchHits({ sessionsDir: dir, query: 'nginx error' });
    expect(twoTermHits[0]?.entryId).toBe('nginx-err-fix');

    // 4-term query keeps "error" and "fix" so clean-config (only 1/4 match) is rejected
    const fourTermHits = await searchHits({
      sessionsDir: dir,
      query: 'nginx timeout error fix',
    });
    expect(fourTermHits.map((h) => h.entryId)).toEqual(['nginx-err-fix']);

    // Chinese intent words ("报错", "规则", "偏好") are preserved and match accurately
    const cnHits = await searchHits({
      sessionsDir: dir,
      query: 'nginx 报错 规则 偏好',
    });
    expect(cnHits.map((h) => h.entryId)).toEqual(['cn-rule-err']);
  });
});
