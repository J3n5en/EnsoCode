/**
 * 秘书的收尾清理：cleanup_list 只读列清单，cleanup_apply 走确认卡后才动手。
 *
 * 边界：
 * - 分支：只碰 feat/ fix/ chore/ 前缀、且已经合进 feat/secretary-agent 或 main 的
 *   （祖先关系，或分支 tip 能从 GitHub 上合进基线的已合并 PR head 走到，即 squash 合并；
 *   本地比 PR 多出提交的不算）；
 *   基线分支、当前检出的分支、任何 worktree 正在用的分支都不列也不删。
 * - worktree：只碰会话 worktree 根下的，删之前先确认没有未提交改动（半删残局例外，见
 *   worktreeState）；删除是先改名进 `<根>/.trash` 再注销登记，空间后台释放，不会删到一半。
 * - 会话：只归档，不删除。
 *
 * 性能：一个仓库只跑固定几条 git（for-each-ref 批量判合入），du 放后台带缓存，
 * gh 拉已合并 PR 也放后台：一次扫描只共用一份短等待，等不到就用上次的好结果；
 * 整体有期限，到点先返回已读完的部分；秘书工具调用的通用超时是 15 秒。
 */
import { execFile } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { app } from '@platform';
import type { ProjectAuthority } from '@shared/types/agent';
import type {
  CleanupDraft,
  CleanupItem,
  CleanupItemKind,
  CleanupListDetail,
  CleanupListSummary,
  CleanupSummaryItem,
  SecretaryArchiveVia,
  SecretaryAuditEntry,
  SecretaryDispatchFile,
  SecretaryProfile,
} from '@shared/types/secretary';
import { CLEANUP_ITEM_KINDS } from '@shared/types/secretary';
import { isTrashPath, type RetireResult, worktreeTrash } from '../worktree/trash';
import { appendAudit } from './audit';
import type { SavedProposal } from './proposals';
import { type GitRunner, parseWorktrees, runGit } from './repoStatus';
import type { SecretaryContext } from './secretaries';
import { SecretaryStore } from './store';
import type { SecretaryOpHandler, SecretaryOpResult } from './tools';

type MaybePromise<T> = T | Promise<T>;

/** 这些前缀的本地分支视作任务/派发分支（基线分支永不进清单） */
export const CLEANUP_BRANCH_PREFIXES = [
  'feat/',
  'fix/',
  'chore/',
  'refactor/',
  'docs/',
  'enso/',
] as const;

/** 兜底基线分支；每个仓库还会通过 origin/HEAD 自动探测自己的默认分支 */
export const CLEANUP_BASE_BRANCHES = ['main', 'master'] as const;

/** 会话要空闲超过一天才进清单 */
export const CLEANUP_IDLE_MS = 24 * 60 * 60 * 1000;

/** 一次最多处理这么多条，避免一次确认删掉半个仓库 */
export const CLEANUP_MAX_ITEMS = 100;

/** 精简模式每类给几条：够秘书点单，又不至于把正文撑爆 */
export const CLEANUP_SUMMARY_PER_KIND = 5;
/** 精简模式正文上限（JSON 字符数）：秘书没有 read/grep，超了就是读不到的回执 */
export const CLEANUP_SUMMARY_MAX_CHARS = 2000;
/**
 * detail 模式每页条数与正文上限（UTF-8 字节）。上限按工具结果的内联预算（32KB，
 * 超了外置成秘书读不到的 artifact）留余量定，要容得下 20 条完整行加二十个仓库的警告
 */
export const CLEANUP_DETAIL_PAGE_SIZE = 20;
export const CLEANUP_DETAIL_MAX_BYTES = 24 * 1024;
/** 名字上限：一条超长标题不能吃掉整页预算 */
export const CLEANUP_NAME_MAX = 60;

/** 扫描整体期限：要明显短于 worker 等 cleanup_list 的上限（secretaryOpWaitMs） */
export const CLEANUP_SCAN_DEADLINE_MS = 10_000;
/** cleanup_list 最多等 du 这么久，没算完的在后台继续、下次再列 */
export const CLEANUP_SIZE_BUDGET_MS = 1_500;
/** 一次扫描最多等 gh 刷新已合并 PR 这么久（所有仓库共用），没拉完的在后台继续 */
export const CLEANUP_PULLS_BUDGET_MS = 2_000;
/** 同时跑的仓库读取与 du 数 */
export const CLEANUP_CONCURRENCY = 4;
/** 扫描结果复用多久：cleanup_apply 紧跟 cleanup_list 时不再重扫 */
export const CLEANUP_SCAN_TTL_MS = 60_000;

const SEP = '|';
const HEADS = 'refs/heads/';

/** 正在跑的派发会话占着的 worktree 标 in-use：列清单与确认选择都按当下的事实判 */
async function markBusyWorktrees(ports: CleanupPorts, items: CleanupItem[]): Promise<void> {
  const busy = (await ports.busyWorktrees?.()) ?? new Set<string>();
  if (busy.size === 0) return;
  for (const item of items) {
    if (item.kind === 'worktree' && !item.blocked && item.path && busy.has(item.path))
      item.blocked = 'in-use';
  }
}

export const branchItemId = (repoPath: string, branch: string): string =>
  `branch${SEP}${repoPath}${SEP}${branch}`;
export const worktreeItemId = (target: string): string => `worktree${SEP}${target}`;
export const sessionItemId = (conversationId: string): string => `session${SEP}${conversationId}`;

/** GitHub 上已合并的一条 PR：合并时的 head 提交号与合入的基线 */
export interface MergedPull {
  headRefOid: string;
  baseRefName: string;
}

/** 当下手里的已合并 PR：pulls 是最近一次拉成功的结果，一次都没成功是 null */
export interface MergedPullsSnapshot {
  pulls: readonly MergedPull[] | null;
  /** 后台还在拉 */
  fetching: boolean;
}

export interface CleanupPorts {
  git: GitRunner;
  realpath(target: string): Promise<string | null>;
  /** 允许清理的 worktree 根目录（真实路径） */
  worktreeRoots(): string[];
  /** du 估算的目录占用；失败返回 null */
  size(target: string): Promise<number | null>;
  /**
   * 仓库在 GitHub 上已合并的 PR，squash 合并靠它认。刷新最多等到 wait 落定，
   * 等不到就给上一次的好结果，刷新在后台继续
   */
  mergedPulls(repoRoot: string, wait: Promise<void>): Promise<MergedPullsSnapshot>;
  projects(): MaybePromise<readonly ProjectAuthority[]>;
  rows(): MaybePromise<Record<string, Record<string, unknown>>>;
  dispatchFile(): MaybePromise<SecretaryDispatchFile>;
  /** 任何秘书正在跑的派发会话占着的 worktree（真实路径）；缺省表示没有 */
  busyWorktrees?(): MaybePromise<ReadonlySet<string>>;
  archive(conversationId: string, at: number, via: SecretaryArchiveVia): MaybePromise<void>;
  /** 取消归档：清掉会话行的归档标记，并清掉派发记录上的秘书归档与旧版自动归档时刻 */
  unarchive(conversationId: string): MaybePromise<void>;
  /** 删 worktree：改名进 root 下的回收目录并注销登记，空间后台释放 */
  removeWorktree(repoPath: string, target: string, root: string): Promise<RetireResult>;
  /** 跨卷退回、还在后台删的 worktree：清单不再列 */
  removingWorktree?(target: string): boolean;
  audit(entry: SecretaryAuditEntry): void;
  now(): number;
}

export interface CleanupRepo {
  root: string;
  currentBranch: string | null;
  /** 该仓库实际识别到的基线分支（origin/HEAD 默认分支 + main/master） */
  baseBranches: string[];
  /** 本地分支里符合前缀的 */
  branches: Array<{ name: string; mergedInto: string[]; lastActivityAt?: number }>;
  /** 该仓库的 worktree（不含检出目录本身） */
  worktrees: Array<{ path: string; branch: string | null }>;
  /** 所有本地分支（不限前缀）的合入基线与最后提交时间，worktree 的分支也从这里查 */
  merged: Map<string, string[]>;
  lastActivity: Map<string, number>;
  /** 已合并 PR 的状况：不是 ready 时 squash 合并的分支这次认不出来 */
  pulls: 'ready' | 'fetching' | 'unavailable';
}

async function gitOut(
  ports: CleanupPorts,
  cwd: string,
  args: readonly string[]
): Promise<string | null> {
  const result = await ports.git(cwd, args);
  return result.code === 0 ? result.stdout.trim() : null;
}

const headName = (ref: string): string | null =>
  ref.startsWith(HEADS) ? ref.slice(HEADS.length) : null;

/**
 * 一个仓库的只读事实：当前分支、符合前缀的本地分支、worktree 清单。
 * 条数固定：一次 for-each-ref 拿全部分支 tip 与时间，每个基线一次 --merged，
 * 不按分支逐条问 git。
 */
export async function readCleanupRepo(
  ports: CleanupPorts,
  root: string,
  /** 最多等 gh 刷新到它落定；缺省不等，直接用手里的 */
  pullsWait: Promise<void> = Promise.resolve()
): Promise<CleanupRepo | null> {
  const top = await gitOut(ports, root, ['rev-parse', '--show-toplevel']);
  if (!top) return null;
  const [currentRaw, refsRaw, worktreeRaw, snapshot, originHeadRaw] = await Promise.all([
    gitOut(ports, top, ['rev-parse', '--abbrev-ref', 'HEAD']),
    gitOut(ports, top, [
      'for-each-ref',
      '--format=%(refname) %(objectname) %(committerdate:unix)',
      HEADS,
    ]),
    gitOut(ports, top, ['worktree', 'list', '--porcelain']),
    ports
      .mergedPulls(top, pullsWait)
      .catch((): MergedPullsSnapshot => ({ pulls: null, fetching: false })),
    gitOut(ports, top, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']),
  ]);
  const detectedDefault = originHeadRaw?.trim().replace(/^origin\//u, '') || null;
  const baseBranches = [
    ...new Set<string>([...(detectedDefault ? [detectedDefault] : []), ...CLEANUP_BASE_BRANCHES]),
  ];
  const mergedRaw = await Promise.all(
    // 基线不存在时 git 报错，gitOut 给 null，等于没有这个基线
    baseBranches.map((base) =>
      gitOut(ports, top, ['for-each-ref', '--format=%(refname)', `--merged=${HEADS}${base}`, HEADS])
    )
  );
  const currentBranch = currentRaw && currentRaw !== 'HEAD' ? currentRaw : null;
  const tips = new Map<string, string>();
  const lastActivity = new Map<string, number>();
  // refname 不能含空格，按空格切是安全的
  for (const line of (refsRaw ?? '').split('\n')) {
    const [ref = '', oid = '', at = ''] = line.trim().split(' ');
    const name = headName(ref);
    if (!name || !oid) continue;
    tips.set(name, oid);
    const seconds = Number(at);
    if (Number.isFinite(seconds) && seconds > 0) lastActivity.set(name, seconds * 1000);
  }
  const ancestry = new Map<string, Set<string>>();
  baseBranches.forEach((base, index) => {
    const raw = mergedRaw[index];
    if (!tips.has(base) || raw === null || raw === undefined) return;
    ancestry.set(base, new Set(raw.split('\n').map((line) => headName(line.trim()) ?? '')));
  });
  const squashed = await reachableFromPulls(ports, top, snapshot.pulls ?? [], baseBranches);
  const merged = new Map<string, string[]>();
  for (const name of tips.keys())
    merged.set(
      name,
      baseBranches.filter(
        (base) => base !== name && (ancestry.get(base)?.has(name) || squashed.get(base)?.has(name))
      )
    );
  const branches: CleanupRepo['branches'] = [];
  for (const name of tips.keys()) {
    if (!CLEANUP_BRANCH_PREFIXES.some((prefix) => name.startsWith(prefix))) continue;
    // 基线分支永远不进清单
    if (baseBranches.includes(name)) continue;
    const lastActivityAt = lastActivity.get(name);
    branches.push({
      name,
      mergedInto: merged.get(name) ?? [],
      ...(lastActivityAt ? { lastActivityAt } : {}),
    });
  }
  const worktrees = (worktreeRaw ? parseWorktrees(worktreeRaw) : [])
    .filter((worktree) => worktree.path !== top)
    .map((worktree) => ({ path: worktree.path, branch: worktree.branch }));
  return {
    root: top,
    currentBranch,
    baseBranches,
    branches,
    worktrees,
    merged,
    lastActivity,
    pulls: snapshot.pulls ? 'ready' : snapshot.fetching ? 'fetching' : 'unavailable',
  };
}

/** 一条 git 命令最多带这么多个提交号：Windows 命令行上限约 32K 字符 */
const PULL_HEADS_PER_CALL = 300;

const chunks = <T>(values: readonly T[], size: number): T[][] =>
  Array.from({ length: Math.ceil(values.length / size) }, (_, index) =>
    values.slice(index * size, (index + 1) * size)
  );

/**
 * squash 合并：本地分支 tip 能从某个合进基线的已合并 PR head 走到（tip 就是 head，或合并前
 * 远端又推过提交），分支上的提交就都在那次合并里。本地比 PR 多出提交的走不到，照旧算没合入。
 * 基线以 GitHub 为准，本地没检出这个基线也认；合进别的分支的 PR 不算。
 * 返回 基线 → 能走到的本地分支。git 调用数只随 PR 数分批增长，不随分支数增长。
 */
async function reachableFromPulls(
  ports: CleanupPorts,
  top: string,
  pulls: readonly MergedPull[],
  baseBranches: readonly string[]
): Promise<Map<string, Set<string>>> {
  const headsByBase = new Map<string, Set<string>>();
  for (const pull of pulls) {
    if (!baseBranches.includes(pull.baseRefName)) continue;
    headsByBase.set(
      pull.baseRefName,
      (headsByBase.get(pull.baseRefName) ?? new Set<string>()).add(pull.headRefOid)
    );
  }
  const reachable = new Map<string, Set<string>>();
  if (headsByBase.size === 0) return reachable;
  // 没 fetch 过的 PR head 本地没有，--merged 遇到不存在的提交整条报错：先筛出本地有的
  const allHeads = [...new Set([...headsByBase.values()].flatMap((heads) => [...heads]))];
  const present = new Set<string>();
  for (const batch of await Promise.all(
    chunks(allHeads, PULL_HEADS_PER_CALL).map((heads) =>
      gitOut(ports, top, ['rev-list', '--no-walk', '--ignore-missing', ...heads])
    )
  ))
    for (const line of batch?.split('\n') ?? []) if (line.trim()) present.add(line.trim());
  await Promise.all(
    [...headsByBase].flatMap(([base, heads]) =>
      // 多个 --merged 是「能从其中任一个走到」，分批取并集等价
      chunks(
        [...heads].filter((head) => present.has(head)),
        PULL_HEADS_PER_CALL
      ).map(async (batch) => {
        const raw = await gitOut(ports, top, [
          'for-each-ref',
          '--format=%(refname)',
          ...batch.map((head) => `--merged=${head}`),
          HEADS,
        ]);
        const names = reachable.get(base) ?? new Set<string>();
        for (const line of raw?.split('\n') ?? []) {
          const name = headName(line.trim());
          if (name) names.add(name);
        }
        reachable.set(base, names);
      })
    )
  );
  return reachable;
}

function isUnderRoot(target: string, root: string): boolean {
  const normalized = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
  return target === root || target.startsWith(normalized);
}

/** 限并发地跑一批任务；stop() 为真后不再启动新任务，没启动的留 undefined */
async function mapLimit<T, R>(
  inputs: readonly T[],
  limit: number,
  run: (input: T) => Promise<R>,
  stop: () => boolean = () => false
): Promise<Array<R | undefined>> {
  const out: Array<R | undefined> = new Array(inputs.length).fill(undefined);
  let next = 0;
  const lane = async () => {
    while (next < inputs.length && !stop()) {
      const index = next;
      next += 1;
      out[index] = await run(inputs[index] as T);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, inputs.length) }, lane));
  return out;
}

interface Timer {
  promise: Promise<void>;
  fired(): boolean;
  clear(): void;
}

function timer(ms: number): Timer {
  let done = false;
  let handle: ReturnType<typeof setTimeout> | undefined;
  const promise = new Promise<void>((resolve) => {
    handle = setTimeout(() => {
      done = true;
      resolve();
    }, ms);
  });
  return { promise, fired: () => done, clear: () => clearTimeout(handle) };
}

export interface CleanupScanOptions {
  /** 整体期限：到点还没读完的仓库记进 incomplete，先返回已有的 */
  deadlineMs?: number;
  /** 最多等 du 这么久；false 表示这次不算占用 */
  sizeBudgetMs?: number | false;
  /** 最多等 gh 刷新已合并 PR 这么久，所有仓库共用一份 */
  pullsBudgetMs?: number;
  /** 只扫这个项目：别的仓库不读、不拉 gh，会话也只收它的 */
  projectId?: string;
}

export interface CleanupScan {
  items: CleanupItem[];
  /** 到期限没读完的仓库 */
  incomplete: string[];
  /** 这次没拿到占用的可清理 worktree 数 */
  sizesPending: number;
  /** 有仓库这次没拿到已合并 PR：squash 合并的分支没认出来，扫描不复用 */
  pullsMissing: boolean;
  warnings: string[];
}

function repoItems(
  project: ProjectAuthority,
  repo: CleanupRepo,
  resolvedPaths: readonly (string | null)[],
  roots: readonly string[],
  removing: (target: string) => boolean = () => false
): CleanupItem[] {
  const items: CleanupItem[] = [];
  const inUse = new Set(
    repo.worktrees.map((worktree) => worktree.branch).filter((branch): branch is string => !!branch)
  );
  for (const branch of repo.branches) {
    const blocked =
      branch.mergedInto.length === 0
        ? 'not-merged'
        : branch.name === repo.currentBranch
          ? 'current-branch'
          : inUse.has(branch.name)
            ? 'used-by-worktree'
            : undefined;
    items.push({
      id: branchItemId(repo.root, branch.name),
      kind: 'branch',
      name: branch.name,
      projectId: project.projectId,
      repoPath: repo.root,
      mergedInto: branch.mergedInto,
      ...(branch.lastActivityAt ? { lastActivityAt: branch.lastActivityAt } : {}),
      ...(blocked ? { blocked } : {}),
    });
  }
  repo.worktrees.forEach((worktree, index) => {
    const resolved = resolvedPaths[index] ?? worktree.path;
    // 只碰会话 worktree 根下的目录，别的地方是用户自己的检出
    if (!roots.some((root) => isUnderRoot(resolved, root))) return;
    // 已经移进回收目录或正在后台删的，不再列
    if (isTrashPath(resolved, roots) || removing(resolved)) return;
    const merged = worktree.branch ? (repo.merged.get(worktree.branch) ?? []) : [];
    const blocked = !worktree.branch
      ? 'detached-head'
      : merged.length === 0
        ? 'not-merged'
        : undefined;
    const lastActivityAt = worktree.branch ? repo.lastActivity.get(worktree.branch) : undefined;
    items.push({
      id: worktreeItemId(resolved),
      kind: 'worktree',
      name: worktree.branch ?? resolved,
      projectId: project.projectId,
      repoPath: repo.root,
      path: resolved,
      ...(merged.length > 0 ? { mergedInto: merged } : {}),
      ...(lastActivityAt ? { lastActivityAt } : {}),
      ...(blocked ? { blocked } : {}),
    });
  });
  return items;
}

/**
 * 扫描清单。每一项都自带判定结果：没合入的、当前分支、被 worktree 占用的都带
 * blocked 原因，cleanup_apply 见到 blocked 直接拒绝，不会走到删除。
 * 仓库并行读、到期限就收；du 只给可清理的 worktree 算，等不完的留在后台。
 */
export async function scanCleanup(
  ports: CleanupPorts,
  options: CleanupScanOptions = {}
): Promise<CleanupScan> {
  const now = ports.now();
  const projects = (await ports.projects()).filter(
    (project) =>
      project.state === 'active' &&
      (project.kind ?? 'local') === 'local' &&
      (!options.projectId || project.projectId === options.projectId)
  );
  const roots = ports.worktreeRoots();
  const deadline = timer(options.deadlineMs ?? CLEANUP_SCAN_DEADLINE_MS);
  // 从扫描开始算的一份：每个仓库各等一份会随项目数叠加
  const pullsBudget = timer(options.pullsBudgetMs ?? CLEANUP_PULLS_BUDGET_MS);
  const items: CleanupItem[] = [];
  const incomplete: string[] = [];
  const warnings: string[] = [];
  let pullsMissing = false;
  try {
    const readProject = async (project: ProjectAuthority) => {
      const repo = await readCleanupRepo(ports, project.canonicalPath, pullsBudget.promise);
      if (!repo) return null;
      const resolved = await Promise.all(
        repo.worktrees.map((worktree) => ports.realpath(worktree.path))
      );
      return {
        repo,
        items: repoItems(project, repo, resolved, roots, (target) =>
          Boolean(ports.removingWorktree?.(target))
        ),
      };
    };
    const read = await mapLimit(
      projects,
      CLEANUP_CONCURRENCY,
      (project) => Promise.race([readProject(project), deadline.promise.then(() => undefined)]),
      deadline.fired
    );
    read.forEach((entry, index) => {
      if (entry === undefined) {
        incomplete.push(projects[index]?.canonicalPath ?? '');
        return;
      }
      if (!entry) return;
      items.push(...entry.items);
      if (entry.repo.pulls !== 'ready') pullsMissing = true;
      if (entry.repo.pulls === 'fetching')
        warnings.push(
          `GitHub merged PRs unavailable for ${entry.repo.root} yet: still being fetched in the background, squash-merged branches show as not-merged for now. Call cleanup_list again in a moment.`
        );
      if (entry.repo.pulls === 'unavailable')
        warnings.push(
          `GitHub merged PRs unavailable for ${entry.repo.root}: gh failed and is retried on the next cleanup_list, squash-merged branches show as not-merged`
        );
    });
  } finally {
    deadline.clear();
    pullsBudget.clear();
  }
  if (incomplete.length > 0)
    warnings.push(
      'Scan hit its time limit: repos in incomplete were skipped this time. Call cleanup_list again in a moment.'
    );
  // 任何秘书正在跑的派发会话还用着的 worktree：不管归谁，都不能清
  await markBusyWorktrees(ports, items);
  const sizeTargets = items.filter((item) => item.kind === 'worktree' && !item.blocked);
  let measured = 0;
  if (options.sizeBudgetMs !== false && sizeTargets.length > 0) {
    const budget = timer(options.sizeBudgetMs ?? CLEANUP_SIZE_BUDGET_MS);
    // 不等的 du 继续在后台跑，生产端口按路径缓存，下次列清单就有
    const sized = mapLimit(sizeTargets, CLEANUP_CONCURRENCY, async (item) => {
      const size = await ports.size(item.path ?? '');
      if (budget.fired()) return;
      measured += 1;
      if (size !== null) item.sizeBytes = size;
    });
    await Promise.race([sized, budget.promise]);
    budget.clear();
  }
  const sizesPending = sizeTargets.length - measured;
  items.push(...(await collectCleanupSessions(ports, projects, now)));
  return { items, incomplete, sizesPending, pullsMissing, warnings };
}

export async function collectCleanupItems(
  ports: CleanupPorts,
  options?: CleanupScanOptions
): Promise<CleanupItem[]> {
  return (await scanCleanup(ports, options)).items;
}

/** 派发出去的会话：目标已完成、已经空闲超过一天，才进清单 */
async function collectCleanupSessions(
  ports: CleanupPorts,
  projects: readonly ProjectAuthority[],
  now: number
): Promise<CleanupItem[]> {
  const visible = new Set(projects.map((project) => project.projectId));
  const file = await ports.dispatchFile();
  const rows = await ports.rows();
  const items: CleanupItem[] = [];
  for (const record of Object.values(file.dispatched)) {
    if (!visible.has(record.projectId)) continue;
    const row = rows[record.conversationId];
    if (!row || row.archived === true) continue;
    // 还有后台任务（含常驻服务）的会话先不收：等遗留处理完再归档
    if (record.lastState !== 'idle' || record.backgroundRunning || record.leftoverTasks) continue;
    if (record.lastResult?.kind !== 'goal-complete') continue;
    const at = record.lastResult.at;
    if (!Number.isFinite(at) || now - at < CLEANUP_IDLE_MS) continue;
    const title = typeof row.title === 'string' && row.title.trim() ? row.title.trim() : '';
    items.push({
      id: sessionItemId(record.conversationId),
      kind: 'session',
      name: title || record.conversationId,
      projectId: record.projectId,
      lastActivityAt: at,
    });
  }
  return items;
}

export type CleanupSelectionResult =
  | { ok: true; items: CleanupItem[] }
  | { ok: false; error: string };

function clipName(name: string): string {
  return name.length > CLEANUP_NAME_MAX ? `${name.slice(0, CLEANUP_NAME_MAX - 1)}…` : name;
}

/** 扫描不完整、占用没算完、gh 不可用这些事实要原样告诉秘书 */
export interface CleanupScanNotes {
  incomplete?: string[];
  sizesPending?: number;
  warnings?: string[];
}

export function cleanupScanNotes(scan: CleanupScan): CleanupScanNotes {
  return {
    ...(scan.incomplete.length > 0 ? { incomplete: scan.incomplete } : {}),
    ...(scan.sizesPending > 0 ? { sizesPending: scan.sizesPending } : {}),
    ...(scan.warnings.length > 0 ? { warnings: scan.warnings } : {}),
  };
}

/**
 * 精简模式：数量摘要 + 每类前几条（只有 id、名字、大小）。
 * 可清理的排在前面，否则前几条全是 blocked，秘书看到的清单一条也用不上。
 */
export function summarizeCleanupItems(
  items: readonly CleanupItem[],
  notes: CleanupScanNotes = {}
): CleanupListSummary {
  const counts: Record<CleanupItemKind, number> = { branch: 0, worktree: 0, session: 0 };
  let cleanable = 0;
  let estimatedBytes = 0;
  for (const item of items) {
    counts[item.kind] += 1;
    if (item.blocked) continue;
    cleanable += 1;
    if (item.sizeBytes) estimatedBytes += item.sizeBytes;
  }
  const ordered = [...items].sort((a, b) => Number(!!a.blocked) - Number(!!b.blocked));
  const picked: CleanupSummaryItem[] = [];
  for (const kind of CLEANUP_ITEM_KINDS) {
    let taken = 0;
    for (const item of ordered) {
      if (taken >= CLEANUP_SUMMARY_PER_KIND) break;
      if (item.kind !== kind) continue;
      taken += 1;
      picked.push({
        id: item.id,
        kind: item.kind,
        name: clipName(item.name),
        ...(item.sizeBytes !== undefined ? { sizeBytes: item.sizeBytes } : {}),
        ...(item.blocked ? { blocked: item.blocked } : {}),
      });
    }
  }
  const summary: CleanupListSummary = {
    mode: 'summary',
    total: items.length,
    counts,
    cleanable,
    estimatedBytes,
    items: picked,
    hint: `Compact view: counts plus the first ${CLEANUP_SUMMARY_PER_KIND} per kind, names only. Pass these ids straight to cleanup_apply; ids with a blocked code are refused. For the full list pass detail: true (${CLEANUP_DETAIL_PAGE_SIZE} per page, add page to turn pages) and kind to filter by branch, worktree or session.`,
    ...notes,
  };
  // 名字已经截断；还超预算就从尾部丢条目：宁可少列几条，也不能让秘书只拿到一份回执
  while (JSON.stringify(summary).length > CLEANUP_SUMMARY_MAX_CHARS && summary.items.length > 0)
    summary.items.pop();
  return summary;
}

function detailPage(
  items: readonly CleanupItem[],
  page: number,
  pageSize: number,
  notes: CleanupScanNotes
): CleanupListDetail {
  const start = (page - 1) * pageSize;
  const slice = items.slice(start, start + pageSize);
  return {
    mode: 'detail',
    total: items.length,
    page,
    pageSize,
    hasMore: start + slice.length < items.length,
    items: slice.map((item) => ({ ...item, name: clipName(item.name) })),
    ...notes,
  };
}

/**
 * detail 模式的一页。每页条数按整份清单的最坏一页定：按页临时缩会
 * 让第 2 页比第 1 页多，翻页就会漏条目。
 */
export function cleanupDetailPage(
  items: readonly CleanupItem[],
  page: number,
  notes: CleanupScanNotes = {}
): CleanupListDetail {
  const pages = (size: number) => Math.max(1, Math.ceil(items.length / size));
  const fits = (size: number): boolean => {
    for (let index = 1; index <= pages(size); index += 1)
      if (
        Buffer.byteLength(JSON.stringify(detailPage(items, index, size, notes))) >
        CLEANUP_DETAIL_MAX_BYTES
      )
        return false;
    return true;
  };
  let pageSize = CLEANUP_DETAIL_PAGE_SIZE;
  while (pageSize > 1 && !fits(pageSize)) pageSize -= 1;
  return detailPage(items, page, pageSize, notes);
}

function positiveInt(value: unknown): number | undefined {
  const n = Math.floor(Number(value));
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

/**
 * 把 id 列表收窄回真实条目：未知 id、带 blocked 的、基线分支一律拒绝并说明。
 * 确认卡与执行都用同一份判定，卡片上看到的就是会发生的。
 * scan 是刚列过的清单快照；执行时 applyCleanup 还会按事实重新校验。
 */
export async function selectCleanupItems(
  ports: CleanupPorts,
  ids: readonly string[],
  scan?: CleanupScan
): Promise<CleanupSelectionResult> {
  if (ids.length === 0)
    return {
      ok: false,
      error:
        'ids is empty: pass the ids from cleanup_list, or all: true to clean everything cleanable',
    };
  if (ids.length > CLEANUP_MAX_ITEMS)
    return { ok: false, error: `too many ids: ${ids.length}, the limit is ${CLEANUP_MAX_ITEMS}` };
  const current = scan ?? (await scanCleanup(ports, { sizeBudgetMs: false }));
  await markBusyWorktrees(ports, current.items);
  const byId = new Map(current.items.map((item) => [item.id, item]));
  const selected: CleanupItem[] = [];
  const unknown: string[] = [];
  const refused: string[] = [];
  for (const id of ids) {
    const item = byId.get(id);
    if (!item) {
      unknown.push(id);
      continue;
    }
    if (item.blocked) {
      refused.push(`${item.name}: ${item.blocked}`);
      continue;
    }
    if (selected.some((entry) => entry.id === item.id)) continue;
    selected.push(item);
  }
  if (unknown.length > 0)
    return {
      ok: false,
      error: `unknown cleanup id: ${unknown.join(', ')}${
        current.incomplete.length > 0
          ? `. The scan did not finish for ${current.incomplete.join(', ')}; try again in a moment.`
          : ''
      }`,
    };
  if (refused.length > 0)
    return {
      ok: false,
      error: `refused, nothing was deleted: ${refused.join('; ')}. A branch is only deleted when it is merged into a base branch (the repository default branch, ${CLEANUP_BASE_BRANCHES.join(' or ')}), is not the current branch, and no worktree uses it.`,
    };
  if (selected.length === 0) return { ok: false, error: 'nothing to clean up' };
  return { ok: true, items: selected };
}

/** all: true 的选择：当前所有可清理项，仍然受 CLEANUP_MAX_ITEMS 约束 */
export async function selectAllCleanupItems(
  ports: CleanupPorts,
  projectId = '',
  scan?: CleanupScan
): Promise<CleanupSelectionResult> {
  const current = scan ?? (await scanCleanup(ports, { sizeBudgetMs: false, projectId }));
  // 复用的扫描快照里没有之后才开始跑的会话：按现在的占用再判一次
  await markBusyWorktrees(ports, current.items);
  const items = current.items.filter(
    (item) => !item.blocked && (!projectId || item.projectId === projectId)
  );
  if (items.length === 0) return { ok: false, error: 'nothing to clean up' };
  if (items.length > CLEANUP_MAX_ITEMS)
    return {
      ok: false,
      error: `too many items to clean at once: ${items.length}, the limit is ${CLEANUP_MAX_ITEMS}. Pass ids from cleanup_list detail: true in batches instead.`,
    };
  return { ok: true, items };
}

export interface CleanupActionReport {
  id: string;
  kind: CleanupItem['kind'];
  name: string;
  action: 'deleted' | 'archived' | 'skipped';
  reason?: string;
  /**
   * worktree 删除后还在后台做的事：free-space 表示登记已清、目录在回收目录里等删；
   * remove 表示跨卷退回 git worktree remove，登记与目录都在后台清
   */
  background?: 'free-space' | 'remove';
  /** 删之前是半删残局（只剩被跟踪文件的删除） */
  halfRemoved?: true;
}

export interface CleanupApplyResult {
  report: CleanupActionReport[];
  deleted: number;
  archived: number;
  skipped: number;
}

/**
 * worktree 能不能删：
 * - clean：没有任何改动；
 * - half-removed：上次删到一半的残局。porcelain 每一行都是 ` D `（被跟踪文件在工作区被删、
 *   暂存区没动），没有修改、新增、暂存、改名，也没有未跟踪的非忽略文件。这些文件的内容都在
 *   HEAD 里，删掉不丢任何东西；
 * - dirty：其余一律不删，哪怕只有一个未跟踪文件。
 * 先确认 target 自己就是 git 顶层：.git 文件被删掉时 git 会往上找到别的仓库，不能拿那份状态判。
 */
export async function worktreeState(
  ports: CleanupPorts,
  target: string
): Promise<'clean' | 'half-removed' | 'dirty'> {
  const top = await gitOut(ports, target, ['rev-parse', '--show-toplevel']);
  if (!top || (await ports.realpath(top)) !== target) return 'dirty';
  const result = await ports.git(target, ['status', '--porcelain=v1', '--untracked-files=normal']);
  if (result.code !== 0) return 'dirty';
  const lines = result.stdout.split('\n').filter((line) => line !== '');
  if (lines.length === 0) return 'clean';
  return lines.every((line) => line.startsWith(' D ')) ? 'half-removed' : 'dirty';
}

/** 每次执行清理都加一，handler 缓存的扫描按它判断是否作废 */
let cleanupEpoch = 0;

/**
 * 真正执行清理。顺序固定：先删 worktree（释放分支），再删分支，最后归档会话。
 * 每一步都重新判定一次：清单是快照，执行时的事实才算数。
 */
export async function applyCleanup(
  ports: CleanupPorts,
  draft: CleanupDraft,
  /** 谁点的确认：审计要能追到那条秘书会话 */
  secretaryConversationId: string | null = null
): Promise<CleanupApplyResult> {
  try {
    return await applyCleanupItems(ports, draft, secretaryConversationId);
  } finally {
    // 删过东西，之前缓存的扫描结果都作废
    cleanupEpoch += 1;
  }
}

async function applyCleanupItems(
  ports: CleanupPorts,
  draft: CleanupDraft,
  secretaryConversationId: string | null
): Promise<CleanupApplyResult> {
  const report: CleanupActionReport[] = [];
  const now = ports.now();
  const record = (entry: CleanupActionReport) => {
    report.push(entry);
    ports.audit({
      at: now,
      secretaryConversationId,
      op: `cleanup_${entry.kind}`,
      targetId: entry.id,
      ok: entry.action !== 'skipped',
      detail: [
        entry.reason ?? entry.action,
        ...(entry.halfRemoved ? ['half-removed'] : []),
        ...(entry.background ? [`background: ${entry.background}`] : []),
      ].join('; '),
    });
  };
  const worktrees = draft.items.filter((item) => item.kind === 'worktree');
  const branches = draft.items.filter((item) => item.kind === 'branch');
  const sessions = draft.items.filter((item) => item.kind === 'session');

  for (const item of worktrees) {
    const target = item.path ?? '';
    const repoPath = item.repoPath ?? '';
    if (!target || !repoPath) {
      record({
        id: item.id,
        kind: 'worktree',
        name: item.name,
        action: 'skipped',
        reason: 'invalid-item',
      });
      continue;
    }
    const root = ports
      .worktreeRoots()
      .find((entry) => isUnderRoot(target, entry) && target !== entry);
    if (!root) {
      record({
        id: item.id,
        kind: 'worktree',
        name: item.name,
        action: 'skipped',
        reason: 'outside-worktree-root',
      });
      continue;
    }
    const state = await worktreeState(ports, target);
    if (state === 'dirty') {
      record({
        id: item.id,
        kind: 'worktree',
        name: item.name,
        action: 'skipped',
        reason: 'uncommitted-changes',
      });
      continue;
    }
    const removed = await ports.removeWorktree(repoPath, target, root);
    if (removed.status === 'failed') {
      record({
        id: item.id,
        kind: 'worktree',
        name: item.name,
        action: 'skipped',
        reason: `remove-failed: ${removed.reason}`,
      });
      continue;
    }
    record({
      id: item.id,
      kind: 'worktree',
      name: item.name,
      action: 'deleted',
      background: removed.status === 'trashed' ? 'free-space' : 'remove',
      ...(state === 'half-removed' ? { halfRemoved: true as const } : {}),
    });
  }

  // worktree 已经删完，这时再读一次仓库就是执行时的事实；删一条分支不影响别的分支的判定，
  // 所以同一个仓库只读一次
  const repoCache = new Map<string, CleanupRepo | null>();
  const repoOf = async (repoPath: string): Promise<CleanupRepo | null> => {
    const cached = repoCache.get(repoPath);
    if (cached !== undefined) return cached;
    const repo = await readCleanupRepo(ports, repoPath);
    repoCache.set(repoPath, repo);
    return repo;
  };
  for (const item of branches) {
    const repoPath = item.repoPath ?? '';
    if (!repoPath) {
      record({
        id: item.id,
        kind: 'branch',
        name: item.name,
        action: 'skipped',
        reason: 'invalid-item',
      });
      continue;
    }
    const repo = await repoOf(repoPath);
    if (!repo) {
      record({
        id: item.id,
        kind: 'branch',
        name: item.name,
        action: 'skipped',
        reason: 'not-a-repo',
      });
      continue;
    }
    const inUse = new Set(
      repo.worktrees
        .map((worktree) => worktree.branch)
        .filter((branch): branch is string => !!branch)
    );
    const merged = repo.merged.get(item.name) ?? [];
    const reason = repo.baseBranches.includes(item.name)
      ? 'base-branch'
      : item.name === repo.currentBranch
        ? 'current-branch'
        : inUse.has(item.name)
          ? 'used-by-worktree'
          : merged.length === 0
            ? 'not-merged'
            : undefined;
    if (reason) {
      record({ id: item.id, kind: 'branch', name: item.name, action: 'skipped', reason });
      continue;
    }
    const deleted = await ports.git(repo.root, ['branch', '-D', item.name]);
    record({
      id: item.id,
      kind: 'branch',
      name: item.name,
      action: deleted.code === 0 ? 'deleted' : 'skipped',
      ...(deleted.code === 0 ? {} : { reason: 'delete-failed' }),
    });
  }

  for (const item of sessions) {
    const conversationId = item.id.slice(`session${SEP}`.length);
    const rows = await ports.rows();
    const row = rows[conversationId];
    if (!row) {
      record({ id: item.id, kind: 'session', name: item.name, action: 'skipped', reason: 'gone' });
      continue;
    }
    if (row.archived === true) {
      record({
        id: item.id,
        kind: 'session',
        name: item.name,
        action: 'skipped',
        reason: 'archived',
      });
      continue;
    }
    // 只归档，不删除：会话正文与 jsonl 都留着
    await ports.archive(conversationId, now, 'cleanup_apply');
    record({ id: item.id, kind: 'session', name: item.name, action: 'archived' });
  }

  return {
    report,
    deleted: report.filter((entry) => entry.action === 'deleted').length,
    archived: report.filter((entry) => entry.action === 'archived').length,
    skipped: report.filter((entry) => entry.action === 'skipped').length,
  };
}

/** 给秘书与卡片看的一句话结果 */
export function cleanupReportText(result: CleanupApplyResult): string {
  const parts = [`deleted ${result.deleted}`];
  const freeing = result.report.filter((entry) => entry.background === 'free-space').length;
  const removing = result.report.filter((entry) => entry.background === 'remove').length;
  if (freeing > 0)
    parts.push(`${freeing} worktree(s) unregistered, disk space being freed in the background`);
  if (removing > 0)
    parts.push(`${removing} worktree(s) being removed in the background (different volume)`);
  if (result.archived > 0) parts.push(`archived ${result.archived}`);
  if (result.skipped > 0) {
    const skipped = result.report
      .filter((entry) => entry.action === 'skipped')
      .map((entry) => `${entry.name} (${entry.reason ?? 'skipped'})`);
    parts.push(`skipped ${result.skipped}: ${skipped.join(', ')}`);
  }
  return parts.join('; ');
}

export interface CleanupHandlerPorts extends CleanupPorts {
  /**
   * 这个秘书的「清理不用确认」是否开着。缺省关：照旧落确认卡。
   * 每次调用现读，设置页改完立即生效，不依赖缓存。
   */
  skipConfirm?(): MaybePromise<boolean>;
  /** 落一条待确认的清理提案；同类同参的卡已经在等就复用，不再叠一张 */
  saveProposal(
    items: CleanupItem[],
    secretaryConversationId: string | null
  ): Promise<SavedProposal>;
}

function parseIds(value: unknown): string[] {
  // 单个字符串也当一条：worker 侧归一化会包成数组，这里再兜一层
  if (typeof value === 'string') return value.trim() ? [value.trim()] : [];
  if (!Array.isArray(value)) return [];
  const ids: string[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string') continue;
    const id = entry.trim();
    if (id && !ids.includes(id)) ids.push(id);
  }
  return ids;
}

export interface CleanupHandlerOptions {
  scanDeadlineMs?: number;
  sizeBudgetMs?: number;
  pullsBudgetMs?: number;
}

export function createSecretaryCleanupHandlers(
  ports: CleanupHandlerPorts,
  options: CleanupHandlerOptions = {}
): {
  cleanup_list: SecretaryOpHandler;
  cleanup_apply: SecretaryOpHandler;
} {
  // 最近一次完整扫描：cleanup_apply 紧跟 cleanup_list 时直接用它，不重扫。
  // 复用只影响确认卡上的清单，真正删除前 applyCleanup 仍按事实重新校验。
  // projectId 是这次扫描的范围，空串表示全部项目：全量扫描能给单个项目复用，反过来不行
  let cached: { at: number; epoch: number; projectId: string; scan: CleanupScan } | null = null;
  const fresh = (needSizes: boolean, projectId: string): CleanupScan | null => {
    if (!cached || cached.epoch !== cleanupEpoch) return null;
    if (cached.projectId && cached.projectId !== projectId) return null;
    if (ports.now() - cached.at > CLEANUP_SCAN_TTL_MS) return null;
    if (cached.scan.incomplete.length > 0) return null;
    if (cached.scan.pullsMissing) return null;
    if (needSizes && cached.scan.sizesPending > 0) return null;
    return cached.scan;
  };
  const scan = async (needSizes: boolean, projectId: string): Promise<CleanupScan> => {
    const reused = fresh(needSizes, projectId);
    if (reused) return reused;
    const epoch = cleanupEpoch;
    const result = await scanCleanup(ports, {
      ...(options.scanDeadlineMs !== undefined ? { deadlineMs: options.scanDeadlineMs } : {}),
      ...(options.pullsBudgetMs !== undefined ? { pullsBudgetMs: options.pullsBudgetMs } : {}),
      sizeBudgetMs: needSizes ? (options.sizeBudgetMs ?? CLEANUP_SIZE_BUDGET_MS) : false,
      projectId,
    });
    cached = { at: ports.now(), epoch, projectId, scan: result };
    return result;
  };
  return {
    async cleanup_list(params, ctx): Promise<SecretaryOpResult> {
      const projectId = typeof params.projectId === 'string' ? params.projectId.trim() : '';
      const kind = typeof params.kind === 'string' ? params.kind.trim() : '';
      if (kind && !(CLEANUP_ITEM_KINDS as readonly string[]).includes(kind))
        return {
          ok: false,
          error: `unknown kind: ${kind}, expected one of ${CLEANUP_ITEM_KINDS.join(', ')}`,
        };
      const detail = params.detail === true;
      const page = positiveInt(params.page) ?? 1;
      const scanned = await scan(true, projectId);
      const items = scanned.items.filter(
        (item) =>
          (!projectId || item.projectId === projectId) &&
          (!kind || item.kind === (kind as CleanupItemKind))
      );
      ports.audit({
        at: ports.now(),
        secretaryConversationId: ctx.secretaryConversationId,
        op: 'cleanup_list',
        ok: true,
        detail: `${items.length} items ${detail ? `page ${page}` : 'summary'}`,
      });
      return {
        ok: true,
        result: detail
          ? cleanupDetailPage(items, page, cleanupScanNotes(scanned))
          : summarizeCleanupItems(items, cleanupScanNotes(scanned)),
      };
    },

    async cleanup_apply(params, ctx): Promise<SecretaryOpResult> {
      // all: true 表示"现在就清理所有可清理项"：id 由 Main 按同一套规则重新取，
      // 秘书不用翻页拼几十个长 id，确认卡照旧拦一道
      const all = params.all === true;
      const projectId = typeof params.projectId === 'string' ? params.projectId.trim() : '';
      const ids = parseIds(params.ids);
      // 空列表与超量不用扫就能拒
      const scanned =
        all || (ids.length > 0 && ids.length <= CLEANUP_MAX_ITEMS)
          ? await scan(false, all ? projectId : '')
          : undefined;
      const selection: CleanupSelectionResult = all
        ? await selectAllCleanupItems(ports, projectId, scanned)
        : await selectCleanupItems(ports, ids, scanned);
      if (!selection.ok) {
        ports.audit({
          at: ports.now(),
          secretaryConversationId: ctx.secretaryConversationId,
          op: 'cleanup_apply',
          ok: false,
          detail: selection.error.slice(0, 200),
        });
        return { ok: false, error: selection.error };
      }
      if (await ports.skipConfirm?.()) {
        // 同一条删除路径：applyCleanup 执行前按事实重新校验，安全限制一个不少
        const applied = await applyCleanup(
          ports,
          { items: selection.items },
          ctx.secretaryConversationId
        );
        ports.audit({
          at: ports.now(),
          secretaryConversationId: ctx.secretaryConversationId,
          op: 'cleanup_apply',
          ok: true,
          detail: `without confirmation: ${cleanupReportText(applied)}`.slice(0, 200),
        });
        return {
          ok: true,
          result: {
            status: 'applied',
            total: applied.report.length,
            deleted: applied.deleted,
            archived: applied.archived,
            skipped: applied.skipped,
            items: applied.report.map((entry) => ({
              id: entry.id,
              kind: entry.kind,
              name: entry.name,
              result: entry.action,
              ...(entry.reason ? { reason: entry.reason } : {}),
              ...(entry.background ? { background: entry.background } : {}),
              ...(entry.halfRemoved ? { halfRemoved: true } : {}),
            })),
            ...(applied.report.some((entry) => entry.background)
              ? {
                  note: 'Deleted worktrees are already gone from git and their paths; free-space means the directory sits in the worktree root .trash and its disk space is freed in the background. remove means it is on another volume and git worktree remove runs in the background.',
                }
              : {}),
          },
        };
      }
      const saved = await ports.saveProposal(selection.items, ctx.secretaryConversationId);
      ports.audit({
        at: ports.now(),
        secretaryConversationId: ctx.secretaryConversationId,
        op: 'cleanup_apply',
        targetId: saved.proposalId,
        ok: true,
        detail: saved.reused ? 'awaiting_confirmation (existing)' : 'awaiting_confirmation',
      });
      return {
        ok: true,
        result: {
          status: 'awaiting_confirmation',
          proposalId: saved.proposalId,
          total: selection.items.length,
          // 清单在确认卡上；这里只回前几条，几十条 id 会把工具结果撑大
          items: selection.items
            .slice(0, CLEANUP_SUMMARY_PER_KIND)
            .map((item) => ({ id: item.id, kind: item.kind, name: item.name })),
          ...(saved.reused ? { reused: true } : {}),
          ...(saved.otherPendingId ? { otherPendingId: saved.otherPendingId } : {}),
          ...(saved.note ? { note: saved.note } : {}),
        },
      };
    },
  };
}

export const runDu = (target: string): Promise<number | null> =>
  new Promise((resolve) => {
    execFile(
      'du',
      ['-sk', target],
      { encoding: 'utf8', timeout: 10_000, maxBuffer: 1024 * 1024, windowsHide: true },
      (error, stdout) => {
        if (error) return resolve(null);
        const kilobytes = Number(stdout.trim().split(/\s+/u)[0]);
        resolve(Number.isFinite(kilobytes) && kilobytes >= 0 ? kilobytes * 1024 : null);
      }
    );
  });

/**
 * 按 key 缓存异步结果：同一个 key 正在算就共用，算完的按 ttl 留着。
 * du 慢，列清单时等不完的在后台继续，下一次直接取。
 */
export function memoizeAsync<T>(
  run: (key: string) => Promise<T>,
  ttlMs: (value: T) => number,
  now: () => number = Date.now
): (key: string) => Promise<T> {
  const done = new Map<string, { until: number; value: T }>();
  const pending = new Map<string, Promise<T>>();
  return (key) => {
    const hit = done.get(key);
    if (hit && now() < hit.until) return Promise.resolve(hit.value);
    const inflight = pending.get(key);
    if (inflight) return inflight;
    const promise = run(key).finally(() => pending.delete(key));
    pending.set(key, promise);
    void promise.then(
      (value) => done.set(key, { until: now() + ttlMs(value), value }),
      () => undefined
    );
    return promise;
  };
}

/** `gh pr list --json headRefOid,baseRefName` 的输出；格式不对返回 null */
export function parseMergedPulls(stdout: string): MergedPull[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  const pulls: MergedPull[] = [];
  for (const entry of parsed as unknown[]) {
    if (!entry || typeof entry !== 'object') continue;
    const { headRefOid, baseRefName } = entry as Record<string, unknown>;
    if (typeof headRefOid === 'string' && headRefOid && typeof baseRefName === 'string')
      pulls.push({ headRefOid, baseRefName });
  }
  return pulls;
}

/** 后台拉一次的上限：首次全量七百多条 PR 要分页拉 6～10 秒 */
const GH_TIMEOUT_MS = 20_000;
const GH_PULL_LIMIT = 1000;
/** 拉到的已合并 PR 这么久内算新鲜，不再问 gh */
export const MERGED_PULLS_TTL_MS = 60_000;
const DAY_MS = 24 * 60 * 60 * 1000;

/** sinceDay（UTC 的 YYYY-MM-DD）给了就只拉那天及以后合并的；失败返回 null */
export type FetchMergedPulls = (
  repoRoot: string,
  sinceDay: string | null
) => Promise<MergedPull[] | null>;

export const runMergedPulls: FetchMergedPulls = (repoRoot, sinceDay) =>
  new Promise((resolve) => {
    execFile(
      'gh',
      [
        'pr',
        'list',
        '--state',
        'merged',
        '--limit',
        String(GH_PULL_LIMIT),
        '--json',
        'headRefOid,baseRefName',
        ...(sinceDay ? ['--search', `merged:>=${sinceDay}`] : []),
      ],
      {
        cwd: repoRoot,
        encoding: 'utf8',
        timeout: GH_TIMEOUT_MS,
        maxBuffer: 8 * 1024 * 1024,
        windowsHide: true,
      },
      (error, stdout) => resolve(error ? null : parseMergedPulls(stdout))
    );
  });

const samePull = (a: MergedPull, b: MergedPull): boolean =>
  a.headRefOid === b.headRefOid && a.baseRefName === b.baseRefName;

/**
 * 已合并 PR 的进程级缓存，stale-while-revalidate：
 * - 新鲜（上次成功同步在 ttl 内）直接给；
 * - 否则起一次刷新（同一仓库同时只有一次），最多等到 wait 落定，等不到先给上一次的好结果；
 * - 失败不缓存，保留上一次的好结果，下一次再试；
 * - 有好结果后按上次同步日期往前一天增量拉（搜索索引有延迟），与缓存合并去重。
 *   已合并的 PR 不会变回未合并，增量只会补新的。
 */
export function createMergedPullsCache(
  fetch: FetchMergedPulls,
  options: { ttlMs?: number; now?: () => number } = {}
): CleanupPorts['mergedPulls'] {
  const ttlMs = options.ttlMs ?? MERGED_PULLS_TTL_MS;
  const now = options.now ?? Date.now;
  const entries = new Map<
    string,
    { pulls: MergedPull[] | null; syncedAt: number; refresh: Promise<void> | null }
  >();
  return async (repoRoot, wait) => {
    const entry = entries.get(repoRoot) ?? { pulls: null, syncedAt: 0, refresh: null };
    entries.set(repoRoot, entry);
    if (entry.pulls && now() - entry.syncedAt < ttlMs)
      return { pulls: entry.pulls, fetching: false };
    if (!entry.refresh) {
      const startedAt = now();
      const since = entry.pulls
        ? new Date(entry.syncedAt - DAY_MS).toISOString().slice(0, 10)
        : null;
      entry.refresh = fetch(repoRoot, since)
        .then(
          (fetched) => {
            if (!fetched) return;
            const known = entry.pulls ?? [];
            entry.pulls = [
              ...known,
              ...fetched.filter((pull) => !known.some((old) => samePull(old, pull))),
            ];
            entry.syncedAt = startedAt;
          },
          () => undefined
        )
        .finally(() => {
          entry.refresh = null;
        });
    }
    await Promise.race([entry.refresh, wait]);
    return { pulls: entry.pulls, fetching: entry.refresh !== null };
  };
}

/** 会话 worktree 根：与 image_view 同一处，加上应用自己托管的 worktree 目录 */
export function defaultCleanupWorktreeRoots(managedRoot?: string, home = homedir()): string[] {
  return [path.join(home, 'project', 'worktree'), ...(managedRoot ? [managedRoot] : [])];
}

/**
 * 生产端口：与派发模块一样用动态 import 取 Main 的既有函数，
 * 避免 cleanup → dispatch → cleanup 的静态环。
 */
export function realCleanupPorts(
  ctx: SecretaryContext,
  /** 降权回合传收窄后的档案；缺省读这个秘书自己的档案 */
  profile: () => MaybePromise<SecretaryProfile | null> = () => new SecretaryStore(ctx.dir).profile()
): CleanupPorts {
  return {
    git: runGit,
    realpath: async (target) => {
      try {
        return await realpath(target);
      } catch {
        return null;
      }
    },
    // 根目录也解析真实路径：worktree 路径是 realpath 过的，两边口径必须一致
    worktreeRoots: () =>
      defaultCleanupWorktreeRoots(path.join(app.getPath('userData'), 'worktrees')).map((root) => {
        try {
          return realpathSync(root);
        } catch {
          return root;
        }
      }),
    size: cachedDu,
    mergedPulls: cachedMergedPulls,
    // 只扫这个秘书看得见的项目：别的秘书的项目与分支不出现在它的清单里
    projects: async () => {
      const all =
        (await import('../../ipc/agent')).getSourceAuthorityRegistry()?.projection().projects ?? [];
      const { visibleProjects } = await import('./readers');
      const current = await profile();
      return current ? visibleProjects(all, current) : all;
    },
    rows: async () => (await import('../../ipc/settings')).readPersistedConversations(),
    dispatchFile: () => new SecretaryStore(ctx.dir).dispatch(),
    busyWorktrees: async () => (await import('./crossSecretary')).runningWorktreePaths(),
    removeWorktree: (repoPath, target, root) => worktreeTrash.retire({ repoPath, target, root }),
    removingWorktree: (target) => worktreeTrash.isRemoving(target),
    archive: async (conversationId, at, via) => {
      const { patchConversationsState } = await import('../../ipc/settings');
      patchConversationsState((state) => {
        const row = state.conversations[conversationId];
        if (!row) return;
        state.conversations[conversationId] = { ...row, archived: true, archivedAt: at };
      });
      const store = new SecretaryStore(ctx.dir);
      const file = store.dispatch();
      const record = file.dispatched[conversationId];
      if (!record) return;
      store.saveDispatch({
        ...file,
        dispatched: {
          ...file.dispatched,
          [conversationId]: { ...record, secretaryArchived: { at, via } },
        },
      });
    },
    unarchive: async (conversationId) => {
      const { patchConversationsState } = await import('../../ipc/settings');
      patchConversationsState((state) => {
        const row = state.conversations[conversationId];
        if (!row) return;
        const { archived: _archived, archivedAt: _archivedAt, ...rest } = row;
        state.conversations[conversationId] = rest;
      });
      const store = new SecretaryStore(ctx.dir);
      const file = store.dispatch();
      const record = file.dispatched[conversationId];
      if (!record) return;
      const { secretaryArchived: _mark, autoArchivedAt: _auto, ...rest } = record;
      store.saveDispatch({
        ...file,
        dispatched: { ...file.dispatched, [conversationId]: rest },
      });
    },
    audit: (entry) => appendAudit(ctx.dir, entry),
    now: () => Date.now(),
  };
}

// 进程级缓存：清单与执行用的端口各建一份，du 与 gh 的结果要共用
const cachedDu = memoizeAsync(runDu, (size) => (size === null ? 60_000 : 10 * 60_000));
const cachedMergedPulls = createMergedPullsCache(runMergedPulls);

export function cleanupHandlersFor(
  ctx: SecretaryContext,
  profile?: () => MaybePromise<SecretaryProfile | null>
): ReturnType<typeof createSecretaryCleanupHandlers> {
  const readProfile = profile ?? (() => new SecretaryStore(ctx.dir).profile());
  return createSecretaryCleanupHandlers({
    ...realCleanupPorts(ctx, profile),
    // 提案落盘在派发模块里：这里动态取，避免 cleanup ↔ dispatch 的静态环
    saveProposal: async (items, secretaryConversationId) => {
      const { saveCleanupProposal, dispatchPortsFor } = await import('./dispatch');
      return saveCleanupProposal(items, secretaryConversationId, dispatchPortsFor(ctx));
    },
    // 读这个秘书自己的档案：设置页改完，下一次清理就按新值走，不用重启
    skipConfirm: async () => (await readProfile())?.cleanupSkipConfirm === true,
  });
}
