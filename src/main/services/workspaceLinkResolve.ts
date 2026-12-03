import { realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import type { FilesLinkResolution } from '@shared/types';
import { resolveUnderCwd } from './filesWorkspace';
import type { LinkRoot } from './workspaceLinkRoots';

/** 单批上限：renderer 按此分批，Main 超出部分直接丢弃 */
export const MAX_LINK_BATCH = 200;
const CONCURRENCY = 16;
const BATCH_TIMEOUT_MS = 500;
const MAX_REL_LENGTH = 1024;
const MAX_ABS_LENGTH = 4096;

function inside(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return !(relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative));
}

/** realpath 之后的工作区根；projectId 缺省表示"当前会话工作区" */
interface Root extends LinkRoot {
  real: string;
}

async function prepareRoot(root: LinkRoot): Promise<Root | null> {
  try {
    const real = await realpath(root.path);
    if (!(await stat(real)).isDirectory()) return null;
    return { ...root, real };
  } catch {
    return null;
  }
}

type Hit = { rel: string; kind: 'file' | 'dir' };

/** 在单个根里定位：词法边界 → 存在性 → realpath 边界，软链接逃不出根 */
async function resolveIn(root: Root, rel: unknown): Promise<Hit | null> {
  if (typeof rel !== 'string' || !rel || rel.length > MAX_REL_LENGTH) return null;
  const abs = resolveUnderCwd(root.path, rel);
  if (!abs) return null;
  try {
    const info = await stat(abs);
    const kind = info.isFile() ? 'file' : info.isDirectory() ? 'dir' : null;
    if (!kind) return null;
    if (!inside(root.real, await realpath(abs))) return null;
    return { rel: path.relative(root.path, abs).split(path.sep).join('/'), kind };
  } catch {
    return null;
  }
}

function toResolution(root: Root, hit: Hit): FilesLinkResolution {
  if (!root.projectId) return { scope: 'workspace', ...hit };
  return {
    scope: 'project',
    projectId: root.projectId,
    ...(root.conversationId ? { worktreeConversationId: root.conversationId } : {}),
    ...hit,
  };
}

/** 多根命中去重：同一个项目多处命中（项目根与 worktree）按先扫到的算，跨项目才叫歧义 */
function finish(hits: FilesLinkResolution[]): FilesLinkResolution | null {
  if (hits.length === 0) return null;
  const byProject = new Map<string, FilesLinkResolution>();
  for (const hit of hits) {
    const key = 'projectId' in hit ? hit.projectId : '';
    if (!byProject.has(key)) byProject.set(key, hit);
  }
  const unique = [...byProject.values()];
  if (unique.length === 1) return unique[0];
  const projectIds = unique.flatMap((hit) => ('projectId' in hit ? [hit.projectId] : []));
  return { scope: 'ambiguous', projectIds };
}

/**
 * 聊天文件链接批量判定：先认当前会话工作区，再按已注册项目根 / worktree 定位。
 * 只认真实存在的路径，不做文件名模糊匹配；相对路径在多个项目都存在时不猜。
 * 并发受限，整批超时未完成的条目按打不开处理。
 */
export async function resolveWorkspaceLinks(
  cwd: string,
  links: readonly unknown[],
  {
    timeoutMs = BATCH_TIMEOUT_MS,
    roots = [],
  }: { timeoutMs?: number; roots?: readonly LinkRoot[] } = {}
): Promise<(FilesLinkResolution | null)[]> {
  const items = links.slice(0, MAX_LINK_BATCH);
  const results: (FilesLinkResolution | null)[] = items.map(() => null);
  const deadline = Date.now() + timeoutMs;
  let timer: ReturnType<typeof setTimeout> | undefined;

  let workspace: Promise<Root | null> | null = null;
  let alternates: Promise<Root[]> | null = null;
  const workspaceRoot = () => (workspace ??= prepareRoot({ projectId: '', path: cwd }));
  /** 其它项目根：只在当前工作区没命中时才准备，没有跨项目链接就不付这笔 IO */
  const alternateRoots = async () => {
    alternates ??= (async () => {
      const own = await workspaceRoot();
      const prepared = await Promise.all(roots.map(prepareRoot));
      return prepared.filter((root): root is Root => root !== null && root.real !== own?.real);
    })();
    return alternates;
  };

  const resolveOne = async (item: unknown): Promise<FilesLinkResolution | null> => {
    if (!item || typeof item !== 'object') return null;
    const query = item as { rel?: unknown; abs?: unknown };
    const own = await workspaceRoot();
    const candidates: Root[] = own ? [own] : [];

    if (typeof query.rel === 'string') {
      if (own) {
        const hit = await resolveIn(own, query.rel);
        if (hit) return toResolution(own, hit);
      }
      const others = await alternateRoots();
      const hits: FilesLinkResolution[] = [];
      for (const root of others) {
        const hit = await resolveIn(root, query.rel);
        if (hit) hits.push(toResolution(root, hit));
      }
      return finish(hits);
    }

    if (typeof query.abs !== 'string') return null;
    const raw = query.abs;
    if (!raw || raw.length > MAX_ABS_LENGTH || raw.includes('\0') || !path.isAbsolute(raw))
      return null;
    const hits: FilesLinkResolution[] = [];
    for (const root of [...candidates, ...(await alternateRoots())]) {
      const rel = path.relative(root.path, raw);
      if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) continue;
      const hit = await resolveIn(root, rel);
      if (hit) hits.push(toResolution(root, hit));
    }
    return finish(hits);
  };

  const work = (async () => {
    let realRoot: string;
    try {
      realRoot = await realpath(cwd);
    } catch {
      return;
    }
    if (!(await stat(realRoot)).isDirectory()) return;
    let next = 0;
    const worker = async () => {
      while (next < items.length && Date.now() < deadline) {
        const index = next++;
        results[index] = await resolveOne(items[index]);
      }
    };
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, items.length) }, worker));
  })();
  const expired = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, Math.max(0, deadline - Date.now()));
  });
  await Promise.race([work, expired]);
  clearTimeout(timer);
  // 超时后仍在跑的条目不再写回调用方拿到的结果
  return results.slice();
}
