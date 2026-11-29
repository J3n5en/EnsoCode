import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CursorSdkModule } from '../../agent/cursorSdk/sdkLoader';

const mockSdkState = vi.hoisted(() => ({
  installed: false,
  module: null as CursorSdkModule | null,
}));

vi.mock('./cursorSdkInstall', () => ({
  cursorSdkAgentDataDir: () => '/fake/agent-data',
  cursorSdkStatus: () => ({
    supported: true,
    installed: mockSdkState.installed,
    version: '1.5.2',
  }),
}));

vi.mock('../../agent/cursorSdk/sdkLoader', () => ({
  isCursorSdkInstalled: () => mockSdkState.installed,
  loadCursorSdkModule: async () => {
    if (!mockSdkState.installed || !mockSdkState.module) {
      throw new Error('Cursor SDK runtime is not installed.');
    }
    return mockSdkState.module;
  },
}));

vi.mock('./proxyConfig', () => ({
  getProxyConfig: () => ({
    whenReady: async () => true,
  }),
}));

import { listModels, testProvider } from './providerApi';

afterEach(() => {
  mockSdkState.installed = false;
  mockSdkState.module = null;
});

describe('providerApi cursor-sdk', () => {
  it('returns actionable error when Cursor SDK is not installed yet', async () => {
    mockSdkState.installed = false;
    const listRes = await listModels({
      api: 'cursor-sdk',
      apiKey: 'grok_secret_123',
      baseUrl: 'https://api.cursor.com',
    });
    expect(listRes.ok).toBe(false);
    expect(listRes.error).toMatch(/Install Cursor SDK/i);

    const testRes = await testProvider({
      api: 'cursor-sdk',
      apiKey: 'grok_secret_123',
      baseUrl: 'https://api.cursor.com',
    });
    expect(testRes.ok).toBe(false);
    expect(testRes.message).toMatch(/Install Cursor SDK/i);
  });

  it('lists models, tests connectivity, and redacts API key on upstream errors', async () => {
    mockSdkState.installed = true;
    mockSdkState.module = {
      JsonlLocalAgentStore: class {},
      configureCursorSdk: () => {},
      Agent: {
        create: async () => {
          throw new Error('unused');
        },
        resume: async () => {
          throw new Error('unused');
        },
      },
      Cursor: {
        me: async ({ apiKey } = {}) => {
          if (apiKey === 'grok_bad_secret') {
            throw new Error(`Unauthorized token grok_bad_secret rejected`);
          }
          return { apiKeyName: 'Team Key', userEmail: 'dev@example.com' };
        },
        models: {
          list: async ({ apiKey } = {}) => {
            if (apiKey === 'grok_bad_secret') {
              throw new Error(`Invalid key grok_bad_secret`);
            }
            return [
              { id: 'composer-2.5', displayName: 'Composer 2.5' },
              { id: 'grok-4.6', displayName: 'Grok 4.6' },
            ];
          },
        },
      },
    };

    const listRes = await listModels({
      api: 'cursor-sdk',
      apiKey: 'grok_good_key',
      baseUrl: '',
    });
    expect(listRes).toEqual({
      ok: true,
      models: [{ id: 'composer-2.5' }, { id: 'grok-4.6' }],
    });

    const okTest = await testProvider(
      { api: 'cursor-sdk', apiKey: 'grok_good_key', baseUrl: '' },
      'composer-2.5'
    );
    expect(okTest.ok).toBe(true);

    const missingModelTest = await testProvider(
      { api: 'cursor-sdk', apiKey: 'grok_good_key', baseUrl: '' },
      'nonexistent-model'
    );
    expect(missingModelTest.ok).toBe(false);
    expect(missingModelTest.message).toContain('nonexistent-model');

    const badKeyList = await listModels({
      api: 'cursor-sdk',
      apiKey: 'grok_bad_secret',
      baseUrl: '',
    });
    expect(badKeyList.ok).toBe(false);
    expect(badKeyList.error).not.toContain('grok_bad_secret');
  });
});
