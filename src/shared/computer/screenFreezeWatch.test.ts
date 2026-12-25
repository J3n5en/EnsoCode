import { describe, expect, it } from 'vitest';
import { createScreenFreezeWatch, DEFAULT_FREEZE_WATCH_CONFIG } from './screenFreezeWatch';

describe('screenFreezeWatch', () => {
  it('never falsely alarms on a genuinely static screen in JPEG or WebRTC mode', () => {
    const watch = createScreenFreezeWatch();
    watch.reset(0, 'jpeg');
    watch.onJpegDrawn(12, 100);

    for (let t = 2000; t <= 60_000; t += 2000) {
      watch.onPulse({ mode: 'jpeg', jpegSeq: 12, videoFrames: 0 }, t);
      expect(watch.tick(t + 500)).toEqual({
        status: 'healthy',
        reason: null,
        action: 'none',
        recoveryAttempts: 0,
      });
    }

    // Switch to WebRTC static desktop where pulses continue with steady videoFrames
    watch.reset(61_000, 'webrtc');
    watch.onVideoFrameObserved(80, 61_100);
    for (let t = 62_000; t <= 120_000; t += 2000) {
      watch.onPulse({ mode: 'webrtc', jpegSeq: 0, videoFrames: 80 }, t);
      expect(watch.tick(t + 500)).toEqual({
        status: 'healthy',
        reason: null,
        action: 'none',
        recoveryAttempts: 0,
      });
    }
  });

  it('does not trigger pulse-lost before any pulse has ever arrived', () => {
    const watch = createScreenFreezeWatch();
    watch.reset(0, 'jpeg');
    expect(watch.tick(30_000)).toEqual({
      status: 'healthy',
      reason: null,
      action: 'none',
      recoveryAttempts: 0,
    });
  });

  it('detects pulse-lost and escalates WebRTC rebuild before reconnect', () => {
    const watch = createScreenFreezeWatch();
    watch.reset(0, 'jpeg');
    watch.onPulse({ mode: 'jpeg', jpegSeq: 5, videoFrames: 0 }, 1000);
    watch.onJpegDrawn(5, 1000);

    expect(watch.tick(1000 + DEFAULT_FREEZE_WATCH_CONFIG.pulseTimeoutMs - 1)).toEqual({
      status: 'healthy',
      reason: null,
      action: 'none',
      recoveryAttempts: 0,
    });

    expect(watch.tick(1000 + DEFAULT_FREEZE_WATCH_CONFIG.pulseTimeoutMs)).toEqual({
      status: 'frozen',
      reason: 'pulse-lost',
      action: 'reconnect',
      recoveryAttempts: 1,
    });

    // In WebRTC mode, pulse-lost first recommends rebuild-webrtc then escalates to reconnect
    watch.reset(20_000, 'webrtc');
    watch.onPulse({ mode: 'webrtc', jpegSeq: 0, videoFrames: 10 }, 21_000);
    watch.onVideoFrameObserved(10, 21_000);

    const first = watch.tick(21_000 + DEFAULT_FREEZE_WATCH_CONFIG.pulseTimeoutMs);
    expect(first).toEqual({
      status: 'frozen',
      reason: 'pulse-lost',
      action: 'rebuild-webrtc',
      recoveryAttempts: 1,
    });

    // Inside cooldown -> no duplicate action
    expect(watch.tick(21_000 + DEFAULT_FREEZE_WATCH_CONFIG.pulseTimeoutMs + 1000)).toEqual({
      status: 'frozen',
      reason: 'pulse-lost',
      action: 'none',
      recoveryAttempts: 1,
    });

    // After cooldown -> escalates to reconnect
    const second = watch.tick(
      21_000 +
        DEFAULT_FREEZE_WATCH_CONFIG.pulseTimeoutMs +
        DEFAULT_FREEZE_WATCH_CONFIG.recoveryCooldownMs
    );
    expect(second).toEqual({
      status: 'frozen',
      reason: 'pulse-lost',
      action: 'reconnect',
      recoveryAttempts: 2,
    });
  });

  it('detects jpeg-stalled, escalates after consecutive nudges, and resets on fresh frame', () => {
    const watch = createScreenFreezeWatch();
    watch.reset(0, 'jpeg');
    watch.onJpegDrawn(10, 500);
    watch.onPulse({ mode: 'jpeg', jpegSeq: 15, videoFrames: 0 }, 1000);

    // Below stallSuspectMs
    expect(watch.tick(4199)).toEqual({
      status: 'healthy',
      reason: null,
      action: 'none',
      recoveryAttempts: 0,
    });

    // Suspected at stallSuspectMs (3200ms after 1000)
    watch.onPulse({ mode: 'jpeg', jpegSeq: 16, videoFrames: 0 }, 4200);
    expect(watch.tick(4200)).toEqual({
      status: 'suspected',
      reason: 'jpeg-stalled',
      action: 'none',
      recoveryAttempts: 0,
    });

    // Duplicate draw of already-drawn frame must not clear stall
    watch.onJpegDrawn(10, 5000);

    // Frozen at stallFreezeMs (5500ms after 1000) -> 1st nudge-jpeg
    watch.onPulse({ mode: 'jpeg', jpegSeq: 17, videoFrames: 0 }, 6500);
    expect(watch.tick(6500)).toEqual({
      status: 'frozen',
      reason: 'jpeg-stalled',
      action: 'nudge-jpeg',
      recoveryAttempts: 1,
    });

    // Cooldown suppresses recovery until +6000ms
    watch.onPulse({ mode: 'jpeg', jpegSeq: 18, videoFrames: 0 }, 10_000);
    expect(watch.tick(10_000)).toEqual({
      status: 'frozen',
      reason: 'jpeg-stalled',
      action: 'none',
      recoveryAttempts: 1,
    });

    // 2nd nudge-jpeg after cooldown
    watch.onPulse({ mode: 'jpeg', jpegSeq: 19, videoFrames: 0 }, 12_500);
    expect(watch.tick(12_500)).toEqual({
      status: 'frozen',
      reason: 'jpeg-stalled',
      action: 'nudge-jpeg',
      recoveryAttempts: 2,
    });

    // 3rd failure escalates to reconnect
    watch.onPulse({ mode: 'jpeg', jpegSeq: 20, videoFrames: 0 }, 18_500);
    expect(watch.tick(18_500)).toEqual({
      status: 'frozen',
      reason: 'jpeg-stalled',
      action: 'reconnect',
      recoveryAttempts: 3,
    });

    // Fresh frame immediately restores healthy and clears recoveryAttempts
    watch.onJpegDrawn(20, 19_000);
    expect(watch.tick(19_000)).toEqual({
      status: 'healthy',
      reason: null,
      action: 'none',
      recoveryAttempts: 0,
    });
  });

  it('detects video-stalled without false alarms when frames arrive ahead of pulses', () => {
    const watch = createScreenFreezeWatch();
    watch.reset(0, 'webrtc');

    // Frame decoded BEFORE the pulse reporting that host frame arrives, then screen goes static
    watch.onPulse({ mode: 'webrtc', jpegSeq: 0, videoFrames: 50 }, 1000);
    watch.onVideoFrameObserved(50, 1000);
    watch.onVideoFrameObserved(51, 2500);
    watch.onPulse({ mode: 'webrtc', jpegSeq: 0, videoFrames: 51 }, 3000);
    watch.onPulse({ mode: 'webrtc', jpegSeq: 0, videoFrames: 51 }, 6000);
    watch.onPulse({ mode: 'webrtc', jpegSeq: 0, videoFrames: 51 }, 9000);
    expect(watch.tick(9500)).toEqual({
      status: 'healthy',
      reason: null,
      action: 'none',
      recoveryAttempts: 0,
    });

    // Now host keeps producing frames while decoder stays frozen at 51
    watch.onPulse({ mode: 'webrtc', jpegSeq: 0, videoFrames: 80 }, 11_000);
    watch.onVideoFrameObserved(51, 12_000);
    watch.onPulse({ mode: 'webrtc', jpegSeq: 0, videoFrames: 110 }, 14_200);
    expect(watch.tick(14_200)).toEqual({
      status: 'suspected',
      reason: 'video-stalled',
      action: 'none',
      recoveryAttempts: 0,
    });

    watch.onPulse({ mode: 'webrtc', jpegSeq: 0, videoFrames: 140 }, 16_500);
    expect(watch.tick(16_500)).toEqual({
      status: 'frozen',
      reason: 'video-stalled',
      action: 'rebuild-webrtc',
      recoveryAttempts: 1,
    });

    // Resetting decodedFrames to 0 on a newly attached track is not yet a drawn frame
    watch.onVideoFrameObserved(0, 17_000);
    watch.onPulse({ mode: 'webrtc', jpegSeq: 0, videoFrames: 170 }, 20_000);
    watch.onPulse({ mode: 'webrtc', jpegSeq: 0, videoFrames: 200 }, 22_500);
    expect(watch.tick(22_500)).toEqual({
      status: 'frozen',
      reason: 'video-stalled',
      action: 'reconnect',
      recoveryAttempts: 2,
    });

    // First decoded frame (> 0) on the rebuilt stream immediately recovers
    watch.onVideoFrameObserved(1, 23_000);
    expect(watch.tick(23_000)).toEqual({
      status: 'healthy',
      reason: null,
      action: 'none',
      recoveryAttempts: 0,
    });
  });

  it('caps recovery attempts at maxRecoveries to prevent infinite loops', () => {
    const watch = createScreenFreezeWatch({
      pulseTimeoutMs: 1000,
      recoveryCooldownMs: 1000,
      maxRecoveries: 2,
    });
    watch.reset(0, 'jpeg');
    watch.onPulse({ mode: 'jpeg', jpegSeq: 1, videoFrames: 0 }, 1000);

    expect(watch.tick(2000)).toEqual({
      status: 'frozen',
      reason: 'pulse-lost',
      action: 'reconnect',
      recoveryAttempts: 1,
    });
    expect(watch.tick(3000)).toEqual({
      status: 'frozen',
      reason: 'pulse-lost',
      action: 'reconnect',
      recoveryAttempts: 2,
    });
    // Exhausted budget -> stays frozen with action: 'none'
    expect(watch.tick(10_000)).toEqual({
      status: 'frozen',
      reason: 'pulse-lost',
      action: 'none',
      recoveryAttempts: 2,
    });
  });

  it('handles setMode idempotently and clears cross-mode stalls on mode change', () => {
    const watch = createScreenFreezeWatch();
    watch.reset(0, 'jpeg');
    watch.onPulse({ mode: 'jpeg', jpegSeq: 5, videoFrames: 0 }, 1000);

    // Calling setMode with the same mode preserves ongoing stall tracking
    watch.setMode('jpeg', 2000);
    watch.onPulse({ mode: 'jpeg', jpegSeq: 6, videoFrames: 0 }, 4200);
    expect(watch.tick(4200).status).toBe('suspected');

    // Switching mode clears JPEG stall state cleanly
    watch.setMode('webrtc', 4300);
    expect(watch.tick(4300)).toEqual({
      status: 'healthy',
      reason: null,
      action: 'none',
      recoveryAttempts: 0,
    });
  });
});
