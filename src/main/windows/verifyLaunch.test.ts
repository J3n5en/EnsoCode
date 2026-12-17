import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ isPackaged: false }));

vi.mock('electron', () => ({
  app: {
    get isPackaged() {
      return mocks.isPackaged;
    },
  },
}));

import { isVerifyLaunch, presentWindow, showWindow } from './verifyLaunch';

function fakeWindow(minimized = false) {
  return {
    isMinimized: vi.fn(() => minimized),
    restore: vi.fn(),
    show: vi.fn(),
    focus: vi.fn(),
  };
}

describe('verifyLaunch', () => {
  const original = process.env.ENSO_VERIFY;

  beforeEach(() => {
    mocks.isPackaged = false;
    delete process.env.ENSO_VERIFY;
    delete process.env.ENSO_VERIFY_SHOW;
  });

  afterEach(() => {
    if (original === undefined) delete process.env.ENSO_VERIFY;
    else process.env.ENSO_VERIFY = original;
    delete process.env.ENSO_VERIFY_SHOW;
  });

  it('只在未打包且 ENSO_VERIFY=1 时生效', () => {
    expect(isVerifyLaunch()).toBe(false);
    process.env.ENSO_VERIFY = 'true';
    expect(isVerifyLaunch()).toBe(false);
    process.env.ENSO_VERIFY = '1';
    expect(isVerifyLaunch()).toBe(true);
    mocks.isPackaged = true;
    expect(isVerifyLaunch()).toBe(false);
  });

  it('平时照常显示并唤起窗口', () => {
    const win = fakeWindow(true);
    presentWindow(win as never);
    expect(win.restore).toHaveBeenCalled();
    expect(win.show).toHaveBeenCalled();
    expect(win.focus).toHaveBeenCalled();

    const plain = fakeWindow();
    showWindow(plain as never);
    expect(plain.show).toHaveBeenCalled();
    expect(plain.focus).not.toHaveBeenCalled();
  });

  it('验收实例不显示、不聚焦窗口', () => {
    process.env.ENSO_VERIFY = '1';
    const win = fakeWindow(true);
    presentWindow(win as never);
    showWindow(win as never);
    expect(win.restore).not.toHaveBeenCalled();
    expect(win.show).not.toHaveBeenCalled();
    expect(win.focus).not.toHaveBeenCalled();
  });

  it('ENSO_VERIFY_SHOW=1 只用不聚焦的方式把窗口放上屏幕', () => {
    process.env.ENSO_VERIFY = '1';
    process.env.ENSO_VERIFY_SHOW = '1';
    const win = { ...fakeWindow(), showInactive: vi.fn() };
    showWindow(win as never);
    expect(win.showInactive).toHaveBeenCalledTimes(1);
    expect(win.show).not.toHaveBeenCalled();
    expect(win.focus).not.toHaveBeenCalled();
  });

  it('ENSO_VERIFY_SHOW=1 时主窗口外壳没有 showInactive，改用不聚焦的 show', () => {
    process.env.ENSO_VERIFY = '1';
    process.env.ENSO_VERIFY_SHOW = '1';
    const win = fakeWindow();
    showWindow(win as never);
    expect(win.show).toHaveBeenCalledTimes(1);
    expect(win.focus).not.toHaveBeenCalled();
  });
});
