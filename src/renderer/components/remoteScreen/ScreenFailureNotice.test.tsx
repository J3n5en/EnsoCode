// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { translate } from '../../../shared/i18n';

const { addToast } = vi.hoisted(() => ({ addToast: vi.fn() }));
vi.mock('@/components/ui/toast', () => ({ addToast }));
vi.mock('@/i18n', () => {
  const t = (key: string, params?: Record<string, string | number>) => translate('zh', key, params);
  return { useI18n: () => ({ t, locale: 'zh' }) };
});

import { createScreenHarness } from './screenLive.testUtils';

let h: ReturnType<typeof createScreenHarness>;
const text = () => document.body.textContent ?? '';
const titles = () => addToast.mock.calls.map(([toast]) => toast.title as string);
const pressEscape = () => h.click('screen-quick-key-esc');

beforeEach(() => {
  vi.useFakeTimers();
  addToast.mockClear();
  localStorage.clear();
  h = createScreenHarness();
});
afterEach(() => {
  h.leave();
  vi.useRealTimers();
});

async function openKeys() {
  await h.enter();
  if (!h.find('screen-quick-key-esc')) await h.click('screen-keyboard-toggle');
}

describe('phone screen control explains what went wrong', () => {
  it('names the missing Accessibility permission once, however often the user retries', async () => {
    await openKeys();
    h.api.input.mockResolvedValue({ ok: false, error: 'x', code: 'accessibility' } as never);
    for (let i = 0; i < 6; i++) await pressEscape();
    expect(titles()).toHaveLength(1);
    expect(titles()[0]).toContain('辅助功能');
  });

  it('tells a lost link apart from an unexplained refusal by an older desktop', async () => {
    await openKeys();
    h.api.input.mockRejectedValue(new Error('remote-offline'));
    await pressEscape();
    h.api.input.mockResolvedValue({ ok: false, error: 'Window 9 is gone' } as never);
    await pressEscape();
    expect(titles()).toHaveLength(2);
    expect(titles()[0]).toContain('网络');
    expect(titles()[1]).toBe('操作没有送达电脑，请重试');
  });

  it('keeps a lock hint on screen until unlock, and still sends keys', async () => {
    await openKeys();
    const locked = (value: boolean) =>
      h.event({ kind: 'screen-lock', sessionId: 's1', locked: value });
    locked(true);
    locked(true);
    expect(h.get('screen-locked-hint').textContent).toContain('已锁屏');
    const before = h.inputs.length;
    await pressEscape();
    expect(h.inputs).toHaveLength(before + 1);
    expect(addToast).not.toHaveBeenCalled();
    locked(false);
    expect(h.find('screen-locked-hint')).toBeNull();
  });

  it('names Screen Recording only when the computer is a Mac', async () => {
    h.sources.permissionGranted = false;
    await h.enter();
    expect(text()).toContain('屏幕录制');
    h.sources.platform = 'linux';
    await h.enter();
    expect(text()).not.toContain('屏幕录制');
    expect(text()).toContain('不支持');
  });

  it('explains a failed connection without showing internal errors', async () => {
    h.api.listSources.mockRejectedValueOnce(new Error('remote-offline'));
    await h.enter();
    expect(text()).toContain('网络');
    expect(text()).not.toContain('remote-offline');

    h.api.start.mockResolvedValue({
      ok: false,
      code: 'from-a-newer-desktop',
      error: 'Secret report.docx failed',
    } as never);
    await h.enter();
    expect(text()).toContain('没能打开电脑画面，请重试');
    expect(text()).not.toContain('Secret');
  });
});
