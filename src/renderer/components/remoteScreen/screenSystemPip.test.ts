// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createJpegPipBridge,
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

  it('bridges JPEG frames through canvas.captureStream and stops tracks on cleanup', () => {
    const stopTrack = vi.fn();
    const fakeStream = {
      getTracks: () => [{ stop: stopTrack }],
    } as unknown as MediaStream;
    const drawImage = vi.fn();
    const fillRect = vi.fn();
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      drawImage,
      fillRect,
      fillStyle: '#000',
    } as unknown as CanvasRenderingContext2D);
    Object.defineProperty(HTMLCanvasElement.prototype, 'captureStream', {
      configurable: true,
      value: vi.fn(() => fakeStream),
    });

    const img = document.createElement('img');
    Object.defineProperty(img, 'naturalWidth', { configurable: true, value: 1280 });
    Object.defineProperty(img, 'naturalHeight', { configurable: true, value: 720 });

    const bridge = createJpegPipBridge(15);
    const stream = bridge.ensureStream(img, 1280, 720);
    expect(stream).toBe(fakeStream);
    expect(drawImage).toHaveBeenCalledTimes(1);

    bridge.drawImage(img);
    expect(drawImage).toHaveBeenCalledTimes(2);

    bridge.stop();
    expect(stopTrack).toHaveBeenCalledTimes(1);
  });
});
