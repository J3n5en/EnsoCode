import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { IPC_CHANNELS } from '@shared/types/ipc';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const userData = mkdtempSync(path.join(tmpdir(), 'enso-held-queue-'));
const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  desktop: null as unknown,
}));

vi.mock('./bots', () => ({ syncBotModeServices: vi.fn(), syncBotDiscussMode: vi.fn() }));
vi.mock('../services/modelDirectory', () => ({ notifyModelDirectorySettingsChanged: () => {} }));
vi.mock('../services/providerApi', () => ({ listModels: vi.fn() }));
vi.mock('electron', () => ({
  app: { getPath: () => userData, on: vi.fn() },
  ipcMain: {
    handle: (channel: string, handler: (...args: unknown[]) => unknown) =>
      mocks.handlers.set(channel, handler),
  },
}));
vi.mock('../services/uiHost', async () =>
  (await import('../../../test/helpers/localUi')).mockUiHost(() => [], {
    mainContents: () => mocks.desktop as never,
  })
);

const settings = await import('./settings');
const { addRemoteSender, RemoteSender } = await import('../services/remoteRenderer/senders');
settings.registerSettingsHandlers();

type Page = { id: number };
type Stored = { value: { state: { conversations: Record<string, Row> } }; seq: number };
type Row = Record<string, unknown>;

class DesktopPage extends EventEmitter {
  id = 1;
  send = vi.fn();
}

const read = async (page: Page) =>
  (await mocks.handlers.get(IPC_CHANNELS.CONVERSATIONS_READ)?.({ sender: page })) as Stored;
const queue = () => settings.readPersistedConversation('c')?.queuedMessages;
const HELD = [{ id: 'q1', text: 'B old', held: true }];
const RELEASED = [{ id: 'q1', text: 'B old' }];

/** 页面读到会话后点了编辑，写回带上 held */
async function startEditing(page: Page): Promise<void> {
  const { value, seq } = await read(page);
  const next = structuredClone(value);
  next.state.conversations.c.queuedMessages = HELD;
  await mocks.handlers.get(IPC_CHANNELS.SETTINGS_WRITE_KEY)?.(
    { sender: page },
    'enso-conversations',
    next,
    seq
  );
  expect(queue()).toEqual(HELD);
}

const phonePage = () => {
  const phone = new RemoteSender('pair', crypto.randomUUID(), 'main', () => {});
  addRemoteSender(phone);
  return phone;
};

describe('编辑中的页面不在了，held 不能永远留着', () => {
  let desktop: DesktopPage;

  beforeEach(() => {
    desktop = new DesktopPage();
    mocks.desktop = desktop;
    settings.patchConversationsState((state) => {
      state.conversations.c = { id: 'c', title: 'c', queuedMessages: RELEASED };
      state.order = ['c'];
    });
  });

  afterAll(() => {
    settings.flushSettings();
    rmSync(userData, { recursive: true, force: true });
  });

  it('应用重启：盘上遗留的 held 没有页面认领，读回时已解除', async () => {
    settings.patchConversationsState((state) => {
      state.conversations.c = { ...state.conversations.c, queuedMessages: HELD };
    });

    const { value } = await read(desktop);

    expect(value.state.conversations.c.queuedMessages).toEqual(RELEASED);
    expect(queue()).toEqual(RELEASED);
  });

  it('手机断开：它编辑的那条解除 held 并推给桌面；页面还在时不动', async () => {
    const phone = phonePage();
    await startEditing(phone);
    settings.releaseOrphanedHolds();
    expect(queue()).toEqual(HELD);

    desktop.send.mockClear();
    phone.destroy();
    settings.releaseOrphanedHolds();

    expect(queue()).toEqual(RELEASED);
    expect(desktop.send).toHaveBeenCalledWith(
      IPC_CHANNELS.CONVERSATIONS_PATCH,
      expect.objectContaining({
        upserts: { c: { set: { queuedMessages: RELEASED }, unset: [] } },
      })
    );
  });

  it('桌面关窗：剩下的手机还在线也能解除桌面留下的 held', async () => {
    const phone = phonePage();
    await startEditing(desktop);
    mocks.desktop = null;
    settings.releaseOrphanedHolds();
    expect(queue()).toEqual(RELEASED);
    phone.destroy();
  });

  it('桌面刷新解除刷新前的编辑；同一页面只是重读（写回被拒后重新水合）则保留', async () => {
    await startEditing(desktop);
    await read(desktop);
    expect(queue()).toEqual(HELD);

    desktop.emit('did-navigate');
    const { value } = await read(desktop);
    expect(value.state.conversations.c.queuedMessages).toEqual(RELEASED);
  });
});
