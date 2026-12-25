import { describe, expect, it } from 'vitest';
import {
  clientPointToNormalized,
  DEFAULT_LIVE_STREAM_OPTIONS,
  mapDomKeyToElectronKeyCode,
  normalizedToViewportPoint,
  parseBrowserLiveAckRequest,
  parseBrowserLiveInputRequest,
  parseBrowserLiveSubscribeRequest,
  resolveBrowserLiveOptions,
  toElectronModifiers,
} from './liveStream';

describe('resolveBrowserLiveOptions', () => {
  it('returns defaults when omitted and clamps out-of-range values', () => {
    expect(resolveBrowserLiveOptions()).toEqual(DEFAULT_LIVE_STREAM_OPTIONS);
    expect(
      resolveBrowserLiveOptions({
        quality: 1,
        maxWidth: 5000,
        maxHeight: 50,
        everyNthFrame: 99,
      })
    ).toEqual({
      quality: 10,
      maxWidth: 2560,
      maxHeight: 160,
      everyNthFrame: 10,
    });
    expect(
      resolveBrowserLiveOptions({
        quality: Number.NaN,
        maxWidth: 800.6,
        maxHeight: 600.2,
        everyNthFrame: 0,
      })
    ).toEqual({
      quality: 70,
      maxWidth: 801,
      maxHeight: 600,
      everyNthFrame: 1,
    });
  });
});

describe('boundary parsers', () => {
  it('parses valid subscribe requests and rejects malformed payloads', () => {
    expect(parseBrowserLiveSubscribeRequest(null)).toBeNull();
    expect(parseBrowserLiveSubscribeRequest({ tabId: '' })).toBeNull();
    expect(
      parseBrowserLiveSubscribeRequest({
        tabId: 'browser:1',
        conversationId: 'conv-1',
        options: { quality: 65, maxWidth: 960, everyNthFrame: 2 },
      })
    ).toEqual({
      tabId: 'browser:1',
      conversationId: 'conv-1',
      options: { quality: 65, maxWidth: 960, everyNthFrame: 2 },
    });
  });

  it('parses ack requests and rejects negative or non-integer seq', () => {
    expect(parseBrowserLiveAckRequest({ tabId: 't1', seq: -1 })).toBeNull();
    expect(parseBrowserLiveAckRequest({ tabId: 't1', seq: 1.5 })).toBeNull();
    expect(parseBrowserLiveAckRequest({ tabId: 't1', seq: 3, sessionId: 42 })).toEqual({
      tabId: 't1',
      seq: 3,
      sessionId: 42,
    });
  });

  it('parses input actions, clamps normalized coordinates and scroll deltas, and rejects unknown kinds', () => {
    expect(
      parseBrowserLiveInputRequest({
        tabId: 't1',
        action: { kind: 'tap', fx: 1.4, fy: -0.2 },
      })
    ).toEqual({
      tabId: 't1',
      action: { kind: 'tap', fx: 1, fy: 0 },
    });

    expect(
      parseBrowserLiveInputRequest({
        tabId: 't1',
        action: { kind: 'scroll', fx: 0.5, fy: 0.5, dx: 0, dy: 999_999 },
      })
    ).toEqual({
      tabId: 't1',
      action: { kind: 'scroll', fx: 0.5, fy: 0.5, dx: 0, dy: 10_000 },
    });

    expect(
      parseBrowserLiveInputRequest({
        tabId: 't1',
        action: { kind: 'key', key: 'Enter', modifiers: { ctrl: true, shift: false } },
      })
    ).toEqual({
      tabId: 't1',
      action: { kind: 'key', key: 'Enter', modifiers: { ctrl: true } },
    });

    expect(
      parseBrowserLiveInputRequest({
        tabId: 't1',
        action: { kind: 'navigate', url: '  https://example.com  ' },
      })
    ).toEqual({
      tabId: 't1',
      action: { kind: 'navigate', url: 'https://example.com' },
    });

    expect(
      parseBrowserLiveInputRequest({ tabId: 't1', action: { kind: 'type', text: '' } })
    ).toBeNull();
    expect(
      parseBrowserLiveInputRequest({ tabId: 't1', action: { kind: 'eval', code: '1' } })
    ).toBeNull();
  });
});

describe('coordinate mapping', () => {
  it('maps normalized coordinates into viewport pixel bounds', () => {
    expect(normalizedToViewportPoint(0, 0, 1280, 800)).toEqual({ x: 0, y: 0 });
    expect(normalizedToViewportPoint(0.5, 0.25, 1280, 800)).toEqual({ x: 640, y: 200 });
    expect(normalizedToViewportPoint(1, 1, 1280, 800)).toEqual({ x: 1279, y: 799 });
  });

  it('accounts for vertical letterboxing in object-fit: contain containers', () => {
    // Frame 16:9 (1600x900) inside portrait phone container 400x600:
    // rendered box is 400x225 centered at offsetY = (600 - 225) / 2 = 187.5
    const rect = { left: 10, top: 20, width: 400, height: 600 };

    // Top letterbox bar should return null
    expect(clientPointToNormalized(210, 20 + 50, rect, 1600, 900)).toBeNull();
    // Bottom letterbox bar should return null
    expect(clientPointToNormalized(210, 20 + 550, rect, 1600, 900)).toBeNull();
    // Exact center of rendered image
    const center = clientPointToNormalized(10 + 200, 20 + 300, rect, 1600, 900);
    expect(center).not.toBeNull();
    expect(center?.fx).toBeCloseTo(0.5, 5);
    expect(center?.fy).toBeCloseTo(0.5, 5);
    // Top-left corner of rendered image
    const topLeft = clientPointToNormalized(10, 20 + 187.5, rect, 1600, 900);
    expect(topLeft).toEqual({ fx: 0, fy: 0 });
  });

  it('accounts for horizontal pillarboxing in wide containers', () => {
    // Frame 4:3 (800x600) inside wide container 1000x300:
    // scale = 0.5 -> rendered box 400x300 centered at offsetX = 300
    const rect = { left: 0, top: 0, width: 1000, height: 300 };
    expect(clientPointToNormalized(100, 150, rect, 800, 600)).toBeNull();
    expect(clientPointToNormalized(850, 150, rect, 800, 600)).toBeNull();
    const mapped = clientPointToNormalized(500, 150, rect, 800, 600);
    expect(mapped?.fx).toBeCloseTo(0.5, 5);
    expect(mapped?.fy).toBeCloseTo(0.5, 5);
  });
});

describe('keyboard mapping helpers', () => {
  it('maps modifiers and special DOM key names to Electron input codes', () => {
    expect(toElectronModifiers({ shift: true, ctrl: true, meta: true })).toEqual([
      'shift',
      'control',
      'meta',
    ]);
    expect(mapDomKeyToElectronKeyCode('Enter')).toBe('Return');
    expect(mapDomKeyToElectronKeyCode('ArrowDown')).toBe('Down');
    expect(mapDomKeyToElectronKeyCode(' ')).toBe('Space');
    expect(mapDomKeyToElectronKeyCode('a')).toBe('a');
  });
});
