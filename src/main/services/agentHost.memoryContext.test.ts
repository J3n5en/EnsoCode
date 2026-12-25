import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { buildFrozenMemorySnapshot, renderIndexMarkdown } from '@shared/memory/v2';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../agent/index?modulePath', () => ({ default: '/tmp/agent.js' }));
vi.mock('electron', () => ({
  app: { getPath: () => tmpdir(), getAppPath: () => tmpdir(), isPackaged: false },
  utilityProcess: { fork: vi.fn() },
}));

const sessionRows = vi.hoisted(() => ({
  rows: [] as Array<{
    session_id: string;
    space_id: string;
    session_file: string;
    rollout_summary: string | null;
    updated_at: string;
  }>,
}));

vi.mock('./memoryHost', () => ({
  getMemoryHotSnapshot: vi.fn(() => ''),
  getMemoryV2Service: () => ({
    getStore: () => ({
      db: {
        prepare: () => ({
          all: (...spaceIds: string[]) =>
            sessionRows.rows.filter((row) => spaceIds.includes(row.space_id)),
        }),
      },
    }),
  }),
}));

import {
  readPersistedMemorySnapshot,
  readRecentProjectProgress,
  resolveSessionMemorySnapshot,
} from './agentHost';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'enso-memory-ctx-'));
  tempDirs.push(dir);
  return dir;
}

function writeJsonl(filePath: string, entries: readonly Record<string, unknown>[]): void {
  writeFileSync(filePath, `${entries.map((e) => JSON.stringify(e)).join('\n')}\n`, 'utf8');
}

function snapshotWithDocs(
  docs: Array<{ relPath: string; title: string; abstract: string; updatedAt: string }>
): string {
  return buildFrozenMemorySnapshot([
    {
      spaceId: 'proj:p1',
      label: 'Project One',
      indexMarkdown: renderIndexMarkdown(
        'proj:p1',
        docs.map((d) => ({ ...d, category: 'decisions' as const, usageCount: 1 }))
      ),
    },
  ]);
}

afterEach(() => {
  sessionRows.rows = [];
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('agentHost Memory B5 frozen snapshot reuse & compaction refresh', () => {
  it('reuses frozen snapshot byte-for-byte on resume with history and writes delta to sidecar', () => {
    const dir = makeTempDir();
    const sessionId = 'sess-resume-1';
    const resumeFile = path.join(dir, 'session.jsonl');

    const initialSnapshot = snapshotWithDocs([
      {
        relPath: 'decisions/initial.md',
        title: 'Initial Decision',
        abstract: 'First rule',
        updatedAt: '2026-12-20T00:00:00Z',
      },
    ]);

    // 1. First spawn (no resumeFile) freezes initial snapshot
    const first = resolveSessionMemorySnapshot({
      sessionId,
      dataDir: dir,
      freshSnapshot: initialSnapshot,
      turnRecallEnabled: false,
      nowIso: '2026-12-25T08:00:00Z',
    });
    expect(first.reused).toBe(false);
    expect(first.snapshot).toBe(initialSnapshot);
    expect(first.deltaText).toBeUndefined();
    expect(readPersistedMemorySnapshot(dir, sessionId)?.turnRecallEnabled).toBe(false);

    // 2. Session accumulates real conversation messages
    writeJsonl(resumeFile, [
      { type: 'session', id: sessionId, version: 3 },
      {
        type: 'message',
        id: 'm1',
        parentId: null,
        timestamp: '2026-12-25T08:01:00Z',
        message: { role: 'user', content: 'Hello', timestamp: 1000 },
      },
    ]);

    // 3. Memory index gains a new doc before resume
    const updatedSnapshot = snapshotWithDocs([
      {
        relPath: 'decisions/initial.md',
        title: 'Initial Decision',
        abstract: 'First rule',
        updatedAt: '2026-12-20T00:00:00Z',
      },
      {
        relPath: 'decisions/added-later.md',
        title: 'Added Later',
        abstract: 'New abstract should not appear in delta',
        updatedAt: '2026-12-25T09:00:00Z',
      },
    ]);

    const resumed = resolveSessionMemorySnapshot({
      sessionId,
      dataDir: dir,
      resumeFile,
      freshSnapshot: updatedSnapshot,
      turnRecallEnabled: true,
      nowIso: '2026-12-25T09:05:00Z',
    });
    // System prompt keeps exact frozen snapshot byte-for-byte
    expect(resumed.reused).toBe(true);
    expect(resumed.snapshot).toBe(initialSnapshot);
    expect(resumed.deltaText).toContain('<memory_snapshot_delta>');
    expect(resumed.deltaText).toContain('`decisions/added-later.md` (proj:p1): Added Later');
    expect(resumed.deltaText).not.toContain('New abstract should not appear in delta');

    const sidecar = readPersistedMemorySnapshot(dir, sessionId);
    expect(sidecar?.snapshot).toBe(initialSnapshot);
    expect(sidecar?.latestSnapshot).toBe(updatedSnapshot);
    expect(sidecar?.pendingDelta).toBe(resumed.deltaText);
    expect(sidecar?.turnRecallEnabled).toBe(true);

    // 4. After compaction occurs on the branch, resume refreshes the frozen snapshot
    writeJsonl(resumeFile, [
      { type: 'session', id: sessionId, version: 3 },
      {
        type: 'message',
        id: 'm1',
        parentId: null,
        timestamp: '2026-12-25T08:01:00Z',
        message: { role: 'user', content: 'Hello', timestamp: 1000 },
      },
      {
        type: 'compaction',
        id: 'c1',
        parentId: 'm1',
        timestamp: '2026-12-25T09:30:00Z',
        summary: 'Compacted summary',
        tokensBefore: 12000,
      },
    ]);

    const postCompact = resolveSessionMemorySnapshot({
      sessionId,
      dataDir: dir,
      resumeFile,
      freshSnapshot: updatedSnapshot,
      turnRecallEnabled: false,
      nowIso: '2026-12-25T09:35:00Z',
    });
    expect(postCompact.reused).toBe(false);
    expect(postCompact.snapshot).toBe(updatedSnapshot);
    expect(postCompact.deltaText).toBeUndefined();
    const afterSidecar = readPersistedMemorySnapshot(dir, sessionId);
    expect(afterSidecar?.compactedEntryId).toBe('c1');
    expect(afterSidecar?.pendingDelta).toBeUndefined();
  });
});

describe('agentHost Memory B6 recent project progress', () => {
  it('returns top 3 recent summaries for current project, excludes self, and creates no files', () => {
    const dir = makeTempDir();
    sessionRows.rows = [
      {
        session_id: 'current-sess',
        space_id: 'proj:p1',
        session_file: '/tmp/curr.jsonl',
        rollout_summary: 'Should be excluded because it is the active session',
        updated_at: '2026-12-25T10:00:00Z',
      },
      {
        session_id: 'other-proj',
        space_id: 'proj:p2',
        session_file: '/tmp/p2.jsonl',
        rollout_summary: 'Other project work',
        updated_at: '2026-12-25T09:00:00Z',
      },
      {
        session_id: 's1',
        space_id: 'proj:p1',
        session_file: '/tmp/s1.jsonl',
        rollout_summary: 'Summary 1 (oldest)',
        updated_at: '2026-12-20T00:00:00Z',
      },
      {
        session_id: 's2',
        space_id: 'proj:p1',
        session_file: '/tmp/s2.jsonl',
        rollout_summary: 'Summary 2',
        updated_at: '2026-12-22T00:00:00Z',
      },
      {
        session_id: 's3',
        space_id: 'proj:p1',
        session_file: '/tmp/s3.jsonl',
        rollout_summary: 'Summary 3',
        updated_at: '2026-12-24T00:00:00Z',
      },
      {
        session_id: 's4',
        space_id: 'proj:p1',
        session_file: '/tmp/s4.jsonl',
        rollout_summary: 'Summary 4',
        updated_at: '2026-12-23T00:00:00Z',
      },
      {
        session_id: 's5',
        space_id: 'proj:p1',
        session_file: '/tmp/s5.jsonl',
        rollout_summary: null,
        updated_at: '2026-12-25T00:00:00Z',
      },
    ];

    const entries = readRecentProjectProgress('p1', 'current-sess');
    expect(entries.map((e) => e.sessionId)).toEqual(['s3', 's4', 's2']);
    expect(readRecentProjectProgress(null, 'current-sess')).toEqual([]);
    expect(readRecentProjectProgress('nonexistent', 'current-sess')).toEqual([]);
    // Never writes any journal files to disk
    expect(readdirSync(dir)).toEqual([]);
  });
});
