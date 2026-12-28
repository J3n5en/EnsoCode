import {
  ScreenWireCodec,
  ScreenWireFlags,
  type ScreenWirePacket,
} from '@shared/computer/screenWire';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isIntegerPhysicalScale } from './screenCrispCanvas';
import {
  extractH264Description,
  extractHevcDescription,
  NativeVideoDecoder,
  nextKeyframeBackoffMs,
  splitAnnexBNals,
} from './screenWebCodecsDecoder';

class FakeVideoDecoder {
  static instances: FakeVideoDecoder[] = [];
  state = 'unconfigured';
  decodeQueueSize = 0;
  configs: VideoDecoderConfig[] = [];
  decoded: unknown[] = [];
  readonly init: { output: (frame: VideoFrame) => void; error: (err: Error) => void };

  constructor(init: { output: (frame: VideoFrame) => void; error: (err: Error) => void }) {
    this.init = init;
    FakeVideoDecoder.instances.push(this);
  }

  static async isConfigSupported() {
    return { supported: true };
  }

  configure(config: VideoDecoderConfig): void {
    this.configs.push(config);
    this.state = 'configured';
  }

  decode(chunk: unknown): void {
    this.decoded.push(chunk);
  }

  close(): void {
    this.state = 'closed';
  }
}

class FakeEncodedVideoChunk {
  constructor(readonly init: unknown) {}
}

function h264Packet(sps: number[], isKey: boolean, timestampMs = 1): ScreenWirePacket {
  const nals = [sps, [0x68, 0xee, 0x3c, 0x80], [isKey ? 0x65 : 0x41, 0x88, 0x84]];
  const bytes: number[] = [];
  for (const nal of nals) bytes.push(0, 0, 0, 1, ...nal);
  return {
    codec: ScreenWireCodec.H264AnnexB,
    flags: isKey ? ScreenWireFlags.KEYFRAME : 0,
    seq: 1,
    width: 64,
    height: 64,
    timestampMs,
    payload: new Uint8Array(bytes),
  };
}

function hevcPacket(isKey: boolean, timestampMs = 1): ScreenWirePacket {
  const nals = [
    [0x40, 0x01, 0x0c, 0x01],
    [0x42, 0x01, 0x01, 0x01],
    [0x44, 0x01, 0xc1, 0x73],
    [isKey ? 0x26 : 0x02, 0x01, 0xaf, 0x00],
  ];
  const bytes: number[] = [];
  for (const nal of nals) bytes.push(0, 0, 0, 1, ...nal);
  return {
    codec: ScreenWireCodec.HevcAnnexB,
    flags: isKey ? ScreenWireFlags.KEYFRAME : 0,
    seq: 1,
    width: 64,
    height: 64,
    timestampMs,
    payload: new Uint8Array(bytes),
  };
}

function makeDecoder(maxInFlight: number) {
  const onRequestKeyframe = vi.fn();
  const decoder = new NativeVideoDecoder(
    {
      onFrame: vi.fn(),
      onDualYuv444: vi.fn(),
      onRequestKeyframe,
      onCodecFallback: vi.fn(),
    },
    maxInFlight
  );
  return { decoder, onRequestKeyframe };
}

function descriptionBytes(config: VideoDecoderConfig | undefined): string {
  const description = config?.description;
  return description instanceof Uint8Array ? Array.from(description).join(',') : '';
}

afterEach(() => {
  FakeVideoDecoder.instances = [];
  delete (globalThis as { VideoDecoder?: unknown }).VideoDecoder;
  delete (globalThis as { EncodedVideoChunk?: unknown }).EncodedVideoChunk;
});

function installWebCodecsStubs(): void {
  (globalThis as { VideoDecoder?: unknown }).VideoDecoder = FakeVideoDecoder;
  (globalThis as { EncodedVideoChunk?: unknown }).EncodedVideoChunk = FakeEncodedVideoChunk;
}

describe('screenWebCodecsDecoder & crispCanvas helpers', () => {
  it('splits 3-byte and 4-byte Annex-B start codes cleanly', () => {
    const stream = new Uint8Array([
      0, 0, 0, 1, 0x67, 0x64, 0x00, 0x33, 0, 0, 1, 0x68, 0xee, 0x3c, 0, 0, 0, 1, 0x65, 0x88,
    ]);
    const nals = splitAnnexBNals(stream);
    expect(nals).toHaveLength(3);
    expect(nals[0]?.[0]).toBe(0x67);
    expect(nals[1]?.[0]).toBe(0x68);
    expect(nals[2]?.[0]).toBe(0x65);
  });

  it('builds W3C avcC configuration and AVCC sample from H.264 Annex-B keyframe', () => {
    const annexB = new Uint8Array([
      0, 0, 0, 1, 0x67, 0x64, 0x00, 0x33, 0xac, 0, 0, 0, 1, 0x68, 0xee, 0x3c, 0x80, 0, 0, 0, 1,
      0x65, 0x88, 0x84,
    ]);
    const res = extractH264Description(annexB);
    expect(res).not.toBeNull();
    expect(res?.codec).toBe('avc1.640033');
    expect(res?.description[0]).toBe(1);
    expect(res?.description[1]).toBe(0x64);
    expect(res?.description[3]).toBe(0x33);
    // 4-byte BE length prefix (3 bytes IDR payload)
    expect(Array.from(res?.sample ?? [])).toEqual([0, 0, 0, 3, 0x65, 0x88, 0x84]);
  });

  it('builds W3C hvcC configuration and HVCC sample from HEVC Annex-B keyframe', () => {
    const annexB = new Uint8Array([
      0,
      0,
      0,
      1,
      0x40,
      0x01,
      0x0c,
      0x01, // VPS (type 32)
      0,
      0,
      0,
      1,
      0x42,
      0x01,
      0x01,
      0x01, // SPS (type 33)
      0,
      0,
      0,
      1,
      0x44,
      0x01,
      0xc1,
      0x73, // PPS (type 34)
      0,
      0,
      0,
      1,
      0x26,
      0x01,
      0xaf,
      0x00, // IDR_W_RADL (type 19)
    ]);
    const res = extractHevcDescription(annexB);
    expect(res).not.toBeNull();
    expect(res?.codec).toBe('hvc1.1.6.L120.90');
    expect(res?.description[0]).toBe(1);
    expect(res?.description[22]).toBe(3); // VPS + SPS + PPS
    expect(Array.from(res?.sample ?? [])).toEqual([0, 0, 0, 4, 0x26, 0x01, 0xaf, 0x00]);
  });

  it('backs off repeated keyframe requests up to 2s and resets after 3s idle', () => {
    expect(nextKeyframeBackoffMs(250, 500)).toBe(500);
    expect(nextKeyframeBackoffMs(500, 600)).toBe(1000);
    expect(nextKeyframeBackoffMs(1000, 1100)).toBe(2000);
    expect(nextKeyframeBackoffMs(2000, 1500)).toBe(2000);
    expect(nextKeyframeBackoffMs(2000, 3500)).toBe(250);
  });

  it('selects NEAREST only at integer physical scales and CAS at fractional scales', () => {
    expect(isIntegerPhysicalScale(1920, 1080, 1920, 1080)).toBe(true);
    expect(isIntegerPhysicalScale(1920, 1080, 3840, 2160)).toBe(true);
    expect(isIntegerPhysicalScale(3840, 2160, 2560, 1440)).toBe(false);
    expect(isIntegerPhysicalScale(3840, 2160, 1920, 1080)).toBe(false);
  });

  it('reconfigures the decoder when parameter sets change but keep the same byte length', () => {
    installWebCodecsStubs();
    const { decoder } = makeDecoder(2);
    // 同一 profile/level，仅分辨率等字段不同：codec 字符串与 description 长度都不变
    const spsA = [0x67, 0x64, 0x00, 0x3f, 0xac, 0xd9, 0x41, 0x41];
    const spsB = [0x67, 0x64, 0x00, 0x3f, 0xac, 0x2b, 0x40, 0x28];
    decoder.decodePacket(h264Packet(spsA, true, 1));
    decoder.decodePacket(h264Packet(spsB, true, 2));
    expect(FakeVideoDecoder.instances).toHaveLength(2);
    expect(FakeVideoDecoder.instances[1]?.configs).toHaveLength(1);
    const first = descriptionBytes(FakeVideoDecoder.instances[0]?.configs[0]);
    const second = descriptionBytes(FakeVideoDecoder.instances[1]?.configs[0]);
    expect(second).not.toBe('');
    expect(second).not.toBe(first);
  });

  it('asks for a fresh keyframe when a delta frame is dropped by the in-flight cap', () => {
    installWebCodecsStubs();
    const { decoder, onRequestKeyframe } = makeDecoder(2);
    const sps = [0x67, 0x64, 0x00, 0x33, 0xac, 0xd9, 0x41, 0x41];
    decoder.decodePacket(h264Packet(sps, true, 1));
    const instance = FakeVideoDecoder.instances.at(-1);
    expect(instance).toBeDefined();
    if (instance) instance.decodeQueueSize = 2;
    decoder.decodePacket(h264Packet(sps, false, 2));
    expect(onRequestKeyframe).toHaveBeenCalledTimes(1);
    // 队列排空后，在真正收到关键帧前仍应丢弃依赖已丢失参考帧的 delta 帧
    const decodedBefore = instance?.decoded.length ?? 0;
    if (instance) instance.decodeQueueSize = 0;
    decoder.decodePacket(h264Packet(sps, false, 3));
    expect(instance?.decoded.length).toBe(decodedBefore);
    decoder.decodePacket(h264Packet(sps, true, 4));
    expect(instance?.decoded.length).toBe(decodedBefore + 1);
  });

  it('does not retry a hardware codec that already failed in this session', () => {
    installWebCodecsStubs();
    const { decoder } = makeDecoder(2);
    decoder.decodePacket(hevcPacket(true, 1));
    const failed = FakeVideoDecoder.instances.at(-1);
    expect(failed).toBeDefined();
    failed?.init.error(new Error('HEVC hardware decode failed'));
    const created = FakeVideoDecoder.instances.length;

    // 切换指令发出后仍在途的 HEVC 帧不能把解码器再拉回 HEVC
    decoder.decodePacket(hevcPacket(true, 2));
    expect(FakeVideoDecoder.instances).toHaveLength(created);
  });

  it('closes stale decoder slots on foreground resume while keeping codec fallback state', () => {
    installWebCodecsStubs();
    const { decoder, onRequestKeyframe } = makeDecoder(2);
    const sps = [0x67, 0x64, 0x00, 0x33, 0xac, 0xd9, 0x41, 0x41];
    decoder.decodePacket(hevcPacket(true, 1));
    FakeVideoDecoder.instances.at(-1)?.init.error(new Error('HEVC failed'));

    decoder.decodePacket(h264Packet(sps, true, 2));
    const h264Decoder = FakeVideoDecoder.instances.at(-1);
    expect(h264Decoder?.state).toBe('configured');

    decoder.resetForResume();
    expect(h264Decoder?.state).toBe('closed');

    // 切回前台后在收到新 IDR 前，delta 帧会立即触发关键帧请求，且不重新切回已失败的 HEVC
    decoder.decodePacket(hevcPacket(true, 3));
    decoder.decodePacket(h264Packet(sps, false, 4));
    expect(onRequestKeyframe).toHaveBeenCalled();
    decoder.decodePacket(h264Packet(sps, true, 5));
    expect(FakeVideoDecoder.instances.at(-1)?.state).toBe('configured');
  });
});
