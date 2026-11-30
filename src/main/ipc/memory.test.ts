import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { MemoryV2Doc, MemoryV2SpaceSummary } from '@shared/memory/v2';
import { IPC_CHANNELS } from '@shared/types/ipc';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let tempUserData = '';
const handlers = new Map<
  string,
  (event: { sender: { id: number } }, ...args: unknown[]) => unknown
>();
const broadcasts: string[] = [];
const openPathMock = vi.fn().mockResolvedValue('');

vi.mock('@platform', () => ({
  app: {
    getPath: (name: string) => (name === 'userData' ? tempUserData : tmpdir()),
  },
  ipcMain: {
    handle: (
      channel: string,
      fn: (event: { sender: { id: number } }, ...args: unknown[]) => unknown
    ) => {
      handlers.set(channel, fn);
    },
  },
  shell: {
    openPath: (...args: unknown[]) => openPathMock(...args),
  },
}));

vi.mock('../services/renderers', () => ({
  isMainRenderer: (id: number) => id === 1,
  broadcastToRenderers: (channel: string) => {
    broadcasts.push(channel);
  },
}));

vi.mock('./settings', () => ({
  readSettingsState: () => ({
    projects: [{ id: 'p1', name: 'EnsoCode' }],
  }),
}));

vi.mock('./agent', () => ({
  getSourceAuthorityRegistry: () => null,
}));

import { closeMemoryDb } from '../services/memoryHost';
import { registerMemoryHandlers } from './memory';

const TRUSTED = { sender: { id: 1 } };
const UNTRUSTED = { sender: { id: 999 } };

function invoke(channel: string, event: { sender: { id: number } }, ...args: unknown[]) {
  const fn = handlers.get(channel);
  if (!fn) throw new Error(`No handler registered for ${channel}`);
  return fn(event, ...args);
}

describe('memory IPC (Memory v2)', () => {
  beforeEach(() => {
    tempUserData = fs.mkdtempSync(path.join(tmpdir(), 'enso-mem-ipc-v2-'));
    handlers.clear();
    broadcasts.length = 0;
    openPathMock.mockClear();
    closeMemoryDb();
    registerMemoryHandlers();
  });

  afterEach(() => {
    closeMemoryDb();
    if (tempUserData) fs.rmSync(tempUserData, { recursive: true, force: true });
  });

  it('v2 读写、搜索、目录树、打开目录与删除全链路正常且拦截非可信窗口', async () => {
    // 非可信窗口一律拒写与返空
    const badWrite = (await invoke(IPC_CHANNELS.MEMORY_V2_WRITE, UNTRUSTED, {
      spaceId: 'global',
      relPath: 'preferences/style.md',
      body: 'should fail',
    })) as { ok: boolean };
    expect(badWrite.ok).toBe(false);

    // 正常写入项目记忆
    const writeRes = (await invoke(IPC_CHANNELS.MEMORY_V2_WRITE, TRUSTED, {
      spaceId: 'proj:p1',
      relPath: 'decisions/v2.md',
      title: 'Memory v2 定案',
      abstract: 'Markdown + FTS5',
      keywords: ['Markdown', 'FTS5', 'memory'],
      body: '采用本地 Markdown 目录与 FTS5 索引。',
    })) as { ok: boolean; doc?: MemoryV2Doc };
    expect(writeRes.ok).toBe(true);
    expect(broadcasts).toContain(IPC_CHANNELS.MEMORY_CHANGED);

    // 列出空间并用项目名标注（而非裸 proj:p1）
    const spaces = (await invoke(IPC_CHANNELS.MEMORY_V2_SPACES, TRUSTED)) as MemoryV2SpaceSummary[];
    expect(spaces.length).toBe(1);
    expect(spaces[0].label).toBe('EnsoCode');
    expect(spaces[0].docs[0].relPath).toBe('decisions/v2.md');

    // 搜索命中 & 无关查询返回空
    const hits = (await invoke(IPC_CHANNELS.MEMORY_V2_SEARCH, TRUSTED, {
      query: 'Markdown FTS5',
    })) as unknown[];
    expect(hits.length).toBe(1);
    const empty = (await invoke(IPC_CHANNELS.MEMORY_V2_SEARCH, TRUSTED, {
      query: 'Formula 1 Monaco strategy',
    })) as unknown[];
    expect(empty).toEqual([]);

    // 打开记忆目录
    const openRes = (await invoke(IPC_CHANNELS.MEMORY_V2_OPEN_FOLDER, TRUSTED)) as {
      ok: boolean;
      path?: string;
    };
    expect(openRes.ok).toBe(true);
    expect(openPathMock).toHaveBeenCalledWith(openRes.path);

    // 兼容既有 Bot / 秘书列表与详情接口
    const legacyList = (await invoke(IPC_CHANNELS.MEMORY_LIST, TRUSTED, {
      spaceId: 'proj:p1',
      limit: 20,
      offset: 0,
    })) as { items: { id: string; spaceLabel: string }[]; total: number };
    expect(legacyList.total).toBe(1);
    expect(legacyList.items[0].spaceLabel).toBe('EnsoCode');

    // 删除
    const delRes = (await invoke(IPC_CHANNELS.MEMORY_V2_DELETE, TRUSTED, {
      spaceId: 'proj:p1',
      relPath: 'decisions/v2.md',
    })) as { ok: boolean };
    expect(delRes.ok).toBe(true);
    const afterRead = await invoke(IPC_CHANNELS.MEMORY_V2_READ, TRUSTED, {
      spaceId: 'proj:p1',
      relPath: 'decisions/v2.md',
    });
    expect(afterRead).toBeNull();

    // 旧版离线模型清理：拒收非可信窗口，可信窗口仅删 models / chat-models 并广播变更
    const legacyDir = path.join(tempUserData, 'memory', 'models', 'local_potion');
    fs.mkdirSync(legacyDir, { recursive: true });
    fs.writeFileSync(path.join(legacyDir, 'model.bin'), Buffer.alloc(1024, 9));

    const badCleanup = (await invoke(IPC_CHANNELS.MEMORY_V2_CLEANUP_LEGACY_MODELS, UNTRUSTED)) as {
      ok: boolean;
    };
    expect(badCleanup.ok).toBe(false);
    expect(fs.existsSync(legacyDir)).toBe(true);

    broadcasts.length = 0;
    const goodCleanup = (await invoke(IPC_CHANNELS.MEMORY_V2_CLEANUP_LEGACY_MODELS, TRUSTED)) as {
      ok: boolean;
      removedCount: number;
      freedBytes: number;
    };
    expect(goodCleanup).toEqual({ ok: true, removedCount: 1, freedBytes: 1024 });
    expect(fs.existsSync(legacyDir)).toBe(false);
    expect(broadcasts).toContain(IPC_CHANNELS.MEMORY_CHANGED);
  });
});
