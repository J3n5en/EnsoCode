import type { DefaultModelRef } from '@shared/defaultModel';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  createIntentTurnCache,
  type ExtractedIntentTurns,
  type GhostState,
  type GhostTriggerSource,
  IDLE_GHOST_STATE,
  INTENT_TURN_CACHE_LIMIT,
  isIntentOverlayActive,
} from './intentPredictionState';

export const LOADING_GRACE_MS = 160;
export const LOADING_ROTATE_MS = 2200;
export const FAIL_COOLDOWN_MS = 60_000;
export const CONV_SWITCH_SUPPRESS_MS = 350;

export const INTENT_LOADING_PHRASE_KEYS = [
  'Predicting next prompt…',
  'Reading recent context…',
  'Drafting a suggestion…',
] as const;

export interface UseIntentPredictionOptions {
  enabled: boolean;
  conversationId?: string;
  isolated: boolean;
  locked: boolean;
  running: boolean;
  busy: boolean;
  awaitingApproval: boolean;
  steerAvailable: boolean;
  isEmpty: boolean;
  hasPopup: boolean;
  composing: boolean;
  browsingHistory: boolean;
  language: string;
  sessionModel?: DefaultModelRef;
  getRecentTurns?: () => ExtractedIntentTurns | null;
  hasConversationTurns?: boolean;
  allowFocusTrigger?: boolean;
}

export interface UseIntentPredictionResult {
  state: GhostState;
  eligible: boolean;
  overlayActive: boolean;
  showIdleRefresh: boolean;
  loadingPhraseKey: (typeof INTENT_LOADING_PHRASE_KEYS)[number];
  onEditorFocus: () => void;
  onEditorBlur: () => void;
  refresh: () => void;
  accept: () => string | null;
  dismiss: () => void;
}

interface ActiveRequest {
  requestId: string;
  conversationId: string;
  turnId: string;
  source: GhostTriggerSource;
}

let fallbackRequestSeq = 0;

function nextRequestId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  fallbackRequestSeq += 1;
  return `intent-${Date.now()}-${fallbackRequestSeq}`;
}

export function useIntentPrediction(
  options: UseIntentPredictionOptions
): UseIntentPredictionResult {
  const {
    enabled,
    conversationId,
    isolated,
    locked,
    running,
    busy,
    awaitingApproval,
    steerAvailable,
    isEmpty,
    hasPopup,
    composing,
    browsingHistory,
    language,
    sessionModel,
    getRecentTurns,
    hasConversationTurns = false,
    allowFocusTrigger = true,
  } = options;

  const eligible =
    enabled &&
    Boolean(conversationId) &&
    Boolean(getRecentTurns) &&
    !isolated &&
    !locked &&
    !running &&
    !busy &&
    !awaitingApproval &&
    !steerAvailable &&
    isEmpty &&
    !hasPopup &&
    !composing &&
    !browsingHistory;

  const [state, setState] = useState<GhostState>(IDLE_GHOST_STATE);
  const stateRef = useRef<GhostState>(state);
  stateRef.current = state;

  const turnCacheRef = useRef(createIntentTurnCache(INTENT_TURN_CACHE_LIMIT));
  const activeRequestRef = useRef<ActiveRequest | null>(null);
  const graceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const rotateTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const lastConvSwitchAtRef = useRef<number>(0);
  const prevConvIdRef = useRef<string | undefined>(conversationId);
  const prevActiveTurnRef = useRef<boolean>(running || busy);
  const mountedRef = useRef(true);

  const latestRef = useRef({
    eligible,
    allowFocusTrigger,
    conversationId,
    language,
    sessionModel,
    getRecentTurns,
  });
  latestRef.current = {
    eligible,
    allowFocusTrigger,
    conversationId,
    language,
    sessionModel,
    getRecentTurns,
  };

  const clearTimers = useCallback(() => {
    if (graceTimerRef.current !== null) {
      clearTimeout(graceTimerRef.current);
      graceTimerRef.current = null;
    }
    if (rotateTimerRef.current !== null) {
      clearInterval(rotateTimerRef.current);
      rotateTimerRef.current = null;
    }
  }, []);

  const abortInFlight = useCallback(() => {
    clearTimers();
    const active = activeRequestRef.current;
    if (!active) return;
    activeRequestRef.current = null;
    const api = window.electronAPI?.intentPrediction;
    if (api?.abort) {
      void api.abort({ requestId: active.requestId }).catch(() => {});
    }
  }, [clearTimers]);

  const trigger = useCallback(
    (
      source: GhostTriggerSource,
      opts: { forceRefresh?: boolean; previousSuggestion?: string } = {}
    ) => {
      const {
        eligible: isEligible,
        conversationId: convId,
        language: lang,
        sessionModel: model,
        getRecentTurns: readTurns,
      } = latestRef.current;
      if (!isEligible || !convId || !readTurns) return;

      const extracted = readTurns();
      if (!extracted || extracted.turns.length === 0) return;

      const cache = turnCacheRef.current;
      const cached = cache.get(convId, extracted.turnId);
      if (!opts.forceRefresh) {
        if (cached?.kind === 'ready') {
          setState({
            phase: 'ready',
            conversationId: convId,
            turnId: extracted.turnId,
            suggestion: cached.suggestion,
          });
          return;
        }
        if (cached?.kind === 'dismissed') {
          setState({ phase: 'dismissed', conversationId: convId, turnId: extracted.turnId });
          return;
        }
        if (cached?.kind === 'cooldown' && cached.until > Date.now()) {
          setState({
            phase: 'cooldown',
            conversationId: convId,
            turnId: extracted.turnId,
            until: cached.until,
          });
          return;
        }
        const inFlight = activeRequestRef.current;
        if (
          inFlight &&
          inFlight.conversationId === convId &&
          inFlight.turnId === extracted.turnId
        ) {
          return;
        }
      } else {
        cache.delete(convId, extracted.turnId);
      }

      const api = window.electronAPI?.intentPrediction;
      if (!api?.predict) return;

      abortInFlight();

      const requestId = nextRequestId();
      activeRequestRef.current = {
        requestId,
        conversationId: convId,
        turnId: extracted.turnId,
        source,
      };
      setState({
        phase: 'pending-grace',
        conversationId: convId,
        turnId: extracted.turnId,
        requestId,
        source,
      });

      graceTimerRef.current = setTimeout(() => {
        graceTimerRef.current = null;
        if (!mountedRef.current || activeRequestRef.current?.requestId !== requestId) return;
        setState({
          phase: 'loading',
          conversationId: convId,
          turnId: extracted.turnId,
          requestId,
          source,
          phraseIndex: 0,
        });
        rotateTimerRef.current = setInterval(() => {
          if (!mountedRef.current || activeRequestRef.current?.requestId !== requestId) return;
          setState((prev) =>
            prev.phase === 'loading' && prev.requestId === requestId
              ? {
                  ...prev,
                  phraseIndex: (prev.phraseIndex + 1) % INTENT_LOADING_PHRASE_KEYS.length,
                }
              : prev
          );
        }, LOADING_ROTATE_MS);
      }, LOADING_GRACE_MS);

      void api
        .predict({
          requestId,
          conversationId: convId,
          turnId: extracted.turnId,
          turns: extracted.turns,
          language: lang,
          ...(opts.forceRefresh ? { forceRefresh: true } : {}),
          ...(opts.previousSuggestion ? { previousSuggestion: opts.previousSuggestion } : {}),
          ...(model ? { sessionModel: model } : {}),
        })
        .then((result) => {
          if (!mountedRef.current || activeRequestRef.current?.requestId !== requestId) return;
          clearTimers();
          activeRequestRef.current = null;

          if (result.ok) {
            if (result.suggestion && !result.skipped) {
              cache.set(convId, extracted.turnId, {
                kind: 'ready',
                suggestion: result.suggestion,
              });
              if (latestRef.current.eligible && latestRef.current.conversationId === convId) {
                setState({
                  phase: 'ready',
                  conversationId: convId,
                  turnId: extracted.turnId,
                  suggestion: result.suggestion,
                });
              } else {
                setState(IDLE_GHOST_STATE);
              }
              return;
            }
            setState(IDLE_GHOST_STATE);
            return;
          }

          if (result.code === 'aborted') {
            setState(IDLE_GHOST_STATE);
            return;
          }

          const until = Date.now() + FAIL_COOLDOWN_MS;
          cache.set(convId, extracted.turnId, { kind: 'cooldown', until });
          setState({
            phase: 'cooldown',
            conversationId: convId,
            turnId: extracted.turnId,
            until,
          });
        })
        .catch(() => {
          if (!mountedRef.current || activeRequestRef.current?.requestId !== requestId) return;
          clearTimers();
          activeRequestRef.current = null;
          const until = Date.now() + FAIL_COOLDOWN_MS;
          cache.set(convId, extracted.turnId, { kind: 'cooldown', until });
          setState({
            phase: 'cooldown',
            conversationId: convId,
            turnId: extracted.turnId,
            until,
          });
        });
    },
    [abortInFlight, clearTimers]
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      abortInFlight();
    };
  }, [abortInFlight]);

  const activeTurn = running || busy;
  useEffect(() => {
    const prevConvId = prevConvIdRef.current;
    const prevActiveTurn = prevActiveTurnRef.current;
    const switchedConversation = prevConvId !== conversationId;
    prevConvIdRef.current = conversationId;
    prevActiveTurnRef.current = activeTurn;

    if (switchedConversation) {
      lastConvSwitchAtRef.current = Date.now();
      abortInFlight();
      setState(IDLE_GHOST_STATE);
    }

    if (!eligible || !conversationId) {
      abortInFlight();
      if (stateRef.current.phase !== 'idle') {
        setState(IDLE_GHOST_STATE);
      }
      return;
    }

    const extracted = latestRef.current.getRecentTurns?.();
    if (extracted) {
      const cached = turnCacheRef.current.get(conversationId, extracted.turnId);
      if (cached?.kind === 'ready') {
        if (
          stateRef.current.phase !== 'ready' ||
          stateRef.current.conversationId !== conversationId ||
          stateRef.current.turnId !== extracted.turnId ||
          stateRef.current.suggestion !== cached.suggestion
        ) {
          setState({
            phase: 'ready',
            conversationId,
            turnId: extracted.turnId,
            suggestion: cached.suggestion,
          });
        }
        return;
      }
      if (cached?.kind === 'dismissed') {
        if (
          stateRef.current.phase !== 'dismissed' ||
          stateRef.current.conversationId !== conversationId ||
          stateRef.current.turnId !== extracted.turnId
        ) {
          setState({ phase: 'dismissed', conversationId, turnId: extracted.turnId });
        }
        return;
      }
    }

    const turnJustEnded = !switchedConversation && prevActiveTurn && !activeTurn;
    if (turnJustEnded) {
      trigger('turn-end');
    }
  }, [abortInFlight, activeTurn, conversationId, eligible, trigger]);

  const onEditorFocus = useCallback(() => {
    if (!latestRef.current.allowFocusTrigger) return;
    if (!latestRef.current.eligible) return;
    if (Date.now() - lastConvSwitchAtRef.current < CONV_SWITCH_SUPPRESS_MS) return;
    trigger('user-focus');
  }, [trigger]);

  const onEditorBlur = useCallback(() => {
    const active = activeRequestRef.current;
    if (active?.source !== 'user-focus') return;
    abortInFlight();
    setState(IDLE_GHOST_STATE);
  }, [abortInFlight]);

  const refresh = useCallback(() => {
    const current = stateRef.current;
    const previousSuggestion = current.phase === 'ready' ? current.suggestion : undefined;
    trigger('manual-refresh', { forceRefresh: true, previousSuggestion });
  }, [trigger]);

  const accept = useCallback((): string | null => {
    const current = stateRef.current;
    if (current.phase !== 'ready') return null;
    setState(IDLE_GHOST_STATE);
    return current.suggestion;
  }, []);

  const dismiss = useCallback(() => {
    const current = stateRef.current;
    const convId = latestRef.current.conversationId;
    abortInFlight();
    if (!convId) {
      setState(IDLE_GHOST_STATE);
      return;
    }
    const turnId =
      current.phase === 'ready' || current.phase === 'loading' || current.phase === 'pending-grace'
        ? current.turnId
        : latestRef.current.getRecentTurns?.()?.turnId;
    if (turnId) {
      turnCacheRef.current.set(convId, turnId, { kind: 'dismissed' });
      setState({ phase: 'dismissed', conversationId: convId, turnId });
    } else {
      setState(IDLE_GHOST_STATE);
    }
  }, [abortInFlight]);

  const hasTurns = eligible && (hasConversationTurns || Boolean(getRecentTurns?.()?.turns.length));
  const overlayActive = eligible && isIntentOverlayActive(state);
  const showIdleRefresh =
    eligible &&
    hasTurns &&
    state.phase !== 'ready' &&
    state.phase !== 'loading' &&
    state.phase !== 'pending-grace';
  const loadingPhraseKey =
    state.phase === 'loading'
      ? (INTENT_LOADING_PHRASE_KEYS[state.phraseIndex] ?? INTENT_LOADING_PHRASE_KEYS[0])
      : INTENT_LOADING_PHRASE_KEYS[0];

  return {
    state: eligible ? state : IDLE_GHOST_STATE,
    eligible,
    overlayActive,
    showIdleRefresh,
    loadingPhraseKey,
    onEditorFocus,
    onEditorBlur,
    refresh,
    accept,
    dismiss,
  };
}
