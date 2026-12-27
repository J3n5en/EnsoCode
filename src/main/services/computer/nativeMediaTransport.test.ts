import {
  ScreenWireCodec,
  ScreenWireFlags,
  type ScreenWirePacket,
} from '@shared/computer/screenWire';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createNativeMediaTransport } from './nativeMediaTransport';

function makePacket(keyframe: boolean, seq: number): ScreenWirePacket {
  return {
    codec: ScreenWireCodec.H264AnnexB,
    flags: keyframe ? ScreenWireFlags.KEYFRAME : 0,
    seq,
    width: 1920,
    height: 1080,
    timestampMs: seq * 16,
    payload: new Uint8Array(64),
  };
}

describe('createNativeMediaTransport backpressure keyframe recovery', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('keeps retrying keyframe requests after keyframe drop or send failure instead of stalling forever', async () => {
    vi.useFakeTimers();
    let buffered = 0;
    let allowSend = true;
    const hooks: { onOpen: (() => void) | null } = { onOpen: null };
    const controls: Array<{ kind: string }> = [];

    const fakeChannel = {
      onOpen: (cb: () => void) => {
        hooks.onOpen = cb;
      },
      onMessage: () => {},
      onClosed: () => {},
      onError: () => {},
      bufferedAmount: () => buffered,
      sendMessageBinary: () => allowSend,
      close: () => {},
    };

    const fakeModule = {
      PeerConnection: class {
        onLocalDescription() {}
        onLocalCandidate() {}
        onStateChange() {}
        createDataChannel() {
          return fakeChannel;
        }
        setRemoteDescription() {}
        addRemoteCandidate() {}
        getSelectedCandidatePair() {
          return null;
        }
        close() {}
      },
    } as unknown as typeof import('node-datachannel');

    const transport = createNativeMediaTransport(
      {
        onOffer: () => {},
        onIce: () => {},
        onOpen: () => {},
        onControl: (msg) => controls.push(msg),
        onClosed: () => {},
      },
      async () => fakeModule
    );

    await transport.startOffer(['h264']);
    hooks.onOpen?.();

    const raw = new Uint8Array(128);
    // 0) 2.5K 关键帧（~600 KB）发送后，后续 P 帧不会立刻触发旧 512 KB 上限误丢帧
    buffered = 600 * 1024;
    expect(transport.sendPacket(makePacket(false, 0), raw)).toBe(true);
    expect(controls).toHaveLength(0);

    // 0.5) 无损脏块 TilePatchBatch 超限时静默跳过，绝不置 waitingForKeyframe 或触发关键帧风暴
    buffered = 2.5 * 1024 * 1024;
    const tilePacket: ScreenWirePacket = {
      ...makePacket(false, 10),
      codec: ScreenWireCodec.TilePatchBatch,
    };
    expect(transport.sendPacket(tilePacket, raw)).toBe(false);
    expect(controls).toHaveLength(0);
    buffered = 0;
    expect(transport.sendPacket(makePacket(false, 11), raw)).toBe(true);

    // 1) 即使被回压丢弃的是关键帧，也必须进入等待关键帧并发起关键帧请求
    buffered = 5 * 1024 * 1024;
    expect(transport.sendPacket(makePacket(true, 1), raw)).toBe(false);
    expect(controls.filter((c) => c.kind === 'keyframe')).toHaveLength(1);

    // 2) 缓冲回落后若后续只有 delta 到达，超过节流间隔必须继续重申关键帧请求，避免永远停帧
    buffered = 0;
    vi.advanceTimersByTime(500);
    expect(transport.sendPacket(makePacket(false, 2), raw)).toBe(false);
    expect(controls.filter((c) => c.kind === 'keyframe')).toHaveLength(2);

    // 3) 真正收到关键帧且发送成功即恢复正常发帧
    expect(transport.sendPacket(makePacket(true, 3), raw)).toBe(true);
    expect(transport.sendPacket(makePacket(false, 4), raw)).toBe(true);

    // 4) sendMessageBinary 返回 false 时也要请求关键帧恢复
    allowSend = false;
    vi.advanceTimersByTime(500);
    expect(transport.sendPacket(makePacket(false, 5), raw)).toBe(false);
    expect(controls.filter((c) => c.kind === 'keyframe')).toHaveLength(3);

    transport.close();
  });
});
