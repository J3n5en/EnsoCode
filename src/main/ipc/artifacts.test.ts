import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { IPC_CHANNELS } from '@shared/types/ipc';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { writeArtifact } from '../../agent/artifacts/store';

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  userDataDir: '',
  isMainRenderer: vi.fn(() => true),
  openPath: vi.fn(async () => ''),
  openExternal: vi.fn(async () => {}),
  showItemInFolder: vi.fn(),
  broadcastToRenderers: vi.fn(),
}));

vi.mock('@platform', () => ({
  app: {
    getPath: vi.fn((name: string) =>
      name === 'userData' ? mocks.userDataDir : path.join(mocks.userDataDir, name)
    ),
    once: vi.fn(),
  },
  ipcMain: {
    handle: vi.fn((channel: string, handler: (...args: unknown[]) => unknown) => {
      mocks.handlers.set(channel, handler);
    }),
  },
  shell: {
    openPath: mocks.openPath,
    openExternal: mocks.openExternal,
    showItemInFolder: mocks.showItemInFolder,
  },
}));
vi.mock('../services/renderers', () => ({
  isMainRenderer: mocks.isMainRenderer,
  broadcastToRenderers: mocks.broadcastToRenderers,
}));

import { registerArtifactHandlers, setArtifactDesktopBridge } from './artifacts';

const sender = { sender: { id: 1 } };
const invoke = <T = unknown>(channel: string, ...args: unknown[]) =>
  mocks.handlers.get(channel)?.(sender, ...args) as Promise<T> | T;

describe('main/ipc/artifacts security boundaries', () => {
  beforeEach(() => {
    mocks.userDataDir = mkdtempSync(path.join(tmpdir(), 'enso-ipc-artifacts-'));
    mocks.handlers.clear();
    vi.clearAllMocks();
    mocks.isMainRenderer.mockReturnValue(true);
    setArtifactDesktopBridge(null);
    registerArtifactHandlers();
  });

  afterEach(() => {
    rmSync(mocks.userDataDir, { recursive: true, force: true });
  });

  it('拒绝非主渲染进程调用所有产物读写/监听/打开通道', async () => {
    const agentDir = path.join(mocks.userDataDir, 'agent');
    writeArtifact({
      agentDataDir: agentDir,
      conversationId: 'conv-1',
      relPath: 'report.md',
      content: '# secret',
    });

    mocks.isMainRenderer.mockReturnValue(false);
    expect(invoke(IPC_CHANNELS.ARTIFACTS_LIST, { conversationId: 'conv-1' })).toEqual([]);
    expect(
      invoke(IPC_CHANNELS.ARTIFACTS_READ, { conversationId: 'conv-1', relPath: 'report.md' })
    ).toMatchObject({ ok: false });
    expect(invoke(IPC_CHANNELS.ARTIFACTS_WATCH, { conversationId: 'conv-1' })).toBe(false);
    expect(
      invoke(IPC_CHANNELS.ARTIFACTS_SAVE_EDIT, {
        conversationId: 'conv-1',
        relPath: 'report.md',
        content: 'tampered',
      })
    ).toMatchObject({ ok: false });
    expect(
      invoke(IPC_CHANNELS.ARTIFACTS_DELETE, { conversationId: 'conv-1', relPath: 'report.md' })
    ).toBe(false);
    expect(
      await invoke(IPC_CHANNELS.ARTIFACTS_OPEN_WINDOW, {
        conversationId: 'conv-1',
        relPath: 'report.md',
      })
    ).toMatchObject({ ok: false });
    expect(mocks.openPath).not.toHaveBeenCalled();
  });

  it('ARTIFACTS_OPEN_WINDOW 对脚本/可执行产物仅定位不直接 shell.openPath 执行', async () => {
    const agentDir = path.join(mocks.userDataDir, 'agent');
    const sh = writeArtifact({
      agentDataDir: agentDir,
      conversationId: 'conv-exec',
      relPath: 'run.sh',
      content: '#!/bin/sh\necho hi\n',
    });
    if (process.platform !== 'win32') chmodSync(sh.absolutePath, 0o755);

    const res = await invoke<{ ok: boolean }>(IPC_CHANNELS.ARTIFACTS_OPEN_WINDOW, {
      conversationId: 'conv-exec',
      relPath: 'run.sh',
    });
    expect(res).toEqual({ ok: true });
    expect(mocks.openPath).not.toHaveBeenCalled();
    expect(mocks.showItemInFolder).toHaveBeenCalledWith(sh.absolutePath);
  });
});
