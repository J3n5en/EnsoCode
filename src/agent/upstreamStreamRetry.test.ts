import { type AssistantMessage, isRetryableAssistantError } from '@earendil-works/pi-ai';
import { describe, expect, it } from 'vitest';

const error = (errorMessage: string) => ({ stopReason: 'error', errorMessage }) as AssistantMessage;

const UPSTREAM =
  'The upstream stream ended before the response was complete. (request id: 20261105051007113059483c1sSXqTh)';

describe('upstream stream cutoff', () => {
  it('网关在回复完成前掐断流时，按可重试错误处理', () => {
    expect(isRetryableAssistantError(error(UPSTREAM))).toBe(true);
  });
});
