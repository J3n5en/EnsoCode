// verify-remote-screen-lock.mjs 的电脑端：真的控屏控制器、锁屏监听和采集页，桌面是一个隐藏网页。
import { EventEmitter } from 'node:events';
import { existsSync, rmSync } from 'node:fs';
import { FakeDesktopBackend } from '@main/services/computer/fakeBackend';
import { createElectronCaptureDriver } from '@main/services/computer/remoteScreenCapture';
import { RemoteScreenController } from '@main/services/computer/remoteScreenController';
import { watchScreenLock } from '@main/services/computer/screenLock';
import { app, BrowserWindow, ipcMain, type WebContents } from 'electron';

const env = process.env;
const HOLD = env.VERIFY_HOLD === '1';
const NEXT = '/tmp/remote-screen-lock-next';
const DESK = { width: 1512, height: 982 };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

app.setPath('userData', env.VERIFY_USER_DATA as string);
app.commandLine.appendSwitch('use-mock-keychain');
app.commandLine.appendSwitch('disable-features', 'WebRtcHideLocalIpsWithMdns');
app.dock?.hide();
app.on('window-all-closed', () => {});
const fail = (error: unknown) => {
  console.log(error instanceof Error ? error.stack : String(error));
  app.exit(1);
};
process.on('uncaughtException', fail);
process.on('unhandledRejection', fail);

const DESK_HTML = `<!doctype html><meta charset="utf-8"><style>
body{margin:0;background:#1e1e2e;color:#cdd6f4;font:15px/1.6 Menlo,monospace;overflow:hidden}
pre{margin:40px 30px;column-count:2}#n{position:fixed;right:30px;bottom:20px;font-size:40px;color:#a6e3a1}
</style><pre id="t"></pre><div id="n"></div><script>
t.textContent=Array.from({length:70},(_,i)=>'const row'+i+' = load('+(i*7919%9973)+');').join('\\n');
let k=0;setInterval(()=>{n.textContent=++k},50)</script>`;

let desk: BrowserWindow | null = null;
let capture: WebContents | null = null;
let captureTries = 0;
const syncDeskId = () => {
  if (!capture || capture.isDestroyed()) return;
  const id = desk?.webContents.getMediaSourceId(capture) ?? 'gone';
  void capture.executeJavaScript(`window.__tab=${JSON.stringify(id)}`);
};
app.on('web-contents-created', (_event, contents) => {
  contents.on('dom-ready', () => {
    if (!contents.getURL().includes('remote-screen-capture')) return;
    capture = contents;
    syncDeskId();
    void contents.executeJavaScript(`(() => {
      const real = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
      navigator.mediaDevices.getUserMedia = (c) => {
        console.log('capture-try');
        c.video.mandatory.chromeMediaSource = 'tab';
        c.video.mandatory.chromeMediaSourceId = window.__tab;
        return real(c);
      };
    })()`);
  });
  contents.on('console-message', (event) => {
    if (event.message === 'capture-try') captureTries += 1;
  });
});
async function openDesk() {
  desk = new BrowserWindow({
    ...DESK,
    show: false,
    webPreferences: { backgroundThrottling: false },
  });
  await desk.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(DESK_HTML)}`);
  syncDeskId();
}
/** 被采的页面没了，采集轨道随之真的结束，和锁屏时一样 */
function endCapture() {
  desk?.destroy();
  desk = null;
  syncDeskId();
}

let failed = 0;
const check = (name: string, pass: boolean, detail: unknown = '') => {
  if (!pass) failed += 1;
  console.log(
    `${pass ? '✓' : '✗'} ${name}${pass || detail === '' ? '' : `  ${JSON.stringify(detail)}`}`
  );
};

async function main() {
  await openDesk();
  const inputs: string[] = [];
  class Backend extends FakeDesktopBackend {
    override async displays() {
      return [{ id: '1', x: 0, y: 0, ...DESK, scaleFactor: 1 }];
    }
    override async click() {
      inputs.push('click');
    }
  }
  const backend = new Backend();
  let awake = false;
  const controller = new RemoteScreenController({
    isEnabled: () => true,
    getBackend: () => backend,
    acquireForegroundLease: async () => {},
    releaseForegroundLease: () => {},
    checkCapturePermission: async () => true,
    primaryDisplayId: () => '1',
    resolveMediaSourceId: async () => 'fake-desktop',
    createCaptureDriver: createElectronCaptureDriver,
    banner: { show: async () => {}, hide() {}, dispose() {}, setIgnoreMouseEvents() {} },
    windowFitLedgerPath: () => `${env.VERIFY_USER_DATA}/fit.json`,
    displayWorkArea: () => null,
    keepDisplayAwake: (on) => {
      awake = on;
    },
  });
  // 不接系统的 powerMonitor：跑的时候有人真锁屏或解锁，会混进来
  const monitor = new EventEmitter();
  watchScreenLock((locked) => controller.onScreenLockChanged(locked), {
    platform: 'win32',
    monitor,
    readMacLocked: async () => false,
  });
  const lock = () => monitor.emit('lock-screen');
  const unlock = () => monitor.emit('unlock-screen');

  const phone = new BrowserWindow({
    width: 440,
    height: 860,
    useContentSize: true,
    show: false,
    title: 'remote-screen-lock-phone',
    webPreferences: { backgroundThrottling: false, nodeIntegration: true, contextIsolation: false },
  });
  phone.on('page-title-updated', (event) => event.preventDefault());
  const toPhone = (channel: string, value: unknown) => phone.webContents.send(channel, value);
  let starts = 0;
  const methods: Record<string, (...args: never[]) => unknown> = {
    listSources: () => controller.listSources(),
    start: (opts: Parameters<RemoteScreenController['start']>[1]) => {
      starts += 1;
      return controller.start(1, opts, {
        sendFrame: (frame) => toPhone('screen-frame', frame),
        sendEvent: (event) => toPhone('screen-event', event),
      });
    },
    stop: (id: string) => controller.stop(1, id),
    updateOptions: (id: string, opts: Parameters<RemoteScreenController['updateOptions']>[2]) =>
      controller.updateOptions(1, id, opts),
    nudge: (id: string) => controller.nudge(1, id),
    ack: (id: string, seq: number) => controller.ack(1, id, seq),
    signal: (signal: Parameters<RemoteScreenController['signal']>[1]) =>
      controller.signal(1, signal),
    input: (id: string, command: Parameters<RemoteScreenController['input']>[2]) =>
      controller.input(1, id, command),
  };
  ipcMain.handle('screen', (_event, name: string, args: never[]) => methods[name]?.(...args));
  await phone.loadFile(env.VERIFY_PHONE as string);
  if (HOLD) phone.showInactive();

  const run = <T>(code: string) => phone.webContents.executeJavaScript(code) as Promise<T>;
  interface PhoneState {
    mode: string | null;
    hint: string | null;
    freeze: boolean;
    videoFrames: number;
    text: string;
  }
  const state = () => run<PhoneState>('window.phone.state()');
  const until = async (ready: (s: PhoneState) => boolean, ms: number) => {
    const end = Date.now() + ms;
    for (;;) {
      const s = await state();
      if (ready(s) || Date.now() > end) return s;
      await sleep(50);
    }
  };
  /** 真的在播：WebRTC 接上且解码帧数还在涨 */
  const plays = async () => {
    const first = await until((s) => s.mode === 'webrtc' && s.hint === null, 15_000);
    const later = await until((s) => s.videoFrames > first.videoFrames + 5, 5_000);
    return later.mode === 'webrtc' && later.videoFrames > first.videoFrames + 5;
  };
  const shot = async (name: string) => {
    if (!HOLD) return;
    rmSync(NEXT, { force: true });
    console.log(`SHOT ${name}`);
    while (!existsSync(NEXT)) await sleep(200);
    rmSync(NEXT, { force: true });
  };

  await run('window.phone.enter()');
  check('连上后视频在播，且挡住息屏', (await plays()) && awake);
  await shot('live');
  const sessionId = controller.getActiveSessionId();

  for (const order of ['先通知后断流', '先断流后通知']) {
    const steps = order === '先通知后断流' ? [lock, endCapture] : [endCapture, lock];
    steps[0]();
    await sleep(300);
    steps[1]();
    const s = await until((x) => x.hint !== null, 3_000);
    check(`${order}：手机显示锁屏提示`, s.hint === '电脑已锁屏，解锁后自动恢复', s.hint);
    if (order === '先通知后断流') await shot('locked');
    const tries = captureTries;
    await run('window.phone.tap()');
    // 要长过卡顿检测出手的时间
    await sleep(12_000);
    const still = await state();
    check(`${order}：会话还在，没有误报卡顿`, still.hint !== null && !still.freeze, still);
    check(`${order}：锁屏期间没有申请采集`, captureTries === tries, captureTries - tries);
    check(`${order}：锁屏期间没有输入送到电脑`, inputs.length === 0, inputs);
    await openDesk();
    unlock();
    check(`${order}：解锁后视频自动恢复`, await plays(), await state());
    check(
      `${order}：还是同一个会话`,
      controller.getActiveSessionId() === sessionId && starts === 1
    );
    if (order === '先通知后断流') await shot('restored');
  }

  endCapture();
  lock();
  await until((s) => s.hint !== null, 3_000);
  unlock();
  await sleep(800);
  check('解锁后采集还没好：提示不撤', (await state()).hint !== null);
  await openDesk();
  check('采集好了就恢复，不用手动重连', (await plays()) && starts === 1);

  lock();
  endCapture();
  await until((s) => s.hint !== null, 3_000);
  controller.disconnectViewer(1, true);
  const back = await until((s) => s.hint !== null && starts === 2, 5_000);
  check('锁屏中断线重连：仍看到锁屏提示', back.hint !== null && starts === 2, back);
  await openDesk();
  unlock();
  check('重连后解锁照样恢复', await plays());

  endCapture();
  lock();
  await until((s) => s.hint !== null, 3_000);
  unlock();
  const gaveUp = await until((s) => s.text.includes('重新连接'), 20_000);
  check('一直恢复不了：说明原因并给重连', gaveUp.text.includes('没能恢复画面') && !awake, gaveUp);
  await shot('failed');

  await openDesk();
  await run(
    `[...document.querySelectorAll('button')].find((b) => b.textContent === '重新连接').click()`
  );
  check('点重新连接能回来', await plays());
  lock();
  await until((s) => s.hint !== null, 3_000);
  controller.stop(1);
  await run('window.phone.click("screen-disconnect")');
  const tries = captureTries;
  unlock();
  await sleep(2_000);
  check(
    '主动断开后解锁不会自动开始',
    controller.getActiveSessionId() === null && captureTries === tries && !awake
  );
  controller.dispose();
  console.log(failed === 0 ? '全部通过' : `${failed} 项失败`);
  app.exit(failed === 0 ? 0 : 1);
}

app.whenReady().then(main).catch(fail);
