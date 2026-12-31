import { spawn } from 'node:child_process';
import { realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { app, clipboard, type IpcInvokeEvent, ipcMain, shell } from '@platform';
import { isExternalFileOpenBlocked } from '@shared/fileOpening';
import { sniffImageMime } from '@shared/imageSniff';
import { PREVIEW_IMAGE_MAX_BYTES, previewImageMime } from '@shared/markdownPreviewImage';
import { resolveSshTarget } from '@shared/ssh';
import type {
  FilesAbsResult,
  FilesFetchRemoteImageResult,
  FilesListResult,
  FilesMutateResult,
  FilesOpenResult,
  FilesReadImageResult,
  FilesReadRelResult,
  FilesResolveLinksResult,
  FilesTreeWatchEvent,
  FilesWatchEvent,
  FilesWatchResult,
  FilesWriteResult,
} from '@shared/types';
import { IPC_CHANNELS } from '@shared/types/ipc';
import { parseWorkspaceFileSearchRequest } from '@shared/workspaceFileSearch';
import { createSshExecutor } from '../../agent/ssh/executor';
import { readBotSessionMessages } from '../services/bots/sessionMessages';
import { resolveLocalCwdForBrowser } from '../services/browserFileRoot';
import { fileDesktop } from '../services/desktopHooks';
import { resolveExternalRevealTarget, sessionWrittenFiles } from '../services/externalFileReveal';
import {
  assertEntryName,
  createLocalDir,
  createLocalFile,
  EDITOR_MAX_BYTES,
  IGNORED_DIR_NAMES,
  isHiddenTreeDirRel,
  joinUnderCwd,
  listLocalDirWithIgnored,
  RefCountWatchers,
  readLocalFile,
  readLocalImage,
  removeLocal,
  renameLocal,
  resolveLocalUnderCwd,
  watchLocalFile,
  watchLocalTreeDirs,
  writeLocalFile,
} from '../services/filesWorkspace';
import { writeFileToClipboard } from '../services/filesWorkspaceClipboard';
import { fetchRemoteImageDataUrl, REMOTE_IMAGE_MAX_BYTES } from '../services/remoteImageFetch';
import { getSshConnectionStore, sshExecOptionsFromSecret } from '../services/sshConnectionStore';
import {
  openLocalWorkspaceFile,
  openLocalWorkspaceFileContext,
} from '../services/workspaceFileOpening';
import { searchWorkspaceFiles } from '../services/workspaceFileSearch';
import { resolveWorkspaceLinks } from '../services/workspaceLinkResolve';
import { collectLinkRoots } from '../services/workspaceLinkRoots';
import { getSourceAuthorityRegistry } from './agent';
import {
  readContextMenuOpen,
  readFileOpenRules,
  readFilesShowHiddenEntries,
  readLocale,
  readSshTimeoutSeconds,
} from './settings';
import { getWorktreeRegistry, sessionWorktreeBusy } from './worktree';

const watches = new RefCountWatchers();
const treeWatches = new Map<string, { stop: () => void; signature: string }>();
const hookedSenders = new Set<number>();
const sshPollHashes = new Map<string, string>();
/**
 * SSH 监听要先等一次远端路径校验（ssh 往返）才 acquire。这期间到达的 stop 没有引用可释放，
 * 改为作废一个在途请求；否则校验通过后建立的轮询再也没人释放。
 */
const pendingSshWatches = new Map<string, Set<{ cancelled: boolean }>>();
/** 每个窗口 × 会话正在跑的工作区搜索，新搜索到来时用它取消上一个 */
const workspaceSearches = new Map<string, AbortController>();

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function parseRequest(
  request: unknown
): { conversationId: string; projectId: string; rel: string } | null {
  if (!request || typeof request !== 'object' || Array.isArray(request)) return null;
  const conversationId = (request as { conversationId?: unknown }).conversationId;
  const projectId = (request as { projectId?: unknown }).projectId;
  const rel = (request as { rel?: unknown }).rel;
  if (!isNonEmptyString(conversationId) || !isNonEmptyString(projectId)) return null;
  if (rel !== undefined && typeof rel !== 'string') return null;
  const registry = getSourceAuthorityRegistry();
  const conversation = registry?.conversation(conversationId);
  if (
    !conversation ||
    conversation.lifecycle === 'ended' ||
    conversation.projectId !== projectId ||
    registry?.project(projectId)?.state !== 'active'
  )
    return null;
  return { conversationId, projectId, rel: typeof rel === 'string' ? rel : '' };
}

function requestName(request: unknown): string | null {
  if (!request || typeof request !== 'object') return null;
  const name = (request as { name?: unknown }).name;
  return typeof name === 'string' ? name : null;
}

function parsePosition(request: unknown): { line?: number; column?: number } | null {
  if (!request || typeof request !== 'object') return null;
  const { line, column } = request as { line?: unknown; column?: unknown };
  const valid = (value: unknown) =>
    value === undefined ||
    (typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= 10_000_000);
  if (!valid(line) || !valid(column)) return null;
  return {
    ...(typeof line === 'number' ? { line } : {}),
    ...(typeof column === 'number' ? { column } : {}),
  };
}

function requestUrl(request: unknown): string | null {
  if (!request || typeof request !== 'object') return null;
  const url = (request as { url?: unknown }).url;
  return typeof url === 'string' ? url : null;
}

function posixJoin(parent: string, name: string): string {
  return parent ? `${parent}/${name}` : name;
}

function runCommand(command: string, args: string[], stdin?: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['pipe', 'ignore', 'ignore'] });
    child.on('error', reject);
    child.stdin.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`exit ${code}`));
    });
    if (stdin != null) child.stdin.end(stdin);
    else child.stdin.end();
  });
}

function resolveLocalCwd(conversationId: string, projectId: string): string | null {
  const project = getSourceAuthorityRegistry()?.project(projectId);
  if (project?.kind === 'ssh') return null;
  return resolveLocalCwdForBrowser(conversationId);
}

function sshControlDir(): string {
  return path.join(app.getPath('userData'), 'agent', 'pi-agent', 'ssh');
}

function createProjectSsh(projectId: string) {
  const project = getSourceAuthorityRegistry()?.project(projectId);
  if (project?.kind !== 'ssh' || project.state !== 'active') return null;
  const secret = project.sshConnectionId
    ? getSshConnectionStore().getSecret(project.sshConnectionId)
    : undefined;
  const host = secret
    ? resolveSshTarget(secret)
    : project.sshHost
      ? resolveSshTarget({ host: project.sshHost })
      : undefined;
  if (!host) return null;
  const controlDir = sshControlDir();
  const executor = createSshExecutor(
    host,
    controlDir,
    undefined,
    secret
      ? {
          ...sshExecOptionsFromSecret(secret),
          ...(secret.password ? { password: secret.password } : {}),
        }
      : { auth: 'key' }
  );
  return { executor, cwd: project.canonicalPath };
}

async function resolveRemoteUnderCwd(
  ssh: NonNullable<ReturnType<typeof createProjectSsh>>,
  rel: string
): Promise<string | null> {
  if (
    rel.includes('\\') ||
    rel.includes('\0') ||
    path.win32.isAbsolute(rel) ||
    path.posix.isAbsolute(rel)
  )
    return null;
  const root = path.posix.resolve(ssh.cwd);
  const abs = path.posix.resolve(root, rel);
  const relative = path.posix.relative(root, abs);
  if (relative === '..' || relative.startsWith('../')) return null;
  const result = await ssh.executor.exec(
    [
      'bash',
      '-c',
      // biome-ignore lint/suspicious/noTemplateCurlyInString: Bash parameter expansion.
      'root=$(realpath -- "$1") || exit 1; target=$2; while [ ! -e "$target" ] && [ ! -L "$target" ]; do target=$(dirname -- "$target"); done; target=$(realpath -- "$target") || exit 1; case "$target" in "$root"|"${root%/}/"*) exit 0;; *) exit 1;; esac',
      'enso',
      root,
      abs,
    ],
    { timeoutMs: readSshTimeoutSeconds() * 1000 }
  );
  return result.code === 0 ? abs : null;
}

function hookDestroyed(event: IpcInvokeEvent): void {
  const id = event.sender.id;
  if (hookedSenders.has(id)) return;
  hookedSenders.add(id);
  event.sender.once('destroyed', () => {
    hookedSenders.delete(id);
    const prefix = `${id}:`;
    watches.releaseAll((key) => key.startsWith(prefix));
    for (const [key, entry] of [...treeWatches]) {
      if (!key.startsWith(prefix)) continue;
      entry.stop();
      treeWatches.delete(key);
    }
  });
}

function watchKey(senderId: number, conversationId: string, rel: string): string {
  return `${senderId}:${conversationId}:${rel}`;
}

function treeWatchKey(senderId: number, conversationId: string): string {
  return `${senderId}:${conversationId}:tree`;
}

export function registerFilesWorkspaceHandlers(): void {
  const handle = (
    channel: string,
    handler: (event: IpcInvokeEvent, request: unknown) => Promise<unknown>
  ) => {
    ipcMain.handle(channel, async (event, request: unknown) => {
      try {
        if (
          [
            IPC_CHANNELS.FILES_WRITE,
            IPC_CHANNELS.FILES_CREATE,
            IPC_CHANNELS.FILES_MKDIR,
            IPC_CHANNELS.FILES_RENAME,
            IPC_CHANNELS.FILES_REMOVE,
          ].some((mutator) => mutator === channel)
        ) {
          const parsed = parseRequest(request);
          if (
            parsed &&
            getSourceAuthorityRegistry()?.project(parsed.projectId)?.kind !== 'ssh' &&
            sessionWorktreeBusy(parsed.conversationId)
          )
            return { ok: false, error: 'unavailable' };
        }
        return await handler(event, request);
      } catch {
        return { ok: false, error: 'unavailable' };
      }
    });
  };
  handle(IPC_CHANNELS.FILES_OPEN, async (_event, request: unknown): Promise<FilesOpenResult> => {
    const parsed = parseRequest(request);
    if (!parsed || typeof (request as Record<string, unknown>).rel !== 'string')
      return { ok: false, error: 'unavailable' };
    const position = parsePosition(request);
    if (!position) return { ok: false, error: 'unavailable' };
    if (getSourceAuthorityRegistry()?.project(parsed.projectId)?.kind === 'ssh')
      return { ok: false, error: 'unsupported' };
    if (sessionWorktreeBusy(parsed.conversationId)) return { ok: false, error: 'unavailable' };
    const cwd = resolveLocalCwd(parsed.conversationId, parsed.projectId);
    if (!cwd) return { ok: false, error: 'unavailable' };
    return openLocalWorkspaceFile(cwd, parsed.rel, readFileOpenRules(), undefined, position);
  });
  handle(
    IPC_CHANNELS.FILES_OPEN_CONTEXT,
    async (_event, request: unknown): Promise<FilesMutateResult> => {
      const parsed = parseRequest(request);
      const itemId =
        request && typeof request === 'object' && 'itemId' in request ? request.itemId : null;
      if (!parsed || typeof itemId !== 'string') return { ok: false, error: 'unavailable' };
      const position = parsePosition(request);
      if (!position) return { ok: false, error: 'unavailable' };
      if (getSourceAuthorityRegistry()?.project(parsed.projectId)?.kind === 'ssh')
        return { ok: false, error: 'unsupported' };
      if (sessionWorktreeBusy(parsed.conversationId)) return { ok: false, error: 'unavailable' };
      const cwd = resolveLocalCwd(parsed.conversationId, parsed.projectId);
      if (!cwd) return { ok: false, error: 'unavailable' };
      const item = readContextMenuOpen().find(
        (candidate) => candidate.id === itemId && candidate.enabled
      );
      if (!item) return { ok: false, error: 'unavailable' };
      return openLocalWorkspaceFileContext(cwd, parsed.rel, item, undefined, position);
    }
  );
  handle(
    IPC_CHANNELS.FILES_LIST_DIR,
    async (_event, request: unknown): Promise<FilesListResult> => {
      const parsed = parseRequest(request);
      if (!parsed) return { ok: false, error: 'unavailable' };
      const showHiddenEntries = readFilesShowHiddenEntries();
      const ssh = createProjectSsh(parsed.projectId);
      if (ssh) {
        const abs = await resolveRemoteUnderCwd(ssh, parsed.rel);
        if (!abs) return { ok: false, error: 'invalid-path' };
        const listed = await ssh.executor.exec(['ls', '-1Ap'], {
          cwd: abs,
          timeoutMs: readSshTimeoutSeconds() * 1000,
        });
        if (listed.code !== 0) return { ok: false, error: 'unavailable' };
        const entries = listed.stdout
          .split('\n')
          .map((line) => line.trim())
          .filter((name) => name && name !== './' && name !== '../')
          .flatMap((name) => {
            const dir = name.endsWith('/');
            const base = dir ? name.slice(0, -1) : name;
            if (!base) return [];
            if (showHiddenEntries) {
              if (base === '.git') return [];
              return [{ name: base, kind: dir ? ('dir' as const) : ('file' as const) }];
            }
            if (base.startsWith('.')) return [];
            if (dir && IGNORED_DIR_NAMES.has(base)) return [];
            return [{ name: base, kind: dir ? ('dir' as const) : ('file' as const) }];
          });
        return { ok: true, entries };
      }
      const cwd = resolveLocalCwd(parsed.conversationId, parsed.projectId);
      if (!cwd) return { ok: false, error: 'unavailable' };
      const abs = resolveLocalUnderCwd(cwd, parsed.rel);
      if (!abs) return { ok: false, error: 'invalid-path' };
      return { ok: true, entries: await listLocalDirWithIgnored(abs, { showHiddenEntries }) };
    }
  );

  handle(
    IPC_CHANNELS.FILES_READ_REL,
    async (_event, request: unknown): Promise<FilesReadRelResult> => {
      const parsed = parseRequest(request);
      if (!parsed?.rel) return { ok: false, error: 'unavailable' };
      const ssh = createProjectSsh(parsed.projectId);
      if (ssh) {
        const abs = await resolveRemoteUnderCwd(ssh, parsed.rel);
        if (!abs) return { ok: false, error: 'invalid-path' };
        const sized = await ssh.executor.exec(['wc', '-c', '--', abs], { timeoutMs: 10_000 });
        const bytes = Number.parseInt(sized.stdout.trim().split(/\s+/)[0] ?? '', 10);
        if (Number.isFinite(bytes) && bytes > EDITOR_MAX_BYTES)
          return { ok: false, error: 'too-large' };
        const result = await ssh.executor.exec(['cat', '--', abs], { timeoutMs: 20_000 });
        if (result.code !== 0) return { ok: false, error: 'unavailable' };
        if (result.stdout.includes('\0')) return { ok: false, error: 'binary' };
        return { ok: true, content: result.stdout };
      }
      const cwd = resolveLocalCwd(parsed.conversationId, parsed.projectId);
      if (!cwd) return { ok: false, error: 'unavailable' };
      const abs = resolveLocalUnderCwd(cwd, parsed.rel);
      if (!abs) return { ok: false, error: 'invalid-path' };
      return readLocalFile(abs);
    }
  );

  handle(
    IPC_CHANNELS.FILES_READ_IMAGE,
    async (_event, request: unknown): Promise<FilesReadImageResult> => {
      const parsed = parseRequest(request);
      if (!parsed?.rel) return { ok: false, error: 'unavailable' };
      const mime = previewImageMime(parsed.rel);
      if (!mime) return { ok: false, error: 'unsupported' };
      const ssh = createProjectSsh(parsed.projectId);
      if (ssh) {
        const abs = await resolveRemoteUnderCwd(ssh, parsed.rel);
        if (!abs) return { ok: false, error: 'invalid-path' };
        const sized = await ssh.executor.exec(['wc', '-c', '--', abs], { timeoutMs: 10_000 });
        const bytes = Number.parseInt(sized.stdout.trim().split(/\s+/)[0] ?? '', 10);
        if (Number.isFinite(bytes) && bytes > PREVIEW_IMAGE_MAX_BYTES)
          return { ok: false, error: 'too-large' };
        // 跌平另一头 base64 实现差异（BSD 版不支持位置参数带 `--`）：统一走 stdin
        const result = await ssh.executor.exec(['bash', '-c', 'base64 < "$1"', 'enso', abs], {
          timeoutMs: 20_000,
        });
        if (result.code !== 0) return { ok: false, error: 'unavailable' };
        const b64 = result.stdout.replace(/\s+/g, '');
        // 与本地读图同样不信任扩展名：内容魔数必须匹配声明的 mime
        if (sniffImageMime(Buffer.from(b64, 'base64')) !== mime)
          return { ok: false, error: 'unsupported' };
        return { ok: true, dataUrl: `data:${mime};base64,${b64}` };
      }
      const cwd = resolveLocalCwd(parsed.conversationId, parsed.projectId);
      if (!cwd) return { ok: false, error: 'unavailable' };
      const abs = resolveLocalUnderCwd(cwd, parsed.rel);
      if (!abs) return { ok: false, error: 'invalid-path' };
      return readLocalImage(abs, mime);
    }
  );

  handle(
    IPC_CHANNELS.FILES_FETCH_REMOTE_IMAGE,
    async (_event, request: unknown): Promise<FilesFetchRemoteImageResult> => {
      // 只需要会话/项目处于活动状态作为闸门（与其他 files:* 通道一致），rel 字段不适用于远程 URL、保持缺省
      const parsed = parseRequest(request);
      if (!parsed) return { ok: false, error: 'unavailable' };
      const url = requestUrl(request);
      if (!url) return { ok: false, error: 'unavailable' };
      return fetchRemoteImageDataUrl(url, { maxBytes: REMOTE_IMAGE_MAX_BYTES });
    }
  );

  handle(IPC_CHANNELS.FILES_WRITE, async (_event, request: unknown): Promise<FilesWriteResult> => {
    const parsed = parseRequest(request);
    const content =
      request && typeof request === 'object'
        ? (request as { content?: unknown }).content
        : undefined;
    if (!parsed?.rel || typeof content !== 'string') return { ok: false, error: 'unavailable' };
    const ssh = createProjectSsh(parsed.projectId);
    if (ssh) {
      const abs = await resolveRemoteUnderCwd(ssh, parsed.rel);
      if (!abs) return { ok: false, error: 'invalid-path' };
      const result = await ssh.executor.exec(['tee', '--', abs], {
        stdin: content,
        timeoutMs: 20_000,
      });
      if (result.code !== 0) return { ok: false, error: 'unavailable' };
      return { ok: true };
    }
    const cwd = resolveLocalCwd(parsed.conversationId, parsed.projectId);
    if (!cwd) return { ok: false, error: 'unavailable' };
    const abs = resolveLocalUnderCwd(cwd, parsed.rel);
    if (!abs) return { ok: false, error: 'invalid-path' };
    if (!writeLocalFile(abs, content)) return { ok: false, error: 'unavailable' };
    return { ok: true };
  });

  handle(
    IPC_CHANNELS.FILES_WATCH_START,
    async (event, request: unknown): Promise<FilesWatchResult> => {
      const parsed = parseRequest(request);
      if (!parsed?.rel) return { ok: false, error: 'unavailable' };
      hookDestroyed(event);
      const key = watchKey(event.sender.id, parsed.conversationId, parsed.rel);
      const ssh = createProjectSsh(parsed.projectId);
      if (ssh) {
        const pending = { cancelled: false };
        const inFlight = pendingSshWatches.get(key) ?? new Set();
        pendingSshWatches.set(key, inFlight.add(pending));
        let abs: string | null;
        try {
          abs = await resolveRemoteUnderCwd(ssh, parsed.rel);
        } finally {
          inFlight.delete(pending);
          if (!inFlight.size) pendingSshWatches.delete(key);
        }
        if (!abs) return { ok: false, error: 'invalid-path' };
        // 校验期间标签已关（stop 作废了本次）或窗口已销毁（destroyed 钩子已跑过）：建了就没人释放
        if (pending.cancelled || event.sender.isDestroyed())
          return { ok: false, error: 'cancelled' };
        watches.acquire(key, () => {
          let timer: ReturnType<typeof setInterval> | undefined;
          let polling = false;
          const tick = async () => {
            // 远端卡住时一轮要等到 exec 超时，期间不再每 2 秒叠一个 ssh 进程
            if (polling) return;
            polling = true;
            try {
              const result = await ssh.executor.exec(['cksum', '--', abs], { timeoutMs: 10_000 });
              if (result.code !== 0) return;
              const prev = sshPollHashes.get(key);
              if (prev === result.stdout) return;
              sshPollHashes.set(key, result.stdout);
              if (prev === undefined) return;
              if (event.sender.isDestroyed()) return;
              const payload: FilesWatchEvent = {
                conversationId: parsed.conversationId,
                rel: parsed.rel,
                type: 'change',
              };
              event.sender.send(IPC_CHANNELS.FILES_WATCH_EVENT, payload);
            } catch {
              // exec 超时或 ssh 起不来会 reject，跳过这一轮即可；
              // 不接住会成为未处理 rejection，无界面服务端（Node ≥22）默认直接退出
            } finally {
              polling = false;
            }
          };
          void tick();
          timer = setInterval(() => void tick(), 2000);
          return () => {
            if (timer) clearInterval(timer);
            sshPollHashes.delete(key);
          };
        });
        return { ok: true };
      }
      const cwd = resolveLocalCwd(parsed.conversationId, parsed.projectId);
      if (!cwd) return { ok: false, error: 'unavailable' };
      const abs = resolveLocalUnderCwd(cwd, parsed.rel);
      if (!abs) return { ok: false, error: 'invalid-path' };
      watches.acquire(key, () =>
        watchLocalFile(abs, () => {
          if (event.sender.isDestroyed()) return;
          const payload: FilesWatchEvent = {
            conversationId: parsed.conversationId,
            rel: parsed.rel,
            type: 'change',
          };
          event.sender.send(IPC_CHANNELS.FILES_WATCH_EVENT, payload);
        })
      );
      return { ok: true };
    }
  );

  handle(
    IPC_CHANNELS.FILES_WATCH_STOP,
    async (event, request: unknown): Promise<FilesWatchResult> => {
      const parsed = parseRequest(request);
      if (!parsed?.rel) return { ok: false, error: 'unavailable' };
      const key = watchKey(event.sender.id, parsed.conversationId, parsed.rel);
      // 与之配对的 start 还在做 SSH 路径校验、尚未 acquire：作废它，而不是去释放别的引用
      const pending = [...(pendingSshWatches.get(key) ?? [])].find((item) => !item.cancelled);
      if (pending) {
        pending.cancelled = true;
        return { ok: true };
      }
      watches.release(key);
      return { ok: true };
    }
  );

  handle(
    IPC_CHANNELS.FILES_TREE_WATCH_START,
    async (event, request: unknown): Promise<FilesWatchResult> => {
      const parsed = parseRequest(request);
      if (!parsed) return { ok: false, error: 'unavailable' };
      const rawDirs =
        request && typeof request === 'object' ? (request as { dirs?: unknown }).dirs : undefined;
      if (
        !Array.isArray(rawDirs) ||
        rawDirs.length === 0 ||
        rawDirs.length > 256 ||
        !rawDirs.every((dir): dir is string => typeof dir === 'string')
      )
        return { ok: false, error: 'unavailable' };
      if (event.sender.isDestroyed()) return { ok: false, error: 'cancelled' };
      hookDestroyed(event);
      if (getSourceAuthorityRegistry()?.project(parsed.projectId)?.kind === 'ssh')
        return { ok: false, error: 'unsupported' };
      if (sessionWorktreeBusy(parsed.conversationId)) return { ok: false, error: 'unavailable' };
      const cwd = resolveLocalCwd(parsed.conversationId, parsed.projectId);
      if (!cwd) return { ok: false, error: 'unavailable' };
      const dirs = [...new Set(rawDirs)];
      const showHiddenEntries = readFilesShowHiddenEntries();
      const targets: { rel: string; abs: string }[] = [];
      const seenAbs = new Set<string>();
      for (const rel of dirs) {
        const abs = resolveLocalUnderCwd(cwd, rel);
        if (!abs) return { ok: false, error: 'invalid-path' };
        if (isHiddenTreeDirRel(rel, showHiddenEntries)) continue;
        if (seenAbs.has(abs)) continue;
        seenAbs.add(abs);
        targets.push({ rel, abs });
      }
      const key = treeWatchKey(event.sender.id, parsed.conversationId);
      const signature = [
        showHiddenEntries ? '1' : '0',
        ...targets.map((target) => target.abs).sort(),
      ].join('\0');
      const existing = treeWatches.get(key);
      if (existing?.signature === signature) return { ok: true };
      existing?.stop();
      const stop = watchLocalTreeDirs(
        targets,
        () => {
          if (event.sender.isDestroyed()) return;
          const payload: FilesTreeWatchEvent = {
            conversationId: parsed.conversationId,
            type: 'change',
          };
          event.sender.send(IPC_CHANNELS.FILES_TREE_WATCH_EVENT, payload);
        },
        { showHiddenEntries }
      );
      treeWatches.set(key, { stop, signature });
      return { ok: true };
    }
  );

  handle(
    IPC_CHANNELS.FILES_TREE_WATCH_STOP,
    async (event, request: unknown): Promise<FilesWatchResult> => {
      const conversationId =
        request && typeof request === 'object'
          ? (request as { conversationId?: unknown }).conversationId
          : undefined;
      if (!isNonEmptyString(conversationId)) return { ok: false, error: 'unavailable' };
      const key = treeWatchKey(event.sender.id, conversationId);
      const existing = treeWatches.get(key);
      if (existing) {
        existing.stop();
        treeWatches.delete(key);
      }
      return { ok: true };
    }
  );

  const mutate = async (request: unknown, kind: 'file' | 'dir'): Promise<FilesMutateResult> => {
    const parsed = parseRequest(request);
    const name = requestName(request);
    if (!parsed || !name) return { ok: false, error: 'unavailable' };
    if (!assertEntryName(name)) return { ok: false, error: 'invalid-name' };
    const childRel = posixJoin(parsed.rel, name);
    const ssh = createProjectSsh(parsed.projectId);
    if (ssh) {
      const abs = await resolveRemoteUnderCwd(ssh, childRel);
      if (!abs) return { ok: false, error: 'invalid-path' };
      const cmd =
        kind === 'dir'
          ? (['mkdir', '--', abs] as string[])
          : ([
              'bash',
              '-c',
              `if [ -e "$1" ] || [ -L "$1" ]; then exit 17; fi; set -C; : > "$1"`,
              'enso',
              abs,
            ] as string[]);
      const result = await ssh.executor.exec(cmd, { timeoutMs: readSshTimeoutSeconds() * 1000 });
      if (result.code !== 0) {
        const text = `${result.stderr} ${result.stdout}`;
        if (result.code === 17 || /exists|File exists/i.test(text))
          return { ok: false, error: 'exists' };
        return { ok: false, error: 'unavailable' };
      }
      return { ok: true, rel: childRel };
    }
    const cwd = resolveLocalCwd(parsed.conversationId, parsed.projectId);
    if (!cwd) return { ok: false, error: 'unavailable' };
    const abs = joinUnderCwd(cwd, parsed.rel, name);
    if (!abs) return { ok: false, error: 'invalid-path' };
    const error = kind === 'dir' ? createLocalDir(abs) : createLocalFile(abs);
    if (error) return { ok: false, error };
    return { ok: true, rel: childRel };
  };

  handle(IPC_CHANNELS.FILES_MKDIR, (_event, request: unknown) => mutate(request, 'dir'));
  handle(IPC_CHANNELS.FILES_CREATE, (_event, request: unknown) => mutate(request, 'file'));

  handle(
    IPC_CHANNELS.FILES_RENAME,
    async (_event, request: unknown): Promise<FilesMutateResult> => {
      const parsed = parseRequest(request);
      const name = requestName(request);
      if (!parsed?.rel || !name) return { ok: false, error: 'unavailable' };
      if (!assertEntryName(name)) return { ok: false, error: 'invalid-name' };
      if (path.posix.normalize(parsed.rel).replace(/\/$/, '') === '.')
        return { ok: false, error: 'invalid-path' };
      const parent = parsed.rel.includes('/')
        ? parsed.rel.slice(0, parsed.rel.lastIndexOf('/'))
        : '';
      const toRel = posixJoin(parent, name);
      const ssh = createProjectSsh(parsed.projectId);
      if (ssh) {
        const fromAbs = await resolveRemoteUnderCwd(ssh, parsed.rel);
        const toAbs = await resolveRemoteUnderCwd(ssh, toRel);
        if (!fromAbs || !toAbs) return { ok: false, error: 'invalid-path' };
        const result = await ssh.executor.exec(
          [
            'bash',
            '-c',
            'if [ -e "$2" ] || [ -L "$2" ]; then exit 17; fi; case "$(uname -s)" in Darwin) mv -nh -- "$1" "$2";; *) mv -nT -- "$1" "$2";; esac || exit 1; if [ -e "$1" ] || [ -L "$1" ]; then exit 17; fi',
            'enso',
            fromAbs,
            toAbs,
          ],
          {
            timeoutMs: readSshTimeoutSeconds() * 1000,
          }
        );
        if (result.code === 17) return { ok: false, error: 'exists' };
        if (result.code !== 0) return { ok: false, error: 'unavailable' };
        return { ok: true, rel: toRel };
      }
      const cwd = resolveLocalCwd(parsed.conversationId, parsed.projectId);
      if (!cwd) return { ok: false, error: 'unavailable' };
      const fromAbs = resolveLocalUnderCwd(cwd, parsed.rel);
      const toAbs = resolveLocalUnderCwd(cwd, toRel);
      if (!fromAbs || !toAbs) return { ok: false, error: 'invalid-path' };
      const error = renameLocal(fromAbs, toAbs);
      if (error) return { ok: false, error };
      return { ok: true, rel: toRel };
    }
  );

  handle(
    IPC_CHANNELS.FILES_REMOVE,
    async (_event, request: unknown): Promise<FilesMutateResult> => {
      const parsed = parseRequest(request);
      if (!parsed?.rel) return { ok: false, error: 'unavailable' };
      const ssh = createProjectSsh(parsed.projectId);
      if (ssh) {
        const abs = await resolveRemoteUnderCwd(ssh, parsed.rel);
        if (!abs || abs === path.posix.resolve(ssh.cwd))
          return { ok: false, error: 'invalid-path' };
        const result = await ssh.executor.exec(['rm', '-rf', '--', abs], { timeoutMs: 20_000 });
        if (result.code !== 0) return { ok: false, error: 'unavailable' };
        return { ok: true, rel: parsed.rel };
      }
      const cwd = resolveLocalCwd(parsed.conversationId, parsed.projectId);
      if (!cwd) return { ok: false, error: 'unavailable' };
      const abs = resolveLocalUnderCwd(cwd, parsed.rel);
      if (!abs) return { ok: false, error: 'invalid-path' };
      const error = removeLocal(abs, cwd);
      if (error) return { ok: false, error };
      return { ok: true, rel: parsed.rel };
    }
  );

  handle(IPC_CHANNELS.FILES_ABS, async (_event, request: unknown): Promise<FilesAbsResult> => {
    const parsed = parseRequest(request);
    if (!parsed) return { ok: false, error: 'unavailable' };
    const ssh = createProjectSsh(parsed.projectId);
    if (ssh) {
      const abs = await resolveRemoteUnderCwd(ssh, parsed.rel);
      if (!abs) return { ok: false, error: 'invalid-path' };
      return { ok: true, abs, local: false };
    }
    const cwd = resolveLocalCwd(parsed.conversationId, parsed.projectId);
    if (!cwd) return { ok: false, error: 'unavailable' };
    const abs = resolveLocalUnderCwd(cwd, parsed.rel);
    if (!abs) return { ok: false, error: 'invalid-path' };
    return { ok: true, abs, fileUrl: pathToFileURL(abs).href, local: true };
  });

  handle(
    IPC_CHANNELS.FILES_COPY_PATH,
    async (_event, request: unknown): Promise<FilesMutateResult> => {
      const parsed = parseRequest(request);
      const mode =
        request && typeof request === 'object' ? (request as { mode?: unknown }).mode : undefined;
      if (!parsed) return { ok: false, error: 'unavailable' };
      const ssh = createProjectSsh(parsed.projectId);
      const cwd = ssh?.cwd ?? resolveLocalCwd(parsed.conversationId, parsed.projectId);
      if (!cwd) return { ok: false, error: 'unavailable' };
      const abs = ssh
        ? await resolveRemoteUnderCwd(ssh, parsed.rel)
        : resolveLocalUnderCwd(cwd, parsed.rel);
      if (!abs) return { ok: false, error: 'invalid-path' };
      try {
        await clipboard.writeText(mode === 'relative' ? parsed.rel : abs);
        return { ok: true };
      } catch {
        return { ok: false, error: 'unavailable' };
      }
    }
  );

  handle(
    IPC_CHANNELS.FILES_COPY_FILE,
    async (_event, request: unknown): Promise<FilesMutateResult> => {
      const parsed = parseRequest(request);
      if (!parsed?.rel) return { ok: false, error: 'unavailable' };
      if (createProjectSsh(parsed.projectId)) return { ok: false, error: 'unsupported' };
      const cwd = resolveLocalCwd(parsed.conversationId, parsed.projectId);
      if (!cwd) return { ok: false, error: 'unavailable' };
      const abs = resolveLocalUnderCwd(cwd, parsed.rel);
      if (!abs) return { ok: false, error: 'invalid-path' };
      try {
        if (!statSync(abs).isFile()) return { ok: false, error: 'unsupported' };
      } catch {
        return { ok: false, error: 'unavailable' };
      }
      const result = await writeFileToClipboard(abs, {
        platform: process.platform,
        desktop: process.env.XDG_CURRENT_DESKTOP,
        writeBuffer: (format, buffer) => clipboard.writeBuffer(format, buffer),
        runCommand,
      });
      return result.ok ? { ok: true } : { ok: false, error: result.reason ?? 'unavailable' };
    }
  );

  handle(
    IPC_CHANNELS.FILES_REVEAL,
    async (_event, request: unknown): Promise<FilesMutateResult> => {
      const parsed = parseRequest(request);
      if (!parsed) return { ok: false, error: 'unavailable' };
      if (createProjectSsh(parsed.projectId)) return { ok: false, error: 'unsupported' };
      const cwd = resolveLocalCwd(parsed.conversationId, parsed.projectId);
      if (!cwd) return { ok: false, error: 'unavailable' };
      const abs = resolveLocalUnderCwd(cwd, parsed.rel);
      if (!abs) return { ok: false, error: 'invalid-path' };
      try {
        const stat = statSync(abs);
        if (stat.isDirectory()) {
          // macOS 的应用包（.app 等）也是目录，openPath 会直接启动它；软链接、尾斜杠能藏住后缀，
          // 所以 rel 与真实路径都要判定，命中只定位。与 FILES_OPEN 对应用包目录的处理一致。
          const real = realpathSync(abs);
          if ([parsed.rel, real.split(path.sep).join('/')].some(isExternalFileOpenBlocked)) {
            shell.showItemInFolder(real);
            return { ok: true };
          }
          const failure = await shell.openPath(real);
          return failure ? { ok: false, error: failure } : { ok: true };
        }
        if (!stat.isFile()) return { ok: false, error: 'unavailable' };
        // 文件（包括 .exe）只在资源管理器中定位，不交给 shell.openPath，避免执行。
        shell.showItemInFolder(abs);
        return { ok: true };
      } catch {
        return { ok: false, error: 'unavailable' };
      }
    }
  );

  // 工作区外文件只定位不打开：本会话写入工具写过的直接定位，否则 Main 先弹确认框（#157）
  handle(
    IPC_CHANNELS.FILES_REVEAL_EXTERNAL,
    async (event, request: unknown): Promise<FilesMutateResult> => {
      const parsed = parseRequest(request);
      if (!parsed) return { ok: false, error: 'unavailable' };
      if (getSourceAuthorityRegistry()?.project(parsed.projectId)?.kind === 'ssh')
        return { ok: false, error: 'unsupported' };
      const cwd = resolveLocalCwd(parsed.conversationId, parsed.projectId);
      if (!cwd) return { ok: false, error: 'unavailable' };
      const target = resolveExternalRevealTarget((request as { path?: unknown }).path);
      if (!target.ok) return target;
      let written = false;
      try {
        const sessionFile = getSourceAuthorityRegistry()?.conversation(
          parsed.conversationId
        )?.sessionFile;
        const messages = await readBotSessionMessages(
          path.join(app.getPath('userData'), 'agent', 'sessions'),
          sessionFile
        );
        written = sessionWrittenFiles(messages, cwd).has(target.real);
      } catch {
        // 拿不到可靠记录：按未写过处理，走确认
      }
      if (!written) {
        if (
          !(await fileDesktop().confirmRevealExternal(event.sender.id, target.real, readLocale()))
        )
          return { ok: false, error: 'cancelled' };
      }
      shell.showItemInFolder(target.real);
      return { ok: true };
    }
  );

  handle(IPC_CHANNELS.FILES_SEARCH_WORKSPACE, async (event, request: unknown) => {
    const parsedSearch = parseWorkspaceFileSearchRequest(request);
    if (!parsedSearch) return { ok: false, error: 'unavailable' };
    const parsed = parseRequest(request);
    if (!parsed) return { ok: false, error: 'unavailable' };
    if (createProjectSsh(parsed.projectId)) return { ok: false, error: 'unsupported' };
    const cwd = resolveLocalCwd(parsed.conversationId, parsed.projectId);
    if (!cwd) return { ok: false, error: 'unavailable' };
    // renderer 每次按键（防抖后）都发一次、只认最新结果：同窗口同会话的上一个 rg 已没人要，先取消。
    // 键带上窗口：桌面与远程浏览器可能同时搜同一会话，不能互相取消
    const key = `${event.sender.id}:${parsed.conversationId}`;
    workspaceSearches.get(key)?.abort();
    const controller = new AbortController();
    workspaceSearches.set(key, controller);
    try {
      return await searchWorkspaceFiles(cwd, parsedSearch, undefined, controller.signal, {
        showHiddenEntries: readFilesShowHiddenEntries(),
      });
    } finally {
      if (workspaceSearches.get(key) === controller) workspaceSearches.delete(key);
    }
  });

  /**
   * 聊天文件链接渲染前的批量判定；SSH 项目判断不了，renderer 一律按打不开处理。
   * 相对路径先认会话工作区，再按已注册项目根 / worktree 归属，跨项目时才回 projectId。
   */
  handle(
    IPC_CHANNELS.FILES_RESOLVE_LINKS,
    async (_event, request: unknown): Promise<FilesResolveLinksResult> => {
      const parsed = parseRequest(request);
      const links =
        typeof request === 'object' && request !== null && 'links' in request
          ? request.links
          : undefined;
      if (!parsed || !Array.isArray(links)) return { ok: false, error: 'unavailable' };
      const registry = getSourceAuthorityRegistry();
      if (registry?.project(parsed.projectId)?.kind === 'ssh')
        return { ok: false, error: 'unsupported' };
      if (sessionWorktreeBusy(parsed.conversationId)) return { ok: false, error: 'unavailable' };
      const cwd = resolveLocalCwd(parsed.conversationId, parsed.projectId);
      if (!cwd) return { ok: false, error: 'unavailable' };
      const roots = collectLinkRoots({
        projects: registry?.rendererProjection().projects ?? [],
        worktrees: getWorktreeRegistry().list(),
      });
      return { ok: true, items: await resolveWorkspaceLinks(cwd, links, { roots }) };
    }
  );
}
