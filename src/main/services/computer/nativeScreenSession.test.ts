import type { RemoteScreenDisplay, RemoteScreenWindow } from '@shared/computer/remoteScreen';
import {
  encodeScreenWirePacket,
  ScreenWireCodec,
  ScreenWireFlags,
} from '@shared/computer/screenWire';
import { describe, expect, it, vi } from 'vitest';
import type { NativeMediaSessionCallbacks, NativeMediaTransport } from './nativeMediaTransport';
import {
  computeNativeBitrateKbps,
  createNativeScreenSessionManager,
  pickNativeCodec,
} from './nativeScreenSession';
import type { NativeStreamCallbacks, NativeStreamStartConfig } from './nativeScreenStream';

const DISPLAY: RemoteScreenDisplay = {
  kind: 'display',
  id: 'display:1',
  name: 'Main',
  width: 3840,
  height: 2160,
  x: 0,
  y: 0,
  scaleFactor: 2,
  primary: true,
};

const WINDOW: RemoteScreenWindow = {
  kind: 'window',
  id: 'window:99',
  app: 'Code',
  name: 'Editor',
  width: 1440,
  height: 900,
  x: 0,
  y: 0,
  primary: false,
};

describe('nativeScreenSession', () => {
  it('computes 4K bitrate budgets up to 42.5 Mbps at 90fps and picks preferred codecs', () => {
    expect(computeNativeBitrateKbps(3840, 2160, 15)).toBe(25_000);
    expect(computeNativeBitrateKbps(3840, 2160, 30)).toBe(28_750);
    expect(computeNativeBitrateKbps(3840, 2160, 60)).toBe(33_750);
    expect(computeNativeBitrateKbps(3840, 2160, 90)).toBe(42_500);
    expect(pickNativeCodec(['hevc', 'h264', 'h264_yuv444'], false)).toBe('hevc');
    expect(pickNativeCodec(['hevc', 'h264', 'h264_yuv444'], true)).toBe('h264_yuv444');
    expect(pickNativeCodec(['h264'], true)).toBe('h264');
  });

  it('downgrades gracefully when native binary is absent or source is a window', async () => {
    const onDowngrade = vi.fn();
    const mgr = createNativeScreenSessionManager(
      {
        onOffer: vi.fn(),
        onIce: vi.fn(),
        onDowngrade,
        onActive: vi.fn(),
        onActivity: vi.fn(),
      },
      {
        createStream: () => ({
          available: false,
          start: () => false,
          update: () => {},
          requestKeyframe: () => {},
          stop: () => {},
          dispose: () => {},
        }),
      }
    );

    await mgr.requestOffer({
      sessionId: 's1',
      source: DISPLAY,
      maxWidth: 3840,
      maxHeight: 2160,
      fps: 60,
      codecs: ['hevc', 'h264'],
    });
    expect(onDowngrade).toHaveBeenCalledWith('s1', 'native-binary-unavailable');

    await mgr.requestOffer({
      sessionId: 's1',
      source: WINDOW,
      maxWidth: 1440,
      maxHeight: 900,
      fps: 30,
      codecs: ['hevc', 'h264'],
    });
    expect(onDowngrade).toHaveBeenCalledWith('s1', 'native-window-unsupported');
  });

  it('wires native stream packets to DataChannel transport and switches codec on viewer fallback', async () => {
    let streamCbs: NativeStreamCallbacks | null = null;
    let transportCbs: NativeMediaSessionCallbacks | null = null;
    const startedConfigs: NativeStreamStartConfig[] = [];
    const updatedConfigs: NativeStreamStartConfig[] = [];
    const keyframeSpy = vi.fn();
    const sentPackets: number[] = [];
    let dcOpen = false;

    const sink = {
      onOffer: vi.fn(),
      onIce: vi.fn(),
      onDowngrade: vi.fn(),
      onActive: vi.fn(),
      onActivity: vi.fn(),
    };

    const mgr = createNativeScreenSessionManager(sink, {
      createStream: (cbs) => {
        streamCbs = cbs;
        return {
          available: true,
          start: (cfg) => {
            startedConfigs.push(cfg);
            return true;
          },
          update: (cfg) => updatedConfigs.push(cfg),
          requestKeyframe: keyframeSpy,
          stop: () => {},
          dispose: () => {},
        };
      },
      createTransport: (cbs): NativeMediaTransport => {
        transportCbs = cbs;
        return {
          get open() {
            return dcOpen;
          },
          async startOffer(codecs) {
            cbs.onOffer('v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n', codecs);
            return true;
          },
          setAnswer: () => {
            dcOpen = true;
            cbs.onOpen();
          },
          addIce: () => {},
          sendPacket: (pkt) => {
            sentPackets.push(pkt.seq);
            return true;
          },
          close: () => {
            dcOpen = false;
          },
        };
      },
    });

    await mgr.requestOffer({
      sessionId: 's1',
      source: DISPLAY,
      maxWidth: 3840,
      maxHeight: 2160,
      fps: 60,
      codecs: ['hevc', 'h264', 'h264_yuv444'],
      hybridTiles: true,
    });
    expect(sink.onOffer).toHaveBeenCalledTimes(1);

    mgr.setAnswer('s1', 'answer-sdp');
    expect(sink.onActive).toHaveBeenCalledWith('s1');
    expect(startedConfigs[0]).toMatchObject({
      displayId: 1,
      width: 3840,
      height: 2160,
      fps: 60,
      bitrateKbps: 33_750,
      codec: 'hevc',
      hybridTiles: true,
    });

    // 原生流产出 ENSV 帧后直接转发至 DataChannel
    const payload = new Uint8Array([0, 0, 0, 1, 0x26, 0x01]);
    const raw = encodeScreenWirePacket({
      codec: ScreenWireCodec.HevcAnnexB,
      flags: ScreenWireFlags.KEYFRAME,
      seq: 7,
      width: 3840,
      height: 2160,
      timestampMs: 100,
      payload,
    });
    streamCbs!.onPacket(
      {
        codec: ScreenWireCodec.HevcAnnexB,
        flags: ScreenWireFlags.KEYFRAME,
        seq: 7,
        width: 3840,
        height: 2160,
        timestampMs: 100,
        payload,
      },
      raw
    );
    expect(sentPackets).toEqual([7]);

    // 观看端 HEVC 硬解报错，经 DataChannel 回传 prefer-codec=h264，主进程立即切 H.264 并请求关键帧
    transportCbs!.onControl({ kind: 'prefer-codec', codec: 'h264' });
    expect(updatedConfigs[0]?.codec).toBe('h264');
    expect(keyframeSpy).toHaveBeenCalledTimes(1);

    mgr.dispose();
  });
});
