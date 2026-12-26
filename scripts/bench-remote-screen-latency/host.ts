// bench-remote-screen-latency.mjs 的电脑端：真的控屏控制器 + 采集页 + 直连通道，桌面和鼠标是假的。
import { loadavg } from 'node:os';
import { createFrameReplay, DirectLink, type DirectSignal } from '@enso/pair';
import { FakeDesktopBackend } from '@main/services/computer/fakeBackend';
import { createElectronCaptureDriver } from '@main/services/computer/remoteScreenCapture';
import { RemoteScreenController } from '@main/services/computer/remoteScreenController';
import { mainDirectPeerFactory, preloadDirectPeer } from '@main/services/pairDirectPeer';
import type {
  RemoteScreenInputCommand,
  RemoteScreenSignalToHost,
} from '@shared/computer/remoteScreen';
import { app, BrowserWindow, ipcMain, type WebContents } from 'electron';

const env = process.env;
const fps = Number(env.BENCH_FPS);
const strokes = Number(env.BENCH_STROKES);
const landscape = env.BENCH_LANDSCAPE === '1';
const scrollMode = env.BENCH_MODE === 'scroll';
const jpegOnly = env.BENCH_TRANSPORT === 'jpeg';
const PHONE = landscape ? { width: 956, height: 440 } : { width: 440, height: 956 };
const DESK = { width: 1512, height: 982 };
const now = () => performance.timeOrigin + performance.now();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** 连接时间线：电脑侧各阶段，和手机端共用 Date.now() 这个钟 */
const timeline: Array<{ at: number; what: string }> = [];
const mark = (what: string) => timeline.push({ at: Date.now(), what });
let firstFrameSeen = false;

app.setPath('userData', env.BENCH_USER_DATA as string);
app.commandLine.appendSwitch('use-mock-keychain');
app.commandLine.appendSwitch('disable-features', 'WebRtcHideLocalIpsWithMdns');
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
if (env.BENCH_TRIALS) app.commandLine.appendSwitch('force-fieldtrials', env.BENCH_TRIALS);
app.dock?.hide();

const fail = (error: unknown) => {
  process.send?.({ type: 'error', error: error instanceof Error ? error.stack : String(error) });
  setTimeout(() => app.exit(1), 100);
};
process.on('uncaughtException', fail);
process.on('unhandledRejection', fail);

let rewriteId = 0;
const rewriting = new Map<number, (candidate: string | null) => void>();
process.on('message', (msg: { id: number; candidate: string | null }) => {
  rewriting.get(msg.id)?.(msg.candidate);
  rewriting.delete(msg.id);
});
const rewrite = (candidate: string) =>
  new Promise<string | null>((resolve) => {
    rewriteId += 1;
    rewriting.set(rewriteId, resolve);
    process.send?.({ type: 'rewrite', id: rewriteId, candidate });
  });

/** 左上角一排黑白格是最近一次移动/滚动的编号，手机和采集页从像素里读它 */
const DESK_HTML = `<!doctype html><meta charset="utf-8"><style>
body{margin:0;background:#1e1e2e;color:#cdd6f4;font:13px/1.5 Menlo,monospace;overflow:hidden}
pre{margin:60px 20px;column-count:2;white-space:pre-wrap;will-change:transform}
#code{position:fixed;left:0;top:0;display:flex}#code i{width:48px;height:48px;background:#000}
#arrow{position:fixed;left:0;top:0;width:0;height:0;border:12px solid transparent;border-left:20px solid #fff;filter:drop-shadow(0 1px 2px #000)}
</style><div id="code">${'<i></i>'.repeat(12)}</div><pre id="text"></pre><div id="arrow"></div><script>
document.getElementById('text').textContent = Array.from({length:110},(_,i)=>'const value'+i+' = await read("'+(i*7919%9973)+'"); // line '+i).join('\\n');
const cells=[...document.querySelectorAll('#code i')], arrow=document.getElementById('arrow');
const text=document.getElementById('text');
window.paints=[];
const show=(id)=>{
  let ones=0;
  cells.forEach((c,i)=>{ if(i<11){const b=(id>>i)&1; ones+=b; c.style.background=b?'#fff':'#000'} });
  cells[11].style.background=ones%2?'#000':'#fff';
  requestAnimationFrame(()=>window.paints.push({id,t:performance.timeOrigin+performance.now()}));
};
window.move=(id,x,y)=>{
  if (${env.BENCH_CONTENT === 'scroll'}) document.getElementById('text').style.transform='translateY('+(-(id*23%1200))+'px)';
  arrow.style.transform='translate('+x+'px,'+y+'px)';
  show(id);
};
let scrollOffset=0;
window.scrollBy2=(id,dy)=>{ scrollOffset+=dy; text.style.transform='translateY('+(-scrollOffset)+'px)'; show(id) };
window.move(0,756,491);
${env.BENCH_DESK_ANIMATE === '1' ? 'setInterval(() => window.move(0, 756 + (Date.now() % 2), 491), 80);' : ''}
</script>`;

/** 采集页里旁听采到的每一帧，读出编号 */
const CAPTURE_TAP = `(() => {
  const real = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
  navigator.mediaDevices.getUserMedia = (c) => {
    c.video.mandatory.chromeMediaSource = 'tab';
    c.video.mandatory.chromeMediaSourceId = window.__tab;
    c.video.mandatory.maxWidth = ${DESK.width * 2};
    c.video.mandatory.maxHeight = ${DESK.height * 2};
    return real(c);
  };
  const v = document.getElementById('v');
  const c = document.createElement('canvas'); c.width = 12; c.height = 1;
  const g = c.getContext('2d', { willReadFrequently: true });
  window.captures = [];
  const tap = (at, meta) => {
    const k = v.videoWidth / ${DESK.width};
    g.drawImage(v, 0, 12 * k, 576 * k, 24 * k, 0, 0, 12, 1);
    const d = g.getImageData(0, 0, 12, 1).data;
    let id = 0, ones = 0;
    for (let i = 0; i < 11; i++) if (d[i * 4] > 127) { id |= 1 << i; ones++; }
    if ((d[44] > 127) === (ones % 2 === 0)) window.captures.push({ id, t: performance.timeOrigin + (meta.captureTime ?? at), seen: performance.timeOrigin + at });
    v.requestVideoFrameCallback(tap);
  };
  v.requestVideoFrameCallback(tap);
  const RealPeer = RTCPeerConnection;
  window.RTCPeerConnection = function (...args) { const pc = new RealPeer(...args); window.__pc = pc; return pc; };
  ${env.BENCH_CAPTURE_PATCH ?? ''}
})()`;

app.on('web-contents-created', (_event, contents) => {
  contents.on('dom-ready', () => {
    if (!contents.getURL().includes('remote-screen-capture')) return;
    captureContents = contents;
    const tab = desk.webContents.getMediaSourceId(contents);
    void contents.executeJavaScript(`window.__tab=${JSON.stringify(tab)};${CAPTURE_TAP}`);
  });
});
let captureContents: WebContents | null = null;
let desk: BrowserWindow;

async function main() {
  if (env.BENCH_GUARD_PROBE === '1') return guardProbe();
  await preloadDirectPeer();
  desk = new BrowserWindow({
    ...DESK,
    useContentSize: true,
    show: false,
    webPreferences: { backgroundThrottling: false },
  });
  await desk.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(DESK_HTML)}`);

  const moves: Array<{ id: number; received: number; done: number; fx: number }> = [];
  const scrolls: Array<{ id: number; received: number; done: number; dy: number }> = [];
  let received = 0;
  class Backend extends FakeDesktopBackend {
    override async displays() {
      return [{ id: '1', x: 0, y: 0, ...DESK, scaleFactor: 2 }];
    }
    override async move(_target: string, x: number, y: number) {
      const id = moves.length + 1;
      moves.push({ id, received, done: now(), fx: x / DESK.width });
      void desk.webContents.executeJavaScript(`window.move(${id},${x},${y})`);
    }
    override async scroll(_target: string, _x: number, _y: number, _dx: number, dy: number) {
      const id = scrolls.length + 1;
      scrolls.push({ id, received, done: now(), dy });
      void desk.webContents.executeJavaScript(`window.scrollBy2(${id},${dy})`);
    }
  }
  const backend = new Backend();
  const controller = new RemoteScreenController({
    isEnabled: () => true,
    getBackend: () => backend,
    acquireForegroundLease: async () => {},
    releaseForegroundLease: () => {},
    checkCapturePermission: async () => true,
    primaryDisplayId: () => '1',
    resolveMediaSourceId: async () => 'bench',
    createCaptureDriver: createElectronCaptureDriver,
    banner: { show: async () => {}, hide() {}, dispose() {}, setIgnoreMouseEvents() {} },
    windowFitLedgerPath: () => `${env.BENCH_USER_DATA}/fit.json`,
  });

  const phone = new BrowserWindow({
    ...PHONE,
    useContentSize: true,
    show: false,
    webPreferences: { backgroundThrottling: false, nodeIntegration: true, contextIsolation: false },
  });
  const toPhone = (channel: string, value: unknown) => phone.webContents.send(channel, value);

  // 直连通道：与 pairHost 同样的收发队列、防重放与封帧
  const key = new Uint8Array(32).fill(7);
  const replay = createFrameReplay();
  let receiveQueue = Promise.resolve();
  let sendQueue = Promise.resolve();
  const reply = (message: unknown) => {
    sendQueue = sendQueue.then(async () => {
      link.send(await replay.seal(key, message));
    });
  };
  const link = new DirectLink({
    role: 'host',
    factory: mainDirectPeerFactory,
    iceServers: [],
    sendSignal: (signal) => {
      if (signal.type !== 'direct-ice') return toPhone('pair', signal);
      void rewrite(signal.candidate).then(
        (candidate) => candidate && toPhone('pair', { ...signal, candidate })
      );
    },
    onFrame: (frame) => {
      receiveQueue = receiveQueue.then(async () => {
        const at = now();
        const message = (await replay.open(key, frame)) as {
          id: number;
          args: [string, RemoteScreenInputCommand];
        };
        if (!message) return;
        void (async () => {
          received = at;
          const data = await controller.input(1, ...message.args);
          reply({ type: 'rpc-result', id: message.id, ok: true, data });
        })();
      });
    },
    onTransportChange: () => {},
    onResync: () => {},
  });
  link.peerOnline(true);
  ipcMain.on('pair', (_event, signal: DirectSignal) => {
    if (signal.type !== 'direct-ice') return link.handleSignal(signal);
    void rewrite(signal.candidate).then(
      (candidate) => candidate && link.handleSignal({ ...signal, candidate })
    );
  });

  const methods: Record<string, (...args: never[]) => unknown> = {
    listSources: () => controller.listSources(),
    start: async (opts: Parameters<RemoteScreenController['start']>[1]) => {
      mark('start enter');
      const result = await controller.start(1, opts, {
        sendFrame: (frame) => {
          if (!firstFrameSeen) {
            firstFrameSeen = true;
            mark('first jpeg sent');
          }
          toPhone('screen-frame', frame);
        },
        sendEvent: (event) => {
          if (event.kind !== 'webrtc-ice') mark(`event ${event.kind}`);
          if (event.kind !== 'webrtc-ice') return toPhone('screen-event', event);
          void rewrite(event.candidate).then(
            (candidate) => candidate && toPhone('screen-event', { ...event, candidate })
          );
        },
      });
      mark('start returned');
      return result;
    },
    stop: () => ({ ok: true }),
    updateOptions: (id: string, opts: Parameters<RemoteScreenController['updateOptions']>[2]) =>
      controller.updateOptions(1, id, opts),
    nudge: (id: string) => controller.nudge(1, id),
    ack: (id: string, seq: number) => controller.ack(1, id, seq),
    signal: async (signal: RemoteScreenSignalToHost) => {
      mark(`signal ${signal.kind} enter`);
      // JPEG 对照：不接视频，画面走逐帧图片
      if (jpegOnly && signal.kind === 'request-offer') return { ok: true };
      if (signal.kind !== 'ice') {
        const res = await controller.signal(1, signal);
        mark(`signal ${signal.kind} done`);
        return res;
      }
      const candidate = await rewrite(signal.candidate);
      return candidate ? controller.signal(1, { ...signal, candidate }) : { ok: true };
    },
  };
  ipcMain.handle('screen', (_event, name: string, args: never[]) => methods[name]?.(...args));

  await phone.loadFile(env.BENCH_PHONE as string, {
    query: {
      fps: String(fps),
      lowLatency: env.BENCH_LOW_LATENCY ?? 'false',
      mode: env.BENCH_MODE ?? 'mouse',
      transport: env.BENCH_TRANSPORT ?? 'webrtc',
    },
  });
  const cdp = phone.webContents.debugger;
  cdp.attach();
  await cdp.sendCommand('Emulation.setDeviceMetricsOverride', {
    ...PHONE,
    deviceScaleFactor: 3,
    mobile: true,
  });
  await cdp.sendCommand('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  const run = <T>(code: string) => phone.webContents.executeJavaScript(code) as Promise<T>;
  if (env.BENCH_CONNECT === '1') {
    // 视频没上来也要把时间线打出来，否则只知道超时不知道卡在哪一段
    await run('window.bench.start()').catch(() => undefined);
    // 只看一次连接：手机、电脑、采集页三处时间线合在一起，谁也替不了别人
    const phoneTimeline = await run<Array<{ at: number; what: string }>>('window.bench.timeline()');
    const captureMarks = (await captureContents!.executeJavaScript(
      'window.__marks || []'
    )) as Array<{ at: number; what: string }>;
    const ice = (await captureContents!.executeJavaScript(
      'window.__pc ? window.__pc.iceConnectionState : "none"'
    )) as string;
    const conn = (await captureContents!.executeJavaScript(
      'window.__pc ? window.__pc.connectionState : "none"'
    )) as string;
    const sent = (await captureContents!.executeJavaScript(
      `(async()=>{const out={};if(!window.__pc)return out;(await window.__pc.getStats()).forEach((e)=>{if(e.type==='outbound-rtp'&&e.kind==='video'){out.frames=e.framesEncoded;out.key=e.keyFramesEncoded;out.packets=e.packetsSent;out.bytes=e.bytesSent;}});return out})()`
    )) as Record<string, number>;
    const recv = await run<Record<string, unknown>>('window.bench.peerStats()').catch(() => ({}));
    process.send?.({
      type: 'result',
      data: {
        timeline: {
          phone: phoneTimeline,
          host: timeline,
          capture: captureMarks,
          ice,
          conn,
          sent,
          recv,
        },
      },
    });
    setTimeout(() => app.exit(0), 200);
    return;
  }
  await run('window.bench.start()');
  await sleep(5000);

  const cpu = () => app.getAppMetrics().reduce((sum, m) => sum + m.cpu.cumulativeCPUUsage!, 0);
  const senderStats = () =>
    captureContents!.executeJavaScript(
      `(async()=>{if(!window.__pc)return {};let o,p;(await window.__pc.getStats()).forEach(e=>{if(e.type==='candidate-pair'&&e.nominated)p=e;if(e.type==='outbound-rtp')o={frames:e.framesEncoded,encode:e.totalEncodeTime,packets:e.packetsSent,pace:e.totalPacketSendDelay,bytes:e.bytesSent,qp:e.qpSum,w:e.frameWidth,h:e.frameHeight,impl:e.encoderImplementation,target:e.targetBitrate,keys:e.keyFramesEncoded,resent:e.retransmittedPacketsSent}});o.available=p?.availableOutgoingBitrate;return o})()`
    );
  const touch = (type: string, x?: number, y?: number) =>
    cdp.sendCommand('Input.dispatchTouchEvent', {
      type,
      touchPoints: x === undefined ? [] : [{ x, y, id: 1 }],
    });

  const before = await senderStats();
  const phoneBefore = await run<Record<string, number>>('window.bench.stats()');
  const cpuBefore = cpu();
  const startedAt = now();
  const log: Array<{ from: number; to: number; dir: number; firstMove: number }> = [];
  const STEPS = 48;
  for (let s = 0; s < strokes; s += 1) {
    const dir = s % 2 ? -1 : 1;
    const from = now();
    const x0 = scrollMode ? PHONE.width / 2 : PHONE.width / 2 - dir * 70;
    const y0 = PHONE.height * 0.5;
    const startY = scrollMode ? y0 - (dir * 260) / 2 : y0;
    await touch('touchStart', x0, startY);
    let next = performance.now();
    const firstMove = now();
    for (let i = 1; i <= STEPS; i += 1) {
      next += 1000 / 60;
      await sleep(Math.max(0, next - performance.now()));
      if (scrollMode) void touch('touchMove', x0, startY + (dir * 260 * i) / STEPS);
      else void touch('touchMove', x0 + (dir * 140 * i) / STEPS, y0);
    }
    // 停住手指但不松开：最后一段位移必须自己到位
    await sleep(400);
    const to = now();
    await touch('touchEnd');
    log.push({ from, to, dir, firstMove });
    await sleep(250 + Math.random() * 60);
  }
  await sleep(500);
  const seconds = (now() - startedAt) / 1000;
  const after = await senderStats();
  const phoneAfter = await run<Record<string, number>>('window.bench.stats()');
  const cpuUsed = cpu() - cpuBefore;
  const phoneLog = await run<{
    dots: unknown[];
    frames: unknown[];
    arrivals: unknown[];
    received: unknown[];
    hintAt: number | null;
    sends: Array<{ t: number; fx: number }>;
    scrollSends: Array<{ t: number; dx: number; dy: number }>;
    fingers: unknown[];
  }>('window.bench.log()');
  const paints = await desk.webContents.executeJavaScript('window.paints');
  const captures = await captureContents!.executeJavaScript('window.captures');
  if (env.BENCH_SHOT) {
    const { writeFileSync } = await import('node:fs');
    const { data } = await cdp.sendCommand('Page.captureScreenshot', { format: 'png' });
    writeFileSync(env.BENCH_SHOT, Buffer.from(data, 'base64'));
  }
  if (!scrollMode && phoneLog.sends.length !== moves.length) {
    throw new Error(`发出 ${phoneLog.sends.length} 条移动，电脑收到 ${moves.length} 条`);
  }
  const per = (b: number, a: number, n: number) =>
    Math.round((((a ?? 0) - (b ?? 0)) / Math.max(1, n)) * 1e4) / 10;
  const frames = (after.frames ?? 0) - (before.frames ?? 0);
  const played = (phoneAfter.emitted ?? 0) - (phoneBefore.emitted ?? 0);
  process.send?.({
    type: 'result',
    data: {
      strokes: log,
      dots: phoneLog.dots,
      frames: phoneLog.frames,
      arrivals: phoneLog.arrivals,
      received: phoneLog.received,
      hintAfter: phoneLog.hintAt && (phoneLog.hintAt - startedAt) / 1000,
      moves: moves.map((m, i) => ({ ...m, sent: phoneLog.sends[i].t, fx: phoneLog.sends[i].fx })),
      scrolls,
      scrollSends: phoneLog.scrollSends,
      fingers: phoneLog.fingers,
      paints,
      captures,
      stats: {
        size: `${after.w}x${after.h}`,
        impl: after.impl,
        encodeMs: per(before.encode, after.encode, frames),
        paceMs: per(before.pace, after.pace, after.packets - before.packets),
        jitterMs: per(phoneBefore.jitter, phoneAfter.jitter, played),
        jitterMinMs: per(phoneBefore.jitterMin, phoneAfter.jitterMin, played),
        decodeMs: per(
          phoneBefore.decode,
          phoneAfter.decode,
          phoneAfter.decoded - phoneBefore.decoded
        ),
        fps: Math.round((frames / seconds) * 10) / 10,
        kbps: Math.round(((after.bytes - before.bytes) * 8) / seconds / 1000),
        qp: Math.round((after.qp - before.qp) / Math.max(1, frames)),
        targetKbps: Math.round(after.target / 1000),
        availableKbps: Math.round(after.available / 1000),
        keyFrames: after.keys - before.keys,
        resent: after.resent - before.resent,
        presented: Math.round((phoneLog.frames.length / seconds) * 10) / 10,
        load: Math.round(loadavg()[0] * 10) / 10,
        cpu: Math.round((cpuUsed / seconds) * 100),
        moves: moves.length,
        scrolls: scrolls.length,
        mode: scrollMode ? 'scroll' : 'mouse',
        transport: jpegOnly ? 'jpeg' : 'webrtc',
      },
    },
  });
  setTimeout(() => app.exit(0), 200);
}

/**
 * 电脑侧每条输入前的目标检查都花在哪：只读，不投递任何事件。
 * 应用给滚动的检查序列与 assertTargetsAllowed 一致（能力、窗口、浮层、落点应用）。
 */
async function guardProbe(): Promise<void> {
  const { MacosDesktopBackend } = await import('@main/services/computer/macos');
  const { systemPreferences } = await import('electron');
  const backend = new MacosDesktopBackend();
  const point = { x: 640, y: 420 };
  const time = async (_label: string, run: () => Promise<unknown>, n = 30) => {
    await run().catch(() => undefined);
    const samples: number[] = [];
    for (let i = 0; i < n; i += 1) {
      const started = performance.now();
      const ok = await run().then(
        () => true,
        () => false
      );
      if (ok) samples.push(performance.now() - started);
    }
    samples.sort((a, b) => a - b);
    const q = (p: number) => Math.round(samples[Math.floor(p * samples.length)] * 100) / 100;
    return samples.length ? { n: samples.length, p50: q(0.5), p90: q(0.9) } : { n: 0 };
  };
  const windows = await backend.windows().catch(() => []);
  process.send?.({
    type: 'result',
    data: {
      ax: systemPreferences.isTrustedAccessibilityClient(false),
      screen: systemPreferences.getMediaAccessStatus('screen'),
      windows: windows.length,
      capabilities: await time('capabilities', () => backend.capabilities()),
      list: await time('windows', () => backend.windows()),
      overlay: await time('overlayApps', () => backend.overlayApps(point)),
      target: await time('appForDesktopInput', () => backend.appForDesktopInput({ point })),
      guard: await time('guard', async () => {
        await backend.capabilities();
        await backend.windows().catch(() => []);
        await backend.overlayApps(point);
        await backend.appForDesktopInput({ point });
      }),
    },
  });
  setTimeout(() => app.exit(0), 100);
}

app.whenReady().then(main).catch(fail);
