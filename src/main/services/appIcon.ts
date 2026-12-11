import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  APP_ICON_MAX_SOURCE_BYTES,
  type AppIconRejectReason,
  type AppIconResult,
  type AppIconState,
} from '@shared/appIcon';

/** 图像处理与真正换图标由桌面宿主提供；server / 无头模式没有宿主 */
export interface AppIconHost {
  render(source: Buffer): { ok: true; png: Buffer } | { ok: false; reason: AppIconRejectReason };
  apply(png: Buffer | null): void;
  previewDataUrl(png: Buffer): string | null;
}

let host: AppIconHost | null = null;
let activePng: Buffer | null = null;

export function setAppIconHost(next: AppIconHost | null): void {
  host = next;
}

/** 处理后的 PNG 是唯一事实来源；文件不存在即默认图标 */
export function appIconFilePath(userDataDir: string): string {
  return join(userDataDir, 'app-icon', 'icon.png');
}

export function getActiveAppIconPng(): Buffer | null {
  return activePng;
}

function readStoredPng(userDataDir: string): Buffer | null {
  try {
    const png = readFileSync(appIconFilePath(userDataDir));
    return png.length > 0 ? png : null;
  } catch {
    return null;
  }
}

function writeStoredPng(userDataDir: string, png: Buffer): void {
  const file = appIconFilePath(userDataDir);
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(tmp, png);
    renameSync(tmp, file);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
}

function stateFor(png: Buffer | null): AppIconState {
  // 解不出图（文件损坏）或没有宿主时不算自定义图标，界面不会显示一个空缩略图
  const preview = png && host ? host.previewDataUrl(png) : null;
  return { custom: preview !== null, preview };
}

export function readAppIconState(userDataDir: string): AppIconState {
  return stateFor(readStoredPng(userDataDir));
}

/** 启动时沿用上次选的图标；文件缺失或损坏时什么都不做 */
export function applyStoredAppIcon(userDataDir: string): void {
  const png = readStoredPng(userDataDir);
  if (!png) return;
  activePng = png;
  host?.apply(png);
}

export function setCustomAppIconFromPath(userDataDir: string, sourcePath: unknown): AppIconResult {
  if (typeof sourcePath !== 'string' || sourcePath.length === 0) {
    return { ok: false, reason: 'not-found' };
  }
  if (!host) return { ok: false, reason: 'unsupported-host' };
  let byteLength: number;
  try {
    const stat = statSync(sourcePath);
    if (!stat.isFile()) return { ok: false, reason: 'not-found' };
    byteLength = stat.size;
  } catch {
    return { ok: false, reason: 'not-found' };
  }
  if (byteLength > APP_ICON_MAX_SOURCE_BYTES) return { ok: false, reason: 'too-large' };
  let source: Buffer;
  try {
    source = readFileSync(sourcePath);
  } catch {
    return { ok: false, reason: 'not-found' };
  }
  const rendered = host.render(source);
  if (!rendered.ok) return rendered;
  writeStoredPng(userDataDir, rendered.png);
  activePng = rendered.png;
  host.apply(rendered.png);
  return { ok: true, state: stateFor(rendered.png) };
}

export function resetCustomAppIcon(userDataDir: string): AppIconResult {
  rmSync(appIconFilePath(userDataDir), { force: true });
  activePng = null;
  host?.apply(null);
  return { ok: true, state: stateFor(null) };
}
