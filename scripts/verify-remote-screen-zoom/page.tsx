// verify-remote-screen-zoom.mjs 的页面端：挂真实 ScreenLiveView，主机是假的，画面是 canvas。
// 量的都是渲染结果（getBoundingClientRect）与真正发给主机的指令，不调用被测的换算函数。
import type {
  RemoteScreenEvent,
  RemoteScreenFrame,
  RemoteScreenInputCommand,
  RemoteScreenScaleMode,
} from '@shared/computer/remoteScreen';
import { createRoot } from 'react-dom/client';
import { ScreenLiveView } from '@/components/remoteScreen/ScreenLiveView';
import { markTouchGuideSeen } from '@/components/remoteScreen/touchGuideSeen';

const params = new URLSearchParams(location.search);
const transport = params.get('transport') === 'jpeg' ? 'jpeg' : 'webrtc';
const label = params.get('label') ?? transport;
const only = params.get('only');

const SOURCES = {
  'display:1': { name: 'Display 1', width: 1512, height: 982, native: 2, hue: 215 },
  'window:7': { name: 'Portrait window', width: 480, height: 900, native: 2, hue: 150 },
} as const;
type SourceId = keyof typeof SOURCES;

// ---------- 假主机 ----------

const canvas = document.createElement('canvas');
const g = canvas.getContext('2d') as CanvasRenderingContext2D;
let sourceId: SourceId = 'display:1';
let budget = { maxWidth: 1920, maxHeight: 1200 };
let sessions = 0;
let sessionId = '';
let seq = 0;
let hostPeer: RTCPeerConnection | null = null;
let onFrame: ((frame: RemoteScreenFrame) => void) | null = null;
let onEvent: ((event: RemoteScreenEvent) => void) | null = null;
const inputs: RemoteScreenInputCommand[] = [];
const inputTimes: number[] = [];
/** 手指事件产生到移动指令发出隔了多久 */
const moveLags: number[] = [];
let lastTouchAt = 0;
addEventListener('pointermove', (ev) => (lastTouchAt = ev.timeStamp), true);

// 与桌面端一致：不超过源的物理像素，也不超过协商上限；上限的长短边跟着画面朝向走
function resizeCapture() {
  const s = SOURCES[sourceId];
  const w = s.width * s.native;
  const h = s.height * s.native;
  const long = Math.max(budget.maxWidth, budget.maxHeight);
  const short = Math.min(budget.maxWidth, budget.maxHeight);
  const k = Math.min(1, (w >= h ? long : short) / w, (w >= h ? short : long) / h);
  canvas.width = Math.round(w * k);
  canvas.height = Math.round(h * k);
}

function pointSize() {
  const s = SOURCES[sourceId];
  const k = Math.min(1, budget.maxWidth / s.width, budget.maxHeight / s.height);
  return { width: Math.round(s.width * k), height: Math.round(s.height * k) };
}

/** 真电脑的画面里带着系统光标 */
let mouse: { fx: number; fy: number } | null = null;
function paintMouse(w: number, h: number) {
  if (!mouse) return;
  const k = w / SOURCES[sourceId].width;
  g.save();
  g.translate(mouse.fx * w, mouse.fy * h);
  g.scale(k, k);
  g.beginPath();
  for (const [x, y] of [
    [0, 0],
    [0, 17],
    [4, 13],
    [7, 20],
    [10, 19],
    [7, 12],
    [12, 12],
  ])
    g.lineTo(x, y);
  g.closePath();
  g.fillStyle = '#000';
  g.strokeStyle = '#fff';
  g.lineWidth = 1.5;
  g.fill();
  g.stroke();
  g.restore();
}

let tick = 0;
function paint() {
  const { width: w, height: h } = canvas;
  const { hue, name } = SOURCES[sourceId];
  const cols = 12;
  const rows = Math.round((cols * h) / w);
  for (let c = 0; c < cols; c++) {
    for (let r = 0; r < rows; r++) {
      g.fillStyle = `hsl(${hue + c * 6} 55% ${(c + r) % 2 ? 34 : 44}%)`;
      g.fillRect((c * w) / cols, (r * h) / rows, w / cols + 1, h / rows + 1);
      g.fillStyle = '#fff';
      g.font = `${Math.round(w / 48)}px sans-serif`;
      g.fillText(`${c},${r}`, ((c + 0.25) * w) / cols, ((r + 0.6) * h) / rows);
    }
  }
  g.strokeStyle = '#facc15';
  g.lineWidth = w / 100;
  g.strokeRect(g.lineWidth / 2, g.lineWidth / 2, w - g.lineWidth, h - g.lineWidth);
  g.fillStyle = '#000a';
  g.fillRect(w * 0.25, h * 0.44, w * 0.5, h * 0.12);
  g.fillStyle = '#fff';
  g.font = `bold ${Math.round(w / 22)}px sans-serif`;
  g.textAlign = 'center';
  g.fillText(name, w / 2, h * 0.52);
  g.textAlign = 'left';
  tick += 1;
  g.fillStyle = tick % 2 ? '#fff' : '#f00';
  g.fillRect(w * 0.02, h * 0.02, w * 0.01, w * 0.01);
  paintMouse(w, h);
}

function sendJpeg() {
  if (!sessionId || !onFrame) return;
  seq += 1;
  onFrame({
    sessionId,
    seq,
    sourceId,
    mimeType: 'image/jpeg',
    data: canvas.toDataURL('image/jpeg', 0.7).split(',')[1],
    width: canvas.width,
    height: canvas.height,
    ts: Date.now(),
  });
}

setInterval(() => {
  paint();
  if (hostPeer?.connectionState !== 'connected') sendJpeg();
}, 120);

// 默认编码在模拟器里发送端会自己停住，固定 VP8
async function offer() {
  hostPeer?.close();
  const pc = new RTCPeerConnection();
  hostPeer = pc;
  const sid = sessionId;
  const track = canvas.captureStream(12).getVideoTracks()[0];
  const tx = pc.addTransceiver(track, { direction: 'sendonly' });
  const vp8 = RTCRtpReceiver.getCapabilities('video')?.codecs.filter((c) =>
    /VP8/i.test(c.mimeType)
  );
  if (vp8?.length) tx.setCodecPreferences(vp8);
  pc.onicecandidate = (ev) => {
    if (!ev.candidate) return;
    onEvent?.({
      kind: 'webrtc-ice',
      sessionId: sid,
      candidate: ev.candidate.candidate,
      sdpMid: ev.candidate.sdpMid,
      sdpMLineIndex: ev.candidate.sdpMLineIndex,
    });
  };
  await pc.setLocalDescription(await pc.createOffer());
  onEvent?.({ kind: 'webrtc-offer', sessionId: sid, sdp: pc.localDescription?.sdp ?? '' });
}

const pendingIce: RTCIceCandidateInit[] = [];
const ok = { ok: true as const };
const api = {
  listSources: async () => ({
    enabled: true,
    platform: 'darwin',
    permissionGranted: true,
    inputEnabled: true,
    displays: [
      {
        kind: 'display',
        id: 'display:1',
        x: 0,
        y: 0,
        scaleFactor: 2,
        primary: true,
        ...SOURCES['display:1'],
      },
    ],
    windows: [
      {
        kind: 'window',
        id: 'window:7',
        app: 'Harness',
        x: 40,
        y: 40,
        primary: false,
        ...SOURCES['window:7'],
      },
    ],
  }),
  start: async (o: { sourceId: string; maxWidth: number; maxHeight: number }) => {
    sessions += 1;
    sessionId = `s${sessions}`;
    sourceId = o.sourceId in SOURCES ? (o.sourceId as SourceId) : 'display:1';
    budget = { maxWidth: o.maxWidth, maxHeight: o.maxHeight };
    resizeCapture();
    paint();
    return { ok: true, sessionId, sourceId, ...pointSize() };
  },
  stop: async () => ok,
  switchSource: async (_sid: string, id: SourceId) => {
    sourceId = id;
    resizeCapture();
    paint();
    return { ok: true, sourceId, ...pointSize() };
  },
  updateOptions: async (
    _sid: string,
    o: { maxWidth: number; maxHeight: number; fps: number; quality: number }
  ) => {
    budget = { maxWidth: o.maxWidth, maxHeight: o.maxHeight };
    resizeCapture();
    paint();
    return { ok: true, fps: o.fps, quality: o.quality, ...pointSize() };
  },
  nudge: async () => ok,
  listApps: async () => ({ ok: true, apps: [] }),
  ack: () => undefined,
  input: async (_sid: string, command: RemoteScreenInputCommand) => {
    inputs.push(command);
    inputTimes.push(performance.now());
    if (command.kind === 'move') {
      mouse = { fx: command.fx, fy: command.fy };
      moveLags.push(performance.now() - lastTouchAt);
    }
    return ok;
  },
  signal: async (sig: {
    kind: string;
    sdp?: string;
    candidate?: string;
    sdpMid?: string | null;
    sdpMLineIndex?: number | null;
  }) => {
    if (sig.kind === 'request-offer' && transport === 'webrtc') void offer();
    if (sig.kind === 'answer' && hostPeer) {
      await hostPeer.setRemoteDescription({ type: 'answer', sdp: sig.sdp ?? '' });
      for (const c of pendingIce.splice(0))
        await hostPeer.addIceCandidate(c).catch(() => undefined);
    }
    if (sig.kind === 'ice') {
      const c = { candidate: sig.candidate, sdpMid: sig.sdpMid, sdpMLineIndex: sig.sdpMLineIndex };
      if (hostPeer?.remoteDescription) await hostPeer.addIceCandidate(c).catch(() => undefined);
      else pendingIce.push(c);
    }
    if (sig.kind === 'downgrade') {
      hostPeer?.close();
      hostPeer = null;
    }
    return ok;
  },
  onFrame: (cb: typeof onFrame) => {
    onFrame = cb;
    return () => {
      onFrame = null;
    };
  },
  onEvent: (cb: typeof onEvent) => {
    onEvent = cb;
    return () => {
      onEvent = null;
    };
  },
};
(window as unknown as { electronAPI: unknown }).electronAPI = {
  remoteScreen: api,
  // 手机页没有原生平台，按网页处理
  remote: {},
};

// ---------- 测量 ----------

interface Box {
  l: number;
  t: number;
  w: number;
  h: number;
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const frame = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
const q = <T extends Element>(name: string) => document.querySelector<T>(`[data-enso="${name}"]`);
const box = (el: Element): Box => {
  const r = el.getBoundingClientRect();
  return { l: r.left, t: r.top, w: r.width, h: r.height };
};
const stageEl = () => q<HTMLDivElement>('screen-stage') as HTMLDivElement;
const stage = () => box(stageEl());
const mode = () => q('remote-screen-live')?.getAttribute('data-mode');
const media = () =>
  box(q(mode() === 'webrtc' ? 'screen-video-layer' : 'screen-jpeg-layer') as Element);
const shown = () => Number.parseFloat(q('screen-zoom-badge')?.textContent ?? '1');
const fmt = (b: Box) => `${b.w.toFixed(1)}x${b.h.toFixed(1)}@${b.l.toFixed(1)},${b.t.toFixed(1)}`;

const results: { label: string; ok: boolean; detail: string }[] = [];
function check(name: string, pass: boolean, detail: string) {
  results.push({ label: `${label} ${name}`, ok: pass, detail });
}
const near = (a: number, b: number, eps = 1) => Math.abs(a - b) <= eps;

async function until(fn: () => unknown, what: string, ms = 15000) {
  void fetch('/__progress', { method: 'POST', body: what });
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (fn()) return;
    await sleep(60);
  }
  throw new Error(`timeout: ${what}`);
}

function fire(type: string, id: number, x: number, y: number) {
  stageEl().dispatchEvent(
    new PointerEvent(type, {
      pointerId: id,
      pointerType: 'touch',
      isPrimary: id === 11,
      clientX: x,
      clientY: y,
      button: type === 'pointermove' ? -1 : 0,
      buttons: type === 'pointerup' ? 0 : 1,
      bubbles: true,
      cancelable: true,
    })
  );
}

/** 每一轴：该大就铺满不露黑边，该小就居中 */
function boundsOk(s: Box, m: Box) {
  const axis = (sl: number, sw: number, ml: number, mw: number) =>
    mw > sw + 0.5
      ? ml <= sl + 0.6 && ml + mw >= sl + sw - 0.6
      : near(ml + mw / 2, sl + sw / 2, 0.6);
  return axis(s.l, s.w, m.l, m.w) && axis(s.t, s.h, m.t, m.h);
}

/** 两指中点下的内容不动；只有贴到边界或该轴居中时才允许偏离 */
function anchorOk(s: Box, before: Box, after: Box, x: number, y: number) {
  const axis = (
    p: number,
    sl: number,
    sw: number,
    bl: number,
    bw: number,
    al: number,
    aw: number
  ) => {
    const at = al + ((p - bl) / bw) * aw;
    const pinned = aw <= sw + 1 || near(al, sl) || near(al + aw, sl + sw);
    return near(at, p) || pinned;
  };
  return (
    axis(x, s.l, s.w, before.l, before.w, after.l, after.w) &&
    axis(y, s.t, s.h, before.t, before.h, after.t, after.h)
  );
}

async function pinch(name: string, base: Box, from: number, to: number, fx = 0.6, fy = 0.55) {
  const s = stage();
  const x = s.l + s.w * fx;
  const y = s.t + s.h * fy;
  const d0 = 60;
  const start = media();
  fire('pointerdown', 11, x - d0 / 2, y);
  fire('pointerdown', 12, x + d0 / 2, y);
  // 头 10px 用来分辨张合、滑动和轻点，画面还不动；先越过去，再从起始间距量起
  fire('pointermove', 11, x - d0 / 2 - 12, y);
  fire('pointermove', 12, x + d0 / 2 + 12, y);
  let worst = 0;
  let boundsBad = '';
  let anchorBad = '';
  const steps = 8;
  for (let i = 0; i <= steps; i++) {
    const z = from + ((to - from) * i) / steps;
    const d = (d0 * z) / from;
    fire('pointermove', 11, x - d / 2, y);
    fire('pointermove', 12, x + d / 2, y);
    await frame();
    // 机器忙时 React 可能晚几帧才提交；真放不大的话等多久都不会对上
    const off = () => Math.max(Math.abs(media().w - base.w * z), Math.abs(media().h - base.h * z));
    for (let n = 0; n < 15 && off() > 1; n++) await frame();
    const m = media();
    worst = Math.max(worst, Math.abs(m.w - base.w * z), Math.abs(m.h - base.h * z));
    if (!boundsOk(s, m)) boundsBad ||= `z=${z.toFixed(2)} ${fmt(m)}`;
    if (!anchorOk(s, start, m, x, y)) anchorBad ||= `z=${z.toFixed(2)} ${fmt(m)}`;
  }
  const held = media();
  check(
    `${name} ${from}→${to}× 每一步宽高=1×尺寸×倍率`,
    worst <= 1,
    `最大误差 ${worst.toFixed(2)}px，末尾 ${fmt(held)}，1× ${fmt(base)}`
  );
  check(`${name} ${from}→${to}× 不露黑边/居中`, !boundsBad, boundsBad || fmt(held));
  check(`${name} ${from}→${to}× 两指中点不动`, !anchorBad, anchorBad || 'ok');
  const badge = to > 1.01 ? shown() : 1;
  check(`${name} ${to}× 徽标`, near(badge, to, 0.051), `徽标 ${badge}`);
  fire('pointerup', 11, x, y);
  await frame();
  fire('pointerup', 12, x, y);
  await frame();
  const released = media();
  await sleep(1100); // 等自适应分辨率重新协商、新帧到达
  const settled = media();
  const drift = (b: Box) =>
    Math.max(
      Math.abs(b.w - held.w),
      Math.abs(b.h - held.h),
      Math.abs(b.l - held.l),
      Math.abs(b.t - held.t)
    );
  check(
    `${name} ${to}× 松手与换流后不跳`,
    drift(released) <= 1 && drift(settled) <= 1,
    `松手 ${drift(released).toFixed(2)}px，1.1 秒后 ${drift(settled).toFixed(2)}px`
  );
}

async function pan(dx: number, dy: number) {
  const s = stage();
  const x = s.l + s.w / 2;
  const y = s.t + s.h / 2;
  fire('pointerdown', 11, x - 40, y);
  fire('pointerdown', 12, x + 40, y);
  for (let i = 1; i <= 8; i++) {
    fire('pointermove', 11, x - 40 + (dx * i) / 8, y + (dy * i) / 8);
    fire('pointermove', 12, x + 40 + (dx * i) / 8, y + (dy * i) / 8);
    await frame();
  }
  fire('pointerup', 11, x - 40 + dx, y + dy);
  fire('pointerup', 12, x + 40 + dx, y + dy);
  await frame();
}

/** 从量到的画面矩形反推该点，与主机收到的比例比较；误差按屏幕像素算 */
async function inputPoints(name: string) {
  const s = stage();
  const m = media();
  const spot = (fx: number, fy: number) => {
    const l = Math.max(s.l, m.l);
    const r = Math.min(s.l + s.w - 60, m.l + m.w);
    const t = Math.max(s.t, m.t);
    const b = Math.min(s.t + s.h, m.t + m.h);
    const x = l + (r - l) * fx;
    const y = t + (b - t) * fy;
    return { x, y, fx: (x - m.l) / m.w, fy: (y - m.t) / m.h };
  };
  const off = (c: { fx: number; fy: number } | undefined, p: { fx: number; fy: number }) =>
    c ? Math.hypot((c.fx - p.fx) * m.w, (c.fy - p.fy) * m.h) : Number.POSITIVE_INFINITY;

  let worst = 0;
  for (const [a, b] of [
    [0.2, 0.3],
    [0.8, 0.75],
  ]) {
    const p = spot(a, b);
    inputs.length = 0;
    fire('pointerdown', 11, p.x, p.y);
    await sleep(30);
    fire('pointerup', 11, p.x, p.y);
    await sleep(420);
    const tap = inputs.find((c) => c.kind === 'tap') as { fx: number; fy: number } | undefined;
    worst = Math.max(worst, off(tap, p));
  }
  check(`${name} 点击落点`, worst <= 1, `偏差 ${worst.toFixed(2)}px`);

  const from = spot(0.3, 0.35);
  const to = spot(0.7, 0.65);
  inputs.length = 0;
  fire('pointerdown', 11, from.x, from.y);
  await sleep(700);
  for (let i = 1; i <= 5; i++) {
    fire('pointermove', 11, from.x + ((to.x - from.x) * i) / 5, from.y + ((to.y - from.y) * i) / 5);
    await frame();
  }
  fire('pointerup', 11, to.x, to.y);
  await sleep(80);
  const [pressed, released] = dragEnds();
  const dragOff =
    pressed && released
      ? Math.max(off(pressed, from), off(released, to))
      : Number.POSITIVE_INFINITY;
  const still = near(media().l, m.l) && near(media().t, m.t);
  check(`${name} 长按拖选落点`, dragOff <= 1 && still, `偏差 ${dragOff.toFixed(2)}px`);

  // Chromium 把滚轮事件的坐标截成整数，用整数点才量得准
  const { x: wx, y: wy } = spot(0.6, 0.4);
  const wheelX = Math.floor(wx);
  const wheelY = Math.floor(wy);
  const w = { x: wheelX, y: wheelY, fx: (wheelX - m.l) / m.w, fy: (wheelY - m.t) / m.h };
  inputs.length = 0;
  stageEl().dispatchEvent(
    new WheelEvent('wheel', {
      clientX: w.x,
      clientY: w.y,
      deltaY: 40,
      bubbles: true,
      cancelable: true,
    })
  );
  await sleep(60);
  const scroll = inputs.find((c) => c.kind === 'scroll') as { fx: number; fy: number } | undefined;
  check(`${name} 滚轮落点`, off(scroll, w) <= 1, `偏差 ${off(scroll, w).toFixed(2)}px`);
}

async function shot(name: string) {
  await frame();
  await fetch(`/__shot?name=${encodeURIComponent(name)}`, { method: 'POST' });
}

async function setScale(m: RemoteScreenScaleMode) {
  q<HTMLButtonElement>('screen-more-toggle')?.click();
  await until(() => q('screen-scale-toggle'), 'more menu');
  q<HTMLButtonElement>('screen-scale-toggle')?.click();
  await until(() => q(`screen-scale-mode-${m}`), 'scale menu');
  q<HTMLButtonElement>(`screen-scale-mode-${m}`)?.click();
  await frame();
  q<HTMLButtonElement>('screen-more-toggle')?.click();
  await until(() => !q('screen-scale-menu'), 'scale menu closed');
  await sleep(900);
}

async function selectSource(id: SourceId) {
  if (sourceId === id) return;
  q<HTMLButtonElement>('screen-source-orb')?.click();
  const find = () =>
    [...document.querySelectorAll<HTMLButtonElement>('button')].find(
      (b) =>
        (id === 'window:7' ? /Portrait window/ : /显示器 1|Display 1/).test(b.textContent ?? '') &&
        b.dataset.enso !== 'screen-source-orb'
    );
  await until(find, `source ${id}`);
  find()?.click();
  await until(() => sourceId === id, `switched ${id}`);
  await settleSource();
}

async function settleSource() {
  const s = SOURCES[sourceId];
  const v = () => q<HTMLVideoElement>('screen-video-layer') as HTMLVideoElement;
  const i = () => q<HTMLImageElement>('screen-jpeg-layer');
  await until(() => {
    const ratio =
      mode() === 'webrtc'
        ? v().videoWidth / v().videoHeight
        : (i()?.naturalWidth ?? 0) / (i()?.naturalHeight ?? 1);
    return near(ratio, s.width / s.height, 0.02);
  }, 'picture of new source');
  await sleep(1000);
}

/** 不依赖被测代码的 1× 期望尺寸 */
function expectedBase(m: RemoteScreenScaleMode) {
  const s = stage();
  const src = SOURCES[sourceId];
  const k =
    m === 'original' ? 1 : (m === 'fit' ? Math.min : Math.max)(s.w / src.width, s.h / src.height);
  return { w: src.width * k, h: src.height * k };
}

async function resetByBadge(name: string, base: Box) {
  q<HTMLButtonElement>('screen-zoom-badge')?.click();
  await frame();
  const m = media();
  check(
    `${name} 点徽标回到 1×`,
    near(m.w, base.w) && near(m.h, base.h) && !q('screen-zoom-badge'),
    fmt(m)
  );
}

async function combo(id: SourceId, m: RemoteScreenScaleMode) {
  await selectSource(id);
  await setScale(m);
  const name = `${id === 'display:1' ? '显示器' : '竖窗'}/${m}`;
  const base = media();
  const want = expectedBase(m);
  check(
    `${name} 1× 尺寸`,
    near(base.w, want.w) && near(base.h, want.h),
    `${fmt(base)} 期望 ${want.w.toFixed(1)}x${want.h.toFixed(1)}`
  );
  await pinch(name, base, 1, 1.5);
  await pinch(name, base, 1.5, 3, 0.35, 0.4);
  if (m === 'fit') await shot(`3x-${id === 'display:1' ? 'display' : 'window'}`);
  await inputPoints(`${name} 3×`);
  await pan(-5000, -5000);
  const s = stage();
  check(`${name} 3× 拖到右下角`, boundsOk(s, media()), fmt(media()));
  await inputPoints(`${name} 3× 右下角`);
  await pan(5000, 5000);
  check(`${name} 3× 拖到左上角`, boundsOk(s, media()), fmt(media()));
  await pinch(name, base, 3, 4);
  await pinch(name, base, 4, 2, 0.5, 0.5);
  await resetByBadge(name, base);
}

/** 容器变大变小（工具栏收起再出现）：倍率保留，位置夹回 */
async function resizeStage() {
  await selectSource('display:1');
  await setScale('fill');
  const s0 = stage();
  await pinch('改容器前', media(), 1, 2);
  await pan(-5000, -5000);
  const bar = q<HTMLElement>('screen-toolbar') as HTMLElement;
  for (const [step, display] of [
    ['工具栏收起', 'none'],
    ['工具栏恢复', ''],
  ]) {
    bar.style.display = display;
    await sleep(900);
    const s = stage();
    const want = expectedBase('fill');
    const m = media();
    check(
      `${step}后倍率保留且不露黑边`,
      near(m.w, want.w * 2) &&
        near(m.h, want.h * 2) &&
        boundsOk(s, m) &&
        (display === '' || s.h > s0.h + 20),
      `舞台 ${fmt(s)} 画面 ${fmt(m)}`
    );
  }
  await inputPoints('改容器后');
  q<HTMLButtonElement>('screen-zoom-badge')?.click();
}

/** 断线重连：倍率与画面仍一致 */
async function reconnect() {
  await setScale('fit');
  await pinch('重连前', media(), 1, 2);
  onEvent?.({ kind: 'stopped', sessionId, reason: 'host-disconnected' });
  await sleep(200);
  const again = () =>
    [...document.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      /重新连接|重试|Reconnect|Retry/.test(b.textContent ?? '')
    );
  await until(again, 'reconnect button');
  const before = sessions;
  again()?.click();
  await until(() => sessions > before, 'new session');
  await until(() => mode() === transport, `back to ${transport}`);
  await settleSource();
  const want = expectedBase('fit');
  const z = shown();
  const m = media();
  check(
    '重连后画面=倍率',
    near(m.w, want.w * z) && near(m.h, want.h * z) && boundsOk(stage(), m),
    `徽标 ${z} ${fmt(m)}`
  );
  await inputPoints('重连后');
}

// ---------- 真实触摸 ----------

type Finger = { id: number; x: number; y: number };
type TouchStep = {
  type: 'touchStart' | 'touchMove' | 'touchEnd';
  touchPoints: Finger[];
  wait?: number;
};
/** start/move 传还按着的全部手指；end 传要抬起的那根，空数组是全部抬起 */
async function touchSteps(steps: TouchStep[]) {
  await fetch('/__touch', { method: 'POST', body: JSON.stringify(steps) });
  await frame();
}
const touch = (type: TouchStep['type'], touchPoints: Finger[]) =>
  touchSteps([{ type, touchPoints }]);
const pair = (x: number, y: number, d: number): Finger[] => [
  { id: 1, x: x - d / 2, y },
  { id: 2, x: x + d / 2, y },
];

async function twoFingers(
  from: { x: number; y: number; d: number },
  to: { x: number; y: number; d: number }
) {
  await touch('touchStart', pair(from.x, from.y, from.d));
  for (let i = 1; i <= 8; i++) {
    const at = (a: number, b: number) => a + ((b - a) * i) / 8;
    await touch('touchMove', pair(at(from.x, to.x), at(from.y, to.y), at(from.d, to.d)));
  }
  await touch('touchEnd', []);
  await sleep(60);
}

async function oneFinger(from: Finger, dx: number, dy: number, hold = 0) {
  await touch('touchStart', [from]);
  await sleep(hold);
  for (let i = 1; i <= 8 && (dx || dy); i++) {
    await touch('touchMove', [{ ...from, x: from.x + (dx * i) / 8, y: from.y + (dy * i) / 8 }]);
  }
  await sleep(150);
  await touch('touchEnd', []);
  await sleep(500);
}

const INPUT_MODES = { 触屏滚动: 'touch', 经典拖动: 'pointer', 触控板: 'trackpad' } as const;
type InputMode = keyof typeof INPUT_MODES;
async function setInputMode(m: InputMode) {
  for (const name of ['touch-toggle', `touch-mode-${INPUT_MODES[m]}`, 'touch-guide-done']) {
    q<HTMLButtonElement>(`screen-${name}`)?.click();
    await frame();
  }
}

const same = (a: Box, b: Box) =>
  near(a.l, b.l) && near(a.t, b.t) && near(a.w, b.w) && near(a.h, b.h);
const sent = () => [...new Set(inputs.map((c) => c.kind))].join('+') || '无';
const LIVE_DRAG = 'dragStart+dragMove+dragEnd';
/** 实时拖动在哪按下、在哪松开 */
const dragEnds = () =>
  (['dragStart', 'dragEnd'] as const).map(
    (kind) => inputs.find((c) => c.kind === kind) as { fx: number; fy: number } | undefined
  );

type MouseStep = {
  type: 'mouseMoved' | 'mousePressed' | 'mouseReleased';
  x: number;
  y: number;
  buttons?: number;
  wait?: number;
};
async function mouseSteps(steps: MouseStep[]) {
  await fetch('/__mouse', { method: 'POST', body: JSON.stringify(steps) });
  await frame();
}

/** 浏览器里的真实鼠标：悬停要带着电脑光标走，按住拖要边走边发，出了窗口松开也要让电脑松开 */
async function realMouse() {
  for (const m of ['触屏滚动', '经典拖动', '触控板'] as const) {
    await setInputMode(m);
    const box = media();
    const y = box.t + box.h / 2;
    const at = (part: number) => box.l + box.w * part;
    inputs.length = 0;
    await mouseSteps([0.2, 0.3, 0.4].map((p) => ({ type: 'mouseMoved', x: at(p), y, wait: 30 })));
    await sleep(60);
    check(`${m} 悬停带着光标走`, sent() === 'move' && inputs.length >= 3, `${inputs.length} 条`);

    inputs.length = 0;
    inputTimes.length = 0;
    await mouseSteps([
      { type: 'mousePressed', x: at(0.3), y },
      ...Array.from({ length: 12 }, (_, i) => ({
        type: 'mouseMoved' as const,
        x: at(0.3 + (i + 1) * 0.04),
        y,
        buttons: 1,
        wait: 40,
      })),
    ]);
    await sleep(60);
    const moves = inputs.filter((c) => c.kind === 'dragMove').length;
    const span = Math.round((inputTimes.at(-1) ?? 0) - (inputTimes[0] ?? 0));
    check(
      `${m} 松手前已按下并跟着走`,
      sent() === 'dragStart+dragMove' && moves >= 10,
      `${sent()} 移动 ${moves} 条，铺开 ${span}ms`
    );
    await mouseSteps([
      { type: 'mouseMoved', x: innerWidth + 200, y, buttons: 1, wait: 30 },
      { type: 'mouseReleased', x: innerWidth + 200, y, wait: 30 },
    ]);
    const [, released] = dragEnds();
    check(
      `${m} 出了窗口松开，停在画面边缘`,
      released?.fx === 1 && inputs.filter((c) => c.kind === 'dragEnd').length === 1,
      JSON.stringify(released)
    );
  }
}

async function gestures() {
  const s = stage();
  const cx = s.l + s.w / 2;
  const cy = s.t + s.h / 2;
  const finger = { id: 1, x: cx, y: cy };
  const singles: [string, () => Promise<void>][] = [
    ['轻点', () => oneFinger(finger, 0, 0)],
    ['滑动', () => oneFinger(finger, 40, 60)],
    ['长按', () => oneFinger(finger, 0, 0, 600)],
    ['长按后拖', () => oneFinger(finger, 40, 60, 600)],
  ];
  const playSingles = async () => {
    const out: string[] = [];
    for (const [, play] of singles) {
      inputs.length = 0;
      await play();
      out.push(sent());
    }
    return out;
  };

  for (const m of ['触屏滚动', '经典拖动', '触控板'] as const) {
    await setInputMode(m);
    const base = media();
    const atFit = await playSingles();
    inputs.length = 0;

    await twoFingers({ x: cx, y: cy, d: 60 }, { x: cx, y: cy, d: 180 });
    const zoomed = media();
    check(`${m} 捏合到 3×`, near(zoomed.w, base.w * 3, 2), fmt(zoomed));

    await twoFingers({ x: cx, y: cy, d: 100 }, { x: cx + 50, y: cy + 30, d: 100 });
    const panned = media();
    // 这一轴放得下就居中不动
    const pannedT = zoomed.h > s.h ? Math.min(zoomed.t + 30, s.t) : zoomed.t;
    check(
      `${m} 双指平移跟手`,
      same(panned, { ...zoomed, l: zoomed.l + 50, t: pannedT }),
      `${fmt(zoomed)} → ${fmt(panned)}`
    );
    if (m === '触屏滚动') await shot('pan');

    // 边捏边移：起始中点下的内容一直在两指中点下
    await twoFingers({ x: cx, y: cy, d: 120 }, { x: cx - 30, y: cy, d: 150 });
    const mixed = media();
    const under = mixed.l + ((cx - panned.l) / panned.w) * mixed.w;
    check(
      `${m} 边捏边移中点跟手`,
      near(mixed.w, panned.w * 1.25, 2) && near(under, cx - 30, 1.5),
      `中点偏差 ${(under - cx + 30).toFixed(2)}px ${fmt(mixed)}`
    );

    await twoFingers({ x: cx, y: cy, d: 100 }, { x: cx + 3000, y: cy + 3000, d: 100 });
    check(`${m} 拖过头不露黑边`, boundsOk(s, media()), fmt(media()));

    // 第一根已经滑了 30px，第二根才落下；之后先抬一根，剩下那根继续滑
    const downAt: number[] = [];
    const onDown = (ev: PointerEvent) => downAt.push(ev.timeStamp);
    addEventListener('pointerdown', onDown, true);
    const y = cy - 30;
    const late = { id: 2, x: cx + 100, y };
    await touchSteps([
      { type: 'touchStart', touchPoints: [finger] },
      { type: 'touchMove', touchPoints: [{ ...finger, y: cy - 15 }], wait: 20 },
      { type: 'touchMove', touchPoints: [{ ...finger, y }], wait: 20 },
      { type: 'touchStart', touchPoints: [{ ...finger, y }, late], wait: 20 },
    ]);
    removeEventListener('pointerdown', onDown, true);
    const gap = Math.round(downAt[1] - downAt[0]);
    await touch('touchMove', [
      { ...finger, x: cx - 40, y },
      { ...late, x: cx + 60 },
    ]);
    await touch('touchEnd', [{ ...late, x: cx + 60 }]);
    const held = media();
    for (let i = 1; i <= 5; i++)
      await touch('touchMove', [{ ...finger, x: cx - 40 - i * 15, y: cy - 30 - i * 15 }]);
    await sleep(600);
    await touch('touchEnd', []);
    await sleep(500);
    check(`${m} 剩下一根手指时画面不动`, same(held, media()), fmt(media()));
    check(
      `${m} 双指手势不向电脑发输入`,
      inputs.length === 0 && downAt.length === 2,
      `发出 ${sent()}，第二根晚 ${gap}ms`
    );

    const before = media();
    const zoomedKinds = await playSingles();
    check(
      `${m} 放大后单指与未放大时一致`,
      zoomedKinds.join() === atFit.join() && !zoomedKinds.includes('无'),
      singles.map(([n], i) => `${n}=${zoomedKinds[i]}/${atFit[i]}`).join(' ')
    );
    // 触控板光标走到边上时画面会跟，见 follow
    if (m !== '触控板') check(`${m} 单指不移动画面`, same(before, media()), fmt(media()));

    if (m !== '触控板') {
      const off = (fx: number, fy: number, x: number, y: number) =>
        Math.hypot(before.l + fx * before.w - x, before.t + fy * before.h - y);
      inputs.length = 0;
      await oneFinger({ id: 1, x: cx - 60, y: cy + 40 }, 0, 0);
      const tap = inputs.find((c) => c.kind === 'tap');
      const tapOff = tap?.kind === 'tap' ? off(tap.fx, tap.fy, cx - 60, cy + 40) : 999;
      check(`${m} 平移后点击落点`, tapOff <= 1, `偏差 ${tapOff.toFixed(2)}px`);
      inputs.length = 0;
      await oneFinger(finger, 70, 40, m === '触屏滚动' ? 600 : 0);
      const [pressed, released] = dragEnds();
      const dragOff =
        pressed && released
          ? Math.max(
              off(pressed.fx, pressed.fy, cx, cy),
              off(released.fx, released.fy, cx + 70, cy + 40)
            )
          : 999;
      check(`${m} 平移后拖动落点`, dragOff <= 1, `偏差 ${dragOff.toFixed(2)}px`);
    }
    await resetByBadge(m, base);
  }

  await setInputMode('经典拖动');
  for (const scale of ['fill', 'original'] as const) {
    await setScale(scale);
    const before = media();
    inputs.length = 0;
    await oneFinger(finger, -40, 0);
    check(`${scale} 单指穿透且画面不动`, sent() === LIVE_DRAG && same(before, media()), sent());
    inputs.length = 0;
    await twoFingers({ x: cx, y: cy, d: 100 }, { x: cx - 40, y: cy - 20, d: 100 });
    const after = media();
    const wantL = before.w > s.w + 1 ? before.l - 40 : before.l;
    const wantT = before.h > s.h + 1 ? before.t - 20 : before.t;
    check(
      `${scale} 双指平移且不发输入`,
      same(after, { ...before, l: wantL, t: wantT }) && inputs.length === 0,
      `${fmt(before)} → ${fmt(after)} 发出 ${sent()}`
    );
  }
  await setInputMode('触屏滚动');
  await setScale('fit');
}

/** 「触控方式」面板和单指手势：全程真实触摸，浏览器会照常补发 click */
async function guide() {
  const middle = (name: string) => {
    const b = box(q(name) as Element);
    return { id: 1, x: b.l + b.w / 2, y: b.t + b.h / 2 };
  };
  const tapOn = (name: string) => oneFinger(middle(name), 0, 0);
  const open = () => q('screen-touch-guide');
  const scrolls = () => inputs.flatMap((c) => (c.kind === 'scroll' ? [c] : []));
  const total = () => scrolls().reduce((sum, c) => sum + c.dy, 0);

  await until(open, '说明自动打开');
  await sleep(500);
  const panel = box(open() as Element);
  const around = stage();
  check(
    '说明整块都在画面区里',
    panel.l >= around.l && panel.t >= around.t && panel.t + panel.h <= around.t + around.h,
    `${fmt(panel)} 画面区 ${fmt(around)}`
  );
  await shot('first-run');
  await tapOn('screen-touch-guide-done');
  check('点「知道了」只关说明', !open() && inputs.length === 0, sent());

  for (const [mode, name] of [
    ['trackpad', 'trackpad'],
    ['pointer', 'drag'],
  ]) {
    await tapOn('screen-touch-toggle');
    await tapOn(`screen-touch-mode-${mode}`);
    await shot(name);
    await oneFinger({ id: 1, x: around.l + 8, y: around.t + around.h / 2 }, 0, 40);
    check(`${name} 点外面关说明，不传到电脑`, !open() && inputs.length === 0, sent());
  }
  await setInputMode('触屏滚动');

  const m = media();
  const spot = { id: 1, x: m.l + m.w * 0.3, y: m.t + m.h * 0.6 };
  await touch('touchStart', [spot]);
  await sleep(600);
  await shot('holding');
  await touch('touchMove', [{ ...spot, x: spot.x + 15 }]);
  await touch('touchEnd', []);
  await sleep(100);
  check('出提示后偏 15px 松手是右键', sent() === 'rightClick', sent());

  // 竖屏黑边在上下，横屏在左右
  const border = { id: 1, x: m.l > 60 ? m.l / 2 : m.l + m.w / 2, y: m.t + m.h / 2 };
  if (m.l <= 60) border.y = (around.t + m.t) / 2;
  const nearSpot = () =>
    scrolls().every((c) => Math.abs(c.fx - 0.3) < 0.01 && Math.abs(c.fy - 0.6) < 0.01);
  inputs.length = 0;
  await oneFinger(border, 0, 0);
  await oneFinger(border, 0, 0, 600);
  check('黑边轻点、长按不发操作', inputs.length === 0, sent());
  await oneFinger(border, 0, 50);
  check(
    '黑边滑动在上次位置滚',
    sent() === 'scroll' && total() === 80 && nearSpot(),
    `${sent()} ${total()}`
  );

  const mid = { x: m.l + m.w * 0.5, y: m.t + m.h * 0.5 };
  for (const [name, inputMode] of Object.entries(INPUT_MODES)) {
    await setInputMode(name as InputMode);
    inputs.length = 0;
    await twoFingers({ ...mid, d: 100 }, { x: mid.x, y: mid.y + 60, d: 100 });
    await sleep(700);
    const at = scrolls()[0];
    const centered = at && Math.abs(at.fx - 0.5) < 0.01 && Math.abs(at.fy - 0.5) < 0.01;
    check(
      `${name} 没放大时双指滑动只滚动电脑`,
      sent() === 'scroll' && total() >= 90 && centered && same(m, media()),
      `${sent()} ${total()}`
    );
    inputs.length = 0;
    await touchSteps([
      { type: 'touchStart', touchPoints: [pair(mid.x, mid.y, 100)[0]] },
      { type: 'touchStart', touchPoints: pair(mid.x, mid.y, 100), wait: 25 },
      { type: 'touchEnd', touchPoints: [pair(mid.x, mid.y, 100)[0]], wait: 60 },
      { type: 'touchEnd', touchPoints: [], wait: 20 },
    ]);
    await sleep(500);
    const click = inputs[0];
    const wantFx = inputMode === 'trackpad' ? 0.5 : (mid.x - 50 - m.l) / m.w;
    check(
      `${name} 双指轻点是右键`,
      inputs.length === 1 && click.kind === 'rightClick' && Math.abs(click.fx - wantFx) < 0.01,
      JSON.stringify(inputs)
    );
  }
  await setInputMode('触屏滚动');
  // 双指操作换过「上次的位置」，点回去
  await oneFinger(spot, 0, 0);

  for (const bars of ['展开', '收起']) {
    if (bars === '收起') {
      await tapOn('screen-toolbars-hide');
      await sleep(600);
    }
    inputs.length = 0;
    if (!q('screen-scroll-strip')) await tapOn('screen-scroll-ball');
    const strip = middle('screen-scroll-strip');
    await touchSteps([
      { type: 'touchStart', touchPoints: [strip] },
      { type: 'touchMove', touchPoints: [{ ...strip, y: strip.y + 20 }], wait: 16 },
      { type: 'touchMove', touchPoints: [{ ...strip, y: strip.y + 100 }], wait: 16 },
      { type: 'touchEnd', touchPoints: [] },
    ]);
    await sleep(300);
    check(`工具栏${bars}，滚动条快甩 100px`, total() === 300 && nearSpot(), String(total()));
  }
  await shot('collapsed');
}

/** 无头浏览器没有软键盘：把可视区压矮，再画一块灰底占住键盘的位置 */
function showSoftKeyboard(height: number) {
  const viewport = window.visualViewport as VisualViewport;
  Object.defineProperty(viewport, 'height', {
    configurable: true,
    get: () => innerHeight - height,
  });
  viewport.dispatchEvent(new Event('resize'));
  document.getElementById('fake-keyboard')?.remove();
  const board = document.createElement('div');
  board.id = 'fake-keyboard';
  board.style.cssText = `position:fixed;inset:auto 0 0;height:${height}px;background:#b9bec4;z-index:2147483647`;
  document.body.append(board);
}
const softKeyboardHeight = () => (innerHeight > innerWidth ? 336 : 200);
const barHeights = (keyboard = 0) => {
  const top = box(q('screen-top-bar') as Element).h;
  const bottom = box(q('screen-bottom-bar') as Element).h - keyboard;
  return `上 ${top} + 下 ${bottom} = ${top + bottom}px`;
};

const overlaps = (a: Box, b: Box) =>
  a.l < b.l + b.w && b.l < a.l + a.w && a.t < b.t + b.h && b.t < a.t + a.h;

/** 一排的工具栏、键盘辅助条、收起后的圆钮：全程真实触摸 */
async function slim() {
  const el = (name: string) => q<HTMLElement>(name) as HTMLElement;
  const middle = (name: string) => {
    const b = box(el(name));
    return { id: 1, x: b.l + b.w / 2, y: b.t + b.h / 2 };
  };
  const tapOn = (name: string) => oneFinger(middle(name), 0, 0);
  const quiet = (name: string) => check(`${name}，什么都没传到电脑`, inputs.length === 0, sent());
  const outside = async (name: string, panel: string) => {
    const s = stage();
    await oneFinger({ id: 1, x: s.l + s.w * 0.4, y: s.t + s.h - 12 }, 0, -30);
    check(`点外面关掉${name}`, !q(panel) && inputs.length === 0, sent());
  };
  /** 整块都露在工具栏和键盘之间 */
  const visible = (name: string, keyboard = 0) => {
    const b = box(el(name));
    const floor = innerHeight - keyboard;
    check(
      `${name} 整个看得见`,
      b.l >= 0 && b.t >= 0 && b.l + b.w <= innerWidth && b.t + b.h <= floor,
      `${fmt(b)}，可见区到 ${floor}`
    );
  };
  const smallTargets = (inside: string) =>
    [...el(inside).querySelectorAll('button')].flatMap((button) => {
      const b = box(button);
      return b.w < 40 || b.h < 40 ? [`${button.dataset.enso} ${b.w}x${b.h}`] : [];
    });
  const big = (inside: string) => {
    const small = smallTargets(inside);
    check(`${inside} 按钮都不小于 40`, small.length === 0, small.join('，') || 'ok');
  };
  const oneRow = (inside: string) => {
    const tops = new Set(
      [...el(inside).querySelectorAll('button')].map((b) => {
        const r = box(b);
        return Math.round(r.t + r.h / 2);
      })
    );
    check(`${inside} 只有一排`, tops.size === 1, [...tops].join());
  };

  inputs.length = 0;
  check('键盘关着的上下高度', true, barHeights());
  oneRow('screen-toolbar');
  big('screen-toolbar');
  big('screen-quick-row');
  await shot('expanded');

  await tapOn('screen-more-toggle');
  big('screen-more-menu');
  await shot('more');
  await tapOn('screen-quality-toggle');
  visible('screen-quality-picker');
  big('screen-quality-picker');
  await shot('quality');
  await outside('画质', 'screen-quality-picker');
  await tapOn('screen-more-toggle');
  await tapOn('screen-scale-toggle');
  visible('screen-scale-menu');
  big('screen-scale-menu');
  await tapOn('screen-touch-toggle');
  visible('screen-touch-guide');
  big('screen-touch-guide');
  await tapOn('screen-source-orb');
  visible('screen-source-sheet');
  big('screen-source-sheet');
  await shot('source');
  await tapOn('screen-link-badge');
  visible('screen-network-details');
  await shot('network');
  await outside('网络详情', 'screen-network-details');
  quiet('翻看面板');

  const keyboard = softKeyboardHeight();
  await tapOn('screen-keyboard-toggle');
  showSoftKeyboard(keyboard);
  await sleep(500);
  check('键盘开着的上下高度', true, barHeights(keyboard));
  oneRow('screen-accessory-bar');
  big('screen-accessory-bar');
  check(
    '输入框有焦点，不显示提示',
    document.activeElement === q('screen-live-input') && !q('screen-live-hint'),
    ''
  );
  await shot('keyboard');
  await tapOn('screen-modifier-cmd');
  await tapOn('screen-accessory-Tab');
  check(
    '⌘ 加 Tab',
    JSON.stringify(inputs) === '[{"kind":"key","key":"Tab","modifiers":["cmd"]}]',
    JSON.stringify(inputs)
  );
  check('点辅助键后键盘还开着', document.activeElement === q('screen-live-input'), '');
  inputs.length = 0;
  const strip = el('screen-accessory-ArrowLeft').parentElement as HTMLElement;
  await oneFinger(middle('screen-accessory-ArrowLeft'), -150, 0);
  check('辅助条能横滑', strip.scrollLeft > 50, `滑了 ${strip.scrollLeft}px`);
  quiet('横滑辅助条');
  strip.scrollLeft = 0;
  await tapOn('screen-keyboard-tab-computer');
  showSoftKeyboard(0);
  await sleep(400);
  await shot('computer-keyboard');
  await tapOn('screen-keyboard-tab-ime');
  await tapOn('screen-keyboard-close');

  await tapOn('screen-toolbars-hide');
  await sleep(500);
  await shot('collapsed');
  const strips = () =>
    check(
      '圆钮不压滚动球',
      !overlaps(box(el('screen-quick-handle')), box(el('screen-scroll-ball'))),
      `${fmt(box(el('screen-quick-handle')))} / ${fmt(box(el('screen-scroll-ball')))}`
    );
  strips();
  await tapOn('screen-quick-handle');
  visible('screen-quick-menu');
  big('screen-quick-menu');
  await shot('menu');
  await outside('快捷菜单', 'screen-quick-menu');
  await tapOn('screen-quick-handle');
  await tapOn('screen-quick-mode-trackpad');
  check('菜单里换触控方式', el('screen-quick-handle').dataset.mode === 'trackpad', '');
  await tapOn('screen-quick-handle');
  await tapOn('screen-quick-mode-touch');

  // 拖到左边、右边，松手贴边
  for (const [name, x] of [
    ['左', innerWidth * 0.3],
    ['右', innerWidth * 0.7],
  ] as const) {
    const from = middle('screen-quick-handle');
    await oneFinger(from, x - from.x, innerHeight * 0.45 - from.y);
    const b = box(el('screen-quick-handle'));
    const gap = name === '左' ? b.l : innerWidth - b.l - b.w;
    check(`拖动后贴${name}边`, gap <= 64 && !q('screen-quick-menu'), fmt(b));
    strips();
    await tapOn('screen-quick-handle');
    visible('screen-quick-menu');
    await tapOn('screen-quick-handle');
  }
  quiet('点、拖圆钮');

  await oneFinger(middle('screen-quick-handle'), 0, 0, 700);
  showSoftKeyboard(keyboard);
  await sleep(500);
  check(
    '长按开键盘，工具栏仍收起',
    document.activeElement === q('screen-live-input') &&
      q('remote-screen-live')?.getAttribute('data-toolbars') === 'collapsed' &&
      !q('screen-quick-menu'),
    `焦点 ${(document.activeElement as HTMLElement).dataset.enso ?? document.activeElement?.tagName}，菜单 ${q('screen-quick-menu') ? '开' : '关'}，输入框 ${q('screen-live-input') ? '在' : '没有'}`
  );
  visible('screen-quick-handle', keyboard);
  await shot('collapsed-keyboard');
  await tapOn('screen-quick-handle');
  visible('screen-quick-menu', keyboard);
  await shot('collapsed-keyboard-menu');
  await tapOn('screen-quick-handle');
  quiet('长按圆钮');
  await sleep(3500);
  check('闲置后变淡', el('screen-quick-handle').dataset.faded === 'true', '');
  await tapOn('screen-keyboard-close');
  showSoftKeyboard(0);
  await tapOn('screen-quick-handle');
  await tapOn('screen-toolbars-show');
  await sleep(500);
  check(
    '菜单里展开工具栏',
    q('remote-screen-live')?.getAttribute('data-toolbars') === 'expanded',
    ''
  );
  const s = stage();
  await oneFinger({ id: 1, x: s.l + s.w / 2, y: s.t + s.h / 2 }, 0, 0);
  check('之后点画面照常是单击', sent() === 'tap', sent());
}

/** 触控板放大后画面跟着光标走：真实触摸，逐帧量画面和光标 */
async function follow() {
  const el = (name: string) => q<HTMLElement>(name) as HTMLElement;
  const tapOn = async (name: string) => {
    const b = box(el(name));
    await oneFinger({ id: 1, x: b.l + b.w / 2, y: b.t + b.h / 2 }, 0, 0);
  };
  const dot = () => {
    const b = box(el('screen-virtual-cursor'));
    return { x: b.l + b.w / 2, y: b.t + b.h / 2 };
  };
  const inView = () => {
    const s = stage();
    const { x, y } = dot();
    return x >= s.l + 8 && x <= s.l + s.w - 8 && y >= s.t + 8 && y <= s.t + s.h - 8;
  };
  /** 发给电脑的位置要和光标在画面里的位置一致；按屏幕像素算 */
  const sentOff = () => {
    const move = inputs.filter((c) => c.kind === 'move').at(-1);
    const m = media();
    const { x, y } = dot();
    if (move?.kind !== 'move') return Number.POSITIVE_INFINITY;
    return Math.hypot(m.l + move.fx * m.w - x, m.t + move.fy * m.h - y);
  };
  type Look = { m: Box; x: number; y: number; at: number };
  /** 从画面区中间匀速滑一次，每 16ms 一步；返回每一帧画出来的位置 */
  async function glide(dx: number, dy: number, steps: number) {
    const frames: Look[] = [];
    let on = true;
    const watchFrame = (at: number) => {
      if (!on) return;
      frames.push({ m: media(), ...dot(), at });
      requestAnimationFrame(watchFrame);
    };
    requestAnimationFrame(watchFrame);
    const s = stage();
    const from = { id: 1, x: s.l + s.w / 2, y: s.t + s.h / 2 };
    const step = (want: number, room: number) =>
      Math.sign(want) * Math.min(Math.abs(want), (room / 2 - 12) / steps);
    const stepX = step(dx, s.w);
    const stepY = step(dy, s.h);
    inputs.length = 0;
    moveLags.length = 0;
    await touchSteps([
      { type: 'touchStart', touchPoints: [from] },
      ...Array.from({ length: steps }, (_, i) => ({
        type: 'touchMove' as const,
        wait: 16,
        touchPoints: [{ ...from, x: from.x + stepX * (i + 1), y: from.y + stepY * (i + 1) }],
      })),
      { type: 'touchEnd', touchPoints: [], wait: 16 },
    ]);
    await sleep(450);
    on = false;
    return frames;
  }
  const smooth = (name: string, frames: Look[], axis: 'l' | 't', sign: number) => {
    const steps = frames.slice(1).map((f, i) => (f.m[axis] - frames[i].m[axis]) * sign);
    const back = Math.min(...steps);
    // 按速度算：机器忙时一帧会顶好几帧
    const speed = Math.max(
      ...steps.map((px, i) => px / Math.max(16, frames[i + 1].at - frames[i].at))
    );
    check(
      `${name}，不往回抖、不突跳`,
      back >= -0.1 && speed < 4,
      `${frames.length} 帧，最多往回 ${Math.max(0, -back).toFixed(2)}px，最快 ${(speed * 16).toFixed(1)}px/16ms`
    );
  };
  const lag = () => {
    const sorted = [...moveLags].sort((a, b) => a - b);
    const at = (p: number) => sorted[Math.floor((sorted.length - 1) * p)]?.toFixed(1);
    return `${sorted.length} 次，中位 ${at(0.5)}ms，p95 ${at(0.95)}ms`;
  };

  await setInputMode('触控板');
  const fit = media();
  await glide(6, 0, 10);
  check('未放大时画面不动', same(fit, media()), fmt(media()));
  await glide(-6, 0, 10);

  const start = stage();
  const mid = { x: start.l + start.w / 2, y: start.t + start.h / 2 };
  await twoFingers({ ...mid, d: 60 }, { ...mid, d: 200 });
  const zoomed = media();
  await glide(4, 3, 20);
  check('光标在中间时画面不动', same(zoomed, media()), fmt(media()));
  check('画面不动时，手指到发出', moveLags.length > 5, lag());
  await sleep(400);
  await shot('1-before');
  let frames = await glide(18, 0, 25);
  check('往右走，光标一直看得见', inView() && media().l < zoomed.l - 30, fmt(media()));
  smooth('往右走', frames, 'l', -1);
  check('画面跟着动时，手指到发出', moveLags.length > 5, lag());
  check('发给电脑的位置就是光标的位置', sentOff() <= 1, `偏差 ${sentOff().toFixed(2)}px`);
  await sleep(400);
  await shot('2-after');
  for (let i = 0; i < 8; i++) await glide(20, 0, 25);
  check(
    '到右边界停住，光标到电脑屏幕尽头',
    near(media().l + media().w, start.l + start.w) && near(dot().x, start.l + start.w),
    `${fmt(media())} 光标 ${dot().x.toFixed(1)}`
  );
  await glide(-6, 0, 10);
  await sleep(400);
  await shot('3-edge');

  // 双指把光标移出可见区：松手后画面留在原处，光标一动才滑回来
  for (let i = 0; i < 2; i++) {
    const reach = start.w * 0.3;
    await twoFingers({ ...mid, x: mid.x - reach, d: 60 }, { ...mid, x: mid.x + reach, d: 60 });
  }
  const parked = media();
  await sleep(800);
  check('双指平移后画面不被拉回', same(parked, media()) && !inView(), fmt(media()));
  frames = await glide(-4, 0, 8);
  check('光标再动时画面滑回来', inView(), fmt(media()));
  smooth('滑回来', frames, 'l', -1);

  await tapOn('screen-keyboard-toggle');
  showSoftKeyboard(softKeyboardHeight());
  await sleep(700);
  for (let i = 0; i < 4; i++) await glide(-20, -14, 25);
  for (let i = 0; i < 2; i++) frames = await glide(4, 14, 20);
  const floor = box(el('screen-bottom-bar')).t;
  check(
    '键盘开着时光标在键盘条上面',
    inView() && dot().y < floor,
    `光标 ${dot().y.toFixed(1)}，键盘条从 ${floor.toFixed(1)} 开始，画面区 ${fmt(stage())}`
  );
  smooth('键盘开着往下走', frames, 't', -1);
  await sleep(400);
  await shot('4-keyboard');
  await tapOn('screen-keyboard-close');
  showSoftKeyboard(0);
  await sleep(500);

  await tapOn('screen-toolbars-hide');
  await sleep(700);
  await glide(-20, -14, 25);
  for (let i = 0; i < 2; i++) await glide(20, 0, 25);
  check('工具条收起后光标看得见', inView(), `画面区 ${fmt(stage())}`);
  check('收起后发出的位置也对', sentOff() <= 1, `偏差 ${sentOff().toFixed(2)}px`);
  await sleep(400);
  await shot('5-collapsed');
}

/** 触控板的蓝色圆点：刚上手和来回晃动时出现，其余时候只看画面里的真光标 */
async function dot() {
  const seen = () => {
    const el = q<HTMLElement>('screen-virtual-cursor') as HTMLElement;
    const style = getComputedStyle(el);
    return {
      opacity: Number(style.opacity),
      size: box(el).w,
      transition: style.transitionProperty,
    };
  };
  const say = () => JSON.stringify(seen());
  const s = stage();
  const from = { id: 1, x: s.l + s.w * 0.35, y: s.t + s.h / 2 };
  const slide = (steps: number, x: (i: number) => number): TouchStep[] =>
    Array.from({ length: steps }, (_, i) => ({
      type: 'touchMove',
      wait: 16,
      touchPoints: [{ ...from, x: from.x + x(i + 1) }],
    }));
  const down: TouchStep = { type: 'touchStart', touchPoints: [from] };
  const up: TouchStep = { type: 'touchEnd', touchPoints: [], wait: 16 };
  /** 每趟 70px、80ms 地来回晃，停手那一刻看一眼。截图时触摸坐标会被缩小，不能边晃边截 */
  const shake = async (peek: () => Promise<void>) => {
    const wave = slide(42, (i) => 70 * (1 - Math.abs(((i / 5) % 2) - 1)));
    await touchSteps([down, ...wave]);
    await peek();
    await touch('touchEnd', []);
  };

  await setInputMode('触控板');
  const normal = seen().size;
  check('还没碰时没有圆点', seen().opacity === 0, say());
  await touchSteps([down, ...slide(12, (i) => i * 4)]);
  check('一碰就出现，平常大小', seen().opacity === 1 && near(seen().size, normal), say());
  await sleep(250);
  await shot('1-appear');
  await touchSteps(slide(110, (i) => 48 + (i % 2)));
  await sleep(900);
  check('两秒后淡出，手指还按着', seen().opacity === 0, say());
  await touch('touchEnd', []);
  await shot('2-faded');
  await touchSteps([down, ...slide(8, (i) => i * 15), up]);
  await sleep(60);
  check('接着快速单向滑不出现', seen().opacity === 0, say());
  await shake(async () => {
    check('来回晃时出现并放大', seen().opacity === 1 && near(seen().size, normal * 1.75), say());
    await shot('3-shake');
  });
  await sleep(600);
  check('停下后缩回', seen().opacity === 1 && near(seen().size, normal), say());
  await sleep(1200);
  check('再淡出', seen().opacity === 0, say());
  await fetch('/__calm', { method: 'POST', body: 'on' });
  await shake(async () =>
    check(
      '减弱动态效果时只出现，不放大也没有过渡',
      seen().opacity === 1 && near(seen().size, normal) && seen().transition === 'none',
      say()
    )
  );
  await fetch('/__calm', { method: 'POST', body: 'off' });
}

/** 收起工具栏后的滚动球：能拖到画面里任意一角，轻点展开才滚动 */
async function ball() {
  const el = (name: string) => q<HTMLElement>(name) as HTMLElement;
  const middle = (name: string) => {
    const b = box(el(name));
    return { id: 1, x: b.l + b.w / 2, y: b.t + b.h / 2 };
  };
  const scrolls = () => inputs.flatMap((c) => (c.kind === 'scroll' ? [c] : []));
  const total = () => scrolls().reduce((sum, c) => sum + c.dy, 0);
  const totalX = () => scrolls().reduce((sum, c) => sum + c.dx, 0);
  const saved = () => {
    const raw = localStorage.getItem('enso-remote-screen-scroll-ball');
    return raw ? (JSON.parse(raw) as { x: number; y: number }) : null;
  };

  await until(() => q('screen-scroll-ball'), '滚动球');
  inputs.length = 0;
  await oneFinger(middle('screen-toolbars-hide'), 0, 0);
  await sleep(600);
  const s = stage();
  const at = () => box(el('screen-scroll-ball'));
  const home = at();
  check(
    '默认是右边正中的 44 圆球',
    near(home.w, 44) &&
      near(home.h, 44) &&
      near(home.l + home.w, s.l + s.w, 2) &&
      near(home.t + home.h / 2, s.t + s.h / 2, 2) &&
      inputs.length === 0,
    `${fmt(home)} 画面 ${fmt(s)} ${sent()}`
  );
  await shot('ball-default');

  const from = middle('screen-scroll-ball');
  const mid = { x: s.l + s.w / 2, y: s.t + s.h / 2 };
  await oneFinger(from, mid.x - from.x, mid.y - from.y);
  const moved = at();
  check(
    '拖到画面中间，跟着走且不滚动',
    near(moved.l + moved.w / 2, mid.x, 2) &&
      near(moved.t + moved.h / 2, mid.y, 2) &&
      moved.l >= s.l - 1 &&
      moved.t >= s.t - 1 &&
      moved.l + moved.w <= s.l + s.w + 1 &&
      moved.t + moved.h <= s.t + s.h + 1 &&
      inputs.length === 0,
    `${fmt(moved)} ${sent()}`
  );
  await shot('ball-middle');

  const toCorner = middle('screen-scroll-ball');
  await oneFinger(toCorner, s.l - toCorner.x, s.t - toCorner.y);
  const topLeft = at();
  check('贴住画面左上角', near(topLeft.l, s.l, 2) && near(topLeft.t, s.t, 2), fmt(topLeft));
  await shot('ball-top-left');

  const toEnd = middle('screen-scroll-ball');
  await oneFinger(toEnd, s.l + s.w - 1 - toEnd.x, s.t + s.h - 1 - toEnd.y);
  const bottomRight = at();
  check(
    '贴住画面右下角',
    near(bottomRight.l + bottomRight.w, s.l + s.w, 2) &&
      near(bottomRight.t + bottomRight.h, s.t + s.h, 2),
    fmt(bottomRight)
  );
  await shot('ball-bottom-right');
  const pref = saved();
  check('位置写进本地', !!pref && near(pref.x, 1) && near(pref.y, 1), JSON.stringify(pref));

  inputs.length = 0;
  await oneFinger(middle('screen-scroll-ball'), 0, 0);
  check('轻点展开滚动面板', !!q('screen-scroll-strip') && !q('screen-scroll-ball'), '');
  await shot('ball-pad');
  const pad = box(el('screen-scroll-strip'));
  check(
    '展开是画面里的 92 面板',
    near(pad.w, 92) &&
      near(pad.h, 92) &&
      pad.l >= s.l - 1 &&
      pad.t >= s.t - 1 &&
      pad.l + pad.w <= s.l + s.w + 1 &&
      pad.t + pad.h <= s.t + s.h + 1,
    `${fmt(pad)} 画面 ${fmt(s)}`
  );
  const strip = middle('screen-scroll-strip');
  await oneFinger(strip, 0, 100);
  check(
    '上下拖只上下滚',
    sent() === 'scroll' && total() === 300 && totalX() === 0,
    `${sent()} dy ${total()} dx ${totalX()}`
  );
  inputs.length = 0;
  await oneFinger(middle('screen-scroll-strip'), 100, 0);
  check(
    '左右拖只左右滚',
    sent() === 'scroll' && totalX() === 300 && total() === 0,
    `${sent()} dx ${totalX()} dy ${total()}`
  );
  const parked = saved();
  await oneFinger(middle('screen-scroll-strip'), 0, 0);
  const back = at();
  check(
    '轻点收成圆球，仍贴右下角',
    !!q('screen-scroll-ball') &&
      !q('screen-scroll-strip') &&
      near(back.l + back.w, s.l + s.w, 2) &&
      near(back.t + back.h, s.t + s.h, 2),
    fmt(back)
  );
  const still = saved();
  check(
    '收起不改已记住的位置',
    !!still && near(still.x, parked?.x ?? -1) && near(still.y, parked?.y ?? -1),
    JSON.stringify(still)
  );
}

async function suite() {
  await until(() => mode() === transport, `mode ${transport}`);
  await settleSource();
  if (params.has('touch') && only === 'ball') return ball();
  if (params.has('touch') && only === 'slim') return slim();
  if (params.has('touch') && only === 'follow') return follow();
  if (params.has('touch') && only === 'dot') return dot();
  if (params.has('touch') && only === 'guide') return guide();
  if (params.has('touch') && only === 'mouse') return realMouse();
  if (params.has('touch') && (!only || only === 'gestures')) await gestures();
  for (const id of ['display:1', 'window:7'] as const) {
    for (const m of ['fit', 'fill', 'original'] as const) {
      if (only && only !== `${id}/${m}`) continue;
      await combo(id, m);
    }
  }
  if (only) return;
  await resizeStage();
  await reconnect();
}

async function watch() {
  let last = '';
  for (;;) {
    await sleep(150);
    if (!q('screen-stage') || !mode() || !q('screen-jpeg-layer')) continue;
    const line = `${innerWidth}x${innerHeight} ${mode()} 徽标=${shown()} 舞台=${fmt(stage())} 画面=${fmt(media())}`;
    if (line === last) continue;
    last = line;
    await fetch('/__log', { method: 'POST', body: line });
  }
}

localStorage.clear();
localStorage.setItem('enso-remote-screen-touch-scroll', 'true');
if (only !== 'guide') {
  for (const m of Object.values(INPUT_MODES)) markTouchGuideSeen(m);
}
if (params.get('scale'))
  localStorage.setItem('enso-remote-screen-scale-mode', params.get('scale') as string);
createRoot(document.getElementById('root') as HTMLElement).render(
  <ScreenLiveView
    minimized={false}
    onMinimize={() => undefined}
    onExpand={() => undefined}
    onClose={() => undefined}
  />
);

if (params.has('watch')) void watch();
else
  void suite()
    .catch((error: unknown) => check('脚本跑完', false, String(error)))
    .finally(() =>
      fetch('/__report', {
        method: 'POST',
        body: JSON.stringify({
          label,
          ua: navigator.userAgent,
          dpr: devicePixelRatio,
          view: `${innerWidth}x${innerHeight}`,
          results,
        }),
      })
    );
