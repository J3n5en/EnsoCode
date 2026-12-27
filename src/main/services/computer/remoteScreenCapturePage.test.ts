import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** 采集页脚本跑在真实的 vm 里，只替换 DOM 与 getUserMedia，驱动照常走 executeJavaScript */
const page = vi.hoisted(() => ({
  userData: '',
  context: null as object | null,
  opened: [] as Array<{
    sourceId: string;
    stopped: boolean;
    device: Size;
    frameRate: number;
  }>,
  iceServers: null as unknown,
  failNext: false,
  peers: [] as Array<{ replaceTrack: (track?: unknown) => Promise<void>; params: SenderParams }>,
  sourceSize: { width: 1014, height: 1486 },
  targetBitrate: 5_000_000,
  offer: 'offer',
  answer: '',
  /** 编码器实际用的编码；watchCodec 用它判断要不要回退 */
  codec: 'video/VP8',
  powerEfficientEncoder: undefined as boolean | undefined,
  av1EncodingInfo: null as { supported: boolean; powerEfficient: boolean; smooth: boolean } | null,
  encodedFps: null as number | null,
  failAnswer: false,
  pulse: () => {},
  /** 采集页的时钟；null 用真实时间 */
  now: null as number | null,
  loop: { fn: () => {}, ms: 0 },
  /** 当前画面编成 JPEG 后的 base64 */
  jpeg: (_quality: number, _size: { width: number; height: number }): string => 'AAAA',
  timeouts: new Map<number, () => void>(),
  /** 采集页里真的接上的视频轨、换轨结果，以及采集源自己的轨道 */
  addedTrack: null as { contentHint?: string } | null,
  /** 接上的所有轨（含音频），以及采集页向系统要了几次桌面声音 */
  addedTracks: [] as Array<{ kind?: string; stopped?: boolean }>,
  audioRequests: 0,
  failAudio: false,
  audioTracks: [] as Array<{ kind?: string; stopped: boolean }>,
  audioDummyVideoTracks: [] as Array<{ kind?: string; enabled: boolean; stopped: boolean }>,
  windowCreations: 0,
  windowDestroys: 0,
  emitRenderProcessGone: null as ((reason: string) => void) | null,
  replacedWith: null as unknown,
  primeTrack: null as { contentHint?: string; stop: () => void } | null,
  desktopTrack: null as unknown,
  primeFrames: 0,
  /** 编码器真正收到的帧数：屏幕共享编码模式会丢掉画布的首帧 */
  encodedFrames: 0,
  /** 采集源到这一刻为止解出来的帧数；不涨就是屏幕一直没动 */
  decodedFrames: 0,
  peer: null as {
    iceConnectionState: string;
    connectionState: string;
    oniceconnectionstatechange: (() => void) | null;
    onconnectionstatechange: (() => void) | null;
  } | null,
}));

interface Size {
  width: number;
  height: number;
}
interface SenderParams {
  encodings: Array<{
    maxBitrate?: number;
    maxFramerate?: number;
    scaleResolutionDownTo?: { maxWidth: number; maxHeight: number };
  }>;
  degradationPreference?: string;
}

function fitInto(size: Size, box: Size): Size {
  const scale = Math.min(1, box.width / size.width, box.height / size.height);
  return { width: Math.round(size.width * scale), height: Math.round(size.height * scale) };
}

/** 采集设备实际给出的画面 */
function capturedSize(): Size {
  const current = page.opened.filter((s) => !s.stopped).at(-1);
  if (!current) throw new Error('nothing is being captured');
  return fitInto(page.sourceSize, current.device);
}

/** 手机收到的画面：采集之后再按发送参数缩，长短边跟着画面朝向走 */
function sentSize(): Size {
  const captured = capturedSize();
  const box = page.peers.at(-1)?.params.encodings[0]?.scaleResolutionDownTo;
  if (!box) return captured;
  const long = Math.max(box.maxWidth, box.maxHeight);
  const short = Math.min(box.maxWidth, box.maxHeight);
  return fitInto(
    captured,
    captured.width >= captured.height
      ? { width: long, height: short }
      : { width: short, height: long }
  );
}

function openPage(file: string): void {
  const html = readFileSync(file, 'utf8');
  const script = html.slice(html.indexOf('<script>') + 8, html.indexOf('</script>'));
  const video = {
    get readyState() {
      return page.opened.some((s) => !s.stopped) ? 2 : 0;
    },
    get videoWidth() {
      return capturedSize().width;
    },
    get videoHeight() {
      return capturedSize().height;
    },
    srcObject: null,
    play: async () => {},
    addEventListener: () => {},
    getVideoPlaybackQuality: () => ({ totalVideoFrames: page.decodedFrames }),
  };
  const canvas = {
    width: 0,
    height: 0,
    getContext: () => ({ drawImage: () => {} }),
    toDataURL: (_type: string, quality: number) =>
      `data:image/jpeg;base64,${page.jpeg(quality, canvas)}`,
  };
  /** 采集页用来顶第一帧的画面：按需出帧的入口在轨道上，和 canvas.captureStream(0) 一致 */
  const primeTrack = {
    contentHint: '',
    stop: () => {},
  };
  page.primeTrack = primeTrack;
  page.primeFrames = 0;
  page.encodedFrames = 0;
  const primeCanvas = {
    width: 0,
    height: 0,
    getContext: () => ({
      drawImage: () => {
        // captureStream(5) 的画布每重画一次就出一帧，编码器就绪后直接编
        if (primeTrack.contentHint === 'detail') return;
        page.primeFrames += 1;
        page.encodedFrames += 1;
      },
    }),
    captureStream: (_fps: number) => ({ getVideoTracks: () => [primeTrack] }),
  };
  class FakePeer {
    iceConnectionState = 'new';
    connectionState = 'new';
    sender = {
      params: { encodings: [{}] } as SenderParams,
      getParameters: () => structuredClone(this.sender.params),
      setParameters: async (params: SenderParams) => {
        this.sender.params = structuredClone(params);
      },
      replaceTrack: async (track: unknown) => {
        page.replacedWith = track;
      },
      getStats: async () => {
        const { width, height } = sentSize();
        const { targetBitrate } = page;
        return [
          {
            type: 'outbound-rtp',
            targetBitrate,
            frameWidth: width,
            frameHeight: height,
            codecId: 'C',
            framesPerSecond: page.encodedFps,
            framesEncoded: page.encodedFrames,
            ...(page.powerEfficientEncoder !== undefined
              ? { powerEfficientEncoder: page.powerEfficientEncoder }
              : {}),
          },
          { type: 'codec', id: 'C', mimeType: page.codec },
        ];
      },
    };
    constructor(config: { iceServers: unknown }) {
      page.iceServers = structuredClone(config.iceServers);
      page.peers.push(this.sender);
      page.peer = this as unknown as typeof page.peer;
    }
    addTrack(track: { contentHint?: string; kind?: string }, ...streams: unknown[]) {
      // 模拟 Chromium WebIDL：传入 null/undefined 会直接抛 TypeError，防止 dropPrime() 竞态悄悄吞掉音轨
      for (const s of streams) {
        if (!s || typeof s !== 'object') {
          throw new TypeError(
            "Failed to execute 'addTrack': parameter is not of type 'MediaStream'"
          );
        }
      }
      if (track.kind !== 'audio') page.addedTrack = track;
      page.addedTracks.push(track);
      return this.sender;
    }
    createOffer = async () => ({ sdp: page.offer });
    setLocalDescription = async () => {};
    getStats = async () =>
      new Map<string, object>([
        ['T', { type: 'transport', selectedCandidatePairId: 'P' }],
        ['P', { type: 'candidate-pair', localCandidateId: 'L', remoteCandidateId: 'R' }],
        ['L', { type: 'local-candidate', candidateType: 'host', address: '192.168.1.5' }],
        ['R', { type: 'remote-candidate', candidateType: 'prflx', address: '2408::9' }],
        ['O', { type: 'outbound-rtp', codecId: 'C' }],
        ['C', { type: 'codec', mimeType: 'video/VP8' }],
      ]);
    oniceconnectionstatechange: (() => void) | null = null;
    setRemoteDescription = async (desc: { sdp: string }) => {
      if (page.failAnswer) throw new Error('unsupported-answer');
      page.answer = desc.sdp;
      this.iceConnectionState = 'connected';
      this.oniceconnectionstatechange?.();
    };
    close() {}
  }
  const context = {
    document: {
      title: '',
      getElementById: (id: string) => (id === 'v' ? video : id === 'p' ? primeCanvas : canvas),
    },
    navigator: {
      ...(page.av1EncodingInfo
        ? {
            mediaCapabilities: {
              encodingInfo: async () => page.av1EncodingInfo,
            },
          }
        : {}),
      mediaDevices: {
        getDisplayMedia: async () => {
          page.audioRequests += 1;
          if (page.failAudio) throw new Error('no desktop audio');
          const audioTrack = {
            kind: 'audio',
            stopped: false,
            stop() {
              this.stopped = true;
            },
          };
          const dummyVideoTrack = {
            kind: 'video',
            enabled: true,
            stopped: false,
            stop() {
              this.stopped = true;
            },
          };
          page.audioTracks.push(audioTrack);
          page.audioDummyVideoTracks.push(dummyVideoTrack);
          return {
            getTracks: () => [audioTrack, dummyVideoTrack],
            getAudioTracks: () => [audioTrack],
            getVideoTracks: () => [dummyVideoTrack],
          };
        },
        getUserMedia: async (req: {
          video?: {
            mandatory: {
              chromeMediaSourceId: string;
              maxWidth: number;
              maxHeight: number;
              maxFrameRate: number;
            };
          };
          audio?: unknown;
        }) => {
          // 防回归：Chromium 对 chromeMediaSource:'desktop' 且 video:false 会直接 BadMessage 强杀渲染进程
          if (!req.video && req.audio) {
            throw new Error('Chromium BadMessage: desktop audio-only getUserMedia kills renderer');
          }
          if (!req.video) {
            throw new Error('missing video constraint');
          }
          if (page.failNext) {
            page.failNext = false;
            throw new Error('source gone');
          }
          const wanted = req.video.mandatory;
          const sourceId = wanted.chromeMediaSourceId;
          // Chromium：同一个源还开着时，新流共用已打开的设备，新上限不起作用
          const shared = page.opened.find((s) => !s.stopped && s.sourceId === sourceId);
          const entry = {
            sourceId,
            stopped: false,
            device: shared?.device ?? { width: wanted.maxWidth, height: wanted.maxHeight },
            frameRate: wanted.maxFrameRate,
          };
          page.opened.push(entry);
          const track = {
            readyState: 'live',
            addEventListener: () => {},
            stop: () => {
              entry.stopped = true;
            },
          };
          page.desktopTrack = track;
          return { getTracks: () => [track], getVideoTracks: () => [track] };
        },
      },
    },
    RTCPeerConnection: FakePeer,
    setInterval: (fn: () => void, ms: number) => {
      if (ms === 1500) page.pulse = fn;
      else page.loop = { fn, ms };
      return 1;
    },
    clearInterval: () => {},
    setTimeout: (fn: () => void) => {
      const id = page.timeouts.size + 1;
      page.timeouts.set(id, fn);
      return id;
    },
    clearTimeout: (id: number) => page.timeouts.set(id, () => {}),
    performance: { now: () => page.now ?? performance.now() },
  };
  page.timeouts.clear();
  page.context = vm.createContext(Object.assign(context, { window: context }));
  vm.runInContext(script, page.context);
}

vi.mock('electron', () => {
  class FakeWindow {
    private onLoad: (() => void) | null = null;
    private destroyed = false;
    constructor() {
      page.windowCreations += 1;
    }
    webContents = {
      setWindowOpenHandler: () => {},
      on: (event: string, fn: (...args: unknown[]) => void) => {
        if (event === 'render-process-gone') {
          page.emitRenderProcessGone = (reason: string) => fn({}, { reason });
        }
      },
      once: (event: string, fn: () => void) => {
        if (event === 'did-finish-load') this.onLoad = fn;
      },
      executeJavaScript: async (script: string) =>
        vm.runInContext(script, page.context as vm.Context),
    };
    isDestroyed = () => this.destroyed;
    destroy = () => {
      if (!this.destroyed) {
        this.destroyed = true;
        page.windowDestroys += 1;
      }
    };
    loadFile = async (file: string) => {
      openPage(file);
      this.onLoad?.();
    };
  }
  return {
    app: { getPath: () => page.userData },
    BrowserWindow: FakeWindow,
    desktopCapturer: {
      getSources: async () => [{ id: 'screen:1', name: 'Main' }],
    },
    session: {
      fromPartition: () => ({
        setPermissionRequestHandler: () => {},
        setPermissionCheckHandler: () => {},
        setDisplayMediaRequestHandler: () => {},
      }),
    },
  };
});

import {
  REMOTE_SCREEN_RELAY_LIMIT,
  type RemoteScreenRelayLimit,
  raiseRelayLimit,
} from '@shared/computer/remoteScreen';
import { SCREEN_STUN_SERVERS } from '@shared/pair/stunServers';
import { createElectronCaptureDriver } from './remoteScreenCapture';

const OPTS = { maxWidth: 1920, maxHeight: 1200, fps: 15, quality: 82 };
const live = () => page.opened.filter((s) => !s.stopped).map((s) => s.sourceId);

describe('remote screen capture page', () => {
  beforeEach(() => {
    page.userData ||= mkdtempSync(path.join(tmpdir(), 'enso-capture-page-'));
    page.opened = [];
    page.peers = [];
    page.failNext = false;
    page.failAnswer = false;
    page.codec = 'video/VP8';
    page.powerEfficientEncoder = undefined;
    page.av1EncodingInfo = null;
    page.encodedFps = null;
    page.addedTrack = null;
    page.addedTracks = [];
    page.audioRequests = 0;
    page.failAudio = false;
    page.audioTracks = [];
    page.audioDummyVideoTracks = [];
    page.windowCreations = 0;
    page.windowDestroys = 0;
    page.emitRenderProcessGone = null;
    page.replacedWith = undefined;
    page.decodedFrames = 0;
    page.encodedFrames = 0;
    page.sourceSize = { width: 1014, height: 1486 };
  });
  afterAll(() => rmSync(page.userData, { recursive: true, force: true }));

  async function started() {
    const driver = createElectronCaptureDriver({ onFrame: () => {}, onSignal: () => {} });
    await driver.start({ sessionId: 's1', mediaSourceId: 'screen:1', ...OPTS });
    expect(live()).toEqual(['screen:1']);
    return driver;
  }

  it('uses the shared STUN list unless the viewer sends its own', async () => {
    const driver = await started();
    await driver.requestWebRtcOffer('s1');
    expect(page.iceServers).toEqual(SCREEN_STUN_SERVERS);
    const google = [{ urls: 'stun:stun.l.google.com:19302' }];
    await driver.requestWebRtcOffer('s1', google);
    expect(page.iceServers).toEqual(google);
  });

  it('reports the ICE state and the route of the attempt it belongs to, without addresses', async () => {
    const driver = await started();
    const signals = () =>
      vm.runInContext('window.__drain()', page.context as vm.Context).signals as object[];
    await driver.requestWebRtcOffer('s1', undefined, false, 4);
    await driver.setWebRtcAnswer('s1', 'answer');
    driver.confirmWebRtcVideo('s1');
    await new Promise((resolve) => setTimeout(resolve, 0));
    const seen = signals();
    expect(seen).toContainEqual({
      kind: 'webrtc-state',
      sessionId: 's1',
      attempt: 4,
      ice: 'connected',
    });
    expect(seen).toContainEqual({
      kind: 'webrtc-path',
      sessionId: 's1',
      attempt: 4,
      path: { local: 'host/v4', remote: 'prflx/v6', codec: 'VP8' },
    });
    driver.downgradeWebRtc('s1', 'ice-failed');
    expect(signals()).toContainEqual({
      kind: 'webrtc-downgrade',
      sessionId: 's1',
      attempt: 4,
      reason: 'ice-failed',
    });
  });

  it('stays on the current source when a switch failed and the resolution then changes', async () => {
    const driver = await started();
    page.failNext = true;
    await expect(driver.switchSource('window:9', 1920, 1200)).rejects.toThrow('source gone');
    await driver.updateOptions({ ...OPTS, maxWidth: 2560, maxHeight: 1600 });
    expect(live()).toEqual(['screen:1']);
  });

  const BOTH_CODECS = [
    'v=0',
    'm=video 9 UDP/TLS/RTP/SAVPF 96 97 102 103',
    'a=rtpmap:96 VP8/90000',
    'a=rtpmap:97 rtx/90000',
    'a=fmtp:97 apt=96',
    'a=rtpmap:102 H264/90000',
    'a=fmtp:102 profile-level-id=42e01f;packetization-mode=1',
    'a=rtpmap:103 rtx/90000',
    'a=fmtp:103 apt=102',
    '',
  ].join('\r\n');
  const VP8_ONLY = [
    'v=0',
    'm=video 9 UDP/TLS/RTP/SAVPF 96 97',
    'a=rtpmap:96 VP8/90000',
    'a=rtpmap:97 rtx/90000',
    'a=fmtp:97 apt=96',
    '',
  ].join('\r\n');
  const ALL_CODECS = [
    'v=0',
    'm=video 9 UDP/TLS/RTP/SAVPF 45 46 96 97 102 103 49 50',
    'a=rtpmap:45 AV1/90000',
    'a=rtpmap:46 rtx/90000',
    'a=fmtp:46 apt=45',
    'a=rtpmap:96 VP8/90000',
    'a=rtpmap:97 rtx/90000',
    'a=fmtp:97 apt=96',
    'a=rtpmap:102 H264/90000',
    'a=fmtp:102 profile-level-id=42e01f;packetization-mode=1',
    'a=rtpmap:103 rtx/90000',
    'a=fmtp:103 apt=102',
    'a=rtpmap:49 H265/90000',
    'a=rtpmap:50 rtx/90000',
    'a=fmtp:50 apt=49',
    '',
  ].join('\r\n');

  const payloadsOf = (sdp: string) => {
    const line = /^m=video [^\r\n]*$/m.exec(sdp)?.[0] ?? '';
    return line.split(' ').slice(3);
  };
  const drainSignals = () =>
    vm.runInContext('window.__drain()', page.context as vm.Context).signals as Array<{
      kind: string;
      attempt?: number;
      reason?: string;
      sdp?: string;
    }>;
  /** 轮询并收集信号：异步的重新协商可能比一次等待晚到 */
  const collectSignals = async (into: Array<{ kind: string; attempt?: number; sdp?: string }>) => {
    for (let i = 0; i < 12; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      into.push(...drainSignals());
    }
    return into;
  };

  it('still offers a picture when desktop audio cannot be captured', async () => {
    page.failAudio = true;
    const driver = await started();
    drainSignals();
    await driver.requestWebRtcOffer('s1', undefined, false, 1, true);
    expect(page.audioRequests).toBe(1);
    expect(page.addedTracks.filter((t) => t.kind === 'audio')).toHaveLength(0);
    // 音频拿不到就走纯视频：报价照发，回答照收
    expect(drainSignals().some((s) => s.kind === 'webrtc-offer')).toBe(true);
    await driver.setWebRtcAnswer('s1', 'answer');
  });

  it('adds the desktop audio track when asked and really stops it on the next offer', async () => {
    const driver = await started();
    drainSignals();
    await driver.requestWebRtcOffer('s1', undefined, false, 1, true);
    expect(page.audioRequests).toBe(1);
    const audio = page.addedTracks.filter((t) => t.kind === 'audio');
    expect(audio).toHaveLength(1);
    expect(audio[0]?.stopped).toBe(false);
    // getDisplayMedia 附带的占位视频轨先禁用不提前 stop（防部分 Windows 驱动连带终止音频），关连接时一并 stop
    expect(page.audioDummyVideoTracks[0]?.enabled).toBe(false);
    expect(page.audioDummyVideoTracks[0]?.stopped).toBe(false);

    // 换一路报价先关旧连接：音频轨与占位视频轨都要真的 stop，不能只丢引用
    await driver.requestWebRtcOffer('s1', undefined, false, 2, true);
    expect(audio[0]?.stopped).toBe(true);
    expect(page.audioDummyVideoTracks[0]?.stopped).toBe(true);
    expect(page.audioRequests).toBe(2);
  });

  it('still adds the audio track even if swapToDesktop clears primeStream during getDisplayMedia', async () => {
    const driver = await started();
    drainSignals();
    // 启动 requestOffer 并在 getDisplayMedia 尚未返回时触发定时循环 swapToDesktop() → dropPrime()
    const offerPromise = driver.requestWebRtcOffer('s1', undefined, false, 1, true);
    page.decodedFrames += 5;
    page.loop?.fn();
    await offerPromise;
    expect(page.audioRequests).toBe(1);
    expect(page.addedTracks.filter((t) => t.kind === 'audio')).toHaveLength(1);
    expect(drainSignals().some((s) => s.kind === 'webrtc-offer')).toBe(true);
  });

  it('runs a standalone audio-only peer alongside native video and stops tracks cleanly', async () => {
    const driver = await started();
    drainSignals();
    await driver.requestAudioOffer?.('s1', []);
    expect(page.audioRequests).toBe(1);
    expect(page.addedTracks.filter((t) => t.kind === 'audio')).toHaveLength(1);
    expect(page.addedTracks.filter((t) => t.kind !== 'audio')).toHaveLength(0);
    expect(drainSignals().some((s) => s.kind === 'audio-offer')).toBe(true);
    await driver.setAudioAnswer?.('s1', 'audio-answer-sdp');
    expect(page.answer).toBe('audio-answer-sdp');
    expect(page.audioTracks[0]?.stopped).toBe(false);
    expect(page.audioDummyVideoTracks[0]?.enabled).toBe(false);

    driver.stopAudio?.('s1');
    expect(page.audioTracks[0]?.stopped).toBe(true);
    expect(page.audioDummyVideoTracks[0]?.stopped).toBe(true);
  });

  it('destroys the dead capture window on render-process-gone so the next connect recovers', async () => {
    const seen: Array<{ kind: string; reason?: string }> = [];
    const driver = createElectronCaptureDriver({
      onFrame: () => {},
      onSignal: (sig) => seen.push(sig as { kind: string; reason?: string }),
    });
    await driver.start({ sessionId: 's1', mediaSourceId: 'screen:1', ...OPTS });
    expect(page.windowCreations).toBe(1);

    page.emitRenderProcessGone?.('killed');
    expect(page.windowDestroys).toBe(1);
    expect(seen).toContainEqual({ kind: 'stream-ended', sessionId: 's1', reason: 'killed' });

    // 下次重连必须新建窗口而不是复用已死亡的僵尸窗口
    await driver.start({ sessionId: 's2', mediaSourceId: 'screen:1', ...OPTS });
    expect(page.windowCreations).toBe(2);
    driver.dispose();
  });

  it('keeps audio on through the codec demote re-negotiation', async () => {
    page.offer = ALL_CODECS;
    page.av1EncodingInfo = { supported: true, powerEfficient: true, smooth: true };
    const driver = await started();
    await driver.requestWebRtcOffer('s1', undefined, false, 1, true);
    await driver.setWebRtcAnswer('s1', 'a=rtpmap:45 AV1/90000\r\n');
    driver.confirmWebRtcVideo('s1');
    await new Promise((resolve) => setTimeout(resolve, 10));
    drainSignals();
    expect(page.audioRequests).toBe(1);

    // 运行时 AV1 落成软编：采集页自己重报一次价，编码降一级
    page.codec = 'video/AV1';
    page.powerEfficientEncoder = false;
    page.pulse();
    const seen: Array<{ kind: string; attempt?: number; sdp?: string }> = [];
    await collectSignals(seen);
    const offers = seen.filter((signal) => signal.kind === 'webrtc-offer');
    expect(offers).toHaveLength(1);
    expect(offers[0]?.attempt).toBe(2);
    // 编码阶梯照旧降一级，不受音频影响
    expect(payloadsOf(offers[0]?.sdp ?? '')[0]).toBe('49');
    // 降级重谈也把声音带上，音频轨不会在这一步丢
    expect(page.audioRequests).toBe(2);
    expect(page.addedTracks.filter((t) => t.kind === 'audio')).toHaveLength(2);
  });

  it('offers H.264 ahead of VP8 without taking VP8 out of the offer', async () => {
    page.offer = BOTH_CODECS;
    const driver = await started();
    drainSignals();
    await driver.requestWebRtcOffer('s1');
    const offer = drainSignals().find((signal) => signal.kind === 'webrtc-offer');
    expect(payloadsOf(offer?.sdp ?? '')[0]).toBe('102');
    expect(payloadsOf(offer?.sdp ?? '')).toContain('96');
  });

  it('leaves an offer that has no H.264 exactly as Chromium built it', async () => {
    page.offer = VP8_ONLY;
    const driver = await started();
    drainSignals();
    await driver.requestWebRtcOffer('s1');
    const offer = drainSignals().find((signal) => signal.kind === 'webrtc-offer');
    expect(offer?.sdp).toBe(VP8_ONLY);
  });

  it('goes back to VP8 on the next attempt when the phone cannot take the H.264 answer', async () => {
    page.offer = BOTH_CODECS;
    const driver = await started();
    await driver.requestWebRtcOffer('s1');
    const first = drainSignals().find((signal) => signal.kind === 'webrtc-offer');
    expect(payloadsOf(first?.sdp ?? '')[0]).toBe('102');
    page.failAnswer = true;
    await driver.setWebRtcAnswer('s1', 'a=rtpmap:102 H264/90000\r\n');
    expect(drainSignals()).toContainEqual({
      kind: 'webrtc-downgrade',
      sessionId: 's1',
      attempt: 0,
      reason: 'answer-failed',
    });
    await driver.requestWebRtcOffer('s1', undefined, false, 1);
    const retry = drainSignals().find((signal) => signal.kind === 'webrtc-offer');
    expect(payloadsOf(retry?.sdp ?? '')[0]).toBe('96');
  });

  it('renegotiates on VP8 when H.264 is encoding far below the target', async () => {
    page.offer = BOTH_CODECS;
    const driver = createElectronCaptureDriver({ onFrame: () => {}, onSignal: () => {} });
    await driver.start({ sessionId: 's1', mediaSourceId: 'screen:1', ...OPTS, fps: 60 });
    await driver.requestWebRtcOffer('s1');
    await driver.setWebRtcAnswer('s1', 'answer');
    driver.confirmWebRtcVideo('s1');
    await new Promise((resolve) => setTimeout(resolve, 10));
    drainSignals();
    const seen: Array<{ kind: string; attempt?: number; sdp?: string }> = [];
    page.codec = 'video/H264';
    page.encodedFps = 8;
    // 桌面一直在动（每拍 45 帧），编码器只编出 6 帧：这才是编码跟不上
    for (let i = 0; i < 4; i += 1) {
      page.decodedFrames += 45;
      page.encodedFrames += 6;
      page.pulse();
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await collectSignals(seen);
    const offers = seen.filter((signal) => signal.kind === 'webrtc-offer');
    expect(offers).toHaveLength(1);
    expect(offers[0]?.attempt).toBe(1);
    expect(payloadsOf(offers[0]?.sdp ?? '')[0]).toBe('96');

    // 回退只发生一次，之后不再反复重连
    page.pulse();
    await collectSignals(seen);
    expect(seen.filter((signal) => signal.kind === 'webrtc-offer')).toHaveLength(1);
  });

  it('keeps H.264 when the desktop itself is producing almost no frames', async () => {
    page.offer = BOTH_CODECS;
    const driver = createElectronCaptureDriver({ onFrame: () => {}, onSignal: () => {} });
    await driver.start({ sessionId: 's1', mediaSourceId: 'screen:1', ...OPTS, fps: 90 });
    await driver.requestWebRtcOffer('s1');
    await driver.setWebRtcAnswer('s1', 'answer');
    driver.confirmWebRtcVideo('s1');
    await new Promise((resolve) => setTimeout(resolve, 10));
    drainSignals();
    const seen: Array<{ kind: string; attempt?: number; sdp?: string }> = [];
    page.codec = 'video/H264';
    page.encodedFps = 2;
    // 静止桌面：桌面每拍只出 3 帧（一个跳秒的时钟），编码器把这 3 帧都编了
    for (let i = 0; i < 5; i += 1) {
      page.decodedFrames += 3;
      page.encodedFrames += 3;
      page.pulse();
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await collectSignals(seen);
    expect(seen.filter((signal) => signal.kind === 'webrtc-offer')).toHaveLength(0);
  });

  it('keeps H.264 when the link, not the encoder, is the limit', async () => {
    page.offer = BOTH_CODECS;
    const driver = createElectronCaptureDriver({ onFrame: () => {}, onSignal: () => {} });
    await driver.start({ sessionId: 's1', mediaSourceId: 'screen:1', ...OPTS, fps: 60 });
    await driver.requestWebRtcOffer('s1');
    await driver.setWebRtcAnswer('s1', 'answer');
    driver.confirmWebRtcVideo('s1');
    await new Promise((resolve) => setTimeout(resolve, 10));
    drainSignals();
    const seen: Array<{ kind: string; attempt?: number; sdp?: string }> = [];
    page.codec = 'video/H264';
    page.encodedFps = 8;
    page.targetBitrate = 800_000;
    for (let i = 0; i < 4; i += 1) {
      page.pulse();
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await collectSignals(seen);
    expect(seen.filter((signal) => signal.kind === 'webrtc-offer')).toHaveLength(0);
  });

  it('offers show-on-arrival playback only when the viewer asked for low latency', async () => {
    const others = 'v=0\r\na=extmap:4 urn:ietf:params:rtp-hdrext:sdes:mid\r\n';
    const playout = 'a=extmap:5 http://www.webrtc.org/experiments/rtp-hdrext/playout-delay\r\n';
    page.offer = `${others}${playout}a=rtcp-mux\r\n`;
    const driver = await started();
    const offered = async (lowLatency?: boolean) => {
      vm.runInContext('window.__drain()', page.context as vm.Context);
      await driver.requestWebRtcOffer('s1', undefined, lowLatency);
      const { signals } = vm.runInContext('window.__drain()', page.context as vm.Context);
      return signals.find((s: { kind: string }) => s.kind === 'webrtc-offer').sdp;
    };
    expect(await offered()).toBe(`${others}a=rtcp-mux\r\n`);
    expect(await offered(true)).toBe(page.offer);
    expect(await offered(false)).toBe(`${others}a=rtcp-mux\r\n`);
    page.offer = 'offer';
  });

  it('sends more pixels once the viewer asks for a larger picture of the same source', async () => {
    const driver = await started();
    await driver.requestWebRtcOffer('s1');
    await driver.updateOptions({ ...OPTS, maxWidth: 1328, maxHeight: 864 });
    await driver.switchSource('window:9', 1328, 864);
    await driver.updateOptions({ ...OPTS, maxWidth: 1328, maxHeight: 1936 });
    expect(sentSize()).toEqual({ width: 1014, height: 1486 });
    await driver.updateOptions({ ...OPTS, maxWidth: 640, maxHeight: 944 });
    expect(sentSize().height).toBe(938);
    expect(sentSize().width).toBe(640);
  });

  it('holds a portrait picture to the long side of the quality, not its landscape height', async () => {
    page.sourceSize = { width: 2160, height: 3840 };
    const driver = createElectronCaptureDriver({ onFrame: () => {}, onSignal: () => {} });
    const uhd = { ...OPTS, maxWidth: 3840, maxHeight: 2160 };
    await driver.start({ sessionId: 's1', mediaSourceId: 'window:9', ...uhd });
    const jpeg = vm.runInContext('window.__drain()', page.context as vm.Context).frame;
    expect({ width: jpeg.width, height: jpeg.height }).toEqual({ width: 2160, height: 3840 });
    await driver.requestWebRtcOffer('s1');
    expect(sentSize()).toEqual({ width: 2160, height: 3840 });
  });

  it('trades frame rate for clarity on a slow link, and gives it back when the link recovers', async () => {
    page.sourceSize = { width: 1014, height: 1486 };
    const driver = await started();
    await driver.requestWebRtcOffer('s1');
    await driver.updateOptions({ ...OPTS, fps: 30, maxWidth: 1328, maxHeight: 1936 });
    await driver.setWebRtcAnswer('s1', 'a=rtpmap:96 VP8/90000\r\n');
    expect(page.answer).toBe('a=rtpmap:96 VP8/90000\r\na=fmtp:96 x-google-start-bitrate=2000\r\n');
    const framerateAt = async (kbps: number) => {
      page.targetBitrate = kbps * 1000;
      page.pulse();
      await new Promise((resolve) => setTimeout(resolve, 5));
      return page.peers[0].params.encodings[0].maxFramerate;
    };
    expect(await framerateAt(500)).toBe(30);
    expect(await framerateAt(500)).toBe(5);
    expect(sentSize()).toEqual({ width: 1014, height: 1486 });
    expect(await framerateAt(700)).toBe(5);
    expect(await framerateAt(2000)).toBe(30);

    // A 4K stream still ramping up on a good link is not a slow link
    page.sourceSize = { width: 3840, height: 2160 };
    await driver.updateOptions({ ...OPTS, fps: 30, maxWidth: 3840, maxHeight: 2160 });
    expect(await framerateAt(2500)).toBe(30);
    expect(await framerateAt(2500)).toBe(30);
  });

  it('starts the video from the picture already on screen instead of waiting for the desktop to change', async () => {
    const driver = await started();
    await driver.requestWebRtcOffer('s1', undefined, false, 1);

    // 屏幕一直不动时采集源不出新帧：先拿眼下这幅画面顶上
    expect(page.addedTrack).toBe(page.primeTrack);

    // 顶上之后按节拍重画，编码器就绪后就有帧可编
    const before = page.encodedFrames;
    page.loop.fn();
    expect(page.encodedFrames).toBeGreaterThan(before);

    // 屏幕还是没动：不能换回桌面，否则又要等下一次重绘
    page.loop.fn();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(page.replacedWith).not.toBe(page.desktopTrack);

    // 采集源真的出了新帧：换回桌面轨道，画面从这一帧接着走
    page.decodedFrames += 1;
    page.loop.fn();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(page.replacedWith).toBe(page.desktopTrack);
  });

  it('keeps sending pictures until the viewer has seen the first video frame', async () => {
    const driver = await started();
    const drain = () => vm.runInContext('window.__drain()', page.context as vm.Context);
    const sendsPicture = async () => {
      drain();
      await driver.nudge('s1');
      return drain().frame !== null;
    };
    const connect = async () => {
      await driver.requestWebRtcOffer('s1');
      await driver.setWebRtcAnswer('s1', 'answer');
    };
    const pulseMode = () => {
      drain();
      page.pulse();
      return drain().signals.find((s: { kind: string }) => s.kind === 'pulse').mode;
    };

    await connect();
    expect(await sendsPicture()).toBe(true);
    expect(pulseMode()).toBe('jpeg');
    driver.confirmWebRtcVideo('old-session');
    expect(await sendsPicture()).toBe(true);
    driver.confirmWebRtcVideo('s1');
    expect(await sendsPicture()).toBe(false);
    expect(pulseMode()).toBe('webrtc');

    // A new attempt must not inherit the confirmation of the previous one
    await connect();
    expect(await sendsPicture()).toBe(true);
    driver.downgradeWebRtc('s1', 'connect-timeout');
    expect(await sendsPicture()).toBe(true);
  });

  it('stops the pictures on its own when a connected viewer never confirms', async () => {
    const driver = await started();
    await driver.requestWebRtcOffer('s1');
    await driver.setWebRtcAnswer('s1', 'answer');
    for (const fire of page.timeouts.values()) fire();
    vm.runInContext('window.__drain()', page.context as vm.Context);
    await driver.nudge('s1');
    expect(vm.runInContext('window.__drain()', page.context as vm.Context).frame).toBeNull();
  });

  it('offers H.265 ahead of H.264 and VP8, and demotes software AV1 behind VP8', async () => {
    page.offer = ALL_CODECS;
    page.av1EncodingInfo = { supported: true, powerEfficient: false, smooth: true };
    const driver = await started();
    drainSignals();
    await driver.requestWebRtcOffer('s1');
    const offer = drainSignals().find((signal) => signal.kind === 'webrtc-offer');
    // H.265 (49/50) -> H.264 (102/103) -> VP8 (96/97) -> software AV1 (45/46)
    expect(payloadsOf(offer?.sdp ?? '')).toEqual([
      '49',
      '50',
      '102',
      '103',
      '96',
      '97',
      '45',
      '46',
    ]);
  });

  it('offers AV1 first only when hardware AV1 encoding is probed as power-efficient', async () => {
    page.offer = ALL_CODECS;
    page.av1EncodingInfo = { supported: true, powerEfficient: true, smooth: true };
    const driver = await started();
    drainSignals();
    await driver.requestWebRtcOffer('s1');
    const offer = drainSignals().find((signal) => signal.kind === 'webrtc-offer');
    expect(payloadsOf(offer?.sdp ?? '')).toEqual([
      '45',
      '46',
      '49',
      '50',
      '102',
      '103',
      '96',
      '97',
    ]);
  });

  it('cascades down H.265 -> H.264 -> VP8 when each tier fails answer negotiation', async () => {
    page.offer = ALL_CODECS;
    const driver = await started();
    await driver.requestWebRtcOffer('s1');
    expect(payloadsOf(drainSignals().find((s) => s.kind === 'webrtc-offer')?.sdp ?? '')[0]).toBe(
      '49'
    );

    page.failAnswer = true;
    await driver.setWebRtcAnswer('s1', 'a=rtpmap:49 H265/90000\r\n');
    drainSignals();
    await driver.requestWebRtcOffer('s1', undefined, false, 1);
    expect(payloadsOf(drainSignals().find((s) => s.kind === 'webrtc-offer')?.sdp ?? '')[0]).toBe(
      '102'
    );

    await driver.setWebRtcAnswer('s1', 'a=rtpmap:102 H264/90000\r\n');
    drainSignals();
    await driver.requestWebRtcOffer('s1', undefined, false, 2);
    expect(payloadsOf(drainSignals().find((s) => s.kind === 'webrtc-offer')?.sdp ?? '')[0]).toBe(
      '96'
    );
  });

  it('drops AV1 immediately and renegotiates on H.265 when runtime falls back to software AV1', async () => {
    page.offer = ALL_CODECS;
    page.av1EncodingInfo = { supported: true, powerEfficient: true, smooth: true };
    const driver = await started();
    await driver.requestWebRtcOffer('s1');
    await driver.setWebRtcAnswer('s1', 'a=rtpmap:45 AV1/90000\r\n');
    driver.confirmWebRtcVideo('s1');
    await new Promise((resolve) => setTimeout(resolve, 10));
    drainSignals();

    const seen: Array<{ kind: string; attempt?: number; sdp?: string }> = [];
    page.codec = 'video/AV1';
    page.powerEfficientEncoder = false;
    page.pulse();
    await collectSignals(seen);
    const offers = seen.filter((signal) => signal.kind === 'webrtc-offer');
    expect(offers).toHaveLength(1);
    expect(payloadsOf(offers[0]?.sdp ?? '')[0]).toBe('49');
  });

  it('still offers a picture when the AV1 encoder probe never answers', async () => {
    page.offer = ALL_CODECS;
    let answerProbe: (info: unknown) => void = () => {};
    page.av1EncodingInfo = new Promise((resolve) => {
      answerProbe = resolve;
    }) as never;
    const driver = await started();
    // 采集页给探测留了上限；到点没有结果就当这台机器没有硬编 AV1
    for (const fire of page.timeouts.values()) fire();
    const outcome = await Promise.race([
      driver.requestWebRtcOffer('s1').then(() => 'offered' as const),
      new Promise((resolve) => setTimeout(() => resolve('blocked' as const), 200)),
    ]);
    expect(outcome).toBe('offered');
    const first = drainSignals().find((signal) => signal.kind === 'webrtc-offer');
    expect(payloadsOf(first?.sdp ?? '')[0]).toBe('49');
    expect(payloadsOf(first?.sdp ?? '').slice(-2)).toEqual(['45', '46']);

    // 探测慢到超时之后才回「有硬编」也不能把 AV1 拉回最前
    answerProbe({ supported: true, powerEfficient: true, smooth: true });
    await new Promise((resolve) => setTimeout(resolve, 10));
    drainSignals();
    await Promise.race([
      driver.requestWebRtcOffer('s1', undefined, false, 1),
      new Promise((resolve) => setTimeout(resolve, 200)),
    ]);
    const second = drainSignals().find((signal) => signal.kind === 'webrtc-offer');
    expect(payloadsOf(second?.sdp ?? '')[0]).toBe('49');
  });

  it('injects x-google-start-bitrate for H.264/H.265/AV1 and raises it at 4K', async () => {
    const driver = await started();
    await driver.requestWebRtcOffer('s1');
    const h264Answer = [
      'a=rtpmap:102 H264/90000',
      'a=fmtp:102 profile-level-id=42e01f;packetization-mode=1',
      'a=rtpmap:49 H265/90000',
      '',
    ].join('\r\n');
    await driver.setWebRtcAnswer('s1', h264Answer);
    expect(page.answer).toContain(
      'a=fmtp:102 x-google-start-bitrate=2000;profile-level-id=42e01f;packetization-mode=1'
    );
    expect(page.answer).toContain(
      'a=rtpmap:49 H265/90000\r\na=fmtp:49 x-google-start-bitrate=2000'
    );

    await driver.updateOptions({ ...OPTS, maxWidth: 3840, maxHeight: 2160, fps: 30 });
    await driver.requestWebRtcOffer('s1', undefined, false, 1);
    await driver.setWebRtcAnswer('s1', 'a=rtpmap:45 AV1/90000\r\n');
    expect(page.answer).toBe('a=rtpmap:45 AV1/90000\r\na=fmtp:45 x-google-start-bitrate=4000\r\n');
  });

  it('keeps the resolution when bandwidth is short, and budgets bitrate by pixels', async () => {
    const driver = await started();
    await driver.requestWebRtcOffer('s1');
    const bitrate = async (maxWidth: number, maxHeight: number, fps = OPTS.fps) => {
      await driver.updateOptions({ ...OPTS, maxWidth, maxHeight, fps });
      return page.peers[0].params.encodings[0].maxBitrate;
    };
    expect(await bitrate(1280, 800)).toBe(2_500_000);
    expect(await bitrate(1920, 1200)).toBe(5_000_000);
    expect(await bitrate(2560, 1600)).toBe(8_000_000);
    expect(await bitrate(3840, 2160)).toBe(25_000_000);
    expect(await bitrate(3840, 2160, 30)).toBe(28_750_000);
    expect(await bitrate(3840, 2160, 60)).toBe(33_750_000);
    expect(await bitrate(3840, 2160, 90)).toBe(42_500_000);
    expect(await bitrate(1328, 1936)).toBe(5_000_000);
    expect(page.peers[0].params.degradationPreference).toBe('maintain-resolution');
  });

  it('captures at up to 90 frames when the viewer asks for 90, on the device and in the encoder', async () => {
    const driver = await started();
    await driver.updateOptions({ ...OPTS, fps: 90 });
    expect(page.opened.at(-1)?.frameRate).toBe(90);
    await driver.requestWebRtcOffer('s1');
    expect(page.peers[0].params.encodings[0].maxFramerate).toBe(90);
  });

  it('raises the bitrate budget for 90 fps instead of squeezing the same bits into more frames', async () => {
    const driver = await started();
    await driver.requestWebRtcOffer('s1');
    await driver.updateOptions({ ...OPTS, fps: 90, maxWidth: 1920, maxHeight: 1200 });
    expect(page.peers[0].params.encodings[0].maxBitrate).toBe(8_500_000);
  });

  it('leaves no capture running when the session stops while the WebRTC track is being replaced', async () => {
    const driver = await started();
    await driver.requestWebRtcOffer('s1');
    let finishReplace = () => {};
    let replacing = false;
    page.peers[0].replaceTrack = () => {
      replacing = true;
      return new Promise<void>((resolve) => {
        finishReplace = resolve;
      });
    };
    const update = driver.switchSource('window:9', 1920, 1200);
    await vi.waitFor(() => expect(replacing).toBe(true));
    driver.stop();
    finishReplace();
    await expect(update).rejects.toThrow('stale-session');
    expect(live()).toEqual([]);
  });
});

describe('remote screen pictures sent through the relay', () => {
  const USER = { maxWidth: 3840, maxHeight: 2160, fps: 60, quality: 94 };
  const SAVER = REMOTE_SCREEN_RELAY_LIMIT;
  const HIGH = raiseRelayLimit(SAVER, { fps: 60, maxWidth: 3840, maxHeight: 2160 });
  let content = 0;
  let frameBytes = 0;

  beforeEach(() => {
    page.userData ||= mkdtempSync(path.join(tmpdir(), 'enso-capture-page-'));
    page.opened = [];
    page.peers = [];
    page.sourceSize = { width: 3840, height: 2160 };
    page.now = 1_000_000;
    content = 0;
    frameBytes = 100_000;
    page.jpeg = () => String(content).padStart((frameBytes / 3) * 4, '0');
  });
  afterEach(() => {
    page.now = null;
    page.jpeg = () => 'AAAA';
  });

  interface Sent {
    at: number;
    seq: number;
    bytes: number;
    width: number;
    height: number;
  }

  async function open(relayLimit?: RemoteScreenRelayLimit, extra?: { fps?: number }) {
    const driver = createElectronCaptureDriver({ onFrame: () => {}, onSignal: () => {} });
    const sent: Sent[] = [];
    const collect = () => {
      const { frame } = vm.runInContext('window.__drain()', page.context as vm.Context);
      if (!frame) return null;
      const { seq, width, height, data } = frame;
      sent.push({ at: page.now ?? 0, seq, width, height, bytes: (data.length / 4) * 3 });
      return sent.at(-1) as Sent;
    };
    /** 往前走一段时间；ackMs 为手机多久后回确认，null 为不回；moving 为 false 时画面不变 */
    const run = (
      ms: number,
      ackMs: number | ((frame: Sent) => number) | null,
      moving: boolean | (() => void) = true
    ) => {
      const until = (page.now ?? 0) + ms;
      const acks: Array<{ at: number; seq: number }> = [];
      const note = (frame: Sent | null) => {
        if (frame && ackMs !== null) {
          const wait = typeof ackMs === 'function' ? ackMs(frame) : ackMs;
          acks.push({ at: frame.at + wait, seq: frame.seq });
        }
      };
      note(sent.at(-1) ?? null);
      const from = sent.length;
      let nextLoop = (page.now ?? 0) + page.loop.ms;
      for (;;) {
        const ack = acks[0]?.at ?? Number.POSITIVE_INFINITY;
        const at = Math.min(ack, nextLoop);
        if (at > until) break;
        page.now = at;
        if (typeof moving === 'function') moving();
        else if (moving) content += 1;
        if (ack <= nextLoop) {
          driver.ack('s1', acks.shift()?.seq ?? 0);
        } else {
          nextLoop += page.loop.ms;
          page.loop.fn();
        }
        note(collect());
      }
      page.now = until;
      return sent.slice(from);
    };
    await driver.start({
      sessionId: 's1',
      mediaSourceId: 'screen:1',
      ...USER,
      ...extra,
      ...(relayLimit ? { relayLimit } : {}),
    });
    collect();
    return { driver, sent, run, collect };
  }
  const mbps = (frames: Sent[], ms: number) =>
    (frames.reduce((sum, f) => sum + f.bytes, 0) * 8) / 1000 / ms;

  it('sends at most 1080p and 10 frames a second by default, whatever the viewer chose', async () => {
    const { sent, run } = await open(SAVER);
    expect(sent).toHaveLength(1);
    expect({ width: sent[0].width, height: sent[0].height }).toEqual({ width: 1920, height: 1080 });
    frameBytes = 3_000;
    expect(run(10_000, 50).length).toBeLessThanOrEqual(100);
    expect(run(10_000, 50).length).toBeGreaterThan(90);
  });

  it('keeps a moving screen at 4 Mbps on average, and at 8 once the viewer asked for more', async () => {
    for (const [limit, expected] of [
      [SAVER, 4],
      [HIGH, 8],
    ] as const) {
      const { run } = await open(limit);
      const frames = run(60_000, 50);
      expect(mbps(frames, 60_000)).toBeLessThanOrEqual(expected * 1.05);
      expect(mbps(frames, 60_000)).toBeGreaterThan(expected * 0.85);
    }
  });

  it('lets a pause pay for about one second of burst, then settles back', async () => {
    const { run } = await open(SAVER);
    run(30_000, 50);
    run(10_000, 50, false);
    const burst = mbps(run(2_000, 50), 2_000);
    expect(burst).toBeGreaterThan(4.8);
    expect(burst).toBeLessThanOrEqual((4 * 3) / 2 + 0.4);
    expect(mbps(run(20_000, 50), 20_000)).toBeLessThanOrEqual(4.3);
  });

  it('sends nothing while the screen is still, then sends the next change at once', async () => {
    const { run } = await open(SAVER);
    run(1_000, 50, false);
    expect(run(60_000, 50, false)).toEqual([]);
    content += 1;
    expect(run(200, 50, false)).toHaveLength(1);
  });

  it('still sends an unchanged picture until the phone confirms it', async () => {
    const { run } = await open(SAVER);
    expect(run(10_000, null, false).map((f) => f.at)).toEqual([1_004_000, 1_008_000]);
  });

  it('sends an unchanged picture after a switch, a refresh or a quality change', async () => {
    const { driver, run, collect } = await open(SAVER);
    const settled = () => expect(run(10_000, 50, false).length).toBeLessThanOrEqual(1);
    settled();
    await driver.nudge('s1');
    expect(collect()).not.toBeNull();
    settled();
    await driver.switchSource('window:9', 1920, 1200);
    expect(collect()).not.toBeNull();
    settled();
    await driver.updateOptions({ ...USER, quality: 68, relayLimit: SAVER });
    expect(collect()).not.toBeNull();
    settled();
  });

  it('does not take a refresh for proof that the phone has the picture', async () => {
    const { driver, run, collect } = await open(SAVER);
    await driver.nudge('s1');
    expect(collect()).not.toBeNull();
    driver.ack('s1', 1);
    expect(run(4_100, null, false)).toHaveLength(1);
  });

  it('sends about one frame every 4 seconds when the phone stops confirming', async () => {
    const { run } = await open(SAVER);
    const at = run(20_000, null).map((f) => f.at);
    expect(at.length).toBeGreaterThanOrEqual(4);
    for (let n = 1; n < at.length; n++) expect(at[n] - at[n - 1]).toBeGreaterThanOrEqual(4_000);
  });

  it('does not let a burst of quality changes run past the budget', async () => {
    const { driver, sent, run, collect } = await open(SAVER);
    frameBytes = 600_000;
    run(5_000, 50);
    const from = sent.length;
    for (let n = 0; n < 40; n++) {
      await driver.updateOptions({ ...USER, relayLimit: SAVER });
      collect();
      run(250, 50);
    }
    expect(mbps(sent.slice(from), 10_000)).toBeLessThanOrEqual(4.8);
  });

  it('holds one frame to what the link can move before the next is due', async () => {
    page.jpeg = (quality) => '0'.repeat(Math.round((5_000_000 * quality) / 3) * 4);
    const { sent } = await open(HIGH);
    expect(sent[0].bytes).toBeLessThanOrEqual(2_000_000);
    expect(sent[0].bytes).toBeGreaterThan(1_000_000);
  });

  it('gives the viewer their own choice back on a direct link, and limits again on the relay', async () => {
    const { driver, sent, run, collect } = await open(SAVER);
    run(1_000, 5);
    await driver.updateOptions(USER);
    expect(collect()).toMatchObject({ width: 3840, height: 2160 });
    expect(run(2_000, 5).length).toBeGreaterThan(100);
    await driver.updateOptions({ ...USER, relayLimit: SAVER });
    collect();
    const relayed = run(10_000, 5);
    expect(relayed.length).toBeLessThanOrEqual(65);
    expect(Math.max(...relayed.map((f) => f.width))).toBeLessThanOrEqual(1920);
    run(2_000, 5, false);
    expect(sent.at(-1)).toMatchObject({ width: 1920, height: 1080 });
  });

  /** 文字页面：kb 为 1080p、82% 时一帧的大小；质量和像素越低越小 */
  const textPage = (kb: number) => {
    page.jpeg = (quality, size) => {
      const pixels = (size.width * size.height) / (1920 * 1080);
      const bytes = kb * 1000 * (0.25 + (0.75 * quality) / 0.82) * pixels;
      return String(content).padStart(Math.round(bytes / 3) * 4, '0');
    };
  };

  it.each([
    [SAVER, 160],
    [SAVER, 285],
    [SAVER, 650],
    [HIGH, 285],
  ])('scrolls text at 5 frames a second or more within the budget (%#)', async (limit, kb) => {
    textPage(kb);
    const { run } = await open(limit);
    run(3_000, 110);
    const frames = run(20_000, 110);
    expect(frames.length / 20).toBeGreaterThanOrEqual(5);
    expect(mbps(frames, 20_000)).toBeLessThanOrEqual((limit.kbps / 1000) * 1.05);
  });

  it('gives up JPEG quality before resolution', async () => {
    textPage(130);
    const { run } = await open(SAVER);
    expect(new Set(run(5_000, 110).map((f) => f.width))).toEqual(new Set([1920]));
    textPage(650);
    expect(run(5_000, 110).at(-1)?.width).toBeLessThan(1920);
  });

  it('follows a scroll with one full picture as soon as it stops, then goes quiet', async () => {
    textPage(250);
    const { run } = await open(SAVER);
    const last = run(5_000, 110).at(-1) as Sent;
    expect(last.bytes).toBeLessThan(150_000);
    const after = run(1_500, 110, false);
    expect(after.at(-1)?.width).toBe(1920);
    expect(after.at(-1)?.bytes).toBeGreaterThan(245_000);
    expect(run(60_000, 110, false)).toEqual([]);
  });

  it('sends a single change on a still screen in full', async () => {
    textPage(250);
    const { run } = await open(SAVER);
    run(3_000, 110, false);
    content += 1;
    const [frame, ...more] = run(2_000, 110, false);
    expect(frame.bytes).toBeGreaterThan(245_000);
    expect(more).toEqual([]);
  });

  /** 带宽有限的链路：帧排队传完，再加往返 */
  const link = (kbps: number) => {
    let free = 0;
    return (frame: Sent) => {
      free = Math.max(free, frame.at) + (frame.bytes * 8) / kbps;
      return free - frame.at + 95;
    };
  };

  it.each([
    ['a blinking caret', 530, 200],
    ['a blinking caret on a dense page', 530, 300],
    ['a clock', 1_000, 450],
  ])('keeps the picture sharp around %s', async (_name, every, kb) => {
    textPage(kb);
    const { run } = await open(SAVER);
    const from = page.now ?? 0;
    const frames = run(30_000, link(4_000), () => {
      content = Math.floor(((page.now ?? 0) - from) / every);
    });
    expect(frames.length).toBeGreaterThan(10);
    expect(frames.filter((f) => f.width < 1920 || f.bytes < kb * 990)).toEqual([]);
  });

  it('stops resending a still picture that takes longer than 4 seconds to arrive', async () => {
    textPage(300);
    const { run } = await open(SAVER);
    expect(run(120_000, link(500), false).length).toBeLessThanOrEqual(1);
  });

  it('starts sharp when a still direct picture moves to the relay', async () => {
    textPage(300);
    const { driver, run, sent, collect } = await open();
    run(1_000, 5, false);
    await driver.updateOptions({ ...USER, relayLimit: SAVER });
    collect();
    run(2_000, 110, false);
    expect(sent.filter((f) => f.at > 1_000_900 && f.width < 1920)).toEqual([]);
  });

  it('waits for the phone on a slow link instead of stacking frames up', async () => {
    textPage(250);
    const { run } = await open(SAVER);
    run(3_000, 700);
    const at = run(20_000, 700).map((f) => f.at);
    for (let n = 1; n < at.length; n++) expect(at[n] - at[n - 1]).toBeGreaterThanOrEqual(700);
  });

  it('sends pictures faster than 60 a second on a fast direct link when 90 is chosen', async () => {
    const { run } = await open(undefined, { fps: 90 });
    expect(run(1_000, 3).length).toBeGreaterThan(75);
  });

  it('does not lower a moving picture on a direct link', async () => {
    textPage(650);
    const { run } = await open();
    expect(run(2_000, 5).every((f) => f.width === 3840 && f.bytes > 2_000_000)).toBe(true);
  });

  it("leaves WebRTC at the viewer's choice while the tunnel is on the relay", async () => {
    const { driver, run } = await open(SAVER);
    await driver.requestWebRtcOffer('s1');
    await driver.setWebRtcAnswer('s1', 'sdp');
    await driver.updateOptions({ ...USER, relayLimit: SAVER });
    expect(page.peers[0].params.encodings[0]).toMatchObject({
      maxFramerate: 60,
      scaleResolutionDownTo: { maxWidth: 3840, maxHeight: 2160 },
    });
    // 视频还没在手机上出来，JPEG 接着发，仍按中继额度
    const bridging = run(20_000, 50);
    expect(bridging.length).toBeGreaterThan(0);
    expect(mbps(bridging, 20_000)).toBeLessThanOrEqual(4.2);
    driver.confirmWebRtcVideo('s1');
    expect(run(1_000, 50)).toEqual([]);
    driver.downgradeWebRtc('s1');
    const again = run(20_000, 50);
    expect(again.length).toBeGreaterThan(0);
    expect(mbps(again, 20_000)).toBeLessThanOrEqual(4.3);
  });

  it('keeps sending as before for a phone that does not say which way it is connected', async () => {
    const { sent, run } = await open();
    expect(sent[0]).toMatchObject({ width: 3840, height: 2160 });
    frameBytes = 900_000;
    expect(run(2_000, 5, false).length).toBeGreaterThan(100);
    run(100, 5);
    expect(run(6_100, null)).toHaveLength(5);
  });
});
