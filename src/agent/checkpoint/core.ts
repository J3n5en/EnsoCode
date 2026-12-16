/**
 * 工作树 checkpoint 的纯 git 操作(零 pi 依赖,可独立测试)。
 *
 * Vendored & adapted from pi-rewind v0.5.0 (https://github.com/arpagon/pi-rewind, MIT License,
 * Copyright (c) arpagon; lineage: prateekmedia/checkpoint-pi, nicobailon/pi-rewind-hook).
 * 改动:ref 前缀 refs/enso-checkpoints;checkpoint 关联 session entry(id+时间戳)而非轮序号;
 * 移除 TUI/diff 相关部分。
 */

import { spawn } from 'node:child_process';
import { statSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gitCommand } from '../../shared/gitExecutable';

const ZEROS = '0'.repeat(40);
export const REF_BASE = 'refs/enso-checkpoints';

/** 未跟踪文件纳入快照的大小上限(10 MiB) */
export const MAX_UNTRACKED_FILE_SIZE = 10 * 1024 * 1024;
/** 未跟踪目录纳入快照的文件数上限(达到即整目录跳过) */
export const MAX_UNTRACKED_DIR_FILES = 200;
/** 每会话 checkpoint 上限,超出裁剪最旧的 */
export const DEFAULT_MAX_CHECKPOINTS = 50;

/**
 * 全仓库 checkpoint 上限（跨会话安全阀）。
 * 按会话 50 只管单会话；一个 7 天窗口里几百个会话就能堆出上千个 ref，
 * 而每次启动和每轮裁剪都要把它们列一遍。这里按仓库再兜一层，最旧的先删。
 */
export const MAX_CHECKPOINTS_PER_REPO = 1000;

/**
 * 写进 commit message 的未跟踪路径条数上限。
 *
 * 快照把所有未跟踪路径 JSON 进**每条** message：未跟踪文件多时单条 ref 约 1MB，
 * 上千条 ref 就是几百 MB，是这条 git 输出被撑到 V8 单串上限的体积来源。
 * 超出只记数量（untracked-count）。名单不全不影响还原：快照前的未跟踪文件都在快照树里，
 * read-tree -u 之后它们在 index 中，safeClean 列的 --others 本来就不含它们。
 */
export const MAX_INLINE_UNTRACKED = 1000;

/**
 * 单条 git 命令在内存里保留的 stdout/stderr 上限（字节,两路合计）。
 *
 * git 的输出每个调用方都要整体解析（写树、列 ref、解析 porcelain），所以超限只能整条失败,
 * 不能截断: 截断的 status 会算错树、截断的 safe-clean 名单会误删文件。
 * 不设上限时,`for-each-ref --format=%(contents)` 会把所有 checkpoint 的 commit message 拼成
 * 一个串,而每条 message 都内联完整未跟踪文件列表,累积到 V8 单串上限（约 512M 字符）就在
 * data 监听里抛 RangeError: Invalid string length —— 那是 uncaughtException,整个 worker 直接退出。
 * 取值: 十万级未跟踪文件的 `git status -uall` 也就几 MiB,64 MiB 留足余量,同时远低于把进程打崩的规模。
 */
export const GIT_OUTPUT_MAX_BYTES = 64 * 1024 * 1024;

/** 快照排除的目录名(命中任一路径分量即跳过) */
export const IGNORED_DIR_NAMES = new Set([
  'node_modules',
  '.venv',
  'venv',
  'env',
  '.env',
  'dist',
  'build',
  '.pytest_cache',
  '.mypy_cache',
  '.cache',
  '.tox',
  '__pycache__',
]);

export interface CheckpointData {
  /** 唯一 id,即 ref 名 */
  id: string;
  sessionId: string;
  trigger: 'tool' | 'before-restore';
  /** 触发快照的工具名 */
  toolName?: string;
  /** 本轮 user 消息的 session entry id(还原时精确匹配) */
  entryId?: string;
  /** 该 entry 的时间戳(ms;还原降级匹配用) */
  entryTimestamp?: number;
  /** 快照时的 git 分支(跨分支还原保护) */
  branch: string;
  headSha: string;
  /** 真实 index 的树 sha(还原暂存区用) */
  indexTreeSha: string;
  /** 完整工作树(index + 未跟踪)的树 sha */
  worktreeTreeSha: string;
  timestamp: number;
  /** 快照时已存在的未跟踪文件(safe-clean 保护名单) */
  preexistingUntrackedFiles?: string[];
  /** 快照时的未跟踪文件总数；大于 preexistingUntrackedFiles.length 说明名单被截断 */
  untrackedCount?: number;
  /** message 里的名单被截断(只是元数据;还原靠快照树保护旧文件,不依赖名单完整) */
  untrackedTruncated?: boolean;
  skippedLargeFiles?: string[];
  skippedLargeDirs?: string[];
}

/** git 命令选项:env 只传覆盖项(实现方自行叠加基础环境) */
export interface GitRunOptions {
  env?: Record<string, string>;
  input?: string;
}

/**
 * checkpoint 的宿主执行面:本地会话落到本机 FS/git,远程会话落到 ssh。
 * core 的快照/还原逻辑本身几乎纯 git,只需这五个原语即可整体远程化。
 */
export interface CheckpointHost {
  git(cmd: string, cwd: string, opts?: GitRunOptions): Promise<string>;
  /** 未跟踪路径批量 stat(目录/文件/不存在 + 文件大小),远程一次往返搞定 */
  statBatch(
    root: string,
    paths: string[]
  ): Promise<Map<string, { kind: 'file' | 'dir' | 'missing'; size: number }>>;
  /** 临时目录(临时 GIT_INDEX_FILE 用),在 git 执行的同一侧创建 */
  mkdtemp(): Promise<string>;
  rmrf(path: string): Promise<void>;
  /** 路径拼接:远程恒为 posix */
  join(...parts: string[]): string;
}

function gitOutputTooLargeError(args: string[], bytes: number): Error {
  const limitMiB = Math.round(GIT_OUTPUT_MAX_BYTES / 1024 ** 2);
  return new Error(
    `git ${args[0] ?? ''} produced more than ${limitMiB} MiB of output (${bytes} bytes read); ` +
      'refusing to buffer it in one string, which is how the worker used to crash'
  );
}

/** 经 spawn 跑 git(无 shell 注入),cmd 按引号感知拆参 */
export function git(cmd: string, cwd: string, opts: GitRunOptions = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    const args = parseArgs(cmd);
    // 不直接 spawn('git')：没装命令行工具的 Mac 上那是会弹安装窗的 /usr/bin/git 占位程序
    const proc = spawn(gitCommand(), args, {
      cwd,
      env: opts.env ? { ...process.env, ...opts.env } : undefined,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    // 按字节收块、close 时一次解码:逐块转字符串会把跨块的多字节字符拆坏
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let seenBytes = 0;
    let settled = false;
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      // 超限是主动放弃: 先杀掉 git,别让它继续往没人再读的管道里写
      proc.kill('SIGKILL');
      reject(error);
    };
    const collect = (stream: 'stdout' | 'stderr') => (chunk: Buffer) => {
      if (settled) return;
      seenBytes += chunk.length;
      if (seenBytes > GIT_OUTPUT_MAX_BYTES) {
        fail(gitOutputTooLargeError(args, seenBytes));
        return;
      }
      (stream === 'stdout' ? stdout : stderr).push(chunk);
    };
    proc.stdout.on('data', collect('stdout'));
    proc.stderr.on('data', collect('stderr'));
    proc.on('close', (code) => {
      if (settled) return;
      settled = true;
      if (code === 0) resolve(Buffer.concat(stdout).toString('utf8').trim());
      else
        reject(
          new Error(
            Buffer.concat(stderr).toString('utf8') || `git ${args[0]} failed (code ${code})`
          )
        );
    });
    proc.on('error', fail);
    if (opts.input && proc.stdin) {
      proc.stdin.write(opts.input);
      proc.stdin.end();
    } else {
      proc.stdin?.end();
    }
  });
}

export const localCheckpointHost: CheckpointHost = {
  git,
  async statBatch(root, paths) {
    const map = new Map<string, { kind: 'file' | 'dir' | 'missing'; size: number }>();
    for (const p of paths) {
      try {
        const st = statSync(join(root, p));
        map.set(p, {
          kind: st.isDirectory() ? 'dir' : 'file',
          size: st.isFile() ? st.size : 0,
        });
      } catch {
        map.set(p, { kind: 'missing', size: 0 });
      }
    }
    return map;
  },
  mkdtemp: () => mkdtemp(join(tmpdir(), 'enso-checkpoint-')),
  rmrf: (path) => rm(path, { recursive: true, force: true }).catch(() => {}),
  join,
};

export function parseArgs(cmd: string): string[] {
  const args: string[] = [];
  let cur = '';
  let sq = false;
  let dq = false;
  for (const c of cmd) {
    if (c === "'" && !dq) sq = !sq;
    else if (c === '"' && !sq) dq = !dq;
    else if (c === ' ' && !sq && !dq) {
      if (cur) {
        args.push(cur);
        cur = '';
      }
    } else cur += c;
  }
  if (cur) args.push(cur);
  return args;
}

/**
 * 把路径包成 parseArgs 能原样还原的单个参数(本地/远程 host 都经 parseArgs 拆参,
 * 接口只收字符串):单引号内一律按字面,单引号本身用 "'" 拼接,含空格、双引号、非 ASCII 都安全
 */
function quoteArg(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

/** 传给 git 的是真实文件名而非模式:不设的话 [id].tsx、*.log 会被当通配多匹配 */
const LITERAL_PATHSPECS = { GIT_LITERAL_PATHSPECS: '1' };

export const getRepoRoot = (
  cwd: string,
  host: CheckpointHost = localCheckpointHost
): Promise<string> => host.git('rev-parse --show-toplevel', cwd);

/** 任一路径分量命中排除目录名即忽略 */
export function shouldIgnoreForSnapshot(path: string): boolean {
  return path.split(/[/\\]/).some((c) => IGNORED_DIR_NAMES.has(c));
}

function normalizeGitPath(p: string): string {
  let n = p.replace(/\\/g, '/');
  if (n.startsWith('./')) n = n.slice(2);
  return n.replace(/\/$/, '');
}

function isPathWithin(path: string, dir: string): boolean {
  if (!dir || dir === '.') return true;
  if (path === dir) return true;
  const prefix = dir.endsWith('/') ? dir : `${dir}/`;
  return path.startsWith(prefix);
}

function isPathWithinAny(path: string, dirs: Set<string>): boolean {
  for (const d of dirs) if (isPathWithin(path, d)) return true;
  return false;
}

interface StatusSnapshot {
  trackedPaths: string[];
  untrackedFiles: string[];
  untrackedFilesForIndex: string[];
  untrackedDirs: string[];
  skippedLargeFiles: string[];
}

async function captureStatusSnapshot(root: string, host: CheckpointHost): Promise<StatusSnapshot> {
  const snap: StatusSnapshot = {
    trackedPaths: [],
    untrackedFiles: [],
    untrackedFilesForIndex: [],
    untrackedDirs: [],
    skippedLargeFiles: [],
  };
  // 失败必须上抛:当成空输出会把快照记成「工作树干净」,回退时抹掉未提交改动、删光未跟踪文件
  const output = await host.git('status --porcelain=2 -z --untracked-files=all', root);
  if (!output) return snap;

  const entries = output.split('\0').filter(Boolean);
  // 第一遍先收集未跟踪路径,批量 stat 一次往返(远程会话逐个 stat 会被 RTT 拖死)
  const untrackedRaws: string[] = [];
  {
    let expectRenameScan = false;
    for (const entry of entries) {
      if (expectRenameScan) {
        expectRenameScan = false;
        continue;
      }
      const tag = entry[0];
      if (tag === '2') expectRenameScan = true;
      if (tag !== '?' && tag !== '!') continue;
      const sp = entry.indexOf(' ');
      if (sp === -1) continue;
      const raw = normalizeGitPath(entry.slice(sp + 1));
      if (raw && !shouldIgnoreForSnapshot(raw)) untrackedRaws.push(raw);
    }
  }
  const stats = await host.statBatch(root, untrackedRaws);

  let expectRename = false;
  for (const entry of entries) {
    if (expectRename) {
      const n = normalizeGitPath(entry);
      if (n) snap.trackedPaths.push(n);
      expectRename = false;
      continue;
    }
    const tag = entry[0];
    if (tag === '?' || tag === '!') {
      const sp = entry.indexOf(' ');
      if (sp === -1) continue;
      const raw = normalizeGitPath(entry.slice(sp + 1));
      if (!raw || shouldIgnoreForSnapshot(raw)) continue;
      const st = stats.get(raw);
      if (st?.kind === 'dir') {
        snap.untrackedDirs.push(raw);
        continue;
      }
      snap.untrackedFiles.push(raw);
      const large = st?.kind === 'file' ? st.size > MAX_UNTRACKED_FILE_SIZE : false;
      if (large) snap.skippedLargeFiles.push(raw);
      else snap.untrackedFilesForIndex.push(raw);
    } else if (tag === '1') {
      const p = extractField(entry, 8);
      if (p) snap.trackedPaths.push(normalizeGitPath(p));
    } else if (tag === '2') {
      const p = extractField(entry, 9);
      if (p) snap.trackedPaths.push(normalizeGitPath(p));
      expectRename = true;
    } else if (tag === 'u') {
      const p = extractField(entry, 10);
      if (p) snap.trackedPaths.push(normalizeGitPath(p));
    }
  }
  return snap;
}

function extractField(record: string, n: number): string | null {
  let spaces = 0;
  for (let i = 0; i < record.length; i++) {
    if (record[i] === ' ' && ++spaces === n) {
      const p = record.slice(i + 1);
      return p.length > 0 ? p : null;
    }
  }
  return null;
}

/** 找出未跟踪文件数达到阈值的目录(整目录跳过) */
function detectLargeDirs(files: string[], dirs: string[], threshold: number): string[] {
  if (threshold <= 0 || files.length === 0) return [];
  const counts = new Map<string, number>();
  const sortedDirs = [...dirs].sort((a, b) => {
    const da = a.split('/').length;
    const db = b.split('/').length;
    return da !== db ? db - da : a.localeCompare(b);
  });
  for (const f of files) {
    let bucket: string | null = null;
    for (const d of sortedDirs) {
      if (isPathWithin(f, d)) {
        bucket = d;
        break;
      }
    }
    if (!bucket) {
      const parts = f.split('/');
      bucket = parts.length > 1 ? parts.slice(0, -1).join('/') : '.';
    }
    counts.set(bucket, (counts.get(bucket) || 0) + 1);
  }
  return [...counts.entries()]
    .filter(([k, v]) => v >= threshold && k !== '.')
    .sort((a, b) => b[1] - a[1])
    .map(([k]) => k);
}

async function getFilesToAdd(
  root: string,
  host: CheckpointHost
): Promise<{
  filtered: string[];
  allUntracked: string[];
  skippedLargeFiles: string[];
  skippedLargeDirs: string[];
}> {
  const status = await captureStatusSnapshot(root, host);
  const largeDirs = detectLargeDirs(
    status.untrackedFiles,
    status.untrackedDirs,
    MAX_UNTRACKED_DIR_FILES
  );
  const largeDirsSet = new Set(largeDirs);
  const untrackedForIndex = status.untrackedFilesForIndex.filter(
    (p) => !isPathWithinAny(p, largeDirsSet)
  );
  const skippedLargeFiles = status.skippedLargeFiles.filter(
    (p) => !isPathWithinAny(p, largeDirsSet)
  );
  const all = new Set<string>();
  for (const p of status.trackedPaths) all.add(p);
  for (const p of untrackedForIndex) all.add(p);
  return {
    filtered: [...all],
    allUntracked: status.untrackedFiles,
    skippedLargeFiles,
    skippedLargeDirs: largeDirs,
  };
}

export interface CreateCheckpointOpts {
  root: string;
  id: string;
  sessionId: string;
  trigger: CheckpointData['trigger'];
  toolName?: string;
  entryId?: string;
  entryTimestamp?: number;
}

/**
 * 把 HEAD + index + 工作树快照进一个 git ref(commit-tree,不动 HEAD/index/分支)。
 * 元数据存 commit message,重启后可从 ref 复原。
 */
export async function createCheckpoint(
  opts: CreateCheckpointOpts,
  host: CheckpointHost = localCheckpointHost
): Promise<CheckpointData> {
  const { root, id, sessionId, trigger, toolName, entryId, entryTimestamp } = opts;
  const timestamp = Date.now();
  const iso = new Date(timestamp).toISOString();

  const headSha = await host.git('rev-parse HEAD', root).catch(() => ZEROS);
  const branch = await host.git('rev-parse --abbrev-ref HEAD', root).catch(() => 'unknown');
  const indexTreeSha = await host.git('write-tree', root);

  const tmpDir = await host.mkdtemp();
  const tmpIndex = host.join(tmpDir, 'index');
  try {
    const tmpEnv = { GIT_INDEX_FILE: tmpIndex };
    const { filtered, allUntracked, skippedLargeFiles, skippedLargeDirs } = await getFilesToAdd(
      root,
      host
    );
    const largeDirsSet = new Set(skippedLargeDirs);
    const largeFilesSet = new Set(skippedLargeFiles);
    const preexistingUntrackedFiles = allUntracked.filter((f) => {
      if (shouldIgnoreForSnapshot(f)) return false;
      if (largeFilesSet.has(f)) return false;
      if (isPathWithinAny(f, largeDirsSet)) return false;
      return true;
    });
    const untrackedCount = preexistingUntrackedFiles.length;
    // message 只留摘要:全量名单会让每条 ref 长到 MB 级,叠加到上千条就是几百 MB
    const inlineUntracked =
      untrackedCount > MAX_INLINE_UNTRACKED
        ? preexistingUntrackedFiles.slice(0, MAX_INLINE_UNTRACKED)
        : preexistingUntrackedFiles;

    // 临时 index 以 HEAD 为底,叠加改动与未跟踪文件后 write-tree
    if (headSha !== ZEROS) {
      await host.git(`read-tree ${headSha}`, root, { env: tmpEnv });
    }
    const BATCH = 100;
    for (let i = 0; i < filtered.length; i += BATCH) {
      const paths = filtered
        .slice(i, i + BATCH)
        .map(quoteArg)
        .join(' ');
      await host.git(`add --all -- ${paths}`, root, {
        env: { ...tmpEnv, ...LITERAL_PATHSPECS },
      });
    }
    const worktreeTreeSha = await host.git('write-tree', root, { env: tmpEnv });

    const msg = [
      `enso-checkpoint:${id}`,
      `sessionId ${sessionId}`,
      `trigger ${trigger}`,
      toolName ? `toolName ${toolName}` : null,
      entryId ? `entryId ${entryId}` : null,
      entryTimestamp ? `entryTimestamp ${entryTimestamp}` : null,
      `branch ${branch}`,
      `head ${headSha}`,
      `index-tree ${indexTreeSha}`,
      `worktree-tree ${worktreeTreeSha}`,
      `created ${iso}`,
      `untracked ${JSON.stringify(inlineUntracked)}`,
      `untracked-count ${untrackedCount}`,
      `largeFiles ${JSON.stringify(skippedLargeFiles)}`,
      `largeDirs ${JSON.stringify(skippedLargeDirs)}`,
    ]
      .filter(Boolean)
      .join('\n');

    const commitEnv = {
      GIT_AUTHOR_NAME: 'enso-code',
      GIT_AUTHOR_EMAIL: 'checkpoint@enso',
      GIT_AUTHOR_DATE: iso,
      GIT_COMMITTER_NAME: 'enso-code',
      GIT_COMMITTER_EMAIL: 'checkpoint@enso',
      GIT_COMMITTER_DATE: iso,
    };
    const commitSha = await host.git(`commit-tree ${worktreeTreeSha}`, root, {
      input: msg,
      env: commitEnv,
    });
    await host.git(`update-ref ${REF_BASE}/${id} ${commitSha}`, root);

    return {
      id,
      sessionId,
      trigger,
      toolName,
      entryId,
      entryTimestamp,
      branch,
      headSha,
      indexTreeSha,
      worktreeTreeSha,
      timestamp,
      preexistingUntrackedFiles,
      ...(untrackedCount > MAX_INLINE_UNTRACKED
        ? { untrackedCount, untrackedTruncated: true as const }
        : {}),
      skippedLargeFiles: skippedLargeFiles.length > 0 ? skippedLargeFiles : undefined,
      skippedLargeDirs: skippedLargeDirs.length > 0 ? skippedLargeDirs : undefined,
    };
  } finally {
    await host.rmrf(tmpDir).catch(() => {});
  }
}

/**
 * 把工作树 + index 还原到 checkpoint。只清理快照后新出现的未跟踪文件,
 * 快照前已有的未跟踪文件、被过滤的大文件/目录一律保留。
 */
export async function restoreCheckpoint(
  root: string,
  cp: CheckpointData,
  host: CheckpointHost = localCheckpointHost
): Promise<void> {
  // 跨 git 分支还原会用旧分支内容覆盖当前分支,直接拒绝
  if (cp.branch) {
    const currentBranch = await host
      .git('rev-parse --abbrev-ref HEAD', root)
      .catch(() => 'unknown');
    if (currentBranch !== cp.branch) {
      throw new Error(
        `checkpoint was created on git branch "${cp.branch}" but current is "${currentBranch}"`
      );
    }
  }
  if (cp.headSha !== ZEROS) {
    await host.git(`reset --hard ${cp.headSha}`, root);
  }
  await host.git(`read-tree --reset -u ${cp.worktreeTreeSha}`, root);
  await safeClean(
    root,
    cp.preexistingUntrackedFiles || [],
    cp.skippedLargeFiles || [],
    cp.skippedLargeDirs || [],
    host
  );
  // 恢复暂存区状态,不再动文件
  await host.git(`read-tree --reset ${cp.indexTreeSha}`, root);
}

async function safeClean(
  root: string,
  preexisting: string[],
  skippedFiles: string[],
  skippedDirs: string[],
  host: CheckpointHost
): Promise<void> {
  // -z 输出原始路径:默认会把非 ASCII、含引号的路径转义成 "\350…",对不上保护名单也匹配不到文件
  const output = await host.git('ls-files -z --others --exclude-standard', root).catch(() => '');
  const current = output.split('\0').filter(Boolean);
  if (current.length === 0) return;
  const preSet = new Set(preexisting);
  const sfSet = new Set(skippedFiles);
  const sdSet = new Set(skippedDirs);
  const toRemove = current.filter((f) => {
    if (preSet.has(f)) return false;
    if (shouldIgnoreForSnapshot(f)) return false;
    if (sfSet.has(f)) return false;
    if (isPathWithinAny(f, sdSet)) return false;
    return true;
  });
  const BATCH = 100;
  for (let i = 0; i < toRemove.length; i += BATCH) {
    const paths = toRemove
      .slice(i, i + BATCH)
      .map(quoteArg)
      .join(' ');
    await host.git(`clean -f -- ${paths}`, root, { env: LITERAL_PATHSPECS }).catch(() => {});
  }
}

/** 从 ref 复原 checkpoint 元数据 */
export async function loadCheckpointFromRef(
  root: string,
  refName: string,
  host: CheckpointHost = localCheckpointHost
): Promise<CheckpointData | null> {
  try {
    const commitSha = await host.git(`rev-parse --verify ${REF_BASE}/${refName}`, root);
    const msg = await host.git(`cat-file commit ${commitSha}`, root);
    return parseCheckpointMessage(refName, msg);
  } catch {
    return null;
  }
}

function parseCheckpointMessage(refName: string, msg: string): CheckpointData | null {
  const get = (key: string) => msg.match(new RegExp(`^${key} (.+)$`, 'm'))?.[1]?.trim();
  const sid = get('sessionId');
  const head = get('head');
  const idx = get('index-tree');
  const wt = get('worktree-tree');
  if (!sid || !head || !idx || !wt) return null;
  const parseJson = (key: string): string[] | undefined => {
    const raw = get(key);
    if (!raw) return undefined;
    try {
      const arr = JSON.parse(raw) as string[];
      return arr.length > 0 ? arr : undefined;
    } catch {
      return undefined;
    }
  };
  const created = get('created');
  const entryTs = get('entryTimestamp');
  const untracked = parseJson('untracked');
  const untrackedCount = Number(get('untracked-count'));
  const countKnown = Number.isFinite(untrackedCount) && untrackedCount >= 0;
  return {
    id: refName,
    sessionId: sid,
    trigger: get('trigger') === 'before-restore' ? 'before-restore' : 'tool',
    toolName: get('toolName'),
    entryId: get('entryId'),
    entryTimestamp: entryTs ? Number(entryTs) : undefined,
    branch: get('branch') || 'unknown',
    headSha: head,
    indexTreeSha: idx,
    worktreeTreeSha: wt,
    timestamp: created ? new Date(created).getTime() : 0,
    preexistingUntrackedFiles: untracked,
    ...(countKnown && untrackedCount > 0 ? { untrackedCount } : {}),
    ...(countKnown && untrackedCount > (untracked?.length ?? 0)
      ? { untrackedTruncated: true as const }
      : {}),
    skippedLargeFiles: parseJson('largeFiles'),
    skippedLargeDirs: parseJson('largeDirs'),
  };
}

export async function listCheckpointRefs(
  root: string,
  host: CheckpointHost = localCheckpointHost
): Promise<string[]> {
  try {
    const prefix = `${REF_BASE}/`;
    const out = await host.git(`for-each-ref --format=%(refname) ${prefix}`, root);
    return out
      .split('\n')
      .filter(Boolean)
      .map((r) => r.replace(prefix, ''));
  } catch {
    return [];
  }
}

/** 只靠 ref 名就能得到的 checkpoint 摘要（trigger / sessionId / 创建时刻） */
export interface CheckpointSummary {
  id: string;
  sessionId: string;
  trigger: 'tool' | 'before-restore';
  timestamp: number;
}

const REF_NAME = /^(tool|before-restore)-(.+)-(\d+)$/;

/**
 * 从 ref 名还原摘要: 名字形如 `<trigger>-<sessionId>-<Date.now()>`。
 * 建名与建 message 用的是同一个 timestamp，所以这里的时间与 message 里的 created 一致。
 * 解析不出来的名字返回 null —— 调用方据此跳过，绝不猜测该删不该删。
 */
export function parseCheckpointRefName(id: string): CheckpointSummary | null {
  const match = REF_NAME.exec(id);
  if (!match) return null;
  const [, trigger, sessionId, stamp] = match;
  if (!sessionId) return null;
  return {
    id,
    sessionId,
    trigger: trigger === 'before-restore' ? 'before-restore' : 'tool',
    timestamp: Number(stamp),
  };
}

/**
 * 列 checkpoint 摘要：ref 名 + committer date，绝不取 commit message。
 * 裁剪 / 过期清理只要 trigger、sessionId、时间戳 —— 而 message 里内联着完整未跟踪文件列表，
 * 把所有 message 一起取回正是撞上 V8 单串上限、拖垮整个 worker 的那条路径。
 * 时间以 committer date 为准（快照时与 id 用同一个时刻写入），名字里的后缀只是兜底。
 */
export async function listCheckpointSummaries(
  root: string,
  sessionId?: string,
  host: CheckpointHost = localCheckpointHost
): Promise<CheckpointSummary[]> {
  let raw: string;
  try {
    raw = await host.git(
      `for-each-ref --format=%(refname)%00%(committerdate:unix)%00 ${REF_BASE}/`,
      root
    );
  } catch {
    return [];
  }
  const summaries: CheckpointSummary[] = [];
  const parts = raw.split('\0');
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const ref = parts[i]?.trim();
    if (!ref) continue;
    const summary = parseCheckpointRefName(ref.replace(`${REF_BASE}/`, ''));
    if (!summary) continue;
    if (sessionId !== undefined && summary.sessionId !== sessionId) continue;
    const seconds = Number(parts[i + 1]?.trim());
    summaries.push(
      Number.isFinite(seconds) && seconds > 0 ? { ...summary, timestamp: seconds * 1000 } : summary
    );
  }
  return summaries;
}

export async function loadAllCheckpoints(
  root: string,
  sessionId?: string,
  host: CheckpointHost = localCheckpointHost
): Promise<CheckpointData[]> {
  const prefix = `${REF_BASE}/`;
  const patterns = sessionId
    ? [`${prefix}tool-${sessionId}-*`, `${prefix}before-restore-${sessionId}-*`]
    : [prefix];
  // 失败上抛:没有匹配的 ref 时 for-each-ref 照样成功;吞成 [] 会让还原误报「无需还原」
  const out = await host.git(
    `for-each-ref --format=%(refname)%00%(contents)%00 ${patterns.join(' ')}`,
    root
  );
  const parts = out.split('\0');
  const results: CheckpointData[] = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const ref = parts[i]?.trim();
    const msg = parts[i + 1];
    if (!ref) continue;
    const cp = parseCheckpointMessage(ref.replace(prefix, ''), msg);
    if (cp && (!sessionId || cp.sessionId === sessionId)) results.push(cp);
  }
  return results;
}

export async function deleteCheckpoint(
  root: string,
  id: string,
  host: CheckpointHost = localCheckpointHost
): Promise<void> {
  await host.git(`update-ref -d ${REF_BASE}/${id}`, root).catch(() => {});
}

/** 裁剪某会话最旧的 checkpoint,保留至多 max 个;before-restore 安全快照不裁 */
export async function pruneCheckpoints(
  root: string,
  sessionId: string,
  max: number = DEFAULT_MAX_CHECKPOINTS,
  host: CheckpointHost = localCheckpointHost
): Promise<number> {
  const all = await listCheckpointSummaries(root, sessionId, host);
  all.sort((a, b) => a.timestamp - b.timestamp);
  const prunable = all.filter((cp) => cp.trigger !== 'before-restore');
  if (prunable.length <= max) return 0;
  const toDelete = prunable.slice(0, prunable.length - max);
  for (const cp of toDelete) {
    await deleteCheckpoint(root, cp.id, host);
  }
  return toDelete.length;
}

/**
 * 全仓库安全阀：ref 总数超过 max 时删最旧的。
 * 与按会话裁剪一样只靠 ref 名 + committerdate —— 必须能在「内容大到读不动」时也删得掉，
 * 否则旧 ref 永远清不掉，每次启动都重演同一个超限。
 * before-restore 安全快照不动。
 */
export async function pruneRepositoryCheckpoints(
  root: string,
  max: number = MAX_CHECKPOINTS_PER_REPO,
  host: CheckpointHost = localCheckpointHost
): Promise<number> {
  const all = await listCheckpointSummaries(root, undefined, host);
  if (all.length <= max) return 0;
  all.sort((a, b) => a.timestamp - b.timestamp);
  const prunable = all.filter((cp) => cp.trigger !== 'before-restore');
  const overflow = Math.min(all.length - max, prunable.length);
  if (overflow <= 0) return 0;
  const toDelete = prunable.slice(0, overflow);
  for (const cp of toDelete) {
    await deleteCheckpoint(root, cp.id, host);
  }
  return toDelete.length;
}

/** 清理过期 checkpoint(spawn 时调用)。
 *  不能按「非当前会话」清:同一 repo 下多个会话并存,互相 spawn 会把对方的快照全抹掉 */
export async function pruneStaleCheckpoints(
  root: string,
  maxAgeMs: number = 7 * 24 * 60 * 60 * 1000,
  host: CheckpointHost = localCheckpointHost
): Promise<number> {
  const all = await listCheckpointSummaries(root, undefined, host);
  const cutoff = Date.now() - maxAgeMs;
  let deleted = 0;
  for (const cp of all) {
    if (cp.timestamp >= cutoff) continue;
    await deleteCheckpoint(root, cp.id, host);
    deleted++;
  }
  return deleted;
}
