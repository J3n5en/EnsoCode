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
  configureMemoryDistill,
  getMemoryHotSnapshot,
  getMemoryV2Service,
  IDLE_DREAM_CHECK_INTERVAL_MS,
  invokeMemory,
  memoryServiceAlive,
  recallMemoriesForDispatch,
  setMemoryChangeListener,
  syncMemoryDistillFromSettings,
} from './memoryHost';
import { markSessionPendingDream } from './memoryV2/dream';

describe('memoryHost (Memory v2 in-process)', () => {
  beforeEach(() => {
    tempUserData = fs.mkdtempSync(path.join(tmpdir(), 'enso-memhost-v2-'));
    closeMemoryDb();
  });

  afterEach(() => {
    setMemoryChangeListener(null);
    syncMemoryDistillFromSettings({});
    closeMemoryDb();
    vi.useRealTimers();
    if (tempUserData) fs.rmSync(tempUserData, { recursive: true, force: true });
  });

  it('记忆整理开关关闭时不启动空闲定时器，开启后启动、关闭或退出时清掉', () => {
    vi.useFakeTimers();
    syncMemoryDistillFromSettings({ memoryDistillEnabled: false });
    expect(vi.getTimerCount()).toBe(0);
    syncMemoryDistillFromSettings({
      memoryDistillEnabled: true,
      disabledBuiltinTools: ['memory'],
    });
    expect(vi.getTimerCount()).toBe(0);

    syncMemoryDistillFromSettings({ memoryDistillEnabled: true });
    syncMemoryDistillFromSettings({ memoryDistillEnabled: true });
    expect(vi.getTimerCount()).toBe(1);
    syncMemoryDistillFromSettings({ memoryDistillEnabled: false });
    expect(vi.getTimerCount()).toBe(0);

    configureMemoryDistill({ enabled: true });
    expect(vi.getTimerCount()).toBe(1);
    closeMemoryDb();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('空闲定时器到点后整理已到门槛的待整理会话', async () => {
    vi.useFakeTimers();
    const resolver = vi.fn(async () => null);
    configureMemoryDistill({ complete: resolver });
    syncMemoryDistillFromSettings({ memoryDistillEnabled: true });
    const store = getMemoryV2Service().getStore();
    store.setMeta('last_dream_at', new Date(Date.now() - 13 * 3_600_000).toISOString());

    await vi.advanceTimersByTimeAsync(IDLE_DREAM_CHECK_INTERVAL_MS);
    expect(resolver).not.toHaveBeenCalled();

    markSessionPendingDream(store, {
      sessionId: 'long-running',
      spaceId: 'proj:p1',
      sessionFile: path.join(tempUserData, 'long-running.jsonl'),
    });
    await vi.advanceTimersByTimeAsync(IDLE_DREAM_CHECK_INTERVAL_MS - 1);
    expect(resolver).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(resolver).toHaveBeenCalledTimes(1);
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

    // 秘书派发召回直接走内存 BM25F，无冷启动、无向量依赖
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
