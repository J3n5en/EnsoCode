import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  closeYearInReview,
  isOuterYearNudgeVisible,
  openYearInReview,
  reviewYearOf,
  runYearInReviewGeneration,
  shouldLoadYearNudge,
  useYearInReviewStore,
  type YearInReviewStoreState,
} from './yearInReview';

function baseState(overrides: Partial<YearInReviewStoreState> = {}): YearInReviewStoreState {
  return {
    open: false,
    year: undefined,
    nudge: {
      year: 2026,
      inWindow: true,
      eligible: true,
      sessions: 42,
      activeDays: 20,
      peakDay: null,
      availableYears: [2026],
    },
    dismissedYear: null,
    seenYear: null,
    generating: false,
    generatingYear: null,
    activeRequestId: null,
    progressSteps: [],
    generationError: null,
    freshReview: null,
    ...overrides,
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('yearInReview sidebar nudge rules', () => {
  it('shows sidebar nudge only when in window, eligible, and unseen', () => {
    expect(isOuterYearNudgeVisible(baseState())).toBe(true);
    expect(isOuterYearNudgeVisible(baseState({ dismissedYear: 2026 }))).toBe(false);
    expect(isOuterYearNudgeVisible(baseState({ seenYear: 2026 }))).toBe(false);
  });

  it('stays hidden outside review window or below data threshold', () => {
    expect(
      isOuterYearNudgeVisible(
        baseState({
          nudge: {
            year: 2026,
            inWindow: false,
            eligible: true,
            sessions: 42,
            activeDays: 20,
            peakDay: null,
            availableYears: [2026],
          },
        })
      )
    ).toBe(false);
    expect(
      isOuterYearNudgeVisible(
        baseState({
          nudge: {
            year: 2026,
            inWindow: true,
            eligible: false,
            sessions: 2,
            activeDays: 1,
            peakDay: null,
            availableYears: [2026],
          },
        })
      )
    ).toBe(false);
  });

  it('closes dialog and clears in-flight generation state', () => {
    useYearInReviewStore.setState(
      baseState({ open: true, generating: true, generatingYear: 2026 })
    );
    closeYearInReview();
    expect(useYearInReviewStore.getState().open).toBe(false);
    expect(useYearInReviewStore.getState().generating).toBe(false);
  });
});

describe('startup cost', () => {
  const inWindow = new Date(2026, 11, 23).getTime();

  it('only loads nudge stats inside the window and before the review was seen', () => {
    useYearInReviewStore.setState(baseState());
    expect(shouldLoadYearNudge(inWindow)).toBe(true);
    expect(shouldLoadYearNudge(new Date(2026, 5, 1).getTime())).toBe(false);
    useYearInReviewStore.setState(baseState({ seenYear: 2026 }));
    expect(shouldLoadYearNudge(inWindow)).toBe(false);
    expect(shouldLoadYearNudge(new Date(2027, 0, 5).getTime())).toBe(false);
    useYearInReviewStore.setState(baseState({ dismissedYear: 2026 }));
    expect(shouldLoadYearNudge(inWindow)).toBe(false);
    expect(shouldLoadYearNudge(new Date(2027, 11, 20).getTime())).toBe(true);
  });

  it('a look from settings in the middle of the year does not use up the year-end nudge', () => {
    const december = new Date(2027, 11, 20).getTime();
    vi.useFakeTimers({ now: new Date(2027, 2, 10) });
    useYearInReviewStore.setState(baseState({ nudge: null }));
    openYearInReview(reviewYearOf(useYearInReviewStore.getState()));
    expect(useYearInReviewStore.getState()).toMatchObject({ open: true, year: 2027 });
    expect(shouldLoadYearNudge(december)).toBe(true);

    vi.setSystemTime(december);
    openYearInReview(2027);
    expect(shouldLoadYearNudge(december)).toBe(false);
  });

  it('still opens last year in early January when nudge stats were skipped', () => {
    vi.useFakeTimers({ now: new Date(2027, 0, 5) });
    expect(reviewYearOf(baseState({ nudge: null }))).toBe(2026);
  });
});

describe('generation failures reach the user', () => {
  const request = {
    requestId: 'r1',
    year: 2026,
    providerId: 'p',
    modelId: 'm',
    tone: 'roast',
    allowHistory: true,
    locale: 'zh',
  } as const;
  const stub = (generate: () => Promise<unknown>) =>
    vi.stubGlobal('window', {
      electronAPI: {
        yearInReview: { generate, abort: async () => true, onProgress: () => () => {} },
      },
    });

  it.each([
    [
      'unusable output',
      async () => ({ ok: false, code: 'invalid-output', error: 'bad' }),
      { code: 'invalid-output', message: 'bad' },
    ],
    [
      'rejected ipc call',
      async () => {
        throw new Error('ipc down');
      },
      { code: 'model-error', message: 'ipc down' },
    ],
    ['cancelled', async () => ({ ok: false, code: 'aborted', error: 'aborted' }), null],
    [
      'model timeout',
      async () => ({ ok: false, code: 'model-timeout', error: 'timed out' }),
      { code: 'model-timeout', message: 'timed out' },
    ],
    [
      'empty model output',
      async () => ({ ok: false, code: 'empty-output', error: 'empty completion' }),
      { code: 'empty-output', message: 'empty completion' },
    ],
  ])('%s', async (_name, generate, expected) => {
    useYearInReviewStore.setState(baseState({ open: true }));
    stub(generate);
    await runYearInReviewGeneration(request);
    expect(useYearInReviewStore.getState()).toMatchObject({
      generating: false,
      freshReview: null,
      generationError: expected,
    });
  });
});
