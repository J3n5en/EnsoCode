import { describe, expect, it } from 'vitest';
import { sessionLockedFromInfo } from './session';

describe('Windows session lock state', () => {
  it('reads the active session flag independently of the session id and padding', () => {
    expect(sessionLockedFromInfo(new Uint32Array([1, 1, 17, 0, 0]))).toBe(true);
    expect(sessionLockedFromInfo(new Uint32Array([1, 0, 17, 0, 1]))).toBe(false);
  });

  it.each([
    ['short result', [1, 0, 1, 0]],
    ['unknown level', [2, 0, 1, 0, 1]],
    ['disconnected session', [1, 0, 1, 4, 1]],
    ['unknown flag', [1, 0, 1, 0, 0xffffffff]],
  ] as const)('does not infer an unlock from a %s', (_, info) => {
    expect(sessionLockedFromInfo(info)).toBeNull();
  });
});
