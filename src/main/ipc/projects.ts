import { mkdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { app, ipcMain, shell } from '@platform';
import { mapLimited } from '@shared/coalesceRuns';
import { conversationCwd } from '@shared/conversationCwd';
import type { ProjectIconInfo } from '@shared/projectIcon';
import { resolveSshTarget } from '@shared/ssh';
import {
  parseCreateProjectAuthorityRequest,
  parseRemoveProjectAuthorityRequest,
  parseSelectProjectAuthorityRequest,
} from '@shared/types/agent';
import { IPC_CHANNELS } from '@shared/types/ipc';
import { listProjectCodeSources } from '../../agent/projectCodeSources';
import { gitClone } from '../services/gitClone';
import { searchGithubRepos } from '../services/githubRepoSearch';
import { searchHostDirs } from '../services/hostDirSearch';
import { createHostDir, listHostDirs } from '../services/hostDirs';
import { setProjectIconResolver } from '../services/localImageProtocol';
import { forgetMemorySession } from '../services/memoryHost';
import { openInApps } from '../services/openInApps';
import { getProjectIconStore } from '../services/projectIconStore';
import { getRecentProjects } from '../services/recentProjects';
import { isMainRenderer } from '../services/renderers';
import { followDepsFor, unfollowTarget } from '../services/secretary/following';
import { secretaryContexts } from '../services/secretary/secretaries';
import { removeConversationSessionFiles } from '../services/sessionFileCleanup';
import { getSshConnectionStore, sshExecOptionsFromSecret } from '../services/sshConnectionStore';
import { sshProbeDirectory } from '../services/sshProbe';
import { getSourceAuthorityRegistry } from './agent';
import { sessionWorktree } from './worktree';

function parseRevealRequest(
  request: unknown
): { projectId: string; conversationId?: string; appId?: string } | null {
  if (!request || typeof request !== 'object' || Array.isArray(request)) return null;
  const projectId = (request as { projectId?: unknown }).projectId;
  const conversationId = (request as { conversationId?: unknown }).conversationId;
  const appId = (request as { appId?: unknown }).appId;
  if (typeof projectId !== 'string' || projectId.length === 0) return null;
  if (
    conversationId !== undefined &&
    (typeof conversationId !== 'string' || conversationId.length === 0)
  )
    return null;
  if (appId !== undefined && (typeof appId !== 'string' || appId.length === 0)) return null;
  return {
    projectId,
    ...(typeof conversationId === 'string' ? { conversationId } : {}),
    ...(typeof appId === 'string' ? { appId } : {}),
  };
}

const NONE_ICON: ProjectIconInfo = { revision: 'none', kind: 'none' };
const CUSTOM_ICON_BLOCKED = new Set(['scratch', 'secretary', 'bot-home']);
const MAX_ICON_BATCH = 200;
const ICON_BATCH_CONCURRENCY = 8;

function parseProjectId(request: unknown): string | null {
  if (!request || typeof request !== 'object' || Array.isArray(request)) return null;
  const projectId = (request as { projectId?: unknown }).projectId;
  return typeof projectId === 'string' && projectId.length > 0 ? projectId : null;
}

function parseProjectIds(request: unknown): string[] | null {
  if (!request || typeof request !== 'object' || Array.isArray(request)) return null;
  const raw = (request as { projectIds?: unknown }).projectIds;
  if (!Array.isArray(raw)) return null;
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item === 'string' && item.length > 0) {
      seen.add(item);
      if (seen.size >= MAX_ICON_BATCH) break;
    }
  }
  return [...seen];
}

async function resolveProjectIcon(projectId: string): Promise<ProjectIconInfo> {
  const project = getSourceAuthorityRegistry()?.project(projectId);
  if (project?.state !== 'active') return NONE_ICON;
  const icon = await getProjectIconStore().getIcon(
    project.projectId,
    project.canonicalPath,
    project.kind
  );
  return icon.info;
}

function parseSetIcon(request: unknown): { projectId: string; image: Uint8Array | null } | null {
  if (!request || typeof request !== 'object' || Array.isArray(request)) return null;
  const projectId = parseProjectId(request);
  if (!projectId || !('image' in request)) return null;
  const image = (request as { image?: unknown }).image;
  if (image === null) return { projectId, image: null };
  if (image instanceof Uint8Array) return { projectId, image };
  return null;
}

function isDirectory(value: string): boolean {
  try {
    return statSync(value).isDirectory();
  } catch {
    return false;
  }
}

/** 由权威记录推导项目或会话（含 worktree）在本机的工作目录 */
function resolveLocalCwd(parsed: {
  projectId: string;
  conversationId?: string;
}): { cwd: string } | { error: string } {
  const registry = getSourceAuthorityRegistry();
  const project = registry?.project(parsed.projectId);
  if (project?.state !== 'active') return { error: 'unavailable' };
  // ssh 项目的路径在远端，本机打不开；bot-home 只走 Bot 通道；秘书项目没有可操作的工作区
  if (project.kind === 'ssh' || project.kind === 'bot-home' || project.kind === 'secretary') {
    return { error: 'unsupported' };
  }
  if (project.kind === 'scratch') {
    if (!parsed.conversationId) return { error: 'unsupported' };
    const conversation = registry?.conversation(parsed.conversationId);
    if (
      conversation?.kind !== 'root' ||
      conversation.lifecycle === 'ended' ||
      conversation.projectId !== parsed.projectId
    ) {
      return { error: 'unavailable' };
    }
    const cwd = conversationCwd({
      kind: 'scratch',
      canonicalPath: project.canonicalPath,
      conversationId: parsed.conversationId,
    });
    if (!cwd) return { error: 'unavailable' };
    try {
      mkdirSync(cwd, { recursive: true });
    } catch {
      return { error: 'unavailable' };
    }
    return isDirectory(cwd) ? { cwd } : { error: 'unavailable' };
  }
  let cwd = project.canonicalPath;
  if (parsed.conversationId) {
    const conversation = registry?.conversation(parsed.conversationId);
    if (
      conversation?.kind !== 'root' ||
      conversation.lifecycle === 'ended' ||
      conversation.projectId !== parsed.projectId
    ) {
      return { error: 'unavailable' };
    }
    const worktree = sessionWorktree(parsed.conversationId);
    if (worktree) {
      if (
        worktree.conversationId !== parsed.conversationId ||
        worktree.projectId !== parsed.projectId ||
        worktree.repoPath !== project.canonicalPath ||
        typeof worktree.path !== 'string' ||
        worktree.path.length === 0
      ) {
        return { error: 'unavailable' };
      }
      cwd = worktree.path;
    }
  }
  return isDirectory(cwd) ? { cwd } : { error: 'unavailable' };
}

/** 项目删了，会话也不在了：撤掉记忆索引与手机关注。放到下一轮事件循环，不拖慢删除的返回 */
function forgetRemovedConversations(conversationIds: readonly string[]): void {
  setImmediate(() => {
    for (const conversationId of conversationIds) {
      forgetMemorySession(conversationId);
      try {
        for (const secretary of secretaryContexts())
          unfollowTarget(conversationId, followDepsFor(secretary.dir));
      } catch (error) {
        console.warn('[projects] unfollow removed conversation failed', { conversationId, error });
      }
    }
  });
}

export function registerProjectHandlers(): void {
  const icons = getProjectIconStore();
  icons.setProjectLookup((projectId) => {
    const project = getSourceAuthorityRegistry()?.project(projectId);
    if (project?.state !== 'active') return null;
    return { canonicalPath: project.canonicalPath, kind: project.kind };
  });
  setProjectIconResolver((projectId) => icons.serveIconFile(projectId));

  ipcMain.handle(IPC_CHANNELS.PROJECTS_GET_RECENT, async () => {
    try {
      return await getRecentProjects();
    } catch (error) {
      console.warn('[RecentProjects] Failed:', error);
      return [];
    }
  });

  ipcMain.handle(IPC_CHANNELS.PROJECTS_LIST_HOST_DIRS, async (event, target: unknown) => {
    if (!isMainRenderer(event.sender.id) || (target !== undefined && typeof target !== 'string'))
      return { ok: false, error: 'Invalid request.' };
    return listHostDirs(target);
  });

  ipcMain.handle(
    IPC_CHANNELS.PROJECTS_CREATE_HOST_DIR,
    async (event, parent: unknown, name: unknown) => {
      if (
        !isMainRenderer(event.sender.id) ||
        typeof parent !== 'string' ||
        typeof name !== 'string'
      )
        return { ok: false, error: 'Invalid request.' };
      return createHostDir(parent, name);
    }
  );

  ipcMain.handle(IPC_CHANNELS.PROJECTS_SEARCH_HOST_DIRS, async (event, query: unknown) => {
    if (!isMainRenderer(event.sender.id) || typeof query !== 'string')
      return { ok: false, error: 'Invalid request.' };
    return searchHostDirs(query);
  });

  ipcMain.handle(IPC_CHANNELS.PROJECTS_GIT_CLONE, async (event, request: unknown) => {
    if (!isMainRenderer(event.sender.id)) return { ok: false, error: 'Invalid request.' };
    return gitClone(request);
  });

  ipcMain.handle(
    IPC_CHANNELS.PROJECTS_SEARCH_GITHUB_REPOS,
    async (event, query: unknown, limit: unknown) => {
      if (!isMainRenderer(event.sender.id)) return { ok: false, error: 'Invalid request.' };
      return searchGithubRepos(query, limit);
    }
  );

  // 渲染层只传标识符，磁盘路径由 Main 从权威记录推导，不接受任意路径
  ipcMain.handle(
    IPC_CHANNELS.PROJECTS_REVEAL,
    async (event, request: unknown): Promise<{ ok: boolean; error?: string }> => {
      if (!isMainRenderer(event.sender.id)) return { ok: false, error: 'unavailable' };
      const parsed = parseRevealRequest(request);
      if (!parsed) return { ok: false, error: 'invalid' };
      const resolved = resolveLocalCwd(parsed);
      if ('error' in resolved) return { ok: false, error: resolved.error };
      const { cwd } = resolved;
      if (parsed.appId) return openInApps.open(parsed.appId, cwd);
      try {
        const failure = await shell.openPath(cwd);
        return failure ? { ok: false, error: failure } : { ok: true };
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : 'unavailable',
        };
      }
    }
  );

  ipcMain.handle(IPC_CHANNELS.PROJECTS_OPEN_IN_APPS, async (event) =>
    isMainRenderer(event.sender.id) ? openInApps.list() : []
  );

  // 项目内会被 pi 当代码加载的来源；只读，信任记录由渲染层写入项目设置
  ipcMain.handle(IPC_CHANNELS.PROJECTS_CODE_SOURCES, (event, request: unknown): string[] => {
    if (!isMainRenderer(event.sender.id)) return [];
    const parsed = parseRevealRequest(request);
    if (!parsed || parsed.appId) return [];
    const resolved = resolveLocalCwd(parsed);
    return 'cwd' in resolved ? listProjectCodeSources(resolved.cwd) : [];
  });

  ipcMain.handle(
    IPC_CHANNELS.PROJECTS_GET_ICON,
    async (event, request: unknown): Promise<ProjectIconInfo> => {
      if (!isMainRenderer(event.sender.id)) return NONE_ICON;
      const projectId = parseProjectId(request);
      return projectId ? resolveProjectIcon(projectId) : NONE_ICON;
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.PROJECTS_GET_ICONS,
    async (event, request: unknown): Promise<Record<string, ProjectIconInfo>> => {
      if (!isMainRenderer(event.sender.id)) return {};
      const ids = parseProjectIds(request);
      if (!ids || ids.length === 0) return {};
      const entries = await mapLimited(ids, ICON_BATCH_CONCURRENCY, async (projectId) => [
        projectId,
        await resolveProjectIcon(projectId),
      ]);
      return Object.fromEntries(entries);
    }
  );

  ipcMain.handle(IPC_CHANNELS.PROJECTS_SET_ICON, async (event, request: unknown) => {
    if (!isMainRenderer(event.sender.id)) return { ok: false, error: 'unavailable' };
    const parsed = parseSetIcon(request);
    if (!parsed) return { ok: false, error: 'invalid' };
    const project = getSourceAuthorityRegistry()?.project(parsed.projectId);
    if (project?.state !== 'active') return { ok: false, error: 'unavailable' };
    if (project.kind && CUSTOM_ICON_BLOCKED.has(project.kind)) {
      return { ok: false, error: 'unsupported' };
    }
    const store = getProjectIconStore();
    const written = await store.setCustomIcon(project.projectId, parsed.image);
    if (!written.ok) return written;
    const icon = await store.getIcon(project.projectId, project.canonicalPath, project.kind);
    return { ok: true, info: icon.info };
  });

  ipcMain.handle(IPC_CHANNELS.SOURCE_PROJECT_CREATE, async (event, request: unknown) => {
    const parsed = parseCreateProjectAuthorityRequest(request);
    const registry = getSourceAuthorityRegistry();
    if (!parsed || !registry || !isMainRenderer(event.sender.id)) {
      return { accepted: false, error: 'Invalid project request.' };
    }
    // ssh 项目：registry 是同步契约，远端目录存在性在这里异步预校验
    if (parsed.kind === 'ssh' && parsed.sshConnectionId) {
      const secret = getSshConnectionStore().getSecret(parsed.sshConnectionId);
      if (!secret) return { accepted: false, error: 'SSH 连接不存在。' };
      const failure = await sshProbeDirectory(resolveSshTarget(secret), parsed.path, {
        ...sshExecOptionsFromSecret(secret),
        password: secret.password,
        keyscanHost: secret.host,
      });
      if (failure) return { accepted: false, error: failure.error };
    }
    return registry.createProject(parsed);
  });
  ipcMain.handle(IPC_CHANNELS.SOURCE_PROJECT_SELECT, (event, request: unknown) => {
    const parsed = parseSelectProjectAuthorityRequest(request);
    const registry = getSourceAuthorityRegistry();
    return parsed && registry && isMainRenderer(event.sender.id)
      ? registry.selectProject(parsed)
      : { accepted: false, error: 'Invalid project request.' };
  });
  ipcMain.handle(IPC_CHANNELS.SOURCE_PROJECT_REMOVE, (event, request: unknown) => {
    const parsed = parseRemoveProjectAuthorityRequest(request);
    const registry = getSourceAuthorityRegistry();
    if (!parsed || !registry || !isMainRenderer(event.sender.id)) {
      return { accepted: false, error: 'Invalid project request.' };
    }
    // 删除前先快照该项目的会话：渲染层逐会话的 removeConversation 与 removeProject
    // 存在竞态（项目先置 removed 会让 endConversation 失败），Main 侧在这里兑底清理 jsonl。
    const conversations = registry
      .projection()
      .conversations.filter((conversation) => conversation.projectId === parsed.projectId);
    const result = registry.removeProject(parsed);
    if (result.accepted) {
      getProjectIconStore().removeProjectData(parsed.projectId);
      const sessionDir = path.join(app.getPath('userData'), 'agent', 'sessions');
      for (const conversation of conversations) {
        removeConversationSessionFiles({
          sessionDir,
          conversationId: conversation.conversationId,
          ...(conversation.sessionFile ? { sessionFile: conversation.sessionFile } : {}),
        });
      }
      forgetRemovedConversations(conversations.map((conversation) => conversation.conversationId));
    }
    return result;
  });
}
