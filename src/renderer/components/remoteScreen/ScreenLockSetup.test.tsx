// @vitest-environment jsdom
import type { RemoteScreenLockSetup } from '@shared/computer/remoteScreen';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { translate } from '../../../shared/i18n';

const locale = vi.hoisted(() => ({ current: 'zh' as 'zh' | 'en' }));
vi.mock('@/components/ui/toast', () => ({ addToast: vi.fn() }));
vi.mock('@/i18n', () => {
  const t = (key: string, params?: Record<string, string | number>) =>
    translate(locale.current, key, params);
  return { useI18n: () => ({ t, locale: locale.current }) };
});

import { createScreenHarness, skipTouchGuides } from './screenLive.testUtils';

let h: ReturnType<typeof createScreenHarness>;
const locked = (setup?: string) =>
  h.event({
    kind: 'screen-lock',
    sessionId: 's1',
    locked: true,
    ...(setup ? { setup: setup as RemoteScreenLockSetup } : {}),
  });
const showPicture = () => {
  h.event({ kind: 'screen-lock-preview', sessionId: 's1', active: true });
  h.frame({
    sessionId: 's1',
    seq: 1,
    sourceId: 'display:1',
    mimeType: 'image/jpeg',
    data: 'LOCK1',
    width: 1600,
    height: 900,
    ts: 0,
  });
};
const lockInput = (enabled: boolean) =>
  h.event({ kind: 'screen-lock-input', sessionId: 's1', enabled, attemptsRemaining: 3 });
const setupText = () => h.find('screen-lock-setup')?.textContent ?? null;
const TITLE = '电脑已锁屏，解锁后自动恢复';

beforeEach(() => {
  locale.current = 'zh';
  vi.useFakeTimers();
  vi.stubGlobal('RTCPeerConnection', class {});
  localStorage.clear();
  h = createScreenHarness();
  skipTouchGuides();
});
afterEach(() => {
  h.leave();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('what to set up on the computer, under the locked notice', () => {
  it('names both switches where they really are, and mentions approval only on Windows', async () => {
    await h.enter();
    locked('turn-on');
    expect(h.get('screen-locked-hint').textContent).toContain(TITLE);
    expect(setupText()).toContain('「设置 → 设备」');
    expect(setupText()).toContain('「锁屏时查看画面」');
    expect(setupText()).toContain('「锁屏时输入密码」');
    expect(setupText()).not.toContain('授权');
    locked('turn-on-approve');
    expect(setupText()).toContain('「锁屏时查看画面」');
    expect(setupText()).toContain('授权');
  });

  it('points to the reinstall button', async () => {
    await h.enter();
    locked();
    expect(setupText()).toBeNull();
    // 组件的状态比锁屏通知晚到
    locked('reinstall');
    expect(h.get('screen-locked-hint').textContent).toContain(TITLE);
    expect(setupText()).toContain('「设置 → 设备」');
    expect(setupText()).toContain('「重新安装」');
  });

  it.each([undefined, 'something-newer'])(
    'keeps the plain notice when the computer says %s',
    async (setup) => {
      await h.enter();
      locked(setup);
      expect(h.get('screen-locked-hint').textContent).toBe(TITLE);
      expect(setupText()).toBeNull();
    }
  );

  it('shows it to a phone that connects while the computer is already locked', async () => {
    const start = h.api.start.getMockImplementation();
    h.api.start.mockImplementation(async (...args: Parameters<NonNullable<typeof start>>) => {
      locked('turn-on');
      return (start as NonNullable<typeof start>)(...args);
    });
    await h.enter();
    expect(setupText()).toContain('「锁屏时查看画面」');
  });

  it('is gone after the unlock and does not come back with the next plain lock', async () => {
    await h.enter();
    locked('turn-on');
    h.event({ kind: 'screen-lock', sessionId: 's1', locked: false });
    await h.settle();
    expect(setupText()).toBeNull();
    locked();
    expect(setupText()).toBeNull();
  });

  it('offers no way to turn anything on from the phone', async () => {
    await h.enter();
    locked('turn-on-approve');
    expect(h.get('screen-locked-hint').querySelector('button, a, [role="switch"]')).toBeNull();
  });

  it('with the picture on but typing off, says which switch lets the phone type', async () => {
    await h.enter();
    locked();
    showPicture();
    // 没听电脑说过能不能输入，就不猜
    expect(h.find('screen-lock-input-off')).toBeNull();
    lockInput(false);
    expect(h.get('screen-lock-input-off').textContent).toContain('「锁屏时输入密码」');
    expect(h.get('screen-lock-input-off').textContent).toContain('「设置 → 设备」');
    lockInput(true);
    expect(h.find('screen-lock-input-off')).toBeNull();
    expect(h.find('screen-lock-input-hint')).not.toBeNull();
  });

  it('reads the same in English', async () => {
    locale.current = 'en';
    await h.enter();
    locked('turn-on-approve');
    expect(setupText()).toContain('Settings → Devices');
    expect(setupText()).toContain('“Show the lock screen on paired devices”');
    expect(setupText()).toContain('“Allow typing the lock screen password on paired devices”');
  });
});
