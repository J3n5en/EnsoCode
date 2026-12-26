// bench-remote-screen-latency.mjs 的手机端：挂真实 ScreenLiveView，记下圆点、发出的移动和视频里的光标各在什么时候出现。
import {
  createBrowserDirectPeerFactory,
  createFrameReplay,
  DirectLink,
  type DirectSignal,
} from '@enso/pair';
import type { RemoteScreenInputCommand } from '@shared/computer/remoteScreen';
import { createRoot } from 'react-dom/client';
import { ScreenLiveView } from '@/components/remoteScreen/ScreenLiveView';

type Ipc = {
  send(channel: string, value: unknown): void;
  invoke(channel: string, ...args: unknown[]): Promise<unknown>;
  on(channel: string, listener: (event: unknown, value: never) => void): void;
};
const { ipcRenderer } = (
  window as unknown as { require(name: string): { ipcRenderer: Ipc } }
).require('electron');

const params = new URLSearchParams(location.search);
const fps = Number(params.get('fps'));
const mode = params.get('mode') ?? 'mouse';
const transport = params.get('transport') ?? 'webrtc';
localStorage.setItem('enso-remote-screen-low-latency', params.get('lowLatency') ?? 'false');
localStorage.setItem(
  'enso-remote-screen-quality',
  JSON.stringify({ maxWidth: 3840, maxHeight: 2160, fps, quality: 82 })
);
localStorage.setItem('enso-remote-screen-trackpad', mode === 'scroll' ? 'false' : 'true');
localStorage.setItem('enso-remote-screen-touch-scroll', 'true');
localStorage.setItem(`enso-touch-guide-seen:${mode === 'scroll' ? 'touch' : 'trackpad'}`, '1');
const wall = (t = performance.now()) => performance.timeOrigin + t;

let peer: RTCPeerConnection | null = null;
const RealPeer = window.RTCPeerConnection;
const linkPeers = createBrowserDirectPeerFactory();

// ---------- 直连通道：与 PairClient 同样的发送队列、防重放与封帧 ----------

const key = new Uint8Array(32).fill(7);
const replay = createFrameReplay();
const waiting = new Map<number, (data: unknown) => void>();
let sendQueue = Promise.resolve();
let receiveQueue = Promise.resolve();
let rpcId = 0;
let direct = false;
const link = new DirectLink({
  role: 'guest',
  factory: linkPeers,
  sendSignal: (signal) => ipcRenderer.send('pair', signal),
  onFrame: (frame) => {
    receiveQueue = receiveQueue.then(async () => {
      const message = (await replay.open(key, frame)) as { id: number; data: unknown } | undefined;
      if (!message) return;
      waiting.get(message.id)?.(message.data);
      waiting.delete(message.id);
    });
  },
  onTransportChange: (transport) => {
    direct = transport === 'direct';
  },
  onResync: () => {},
});
ipcRenderer.on('pair', (_event, signal: DirectSignal) => link.handleSignal(signal));

const sends: Array<{ t: number; fx: number }> = [];
/** 连接时间线：手机侧各阶段，和电脑端共用 Date.now() 这个钟 */
const timeline: Array<{ at: number; what: string }> = [];
const mark = (what: string, at = Date.now()) => timeline.push({ at, what });
let firstJpegSeen = false;
const scrollSends: Array<{ t: number; dx: number; dy: number }> = [];
/** 最近一帧图片到达页面的时刻 */
let lastFrameAt = 0;
const call =
  (name: string) =>
  (...args: unknown[]) =>
    ipcRenderer.invoke('screen', name, args);
const api = {
  ...Object.fromEntries(
    ['listSources', 'stop', 'updateOptions', 'nudge', 'ack'].map((name) => [name, call(name)])
  ),
  start: (opts: unknown) => {
    mark('start sent');
    return call('start')(opts).then((res) => {
      mark('start returned');
      return res;
    });
  },
  signal: (signal: { kind: string }) => {
    mark(`signal ${signal.kind} sent`);
    return call('signal')(signal).then((res) => {
      mark(`signal ${signal.kind} returned`);
      return res;
    });
  },
  listApps: async () => ({ ok: true, apps: [] }),
  input: (sessionId: string, command: RemoteScreenInputCommand) =>
    new Promise((resolve) => {
      if (command.kind === 'move') sends.push({ t: wall(), fx: command.fx });
      if (command.kind === 'scroll')
        scrollSends.push({ t: wall(), dx: command.dx, dy: command.dy });
      rpcId += 1;
      const id = rpcId;
      waiting.set(id, resolve);
      sendQueue = sendQueue.then(async () => {
        const frame = await replay.seal(key, {
          type: 'rpc-invoke',
          cid: 'bench',
          id,
          ch: 'remote-screen:input',
          args: [sessionId, command],
        });
        if (!link.send(frame)) throw new Error('direct link refused a frame');
      });
    }),
  onFrame: (cb: (frame: never) => void) => {
    ipcRenderer.on('screen-frame', (_event, frame) => {
      if (!firstJpegSeen) {
        firstJpegSeen = true;
        mark('first jpeg received');
      }
      lastFrameAt = wall();
      cb(frame);
    });
    return () => undefined;
  },
  onEvent: (cb: (event: never) => void) => {
    ipcRenderer.on('screen-event', (_event, event) => {
      const kind = (event as { kind?: string }).kind;
      if (kind && kind !== 'pulse' && kind !== 'webrtc-ice') mark(`event ${kind}`);
      cb(event);
    });
    return () => undefined;
  },
};
(window as unknown as { electronAPI: unknown }).electronAPI = {
  remoteScreen: api,
  remote: {},
};
window.RTCPeerConnection = function Peer(config: RTCConfiguration) {
  peer = new RealPeer({ ...config, iceServers: [] });
  mark('video pc created');
  peer.addEventListener('iceconnectionstatechange', () =>
    mark(`phone ice ${peer?.iceConnectionState}`)
  );
  peer.addEventListener('connectionstatechange', () => mark(`phone conn ${peer?.connectionState}`));
  peer.addEventListener('track', () => mark('phone track'));
  return peer;
} as unknown as typeof RTCPeerConnection;

/** 画面模式与视频首帧：界面自己切到 webrtc 的时刻就是用户看到视频的时刻 */
function watchConnect() {
  const attach = () => {
    const video = q<HTMLVideoElement>('screen-video-layer');
    if (video && video.dataset.benchWatched !== '1') {
      video.dataset.benchWatched = '1';
      video.addEventListener('loadeddata', () => mark('video loadeddata'));
      video.addEventListener('playing', () => mark('video playing'));
      video.addEventListener('resize', () =>
        mark(`video size ${video.videoWidth}x${video.videoHeight}`)
      );
    }
    const img = q<HTMLImageElement>('screen-jpeg-layer');
    if (img && img.dataset.benchWatched !== '1') {
      img.dataset.benchWatched = '1';
      img.addEventListener('load', () => mark('jpeg painted'));
    }
    const live = q('remote-screen-live');
    if (live && live.getAttribute('data-mode') === 'webrtc' && !shownWebrtc) {
      shownWebrtc = true;
      mark('ui mode webrtc');
    }
  };
  let shownWebrtc = false;
  new MutationObserver(attach).observe(document.body, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['data-mode', 'src'],
  });
  attach();
}

// ---------- 记录 ----------

const q = <T extends Element>(name: string) => document.querySelector<T>(`[data-enso="${name}"]`);
const until = async (ready: () => unknown, what: string) => {
  const end = Date.now() + 15_000;
  while (!ready()) {
    if (Date.now() > end) throw new Error(`timeout: ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
};
const dots: Array<{ event: number; handled: number; painted: number; fx: number }> = [];
const frames: Array<{ id: number; received: number; composed: number; shown: number }> = [];
/** 手指每次移动的事件时刻和页面处理时刻，滚动时用来量「手指→发出」 */
const fingers: Array<{ event: number; handled: number; y: number }> = [];

/** 每帧的发送端时间戳（90 kHz）和到达时刻，给卡顿识别定阈值用 */
const arrivals: Array<[rtp: number, at: number]> = [];

/** 每秒一次的接收统计：帧有多大、一帧的包陆续到了多久 */
const received: Array<Record<string, number>> = [];
const RECEIVED_FIELDS = [
  'bytesReceived',
  'framesDecoded',
  'totalAssemblyTime',
  'framesAssembledFromMultiplePackets',
  'jitter',
  'packetsLost',
  'packetsReceived',
  'nackCount',
  'retransmittedPacketsReceived',
  'freezeCount',
] as const;
setInterval(async () => {
  (await peer?.getStats())?.forEach((e) => {
    if (e.type !== 'inbound-rtp') return;
    received.push({ t: wall(), ...Object.fromEntries(RECEIVED_FIELDS.map((f) => [f, e[f]])) });
  });
}, 1_000);

/** 卡顿提示第一次出来的时刻 */
let hintAt: number | null = null;
new MutationObserver(() => {
  if (hintAt === null && document.querySelector('[data-enso="screen-stutter-hint"]')) {
    hintAt = wall();
  }
}).observe(document, { childList: true, subtree: true });

function watchFrames(video: HTMLVideoElement) {
  const canvas = document.createElement('canvas');
  canvas.width = 12;
  canvas.height = 1;
  const g = canvas.getContext('2d', { willReadFrequently: true }) as CanvasRenderingContext2D;
  const read = (_now: number, meta: VideoFrameCallbackMetadata) => {
    if (meta.rtpTimestamp !== undefined && meta.receiveTime !== undefined) {
      arrivals.push([meta.rtpTimestamp, Math.round(wall(meta.receiveTime) * 10) / 10]);
    }
    const k = video.videoWidth / 1512;
    g.drawImage(video, 0, 12 * k, 576 * k, 24 * k, 0, 0, 12, 1);
    const d = g.getImageData(0, 0, 12, 1).data;
    let id = 0;
    let ones = 0;
    for (let i = 0; i < 11; i += 1) {
      if (d[i * 4] > 127) {
        id |= 1 << i;
        ones += 1;
      }
    }
    if (d[44] > 127 === (ones % 2 === 0)) {
      frames.push({
        id,
        received: wall(meta.receiveTime),
        composed: wall(meta.presentationTime),
        shown: wall(meta.expectedDisplayTime),
      });
    }
    video.requestVideoFrameCallback(read);
  };
  video.requestVideoFrameCallback(read);
}

/** 手指该把光标带到哪，按手指坐标推算，不读圆点：圆点自己会晚，拿它当准会少算它晚的那一段 */
function watchDot() {
  const surface = q<HTMLElement>('screen-surface') as HTMLElement;
  const read = () => {
    const dot = q('screen-virtual-cursor')?.getBoundingClientRect();
    const picture = q('screen-video-layer')?.getBoundingClientRect();
    if (!dot || !picture) return Number.NaN;
    return (dot.left + dot.width / 2 - picture.left) / picture.width;
  };
  let start = { x: 0, fx: 0 };
  surface.addEventListener('pointerdown', (ev) => {
    start = { x: ev.clientX, fx: read() };
  });
  surface.addEventListener('pointermove', (ev) => {
    const dx = ev.clientX - start.x;
    if (Math.abs(dx) < 10) return;
    const width = q('screen-stage')?.getBoundingClientRect().width ?? 1;
    const dot = {
      event: wall(ev.timeStamp),
      handled: wall(),
      painted: Number.NaN,
      fx: start.fx + (dx / width) * 1.4,
    };
    dots.push(dot);
    const check = (at: number) => {
      if ((read() - dot.fx) * Math.sign(dx) >= -1e-4) dot.painted = wall(at);
      else if (wall(at) - dot.event < 300) requestAnimationFrame(check);
    };
    requestAnimationFrame(check);
  });
}

function watchFingers() {
  const surface = q<HTMLElement>('screen-surface') as HTMLElement;
  surface.addEventListener(
    'pointermove',
    (ev) => {
      fingers.push({ event: wall(ev.timeStamp), handled: wall(), y: ev.clientY });
    },
    { passive: true }
  );
}

/** JPEG 对照：每张图解码、上屏的时刻，编号从图里的格子读 */
function watchJpeg() {
  const canvas = document.createElement('canvas');
  canvas.width = 12;
  canvas.height = 1;
  const g = canvas.getContext('2d', { willReadFrequently: true }) as CanvasRenderingContext2D;
  let img: HTMLImageElement | null = null;
  const hook = () => {
    const found = q<HTMLImageElement>('screen-jpeg-layer');
    if (!found || found === img) return;
    img = found;
    found.addEventListener('load', () => {
      const arrived = lastFrameAt;
      const composed = wall();
      const k = found.naturalWidth / 1512;
      if (!(k > 0)) return;
      g.drawImage(found, 0, 12 * k, 576 * k, 24 * k, 0, 0, 12, 1);
      const d = g.getImageData(0, 0, 12, 1).data;
      let id = 0;
      let ones = 0;
      for (let i = 0; i < 11; i += 1) {
        if (d[i * 4] > 127) {
          id |= 1 << i;
          ones += 1;
        }
      }
      if (d[44] > 127 !== (ones % 2 === 0)) return;
      requestAnimationFrame(() => frames.push({ id, received: arrived, composed, shown: wall() }));
    });
  };
  const timer = setInterval(hook, 50);
  hook();
  return () => clearInterval(timer);
}

const bench = {
  async start() {
    link.hostInfo({ capabilities: ['direct-v1'], iceServers: [] });
    link.peerOnline(true);
    await until(() => direct, 'direct link');
    await until(
      () =>
        q('remote-screen-live')?.getAttribute('data-mode') ===
        (transport === 'jpeg' ? 'jpeg' : 'webrtc'),
      'video'
    );
    if (transport === 'jpeg') {
      await until(() => q('screen-jpeg-layer'), 'jpeg frame');
      watchJpeg();
    } else {
      watchFrames(q<HTMLVideoElement>('screen-video-layer') as HTMLVideoElement);
    }
    if (mode === 'scroll') {
      watchFingers();
    } else {
      await until(() => q('screen-virtual-cursor'), 'cursor');
      watchDot();
    }
  },
  async stats() {
    const out: Record<string, number> = {};
    (await peer?.getStats())?.forEach((e) => {
      if (e.type !== 'inbound-rtp') return;
      out.jitter = e.jitterBufferDelay;
      out.jitterMin = e.jitterBufferMinimumDelay;
      out.emitted = e.jitterBufferEmittedCount;
      out.decode = e.totalDecodeTime;
      out.decoded = e.framesDecoded;
    });
    return out;
  },
  log: () => ({ dots, frames, sends, scrollSends, fingers, arrivals, received, hintAt }),
  timeline: () => timeline,
  /** 视频那一路收到了什么：没收到包还是收到了解不出，故障排查用 */
  peerStats: async () => {
    const out: Record<string, number | string> = {};
    const stats = await peer?.getStats();
    stats?.forEach((e) => {
      if (e.type === 'inbound-rtp' && e.kind === 'video') {
        for (const key of [
          'packetsReceived',
          'framesReceived',
          'framesDecoded',
          'keyFramesDecoded',
          'freezeCount',
          'jitterBufferEmittedCount',
        ]) {
          out[key] = e[key] as number;
        }
      }
    });
    out.connectionState = peer?.connectionState ?? 'none';
    return out;
  },
};
(window as unknown as { bench: typeof bench }).bench = bench;
watchConnect();

createRoot(document.getElementById('root') as HTMLElement).render(
  <ScreenLiveView minimized={false} onMinimize={() => {}} onExpand={() => {}} onClose={() => {}} />
);
