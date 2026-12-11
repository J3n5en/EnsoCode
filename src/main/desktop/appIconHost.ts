import { existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  APP_ICON_PREVIEW_SIZE,
  APP_ICON_SIZE,
  applyRoundedSquareAlpha,
  centerCropRect,
  resolveAppIconTargets,
  sniffImageFormat,
  validateIconSource,
} from '@shared/appIcon';
import { firstExistingPath } from '@shared/appServerMode';
import { app, BaseWindow, type NativeImage, nativeImage } from 'electron';
import type { AppIconHost } from '../services/appIcon';
import { windowIconCandidates } from '../windows/windowIcon';

function decode(png: Buffer): NativeImage | null {
  const image = nativeImage.createFromBuffer(png);
  return image.isEmpty() ? null : image;
}

/** 第一次换图标前抓到的 Dock 默认图标；之后 NSApplicationIcon 可能已经是自定义图标 */
let capturedDockDefault: NativeImage | null | undefined;

function loadDockDefault(): NativeImage | null {
  // 打包版的 NSApplicationIcon 就是包内图标；dev 下它是 Electron 图标，所以先用 build/icon.png
  const bundled = () => nativeImage.createFromNamedImage('NSApplicationIcon');
  const repo = () => nativeImage.createFromPath(join(app.getAppPath(), 'build', 'icon.png'));
  for (const load of app.isPackaged ? [bundled, repo] : [repo, bundled]) {
    const image = load();
    if (!image.isEmpty()) return image;
  }
  return null;
}

function defaultDockIcon(): NativeImage | null {
  if (capturedDockDefault === undefined) capturedDockDefault = loadDockDefault();
  // 抓不到时不缓存，下次再试
  return capturedDockDefault ?? loadDockDefault();
}

function defaultWindowIcon(): string | null {
  return firstExistingPath(
    windowIconCandidates({
      resourcesPath: process.resourcesPath,
      appPath: app.getAppPath(),
      cwd: process.cwd(),
    }),
    existsSync
  );
}

export const desktopAppIconHost: AppIconHost = {
  render(source) {
    const format = sniffImageFormat(source);
    const image = format ? nativeImage.createFromBuffer(source) : nativeImage.createEmpty();
    if (format && image.isEmpty()) return { ok: false, reason: 'unreadable' };
    const verdict = validateIconSource({ byteLength: source.length, format, ...image.getSize() });
    if (!verdict.ok) return verdict;

    const { x, y, size } = centerCropRect(image.getSize());
    const square = image
      .crop({ x, y, width: size, height: size })
      .resize({ width: APP_ICON_SIZE, height: APP_ICON_SIZE, quality: 'best' });
    const bitmap = square.toBitmap();
    if (bitmap.length !== APP_ICON_SIZE * APP_ICON_SIZE * 4) {
      return { ok: false, reason: 'unreadable' };
    }
    // toBitmap 是预乘 alpha 的 BGRA：四个通道同乘覆盖率，抗锯齿边缘才仍是合法预乘数据
    applyRoundedSquareAlpha(bitmap, APP_ICON_SIZE);
    const masked = nativeImage.createFromBitmap(bitmap, {
      width: APP_ICON_SIZE,
      height: APP_ICON_SIZE,
    });
    return { ok: true, png: masked.toPNG() };
  },

  apply(png) {
    const custom = png ? decode(png) : null;
    if (png && !custom) return;
    const targets = resolveAppIconTargets({
      platform: process.platform,
      isPackaged: app.isPackaged,
    });
    if (targets.dock) {
      if (custom) {
        defaultDockIcon();
        app.dock?.setIcon(custom);
      } else {
        const image = defaultDockIcon();
        if (image) app.dock?.setIcon(image);
      }
    }
    if (targets.windows) {
      const image = custom ?? defaultWindowIcon();
      if (!image) return;
      for (const win of BaseWindow.getAllWindows()) {
        if (!win.isDestroyed()) win.setIcon(image);
      }
    }
  },

  previewDataUrl(png) {
    const image = decode(png);
    if (!image) return null;
    return image
      .resize({ width: APP_ICON_PREVIEW_SIZE, height: APP_ICON_PREVIEW_SIZE, quality: 'good' })
      .toDataURL();
  },
};
