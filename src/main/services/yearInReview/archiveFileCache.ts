import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { type ArchiveFile, parseArchiveFile } from './archiveFile';

/** parseArchiveFile 输出语义变化时递增，旧缓存整体失效 */
const CACHE_VERSION = 3;
const CACHE_SUFFIX = '.json';
const CONCURRENCY = 8;
let tmpSeq = 0;

/** 缓存里有脱敏后的用户原话，删除会话时必须连带删掉（见 sessionFileCleanup） */
export function yearArchiveCacheFile(sessionsDir: string, sessionFile: string): string {
  return path.join(cacheDir(sessionsDir), `${path.basename(sessionFile)}${CACHE_SUFFIX}`);
}

function cacheDir(sessionsDir: string): string {
  return path.join(path.dirname(path.resolve(sessionsDir)), 'year-review-cache');
}

async function loadOne(sessionsDir: string, file: string): Promise<ArchiveFile | null> {
  const target = yearArchiveCacheFile(sessionsDir, file);
  try {
    // stat 在读原文之前：读到更新的内容只会让下次多解析一次
    const { mtimeMs, size } = await stat(file);
    try {
      const hit = JSON.parse(await readFile(target, 'utf8'));
      if (hit?.v === CACHE_VERSION && hit.mtimeMs === mtimeMs && hit.size === size) {
        return hit.parsed as ArchiveFile;
      }
    } catch {
      // 没有缓存或坏文件：重新解析
    }
    const parsed = parseArchiveFile(path.basename(file), await readFile(file, 'utf8'));
    const tmp = `${target}.${process.pid}-${tmpSeq++}.tmp`;
    try {
      await writeFile(tmp, JSON.stringify({ v: CACHE_VERSION, mtimeMs, size, parsed }), 'utf8');
      await rename(tmp, target);
      // 解析期间会话被删：别把它的原话留在缓存里
      await stat(file).catch(() => rm(target, { force: true }));
    } catch {
      await rm(tmp, { force: true }).catch(() => {});
    }
    return parsed;
  } catch {
    return null;
  }
}

/** 读取全部会话的年度素材：没变过的文件走磁盘缓存，不再重读 GB 级原文 */
export async function loadArchiveFiles(
  sessionsDir: string
): Promise<Array<{ filePath: string; parsed: ArchiveFile }>> {
  let names: string[];
  try {
    names = (await readdir(sessionsDir)).filter((name) => name.endsWith('.jsonl')).sort();
  } catch {
    return [];
  }
  const dir = cacheDir(sessionsDir);
  await mkdir(dir, { recursive: true }).catch(() => {});

  const loaded = new Array<ArchiveFile | null>(names.length).fill(null);
  let next = 0;
  await Promise.all(
    Array.from({ length: CONCURRENCY }, async () => {
      while (next < names.length) {
        const index = next++;
        loaded[index] = await loadOne(sessionsDir, path.join(sessionsDir, names[index]));
      }
    })
  );

  const keep = new Set(names.map((name) => `${name}${CACHE_SUFFIX}`));
  const cached = await readdir(dir).catch(() => [] as string[]);
  await Promise.all(
    cached
      .filter((name) => name.endsWith(`.jsonl${CACHE_SUFFIX}`) && !keep.has(name))
      .map((name) => rm(path.join(dir, name), { force: true }).catch(() => {}))
  );

  return names.flatMap((name, index) => {
    const parsed = loaded[index];
    return parsed ? [{ filePath: path.join(sessionsDir, name), parsed }] : [];
  });
}
