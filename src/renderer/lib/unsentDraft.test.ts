import { beforeEach, describe, expect, it, vi } from 'vitest';

const reportDraft = vi.fn();
const reportInput = vi.fn();
vi.stubGlobal('window', {
  electronAPI: {
    updater: { reportUnsentDraft: reportDraft, reportInputActivity: reportInput },
  },
});

const {
  installInputActivityMonitor,
  reportInputActivity,
  resetInputActivityThrottle,
  setUnsentDraft,
} = await import('./unsentDraft');

beforeEach(() => {
  reportDraft.mockReset();
  reportInput.mockReset();
  resetInputActivityThrottle();
});

describe('setUnsentDraft', () => {
  it('任一输入框有草稿就报有，全部清空才报没有；没变化不重复报', () => {
    setUnsentDraft('a', true);
    setUnsentDraft('b', true);
    setUnsentDraft('a', false);
    expect(reportDraft.mock.calls).toEqual([[true]]);
    setUnsentDraft('b', false);
    setUnsentDraft('b', false);
    expect(reportDraft.mock.calls).toEqual([[true], [false]]);
  });
});

describe('input activity monitor', () => {
  it('首键立即上报，节流窗口内去重，过窗后再次上报', () => {
    reportInputActivity(1000);
    reportInputActivity(1500);
    reportInputActivity(1999);
    reportInputActivity(2000);
    expect(reportInput).toHaveBeenCalledTimes(2);
  });

  it('监听 keydown/input/compositionstart，忽略纯修饰键，卸载后不再触发', () => {
    const target = new EventTarget();
    const stop = installInputActivityMonitor(target);

    // 纯修饰键不上报
    const shift = Object.assign(new Event('keydown'), { key: 'Shift' });
    target.dispatchEvent(shift);
    expect(reportInput).not.toHaveBeenCalled();

    // 普通按键立即上报
    const letter = Object.assign(new Event('keydown'), { key: 'a' });
    target.dispatchEvent(letter);
    expect(reportInput).toHaveBeenCalledTimes(1);

    // 卸载后重置节流再触发，不应再上报
    stop();
    resetInputActivityThrottle();
    target.dispatchEvent(new Event('compositionstart'));
    target.dispatchEvent(new Event('input'));
    expect(reportInput).toHaveBeenCalledTimes(1);
  });
});
