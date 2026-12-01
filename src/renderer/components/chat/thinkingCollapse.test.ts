import { describe, expect, it } from 'vitest';
import { thinkingToggleAtEpoch } from './thinkingCollapse';

describe('thinkingToggleAtEpoch', () => {
  it('同一代数原样返回手动展开态', () => {
    for (const toggled of [null, true, false]) {
      expect(thinkingToggleAtEpoch({ toggled, epoch: 3 }, 3)).toBe(toggled);
    }
  });

  it('落态之后发生过「收起全部」时一律视为手动收起', () => {
    for (const toggled of [null, true, false]) {
      expect(thinkingToggleAtEpoch({ toggled, epoch: 0 }, 1)).toBe(false);
      expect(thinkingToggleAtEpoch({ toggled, epoch: 2 }, 5)).toBe(false);
    }
  });
});
