import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import type { RemoteScreenNativeCodec } from '@shared/computer/remoteScreen';
import { type ScreenWirePacket, ScreenWireStreamParser } from '@shared/computer/screenWire';

export interface NativeStreamStartConfig {
  displayId: number;
  displayBounds?: [number, number, number, number];
  cropRect?: [number, number, number, number] | null;
  width: number;
  height: number;
  fps: number;
  bitrateKbps: number;
  codec: RemoteScreenNativeCodec;
  hybridTiles: boolean;
}

export interface NativeStreamCallbacks {
  onPacket(packet: ScreenWirePacket, raw: Uint8Array): void;
  onReady?(info: { backend: string; codecs: RemoteScreenNativeCodec[] }): void;
  onError?(message: string): void;
  onExit?(code: number | null): void;
}

const EXE_NAME = process.platform === 'win32' ? 'enso-screen-stream.exe' : 'enso-screen-stream';

/** 查找打包后或本地编译的原生硬编守护进程；找不到返回 null，控制器自动回落到 WebRTC/JPEG */
export function resolveNativeScreenStreamBinary(
  resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath
): string | null {
  const envOverride = process.env.ENSO_SCREEN_STREAM_BIN?.trim();
  const candidates = [
    envOverride || null,
    resourcesPath ? path.join(resourcesPath, 'screen-stream', EXE_NAME) : null,
    path.resolve(process.cwd(), 'native/screen-stream/dist', EXE_NAME),
    path.resolve(process.cwd(), 'native/screen-stream/target/release', EXE_NAME),
  ].filter((item): item is string => Boolean(item));

  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

export interface NativeScreenStreamProcess {
  readonly available: boolean;
  start(cfg: NativeStreamStartConfig): boolean;
  update(cfg: NativeStreamStartConfig): void;
  requestKeyframe(): void;
  stop(): void;
  dispose(): void;
}

type SpawnFn = typeof spawn;

export function createNativeScreenStream(
  callbacks: NativeStreamCallbacks,
  options?: { binaryPath?: string | null; spawnFn?: SpawnFn }
): NativeScreenStreamProcess {
  const binaryPath =
    options && 'binaryPath' in options ? options.binaryPath : resolveNativeScreenStreamBinary();
  const spawnFn = options?.spawnFn ?? spawn;
  let child: ChildProcessWithoutNullStreams | null = null;
  let stderrBuf = '';
  const parser = new ScreenWireStreamParser();

  const sendLine = (payload: Record<string, unknown>): boolean => {
    if (!child || child.killed || !child.stdin.writable) return false;
    try {
      child.stdin.write(`${JSON.stringify(payload)}\n`);
      return true;
    } catch {
      return false;
    }
  };

  const ensureChild = (): boolean => {
    if (!binaryPath) return false;
    if (child && !child.killed) return true;
    parser.reset();
    stderrBuf = '';
    const proc = spawnFn(binaryPath, [], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    child = proc;

    // 子进程先退出时写 stdin 会 EPIPE；没有监听器的话这是主进程崩溃
    proc.stdin.on('error', () => {});

    proc.stdout.on('data', (chunk: Buffer) => {
      if (child !== proc) return;
      parser.push(chunk, (packet, raw) => callbacks.onPacket(packet, raw));
    });

    proc.stderr.on('data', (chunk: Buffer) => {
      if (child !== proc) return;
      stderrBuf += chunk.toString('utf8');
      let nl = stderrBuf.indexOf('\n');
      while (nl >= 0) {
        const line = stderrBuf.slice(0, nl).trim();
        stderrBuf = stderrBuf.slice(nl + 1);
        if (line) {
          try {
            const parsed = JSON.parse(line) as {
              event?: string;
              backend?: string;
              codecs?: RemoteScreenNativeCodec[];
              message?: string;
            };
            if (parsed.event === 'ready' && parsed.backend && Array.isArray(parsed.codecs)) {
              callbacks.onReady?.({ backend: parsed.backend, codecs: parsed.codecs });
            } else if (parsed.event === 'error' && parsed.message) {
              callbacks.onError?.(parsed.message);
            }
          } catch {}
        }
        nl = stderrBuf.indexOf('\n');
      }
    });

    proc.on('error', (err) => {
      if (child !== proc) return;
      callbacks.onError?.(err.message);
      child = null;
    });

    proc.on('exit', (code) => {
      if (child !== proc) return;
      child = null;
      callbacks.onExit?.(code);
    });

    return true;
  };

  return {
    get available() {
      return Boolean(binaryPath);
    },
    start(cfg) {
      if (!ensureChild()) return false;
      return sendLine({
        cmd: 'start',
        display_id: cfg.displayId,
        ...(cfg.displayBounds ? { display_bounds: cfg.displayBounds } : {}),
        ...(cfg.cropRect ? { crop_rect: cfg.cropRect } : {}),
        width: cfg.width,
        height: cfg.height,
        fps: cfg.fps,
        bitrate_kbps: cfg.bitrateKbps,
        codec: cfg.codec,
        hybrid_tiles: cfg.hybridTiles,
      });
    },
    update(cfg) {
      sendLine({
        cmd: 'update',
        display_id: cfg.displayId,
        ...(cfg.displayBounds ? { display_bounds: cfg.displayBounds } : {}),
        ...('cropRect' in cfg ? { crop_rect: cfg.cropRect ?? null } : {}),
        width: cfg.width,
        height: cfg.height,
        fps: cfg.fps,
        bitrate_kbps: cfg.bitrateKbps,
        codec: cfg.codec,
        hybrid_tiles: cfg.hybridTiles,
      });
    },
    requestKeyframe() {
      sendLine({ cmd: 'keyframe' });
    },
    stop() {
      sendLine({ cmd: 'stop' });
      parser.reset();
    },
    dispose() {
      if (child && !child.killed) {
        sendLine({ cmd: 'stop' });
        try {
          child.kill();
        } catch {}
      }
      child = null;
      parser.reset();
    },
  };
}
