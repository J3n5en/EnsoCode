export type WebKitPresentationMode = 'inline' | 'fullscreen' | 'picture-in-picture';

export interface WebKitVideoElement extends HTMLVideoElement {
  webkitPresentationMode?: WebKitPresentationMode;
  webkitSupportsPresentationMode?: (mode: WebKitPresentationMode) => boolean;
  webkitSetPresentationMode?: (mode: WebKitPresentationMode) => void;
}

export interface JpegPipBridge {
  /** Prepare or refresh the canvas MediaStream from the latest decoded JPEG image. */
  ensureStream(
    image: HTMLImageElement | null,
    fallbackWidth: number,
    fallbackHeight: number
  ): MediaStream | null;
  /** Draw a newly loaded JPEG image onto the active PiP canvas. */
  drawImage(image: HTMLImageElement): void;
  /** Release canvas stream tracks when system PiP ends or view unmounts. */
  stop(): void;
}

export function isStandardPipSupported(video?: HTMLVideoElement | null): boolean {
  if (typeof document === 'undefined' || document.pictureInPictureEnabled !== true) return false;
  if (video) {
    return typeof video.requestPictureInPicture === 'function';
  }
  return (
    typeof HTMLVideoElement !== 'undefined' &&
    typeof HTMLVideoElement.prototype.requestPictureInPicture === 'function'
  );
}

export function isWebKitPipSupported(video?: HTMLVideoElement | null): boolean {
  if (video) {
    const wk = video as WebKitVideoElement;
    return (
      typeof wk.webkitSetPresentationMode === 'function' &&
      (typeof wk.webkitSupportsPresentationMode !== 'function' ||
        wk.webkitSupportsPresentationMode('picture-in-picture'))
    );
  }
  if (typeof HTMLVideoElement === 'undefined') return false;
  const proto = HTMLVideoElement.prototype as WebKitVideoElement;
  return typeof proto.webkitSetPresentationMode === 'function';
}

export function isSystemPipSupported(video?: HTMLVideoElement | null): boolean {
  return isStandardPipSupported(video) || isWebKitPipSupported(video);
}

export function isVideoInSystemPip(video: HTMLVideoElement | null): boolean {
  if (!video) return false;
  if (typeof document !== 'undefined' && document.pictureInPictureElement === video) {
    return true;
  }
  return (video as WebKitVideoElement).webkitPresentationMode === 'picture-in-picture';
}

export async function enterSystemPip(video: HTMLVideoElement): Promise<boolean> {
  if (isVideoInSystemPip(video)) return true;
  if ('disablePictureInPicture' in video) {
    video.disablePictureInPicture = false;
  }
  if (isStandardPipSupported(video)) {
    await video.requestPictureInPicture();
    return true;
  }
  if (isWebKitPipSupported(video)) {
    (video as WebKitVideoElement).webkitSetPresentationMode?.('picture-in-picture');
    return true;
  }
  return false;
}

export async function exitSystemPip(video?: HTMLVideoElement | null): Promise<boolean> {
  if (typeof document !== 'undefined' && document.pictureInPictureElement) {
    if (!video || document.pictureInPictureElement === video) {
      await document.exitPictureInPicture();
      return true;
    }
  }
  if (video) {
    const wk = video as WebKitVideoElement;
    if (wk.webkitPresentationMode === 'picture-in-picture') {
      wk.webkitSetPresentationMode?.('inline');
      return true;
    }
  }
  return false;
}

export function createJpegPipBridge(fps = 15): JpegPipBridge {
  let canvas: HTMLCanvasElement | null = null;
  let stream: MediaStream | null = null;

  const draw = (image: HTMLImageElement) => {
    if (!canvas) return;
    const width = image.naturalWidth || canvas.width;
    const height = image.naturalHeight || canvas.height;
    if (width > 0 && height > 0 && (canvas.width !== width || canvas.height !== height)) {
      canvas.width = width;
      canvas.height = height;
    }
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
  };

  return {
    ensureStream(image, fallbackWidth, fallbackHeight) {
      if (typeof document === 'undefined') return null;
      if (!canvas) {
        canvas = document.createElement('canvas');
      }
      const width = Math.max(2, Math.round(image?.naturalWidth || fallbackWidth || 1280));
      const height = Math.max(2, Math.round(image?.naturalHeight || fallbackHeight || 720));
      if (canvas.width !== width || canvas.height !== height) {
        canvas.width = width;
        canvas.height = height;
      }
      if (image) {
        draw(image);
      } else {
        const ctx = canvas.getContext('2d');
        if (ctx) {
          ctx.fillStyle = '#000';
          ctx.fillRect(0, 0, canvas.width, canvas.height);
        }
      }
      if (!stream) {
        if (typeof canvas.captureStream !== 'function') return null;
        stream = canvas.captureStream(fps);
      }
      return stream;
    },

    drawImage(image) {
      if (!stream) return;
      draw(image);
    },

    stop() {
      if (stream) {
        for (const track of stream.getTracks()) {
          try {
            track.stop();
          } catch {}
        }
        stream = null;
      }
      canvas = null;
    },
  };
}
