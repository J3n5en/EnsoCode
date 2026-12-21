import { createHash } from 'node:crypto';
import type { DefaultModelRef } from '@shared/defaultModel';
import {
  buildIntentContextSummary,
  buildIntentSystemPrompt,
  type IntentPredictResult,
  parseIntentPredictAbort,
  parseIntentPredictRequest,
  parsePredictedIntent,
} from '@shared/intentPrediction';
import type { SpawnModelConfig } from '@shared/types/agent';

export const INTENT_PREDICT_CACHE_LIMIT = 64;
export const INTENT_PREDICT_TIMEOUT_MS = 15_000;
export const INTENT_PREDICT_MAX_TOKENS = 256;

export interface IntentPredictorDeps {
  settingsState: () => Record<string, unknown> | undefined;
  resolveCandidates: (
    state: Record<string, unknown>,
    sessionModel?: DefaultModelRef
  ) => Promise<SpawnModelConfig[] | null>;
  complete: (input: {
    systemPrompt: string;
    userText: string;
    candidates: SpawnModelConfig[];
    timeoutMs: number;
    maxTokens: number;
    reasoning: 'off';
    signal: AbortSignal;
  }) => Promise<string>;
}

interface Flight {
  key: string;
  controller: AbortController;
  waiters: number;
  promise: Promise<IntentPredictResult>;
}

const ABORTED: IntentPredictResult = { ok: false, code: 'aborted', error: 'aborted' };

const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function candidateIdentity(config: SpawnModelConfig): string {
  return `${config.oauthAccountKey ?? config.settingsProviderId}/${config.modelId}`;
}

function buildCacheKey(input: {
  conversationId: string;
  turnId: string;
  candidates: readonly SpawnModelConfig[];
  language: string;
  summary: string;
}): string {
  const contextHash = sha256(input.summary);
  return sha256(
    JSON.stringify([
      input.conversationId,
      input.turnId,
      input.candidates.map(candidateIdentity),
      input.language,
      contextHash,
    ])
  );
}

export function createIntentPredictor(deps: IntentPredictorDeps) {
  const cache = new Map<string, string>();
  const inFlight = new Map<string, Flight>();
  const activeRequests = new Map<string, AbortController>();

  function cacheGet(key: string): string | undefined {
    const hit = cache.get(key);
    if (hit === undefined) return undefined;
    cache.delete(key);
    cache.set(key, hit);
    return hit;
  }

  function cacheSet(key: string, suggestion: string): void {
    if (cache.has(key)) cache.delete(key);
    cache.set(key, suggestion);
    while (cache.size > INTENT_PREDICT_CACHE_LIMIT) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
  }

  function startFlight(input: {
    cacheKey: string;
    systemPrompt: string;
    summary: string;
    candidates: SpawnModelConfig[];
  }): Flight {
    const controller = new AbortController();
    const flight: Flight = {
      key: input.cacheKey,
      controller,
      waiters: 0,
      promise: Promise.resolve(ABORTED),
    };
    inFlight.set(input.cacheKey, flight);
    flight.promise = (async (): Promise<IntentPredictResult> => {
      try {
        const raw = await deps.complete({
          systemPrompt: input.systemPrompt,
          userText: input.summary,
          candidates: input.candidates,
          timeoutMs: INTENT_PREDICT_TIMEOUT_MS,
          maxTokens: INTENT_PREDICT_MAX_TOKENS,
          reasoning: 'off',
          signal: controller.signal,
        });
        if (controller.signal.aborted) return ABORTED;
        const suggestion = parsePredictedIntent(raw);
        if (!suggestion) {
          return { ok: true, suggestion: '', cached: false, skipped: true };
        }
        cacheSet(input.cacheKey, suggestion);
        return { ok: true, suggestion, cached: false };
      } catch (error) {
        if (controller.signal.aborted) return ABORTED;
        return { ok: false, code: 'model-error', error: errorText(error) };
      } finally {
        if (inFlight.get(input.cacheKey) === flight) {
          inFlight.delete(input.cacheKey);
        }
      }
    })();
    return flight;
  }

  function awaitFlight(flight: Flight, callerSignal: AbortSignal): Promise<IntentPredictResult> {
    if (callerSignal.aborted) return Promise.resolve(ABORTED);
    flight.waiters += 1;
    let released = false;
    const release = (abortIfLast: boolean) => {
      if (released) return;
      released = true;
      flight.waiters = Math.max(0, flight.waiters - 1);
      if (abortIfLast && flight.waiters === 0) {
        if (inFlight.get(flight.key) === flight) {
          inFlight.delete(flight.key);
        }
        flight.controller.abort();
      }
    };

    return new Promise<IntentPredictResult>((resolve) => {
      const onAbort = () => {
        release(true);
        resolve(ABORTED);
      };
      callerSignal.addEventListener('abort', onAbort, { once: true });
      void flight.promise.then((result) => {
        callerSignal.removeEventListener('abort', onAbort);
        if (!released) {
          release(false);
          resolve(result);
        }
      });
    });
  }

  return {
    async predict(value: unknown): Promise<IntentPredictResult> {
      const parsed = parseIntentPredictRequest(value);
      if (!parsed || activeRequests.has(parsed.requestId)) {
        return { ok: false, code: 'invalid-request', error: 'Invalid request.' };
      }
      const state = deps.settingsState();
      if (state?.intentPredictionEnabled !== true) {
        return {
          ok: false,
          code: 'disabled',
          error: 'Composer intent prediction is disabled.',
        };
      }
      const summary = buildIntentContextSummary(parsed.turns);
      if (!summary) {
        return { ok: true, suggestion: '', cached: false, skipped: true };
      }

      const callerController = new AbortController();
      activeRequests.set(parsed.requestId, callerController);
      try {
        const candidates = await deps.resolveCandidates(state, parsed.sessionModel);
        if (callerController.signal.aborted) return ABORTED;
        if (!candidates || candidates.length === 0) {
          return {
            ok: false,
            code: 'no-model',
            error: 'No usable model is available for intent prediction.',
          };
        }

        const cacheKey = buildCacheKey({
          conversationId: parsed.conversationId,
          turnId: parsed.turnId,
          candidates,
          language: parsed.language,
          summary,
        });

        const bypassCache = parsed.forceRefresh === true || Boolean(parsed.previousSuggestion);
        if (bypassCache) {
          cache.delete(cacheKey);
        } else {
          const hit = cacheGet(cacheKey);
          if (hit !== undefined) {
            return { ok: true, suggestion: hit, cached: true };
          }
        }

        let flight = bypassCache ? undefined : inFlight.get(cacheKey);
        if (bypassCache) {
          const existing = inFlight.get(cacheKey);
          if (existing) {
            inFlight.delete(cacheKey);
            existing.controller.abort();
          }
        }
        if (!flight) {
          flight = startFlight({
            cacheKey,
            systemPrompt: buildIntentSystemPrompt(parsed.language, parsed.previousSuggestion),
            summary,
            candidates,
          });
        }

        return await awaitFlight(flight, callerController.signal);
      } finally {
        if (activeRequests.get(parsed.requestId) === callerController) {
          activeRequests.delete(parsed.requestId);
        }
      }
    },

    abort(value: unknown): { ok: boolean; error?: string } {
      const parsed = parseIntentPredictAbort(value);
      if (!parsed) return { ok: false, error: 'invalid request' };
      const controller = activeRequests.get(parsed.requestId);
      if (!controller) return { ok: false, error: 'not running' };
      activeRequests.delete(parsed.requestId);
      controller.abort();
      return { ok: true };
    },
  };
}
