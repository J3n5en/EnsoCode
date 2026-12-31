import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { markSessionPendingDream } from './dream';
import { openMemoryV2IndexDb } from './indexDb';
import { MemoryV2Service } from './service';
import {
  buildFtsSearchTokens,
  clearSessionSearchCache,
  enqueueSessionSearchPrewarm,
  getSessionSearchCacheStats,
  listSessionTranscripts,
  readSessionTranscriptWindow,
  searchSessionTranscripts,
} from './sessionSearch';
import { waitForSessionSearchIndexIdle } from './sessionSearchIndexWorkerClient';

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
    // tmpfs 的目录 mtime 可能在同一时钟 tick 内不变化；显式推进一次目录 mtime 模拟真实新文件事件
    const bumped = new Date(Date.now() + 1000);
    fs.utimesSync(dir, bumped, bumped);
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

  it('supports session_list with rolloutSummary, after/before bounds, and filters deleted files', () => {
    const dir = makeTempDir();
    const f1 = path.join(dir, 's1.jsonl');
    const f2 = path.join(dir, 's2.jsonl');
    const missing = path.join(dir, 'deleted.jsonl');
    writeJsonl(
      f1,
      [
        {
          id: 'a1',
          type: 'message',
          timestamp: '2026-10-01T10:00:00Z',
          message: { role: 'user', content: 'old' },
        },
      ],
      '2026-10-01T10:00:00Z'
    );
    writeJsonl(
      f2,
      [
        {
          id: 'b1',
          type: 'message',
          timestamp: '2026-11-15T10:00:00Z',
          message: { role: 'user', content: 'new' },
        },
      ],
      '2026-11-15T10:00:00Z'
    );

    const allowed = [
      {
        sessionId: 's1',
        projectId: 'p1',
        spaceId: 'proj:p1',
        filePath: f1,
        rolloutSummary: '排查早期 SQLite 锁表问题',
        updatedAt: '2026-10-01T10:00:00Z',
      },
      {
        sessionId: 's2',
        projectId: 'p1',
        spaceId: 'proj:p1',
        filePath: f2,
        rolloutSummary: '迁移 macOS 公证脚本到 notarytool',
        updatedAt: '2026-11-15T10:00:00Z',
      },
      {
        sessionId: 's-deleted',
        projectId: 'p1',
        spaceId: 'proj:p1',
        filePath: missing,
        rolloutSummary: '已删除会话不应出现',
        updatedAt: '2026-11-20T10:00:00Z',
      },
    ];

    const all = listSessionTranscripts({ sessionsDir: dir, allowedFiles: allowed });
    expect(all.total).toBe(2);
    expect(all.sessions.map((s) => s.sessionId)).toEqual(['s2', 's1']);
    expect(all.sessions[0].rolloutSummary).toContain('notarytool');

    const recent = listSessionTranscripts({
      sessionsDir: dir,
      allowedFiles: allowed,
      after: '2026-11-01',
    });
    expect(recent.sessions.map((s) => s.sessionId)).toEqual(['s2']);
  });

  it('supports session_read window around entryId, paging by fromSeq, stripping memory blocks, and deleted degradation', async () => {
    const dir = makeTempDir();
    const f1 = path.join(dir, 's1.jsonl');
    writeJsonl(f1, [
      {
        id: 'e0',
        type: 'message',
        timestamp: '2026-11-20T10:00:00Z',
        message: {
          role: 'user',
          content: '<long_term_memory>INJECTED_SECRET</long_term_memory>\nTurn zero',
        },
      },
      {
        id: 'e1',
        type: 'message',
        timestamp: '2026-11-20T10:01:00Z',
        message: { role: 'assistant', content: 'Turn one' },
      },
      {
        id: 'e2',
        type: 'message',
        timestamp: '2026-11-20T10:02:00Z',
        message: { role: 'user', content: 'Turn two target' },
      },
      {
        id: 'e3',
        type: 'message',
        timestamp: '2026-11-20T10:03:00Z',
        message: { role: 'assistant', content: 'Turn three' },
      },
      {
        id: 'e4',
        type: 'message',
        timestamp: '2026-11-20T10:04:00Z',
        message: { role: 'user', content: 'Turn four' },
      },
    ]);

    const allowed = [{ sessionId: 's1', projectId: 'p1', filePath: f1 }];

    const around = await readSessionTranscriptWindow({
      sessionsDir: dir,
      allowedFiles: allowed,
      sessionId: 's1',
      entryId: 'e2',
      window: 1,
    });
    expect(around.found).toBe(true);
    if (around.found) {
      expect(around.fromSeq).toBe(1);
      expect(around.toSeq).toBe(3);
      expect(around.hasMoreBefore).toBe(true);
      expect(around.hasMoreAfter).toBe(true);
      expect(around.turns.map((t) => t.entryId)).toEqual(['e1', 'e2', 'e3']);
    }

    const head = await readSessionTranscriptWindow({
      sessionsDir: dir,
      allowedFiles: allowed,
      sessionId: 's1',
      fromSeq: 0,
      limit: 2,
    });
    expect(head.found).toBe(true);
    if (head.found) {
      expect(head.turns[0].text).toBe('Turn zero');
      expect(head.turns[0].text).not.toContain('INJECTED_SECRET');
    }

    const missing = await readSessionTranscriptWindow({
      sessionsDir: dir,
      allowedFiles: allowed,
      sessionId: 'other-space-or-deleted',
    });
    expect(missing).toEqual({
      found: false,
      sessionId: 'other-space-or-deleted',
      reason: 'session_deleted',
    });
  });

  it('runs incremental SQLite FTS5 search, exposes derivedFrom on memory_read, and purges FTS5 + cursor on forgetSession', async () => {
    const root = makeTempDir('enso-memv2-l2-');
    const memRoot = path.join(root, 'memory');
    const sessionsDir = path.join(root, 'sessions');
    const sessFile = path.join(sessionsDir, 'sess-alpha.jsonl');
    writeJsonl(
      sessFile,
      [
        {
          id: 'u1',
          type: 'message',
          timestamp: '2026-11-25T10:00:00Z',
          message: { role: 'user', content: '遇到 SQLITE_BUSY 锁表问题，怎么调整 WAL 参数？' },
        },
        {
          id: 'a1',
          type: 'message',
          timestamp: '2026-11-25T10:01:00Z',
          message: {
            role: 'assistant',
            content: '开启 WAL 并设置 busy_timeout = 5000 即可稳定解决。',
          },
        },
      ],
      '2026-11-25T10:01:00Z'
    );

    const svc = new MemoryV2Service({
      memoryRoot: () => memRoot,
      sessionsDir: () => sessionsDir,
      llmResolver: async () => null,
      transcriptReader: async () => [],
      onChanged: () => {},
      isAutoDreamEnabled: () => false,
    });

    try {
      const store = svc.getStore();
      store.db
        .prepare(
          `INSERT INTO session_cursors (session_id, space_id, session_file, stage1_status, rollout_summary, updated_at)
           VALUES (?, ?, ?, 'done', ?, ?)`
        )
        .run(
          'sess-alpha',
          'proj:alpha',
          sessFile,
          '排查本地数据库并发写入阻塞',
          '2026-11-25T10:05:00Z'
        );
      store.writeDoc({
        spaceId: 'proj:alpha',
        relPath: 'decisions/sqlite-wal.md',
        title: 'SQLite WAL 策略',
        abstract: '启用 WAL 与 busy_timeout=5000',
        body: '所有本地库统一启用 WAL 模式。',
        source: 'observed',
        derivedFrom: ['sess-alpha'],
      });

      const scope = { projectId: 'alpha' };

      // 1. memory_read 透出 derivedFrom，实现 L1 → L2 一跳核验
      const doc = (await svc.invokeTool('read', { path: 'decisions/sqlite-wal.md' }, scope)) as {
        found: boolean;
        derivedFrom?: string[];
      };
      expect(doc.found).toBe(true);
      expect(doc.derivedFrom).toEqual(['sess-alpha']);

      // 2. session_search 走增量 SQLite FTS5，支持中英文、时间过滤、以及 rolloutSummary 高气味召回
      const ftsHits = (await svc.invokeTool(
        'session_search',
        { query: 'SQLITE_BUSY 锁表', after: '2026-11-20' },
        scope
      )) as { hits: { sessionId: string; entryId?: string; seq?: number }[] };
      expect(ftsHits.hits.length).toBeGreaterThanOrEqual(1);
      expect(ftsHits.hits[0].sessionId).toBe('sess-alpha');
      expect(ftsHits.hits[0].entryId).toBe('u1');
      expect(ftsHits.hits[0].seq).toBe(0);

      const summaryHits = (await svc.invokeTool(
        'session_search',
        { query: '并发写入阻塞' },
        scope
      )) as { hits: { sessionId: string; role: string }[] };
      expect(summaryHits.hits).toHaveLength(1);
      expect(summaryHits.hits[0].role).toBe('summary');

      // 3. transcript_read 展开前后文
      const readRes = (await svc.invokeTool(
        'transcript_read',
        { sessionId: 'sess-alpha', entryId: 'u1', window: 2 },
        scope
      )) as { found: boolean; turns?: { entryId?: string }[] };
      expect(readRes.found).toBe(true);
      expect(readRes.turns?.map((t) => t.entryId)).toEqual(['u1', 'a1']);

      // 4. 删会话：同步清理 session_cursors 与 FTS5 索引（零隐私残留），L1 笔记仍保留，transcript_read 优雅降级
      fs.rmSync(sessFile, { force: true });
      expect(svc.forgetSession('sess-alpha')).toBe(true);

      const afterForgetSearch = (await svc.invokeTool(
        'session_search',
        { query: 'SQLITE_BUSY 锁表' },
        scope
      )) as { hits: unknown[] };
      expect(afterForgetSearch.hits).toEqual([]);

      const afterForgetFtsCount = (
        store.db
          .prepare('SELECT count(*) AS c FROM session_turns WHERE session_id = ?')
          .get('sess-alpha') as { c: number }
      ).c;
      expect(afterForgetFtsCount).toBe(0);
      const afterForgetFtsRowCount = (
        store.db
          .prepare(
            `SELECT count(*) AS c FROM session_turns_fts
             WHERE rowid IN (SELECT id FROM session_turns WHERE session_id = ?)`
          )
          .get('sess-alpha') as { c: number }
      ).c;
      expect(afterForgetFtsRowCount).toBe(0);

      const afterForgetRead = (await svc.invokeTool(
        'transcript_read',
        { sessionId: 'sess-alpha' },
        scope
      )) as { found: boolean; reason?: string };
      expect(afterForgetRead).toEqual({
        found: false,
        sessionId: 'sess-alpha',
        reason: 'session_deleted',
      });

      const docStillThere = (await svc.invokeTool(
        'read',
        { path: 'decisions/sqlite-wal.md' },
        scope
      )) as { found: boolean };
      expect(docStillThere.found).toBe(true);
    } finally {
      svc.close();
    }
  });

  it('隐身会话在 session_search / transcript_list / transcript_read 里都不可见，按 id 或 jsonl 路径都能排除', async () => {
    const root = makeTempDir('enso-memv2-hidden-');
    const memRoot = path.join(root, 'memory');
    const sessionsDir = path.join(root, 'sessions');
    const seed = (id: string, text: string) => {
      const file = path.join(sessionsDir, `${id}.jsonl`);
      writeJsonl(
        file,
        [
          {
            id: `${id}-u1`,
            type: 'message',
            timestamp: '2026-11-25T10:00:00Z',
            message: { role: 'user', content: text },
          },
        ],
        '2026-11-25T10:01:00Z'
      );
      return file;
    };
    const hiddenFile = seed('sess-hidden', '隐身里聊过 ZEBRA_TOKEN 的部署细节');
    seed('sess-visible', '公开会话也聊过 ZEBRA_TOKEN 的发布流程');
    let hidden: ReadonlySet<string> = new Set();
    const svc = new MemoryV2Service({
      memoryRoot: () => memRoot,
      sessionsDir: () => sessionsDir,
      llmResolver: async () => null,
      transcriptReader: async () => [],
      onChanged: () => {},
      isAutoDreamEnabled: () => false,
      memoryHiddenSessionKeys: () => hidden,
    });
    const scope = { projectId: 'alpha' };
    const visibleIds = async () => {
      const search = (await svc.invokeTool('session_search', { query: 'ZEBRA_TOKEN' }, scope)) as {
        hits: { sessionId: string }[];
      };
      const list = (await svc.invokeTool('transcript_list', {}, scope)) as {
        sessions: { sessionId: string }[];
      };
      const read = (await svc.invokeTool(
        'transcript_read',
        { sessionId: 'sess-hidden' },
        scope
      )) as { found: boolean };
      return {
        search: [...new Set(search.hits.map((hit) => hit.sessionId))].sort(),
        list: list.sessions.map((session) => session.sessionId).sort(),
        hiddenReadable: read.found,
      };
    };

    try {
      const insert = svc.getStore().db.prepare(
        `INSERT INTO session_cursors (session_id, space_id, session_file, stage1_status, rollout_summary, updated_at)
           VALUES (?, 'proj:alpha', ?, 'done', NULL, '2026-11-25T10:05:00Z')`
      );
      insert.run('sess-hidden', hiddenFile);
      insert.run('sess-visible', path.join(sessionsDir, 'sess-visible.jsonl'));

      const everything = {
        search: ['sess-hidden', 'sess-visible'],
        list: ['sess-hidden', 'sess-visible'],
        hiddenReadable: true,
      };
      const withoutHidden = {
        search: ['sess-visible'],
        list: ['sess-visible'],
        hiddenReadable: false,
      };

      expect(await visibleIds()).toEqual(everything);
      hidden = new Set(['sess-hidden']);
      expect(await visibleIds()).toEqual(withoutHidden);
      // 换代后的旧 jsonl：session_cursors 里登记的 id 与会话 id 不同，按路径也要排除
      hidden = new Set([hiddenFile]);
      expect(await visibleIds()).toEqual(withoutHidden);
      // 取消隐身：同一服务立刻恢复可见
      hidden = new Set();
      expect(await visibleIds()).toEqual(everything);
    } finally {
      svc.close();
    }
  });

  it('does not silently promote observed docs to user_stated on agent memory_write upsert', async () => {
    const root = makeTempDir('enso-memv2-source-');
    const userMessage = '用户明确要求：严禁自动提交。';
    const svc = new MemoryV2Service({
      memoryRoot: () => path.join(root, 'memory'),
      sessionsDir: () => path.join(root, 'sessions'),
      llmResolver: async () => null,
      transcriptReader: async () => [{ role: 'user', text: userMessage }],
      sessionFilesResolver: (sessionId) =>
        sessionId === 'sess-source' ? [path.join(root, 'sessions', 'sess-source.jsonl')] : [],
      onChanged: () => {},
      isAutoDreamEnabled: () => false,
    });

    try {
      const store = svc.getStore();
      const scope = { projectId: 'alpha', sessionId: 'sess-source' };

      // 1. 已有 observed 文档：agent 无 source 参数 upsert 后必须保持 observed
      store.writeDoc({
        spaceId: 'proj:alpha',
        relPath: 'architecture/images.md',
        title: 'Tool Result Images',
        abstract: '旧观察记录',
        body: '旧观察正文',
        source: 'observed',
      });
      const updated = (await svc.invokeTool(
        'write',
        {
          path: 'architecture/images.md',
          title: 'Tool Result Images',
          content: '补充的新观察正文',
        },
        scope
      )) as { status: string; source: string };
      expect(updated.status).toBe('updated');
      expect(updated.source).toBe('observed');

      // 2. agent 新建笔记未传 source：默认 observed（不能一出生就升权为 user_stated）
      const created = (await svc.invokeTool(
        'write',
        {
          path: 'experiences/new-lesson.md',
          title: '排查教训',
          content: 'Agent 自行总结的排查教训',
        },
        scope
      )) as { status: string; source: string };
      expect(created.status).toBe('created');
      expect(created.source).toBe('observed');

      // 3. 显式传 source="user_stated" 才写入高权威
      const explicit = (await svc.invokeTool(
        'write',
        {
          path: 'preferences/style.md',
          title: '代码风格',
          content: '用户明确要求：严禁自动提交。',
          source: 'user_stated',
          quote: userMessage,
        },
        scope
      )) as { status: string; source: string };
      expect(explicit.source).toBe('user_stated');

      // 4. observed 写入试图覆写已有 user_stated：触发高权威护栏，不直接覆盖
      const contested = (await svc.invokeTool(
        'write',
        {
          path: 'preferences/style.md',
          title: '代码风格',
          content: '每次改完自动提交。',
          source: 'observed',
        },
        scope
      )) as { status: string; source: string; conflictExposed?: boolean };
      expect(contested.source).toBe('user_stated');
      expect(contested.conflictExposed).toBe(true);
      const after = (await svc.invokeTool('read', { path: 'preferences/style.md' }, scope)) as {
        content: string;
      };
      expect(after.content).toContain('用户明确要求：严禁自动提交。');
      expect(after.content).toContain('## Pending Conflict');
    } finally {
      svc.close();
    }
  });

  it('FTS5 path keeps the recall of the in-memory scan for ASCII glued to CJK and ASCII substrings', async () => {
    const dir = makeTempDir();
    writeJsonl(path.join(dir, 'mixed.jsonl'), [
      {
        id: 'glued',
        type: 'message',
        timestamp: '2026-11-25T10:00:00Z',
        message: { role: 'user', content: '帮我用pnpm跑一下测试' },
      },
      {
        id: 'infix',
        type: 'message',
        timestamp: '2026-11-25T10:01:00Z',
        message: { role: 'assistant', content: 'WebSocket auto-reconnecting handler fixed' },
      },
      {
        id: 'camel',
        type: 'message',
        timestamp: '2026-11-25T10:02:00Z',
        message: { role: 'assistant', content: '改了memoryDispatchRecallEnabled的默认值' },
      },
      {
        id: 'spaced',
        type: 'message',
        timestamp: '2026-11-25T10:03:00Z',
        message: { role: 'assistant', content: 'Run pnpm install first' },
      },
    ]);
    const db = openMemoryV2IndexDb(path.join(dir, 'index.db'));
    try {
      for (const [query, entryIds] of [
        // 有一条空格分隔的命中时也不能漏掉中英粘连的那条
        ['pnpm', ['glued', 'spaced']],
        ['PNPM 测试', ['glued']],
        ['socket connect', ['infix']],
        ['recall', ['camel']],
      ] as const) {
        const hits = await searchHits({ sessionsDir: dir, query, db });
        expect(
          hits.map((h) => h.entryId),
          query
        ).toEqual(expect.arrayContaining([...entryIds]));
      }
      expect(await searchHits({ sessionsDir: dir, query: 'Kepler exoplanet', db })).toEqual([]);
    } finally {
      db.close();
    }
  });

  it('strips base64 data URIs, inline SVGs, and >=64-char hex/base64/JWT blobs in buildFtsSearchTokens while keeping paths and text', () => {
    const dataUri = `data:image/png;base64,${'iVBORw0KGgoAAAANSUhEUgAA'.repeat(6)}`;
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M1 1 L20 20"/></svg>';
    const sha256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
    const jwt =
      'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkpvaG4gRG9lIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';
    const sriHash = `sha512-${'AbCdEf0123456789+/'.repeat(5)}==`;
    const filePath = '/Users/j3n5en/project/enso-code/src/main/services/memoryV2/sessionSearch.ts';

    const tokens = buildFtsSearchTokens(
      `排查图片渲染失败 ${dataUri} 图标 ${svg} 校验和 ${sha256} token ${jwt} lock ${sriHash} 路径 ${filePath}`
    );

    expect(tokens).not.toContain('iVBORw0KGgo');
    expect(tokens).not.toContain('viewBox');
    expect(tokens).not.toContain('<svg');
    expect(tokens).not.toContain(sha256);
    expect(tokens).not.toContain('eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9');
    expect(tokens).not.toContain('AbCdEf0123456789');
    expect(tokens).toContain('排查');
    expect(tokens).toContain('图片渲染失败');
    expect(tokens).toContain(filePath);
  });

  it('keeps long but readable identifiers, branch names and paths searchable while stripping random blobs', () => {
    const readable = [
      'test_session_search_returns_hits_when_query_has_identifier_tokens_v2',
      'SessionSearchPanelIdentifierTokenizerDiversifiedRerankingHelperV2Impl',
      'ENSO_MEMORY_V2_SESSION_SEARCH_USERDATA_DIRECTORY_OVERRIDE_FOR_TESTS_ONLY',
      'feat-Identifier-Tokenizer-Diversified-Reranking-For-Memory-V2-Session2',
      'src/renderer/SessionSearchPanel2/IdentifierTokenizerDiversifiedRerank.tsx',
    ];
    const randomBlob =
      'eo9StU_xoya6HMht4syXuysMuCanNC_4wc89iA40_6tEIOOeD-fOmqOp2QtDDkSkEPV88ebq8sIcpEPIGbK7jI';

    const tokens = buildFtsSearchTokens(`讨论 ${readable.join(' 和 ')} 以及 ${randomBlob}`);

    for (const value of readable) {
      expect(tokens).toContain(value);
    }
    expect(tokens).not.toContain(randomBlob);
  });

  it('ranks rare error code in a short turn above generic words in a long turn via FTS5 bm25()', async () => {
    const dir = makeTempDir();
    // Seed background turns containing "timeout" so "timeout" has low IDF while "ECONNRESET_9472" is rare
    const bgEntries: Record<string, unknown>[] = [];
    for (let i = 0; i < 12; i++) {
      bgEntries.push({
        id: `bg-${i}`,
        type: 'message',
        timestamp: `2026-11-20T10:${String(i).padStart(2, '0')}:00Z`,
        message: {
          role: 'assistant',
          content: `Observed transient network timeout on worker pool iteration ${i} during health check.`,
        },
      });
    }
    writeJsonl(path.join(dir, 'bg-session.jsonl'), bgEntries);

    // Long turn with generic "timeout" repeated in verbose log (1/2 query term match, long doc)
    const longVerbose = `${'verbose diagnostic build output line '.repeat(40)} network timeout retry timeout`;
    writeJsonl(path.join(dir, 'long-generic.jsonl'), [
      {
        id: 'long-generic-hit',
        type: 'message',
        timestamp: '2026-11-25T10:00:00Z',
        message: { role: 'assistant', content: longVerbose },
      },
    ]);

    // Short turn with the rare error code (1/2 query term match, short doc, high IDF)
    writeJsonl(path.join(dir, 'rare-short.jsonl'), [
      {
        id: 'rare-short-hit',
        type: 'message',
        timestamp: '2026-11-25T10:05:00Z',
        message: { role: 'assistant', content: 'Upstream socket failed with ECONNRESET_9472.' },
      },
    ]);

    const db = openMemoryV2IndexDb(path.join(dir, 'index.db'));
    try {
      const hits = await searchHits({
        sessionsDir: dir,
        query: 'ECONNRESET_9472 timeout',
        db,
        limit: 5,
      });
      expect(hits.length).toBeGreaterThanOrEqual(2);
      expect(hits[0].entryId).toBe('rare-short-hit');
    } finally {
      db.close();
    }
  });

  it('prevents a single noisy session from monopolizing Top-K via session-level Round-Robin interleaving', async () => {
    const dir = makeTempDir();
    // Noisy session with 6 distinct user turns matching the query
    const noisyEntries: Record<string, unknown>[] = [
      {
        id: 'noisy-0',
        type: 'message',
        timestamp: '2026-11-25T10:00:00Z',
        message: { role: 'user', content: 'wal checkpoint latency spike on ledger table' },
      },
      {
        id: 'noisy-1',
        type: 'message',
        timestamp: '2026-11-25T10:01:00Z',
        message: { role: 'user', content: 'wal checkpoint frame count grew during vacuum' },
      },
      {
        id: 'noisy-2',
        type: 'message',
        timestamp: '2026-11-25T10:02:00Z',
        message: { role: 'user', content: 'wal checkpoint autocheckpoint threshold tuning' },
      },
      {
        id: 'noisy-3',
        type: 'message',
        timestamp: '2026-11-25T10:03:00Z',
        message: { role: 'user', content: 'wal checkpoint passive vs truncate mode benchmark' },
      },
      {
        id: 'noisy-4',
        type: 'message',
        timestamp: '2026-11-25T10:04:00Z',
        message: { role: 'user', content: 'wal checkpoint reader snapshot blocking writer' },
      },
      {
        id: 'noisy-5',
        type: 'message',
        timestamp: '2026-11-25T10:05:00Z',
        message: { role: 'user', content: 'wal checkpoint disk fsync stall investigation' },
      },
    ];
    writeJsonl(path.join(dir, 'noisy-session.jsonl'), noisyEntries);
    writeJsonl(path.join(dir, 'session-b.jsonl'), [
      {
        id: 'b-0',
        type: 'message',
        timestamp: '2026-11-25T11:00:00Z',
        message: {
          role: 'assistant',
          content: 'Adjusted wal checkpoint pragma after electron crash recovery.',
        },
      },
    ]);
    writeJsonl(path.join(dir, 'session-c.jsonl'), [
      {
        id: 'c-0',
        type: 'message',
        timestamp: '2026-11-25T12:00:00Z',
        message: {
          role: 'assistant',
          content: 'Scheduled background wal checkpoint on idle timer.',
        },
      },
    ]);

    const db = openMemoryV2IndexDb(path.join(dir, 'index.db'));
    try {
      const hits = await searchHits({
        sessionsDir: dir,
        query: 'wal checkpoint',
        db,
        limit: 4,
      });
      expect(hits).toHaveLength(4);
      const noisyCount = hits.filter((h) => h.sessionId === 'noisy-session').length;
      const distinctSessions = new Set(hits.map((h) => h.sessionId));
      expect(noisyCount).toBeLessThanOrEqual(2);
      expect(distinctSessions.has('session-b')).toBe(true);
      expect(distinctSessions.has('session-c')).toBe(true);

      // When explicitly filtering to noisy-session, single-session cap does not apply
      const singleSessionHits = await searchHits({
        sessionsDir: dir,
        query: 'wal checkpoint',
        db,
        sessionId: 'noisy-session',
        limit: 4,
      });
      expect(singleSessionHits).toHaveLength(4);
      expect(singleSessionHits.every((h) => h.sessionId === 'noisy-session')).toBe(true);
    } finally {
      db.close();
    }
  });

  it('demotes near-duplicate turns via incremental Cholesky DPP diversification while keeping #1 top hit first', async () => {
    const dir = makeTempDir();
    const sharedTrace =
      'TypeError: Cannot read properties of undefined reading dispatchEvent at RendererBridge.handleFrame (bridge.ts:142) at IpcRouter.invoke (router.ts:88) at preload.ts:51';
    writeJsonl(path.join(dir, 'dpp-session.jsonl'), [
      {
        id: 'dup-top',
        type: 'message',
        timestamp: '2026-11-25T10:00:00Z',
        message: {
          role: 'user',
          content: `${sharedTrace} dispatchEvent crash attempt 1`,
        },
      },
      {
        id: 'dup-near',
        type: 'message',
        timestamp: '2026-11-25T10:01:00Z',
        message: {
          role: 'user',
          content: `${sharedTrace} dispatchEvent crash attempt 2`,
        },
      },
      {
        id: 'distinct-root-cause',
        type: 'message',
        timestamp: '2026-11-25T10:02:00Z',
        message: {
          role: 'assistant',
          content:
            'Fixed dispatchEvent regression by validating window lifecycle before mounting preload listener.',
        },
      },
    ]);

    const db = openMemoryV2IndexDb(path.join(dir, 'index.db'));
    try {
      const hits = await searchHits({
        sessionsDir: dir,
        query: 'dispatchEvent',
        db,
        limit: 3,
      });
      expect(hits).toHaveLength(3);
      // #1 is one of the top-scored user turns; #2 must be the distinct assistant root-cause fix, demoting the near-duplicate to #3
      expect(['dup-top', 'dup-near']).toContain(hits[0].entryId);
      expect(hits[1].entryId).toBe('distinct-root-cause');
      expect(['dup-top', 'dup-near']).toContain(hits[2].entryId);
    } finally {
      db.close();
    }
  });
});

describe('sessionSearch: 会话原文落索引前脱敏', () => {
  // 运行时拼出的假凭据，形状与真实 key/token 一致，能命中 redactSecrets 的前缀规则
  const fakeApiKey = ['sk', 'proj', 'FAKEonlyForTest0123456789abcdef'].join('-');
  const fakeGithubToken = `ghp_${'Fk7q'.repeat(9)}`;
  const secrets = [fakeApiKey, fakeGithubToken];

  function writeSecretTranscript(dir: string): void {
    writeJsonl(path.join(dir, 'leaky.jsonl'), [
      {
        id: 'u1',
        type: 'message',
        timestamp: '2026-12-01T10:00:00Z',
        message: {
          role: 'user',
          content: `deploy 脚本里用的 OpenAI key 是 ${fakeApiKey}，记一下`,
        },
      },
      {
        id: 'a1',
        type: 'message',
        timestamp: '2026-12-01T10:01:00Z',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: `deploy 前先 export GITHUB_TOKEN=${fakeGithubToken}` }],
        },
      },
    ]);
  }

  function expectNoSecret(texts: readonly string[]): void {
    for (const t of texts) {
      for (const s of secrets) {
        expect(t.toLowerCase()).not.toContain(s.toLowerCase());
      }
    }
  }

  function indexedTurns(db: ReturnType<typeof openMemoryV2IndexDb>): string[] {
    const rows = db.prepare('SELECT text FROM session_turns').all() as {
      text: string;
    }[];
    return rows.map((r) => r.text);
  }

  it('FTS 索引库、检索片段与原文窗口都不出现密钥原文，正文仍可检索', async () => {
    const dir = makeTempDir();
    writeSecretTranscript(dir);
    const dbPath = path.join(dir, 'index.db');
    const db = openMemoryV2IndexDb(dbPath);
    try {
      const ftsHits = await searchHits({ sessionsDir: dir, query: 'deploy', db });
      expect(ftsHits.map((h) => h.entryId).sort()).toEqual(['a1', 'u1']);
      expectNoSecret(ftsHits.map((h) => h.snippet));

      const turns = indexedTurns(db);
      expect(turns.length).toBeGreaterThan(0);
      expectNoSecret(turns);
    } finally {
      db.close();
    }
    expectNoSecret([fs.readFileSync(dbPath).toString('latin1')]);

    const scanHits = await searchHits({ sessionsDir: dir, query: 'deploy' });
    expect(scanHits.map((h) => h.entryId).sort()).toEqual(['a1', 'u1']);
    expectNoSecret(scanHits.map((h) => h.snippet));

    const read = await readSessionTranscriptWindow({
      sessionsDir: dir,
      allowedFiles: [
        { sessionId: 'leaky', projectId: null, filePath: path.join(dir, 'leaky.jsonl') },
      ],
      sessionId: 'leaky',
    });
    expect(read.found).toBe(true);
    expectNoSecret(read.found ? read.turns.map((t) => t.text) : []);
  });

  it('升级时清掉旧版本留下的未脱敏会话索引，重复打开幂等，之后按脱敏原文重建', async () => {
    const dir = makeTempDir();
    writeSecretTranscript(dir);
    const dbPath = path.join(dir, 'index.db');

    // 模拟旧版本写下的未脱敏索引行，并把库标回上一个 schema 版本
    const legacy = openMemoryV2IndexDb(dbPath);
    const leakyText = `deploy 脚本里用的 OpenAI key 是 ${fakeApiKey}`;
    legacy
      .prepare(
        `INSERT INTO session_fts_files (session_id, space_id, file_path, mtime_ms, size)
         VALUES (?, 'global', ?, ?, ?)`
      )
      .run('leaky', path.join(dir, 'leaky.jsonl'), 1, 1);
    const legacyTurn = legacy
      .prepare(
        `INSERT INTO session_turns (session_id, space_id, entry_id, seq, role, ts, text)
         VALUES ('leaky', 'global', 'u1', 0, 'user', '2026-12-01T10:00:00Z', ?)`
      )
      .run(leakyText);
    legacy
      .prepare('INSERT INTO session_turns_fts (rowid, search_tokens) VALUES (?, ?)')
      .run(legacyTurn.lastInsertRowid, leakyText);
    // v9 是会话索引尚未脱敏的最后一个 schema 版本
    legacy.pragma('user_version = 9');
    legacy.close();

    const upgraded = openMemoryV2IndexDb(dbPath);
    try {
      expect(indexedTurns(upgraded)).toEqual([]);
      const hits = await searchHits({ sessionsDir: dir, query: 'deploy', db: upgraded });
      expect(hits.map((h) => h.entryId).sort()).toEqual(['a1', 'u1']);
      expectNoSecret(hits.map((h) => h.snippet));
      expectNoSecret(indexedTurns(upgraded));
    } finally {
      upgraded.close();
    }
    // 被删掉的旧行不能以空闲页的形式留在库文件里
    expectNoSecret([fs.readFileSync(dbPath).toString('latin1')]);

    // 已升级的库再次打开不再清空：重建好的索引原样保留
    const reopened = openMemoryV2IndexDb(dbPath);
    try {
      expect(indexedTurns(reopened).length).toBeGreaterThan(0);
      expectNoSecret(indexedTurns(reopened));
      // 模拟迁移提交前崩溃留下的 v9 标记：重跑迁移照样收敛，索引可再次重建
      reopened.pragma('user_version = 9');
    } finally {
      reopened.close();
    }
    const rerun = openMemoryV2IndexDb(dbPath);
    try {
      expect(indexedTurns(rerun)).toEqual([]);
      const hits = await searchHits({ sessionsDir: dir, query: 'deploy', db: rerun });
      expect(hits.map((h) => h.entryId).sort()).toEqual(['a1', 'u1']);
      expectNoSecret(indexedTurns(rerun));
    } finally {
      rerun.close();
    }
  });

  it('真实 v11 旧库升级到 v12 后重建会话 FTS，旧行清空且搜索正确', async () => {
    const dir = makeTempDir();
    const file = path.join(dir, 'legacy.jsonl');
    writeJsonl(file, [
      {
        id: 'u1',
        type: 'message',
        timestamp: '2026-12-01T10:00:00Z',
        message: { role: 'user', content: 'legacy upgrade needle' },
      },
    ]);
    const dbPath = path.join(dir, 'index.db');
    const legacy = new Database(dbPath);
    legacy.exec(`
      CREATE TABLE session_cursors (
        session_id TEXT PRIMARY KEY,
        space_id TEXT NOT NULL,
        session_file TEXT NOT NULL,
        last_entry_id TEXT,
        processed_entry_id TEXT,
        stage1_status TEXT NOT NULL DEFAULT 'pending',
        rollout_summary TEXT,
        raw_memory TEXT,
        consumed_in_s2 INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE session_fts_files (
        session_id TEXT PRIMARY KEY,
        space_id TEXT NOT NULL,
        file_path TEXT NOT NULL,
        mtime_ms REAL NOT NULL,
        size INTEGER NOT NULL
      );
      CREATE INDEX session_fts_files_space ON session_fts_files (space_id);
      CREATE VIRTUAL TABLE session_turns_fts USING fts5(
        session_id UNINDEXED, space_id UNINDEXED, entry_id UNINDEXED,
        seq UNINDEXED, role UNINDEXED, ts UNINDEXED, text UNINDEXED,
        search_tokens, tokenize='unicode61'
      );
      INSERT INTO session_cursors (session_id, space_id, session_file, stage1_status, updated_at)
        VALUES ('legacy', 'proj:p1', '${file}', 'done', '2026-12-01T10:05:00Z');
      INSERT INTO session_fts_files (session_id, space_id, file_path, mtime_ms, size)
        VALUES ('legacy', 'proj:p1', '${file}', 1, 1);
      INSERT INTO session_turns_fts
        (session_id, space_id, entry_id, seq, role, ts, text, search_tokens)
        VALUES ('legacy', 'proj:p1', 'old', 0, 'user', '', 'old', 'oldneedle');
      PRAGMA user_version = 11;
    `);
    legacy.close();

    const db = openMemoryV2IndexDb(dbPath);
    try {
      expect(db.pragma('user_version', { simple: true })).toBe(12);
      const cols = (
        db.prepare('PRAGMA table_info(session_fts_files)').all() as { name: string }[]
      ).map((col) => col.name);
      expect(cols).toContain('indexed_offset');
      expect(
        (db.prepare('SELECT count(*) AS c FROM session_fts_files').get() as { c: number }).c
      ).toBe(0);
      expect(
        (
          db
            .prepare(
              `SELECT count(*) AS c FROM session_turns_fts WHERE session_turns_fts MATCH 'oldneedle'`
            )
            .get() as { c: number }
        ).c
      ).toBe(0);

      const result = await searchSessionTranscripts({
        sessionsDir: dir,
        query: 'upgrade needle',
        allowedFiles: [
          { sessionId: 'legacy', projectId: 'p1', spaceId: 'proj:p1', filePath: file },
        ],
        db,
        indexWaitMs: 5000,
      });
      expect(result.hits.map((hit) => hit.entryId)).toEqual(['u1']);
    } finally {
      db.close();
    }
  });
});

describe('readSessionTranscriptWindow 工具调用恢复与 includeTools 展开', () => {
  const fakeApiKey = ['sk', 'proj', 'ToolRecoverySecret9876543210'].join('-');
  const fakeGithubToken = ['ghp', 'ToolOutputSecret0123456789abcdef'].join('_');

  it('按 toolCallId 直接从 .jsonl 恢复清理/压缩前的原始工具调用与输出，并对入参和输出脱敏', async () => {
    const dir = makeTempDir();
    const f1 = path.join(dir, 'sess-tools.jsonl');
    writeJsonl(f1, [
      {
        id: 'u1',
        type: 'message',
        timestamp: '2026-12-10T10:00:00Z',
        message: { role: 'user', content: 'Deploy the release build' },
      },
      {
        id: 'a1',
        type: 'message',
        timestamp: '2026-12-10T10:00:05Z',
        message: {
          role: 'assistant',
          content: [
            { type: 'text', text: 'Running deploy script now.' },
            {
              type: 'toolCall',
              id: 'call_deploy_1',
              name: 'bash',
              arguments: {
                command: `OPENAI_API_KEY=${fakeApiKey} ./deploy.sh --env staging`,
              },
            },
          ],
        },
      },
      {
        id: 'tr1',
        type: 'message',
        timestamp: '2026-12-10T10:00:08Z',
        message: {
          role: 'toolResult',
          toolCallId: 'call_deploy_1',
          toolName: 'bash',
          isError: false,
          content: [
            {
              type: 'text',
              text: `<long_term_memory>injected</long_term_memory>Deploy OK: commit abc1234 GITHUB_TOKEN=${fakeGithubToken}`,
            },
            {
              type: 'image',
              mimeType: 'image/png',
              data: 'AAAA_RAW_BASE64_SHOULD_NOT_LEAK',
            },
          ],
        },
      },
      // 模拟 microcompact 事后落盘的 context_edit 占位与后续 compaction：不能覆盖原始输出恢复
      {
        id: 'ce1',
        type: 'context_edit',
        targetId: 'tr1',
        replacement: {
          content: [
            {
              type: 'text',
              text: '[Tool output cleared (call_id: call_deploy_1); this call already ran and may have changed things — do not re-run it just to recover this output. Use transcript_read with toolCallId="call_deploy_1" to recover original output if needed.]',
            },
          ],
        },
      },
      {
        id: 'cmp1',
        type: 'compaction',
        summary: 'Compacted earlier deploy turn.',
      },
      {
        id: 'a2',
        type: 'message',
        timestamp: '2026-12-10T10:01:00Z',
        message: { role: 'assistant', content: 'Deployment succeeded on staging.' },
      },
    ]);

    const allowed = [{ sessionId: 'sess-tools', projectId: 'proj-1', filePath: f1 }];

    // 1. 按 sessionId + toolCallId 精确恢复（绕过 context_edit，完整保留工具名、入参、原始输出并脱敏）
    const recovered = await readSessionTranscriptWindow({
      sessionsDir: dir,
      allowedFiles: allowed,
      sessionId: 'sess-tools',
      toolCallId: 'call_deploy_1',
    });
    expect(recovered.found).toBe(true);
    if (recovered.found) {
      expect(recovered.sessionId).toBe('sess-tools');
      expect(recovered.projectId).toBe('proj-1');
      expect(recovered.toolCall.toolCallId).toBe('call_deploy_1');
      expect(recovered.toolCall.toolName).toBe('bash');
      expect(recovered.toolCall.hasResult).toBe(true);
      expect(recovered.toolCall.callEntryId).toBe('a1');
      expect(recovered.toolCall.resultEntryId).toBe('tr1');
      expect(recovered.toolCall.arguments).toContain('./deploy.sh --env staging');
      expect(recovered.toolCall.arguments).not.toContain(fakeApiKey);
      expect(recovered.toolCall.output).toContain('Deploy OK: commit abc1234');
      expect(recovered.toolCall.output).toContain('[image: image/png]');
      expect(recovered.toolCall.output).not.toContain(fakeGithubToken);
      expect(recovered.toolCall.output).not.toContain('<long_term_memory>');
      expect(recovered.toolCall.output).not.toContain('AAAA_RAW_BASE64_SHOULD_NOT_LEAK');
      expect(recovered.toolCall.truncated).toBe(false);
      expect(recovered.toolCall.nextOffset).toBeNull();
    }

    // 2. 省略 sessionId 时按 allowedFiles 检索命中同一调用
    const withoutSessionId = await readSessionTranscriptWindow({
      sessionsDir: dir,
      allowedFiles: allowed,
      toolCallId: 'call_deploy_1',
    });
    expect(withoutSessionId.found).toBe(true);
    if (withoutSessionId.found) {
      expect(withoutSessionId.sessionId).toBe('sess-tools');
      expect(withoutSessionId.toolCall.toolName).toBe('bash');
    }

    // 3. 默认 transcript_read（不传 includeTools/toolCallId）与 session_search 行为保持不变：不含 toolResult
    const defaultRead = await readSessionTranscriptWindow({
      sessionsDir: dir,
      allowedFiles: allowed,
      sessionId: 'sess-tools',
    });
    expect(defaultRead.found).toBe(true);
    if (defaultRead.found) {
      expect(defaultRead.turns.map((t) => t.entryId)).toEqual(['u1', 'a1', 'a2']);
      expect(defaultRead.turns.every((t) => t.role === 'user' || t.role === 'assistant')).toBe(
        true
      );
    }

    const searchRes = await searchSessionTranscripts({
      sessionsDir: dir,
      allowedFiles: allowed,
      query: 'abc1234',
    });
    expect(searchRes.hits).toEqual([]);
  });

  it('toolCallId 超大输出支持 offset 分页与总字符上限，且不切裂 UTF-16 代理对', async () => {
    const dir = makeTempDir();
    const f1 = path.join(dir, 'sess-big-tool.jsonl');
    const largeOutput = `${'A'.repeat(40)}😀${'B'.repeat(40)}TAIL_MARKER`;
    writeJsonl(f1, [
      {
        id: 'a1',
        type: 'message',
        message: {
          role: 'assistant',
          content: [
            { type: 'toolCall', id: 'call_big', name: 'read', arguments: { path: 'x.log' } },
          ],
        },
      },
      {
        id: 'tr1',
        type: 'message',
        message: {
          role: 'toolResult',
          toolCallId: 'call_big',
          toolName: 'read',
          isError: true,
          content: [{ type: 'text', text: largeOutput }],
        },
      },
    ]);

    const allowed = [{ sessionId: 'sess-big-tool', projectId: null, filePath: f1 }];
    let offset = 0;
    let reconstructed = '';
    let pages = 0;

    while (pages < 10) {
      const page = await readSessionTranscriptWindow({
        sessionsDir: dir,
        allowedFiles: allowed,
        sessionId: 'sess-big-tool',
        toolCallId: 'call_big',
        offset,
        maxTotalChars: 41,
      });
      expect(page.found).toBe(true);
      if (!page.found) break;
      expect(page.toolCall.isError).toBe(true);
      expect(page.toolCall.totalOutputChars).toBe(largeOutput.length);
      expect(page.toolCall.output.length).toBeLessThanOrEqual(41);
      // 确认没有出现孤立代理项
      expect(page.toolCall.output).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
      expect(page.toolCall.output).not.toMatch(/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
      reconstructed += page.toolCall.output;
      pages += 1;
      if (!page.toolCall.truncated) {
        expect(page.toolCall.nextOffset).toBeNull();
        break;
      }
      expect(page.toolCall.nextOffset).toBeGreaterThan(offset);
      offset = page.toolCall.nextOffset!;
    }

    expect(pages).toBeGreaterThan(1);
    expect(reconstructed).toBe(largeOutput);
  });

  it('toolCallId 严格守住空间/隐身隔离、路径边界，并优雅处理未命中与无结果调用', async () => {
    const dir = makeTempDir();
    const visibleFile = path.join(dir, 'visible.jsonl');
    const hiddenFile = path.join(dir, 'incognito.jsonl');
    const outsideDir = makeTempDir('enso-outside-');
    const outsideFile = path.join(outsideDir, 'escape.jsonl');

    writeJsonl(visibleFile, [
      {
        id: 'a1',
        type: 'message',
        message: {
          role: 'assistant',
          content: [
            { type: 'toolCall', id: 'call_pending', name: 'bash', arguments: { cmd: 'ls' } },
          ],
        },
      },
    ]);
    writeJsonl(hiddenFile, [
      {
        id: 'a-hidden',
        type: 'message',
        message: {
          role: 'assistant',
          content: [
            { type: 'toolCall', id: 'call_secret', name: 'bash', arguments: { cmd: 'id' } },
          ],
        },
      },
      {
        id: 'tr-hidden',
        type: 'message',
        message: {
          role: 'toolResult',
          toolCallId: 'call_secret',
          toolName: 'bash',
          content: [{ type: 'text', text: 'incognito output' }],
        },
      },
    ]);
    writeJsonl(outsideFile, [
      {
        id: 'tr-outside',
        type: 'message',
        message: {
          role: 'toolResult',
          toolCallId: 'call_outside',
          toolName: 'read',
          content: [{ type: 'text', text: 'outside sessionsDir' }],
        },
      },
    ]);

    const allowed = [
      { sessionId: 'visible', projectId: 'p1', filePath: visibleFile },
      { sessionId: 'escape', projectId: 'p1', filePath: outsideFile },
    ];

    // 隐身/跨空间会话（不在 allowedFiles 中）：指定 sessionId 与省略 sessionId 都不可读
    expect(
      await readSessionTranscriptWindow({
        sessionsDir: dir,
        allowedFiles: allowed,
        sessionId: 'incognito',
        toolCallId: 'call_secret',
      })
    ).toEqual({ found: false, sessionId: 'incognito', reason: 'session_deleted' });

    expect(
      await readSessionTranscriptWindow({
        sessionsDir: dir,
        allowedFiles: allowed,
        toolCallId: 'call_secret',
      })
    ).toEqual({ found: false, sessionId: '', reason: 'tool_call_not_found' });

    // 目录外文件路径（即使混入 allowedFiles）被 sessionsDir 路径边界拒绝
    expect(
      await readSessionTranscriptWindow({
        sessionsDir: dir,
        allowedFiles: allowed,
        sessionId: 'escape',
        toolCallId: 'call_outside',
      })
    ).toEqual({ found: false, sessionId: 'escape', reason: 'session_deleted' });
    expect(
      await readSessionTranscriptWindow({
        sessionsDir: dir,
        allowedFiles: allowed,
        toolCallId: 'call_outside',
      })
    ).toEqual({ found: false, sessionId: '', reason: 'tool_call_not_found' });

    // 存在调用但尚无 toolResult：返回 hasResult: false 与调用入参
    const pending = await readSessionTranscriptWindow({
      sessionsDir: dir,
      allowedFiles: allowed,
      sessionId: 'visible',
      toolCallId: 'call_pending',
    });
    expect(pending.found).toBe(true);
    if (pending.found) {
      expect(pending.toolCall.hasResult).toBe(false);
      expect(pending.toolCall.output).toBe('');
      expect(pending.toolCall.arguments).toBe('{"cmd":"ls"}');
    }

    // 会话存在但找不到对应 toolCallId
    expect(
      await readSessionTranscriptWindow({
        sessionsDir: dir,
        allowedFiles: allowed,
        sessionId: 'visible',
        toolCallId: 'call_nonexistent',
      })
    ).toEqual({ found: false, sessionId: 'visible', reason: 'tool_call_not_found' });
  });

  it('多个会话有相同 toolCallId 时取发起会话自己的输出，而不是最近改过的会话', async () => {
    const dir = makeTempDir();
    const toolResult = (text: string) => [
      {
        id: 'r1',
        type: 'message',
        message: {
          role: 'toolResult',
          toolCallId: 'call_0',
          toolName: 'read',
          content: [{ type: 'text', text }],
        },
      },
    ];
    const mine = path.join(dir, 'mine.jsonl');
    const other = path.join(dir, 'other.jsonl');
    writeJsonl(mine, toolResult('MY OUTPUT'));
    writeJsonl(other, toolResult('OTHER SESSION OUTPUT'));
    fs.utimesSync(mine, new Date('2026-12-01'), new Date('2026-12-01'));
    fs.utimesSync(other, new Date('2026-12-20'), new Date('2026-12-20'));

    const svc = new MemoryV2Service({
      memoryRoot: () => path.join(dir, 'mem'),
      sessionsDir: () => dir,
      llmResolver: async () => null,
      transcriptReader: async () => [],
      onChanged: () => {},
      isAutoDreamEnabled: () => false,
    });
    try {
      for (const [sessionId, sessionFile] of [
        ['mine', mine],
        ['other', other],
      ])
        markSessionPendingDream(svc.getStore(), { sessionId, sessionFile, spaceId: 'proj:p1' });
      const res = await svc.invokeTool(
        'transcript_read',
        { toolCallId: 'call_0' },
        { projectId: 'p1', sessionId: 'mine' }
      );
      expect(res).toMatchObject({
        found: true,
        sessionId: 'mine',
        toolCall: { output: 'MY OUTPUT' },
      });
    } finally {
      svc.close();
    }
  });

  it('省略 sessionId 的 toolCallId 查找受读取预算约束，并说明没有查完', async () => {
    const dir = makeTempDir();
    const allowedFiles = ['new', 'old'].map((sessionId, i) => {
      const filePath = path.join(dir, `${sessionId}.jsonl`);
      writeJsonl(filePath, [
        {
          id: 'r1',
          type: 'message',
          message: {
            role: 'toolResult',
            toolCallId: `call_${sessionId}`,
            content: [{ type: 'text', text: sessionId }],
          },
        },
      ]);
      const at = new Date(Date.UTC(2026, 11, 20 - i));
      fs.utimesSync(filePath, at, at);
      return { sessionId, projectId: 'p1', filePath };
    });
    const read = (toolCallId: string) =>
      readSessionTranscriptWindow({
        sessionsDir: dir,
        allowedFiles,
        toolCallId,
        budget: { maxBytes: 1 },
      });
    expect(await read('call_new')).toMatchObject({ found: true, sessionId: 'new' });
    expect(await read('call_old')).toEqual({
      found: false,
      sessionId: '',
      reason: 'tool_call_not_found',
      truncated: true,
    });
  });

  it('includeTools: true 返回带工具调用摘要与脱敏 toolResult 的分页窗口，并遵守字符预算', async () => {
    const dir = makeTempDir();
    const f1 = path.join(dir, 'sess-with-tools.jsonl');
    writeJsonl(f1, [
      {
        id: 'u1',
        type: 'message',
        timestamp: '2026-12-10T11:00:00Z',
        message: { role: 'user', content: 'Check package version' },
      },
      {
        id: 'a1',
        type: 'message',
        timestamp: '2026-12-10T11:00:01Z',
        // 纯 toolCall、无正文文本的 assistant 回合在 includeTools: true 时必须保留
        message: {
          role: 'assistant',
          content: [
            {
              type: 'toolCall',
              id: 'call_read_pkg',
              name: 'read',
              arguments: { path: 'package.json', apiKey: fakeApiKey },
            },
          ],
        },
      },
      {
        id: 'tr1',
        type: 'message',
        timestamp: '2026-12-10T11:00:02Z',
        message: {
          role: 'toolResult',
          toolCallId: 'call_read_pkg',
          toolName: 'read',
          content: [{ type: 'text', text: `version=2.0.0 token=${fakeGithubToken}` }],
        },
      },
      {
        id: 'ce1',
        type: 'context_edit',
        targetId: 'tr1',
        replacement: { content: [{ type: 'text', text: 'cleared' }] },
      },
      {
        id: 'a2',
        type: 'message',
        timestamp: '2026-12-10T11:00:05Z',
        message: { role: 'assistant', content: 'Version is 2.0.0.' },
      },
    ]);

    const allowed = [{ sessionId: 'sess-with-tools', projectId: 'p1', filePath: f1 }];

    const page = await readSessionTranscriptWindow({
      sessionsDir: dir,
      allowedFiles: allowed,
      sessionId: 'sess-with-tools',
      includeTools: true,
      fromSeq: 0,
      limit: 10,
    });
    expect(page.found).toBe(true);
    if (page.found) {
      expect(page.totalTurns).toBe(4);
      expect(page.turns.map((t) => t.role)).toEqual([
        'user',
        'assistant',
        'toolResult',
        'assistant',
      ]);
      expect(page.turns[1].toolCalls).toHaveLength(1);
      expect(page.turns[1].toolCalls![0].toolCallId).toBe('call_read_pkg');
      expect(page.turns[1].toolCalls![0].toolName).toBe('read');
      expect(page.turns[1].toolCalls![0].arguments).not.toContain(fakeApiKey);
      expect(page.turns[2].toolCallId).toBe('call_read_pkg');
      expect(page.turns[2].toolName).toBe('read');
      expect(page.turns[2].text).toContain('version=2.0.0');
      expect(page.turns[2].text).not.toContain(fakeGithubToken);
    }

    // 默认模式仍跳过纯 toolCall 的 assistant 回合与 toolResult
    const withoutTools = await readSessionTranscriptWindow({
      sessionsDir: dir,
      allowedFiles: allowed,
      sessionId: 'sess-with-tools',
    });
    expect(withoutTools.found).toBe(true);
    if (withoutTools.found) {
      expect(withoutTools.turns.map((t) => t.entryId)).toEqual(['u1', 'a2']);
    }

    // 字符预算生效：超大 toolResult 被安全截断
    const bounded = await readSessionTranscriptWindow({
      sessionsDir: dir,
      allowedFiles: allowed,
      sessionId: 'sess-with-tools',
      includeTools: true,
      fromSeq: 0,
      limit: 10,
      maxTurnChars: 12,
      maxTotalChars: 40,
    });
    expect(bounded.found).toBe(true);
    if (bounded.found) {
      for (const t of bounded.turns) {
        expect(t.text.length).toBeLessThanOrEqual(12);
      }
    }
  });

  it('forwards toolCallId, offset, and includeTools through MemoryV2Service.invokeTool(transcript_read)', async () => {
    const root = makeTempDir('enso-memv2-tool-read-e2e-');
    const memRoot = path.join(root, 'memory');
    const sessionsDir = path.join(root, 'sessions');
    const sessFile = path.join(sessionsDir, 'sess-tools-e2e.jsonl');
    writeJsonl(
      sessFile,
      [
        {
          id: 'u1',
          type: 'message',
          timestamp: '2026-12-01T08:00:00Z',
          message: { role: 'user', content: 'run the check' },
        },
        {
          id: 'a1',
          type: 'message',
          timestamp: '2026-12-01T08:00:02Z',
          message: {
            role: 'assistant',
            content: [
              {
                type: 'toolCall',
                id: 'call_e2e_1',
                name: 'bash',
                arguments: { command: 'echo hello-world' },
              },
            ],
          },
        },
        {
          id: 't1',
          type: 'message',
          timestamp: '2026-12-01T08:00:03Z',
          message: {
            role: 'toolResult',
            toolCallId: 'call_e2e_1',
            toolName: 'bash',
            content: [{ type: 'text', text: 'PREFIX-hello-world-output' }],
          },
        },
        {
          id: 'a2',
          type: 'message',
          timestamp: '2026-12-01T08:00:04Z',
          message: { role: 'assistant', content: 'done' },
        },
      ],
      '2026-12-01T08:00:04Z'
    );

    const svc = new MemoryV2Service({
      memoryRoot: () => memRoot,
      sessionsDir: () => sessionsDir,
      llmResolver: async () => null,
      transcriptReader: async () => [],
      onChanged: () => {},
      isAutoDreamEnabled: () => false,
    });

    try {
      const store = svc.getStore();
      store.db
        .prepare(
          `INSERT INTO session_cursors (session_id, space_id, session_file, stage1_status, rollout_summary, updated_at)
           VALUES (?, ?, ?, 'done', ?, ?)`
        )
        .run('sess-tools-e2e', 'proj:alpha', sessFile, 'tool output check', '2026-12-01T08:01:00Z');
      const scope = { projectId: 'alpha' };

      const byCallId = (await svc.invokeTool(
        'transcript_read',
        { toolCallId: 'call_e2e_1' },
        scope
      )) as {
        found: boolean;
        sessionId?: string;
        toolCall?: {
          toolCallId: string;
          toolName: string;
          output?: string;
          offset?: number;
        };
      };
      expect(byCallId.found).toBe(true);
      expect(byCallId.sessionId).toBe('sess-tools-e2e');
      expect(byCallId.toolCall?.toolCallId).toBe('call_e2e_1');
      expect(byCallId.toolCall?.toolName).toBe('bash');
      expect(byCallId.toolCall?.output).toBe('PREFIX-hello-world-output');

      const withOffset = (await svc.invokeTool(
        'transcript_read',
        { toolCallId: 'call_e2e_1', offset: 7 },
        scope
      )) as { found: boolean; toolCall?: { offset?: number; output?: string } };
      expect(withOffset.found).toBe(true);
      expect(withOffset.toolCall?.offset).toBe(7);
      expect(withOffset.toolCall?.output).toBe('hello-world-output');

      const withTools = (await svc.invokeTool(
        'transcript_read',
        { sessionId: 'sess-tools-e2e', includeTools: true },
        scope
      )) as { found: boolean; turns?: { role: string }[] };
      expect(withTools.found).toBe(true);
      expect(withTools.turns?.map((t) => t.role)).toEqual([
        'user',
        'assistant',
        'toolResult',
        'assistant',
      ]);

      await expect(svc.invokeTool('transcript_read', {}, scope)).rejects.toThrow(
        'sessionId or toolCallId is required'
      );
    } finally {
      svc.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('sessionSearch: 追加式增量 FTS 索引与尾部读取', () => {
  const entry = (id: string, text: string, role: 'user' | 'assistant' = 'user') => ({
    id,
    type: 'message',
    timestamp: '2026-12-01T10:00:00Z',
    message: { role, content: text },
  });

  it('append-only 只追加尾部行，截断/改写/替换回退整文件重建', async () => {
    const dir = makeTempDir();
    const file = path.join(dir, 'inc.jsonl');
    const allowed = [{ sessionId: 'inc', projectId: 'p1', filePath: file }];
    writeJsonl(file, [entry('u1', 'alpha original'), entry('u2', 'beta original')]);
    const db = openMemoryV2IndexDb(path.join(dir, 'index.db'));
    try {
      const first = await searchSessionTranscripts({
        sessionsDir: dir,
        query: 'alpha',
        allowedFiles: allowed,
        db,
        indexWaitMs: 5000,
      });
      expect(first.hits.map((h) => h.entryId)).toEqual(['u1']);
      const row1 = db
        .prepare('SELECT * FROM session_fts_files WHERE session_id = ?')
        .get('inc') as { indexed_offset: number; size: number; next_seq: number };
      expect(row1.indexed_offset).toBe(row1.size);
      expect(row1.next_seq).toBe(2);
      const ids1 = (
        db.prepare('SELECT id FROM session_turns ORDER BY id').all() as { id: number }[]
      ).map((r) => r.id);

      // 追加一小段：主线程同步增量，不删除/重插旧行
      fs.appendFileSync(file, `${JSON.stringify(entry('u3', 'gamma appended'))}\n`, 'utf8');
      const appended = await searchSessionTranscripts({
        sessionsDir: dir,
        query: 'gamma',
        allowedFiles: allowed,
        db,
        indexWaitMs: 5000,
      });
      expect(appended.hits.map((h) => h.entryId)).toEqual(['u3']);
      const row2 = db
        .prepare('SELECT * FROM session_fts_files WHERE session_id = ?')
        .get('inc') as { indexed_offset: number; size: number; next_seq: number };
      expect(row2.next_seq).toBe(3);
      expect(row2.indexed_offset).toBe(fs.statSync(file).size);
      const ids2 = (
        db.prepare('SELECT id FROM session_turns ORDER BY id').all() as { id: number }[]
      ).map((r) => r.id);
      expect(ids2.slice(0, ids1.length)).toEqual(ids1);
      expect(ids2).toHaveLength(3);

      // 截断变小 -> 整文件重建
      writeJsonl(file, [entry('u4', 'delta truncated')]);
      const truncated = await searchSessionTranscripts({
        sessionsDir: dir,
        query: 'delta',
        allowedFiles: allowed,
        db,
        indexWaitMs: 5000,
      });
      expect(truncated.hits.map((h) => h.entryId)).toEqual(['u4']);
      expect(
        (
          await searchSessionTranscripts({
            sessionsDir: dir,
            query: 'alpha',
            allowedFiles: allowed,
            db,
            indexWaitMs: 5000,
          })
        ).hits
      ).toEqual([]);

      // 原文件改写（前缀/尾部 hash 变化）-> 整文件重建
      writeJsonl(file, [entry('u5', 'epsilon rewritten longer than before')]);
      expect(
        (
          await searchSessionTranscripts({
            sessionsDir: dir,
            query: 'epsilon',
            allowedFiles: allowed,
            db,
            indexWaitMs: 5000,
          })
        ).hits.map((h) => h.entryId)
      ).toEqual(['u5']);
      expect(
        (
          await searchSessionTranscripts({
            sessionsDir: dir,
            query: 'delta',
            allowedFiles: allowed,
            db,
            indexWaitMs: 5000,
          })
        ).hits
      ).toEqual([]);

      // 原子替换（inode 变化）-> 整文件重建
      const replacement = path.join(dir, 'replacement.jsonl');
      writeJsonl(replacement, [entry('u6', 'zeta replaced')]);
      fs.renameSync(replacement, file);
      expect(
        (
          await searchSessionTranscripts({
            sessionsDir: dir,
            query: 'zeta',
            allowedFiles: allowed,
            db,
            indexWaitMs: 5000,
          })
        ).hits.map((h) => h.entryId)
      ).toEqual(['u6']);
      expect(
        (
          await searchSessionTranscripts({
            sessionsDir: dir,
            query: 'epsilon',
            allowedFiles: allowed,
            db,
            indexWaitMs: 5000,
          })
        ).hits
      ).toEqual([]);
    } finally {
      db.close();
    }
  });

  it('后台索引未完成时返回 stale/truncated，完成后可查；prewarm 重复入队不重复写入', async () => {
    const dir = makeTempDir();
    const file = path.join(dir, 'bg.jsonl');
    writeJsonl(file, [entry('u1', 'background needle')]);
    const allowed = [{ sessionId: 'bg', projectId: 'p1', filePath: file }];
    const db = openMemoryV2IndexDb(path.join(dir, 'index.db'));
    try {
      const first = await searchSessionTranscripts({
        sessionsDir: dir,
        query: 'needle',
        allowedFiles: allowed,
        db,
        indexWaitMs: 0,
      });
      expect(first.hits.length).toBeGreaterThan(0);
      expect(first.stale).toBe(true);
      expect(first.truncated).toBe(true);

      await waitForSessionSearchIndexIdle(5000);
      const second = await searchSessionTranscripts({
        sessionsDir: dir,
        query: 'needle',
        allowedFiles: allowed,
        db,
        indexWaitMs: 5000,
      });
      expect(second.hits.map((h) => h.entryId)).toEqual(['u1']);
      expect(second.stale).toBeUndefined();
      expect(second.truncated).toBe(false);

      const before = (db.prepare('SELECT count(*) AS c FROM session_turns').get() as { c: number })
        .c;
      enqueueSessionSearchPrewarm({ sessionsDir: dir, allowedFiles: allowed, db });
      enqueueSessionSearchPrewarm({ sessionsDir: dir, allowedFiles: allowed, db });
      await waitForSessionSearchIndexIdle(5000);
      const after = (db.prepare('SELECT count(*) AS c FROM session_turns').get() as { c: number })
        .c;
      expect(after).toBe(before);
    } finally {
      db.close();
    }
  });

  it('下划线标识符走 FTS 分词匹配，零命中回退不会常驻 stale', async () => {
    const dir = makeTempDir();
    const file = path.join(dir, 'sym.jsonl');
    writeJsonl(file, [
      entry('u1', 'called sync_session_fts_index here'),
      entry('u2', 'ordinary text'),
    ]);
    const allowed = [{ sessionId: 'sym', projectId: 'p1', filePath: file }];
    const db = openMemoryV2IndexDb(path.join(dir, 'index.db'));
    try {
      const symbol = await searchSessionTranscripts({
        sessionsDir: dir,
        query: 'sync_session_fts_index',
        allowedFiles: allowed,
        db,
        indexWaitMs: 5000,
      });
      expect(symbol.hits.map((h) => h.entryId)).toEqual(['u1']);
      expect(symbol.truncated).toBe(false);
      const zero = await searchSessionTranscripts({
        sessionsDir: dir,
        query: 'zebraquuxunmatched',
        allowedFiles: allowed,
        db,
        indexWaitMs: 5000,
      });
      expect(zero.hits).toEqual([]);
      expect(zero.stale).toBeUndefined();
    } finally {
      db.close();
    }
  });

  it('大文件 transcript_read 尾部读取保留 totalTurns 并支持 includeTools', async () => {
    const dir = makeTempDir();
    const file = path.join(dir, 'big-read.jsonl');
    const lines: string[] = [];
    lines.push(
      JSON.stringify({
        type: 'session',
        version: 3,
        id: 'big',
        timestamp: '2026-12-01T00:00:00Z',
        cwd: '/work',
      })
    );
    for (let i = 0; i < 220; i++) {
      lines.push(
        JSON.stringify({
          id: `u${i}`,
          type: 'message',
          timestamp: new Date(Date.UTC(2026, 11, 1, 0, i)).toISOString(),
          message: {
            role: i % 2 === 0 ? 'user' : 'assistant',
            content: `turn-${i} ${'payload '.repeat(300)}`,
          },
        })
      );
    }
    lines.push(
      JSON.stringify({
        id: 'a-tool',
        type: 'message',
        timestamp: '2026-12-01T05:00:00Z',
        message: {
          role: 'assistant',
          content: [
            { type: 'text', text: 'calling tool' },
            { type: 'toolCall', id: 'call_tail', name: 'bash', arguments: { cmd: 'echo hi' } },
          ],
        },
      })
    );
    lines.push(
      JSON.stringify({
        id: 'tr-tail',
        type: 'message',
        timestamp: '2026-12-01T05:00:01Z',
        message: {
          role: 'toolResult',
          toolCallId: 'call_tail',
          toolName: 'bash',
          content: [{ type: 'text', text: 'tool output tail' }],
        },
      })
    );
    lines.push(
      JSON.stringify({
        id: 'last',
        type: 'message',
        timestamp: '2026-12-01T05:00:02Z',
        message: { role: 'assistant', content: 'final turn' },
      })
    );
    fs.writeFileSync(file, lines.join('\n'), 'utf8');
    expect(fs.statSync(file).size).toBeGreaterThan(512 * 1024);
    const allowed = [{ sessionId: 'big', projectId: 'p1', filePath: file }];

    const res = await readSessionTranscriptWindow({
      sessionsDir: dir,
      allowedFiles: allowed,
      sessionId: 'big',
      limit: 4,
    });
    expect(res.found).toBe(true);
    if (res.found) {
      expect(res.totalTurns).toBe(222);
      expect(res.turns.map((t) => t.entryId)).toEqual(['u218', 'u219', 'a-tool', 'last']);
      expect(res.fromSeq).toBe(218);
      expect(res.hasMoreBefore).toBe(true);
      expect(res.hasMoreAfter).toBe(false);
    }

    const withTools = await readSessionTranscriptWindow({
      sessionsDir: dir,
      allowedFiles: allowed,
      sessionId: 'big',
      limit: 4,
      includeTools: true,
    });
    expect(withTools.found).toBe(true);
    if (withTools.found) {
      expect(withTools.totalTurns).toBe(223);
      expect(withTools.turns.map((t) => t.entryId)).toEqual(['u219', 'a-tool', 'tr-tail', 'last']);
      expect(withTools.turns.some((t) => t.role === 'toolResult')).toBe(true);
    }

    const paged = await readSessionTranscriptWindow({
      sessionsDir: dir,
      allowedFiles: allowed,
      sessionId: 'big',
      fromSeq: 0,
      limit: 2,
    });
    expect(paged.found).toBe(true);
    if (paged.found) {
      expect(paged.turns.map((t) => t.entryId)).toEqual(['u0', 'u1']);
    }
  });

  it('大文件 transcript_read 尾部读取的 totalTurns/seq 与全量路径一致（含仅图片消息）', async () => {
    const dir = makeTempDir();
    const file = path.join(dir, 'big-image-read.jsonl');
    const lines: string[] = [
      JSON.stringify({
        type: 'session',
        version: 3,
        id: 'big-image',
        timestamp: '2026-12-01T00:00:00Z',
        cwd: '/work',
      }),
    ];
    for (let i = 0; i < 20; i++) {
      lines.push(
        JSON.stringify({
          id: `img${i}`,
          type: 'message',
          timestamp: new Date(Date.UTC(2026, 11, 1, 0, i)).toISOString(),
          message: {
            role: i % 2 === 0 ? 'user' : 'assistant',
            content: [{ type: 'image', mimeType: 'image/png', data: 'x' }],
          },
        })
      );
    }
    for (let i = 0; i < 40; i++) {
      lines.push(
        JSON.stringify({
          id: `u${i}`,
          type: 'message',
          timestamp: new Date(Date.UTC(2026, 11, 1, 1, i)).toISOString(),
          message: {
            role: i % 2 === 0 ? 'user' : 'assistant',
            content: `turn-${i} ${'payload '.repeat(3000)}`,
          },
        })
      );
    }
    fs.writeFileSync(file, lines.join('\n'), 'utf8');
    expect(fs.statSync(file).size).toBeGreaterThan(512 * 1024);
    const allowed = [{ sessionId: 'big-image', projectId: 'p1', filePath: file }];

    const full = await readSessionTranscriptWindow({
      sessionsDir: dir,
      allowedFiles: allowed,
      sessionId: 'big-image',
      fromSeq: 0,
      limit: 1,
    });
    expect(full.found).toBe(true);
    if (!full.found) return;
    expect(full.totalTurns).toBe(40);

    const fullTail = await readSessionTranscriptWindow({
      sessionsDir: dir,
      allowedFiles: allowed,
      sessionId: 'big-image',
      fromSeq: full.totalTurns - 4,
      limit: 4,
    });
    const tail = await readSessionTranscriptWindow({
      sessionsDir: dir,
      allowedFiles: allowed,
      sessionId: 'big-image',
      limit: 4,
    });
    expect(tail.found).toBe(true);
    if (!tail.found || !fullTail.found) return;
    expect(tail.totalTurns).toBe(full.totalTurns);
    expect(tail.fromSeq).toBe(fullTail.fromSeq);
    expect(tail.turns.map((t) => [t.entryId, t.seq])).toEqual(
      fullTail.turns.map((t) => [t.entryId, t.seq])
    );
  });

  it('forgetSession / removeSpace 撤销排队中的后台预建，worker 不得把已删行写回', async () => {
    const root = makeTempDir('enso-memv2-revoke-');
    const memRoot = path.join(root, 'memory');
    const sessionsDir = path.join(root, 'sessions');
    const file = path.join(sessionsDir, 'race.jsonl');
    const file2 = path.join(sessionsDir, 'race2.jsonl');
    const entries = (prefix: string) =>
      Array.from({ length: 120 }, (_, i) => ({
        id: `${prefix}-${i}`,
        type: 'message',
        timestamp: '2026-12-01T10:00:00Z',
        message: { role: 'user', content: `${prefix} marker ${i}` },
      }));
    writeJsonl(file, entries('race'));
    writeJsonl(file2, entries('race2'));
    const svc = new MemoryV2Service({
      memoryRoot: () => memRoot,
      sessionsDir: () => sessionsDir,
      llmResolver: async () => null,
      transcriptReader: async () => [],
      onChanged: () => {},
      isAutoDreamEnabled: () => false,
    });
    try {
      const store = svc.getStore();
      const insertCursor = store.db.prepare(
        `INSERT INTO session_cursors (session_id, space_id, session_file, stage1_status, updated_at)
         VALUES (?, ?, ?, 'done', ?)`
      );
      insertCursor.run('race', 'proj:p1', file, '2026-12-01T10:05:00Z');
      const allowed = [{ sessionId: 'race', projectId: 'p1', spaceId: 'proj:p1', filePath: file }];
      enqueueSessionSearchPrewarm({ sessionsDir, allowedFiles: allowed, db: store.db });
      expect(svc.forgetSession('race')).toBe(true);
      await waitForSessionSearchIndexIdle(5000);
      expect(
        (store.db.prepare('SELECT count(*) AS c FROM session_turns').get() as { c: number }).c
      ).toBe(0);
      expect(
        (store.db.prepare('SELECT count(*) AS c FROM session_fts_files').get() as { c: number }).c
      ).toBe(0);

      // 撤销不是永久的：会话重新可见并再次入队后可以正常重建
      enqueueSessionSearchPrewarm({ sessionsDir, allowedFiles: allowed, db: store.db });
      await waitForSessionSearchIndexIdle(5000);
      expect(
        (store.db.prepare('SELECT count(*) AS c FROM session_turns').get() as { c: number }).c
      ).toBe(120);

      // removeSpace 同样撤销排队中的目标
      insertCursor.run('race2', 'bot:b1', file2, '2026-12-01T10:05:00Z');
      enqueueSessionSearchPrewarm({
        sessionsDir,
        allowedFiles: [{ sessionId: 'race2', projectId: null, spaceId: 'bot:b1', filePath: file2 }],
        db: store.db,
      });
      svc.removeSpace('bot:b1');
      await waitForSessionSearchIndexIdle(5000);
      expect(
        (
          store.db
            .prepare('SELECT count(*) AS c FROM session_turns WHERE session_id = ?')
            .get('race2') as { c: number }
        ).c
      ).toBe(0);
      expect(
        (
          store.db
            .prepare('SELECT count(*) AS c FROM session_fts_files WHERE session_id = ?')
            .get('race2') as { c: number }
        ).c
      ).toBe(0);
    } finally {
      svc.close();
    }
  });
});
