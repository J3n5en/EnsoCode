import { AGY_PLACEHOLDER_API_KEY } from '@shared/agy/constants';
import { describe, expect, it, vi } from 'vitest';

const agyBridge = vi.hoisted(() => ({ getAgyBridge: vi.fn() }));
vi.mock('./sessionBridge', () => ({ getAgyBridge: agyBridge.getAgyBridge }));

import { AGY_CONNECTION_CLOSED_CODE, AgyRpcError } from './connection';
import { agyProviderConfig, streamAgy } from './provider';

describe('agy provider config', () => {
  it('registers a placeholder key and always lists the default model', () => {
    expect(agyProviderConfig().apiKey).toBe(AGY_PLACEHOLDER_API_KEY);
    expect(agyProviderConfig().models?.some((model) => model.id === 'default')).toBe(true);
    expect(
      agyProviderConfig([{ id: 'gemini-x', name: 'Gemini X' }]).models?.map((model) => model.id)
    ).toEqual(['default', 'gemini-x']);
  });

  it('names the default model 默认, keeping the provider name for the provider', () => {
    const config = agyProviderConfig();
    expect(config.name).toBe('agy cli');
    expect(config.models?.[0]).toMatchObject({ id: 'default', name: '默认' });
  });

  it('declares thinkingLevelMap for xhigh/max models so pi does not clamp them to high', () => {
    const config = agyProviderConfig([
      {
        id: 'gemini-4-neon',
        name: 'Gemini Neon',
        thinkingLevels: ['low', 'medium', 'high', 'xhigh'],
      },
      {
        id: 'claude-opus-5-5',
        name: 'Claude Opus 5.5',
        thinkingLevels: ['low', 'medium', 'high'],
      },
    ]);
    const neon = config.models?.find((m) => m.id === 'gemini-4-neon');
    const opus = config.models?.find((m) => m.id === 'claude-opus-5-5');
    const def = config.models?.find((m) => m.id === 'default');
    expect(neon).toMatchObject({ thinkingLevelMap: { xhigh: 'xhigh' } });
    expect(opus).not.toHaveProperty('thinkingLevelMap');
    expect(def).toMatchObject({ thinkingLevelMap: { xhigh: 'xhigh' } });
  });

  it('keeps xhigh un-clamped for legacy cached models without thinkingLevels', () => {
    const config = agyProviderConfig([{ id: 'gemini-4-neon', name: 'Gemini Neon' }]);
    const neon = config.models?.find((m) => m.id === 'gemini-4-neon');
    expect(neon).toMatchObject({ thinkingLevelMap: { xhigh: 'xhigh' } });
  });

  it('流式中间态 stopReason 为 pending，结束才落定', async () => {
    let finish!: (result: unknown) => void;
    agyBridge.getAgyBridge.mockReturnValue({
      runTurn: vi.fn((hooks: { onText: (delta: string) => void }) => {
        hooks.onText('hi');
        return new Promise((resolve) => {
          finish = resolve;
        });
      }),
    });
    const stream = streamAgy(
      { id: 'default', name: '默认', provider: 'agy', api: 'agy' } as never,
      { messages: [] } as never
    );
    const iterator = stream[Symbol.asyncIterator]();
    const first = await iterator.next();
    expect(first.done).toBe(false);
    expect(first.value).toMatchObject({ type: 'start' });
    const startStopReason =
      !first.done && first.value.type === 'start' ? first.value.partial.stopReason : undefined;
    expect(startStopReason).toBe('pending');

    finish({
      stopReason: 'end_turn',
      text: 'hi',
      thinking: '',
      tools: [],
      sessionId: 'agy-session',
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
    });
    for (;;) {
      if ((await iterator.next()).done) break;
    }
    expect((await stream.result()).stopReason).toBe('stop');
    agyBridge.getAgyBridge.mockReset();
  });

  it('surfaces real connection-closed / crash stderr instead of falsely reporting signed-out', async () => {
    agyBridge.getAgyBridge.mockReturnValue({
      runTurn: vi.fn(() =>
        Promise.reject(
          new AgyRpcError(
            AGY_CONNECTION_CLOSED_CODE,
            'connection closed\n\nagy stderr:\nsegmentation fault'
          )
        )
      ),
    });
    const stream = streamAgy(
      { id: 'default', name: '默认', provider: 'agy', api: 'agy' } as never,
      { messages: [] } as never
    );
    const result = await stream.result();
    expect(result.stopReason).toBe('error');
    expect(result.errorMessage).toContain('segmentation fault');
    expect(result.errorMessage).not.toContain('not signed in');

    agyBridge.getAgyBridge.mockReturnValue({
      runTurn: vi.fn(() => Promise.reject(new AgyRpcError(-32000, 'Authentication required'))),
    });
    const signedOutStream = streamAgy(
      { id: 'default', name: '默认', provider: 'agy', api: 'agy' } as never,
      { messages: [] } as never
    );
    const signedOutResult = await signedOutStream.result();
    expect(signedOutResult.errorMessage).toContain('not signed in');
    agyBridge.getAgyBridge.mockReset();
  });
});
