import { describe, expect, it } from 'vitest';
import {
  clamp01,
  clientPointToNormalizedContain,
  fitAspectSize,
  isMissingHandlerError,
  mapNormalizedToSourcePoint,
  normalizedToContainPosition,
  parseRemoteScreenAck,
  parseRemoteScreenInputCommand,
  parseRemoteScreenLockInputCommand,
  parseRemoteScreenQualityOptions,
  parseRemoteScreenSignal,
  parseRemoteScreenStartOptions,
  parseRemoteScreenStreamOptions,
  REMOTE_SCREEN_DEFAULTS,
  REMOTE_SCREEN_LIMITS,
  REMOTE_SCREEN_RELAY_LIMIT,
  raiseRelayLimit,
} from './remoteScreen';

describe('relay limit', () => {
  const opts = { maxWidth: 3840, maxHeight: 2160, fps: 60, quality: 94 };

  it('is accepted next to the picture options, and stays out of them when missing', () => {
    const relayLimit = REMOTE_SCREEN_RELAY_LIMIT;
    expect(parseRemoteScreenStartOptions({ ...opts, relayLimit })?.relayLimit).toEqual(relayLimit);
    expect(parseRemoteScreenStreamOptions({ ...opts, relayLimit })).toEqual({
      ...opts,
      relayLimit,
    });
    expect(parseRemoteScreenStreamOptions(opts)).toEqual(opts);
  });

  it('is refused when malformed and held to 8 Mbps', () => {
    for (const relayLimit of [null, true, 'saver', [], { kbps: Number.NaN }, { fps: '10' }]) {
      expect(parseRemoteScreenStreamOptions({ ...opts, relayLimit })).toBeNull();
      expect(parseRemoteScreenStartOptions({ ...opts, relayLimit })).toBeNull();
    }
    const kbps = (value?: number) =>
      parseRemoteScreenStreamOptions({ relayLimit: { kbps: value } })?.relayLimit?.kbps;
    expect(kbps(900_000)).toBe(8_000);
    expect(kbps(-1)).toBeGreaterThan(0);
    expect(kbps()).toBe(4_000);
  });

  it('is raised only for what the viewer turned up, and lowered again with it', () => {
    const base = REMOTE_SCREEN_RELAY_LIMIT;
    expect(raiseRelayLimit(base, { fps: 8 })).toEqual(base);
    expect(raiseRelayLimit(base, { maxWidth: 1280, maxHeight: 800, fps: 10, quality: 70 })).toEqual(
      base
    );
    const fast = raiseRelayLimit(base, { fps: 30 });
    expect(fast).toEqual({ ...base, fps: 30, kbps: 8_000 });
    expect(raiseRelayLimit(fast, { quality: 92 })).toEqual({ ...fast, quality: 92 });
    expect(raiseRelayLimit(fast, { fps: 8 })).toEqual(base);
  });
});

describe('remoteScreen shared protocol', () => {
  it('normalizes and bounds start options', () => {
    expect(parseRemoteScreenStartOptions({})).toEqual({
      sourceId: 'primary',
      maxWidth: REMOTE_SCREEN_DEFAULTS.maxWidth,
      maxHeight: REMOTE_SCREEN_DEFAULTS.maxHeight,
      fps: REMOTE_SCREEN_DEFAULTS.fps,
      quality: REMOTE_SCREEN_DEFAULTS.quality,
      preferWebRtc: true,
    });

    expect(
      parseRemoteScreenStartOptions({
        sourceId: 'display:1',
        maxWidth: 9999,
        maxHeight: 100,
        fps: 120,
        quality: 10,
        preferWebRtc: false,
      })
    ).toEqual({
      sourceId: 'display:1',
      maxWidth: REMOTE_SCREEN_LIMITS.maxWidth,
      maxHeight: REMOTE_SCREEN_LIMITS.minHeight,
      fps: REMOTE_SCREEN_LIMITS.maxFps,
      quality: REMOTE_SCREEN_LIMITS.minQuality,
      preferWebRtc: false,
    });

    expect(
      parseRemoteScreenQualityOptions({ maxWidth: 2560, maxHeight: 1600, fps: 30, quality: 90 })
    ).toEqual({ maxWidth: 2560, maxHeight: 1600, fps: 30, quality: 90 });
    expect(parseRemoteScreenQualityOptions({ fps: 999 })).toEqual({
      maxWidth: REMOTE_SCREEN_DEFAULTS.maxWidth,
      maxHeight: REMOTE_SCREEN_DEFAULTS.maxHeight,
      fps: REMOTE_SCREEN_LIMITS.maxFps,
      quality: REMOTE_SCREEN_DEFAULTS.quality,
    });

    expect(parseRemoteScreenStartOptions(null)).toBeNull();
    expect(parseRemoteScreenStartOptions({ sourceId: '   ' })).toBeNull();
    expect(parseRemoteScreenStartOptions({ preferWebRtc: 'yes' })).toBeNull();
  });

  it('keeps a 90 fps choice instead of rounding it down to 60', () => {
    expect(parseRemoteScreenQualityOptions({ fps: 90 })).toMatchObject({ fps: 90 });
    expect(parseRemoteScreenStartOptions({ fps: 90 })).toMatchObject({ fps: 90 });
    expect(parseRemoteScreenStreamOptions({ fps: 90 })).toMatchObject({ fps: 90 });
  });

  it('validates ack payloads', () => {
    expect(parseRemoteScreenAck('sess-1', 42)).toEqual({ sessionId: 'sess-1', seq: 42 });
    expect(parseRemoteScreenAck('', 1)).toBeNull();
    expect(parseRemoteScreenAck('sess-1', -1)).toBeNull();
    expect(parseRemoteScreenAck('sess-1', 1.5)).toBeNull();
  });

  it('validates and clamps input commands', () => {
    for (const kind of ['dragStart', 'dragMove', 'dragEnd']) {
      expect(parseRemoteScreenInputCommand({ kind, fx: 1.5, fy: 0.75 })).toEqual({
        kind,
        fx: 1,
        fy: 0.75,
      });
      expect(parseRemoteScreenInputCommand({ kind, fx: 0.5 })).toBeNull();
    }
    expect(parseRemoteScreenInputCommand({ kind: 'move', fx: 0.25, fy: 0.75 })).toEqual({
      kind: 'move',
      fx: 0.25,
      fy: 0.75,
    });
    expect(
      parseRemoteScreenInputCommand({
        kind: 'tap',
        fx: 1.4,
        fy: -0.2,
        modifiers: ['cmd', 'shift', 'cmd'],
      })
    ).toEqual({
      kind: 'tap',
      fx: 1,
      fy: 0,
      modifiers: ['cmd', 'shift'],
    });
    expect(
      parseRemoteScreenInputCommand({
        kind: 'doubleTap',
        fx: 0.5,
        fy: 0.5,
      })
    ).toEqual({ kind: 'doubleTap', fx: 0.5, fy: 0.5 });
    expect(
      parseRemoteScreenInputCommand({
        kind: 'rightClick',
        fx: 0.1,
        fy: 0.9,
      })
    ).toEqual({ kind: 'rightClick', fx: 0.1, fy: 0.9 });
    expect(
      parseRemoteScreenInputCommand({
        kind: 'drag',
        fromFx: 0.1,
        fromFy: 0.2,
        toFx: 0.8,
        toFy: 0.9,
        points: [
          { fx: 0.1, fy: 0.2 },
          { fx: 0.45, fy: 0.55 },
          { fx: 0.8, fy: 0.9 },
        ],
      })
    ).toEqual({
      kind: 'drag',
      fromFx: 0.1,
      fromFy: 0.2,
      toFx: 0.8,
      toFy: 0.9,
      points: [
        { fx: 0.1, fy: 0.2 },
        { fx: 0.45, fy: 0.55 },
        { fx: 0.8, fy: 0.9 },
      ],
    });
    expect(
      parseRemoteScreenInputCommand({ kind: 'scroll', fx: 0.5, fy: 0.5, dx: 0, dy: -5000 })
    ).toEqual({
      kind: 'scroll',
      fx: 0.5,
      fy: 0.5,
      dx: 0,
      dy: -2000,
    });
    expect(parseRemoteScreenInputCommand({ kind: 'text', text: '你好 hello' })).toEqual({
      kind: 'text',
      text: '你好 hello',
    });
    const typed = (text: string) =>
      parseRemoteScreenInputCommand({ kind: 'text', text, typed: true });
    expect(['a', ' ', '~'].map(typed)).toEqual(
      ['a', ' ', '~'].map((text) => ({ kind: 'text', text, typed: true }))
    );
    // 不是单个可见 ASCII 字符的，只当普通文字
    expect(['ab', '你', '\n', '\u007f'].map(typed)).toEqual(
      ['ab', '你', '\n', '\u007f'].map((text) => ({ kind: 'text', text }))
    );
    expect(parseRemoteScreenLockInputCommand({ kind: 'text', text: 'a', typed: true })).toEqual({
      kind: 'text',
      text: 'a',
    });
    expect(
      parseRemoteScreenInputCommand({ kind: 'key', key: 'Escape', modifiers: ['ctrl'] })
    ).toEqual({
      kind: 'key',
      key: 'Escape',
      modifiers: ['ctrl'],
    });
    expect(parseRemoteScreenInputCommand({ kind: 'key', key: 'e', modifiers: ['win'] })).toEqual({
      kind: 'key',
      key: 'e',
      modifiers: ['win'],
    });

    // Reject malformed inputs
    expect(parseRemoteScreenInputCommand({ kind: 'tap', fx: Number.NaN, fy: 0.5 })).toBeNull();
    expect(
      parseRemoteScreenInputCommand({ kind: 'tap', fx: 0.5, fy: 0.5, modifiers: ['bogus'] })
    ).toBeNull();
    expect(parseRemoteScreenInputCommand({ kind: 'text', text: '' })).toBeNull();
    expect(parseRemoteScreenInputCommand({ kind: 'key', key: '   ' })).toBeNull();
    expect(parseRemoteScreenInputCommand({ kind: 'unknown' })).toBeNull();
  });

  it('reads low latency from a video request, and treats anything else as off', () => {
    const ask = (extra: object) =>
      parseRemoteScreenSignal({ kind: 'request-offer', sessionId: 's1', ...extra });
    expect(ask({ lowLatency: true })).toEqual({
      kind: 'request-offer',
      sessionId: 's1',
      lowLatency: true,
    });
    for (const extra of [{}, { lowLatency: false }, { lowLatency: 'true' }, { lowLatency: 1 }]) {
      expect(ask(extra)).toEqual({ kind: 'request-offer', sessionId: 's1' });
    }
  });

  it('parses a screen state resync request', () => {
    expect(parseRemoteScreenSignal({ kind: 'request-screen-state', sessionId: 's1' })).toEqual({
      kind: 'request-screen-state',
      sessionId: 's1',
    });
    expect(parseRemoteScreenSignal({ kind: 'request-screen-state' })).toBeNull();
  });

  it('carries the remote audio request only when it is explicitly true', () => {
    const ask = (extra: object) =>
      parseRemoteScreenSignal({ kind: 'request-offer', sessionId: 's1', ...extra });
    expect(ask({ audio: true })).toEqual({ kind: 'request-offer', sessionId: 's1', audio: true });
    for (const extra of [{}, { audio: false }, { audio: 'true' }, { audio: 1 }]) {
      expect(ask(extra)).toEqual({ kind: 'request-offer', sessionId: 's1' });
    }
  });

  it('parses parallel audio-only signaling messages', () => {
    expect(
      parseRemoteScreenSignal({
        kind: 'request-audio-offer',
        sessionId: 's1',
        iceServers: [{ urls: 'stun:stun.cloudflare.com:3478' }],
      })
    ).toEqual({
      kind: 'request-audio-offer',
      sessionId: 's1',
      iceServers: [{ urls: 'stun:stun.cloudflare.com:3478' }],
    });
    expect(parseRemoteScreenSignal({ kind: 'audio-answer', sessionId: 's1', sdp: 'v=0' })).toEqual({
      kind: 'audio-answer',
      sessionId: 's1',
      sdp: 'v=0',
    });
    expect(parseRemoteScreenSignal({ kind: 'audio-answer', sessionId: 's1', sdp: '' })).toBeNull();
    expect(
      parseRemoteScreenSignal({
        kind: 'audio-ice',
        sessionId: 's1',
        candidate: 'candidate:1',
        sdpMid: '0',
        sdpMLineIndex: 0,
      })
    ).toEqual({
      kind: 'audio-ice',
      sessionId: 's1',
      candidate: 'candidate:1',
      sdpMid: '0',
      sdpMLineIndex: 0,
    });
    expect(parseRemoteScreenSignal({ kind: 'audio-stop', sessionId: 's1' })).toEqual({
      kind: 'audio-stop',
      sessionId: 's1',
    });
  });

  it('bounds image clipboard pastes and only accepts a real sync toggle flag', () => {
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAE=';
    expect(parseRemoteScreenInputCommand({ kind: 'clipboardImage', imagePngBase64: png })).toEqual({
      kind: 'clipboardImage',
      imagePngBase64: png,
    });
    expect(
      parseRemoteScreenInputCommand({ kind: 'clipboardImage', imagePngBase64: png, paste: false })
    ).toEqual({ kind: 'clipboardImage', imagePngBase64: png, paste: false });
    // 空图、超限图、坏 paste 都拒收
    expect(
      parseRemoteScreenInputCommand({ kind: 'clipboardImage', imagePngBase64: '' })
    ).toBeNull();
    expect(
      parseRemoteScreenInputCommand({
        kind: 'clipboardImage',
        imagePngBase64: 'A'.repeat(REMOTE_SCREEN_LIMITS.maxClipboardImageBase64Chars + 1),
      })
    ).toBeNull();
    expect(
      parseRemoteScreenInputCommand({
        kind: 'clipboardImage',
        imagePngBase64: png,
        paste: 'no',
      })
    ).toBeNull();
    // 恰好在上限的图片可以过
    expect(
      parseRemoteScreenInputCommand({
        kind: 'clipboardImage',
        imagePngBase64: 'A'.repeat(REMOTE_SCREEN_LIMITS.maxClipboardImageBase64Chars),
      })
    ).toMatchObject({ kind: 'clipboardImage' });

    expect(
      parseRemoteScreenSignal({ kind: 'clipboard-sync-toggle', sessionId: 's1', enabled: false })
    ).toEqual({ kind: 'clipboard-sync-toggle', sessionId: 's1', enabled: false });
    expect(parseRemoteScreenSignal({ kind: 'clipboard-sync-toggle', sessionId: 's1' })).toBeNull();
    expect(
      parseRemoteScreenSignal({ kind: 'clipboard-sync-toggle', sessionId: 's1', enabled: 'yes' })
    ).toBeNull();
  });

  it('validates WebRTC signaling payloads', () => {
    expect(
      parseRemoteScreenSignal({
        kind: 'request-offer',
        sessionId: 's1',
        iceServers: [{ urls: 'stun:stun.l.google.com:19302' }],
      })
    ).toEqual({
      kind: 'request-offer',
      sessionId: 's1',
      iceServers: [{ urls: 'stun:stun.l.google.com:19302' }],
    });
    expect(parseRemoteScreenSignal({ kind: 'answer', sessionId: 's1', sdp: 'v=0...' })).toEqual({
      kind: 'answer',
      sessionId: 's1',
      sdp: 'v=0...',
    });
    expect(
      parseRemoteScreenSignal({
        kind: 'ice',
        sessionId: 's1',
        candidate: 'candidate:1 ...',
        sdpMid: '0',
        sdpMLineIndex: 0,
      })
    ).toEqual({
      kind: 'ice',
      sessionId: 's1',
      candidate: 'candidate:1 ...',
      sdpMid: '0',
      sdpMLineIndex: 0,
    });
    expect(
      parseRemoteScreenSignal({ kind: 'downgrade', sessionId: 's1', reason: 'ice-failed' })
    ).toEqual({
      kind: 'downgrade',
      sessionId: 's1',
      reason: 'ice-failed',
    });
    expect(parseRemoteScreenSignal({ kind: 'video-playing', sessionId: 's1' })).toEqual({
      kind: 'video-playing',
      sessionId: 's1',
    });

    expect(parseRemoteScreenSignal({ kind: 'answer', sessionId: 's1', sdp: '' })).toBeNull();
    expect(parseRemoteScreenSignal({ kind: 'ice', sessionId: '', candidate: 'x' })).toBeNull();
    expect(
      parseRemoteScreenSignal({
        kind: 'request-offer',
        sessionId: 's1',
        iceServers: [{ urls: '' }],
      })
    ).toBeNull();
  });

  it('maps normalized coordinates into source rect including negative display origins', () => {
    const rect = { x: -1920, y: 100, width: 1920, height: 1080 };
    expect(mapNormalizedToSourcePoint(0, 0, rect)).toEqual({ x: -1920, y: 100 });
    expect(mapNormalizedToSourcePoint(1, 1, rect)).toEqual({ x: -1, y: 1179 });
    expect(mapNormalizedToSourcePoint(0.5, 0.5, rect)).toEqual({ x: -960, y: 640 });
    expect(clamp01(Number.NaN)).toBe(0);
  });

  it('strips object-fit: contain letterbox margins accurately on vertical and horizontal letterboxing', () => {
    // Portrait phone container (400x800) showing 16:9 desktop (1600x900)
    // Scale = 400 / 1600 = 0.25 => rendered 400x225, top margin = (800 - 225) / 2 = 287.5
    const portrait = { left: 0, top: 50, width: 400, height: 800 };
    const topLeft = clientPointToNormalizedContain(0, 50 + 287.5, portrait, 1600, 900);
    expect(topLeft.inside).toBe(true);
    expect(topLeft.fx).toBeCloseTo(0, 5);
    expect(topLeft.fy).toBeCloseTo(0, 5);

    const center = clientPointToNormalizedContain(200, 50 + 400, portrait, 1600, 900);
    expect(center.inside).toBe(true);
    expect(center.fx).toBeCloseTo(0.5, 5);
    expect(center.fy).toBeCloseTo(0.5, 5);

    const inTopLetterbox = clientPointToNormalizedContain(200, 60, portrait, 1600, 900);
    expect(inTopLetterbox.inside).toBe(false);
    expect(inTopLetterbox.fy).toBe(0);

    // Landscape container (1000x500) showing tall window (400x800)
    // Scale = 500 / 800 = 0.625 => rendered 250x500, left margin = (1000 - 250) / 2 = 375
    const landscape = { left: 10, top: 20, width: 1000, height: 500 };
    const mid = clientPointToNormalizedContain(10 + 500, 20 + 250, landscape, 400, 800);
    expect(mid.inside).toBe(true);
    expect(mid.fx).toBeCloseTo(0.5, 5);
    expect(mid.fy).toBeCloseTo(0.5, 5);

    const roundTrip = normalizedToContainPosition(0.5, 0.5, 1000, 500, 400, 800);
    expect(roundTrip.x).toBeCloseTo(500, 5);
    expect(roundTrip.y).toBeCloseTo(250, 5);
  });

  it('scales aspect size without upscaling', () => {
    expect(fitAspectSize(2560, 1440, 1280, 800)).toEqual({ width: 1280, height: 720 });
    expect(fitAspectSize(800, 600, 1280, 800)).toEqual({ width: 800, height: 600 });
  });

  it('treats only a missing handler as an unsupported host, not a dropped link', () => {
    expect(
      isMissingHandlerError(new Error("No handler registered for 'remote-screen:list-sources'"))
    ).toBe(true);
    expect(isMissingHandlerError(new Error('Request timed out'))).toBe(false);
    expect(isMissingHandlerError(undefined)).toBe(false);
  });
});
