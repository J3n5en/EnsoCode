// verify-remote-screen-window.mjs 的 Electron 端：真无边框窗口 + 真 ScreenLiveView（页面里挂），
// 窗口按钮真的作用在这个 BrowserWindow 上；只画一张假桌面图，不读真实屏幕、不连远端。
import { writeFileSync } from 'node:fs';
import { remoteScreenWindowOptions, windowChromeOptions } from '@main/windows/windowChrome';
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
  /** 顶栏每一像素列在 header 中线上的计算拖拽区 + 命中元素 */
  dragSpans: { from: number; to: number; element: string }[];
  roleDescendants: { role: string; region: string; element: string }[];
}

async function measure(win: BrowserWindow): Promise<Measure> {
  return (await win.webContents.executeJavaScript(`(() => {
    const pick = (name) => document.querySelector('[data-enso="' + name + '"]');
    const bar = pick('screen-top-bar');
    const toolbar = pick('screen-toolbar');
    const region = (el) => (el ? getComputedStyle(el).getPropertyValue('-webkit-app-region').trim() : '');
    const buttons = toolbar ? [...toolbar.querySelectorAll('button')] : [];
    const box = bar ? bar.getBoundingClientRect() : { width: 0, height: 0 };
    // 计算拖拽区按矩形算、不看遮挡，但逐列命中元素的计算值就是该像素真实生效的区域
    const y = box.height > 0 ? box.height / 2 : 24;
    const spans = [];
    let current = null;
    for (let x = 0; x < window.innerWidth; x += 1) {
      const hit = document.elementFromPoint(x, y);
      const kind = hit ? getComputedStyle(hit).getPropertyValue('-webkit-app-region').trim() : '';
      const name = hit
        ? hit.getAttribute('data-enso') || hit.tagName.toLowerCase()
        : 'none';
      if (kind === 'drag') {
        if (current && current.element === name) current.to = x;
        else {
          current = { from: x, to: x, element: name };
          spans.push(current);
        }
      } else current = null;
    }
    // 合并相邻同元素区段，去掉 1px 抖动
    const merged = [];
    for (const span of spans) {
      const last = merged[merged.length - 1];
      if (last && last.element === span.element && span.from - last.to <= 1) last.to = span.to;
      else merged.push({ ...span });
    }
    const roles = toolbar
      ? [...toolbar.querySelectorAll('[role]')].map((el) => ({
          role: el.getAttribute('role') || '',
          region: region(el),
          element: el.getAttribute('data-enso') || el.tagName.toLowerCase(),
        }))
      : [];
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
      dragSpans: merged,
      roleDescendants: roles,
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
    // 空白处的拖拽带：逐列命中元素的计算值，取最宽的一段（必须是 header 自己，不是按钮）
    const widest = m.dragSpans.reduce(
      (best, span) => (span.to - span.from > best.to - best.from ? span : best),
      { from: 0, to: -1, element: '' }
    );
    check(
      `${label}: 顶栏空白处有一条 ${widest.to - widest.from + 1}px 的可拖带`,
      widest.to - widest.from + 1 >= 200,
      m.dragSpans
    );
    if (item.file.includes('normal')) {
      console.log(`  拖拽区（逐列命中，y=中线）：${JSON.stringify(m.dragSpans)}`);
      console.log(`  顶栏内带 role 的后代：${JSON.stringify(m.roleDescendants)}`);
    }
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

interface MainMeasure {
  sidebarWidth: number;
  titleBar: boolean;
  toggleState: string;
  toggleLabel: string;
  runningDot: boolean;
  overlay: boolean;
  centerElement: string | null;
  workbenchInert: boolean;
}

/**
 * 主窗口：真 App + 假 API，独立窗口还开着。主界面必须照常是 EnsoCode，
 * 只有入口显示「已经在跑」，不许有整屏占位或第二份画面。
 */
async function runMainWindow(): Promise<void> {
  const win = new BrowserWindow({
    width: 1280,
    height: 800,
    show: false,
    title: 'remote-screen-main-verify',
    ...windowChromeOptions(process.platform, false, true),
    webPreferences: { backgroundThrottling: false, nodeIntegration: true, contextIsolation: false },
  });
  await win.loadFile(env.VERIFY_PAGE as string, { query: { mode: 'main' } });
  for (let i = 0; i < 80; i += 1) {
    const ready = (await win.webContents.executeJavaScript(
      `!!document.querySelector('[data-enso="remote-screen-running-dot"]')`
    )) as boolean;
    if (ready) break;
    await sleep(100);
  }
  await sleep(600);
  console.log(`\n== 主窗口（独立窗口同时开着）==`);
  const file = '/tmp/remote-main.png';
  await shot(win, file);
  const m = (await win.webContents.executeJavaScript(`(() => {
    const q = (s) => document.querySelector(s);
    const toggle = q('[data-enso="remote-screen-toggle"]');
    const sidebar = q('[data-enso="sidebar"]');
    const titleBar = q('[data-enso="title-bar"]');
    const center = document.elementFromPoint(window.innerWidth / 2, window.innerHeight / 2);
    return {
      sidebarWidth: sidebar ? Math.round(sidebar.getBoundingClientRect().width) : 0,
      titleBar: !!titleBar,
      toggleState: toggle ? toggle.getAttribute('data-state') : '',
      toggleLabel: toggle ? toggle.getAttribute('aria-label') : '',
      runningDot: !!(toggle && toggle.querySelector('[data-enso="remote-screen-running-dot"]')),
      overlay:
        !!q('[data-enso="remote-screen-live"]') ||
        document.body.innerText.includes('远程桌面已在独立窗口打开'),
      centerElement: center
        ? (center.closest('[data-enso]') || center).getAttribute('data-enso') ||
          center.tagName.toLowerCase()
        : null,
      workbenchInert: !!(titleBar && titleBar.closest('[inert]')),
    };
  })()`)) as MainMeasure;
  console.log(`  主窗口 ${JSON.stringify(m)}`);
  check('主窗口照常是 EnsoCode：侧栏和标题栏都在', m.sidebarWidth > 100 && m.titleBar, m);
  check('主窗口不被独立窗口接管：没有整屏占位、没有第二份画面', !m.overlay, m);
  check('主窗口工作区没有被 inert', !m.workbenchInert, m);
  check(
    '入口显示「已在独立窗口打开」：小圆点 + 点了去聚焦',
    m.runningDot && m.toggleState === 'window' && m.toggleLabel.length > 0,
    m
  );
  check('窗口正中还是主界面，不是控屏层', m.centerElement !== 'remote-screen-live', m);
  // 真的去点：侧栏折叠/展开、设置打开、入口聚焦独立窗口
  const used = (await win.webContents.executeJavaScript(`(async () => {
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const q = (s) => document.querySelector(s);
    const width = () => {
      const el = q('[data-enso="sidebar"]');
      return el ? Math.round(el.getBoundingClientRect().width) : 0;
    };
    const before = width();
    q('[data-enso="sidebar-toggle"]')?.click();
    await wait(400);
    const collapsed = width();
    q('[data-enso="sidebar-toggle"]')?.click();
    await wait(400);
    const restored = width();
    q('[data-enso="settings-button"]')?.click();
    await wait(800);
    const settings = !!q('[data-enso="settings-view"]');
    window.__verifyCalls.length = 0;
    q('[data-enso="remote-screen-toggle"]')?.click();
    await wait(400);
    return { before, collapsed, restored, settings, calls: window.__verifyCalls.slice() };
  })()`)) as {
    before: number;
    collapsed: number;
    restored: number;
    settings: boolean;
    calls: string[];
  };
  console.log(`  主窗口操作 ${JSON.stringify(used)}`);
  check(
    '主窗口照常能折叠/展开侧栏',
    used.collapsed < used.before && Math.abs(used.restored - used.before) <= 2,
    used
  );
  check('主窗口照常能打开设置', used.settings, used);
  check(
    '点入口 = 聚焦那扇独立窗口（不再新建、不换页）',
    used.calls.includes('openRemoteScreen') && !used.calls.includes('closeRemoteScreen'),
    used
  );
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
  await runMainWindow();
  console.log(failed === 0 ? '\n全部通过' : `\n${failed} 项失败`);
  app.exit(failed === 0 ? 0 : 1);
}

void app.whenReady().then(main);
