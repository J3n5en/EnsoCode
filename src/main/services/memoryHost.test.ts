import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let tempUserData = '';

vi.mock('@platform', () => ({
  app: {
    getPath: (name: string) => (name === 'userData' ? tempUserData : tmpdir()),
  },
}));

import {
  closeMemoryDb,
  getMemoryHotSnapshot,
  invokeMemory,
  memoryServiceAlive,
  recallMemoriesForDispatch,
  setMemoryChangeListener,
} from './memoryHost';

describe('memoryHost (Memory v2 in-process)', () => {
  beforeEach(() => {
    tempUserData = fs.mkdtempSync(path.join(tmpdir(), 'enso-memhost-v2-'));
    closeMemoryDb();
  });

  afterEach(() => {
    setMemoryChangeListener(null);
    closeMemoryDb();
    if (tempUserData) fs.rmSync(tempUserData, { recursive: true, force: true });
  });

  it('零独立进程，支持 write -> Frozen Snapshot -> read -> search -> delete 完整闭环', async () => {
    const onChanged = vi.fn();
    setMemoryChangeListener(onChanged);

    expect(memoryServiceAlive()).toBe(false);

    const writeRes = (await invokeMemory(
      'write',
      {
        path: 'decisions/storage.md',
        title: '采用 Markdown 权威源',
        abstract: '本地 Markdown + FTS5 替代向量与图谱',
        content: 'Memory v2 使用本地 Markdown 语义目录，FTS5 提供毫秒级全文检索。',
        keywords: ['Markdown', 'FTS5', '存储', 'memory'],
      },
      { projectId: 'enso-proj' }
    )) as { status: string; path: string };
    expect(writeRes.status).toBe('created');
    expect(onChanged).toHaveBeenCalledTimes(1);

    // Frozen Snapshot 自动包含项目 INDEX.md
    const snap = getMemoryHotSnapshot({ projectId: 'enso-proj' }, (sp) =>
      sp === 'proj:enso-proj' ? 'EnsoCode' : 'Global'
    );
    expect(snap).toContain('<long_term_memory>');
    expect(snap).toContain('decisions/storage.md');

    // memory_read 读正文并记引用
    const readRes = (await invokeMemory(
      'read',
      { path: 'decisions/storage.md', spaceId: 'project' },
      { projectId: 'enso-proj' }
    )) as { found: boolean; content: string };
    expect(readRes.found).toBe(true);
    expect(readRes.content).toContain('Markdown 语义目录');

    // 秘书派发召回直接走 FTS5，无冷启动、无向量依赖
    const dispatchHits = await recallMemoriesForDispatch({
      query: 'Markdown FTS5 存储',
      spaceIds: ['proj:enso-proj', 'global'],
      limit: 5,
    });
    expect(dispatchHits.length).toBe(1);
    expect(dispatchHits[0].relevance).toBeGreaterThanOrEqual(0.5);

    // 删除后立即从检索与快照消失
    const delRes = (await invokeMemory(
      'write',
      { path: 'decisions/storage.md', action: 'delete' },
      { projectId: 'enso-proj' }
    )) as { status: string; snapshotInvalidated: boolean };
    expect(delRes.status).toBe('deleted');
    expect(delRes.snapshotInvalidated).toBe(true);

    const afterSearch = (await invokeMemory(
      'search',
      { query: 'Markdown FTS5' },
      { projectId: 'enso-proj' }
    )) as { hits: unknown[] };
    expect(afterSearch.hits).toEqual([]);
  });
});
