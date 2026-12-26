#!/usr/bin/env node
// 手机远程控屏触控板模式的逐段延迟：手指移动 → 本地光标 → 发出 → 电脑收到 → 电脑画出 → 采到 → 手机收到 → 手机显示。
//   node scripts/bench-remote-screen-latency.mjs --fps=15,30,60 --net=lan,wifi --runs=3 --tag=after
//   --content=scroll  划动时整屏文字跟着滚，每帧都很大
//   --low-latency  打开控屏面板里的「低延迟」
//   --repo=<另一份检出>  用同一份脚本量另一个版本（前后对比）
// 全程隔离：桌面是一个不显示的网页窗口，鼠标指令发给假后端，不碰真实鼠标、屏幕和 userData。
// 手机界面、直连通道、加密、控屏控制器、采集页和 WebRTC 都是真代码；网络延迟与丢包由本进程的 UDP 代理模拟。
import { spawn } from 'node:child_process';
import dgram from 'node:dgram';
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const HERE = path.resolve(import.meta.dirname, '..');
const arg = (name, fallback) =>
  process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? fallback;
const REPO = realpathSync(arg('repo', HERE));
const FPS = arg('fps', '15,30,60').split(',').map(Number);
const NETS = arg('net', 'lan').split(',');
const RUNS = Number(arg('runs', '1'));
const TAG = arg('tag', 'run');
const STROKES = Number(arg('strokes', '8'));
const LANDSCAPE = process.argv.includes('--landscape');
const RUN_TIMEOUT_MS = 90_000;

/** 单程延迟、抖动（指数分布均值）、丢包、带宽 */
const NETWORKS = {
  none: { delay: 0, jitter: 0, loss: 0, mbps: 1000 },
  lan: { delay: 2, jitter: 1, loss: 0, mbps: 100 },
  wifi: { delay: 12, jitter: 8, loss: 0.02, mbps: 10 },
  '5g': { delay: 20, jitter: 8, loss: 0.001, mbps: 60 },
  // 苹果设备的 Wi-Fi 每 524 ms 离开信道约 90 ms，包攒着一起到（WebKit bug 333767）
  jitter: { delay: 4, jitter: 3, loss: 0, mbps: 50, pauseEvery: 524, pauseFor: 90 },
};

mkdirSync(path.join(REPO, 'node_modules/.cache'), { recursive: true });
const WORK = mkdtempSync(path.join(REPO, 'node_modules/.cache/bench-remote-screen-'));
let child = null;
process.on('exit', () => {
  child?.kill('SIGKILL');
  rmSync(WORK, { recursive: true, force: true });
});
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => process.exit(1));

// ---------- UDP 代理：把每个候选地址换成代理端口，来回的包都在这里延迟、丢弃 ----------

function createProxy(net) {
  const reps = new Map();
  const sockets = [];
  let nextFree = 0;
  const counts = { sent: 0, lost: 0 };
  const represent = (address, port) => {
    const key = `${address}:${port}`;
    const known = reps.get(key);
    if (known) return known;
    const ready = new Promise((resolve) => {
      const socket = dgram.createSocket('udp4');
      sockets.push(socket);
      let lastAt = 0;
      const queue = [];
      let scheduled = false;
      const schedule = (now) => {
        if (scheduled) return;
        scheduled = true;
        setTimeout(drain, Math.max(0, queue[0].at - now));
      };
      const drain = () => {
        scheduled = false;
        const now = performance.now();
        while (queue.length && queue[0].at <= now + 0.3) queue.shift().go();
        if (queue.length) schedule(now);
      };
      socket.on('message', (data, from) => {
        counts.sent += 1;
        if (Math.random() < net.loss) {
          counts.lost += 1;
          return;
        }
        const now = performance.now();
        nextFree = Math.max(now, nextFree) + (data.length * 8) / (net.mbps * 1000);
        const wait = net.delay - net.jitter * Math.log(1 - Math.random());
        lastAt = Math.max(lastAt, nextFree + wait);
        const intoCycle = lastAt % (net.pauseEvery ?? Number.POSITIVE_INFINITY);
        if (intoCycle < (net.pauseFor ?? 0)) lastAt += net.pauseFor - intoCycle;
        queue.push({
          at: lastAt,
          go: () =>
            void represent(from.address, from.port).then((rep) => {
              try {
                rep.socket.send(data, port, address);
              } catch {}
            }),
        });
        schedule(now);
      });
      socket.on('error', () => {});
      socket.bind(0, () => resolve({ socket, port: socket.address().port }));
    });
    reps.set(key, ready);
    return ready;
  };
  return {
    counts,
    async rewrite(candidate) {
      const parts = candidate.replace(/^a=/, '').split(' ');
      const isV4 = /^\d+\.\d+\.\d+\.\d+$/.test(parts[4] ?? '');
      if (parts[2]?.toLowerCase() !== 'udp' || parts[7] !== 'host' || !isV4) return null;
      const rep = await represent(parts[4], Number(parts[5]));
      parts[5] = String(rep.port);
      return parts.join(' ');
    },
    close: () => {
      for (const socket of sockets) socket.close();
    },
  };
}

// ---------- 构建 ----------

const alias = [
  { find: /^@\/i18n$/, replacement: path.join(WORK, 'i18n.ts') },
  { find: '@shared', replacement: path.join(REPO, 'src/shared') },
  { find: '@enso/pair', replacement: path.join(REPO, 'packages/pair/src/index.ts') },
  { find: '@platform', replacement: path.join(WORK, 'platform.ts') },
  { find: '@main', replacement: path.join(REPO, 'src/main') },
  { find: '@', replacement: path.join(REPO, 'src/renderer') },
];

async function buildAll() {
  // 拷进被测检出，依赖才会从它自己的 node_modules 解析，不会混进第二份 React
  cpSync(path.join(HERE, 'scripts/bench-remote-screen-latency'), path.join(WORK, 'bench'), {
    recursive: true,
  });
  writeFileSync(
    path.join(WORK, 'index.html'),
    `<!doctype html><html lang="zh" class="dark"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head><body><div id="root"></div><script type="module" src="./main.tsx"></script></body></html>`
  );
  writeFileSync(
    path.join(WORK, 'style.css'),
    `@import "${REPO}/src/renderer/styles/globals.css";\n@source "${REPO}/src/renderer";\n`
  );
  writeFileSync(
    path.join(WORK, 'i18n.ts'),
    `import { translate } from '@shared/i18n';\nconst t = (key: string, params?: Record<string, string | number>) => translate('zh', key, params);\nexport const useI18n = () => ({ t, locale: 'zh' });\n`
  );
  writeFileSync(
    path.join(WORK, 'main.tsx'),
    `import './style.css';\nimport './bench/phone.tsx';\n`
  );
  writeFileSync(path.join(WORK, 'platform.ts'), `export { app } from 'electron';\n`);
  writeFileSync(path.join(WORK, 'host.ts'), `import './bench/host.ts';\n`);
  const [{ build }, { default: react }, { default: tailwindcss }] = await Promise.all([
    import('vite'),
    import('@vitejs/plugin-react'),
    import('@tailwindcss/vite'),
  ]);
  const common = { configFile: false, root: WORK, logLevel: 'error', resolve: { alias } };
  await build({
    ...common,
    base: './',
    plugins: [react(), tailwindcss()],
    build: { outDir: path.join(WORK, 'dist'), minify: true, chunkSizeWarningLimit: 20_000 },
  });
  await build({
    ...common,
    build: {
      outDir: path.join(WORK, 'host'),
      minify: false,
      target: 'node22',
      ssr: path.join(WORK, 'host.ts'),
      rollupOptions: {
        external: ['electron', 'node-datachannel', 'koffi'],
        output: { format: 'cjs', entryFileNames: 'host.cjs' },
      },
    },
    ssr: { noExternal: true, external: ['electron', 'node-datachannel', 'koffi'] },
  });
}

// ---------- 跑一轮 ----------

// 与应用启动时用的 WebRTC 开关一致；--trials 可另指定，用来试别的组合
const APP_TRIALS =
  /'(WebRTC-[^']+)'/.exec(readFileSync(path.join(REPO, 'src/main/index.ts'), 'utf8'))?.[1] ?? '';
const TRIALS = arg('trials', APP_TRIALS);

const electron = createRequire(path.join(REPO, 'package.json'))('electron');

/** 采集页里的时间线：报价、应答、ICE 状态各在什么时候发生 */
const CONNECT_PATCH = [
  'window.__marks = [];',
  'const mrk = (w) => window.__marks.push({ at: Date.now(), what: w });',
  'const PrevPeer = window.RTCPeerConnection;',
  'window.RTCPeerConnection = function (...a) {',
  '  const pc = new PrevPeer(...a);',
  '  mrk("capture pc created");',
  '  pc.addEventListener("iceconnectionstatechange", () => mrk("host ice " + pc.iceConnectionState));',
  '  pc.addEventListener("connectionstatechange", () => mrk("host conn " + pc.connectionState));',
  '  return pc;',
  '};',
  'const realOffer = window.__requestOffer;',
  'window.__requestOffer = async (...a) => { mrk("__requestOffer enter"); const r = await realOffer(...a); mrk("__requestOffer done"); return r; };',
  'const realAnswer = window.__setAnswer;',
  'window.__setAnswer = async (...a) => { mrk("__setAnswer enter"); const r = await realAnswer(...a); mrk("__setAnswer done"); return r; };',
  'const realIce = window.__addIce;',
  'window.__addIce = async (...a) => { mrk("__addIce"); return realIce(...a); };',
  'const realPlaying = window.__videoPlaying;',
  'window.__videoPlaying = (...a) => { mrk("__videoPlaying"); return realPlaying(...a); };',
].join('\n');

function runOnce(fps, netName) {
  const proxy = createProxy(NETWORKS[netName]);
  return new Promise((resolve, reject) => {
    const userData = mkdtempSync(path.join(WORK, 'user-'));
    const connect = process.argv.includes('--connect');
    const proc = spawn(electron, [path.join(WORK, 'host/host.cjs')], {
      stdio: ['ignore', 'inherit', process.env.BENCH_DEBUG ? 'inherit' : 'ignore', 'ipc'],
      env: {
        PATH: process.env.PATH,
        HOME: userData,
        TMPDIR: process.env.TMPDIR,
        ENSO_VERIFY: '1',
        BENCH_USER_DATA: userData,
        BENCH_PHONE: path.join(WORK, 'dist/index.html'),
        BENCH_FPS: String(fps),
        BENCH_CONTENT: arg('content', 'cursor'),
        BENCH_LOW_LATENCY: process.argv.includes('--low-latency') ? 'true' : 'false',
        BENCH_STROKES: connect ? '0' : String(STROKES),
        BENCH_LANDSCAPE: LANDSCAPE ? '1' : '',
        BENCH_SHOT: arg('shot', ''),
        BENCH_TRIALS: TRIALS,
        BENCH_CONNECT: connect ? '1' : '',
        BENCH_DESK_ANIMATE: process.argv.includes('--animate') ? '1' : '',
        BENCH_CAPTURE_PATCH: connect ? CONNECT_PATCH : arg('capture-patch', ''),
      },
    });
    child = proc;
    const timer = setTimeout(() => {
      proc.kill('SIGKILL');
      reject(new Error(`超时 fps=${fps} net=${netName}`));
    }, RUN_TIMEOUT_MS);
    let result = null;
    proc.on('message', async (msg) => {
      if (msg.type === 'rewrite') {
        const candidate = await proxy.rewrite(msg.candidate);
        if (proc.connected) proc.send({ id: msg.id, candidate });
      }
      if (msg.type === 'result') result = msg.data;
      if (msg.type === 'error') console.error(msg.error);
    });
    proc.on('exit', (code) => {
      clearTimeout(timer);
      proxy.close();
      if (result) resolve({ ...result, packets: proxy.counts });
      else reject(new Error(`Electron 退出 ${code}，没有结果`));
    });
  });
}

// ---------- 分析 ----------

const quantile = (values, p) => {
  if (values.length === 0) return Number.NaN;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))];
};

/** 每个手指采样点：光标走到该点的指令、画面各在什么时候出现。同一笔内位置单调，取第一个走到的 */
function chain(raw) {
  const rows = [];
  let missed = 0;
  for (const stroke of raw.strokes) {
    const { dir, from, to } = stroke;
    const within = (t) => t >= from && t < to;
    const reached = (list, fx) => list.find((e) => (e.fx - fx) * dir >= -1e-4);
    const dots = raw.dots.filter((d) => within(d.event));
    const moves = raw.moves.filter((m) => within(m.sent));
    for (const dot of dots) {
      const move = reached(moves, dot.fx);
      if (!move) {
        missed += 1;
        continue;
      }
      const byId = (list) => list.find((e) => e.id >= move.id);
      const paint = byId(raw.paints);
      const captured = byId(raw.captures);
      const frame = byId(raw.frames);
      if (!paint || !captured || !frame || !Number.isFinite(dot.painted)) {
        missed += 1;
        continue;
      }
      rows.push({
        dot: dot.painted - dot.event,
        input: dot.handled - dot.event,
        wait: move.sent - dot.handled,
        up: move.received - move.sent,
        inject: move.done - move.received,
        paint: paint.t - move.done,
        capture: captured.t - paint.t,
        send: frame.received - captured.t,
        play: frame.composed - frame.received,
        display: frame.shown - frame.composed,
        total: frame.shown - dot.event,
        behind: frame.shown - dot.painted,
      });
    }
  }
  // 划动期间光标每帧都在走，视频里隔了多久才看到它又动一次
  const gaps = raw.strokes.flatMap((stroke) => {
    let id = 0;
    const shown = [];
    for (const frame of raw.frames) {
      const moving = frame.shown > stroke.firstMove + 300 && frame.shown < stroke.firstMove + 800;
      if (!moving || frame.id <= id) continue;
      id = frame.id;
      shown.push(frame.shown);
    }
    return shown.slice(1).map((at, i) => at - shown[i]);
  });
  const starts = raw.strokes.map((s) => {
    const first = raw.dots.find((d) => d.event >= s.from && d.event < s.to);
    return first ? first.painted - s.firstMove : Number.NaN;
  });
  return { rows, missed, gaps, starts: starts.filter(Number.isFinite) };
}

const SEGMENTS = [
  ['dot', '本地圆点跟手（与下面各段并行）'],
  ['input', '触摸送到页面'],
  ['wait', '攒着等发送'],
  ['up', '上行（加密+直连）'],
  ['inject', '电脑控制器'],
  ['paint', '电脑画出光标'],
  ['capture', '采集'],
  ['send', '编码+发送+下行'],
  ['play', '手机抖动缓冲+解码'],
  ['display', '手机上屏'],
  ['total', '合计：手指→视频里的光标'],
  ['behind', '视频光标落后本地圆点'],
];

console.error('构建中…');
await buildAll();
if (process.argv.includes('--connect')) {
  const raw = await runOnce(FPS[0] ?? 30, NETS[0] ?? 'lan');
  const marks = [
    ...raw.timeline.phone.map((m) => ({ ...m, src: 'phone' })),
    ...raw.timeline.host.map((m) => ({ ...m, src: 'host ' })),
    ...raw.timeline.capture.map((m) => ({ ...m, src: 'cap  ' })),
  ].sort((a, b) => a.at - b.at);
  const base = marks.find((m) => m.what === 'start sent')?.at ?? marks[0]?.at ?? Date.now();
  console.log(`\n### ${TAG} 连接时间线（ms，0 = 手机发出连接请求）  ice=${raw.timeline.ice}`);
  console.log(
    `host conn=${raw.timeline.conn} sent=${JSON.stringify(raw.timeline.sent)} recv=${JSON.stringify(raw.timeline.recv)}`
  );
  for (const m of marks) console.log(`${String(m.at - base).padStart(6)}  ${m.src}  ${m.what}`);
  const jpeg = marks.find((m) => m.what === 'jpeg painted');
  const video = marks.find((m) => m.what === 'ui mode webrtc');
  if (jpeg && video) {
    console.log(
      `\nJPEG 首帧 ${jpeg.at - base}ms → WebRTC 画面 ${video.at - base}ms：JPEG 独占 ${video.at - jpeg.at}ms`
    );
  }
  process.exit(0);
}
const all = [];
for (let run = 0; run < RUNS; run += 1) {
  for (const net of NETS) {
    for (const fps of FPS) {
      const raw = await runOnce(fps, net);
      const { rows, missed, gaps, starts } = chain(raw);
      all.push({
        run,
        net,
        fps,
        rows,
        missed,
        gaps,
        starts,
        arrivals: raw.arrivals,
        received: raw.received,
        hintAfter: raw.hintAfter,
        stats: raw.stats,
        packets: raw.packets,
      });
      console.error(
        `run ${run + 1} ${net} ${fps}fps  样本 ${rows.length} 漏 ${missed}  合计 p50 ${quantile(
          rows.map((r) => r.total),
          0.5
        ).toFixed(0)} p90 ${quantile(
          rows.map((r) => r.total),
          0.9
        ).toFixed(0)}  ${JSON.stringify(raw.stats)}`
      );
    }
  }
}
for (const net of NETS) {
  console.log(`\n### ${TAG} ${net} ${JSON.stringify(NETWORKS[net])} p50 / p90 (ms)`);
  console.log(`| 段 | ${FPS.map((f) => `${f} 帧`).join(' | ')} |`);
  console.log(`|---|${FPS.map(() => '---|').join('')}`);
  for (const [key, name] of SEGMENTS) {
    const cells = FPS.map((fps) => {
      const values = all
        .filter((r) => r.net === net && r.fps === fps)
        .flatMap((r) => r.rows.map((x) => x[key]));
      return `${quantile(values, 0.5).toFixed(0)} / ${quantile(values, 0.9).toFixed(0)}`;
    });
    console.log(`| ${name} | ${cells.join(' | ')} |`);
  }
}
for (const net of NETS) {
  for (const fps of FPS) {
    const gaps = all.filter((r) => r.net === net && r.fps === fps).flatMap((r) => r.gaps);
    const seconds = gaps.reduce((sum, gap) => sum + gap, 0) / 1000;
    const stalls = gaps.filter((gap) => gap > 100).length;
    console.log(
      `${net} ${fps} 帧：视频光标相邻两次移动间隔 p50 ${quantile(gaps, 0.5).toFixed(0)} p95 ${quantile(gaps, 0.95).toFixed(0)} 最长 ${Math.max(...gaps).toFixed(0)} ms，超过 100 ms 的每秒 ${(stalls / seconds).toFixed(2)} 次`
    );
  }
}
for (const r of all) {
  console.log(
    `${r.net} ${r.fps} 帧 第 ${r.run + 1} 轮：卡顿提示${r.hintAfter === null ? '没有出现' : `在开始划动 ${r.hintAfter.toFixed(0)} 秒后出现`}`
  );
}
const out = `/tmp/trackpad-latency-${TAG}.json`;
writeFileSync(out, JSON.stringify(all));
console.log(`\n原始数据 ${out}`);
process.exit(0);
