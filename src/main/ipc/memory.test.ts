import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { MemoryDeletionImpact } from '@shared/memory/dto';
import type {
  MemoryV2Doc,
  MemoryV2DreamProgress,
  MemoryV2SpaceSummary,
  MemoryV2Stats,
} from '@shared/memory/v2';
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
    projects: [
      { id: 'p1', name: 'EnsoCode' },
      { id: 'p2', name: 'repo', path: '/x/repo', alias: '线上' },
    ],
  }),
}));

vi.mock('./agent', () => ({
  getSourceAuthorityRegistry: () => null,
}));

import { closeMemoryDb, getMemoryV2Service } from '../services/memoryHost';
import { registerMemoryHandlers } from './memory';

const TRUSTED = { sender: { id: 1 } };
const UNTRUSTED = { sender: { id: 999 } };

function invoke(channel: string, event: { sender: { id: number } }, ...args: unknown[]) {
  const fn = handlers.get(channel);
  if (!fn) throw new Error(`No handler registered for ${channel}`);
  return fn(event, ...args);
}

function statsWithSpace(spaceId: string): MemoryV2Stats {
  const dreamProgress: MemoryV2DreamProgress = {
    mode: 'deep',
    phase: 'verifying',
    completedSpaces: 0,
    totalSpaces: 1,
    currentSpaceId: spaceId,
    currentStep: 1,
    maxSteps: 4,
    codeChecks: 0,
    appliedChanges: 0,
    startedAt: '2026-01-01T00:00:00.000Z',
  };
  return {
    totalDocs: 0,
    totalSpaces: 0,
    diskBytes: 0,
    tombstoneCount: 0,
    diffCount: 0,
    lastDreamAt: null,
    pendingSessions: 0,
    hasV1Db: false,
    v1Migrated: false,
    dreamProgress,
  };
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

  it('深度整理进度附上空间展示名，未知项目保持原始 id', async () => {
    const spy = vi.spyOn(getMemoryV2Service(), 'getStats');
    try {
      spy.mockReturnValue(statsWithSpace('proj:p1'));
      const named = (await invoke(IPC_CHANNELS.MEMORY_V2_STATS, TRUSTED)) as MemoryV2Stats;
      expect(named.dreamProgress?.currentSpaceLabel).toBe('EnsoCode');

      spy.mockReturnValue(statsWithSpace('proj:p2'));
      const alias = (await invoke(IPC_CHANNELS.MEMORY_V2_STATS, TRUSTED)) as MemoryV2Stats;
      expect(alias.dreamProgress?.currentSpaceLabel).toBe('线上');

      spy.mockReturnValue(statsWithSpace('proj:gone'));
      const gone = (await invoke(IPC_CHANNELS.MEMORY_V2_STATS, TRUSTED)) as MemoryV2Stats;
      expect(gone.dreamProgress?.currentSpaceLabel).toBe('proj:gone');
    } finally {
      spy.mockRestore();
    }
  });

  it('delete-preview 从 v2 文档真实计算 MemoryDeletionImpact，不再返回占位形状', async () => {
    await invoke(IPC_CHANNELS.MEMORY_V2_WRITE, TRUSTED, {
      spaceId: 'global',
      relPath: 'decisions/keep.md',
      title: 'Keep me',
      body: 'keep this memory',
    });
    await invoke(IPC_CHANNELS.MEMORY_V2_WRITE, TRUSTED, {
      spaceId: 'proj:p1',
      relPath: 'decisions/delete.md',
      title: 'Delete me',
      body: 'remove this memory',
    });

    const preview = (await invoke(IPC_CHANNELS.MEMORY_DELETE_PREVIEW, TRUSTED, [
      'proj:p1/decisions/delete.md',
      'proj:p1/decisions/delete.md',
      'global/missing.md',
    ])) as MemoryDeletionImpact;
    expect(preview).toEqual({
      deleted: [
        {
          id: 'proj:p1/decisions/delete.md',
          title: 'Delete me',
          spaceId: 'proj:p1',
          role: 'target',
        },
      ],
      bridges: [],
      relations: [],
      crystalsUpdated: [],
      crystalsDemoted: [],
      releasedSources: 0,
    });
    expect(preview).not.toHaveProperty('memories');
    expect(preview).not.toHaveProperty('entitiesRemoved');

    // 不存在的 id、空列表、非法入参与非可信窗口都返回 null
    expect(
      await invoke(IPC_CHANNELS.MEMORY_DELETE_PREVIEW, TRUSTED, ['global/missing.md'])
    ).toBeNull();
    expect(await invoke(IPC_CHANNELS.MEMORY_DELETE_PREVIEW, TRUSTED, [])).toBeNull();
    expect(await invoke(IPC_CHANNELS.MEMORY_DELETE_PREVIEW, TRUSTED, [123])).toBeNull();
    expect(
      await invoke(IPC_CHANNELS.MEMORY_DELETE_PREVIEW, UNTRUSTED, ['global/decisions/keep.md'])
    ).toBeNull();

    // 真正删除后预览也回到 null，和删除行为一致
    await invoke(IPC_CHANNELS.MEMORY_DELETE, TRUSTED, 'proj:p1/decisions/delete.md');
    expect(
      await invoke(IPC_CHANNELS.MEMORY_DELETE_PREVIEW, TRUSTED, ['proj:p1/decisions/delete.md'])
    ).toBeNull();
  });

  it('delete-preview 对等价 id 写法按文档去重，只列一次', async () => {
    await invoke(IPC_CHANNELS.MEMORY_V2_WRITE, TRUSTED, {
      spaceId: 'proj:p1',
      relPath: 'decisions/dup.md',
      title: 'Dup',
      body: 'dup body',
    });

    const preview = (await invoke(IPC_CHANNELS.MEMORY_DELETE_PREVIEW, TRUSTED, [
      'proj:p1/decisions/dup.md',
      'proj:p1/decisions/dup',
    ])) as MemoryDeletionImpact;
    expect(preview.deleted).toEqual([
      { id: 'proj:p1/decisions/dup.md', title: 'Dup', spaceId: 'proj:p1', role: 'target' },
    ]);
  });

  it('delete-preview 与 delete 一致：磁盘文件被外部删掉但索引仍有记录时仍可预览并删除', async () => {
    await invoke(IPC_CHANNELS.MEMORY_V2_WRITE, TRUSTED, {
      spaceId: 'proj:p1',
      relPath: 'decisions/stale.md',
      title: 'Stale',
      body: 'stale body',
    });
    const mdPath = path.join(
      getMemoryV2Service().v2RootDir,
      'projects',
      'p1',
      'decisions',
      'stale.md'
    );
    expect(fs.existsSync(mdPath)).toBe(true);
    fs.unlinkSync(mdPath);

    const preview = (await invoke(IPC_CHANNELS.MEMORY_DELETE_PREVIEW, TRUSTED, [
      'proj:p1/decisions/stale.md',
    ])) as MemoryDeletionImpact;
    expect(preview.deleted).toEqual([
      { id: 'proj:p1/decisions/stale.md', title: 'Stale', spaceId: 'proj:p1', role: 'target' },
    ]);
    expect(await invoke(IPC_CHANNELS.MEMORY_DELETE, TRUSTED, 'proj:p1/decisions/stale.md')).toEqual(
      { ok: true }
    );
  });

  it('v2 IPC 支持按 sessionId 查询 diffs、单条安全 undoDiff（含 force）以及在 stats 暴露 lastDreamRun', async () => {
    const svc = getMemoryV2Service();
    const written = (await svc.invokeTool(
      'write',
      {
        path: 'preferences/runtime.md',
        title: 'Runtime',
        content: 'Use Node 22',
        sessionId: 'sess-ipc-1',
      },
      { projectId: 'p1' }
    )) as { diffId: string };
    expect(written.diffId).toBeTruthy();

    const sessionDiffs = (await invoke(IPC_CHANNELS.MEMORY_V2_DIFFS, TRUSTED, {
      sessionId: 'sess-ipc-1',
      limit: 10,
    })) as { id: string }[];
    expect(sessionDiffs.map((d) => d.id)).toEqual([written.diffId]);

    // 用户编辑该笔记后，经 IPC 发起安全 undoDiff 应报告冲突并跳过
    await invoke(IPC_CHANNELS.MEMORY_V2_WRITE, TRUSTED, {
      spaceId: 'proj:p1',
      relPath: 'preferences/runtime.md',
      body: 'Use Node 22 and pnpm 10',
    });
    const safeUndo = (await invoke(IPC_CHANNELS.MEMORY_V2_UNDO_DIFF, TRUSTED, {
      diffId: written.diffId,
      opIndex: 0,
    })) as { ok: boolean; conflicts?: { reason: string }[] };
    expect(safeUndo.ok).toBe(false);
    expect(safeUndo.conflicts?.[0]?.reason).toBe('modified_since_diff');

    // 显式 force: true 后成功撤回
    const forced = (await invoke(IPC_CHANNELS.MEMORY_V2_UNDO_DIFF, TRUSTED, {
      diffId: written.diffId,
      opIndex: 0,
      force: true,
    })) as { ok: boolean; restored: number };
    expect(forced.ok).toBe(true);
    expect(forced.restored).toBe(1);

    // 触发无模型 dreamNow，验证 stats IPC 暴露 lastDreamRun 失败信息
    await invoke(IPC_CHANNELS.MEMORY_V2_DREAM_NOW, TRUSTED, { mode: 'fast' });
    const stats = (await invoke(IPC_CHANNELS.MEMORY_V2_STATS, TRUSTED)) as {
      lastDreamRun?: { ok: boolean; reason: string | null } | null;
    };
    expect(stats.lastDreamRun).toMatchObject({ ok: false, reason: 'no_model' });
  });

  it('撤回请求的 opIndex / relPath 不合法时拒绝，不会放大成撤回整批', async () => {
    const service = getMemoryV2Service();
    const written = (await service.invokeTool(
      'write',
      { path: 'context/keep.md', title: 'Keep', content: 'Keep this note.' },
      null
    )) as { diffId: string };
    for (const bad of [{ opIndex: '0' }, { opIndex: 0.5 }, { opIndex: null }, { relPath: ' ' }]) {
      expect(
        await invoke(IPC_CHANNELS.MEMORY_V2_UNDO_DIFF, TRUSTED, {
          diffId: written.diffId,
          force: true,
          ...bad,
        })
      ).toMatchObject({ ok: false, restored: 0 });
    }
    expect(service.readDoc('global', 'context/keep.md')?.body).toBe('Keep this note.');
  });
});
