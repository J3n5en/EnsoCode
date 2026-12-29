import { IPC_CHANNELS } from '@shared/types/ipc';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  completeText: vi.fn(async () => 'Run the test suite'),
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

import { registerIntentPredictionHandlers } from './intentPrediction';

const sender = { sender: { id: 1 } };
const invoke = (channel: string, ...args: unknown[]) =>
  mocks.handlers.get(channel)?.(sender, ...args) as Promise<Record<string, unknown>>;

const validRequest = {
  requestId: 'req-1',
  conversationId: 'conv-1',
  turnId: 'turn-1',
  turns: [{ user: 'Fix lint errors', assistant: 'Fixed all lint errors. Ready to run tests?' }],
  language: 'en',
  sessionModel: { providerId: 'session-p', modelId: 'session-m' },
};

beforeEach(() => {
  mocks.handlers.clear();
  vi.clearAllMocks();
  registerIntentPredictionHandlers();
});

describe('intent prediction IPC', () => {
  it('blocks non-main renderer callers', async () => {
    mocks.isMainRenderer.mockReturnValueOnce(false);
    expect(await invoke(IPC_CHANNELS.INTENT_PREDICT, validRequest)).toMatchObject({
      ok: false,
      error: 'not authorized',
    });
    mocks.isMainRenderer.mockReturnValueOnce(false);
    expect(await invoke(IPC_CHANNELS.INTENT_PREDICT_ABORT, { requestId: 'req-1' })).toEqual({
      ok: false,
      error: 'not authorized',
    });
    expect(mocks.completeText).not.toHaveBeenCalled();
  });

  it('returns disabled when intentPredictionEnabled is not true', async () => {
    mocks.readSettings.mockReturnValue({
      'enso-settings': { state: { intentPredictionEnabled: false } },
    });
    expect(await invoke(IPC_CHANNELS.INTENT_PREDICT, validRequest)).toMatchObject({
      ok: false,
      code: 'disabled',
    });
    expect(mocks.completeText).not.toHaveBeenCalled();
  });

  it('resolves intentPredictionModel -> defaultModel -> sessionModel and ignores titleSummaryModel', async () => {
    mocks.readSettings.mockReturnValue({
      'enso-settings': {
        state: {
          intentPredictionEnabled: true,
          intentPredictionModel: { providerId: 'intent-p', modelId: 'intent-m' },
          titleSummaryModel: { providerId: 'title-p', modelId: 'title-m' },
          defaultModel: { providerId: 'default-p', modelId: 'default-m' },
        },
      },
    });
    expect(await invoke(IPC_CHANNELS.INTENT_PREDICT, validRequest)).toEqual({
      ok: true,
      suggestion: 'Run the test suite',
      cached: false,
    });
    expect(mocks.completeText).toHaveBeenCalledWith(
      expect.objectContaining({
        candidates: [
          { settingsProviderId: 'intent-p', modelId: 'intent-m' },
          { settingsProviderId: 'default-p', modelId: 'default-m' },
          { settingsProviderId: 'session-p', modelId: 'session-m' },
        ],
        timeoutMs: 15_000,
        maxTokens: 256,
        reasoning: 'off',
      })
    );
  });

  it('intentPredictionModel 为 null 时回退 defaultModel，不落到 titleSummaryModel', async () => {
    mocks.readSettings.mockReturnValue({
      'enso-settings': {
        state: {
          intentPredictionEnabled: true,
          intentPredictionModel: null,
          titleSummaryModel: { providerId: 'title-p', modelId: 'title-m' },
          defaultModel: { providerId: 'default-p', modelId: 'default-m' },
        },
      },
    });
    expect(await invoke(IPC_CHANNELS.INTENT_PREDICT, validRequest)).toEqual({
      ok: true,
      suggestion: 'Run the test suite',
      cached: false,
    });
    expect(mocks.completeText).toHaveBeenCalledWith(
      expect.objectContaining({
        candidates: [
          { settingsProviderId: 'default-p', modelId: 'default-m' },
          { settingsProviderId: 'session-p', modelId: 'session-m' },
        ],
      })
    );
    expect(mocks.resolveModelSelection.mock.calls.map((call) => call[0])).toEqual([
      'default-p',
      'session-p',
    ]);
  });

  it('rejects malformed requests and forwards abort requests', async () => {
    expect(await invoke(IPC_CHANNELS.INTENT_PREDICT, { requestId: '' })).toMatchObject({
      ok: false,
      code: 'invalid-request',
    });
    expect(await invoke(IPC_CHANNELS.INTENT_PREDICT_ABORT, { requestId: 'missing' })).toEqual({
      ok: false,
      error: 'not running',
    });
  });
});
