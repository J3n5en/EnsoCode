import { KEYBOARD_CLASS } from '../keyboard';
import { isNativeApp } from '../nativeBridge';
import { isStandalone } from '../push';

export const IMMERSIVE_SHELL_CLASS = 'enso-immersive';
export const IMMERSIVE_FRAME_CLASS = 'enso-immersive-frame';
export const FRAME_SAFE_AREA_STYLE_ID = 'enso-safe-area-style';

export interface EdgeInsets {
  top: number;
  right: number;
  bottom: number;
  left: number;
  imeBottom: number;
}

export const ZERO_INSETS: EdgeInsets = {
  top: 0,
  right: 0,
  bottom: 0,
  left: 0,
  imeBottom: 0,
};

/**
 * 注入到同源 Desk iframe 里的安全区样式：
 * - BackgroundLayer 是 [data-enso="canvas"] 的 absolute inset-0 子节点，天然贴外缘铺满状态栏与底部横条；
 * - [data-enso="canvas"] 用内边距保护顶栏/聊天区/输入框/设置页，无壁纸时由 title-bar::before 补齐状态栏实底；
 * - 独立 fixed 浮层（mobile-drawer / dialog-viewport / 全屏 settings-view）各自避开安全区。
 */
export const FRAME_SAFE_AREA_STYLE = `
html.${IMMERSIVE_FRAME_CLASS} [data-enso="canvas"] {
  box-sizing: border-box;
  padding-top: var(--enso-safe-top, 0px);
  padding-right: var(--enso-safe-right, 0px);
  padding-bottom: var(--enso-safe-bottom, 0px);
  padding-left: var(--enso-safe-left, 0px);
}
html.${IMMERSIVE_FRAME_CLASS}:not(.bg-image-enabled) [data-slot="background-layer"] {
  background-color: var(--background) !important;
}
html.${IMMERSIVE_FRAME_CLASS}:not(.bg-image-enabled) [data-enso="title-bar"]::before {
  content: '';
  position: absolute;
  left: calc(-1 * var(--enso-safe-left, 0px));
  right: calc(-1 * var(--enso-safe-right, 0px));
  bottom: 100%;
  height: var(--enso-safe-top, 0px);
  background: inherit;
  pointer-events: none;
}
html.${IMMERSIVE_FRAME_CLASS} [data-enso="mobile-drawer"] {
  box-sizing: border-box;
  padding-top: var(--enso-safe-top, 0px);
  padding-bottom: var(--enso-safe-bottom, 0px);
  padding-left: var(--enso-safe-left, 0px);
}
html.${IMMERSIVE_FRAME_CLASS} [data-enso="canvas"] > [data-enso="settings-view"] {
  box-sizing: border-box;
  padding-top: var(--enso-safe-top, 0px);
  padding-right: var(--enso-safe-right, 0px);
  padding-bottom: var(--enso-safe-bottom, 0px);
  padding-left: var(--enso-safe-left, 0px);
}
html.${IMMERSIVE_FRAME_CLASS} [data-slot="dialog-viewport"] {
  padding-top: calc(1rem + var(--enso-safe-top, 0px));
  padding-right: calc(1rem + var(--enso-safe-right, 0px));
  padding-bottom: calc(1rem + var(--enso-safe-bottom, 0px));
  padding-left: calc(1rem + var(--enso-safe-left, 0px));
}
`;

function parsePx(raw: string | null | undefined): number | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const value = Number.parseFloat(trimmed);
  return Number.isFinite(value) && value >= 0 ? Math.round(value) : null;
}

export function hasAnySafeArea(
  insets: Pick<EdgeInsets, 'top' | 'right' | 'bottom' | 'left'>
): boolean {
  return insets.top > 0 || insets.right > 0 || insets.bottom > 0 || insets.left > 0;
}

/** 原生壳（Android / iOS）或带非零安全区的独立 PWA 启用全屏沉浸铺底 */
export function shouldEnableImmersion(opts: {
  nativeApp: boolean;
  standalone: boolean;
  insets: Pick<EdgeInsets, 'top' | 'right' | 'bottom' | 'left'>;
}): boolean {
  return opts.nativeApp || (opts.standalone && hasAnySafeArea(opts.insets));
}

/** 把安全区变量同步到 Desk iframe（或快照 iframe）；键盘弹起时底部安全区归零，避免输入框悬空 */
export function applyFrameSafeArea(
  doc: Document | null | undefined,
  opts: {
    immersive: boolean;
    insets: EdgeInsets;
    keyboardOpen: boolean;
  }
): void {
  const root = doc?.documentElement;
  if (!root) return;
  if (opts.immersive && doc.head && !doc.getElementById(FRAME_SAFE_AREA_STYLE_ID)) {
    const style = doc.createElement('style');
    style.id = FRAME_SAFE_AREA_STYLE_ID;
    style.textContent = FRAME_SAFE_AREA_STYLE;
    doc.head.appendChild(style);
  }
  const bottom =
    opts.immersive && !opts.keyboardOpen && opts.insets.imeBottom <= 0 ? opts.insets.bottom : 0;
  root.classList.toggle(IMMERSIVE_FRAME_CLASS, opts.immersive);
  root.style.setProperty('--enso-safe-top', `${opts.immersive ? opts.insets.top : 0}px`);
  root.style.setProperty('--enso-safe-right', `${opts.immersive ? opts.insets.right : 0}px`);
  root.style.setProperty('--enso-safe-bottom', `${bottom}px`);
  root.style.setProperty('--enso-safe-left', `${opts.immersive ? opts.insets.left : 0}px`);
}

export interface DeskImmersionController {
  sync(): void;
  applyToFrame(iframe: HTMLIFrameElement | null | undefined): void;
  isImmersive(): boolean;
  readInsets(): EdgeInsets;
  dispose(): void;
}

export interface DeskImmersionOptions {
  win?: Window;
  frames: () => Iterable<HTMLIFrameElement | null | undefined>;
  isNative?: () => boolean;
  isStandaloneApp?: () => boolean;
}

/**
 * 壳端沉浸式安全区控制器：
 * - 读取原生注入的 `--enso-inset-*` / `--enso-ime-bottom`，缺失时经隐藏探针回落解析 `env(safe-area-inset-*)`；
 * - 决定壳是否开启 `html.enso-immersive`（让 `#frames` 铺满 `inset: 0`）；
 * - 实时向已挂载的 Desk iframe（主帧 + 快照帧）同步 `--enso-safe-*` 变量。
 */
export function installDeskImmersion(opts: DeskImmersionOptions): DeskImmersionController {
  const win = opts.win ?? window;
  const doc = win.document;
  const root = doc.documentElement;
  const checkNative = opts.isNative ?? isNativeApp;
  const checkStandalone = opts.isStandaloneApp ?? (() => isStandalone());

  let probe: HTMLDivElement | null = null;
  const ensureProbe = (): HTMLDivElement | null => {
    if (probe?.isConnected) return probe;
    if (!doc.body) return null;
    const el = doc.createElement('div');
    el.setAttribute('aria-hidden', 'true');
    el.style.cssText =
      'position:fixed;top:0;left:0;width:0;height:0;visibility:hidden;pointer-events:none;' +
      'padding:var(--enso-inset-top, env(safe-area-inset-top, 0px)) ' +
      'var(--enso-inset-right, env(safe-area-inset-right, 0px)) ' +
      'var(--enso-inset-bottom, env(safe-area-inset-bottom, 0px)) ' +
      'var(--enso-inset-left, env(safe-area-inset-left, 0px));' +
      'margin-bottom:var(--enso-ime-bottom, 0px);';
    doc.body.appendChild(el);
    probe = el;
    return el;
  };

  const readInsets = (): EdgeInsets => {
    const inlineTop = parsePx(root.style.getPropertyValue('--enso-inset-top'));
    const inlineRight = parsePx(root.style.getPropertyValue('--enso-inset-right'));
    const inlineBottom = parsePx(root.style.getPropertyValue('--enso-inset-bottom'));
    const inlineLeft = parsePx(root.style.getPropertyValue('--enso-inset-left'));
    const inlineIme = parsePx(root.style.getPropertyValue('--enso-ime-bottom'));
    const probeEl = ensureProbe();
    const cs = probeEl ? win.getComputedStyle(probeEl) : null;
    return {
      top: inlineTop ?? parsePx(cs?.paddingTop) ?? 0,
      right: inlineRight ?? parsePx(cs?.paddingRight) ?? 0,
      bottom: inlineBottom ?? parsePx(cs?.paddingBottom) ?? 0,
      left: inlineLeft ?? parsePx(cs?.paddingLeft) ?? 0,
      imeBottom: inlineIme ?? parsePx(cs?.marginBottom) ?? 0,
    };
  };

  let immersive = false;
  let lastInsets: EdgeInsets = ZERO_INSETS;

  const applyToFrame = (iframe: HTMLIFrameElement | null | undefined) => {
    const frameDoc = iframe?.contentDocument;
    if (!frameDoc) return;
    // iOS WKWebView / Safari 冷启动首帧前 env(safe-area-inset-*) 可能为 0，挂帧时重读一次
    lastInsets = readInsets();
    applyFrameSafeArea(frameDoc, {
      immersive,
      insets: lastInsets,
      keyboardOpen: root.classList.contains(KEYBOARD_CLASS),
    });
  };

  const sync = () => {
    lastInsets = readInsets();
    const nextImmersive = shouldEnableImmersion({
      nativeApp: checkNative(),
      standalone: checkStandalone(),
      insets: lastInsets,
    });
    if (
      nextImmersive !== immersive ||
      root.classList.contains(IMMERSIVE_SHELL_CLASS) !== nextImmersive
    ) {
      immersive = nextImmersive;
      root.classList.toggle(IMMERSIVE_SHELL_CLASS, immersive);
    }
    for (const iframe of opts.frames()) applyToFrame(iframe);
  };

  const onEvent = () => sync();
  win.addEventListener('enso:insets', onEvent);
  win.addEventListener('enso:foreground', onEvent);
  win.addEventListener('pageshow', onEvent);
  win.addEventListener('resize', onEvent);
  win.addEventListener('orientationchange', onEvent);
  const rafId =
    typeof win.requestAnimationFrame === 'function' ? win.requestAnimationFrame(onEvent) : 0;

  let observer: MutationObserver | null = null;
  if (typeof MutationObserver === 'function') {
    observer = new MutationObserver(() => sync());
    observer.observe(root, { attributes: true, attributeFilter: ['class', 'style'] });
  }

  sync();

  return {
    sync,
    applyToFrame,
    isImmersive: () => immersive,
    readInsets: () => lastInsets,
    dispose() {
      if (rafId && typeof win.cancelAnimationFrame === 'function') {
        win.cancelAnimationFrame(rafId);
      }
      win.removeEventListener('enso:insets', onEvent);
      win.removeEventListener('enso:foreground', onEvent);
      win.removeEventListener('pageshow', onEvent);
      win.removeEventListener('resize', onEvent);
      win.removeEventListener('orientationchange', onEvent);
      observer?.disconnect();
      probe?.remove();
      probe = null;
    },
  };
}
