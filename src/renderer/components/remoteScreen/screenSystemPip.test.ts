// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  enterSystemPip,
  exitSystemPip,
  isSystemPipSupported,
  isVideoInSystemPip,
  type WebKitVideoElement,
} from './screenSystemPip';

describe('screenSystemPip', () => {
  afterEach(() => {
    vi.restoreAllMocks();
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
});
