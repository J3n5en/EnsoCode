import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SESSION_RECAP_IDLE_THRESHOLD_MS } from '../services/sessionRecap';

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  completeText: vi.fn(async () => 'Finished wiring the recap IPC and verified model fallback.'),
  resolveModelSelection: vi.fn((providerId: string, modelId: string) => ({
    ok: true as const,
    selection: { config: { settingsProviderId: providerId, modelId } },
  })),
  readSettings: vi.fn((): unknown => ({ 'enso-settings': { state: {} } })),
  isMainRenderer: vi.fn(() => true),
}));

vi.mock('@platform', () => ({
  ipcMain: {
    handle: vi.fn((channel: string, handler: (...args: unknown[]) => unknown) => {
      mocks.handlers.set(channel, handler);
    }),
  },
}));
vi.mock('../services/renderers', () => ({ isMainRenderer: mocks.isMainRenderer }));
vi.mock('./settings', () => ({ readSettings: mocks.readSettings }));
vi.mock('../services/oauthProviders', () => ({
  readStoredOauthCredentialKeys: async () => new Set<string>(),
}));
vi.mock('../services/agentHost', () => ({
  completeText: mocks.completeText,
  resolveModelSelection: mocks.resolveModelSelection,
}));

import { registerSessionRecapHandlers, SESSION_RECAP_IPC_CHANNELS } from './sessionRecap';

const sender = { sender: { id: 1 } };
const invoke = (channel: string, ...args: unknown[]) =>
  mocks.handlers.get(channel)?.(sender, ...args) as Promise<Record<string, unknown>>;

const BASE_TIME = Date.parse('2026-06-15T10:00:00.000Z');

const validRequest = {
  sessionId: 'sess-1',
  lastActivityAt: BASE_TIME,
  nowMs: BASE_TIME + SESSION_RECAP_IDLE_THRESHOLD_MS + 30_000,
  recentActivity: [
    { role: 'user', text: 'Wire session recap handler' },
    { role: 'assistant', text: 'Registered IPC channels and model chain.' },
  ],
  language: 'en',
  sessionModel: { providerId: 'session-p', modelId: 'session-m' },
};

beforeEach(() => {
  mocks.handlers.clear();
  vi.clearAllMocks();
  registerSessionRecapHandlers();
});

describe('session recap IPC', () => {
  it('blocks non-main renderer callers', async () => {
    mocks.isMainRenderer.mockReturnValueOnce(false);
    expect(await invoke(SESSION_RECAP_IPC_CHANNELS.GENERATE, validRequest)).toMatchObject({
      ok: false,
      error: 'not authorized',
      displayOnly: true,
      persistedToTranscript: false,
    });
    expect(mocks.completeText).not.toHaveBeenCalled();
  });

  it('reuses titleSummaryModel -> defaultModel -> sessionModel candidate chain', async () => {
    mocks.readSettings.mockReturnValue({
      'enso-settings': {
        state: {
          titleSummaryModel: { providerId: 'title-p', modelId: 'title-m' },
          defaultModel: { providerId: 'default-p', modelId: 'default-m' },
        },
      },
    });

    const result = await invoke(SESSION_RECAP_IPC_CHANNELS.GENERATE, validRequest);
    expect(result).toMatchObject({
      ok: true,
      recap: 'Finished wiring the recap IPC and verified model fallback.',
      cached: false,
      displayOnly: true,
      persistedToTranscript: false,
    });
    expect(mocks.completeText).toHaveBeenCalledWith(
      expect.objectContaining({
        candidates: [
          { settingsProviderId: 'title-p', modelId: 'title-m' },
          { settingsProviderId: 'default-p', modelId: 'default-m' },
          { settingsProviderId: 'session-p', modelId: 'session-m' },
        ],
        reasoning: 'off',
      })
    );
  });

  it('supports dismiss to clear in-memory cache without touching transcript', async () => {
    mocks.readSettings.mockReturnValue({
      'enso-settings': {
        state: {
          titleSummaryModel: { providerId: 'title-p', modelId: 'title-m' },
        },
      },
    });

    await invoke(SESSION_RECAP_IPC_CHANNELS.GENERATE, validRequest);
    expect(await invoke(SESSION_RECAP_IPC_CHANNELS.DISMISS, { sessionId: 'sess-1' })).toEqual({
      ok: true,
    });
    // 清理缓存后再次请求会重新调用模型
    await invoke(SESSION_RECAP_IPC_CHANNELS.GENERATE, validRequest);
    expect(mocks.completeText).toHaveBeenCalledTimes(2);
  });
});
