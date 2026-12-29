import type { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { createNativeScreenStream } from './nativeScreenStream';

type FakeChild = EventEmitter & {
  stdin: PassThrough;
  stdout: PassThrough;
  stderr: PassThrough;
  killed: boolean;
  kill: () => void;
};

function fakeChild(): FakeChild {
  const child = new EventEmitter() as FakeChild;
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.killed = false;
  child.kill = vi.fn(() => {
    child.killed = true;
  });
  return child;
}

describe('nativeScreenStream process lifecycle', () => {
  it('survives a broken stdin pipe instead of crashing the main process', () => {
    const child = fakeChild();
    const stream = createNativeScreenStream(
      { onPacket: vi.fn() },
      {
        binaryPath: '/nonexistent/enso-screen-stream',
        spawnFn: (() => child) as unknown as typeof spawn,
      }
    );
    expect(
      stream.start({
        displayId: 0,
        width: 640,
        height: 360,
        fps: 30,
        bitrateKbps: 3000,
        codec: 'h264',
        hybridTiles: true,
      })
    ).toBe(true);

    const epipe = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
    expect(() => child.stdin.emit('error', epipe)).not.toThrow();
    // 管道断了之后继续下指令不能抛异常
    expect(() => stream.requestKeyframe()).not.toThrow();
    expect(() => stream.stop()).not.toThrow();
  });

  it('kills the daemon on dispose so no orphan process is left behind', () => {
    const child = fakeChild();
    const stream = createNativeScreenStream(
      { onPacket: vi.fn() },
      {
        binaryPath: '/nonexistent/enso-screen-stream',
        spawnFn: (() => child) as unknown as typeof spawn,
      }
    );
    stream.start({
      displayId: 0,
      width: 640,
      height: 360,
      fps: 30,
      bitrateKbps: 3000,
      codec: 'h264',
      hybridTiles: true,
    });
    stream.dispose();
    expect(child.kill).toHaveBeenCalled();
  });

  it('serializes crop_rect on start and distinguishes null vs tuple on update', () => {
    const child = fakeChild();
    const lines: string[] = [];
    child.stdin.on('data', (chunk: Buffer) => {
      lines.push(...chunk.toString('utf8').split('\n').filter(Boolean));
    });
    const stream = createNativeScreenStream(
      { onPacket: vi.fn() },
      {
        binaryPath: '/nonexistent/enso-screen-stream',
        spawnFn: (() => child) as unknown as typeof spawn,
      }
    );
    stream.start({
      displayId: 1,
      cropRect: [100, 200, 800, 600],
      width: 1920,
      height: 1080,
      fps: 60,
      bitrateKbps: 8000,
      codec: 'hevc',
      hybridTiles: true,
    });
    stream.update({
      displayId: 1,
      cropRect: null,
      width: 1920,
      height: 1080,
      fps: 60,
      bitrateKbps: 8000,
      codec: 'hevc',
      hybridTiles: true,
    });
    expect(JSON.parse(lines[0] ?? '{}')).toMatchObject({
      cmd: 'start',
      crop_rect: [100, 200, 800, 600],
    });
    expect(JSON.parse(lines[1] ?? '{}')).toMatchObject({
      cmd: 'update',
      crop_rect: null,
    });
    stream.dispose();
  });
});
