import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  buildColdSearchDocs,
  clearWorkspaceSearchCache,
  queryWorkspaceSearchIndex,
} from './workspaceSearchIndex';

const sessionDir = '/tmp/enso-sessions';

describe('workspaceSearchIndex', () => {
  it('只收录权威 sessionFile 且落在 sessionDir 内的条目', () => {
    const docs = buildColdSearchDocs(
      [
        {
          conversationId: 'c1',
          projectId: 'p1',
          projectName: 'alpha',
          sessionFile: path.join(sessionDir, 'ok.jsonl'),
        },
        {
          conversationId: 'escape',
          projectId: 'p1',
          projectName: 'alpha',
          sessionFile: path.join(sessionDir, '..', 'escape.jsonl'),
        },
        {
          conversationId: 'missing',
          projectId: 'p1',
          projectName: 'alpha',
          sessionFile: path.join(sessionDir, 'gone.jsonl'),
        },
      ],
      [
        {
          path: path.join(sessionDir, 'ok.jsonl'),
          firstMessage: 'hello permission gate',
          allMessagesText: 'hello permission gate later body',
          modified: new Date(2000),
        },
        {
          path: path.join(sessionDir, '..', 'escape.jsonl'),
          firstMessage: 'escaped',
          allMessagesText: 'escaped',
          modified: new Date(3000),
        },
      ],
      sessionDir
    );
    expect(docs.map((doc) => doc.conversationId)).toEqual(['c1']);
    expect(
      docs[0]?.fields.some((field) => field.field === 'body' && field.text.includes('permission'))
    ).toBe(true);
  });

  it('查询走同一套 searchWorkspace，未知会话不会读盘', async () => {
    const hits = await queryWorkspaceSearchIndex(
      { query: 'permission', currentProjectId: 'p1', scope: 'project' },
      {
        sessionDir,
        listReady: () => [
          {
            conversationId: 'c1',
            projectId: 'p1',
            projectName: 'alpha',
            sessionFile: path.join(sessionDir, 'ok.jsonl'),
          },
        ],
        listSessions: async () => [
          {
            path: path.join(sessionDir, 'ok.jsonl'),
            firstMessage: 'hello',
            allMessagesText: 'talked about permission gate',
            modified: new Date(1),
          },
        ],
      }
    );
    expect(hits.map((hit) => hit.conversationId)).toEqual(['c1']);
  });
});

describe('workspaceSearchIndex 只补正文', () => {
  it('标题、项目名、id 由本地投影负责，冷索引不按 pi 会话名或路径名命中', async () => {
    const query = (text: string) =>
      queryWorkspaceSearchIndex(
        { query: text, currentProjectId: 'p1', scope: 'project' },
        {
          sessionDir,
          listReady: () => [
            {
              conversationId: 'c1',
              projectId: 'p1',
              projectName: 'alpha',
              sessionFile: path.join(sessionDir, 'ok.jsonl'),
            },
          ],
          listSessions: async () => [
            {
              path: path.join(sessionDir, 'ok.jsonl'),
              name: 'renamed',
              firstMessage: 'hello',
              allMessagesText: 'hello there',
              modified: new Date(1),
            },
          ],
        }
      );
    expect(await query('renamed')).toEqual([]);
    expect(await query('alpha')).toEqual([]);
    expect(await query('c1')).toEqual([]);
    expect((await query('hello')).map((hit) => hit.field)).toEqual(['body']);
  });
});

function writeSessionFile(filePath: string, messages: string[]): void {
  const header = {
    type: 'session',
    version: 3,
    id: path.basename(filePath, '.jsonl'),
    timestamp: '2026-12-01T00:00:00Z',
    cwd: '/work',
  };
  const lines = [JSON.stringify(header)];
  messages.forEach((text, index) => {
    lines.push(
      JSON.stringify({
        id: `m${index}`,
        type: 'message',
        timestamp: `2026-12-01T00:0${index}:00Z`,
        message: { role: index % 2 === 0 ? 'user' : 'assistant', content: text },
      })
    );
  });
  fs.writeFileSync(filePath, lines.join('\n'), 'utf8');
}

describe('workspaceSearchIndex 缓存、scope 预过滤与取消', () => {
  it('按路径+mtime+size 缓存解析与 lowercase，文件变化才重读', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-index-cache-'));
    const file = path.join(dir, 's1.jsonl');
    const ready = [
      { conversationId: 'c1', projectId: 'p1', projectName: 'alpha', sessionFile: file },
    ];
    clearWorkspaceSearchCache();
    writeSessionFile(file, ['alpha marker content']);
    const streamSpy = vi.spyOn(fs, 'createReadStream');
    try {
      const hits1 = await queryWorkspaceSearchIndex(
        { query: 'marker', currentProjectId: 'p1', scope: 'project' },
        { sessionDir: dir, listReady: () => ready }
      );
      expect(hits1.map((hit) => hit.conversationId)).toEqual(['c1']);
      const callsAfterFirst = streamSpy.mock.calls.length;
      expect(callsAfterFirst).toBeGreaterThan(0);

      const hits2 = await queryWorkspaceSearchIndex(
        { query: 'alpha', currentProjectId: 'p1', scope: 'project' },
        { sessionDir: dir, listReady: () => ready }
      );
      expect(hits2.map((hit) => hit.conversationId)).toEqual(['c1']);
      expect(streamSpy.mock.calls.length).toBe(callsAfterFirst);

      writeSessionFile(file, ['beta marker replacement with longer text']);
      const hits3 = await queryWorkspaceSearchIndex(
        { query: 'replacement', currentProjectId: 'p1', scope: 'project' },
        { sessionDir: dir, listReady: () => ready }
      );
      expect(hits3.map((hit) => hit.conversationId)).toEqual(['c1']);
      expect(streamSpy.mock.calls.length).toBeGreaterThan(callsAfterFirst);
      const oldHits = await queryWorkspaceSearchIndex(
        { query: 'alpha', currentProjectId: 'p1', scope: 'project' },
        { sessionDir: dir, listReady: () => ready }
      );
      expect(oldHits).toEqual([]);
    } finally {
      streamSpy.mockRestore();
      clearWorkspaceSearchCache();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('scope 先过滤且排除热文档会话后不读未命中文件', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-index-scope-'));
    const file1 = path.join(dir, 's1.jsonl');
    const file2 = path.join(dir, 's2.jsonl');
    writeSessionFile(file1, ['sharedterm in project one']);
    writeSessionFile(file2, ['sharedterm in project two']);
    const ready = [
      { conversationId: 'c1', projectId: 'p1', projectName: 'alpha', sessionFile: file1 },
      { conversationId: 'c2', projectId: 'p2', projectName: 'beta', sessionFile: file2 },
    ];
    clearWorkspaceSearchCache();
    const streamSpy = vi.spyOn(fs, 'createReadStream');
    try {
      const projectHits = await queryWorkspaceSearchIndex(
        { query: 'sharedterm', currentProjectId: 'p1', scope: 'project' },
        { sessionDir: dir, listReady: () => ready }
      );
      expect(projectHits.map((hit) => hit.conversationId)).toEqual(['c1']);
      expect(streamSpy.mock.calls.map((call) => path.resolve(String(call[0])))).toEqual([
        path.resolve(file1),
      ]);

      const allHits = await queryWorkspaceSearchIndex(
        { query: 'sharedterm', currentProjectId: 'p1', scope: 'all' },
        { sessionDir: dir, listReady: () => ready }
      );
      expect(allHits.map((hit) => hit.conversationId).sort()).toEqual(['c1', 'c2']);

      clearWorkspaceSearchCache();
      streamSpy.mockClear();
      const excludedHits = await queryWorkspaceSearchIndex(
        {
          query: 'sharedterm',
          currentProjectId: 'p1',
          scope: 'all',
          excludeConversationIds: ['c1'],
        },
        { sessionDir: dir, listReady: () => ready }
      );
      expect(excludedHits.map((hit) => hit.conversationId)).toEqual(['c2']);
      expect(streamSpy.mock.calls.map((call) => path.resolve(String(call[0])))).toEqual([
        path.resolve(file2),
      ]);
    } finally {
      streamSpy.mockRestore();
      clearWorkspaceSearchCache();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('AbortSignal 取消过期查询', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-index-abort-'));
    const file = path.join(dir, 's1.jsonl');
    writeSessionFile(file, ['abortable content']);
    const ready = [
      { conversationId: 'c1', projectId: 'p1', projectName: 'alpha', sessionFile: file },
    ];
    try {
      const preAborted = new AbortController();
      preAborted.abort();
      await expect(
        queryWorkspaceSearchIndex(
          { query: 'abortable', currentProjectId: 'p1', scope: 'project' },
          { sessionDir: dir, listReady: () => ready },
          preAborted.signal
        )
      ).rejects.toThrow();

      const midFlight = new AbortController();
      await expect(
        queryWorkspaceSearchIndex(
          { query: 'abortable', currentProjectId: 'p1', scope: 'project' },
          {
            sessionDir: dir,
            listReady: () => ready,
            listSessions: async (_sessionDir, signal) => {
              midFlight.abort();
              signal?.throwIfAborted();
              return [];
            },
          },
          midFlight.signal
        )
      ).rejects.toThrow();
    } finally {
      clearWorkspaceSearchCache();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('同 mtime+size 的改写也会因 ctime/inode 变化而失效缓存', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-index-ctime-'));
    const file = path.join(dir, 's1.jsonl');
    const ready = [
      { conversationId: 'c1', projectId: 'p1', projectName: 'alpha', sessionFile: file },
    ];
    clearWorkspaceSearchCache();
    writeSessionFile(file, ['alpha marker content']);
    const fixed = new Date('2026-12-01T00:00:00.000Z');
    fs.utimesSync(file, fixed, fixed);
    const before = fs.statSync(file);
    try {
      const hits1 = await queryWorkspaceSearchIndex(
        { query: 'alpha', currentProjectId: 'p1', scope: 'project' },
        { sessionDir: dir, listReady: () => ready }
      );
      expect(hits1.map((hit) => hit.conversationId)).toEqual(['c1']);

      // 保持大小与 mtime 完全一致，只改内容（模拟 mtime 保留的替换/复制）
      const raw = fs.readFileSync(file, 'utf8');
      fs.writeFileSync(file, raw.replace('alpha', 'omega'), 'utf8');
      fs.utimesSync(file, fixed, fixed);
      const after = fs.statSync(file);
      expect(after.size).toBe(before.size);
      expect(after.mtimeMs).toBe(before.mtimeMs);

      const hits2 = await queryWorkspaceSearchIndex(
        { query: 'omega', currentProjectId: 'p1', scope: 'project' },
        { sessionDir: dir, listReady: () => ready }
      );
      expect(hits2.map((hit) => hit.conversationId)).toEqual(['c1']);
      const oldHits = await queryWorkspaceSearchIndex(
        { query: 'alpha', currentProjectId: 'p1', scope: 'project' },
        { sessionDir: dir, listReady: () => ready }
      );
      expect(oldHits).toEqual([]);
    } finally {
      clearWorkspaceSearchCache();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('缓存空闲超时后自动释放，后续查询重新读盘', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-index-idle-'));
    const file = path.join(dir, 's1.jsonl');
    const ready = [
      { conversationId: 'c1', projectId: 'p1', projectName: 'alpha', sessionFile: file },
    ];
    writeSessionFile(file, ['alpha marker content']);
    clearWorkspaceSearchCache();
    vi.useFakeTimers();
    const streamSpy = vi.spyOn(fs, 'createReadStream');
    try {
      const query = () =>
        queryWorkspaceSearchIndex(
          { query: 'marker', currentProjectId: 'p1', scope: 'project' },
          { sessionDir: dir, listReady: () => ready }
        );
      await query();
      const callsAfterFirst = streamSpy.mock.calls.length;
      expect(callsAfterFirst).toBeGreaterThan(0);

      await vi.advanceTimersByTimeAsync(5 * 60 * 1000 + 1_000);
      await query();
      expect(streamSpy.mock.calls.length).toBeGreaterThan(callsAfterFirst);
    } finally {
      streamSpy.mockRestore();
      vi.useRealTimers();
      clearWorkspaceSearchCache();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
