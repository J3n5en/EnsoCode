import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { YearInReviewNudgeInfo } from '@shared/yearInReview/types';

const FILE = 'nudge.json';
const FRESH_MS = 24 * 60 * 60_000;

/** 上次算好的引导数据；换了年份、坏文件都当没有 */
export async function readNudgeSnapshot(
  dir: string,
  year: number,
  now: number
): Promise<{ info: YearInReviewNudgeInfo; fresh: boolean } | null> {
  try {
    const raw = JSON.parse(await readFile(path.join(dir, FILE), 'utf8'));
    const { info, computedAt } = raw;
    if (
      info?.year !== year ||
      typeof info.eligible !== 'boolean' ||
      typeof info.sessions !== 'number' ||
      typeof computedAt !== 'number'
    ) {
      return null;
    }
    const age = now - computedAt;
    return { info, fresh: age >= 0 && age < FRESH_MS };
  } catch {
    return null;
  }
}

export async function writeNudgeSnapshot(
  dir: string,
  info: YearInReviewNudgeInfo,
  computedAt: number
): Promise<void> {
  const file = path.join(dir, FILE);
  try {
    await mkdir(dir, { recursive: true });
    await writeFile(`${file}.tmp`, JSON.stringify({ info, computedAt }), 'utf8');
    await rename(`${file}.tmp`, file);
  } catch {
    // 写失败只是下次启动再算一遍
  }
}
