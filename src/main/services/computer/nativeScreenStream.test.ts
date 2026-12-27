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
});
