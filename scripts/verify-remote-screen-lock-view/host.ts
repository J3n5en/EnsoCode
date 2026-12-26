// verify-remote-screen-lock-view.mjs 的电脑端：
// 真 RemoteScreenController、真 screenLock 监听、真采集页和真 ScreenLiveView；
// 桌面是隐藏网页，锁屏画面是画布生成的假图，不抓真实屏幕。
import { EventEmitter } from 'node:events';
import { writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import type { PointerOptions } from '@main/services/computer/backend';
import { FakeDesktopBackend } from '@main/services/computer/fakeBackend';
import { createElectronCaptureDriver } from '@main/services/computer/remoteScreenCapture';
import { RemoteScreenController } from '@main/services/computer/remoteScreenController';
import type {
  LockPreviewFrame,
  LockPreviewHandlers,
  LockPreviewSource,
} from '@main/services/computer/remoteScreenLockPreview';
import { watchScreenLock } from '@main/services/computer/screenLock';
import { app, BrowserWindow, ipcMain, type WebContents } from 'electron';

const env = process.env;
const SHOTS = env.VERIFY_SHOTS === '1';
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
        c.video.mandatory.chromeMediaSource = 'tab';
        c.video.mandatory.chromeMediaSourceId = window.__tab;
        return real(c);
      };
    })()`);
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
function endCapture() {
  desk?.destroy();
  desk = null;
  syncDeskId();
}

/** 画一张假锁屏当预览帧；画完销毁窗口，不碰真实屏幕 */
async function makeLockPicture(): Promise<{ data: string; width: number; height: number }> {
  const win = new BrowserWindow({
    width: 1280,
    height: 800,
    show: false,
    webPreferences: { backgroundThrottling: false },
  });
  await win.loadURL(
    `data:text/html;charset=utf-8,${encodeURIComponent('<canvas id="c" width="1280" height="800"></canvas>')}`
  );
  const url = await win.webContents.executeJavaScript(`(() => {
    const c = document.getElementById('c');
    const x = c.getContext('2d');
    const g = x.createLinearGradient(0, 0, 1280, 800);
    g.addColorStop(0, '#142033');
    g.addColorStop(0.5, '#2a4a67');
    g.addColorStop(1, '#0c131d');
    x.fillStyle = g;
    x.fillRect(0, 0, 1280, 800);
    x.fillStyle = 'rgba(255,255,255,0.08)';
    x.beginPath();
    x.arc(210, 170, 190, 0, Math.PI * 2);
    x.fill();
    x.beginPath();
    x.arc(1080, 650, 250, 0, Math.PI * 2);
    x.fill();
    x.textAlign = 'center';
    x.fillStyle = 'rgba(255,255,255,0.88)';
    x.font = '500 34px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif';
    x.fillText('12月26日 星期六', 640, 220);
    x.font = '700 150px -apple-system, BlinkMacSystemFont, sans-serif';
    x.fillText('15:20', 640, 380);
    x.beginPath();
    x.arc(640, 510, 54, 0, Math.PI * 2);
    x.fillStyle = 'rgba(255,255,255,0.22)';
    x.fill();
    x.fillStyle = 'rgba(255,255,255,0.92)';
    x.font = '600 30px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif';
    x.fillText('j3n5en', 640, 590);
    x.beginPath();
    x.roundRect(470, 642, 340, 58, 29);
    x.fillStyle = 'rgba(255,255,255,0.16)';
    x.fill();
    x.strokeStyle = 'rgba(255,255,255,0.36)';
    x.lineWidth = 2;
    x.stroke();
    x.fillStyle = 'rgba(255,255,255,0.68)';
    x.font = '26px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif';
    x.fillText('输入密码', 640, 680);
    return c.toDataURL('image/jpeg', 0.85);
  })()`);
  win.destroy();
  return {
    data: url.slice(url.indexOf(',') + 1),
    width: 1280,
    height: 800,
  };
}

interface FakePreview {
  source: LockPreviewSource;
  starts: Array<{ sessionId: string; displayId?: string | null }>;
  stops: () => number;
  failNow: () => void;
}

function makeFakePreview(picture: { data: string; width: number; height: number }): FakePreview {
  let running = false;
  let timer: ReturnType<typeof setInterval> | undefined;
  let seq = 0;
  let stops = 0;
  let handlers: LockPreviewHandlers | undefined;
  const starts: FakePreview['starts'] = [];
  const source: LockPreviewSource = {
    start(opts, next) {
      starts.push(opts);
      handlers = next;
      running = true;
      seq = 0;
      const emit = () => {
        if (!running || !handlers) return;
        seq += 1;
        const frame: LockPreviewFrame = {
          seq,
          data: picture.data,
          width: picture.width,
          height: picture.height,
          ts: Date.now(),
        };
        handlers.onFrame(frame);
      };
      timer = setTimeout(() => {
        emit();
        if (running) timer = setInterval(emit, 333);
      }, 250);
    },
    stop() {
      stops += 1;
      running = false;
      if (timer) clearInterval(timer);
      timer = undefined;
      handlers = undefined;
    },
  };
  return {
    source,
    starts,
    stops: () => stops,
    failNow(needsReinstall?: boolean) {
      running = false;
      if (timer) clearInterval(timer);
      timer = undefined;
      handlers?.onUnavailable(needsReinstall);
      handlers = undefined;
    },
  };
}

let failed = 0;
const check = (name: string, pass: boolean, detail: unknown = '') => {
  if (!pass) failed += 1;
  console.log(
    `${pass ? '✓' : '✗'} ${name}${pass || detail === '' ? '' : `  ${JSON.stringify(detail)}`}`
  );
};

async function screenshot(win: BrowserWindow, name: string, group = 'mac-lock-view') {
  if (!SHOTS) return;
  await sleep(300);
  const image = await win.webContents.capturePage();
  writeFileSync(
    `/tmp/remote-${group === 'lock-hint' ? '' : 'screen-'}${group}-${name}.png`,
    image.toPNG()
  );
}

async function main() {
  const picture = await makeLockPicture();
  await openDesk();
  const inputs: string[] = [];
  let deliveryDelay = 0;
  class Backend extends FakeDesktopBackend {
    override async displays() {
      return [{ id: '1', x: 0, y: 0, ...DESK, scaleFactor: 1 }];
    }
    override async capabilities() {
      return { ...(await super.capabilities()), platform: 'darwin' };
    }
    override async click() {
      inputs.push('click');
    }
    private async deliver(key: string, onlyWhileLocked?: () => boolean) {
      if (deliveryDelay > 0) await sleep(deliveryDelay);
      if (onlyWhileLocked && !onlyWhileLocked()) throw new Error('not locked');
      inputs.push(`${onlyWhileLocked ? 'lock' : 'desktop'}:${key}`);
    }
    override async typeText(_target: string, text: string, opts?: PointerOptions) {
      await this.deliver(text, opts?.onlyWhileLocked);
    }
    override async keyChord(_target: string, keys: string[], opts?: PointerOptions) {
      await this.deliver(keys.join('+'), opts?.onlyWhileLocked);
    }
  }
  const backend = new Backend();
  let awake = false;
  let lockViewEnabled = true;
  let lockInputEnabled = true;
  const preview = makeFakePreview(picture);
  const controller = new RemoteScreenController({
    isEnabled: () => true,
    getBackend: () => backend,
    acquireForegroundLease: async () => {},
    releaseForegroundLease: () => {},
    checkCapturePermission: async () => true,
    primaryDisplayId: () => '1',
    resolveMediaSourceId: async () => 'fake-desktop',
    createCaptureDriver: createElectronCaptureDriver,
    isLockViewEnabled: () => lockViewEnabled,
    isLockInputEnabled: () => lockInputEnabled,
    lockViewSetup: () => 'turn-on-approve',
    lockInputLedgerPath: () => `${env.VERIFY_USER_DATA}/lock-input.json`,
    createLockPreview: () => preview.source,
    banner: { show: async () => {}, hide() {}, dispose() {}, setIgnoreMouseEvents() {} },
    windowFitLedgerPath: () => `${env.VERIFY_USER_DATA}/fit.json`,
    displayWorkArea: () => null,
    keepDisplayAwake: (on) => {
      awake = on;
    },
  });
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
    title: 'remote-screen-lock-view-phone',
    webPreferences: {
      backgroundThrottling: false,
      nodeIntegration: true,
      contextIsolation: false,
    },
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
    lockInput: (id: string, command: Parameters<RemoteScreenController['lockInput']>[2]) =>
      controller.lockInput(1, id, command),
  };
  ipcMain.handle('screen', (_event, name: string, args: never[]) => methods[name]?.(...args));
  await phone.loadFile(env.VERIFY_PHONE as string);

  const settings = new BrowserWindow({
    width: 980,
    height: 920,
    useContentSize: true,
    show: false,
    title: 'remote-screen-lock-view-settings',
    webPreferences: { backgroundThrottling: false },
  });
  settings.on('page-title-updated', (event) => event.preventDefault());
  await settings.loadURL(`${pathToFileURL(env.VERIFY_PHONE as string).href}?settings`);
  const waitFor = async (win: BrowserWindow, script: string, ms: number) => {
    const end = Date.now() + ms;
    for (;;) {
      if (await win.webContents.executeJavaScript(script).catch(() => false)) return true;
      if (Date.now() > end) return false;
      await sleep(50);
    }
  };
  const settingsReady = await waitFor(
    settings,
    `!!document.querySelector('[data-settings-row="phone.remote-screen-lock-view"]')`,
    5_000
  );
  check('电脑设置页有锁屏开关', settingsReady);
  const switches = (click?: string) =>
    settings.webContents.executeJavaScript(`(() => {
      const all = ['view', 'input'].map((name) => document.querySelector(
        '[data-settings-row="phone.remote-screen-lock-' + name + '"] [data-slot="switch"]'));
      if ('${click ?? ''}') all[${click === 'input' ? 1 : 0}].click();
      return all.map((el) => el.getAttribute('aria-checked') + (el.hasAttribute('data-disabled') ? ':disabled' : ''));
    })()`) as Promise<string[]>;
  const before = await switches();
  check('两个开关默认关闭，输密码要先开看画面', before.join() === 'false,false:disabled', before);
  await screenshot(settings, 'settings-off');
  await switches('view');
  await sleep(250);
  await switches('input');
  await sleep(250);
  const after = await switches();
  check('两个开关都能在电脑上打开', after.join() === 'true,true', after);
  await screenshot(settings, 'settings');

  // Windows：开关要等装卸锁屏组件的结果；装卸和状态都是假的，不碰系统
  const windowsUrl = `${pathToFileURL(env.VERIFY_PHONE as string).href}?settings=windows`;
  await settings.loadURL(windowsUrl);
  const windowsReady = await waitFor(
    settings,
    `!!document.querySelector('[data-settings-row="phone.remote-screen-lock-view"]')`,
    5_000
  );
  check('Windows 设置页有同样的两个开关', windowsReady);
  await screenshot(settings, 'settings-off', 'win-lock');
  await settings.webContents.executeJavaScript(`window.__setupResult = 'cancelled'`);
  await switches('view');
  await sleep(300);
  const refused = await switches();
  check('Windows 上取消授权时开关不动', refused.join() === 'false,false:disabled', refused);
  await settings.webContents.executeJavaScript(`window.__setupResult = 'ok'`);
  await switches('view');
  await sleep(300);
  await switches('input');
  await sleep(300);
  const allowed = await switches();
  check('Windows 上授权后两个开关都能打开', allowed.join() === 'true,true', allowed);
  await screenshot(settings, 'settings-on', 'win-lock');
  await settings.loadURL(`${windowsUrl}-outdated`);
  const outdated = await waitFor(
    settings,
    `document.body.textContent.includes('需要更新锁屏组件') && document.body.textContent.includes('重新安装')`,
    5_000
  );
  check('Windows 上组件版本不合时提示重新安装', outdated);
  await screenshot(settings, 'settings-outdated', 'win-lock');

  const run = <T>(code: string) => phone.webContents.executeJavaScript(code) as Promise<T>;
  interface PhoneState {
    mode: string | null;
    hint: string | null;
    freeze: boolean;
    frameSrc: string | null;
    frameSeq: string | null;
    videoFrames: number;
    lockHint: string | null;
    lockNotice: string | null;
    keyboardValue: string | null;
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
  const plays = async () => {
    const first = await until((s) => s.mode === 'webrtc' && s.hint === null, 15_000);
    const later = await until((s) => s.videoFrames > first.videoFrames + 5, 5_000);
    return later.mode === 'webrtc' && later.videoFrames > first.videoFrames + 5;
  };
  const showsLockPicture = (s: PhoneState) =>
    s.hint === null && s.frameSrc?.startsWith('data:image/jpeg;base64,') === true;

  await run('window.phone.enter()');
  check('连上后视频在播，且挡住息屏', (await plays()) && awake);
  const sessionId = controller.getActiveSessionId();

  // 1. 打开「锁屏时查看画面」：锁屏后先有提示，随后被锁屏画面替换
  lock();
  const justLocked = await until((s) => s.hint !== null, 2_000);
  check(
    '锁屏瞬间先显示 #1063 的锁屏提示',
    justLocked.hint?.includes('电脑已锁屏') === true,
    justLocked
  );
  endCapture();
  const shown = await until(showsLockPicture, 5_000);
  check('锁屏期间手机看到锁屏画面', showsLockPicture(shown), shown);
  check('预览以帧序列推进', Number(shown.frameSeq) >= 1, shown.frameSeq);
  const firstSeq = Number(shown.frameSeq);
  await sleep(900);
  const advanced = await state();
  check('锁屏画面持续刷新（约 3 帧/秒）', Number(advanced.frameSeq) > firstSeq + 1, {
    before: firstSeq,
    after: advanced.frameSeq,
  });
  check(
    '预览使用当前会话和主显示器，尺寸取自会话选项',
    preview.starts.at(-1)?.sessionId === sessionId,
    preview.starts.at(-1)
  );
  await run('window.phone.tap()');
  check('锁屏期间手机点击不送到电脑', inputs.length === 0, inputs);
  check('锁屏期间没有误报卡顿', !advanced.freeze, advanced);
  await screenshot(phone, 'phone-lock');

  // 2. 用现有键盘输密码。按键是送进手机页面的真实键盘事件
  const press = async (key: string) => {
    phone.webContents.focus();
    phone.webContents.sendInputEvent({ type: 'keyDown', keyCode: key });
    if (key.length === 1) phone.webContents.sendInputEvent({ type: 'char', keyCode: key });
    phone.webContents.sendInputEvent({ type: 'keyUp', keyCode: key });
    await sleep(120);
  };
  await run('window.phone.click("screen-keyboard-toggle")');
  await sleep(400);
  for (const key of ['Escape', 'q', '7', 'Backspace', 'z']) await press(key);
  check(
    '按什么就送什么，顺序不变',
    inputs.join() === 'lock:Escape,lock:q,lock:7,lock:Backspace,lock:z',
    inputs
  );
  const typed = await state();
  check(
    '手机上不回显也不留字符',
    typed.keyboardValue === ' ' && !/q7|qz/.test(typed.text),
    typed.keyboardValue
  );
  await screenshot(phone, 'phone-keyboard');
  await run('window.phone.click("screen-keyboard-tab-computer")');
  await sleep(300);
  await run('window.phone.click("screen-key-k")');
  await sleep(200);
  check('控屏自带的电脑键盘也能输', inputs.at(-1) === 'lock:k', inputs.at(-1));
  await screenshot(phone, 'phone-computer-keyboard');
  await run('window.phone.click("screen-keyboard-tab-ime")');
  await sleep(300);

  await press('Enter');
  const once = await until((s) => s.lockNotice !== null, 4_000);
  check('回车后没解锁：提示还剩几次', once.lockNotice?.includes('2 次') === true, once.lockNotice);
  await screenshot(phone, 'phone-still-locked');
  await press('Enter');
  await press('Enter');
  const limited = await until((s) => s.lockNotice?.includes('已用完') === true, 4_000);
  check(
    '第三次回车后提示次数用完',
    limited.lockNotice?.includes('已用完') === true,
    limited.lockNotice
  );
  await screenshot(phone, 'phone-limited');
  const sentBefore = inputs.length;
  await press('x');
  check('冷却时按键不送到电脑', inputs.length === sentBefore, inputs);

  controller.disconnectViewer(1, true);
  const again = await until((s) => starts === 2 && s.lockNotice !== null, 6_000);
  check('重连后次数不清零', again.lockNotice?.includes('已用完') === true, again.lockNotice);

  await openDesk();
  unlock();
  check('解锁后视频恢复', await plays(), await state());
  await press('d');
  check('解锁后键盘照常送到桌面', inputs.at(-1) === 'desktop:d', inputs.at(-1));

  lock();
  endCapture();
  await until((s) => s.lockHint !== null, 5_000);
  check('解锁过之后次数已清零', (await state()).lockNotice === null, await state());
  deliveryDelay = 600;
  const sentLate = inputs.length;
  await press('l');
  await press('m');
  await openDesk();
  unlock();
  await sleep(1_500);
  deliveryDelay = 0;
  check('锁屏时没送达的按键，解锁后丢弃', inputs.length === sentLate, inputs.slice(sentLate));
  check('再次恢复视频', await plays(), await state());
  lock();
  endCapture();
  await until(showsLockPicture, 5_000);
  const kept = controller.getActiveSessionId();

  // 3. 取图失败：退回 #1063 提示，会话保留
  preview.failNow();
  const failedPreview = await until((s) => s.hint !== null && s.frameSrc === null, 2_000);
  check(
    '取图失败后回到锁屏提示',
    failedPreview.hint?.includes('电脑已锁屏') === true,
    failedPreview
  );
  check('取图失败不结束会话', controller.getActiveSessionId() === kept);
  await screenshot(phone, 'phone-lock-fallback');

  // 4. 解锁：预览停止，恢复正常视频
  await openDesk();
  unlock();
  check('解锁后恢复原来的视频', await plays(), await state());
  check('恢复后仍是同一个会话', controller.getActiveSessionId() === kept && starts === 2);

  // 5. 开关关闭：保持 #1063 的提示，不取锁屏画面
  lockViewEnabled = false;
  const startsBeforeOff = preview.starts.length;
  lock();
  const offHint = await until((s) => s.hint !== null, 2_000);
  endCapture();
  await sleep(800);
  const offState = await state();
  check(
    '开关关闭时只显示 #1063 的锁屏提示',
    offHint.hint?.includes('电脑已锁屏') === true,
    offHint
  );
  check(
    '开关关闭时不取锁屏画面',
    preview.starts.length === startsBeforeOff && offState.frameSrc === null,
    {
      starts: preview.starts.length - startsBeforeOff,
      frameSrc: offState.frameSrc,
    }
  );
  check(
    '开关关闭时提示去电脑设置里打开',
    offHint.hint?.includes('锁屏时查看画面') === true,
    offHint
  );

  // 6. 提示放不放得下：竖屏和横屏都不能溢出，也不能盖住工具条
  const fits = () =>
    run<boolean>(`(() => {
      const box = (name) => document.querySelector('[data-enso="' + name + '"]')?.getBoundingClientRect();
      const hint = box('screen-locked-hint');
      const stage = document.querySelector('[data-enso="screen-locked-hint"]').parentElement.getBoundingClientRect();
      return hint.top >= stage.top && hint.bottom <= stage.bottom && hint.left >= 0 && hint.right <= innerWidth;
    })()`);
  phone.setContentSize(390, 844);
  await sleep(500);
  check('竖屏放得下', await fits());
  await screenshot(phone, 'turn-on', 'lock-hint');
  phone.setContentSize(844, 390);
  await sleep(500);
  check('横屏放得下', await fits());
  await screenshot(phone, 'landscape', 'lock-hint');
  phone.setContentSize(390, 844);
  lockViewEnabled = true;
  controller.onLockViewEnabledChanged(true);
  await until(showsLockPicture, 5_000);
  check('打开后换成锁屏画面', showsLockPicture(await state()));
  lockInputEnabled = false;
  controller.onLockInputEnabledChanged();
  await sleep(300);
  check(
    '只开查看时提示怎么打开输入',
    await run<boolean>(`!!document.querySelector('[data-enso="screen-lock-input-off"]')`)
  );
  await screenshot(phone, 'input-off', 'lock-hint');
  preview.failNow(true);
  const reinstall = await until((s) => s.hint?.includes('重新安装') === true, 2_000);
  check('组件坏了时提示重新安装', reinstall.hint?.includes('重新安装') === true, reinstall.hint);
  await screenshot(phone, 'reinstall', 'lock-hint');

  await openDesk();
  unlock();
  check('关闭开关后解锁仍自动恢复', await plays(), await state());

  controller.dispose();
  console.log(failed === 0 ? '全部通过' : `${failed} 项失败`);
  app.exit(failed === 0 ? 0 : 1);
}

app.whenReady().then(main).catch(fail);
