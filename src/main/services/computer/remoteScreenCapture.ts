import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  REMOTE_SCREEN_LIMITS,
  type RemoteScreenIceServer,
  type RemoteScreenStreamOptions,
} from '@shared/computer/remoteScreen';
import { SCREEN_STUN_SERVERS } from '@shared/pair/stunServers';
import { app, BrowserWindow, desktopCapturer, session, type WebContents } from 'electron';
import type { VideoPath } from './remoteScreenVideoLog';

const PARTITION = 'remote-screen-capture';
const IDLE_DESTROY_MS = 15_000;
const ACK_TIMEOUT_MS = 1_500;
/** 中继慢，放行太早旧帧会越积越多 */
const RELAY_ACK_TIMEOUT_MS = 4_000;
const RELAY_BURST_MS = 1_000;
/** 画面停这么久才补清晰的一帧 */
const MOTION_SETTLE_MS = 300;
const MOTION_PROBE_MS = 80;
const MOTION_MAX_FPS = 10;
/** 按 4 Mbps 刚好 4 秒传完，和放行时间一致 */
const RELAY_MAX_FRAME_BYTES = 2_000_000;
/** 没报首帧的观看端（旧页面）到点也停 JPEG；要长过手机端 8 秒的连接超时 */
const VIDEO_CONFIRM_MS = 10_000;
/** 硬编 AV1 探测卡住时不能把整条视频链堵住：到点当成没有硬编 */
const AV1_PROBE_TIMEOUT_MS = 1_000;

export interface CaptureFramePayload {
  sessionId: string;
  seq: number;
  data: string;
  width: number;
  height: number;
  ts: number;
}

/** attempt 是要 offer 时给的序号，旧连接迟到的消息靠它分辨 */
export type CaptureSignalPayload =
  | { kind: 'webrtc-offer'; sessionId: string; attempt?: number; sdp: string }
  | {
      kind: 'webrtc-ice';
      sessionId: string;
      attempt?: number;
      candidate: string;
      sdpMid: string | null;
      sdpMLineIndex: number | null;
    }
  | { kind: 'webrtc-connected'; sessionId: string }
  | { kind: 'webrtc-state'; sessionId: string; attempt?: number; ice: string }
  | { kind: 'webrtc-path'; sessionId: string; attempt?: number; path?: VideoPath }
  | { kind: 'webrtc-downgrade'; sessionId: string; attempt?: number; reason: string }
  | { kind: 'audio-offer'; sessionId: string; sdp: string }
  | {
      kind: 'audio-ice';
      sessionId: string;
      candidate: string;
      sdpMid: string | null;
      sdpMLineIndex: number | null;
    }
  | { kind: 'audio-stopped'; sessionId: string; reason: string }
  | { kind: 'stream-ended'; sessionId: string; reason: string }
  | {
      kind: 'pulse';
      sessionId: string;
      mode: 'jpeg' | 'webrtc';
      jpegSeq: number;
      videoFrames: number;
      ts: number;
    }
  | { kind: 'error'; sessionId: string; code: string; message: string };

export interface CaptureDriverCallbacks {
  onFrame(frame: CaptureFramePayload): void;
  onSignal(signal: CaptureSignalPayload): void;
}

export interface CaptureStartParams extends RemoteScreenStreamOptions {
  sessionId: string;
  mediaSourceId: string;
}

export interface CaptureDriver {
  start(params: CaptureStartParams): Promise<void>;
  switchSource(mediaSourceId: string, maxWidth: number, maxHeight: number): Promise<void>;
  updateOptions(params: RemoteScreenStreamOptions): Promise<void>;
  ack(sessionId: string, seq: number): void;
  nudge(sessionId: string): Promise<void>;
  requestWebRtcOffer(
    sessionId: string,
    iceServers?: RemoteScreenIceServer[],
    lowLatency?: boolean,
    attempt?: number,
    audio?: boolean
  ): Promise<void>;
  setWebRtcAnswer(sessionId: string, sdp: string): Promise<void>;
  addWebRtcIce(
    sessionId: string,
    candidate: string,
    sdpMid?: string | null,
    sdpMLineIndex?: number | null
  ): Promise<void>;
  /** 观看端看到了视频首帧，此后不必再发 JPEG */
  confirmWebRtcVideo(sessionId: string): void;
  downgradeWebRtc(sessionId: string, reason?: string): void;
  /** 启动卡死时放弃这次启动：销毁捕获窗口，让下一次重试从干净状态重建 */
  cancelStart?(): void;
  /** 与 Native 视频并行的独立 Opus 音频通道，不影响主视频连接 */
  requestAudioOffer?(sessionId: string, iceServers?: RemoteScreenIceServer[]): Promise<void>;
  setAudioAnswer?(sessionId: string, sdp: string): Promise<void>;
  addAudioIce?(
    sessionId: string,
    candidate: string,
    sdpMid?: string | null,
    sdpMLineIndex?: number | null
  ): Promise<void>;
  stopAudio?(sessionId: string): void;
  stop(): void;
  dispose(): void;
}

function captureHtml(): string {
  return `<!doctype html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; media-src blob: mediastream:; connect-src *">
</head><body>
<video id="v" autoplay muted playsinline></video>
<canvas id="c"></canvas>
<canvas id="p"></canvas>
<script>
(() => {
  const video = document.getElementById('v');
  const canvas = document.getElementById('c');
  const primeCanvas = document.getElementById('p');
  const ctx = canvas.getContext('2d', { alpha: false });

  let sessionId = null;
  let currentMediaSourceId = null;
  let stream = null;
  let audioStream = null;
  let audioPc = null;
  let standaloneAudioStream = null;
  let audioOfferSeq = 0;
  let pc = null;
  let attempt = 0;
  let videoSender = null;
  let lastAudio = false;
  /**
   * 顶住首帧用：屏幕不动时采集源不出新帧，视频通道连上了也没有画面可发，
   * 用户只能先看 JPEG，等到桌面下一次重绘（桌面时钟常常要一秒）才切过去。
   */
  let primeStream = null;
  let primeTrack = null;
  /** 顶帧不是一帧：按节拍重画，编码器什么时候就绪都能拿到帧 */
  const PRIME_FPS = 10;
  const PRIME_DRAW_MS = 50;
  let primeLastAt = -Infinity;
  /** 发送端上现在是不是顶帧轨道 */
  let primeAttached = false;
  /** 换上顶帧那一刻已经解码的帧数：它涨了才说明桌面真的变了 */
  let primedFrames = 0;
  let disconnectTimer = null;
  let loopTimer = null;
  let pulseTimer = null;
  let webrtcConnected = false;
  let videoShown = false;
  let confirmTimer = null;
  let slowLink = false;
  let slowSamples = 0;
  /** 编码优先级：硬件 AV1（探测通过时）→ H.265 → H.264 → VP8；协商失败或编码跟不上时逐级放弃 */
  let av1Hardware = false;
  let av1Probe = null;
  let droppedCodecs = new Set();
  let offeredCodec = null;
  let activeCodec = null;
  let codecSlowSamples = 0;
  let encodedFrames = null;
  let encodedAt = 0;
  /** 上一次采样时采集源已经解出来的帧数：只有编码器把桌面给的帧丢掉才算编码慢 */
  let producedFrames = 0;
  let connectedAt = 0;
  let lastIceServers = null;
  let lastLowLatency = false;
  let senderTail = Promise.resolve();
  let seq = 0;
  let lastSentSeq = 0;
  let lastAckSeq = 0;
  let lastSentAt = 0;
  let opts = { maxWidth: 1920, maxHeight: 1200, fps: 15, quality: 0.82 };
  /** 只在手机说画面走中继时有值；只管 JPEG，WebRTC 一律按 opts */
  let relay = null;
  /** 已发字节按中继码率折算，付清到什么时刻 */
  let relayPaidUntil = 0;
  let lastSentUrl = '';
  /** 手机真正确认过的序号；lastAckSeq 会被 nudge 直接推前，不能当作已收到 */
  let confirmedSeq = 0;
  /** 眼下这幅画面第一次发出时的序号；重发的也算同一幅，确认其中任何一帧就够 */
  let pictureSeq = 0;
  /** 中继上画面在动时逐级降：[JPEG 质量上限, 尺寸比例]，先降质量再降尺寸 */
  const MOTION_STEPS = [
    [1, 1], [0.7, 1], [0.55, 1], [0.4, 1],
    [0.4, 0.8], [0.4, 0.65], [0.35, 0.5], [0.35, 0.4], [0.3, 0.3],
  ];
  let motionStep = 0;
  /** 上一帧用的级别；moving 表示发出那帧之后画面还没停稳 */
  let sentStep = 0;
  let moving = false;
  /** 清晰帧之后看到的第一次变化，用来分辨是变一下还是一直在动 */
  let probe = null;
  let latestFrame = null;
  let signals = [];
  let notifyTick = 0;

  function notifyHost() {
    document.title = 'evt:' + (++notifyTick);
  }

  function pushSignal(sig) {
    signals.push(sig);
    notifyHost();
  }

  function clearDisconnectTimer() {
    if (disconnectTimer) {
      clearTimeout(disconnectTimer);
      disconnectTimer = null;
    }
  }

  /** 连上不等于看得到：首帧到手机之前 JPEG 要接着发，否则画面会停住 */
  function jpegPaused() {
    return webrtcConnected && videoShown;
  }

  /** 把眼下这幅画面做成一路持续出帧的轨道，顶上视频首帧 */
  function primePicture() {
    if (video.readyState < 2 || !video.videoWidth || !video.videoHeight) return false;
    const width = video.videoWidth;
    const height = video.videoHeight;
    if (primeCanvas.width !== width || primeCanvas.height !== height) {
      primeCanvas.width = width;
      primeCanvas.height = height;
    }
    primeCanvas.getContext('2d', { alpha: false }).drawImage(video, 0, 0, width, height);
    if (!primeTrack) {
      try {
        primeStream = primeCanvas.captureStream(PRIME_FPS);
      } catch {
        primeStream = null;
      }
      // 这条轨道不要设 contentHint='detail'：屏幕共享编码模式会把画布的首帧整帧丢掉
      primeTrack = primeStream ? primeStream.getVideoTracks()[0] || null : null;
    }
    primeLastAt = -Infinity;
    primedFrames = decodedFrames();
    return Boolean(primeTrack);
  }

  /** 按节拍重画同一幅画面；对方看到视频之前一直补，屏幕不动也不会断粮 */
  function keepPrimed(now) {
    if (!primeAttached || !primeTrack || videoShown) return;
    if (now - primeLastAt < PRIME_DRAW_MS) return;
    if (!primeCanvas.width || !primeCanvas.height) return;
    primeLastAt = now;
    try {
      primeCanvas
        .getContext('2d', { alpha: false })
        .drawImage(video, 0, 0, primeCanvas.width, primeCanvas.height);
    } catch {}
  }

  /** 只丢引用，不停轨道：这一拍刚换回桌面，下一拍不能再把顶帧换回去 */
  function dropPrime() {
    primeTrack = null;
    primeStream = null;
    primeLastAt = -Infinity;
    primeAttached = false;
  }

  function releasePrime() {
    const track = primeTrack;
    dropPrime();
    if (track) {
      try {
        track.stop();
      } catch {}
    }
  }

  /** 播放质量里的总帧数；元素播放 MediaStream 时会重复呈现同一帧，只有真的解码新帧它才涨 */
  function decodedFrames() {
    const quality = video.getVideoPlaybackQuality ? video.getVideoPlaybackQuality() : null;
    return quality && quality.totalVideoFrames ? quality.totalVideoFrames : 0;
  }

  /** 采集源真出了新帧：换回桌面轨道，画面从这一帧接着走 */
  function swapToDesktop() {
    if (!primeAttached || !primeTrack || !videoSender || !stream) return;
    if (decodedFrames() <= primedFrames) return;
    const track = stream.getVideoTracks()[0];
    if (!track) return;
    const primed = primeTrack;
    dropPrime();
    Promise.resolve(videoSender.replaceTrack(track))
      .catch(() => undefined)
      .then(() => {
        try {
          primed.stop();
        } catch {}
      });
  }

  function closeAudioPeer(emitStopped, reason) {
    const hadAudio = Boolean(audioPc || standaloneAudioStream);
    if (audioPc) {
      try {
        audioPc.onicecandidate = null;
        audioPc.oniceconnectionstatechange = null;
        audioPc.onconnectionstatechange = null;
      } catch {}
      try { audioPc.close(); } catch {}
      audioPc = null;
    }
    if (standaloneAudioStream) {
      for (const track of standaloneAudioStream.getTracks()) {
        try { track.stop(); } catch {}
      }
      standaloneAudioStream = null;
    }
    if (emitStopped && hadAudio && sessionId) {
      pushSignal({ kind: 'audio-stopped', sessionId, reason: reason || 'stopped' });
    }
  }

  function closePeer(emitDowngrade, reason) {
    clearDisconnectTimer();
    clearTimeout(confirmTimer);
    videoShown = false;
    releasePrime();
    const hadPeer = Boolean(pc);
    if (pc) {
      try { pc.onicecandidate = null; pc.oniceconnectionstatechange = null; pc.onconnectionstatechange = null; } catch {}
      try { pc.close(); } catch {}
    }
    if (audioStream) {
      for (const track of audioStream.getTracks()) {
        try { track.stop(); } catch {}
      }
      audioStream = null;
    }
    pc = null;
    videoSender = null;
    slowLink = false;
    slowSamples = 0;
    codecSlowSamples = 0;
    encodedFrames = null;
    encodedAt = 0;
    producedFrames = decodedFrames();
    offeredCodec = null;
    activeCodec = null;
    const wasConnected = webrtcConnected;
    webrtcConnected = false;
    if (emitDowngrade && (hadPeer || wasConnected) && sessionId) {
      pushSignal({ kind: 'webrtc-downgrade', sessionId, attempt, reason: reason || 'ice-disconnected' });
      // Immediately emit a fresh JPEG frame so the viewer sees zero black gap
      captureJpeg(true);
    }
  }

  function stopPulse() {
    if (pulseTimer) {
      clearInterval(pulseTimer);
      pulseTimer = null;
    }
  }

  function startPulse() {
    stopPulse();
    pulseTimer = setInterval(() => {
      if (!sessionId || !stream) return;
      void watchBandwidth();
      void watchCodec();
      const videoFrames = video.getVideoPlaybackQuality
        ? video.getVideoPlaybackQuality().totalVideoFrames
        : seq;
      pushSignal({
        kind: 'pulse',
        sessionId,
        mode: jpegPaused() ? 'webrtc' : 'jpeg',
        jpegSeq: seq,
        videoFrames,
        ts: Date.now(),
      });
    }, 1500);
  }

  function normalizeCodecName(name) {
    const upper = (name || '').toUpperCase();
    return upper === 'HEVC' ? 'H265' : upper;
  }

  function isManagedCodec(name) {
    return name === 'AV1' || name === 'H265' || name === 'H264';
  }

  /** 仅当系统明确报告支持高能效（硬件）AV1 编码时才优先尝试 AV1，避免 4K 落入软编掉帧 */
  function probeAv1Hardware() {
    if (av1Probe) return av1Probe;
    const mc = typeof navigator !== 'undefined' ? navigator.mediaCapabilities : null;
    if (!mc || typeof mc.encodingInfo !== 'function') {
      av1Probe = Promise.resolve(false);
      return av1Probe;
    }
    // 探测是异步的，报价要等它；但它不响应时不能一直等，到点就当没有硬编，
    // 迟到的结果也不再改判，免得同一场里 AV1 又被拉回最前
    av1Probe = new Promise((resolve) => {
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        av1Hardware = value;
        resolve(value);
      };
      const timer = setTimeout(() => finish(false), ${AV1_PROBE_TIMEOUT_MS});
      Promise.resolve()
        .then(() =>
          mc.encodingInfo({
            type: 'webrtc',
            video: {
              contentType: 'video/AV1',
              width: 3840,
              height: 2160,
              bitrate: 25_000_000,
              framerate: 30,
            },
          })
        )
        .then((info) =>
          finish(Boolean(info && info.supported && info.powerEfficient && info.smooth !== false))
        )
        .catch(() => finish(false))
        .then(() => clearTimeout(timer));
    });
    return av1Probe;
  }

  function codecPreferenceOrder() {
    const base = av1Hardware ? ['AV1', 'H265', 'H264'] : ['H265', 'H264'];
    return base.filter((codec) => !droppedCodecs.has(codec));
  }

  function codecDemoteOrder() {
    const demoted = [];
    if (!av1Hardware) demoted.push('AV1');
    for (const codec of droppedCodecs) {
      if (demoted.indexOf(codec) < 0) demoted.push(codec);
    }
    return demoted;
  }

  /**
   * 调整 m=video 里的编码顺序：preferred 按序排最前，demoted 垫底（含各自配对的 rtx）。
   * 不删任何编码，对端不支持排在前面的会自动往下选；若顺序本就一致则原样返回。
   */
  function orderVideoCodecs(sdp, preferred, demoted) {
    const lines = sdp.split('\\r\\n');
    let videoLine = -1;
    const nameOf = {};
    const rtxOf = {};
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (line.indexOf('m=video ') === 0) videoLine = i;
      if (line.indexOf('a=rtpmap:') === 0) {
        const rest = line.slice(9).split(' ');
        if (rest.length >= 2) nameOf[rest[0]] = normalizeCodecName(rest[1].split('/')[0]);
      } else if (line.indexOf('a=fmtp:') === 0) {
        const rest = line.slice(7).split(' ');
        const apt = /apt=(\\d+)/.exec(rest.slice(1).join(' '));
        if (rest.length >= 2 && apt) rtxOf[rest[0]] = apt[1];
      }
    }
    if (videoLine < 0) return sdp;
    const parts = lines[videoLine].split(' ');
    const head = parts.slice(0, 3);
    const payloads = parts.slice(3);
    const codecOf = (pt) => {
      const name = nameOf[pt];
      if (name === 'RTX' && rtxOf[pt]) return nameOf[rtxOf[pt]] || 'RTX';
      return name || '';
    };
    const taken = new Set();
    const take = (codec) => {
      const out = [];
      for (const pt of payloads) {
        if (!taken.has(pt) && codecOf(pt) === codec) {
          taken.add(pt);
          out.push(pt);
        }
      }
      return out;
    };
    const front = [];
    for (const codec of preferred) {
      for (const pt of take(codec)) front.push(pt);
    }
    const back = [];
    for (const codec of demoted) {
      for (const pt of take(codec)) back.push(pt);
    }
    const middle = payloads.filter((pt) => !taken.has(pt));
    const ordered = front.concat(middle, back);
    if (ordered.every((pt, i) => pt === payloads[i])) return sdp;
    lines[videoLine] = head.concat(ordered).join(' ');
    return lines.join('\\r\\n');
  }

  /** 读取 SDP 中排在最前的视频编码名；若没有 m=video 行则退回第一条视频 rtpmap */
  function firstVideoCodec(sdp) {
    if (!sdp) return null;
    const lines = sdp.split('\\r\\n');
    let videoLine = -1;
    const nameOf = {};
    let firstMapped = null;
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (line.indexOf('m=video ') === 0) videoLine = i;
      if (line.indexOf('a=rtpmap:') !== 0) continue;
      const rest = line.slice(9).split(' ');
      if (rest.length < 2) continue;
      const name = normalizeCodecName(rest[1].split('/')[0]);
      nameOf[rest[0]] = name;
      if (!firstMapped && name !== 'RTX' && name !== 'RED' && name !== 'ULPFEC') firstMapped = name;
    }
    if (videoLine >= 0) {
      const payloads = lines[videoLine].split(' ').slice(3);
      for (const pt of payloads) {
        const name = nameOf[pt];
        if (name && name !== 'RTX' && name !== 'RED' && name !== 'ULPFEC') return name;
      }
    }
    return firstMapped;
  }

  /** 某级编码走不通：本场剩余时间降到下一级编码，避免反复重连 */
  function dropCodec(name) {
    const norm = normalizeCodecName(name);
    if (isManagedCodec(norm)) droppedCodecs.add(norm);
    codecSlowSamples = 0;
  }

  function renegotiateCodec() {
    if (!sessionId || !stream) return;
    // 新报价会先关掉旧连接，中间用 JPEG 顶住，观看端收到报价后换下一级编码重连
    void window.__requestOffer(
      sessionId,
      lastIceServers,
      lastLowLatency,
      attempt + 1,
      lastAudio,
    )
      .then(() => captureJpeg(true))
      .catch(() => {});
  }

  /** 优先编码（AV1 / H.265 / H.264）谈成了却编码跟不上，或 AV1 实际落成软编：降到下一级编码重谈 */
  async function watchCodec() {
    const sender = videoSender;
    if (!webrtcConnected || !videoShown || !sender) return;
    let out = null;
    const codecs = new Map();
    try {
      (await sender.getStats()).forEach((entry) => {
        if (entry.type === 'outbound-rtp') out = entry;
        if (entry.type === 'codec') codecs.set(entry.id, entry.mimeType || '');
      });
    } catch {}
    if (sender !== videoSender || !out) return;
    const active = normalizeCodecName((codecs.get(out.codecId) || '').replace(/^video\\//i, ''));
    if (active) activeCodec = active;
    if (!isManagedCodec(active) || droppedCodecs.has(active)) return;
    // AV1 只在真硬件编码时保留：运行时落成软件编码立刻降级到 H.265 / H.264
    if (active === 'AV1' && out.powerEfficientEncoder === false) {
      dropCodec('AV1');
      renegotiateCodec();
      return;
    }
    const frames = typeof out.framesEncoded === 'number' ? out.framesEncoded : null;
    const at = Date.now();
    const fps =
      typeof out.framesPerSecond === 'number'
        ? out.framesPerSecond
        : frames === null || encodedFrames === null || at <= encodedAt
          ? null
          : ((frames - encodedFrames) * 1000) / (at - encodedAt);
    const produced = decodedFrames();
    const producedSince = Math.max(0, produced - producedFrames);
    producedFrames = produced;
    const encodedSince =
      frames === null || encodedFrames === null || frames < encodedFrames
        ? null
        : frames - encodedFrames;
    encodedFrames = frames;
    encodedAt = at;
    // 链路不够交给降帧率处理；这里只在编码端明显跟不上时换编码
    const congested = slowLink || (typeof out.targetBitrate === 'number' && out.targetBitrate < 1_500_000);
    const floor = Math.max(5, frameRate() * 0.25);
    // 屏幕不动时采集源本来就不出新帧，帧率再低也不是编码器的错；只有它把桌面给的帧丢掉一半以上才算跟不上
    const behind = encodedSince !== null && producedSince > 0 && encodedSince * 2 < producedSince;
    codecSlowSamples = fps !== null && fps < floor && !congested && behind ? codecSlowSamples + 1 : 0;
    if (codecSlowSamples < 3) return;
    dropCodec(active);
    renegotiateCodec();
  }

  function stopStream() {
    stopPulse();
    if (loopTimer) {
      clearInterval(loopTimer);
      loopTimer = null;
    }
    if (stream) {
      for (const track of stream.getTracks()) {
        try { track.stop(); } catch {}
      }
      stream = null;
    }
    video.srcObject = null;
  }

  function captureJpeg(force) {
    if (!sessionId || !stream || jpegPaused()) return;
    if (video.readyState < 2 || !video.videoWidth || !video.videoHeight) return;
    // 不用系统时钟：它往回调时，额度和放行会跟着卡住
    const now = performance.now();
    // Backpressure: allow at most 1 unacked frame in flight, with a safety valve
    const ackTimeout = relay ? ${RELAY_ACK_TIMEOUT_MS} : ${ACK_TIMEOUT_MS};
    if (!force && lastSentSeq > lastAckSeq && now - lastSentAt < ackTimeout) return;
    if (relay) {
      if (!force && (now < relayPaidUntil || now - lastSentAt < 1000 / frameRate() - 8)) return;
      const shot = pickRelayShot(force, now);
      if (!shot) return;
      const cost = (shot.bytes * 8) / relay.kbps;
      relayPaidUntil = Math.max(relayPaidUntil, now - ${RELAY_BURST_MS}) + cost;
      if (force || shot.url !== lastSentUrl) pictureSeq = seq + 1;
      sendShot(shot, now);
      return;
    }
    const shot = encodeShot(0);
    if (shot) sendShot(shot, now);
  }

  function frameRate() {
    return Math.max(1, relay ? Math.min(opts.fps, relay.fps) : opts.fps);
  }

  /** step 为 MOTION_STEPS 的下标；0 是用户所选的清晰度 */
  function encodeShot(step) {
    const [stepQuality, stepScale] = MOTION_STEPS[step];
    const vw = video.videoWidth;
    const vh = video.videoHeight;
    // 上限按画面朝向取，竖向窗口不会被横向的高度卡住；与 scaleResolutionDownTo 的规则一致
    const limits = relay ? [opts, relay] : [opts];
    const longSide = Math.min(...limits.map((o) => Math.max(o.maxWidth, o.maxHeight)));
    const shortSide = Math.min(...limits.map((o) => Math.min(o.maxWidth, o.maxHeight)));
    const landscape = vw >= vh;
    const scale =
      Math.min(
        1,
        (landscape ? longSide : shortSide) / vw,
        (landscape ? shortSide : longSide) / vh
      ) * stepScale;
    const w = Math.max(1, Math.round(vw * scale));
    const h = Math.max(1, Math.round(vh * scale));
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(video, 0, 0, w, h);
    let quality = Math.min(stepQuality, ...limits.map((o) => o.quality));
    for (;;) {
      const url = canvas.toDataURL('image/jpeg', quality);
      const comma = url.indexOf(',');
      if (comma === -1) return null;
      const bytes = (url.length - comma - 1) * 0.75;
      if (!relay || bytes <= ${RELAY_MAX_FRAME_BYTES} || quality <= 0.2) {
        return { url, data: url.slice(comma + 1), bytes, w, h, step };
      }
      quality = Math.max(0.2, quality - 0.15);
    }
  }

  /** 中继上这一次发什么：静止不发，画面在动时压到额度够用，停下补一张清晰的 */
  function pickRelayShot(force, now) {
    if (force) return encodeShot(0);
    const current = encodeShot(sentStep);
    if (!current) return null;
    if (current.url === lastSentUrl) {
      probe = null;
      if (confirmedSeq < pictureSeq) return current;
      if (now - lastSentAt < ${MOTION_SETTLE_MS}) return null;
      if (sentStep > 0) return encodeShot(0);
      moving = false;
      return null;
    }
    if (!moving) return current;
    const target = (relay.kbps * 125) / Math.min(${MOTION_MAX_FPS}, frameRate() * 0.6);
    const fits = current.bytes <= target * 1.1;
    if (sentStep === 0 && !fits) {
      // 光标闪、时钟跳只变一下，照样发清晰的；连着两拍都在变才算在滚
      if (!probe) {
        probe = { url: current.url, at: now, changes: 0 };
        return null;
      }
      if (now - probe.at < ${MOTION_PROBE_MS}) return null;
      if (probe.url === current.url) return current;
      if (probe.changes === 0) {
        probe = { url: current.url, at: now, changes: 1 };
        return null;
      }
    }
    let step = motionStep;
    let shot = step === sentStep ? current : encodeShot(step);
    while (shot && shot.bytes > target * 1.1 && step < MOTION_STEPS.length - 1) {
      step += 1;
      shot = encodeShot(step);
    }
    // 画面变简单了就一级一级往回升
    motionStep = shot && shot.bytes < target * 0.6 ? Math.max(0, step - 1) : step;
    return shot;
  }

  function sendShot(shot, now) {
    seq += 1;
    lastSentUrl = shot.url;
    sentStep = shot.step;
    moving = true;
    probe = null;
    lastSentSeq = seq;
    lastSentAt = now;
    latestFrame = {
      sessionId,
      seq,
      data: shot.data,
      width: shot.w,
      height: shot.h,
      ts: Date.now(),
    };
    notifyHost();
  }

  function computeMaxBitrate(maxWidth, maxHeight, fps) {
    const pixels = maxWidth * maxHeight;
    // 4K 像素数是 1080p 的 4 倍，动态滚屏需要更高码率上限避免拉高 QP 发糊；拥塞控制仍会在弱网自动往下压
    const base = pixels >= 5_800_000 ? 25_000_000 : pixels >= 3_000_000 ? 8_000_000 : pixels >= 1_600_000 ? 5_000_000 : 2_500_000;
    // 90 帧要在同样的网络上限里多塞一半的帧，按像素预算抬高上限，拥塞控制仍会往下压
    const fpsScale = fps >= 90 ? 1.7 : fps >= 45 ? 1.35 : fps >= 24 ? 1.15 : 1;
    return Math.round(base * fpsScale);
  }

  // 带宽真的低、每像素又分不到 0.4 bit 时，30 帧会把静止文字一直压在最低画质；先降帧率保清晰
  async function watchBandwidth() {
    const sender = videoSender;
    if (!webrtcConnected || !sender) return;
    let out = null;
    try {
      (await sender.getStats()).forEach((entry) => {
        if (entry.type === 'outbound-rtp') out = entry;
      });
    } catch {}
    if (sender !== videoSender || !out || !out.targetBitrate || !out.frameWidth) return;
    const perPixel = out.targetBitrate / (out.frameWidth * out.frameHeight);
    slowSamples = out.targetBitrate < 1_500_000 && perPixel < 0.4 ? slowSamples + 1 : 0;
    const next = slowLink ? out.targetBitrate < 2_000_000 && perPixel < 0.5 : slowSamples >= 2;
    if (next === slowLink) return;
    slowLink = next;
    await applySenderParams();
  }

  /** 默认从 300 kbps 起步，大画面要多糊几秒；对所有主流编码注入起始码率，带宽不够时拥塞控制照常往下降 */
  function withStartBitrate(sdp) {
    const startKbps = opts.maxWidth * opts.maxHeight >= 5_800_000 ? 4000 : 2000;
    const param = 'x-google-start-bitrate=' + startKbps;
    const lines = sdp.split('\\r\\n');
    const pts = [];
    for (let i = 0; i < lines.length; i += 1) {
      const m = /^a=rtpmap:(\\d+) (?:AV1|H265|HEVC|H264|VP9|VP8)\\/90000$/i.exec(lines[i]);
      if (m) pts.push({ pt: m[1], line: i });
    }
    if (!pts.length) return sdp;
    const hasFmtp = new Set();
    for (let i = 0; i < lines.length; i += 1) {
      if (lines[i].indexOf('a=fmtp:') !== 0) continue;
      const space = lines[i].indexOf(' ');
      if (space < 0) continue;
      const pt = lines[i].slice(7, space);
      if (!pts.some((p) => p.pt === pt)) continue;
      hasFmtp.add(pt);
      if (lines[i].indexOf('x-google-start-bitrate=') >= 0) continue;
      lines[i] = lines[i].slice(0, space + 1) + param + ';' + lines[i].slice(space + 1);
    }
    for (let i = pts.length - 1; i >= 0; i -= 1) {
      if (hasFmtp.has(pts[i].pt)) continue;
      lines.splice(pts[i].line + 1, 0, 'a=fmtp:' + pts[i].pt + ' ' + param);
    }
    return lines.join('\\r\\n');
  }

  function applySenderParams() {
    senderTail = senderTail.then(writeSenderParams);
    return senderTail;
  }

  async function writeSenderParams() {
    if (!videoSender) return;
    try {
      const params = videoSender.getParameters();
      if (!params.encodings || params.encodings.length === 0) params.encodings = [{}];
      params.encodings[0].maxBitrate = computeMaxBitrate(opts.maxWidth, opts.maxHeight, opts.fps);
      params.encodings[0].maxFramerate = slowLink ? 5 : Math.max(15, opts.fps);
      params.encodings[0].scaleResolutionDownTo = { maxWidth: opts.maxWidth, maxHeight: opts.maxHeight };
      params.degradationPreference = 'maintain-resolution';
      await videoSender.setParameters(params);
    } catch {}
  }

  function resetMotion() {
    motionStep = 0;
    sentStep = 0;
    moving = false;
    probe = null;
  }

  function useOptions(next) {
    const read = (o) => ({
      maxWidth: o.maxWidth,
      maxHeight: o.maxHeight,
      fps: o.fps,
      quality: Math.min(0.95, Math.max(0.2, o.quality / 100)),
    });
    opts = read(next);
    if (!relay) resetMotion();
    relay = next.relayLimit ? { ...read(next.relayLimit), kbps: next.relayLimit.kbps } : null;
  }

  function restartLoop() {
    if (loopTimer) clearInterval(loopTimer);
    // 16ms 的下限会把画面卡在 62 帧，90 帧目标下让循环真正跑到 11ms
    const intervalMs = Math.max(8, Math.round(1000 / frameRate()));
    loopTimer = setInterval(() => {
      swapToDesktop();
      keepPrimed(performance.now());
      captureJpeg(false);
    }, intervalMs);
  }

  /**
   * 同一个源还有流在跑时，Chromium 让新流共用已打开的采集设备，之后改尺寸和帧率都不生效。
   * 所以一次按上限打开，画质只在编码和 JPEG 时缩。
   */
  async function openDesktopStream(mediaSourceId) {
    const next = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: {
        mandatory: {
          chromeMediaSource: 'desktop',
          chromeMediaSourceId: mediaSourceId,
          maxFrameRate: ${REMOTE_SCREEN_LIMITS.maxFps},
          maxWidth: ${REMOTE_SCREEN_LIMITS.maxWidth},
          maxHeight: ${REMOTE_SCREEN_LIMITS.maxHeight},
        },
      },
    });
    for (const track of next.getVideoTracks()) track.contentHint = 'detail';
    return next;
  }

  function attachTrackEnded(nextStream, activeSessionId) {
    const track = nextStream.getVideoTracks()[0];
    if (!track) return;
    track.addEventListener('ended', () => {
      if (stream !== nextStream || sessionId !== activeSessionId) return;
      pushSignal({ kind: 'stream-ended', sessionId: activeSessionId, reason: 'source-ended' });
    });
  }

  window.__start = async (params) => {
    closeAudioPeer(false);
    closePeer(false);
    stopStream();
    sessionId = params.sessionId;
    currentMediaSourceId = params.mediaSourceId;
    seq = 0;
    lastSentSeq = 0;
    lastAckSeq = 0;
    lastSentAt = 0;
    relayPaidUntil = 0;
    lastSentUrl = '';
    confirmedSeq = 0;
    pictureSeq = 0;
    resetMotion();
    droppedCodecs = new Set();
    offeredCodec = null;
    activeCodec = null;
    codecSlowSamples = 0;
    encodedFrames = null;
    encodedAt = 0;
    producedFrames = 0;
    connectedAt = 0;
    lastIceServers = null;
    lastLowLatency = false;
    latestFrame = null;
    useOptions(params);
    void probeAv1Hardware();
    try {
      const next = await openDesktopStream(params.mediaSourceId);
      if (sessionId !== params.sessionId) {
        for (const t of next.getTracks()) t.stop();
        return { ok: false, error: 'stale-session' };
      }
      stream = next;
      attachTrackEnded(next, params.sessionId);
      video.srcObject = next;
      await video.play().catch(() => {});
      // Emit first frame immediately once decoded
      if (video.readyState >= 2) {
        captureJpeg(true);
      } else {
        video.addEventListener('loadeddata', () => captureJpeg(true), { once: true });
      }
      restartLoop();
      startPulse();
      return { ok: true };
    } catch (err) {
      const message = err && err.message ? err.message : String(err);
      pushSignal({ kind: 'error', sessionId: params.sessionId, code: 'capture-failed', message });
      return { ok: false, error: message };
    }
  };

  /** 重开采集流并换下旧流；全部成功后才记住新源，失败时旧流原样保留 */
  async function replaceStream(mediaSourceId, activeId) {
    const next = await openDesktopStream(mediaSourceId);
    const newTrack = next.getVideoTracks()[0];
    if (sessionId === activeId && videoSender && newTrack) {
      await videoSender.replaceTrack(newTrack).catch(() => {});
    }
    // 等待期间会话可能已停止，此时接上新流会让屏幕继续被采集
    if (sessionId !== activeId) {
      for (const t of next.getTracks()) t.stop();
      throw new Error('stale-session');
    }
    const prev = stream;
    stream = next;
    currentMediaSourceId = mediaSourceId;
    attachTrackEnded(next, activeId);
    video.srcObject = next;
    await video.play().catch(() => {});
    if (prev) {
      for (const t of prev.getTracks()) {
        try { t.stop(); } catch {}
      }
    }
  }

  function captureWhenReady() {
    if (jpegPaused()) return;
    if (video.readyState >= 2) captureJpeg(true);
    else video.addEventListener('loadeddata', () => captureJpeg(true), { once: true });
  }

  window.__switchSource = async (mediaSourceId, maxWidth, maxHeight) => {
    if (!sessionId) return { ok: false, error: 'no-active-session' };
    const activeId = sessionId;
    opts.maxWidth = maxWidth;
    opts.maxHeight = maxHeight;
    try {
      await replaceStream(mediaSourceId, activeId);
      captureWhenReady();
      return { ok: true };
    } catch (err) {
      const message = err && err.message ? err.message : String(err);
      if (sessionId === activeId) {
        pushSignal({ kind: 'error', sessionId: activeId, code: 'switch-failed', message });
      }
      return { ok: false, error: message };
    }
  };

  window.__updateOptions = async (nextOpts) => {
    if (!sessionId) return { ok: false, error: 'no-active-session' };
    useOptions(nextOpts);
    restartLoop();
    await applySenderParams();
    if (relay) {
      // 双指缩放会连着改尺寸：中继上一定重发一次，但仍等额度，不插队
      lastSentUrl = '';
      captureJpeg(false);
    } else {
      captureWhenReady();
    }
    return { ok: true };
  };

  window.__ack = (id, ackSeq) => {
    if (id !== sessionId) return;
    const seen = Math.min(ackSeq, lastSentSeq);
    if (seen > lastAckSeq) lastAckSeq = seen;
    if (seen > confirmedSeq) {
      confirmedSeq = seen;
      // 中继往返长，等下一拍会白白少发一半
      if (relay) captureJpeg(false);
    }
  };

  window.__nudgeFrame = async (id) => {
    if (id !== sessionId || !stream) return { ok: false, error: 'no-active-session' };
    lastAckSeq = lastSentSeq;
    const track = stream.getVideoTracks()[0];
    if (jpegPaused()) {
      await video.play().catch(() => {});
      if (!track || track.readyState !== 'live') {
        pushSignal({ kind: 'stream-ended', sessionId: id, reason: 'track-ended' });
        return { ok: false, error: 'track-ended' };
      }
      return { ok: true };
    }
    if (track && track.readyState !== 'live') {
      pushSignal({ kind: 'stream-ended', sessionId: id, reason: 'track-ended' });
      return { ok: false, error: 'track-ended' };
    }
    if (video.paused) {
      await video.play().catch(() => {});
    }
    captureJpeg(true);
    return { ok: true };
  };

  /** 应用启动时已让 WebRTC 要求对方收到就显示；报价里不提这个扩展，它就不会发出去 */
  function withoutPlayoutDelay(sdp) {
    return sdp.replace(/a=extmap:.*playout-delay\\r\\n/g, '');
  }

  /** 只报类型和地址族，地址不出这个页面 */
  async function readPath(peer) {
    const stats = new Map();
    (await peer.getStats()).forEach((entry, id) => stats.set(id, entry));
    const find = (type) => [...stats.values()].find((entry) => entry.type === type);
    const pair = stats.get(find('transport')?.selectedCandidatePairId);
    const describe = (id) => {
      const entry = stats.get(id);
      if (!entry) return undefined;
      const address = entry.address || '';
      const family = address.includes(':') ? '/v6' : address.includes('.') ? '/v4' : '';
      return entry.candidateType + family;
    };
    return {
      local: describe(pair?.localCandidateId),
      remote: describe(pair?.remoteCandidateId),
      codec: stats.get(find('outbound-rtp')?.codecId)?.mimeType?.replace('video/', ''),
    };
  }

  window.__requestOffer = async (id, iceServers, lowLatency, number, wantAudio) => {
    if (id !== sessionId || !stream) return { ok: false, error: 'no-stream' };
    const track = stream.getVideoTracks()[0];
    if (!track) return { ok: false, error: 'no-video-track' };
    closeAudioPeer(false);
    closePeer(false);
    attempt = number;
    lastIceServers = iceServers;
    lastLowLatency = lowLatency === true;
    lastAudio = wantAudio === true;
    try {
      const config = {
        iceServers: Array.isArray(iceServers) && iceServers.length > 0
          ? iceServers
          : ${JSON.stringify(SCREEN_STUN_SERVERS)},
      };
      const peer = new RTCPeerConnection(config);
      pc = peer;
      const primed = primePicture();
      primeAttached = primed;
      // 必须先快照 targetStream：await getDisplayMedia 期间定时循环可能触发 swapToDesktop() → dropPrime()
      // 将全局 primeStream 置为 null，后续 addTrack(audioTrack, null) 会直接抛出 TypeError 导致 Offer 丢失 m=audio。
      const targetStream = primed ? primeStream : stream;
      videoSender = peer.addTrack(primed ? primeTrack : track, targetStream);
      if (lastAudio && navigator.mediaDevices && navigator.mediaDevices.getDisplayMedia) {
        try {
          // 必须走 W3C getDisplayMedia + 主进程 setDisplayMediaRequestHandler(loopback)：
          // legacy getUserMedia({ audio: { mandatory: { chromeMediaSource: 'desktop' } }, video: false })
          // 会触发 Chromium MediaStreamDispatcherHost BadMessage 直接 kill 采集渲染进程。
          const capturedAudio = await navigator.mediaDevices.getDisplayMedia({
            audio: true,
            video: true,
          });
          // 禁用占位视频轨但不提前 stop()，防止部分 Windows 捕获驱动连带关闭同会话 loopback 音频；
          // 统一在 closePeer 时由 audioStream.getTracks() 全部 stop() 释放。
          for (const vt of (capturedAudio.getVideoTracks ? capturedAudio.getVideoTracks() : [])) {
            try { vt.enabled = false; } catch {}
          }
          if (pc === peer && sessionId === id) {
            const audioTrack = capturedAudio.getAudioTracks ? capturedAudio.getAudioTracks()[0] : null;
            if (audioTrack) {
              audioStream = capturedAudio;
              // 挂在与视频轨相同的 MediaStream 下，防止接收端把音频当成独立流覆盖掉视频
              peer.addTrack(audioTrack, targetStream || stream || capturedAudio);
            } else {
              for (const t of capturedAudio.getTracks()) { try { t.stop(); } catch {} }
            }
          } else {
            for (const t of capturedAudio.getTracks()) { try { t.stop(); } catch {} }
          }
        } catch {}
      }
      await applySenderParams();

      peer.onicecandidate = (ev) => {
        if (pc !== peer || sessionId !== id || !ev.candidate) return;
        pushSignal({
          kind: 'webrtc-ice',
          sessionId: id,
          attempt: number,
          candidate: ev.candidate.candidate,
          sdpMid: ev.candidate.sdpMid ?? null,
          sdpMLineIndex: ev.candidate.sdpMLineIndex ?? null,
        });
      };

      let reportedIce = 'new';
      const handleState = () => {
        if (pc !== peer || sessionId !== id) return;
        const ice = peer.iceConnectionState;
        if (ice !== reportedIce) {
          reportedIce = ice;
          pushSignal({ kind: 'webrtc-state', sessionId: id, attempt: number, ice });
        }
        const conn = peer.connectionState;
        if (ice === 'connected' || ice === 'completed' || conn === 'connected') {
          clearDisconnectTimer();
          if (!webrtcConnected) {
            webrtcConnected = true;
            connectedAt = Date.now();
            confirmTimer = setTimeout(() => { videoShown = true; }, ${VIDEO_CONFIRM_MS});
            pushSignal({ kind: 'webrtc-connected', sessionId: id });
          }
          return;
        }
        if (ice === 'failed' || conn === 'failed' || ice === 'closed' || conn === 'closed') {
          closePeer(true, 'ice-failed');
          return;
        }
        if (ice === 'disconnected' || conn === 'disconnected') {
          if (!disconnectTimer) {
            disconnectTimer = setTimeout(() => {
              disconnectTimer = null;
              if (pc !== peer) return;
              const cur = peer.iceConnectionState;
              if (cur === 'disconnected' || cur === 'failed' || cur === 'closed') {
                closePeer(true, 'ice-disconnected');
              }
            }, 3500);
          }
        }
      };

      peer.oniceconnectionstatechange = handleState;
      peer.onconnectionstatechange = handleState;

      await probeAv1Hardware();
      if (pc !== peer || sessionId !== id) return { ok: false, error: 'aborted' };
      const offer = await peer.createOffer({ offerToReceiveAudio: false, offerToReceiveVideo: false });
      // 按 硬件AV1 → H.265 → H.264 排序，把无硬编 AV1 或已放弃的编码挪到 VP8 后；不删任何编码
      const orderedSdp = orderVideoCodecs(offer.sdp || '', codecPreferenceOrder(), codecDemoteOrder());
      const topCodec = firstVideoCodec(orderedSdp);
      offeredCodec = isManagedCodec(topCodec) ? topCodec : null;
      const local = orderedSdp === (offer.sdp || '') ? offer : { type: 'offer', sdp: orderedSdp };
      await peer.setLocalDescription(local);
      if (pc !== peer || sessionId !== id) return { ok: false, error: 'aborted' };
      const sdp = local.sdp || '';
      pushSignal({
        kind: 'webrtc-offer',
        sessionId: id,
        attempt: number,
        sdp: lowLatency ? sdp : withoutPlayoutDelay(sdp),
      });
      return { ok: true };
    } catch (err) {
      closePeer(true, 'offer-failed');
      return { ok: false, error: err && err.message ? err.message : String(err) };
    }
  };

  window.__setAnswer = async (id, sdp) => {
    if (id !== sessionId || !pc) return { ok: false, error: 'no-peer' };
    const picked = firstVideoCodec(sdp) || offeredCodec;
    try {
      await pc.setRemoteDescription({ type: 'answer', sdp: withStartBitrate(sdp) });
      activeCodec = picked;
      return { ok: true };
    } catch (err) {
      // 观看端不认这次报价（当前优先编码解不了 / 没有共同编码）：下一次降到下一级编码
      dropCodec(picked);
      closePeer(true, 'answer-failed');
      return { ok: false, error: err && err.message ? err.message : String(err) };
    }
  };

  window.__addIce = async (id, candidate, sdpMid, sdpMLineIndex) => {
    if (id !== sessionId || !pc) return { ok: false };
    try {
      await pc.addIceCandidate(
        candidate ? { candidate, sdpMid: sdpMid ?? undefined, sdpMLineIndex: sdpMLineIndex ?? undefined } : null
      );
      return { ok: true };
    } catch {
      return { ok: false };
    }
  };

  window.__videoPlaying = (id) => {
    if (id !== sessionId || !pc) return;
    clearTimeout(confirmTimer);
    videoShown = true;
    const number = attempt;
    void readPath(pc)
      .catch(() => undefined)
      .then((path) => {
        if (id === sessionId) pushSignal({ kind: 'webrtc-path', sessionId: id, attempt: number, path });
      });
  };

  window.__downgrade = (id, reason) => {
    if (id !== sessionId) return;
    // 刚接上就被观看端退回来：多半是当前优先编码走得不对，下一次降到下一级编码
    if (webrtcConnected && Date.now() - connectedAt < 15000) {
      dropCodec(activeCodec || offeredCodec);
    }
    closePeer(true, reason || 'client-downgrade');
  };

  window.__requestAudioOffer = async (id, iceServers) => {
    if (id !== sessionId) return { ok: false, error: 'no-session' };
    if (!navigator.mediaDevices || !navigator.mediaDevices.getDisplayMedia) {
      return { ok: false, error: 'unsupported' };
    }
    const seq = ++audioOfferSeq;
    closeAudioPeer(false);
    try {
      const captured = await navigator.mediaDevices.getDisplayMedia({
        audio: true,
        video: true,
      });
      for (const vt of (captured.getVideoTracks ? captured.getVideoTracks() : [])) {
        try { vt.enabled = false; } catch {}
      }
      if (sessionId !== id || audioOfferSeq !== seq) {
        for (const t of captured.getTracks()) { try { t.stop(); } catch {} }
        return { ok: false, error: 'aborted' };
      }
      const audioTrack = captured.getAudioTracks ? captured.getAudioTracks()[0] : null;
      if (!audioTrack) {
        for (const t of captured.getTracks()) { try { t.stop(); } catch {} }
        pushSignal({ kind: 'audio-stopped', sessionId: id, reason: 'no-audio-track' });
        return { ok: false, error: 'no-audio-track' };
      }
      const config = {
        iceServers: Array.isArray(iceServers) && iceServers.length > 0
          ? iceServers
          : ${JSON.stringify(SCREEN_STUN_SERVERS)},
      };
      const peer = new RTCPeerConnection(config);
      audioPc = peer;
      standaloneAudioStream = captured;
      peer.addTrack(audioTrack, captured);
      peer.onicecandidate = (ev) => {
        if (audioPc !== peer || sessionId !== id || !ev.candidate) return;
        pushSignal({
          kind: 'audio-ice',
          sessionId: id,
          candidate: ev.candidate.candidate,
          sdpMid: ev.candidate.sdpMid ?? null,
          sdpMLineIndex: ev.candidate.sdpMLineIndex ?? null,
        });
      };
      const onAudioState = () => {
        if (audioPc !== peer || sessionId !== id) return;
        const ice = peer.iceConnectionState;
        const conn = peer.connectionState;
        if (ice === 'failed' || conn === 'failed' || ice === 'closed' || conn === 'closed') {
          closeAudioPeer(true, 'ice-failed');
        }
      };
      peer.oniceconnectionstatechange = onAudioState;
      peer.onconnectionstatechange = onAudioState;
      const offer = await peer.createOffer({ offerToReceiveAudio: false, offerToReceiveVideo: false });
      if (audioPc !== peer || sessionId !== id || audioOfferSeq !== seq) {
        closeAudioPeer(false);
        return { ok: false, error: 'aborted' };
      }
      await peer.setLocalDescription(offer);
      if (audioPc !== peer || sessionId !== id || audioOfferSeq !== seq) {
        closeAudioPeer(false);
        return { ok: false, error: 'aborted' };
      }
      pushSignal({ kind: 'audio-offer', sessionId: id, sdp: offer.sdp || '' });
      return { ok: true };
    } catch (err) {
      closeAudioPeer(true, 'audio-offer-failed');
      return { ok: false, error: err && err.message ? err.message : String(err) };
    }
  };

  window.__setAudioAnswer = async (id, sdp) => {
    if (id !== sessionId || !audioPc) return { ok: false, error: 'no-audio-peer' };
    try {
      await audioPc.setRemoteDescription({ type: 'answer', sdp });
      return { ok: true };
    } catch (err) {
      closeAudioPeer(true, 'audio-answer-failed');
      return { ok: false, error: err && err.message ? err.message : String(err) };
    }
  };

  window.__addAudioIce = async (id, candidate, sdpMid, sdpMLineIndex) => {
    if (id !== sessionId || !audioPc) return { ok: false };
    try {
      await audioPc.addIceCandidate(
        candidate ? { candidate, sdpMid: sdpMid ?? undefined, sdpMLineIndex: sdpMLineIndex ?? undefined } : null
      );
      return { ok: true };
    } catch {
      return { ok: false };
    }
  };

  window.__stopAudio = (id) => {
    if (id && id !== sessionId) return;
    audioOfferSeq += 1;
    closeAudioPeer(false);
  };

  window.__stop = () => {
    sessionId = null;
    latestFrame = null;
    signals = [];
    stopPulse();
    closeAudioPeer(false);
    closePeer(false);
    stopStream();
  };

  window.__drain = () => {
    const out = { frame: latestFrame, signals };
    latestFrame = null;
    signals = [];
    return out;
  };
})();
</script></body></html>`;
}

interface DrainBatch {
  frame: CaptureFramePayload | null;
  signals: CaptureSignalPayload[];
}

export function createElectronCaptureDriver(callbacks: CaptureDriverCallbacks): CaptureDriver {
  let htmlFile: string | null = null;
  let win: BrowserWindow | null = null;
  let loadedPromise: Promise<void> | null = null;
  let resolveLoaded: (() => void) | null = null;
  let activeSessionId: string | null = null;
  let destroyTimer: ReturnType<typeof setTimeout> | undefined;
  let draining = false;
  let drainPending = false;
  let permissionWired = false;
  let active = false;
  let startSeq = 0;

  const clearDestroyTimer = () => {
    if (!destroyTimer) return;
    clearTimeout(destroyTimer);
    destroyTimer = undefined;
  };

  const scheduleDestroy = () => {
    clearDestroyTimer();
    const target = win;
    if (!target || target.isDestroyed()) return;
    destroyTimer = setTimeout(() => {
      destroyTimer = undefined;
      if (win !== target || active || target.isDestroyed()) return;
      target.destroy();
      win = null;
      loadedPromise = null;
    }, IDLE_DESTROY_MS);
    destroyTimer.unref?.();
  };

  const ensureHtmlFile = (): string => {
    if (htmlFile) return htmlFile;
    const file = path.join(app.getPath('userData'), 'computer', 'remote-screen-capture.html');
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, captureHtml());
    htmlFile = file;
    return file;
  };

  const ensurePermissions = () => {
    if (permissionWired) return;
    permissionWired = true;
    const capSession = session.fromPartition(PARTITION);
    const allow = (contents: WebContents | null, permission: string) =>
      (permission === 'display-capture' || permission === 'media') && contents === win?.webContents;
    capSession.setPermissionRequestHandler((contents, permission, callback) =>
      callback(allow(contents, permission))
    );
    capSession.setPermissionCheckHandler(allow);
    capSession.setDisplayMediaRequestHandler?.((request, callback) => {
      if (!win || win.isDestroyed()) {
        callback({});
        return;
      }
      const mainFrame = win.webContents.mainFrame;
      if (
        request.frame &&
        mainFrame &&
        typeof request.frame.frameTreeNodeId === 'number' &&
        request.frame.frameTreeNodeId !== mainFrame.frameTreeNodeId
      ) {
        callback({});
        return;
      }
      if (process.platform !== 'win32' && process.platform !== 'darwin') {
        callback({});
        return;
      }
      void desktopCapturer
        .getSources({ types: ['screen'] })
        .then((sources) => {
          const primary = sources[0];
          if (!primary) {
            callback({});
            return;
          }
          callback({ video: primary, audio: 'loopback' });
        })
        .catch(() => callback({}));
    });
  };

  const drain = async () => {
    if (!win || win.isDestroyed()) return;
    if (draining) {
      drainPending = true;
      return;
    }
    draining = true;
    try {
      do {
        drainPending = false;
        if (!win || win.isDestroyed()) break;
        const batch = (await win.webContents
          .executeJavaScript('window.__drain && window.__drain()', false)
          .catch(() => null)) as DrainBatch | null;
        if (!batch) break;
        for (const sig of batch.signals ?? []) {
          callbacks.onSignal(sig);
        }
        if (batch.frame) {
          callbacks.onFrame(batch.frame);
        }
      } while (drainPending);
    } finally {
      draining = false;
    }
  };

  const ensureWindow = async (): Promise<BrowserWindow> => {
    clearDestroyTimer();
    if (win && !win.isDestroyed()) {
      await loadedPromise;
      return win;
    }
    ensurePermissions();
    const file = ensureHtmlFile();
    const created = new BrowserWindow({
      show: false,
      frame: false,
      skipTaskbar: true,
      focusable: false,
      width: 320,
      height: 180,
      webPreferences: {
        partition: PARTITION,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        backgroundThrottling: false,
      },
    });
    created.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    created.webContents.on('will-navigate', (event) => event.preventDefault());
    created.webContents.on('page-title-updated', (event, title) => {
      event.preventDefault();
      if (title.startsWith('evt:')) void drain();
    });
    created.webContents.on('render-process-gone', (_event, details) => {
      // 渲染进程被系统杀掉或崩溃后必须销毁僵尸窗口并清空引用，否则后续重连会一直复用死窗口导致永远连不上
      if (win === created) {
        win = null;
        loadedPromise = null;
      }
      if (!created.isDestroyed()) {
        try {
          created.destroy();
        } catch {}
      }
      const sessionId = activeSessionId;
      if (!sessionId) return;
      const reason =
        details &&
        typeof details === 'object' &&
        'reason' in details &&
        typeof details.reason === 'string'
          ? details.reason
          : 'crashed';
      callbacks.onSignal({ kind: 'stream-ended', sessionId, reason });
    });
    loadedPromise = new Promise<void>((resolve) => {
      resolveLoaded = resolve;
      created.webContents.once('did-finish-load', () => {
        if (resolveLoaded === resolve) resolveLoaded = null;
        resolve();
      });
    });
    win = created;
    await created.loadFile(file);
    await loadedPromise;
    return created;
  };

  const exec = async <T>(script: string, userGesture = false): Promise<T | undefined> => {
    if (!win || win.isDestroyed()) return undefined;
    try {
      return (await win.webContents.executeJavaScript(script, userGesture)) as T;
    } catch {
      return undefined;
    }
  };

  const requireOk = (
    result: { ok: boolean; error?: string } | undefined,
    fallback: string
  ): void => {
    if (!result?.ok) throw new Error(result?.error || fallback);
  };

  return {
    async start(params) {
      const epoch = ++startSeq;
      active = true;
      activeSessionId = params.sessionId;
      try {
        await ensureWindow();
        if (startSeq !== epoch) throw new Error('Desktop capture start was cancelled');
        const result = await exec<{ ok: boolean; error?: string }>(
          `window.__start(${JSON.stringify(params)})`
        );
        if (startSeq !== epoch) throw new Error('Desktop capture start was cancelled');
        requireOk(result, 'Failed to start desktop capture');
      } catch (error) {
        if (startSeq === epoch) {
          active = false;
          activeSessionId = null;
        }
        throw error;
      }
    },
    async switchSource(mediaSourceId, maxWidth, maxHeight) {
      if (!win || win.isDestroyed()) return;
      const result = await exec<{ ok: boolean; error?: string }>(
        `window.__switchSource(${JSON.stringify(mediaSourceId)}, ${Number(maxWidth)}, ${Number(maxHeight)})`
      );
      requireOk(result, 'Failed to switch capture source');
    },
    async updateOptions(params) {
      if (!win || win.isDestroyed()) return;
      const result = await exec<{ ok: boolean; error?: string }>(
        `window.__updateOptions(${JSON.stringify(params)})`
      );
      if (result && !result.ok) {
        throw new Error(result.error ?? 'Failed to update stream quality options');
      }
    },
    ack(sessionId, seq) {
      if (!win || win.isDestroyed()) return;
      void exec(`window.__ack(${JSON.stringify(sessionId)}, ${Number(seq)})`);
    },
    async nudge(sessionId) {
      if (!win || win.isDestroyed()) return;
      await exec(`window.__nudgeFrame && window.__nudgeFrame(${JSON.stringify(sessionId)})`);
    },
    async requestWebRtcOffer(sessionId, iceServers, lowLatency, attempt, audio) {
      if (!win || win.isDestroyed()) return;
      await exec(
        `window.__requestOffer(${JSON.stringify(sessionId)}, ${JSON.stringify(iceServers ?? [])}, ${lowLatency === true}, ${Number(attempt ?? 0)}, ${audio === true})`,
        audio === true
      );
    },
    async setWebRtcAnswer(sessionId, sdp) {
      if (!win || win.isDestroyed()) return;
      await exec(`window.__setAnswer(${JSON.stringify(sessionId)}, ${JSON.stringify(sdp)})`);
    },
    async addWebRtcIce(sessionId, candidate, sdpMid, sdpMLineIndex) {
      if (!win || win.isDestroyed()) return;
      await exec(
        `window.__addIce(${JSON.stringify(sessionId)}, ${JSON.stringify(candidate)}, ${JSON.stringify(sdpMid ?? null)}, ${JSON.stringify(sdpMLineIndex ?? null)})`
      );
    },
    confirmWebRtcVideo(sessionId) {
      if (!win || win.isDestroyed()) return;
      void exec(`window.__videoPlaying(${JSON.stringify(sessionId)})`);
    },
    downgradeWebRtc(sessionId, reason) {
      if (!win || win.isDestroyed()) return;
      void exec(
        `window.__downgrade(${JSON.stringify(sessionId)}, ${JSON.stringify(reason ?? '')})`
      );
    },
    async requestAudioOffer(sessionId, iceServers) {
      if (!win || win.isDestroyed()) return;
      await exec(
        `window.__requestAudioOffer && window.__requestAudioOffer(${JSON.stringify(sessionId)}, ${JSON.stringify(iceServers ?? [])})`,
        true
      );
    },
    async setAudioAnswer(sessionId, sdp) {
      if (!win || win.isDestroyed()) return;
      await exec(
        `window.__setAudioAnswer && window.__setAudioAnswer(${JSON.stringify(sessionId)}, ${JSON.stringify(sdp)})`
      );
    },
    async addAudioIce(sessionId, candidate, sdpMid, sdpMLineIndex) {
      if (!win || win.isDestroyed()) return;
      await exec(
        `window.__addAudioIce && window.__addAudioIce(${JSON.stringify(sessionId)}, ${JSON.stringify(candidate)}, ${JSON.stringify(sdpMid ?? null)}, ${JSON.stringify(sdpMLineIndex ?? null)})`
      );
    },
    stopAudio(sessionId) {
      if (!win || win.isDestroyed()) return;
      void exec(`window.__stopAudio && window.__stopAudio(${JSON.stringify(sessionId)})`);
    },
    cancelStart() {
      startSeq += 1;
      active = false;
      activeSessionId = null;
      clearDestroyTimer();
      const target = win;
      win = null;
      loadedPromise = null;
      const done = resolveLoaded;
      resolveLoaded = null;
      done?.();
      if (target && !target.isDestroyed()) {
        try {
          target.destroy();
        } catch {}
      }
    },
    stop() {
      startSeq += 1;
      active = false;
      activeSessionId = null;
      if (!win || win.isDestroyed()) return;
      void exec('window.__stop && window.__stop()');
      scheduleDestroy();
    },
    dispose() {
      startSeq += 1;
      active = false;
      activeSessionId = null;
      clearDestroyTimer();
      const done = resolveLoaded;
      resolveLoaded = null;
      done?.();
      if (win && !win.isDestroyed()) {
        void exec('window.__stop && window.__stop()');
        win.destroy();
      }
      win = null;
      loadedPromise = null;
    },
  };
}
