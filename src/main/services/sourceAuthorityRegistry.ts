import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { resolveSshTarget } from '@shared/ssh';
import type {
  AuthorityMutationResult,
  ConversationAuthority,
  ConversationAuthorityProjection,
  ConversationAuthorityRequest,
  ConversationBotBinding,
  CreateConversationAuthorityRequest,
  CreateProjectAuthorityRequest,
  ModelRef,
  ProjectAuthority,
  ProjectAuthorityProjection,
  RemoveProjectAuthorityRequest,
  SelectProjectAuthorityRequest,
  SourceAuthorityProjection,
  UpdateConversationSelectionRequest,
} from '@shared/types/agent';

interface PersistedAuthority {
  migrationVersion: 1;
  projects: ProjectAuthority[];
  conversations: ConversationAuthority[];
}

export interface SourceAuthorityRegistryOptions {
  registryFile: string;
  legacySettings?: () => Record<string, unknown> | null;
  safeSessionRoot?: string;
  randomUuid?: () => string;
  onChanged?: (projection: SourceAuthorityProjection) => void;
  resolveSshConnection?: (id: string) => { host: string; user?: string; name?: string } | null;
}

const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

/**
 * 规范化远端项目绝对路径：去重复/尾斜杠。本机无法 realpath 远端路径，
 * 所以拒绝一切需要解析的形态（相对路径、~、. / ..分量），只收字面绝对路径。
 */
export function normalizeRemoteProjectPath(value: string): string | null {
  if (!value.startsWith('/')) return null;
  const segments = value.split('/').filter((s) => s.length > 0);
  if (segments.some((s) => s === '.' || s === '..')) return null;
  return segments.length === 0 ? '/' : `/${segments.join('/')}`;
}

const validId = (value: unknown): value is string =>
  typeof value === 'string' &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);

function projectIdentity(
  project: Pick<ProjectAuthority, 'kind' | 'canonicalPath' | 'sshConnectionId'>
): string {
  if (project.kind === 'ssh') return `ssh:${project.sshConnectionId}:${project.canonicalPath}`;
  if (project.kind === 'scratch') return `scratch:${project.canonicalPath}`;
  if (project.kind === 'secretary') return `secretary:${project.canonicalPath}`;
  if (project.kind === 'bot-home') return `bot-home:${project.canonicalPath}`;
  return `local:${localPathIdentity(project.canonicalPath)}`;
}

/**
 * Windows 上 fs.realpathSync 原样保留输入的盘符大小写与分隔符，`c:\x` 与 `C:\x` 会成两个项目。
 * 身份只规范盘符和分隔符；路径组件保留大小写（Windows 目录可以开启大小写敏感）。
 */
function localPathIdentity(canonicalPath: string): string {
  if (process.platform !== 'win32') return canonicalPath;
  return path.win32
    .normalize(canonicalPath)
    .replace(/^[a-z]:/i, (drive) => drive.toLowerCase())
    .replace(/\\+$/, '');
}

function normalizeStoredProject(project: ProjectAuthority): { canonicalPath: string } {
  if (project.kind === 'ssh') {
    const canonicalPath = normalizeRemoteProjectPath(project.canonicalPath);
    return { canonicalPath: canonicalPath ?? project.canonicalPath };
  }
  try {
    const canonicalPath = realpathSync(project.canonicalPath);
    if (!statSync(canonicalPath).isDirectory()) return { canonicalPath: project.canonicalPath };
    return { canonicalPath };
  } catch {
    return { canonicalPath: project.canonicalPath };
  }
}

export class SourceAuthorityRegistry {
  private readonly projects = new Map<string, ProjectAuthority>();
  private readonly conversations = new Map<string, ConversationAuthority>();
  private readonly randomUuid: () => string;
  private _revision = 0;

  get revision(): number {
    return this._revision;
  }

  constructor(private readonly options: SourceAuthorityRegistryOptions) {
    this.randomUuid = options.randomUuid ?? randomUUID;
    if (!this.load()) this.migrateLegacy(options.legacySettings?.());
    if (this.normalizeLoadedProjects()) this.commit();
  }

  private hydrateProject(value: ProjectAuthority): ProjectAuthority {
    if (value.kind !== 'ssh' || !value.sshConnectionId) return { ...value };
    const connection = this.options.resolveSshConnection?.(value.sshConnectionId);
    if (!connection) return { ...value };
    return {
      ...value,
      sshHost: resolveSshTarget(connection),
      ...(connection.name ? { sshConnectionName: connection.name } : {}),
    };
  }

  projection(): SourceAuthorityProjection {
    return {
      projects: [...this.projects.values()].map((value) => this.hydrateProject(value)),
      conversations: [...this.conversations.values()].map((value) => this.copyConversation(value)),
    };
  }

  /** renderer / 手机可见部分：不含 bot-home 项目与 bot 会话 */
  rendererProjection(): SourceAuthorityProjection {
    const full = this.projection();
    return {
      projects: full.projects.filter((project) => project.kind !== 'bot-home'),
      conversations: full.conversations.filter((conversation) => !conversation.bot),
    };
  }

  botConversations(): ConversationAuthorityProjection[] {
    return [...this.conversations.values()]
      .filter((conversation) => conversation.bot)
      .map((conversation) => this.copyConversation(conversation));
  }

  project(projectId: string): ProjectAuthority | undefined {
    const value = this.projects.get(projectId);
    return value ? this.hydrateProject(value) : undefined;
  }

  conversation(conversationId: string): ConversationAuthority | undefined {
    const value = this.conversations.get(conversationId);
    return value ? this.copyConversation(value) : undefined;
  }

  /** 启动合并掉的重复项目及其仍有效的保留项目；每次启动都能重算，供 worktree 登记补迁 */
  mergedProjects(): { projectId: string; keeper: ProjectAuthority }[] {
    return [...this.projects.values()].flatMap((project) => {
      const keeper = project.mergedInto ? this.projects.get(project.mergedInto) : undefined;
      return project.state === 'removed' && keeper?.state === 'active'
        ? [{ projectId: project.projectId, keeper: { ...keeper } }]
        : [];
    });
  }

  createProject(
    request: CreateProjectAuthorityRequest
  ): AuthorityMutationResult<ProjectAuthorityProjection> {
    if (request.kind === 'bot-home') {
      return { accepted: false, error: 'Project kind is reserved.' };
    }
    if (request.kind === 'scratch') {
      return { accepted: false, error: 'Project kind is reserved.' };
    }
    if (request.kind === 'secretary') {
      return { accepted: false, error: 'Project kind is reserved.' };
    }
    try {
      return request.kind === 'ssh'
        ? this.createSshProject(request)
        : this.createLocalProject(request);
    } catch (error) {
      return { accepted: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  private createLocalProject(
    request: CreateProjectAuthorityRequest
  ): AuthorityMutationResult<ProjectAuthorityProjection> {
    const canonicalPath = realpathSync(request.path);
    if (!statSync(canonicalPath).isDirectory()) throw new Error('Project path is not a directory.');
    const existing = this.findActiveByIdentity(projectIdentity({ canonicalPath }));
    if (existing) return { accepted: true, value: { ...existing } };
    return this.insertProject({
      projectId: this.randomUuid(),
      canonicalPath,
      state: 'active',
      version: 1,
    });
  }

  /** 仅 Main：把 Bot 工作区目录登记为隐藏项目（按路径幂等，目录不存在则创建） */
  ensureBotHomeProject(dir: string): ProjectAuthorityProjection | undefined {
    try {
      mkdirSync(dir, { recursive: true });
      const canonicalPath = realpathSync(dir);
      const existing = this.findActiveByIdentity(`bot-home:${canonicalPath}`);
      if (existing) return { ...existing };
      const inserted = this.insertProject({
        projectId: this.randomUuid(),
        canonicalPath,
        kind: 'bot-home',
        state: 'active',
        version: 1,
      });
      return inserted.accepted ? inserted.value : undefined;
    } catch {
      return undefined;
    }
  }

  /** 仅 Main：把临时会话根目录登记为 scratch 项目（按路径幂等，目录不存在则创建） */
  ensureScratchProject(dir: string): ProjectAuthorityProjection | undefined {
    try {
      mkdirSync(dir, { recursive: true });
      const canonicalPath = realpathSync(dir);
      const existing = this.findActiveByIdentity(`scratch:${canonicalPath}`);
      if (existing) return { ...existing };
      const inserted = this.insertProject({
        projectId: this.randomUuid(),
        canonicalPath,
        kind: 'scratch',
        state: 'active',
        version: 1,
      });
      return inserted.accepted ? inserted.value : undefined;
    } catch {
      return undefined;
    }
  }

  /** 仅 Main：把秘书工作区登记为隐藏项目（按路径幂等，目录不存在则创建） */
  ensureSecretaryProject(dir: string): ProjectAuthorityProjection | undefined {
    try {
      mkdirSync(dir, { recursive: true });
      const canonicalPath = realpathSync(dir);
      const existing = this.findActiveByIdentity(`secretary:${canonicalPath}`);
      if (existing) return { ...existing };
      const inserted = this.insertProject({
        projectId: this.randomUuid(),
        canonicalPath,
        kind: 'secretary',
        state: 'active',
        version: 1,
      });
      return inserted.accepted ? inserted.value : undefined;
    } catch {
      return undefined;
    }
  }

  /** 删除秘书时撤掉它的隐藏项目：只认 secretary 类，不碰用户项目 */
  removeSecretaryProject(projectId: string): boolean {
    const project = this.projects.get(projectId);
    if (project?.kind !== 'secretary' || project.state !== 'active') return false;
    this.markProjectRemoved(project);
    this.commit();
    return true;
  }

  removeBotHomeProject(projectId: string): boolean {
    const project = this.projects.get(projectId);
    if (project?.kind !== 'bot-home' || project.state !== 'active') return false;
    this.markProjectRemoved(project);
    this.commit();
    return true;
  }

  botHomeProject(dir: string): ProjectAuthorityProjection | undefined {
    try {
      const existing = this.findActiveByIdentity(`bot-home:${realpathSync(dir)}`);
      return existing ? { ...existing } : undefined;
    } catch {
      return undefined;
    }
  }

  /** 远端目录存在性由 IPC handler 先行 ssh 校验（registry 保持同步契约），这里只做路径规范化与去重 */
  private createSshProject(
    request: CreateProjectAuthorityRequest
  ): AuthorityMutationResult<ProjectAuthorityProjection> {
    const connectionId = request.sshConnectionId;
    if (typeof connectionId !== 'string' || connectionId.length === 0) {
      return { accepted: false, error: 'Remote project requires an SSH connection.' };
    }
    const connection = this.options.resolveSshConnection?.(connectionId);
    if (!connection) return { accepted: false, error: 'SSH 连接不存在。' };
    const sshHost = resolveSshTarget(connection);
    const canonicalPath = normalizeRemoteProjectPath(request.path);
    if (!canonicalPath) return { accepted: false, error: 'Remote project path must be absolute.' };
    const existing = this.findActiveByIdentity(`ssh:${connectionId}:${canonicalPath}`);
    if (existing) return { accepted: true, value: this.hydrateProject(existing) };
    return this.insertProject({
      projectId: this.randomUuid(),
      canonicalPath,
      kind: 'ssh',
      sshHost,
      sshConnectionId: connectionId,
      state: 'active',
      version: 1,
    });
  }

  notifyProjection(): void {
    this.options.onChanged?.(this.rendererProjection());
  }

  sshConnectionInUse(connectionId: string): boolean {
    return [...this.projects.values()].some(
      (project) =>
        project.state === 'active' &&
        project.kind === 'ssh' &&
        project.sshConnectionId === connectionId
    );
  }

  private insertProject(
    value: ProjectAuthority
  ): AuthorityMutationResult<ProjectAuthorityProjection> {
    this.projects.set(value.projectId, value);
    this.commit();
    return { accepted: true, value: this.hydrateProject(value) };
  }

  selectProject(
    request: SelectProjectAuthorityRequest
  ): AuthorityMutationResult<ProjectAuthorityProjection> {
    const project = this.projects.get(request.projectId);
    return project &&
      project.kind !== 'bot-home' &&
      project.state === 'active' &&
      project.version === request.version
      ? { accepted: true, value: this.hydrateProject(project) }
      : { accepted: false, error: 'Project authority is stale or unavailable.' };
  }

  removeProject(
    request: RemoveProjectAuthorityRequest
  ): AuthorityMutationResult<ProjectAuthorityProjection> {
    const project = this.projects.get(request.projectId);
    if (
      project?.state !== 'active' ||
      project.kind === 'bot-home' ||
      project.kind === 'scratch' ||
      project.kind === 'secretary' ||
      project.version !== request.version
    ) {
      return { accepted: false, error: 'Project authority is stale or unavailable.' };
    }
    this.markProjectRemoved(project);
    this.commit();
    return { accepted: true, value: { ...project } };
  }

  private markProjectRemoved(project: ProjectAuthority): void {
    project.state = 'removed';
    project.version += 1;
    for (const conversation of this.conversations.values()) {
      if (conversation.projectId === project.projectId && conversation.lifecycle !== 'ended') {
        conversation.lifecycle = 'ended';
        conversation.version += 1;
      }
    }
  }

  createConversation(
    request: CreateConversationAuthorityRequest
  ): AuthorityMutationResult<ConversationAuthorityProjection> {
    const project = this.projects.get(request.projectId);
    if (
      project?.state !== 'active' ||
      project.kind === 'bot-home' ||
      project.version !== request.projectVersion
    ) {
      return { accepted: false, error: 'Project authority is stale or unavailable.' };
    }
    if (request.conversationId) {
      if (!validId(request.conversationId)) {
        return { accepted: false, error: 'Conversation authority is stale or unavailable.' };
      }
      const existing = this.conversations.get(request.conversationId);
      if (existing) {
        return existing.projectId === project.projectId &&
          existing.kind === 'root' &&
          existing.lifecycle !== 'ended' &&
          !existing.bot
          ? { accepted: true, value: this.copyConversation(existing) }
          : { accepted: false, error: 'Conversation authority is stale or unavailable.' };
      }
    }
    // 分叉会复制父会话的正文到新 jsonl：父会话隐身就连同分叉一起隐，否则那段正文
    // 会顺着分叉重新进记忆。用户仍可显式把分叉切回可见
    const inheritsHidden =
      request.forkedFrom !== undefined &&
      this.conversations.get(request.forkedFrom.conversationId)?.memoryHidden === true;
    const value: ConversationAuthority = {
      conversationId: request.conversationId ?? this.randomUuid(),
      projectId: project.projectId,
      kind: 'root',
      lifecycle: 'draft',
      version: 1,
      ...(request.forkedFrom ? { forkedFrom: { ...request.forkedFrom } } : {}),
      ...(request.memoryHidden || inheritsHidden ? { memoryHidden: true as const } : {}),
    };
    this.conversations.set(value.conversationId, value);
    this.commit();
    return { accepted: true, value: this.copyConversation(value) };
  }

  /** 仅 Main：为 Bot 成员新建根会话（项目须 active 且不是 ssh） */
  createBotConversation(
    projectId: string,
    bot: ConversationBotBinding
  ): ConversationAuthorityProjection | undefined {
    const project = this.projects.get(projectId);
    if (project?.state !== 'active' || project.kind === 'ssh') return undefined;
    const value: ConversationAuthority = {
      conversationId: this.randomUuid(),
      projectId,
      kind: 'root',
      lifecycle: 'draft',
      version: 1,
      bot: { ...bot },
    };
    this.conversations.set(value.conversationId, value);
    this.commit();
    return this.copyConversation(value);
  }

  endBotConversation(conversationId: string): ConversationAuthorityProjection | undefined {
    const conversation = this.conversations.get(conversationId);
    if (!conversation?.bot) return undefined;
    if (conversation.lifecycle !== 'ended') {
      conversation.lifecycle = 'ended';
      conversation.version += 1;
      this.commit();
    }
    return this.copyConversation(conversation);
  }

  /** 仅 Main：私聊切回旧对话时重新打开（所属项目须仍 active） */
  reopenBotConversation(conversationId: string): ConversationAuthorityProjection | undefined {
    const conversation = this.conversations.get(conversationId);
    if (!conversation?.bot) return undefined;
    if (this.projects.get(conversation.projectId)?.state !== 'active') return undefined;
    if (conversation.lifecycle === 'ended') {
      conversation.lifecycle = conversation.sessionFile ? 'ready' : 'draft';
      conversation.version += 1;
      this.commit();
    }
    return this.copyConversation(conversation);
  }

  removeBotConversation(conversationId: string): ConversationAuthorityProjection | undefined {
    const conversation = this.conversations.get(conversationId);
    if (!conversation?.bot) return undefined;
    this.conversations.delete(conversationId);
    this.commit();
    return this.copyConversation(conversation);
  }

  selectConversation(
    request: ConversationAuthorityRequest
  ): AuthorityMutationResult<ConversationAuthorityProjection> {
    const conversation = this.currentConversation(request);
    return conversation
      ? { accepted: true, value: this.copyConversation(conversation) }
      : { accepted: false, error: 'Conversation authority is stale or unavailable.' };
  }

  endConversation(
    request: ConversationAuthorityRequest
  ): AuthorityMutationResult<ConversationAuthorityProjection> {
    const conversation = this.currentConversation(request);
    if (!conversation)
      return { accepted: false, error: 'Conversation authority is stale or unavailable.' };
    conversation.lifecycle = 'ended';
    conversation.version += 1;
    this.commit();
    return { accepted: true, value: this.copyConversation(conversation) };
  }

  removeConversation(
    request: ConversationAuthorityRequest
  ): AuthorityMutationResult<ConversationAuthorityProjection> {
    const conversation = this.conversations.get(request.conversationId);
    if (!conversation || conversation.bot || conversation.version !== request.version) {
      return { accepted: false, error: 'Conversation authority is stale or unavailable.' };
    }
    this.conversations.delete(conversation.conversationId);
    this.commit();
    return { accepted: true, value: this.copyConversation(conversation) };
  }

  /** 切换隐身：只存 true，取消即删键。同值请求幂等，不升 version、不落盘 */
  setConversationMemoryHidden(
    conversationId: string,
    version: number,
    memoryHidden: boolean
  ): AuthorityMutationResult<ConversationAuthorityProjection> {
    const conversation = this.conversations.get(conversationId);
    if (!conversation || conversation.bot || conversation.version !== version) {
      return { accepted: false, error: 'Conversation authority is stale or unavailable.' };
    }
    if ((conversation.memoryHidden === true) === memoryHidden) {
      return { accepted: true, value: this.copyConversation(conversation) };
    }
    if (memoryHidden) conversation.memoryHidden = true;
    else delete conversation.memoryHidden;
    conversation.version += 1;
    this.commit();
    return { accepted: true, value: this.copyConversation(conversation) };
  }

  /**
   * 隐身会话的全部键：会话 id、当前 sessionFile 与 previousSessionFiles 里的旧代 jsonl 路径。
   * 同一集合里既有 id 又有路径；记忆读侧排除命中其中任一项的会话。
   */
  memoryHiddenSessionKeys(): ReadonlySet<string> {
    const keys = new Set<string>();
    for (const conversation of this.conversations.values()) {
      if (conversation.memoryHidden !== true) continue;
      keys.add(conversation.conversationId);
      if (conversation.sessionFile) keys.add(conversation.sessionFile);
      for (const file of conversation.previousSessionFiles ?? []) keys.add(file);
    }
    return keys;
  }

  moveConversation(
    conversationId: string,
    targetProjectId: string,
    options?: { running?: boolean; worktreeBusy?: boolean; forkPending?: boolean }
  ): AuthorityMutationResult<ConversationAuthorityProjection> {
    const conversation = this.conversations.get(conversationId);
    if (!conversation || conversation.bot) {
      return { accepted: false, error: 'not-found' };
    }
    if (this.projects.get(conversation.projectId)?.kind === 'secretary') {
      return { accepted: false, error: 'source-secretary' };
    }
    const targetError = this.moveTargetError(targetProjectId);
    if (targetError) return { accepted: false, error: targetError };
    if (conversation.projectId === targetProjectId) {
      return { accepted: true, value: this.copyConversation(conversation) };
    }
    if (options?.running) {
      return { accepted: false, error: 'running' };
    }
    if (options?.worktreeBusy) {
      return { accepted: false, error: 'worktree-busy' };
    }
    if (options?.forkPending) {
      return { accepted: false, error: 'fork-pending' };
    }
    conversation.projectId = targetProjectId;
    conversation.version += 1;
    this.commit();
    return { accepted: true, value: this.copyConversation(conversation) };
  }

  /** 批量改挂：目标不可用整批拒绝；逐条拒绝的跳过并回报；被接受的一次落盘、一次广播 */
  moveConversations(
    requests: readonly {
      conversationId: string;
      running?: boolean;
      worktreeBusy?: boolean;
      forkPending?: boolean;
    }[],
    targetProjectId: string
  ): AuthorityMutationResult<{
    moved: string[];
    skipped: { conversationId: string; error: string }[];
  }> {
    const targetError = this.moveTargetError(targetProjectId);
    if (targetError) return { accepted: false, error: targetError };
    const moved: string[] = [];
    const skipped: { conversationId: string; error: string }[] = [];
    for (const { conversationId, running, worktreeBusy, forkPending } of requests) {
      const conversation = this.conversations.get(conversationId);
      const error =
        !conversation || conversation.bot || conversation.lifecycle === 'ended'
          ? 'not-found'
          : this.projects.get(conversation.projectId)?.kind === 'secretary'
            ? 'source-secretary'
            : running
              ? 'running'
              : worktreeBusy
                ? 'worktree-busy'
                : forkPending
                  ? 'fork-pending'
                  : undefined;
      if (error || !conversation) {
        skipped.push({ conversationId, error: error ?? 'not-found' });
        continue;
      }
      if (conversation.projectId === targetProjectId) continue;
      conversation.projectId = targetProjectId;
      conversation.version += 1;
      moved.push(conversationId);
    }
    if (moved.length > 0) this.commit();
    return { accepted: true, value: { moved, skipped } };
  }

  private moveTargetError(targetProjectId: string): string | undefined {
    const target = this.projects.get(targetProjectId);
    if (target?.state !== 'active' || target.kind === 'bot-home' || target.kind === 'secretary') {
      return 'target-unavailable';
    }
    if (target.kind === 'scratch') return 'target-scratch';
    return undefined;
  }

  /** 仅 Main：整批登记复制出的根会话，一次落盘、一次广播；任一条不合法则整批拒绝 */
  insertConversations(
    targetProjectId: string,
    records: readonly Pick<
      ConversationAuthority,
      'conversationId' | 'lifecycle' | 'sessionFile' | 'selection' | 'forkedFrom' | 'memoryHidden'
    >[]
  ): AuthorityMutationResult<string[]> {
    const targetError = this.moveTargetError(targetProjectId);
    if (targetError) return { accepted: false, error: targetError };
    const ids = new Set(records.map((record) => record.conversationId));
    if (
      ids.size !== records.length ||
      records.some(
        (record) =>
          !validId(record.conversationId) ||
          this.conversations.has(record.conversationId) ||
          record.lifecycle === 'ended'
      )
    ) {
      return { accepted: false, error: 'invalid' };
    }
    for (const record of records) {
      this.conversations.set(record.conversationId, {
        conversationId: record.conversationId,
        projectId: targetProjectId,
        kind: 'root',
        lifecycle: record.lifecycle,
        version: 1,
        ...(record.sessionFile ? { sessionFile: record.sessionFile } : {}),
        ...(record.selection ? { selection: { ...record.selection } } : {}),
        ...(record.forkedFrom ? { forkedFrom: { ...record.forkedFrom } } : {}),
        ...(record.memoryHidden ? { memoryHidden: true as const } : {}),
      });
    }
    if (records.length > 0) this.commit();
    return { accepted: true, value: [...ids] };
  }

  /** 仅 Main：撤回 insertConversations 登记的会话（复制失败回滚） */
  discardConversations(conversationIds: readonly string[]): void {
    let changed = false;
    for (const id of conversationIds) changed = this.conversations.delete(id) || changed;
    if (changed) this.commit();
  }

  updateSelection(
    request: UpdateConversationSelectionRequest
  ): AuthorityMutationResult<ConversationAuthorityProjection> {
    const conversation = this.currentConversation(request);
    if (!conversation)
      return { accepted: false, error: 'Conversation authority is stale or unavailable.' };
    const revision = (conversation.selection?.revision ?? 0) + 1;
    conversation.selection = { ...request.selection, revision };
    conversation.version += 1;
    this.commit();
    return { accepted: true, value: this.copyConversation(conversation) };
  }

  markReady(
    conversationId: string,
    sessionFile: string,
    model: ModelRef,
    forkedFrom?: ConversationAuthority['forkedFrom']
  ): void {
    const conversation = this.conversations.get(conversationId);
    if (!conversation || conversation.lifecycle === 'ended') return;
    const sameModel =
      conversation.selection?.providerId === model.providerId &&
      conversation.selection?.modelId === model.modelId;
    const sameFork =
      !forkedFrom ||
      (conversation.forkedFrom?.conversationId === forkedFrom.conversationId &&
        conversation.forkedFrom?.entryId === forkedFrom.entryId);
    // 幂等：相同 sessionFile 且元数据未变化时直接返回，不重复提交/入栈
    if (
      conversation.lifecycle === 'ready' &&
      conversation.sessionFile === sessionFile &&
      sameModel &&
      sameFork
    ) {
      return;
    }
    conversation.lifecycle = 'ready';
    conversation.sessionFile = sessionFile;
    if (forkedFrom) conversation.forkedFrom = { ...forkedFrom };
    if (!sameModel) {
      conversation.selection = { ...model, revision: (conversation.selection?.revision ?? 0) + 1 };
    }
    conversation.version += 1;
    this.commit();
  }

  /**
   * 上下文换代：把当前 sessionFile 推入 previousSessionFiles（从旧到新），再切换到新文件。
   * 幂等：新文件已经是当前 sessionFile 时什么都不做。
   */
  rotateSessionFile(conversationId: string, newSessionFile: string): boolean {
    const conversation = this.conversations.get(conversationId);
    if (!conversation || conversation.lifecycle === 'ended' || !newSessionFile) return false;
    if (conversation.sessionFile === newSessionFile) return false;
    const previous = conversation.previousSessionFiles
      ? [...conversation.previousSessionFiles]
      : [];
    if (conversation.sessionFile && !previous.includes(conversation.sessionFile)) {
      previous.push(conversation.sessionFile);
    }
    if (previous.length > 0) conversation.previousSessionFiles = previous;
    conversation.lifecycle = 'ready';
    conversation.sessionFile = newSessionFile;
    conversation.version += 1;
    this.commit();
    return true;
  }

  private currentConversation(request: ConversationAuthorityRequest): ConversationAuthority | null {
    const conversation = this.conversations.get(request.conversationId);
    const project = conversation ? this.projects.get(conversation.projectId) : undefined;
    return conversation &&
      !conversation.bot &&
      conversation.lifecycle !== 'ended' &&
      conversation.version === request.version &&
      project?.state === 'active'
      ? conversation
      : null;
  }

  private copyConversation(value: ConversationAuthority): ConversationAuthorityProjection {
    return {
      ...value,
      ...(value.previousSessionFiles
        ? { previousSessionFiles: [...value.previousSessionFiles] }
        : {}),
      ...(value.selection ? { selection: { ...value.selection } } : {}),
      ...(value.forkedFrom ? { forkedFrom: { ...value.forkedFrom } } : {}),
      ...(value.bot ? { bot: { ...value.bot } } : {}),
    };
  }

  private commit(): void {
    this._revision++;
    mkdirSync(path.dirname(this.options.registryFile), { recursive: true });
    const temporary = `${this.options.registryFile}.tmp`;
    const state: PersistedAuthority = {
      migrationVersion: 1,
      projects: [...this.projects.values()],
      conversations: [...this.conversations.values()],
    };
    writeFileSync(temporary, JSON.stringify(state), { encoding: 'utf8', mode: 0o600 });
    renameSync(temporary, this.options.registryFile);
    this.options.onChanged?.(this.rendererProjection());
  }

  private findActiveByIdentity(identity: string): ProjectAuthority | undefined {
    return [...this.projects.values()].find(
      (project) => project.state === 'active' && projectIdentity(project) === identity
    );
  }

  /** 把磁盘/遗留数据折成当前身份：规范化路径，同身份只留最早一条，会话并过去。 */
  private normalizeLoadedProjects(): boolean {
    let changed = false;
    const keepers = new Map<string, ProjectAuthority>();
    const remap = new Map<string, string>();
    for (const project of this.projects.values()) {
      const normalized = normalizeStoredProject(project);
      if (normalized.canonicalPath !== project.canonicalPath) {
        project.canonicalPath = normalized.canonicalPath;
        changed = true;
      }
      if (project.state !== 'active') continue;
      const identity = projectIdentity(project);
      const keeper = keepers.get(identity);
      if (!keeper) {
        keepers.set(identity, project);
        continue;
      }
      project.state = 'removed';
      project.version += 1;
      project.mergedInto = keeper.projectId;
      remap.set(project.projectId, keeper.projectId);
      changed = true;
    }
    for (const conversation of this.conversations.values()) {
      const nextProjectId = remap.get(conversation.projectId);
      if (!nextProjectId) continue;
      conversation.projectId = nextProjectId;
      conversation.version += 1;
      changed = true;
    }
    return changed;
  }

  private load(): boolean {
    if (!existsSync(this.options.registryFile)) return false;
    try {
      const parsed = JSON.parse(
        readFileSync(this.options.registryFile, 'utf8')
      ) as PersistedAuthority;
      if (
        parsed.migrationVersion !== 1 ||
        !Array.isArray(parsed.projects) ||
        !Array.isArray(parsed.conversations)
      )
        return false;
      for (const project of parsed.projects) {
        if (validId(project.projectId) && typeof project.canonicalPath === 'string')
          this.projects.set(project.projectId, project);
      }
      for (const conversation of parsed.conversations) {
        if (
          validId(conversation.conversationId) &&
          this.projects.has(conversation.projectId) &&
          conversation.kind === 'root'
        ) {
          if (conversation.previousSessionFiles !== undefined) {
            const validPrev = Array.isArray(conversation.previousSessionFiles)
              ? conversation.previousSessionFiles.filter(
                  (item): item is string => typeof item === 'string' && item.length > 0
                )
              : [];
            if (validPrev.length > 0) conversation.previousSessionFiles = validPrev;
            else delete conversation.previousSessionFiles;
          }
          this.conversations.set(conversation.conversationId, conversation);
        }
      }
      return true;
    } catch {
      return false;
    }
  }

  private migrateLegacy(settings: Record<string, unknown> | null | undefined): void {
    const state = record(record(settings?.['enso-settings'])?.state);
    const projects = Array.isArray(state?.projects) ? state.projects : [];
    const remap = new Map<string, string>();
    for (const raw of projects) {
      const project = record(raw);
      if (!validId(project?.id) || typeof project?.path !== 'string') continue;
      try {
        const canonicalPath = realpathSync(project.path);
        if (!statSync(canonicalPath).isDirectory()) continue;
        const identity = localPathIdentity(canonicalPath);
        const existing = [...this.projects.values()].find(
          (candidate) =>
            candidate.state === 'active' &&
            candidate.kind !== 'ssh' &&
            localPathIdentity(candidate.canonicalPath) === identity
        );
        if (existing) {
          if (existing.projectId !== project.id) remap.set(project.id, existing.projectId);
          continue;
        }
        this.projects.set(project.id, {
          projectId: project.id,
          canonicalPath,
          state: 'active',
          version: 1,
        });
      } catch {}
    }
    const conversationState = record(record(settings?.['enso-conversations'])?.state);
    const conversations = record(conversationState?.conversations);
    if (conversations) {
      for (const [conversationId, raw] of Object.entries(conversations)) {
        const conversation = record(raw);
        const projectId =
          typeof conversation?.projectId === 'string'
            ? (remap.get(conversation.projectId) ?? conversation.projectId)
            : undefined;
        if (
          !conversation ||
          !validId(conversationId) ||
          conversation.parentId ||
          !validId(projectId) ||
          !this.projects.has(projectId)
        )
          continue;
        const sessionFile = this.validLegacySessionFile(conversation.sessionFile);
        const providerId =
          typeof conversation.lastProviderId === 'string' ? conversation.lastProviderId : undefined;
        const modelId =
          typeof conversation.lastModelId === 'string' ? conversation.lastModelId : undefined;
        this.conversations.set(conversationId, {
          conversationId,
          projectId,
          kind: 'root',
          lifecycle: sessionFile ? 'ready' : 'draft',
          version: 1,
          ...(sessionFile ? { sessionFile } : {}),
          ...(providerId && modelId ? { selection: { providerId, modelId, revision: 1 } } : {}),
        });
      }
    }
    this.commit();
  }

  private validLegacySessionFile(value: unknown): string | undefined {
    if (typeof value !== 'string' || !this.options.safeSessionRoot) return undefined;
    try {
      const root = realpathSync(this.options.safeSessionRoot);
      const file = realpathSync(value);
      return file.startsWith(`${root}${path.sep}`) && statSync(file).isFile() ? file : undefined;
    } catch {
      return undefined;
    }
  }
}
