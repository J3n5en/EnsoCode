import type { SessionReminder } from '@shared/reminders';
import { formatGoalResultClaims, type GoalResultView } from '@shared/secretary/goalResult';
import { parseProfile } from '@shared/secretary/parse';
import { queuedStartOf, queuePositions } from '@shared/secretary/queuedSession';
import { TODO_SWEEP_MAX_ITEMS, todoSweepCheck } from '@shared/secretary/todoExits';
import {
  chunkMessageText,
  projectReadableMessages,
  readableText,
  wrapUntrusted,
} from '@shared/secretary/transcript';
import type {
  AgentRunProgress,
  ContextOccupancy,
  ConversationAuthority,
  ParentHistoryTailResult,
  ProjectAuthority,
  ProjectedMessage,
  SessionUsageTotals,
} from '@shared/types/agent';
import { parseDemandStatus } from '@shared/types/demandThreads';
import type {
  SecretaryBoard,
  SecretaryClaimView,
  SecretaryDaily,
  SecretaryDemandThreadView,
  SecretaryProfile,
} from '@shared/types/secretary';
import type { ObservedTask } from '../backgroundTaskTracker';
import { secretaryDemandThreadViews } from '../demandThreads';
import { peekEventClaimStore } from '../eventClaims';
import { redactSecrets } from '../memory/distill';
import {
  ACTIVITY_LIMIT_DEFAULT,
  ACTIVITY_LIMIT_MAX,
  type SessionToolActivity,
} from '../sessionActivity';
import type { SessionHistoryStats } from '../sessionHistoryStats';
import { currentBranch, repoIsClean } from '../worktree/service';
import { autoArchived } from './autoArchive';
import type { SecretaryModelCatalog, SecretaryPresetItem } from './defaults';
import {
  HISTORY_SEARCH_LIMIT_DEFAULT,
  HISTORY_SEARCH_LIMIT_MAX,
  type HistorySearchResult,
  searchSecretaryHistory,
} from './historySearch';
import { leftoverReason, taskIsPersistent } from './leftover';
import { projectAliasesFromSettings, secretaryProjectNames } from './projectLabel';
import { readRepoDiff } from './repoDiff';
import {
  REPO_STATUS_COMMIT_DEFAULT,
  REPO_STATUS_COMMIT_MAX,
  REPO_STATUS_FILE_LIMIT_MAX,
  REPO_STATUS_FILE_MAX,
  REPO_STATUS_WORKTREE_DEFAULT,
  REPO_STATUS_WORKTREE_MAX,
  type RepoScopeCandidate,
  type RepoStatusDeps,
  type RepoStatusSnapshot,
  readRepoStatus,
  realRepoDeps,
  resolveRepoScope,
} from './repoStatus';
import type { SecretaryContext } from './secretaries';
import { SecretaryStore } from './store';
import type { SecretaryOpHandler, SecretaryOpResult } from './tools';

export { projectAliasesFromSettings };

const DEFAULT_SESSION_LIMIT = 50;
const MAX_SESSION_LIMIT = 100;
const DEFAULT_READ_LIMIT = 6;
const MAX_READ_LIMIT = 30;

/** 秘书没有工作区的三种伪项目：没有可派活的目录，也不该出现在它的项目清单里 */
const HIDDEN_PROJECT_KINDS: ReadonlySet<string> = new Set(['secretary', 'scratch', 'bot-home']);

export type SecretarySessionState =
  | 'running'
  | 'idle'
  | 'waiting'
  | 'error'
  | 'not-started'
  | 'queued';

export interface SecretarySessionStatus {
  state: 'running' | 'idle' | 'waiting' | 'error';
  pendingAsks: number;
  pendingApprovals: number;
}

type MaybePromise<T> = T | Promise<T>;

/** Main 侧的只读数据源；测试注入假实现，生产走下面的 defaultPorts */
export interface SecretaryReadPorts {
  projects(): MaybePromise<readonly ProjectAuthority[]>;
  /** projectId → 用户起的别名；别名只存在 settings.json 的项目列表里，不在权威注册表 */
  projectAliases?(): MaybePromise<Readonly<Record<string, string>>>;
  conversations(): MaybePromise<readonly ConversationAuthority[]>;
  rows(): MaybePromise<Record<string, Record<string, unknown>>>;
  status(conversationId: string): MaybePromise<SecretarySessionStatus>;
  history(sessionFile: string | undefined, before?: number): MaybePromise<ParentHistoryTailResult>;
  git(repoPath: string): MaybePromise<{ branch: string | null; dirty: boolean } | null>;
  profile(): MaybePromise<SecretaryProfile | null>;
  /** 全量投影后按 jsonl entry id（优先）或绝对下标取一条消息；session_read 的全文模式用 */
  message(
    sessionFile: string | undefined,
    target: { entryId: string } | { index: number }
  ): MaybePromise<{ index: number; message: ProjectedMessage } | null>;
  /** 最近工具调用，不含任何工具输出 */
  activity(
    sessionFile: string | undefined,
    limit: number,
    conversationId?: string
  ): MaybePromise<SessionToolActivity[]>;
  /** 权威 jsonl 的一次性统计（轮次、工具分布、token、压缩、最近活跃度）；读不到文件或空历史为 null */
  historyStats?(
    sessionFile: string | undefined,
    conversationId?: string
  ): MaybePromise<SessionHistoryStats | null>;
  /** 运行中会话当轮最近一次实时活动时间戳；缺省表示未运行或未观察到活动 */
  liveActivityAt?(conversationId: string): MaybePromise<number | undefined>;
  /** 运行中会话最近一次 session-meta 的读数（上下文占用、窗口）；没观察到为 undefined */
  meta?(
    conversationId: string
  ): MaybePromise<
    | { contextWindow?: number; occupancy?: ContextOccupancy; usageTotals?: SessionUsageTotals }
    | undefined
  >;
  /** 该会话的后台任务（Main 侧对 worker 事件流的投影） */
  tasks(conversationId: string): MaybePromise<ObservedTask[]>;
  /** 该会话名下正在运行的子代理进度；缺省表示没有 */
  subagents?(conversationId: string): MaybePromise<readonly AgentRunProgress[]>;
  /** 会话（含子代理）挂着的自定提醒；缺省表示没有 */
  reminders?(conversationId: string): MaybePromise<readonly SessionReminder[]>;
  /** 派发记录上的结构化结果；缺省表示没有 */
  goalResult?(conversationId: string): MaybePromise<GoalResultView | undefined>;
  /** 这条已归档的行是不是派出会话完成后被 Main 自动归档的；缺省表示都不是 */
  autoArchived?(conversationId: string, row: Record<string, unknown>): MaybePromise<boolean>;
  /** 只读 git；路径越界校验与采集都在 repoStatus 里 */
  repo: RepoStatusDeps;
  /** 当前未过期的对象认领；缺省表示没有 */
  claims?(): MaybePromise<readonly SecretaryClaimView[]>;
  /** 需求线程；缺省表示没有 */
  threads?(): MaybePromise<readonly SecretaryDemandThreadView[]>;
  /** 在当前秘书家会话的所有代（含旧代与当前代）中按关键词检索正文 */
  searchOwnHistory?(
    conversationId: string,
    query: string,
    limit: number
  ): MaybePromise<HistorySearchResult | null>;
  /** 可用模型与可见项目默认模型清单；缺省返回空 */
  models?(visibleProjectIds: readonly string[]): MaybePromise<SecretaryModelCatalog>;
  /** 可用预设清单；缺省返回空 */
  presets?(): MaybePromise<readonly SecretaryPresetItem[]>;
  /** 当前秘书工作台与今日汇总快照；缺省返回 null */
  boardSnapshot?(): MaybePromise<{ board: SecretaryBoard; daily?: SecretaryDaily } | null>;
  /** 本秘书派发或接管跟踪的会话 id 集合（供 session_list mineOnly 过滤） */
  managedSessionIds?(): MaybePromise<ReadonlySet<string>>;
}

export interface SecretaryReadHandlers {
  project_list: SecretaryOpHandler;
  project_info: SecretaryOpHandler;
  model_list: SecretaryOpHandler;
  preset_list: SecretaryOpHandler;
  board_snapshot: SecretaryOpHandler;
  repo_status: SecretaryOpHandler;
  repo_diff: SecretaryOpHandler;
  session_list: SecretaryOpHandler;
  claims_list: SecretaryOpHandler;
  threads_list: SecretaryOpHandler;
  session_read: SecretaryOpHandler;
  history_search: SecretaryOpHandler;
  session_tasks: SecretaryOpHandler;
  session_activity: SecretaryOpHandler;
  session_stats: SecretaryOpHandler;
}

interface ListedSession {
  conversationId: string;
  projectId: string;
  title: string;
  lastActiveAt: number;
  createdAt: number;
  sessionFile?: string;
  /** 会话行上的目标：与 session_create 挂的是同一种，巡检按它判定 */
  goal?: { text: string; status: string };
  /** 排队会话：位次，或自动启动失败的原因 */
  queue?: { position: number } | { failed: string };
  /** 以前完成后被 Main 自动归档、用户没再动过 */
  archived?: true;
}

const invalidArguments: SecretaryOpResult = { ok: false, error: 'invalid arguments' };
const notFound: SecretaryOpResult = { ok: false, error: 'not-found' };
/** 消息已不在当前分支（回退、换了会话文件）或下标不是分页给的：应重新分页。错误码在前，工具卡片按码取译文 */
const staleIndex: SecretaryOpResult = {
  ok: false,
  error:
    'stale-index: the message changed (the session was rewound or switched branches); list the session again and read it with the new entryId',
};
const notReadable: SecretaryOpResult = {
  ok: false,
  error:
    'not-readable: only user and assistant messages can be read; tool calls and tool output are never returned',
};

function stringParam(params: Record<string, unknown>, key: string): string | undefined {
  const value = params[key];
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function countParam(value: unknown, fallback: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(1, Math.floor(value)));
}

/** 绝对消息下标：before 与 index 共用同一套校验 */
function absoluteIndex(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return undefined;
  return Math.floor(value);
}

/** 全文分页的 offset 允许 0，与 countParam 的最小 1 不同 */
function offsetParam(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return 0;
  return Math.floor(value);
}

function timestamp(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/** 后台任务在秘书眼里的状态：在跑、正常退出、被杀（没有退出码 = 信号终止）、因应用重启被停 */
function taskState(task: ObservedTask): 'running' | 'exited' | 'killed' | 'interrupted-by-restart' {
  if (task.interrupted === 'restart') return 'interrupted-by-restart';
  if (task.status === 'running') return 'running';
  if (task.status === 'done') return 'exited';
  return task.exitCode === undefined ? 'killed' : 'exited';
}

/** parseProfile 只对非对象输入返回 null，空对象就是默认档案 */
function defaultProfile(): SecretaryProfile {
  const parsed = parseProfile({});
  if (!parsed) throw new Error('secretary default profile');
  return parsed;
}

export function visibleProjects(
  projects: readonly ProjectAuthority[],
  profile: SecretaryProfile
): ProjectAuthority[] {
  const allowed = profile.visibleProjectIds;
  return projects.filter(
    (project) =>
      project.state === 'active' &&
      !HIDDEN_PROJECT_KINDS.has(project.kind ?? 'local') &&
      (allowed === 'all' || allowed.includes(project.projectId))
  );
}

/**
 * 秘书可见的会话：可见项目里的根会话，排除 child、bot、用户归档与没有权威记录的残留行。
 * 以前被 Main 自动归档的派出会话仍可见，免得秘书再也找不到它们。
 * 排序在调用方按需截断，保证 session_list 与 project_info 的最近活跃口径一致。
 */
async function collect(ports: SecretaryReadPorts): Promise<{
  projects: ProjectAuthority[];
  sessions: ListedSession[];
}> {
  const profile = (await ports.profile()) ?? defaultProfile();
  const projects = visibleProjects(await ports.projects(), profile);
  const visibleIds = new Set(projects.map((project) => project.projectId));
  const authorities = new Map(
    (await ports.conversations()).map((conversation) => [conversation.conversationId, conversation])
  );
  const sessions: ListedSession[] = [];
  const rows = await ports.rows();
  const positions = queuePositions(rows);
  for (const [conversationId, row] of Object.entries(rows)) {
    if (row.parentId !== undefined || row.btwParentId !== undefined) continue;
    const archived = row.archived === true;
    if (archived && (await ports.autoArchived?.(conversationId, row)) !== true) continue;
    const projectId = typeof row.projectId === 'string' ? row.projectId : undefined;
    if (!projectId || !visibleIds.has(projectId)) continue;
    const authority = authorities.get(conversationId);
    if (authority?.kind !== 'root' || authority.bot) continue;
    if (authority.projectId !== projectId) continue;
    const sessionFile = typeof row.sessionFile === 'string' ? row.sessionFile : undefined;
    const goal = listedGoal(row.goal);
    const queued = queuedStartOf(row);
    const position = positions.get(conversationId);
    sessions.push({
      conversationId,
      projectId,
      title: redactSecrets(typeof row.title === 'string' ? row.title : ''),
      lastActiveAt: timestamp(row.lastActiveAt) ?? timestamp(row.createdAt) ?? 0,
      createdAt: timestamp(row.createdAt) ?? 0,
      ...(sessionFile ? { sessionFile } : {}),
      ...(goal ? { goal } : {}),
      ...(queued?.failed
        ? { queue: { failed: queued.failed.error } }
        : queued && position !== undefined
          ? { queue: { position } }
          : {}),
      ...(archived ? { archived: true as const } : {}),
    });
  }
  sessions.sort(
    (left, right) =>
      right.lastActiveAt - left.lastActiveAt ||
      left.conversationId.localeCompare(right.conversationId)
  );
  return { projects, sessions };
}

/** 会话行上的目标：只取文本与状态，计数与指纹不外泄 */
function listedGoal(value: unknown): { text: string; status: string } | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const goal = value as Record<string, unknown>;
  if (typeof goal.text !== 'string' || !goal.text.trim()) return undefined;
  if (typeof goal.status !== 'string') return undefined;
  return { text: goal.text, status: goal.status };
}

function projectKind(project: ProjectAuthority): 'local' | 'ssh' {
  return project.kind === 'ssh' ? 'ssh' : 'local';
}

function lastActivity(sessions: readonly ListedSession[], projectId: string): number | null {
  let latest: number | null = null;
  for (const session of sessions) {
    if (session.projectId !== projectId) continue;
    latest = latest === null ? session.lastActiveAt : Math.max(latest, session.lastActiveAt);
  }
  return latest;
}

function sessionState(
  session: ListedSession,
  status: SecretarySessionStatus
): SecretarySessionState {
  if (session.queue) return 'queued';
  return session.sessionFile ? status.state : 'not-started';
}

function queueFields(session: ListedSession): Record<string, unknown> {
  if (!session.queue) return {};
  return 'failed' in session.queue
    ? { queueFailed: redactSecrets(session.queue.failed) }
    : { queuePosition: session.queue.position };
}

function subagentActivityText(run: AgentRunProgress): string | undefined {
  const activity = run.activity;
  if (!activity) return undefined;
  if (activity.phase === 'tool') {
    return [activity.tool, activity.detail].filter(Boolean).join(' ') || 'tool';
  }
  return activity.phase;
}

function presentSubagents(runs: readonly AgentRunProgress[], source: string) {
  return runs.map((run) => {
    const activity = subagentActivityText(run);
    return {
      agentId: run.agentId,
      runId: run.runId,
      ...(run.title ? { title: wrapUntrusted(source, redactSecrets(run.title)) } : {}),
      status: run.status,
      elapsedMs: run.elapsedMs,
      elapsedMinutes: Math.max(0, Math.floor(run.elapsedMs / 60_000)),
      ...(activity ? { activity: wrapUntrusted(source, redactSecrets(activity)) } : {}),
    };
  });
}

/**
 * repo_status 的对外形状。提交标题与作者是仓库里的自由文本，按不可信内容包起来；
 * 路径与 ref 沿用 project_list / project_info 的口径只做脱敏，保证秘书能原样回传。
 */
function presentRepoStatus(
  snapshot: RepoStatusSnapshot,
  projectId: string
): Record<string, unknown> {
  const untrusted = (text: string) => wrapUntrusted(`repo:${projectId}`, redactSecrets(text));
  return {
    path: redactSecrets(snapshot.root),
    branch: snapshot.branch === null ? null : redactSecrets(snapshot.branch),
    head: snapshot.head
      ? { sha: snapshot.head.sha, subject: untrusted(snapshot.head.subject) }
      : null,
    commits: snapshot.commits.map((commit) => ({
      sha: commit.sha,
      subject: untrusted(commit.subject),
      author: untrusted(commit.author),
      at: commit.at,
    })),
    ...(snapshot.base ? { base: snapshot.base } : {}),
    ...(snapshot.contains ? { contains: snapshot.contains } : {}),
    changes: {
      total: snapshot.changes.total,
      ...(snapshot.changes.offset !== undefined ? { offset: snapshot.changes.offset } : {}),
      ...(snapshot.changes.hasMore ? { hasMore: true } : {}),
      ...(snapshot.changes.note ? { note: snapshot.changes.note } : {}),
      files: snapshot.changes.files.map((file) => ({
        status: file.status,
        path: redactSecrets(file.path),
      })),
    },
    operation: snapshot.operation,
    worktrees: snapshot.worktrees.map((worktree) => ({
      path: redactSecrets(worktree.path),
      branch: worktree.branch === null ? null : redactSecrets(worktree.branch),
      head: worktree.head,
    })),
    ...(snapshot.worktreesMeta
      ? {
          worktreesTotal: snapshot.worktreesMeta.total,
          ...(snapshot.worktreesMeta.offset > 0
            ? { worktreesOffset: snapshot.worktreesMeta.offset }
            : {}),
          ...(snapshot.worktreesMeta.hasMore ? { worktreesHasMore: true } : {}),
          ...(snapshot.worktreesMeta.note ? { worktreesNote: snapshot.worktreesMeta.note } : {}),
        }
      : {}),
  };
}

export function createSecretaryReadHandlers(ports: SecretaryReadPorts): SecretaryReadHandlers {
  async function goalResultOf(
    source: string,
    conversationId: string
  ): Promise<
    | { goalResult: { at: number; result: string; checks?: GoalResultView['checks'] } }
    | Record<string, never>
  > {
    const view = await ports.goalResult?.(conversationId);
    if (!view) return {};
    return {
      goalResult: {
        at: view.at,
        ...(view.checks ? { checks: view.checks } : {}),
        result: wrapUntrusted(source, redactSecrets(formatGoalResultClaims(view.result))),
      },
    };
  }

  return {
    async project_list() {
      const { projects, sessions } = await collect(ports);
      const aliases = (await ports.projectAliases?.()) ?? {};
      const rows = projects.map((project) => ({
        projectId: project.projectId,
        ...secretaryProjectNames(project, aliases),
        kind: projectKind(project),
        path: redactSecrets(project.canonicalPath),
        lastActivityAt: lastActivity(sessions, project.projectId),
      }));
      const withGit: Array<
        (typeof rows)[number] & { git?: { branch: string | null; dirty: boolean } }
      > = [];
      for (const row of rows) {
        const project = projects.find((candidate) => candidate.projectId === row.projectId);
        const git =
          project && project.kind !== 'ssh' ? await ports.git(project.canonicalPath) : null;
        withGit.push(git ? { ...row, git } : row);
      }
      withGit.sort(
        (left, right) =>
          (right.lastActivityAt ?? 0) - (left.lastActivityAt ?? 0) ||
          left.name.localeCompare(right.name)
      );
      return { ok: true, result: { projects: withGit } };
    },

    async project_info(params) {
      const projectId = stringParam(params, 'projectId');
      if (!projectId) return invalidArguments;
      const { projects, sessions } = await collect(ports);
      const project = projects.find((candidate) => candidate.projectId === projectId);
      if (!project) return notFound;
      const aliases = (await ports.projectAliases?.()) ?? {};
      // ssh 项目的分支在远端，本机跑 git 只会得到错误
      const git = project.kind === 'ssh' ? null : await ports.git(project.canonicalPath);
      return {
        ok: true,
        result: {
          projectId,
          ...secretaryProjectNames(project, aliases),
          kind: projectKind(project),
          path: redactSecrets(project.canonicalPath),
          lastActivityAt: lastActivity(sessions, projectId),
          ...(git ? { git } : {}),
        },
      };
    },

    async model_list() {
      const { projects } = await collect(ports);
      const visibleIds = projects.map((project) => project.projectId);
      const catalog = ports.models
        ? await ports.models(visibleIds)
        : { providers: [], virtualModels: [], projectDefaults: [] };
      return { ok: true, result: catalog };
    },

    async preset_list() {
      const presets = ports.presets ? await ports.presets() : [];
      return { ok: true, result: { presets } };
    },

    async board_snapshot(params) {
      const projectId = stringParam(params, 'projectId');
      const includeDone = params.includeDone === true;
      const { projects } = await collect(ports);
      const visibleIds = new Set(projects.map((project) => project.projectId));
      if (projectId && !visibleIds.has(projectId)) return notFound;
      const snap = ports.boardSnapshot ? await ports.boardSnapshot() : null;
      if (!snap) return { ok: false, error: 'board-unavailable' };
      const { board, daily } = snap;
      const matchProject = (pid: string | undefined) => {
        if (pid && !visibleIds.has(pid)) return false;
        if (projectId && pid !== projectId) return false;
        return true;
      };
      const projectOfCard = (card: SecretaryBoard['running'][number]): string | undefined => {
        if (card.kind === 'session') return card.projectId;
        if (card.kind === 'pending') return card.pending.projectId;
        if (card.kind === 'todo') return card.todo.projectId;
        if (card.proposal.kind === 'dispatch' || card.proposal.kind === 'takeover')
          return card.proposal.draft.projectId;
        return undefined;
      };
      const summarizeSession = (
        card: Extract<SecretaryBoard['running'][number], { kind: 'session' }>
      ) => ({
        conversationId: card.conversationId,
        projectId: card.projectId,
        projectName: card.projectName,
        title: wrapUntrusted(`session:${card.conversationId}`, redactSecrets(card.title)),
        state: card.state,
        ...(card.queuePosition !== undefined ? { queuePosition: card.queuePosition } : {}),
        ...(card.queueFailed ? { queueFailed: card.queueFailed } : {}),
        ...(card.result ? { result: card.result } : {}),
        ...(card.stalled ? { stalled: card.stalled } : {}),
        ...(card.triage ? { triage: true } : {}),
        ...(card.needsUser?.length ? { needsUserCount: card.needsUser.length } : {}),
        ...(card.takeover ? { takeover: true } : {}),
      });
      const allCards = [...board.needsYou, ...board.running, ...board.done];
      const needsYouSessions = board.needsYou
        .filter(
          (card): card is Extract<typeof card, { kind: 'session' }> =>
            card.kind === 'session' && matchProject(card.projectId)
        )
        .map(summarizeSession);
      const withSecretary = board.done
        .filter(
          (card): card is Extract<typeof card, { kind: 'session' }> =>
            card.kind === 'session' && card.triage === true && matchProject(card.projectId)
        )
        .map(summarizeSession);
      const runningSessions = board.running
        .filter(
          (card): card is Extract<typeof card, { kind: 'session' }> =>
            card.kind === 'session' && matchProject(card.projectId)
        )
        .map(summarizeSession);
      const pending = allCards
        .filter(
          (card): card is Extract<typeof card, { kind: 'pending' }> =>
            card.kind === 'pending' && matchProject(card.pending.projectId)
        )
        .map((card) => ({
          pendingId: card.pending.id,
          projectId: card.pending.projectId,
          projectName: card.projectName,
          status: card.pending.status,
          after: card.pending.after,
          ...(card.pending.problem ? { problem: card.pending.problem } : {}),
          ...(card.pending.failedDependency
            ? { failedDependency: card.pending.failedDependency }
            : {}),
          title: wrapUntrusted(
            `pending:${card.pending.id}`,
            redactSecrets(card.pending.draft.title ?? card.pending.draft.prompt.slice(0, 80))
          ),
        }));
      const proposals = allCards
        .filter(
          (card): card is Extract<typeof card, { kind: 'proposal' }> =>
            card.kind === 'proposal' && matchProject(projectOfCard(card))
        )
        .map((card) => ({
          proposalId: card.proposal.id,
          kind: card.proposal.kind,
          status: card.proposal.status,
          createdAt: card.proposal.createdAt,
          ...(card.projectName ? { projectName: card.projectName } : {}),
        }));
      const waitingTodos = board.needsYou
        .filter(
          (card): card is Extract<typeof card, { kind: 'todo' }> =>
            card.kind === 'todo' && matchProject(card.todo.projectId)
        )
        .map((card) => ({
          todoId: card.todo.id,
          text: wrapUntrusted(`todo:${card.todo.id}`, redactSecrets(card.todo.text)),
          question: wrapUntrusted(
            `todo:${card.todo.id}:question`,
            redactSecrets(card.todo.waitingOn?.question ?? '')
          ),
          ...(card.todo.waitingOn?.options ? { options: card.todo.waitingOn.options } : {}),
          ...(card.todo.waitingOn?.forced ? { forced: card.todo.waitingOn.forced } : {}),
          ...(card.todo.projectId ? { projectId: card.todo.projectId } : {}),
          ...(card.todo.projectName ? { projectName: card.todo.projectName } : {}),
        }));
      const todos = board.todos.filter((todo) => matchProject(todo.projectId));
      const now = Date.now();
      const todoCounts = {
        todo: todos.filter((t) => (t.phase ?? 'todo') === 'todo').length,
        active: todos.filter((t) => t.phase === 'active').length,
        problem: todos.filter((t) => t.phase === 'problem').length,
        overdue: todos.filter((t) => t.overdue === true).length,
        waitingOnUser: waitingTodos.length,
        waitingOnEvent: todos.filter((t) => t.waitFor !== undefined && t.firedAt === undefined)
          .length,
        fired: todos.filter((t) => t.firedAt !== undefined).length,
      };
      const idleTodos = todos
        .flatMap((todo) => {
          const check = todoSweepCheck(todo, todo.phase ?? 'todo', now);
          if (!check.needed) return [];
          return [{ todo, priority: check.priority, reason: check.reason }];
        })
        .sort((a, b) => a.priority - b.priority || a.todo.updatedAt - b.todo.updatedAt)
        .slice(0, TODO_SWEEP_MAX_ITEMS)
        .map(({ todo, reason }) => ({
          todoId: todo.id,
          text: wrapUntrusted(`todo:${todo.id}`, redactSecrets(todo.text)),
          ...(todo.detail
            ? {
                detail: wrapUntrusted(
                  `todo:${todo.id}:detail`,
                  redactSecrets(todo.detail.slice(0, 300))
                ),
              }
            : {}),
          reason,
          phase: todo.phase ?? 'todo',
          idleDays: todo.idleDays ?? 0,
          ...(todo.deferCount ? { deferCount: todo.deferCount } : {}),
          ...(todo.projectId ? { projectId: todo.projectId } : {}),
          ...(todo.projectName ? { projectName: todo.projectName } : {}),
          ...(todo.problem ? { problem: todo.problem } : {}),
          ...(todo.lastTriage ? { lastTriage: todo.lastTriage } : {}),
        }));
      const done = includeDone
        ? board.done
            .filter(
              (card): card is Extract<typeof card, { kind: 'session' }> =>
                card.kind === 'session' && !card.triage && matchProject(card.projectId)
            )
            .slice(0, 10)
            .map(summarizeSession)
        : undefined;
      return {
        ok: true,
        result: {
          needsYou: needsYouSessions,
          ...(waitingTodos.length > 0 ? { waitingTodos } : {}),
          withSecretary,
          running: runningSessions,
          pending,
          proposals,
          todoCounts,
          ...(idleTodos.length > 0 ? { idleTodos } : {}),
          ...(daily ? { daily: { day: daily.day, counts: daily.counts } } : {}),
          ...(done ? { done } : {}),
        },
      };
    },

    async session_list(params) {
      const projectId = stringParam(params, 'projectId');
      const limit = countParam(params.limit, DEFAULT_SESSION_LIMIT, MAX_SESSION_LIMIT);
      const stateFilter = stringParam(params, 'state');
      const mineOnly = params.mineOnly === true;
      const query = stringParam(params, 'query')?.toLowerCase();
      const validStates: ReadonlySet<string> = new Set([
        'running',
        'idle',
        'waiting',
        'error',
        'not-started',
        'queued',
      ]);
      if (stateFilter && !validStates.has(stateFilter)) return invalidArguments;
      const { projects, sessions } = await collect(ports);
      if (projectId && !projects.some((project) => project.projectId === projectId))
        return notFound;
      const managed = mineOnly ? ((await ports.managedSessionIds?.()) ?? new Set<string>()) : null;
      const scoped = sessions.filter((session) => {
        if (projectId && session.projectId !== projectId) return false;
        if (managed && !managed.has(session.conversationId)) return false;
        if (query && !session.title.toLowerCase().includes(query)) return false;
        return true;
      });
      const held = new Map<string, string[]>();
      for (const claim of (await ports.claims?.()) ?? []) {
        const keys = held.get(claim.sessionId) ?? [];
        keys.push(claim.key);
        held.set(claim.sessionId, keys);
      }
      const rows = [];
      for (const session of scoped) {
        if (rows.length >= limit) break;
        const status = await ports.status(session.conversationId);
        const state = sessionState(session, status);
        if (stateFilter && state !== stateFilter) continue;
        const subagents = presentSubagents(
          (await ports.subagents?.(session.conversationId)) ?? [],
          `session:${session.conversationId}`
        );
        const claims = held.get(session.conversationId);
        const liveAt = await ports.liveActivityAt?.(session.conversationId);
        const lastActiveAt =
          typeof liveAt === 'number'
            ? Math.max(session.lastActiveAt, liveAt)
            : session.lastActiveAt;
        rows.push({
          conversationId: session.conversationId,
          projectId: session.projectId,
          title: session.title,
          state,
          ...queueFields(session),
          ...(session.archived ? { archived: true } : {}),
          pending: { approvals: status.pendingApprovals, asks: status.pendingAsks },
          lastActiveAt,
          ...(session.goal ? { goal: session.goal } : {}),
          ...(subagents.length > 0 ? { subagents } : {}),
          ...(claims && claims.length > 0 ? { claims } : {}),
        });
      }
      return { ok: true, result: { sessions: rows } };
    },

    async claims_list(params) {
      const prefix = optionalFilter(params, 'prefix');
      const sessionId = optionalFilter(params, 'sessionId');
      const pluginId = optionalFilter(params, 'pluginId');
      if (prefix === null || sessionId === null || pluginId === null) return invalidArguments;
      const claims = ((await ports.claims?.()) ?? []).filter((claim) => {
        if (prefix && !claim.key.startsWith(prefix)) return false;
        if (sessionId && claim.sessionId !== sessionId) return false;
        if (pluginId && claim.pluginId !== pluginId) return false;
        return true;
      });
      return { ok: true, result: { claims } };
    },

    async threads_list(params) {
      const status = optionalFilter(params, 'status');
      const sessionId = optionalFilter(params, 'sessionId');
      const repo = optionalFilter(params, 'repo');
      if (status === null || sessionId === null || repo === null) return invalidArguments;
      if (status !== undefined && !parseDemandStatus(status)) return invalidArguments;
      if (params.activeOnly !== undefined && typeof params.activeOnly !== 'boolean') {
        return invalidArguments;
      }
      const threads = ((await ports.threads?.()) ?? []).filter((thread) => {
        if (status && thread.status !== status) return false;
        if (sessionId && thread.sessionId !== sessionId) return false;
        if (repo && thread.pr?.repo.toLowerCase() !== repo.toLowerCase()) return false;
        if (
          params.activeOnly === true &&
          (thread.status === 'merged' || thread.status === 'closed')
        ) {
          return false;
        }
        return true;
      });
      return { ok: true, result: { threads } };
    },

    async session_read(params) {
      const conversationId = stringParam(params, 'conversationId');
      if (!conversationId) return invalidArguments;
      const limit = countParam(params.limit, DEFAULT_READ_LIMIT, MAX_READ_LIMIT);
      const before = absoluteIndex(params.before);
      const index = absoluteIndex(params.index);
      const entryId = stringParam(params, 'entryId');
      const target =
        entryId !== undefined ? { entryId } : index !== undefined ? { index } : undefined;
      const { sessions } = await collect(ports);
      const session = sessions.find((candidate) => candidate.conversationId === conversationId);
      if (!session) return notFound;
      // 全文模式：按 entryId（优先）或 index 读单条消息，按 offset 分页；只放行 user / assistant，工具输出不外泄
      if (target) {
        const found = await ports.message(session.sessionFile, target);
        if (!found) return staleIndex;
        const { message } = found;
        const foundId = message.messageId ?? entryId;
        const readable = message.role === 'user' || message.role === 'assistant';
        // id 是分页给出的稳定标识，点到工具消息就是不可读；分页从不给出工具消息或空正文的下标，撞上只能是下标已漂移
        if (entryId !== undefined && !readable) return notReadable;
        const body = readable ? readableText(message) : '';
        if (!body) return staleIndex;
        const chunk = chunkMessageText(body, offsetParam(params.offset));
        return {
          ok: true,
          result: {
            conversationId,
            projectId: session.projectId,
            title: session.title,
            index: found.index,
            ...(foundId ? { entryId: foundId } : {}),
            role: message.role,
            totalChars: chunk.totalChars,
            offset: chunk.offset,
            text: wrapUntrusted(`session:${conversationId}`, redactSecrets(chunk.text)),
            ...(chunk.nextOffset === undefined ? {} : { nextOffset: chunk.nextOffset }),
          },
        };
      }
      const status = await ports.status(conversationId);
      const page = await ports.history(session.sessionFile, before);
      const readable = page.ok
        ? projectReadableMessages(page.messages, { limit, baseIndex: page.baseIndex })
        : { messages: [], hasMore: false };
      const windowReadableTotal =
        page.ok && readable.hasMore
          ? projectReadableMessages(page.messages, {
              limit: Math.max(1, page.messages.length),
              baseIndex: page.baseIndex,
            }).messages.length
          : 0;
      const messagesNote = readable.hasMore
        ? page.ok && page.baseIndex === 0
          ? `共 ${windowReadableTotal} 条，已显示 ${readable.messages.length}`
          : `共 ${Math.max(windowReadableTotal, readable.messages.length)}+ 条，已显示 ${readable.messages.length}`
        : undefined;
      const source = `session:${conversationId}`;
      const goal = await goalResultOf(source, conversationId);
      const messages = readable.messages.map((message) => ({
        index: message.index,
        ...(message.entryId ? { entryId: message.entryId } : {}),
        role: message.role,
        text: wrapUntrusted(source, redactSecrets(message.text)),
        ...(message.truncated ? { truncated: true } : {}),
      }));
      const nextBefore = page.ok ? (messages[0]?.index ?? page.baseIndex) : (before ?? 0);
      const reminders = (await ports.reminders?.(conversationId)) ?? [];
      const subagents = presentSubagents((await ports.subagents?.(conversationId)) ?? [], source);
      return {
        ok: true,
        result: {
          conversationId,
          projectId: session.projectId,
          title: session.title,
          state: sessionState(session, status),
          ...queueFields(session),
          pending: { approvals: status.pendingApprovals, asks: status.pendingAsks },
          lastActiveAt: session.lastActiveAt,
          messages,
          hasMore: readable.hasMore,
          ...(readable.hasMore ? { nextBefore } : {}),
          ...(messagesNote ? { note: messagesNote } : {}),
          ...(page.ok ? {} : { historyError: page.code }),
          // 挂着自定提醒：会话在等自己定的时间点，不是卡住
          ...(reminders.length > 0
            ? {
                reminders: reminders.map((item) => ({
                  dueAt: item.dueAt,
                  ...(item.label ? { label: item.label } : {}),
                })),
              }
            : {}),
          ...(subagents.length > 0 ? { subagents } : {}),
          ...goal,
        },
      };
    },

    async session_tasks(params) {
      const conversationId = stringParam(params, 'conversationId');
      if (!conversationId) return invalidArguments;
      const { sessions } = await collect(ports);
      const session = sessions.find((candidate) => candidate.conversationId === conversationId);
      if (!session) return notFound;
      const now = Date.now();
      const source = `task:${conversationId}`;
      const tasks = (await ports.tasks(conversationId)).map((task) => {
        const leftover = leftoverReason(task, { now });
        return {
          taskId: task.taskId,
          command: wrapUntrusted(source, redactSecrets(task.command)),
          startedAt: task.startedAt,
          ranMs: Math.max(0, now - task.startedAt),
          status:
            task.interrupted === 'restart' ? ('interrupted-by-restart' as const) : task.status,
          state: taskState(task),
          ...(task.exitCode === undefined ? {} : { exitCode: task.exitCode }),
          // null：worker 看门狗还没探测过，不能当成"活着"
          alive: task.alive ?? null,
          ...(task.deadlineAt === undefined ? {} : { deadlineAt: task.deadlineAt }),
          ...(task.status === 'running' && task.deadlineAt !== undefined && now >= task.deadlineAt
            ? { stalled: true }
            : {}),
          // 常驻服务不会自己结束；遗留只按进程与时长判定，不看会话是否收口
          ...(task.status === 'running' && taskIsPersistent(task, now) ? { persistent: true } : {}),
          ...(leftover ? { leftover } : {}),
          // 子代理起的任务归子代理：标出所属子会话，不当成会话自己起的
          ...(task.ownerSessionId ? { startedBySubagent: task.ownerSessionId } : {}),
        };
      });
      const reminders = (await ports.reminders?.(conversationId)) ?? [];
      const subagents = presentSubagents(
        (await ports.subagents?.(conversationId)) ?? [],
        `session:${conversationId}`
      );
      return {
        ok: true,
        result: {
          conversationId,
          projectId: session.projectId,
          tasks,
          ...(subagents.length > 0 ? { subagents } : {}),
          ...(reminders.length > 0
            ? {
                reminders: reminders.map((item) => ({
                  id: item.id,
                  ...(item.label ? { label: item.label } : {}),
                  dueAt: item.dueAt,
                  inMs: item.dueAt - now,
                  ...(item.sessionId === conversationId ? {} : { subagent: item.sessionId }),
                })),
              }
            : {}),
        },
      };
    },

    async session_activity(params) {
      const conversationId = stringParam(params, 'conversationId');
      if (!conversationId) return invalidArguments;
      const limit = countParam(params.limit, ACTIVITY_LIMIT_DEFAULT, ACTIVITY_LIMIT_MAX);
      const { sessions } = await collect(ports);
      const session = sessions.find((candidate) => candidate.conversationId === conversationId);
      if (!session) return notFound;
      const source = `session:${conversationId}`;
      const calls = (await ports.activity(session.sessionFile, limit, conversationId)).map(
        (call) => ({
          name: call.name,
          ...(call.pending ? { pending: true } : { ok: call.ok === true }),
          ...(call.durationMs === undefined ? {} : { durationMs: call.durationMs }),
          ...(call.at === undefined ? {} : { at: call.at }),
          ...(call.command ? { command: wrapUntrusted(source, redactSecrets(call.command)) } : {}),
        })
      );
      const subagents = presentSubagents((await ports.subagents?.(conversationId)) ?? [], source);
      return {
        ok: true,
        result: {
          conversationId,
          projectId: session.projectId,
          calls,
          ...(subagents.length > 0 ? { subagents } : {}),
        },
      };
    },

    async history_search(params, ctx) {
      const query = stringParam(params, 'query');
      if (!query) return invalidArguments;
      const conversationId = ctx.secretaryConversationId;
      if (!conversationId || !ports.searchOwnHistory) return notFound;
      const limit = countParam(
        params.limit,
        HISTORY_SEARCH_LIMIT_DEFAULT,
        HISTORY_SEARCH_LIMIT_MAX
      );
      const result = await ports.searchOwnHistory(conversationId, query, limit);
      if (!result) return notFound;
      return { ok: true, result };
    },

    async session_stats(params) {
      const conversationId = stringParam(params, 'conversationId');
      if (!conversationId) return invalidArguments;
      const { sessions } = await collect(ports);
      const session = sessions.find((candidate) => candidate.conversationId === conversationId);
      if (!session) return notFound;
      const status = await ports.status(conversationId);
      const stats = (await ports.historyStats?.(session.sessionFile, conversationId)) ?? null;
      const meta = (await ports.meta?.(conversationId)) ?? undefined;
      const liveAt = await ports.liveActivityAt?.(conversationId);
      const effectiveLastActiveAt = Math.max(
        session.lastActiveAt,
        stats?.lastActivityAt ?? 0,
        typeof liveAt === 'number' ? liveAt : 0
      );
      const now = Date.now();
      const missing: string[] = [];
      if (!stats) missing.push('usage: 会话历史不可读或为空，token 用量与轮次不可得');

      // 上下文水位只有活会话的 session-meta 是真值；history 里的 usage.input 口径各家不一，不做猜测
      let context: Record<string, unknown>;
      const occupancy = meta?.occupancy;
      const contextWindow = meta?.contextWindow ?? occupancy?.contextWindow;
      if (occupancy) {
        context = {
          source: 'live',
          used: occupancy.used,
          ...(contextWindow !== undefined ? { window: contextWindow } : {}),
          ...(occupancy.percent !== undefined ? { percent: occupancy.percent } : {}),
          estimated: occupancy.estimated,
          ...(occupancy.compactionTokensAfter !== undefined
            ? { tokensAfterLastCompaction: occupancy.compactionTokensAfter }
            : {}),
        };
        if (contextWindow === undefined)
          missing.push(
            'context.window: worker 未报上下文窗口大小，只有占用 token 数，没有水位百分比'
          );
      } else {
        context = { source: 'unavailable' };
        missing.push(
          'context: 会话不在运行中或 Main 未观察到 session-meta（占用只活在 worker 事件里、不落盘）；活会话重发事件后自动出现'
        );
      }

      return {
        ok: true,
        result: {
          conversationId,
          projectId: session.projectId,
          state: sessionState(session, status),
          ...queueFields(session),
          pending: { approvals: status.pendingApprovals, asks: status.pendingAsks },
          ...(session.createdAt > 0
            ? {
                createdAt: session.createdAt,
                ageMs: Math.max(0, now - session.createdAt),
              }
            : {}),
          lastActiveAt: effectiveLastActiveAt,
          ...(session.goal ? { goal: session.goal } : {}),
          ...(stats
            ? {
                turns: stats.turns,
                steps: stats.steps,
                toolCalls: stats.toolCalls,
                topTools: stats.topTools,
                compactions: stats.compactions,
                usage: {
                  inputTokens: stats.inputTokens,
                  outputTokens: stats.outputTokens,
                  ...(stats.cacheHitPercent !== null
                    ? { cacheHitPercent: stats.cacheHitPercent }
                    : {}),
                },
                activity: {
                  recentEventsLastMinute: stats.recentEvents,
                  windowMs: 60_000,
                  ...(stats.lastActivityAt !== null
                    ? {
                        lastActivityAt: stats.lastActivityAt,
                        idleForMs: Math.max(0, now - stats.lastActivityAt),
                      }
                    : {}),
                },
                ...(stats.lastCompactionTokensBefore !== null
                  ? { lastCompactionTokensBefore: stats.lastCompactionTokensBefore }
                  : {}),
              }
            : {}),
          context,
          ...(missing.length > 0 ? { missing } : {}),
        },
      };
    },

    async repo_status(params) {
      const limit = countParam(params.limit, REPO_STATUS_COMMIT_DEFAULT, REPO_STATUS_COMMIT_MAX);
      const base = stringParam(params, 'base');
      const contains = stringParam(params, 'contains');
      const filesOffset =
        params.filesOffset !== undefined ? offsetParam(params.filesOffset) : undefined;
      const filesLimit =
        params.filesLimit !== undefined
          ? countParam(params.filesLimit, REPO_STATUS_FILE_MAX, REPO_STATUS_FILE_LIMIT_MAX)
          : undefined;
      const worktreesOffset =
        params.worktreesOffset !== undefined ? offsetParam(params.worktreesOffset) : undefined;
      const worktreesLimit =
        params.worktreesLimit !== undefined
          ? countParam(
              params.worktreesLimit,
              REPO_STATUS_WORKTREE_DEFAULT,
              REPO_STATUS_WORKTREE_MAX
            )
          : undefined;
      const scope = await repoScopeOf(params);
      if ('error' in scope) return { ok: false, error: scope.error };
      const outcome = await readRepoStatus(ports.repo, {
        root: scope.root,
        limit,
        ...(base ? { base } : {}),
        ...(contains ? { contains } : {}),
        ...(filesOffset !== undefined ? { filesOffset } : {}),
        ...(filesLimit !== undefined ? { filesLimit } : {}),
        ...(worktreesOffset !== undefined ? { worktreesOffset } : {}),
        ...(worktreesLimit !== undefined ? { worktreesLimit } : {}),
      });
      if (!outcome.ok) return { ok: false, error: outcome.code };
      return {
        ok: true,
        result: {
          projectId: scope.projectId,
          ...presentRepoStatus(outcome.snapshot, scope.projectId),
        },
      };
    },

    async repo_diff(params) {
      const base = stringParam(params, 'base');
      const ref = stringParam(params, 'ref');
      const scope = await repoScopeOf(params);
      if ('error' in scope) return { ok: false, error: scope.error };
      const outcome = await readRepoDiff(ports.repo, {
        root: scope.root,
        ...(base ? { base } : {}),
        ...(ref ? { ref } : {}),
        ...(params.mergeBase === false ? { mergeBase: false } : {}),
      });
      if (!outcome.ok) return { ok: false, error: outcome.code };
      return {
        ok: true,
        result: {
          projectId: scope.projectId,
          base: outcome.diff.base,
          ref: outcome.diff.ref,
          mergeBase: outcome.diff.mergeBase,
          totalFiles: outcome.diff.totalFiles,
          truncated: outcome.diff.truncated,
          added: outcome.diff.added,
          deleted: outcome.diff.deleted,
          binary: outcome.diff.binary,
          // 路径沿用 repo_status 口径只脱敏；ref/路径是秘书自己要回传的信息，不包 untrusted
          files: outcome.diff.files.map((file) => ({
            status: file.status,
            path: redactSecrets(file.path),
            added: file.added,
            deleted: file.deleted,
            ...(file.binary ? { binary: true } : {}),
            ...(file.fromPath ? { fromPath: redactSecrets(file.fromPath) } : {}),
          })),
        },
      };
    },
  };

  /**
   * repo_status / repo_diff 共用的范围收窄：projectId 直接取可见项目检出目录，
   * path 必须落在可见项目或同仓 worktree 根；ssh 项目与越界路径一律拒绝。
   */
  async function repoScopeOf(
    params: Record<string, unknown>
  ): Promise<{ projectId: string; root: string } | { error: string }> {
    const projectId = stringParam(params, 'projectId');
    const requestedPath = stringParam(params, 'path');
    if (!projectId && !requestedPath) return { error: 'invalid arguments' };
    const { projects } = await collect(ports);
    // ssh 项目的分支在远端，本机跑 git 只会得到错误
    const candidates: RepoScopeCandidate[] = projects
      .filter((project) => project.kind !== 'ssh')
      .map((project) => ({ projectId: project.projectId, path: project.canonicalPath }));
    if (requestedPath) {
      const scope = await resolveRepoScope(ports.repo, candidates, requestedPath);
      if (!scope) return { error: 'path-out-of-scope' };
      // 同时给了 projectId 时，路径必须落在同一个项目里，不能借路径跨项目
      if (projectId && scope.projectId !== projectId) return { error: 'path-out-of-scope' };
      return scope;
    }
    const project = projects.find((candidate) => candidate.projectId === projectId);
    if (!project) return { error: 'not-found' };
    if (project.kind === 'ssh') return { error: 'ssh-project' };
    return { projectId: project.projectId, root: project.canonicalPath };
  }
}

/** 一个秘书的只读端口：档案（可见项目）按秘书读，降权回合传收窄后的档案 */
export function readPortsFor(
  ctx: SecretaryContext,
  profile: () => MaybePromise<SecretaryProfile | null> = () => new SecretaryStore(ctx.dir).profile()
): SecretaryReadPorts {
  return {
    async projects() {
      const registry = (await import('../../ipc/agent')).getSourceAuthorityRegistry();
      return registry?.projection().projects ?? [];
    },
    async projectAliases() {
      return projectAliasesFromSettings((await import('../../ipc/settings')).readSettings());
    },
    async conversations() {
      const registry = (await import('../../ipc/agent')).getSourceAuthorityRegistry();
      return registry?.projection().conversations ?? [];
    },
    async rows() {
      return (await import('../../ipc/settings')).readPersistedConversations();
    },
    async status(conversationId) {
      return (await import('../../ipc/agent')).observedSessionStatus(conversationId);
    },
    async history(sessionFile, before) {
      return (await import('../../ipc/agent')).readSessionHistoryFile(sessionFile, before, {
        messageIds: true,
      });
    },
    async git(repoPath) {
      try {
        const [branch, clean] = await Promise.all([currentBranch(repoPath), repoIsClean(repoPath)]);
        return { branch, dirty: !clean };
      } catch {
        return null;
      }
    },
    async profile() {
      return profile();
    },
    async message(sessionFile, target) {
      return (await import('../../ipc/agent')).readSessionMessage(sessionFile, target);
    },
    async activity(sessionFile, limit, conversationId) {
      return (await import('../../ipc/agent')).readSessionActivity(
        sessionFile,
        limit,
        conversationId
      );
    },
    async historyStats(sessionFile, conversationId) {
      return (await import('../../ipc/agent')).readSessionHistoryStats(sessionFile, conversationId);
    },
    liveActivityAt(conversationId) {
      return import('../../ipc/agent').then((mod) =>
        mod.observedSessionLiveActivityAt(conversationId)
      );
    },
    async meta(conversationId) {
      return (await import('../../ipc/agent')).observedSessionMeta(conversationId);
    },
    async tasks(conversationId) {
      return (await import('../../ipc/agent')).observedBackgroundTasks(conversationId);
    },
    async subagents(conversationId) {
      return (await import('../../ipc/agent')).observedSubagentProgress(conversationId);
    },
    async reminders(conversationId) {
      return (await import('../sessionReminders')).readSessionReminders(conversationId);
    },
    goalResult(conversationId) {
      // 只读：用缓存视图，不整份复制（collect 每行都要问一次，几百行就是几百次深拷贝）
      return new SecretaryStore(ctx.dir).dispatchView().dispatched[conversationId]?.goalResult;
    },
    autoArchived(conversationId, row) {
      const record = new SecretaryStore(ctx.dir).dispatchView().dispatched[conversationId];
      return record ? autoArchived(record, row) : false;
    },
    repo: realRepoDeps,
    async claims() {
      const store = peekEventClaimStore();
      if (!store) return [];
      const rows = await (await import('../../ipc/settings')).readPersistedConversations();
      return store.list().map((claim) => ({
        key: claim.key,
        sessionId: claim.sessionId,
        sessionTitle: sessionTitle(rows[claim.sessionId], claim.sessionId),
        pluginId: claim.pluginId,
        ...(claim.label !== undefined ? { label: claim.label } : {}),
        ...(claim.group !== undefined ? { group: claim.group } : {}),
        claimedAt: claim.claimedAt,
        lastHeartbeatAt: claim.lastHeartbeatAt,
        active: claim.active,
      }));
    },
    async threads() {
      const rows = await (await import('../../ipc/settings')).readPersistedConversations();
      return secretaryDemandThreadViews(rows);
    },
    async searchOwnHistory(conversationId, query, limit) {
      const agentIpc = await import('../../ipc/agent');
      const conv = agentIpc.getSourceAuthorityRegistry()?.conversation(conversationId);
      if (!conv) return null;
      return searchSecretaryHistory({
        sessionDir: agentIpc.getAgentSessionDir(),
        previousSessionFiles: conv.previousSessionFiles ?? [],
        currentSessionFile: conv.sessionFile,
        query,
        limit,
      });
    },
    models: async (visibleProjectIds) => {
      const { listSecretaryModels } = await import('./defaults');
      return listSecretaryModels(visibleProjectIds);
    },
    presets: async () => {
      const { listSecretaryPresets } = await import('./defaults');
      return listSecretaryPresets();
    },
    boardSnapshot: async () => {
      const { dispatchPortsFor, secretaryBoard } = await import('./dispatch');
      const { buildDaily, dailyPortsFor } = await import('./daily');
      const { dayKey } = await import('@shared/secretary/daily');
      const [board, daily] = await Promise.all([
        secretaryBoard(dispatchPortsFor(ctx)),
        buildDaily(dailyPortsFor(ctx), dayKey(Date.now())).catch(() => undefined),
      ]);
      return { board, ...(daily ? { daily } : {}) };
    },
    managedSessionIds: () =>
      new Set(Object.keys(new SecretaryStore(ctx.dir).dispatchView().dispatched)),
  };
}

function optionalFilter(params: Record<string, unknown>, key: string): string | null | undefined {
  if (params[key] === undefined) return undefined;
  return stringParam(params, key) ?? null;
}

function sessionTitle(row: Record<string, unknown> | undefined, sessionId: string): string {
  const title = row?.title;
  return typeof title === 'string' && title.trim() ? title : sessionId;
}
