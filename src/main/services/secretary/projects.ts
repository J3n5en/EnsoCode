// 秘书打开、新建、克隆项目：只出确认卡，确认后才建目录、登记，并加入可见项目。
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { app } from '@platform';
import type {
  SecretaryProfile,
  SecretaryProjectDraft,
  SecretaryProposal,
} from '@shared/types/secretary';
import { gitCommand } from '../../../shared/gitExecutable';
import { appendAudit } from './audit';
import type { SecretaryContext } from './secretaries';
import { SecretaryStore } from './store';
import type { SecretaryOpHandler, SecretaryOpResult } from './tools';

/** 没位置时的稳定前缀：秘书据此去问用户，不许自己猜目录 */
export const DEFAULT_PROJECT_DIR_MISSING = 'default-project-dir-missing:';

const MISSING_DIR_ERROR =
  `${DEFAULT_PROJECT_DIR_MISSING} ask the user where new projects should live, ` +
  'save it with secretary_profile_propose({ defaultProjectDir }), then retry. Do not guess a directory.';

const POSIX_SYSTEM_DIRS = [
  '/System',
  '/bin',
  '/sbin',
  '/usr',
  '/etc',
  '/private/etc',
  '/dev',
  '/Library',
];

export interface ProjectPorts {
  home: string;
  userData: string;
  now: () => number;
  newId: () => string;
  profile: () => SecretaryProfile | null | Promise<SecretaryProfile | null>;
  findProject: (
    canonicalPath: string
  ) =>
    | { projectId: string; state: string }
    | null
    | Promise<{ projectId: string; state: string } | null>;
  createProject: (targetPath: string) => Promise<{ projectId: string }>;
  saveProposal: (proposal: SecretaryProposal) => Promise<{
    proposalId: string;
    reused: boolean;
    otherPendingId?: string;
    note?: string;
  }>;
  audit: (entry: { op: string; ok: boolean; targetId?: string; detail?: string }) => void;
  cloneRepo: (input: { url: string; parentDir: string; name: string }) => Promise<void>;
  gitInit: (dir: string) => Promise<void>;
  applyProfile: (
    draft: { visibleProjectIds?: string[]; defaultProjectDir?: string | null },
    secretaryConversationId: string
  ) => Promise<{ ok: boolean; error?: string }>;
}

type ProjectProposal = Extract<SecretaryProposal, { kind: 'project' }>;

export type ConfirmedProject =
  | { ok: true; projectId: string; path: string; report: string }
  | { ok: false; error: string };

/** `~` / `~/…` 按注入的 home 展开；`~user` 不动 */
export function expandProjectPath(input: string, home: string): string {
  if (input === '~') return home;
  if (input.startsWith('~/') || input.startsWith('~\\')) return path.join(home, input.slice(2));
  return input;
}

/** 单段目录名：不能逃出父目录，也不能被当成命令行开关 */
export function projectNameProblem(name: string): string | null {
  if (
    !name ||
    name === '.' ||
    name === '..' ||
    name.startsWith('-') ||
    name.includes('/') ||
    name.includes('\\') ||
    name.includes('\0') ||
    Buffer.byteLength(name) > 255
  ) {
    return 'invalid name';
  }
  return null;
}

/**
 * 秘书克隆只接受 https、ssh:// 和 scp 形式 `user@host:path`。
 * 带凭证的地址直接拒绝，调用方不得把原文写进审计。
 */
export function cloneUrlProblem(url: string): string | null {
  if (!url || url !== url.trim() || /\s/.test(url) || url.startsWith('-')) return 'invalid url';
  if (/^[a-z][a-z0-9+.-]*:/i.test(url)) {
    if (/^https:\/\//i.test(url) || /^ssh:\/\//i.test(url)) {
      let parsed: URL;
      try {
        parsed = new URL(url);
      } catch {
        return 'invalid url';
      }
      const https = parsed.protocol === 'https:';
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'ssh:') return 'invalid url';
      if (!parsed.hostname) return 'invalid url';
      if (https ? parsed.username || parsed.password : parsed.password) return 'invalid url';
      return null;
    }
    return 'invalid url';
  }
  if (!/^[A-Za-z0-9._-]+@[A-Za-z0-9._-]+:[^\s]+$/.test(url)) return 'invalid url';
  return null;
}

export function projectLeafName(url: string): string | null {
  let leaf = '';
  if (/^https:\/\//i.test(url) || /^ssh:\/\//i.test(url)) {
    leaf = new URL(url).pathname.split('/').filter(Boolean).pop() ?? '';
  } else {
    leaf =
      url
        .slice(url.indexOf(':') + 1)
        .split('/')
        .filter(Boolean)
        .pop() ?? '';
  }
  if (leaf.endsWith('.git')) leaf = leaf.slice(0, -'.git'.length);
  return projectNameProblem(leaf) ? null : leaf;
}

/** 生产用的 git init：不经 shell，超时即失败 */
export function gitInitDirectory(dir: string): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(
      gitCommand(),
      ['init'],
      { cwd: dir, timeout: 30_000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } },
      (error) => {
        if (error) reject(error instanceof Error ? error : new Error('git init failed'));
        else resolve();
      }
    );
  });
}

function fail(error: string): { ok: false; error: string } {
  return { ok: false, error };
}

function isSystemPath(resolved: string): boolean {
  const windows = resolved.replace(/\\/g, '/');
  if (/^[a-zA-Z]:\/Windows(\/|$)/i.test(windows)) return true;
  if (/^[a-zA-Z]:\/Program Files( \(x86\))?(\/|$)/i.test(windows)) return true;
  return POSIX_SYSTEM_DIRS.some(
    (dir) => resolved === dir || resolved.startsWith(`${dir}${path.sep}`)
  );
}

function isInside(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function pathProblem(resolved: string, userData: string): string | null {
  if (resolved === path.parse(resolved).root) return 'invalid path: root';
  if (isSystemPath(resolved)) return 'invalid path: system directory';
  let dataRoot = userData;
  try {
    dataRoot = realpathSync(userData);
  } catch {
    // 应用数据目录还不存在时按字面路径比
  }
  if (dataRoot && isInside(dataRoot, resolved)) return 'invalid path: app data';
  return null;
}

function existingDirectory(
  target: string
): { ok: true; path: string } | { ok: false; error: string } {
  let resolved: string;
  try {
    resolved = realpathSync(target);
  } catch {
    return fail('invalid path: not found');
  }
  let info: ReturnType<typeof statSync>;
  try {
    info = statSync(resolved);
  } catch {
    return fail('invalid path: not found');
  }
  if (!info.isDirectory()) return fail('invalid path: not a directory');
  return { ok: true, path: resolved };
}

function absolutePath(
  raw: string,
  ports: ProjectPorts
): { ok: true; path: string } | { ok: false; error: string } {
  const expanded = expandProjectPath(raw.trim(), ports.home);
  if (!path.isAbsolute(expanded)) return fail('invalid path: relative');
  const lexical = pathProblem(path.resolve(expanded), ports.userData);
  if (lexical) return fail(lexical);
  return { ok: true, path: expanded };
}

function resolveOpen(
  raw: string,
  ports: ProjectPorts
): { ok: true; path: string } | { ok: false; error: string } {
  const abs = absolutePath(raw, ports);
  if (!abs.ok) return abs;
  const dir = existingDirectory(abs.path);
  if (!dir.ok) return dir;
  const problem = pathProblem(dir.path, ports.userData);
  return problem ? fail(problem) : dir;
}

function resolveTarget(
  parentRaw: string,
  name: string,
  ports: ProjectPorts
): { ok: true; path: string } | { ok: false; error: string } {
  const nameProblem = projectNameProblem(name);
  if (nameProblem) return fail(nameProblem);
  const abs = absolutePath(parentRaw, ports);
  if (!abs.ok) return abs;
  const parent = existingDirectory(abs.path);
  if (!parent.ok) return parent;
  const parentProblem = pathProblem(parent.path, ports.userData);
  if (parentProblem) return fail(parentProblem);
  const target = path.join(parent.path, name);
  const targetProblem = pathProblem(target, ports.userData);
  if (targetProblem) return fail(targetProblem);
  if (!existsSafe(target)) return { ok: true, path: target };
  let resolved = target;
  try {
    resolved = realpathSync(target);
  } catch {
    return fail('invalid path');
  }
  if (!isInside(parent.path, resolved)) return fail('invalid path');
  const resolvedProblem = pathProblem(resolved, ports.userData);
  return resolvedProblem ? fail(resolvedProblem) : { ok: true, path: resolved };
}

function existsSafe(target: string): boolean {
  try {
    statSync(target);
    return true;
  } catch {
    return false;
  }
}

/** missing 可以建；empty 只对创建放行；其余拒绝 */
function targetOccupancy(target: string): 'missing' | 'empty' | 'occupied' | 'not-directory' {
  let info: ReturnType<typeof statSync>;
  try {
    info = statSync(target);
  } catch {
    return 'missing';
  }
  if (!info.isDirectory()) return 'not-directory';
  return readdirSync(target).length === 0 ? 'empty' : 'occupied';
}

async function locationOf(
  params: Record<string, unknown>,
  ports: ProjectPorts
): Promise<{ ok: true; dir: string } | { ok: false; error: string }> {
  const given = typeof params.parentDir === 'string' ? params.parentDir.trim() : '';
  if (given) return { ok: true, dir: given };
  const profile = await ports.profile();
  const fallback = profile?.defaultProjectDir?.trim() ?? '';
  if (!fallback) return fail(MISSING_DIR_ERROR);
  return { ok: true, dir: fallback };
}

function awaiting(saved: Awaited<ReturnType<ProjectPorts['saveProposal']>>): SecretaryOpResult {
  return {
    ok: true,
    result: {
      status: 'awaiting_confirmation',
      proposalId: saved.proposalId,
      ...(saved.reused ? { reused: true } : {}),
      ...(saved.otherPendingId ? { otherPendingId: saved.otherPendingId } : {}),
      ...(saved.note ? { note: saved.note } : {}),
    },
  };
}

async function propose(
  ports: ProjectPorts,
  ctxConversationId: string | null,
  op: 'project_open' | 'project_create' | 'project_clone',
  draft: SecretaryProjectDraft
): Promise<SecretaryOpResult> {
  if (!ctxConversationId) return fail('invalid arguments');
  const now = ports.now();
  const saved = await ports.saveProposal({
    id: ports.newId(),
    secretaryConversationId: ctxConversationId,
    createdAt: now,
    updatedAt: now,
    status: 'pending',
    kind: 'project',
    draft,
  });
  // 审计只留动作和路径。克隆地址留在确认卡上，不进审计。
  ports.audit({
    op,
    ok: true,
    targetId: saved.proposalId,
    detail: `${draft.action} ${draft.path}${saved.reused ? ' (existing)' : ''}`,
  });
  return awaiting(saved);
}

function reject(ports: ProjectPorts, op: string, error: string): SecretaryOpResult {
  ports.audit({
    op,
    ok: false,
    detail: error.startsWith(DEFAULT_PROJECT_DIR_MISSING) ? DEFAULT_PROJECT_DIR_MISSING : error,
  });
  return fail(error);
}

async function grantVisibility(
  ports: ProjectPorts,
  proposal: ProjectProposal,
  projectId: string
): Promise<{ ok: true } | { ok: false; error: string }> {
  const profile = await ports.profile();
  const visible = profile?.visibleProjectIds;
  if (!visible || visible === 'all' || visible.includes(projectId)) return { ok: true };
  const applied = await ports.applyProfile(
    { visibleProjectIds: [...visible, projectId] },
    proposal.secretaryConversationId
  );
  return applied.ok ? { ok: true } : { ok: false, error: applied.error ?? 'profile-save-failed' };
}

function confirmed(projectId: string, target: string): ConfirmedProject {
  return {
    ok: true,
    projectId,
    path: target,
    report: `projectId=${projectId} path=${target}`,
  };
}

export async function confirmProject(
  ports: ProjectPorts,
  proposal: ProjectProposal
): Promise<ConfirmedProject> {
  const draft = proposal.draft;
  try {
    if (draft.action === 'open') {
      const located = resolveOpen(draft.path, ports);
      if (!located.ok) return located;
      if (located.path !== draft.path) return fail('invalid path');
      const created = await ports.createProject(located.path);
      const granted = await grantVisibility(ports, proposal, created.projectId);
      if (!granted.ok) return fail(granted.error ?? 'profile-save-failed');
      return confirmed(created.projectId, located.path);
    }
    const parent = path.dirname(draft.path);
    const name = path.basename(draft.path);
    const located = resolveTarget(parent, name, ports);
    if (!located.ok) return located;
    if (located.path !== draft.path) return fail('invalid path');
    if (draft.action === 'create') {
      const occupancy = targetOccupancy(draft.path);
      if (occupancy === 'occupied' || occupancy === 'not-directory')
        return fail('target not empty');
      if (occupancy === 'missing') mkdirSync(draft.path);
      if (draft.gitInit) await ports.gitInit(draft.path);
    } else {
      if (cloneUrlProblem(draft.url)) return fail('invalid url');
      if (existsSafe(draft.path)) return fail('target exists');
      await ports.cloneRepo({ url: draft.url, parentDir: parent, name });
    }
    const created = await ports.createProject(draft.path);
    const granted = await grantVisibility(ports, proposal, created.projectId);
    if (!granted.ok) return fail(granted.error ?? 'profile-save-failed');
    return confirmed(created.projectId, draft.path);
  } catch (error) {
    const message = error instanceof Error ? error.message : 'project failed';
    return fail(message);
  }
}

export function projectHandlers(ports: ProjectPorts): {
  project_open: SecretaryOpHandler;
  project_create: SecretaryOpHandler;
  project_clone: SecretaryOpHandler;
} {
  return {
    async project_open(params, ctx) {
      const raw = params.path;
      if (typeof raw !== 'string' || !raw.trim())
        return reject(ports, 'project_open', 'invalid path');
      const located = resolveOpen(raw, ports);
      if (!located.ok) return reject(ports, 'project_open', located.error);
      const found = await ports.findProject(located.path);
      const profile = await ports.profile();
      const visible = profile?.visibleProjectIds;
      const shown =
        found?.state === 'active' &&
        (visible === 'all' || (Array.isArray(visible) && visible.includes(found.projectId)));
      if (found && shown) {
        return { ok: true, result: { status: 'exists', projectId: found.projectId } };
      }
      return propose(ports, ctx.secretaryConversationId, 'project_open', {
        action: 'open',
        path: located.path,
      });
    },
    async project_create(params, ctx) {
      const name = typeof params.name === 'string' ? params.name.trim() : '';
      const nameProblem = projectNameProblem(name);
      if (nameProblem) return reject(ports, 'project_create', nameProblem);
      const parent = await locationOf(params, ports);
      if (!parent.ok) return reject(ports, 'project_create', parent.error);
      const located = resolveTarget(parent.dir, name, ports);
      if (!located.ok) return reject(ports, 'project_create', located.error);
      const occupancy = targetOccupancy(located.path);
      if (occupancy === 'occupied' || occupancy === 'not-directory') {
        return reject(ports, 'project_create', 'target not empty');
      }
      return propose(ports, ctx.secretaryConversationId, 'project_create', {
        action: 'create',
        path: located.path,
        gitInit: params.gitInit !== false,
      });
    },
    async project_clone(params, ctx) {
      const url = typeof params.url === 'string' ? params.url : '';
      if (cloneUrlProblem(url)) return reject(ports, 'project_clone', 'invalid url');
      const requested = typeof params.name === 'string' ? params.name.trim() : '';
      const name = requested || projectLeafName(url) || '';
      if (projectNameProblem(name)) return reject(ports, 'project_clone', 'invalid name');
      const parent = await locationOf(params, ports);
      if (!parent.ok) return reject(ports, 'project_clone', parent.error);
      const located = resolveTarget(parent.dir, name, ports);
      if (!located.ok) return reject(ports, 'project_clone', located.error);
      if (existsSafe(located.path)) return reject(ports, 'project_clone', 'target exists');
      return propose(ports, ctx.secretaryConversationId, 'project_clone', {
        action: 'clone',
        path: located.path,
        url,
      });
    },
  };
}

/** 确认阶段用的端口：登记走注册表，克隆走 gitClone，可见性走档案保存 */
export function projectPortsForConfirm(input: {
  now: () => number;
  newId: () => string;
  profile: ProjectPorts['profile'];
  applyProfile: ProjectPorts['applyProfile'];
}): ProjectPorts {
  return {
    home: homedir(),
    userData: app.getPath('userData'),
    now: input.now,
    newId: input.newId,
    profile: input.profile,
    findProject: findActiveLocalProject,
    createProject: registerProject,
    saveProposal: async () => {
      throw new Error('project proposal is already saved');
    },
    audit: () => {},
    cloneRepo: cloneWithGit,
    gitInit: gitInitDirectory,
    applyProfile: input.applyProfile,
  };
}

async function findActiveLocalProject(
  canonicalPath: string
): Promise<{ projectId: string; state: string } | null> {
  const { getSourceAuthorityRegistry } = await import('../../ipc/agent');
  const project = getSourceAuthorityRegistry()
    ?.projection()
    .projects.find(
      (item) =>
        item.canonicalPath === canonicalPath &&
        item.state === 'active' &&
        (item.kind === undefined || item.kind === 'local')
    );
  return project ? { projectId: project.projectId, state: project.state } : null;
}

async function registerProject(targetPath: string): Promise<{ projectId: string }> {
  const { getSourceAuthorityRegistry } = await import('../../ipc/agent');
  const registry = getSourceAuthorityRegistry();
  if (!registry) throw new Error('registry unavailable');
  const created = registry.createProject({ requestId: randomUUID(), path: targetPath });
  if (!created.accepted) throw new Error(created.error);
  return { projectId: created.value.projectId };
}

async function cloneWithGit(input: {
  url: string;
  parentDir: string;
  name: string;
}): Promise<void> {
  const { gitClone } = await import('../gitClone');
  const result = await gitClone({ url: input.url, parentDir: input.parentDir, name: input.name });
  if (!result.ok) throw new Error(result.error);
}

export function projectHandlersFor(ctx: SecretaryContext): ReturnType<typeof projectHandlers> {
  return projectHandlers({
    ...projectPortsForConfirm({
      now: () => Date.now(),
      newId: () => randomUUID(),
      profile: () => new SecretaryStore(ctx.dir).profile(),
      applyProfile: async (draft, secretaryConversationId) => {
        const { dispatchPortsFor } = await import('./dispatch');
        return dispatchPortsFor(ctx).applyProfile(draft, secretaryConversationId);
      },
    }),
    saveProposal: async (proposal) => {
      const { saveProjectProposal, dispatchPortsFor } = await import('./dispatch');
      return saveProjectProposal(proposal, dispatchPortsFor(ctx));
    },
    audit: (entry) => {
      appendAudit(ctx.dir, {
        at: Date.now(),
        secretaryConversationId: null,
        op: entry.op,
        ok: entry.ok,
        ...(entry.targetId ? { targetId: entry.targetId } : {}),
        ...(entry.detail ? { detail: entry.detail.slice(0, 200) } : {}),
      });
    },
  });
}
