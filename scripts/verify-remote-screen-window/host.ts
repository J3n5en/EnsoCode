// verify-remote-screen-window.mjs 的 Electron 端：真无边框窗口 + 真 ScreenLiveView（页面里挂），
// 窗口按钮真的作用在这个 BrowserWindow 上；只画一张假桌面图，不读真实屏幕、不连远端。
import { writeFileSync } from 'node:fs';
import { remoteScreenWindowOptions, windowChromeOptions } from '@main/windows/windowChrome';
import { REMOTE_SCREEN_TRAFFIC_LIGHT_INSET } from '@shared/windowControls';
import { app, BrowserWindow, ipcMain, protocol, screen } from 'electron';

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
  win.webContents.on('console-message', (_event, details) => {
    if (details.level === 'error' || env.VERIFY_DEBUG) console.log(details.message);
  });
  await win.loadFile(env.VERIFY_PAGE as string, { query: { platform } });
  const settled = async () => {
    for (let i = 0; i < 60; i += 1) {
      const ready = (await win.webContents.executeJavaScript(
        `document.querySelector('[data-enso="screen-jpeg-layer"]')?.naturalWidth > 0`
      )) as boolean;
      if (ready) return;
      await sleep(100);
    }
    throw new Error('模拟桌面未完成首帧解码');
  };
  await settled();
  // 无框隐藏窗口的合成器可能仍停在解码前的画面，先请求一次合成。
  await win.webContents.capturePage();
  return { win, settled };
}

async function shot(win: BrowserWindow, file: string): Promise<void> {
  // 隐藏窗口的 capturePage 可能先返回上一次合成的画面。等两帧再取图。
  await win.webContents.executeJavaScript(
    'new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))'
  );
  await sleep(300);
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
  if (platform === 'win32') {
    const inspect = async () =>
      win.webContents.executeJavaScript(`(() => {
      const q = (slot) => document.querySelector('[data-enso="' + slot + '"]');
      const frame = q('screen-jpeg-layer');
      const stage = q('screen-stage').getBoundingClientRect();
      const rect = frame.getBoundingClientRect();
      return {
        glass: document.documentElement.dataset.uiStyle === 'liquid-glass',
        backdrop: !!document.querySelector('[data-ui-slot="liquid-glass-backdrop"]'),
        visible: getComputedStyle(frame).visibility === 'visible' && frame.naturalWidth > 0 &&
          rect.width > 0 && rect.height > 0 && getComputedStyle(frame).opacity === '1',
        correctSize: Math.abs(rect.width / rect.height - 1.6) < .01 &&
          rect.top >= stage.top - 1 && rect.bottom <= stage.bottom + 1,
        bar: getComputedStyle(q('screen-top-bar'), '::before').borderRadius,
        source: getComputedStyle(q('screen-source-orb')).color,
        frame: [rect.left, rect.top, rect.width, rect.height],
      };
    })()`);
    const dark = await inspect();
    console.log('  深色', JSON.stringify(dark));
    check(
      '独立窗口沿用液态玻璃和无壁纸底图',
      dark.glass && dark.backdrop && dark.bar === '18px',
      dark
    );
    check('完整显示首帧，比例和位置正确', dark.visible && dark.correctSize, dark);
    await shot(win, '/tmp/remote-screen-dark.png');
    await win.webContents.executeJavaScript(
      `document.querySelector('[data-enso="screen-quality-toggle"]').click()`
    );
    await shot(win, '/tmp/remote-screen-quality.png');
    const controls = () =>
      win.webContents.executeJavaScript(`(() => {
      const panel = document.querySelector('[data-enso="screen-quality-picker"]');
      const active = panel.querySelector('button[aria-pressed="true"]');
      const idle = panel.querySelector('button[aria-pressed="false"]');
      const lowLatency = panel.querySelector('[data-enso="screen-low-latency"]');
      const track = lowLatency.querySelector('[data-slot="screen-switch"]');
      const thumb = track.querySelector('[data-slot="screen-switch-thumb"]');
      const paint = el => getComputedStyle(el).backgroundImage;
      return {
        glass: [active, idle, track, thumb].every(el => paint(el).includes('gradient')) &&
          paint(active) !== paint(idle),
        checked: lowLatency.getAttribute('aria-checked') === 'true',
        offset: thumb.getBoundingClientRect().x - track.getBoundingClientRect().x,
        track: paint(track),
      };
    })()`);
    const toggle = () =>
      win.webContents.executeJavaScript(
        `document.querySelector('[data-enso="screen-low-latency"]').click()`
      );
    const before = await controls();
    await toggle();
    for (let i = 0; i < 40 && Math.abs((await controls()).offset - before.offset) < 15; i++) {
      await sleep(50);
    }
    const after = await controls();
    check(
      '开关与按钮都有玻璃反光，切换时滑块位置和轨道材质同步变化',
      before.glass &&
        after.glass &&
        before.checked !== after.checked &&
        Math.abs(before.offset - after.offset) > 12 &&
        before.track !== after.track,
      { before, after }
    );
    await toggle();
    for (let i = 0; i < 40 && Math.abs((await controls()).offset - before.offset) > 0.1; i++) {
      await sleep(50);
    }
    check(
      '右侧菜单不会被滚动球盖住',
      await win.webContents.executeJavaScript(`(() => {
      const panel = document.querySelector('[data-enso="screen-quality-picker"]');
      const ball = document.querySelector('[data-enso="screen-scroll-ball"]');
      if (!panel) return false;
      if (!ball) return true;
      const b = ball.getBoundingClientRect();
      return panel.contains(document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2));
    })()`)
    );
    await win.webContents.executeJavaScript(`window.__verifySettings.getState().setTheme('light')`);
    await shot(win, '/tmp/remote-screen-quality-light.png');
    check('浅色选中和未选中均保留玻璃反光', (await controls()).glass);
    await win.webContents.executeJavaScript(
      `document.querySelector('[data-enso="screen-source-orb"]').click()`
    );
    await shot(win, '/tmp/remote-screen-light.png');
    const light = await inspect();
    check(
      '深浅切换不改变桌面位置和尺寸',
      light.source !== dark.source && JSON.stringify(light.frame) === JSON.stringify(dark.frame),
      light
    );
    await win.webContents.executeJavaScript(`
      document.querySelector('[data-enso="screen-source-orb"]').click();
      window.__verifySettings.setState({backgroundImageEnabled: true, backgroundSourceType: 'file',
        backgroundImagePath: '/mock.png', backgroundOpacity: 0.8, backgroundBlur: 0, backgroundMask: 0});
    `);
    await shot(win, '/tmp/remote-screen-wallpaper.png');
    check(
      '用户壁纸替换暮色且没有叠加模糊',
      await win.webContents.executeJavaScript(`(() => {
      const media = document.querySelector('[data-slot="background-media"]');
      return !!media && !document.querySelector('[data-ui-slot="liquid-glass-backdrop"]') &&
        getComputedStyle(media.firstElementChild).filter === 'none';
    })()`)
    );
    await win.webContents.executeJavaScript(`
      window.__verifySettings.getState().setBackgroundImageEnabled(false);
      window.__verifySettings.getState().setTheme('dark');
      document.querySelector('[data-enso="screen-toolbars-hide"]').click();
    `);
    await shot(win, '/tmp/remote-screen-immersive.png');
    check(
      '隐藏工具栏后画面铺满窗口',
      await win.webContents.executeJavaScript(`(() => {
      const rect = document.querySelector('[data-enso="screen-stage"]').getBoundingClientRect();
      return rect.width === innerWidth && rect.height === innerHeight;
    })()`)
    );
    win.webContents.send('verify:event', {
      kind: 'screen-lock',
      locked: true,
      sessionId: 'verify-session',
    });
    await shot(win, '/tmp/remote-screen-lock.png');
    check(
      '锁屏时显示玻璃提示并隐藏最后一帧',
      await win.webContents.executeJavaScript(`(() => {
      const card = document.querySelector('[data-enso="screen-status-card"]');
      const frame = document.querySelector('[data-enso="screen-jpeg-layer"]');
      return !!card && getComputedStyle(card).display === 'flex' &&
        (!frame || getComputedStyle(frame).visibility === 'hidden');
    })()`)
    );
    await win.webContents.executeJavaScript(
      `window.__verifySettings.getState().setUiStyle('default')`
    );
    await sleep(200);
    check(
      '经典风格没有玻璃底图',
      await win.webContents.executeJavaScript(`
      !document.querySelector('[data-ui-slot="liquid-glass-backdrop"]') &&
      getComputedStyle(document.querySelector('[data-enso="screen-status-card"]')).display === 'contents'
    `)
    );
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
    for (let i = 0; i < 50 && width() > 50; i++) await wait(50);
    const collapsed = width();
    q('[data-enso="sidebar-toggle"]')?.click();
    for (let i = 0; i < 50 && Math.abs(width() - before) > 2; i++) await wait(50);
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
  await shot(win, '/tmp/remote-screen-settings.png');
  check(
    '点入口 = 聚焦那扇独立窗口（不再新建、不换页）',
    used.calls.includes('openRemoteScreen') && !used.calls.includes('closeRemoteScreen'),
    used
  );
  // 同一个 App 在内嵌、画中画之间切换，背景和会话不应重新创建。
  await win.webContents.executeJavaScript(`window.__verifyEmbedded()`);
  for (let i = 0; i < 60; i++) {
    if (
      await win.webContents.executeJavaScript(
        `document.querySelector('[data-enso="screen-jpeg-layer"]')?.naturalWidth > 0`
      )
    )
      break;
    await sleep(100);
  }
  // 图片解码后才挂快捷键，等 ResizeObserver 更新完可用区域再核对首帧。
  const fitsBetweenBars = () =>
    win.webContents.executeJavaScript(`(() => {
    const rect = (name) => document.querySelector('[data-enso="' + name + '"]')?.getBoundingClientRect();
    const frame = rect('screen-jpeg-layer');
    const bottom = rect('screen-bottom-bar');
    return !!frame && bottom?.height > 0 && frame.top >= rect('screen-top-bar').bottom - 1 &&
      frame.bottom <= bottom.top + 1;
  })()`);
  for (let i = 0; i < 30 && !(await fitsBetweenBars()); i++) await sleep(100);
  await shot(win, '/tmp/remote-screen-embedded.png');
  check('适应窗口时快捷键不遮挡桌面', await fitsBetweenBars());
  const checkBackdrop = (minimized: boolean) =>
    win.webContents.executeJavaScript(`(() => {
    const q = (name) => document.querySelector('[data-enso="' + name + '"]');
    const layers = document.querySelectorAll('[data-slot="background-layer"]');
    const live = q('remote-screen-live');
    if (!live || layers.length !== 1 || live.dataset.minimized !== '${minimized}') return false;
    const z = Number(getComputedStyle(layers[0]).zIndex);
    return q('screen-jpeg-layer')?.naturalWidth > 0 && (${minimized}
      ? z < 0 && !!q('screen-pip-header')
      : z > 0 && z < Number(getComputedStyle(live).zIndex) && q('workbench').inert);
  })()`);
  check('内嵌桌面与工作台共用一层底图，且不透出工作台', await checkBackdrop(false));
  await win.webContents.executeJavaScript(
    `document.querySelector('[data-enso="screen-minimize"]').click()`
  );
  await shot(win, '/tmp/remote-screen-pip.png');
  check('收为画中画时底图回到工作台下方', await checkBackdrop(true));
  await win.webContents.executeJavaScript(`window.__verifyEmbedded()`);
  win.setContentSize(390, 780);
  await sleep(350);
  await shot(win, '/tmp/remote-screen-compact.png');
  check('窄屏桌面与工具栏互不遮挡', await fitsBetweenBars());
  check(
    '窄屏紧凑工具栏和断开按钮没有溢出',
    await win.webContents.executeJavaScript(`(() => {
    const button = document.querySelector('[data-enso="screen-disconnect"]')?.getBoundingClientRect();
    return !!document.querySelector('[data-enso="screen-more-toggle"]') && button &&
      button.width > 0 && button.right <= innerWidth;
  })()`)
  );
  win.destroy();
}

async function main(): Promise<void> {
  protocol.handle(
    'local-image',
    () =>
      new Response(
        '<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="800"><defs><linearGradient id="g" x2="1" y2="1"><stop stop-color="#aae0dc"/><stop offset="1" stop-color="#f8df9b"/></linearGradient></defs><rect width="1280" height="800" fill="url(#g)"/></svg>',
        { headers: { 'Content-Type': 'image/svg+xml' } }
      )
  );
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
