import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  REMOTE_SCREEN_LIMITS,
  type RemoteScreenIceServer,
  type RemoteScreenStreamOptions,
} from '@shared/computer/remoteScreen';
import { SCREEN_STUN_SERVERS } from '@shared/pair/stunServers';
import { app, BrowserWindow, session, type WebContents } from 'electron';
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
    attempt?: number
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
  let pc = null;
  let attempt = 0;
  let videoSender = null;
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
  /** 视频优先 H.264（多数平台有硬编）：协商失败、手机不认或编码明显跟不上时，这一场退回 VP8 */
  let preferH264 = true;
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
    pc = null;
    videoSender = null;
    slowLink = false;
    slowSamples = 0;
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

  /** 把某个编码的 payload type 挪到 m=video 最前面，答案端就会先选它；没有这个编码就原样返回 */
  function moveCodecFirst(sdp, name) {
    const lines = sdp.split('\\r\\n');
    let videoLine = -1;
    const nameOf = {};
    for (let i = 0; i < lines.length; i += 1) {
      if (lines[i].indexOf('m=video ') === 0) videoLine = i;
      if (lines[i].indexOf('a=rtpmap:') !== 0) continue;
      const rest = lines[i].slice(9).split(' ');
      if (rest.length < 2) continue;
      nameOf[rest[0]] = rest[1].split('/')[0].toUpperCase();
    }
    if (videoLine < 0) return sdp;
    const parts = lines[videoLine].split(' ');
    const head = parts.slice(0, 3);
    const payloads = parts.slice(3);
    const wanted = payloads.filter((pt) => nameOf[pt] === name);
    if (!wanted.length) return sdp;
    const rest = payloads.filter((pt) => wanted.indexOf(pt) < 0);
    lines[videoLine] = head.concat(wanted, rest).join(' ');
    return lines.join('\\r\\n');
  }

  /** H.264 这条路走不通：这一场剩下都用 VP8，避免反复重连 */
  function dropH264() {
    preferH264 = false;
    codecSlowSamples = 0;
  }

  function renegotiateOnVp8() {
    if (!sessionId || !stream) return;
    // 新报价会先关掉旧连接，中间用 JPEG 顶住，手机收到报价后换 VP8 重连
    void window.__requestOffer(sessionId, lastIceServers, lastLowLatency, attempt + 1)
      .then(() => captureJpeg(true))
      .catch(() => {});
  }

  /** H.264 谈成了却编码不出来，或掉到目标的一小半：换成 VP8 再谈一次 */
  async function watchCodec() {
    const sender = videoSender;
    if (!preferH264 || !webrtcConnected || !videoShown || !sender) return;
    let out = null;
    const codecs = new Map();
    try {
      (await sender.getStats()).forEach((entry) => {
        if (entry.type === 'outbound-rtp') out = entry;
        if (entry.type === 'codec') codecs.set(entry.id, entry.mimeType || '');
      });
    } catch {}
    if (sender !== videoSender || !out) return;
    if (!/H264/i.test(codecs.get(out.codecId) || '')) return;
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
    dropH264();
    renegotiateOnVp8();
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
    const base = pixels >= 5_800_000 ? 12_000_000 : pixels >= 3_000_000 ? 8_000_000 : pixels >= 1_600_000 ? 5_000_000 : 2_500_000;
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

  /** 默认从 300 kbps 起步，大画面要多糊几秒；带宽不够时拥塞控制照常往下降 */
  function withStartBitrate(sdp) {
    const vp8 = /a=rtpmap:(\\d+) VP8\\/90000\\r\\n/.exec(sdp);
    if (!vp8) return sdp;
    const param = 'x-google-start-bitrate=2000';
    const fmtp = 'a=fmtp:' + vp8[1] + ' ';
    return sdp.includes(fmtp)
      ? sdp.replace(fmtp, fmtp + param + ';')
      : sdp.replace(vp8[0], vp8[0] + fmtp + param + '\\r\\n');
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
    preferH264 = true;
    codecSlowSamples = 0;
    encodedFrames = null;
    encodedAt = 0;
    producedFrames = 0;
    connectedAt = 0;
    lastIceServers = null;
    lastLowLatency = false;
    latestFrame = null;
    useOptions(params);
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

  window.__requestOffer = async (id, iceServers, lowLatency, number) => {
    if (id !== sessionId || !stream) return { ok: false, error: 'no-stream' };
    const track = stream.getVideoTracks()[0];
    if (!track) return { ok: false, error: 'no-video-track' };
    closePeer(false);
    attempt = number;
    lastIceServers = iceServers;
    lastLowLatency = lowLatency === true;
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
      videoSender = peer.addTrack(primed ? primeTrack : track, primed ? primeStream : stream);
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

      const offer = await peer.createOffer({ offerToReceiveAudio: false, offerToReceiveVideo: false });
      // 把 H.264 挪到最前；它不在报价里（这个平台编不了）就完全按 Chromium 原本的顺序
      const local = preferH264
        ? { type: 'offer', sdp: moveCodecFirst(offer.sdp || '', 'H264') }
        : offer;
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
    try {
      await pc.setRemoteDescription({ type: 'answer', sdp: withStartBitrate(sdp) });
      return { ok: true };
    } catch (err) {
      // 手机不认这次报价（H.264 解不了 / 没有共同编码）：下一次直接用 VP8
      dropH264();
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
    // 刚接上就被手机退回来：多半是 H.264 这条走得不对，下一次用 VP8
    if (preferH264 && webrtcConnected && Date.now() - connectedAt < 15000) dropH264();
    closePeer(true, reason || 'client-downgrade');
  };

  window.__stop = () => {
    sessionId = null;
    latestFrame = null;
    signals = [];
    stopPulse();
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
  let activeSessionId: string | null = null;
  let destroyTimer: ReturnType<typeof setTimeout> | undefined;
  let draining = false;
  let drainPending = false;
  let permissionWired = false;
  let active = false;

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
      created.webContents.once('did-finish-load', () => resolve());
    });
    win = created;
    await created.loadFile(file);
    await loadedPromise;
    return created;
  };

  const exec = async <T>(script: string): Promise<T | undefined> => {
    if (!win || win.isDestroyed()) return undefined;
    try {
      return (await win.webContents.executeJavaScript(script, false)) as T;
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
      active = true;
      activeSessionId = params.sessionId;
      await ensureWindow();
      const result = await exec<{ ok: boolean; error?: string }>(
        `window.__start(${JSON.stringify(params)})`
      );
      requireOk(result, 'Failed to start desktop capture');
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
    async requestWebRtcOffer(sessionId, iceServers, lowLatency, attempt) {
      if (!win || win.isDestroyed()) return;
      await exec(
        `window.__requestOffer(${JSON.stringify(sessionId)}, ${JSON.stringify(iceServers ?? [])}, ${lowLatency === true}, ${Number(attempt ?? 0)})`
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
    stop() {
      active = false;
      activeSessionId = null;
      if (!win || win.isDestroyed()) return;
      void exec('window.__stop && window.__stop()');
      scheduleDestroy();
    },
    dispose() {
      active = false;
      activeSessionId = null;
      clearDestroyTimer();
      if (win && !win.isDestroyed()) {
        void exec('window.__stop && window.__stop()');
        win.destroy();
      }
      win = null;
      loadedPromise = null;
    },
  };
}
