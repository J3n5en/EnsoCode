import {
  chunkMediaMessage,
  decodeNativeCtrlMessage,
  encodeScreenWirePacket,
  ScreenWireCodec,
  ScreenWireFlags,
  type ScreenWirePacket,
} from '@shared/computer/screenWire';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createNativeScreenClient } from './screenNativeClient';

class FakeVideoDecoder {
  static instances: FakeVideoDecoder[] = [];
  state = 'unconfigured';
  decodeQueueSize = 0;
  readonly init: { output: (frame: VideoFrame) => void; error: (err: Error) => void };

  constructor(init: { output: (frame: VideoFrame) => void; error: (err: Error) => void }) {
    this.init = init;
    FakeVideoDecoder.instances.push(this);
  }

  configure(): void {
    this.state = 'configured';
  }

  decode(chunk: { timestamp?: number }): void {
    const frame = {
      displayWidth: 320,
      displayHeight: 180,
      codedWidth: 320,
      codedHeight: 180,
      timestamp: chunk.timestamp ?? 0,
      close: vi.fn(),
    } as unknown as VideoFrame;
    this.init.output(frame);
  }

  close(): void {
    this.state = 'closed';
  }
}

class FakeEncodedVideoChunk {
  readonly timestamp: number;
  constructor(init: { timestamp: number }) {
    this.timestamp = init.timestamp;
  }
}

class FakeDataChannel {
  label = 'screen-media';
  readyState = 'open';
  binaryType = 'arraybuffer';
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  sent: Uint8Array[] = [];
  closed = false;

  send(data: Uint8Array): void {
    this.sent.push(data);
  }

  close(): void {
    this.closed = true;
    this.readyState = 'closed';
  }
}

class FakePeerConnection {
  static last: FakePeerConnection | null = null;
  iceConnectionState = 'connected';
  connectionState = 'connected';
  remoteDescription: unknown = null;
  ondatachannel: ((ev: { channel: FakeDataChannel }) => void) | null = null;
  onicecandidate: ((ev: { candidate: unknown }) => void) | null = null;
  oniceconnectionstatechange: (() => void) | null = null;
  onconnectionstatechange: (() => void) | null = null;
  closed = false;

  constructor() {
    FakePeerConnection.last = this;
  }

  async setRemoteDescription(desc: unknown): Promise<void> {
    this.remoteDescription = desc;
  }

  async createAnswer(): Promise<{ type: string; sdp: string }> {
    return { type: 'answer', sdp: 'v=0' };
  }

  async setLocalDescription(): Promise<void> {}
  async addIceCandidate(): Promise<void> {}

  close(): void {
    this.closed = true;
    this.iceConnectionState = 'closed';
    this.connectionState = 'closed';
  }
}

function makeMockWebGL2Canvas() {
  let lost = false;
  const listeners = new Map<string, Set<(ev: Event) => void>>();
  const makeGl = (): WebGL2RenderingContext =>
    ({
      VERTEX_SHADER: 1,
      FRAGMENT_SHADER: 2,
      COMPILE_STATUS: 3,
      LINK_STATUS: 4,
      ARRAY_BUFFER: 5,
      STATIC_DRAW: 6,
      TEXTURE_2D: 7,
      TEXTURE_WRAP_S: 8,
      TEXTURE_WRAP_T: 9,
      TEXTURE_MIN_FILTER: 10,
      TEXTURE_MAG_FILTER: 11,
      CLAMP_TO_EDGE: 12,
      NEAREST: 13,
      LINEAR: 14,
      FRAMEBUFFER: 15,
      TEXTURE0: 16,
      RGBA: 17,
      UNSIGNED_BYTE: 18,
      FLOAT: 19,
      TRIANGLE_STRIP: 20,
      isContextLost: () => lost,
      createShader: () => ({}),
      shaderSource: () => {},
      compileShader: () => {},
      getShaderParameter: () => true,
      deleteShader: () => {},
      createProgram: () => ({}),
      attachShader: () => {},
      linkProgram: () => {},
      getProgramParameter: () => true,
      deleteProgram: () => {},
      createBuffer: () => ({}),
      bindBuffer: () => {},
      bufferData: () => {},
      deleteBuffer: () => {},
      createTexture: () => ({}),
      bindTexture: () => {},
      texParameteri: () => {},
      deleteTexture: () => {},
      createFramebuffer: () => ({}),
      bindFramebuffer: () => {},
      deleteFramebuffer: () => {},
      viewport: () => {},
      useProgram: () => {},
      activeTexture: () => {},
      getUniformLocation: () => ({}),
      uniform1i: () => {},
      uniform2f: () => {},
      uniform1f: () => {},
      getAttribLocation: () => 0,
      enableVertexAttribArray: () => {},
      vertexAttribPointer: () => {},
      drawArrays: () => {},
      texImage2D: () => {},
    }) as unknown as WebGL2RenderingContext;

  const canvas = {
    width: 0,
    height: 0,
    getBoundingClientRect: () => ({ width: 320, height: 180 }),
    getContext: (type: string) => (type === 'webgl2' ? makeGl() : null),
    addEventListener: (type: string, fn: (ev: Event) => void) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(fn);
    },
    removeEventListener: (type: string, fn: (ev: Event) => void) => {
      listeners.get(type)?.delete(fn);
    },
  } as unknown as HTMLCanvasElement;

  return {
    canvas,
    loseContext() {
      lost = true;
      for (const fn of listeners.get('webglcontextlost') ?? []) {
        fn({ preventDefault: vi.fn() } as unknown as Event);
      }
    },
    restoreContext() {
      lost = false;
      for (const fn of listeners.get('webglcontextrestored') ?? []) {
        fn({} as Event);
      }
    },
  };
}

function makeH264Keyframe(seq: number, timestampMs: number): ScreenWirePacket {
  const nals = [
    [0x67, 0x42, 0xe0, 0x1f],
    [0x68, 0xee, 0x3c, 0x80],
    [0x65, 0x88, 0x84],
  ];
  const payload: number[] = [];
  for (const nal of nals) payload.push(0, 0, 0, 1, ...nal);
  return {
    codec: ScreenWireCodec.H264AnnexB,
    flags: ScreenWireFlags.KEYFRAME,
    seq,
    width: 320,
    height: 180,
    timestampMs,
    payload: new Uint8Array(payload),
  };
}

describe('createNativeScreenClient WebGL2 recovery', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    FakeVideoDecoder.instances = [];
    FakePeerConnection.last = null;
    vi.stubGlobal('RTCPeerConnection', FakePeerConnection);
    vi.stubGlobal('VideoDecoder', FakeVideoDecoder);
    vi.stubGlobal('EncodedVideoChunk', FakeEncodedVideoChunk);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('does not increment decodedFrames during WebGL2 context loss and fails resumeFromBackground', async () => {
    const mock = makeMockWebGL2Canvas();
    const onFrameRendered = vi.fn();
    const onFallback = vi.fn();
    const client = createNativeScreenClient(() => mock.canvas, {
      onSendAnswer: async () => {},
      onSendIce: () => {},
      onFrameRendered,
      onFallback,
    });

    await client.acceptOffer('s1', 'v=0', []);
    const dc = new FakeDataChannel();
    FakePeerConnection.last?.ondatachannel?.({ channel: dc });

    const pushKeyframe = (seq: number, ts: number) => {
      const wire = encodeScreenWirePacket(makeH264Keyframe(seq, ts));
      for (const chunk of chunkMediaMessage(seq, wire)) {
        dc.onmessage?.({ data: chunk });
      }
    };

    pushKeyframe(1, 10);
    expect(onFrameRendered).toHaveBeenCalledTimes(1);
    expect(client.getStatsSnapshot().frames).toBe(1);

    mock.loseContext();
    pushKeyframe(2, 20);
    expect(onFrameRendered).toHaveBeenCalledTimes(1);
    expect(client.getStatsSnapshot().frames).toBe(1);
    expect(client.resumeFromBackground()).toBe(false);

    client.close();
  });

  it('breaks out of a WebGL2 context lost/restored thrashing loop by falling back', async () => {
    const mock = makeMockWebGL2Canvas();
    const onFallback = vi.fn();
    const client = createNativeScreenClient(() => mock.canvas, {
      onSendAnswer: async () => {},
      onSendIce: () => {},
      onFrameRendered: vi.fn(),
      onFallback,
    });

    await client.acceptOffer('s1', 'v=0', []);
    const dc = new FakeDataChannel();
    FakePeerConnection.last?.ondatachannel?.({ channel: dc });

    // 先解码一帧触发 renderer 构造并绑定 webglcontextlost/restored
    const wire = encodeScreenWirePacket(makeH264Keyframe(1, 10));
    for (const chunk of chunkMediaMessage(1, wire)) {
      dc.onmessage?.({ data: chunk });
    }
    dc.sent.length = 0;

    const keyframeCount = () =>
      dc.sent.map((b) => decodeNativeCtrlMessage(b)).filter((m) => m?.kind === 'keyframe').length;

    for (let i = 0; i < 3; i += 1) {
      mock.loseContext();
      mock.restoreContext();
    }
    expect(keyframeCount()).toBe(3);
    expect(onFallback).not.toHaveBeenCalled();

    // 超过 10s 窗口后的正常前后台恢复不应触发熔断
    vi.advanceTimersByTime(10_500);
    mock.loseContext();
    mock.restoreContext();
    expect(keyframeCount()).toBe(4);
    expect(onFallback).not.toHaveBeenCalled();

    // 10s 内连续反复丢失-恢复超过 3 次视为 GPU 死循环，停止继续要关键帧并回落标准 WebRTC
    for (let i = 0; i < 2; i += 1) {
      mock.loseContext();
      mock.restoreContext();
    }
    expect(keyframeCount()).toBe(6);
    expect(onFallback).not.toHaveBeenCalled();

    mock.loseContext();
    mock.restoreContext();
    expect(keyframeCount()).toBe(6);
    expect(onFallback).toHaveBeenCalledWith('native-webgl-context-loop');

    client.close();
  });
});
