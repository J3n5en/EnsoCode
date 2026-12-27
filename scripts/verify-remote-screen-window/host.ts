// verify-remote-screen-window.mjs 的 Electron 端：真无边框窗口 + 真 ScreenLiveView（页面里挂），
// 窗口按钮真的作用在这个 BrowserWindow 上；只画一张假桌面图，不读真实屏幕、不连远端。
import { writeFileSync } from 'node:fs';
import { remoteScreenWindowOptions } from '@main/windows/windowChrome';
import { REMOTE_SCREEN_TRAFFIC_LIGHT_INSET } from '@shared/windowControls';
import { app, BrowserWindow, ipcMain, screen } from 'electron';

const env = process.env;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

app.setPath('userData', env.VERIFY_USER_DATA as string);
app.commandLine.appendSwitch('use-mock-keychain');
app.dock?.hide();
app.on('window-all-closed', () => {});
const fail = (error: unknown) => {
  console.log(error instanceof Error ? error.stack : String(error));
  app.exit(1);
};
process.on('uncaughtException', fail);
process.on('unhandledRejection', fail);

let failed = 0;
const check = (name: string, pass: boolean, detail: unknown = '') => {
  if (!pass) failed += 1;
  console.log(
    `${pass ? '✓' : '✗'} ${name}${pass || detail === '' ? '' : `  ${JSON.stringify(detail)}`}`
  );
};

interface Shot {
  file: string;
  width: number;
  height: number;
}

interface Measure {
  innerWidth: number;
  innerHeight: number;
  barWidth: number;
  barHeight: number;
  paddingLeft: string;
  paddingRight: string;
  scrollWidth: number;
  toolbarRegion: string;
  buttonRegions: { name: string; region: string }[];
  buttons: string[];
}

async function measure(win: BrowserWindow): Promise<Measure> {
  return (await win.webContents.executeJavaScript(`(() => {
    const pick = (name) => document.querySelector('[data-enso="' + name + '"]');
    const bar = pick('screen-top-bar');
    const toolbar = pick('screen-toolbar');
    const region = (el) => (el ? getComputedStyle(el).getPropertyValue('-webkit-app-region').trim() : '');
    const buttons = toolbar ? [...toolbar.querySelectorAll('button')] : [];
    const box = bar ? bar.getBoundingClientRect() : { width: 0, height: 0 };
    return {
      innerWidth: window.innerWidth,
      innerHeight: window.innerHeight,
      barWidth: Math.round(box.width),
      barHeight: Math.round(box.height),
      paddingLeft: bar ? getComputedStyle(bar).paddingLeft : '',
      paddingRight: bar ? getComputedStyle(bar).paddingRight : '',
      scrollWidth: document.documentElement.scrollWidth,
      toolbarRegion: region(toolbar),
      buttonRegions: buttons.map((b) => ({
        name: b.getAttribute('data-enso') || b.getAttribute('aria-label') || 'button',
        region: region(b),
      })),
      buttons: buttons.map((b) => b.getAttribute('data-enso') || b.getAttribute('aria-label') || 'button'),
    };
  })()`)) as Measure;
}

async function open(
  platform: string
): Promise<{ win: BrowserWindow; settled: () => Promise<void> }> {
  const win = new BrowserWindow({
    width: 1280,
    height: 800,
    show: false,
    autoHideMenuBar: true,
    title: 'remote-screen-window-verify',
    ...remoteScreenWindowOptions(process.platform, true),
    webPreferences: {
      backgroundThrottling: false,
      nodeIntegration: true,
      contextIsolation: false,
    },
  });
  ipcMain.removeHandler('verify:window');
  ipcMain.handle('verify:window', (_event, channel: string) => {
    if (channel === 'minimize') win.minimize();
    if (channel === 'maximize') {
      if (win.isMaximized()) win.unmaximize();
      else win.maximize();
    }
    if (channel === 'close') win.close();
    if (channel === 'isMaximized') return win.isMaximized();
    if (channel === 'isFullScreen') return win.isFullScreen();
    if (channel === 'toggleFullScreen') win.setFullScreen(!win.isFullScreen());
    return undefined;
  });
  win.on('maximize', () => win.webContents.send('verify:maximized', true));
  win.on('unmaximize', () => win.webContents.send('verify:maximized', false));
  win.on('enter-full-screen', () => win.webContents.send('verify:fullscreen', true));
  win.on('leave-full-screen', () => win.webContents.send('verify:fullscreen', false));
  await win.loadFile(env.VERIFY_PAGE as string, { query: { platform } });
  const settled = async () => {
    for (let i = 0; i < 60; i += 1) {
      const ready = (await win.webContents.executeJavaScript(
        `!!document.querySelector('[data-enso="screen-jpeg-layer"]')`
      )) as boolean;
      if (ready) break;
      await sleep(100);
    }
    await sleep(700);
  };
  await settled();
  return { win, settled };
}

async function shot(win: BrowserWindow, file: string): Promise<void> {
  await sleep(250);
  const image = await win.webContents.capturePage();
  writeFileSync(file, image.toPNG());
  const size = image.getSize();
  console.log(`  截图 ${file} ${size.width}×${size.height}`);
}

async function run(platform: string, shots: Shot[]): Promise<void> {
  const { win } = await open(platform);
  const darwin = process.platform === 'darwin';
  console.log(`\n== 独立窗口 ${platform}（真窗口平台 ${process.platform}）==`);
  if (!win.isVisible() && env.VERIFY_SHOW === '1') win.showInactive();

  for (const item of shots) {
    if (item.file.includes('maximized')) {
      win.maximize();
      await sleep(500);
    } else if (item.file.includes('narrow')) {
      if (win.isMaximized()) win.unmaximize();
      win.setContentSize(item.width, item.height);
      await sleep(400);
    } else {
      if (win.isMaximized()) win.unmaximize();
      win.setContentSize(item.width, item.height);
      await sleep(300);
    }
    await shot(win, item.file);
    const m = await measure(win);
    const label = item.file.split('/').pop();
    check(`${label}: 顶栏铺满窗口宽`, Math.abs(m.barWidth - m.innerWidth) <= 2, {
      barWidth: m.barWidth,
      innerWidth: m.innerWidth,
    });
    check(`${label}: 页面没有横向溢出`, m.scrollWidth <= m.innerWidth + 1, {
      scrollWidth: m.scrollWidth,
      innerWidth: m.innerWidth,
    });
    check(`${label}: header 是 drag 区`, m.toolbarRegion === 'drag', m.toolbarRegion);
    check(
      `${label}: 每个顶栏按钮都是 no-drag`,
      m.buttonRegions.length > 0 && m.buttonRegions.every((b) => b.region === 'no-drag'),
      m.buttonRegions.filter((b) => b.region !== 'no-drag')
    );
    check(
      `${label}: 退出/全屏按钮齐全`,
      m.buttons.includes('screen-disconnect') && m.buttons.includes('screen-fullscreen'),
      m.buttons
    );
    if (platform === 'win32') {
      check(
        `${label}: Windows 不再给原生按钮让位`,
        Number.parseFloat(m.paddingRight) === 0,
        m.paddingRight
      );
      check(
        `${label}: 自绘最小化/最大化按钮齐全`,
        m.buttons.includes('screen-window-minimize') &&
          m.buttons.includes('screen-window-maximize') &&
          !m.buttons.includes('screen-minimize'),
        m.buttons
      );
    } else if (platform === 'darwin') {
      check(
        `${label}: macOS 红绿灯 inset = ${REMOTE_SCREEN_TRAFFIC_LIGHT_INSET}px`,
        Number.parseFloat(m.paddingLeft) === REMOTE_SCREEN_TRAFFIC_LIGHT_INSET,
        m.paddingLeft
      );
      check(
        `${label}: macOS 用原生红绿灯，不自绘窗口按钮`,
        !m.buttons.includes('screen-window-minimize') &&
          !m.buttons.includes('screen-window-maximize'),
        m.buttons
      );
    }
    if (darwin && item.file.includes('maximized')) {
      check(
        `${label}: 最大化后仍铺满`,
        Math.abs(m.barWidth - m.innerWidth) <= 2 && win.isMaximized(),
        { barWidth: m.barWidth, innerWidth: m.innerWidth, maximized: win.isMaximized() }
      );
    }
  }
  win.destroy();
}

async function main(): Promise<void> {
  const work = screen.getPrimaryDisplay().workAreaSize;
  await run('darwin', [
    { file: '/tmp/remote-window-normal.png', width: 1280, height: 800 },
    { file: '/tmp/remote-window-maximized.png', width: work.width, height: work.height },
    { file: '/tmp/remote-window-narrow.png', width: 900, height: 620 },
  ]);
  await run('win32', [{ file: '/tmp/remote-window-win-normal.png', width: 1280, height: 800 }]);
  console.log(failed === 0 ? '\n全部通过' : `\n${failed} 项失败`);
  app.exit(failed === 0 ? 0 : 1);
}

void app.whenReady().then(main);
