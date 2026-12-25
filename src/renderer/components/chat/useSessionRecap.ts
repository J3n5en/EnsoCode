import type { DefaultModelRef } from '@shared/defaultModel';
import { useCallback, useEffect, useRef, useState } from 'react';

export const SESSION_RECAP_IDLE_THRESHOLD_MS = 5 * 60_000;

export interface SessionRecapActivitySnapshot {
  role: 'user' | 'assistant' | 'toolResult';
  text?: string;
  toolName?: string;
  isError?: boolean;
  timestamp?: number | string;
}

export interface SessionRecapInvokerRequest {
  sessionId: string;
  lastActivityAt: number | string;
  recentActivity: readonly SessionRecapActivitySnapshot[];
  title?: string;
  language?: string;
  sessionModel?: DefaultModelRef;
}

export interface SessionRecapInvokerResult {
  ok: boolean;
  recap?: string;
  displayOnly?: true;
  persistedToTranscript?: false;
}

export interface UseSessionRecapOptions {
  sessionId: string | null;
  lastActivityAt: number | string | null | undefined;
  recentActivity: readonly SessionRecapActivitySnapshot[];
  /** 随新消息推进而变化的水印（例如消息数或末条消息 id），变化时自动隐藏旧的回归横幅 */
  activityVersion: string | number;
  title?: string;
  language?: string;
  sessionModel?: DefaultModelRef;
  enabled?: boolean;
  now?: () => number;
  requestRecap?: (request: SessionRecapInvokerRequest) => Promise<SessionRecapInvokerResult>;
  abortRecap?: (sessionId: string) => void;
}

export interface SessionRecapBannerState {
  recap: string | null;
  loading: boolean;
  /** 明确标识纯展示态，调用方严禁把该文本回写进会话消息或 JSONL */
  displayOnly: true;
  dismiss: () => void;
}

function parseTimeMs(value: number | string | null | undefined): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value;
  if (typeof value === 'string' && value.trim()) {
    const ms = Date.parse(value.trim());
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

export function shouldRequestSessionRecap(input: {
  sessionId: string | null;
  lastActivityAt: number | string | null | undefined;
  recentActivity: readonly SessionRecapActivitySnapshot[];
  nowMs: number;
}): boolean {
  if (!input.sessionId?.trim()) return false;
  const lastMs = parseTimeMs(input.lastActivityAt);
  if (lastMs === null) return false;
  if (input.nowMs - lastMs < SESSION_RECAP_IDLE_THRESHOLD_MS) return false;
  return input.recentActivity.some(
    (item) =>
      (item.role === 'assistant' && Boolean(item.text?.trim())) ||
      (item.role === 'toolResult' && Boolean(item.toolName?.trim() || item.text?.trim()))
  );
}

/**
 * 重开空闲会话（≥ 5 分钟且含近期助手/工具活动）时的临时单行摘要 Hook。
 * 结果仅保留在本地 React 状态用于横幅展示，不写入会话 store 或 transcript。
 */
export function useSessionRecap(options: UseSessionRecapOptions): SessionRecapBannerState {
  const {
    sessionId,
    lastActivityAt,
    recentActivity,
    activityVersion,
    title,
    language,
    sessionModel,
    enabled = true,
    now = Date.now,
    requestRecap,
    abortRecap,
  } = options;

  const [recap, setRecap] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const dismissedKeyRef = useRef<string | null>(null);
  const lastSessionIdRef = useRef<string | null>(null);
  const lastActivityVersionRef = useRef<string | number>(activityVersion);
  const requestRecapRef = useRef(requestRecap);
  requestRecapRef.current = requestRecap;
  const abortRecapRef = useRef(abortRecap);
  abortRecapRef.current = abortRecap;
  const nowRef = useRef(now);
  nowRef.current = now;
  const recentActivityRef = useRef(recentActivity);
  recentActivityRef.current = recentActivity;
  const metaRef = useRef({ title, language, sessionModel });
  metaRef.current = { title, language, sessionModel };

  const dismiss = useCallback(() => {
    if (sessionId) {
      dismissedKeyRef.current = `${sessionId}:${activityVersion}`;
      abortRecapRef.current?.(sessionId);
    }
    setRecap(null);
    setLoading(false);
  }, [sessionId, activityVersion]);

  // 同一会话有新消息推进时立刻清掉过期回归横幅
  useEffect(() => {
    if (
      lastSessionIdRef.current === sessionId &&
      lastActivityVersionRef.current !== activityVersion
    ) {
      setRecap(null);
      setLoading(false);
    }
    lastSessionIdRef.current = sessionId;
    lastActivityVersionRef.current = activityVersion;
  }, [sessionId, activityVersion]);

  // 切入会话时按 5 分钟静默门控请求一次性临时摘要
  useEffect(() => {
    if (!enabled || !sessionId || !requestRecapRef.current) {
      setRecap(null);
      setLoading(false);
      return;
    }
    const key = `${sessionId}:${activityVersion}`;
    if (dismissedKeyRef.current === key) {
      setRecap(null);
      setLoading(false);
      return;
    }
    const activity = recentActivityRef.current;
    if (
      !shouldRequestSessionRecap({
        sessionId,
        lastActivityAt,
        recentActivity: activity,
        nowMs: nowRef.current(),
      })
    ) {
      setRecap(null);
      setLoading(false);
      return;
    }

    let cancelled = false;
    setRecap(null);
    setLoading(true);
    const { title: curTitle, language: curLang, sessionModel: curModel } = metaRef.current;
    void requestRecapRef
      .current({
        sessionId,
        lastActivityAt: lastActivityAt as number | string,
        recentActivity: activity,
        ...(curTitle ? { title: curTitle } : {}),
        ...(curLang ? { language: curLang } : {}),
        ...(curModel ? { sessionModel: curModel } : {}),
      })
      .then((result) => {
        if (cancelled) return;
        setLoading(false);
        if (result?.ok && typeof result.recap === 'string' && result.recap.trim()) {
          setRecap(result.recap.trim());
        } else {
          setRecap(null);
        }
      })
      .catch(() => {
        if (cancelled) return;
        setLoading(false);
        setRecap(null);
      });

    return () => {
      cancelled = true;
      abortRecapRef.current?.(sessionId);
    };
  }, [enabled, sessionId, lastActivityAt, activityVersion]);

  return {
    recap,
    loading,
    displayOnly: true,
    dismiss,
  };
}
