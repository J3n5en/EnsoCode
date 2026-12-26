import { desktopCapturer, type NativeImage, type SourcesOptions } from 'electron';

const LOCK_PREVIEW_FPS = 3;
const INTERVAL_MS = Math.round(1000 / LOCK_PREVIEW_FPS);

export interface LockPreviewStartOptions {
  sessionId: string;
  displayId?: string | null;
  maxWidth: number;
  maxHeight: number;
  quality: number;
}

export interface LockPreviewFrame {
  seq: number;
  /** Base64 JPEG；只在内存里，不写文件也不进日志 */
  data: string;
  width: number;
  height: number;
  ts: number;
}

export interface LockPreviewHandlers {
  onFrame(frame: LockPreviewFrame): void;
  /** 取图失败：停掉预览，手机退回锁屏提示。needsReinstall：锁屏组件要重装才会好 */
  onUnavailable(needsReinstall?: boolean): void;
}

export interface LockPreviewSource {
  start(opts: LockPreviewStartOptions, handlers: LockPreviewHandlers): void;
  stop(): void;
}

interface LockPreviewDeps {
  getSources?: (
    options: SourcesOptions
  ) => Promise<Array<{ display_id?: string; thumbnail: NativeImage }>>;
  now?: () => number;
}

function pickScreen<T extends { display_id?: string }>(
  screens: T[],
  displayId?: string | null
): T | undefined {
  if (displayId) {
    const match = screens.find((screen) => screen.display_id === displayId);
    if (match) return match;
  }
  return screens[0];
}

export function createElectronLockPreview(deps: LockPreviewDeps = {}): LockPreviewSource {
  const getSources =
    deps.getSources ?? ((options: SourcesOptions) => desktopCapturer.getSources(options));
  const now = deps.now ?? Date.now;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = true;
  let inFlight = false;
  let seq = 0;

  const stop = () => {
    stopped = true;
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
    }
  };

  return {
    start(opts, handlers) {
      stop();
      stopped = false;
      seq = 0;

      const fail = () => {
        stop();
        handlers.onUnavailable();
      };

      const tick = async () => {
        timer = undefined;
        if (stopped || inFlight) return;
        inFlight = true;
        try {
          const screens = await getSources({
            types: ['screen'],
            thumbnailSize: { width: opts.maxWidth, height: opts.maxHeight },
          });
          if (stopped) return;
          const image = pickScreen(screens, opts.displayId)?.thumbnail;
          if (!image || image.isEmpty()) {
            fail();
            return;
          }
          const size = image.getSize();
          const jpeg = size.width > 0 && size.height > 0 ? image.toJPEG(opts.quality) : null;
          if (!jpeg || jpeg.length === 0) {
            fail();
            return;
          }
          seq += 1;
          handlers.onFrame({
            seq,
            data: jpeg.toString('base64'),
            width: size.width,
            height: size.height,
            ts: now(),
          });
        } catch {
          if (!stopped) fail();
          return;
        } finally {
          inFlight = false;
        }
        if (!stopped) timer = setTimeout(() => void tick(), INTERVAL_MS);
      };

      void tick();
    },
    stop,
  };
}
