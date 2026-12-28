// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createScreenPip,
  enterSystemPip,
  exitSystemPip,
  isSystemPipSupported,
  isVideoInSystemPip,
  type ScreenPipState,
  type WebKitVideoElement,
} from './screenSystemPip';

describe('screenSystemPip', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    delete (window as { __ensoNative?: unknown }).__ensoNative;
    Object.defineProperty(document, 'pictureInPictureEnabled', {
      configurable: true,
      value: undefined,
    });
    Object.defineProperty(document, 'pictureInPictureElement', {
      configurable: true,
      value: null,
    });
  });

  it('uses standard requestPictureInPicture and exitPictureInPicture when supported', async () => {
    const video = document.createElement('video');
    const requestPip = vi.fn(async () => {
      Object.defineProperty(document, 'pictureInPictureElement', {
        configurable: true,
        value: video,
      });
      return {} as PictureInPictureWindow;
    });
    const exitPip = vi.fn(async () => {
      Object.defineProperty(document, 'pictureInPictureElement', {
        configurable: true,
        value: null,
      });
    });

    Object.defineProperty(document, 'pictureInPictureEnabled', {
      configurable: true,
      value: true,
    });
    Object.defineProperty(document, 'exitPictureInPicture', {
      configurable: true,
      value: exitPip,
    });
    video.requestPictureInPicture = requestPip;

    expect(isSystemPipSupported(video)).toBe(true);
    expect(isVideoInSystemPip(video)).toBe(false);

    expect(await enterSystemPip(video)).toBe(true);
    expect(requestPip).toHaveBeenCalledTimes(1);
    expect(isVideoInSystemPip(video)).toBe(true);

    expect(await exitSystemPip(video)).toBe(true);
    expect(exitPip).toHaveBeenCalledTimes(1);
    expect(isVideoInSystemPip(video)).toBe(false);
  });

  it('falls back to WebKit presentation mode on Safari and iOS WKWebView', async () => {
    const video = document.createElement('video') as WebKitVideoElement;
    video.webkitPresentationMode = 'inline';
    video.webkitSupportsPresentationMode = vi.fn((mode) => mode === 'picture-in-picture');
    video.webkitSetPresentationMode = vi.fn((mode) => {
      video.webkitPresentationMode = mode;
    });

    expect(isSystemPipSupported(video)).toBe(true);
    expect(await enterSystemPip(video)).toBe(true);
    expect(video.webkitSetPresentationMode).toHaveBeenCalledWith('picture-in-picture');
    expect(isVideoInSystemPip(video)).toBe(true);

    expect(await exitSystemPip(video)).toBe(true);
    expect(video.webkitSetPresentationMode).toHaveBeenCalledWith('inline');
    expect(isVideoInSystemPip(video)).toBe(false);
  });

  it('uses native Activity PiP when window.__ensoNative.enterScreenPip is provided, without canvas.captureStream', async () => {
    const pipEmitter: { fn: ((active: boolean) => void) | null } = { fn: null };
    const enterScreenPip = vi.fn(async () => true);
    const exitScreenPip = vi.fn();
    (window as { __ensoNative?: unknown }).__ensoNative = {
      platform: 'android',
      remoteScreen: true,
      enterScreenPip,
      exitScreenPip,
      onScreenPipState: (cb: (active: boolean) => void) => {
        pipEmitter.fn = cb;
      },
    };

    const video = document.createElement('video');
    expect(isSystemPipSupported(video)).toBe(true);

    const states: ScreenPipState[] = [];
    const pip = createScreenPip(video, {
      picture: () => null,
      aspect: () => ({ width: 2560, height: 1440 }),
      onState: (state) => states.push(state),
    });

    expect(await pip.enter()).toBe('not-ready');
    pip.prepare();
    expect(states.at(-1)).toBe('ready');

    expect(await pip.enter()).toBeNull();
    expect(enterScreenPip).toHaveBeenCalledWith({ width: 2560, height: 1440 });
    expect(states.at(-1)).toBe('active');
    expect(isVideoInSystemPip(video)).toBe(true);

    pipEmitter.fn?.(false);
    expect(states.at(-1)).toBe('ready');
    expect(isVideoInSystemPip(video)).toBe(false);

    await pip.enter();
    pip.dispose();
    expect(exitScreenPip).toHaveBeenCalledTimes(1);
  });
});
