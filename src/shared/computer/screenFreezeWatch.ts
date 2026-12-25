export type FreezeWatchMode = 'jpeg' | 'webrtc';
export type FreezeWatchStatus = 'healthy' | 'suspected' | 'frozen';
export type FreezeWatchReason = 'pulse-lost' | 'jpeg-stalled' | 'video-stalled' | null;
export type FreezeWatchAction = 'none' | 'nudge-jpeg' | 'rebuild-webrtc' | 'reconnect';

export interface FreezeWatchConfig {
  pulseTimeoutMs: number;
  stallSuspectMs: number;
  stallFreezeMs: number;
  recoveryCooldownMs: number;
  maxRecoveries: number;
  notifyCooldownMs: number;
  notifyPersistMs: number;
}

export interface FreezeWatchState {
  status: FreezeWatchStatus;
  reason: FreezeWatchReason;
  recoveryAttempts: number;
}

export interface FreezeWatchPulse {
  mode: FreezeWatchMode;
  jpegSeq: number;
  videoFrames: number;
}

export interface FreezeWatchTickResult extends FreezeWatchState {
  action: FreezeWatchAction;
  /** 是否该打扰用户：冷却期内的新冻结先静默自愈，持续不好才再提示 */
  notify: boolean;
}

export interface ScreenFreezeWatch {
  reset(now: number, mode: FreezeWatchMode): void;
  setMode(mode: FreezeWatchMode, now: number): void;
  /** 有一段时间没在观察（切后台、锁屏、刚手动刷新）：从现在重新计时，不把空档算成卡顿 */
  resume(now: number): void;
  onPulse(pulse: FreezeWatchPulse, now: number): void;
  onJpegDrawn(seq: number, now: number): void;
  onVideoFrameObserved(decodedFrames: number, now: number): void;
  tick(now: number): FreezeWatchTickResult;
}

export const DEFAULT_FREEZE_WATCH_CONFIG: Readonly<FreezeWatchConfig> = Object.freeze({
  pulseTimeoutMs: 5500,
  stallSuspectMs: 3200,
  stallFreezeMs: 5500,
  recoveryCooldownMs: 6000,
  maxRecoveries: 4,
  notifyCooldownMs: 60_000,
  notifyPersistMs: 15_000,
});

function sanitizeNonNegative(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value) || value < 0) {
    return fallback;
  }
  return value;
}

function normalizeConfig(overrides?: Partial<FreezeWatchConfig>): FreezeWatchConfig {
  const pulseTimeoutMs = sanitizeNonNegative(
    overrides?.pulseTimeoutMs,
    DEFAULT_FREEZE_WATCH_CONFIG.pulseTimeoutMs
  );
  const stallSuspectMs = sanitizeNonNegative(
    overrides?.stallSuspectMs,
    DEFAULT_FREEZE_WATCH_CONFIG.stallSuspectMs
  );
  const rawStallFreezeMs = sanitizeNonNegative(
    overrides?.stallFreezeMs,
    DEFAULT_FREEZE_WATCH_CONFIG.stallFreezeMs
  );
  const stallFreezeMs = Math.max(stallSuspectMs, rawStallFreezeMs);
  const recoveryCooldownMs = sanitizeNonNegative(
    overrides?.recoveryCooldownMs,
    DEFAULT_FREEZE_WATCH_CONFIG.recoveryCooldownMs
  );
  const maxRecoveries = Math.floor(
    sanitizeNonNegative(overrides?.maxRecoveries, DEFAULT_FREEZE_WATCH_CONFIG.maxRecoveries)
  );
  return {
    pulseTimeoutMs,
    stallSuspectMs,
    stallFreezeMs,
    recoveryCooldownMs,
    maxRecoveries,
    notifyCooldownMs: sanitizeNonNegative(
      overrides?.notifyCooldownMs,
      DEFAULT_FREEZE_WATCH_CONFIG.notifyCooldownMs
    ),
    notifyPersistMs: sanitizeNonNegative(
      overrides?.notifyPersistMs,
      DEFAULT_FREEZE_WATCH_CONFIG.notifyPersistMs
    ),
  };
}

function pickRecoveryAction(
  reason: Exclude<FreezeWatchReason, null>,
  mode: FreezeWatchMode,
  attempts: number,
  maxRecoveries: number
): FreezeWatchAction {
  switch (reason) {
    case 'pulse-lost':
      if (mode === 'webrtc' && attempts === 0) {
        return 'rebuild-webrtc';
      }
      return 'reconnect';
    case 'jpeg-stalled': {
      const nudgeLimit = maxRecoveries <= 2 ? 1 : 2;
      return attempts < nudgeLimit ? 'nudge-jpeg' : 'reconnect';
    }
    case 'video-stalled':
      return attempts === 0 ? 'rebuild-webrtc' : 'reconnect';
    default: {
      const _exhaustive: never = reason;
      return _exhaustive;
    }
  }
}

export function createScreenFreezeWatch(
  configOverrides?: Partial<FreezeWatchConfig>
): ScreenFreezeWatch {
  const config = normalizeConfig(configOverrides);

  let mode: FreezeWatchMode = 'jpeg';
  let status: FreezeWatchStatus = 'healthy';
  let reason: FreezeWatchReason = null;
  let recoveryAttempts = 0;
  let lastRecoveryAt: number | null = null;
  let lastPulseAt: number | null = null;

  let hostJpegSeq = 0;
  let lastDrawnJpegSeq = 0;
  let jpegStallSince: number | null = null;

  let lastHostVideoFrames: number | null = null;
  let lastVideoPulseAt: number | null = null;
  let lastDecodedVideoFrames: number | null = null;
  let lastVideoAdvanceAt: number | null = null;
  let videoStallSince: number | null = null;

  // 自动恢复会 reset / 换模式，提示冷却要跨过它们
  let frozenSince: number | null = null;
  let lastNotifiedAt: number | null = null;
  let notifying = false;

  function updateNotify(now: number): boolean {
    if (status !== 'frozen') {
      frozenSince = null;
      notifying = false;
      return false;
    }
    frozenSince ??= now;
    notifying ||=
      lastNotifiedAt === null ||
      now - lastNotifiedAt >= config.notifyCooldownMs ||
      now - frozenSince >= config.notifyPersistMs;
    if (notifying) lastNotifiedAt = now;
    return notifying;
  }

  function clearStallTracking(): void {
    jpegStallSince = null;
    videoStallSince = null;
    lastHostVideoFrames = null;
    lastVideoPulseAt = null;
    lastDecodedVideoFrames = null;
    lastVideoAdvanceAt = null;
  }

  function markFreshFrameProgress(now: number): void {
    status = 'healthy';
    reason = null;
    recoveryAttempts = 0;
    lastRecoveryAt = null;
    if (lastPulseAt !== null) {
      lastPulseAt = Math.max(lastPulseAt, now);
    }
  }

  function evaluateDiagnosis(now: number): {
    status: FreezeWatchStatus;
    reason: FreezeWatchReason;
  } {
    if (lastPulseAt !== null) {
      const sincePulseMs = Math.max(0, now - lastPulseAt);
      if (sincePulseMs >= config.pulseTimeoutMs) {
        return { status: 'frozen', reason: 'pulse-lost' };
      }
    }

    if (mode === 'jpeg' && jpegStallSince !== null && hostJpegSeq > lastDrawnJpegSeq) {
      const stallMs = Math.max(0, now - jpegStallSince);
      if (stallMs >= config.stallFreezeMs) {
        return { status: 'frozen', reason: 'jpeg-stalled' };
      }
      if (stallMs >= config.stallSuspectMs) {
        return { status: 'suspected', reason: 'jpeg-stalled' };
      }
    }

    if (mode === 'webrtc' && videoStallSince !== null) {
      const stallMs = Math.max(0, now - videoStallSince);
      if (stallMs >= config.stallFreezeMs) {
        return { status: 'frozen', reason: 'video-stalled' };
      }
      if (stallMs >= config.stallSuspectMs) {
        return { status: 'suspected', reason: 'video-stalled' };
      }
    }

    return { status: 'healthy', reason: null };
  }

  return {
    reset(_now: number, nextMode: FreezeWatchMode): void {
      mode = nextMode;
      status = 'healthy';
      reason = null;
      recoveryAttempts = 0;
      lastRecoveryAt = null;
      lastPulseAt = null;
      hostJpegSeq = 0;
      lastDrawnJpegSeq = 0;
      frozenSince = null;
      notifying = false;
      clearStallTracking();
    },

    setMode(nextMode: FreezeWatchMode, _now: number): void {
      if (nextMode === mode) return;
      mode = nextMode;
      status = 'healthy';
      reason = null;
      recoveryAttempts = 0;
      lastRecoveryAt = null;
      clearStallTracking();
    },

    resume(now: number): void {
      status = 'healthy';
      reason = null;
      if (lastPulseAt !== null) lastPulseAt = now;
      if (jpegStallSince !== null) jpegStallSince = now;
      if (videoStallSince !== null) videoStallSince = now;
      frozenSince = null;
      notifying = false;
    },

    onPulse(pulse: FreezeWatchPulse, now: number): void {
      if (!Number.isFinite(now)) return;
      lastPulseAt = now;

      if (mode === 'jpeg' && pulse.mode === 'jpeg') {
        if (Number.isFinite(pulse.jpegSeq) && pulse.jpegSeq >= 0) {
          hostJpegSeq = Math.max(hostJpegSeq, pulse.jpegSeq);
        }
        if (hostJpegSeq > lastDrawnJpegSeq) {
          if (jpegStallSince === null) {
            jpegStallSince = now;
          }
        } else {
          jpegStallSince = null;
        }
        return;
      }

      if (mode === 'webrtc' && pulse.mode === 'webrtc') {
        if (!Number.isFinite(pulse.videoFrames) || pulse.videoFrames < 0) return;

        if (lastHostVideoFrames === null || pulse.videoFrames < lastHostVideoFrames) {
          lastHostVideoFrames = pulse.videoFrames;
          lastVideoPulseAt = now;
          videoStallSince = null;
          return;
        }

        const hostGrew = pulse.videoFrames > lastHostVideoFrames;
        const clientAdvancedInWindow =
          lastVideoAdvanceAt !== null &&
          lastVideoPulseAt !== null &&
          lastVideoAdvanceAt > lastVideoPulseAt;

        if (hostGrew && !clientAdvancedInWindow && lastDecodedVideoFrames !== null) {
          videoStallSince ??= now;
        } else {
          videoStallSince = null;
        }

        lastHostVideoFrames = pulse.videoFrames;
        lastVideoPulseAt = now;
      }
    },

    onJpegDrawn(seq: number, now: number): void {
      if (!Number.isFinite(seq) || seq < 0 || !Number.isFinite(now)) return;
      if (seq <= lastDrawnJpegSeq) return;

      lastDrawnJpegSeq = seq;
      markFreshFrameProgress(now);
      jpegStallSince = hostJpegSeq > lastDrawnJpegSeq ? now : null;
    },

    onVideoFrameObserved(decodedFrames: number, now: number): void {
      if (!Number.isFinite(decodedFrames) || decodedFrames < 0 || !Number.isFinite(now)) return;

      const isInitialZero = lastDecodedVideoFrames === null && decodedFrames === 0;
      const isCounterResetToZero =
        lastDecodedVideoFrames !== null &&
        decodedFrames < lastDecodedVideoFrames &&
        decodedFrames === 0;

      if (isInitialZero || isCounterResetToZero) {
        lastDecodedVideoFrames = 0;
        return;
      }

      const advanced =
        lastDecodedVideoFrames === null ||
        decodedFrames > lastDecodedVideoFrames ||
        decodedFrames < lastDecodedVideoFrames;

      if (!advanced) return;

      lastDecodedVideoFrames = decodedFrames;
      lastVideoAdvanceAt = now;
      videoStallSince = null;
      markFreshFrameProgress(now);
    },

    tick(now: number): FreezeWatchTickResult {
      if (!Number.isFinite(now)) {
        return { status, reason, action: 'none', recoveryAttempts, notify: notifying };
      }

      const diagnosis = evaluateDiagnosis(now);
      status = diagnosis.status;
      reason = diagnosis.reason;

      let action: FreezeWatchAction = 'none';
      if (status === 'frozen' && reason !== null) {
        const cooldownElapsed =
          lastRecoveryAt === null || Math.max(0, now - lastRecoveryAt) >= config.recoveryCooldownMs;
        if (cooldownElapsed && recoveryAttempts < config.maxRecoveries) {
          action = pickRecoveryAction(reason, mode, recoveryAttempts, config.maxRecoveries);
          recoveryAttempts += 1;
          lastRecoveryAt = now;
        }
      }

      return {
        status,
        reason,
        action,
        recoveryAttempts,
        notify: updateNotify(now),
      };
    },
  };
}
