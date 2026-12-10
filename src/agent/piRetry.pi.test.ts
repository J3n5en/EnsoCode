import type { AssistantMessage } from '@earendil-works/pi-ai';
import { isRetryableAssistantError } from '@earendil-works/pi-ai/utils/retry';
import { describe, expect, it } from 'vitest';

const failed = (errorMessage: string): AssistantMessage => ({
  role: 'assistant',
  content: [],
  api: 'google-interactions',
  provider: 'google-ai-ultra',
  model: 'gemini-4-neon',
  usage: {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  },
  stopReason: 'error',
  errorMessage,
  timestamp: 1,
});

/**
 * 与 pi 的重试策略的契约：
 * - 1.8 修好 Google 的 MALFORMED_RESPONSE 自动重试，升级后不能回归；
 * - upstream stream ended before the response was complete 是我们自己打的两个 dist patch
 *   （pi-ai 与 pi-coding-agent 的 bundle），这里锁住，免得将来升级时 patch 静默失效。
 */
describe('pi 重试策略契约', () => {
  it('Google 的 MALFORMED_RESPONSE 会被自动重试', () => {
    expect(isRetryableAssistantError(failed('Provider stopped with: MALFORMED_RESPONSE'))).toBe(
      true
    );
  });

  it('网关中途断流的 upstream stream ended… 仍按可重试处理（本地 patch 生效）', () => {
    expect(
      isRetryableAssistantError(failed('upstream stream ended before the response was complete'))
    ).toBe(true);
  });

  it('配额类错误不重试，避免空转', () => {
    expect(isRetryableAssistantError(failed('insufficient_quota'))).toBe(false);
  });
});
