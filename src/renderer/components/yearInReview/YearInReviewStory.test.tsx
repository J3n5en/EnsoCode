// @vitest-environment jsdom
import { aggregateYearOverview, buildFallbackYearStory } from '@shared/yearInReview/aggregate';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Dialog, DialogPopup } from '@/components/ui/dialog';
import { YearInReviewStory } from './YearInReviewStory';

vi.hoisted(() => {
  window.matchMedia = ((query: string) => ({
    matches: true,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
  })) as unknown as typeof window.matchMedia;
});
vi.mock('@/i18n', () => ({
  useI18n: () => ({ t: (key: string) => key, locale: 'zh' }),
}));
vi.mock('@/hooks/useTrafficLightsGuard', () => ({ useTrafficLightsGuard: () => {} }));
vi.mock('@/hooks/useOverlayGuard', () => ({ OverlayGuardHost: () => null }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const night = new Date(2026, 9, 18, 23, 15).getTime();
const overview = aggregateYearOverview([], [], {}, 2026, new Date(2026, 11, 23).getTime(), {
  topPhrases: [{ phrase: '继续', count: 9 }],
  ownSessions: [{ sessionId: 's', project: 'repo', sentAt: [night] }],
});
const story = buildFallbackYearStory(overview, 'roast', 'zh');

describe('YearInReviewStory arrow keys inside the dialog', () => {
  const onFinish = vi.fn();
  let unmount = () => {};

  beforeEach(() => {
    onFinish.mockReset();
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    act(() =>
      root.render(
        <Dialog open>
          <DialogPopup>
            <YearInReviewStory
              overview={overview}
              story={story}
              onSkipToOverview={() => {}}
              onFinish={onFinish}
            />
          </DialogPopup>
        </Dialog>
      )
    );
    unmount = () => {
      act(() => root.unmount());
      host.remove();
    };
  });

  afterEach(() => unmount());

  const popup = () => document.querySelector('[data-slot="dialog-popup"]') as HTMLElement;
  const page = () => /(\d) \/ 6/.exec(popup().textContent ?? '')?.[1];
  const press = (key: string, target: Element = popup(), init: KeyboardEventInit = {}) =>
    act(() => {
      target.dispatchEvent(
        new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init })
      );
    });

  it('turns pages with focus on the popup or on a button in it', () => {
    expect(page()).toBe('1');
    press('ArrowLeft');
    expect(page()).toBe('1');
    press('ArrowRight');
    expect(page()).toBe('2');
    press('ArrowRight', popup().querySelector('button') as Element);
    expect(page()).toBe('3');
    press('ArrowLeft');
    expect(page()).toBe('2');
  });

  it('finishes after the last page and leaves shortcuts with modifiers alone', () => {
    press('ArrowRight', popup(), { metaKey: true });
    press('ArrowRight', popup(), { altKey: true });
    expect(page()).toBe('1');
    for (let i = 0; i < 5; i++) press('ArrowRight');
    expect(page()).toBe('6');
    expect(onFinish).not.toHaveBeenCalled();
    press('ArrowRight');
    expect(onFinish).toHaveBeenCalledTimes(1);
  });
});
