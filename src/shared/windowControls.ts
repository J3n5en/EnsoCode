export const WINDOW_TITLE_BAR_HEIGHT = 44;
export const WINDOWS_CAPTION_BUTTONS_WIDTH = 138;

/**
 * 远程控屏独立窗口：header 自己就是标题栏，行高 48（py-2 + h-8）。
 * Windows 自绘最小化/最大化，退出按钮即关窗；macOS 保留原生红绿灯，按下面的位置垂直居中。
 */
export const REMOTE_SCREEN_TITLE_BAR_HEIGHT = 48;
export const REMOTE_SCREEN_TRAFFIC_LIGHT_POSITION = { x: 14, y: 18 };
/**
 * header 左端要给红绿灯留出的宽度。必须和 `trafficLightPosition` 同源，不能靠固定 padding 猜：
 * 左边距 14 + 三个 12px 圆钮 + 两个 8px 间隔 + 与 header 内容之间的 14。
 */
export const REMOTE_SCREEN_TRAFFIC_LIGHT_INSET = 14 + 12 * 3 + 8 * 2 + 14;

/**
 * 顶部右侧原生窗口按钮（Windows Window Controls Overlay）占位的宽度表达式。
 *
 * 这块矩形由系统绘制、且收不到 DOM 事件（Electron 文档原话：DOM elements cannot use
 * the area underneath this region），所以任何全屏层的顶栏都得按它让位，否则自己的关闭
 * 按钮会正好落在系统关闭按钮下面，点下去关的是窗口。独立 `WebContentsView` 拿不到
 * `titlebar-area-*` 时按 138 DIP 兜底；`gap` 是占位内侧再留的间距。
 */
export function nativeCaptionInsetCss(gap = '0px'): string {
  return `calc(100% - env(titlebar-area-width, calc(100% - ${WINDOWS_CAPTION_BUTTONS_WIDTH}px)) + ${gap})`;
}

/**
 * 原生窗口按钮区从视口右缘算起的宽度表达式（含 titlebar-area-x 偏移）。
 * 面板升进顶栏行时右侧动作排也按它让位；拿不到 titlebar-area-* 时按 138 DIP 兜底。
 */
export function nativeCaptionWidthCss(): string {
  return `calc(100vw - env(titlebar-area-x, 0px) - env(titlebar-area-width, calc(100vw - ${WINDOWS_CAPTION_BUTTONS_WIDTH}px)))`;
}

/** 原生窗口按钮在页面里占多大（CSS 像素）：系统按 DIP 画，页面缩小时它在页面里反而更大 */
export function nativeCaptionSize(zoomFactor = 1): { width: number; height: number } {
  return {
    width: WINDOWS_CAPTION_BUTTONS_WIDTH / zoomFactor,
    height: WINDOW_TITLE_BAR_HEIGHT / zoomFactor,
  };
}

export interface TitleBarAppearance {
  /** `#rrggbb`，或带 alpha 的 `#rrggbbaa`（壁纸透过原生按钮区） */
  color: string;
  /** 只接受不透明 `#rrggbb` */
  symbolColor: string;
  /** 可选的窗口宿主底色（不透明 `#rrggbb`）；标题栏半透明时由画布色提供 */
  surface?: string;
  /** 仅用于选择主窗口的玻璃外框，几何与窗口样式由 Main 决定。 */
  liquidGlass?: boolean;
  /** macOS 原生液态玻璃（NSGlassEffectView）开关，由 Main 决定是否实际生效。 */
  nativeGlass?: boolean;
  /** 应用当前是否为深色主题，用于同步 macOS NSWindow.appearance 与原生玻璃亮度。 */
  nativeGlassDark?: boolean;
}

const OPAQUE_HEX = /^#[\da-f]{6}$/i;
const ALPHA_HEX = /^#[\da-f]{6}([\da-f]{2})?$/i;

/**
 * 原生按钮底色可带 alpha（Window Controls Overlay 叠在透明工作区上，壁纸能透出来），
 * 按钮图标色必须不透明；渲染层不能借外观同步修改高度或其他窗口属性。
 */
export function parseTitleBarAppearance(raw: unknown): TitleBarAppearance | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (!('color' in raw) || !('symbolColor' in raw)) return null;
  const { color, symbolColor } = raw;
  const surface = 'surface' in raw ? raw.surface : undefined;
  const matches = (pattern: RegExp, value: unknown): value is string =>
    typeof value === 'string' && pattern.test(value);
  if (!matches(ALPHA_HEX, color) || !matches(OPAQUE_HEX, symbolColor)) return null;
  if (surface !== undefined && !matches(OPAQUE_HEX, surface)) return null;
  const liquidGlass = 'liquidGlass' in raw ? raw.liquidGlass : undefined;
  if (liquidGlass !== undefined && typeof liquidGlass !== 'boolean') return null;
  const nativeGlass = 'nativeGlass' in raw ? raw.nativeGlass : undefined;
  if (nativeGlass !== undefined && typeof nativeGlass !== 'boolean') return null;
  const nativeGlassDark = 'nativeGlassDark' in raw ? raw.nativeGlassDark : undefined;
  if (nativeGlassDark !== undefined && typeof nativeGlassDark !== 'boolean') return null;
  return {
    color,
    symbolColor,
    ...(surface !== undefined && { surface }),
    ...(liquidGlass !== undefined && { liquidGlass }),
    ...(nativeGlass !== undefined && { nativeGlass }),
    ...(nativeGlassDark !== undefined && { nativeGlassDark }),
  };
}

/** 画布像素 RGBA → 原生标题栏颜色；完全不透明时省掉 alpha 字节 */
export function toTitleBarHex(pixel: ArrayLike<number>): string {
  const bytes = pixel[3] === 255 ? [pixel[0], pixel[1], pixel[2]] : Array.from(pixel).slice(0, 4);
  return `#${bytes.map((value) => value.toString(16).padStart(2, '0')).join('')}`;
}

/**
 * 窗口宿主底色只能不透明（Windows 顶层窗口保持不透明）：优先用显式 surface，
 * 其次用不透明的按钮底色。半透明按钮底色不能当宿主底色（丢掉 alpha 会刷成近黑），
 * 返回 null 让调用方保留原值。
 */
export function windowSurfaceColor(appearance: TitleBarAppearance): string | null {
  if (appearance.surface) return appearance.surface;
  const { color } = appearance;
  if (OPAQUE_HEX.test(color)) return color;
  return color.slice(7).toLowerCase() === 'ff' ? color.slice(0, 7) : null;
}
