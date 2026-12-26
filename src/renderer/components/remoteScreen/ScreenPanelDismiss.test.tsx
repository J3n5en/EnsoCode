// @vitest-environment jsdom

import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/i18n', () => ({
  useI18n: () => ({ t: (key: string) => key, locale: 'en' }),
}));
vi.mock('@/components/ui/toast', () => ({ addToast: vi.fn() }));

import { createScreenHarness, skipTouchGuides } from './screenLive.testUtils';

const PANELS = [
  ['quality', 'screen-quality-toggle', 'screen-quality-picker'],
  ['scale', 'screen-scale-toggle', 'screen-scale-menu'],
  ['source', 'screen-source-orb', 'screen-source-picker'],
  ['network', 'screen-link-badge', 'screen-network-details'],
  ['touch', 'screen-touch-toggle', 'screen-touch-guide'],
] as const;

describe('closing remote screen panels by touching outside', () => {
  let phone: ReturnType<typeof createScreenHarness>;
  let size = { width: 400, height: 800 };

  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
    skipTouchGuides();
    size = { width: 400, height: 800 };
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(
      () => new DOMRect(0, 0, size.width, size.height)
    );
    phone = createScreenHarness();
  });
  afterEach(() => {
    phone.leave();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const pointer = (
    type: 'down' | 'move' | 'up' | 'cancel',
    on: string,
    [x, y]: readonly [number, number],
    { id = 1, isPrimary = true, button = 0, pointerType = 'touch' } = {}
  ) =>
    act(() => {
      phone.get(on).dispatchEvent(
        new PointerEvent(`pointer${type}`, {
          pointerId: id,
          pointerType,
          isPrimary,
          button,
          clientX: x,
          clientY: y,
          bubbles: true,
          cancelable: true,
        })
      );
    });
  const wait = (ms: number) =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  /** 浏览器在手指抬起后补发的 click */
  const tap = async (on: string, at: readonly [number, number] = [200, 400]) => {
    pointer('down', on, at);
    await wait(30);
    pointer('up', on, at);
    act(() => {
      phone
        .get(on)
        .dispatchEvent(new MouseEvent('click', { detail: 1, bubbles: true, cancelable: true }));
    });
    await phone.settle();
  };
  const openPanels = () => PANELS.filter(([, , panel]) => phone.find(panel)).map(([name]) => name);
  const settleGesture = () => wait(1_000);

  describe.each([
    ['portrait', { width: 400, height: 800 }],
    ['landscape', { width: 860, height: 400 }],
  ])('%s', (_orientation, box) => {
    describe.each(['touch scroll', 'classic drag', 'trackpad'] as const)('%s mode', (mode) => {
      const mid = [box.width / 2, box.height / 2] as const;

      beforeEach(async () => {
        size = box;
        localStorage.setItem('enso-remote-screen-touch-scroll', String(mode === 'touch scroll'));
        await phone.enter();
        if (mode === 'trackpad') await phone.touchMode('trackpad');
      });

      it.each(PANELS)(
        'a tap closes the %s panel and only the next tap clicks',
        async (_n, toggle, panel) => {
          await phone.click(toggle);
          await tap('screen-stage', mid);
          await settleGesture();
          expect(phone.find(panel)).toBeNull();
          expect(phone.inputs).toEqual([]);

          await tap('screen-stage', mid);
          await settleGesture();
          expect(phone.inputs.map((input) => input.kind)).toEqual(['tap']);
        }
      );

      it('swallows a drag, a long press and a cancelled touch', async () => {
        await phone.click('screen-quality-toggle');
        pointer('down', 'screen-stage', mid);
        expect(openPanels()).toEqual([]);
        for (let i = 1; i <= 8; i += 1) {
          pointer('move', 'screen-stage', [mid[0] + i * 10, mid[1] + i * 10]);
          await wait(60);
        }
        pointer('up', 'screen-stage', [mid[0] + 80, mid[1] + 80]);
        await settleGesture();

        await phone.click('screen-scale-toggle');
        pointer('down', 'screen-stage', mid);
        await wait(1_500);
        pointer('up', 'screen-stage', mid);
        await settleGesture();

        await phone.click('screen-source-orb');
        pointer('down', 'screen-stage', mid);
        pointer('cancel', 'screen-stage', mid);
        await settleGesture();
        expect(openPanels()).toEqual([]);
        expect(phone.inputs).toEqual([]);

        await tap('screen-stage', mid);
        await settleGesture();
        expect(phone.inputs.map((input) => input.kind)).toEqual(['tap']);
      });

      it('swallows both fingers until the last one is up', async () => {
        await phone.click('screen-quality-toggle');
        const second = { id: 2, isPrimary: false };
        pointer('down', 'screen-stage', mid);
        pointer('down', 'screen-stage', [mid[0] + 60, mid[1]], second);
        pointer('move', 'screen-stage', [mid[0] - 80, mid[1]]);
        pointer('move', 'screen-stage', [mid[0] + 160, mid[1]], second);
        pointer('up', 'screen-stage', [mid[0] - 80, mid[1]]);
        await wait(300);
        pointer('move', 'screen-stage', [mid[0] + 100, mid[1] + 60], second);
        pointer('down', 'screen-stage', mid, { id: 3, isPrimary: false });
        pointer('up', 'screen-stage', mid, { id: 3, isPrimary: false });
        pointer('up', 'screen-stage', [mid[0] + 100, mid[1] + 60], second);
        await settleGesture();
        expect(openPanels()).toEqual([]);
        expect(phone.inputs).toEqual([]);
        expect(phone.find('screen-zoom-badge')).toBeNull();

        await tap('screen-stage', mid);
        await settleGesture();
        expect(phone.inputs.map((input) => input.kind)).toEqual(['tap']);
      });
    });
  });

  describe('around the picture', () => {
    beforeEach(() => phone.enter());

    it('closes on the black border and on empty toolbar space', async () => {
      await phone.click('screen-quality-toggle');
      await tap('screen-surface', [200, 5]);
      expect(openPanels()).toEqual([]);
      await phone.click('screen-scale-toggle');
      await tap('screen-toolbar', [200, 5]);
      expect(openPanels()).toEqual([]);
      await phone.click('screen-source-orb');
      await tap('screen-bottom-bar', [200, 790]);
      expect(openPanels()).toEqual([]);
      expect(phone.inputs).toEqual([]);
    });

    it('does not press a shortcut key or scroll while closing', async () => {
      await phone.click('screen-quality-toggle');
      await tap('screen-quick-key-esc');
      expect(openPanels()).toEqual([]);
      await phone.click('screen-quality-toggle');
      pointer('down', 'screen-scroll-strip', [390, 300]);
      pointer('move', 'screen-scroll-strip', [390, 380]);
      pointer('up', 'screen-scroll-strip', [390, 380]);
      await settleGesture();
      expect(openPanels()).toEqual([]);
      expect(phone.inputs).toEqual([]);

      await tap('screen-quick-key-esc');
      expect(phone.inputs).toEqual([{ kind: 'key', key: 'Escape' }]);
    });

    it('swallows a right click with a mouse, even one released outside the window', async () => {
      const mouse = { pointerType: 'mouse' };
      await phone.click('screen-quality-toggle');
      pointer('down', 'screen-stage', [200, 400], { ...mouse, button: 2 });
      expect(openPanels()).toEqual([]);
      expect(phone.inputs).toEqual([]);
      pointer('down', 'screen-stage', [200, 400], { ...mouse, button: 2 });
      expect(phone.inputs.map((input) => input.kind)).toEqual(['rightClick']);
    });

    it('stays open while its own controls are used, and keeps what was chosen', async () => {
      await phone.click('screen-quality-toggle');
      pointer('down', 'screen-quality-picker', [300, 100]);
      pointer('move', 'screen-quality-picker', [300, 160]);
      pointer('up', 'screen-quality-picker', [300, 160]);
      await tap('screen-preset-ultra', [300, 100]);
      expect(openPanels()).toEqual(['quality']);
      await tap('screen-stage');
      expect(openPanels()).toEqual([]);
      expect(phone.get('screen-quality-toggle').textContent).toBe('4K·30');

      await phone.click('screen-source-orb');
      await tap('app-library-search', [100, 100]);
      expect(openPanels()).toEqual(['source']);
      await tap('screen-stage');
      await phone.click('screen-scale-toggle');
      await tap('screen-auto-viewport-toggle', [300, 100]);
      expect(openPanels()).toEqual(['scale']);
      expect(phone.inputs).toEqual([]);
    });

    it.each(PANELS)('the %s button closes its own panel and stays closed', async (name, toggle) => {
      await tap(toggle, [300, 20]);
      expect(openPanels()).toEqual([name]);
      await tap(toggle, [300, 20]);
      expect(openPanels()).toEqual([]);
    });

    it('scrolling inside the network details does not reach the computer', async () => {
      await tap('screen-link-badge', [200, 20]);
      pointer('down', 'screen-network-details', [200, 400]);
      pointer('move', 'screen-network-details', [200, 200]);
      pointer('up', 'screen-network-details', [200, 200]);
      await settleGesture();
      expect(openPanels()).toEqual(['network']);
      expect(phone.inputs).toEqual([]);
    });

    it('switches straight to another panel from its button', async () => {
      for (const [name, toggle] of [...PANELS, ...PANELS]) {
        await tap(toggle, [300, 20]);
        expect(openPanels()).toEqual([name]);
      }
    });

    it('lets other toolbar buttons work and closes the panel', async () => {
      await phone.click('screen-quality-toggle');
      await tap('screen-keyboard-toggle', [300, 20]);
      expect(openPanels()).toEqual([]);
      expect(phone.find('screen-keyboard-bar')).not.toBeNull();
    });

    it('works again after the toolbars were hidden and shown', async () => {
      await phone.click('screen-quality-toggle');
      await tap('screen-toolbars-hide', [300, 20]);
      await settleGesture();
      expect(openPanels()).toEqual([]);
      await tap('screen-stage');
      await settleGesture();
      expect(phone.inputs.map((input) => input.kind)).toEqual(['tap']);
      await tap('screen-toolbars-show', [380, 780]);
      await settleGesture();
      await tap('screen-quality-toggle', [300, 20]);
      await tap('screen-stage');
      await settleGesture();
      expect(openPanels()).toEqual([]);
      expect(phone.inputs).toHaveLength(1);
    });

    it('leaves the keyboards as they were', async () => {
      await phone.click('screen-keyboard-toggle');
      await phone.click('screen-quality-toggle');
      await tap('screen-stage');
      expect(openPanels()).toEqual([]);
      expect(phone.find('screen-keyboard-bar')).not.toBeNull();
      await phone.click('screen-quality-toggle');
      await tap('screen-modifier-cmd', [40, 700]);
      expect(openPanels()).toEqual(['quality']);
      await phone.click('screen-keyboard-tab-computer');
      await tap('screen-stage');
      expect(openPanels()).toEqual([]);
      expect(phone.find('screen-computer-keyboard')).not.toBeNull();
      expect(phone.inputs).toEqual([]);
    });
  });
});
