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
          selectedRoute: () => 'direct',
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

  function makeLinkHarness() {
    const startedConfigs: NativeStreamStartConfig[] = [];
    const updatedConfigs: NativeStreamStartConfig[] = [];
    const state = {
      route: null as 'direct' | 'relay' | null,
      cbs: null as NativeMediaSessionCallbacks | null,
    };
    const mgr = createNativeScreenSessionManager(
      {
        onOffer: vi.fn(),
        onIce: vi.fn(),
        onDowngrade: vi.fn(),
        onActive: vi.fn(),
        onActivity: vi.fn(),
      },
      {
        createStream: () => ({
          available: true,
          start: (cfg) => {
            startedConfigs.push(cfg);
            return true;
          },
          update: (cfg) => updatedConfigs.push(cfg),
          requestKeyframe: () => {},
          stop: () => {},
          dispose: () => {},
        }),
        createTransport: (cbs): NativeMediaTransport => {
          state.cbs = cbs;
          return {
            get open() {
              return true;
            },
            async startOffer(codecs) {
              cbs.onOffer('v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n', codecs);
              return true;
            },
            setAnswer: () => cbs.onOpen(),
            addIce: () => {},
            sendPacket: () => true,
            selectedRoute: () => state.route,
            close: () => {},
          };
        },
      }
    );
    return { mgr, startedConfigs, updatedConfigs, state };
  }

  async function openSession(
    mgr: ReturnType<typeof makeLinkHarness>['mgr'],
    relayLimit?: { maxWidth: number; maxHeight: number; fps: number; quality: number; kbps: number }
  ) {
    await mgr.requestOffer({
      sessionId: 's1',
      source: DISPLAY,
      maxWidth: 3840,
      maxHeight: 2160,
      fps: 60,
      codecs: ['hevc', 'h264'],
      ...(relayLimit ? { relayLimit } : {}),
    });
    mgr.setAnswer('s1', 'answer-sdp');
  }

  it('caps the native bitrate to the relay budget on a relayed DataChannel', async () => {
    const h = makeLinkHarness();
    h.state.route = 'relay';
    await openSession(h.mgr, {
      maxWidth: 1920,
      maxHeight: 1200,
      fps: 10,
      quality: 82,
      kbps: 4_000,
    });
    const started = h.startedConfigs[0];
    expect(started).toBeDefined();
    // 上限不超过 relayLimit，起步不超过它的一半
    expect(started?.bitrateKbps).toBeLessThanOrEqual(4_000);
    expect(started?.bitrateKbps).toBeLessThanOrEqual(2_000);
    h.mgr.dispose();
  });

  it('keeps the full native bitrate on a direct link', async () => {
    const h = makeLinkHarness();
    h.state.route = 'direct';
    await openSession(h.mgr, {
      maxWidth: 1920,
      maxHeight: 1200,
      fps: 10,
      quality: 82,
      kbps: 4_000,
    });
    expect(h.startedConfigs[0]?.bitrateKbps).toBe(33_750);
    h.mgr.dispose();
  });

  it('re-applies the relay cap when the link switches between direct and relay', async () => {
    const h = makeLinkHarness();
    h.state.route = 'direct';
    await openSession(h.mgr, {
      maxWidth: 1920,
      maxHeight: 1200,
      fps: 10,
      quality: 82,
      kbps: 4_000,
    });
    expect(h.startedConfigs[0]?.bitrateKbps).toBe(33_750);

    h.state.route = 'relay';
    h.state.cbs?.onControl({ kind: 'ack', seq: 1, renderDelayMs: 2, rxKbps: 900 });
    expect(h.updatedConfigs.at(-1)?.bitrateKbps).toBeLessThanOrEqual(2_000);

    h.state.route = 'direct';
    h.state.cbs?.onControl({ kind: 'ack', seq: 2, renderDelayMs: 2, rxKbps: 900 });
    expect(h.updatedConfigs.at(-1)?.bitrateKbps).toBe(33_750);
    h.mgr.dispose();
  });

  it('re-applies when the relay budget itself changes mid-session', async () => {
    const h = makeLinkHarness();
    h.state.route = 'relay';
    await openSession(h.mgr, {
      maxWidth: 1920,
      maxHeight: 1200,
      fps: 10,
      quality: 82,
      kbps: 8_000,
    });
    expect(h.startedConfigs[0]?.bitrateKbps).toBe(4_000);

    h.mgr.updateOptions('s1', 3840, 2160, 60, {
      maxWidth: 1920,
      maxHeight: 1200,
      fps: 10,
      quality: 82,
      kbps: 2_000,
    });
    expect(h.updatedConfigs.at(-1)?.bitrateKbps).toBe(1_000);
    h.mgr.dispose();
  });

  it('forwards physical display bounds on start and display hot-swap', async () => {
    const h = makeLinkHarness();
    h.state.route = 'direct';
    await openSession(h.mgr);
    expect(h.startedConfigs[0]?.displayBounds).toEqual([0, 0, 3840, 2160]);

    h.mgr.onSourceChanged('s1', {
      kind: 'display',
      id: 'display:2528732444',
      name: 'Virtual',
      width: 2614,
      height: 1640,
      x: 0,
      y: 0,
      scaleFactor: 2,
      primary: true,
    });
    expect(h.updatedConfigs.at(-1)).toMatchObject({
      displayId: 2528732444,
      displayBounds: [0, 0, 2614, 1640],
    });
    h.mgr.dispose();
  });

  it('pauses capture without closing DataChannel and resumes cleanly with updated config', async () => {
    const startedConfigs: NativeStreamStartConfig[] = [];
    const updatedConfigs: NativeStreamStartConfig[] = [];
    const streamStop = vi.fn();
    const transportClose = vi.fn();
    const keyframeSpy = vi.fn();
    let dcOpen = false;
    const transportState: { cbs: NativeMediaSessionCallbacks | null } = { cbs: null };
    const sink = {
      onOffer: vi.fn(),
      onIce: vi.fn(),
      onDowngrade: vi.fn(),
      onActive: vi.fn(),
      onActivity: vi.fn(),
    };
    const mgr = createNativeScreenSessionManager(sink, {
      createStream: () => ({
        available: true,
        start: (cfg) => {
          startedConfigs.push(cfg);
          return true;
        },
        update: (cfg) => updatedConfigs.push(cfg),
        requestKeyframe: keyframeSpy,
        stop: streamStop,
        dispose: () => {},
      }),
      createTransport: (cbs): NativeMediaTransport => {
        transportState.cbs = cbs;
        return {
          get open() {
            return dcOpen;
          },
          selectedRoute: () => 'direct',
          async startOffer(codecs) {
            cbs.onOffer('v=0', codecs);
            return true;
          },
          setAnswer: () => {
            dcOpen = true;
            cbs.onOpen();
          },
          addIce: () => {},
          sendPacket: () => true,
          close: () => {
            dcOpen = false;
            transportClose();
          },
        };
      },
    });

    // 未建立通道前无法 pause
    expect(mgr.pause('s1')).toBe(false);
    await mgr.requestOffer({
      sessionId: 's1',
      source: DISPLAY,
      maxWidth: 2560,
      maxHeight: 1440,
      fps: 60,
      codecs: ['hevc', 'h264'],
    });
    mgr.setAnswer('s1', 'answer-sdp');
    expect(startedConfigs).toHaveLength(1);

    // 暂停仅停流、不断 transport
    expect(mgr.pause('s1')).toBe(true);
    expect(streamStop).toHaveBeenCalledTimes(1);
    expect(transportClose).not.toHaveBeenCalled();
    expect(mgr.activeSessionId).toBe('s1');

    // 暂停期间的配置变更仅暂存，不触发 stream.update / keyframe
    mgr.updateOptions('s1', 1920, 1080, 90);
    mgr.requestKeyframe('s1');
    transportState.cbs?.onControl({ kind: 'keyframe' });
    expect(updatedConfigs).toHaveLength(0);
    expect(keyframeSpy).not.toHaveBeenCalled();

    // 恢复时直接按最新配置重启推流，无需重建 transport
    expect(mgr.resume('s1')).toBe(true);
    expect(startedConfigs).toHaveLength(2);
    expect(startedConfigs[1]).toMatchObject({ width: 1920, height: 1080, fps: 90 });
    expect(transportClose).not.toHaveBeenCalled();

    // 若暂停期间 transport 断线，resume 返回 false 交由上层重建
    expect(mgr.pause('s1')).toBe(true);
    dcOpen = false;
    expect(mgr.resume('s1')).toBe(false);
    mgr.dispose();
  });

  it('updates and clears crop_rect in-place on an active Native stream without closing transport', async () => {
    const updatedConfigs: NativeStreamStartConfig[] = [];
    const keyframeSpy = vi.fn();
    const transportClose = vi.fn();
    const sink = {
      onOffer: vi.fn(),
      onIce: vi.fn(),
      onDowngrade: vi.fn(),
      onActive: vi.fn(),
      onActivity: vi.fn(),
    };
    const mgr = createNativeScreenSessionManager(sink, {
      createStream: () => ({
        available: true,
        start: () => true,
        update: (cfg) => updatedConfigs.push(cfg),
        requestKeyframe: keyframeSpy,
        stop: () => {},
        dispose: () => {},
      }),
      createTransport: (cbs): NativeMediaTransport => ({
        get open() {
          return true;
        },
        selectedRoute: () => 'direct',
        async startOffer(codecs) {
          cbs.onOffer('v=0', codecs);
          return true;
        },
        setAnswer: () => cbs.onOpen(),
        addIce: () => {},
        sendPacket: () => true,
        close: transportClose,
      }),
    });

    await mgr.requestOffer({
      sessionId: 's1',
      source: DISPLAY,
      maxWidth: 1920,
      maxHeight: 1200,
      fps: 60,
      codecs: ['hevc', 'h264'],
    });
    mgr.setAnswer('s1', 'answer-sdp');

    expect(mgr.setCrop('s1', DISPLAY, [200, 100, 1200, 1600])).toBe(true);
    expect(updatedConfigs.at(-1)).toMatchObject({
      displayId: 1,
      cropRect: [200, 100, 1200, 1600],
    });
    expect(keyframeSpy).toHaveBeenCalledTimes(1);
    expect(transportClose).not.toHaveBeenCalled();

    mgr.clearCrop('s1');
    expect(updatedConfigs.at(-1)?.cropRect).toBeNull();
    expect(keyframeSpy).toHaveBeenCalledTimes(2);
    expect(transportClose).not.toHaveBeenCalled();
    expect(sink.onDowngrade).not.toHaveBeenCalled();

    mgr.dispose();
  });
});
