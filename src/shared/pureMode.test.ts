import { describe, expect, it } from 'vitest';
import {
  DEFAULT_PURE_MODE_KEEP_TURNS,
  isPureModeKeepTurns,
  normalizePureModeKeepTurns,
  PURE_MODE_KEEP_TURNS,
} from './pureMode';

describe('pureMode', () => {
  it('只接受预设的保留轮次数', () => {
    for (const value of PURE_MODE_KEEP_TURNS) {
      expect(isPureModeKeepTurns(value)).toBe(true);
      expect(normalizePureModeKeepTurns(value)).toBe(value);
    }
    for (const invalid of [0, 4, 24, 100, '5', null, undefined]) {
      expect(isPureModeKeepTurns(invalid)).toBe(false);
      expect(normalizePureModeKeepTurns(invalid)).toBe(DEFAULT_PURE_MODE_KEEP_TURNS);
    }
  });
});
