import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { type CodeAnchorCheckResult, relocateCodeAnchor } from '@shared/memory/anchorRelocate';
import type { MemoryV2CodeAnchor, MemoryV2Doc } from '@shared/memory/v2';

/**
 * Main 侧 0-token 代码锚点磁盘校验器与 Deep Dream 漂移提示格式化。
 * - 严格路径包含校验（拒绝绝对路径、`..` 穿越与逃逸出 projectRoot 的符号链接）；
 * - 单次运行内按文件缓存读取结果与 sha256；
 * - 跳过 deprecated 笔记；仅上报 `changed` 与 `missing`（`intact` / `moved` 零噪音）。
 */

export interface CodeAnchorDriftItem {
  spaceId: string;
  relPath: string;
  title: string;
  anchor: MemoryV2CodeAnchor;
  status: 'changed' | 'missing';
  similarity: number;
  currentLines?: [number, number];
  currentText?: string;
}

const MAX_ANCHOR_FILE_BYTES = 1024 * 1024;
const DEFAULT_MAX_DREAM_DRIFT_ITEMS = 12;
const PREVIEW_MAX_CHARS = 240;

interface CachedFileRead {
  text: string | null;
  hash: string | null;
}

function resolveCanonicalProjectRoot(projectRoot: string | null | undefined): string | null {
  if (!projectRoot?.trim()) return null;
  try {
    const resolved = path.resolve(projectRoot);
    const real = fs.realpathSync(resolved);
    return fs.statSync(real).isDirectory() ? real : null;
  } catch {
    return null;
  }
}

function readContainedProjectFile(
  rootReal: string,
  anchorPath: string,
  cache: Map<string, CachedFileRead>
): CachedFileRead {
  const cached = cache.get(anchorPath);
  if (cached) return cached;

  const miss: CachedFileRead = { text: null, hash: null };
  const cleaned = anchorPath.replace(/\\/g, '/').trim();
  if (!cleaned || cleaned.includes('\0') || path.isAbsolute(cleaned)) {
    cache.set(anchorPath, miss);
    return miss;
  }

  const rootPrefix = rootReal.endsWith(path.sep) ? rootReal : `${rootReal}${path.sep}`;
  const candidate = path.resolve(rootReal, cleaned);
  if (!candidate.startsWith(rootPrefix)) {
    cache.set(anchorPath, miss);
    return miss;
  }

  let realTarget: string;
  try {
    realTarget = fs.realpathSync(candidate);
  } catch {
    cache.set(anchorPath, miss);
    return miss;
  }

  if (!realTarget.startsWith(rootPrefix)) {
    cache.set(anchorPath, miss);
    return miss;
  }

  let stat: fs.Stats;
  try {
    stat = fs.statSync(realTarget);
  } catch {
    cache.set(anchorPath, miss);
    return miss;
  }

  if (!stat.isFile() || stat.size > MAX_ANCHOR_FILE_BYTES) {
    cache.set(anchorPath, miss);
    return miss;
  }

  let buf: Buffer;
  try {
    buf = fs.readFileSync(realTarget);
  } catch {
    cache.set(anchorPath, miss);
    return miss;
  }

  // 跳过二进制文件（前 512 字节含 NUL）
  if (buf.subarray(0, Math.min(buf.length, 512)).includes(0)) {
    cache.set(anchorPath, miss);
    return miss;
  }

  const result: CachedFileRead = {
    text: buf.toString('utf8'),
    hash: createHash('sha256').update(buf).digest('hex'),
  };
  cache.set(anchorPath, result);
  return result;
}

export function lintCodeAnchors(
  docs: readonly MemoryV2Doc[],
  projectRoot: string | null
): CodeAnchorDriftItem[] {
  const rootReal = resolveCanonicalProjectRoot(projectRoot);
  if (!rootReal) return [];

  const fileCache = new Map<string, CachedFileRead>();
  const driftItems: CodeAnchorDriftItem[] = [];

  for (const doc of docs) {
    if (doc.status === 'deprecated') continue;
    const anchors = doc.codeAnchors;
    if (!anchors || anchors.length === 0) continue;

    for (const anchor of anchors) {
      const file = readContainedProjectFile(rootReal, anchor.path, fileCache);
      const check: CodeAnchorCheckResult = relocateCodeAnchor(anchor, file.text, file.hash);
      if (check.status === 'changed' || check.status === 'missing') {
        driftItems.push({
          spaceId: doc.spaceId,
          relPath: doc.relPath,
          title: doc.title,
          anchor,
          status: check.status,
          similarity: check.similarity,
          ...(check.currentLines ? { currentLines: check.currentLines } : {}),
          ...(check.currentText ? { currentText: check.currentText } : {}),
        });
      }
    }
  }

  return driftItems;
}

function formatSnippetPreview(text: string): string {
  const compact = text.replace(/\r?\n/g, ' ↵ ').trim();
  if (compact.length <= PREVIEW_MAX_CHARS) return compact;
  return `${compact.slice(0, PREVIEW_MAX_CHARS - 1)}…`;
}

export function formatCodeAnchorDriftForDream(
  items: readonly CodeAnchorDriftItem[],
  maxItems = DEFAULT_MAX_DREAM_DRIFT_ITEMS
): string {
  if (items.length === 0) return '';

  const shown = items.slice(0, maxItems);
  const lines: string[] = [`CODE ANCHOR DRIFT (${items.length}):`];

  for (const item of shown) {
    const origRange = `${item.anchor.path}:${item.anchor.lines[0]}-${item.anchor.lines[1]}`;
    if (item.status === 'changed') {
      const nowRange = item.currentLines
        ? `now lines ${item.currentLines[0]}-${item.currentLines[1]}, `
        : '';
      lines.push(
        `- [CHANGED] ${item.relPath} -> ${origRange} (${nowRange}sim=${item.similarity.toFixed(2)})`
      );
      lines.push(`  before: ${formatSnippetPreview(item.anchor.excerpt)}`);
      if (item.currentText) {
        lines.push(`  current: ${formatSnippetPreview(item.currentText)}`);
      }
    } else {
      lines.push(`- [MISSING] ${item.relPath} -> ${origRange}`);
      lines.push(`  before: ${formatSnippetPreview(item.anchor.excerpt)}`);
    }
  }

  const overflow = items.length - shown.length;
  if (overflow > 0) {
    lines.push(`- ... +${overflow} more drifted code anchor(s)`);
  }

  return lines.join('\n');
}
