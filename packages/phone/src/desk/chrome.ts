import { setNativeSystemBarStyle } from '../nativeBridge';
import { setThemeColor, toRgb } from '../themeColor';

/** desk.html 头部内联脚本按同一 key 在首帧前读出 */
export const DESK_CHROME_KEY = 'enso-desk-chrome';
const RGB = /^rgb\(\d{1,3}, \d{1,3}, \d{1,3}\)$/;
const SAMPLE_SIZE = 32;
const MAX_CACHED_IMAGES = 8;
const MAX_CACHED_SAMPLES = 16;

export interface DeskChrome {
  top: string;
  bottom: string;
}

export const serializeDeskChrome = (chrome: DeskChrome): string => JSON.stringify(chrome);

export function parseDeskChrome(raw: string | null): DeskChrome | null {
  try {
    const value = JSON.parse(raw ?? '') as Partial<DeskChrome> | null;
    return value && RGB.test(value.top ?? '') && RGB.test(value.bottom ?? '')
      ? { top: value.top as string, bottom: value.bottom as string }
      : null;
  } catch {
    return null;
  }
}

function parseAlpha(token: string): number {
  const trimmed = token.trim();
  if (!trimmed) return Number.NaN;
  const value = Number.parseFloat(trimmed);
  if (!Number.isFinite(value)) return Number.NaN;
  return trimmed.endsWith('%') ? value / 100 : value;
}

/**
 * 只有完全不透明（alpha === 1）的颜色才适合铺安全区底色：
 * 侧栏/弹窗遮罩（如 Tailwind v4 `bg-black/40` → `oklab(0 0 0 / 0.4)` 或 `rgba(0, 0, 0, 0.4)`）
 * 与壁纸半透明层都带 alpha < 1，不能当实底采样。
 */
export function isOpaqueColor(color: string): boolean {
  const raw = color.trim().toLowerCase();
  if (!raw || raw === 'transparent') return false;
  if (raw.startsWith('#')) {
    const hex = raw.slice(1);
    if (hex.length === 4) return hex[3] === 'f';
    if (hex.length === 8) return hex.slice(6) === 'ff';
    return hex.length === 3 || hex.length === 6;
  }
  const slash = raw.lastIndexOf('/');
  if (slash !== -1 && raw.endsWith(')')) {
    return parseAlpha(raw.slice(slash + 1, -1)) >= 1;
  }
  const legacy = /^(?:rgba|hsla)\(([^)]+)\)$/.exec(raw);
  if (legacy) {
    const parts = legacy[1].split(',');
    if (parts.length === 4) return parseAlpha(parts[3]) >= 1;
  }
  return true;
}

export function parseRgbChannels(color: string): [number, number, number] | null {
  const normalized = toRgb(color.trim());
  const rgbMatch = /^rgba?\(\s*([\d.]+)\s*[,\s]\s*([\d.]+)\s*[,\s]\s*([\d.]+)/i.exec(normalized);
  if (rgbMatch) {
    const r = Math.max(0, Math.min(255, Math.round(Number.parseFloat(rgbMatch[1]))));
    const g = Math.max(0, Math.min(255, Math.round(Number.parseFloat(rgbMatch[2]))));
    const b = Math.max(0, Math.min(255, Math.round(Number.parseFloat(rgbMatch[3]))));
    if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) return [r, g, b];
  }
  if (normalized.startsWith('#')) {
    const hex = normalized.slice(1);
    if (hex.length === 3 || hex.length === 4) {
      const r = Number.parseInt(hex[0] + hex[0], 16);
      const g = Number.parseInt(hex[1] + hex[1], 16);
      const b = Number.parseInt(hex[2] + hex[2], 16);
      if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) return [r, g, b];
    }
    if (hex.length === 6 || hex.length === 8) {
      const r = Number.parseInt(hex.slice(0, 2), 16);
      const g = Number.parseInt(hex.slice(2, 4), 16);
      const b = Number.parseInt(hex.slice(4, 6), 16);
      if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) return [r, g, b];
    }
  }
  return null;
}

/** WCAG 2.x sRGB 相对亮度（0 = 纯黑，1 = 纯白） */
export function relativeLuminance(color: string): number | null {
  const channels = parseRgbChannels(color);
  if (!channels) return null;
  const lin = (channel: number) => {
    const s = channel / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin(channels[0]) + 0.7152 * lin(channels[1]) + 0.0722 * lin(channels[2]);
}

/** 系统栏背景偏亮时用深色图标（Android lightStatusBar / lightNavBar） */
export function isLightColor(color: string): boolean {
  const lum = relativeLuminance(color);
  return lum !== null && lum > 0.45;
}

/** 从 CSS `background-image` 中提取第一个 `url(...)` 地址 */
export function extractBackgroundImageUrl(
  backgroundImage: string | undefined | null
): string | null {
  if (!backgroundImage) return null;
  const match = /url\(\s*(?:"([^"]+)"|'([^']+)'|([^)"'\s]+))\s*\)/i.exec(backgroundImage);
  const url = (match?.[1] ?? match?.[2] ?? match?.[3] ?? '').trim();
  return url || null;
}

function isElementOpaque(view: Window, el: Element): boolean {
  for (let cur: Element | null = el; cur; cur = cur.parentElement) {
    const opacity = view.getComputedStyle(cur).opacity;
    if (opacity !== '' && Number.parseFloat(opacity) < 1) return false;
  }
  return true;
}

type ImageCacheEntry =
  | { status: 'loading'; img: HTMLImageElement; waiters: Set<() => void> }
  | { status: 'loaded'; img: HTMLImageElement }
  | { status: 'error' };

const imageCache = new Map<string, ImageCacheEntry>();
const sampleCache = new Map<string, DeskChrome>();

/** 仅供测试清理缓存 */
export function clearChromeSampleCache(): void {
  imageCache.clear();
  sampleCache.clear();
}

function resolveUrl(raw: string, doc: Document, view: Window): string {
  try {
    const base = doc.baseURI || view.location?.href;
    return base ? new URL(raw, base).href : raw;
  } catch {
    return raw;
  }
}

function isSameOriginUrl(url: string, view: Window): boolean {
  if (url.startsWith('data:') || url.startsWith('blob:') || url.startsWith('/')) return true;
  try {
    const origin = view.location?.origin;
    if (!origin || origin === 'null') return false;
    return new URL(url).origin === origin;
  } catch {
    return false;
  }
}

function acquireWallpaperImage(
  resolvedUrl: string,
  view: Window,
  onReady?: () => void
): HTMLImageElement | null {
  const existing = imageCache.get(resolvedUrl);
  if (existing) {
    if (existing.status === 'loaded') return existing.img;
    if (existing.status === 'loading' && onReady) existing.waiters.add(onReady);
    return null;
  }
  const ImageCtor = (view as unknown as { Image?: typeof Image }).Image ?? globalThis.Image;
  if (typeof ImageCtor !== 'function') return null;

  if (imageCache.size >= MAX_CACHED_IMAGES) {
    const oldest = imageCache.keys().next().value;
    if (oldest !== undefined) imageCache.delete(oldest);
  }
  const img = new ImageCtor();
  const entry: ImageCacheEntry = {
    status: 'loading',
    img,
    waiters: new Set(onReady ? [onReady] : []),
  };
  imageCache.set(resolvedUrl, entry);
  if (!isSameOriginUrl(resolvedUrl, view)) {
    img.crossOrigin = 'anonymous';
  }
  img.onload = () => {
    const waiters = entry.status === 'loading' ? [...entry.waiters] : [];
    imageCache.set(resolvedUrl, { status: 'loaded', img });
    for (const cb of waiters) {
      try {
        cb();
      } catch {}
    }
  };
  img.onerror = () => {
    imageCache.set(resolvedUrl, { status: 'error' });
  };
  img.src = resolvedUrl;
  if (img.complete && img.naturalWidth > 0) {
    imageCache.set(resolvedUrl, { status: 'loaded', img });
    return img;
  }
  return null;
}

interface DrawableSampleOptions {
  doc: Document;
  source: CanvasImageSource;
  sourceWidth: number;
  sourceHeight: number;
  viewportWidth: number;
  viewportHeight: number;
  sizeMode: string;
  baseColor: string | null;
  opacity: number;
  maskColor: string | null;
}

function averageRowRgb(data: Uint8ClampedArray, width: number, row: number): string | null {
  if (width <= 0 || data.length < (row + 1) * width * 4) return null;
  let r = 0;
  let g = 0;
  let b = 0;
  let count = 0;
  const start = row * width * 4;
  for (let x = 0; x < width; x += 1) {
    const i = start + x * 4;
    if (data[i + 3] === 0) continue;
    r += data[i];
    g += data[i + 1];
    b += data[i + 2];
    count += 1;
  }
  if (count === 0) return null;
  return `rgb(${Math.round(r / count)}, ${Math.round(g / count)}, ${Math.round(b / count)})`;
}

function sampleDrawableEdgeColors(opts: DrawableSampleOptions): DeskChrome | null {
  const {
    doc,
    source,
    sourceWidth: iw,
    sourceHeight: ih,
    viewportWidth: vw,
    viewportHeight: vh,
    sizeMode,
    baseColor,
    opacity,
    maskColor,
  } = opts;
  if (!(iw > 0 && ih > 0 && vw > 0 && vh > 0)) return null;
  if (typeof doc.createElement !== 'function') return null;
  try {
    const canvas = doc.createElement('canvas');
    canvas.width = SAMPLE_SIZE;
    canvas.height = SAMPLE_SIZE;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return null;

    if (baseColor) {
      ctx.fillStyle = baseColor;
      ctx.fillRect(0, 0, SAMPLE_SIZE, SAMPLE_SIZE);
    }

    ctx.save();
    ctx.globalAlpha = Number.isFinite(opacity) ? Math.max(0, Math.min(1, opacity)) : 1;
    if (sizeMode === 'contain') {
      const scale = Math.min(vw / iw, vh / ih);
      const dw = (iw * scale * SAMPLE_SIZE) / vw;
      const dh = (ih * scale * SAMPLE_SIZE) / vh;
      const dx = (SAMPLE_SIZE - dw) / 2;
      const dy = (SAMPLE_SIZE - dh) / 2;
      ctx.drawImage(source, 0, 0, iw, ih, dx, dy, dw, dh);
    } else if (sizeMode === 'repeat' || sizeMode === 'auto') {
      const sw = Math.min(iw, vw);
      const sh = Math.min(ih, vh);
      ctx.drawImage(source, 0, 0, sw, sh, 0, 0, SAMPLE_SIZE, SAMPLE_SIZE);
    } else {
      // cover（默认）: 按真实视口宽高比居中裁切，确保采样的是顶部/底部真正露出的壁纸条带
      const scale = Math.max(vw / iw, vh / ih);
      const sw = vw / scale;
      const sh = vh / scale;
      const sx = (iw - sw) / 2;
      const sy = (ih - sh) / 2;
      ctx.drawImage(source, sx, sy, sw, sh, 0, 0, SAMPLE_SIZE, SAMPLE_SIZE);
    }
    ctx.restore();

    if (maskColor && maskColor !== 'transparent' && maskColor !== 'rgba(0, 0, 0, 0)') {
      ctx.fillStyle = maskColor;
      ctx.fillRect(0, 0, SAMPLE_SIZE, SAMPLE_SIZE);
    }

    const pixels = ctx.getImageData(0, 0, SAMPLE_SIZE, SAMPLE_SIZE).data;
    const top = averageRowRgb(pixels, SAMPLE_SIZE, 0);
    const bottom = averageRowRgb(pixels, SAMPLE_SIZE, SAMPLE_SIZE - 1);
    if (!top || !bottom) return null;
    return { top, bottom };
  } catch {
    return null;
  }
}

function sampleBackgroundEdgeColors(doc: Document, onImageReady?: () => void): DeskChrome | null {
  const view = doc.defaultView;
  if (!view || typeof doc.querySelector !== 'function') return null;
  const media = doc.querySelector('[data-slot="background-media"]');
  if (!media) return null;

  const mediaStyle = view.getComputedStyle(media);
  const rawOpacity = mediaStyle?.opacity ?? '1';
  const opacity = rawOpacity === '' ? 1 : Number.parseFloat(rawOpacity);
  if (Number.isFinite(opacity) && opacity <= 0) return null;

  const layer = doc.querySelector('[data-slot="background-layer"]');
  const layerBg = layer ? view.getComputedStyle(layer)?.backgroundColor : '';
  const rootStyle = doc.documentElement ? view.getComputedStyle(doc.documentElement) : null;
  const fallbackVar =
    rootStyle?.getPropertyValue('--canvas').trim() ||
    rootStyle?.getPropertyValue('--background').trim() ||
    '';
  const baseCandidate =
    (layerBg && isOpaqueColor(layerBg) ? toRgb(layerBg) : null) ??
    (fallbackVar ? toRgb(fallbackVar) : null);
  const baseColor = baseCandidate && isOpaqueColor(baseCandidate) ? baseCandidate : null;

  const vw = view.innerWidth || 1;
  const vh = view.innerHeight || 1;

  // 收集壁纸介质与遮罩层
  const children: Element[] = Array.from(media.children ?? []);
  let imgEl: HTMLImageElement | null = null;
  let videoEl: HTMLVideoElement | null = null;
  let bgUrl: string | null = null;
  let sizeMode = 'cover';
  let maskColor: string | null = null;

  for (const child of [media, ...children]) {
    const tag = child.tagName?.toUpperCase();
    const style = view.getComputedStyle(child);
    if (!imgEl && tag === 'IMG') {
      imgEl = child as HTMLImageElement;
      sizeMode = style?.objectFit === 'contain' ? 'contain' : 'cover';
      continue;
    }
    if (!videoEl && tag === 'VIDEO') {
      videoEl = child as HTMLVideoElement;
      sizeMode = style?.objectFit === 'contain' ? 'contain' : 'cover';
      continue;
    }
    const url = extractBackgroundImageUrl(style?.backgroundImage);
    if (!bgUrl && url) {
      bgUrl = url;
      const bgSize = style?.backgroundSize?.trim().toLowerCase() ?? '';
      const bgRepeat = style?.backgroundRepeat?.trim().toLowerCase() ?? '';
      sizeMode =
        bgSize === 'contain'
          ? 'contain'
          : bgRepeat.startsWith('repeat')
            ? 'repeat'
            : bgSize === 'auto'
              ? 'auto'
              : 'cover';
      continue;
    }
    if (child !== media && !maskColor) {
      const bg = style?.backgroundColor?.trim() ?? '';
      if (bg && bg !== 'transparent' && bg !== 'rgba(0, 0, 0, 0)') {
        maskColor = bg;
      }
    }
  }

  if (imgEl?.complete && imgEl.naturalWidth > 0 && imgEl.naturalHeight > 0) {
    const key = `img:${imgEl.currentSrc || imgEl.src}|${vw}x${vh}|${baseColor}|${opacity}|${maskColor}|${sizeMode}`;
    const cached = sampleCache.get(key);
    if (cached) return cached;
    const sampled = sampleDrawableEdgeColors({
      doc,
      source: imgEl,
      sourceWidth: imgEl.naturalWidth,
      sourceHeight: imgEl.naturalHeight,
      viewportWidth: vw,
      viewportHeight: vh,
      sizeMode,
      baseColor,
      opacity,
      maskColor,
    });
    if (sampled) {
      if (sampleCache.size >= MAX_CACHED_SAMPLES) {
        const oldest = sampleCache.keys().next().value;
        if (oldest !== undefined) sampleCache.delete(oldest);
      }
      sampleCache.set(key, sampled);
    }
    return sampled;
  }

  if (videoEl && videoEl.readyState >= 2 && videoEl.videoWidth > 0 && videoEl.videoHeight > 0) {
    return sampleDrawableEdgeColors({
      doc,
      source: videoEl,
      sourceWidth: videoEl.videoWidth,
      sourceHeight: videoEl.videoHeight,
      viewportWidth: vw,
      viewportHeight: vh,
      sizeMode,
      baseColor,
      opacity,
      maskColor,
    });
  }

  if (bgUrl) {
    const resolved = resolveUrl(bgUrl, doc, view);
    const key = `bg:${resolved}|${vw}x${vh}|${baseColor}|${opacity}|${maskColor}|${sizeMode}`;
    const cached = sampleCache.get(key);
    if (cached) return cached;
    const loaded = acquireWallpaperImage(resolved, view, onImageReady);
    if (!loaded || !(loaded.naturalWidth > 0 && loaded.naturalHeight > 0)) return null;
    const sampled = sampleDrawableEdgeColors({
      doc,
      source: loaded,
      sourceWidth: loaded.naturalWidth,
      sourceHeight: loaded.naturalHeight,
      viewportWidth: vw,
      viewportHeight: vh,
      sizeMode,
      baseColor,
      opacity,
      maskColor,
    });
    if (sampled) {
      if (sampleCache.size >= MAX_CACHED_SAMPLES) {
        const oldest = sampleCache.keys().next().value;
        if (oldest !== undefined) sampleCache.delete(oldest);
      }
      sampleCache.set(key, sampled);
    }
    return sampled;
  }

  return null;
}

export function edgeColor(doc: Document, y: number, onImageReady?: () => void): string | null {
  const view = doc.defaultView;
  if (!view) return null;
  const x = view.innerWidth / 2;
  const edge: 'top' | 'bottom' = y <= (view.innerHeight || 0) / 2 ? 'top' : 'bottom';
  const stack: Element[] =
    typeof doc.elementsFromPoint === 'function' ? doc.elementsFromPoint(x, y) : [];
  const seen = new Set<Element>();
  const candidates: Element[] = [];
  const add = (el: Element | null) => {
    if (el && !seen.has(el)) {
      seen.add(el);
      candidates.push(el);
    }
  };
  for (const el of stack) add(el);
  for (let el: Element | null = stack[0] ?? doc.elementFromPoint(x, y); el; el = el.parentElement) {
    add(el);
  }
  for (const el of candidates) {
    if (
      typeof el.getAttribute === 'function' &&
      el.getAttribute('data-slot') === 'background-layer'
    ) {
      const sampled = sampleBackgroundEdgeColors(doc, onImageReady);
      if (sampled) return sampled[edge];
    }
    const style = view.getComputedStyle(el);
    const color = style.backgroundColor;
    if (!isOpaqueColor(color) || !isElementOpaque(view, el)) continue;
    const rgb = toRgb(color);
    if (isOpaqueColor(rgb)) return rgb;
  }
  // BackgroundLayer 设为 pointer-events: none，启用壁纸时前景与 body 均透明，在此回落采样壁纸边缘
  const sampled = sampleBackgroundEdgeColors(doc, onImageReady);
  if (sampled) return sampled[edge];
  return null;
}

/**
 * 安全区（状态栏、Home 条）由壳铺底：取当前可见 renderer 上下边缘的实际底色，
 * 主题、壁纸、终端配色变化后都能对上；不然就是两条写死的深色边。
 *
 * iOS 独立 PWA 的状态栏底色只在启动时采样页面顶边，之后改底色或 theme-color 都不重采
 * （手机版因此放弃了主题热更新）。所以记下本次颜色，
 * 下次启动由 desk.html 在首帧前铺上。html 也要铺底：键盘弹起时页面上推，露出的是画布色。
 */
export function paintDeskChrome(
  iframe: HTMLIFrameElement | undefined,
  onImageReady?: () => void
): void {
  const doc = iframe?.contentDocument;
  const view = doc?.defaultView;
  if (!iframe || !doc?.body || !view) return;
  const rootStyle = view.getComputedStyle(doc.documentElement);
  const fallback =
    rootStyle.getPropertyValue('--background').trim() ||
    rootStyle.getPropertyValue('--canvas').trim();
  const baseRaw = fallback ? toRgb(fallback) : null;
  const base = baseRaw && isOpaqueColor(baseRaw) ? baseRaw : null;
  const top = edgeColor(doc, 1, onImageReady) ?? base;
  const bottom = edgeColor(doc, view.innerHeight - 1, onImageReady) ?? base;
  if (!top || !bottom) return;
  document.documentElement.style.background = bottom;
  document.body.style.background = `linear-gradient(${top} 50%, ${bottom} 50%)`;
  if (base) iframe.style.background = base;
  setThemeColor(top);
  setNativeSystemBarStyle({
    topColor: top,
    bottomColor: bottom,
    lightStatusBar: isLightColor(top),
    lightNavBar: isLightColor(bottom),
    immersive: document.documentElement.classList.contains('enso-immersive'),
  });
  const chrome = serializeDeskChrome({ top, bottom });
  try {
    if (RGB.test(top) && RGB.test(bottom) && localStorage.getItem(DESK_CHROME_KEY) !== chrome)
      localStorage.setItem(DESK_CHROME_KEY, chrome);
  } catch {}
}

/** 帧文档在 Safari 首帧前可能还没有 html/body，DOM 类型没这么声明 */
export interface FrameChromeDoc {
  documentElement: Node | null;
  body: HTMLElement | null;
}

export interface FrameChromeBinding {
  observer: MutationObserver;
  /** body 比 documentElement 晚出现，补绑一次就够 */
  body: boolean;
}

/**
 * 给帧文档绑 MutationObserver。没有 documentElement 时先不绑（等下次 tick），
 * 否则 Safari 会因目标不是 Node 抛错，把整个启动流程打断。
 */
export function bindFrameChrome(
  doc: FrameChromeDoc,
  existing: FrameChromeBinding | undefined,
  onMutation: MutationCallback
): FrameChromeBinding | null {
  const root = doc.documentElement;
  if (!root) return existing ?? null;
  const bound =
    existing ??
    (() => {
      const observer = new MutationObserver(onMutation);
      observer.observe(root, { attributes: true, attributeFilter: ['class', 'style'] });
      return { observer, body: false };
    })();
  const body = doc.body;
  if (body && !bound.body) {
    bound.observer.observe(body, { childList: true });
    bound.body = true;
  }
  return bound;
}

/** 主题切换改 html 的 class/style；窗口尺寸与抽屉开合改边缘元素：合并到下一帧重取 */
export function watchDeskChrome(current: () => HTMLIFrameElement | undefined): () => void {
  let frame = 0;
  const schedule = () => {
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      paintDeskChrome(current(), schedule);
    });
  };
  const binding = new Map<Document, FrameChromeBinding>();
  const observe = () => {
    const doc = current()?.contentDocument;
    if (!doc) return;
    const bound = bindFrameChrome(doc, binding.get(doc), schedule);
    if (bound) binding.set(doc, bound);
  };
  const tick = () => {
    observe();
    schedule();
  };
  window.addEventListener('resize', tick);
  window.addEventListener('enso:insets', tick);
  document.addEventListener('visibilitychange', tick);
  // 抽屉、弹层开合不一定改 html 属性；低频兜底
  const timer = setInterval(tick, 2000);
  tick();
  return () => {
    window.removeEventListener('resize', tick);
    window.removeEventListener('enso:insets', tick);
    document.removeEventListener('visibilitychange', tick);
    clearInterval(timer);
    for (const bound of binding.values()) bound.observer.disconnect();
  };
}
