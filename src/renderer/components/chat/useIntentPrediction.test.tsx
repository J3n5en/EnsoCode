// @vitest-environment jsdom

import type { IntentPredictRequest, IntentPredictResult } from '@shared/intentPrediction';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ExtractedIntentTurns } from './intentPredictionState';
import {
  CONV_SWITCH_SUPPRESS_MS,
  FAIL_COOLDOWN_MS,
  LOADING_GRACE_MS,
  LOADING_ROTATE_MS,
  type UseIntentPredictionOptions,
  type UseIntentPredictionResult,
  useIntentPrediction,
} from './useIntentPrediction';

let container: HTMLDivElement;
let root: Root;
let latest: UseIntentPredictionResult;

const sampleTurns: ExtractedIntentTurns = {
  turns: [{ user: 'Fix the failing test', assistant: 'Updated mock. Want me to run vitest?' }],
  turnId: 't1-abcdef0123456789',
};

function Harness({ options }: { options: UseIntentPredictionOptions }) {
  latest = useIntentPrediction(options);
  return null;
}

function baseOptions(
  overrides: Partial<UseIntentPredictionOptions> = {}
): UseIntentPredictionOptions {
  return {
    enabled: true,
    conversationId: 'c1',
    isolated: false,
    locked: false,
    running: false,
    busy: false,
    awaitingApproval: false,
    steerAvailable: false,
    isEmpty: true,
    hasPopup: false,
    composing: false,
    browsingHistory: false,
    language: 'en',
    getRecentTurns: () => sampleTurns,
    hasConversationTurns: true,
    ...overrides,
  };
}

let predictMock: ReturnType<
  typeof vi.fn<(req: IntentPredictRequest) => Promise<IntentPredictResult>>
>;
let abortMock: ReturnType<typeof vi.fn<(req: { requestId: string }) => Promise<{ ok: boolean }>>>;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  predictMock = vi.fn(async () => ({
    ok: true,
    suggestion: 'Run vitest now',
    cached: false,
  }));
  abortMock = vi.fn(async () => ({ ok: true }));
  Object.assign(window, {
    electronAPI: {
      intentPrediction: {
        predict: predictMock,
        abort: abortMock,
      },
    },
  });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function renderOptions(overrides: Partial<UseIntentPredictionOptions> = {}) {
  await act(async () => {
    root.render(<Harness options={baseOptions(overrides)} />);
  });
}

describe('useIntentPrediction', () => {
  it('triggers on turn-end (running true -> false), shows grace then rotating loading phrase, and settles to ready', async () => {
    let resolvePredict!: (value: IntentPredictResult) => void;
    predictMock.mockImplementation(
      () =>
        new Promise<IntentPredictResult>((resolve) => {
          resolvePredict = resolve;
        })
    );

    await renderOptions({ running: true, busy: true });
    expect(predictMock).not.toHaveBeenCalled();

    await renderOptions({ running: false, busy: false });
    expect(predictMock).toHaveBeenCalledTimes(1);
    expect(latest.state.phase).toBe('pending-grace');
    expect(latest.overlayActive).toBe(false);

    await act(async () => {
      vi.advanceTimersByTime(LOADING_GRACE_MS);
    });
    expect(latest.state.phase).toBe('loading');
    expect(latest.overlayActive).toBe(true);
    expect(latest.loadingPhraseKey).toBe('Predicting next prompt…');

    await act(async () => {
      vi.advanceTimersByTime(LOADING_ROTATE_MS);
    });
    expect(latest.loadingPhraseKey).toBe('Reading recent context…');

    await act(async () => {
      resolvePredict({ ok: true, suggestion: 'Run the test suite', cached: false });
    });
    expect(latest.state).toEqual({
      phase: 'ready',
      conversationId: 'c1',
      turnId: sampleTurns.turnId,
      suggestion: 'Run the test suite',
    });
  });

  it('suppresses user-focus for 350ms after conversation switch, then triggers and aborts on blur', async () => {
    let resolvePredict!: (value: IntentPredictResult) => void;
    predictMock.mockImplementation(
      () =>
        new Promise<IntentPredictResult>((resolve) => {
          resolvePredict = resolve;
        })
    );

    await renderOptions({ conversationId: 'c1' });
    await renderOptions({ conversationId: 'c2' });

    await act(async () => {
      latest.onEditorFocus();
    });
    expect(predictMock).not.toHaveBeenCalled();

    await act(async () => {
      vi.advanceTimersByTime(CONV_SWITCH_SUPPRESS_MS + 10);
      latest.onEditorFocus();
    });
    expect(predictMock).toHaveBeenCalledTimes(1);
    expect(latest.state.phase).toBe('pending-grace');

    await act(async () => {
      latest.onEditorBlur();
    });
    expect(abortMock).toHaveBeenCalledTimes(1);
    expect(latest.state.phase).toBe('idle');

    await act(async () => {
      resolvePredict({ ok: true, suggestion: 'Stale suggestion', cached: false });
    });
    expect(latest.state.phase).toBe('idle');
  });

  it('restores cached ready suggestion when editor becomes empty again unless dismissed with Esc', async () => {
    await renderOptions({ running: true, busy: true });
    await renderOptions({ running: false, busy: false });
    await act(async () => {
      await Promise.resolve();
    });
    expect(latest.state.phase).toBe('ready');
    expect(predictMock).toHaveBeenCalledTimes(1);

    await renderOptions({ isEmpty: false });
    expect(latest.state.phase).toBe('idle');

    await renderOptions({ isEmpty: true });
    expect(latest.state).toMatchObject({ phase: 'ready', suggestion: 'Run vitest now' });
    expect(predictMock).toHaveBeenCalledTimes(1);

    await act(async () => {
      latest.dismiss();
    });
    expect(latest.state.phase).toBe('dismissed');
    expect(latest.showIdleRefresh).toBe(true);

    await renderOptions({ isEmpty: false });
    await renderOptions({ isEmpty: true });
    expect(latest.state.phase).toBe('dismissed');
    expect(predictMock).toHaveBeenCalledTimes(1);
  });

  it('supports manual refresh with forceRefresh and previousSuggestion, and enforces failure cooldown', async () => {
    await renderOptions({ running: true, busy: true });
    await renderOptions({ running: false, busy: false });
    await act(async () => {
      await Promise.resolve();
    });
    expect(latest.state).toMatchObject({ phase: 'ready', suggestion: 'Run vitest now' });

    predictMock.mockResolvedValueOnce({
      ok: true,
      suggestion: 'Check typecheck too',
      cached: false,
    });
    await act(async () => {
      latest.refresh();
    });
    expect(predictMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        forceRefresh: true,
        previousSuggestion: 'Run vitest now',
      })
    );
    expect(latest.state).toMatchObject({ phase: 'ready', suggestion: 'Check typecheck too' });

    predictMock.mockResolvedValueOnce({
      ok: false,
      code: 'model-error',
      error: '500 error',
    });
    await act(async () => {
      latest.refresh();
    });
    expect(latest.state.phase).toBe('cooldown');

    await act(async () => {
      vi.advanceTimersByTime(1000);
      latest.onEditorFocus();
    });
    expect(predictMock).toHaveBeenCalledTimes(3);

    predictMock.mockResolvedValueOnce({
      ok: true,
      suggestion: 'Retry worked',
      cached: false,
    });
    await act(async () => {
      vi.advanceTimersByTime(FAIL_COOLDOWN_MS);
      latest.onEditorFocus();
    });
    expect(predictMock).toHaveBeenCalledTimes(4);
    expect(latest.state).toMatchObject({ phase: 'ready', suggestion: 'Retry worked' });
  });

  it('triggers turn-end when busy clears after running already became false', async () => {
    await renderOptions({ running: true, busy: true });
    await renderOptions({ running: false, busy: true });
    expect(predictMock).not.toHaveBeenCalled();

    await renderOptions({ running: false, busy: false });
    await act(async () => {
      await Promise.resolve();
    });
    expect(predictMock).toHaveBeenCalledTimes(1);
    expect(latest.state).toMatchObject({ phase: 'ready', suggestion: 'Run vitest now' });
  });

  it('skips onEditorFocus when allowFocusTrigger is false while still triggering on turn-end', async () => {
    await renderOptions({ allowFocusTrigger: false });

    await act(async () => {
      vi.advanceTimersByTime(CONV_SWITCH_SUPPRESS_MS + 10);
      latest.onEditorFocus();
    });
    expect(predictMock).not.toHaveBeenCalled();
    expect(latest.state.phase).toBe('idle');

    await renderOptions({ allowFocusTrigger: false, running: true, busy: true });
    await renderOptions({ allowFocusTrigger: false, running: false, busy: false });
    await act(async () => {
      await Promise.resolve();
    });
    expect(predictMock).toHaveBeenCalledTimes(1);
    expect(latest.state).toMatchObject({ phase: 'ready', suggestion: 'Run vitest now' });
  });
});
