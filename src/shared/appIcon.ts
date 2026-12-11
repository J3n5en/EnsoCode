/** 自定义应用图标：只改运行时显示（Dock / 窗口图标），不碰打包资源 */

export const APP_ICON_SIZE = 512;
export const APP_ICON_PREVIEW_SIZE = 128;
/** 接近 macOS Big Sur 圆角方形的圆角比例 */
export const APP_ICON_CORNER_RADIUS_RATIO = 0.2237;
export const APP_ICON_MIN_SOURCE_EDGE = 64;
export const APP_ICON_MAX_SOURCE_BYTES = 10 * 1024 * 1024;
export const APP_ICON_SOURCE_EXTENSIONS = ['png', 'jpg', 'jpeg'];

export type AppIconFormat = 'png' | 'jpeg';

export type AppIconRejectReason =
  | 'empty'
  | 'too-large'
  | 'unsupported-format'
  | 'too-small'
  | 'unreadable'
  | 'unsupported-host'
  | 'not-found';

export type AppIconState = { custom: boolean; preview: string | null };

export type AppIconResult =
  | { ok: true; state: AppIconState }
  | { ok: false; reason: AppIconRejectReason };

export type AppIconVerdict = { ok: true } | { ok: false; reason: AppIconRejectReason };

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const JPEG_SIGNATURE = [0xff, 0xd8, 0xff];

function startsWith(bytes: Uint8Array, signature: number[]): boolean {
  return bytes.length >= signature.length && signature.every((byte, i) => bytes[i] === byte);
}

/** 只认文件头魔数，不信扩展名 */
export function sniffImageFormat(bytes: Uint8Array): AppIconFormat | null {
  if (startsWith(bytes, PNG_SIGNATURE)) return 'png';
  if (startsWith(bytes, JPEG_SIGNATURE)) return 'jpeg';
  return null;
}

export function validateIconSource(input: {
  byteLength: number;
  format: AppIconFormat | null;
  width: number;
  height: number;
}): AppIconVerdict {
  if (input.byteLength <= 0) return { ok: false, reason: 'empty' };
  if (input.byteLength > APP_ICON_MAX_SOURCE_BYTES) return { ok: false, reason: 'too-large' };
  if (!input.format) return { ok: false, reason: 'unsupported-format' };
  if (Math.min(input.width, input.height) < APP_ICON_MIN_SOURCE_EDGE) {
    return { ok: false, reason: 'too-small' };
  }
  return { ok: true };
}

/** 居中取最大正方形 */
export function centerCropRect(input: { width: number; height: number }): {
  x: number;
  y: number;
  size: number;
} {
  const width = Math.max(0, Math.floor(input.width));
  const height = Math.max(0, Math.floor(input.height));
  const size = Math.min(width, height);
  return { x: Math.floor((width - size) / 2), y: Math.floor((height - size) / 2), size };
}

export function cornerRadiusFor(size: number): number {
  return size * APP_ICON_CORNER_RADIUS_RATIO;
}

/** 像素 (px, py) 被圆角方形覆盖的比例：圆角矩形有符号距离场，像素中心取 +0.5，边缘 1px 抗锯齿 */
export function roundedSquareAlpha(
  px: number,
  py: number,
  size: number,
  radius = cornerRadiusFor(size)
): number {
  const half = size / 2;
  const r = Math.min(Math.max(radius, 0), half);
  const qx = Math.abs(px + 0.5 - half) - (half - r);
  const qy = Math.abs(py + 0.5 - half) - (half - r);
  const outside = Math.hypot(Math.max(qx, 0), Math.max(qy, 0));
  const distance = outside + Math.min(Math.max(qx, qy), 0) - r;
  return Math.min(Math.max(0.5 - distance, 0), 1);
}

/** 原地给 size×size、每像素 4 字节的位图套圆角遮罩；四个通道同乘覆盖率，预乘 alpha 数据保持合法 */
export function applyRoundedSquareAlpha(
  pixels: Uint8Array,
  size: number,
  radius = cornerRadiusFor(size)
): void {
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      const coverage = roundedSquareAlpha(px, py, size, radius);
      if (coverage >= 1) continue;
      const offset = (py * size + px) * 4;
      for (let channel = 0; channel < 4; channel++) {
        pixels[offset + channel] = Math.round(pixels[offset + channel] * coverage);
      }
    }
  }
}

/**
 * 哪些运行时图标可以换：macOS 只有 Dock；Windows 打包版绝不 setIcon
 * （见 src/main/windows/windowIcon.ts），开发版与 Linux 换窗口图标。
 */
export function resolveAppIconTargets(input: { platform: string; isPackaged: boolean }): {
  dock: boolean;
  windows: boolean;
} {
  if (input.platform === 'darwin') return { dock: true, windows: false };
  if (input.platform === 'win32') return { dock: false, windows: !input.isPackaged };
  return { dock: false, windows: true };
}
