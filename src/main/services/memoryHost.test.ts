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
  extractTranscriptMessagesFromBranch,
  forgetMemorySession,
  getMemoryHotSnapshot,
  getMemoryV2Service,
  IDLE_DREAM_CHECK_INTERVAL_MS,
  invokeMemory,
  memoryServiceAlive,
  recallMemoriesForDispatch,
  resolveTranscriptEntryTimestamp,
  setMemoryChangeListener,
  syncMemoryDistillFromSettings,
} from './memoryHost';
import { markSessionPendingDream } from './memoryV2/dream';
import { memorySnapshotSidecarPath } from './memoryV2/snapshotSidecar';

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

  it('删会话时一并删掉它存下的记忆快照，其它会话的不动', () => {
    const dataDir = path.join(tempUserData, 'agent');
    const gone = memorySnapshotSidecarPath(dataDir, 'gone');
    const kept = memorySnapshotSidecarPath(dataDir, 'kept');
    fs.mkdirSync(path.dirname(gone), { recursive: true });
    fs.writeFileSync(gone, '{}');
    fs.writeFileSync(kept, '{}');
    forgetMemorySession('gone');
    forgetMemorySession('never-saved');
    expect(fs.existsSync(gone)).toBe(false);
    expect(fs.existsSync(kept)).toBe(true);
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

  it('会话条目的 UTC 时间换成用户当地时间：凌晨说的「今天」不会记成前一天', () => {
    vi.stubEnv('TZ', 'Asia/Shanghai');
    const [message] = extractTranscriptMessagesFromBranch(
      [{ id: 'e1', timestamp: '2026-05-10T17:30:00.000Z' }],
      () => [{ role: 'user', content: [{ type: 'text', text: '今天发版' }] }],
      (raw) => raw as { role: string; content: unknown }
    );
    expect(message.timestamp).toBe('2026-05-11T01:30:00+08:00');
    vi.stubEnv('TZ', 'America/New_York');
    expect(resolveTranscriptEntryTimestamp('2026-05-11T02:00:00.000Z')).toBe(
      '2026-05-10T22:00:00-04:00'
    );
    vi.unstubAllEnvs();
  });

  it('从会话条目提取源消息 ISO 时间戳（优先条目级 ISO，其次消息级 epoch ms）', () => {
    vi.stubEnv('TZ', 'UTC');
    expect(resolveTranscriptEntryTimestamp('2026-05-10T08:00:00.000Z', 1, 2)).toBe(
      '2026-05-10T08:00:00.000Z'
    );
    expect(resolveTranscriptEntryTimestamp(undefined, Date.parse('2026-05-11T12:00:00.000Z'))).toBe(
      '2026-05-11T12:00:00.000Z'
    );
    expect(resolveTranscriptEntryTimestamp(undefined, undefined, 'invalid')).toBeUndefined();

    const branch = [
      {
        id: 'e1',
        timestamp: '2026-05-10T10:15:00.000Z',
        message: {
          role: 'user',
          content: [{ type: 'text', text: 'Deploy tomorrow morning.' }],
          timestamp: 1,
        },
      },
      {
        id: 'e2',
        timestamp: undefined,
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'Scheduled for tomorrow morning.' }],
          timestamp: Date.parse('2026-05-10T10:16:00.000Z'),
        },
      },
      {
        id: 'e3',
        timestamp: '2026-05-10T10:17:00.000Z',
        message: {
          role: 'toolResult',
          content: [{ type: 'text', text: 'ignored tool output' }],
        },
      },
    ];

    const out = extractTranscriptMessagesFromBranch(
      branch,
      (entry: { message: unknown }) => [entry.message],
      (raw) => raw as { role: string; content: unknown; timestamp?: unknown }
    );

    expect(out).toEqual([
      {
        role: 'user',
        text: 'Deploy tomorrow morning.',
        entryId: 'e1',
        timestamp: '2026-05-10T10:15:00.000Z',
      },
      {
        role: 'assistant',
        text: 'Scheduled for tomorrow morning.',
        entryId: 'e2',
        timestamp: '2026-05-10T10:16:00.000Z',
      },
    ]);
    vi.unstubAllEnvs();
  });
});
