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
(window as unknown as { electronAPI: unknown }).electronAPI = { remoteScreen: api };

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
  let worst = 0;
  let boundsBad = '';
  let anchorBad = '';
  const steps = 8;
  for (let i = 1; i <= steps; i++) {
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
  fire('pointerdown', 11, x, y);
  for (let i = 1; i <= 8; i++) {
    fire('pointermove', 11, x + (dx * i) / 8, y + (dy * i) / 8);
    await frame();
  }
  fire('pointerup', 11, x + dx, y + dy);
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
  const drag = inputs.find((c) => c.kind === 'drag') as
    | { fromFx: number; fromFy: number; toFx: number; toFy: number }
    | undefined;
  const dragOff = drag
    ? Math.max(
        off({ fx: drag.fromFx, fy: drag.fromFy }, from),
        off({ fx: drag.toFx, fy: drag.toFy }, to)
      )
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
  q<HTMLButtonElement>('screen-scale-toggle')?.click();
  await until(() => q(`screen-scale-mode-${m}`), 'scale menu');
  q<HTMLButtonElement>(`screen-scale-mode-${m}`)?.click();
  await frame();
  q<HTMLButtonElement>('screen-scale-toggle')?.click();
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

async function suite() {
  await until(() => mode() === transport, `mode ${transport}`);
  await settleSource();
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
