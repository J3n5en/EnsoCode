import { IPC_CHANNELS } from '@shared/types/ipc';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { handlers, callUi } = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, raw: unknown) => unknown>(),
  callUi: vi.fn(),
}));

vi.mock('@platform', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@platform')>()),
  ipcMain: {
    handle: (channel: string, handler: (event: unknown, raw: unknown) => unknown) =>
      handlers.set(channel, handler),
    on: vi.fn(),
  },
}));
vi.mock('../services/extensionPlugins', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/extensionPlugins')>()),
  getExtensionPlugins: () => ({
    callUi,
    onChange: vi.fn(),
    onNotice: vi.fn(),
    onSessionBadgesChange: vi.fn(),
  }),
}));

import { registerExtensionPluginHandlers } from './extensionPlugins';

const secret = 'sk-proj-secret1234567890';

const call = (method: string) =>
  handlers.get(IPC_CHANNELS.EXTENSION_PLUGINS_CALL)?.(
    { sender: { id: 1 } },
    { pluginId: 'example.demo', method, payload: { id: 'bad' }, sessionId: null }
  );

describe('插件调用失败的错误文案', () => {
  beforeEach(() => {
    registerExtensionPluginHandlers();
    callUi.mockRejectedValue(new Error(`HTTP 401 for key ${secret}`));
  });

  it('命令失败由宿主弹提示：错误里的密钥先打码', async () => {
    await expect(call('command.run')).resolves.toEqual({
      ok: false,
      error: 'HTTP 401 for key [REDACTED]',
    });
  });

  it('插件自己的界面调自己的方法：错误原样回传', async () => {
    await expect(call('renderer.call')).resolves.toEqual({
      ok: false,
      error: `HTTP 401 for key ${secret}`,
    });
  });
});
