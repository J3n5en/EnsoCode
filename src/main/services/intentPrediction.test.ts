import type { SpawnModelConfig } from '@shared/types/agent';
import { describe, expect, it, vi } from 'vitest';
import {
  createIntentPredictor,
  INTENT_PREDICT_CACHE_LIMIT,
  INTENT_PREDICT_MAX_TOKENS,
  INTENT_PREDICT_TIMEOUT_MS,
  type IntentPredictorDeps,
} from './intentPrediction';

const modelConfig = { settingsProviderId: 'p1', modelId: 'm1' } as SpawnModelConfig;

function makeRequest(overrides: Record<string, unknown> = {}) {
  return {
    requestId: 'req-1',
    conversationId: 'conv-1',
    turnId: 'turn-1',
    turns: [{ user: 'Fix the flaky test', assistant: 'Updated timer mock. Should I run vitest?' }],
    language: 'en',
    ...overrides,
  };
}

function makeDeps(overrides: Partial<IntentPredictorDeps> = {}): IntentPredictorDeps {
  return {
    settingsState: () => ({ intentPredictionEnabled: true }),
    resolveCandidates: vi.fn(async () => [modelConfig]),
    complete: vi.fn(async () => 'Run vitest to verify'),
    ...overrides,
  };
}

describe('createIntentPredictor', () => {
  it('rejects invalid requests and disabled setting without touching models', async () => {
    const d = makeDeps({ settingsState: () => ({ intentPredictionEnabled: false }) });
    const predictor = createIntentPredictor(d);

    expect(await predictor.predict(null)).toMatchObject({ ok: false, code: 'invalid-request' });
    expect(await predictor.predict(makeRequest())).toMatchObject({ ok: false, code: 'disabled' });
    expect(predictor.abort({ requestId: 123 })).toMatchObject({ ok: false });
    expect(d.resolveCandidates).not.toHaveBeenCalled();
    expect(d.complete).not.toHaveBeenCalled();
  });

  it('skips cleanly when turns sanitize to empty summary', async () => {
    const d = makeDeps();
    const predictor = createIntentPredictor(d);
    const result = await predictor.predict(
      makeRequest({
        turns: [{ user: '<system-reminder>only notice</system-reminder>', assistant: '   ' }],
      })
    );
    expect(result).toEqual({ ok: true, suggestion: '', cached: false, skipped: true });
    expect(d.complete).not.toHaveBeenCalled();
  });

  it('returns no-model when candidate resolution yields empty or null', async () => {
    const empty = makeDeps({ resolveCandidates: async () => [] });
    expect(await createIntentPredictor(empty).predict(makeRequest())).toMatchObject({
      ok: false,
      code: 'no-model',
    });
    const unavailable = makeDeps({ resolveCandidates: async () => null });
    expect(await createIntentPredictor(unavailable).predict(makeRequest())).toMatchObject({
      ok: false,
      code: 'no-model',
    });
  });

  it('calls complete with expected budget and caches hits in-memory (LRU 64)', async () => {
    const d = makeDeps();
    const predictor = createIntentPredictor(d);

    const first = await predictor.predict(makeRequest({ requestId: 'r1' }));
    expect(first).toEqual({ ok: true, suggestion: 'Run vitest to verify', cached: false });
    expect(d.complete).toHaveBeenCalledTimes(1);
    expect(d.complete).toHaveBeenCalledWith(
      expect.objectContaining({
        candidates: [modelConfig],
        timeoutMs: INTENT_PREDICT_TIMEOUT_MS,
        maxTokens: INTENT_PREDICT_MAX_TOKENS,
        reasoning: 'off',
      })
    );

    const second = await predictor.predict(makeRequest({ requestId: 'r2' }));
    expect(second).toEqual({ ok: true, suggestion: 'Run vitest to verify', cached: true });
    expect(d.complete).toHaveBeenCalledTimes(1);

    for (let i = 0; i < INTENT_PREDICT_CACHE_LIMIT; i += 1) {
      await predictor.predict(makeRequest({ requestId: `fill-${i}`, turnId: `turn-fill-${i}` }));
    }
    expect(d.complete).toHaveBeenCalledTimes(1 + INTENT_PREDICT_CACHE_LIMIT);

    const afterEvict = await predictor.predict(makeRequest({ requestId: 'r3' }));
    expect(afterEvict).toEqual({ ok: true, suggestion: 'Run vitest to verify', cached: false });
    expect(d.complete).toHaveBeenCalledTimes(2 + INTENT_PREDICT_CACHE_LIMIT);
  });

  it('deduplicates concurrent identical requests and only aborts underlying fetch when last waiter aborts', async () => {
    let resolveComplete!: (text: string) => void;
    let capturedSignal: AbortSignal | undefined;
    const d = makeDeps({
      complete: vi.fn(
        ({ signal }) =>
          new Promise<string>((resolve, reject) => {
            capturedSignal = signal;
            resolveComplete = resolve;
            signal.addEventListener('abort', () => reject(new Error('aborted')));
          })
      ),
    });
    const predictor = createIntentPredictor(d);

    const p1 = predictor.predict(makeRequest({ requestId: 'r1' }));
    const p2 = predictor.predict(makeRequest({ requestId: 'r2' }));
    await vi.waitFor(() => expect(d.complete).toHaveBeenCalledTimes(1));

    expect(predictor.abort({ requestId: 'r1' })).toEqual({ ok: true });
    expect(await p1).toMatchObject({ ok: false, code: 'aborted' });
    expect(capturedSignal?.aborted).toBe(false);

    resolveComplete('Check the test report');
    expect(await p2).toEqual({ ok: true, suggestion: 'Check the test report', cached: false });
  });

  it('aborts underlying fetch when the sole waiter aborts, and forceRefresh aborts previous flight', async () => {
    const signals: AbortSignal[] = [];
    const resolvers: Array<(text: string) => void> = [];
    const d = makeDeps({
      complete: vi.fn(
        ({ signal }) =>
          new Promise<string>((resolve, reject) => {
            signals.push(signal);
            resolvers.push(resolve);
            signal.addEventListener('abort', () => reject(new Error('aborted')));
          })
      ),
    });
    const predictor = createIntentPredictor(d);

    const first = predictor.predict(makeRequest({ requestId: 'r1' }));
    await vi.waitFor(() => expect(signals).toHaveLength(1));
    expect(predictor.abort({ requestId: 'r1' })).toEqual({ ok: true });
    expect(signals[0]?.aborted).toBe(true);
    expect(await first).toMatchObject({ ok: false, code: 'aborted' });

    const second = predictor.predict(makeRequest({ requestId: 'r2' }));
    await vi.waitFor(() => expect(signals).toHaveLength(2));
    const third = predictor.predict(
      makeRequest({
        requestId: 'r3',
        forceRefresh: true,
        previousSuggestion: 'Old suggestion',
      })
    );
    await vi.waitFor(() => expect(signals).toHaveLength(3));
    expect(signals[1]?.aborted).toBe(true);
    expect(await second).toMatchObject({ ok: false, code: 'aborted' });
    expect(vi.mocked(d.complete).mock.calls[2]?.[0].systemPrompt).toContain('"Old suggestion"');

    resolvers[2]?.('Fresh suggestion');
    expect(await third).toEqual({ ok: true, suggestion: 'Fresh suggestion', cached: false });
  });

  it('returns skipped when model output parses to empty or refusal, and model-error on throw', async () => {
    const refusal = makeDeps({ complete: async () => 'I cannot predict that.' });
    expect(await createIntentPredictor(refusal).predict(makeRequest())).toEqual({
      ok: true,
      suggestion: '',
      cached: false,
      skipped: true,
    });

    const broken = makeDeps({
      complete: async () => {
        throw new Error('503 overloaded');
      },
    });
    expect(await createIntentPredictor(broken).predict(makeRequest())).toEqual({
      ok: false,
      code: 'model-error',
      error: '503 overloaded',
    });
  });

  it('evicts cached suggestion on forceRefresh even if the refresh yields empty', async () => {
    const complete = vi
      .fn()
      .mockResolvedValueOnce('Initial suggestion')
      .mockResolvedValueOnce('I cannot predict that.')
      .mockResolvedValueOnce('Replacement suggestion');
    const predictor = createIntentPredictor(makeDeps({ complete }));

    expect(await predictor.predict(makeRequest({ requestId: 'r1' }))).toEqual({
      ok: true,
      suggestion: 'Initial suggestion',
      cached: false,
    });
    expect(
      await predictor.predict(
        makeRequest({
          requestId: 'r2',
          forceRefresh: true,
          previousSuggestion: 'Initial suggestion',
        })
      )
    ).toEqual({
      ok: true,
      suggestion: '',
      cached: false,
      skipped: true,
    });
    expect(await predictor.predict(makeRequest({ requestId: 'r3' }))).toEqual({
      ok: true,
      suggestion: 'Replacement suggestion',
      cached: false,
    });
    expect(complete).toHaveBeenCalledTimes(3);
  });

  it('aborts synchronously while resolveCandidates is still pending', async () => {
    let resolveCandidates!: (candidates: SpawnModelConfig[]) => void;
    const complete = vi.fn(async () => 'Should never run');
    const predictor = createIntentPredictor(
      makeDeps({
        resolveCandidates: () =>
          new Promise<SpawnModelConfig[]>((resolve) => {
            resolveCandidates = resolve;
          }),
        complete,
      })
    );

    const pending = predictor.predict(makeRequest({ requestId: 'sync-abort' }));
    expect(predictor.abort({ requestId: 'sync-abort' })).toEqual({ ok: true });
    resolveCandidates([modelConfig]);

    expect(await pending).toEqual({ ok: false, code: 'aborted', error: 'aborted' });
    expect(complete).not.toHaveBeenCalled();
  });

  it('treats previousSuggestion as a prompt change instead of reusing the cached suggestion', async () => {
    const complete = vi
      .fn()
      .mockResolvedValueOnce('Run vitest to verify')
      .mockResolvedValueOnce('Check the coverage report');
    const predictor = createIntentPredictor(makeDeps({ complete }));

    expect(await predictor.predict(makeRequest({ requestId: 'r1' }))).toEqual({
      ok: true,
      suggestion: 'Run vitest to verify',
      cached: false,
    });
    expect(
      await predictor.predict(
        makeRequest({ requestId: 'r2', previousSuggestion: 'Run vitest to verify' })
      )
    ).toEqual({
      ok: true,
      suggestion: 'Check the coverage report',
      cached: false,
    });
    expect(complete).toHaveBeenCalledTimes(2);
    expect(complete.mock.calls[1]?.[0].systemPrompt).toContain('"Run vitest to verify"');
  });

  it('does not leave a settled flight behind when complete throws synchronously', async () => {
    let calls = 0;
    const complete = vi.fn(() => {
      calls += 1;
      if (calls === 1) throw new Error('sync boom');
      return Promise.resolve('Recovered suggestion');
    });
    const predictor = createIntentPredictor(makeDeps({ complete }));

    expect(await predictor.predict(makeRequest({ requestId: 'r1' }))).toEqual({
      ok: false,
      code: 'model-error',
      error: 'sync boom',
    });
    expect(await predictor.predict(makeRequest({ requestId: 'r2' }))).toEqual({
      ok: true,
      suggestion: 'Recovered suggestion',
      cached: false,
    });
    expect(complete).toHaveBeenCalledTimes(2);
  });

  it('keeps a newer active request when an aborted request with the same id settles later', async () => {
    const resolvers: Array<(candidates: SpawnModelConfig[]) => void> = [];
    const complete = vi.fn(async () => 'Should not run');
    const predictor = createIntentPredictor(
      makeDeps({
        resolveCandidates: () =>
          new Promise<SpawnModelConfig[]>((resolve) => {
            resolvers.push(resolve);
          }),
        complete,
      })
    );

    const first = predictor.predict(makeRequest({ requestId: 'dup' }));
    expect(predictor.abort({ requestId: 'dup' })).toEqual({ ok: true });
    const second = predictor.predict(makeRequest({ requestId: 'dup' }));
    expect(resolvers).toHaveLength(2);

    resolvers[0]?.([modelConfig]);
    expect(await first).toMatchObject({ ok: false, code: 'aborted' });
    expect(predictor.abort({ requestId: 'dup' })).toEqual({ ok: true });

    resolvers[1]?.([modelConfig]);
    expect(await second).toMatchObject({ ok: false, code: 'aborted' });
    expect(complete).not.toHaveBeenCalled();
  });
});
