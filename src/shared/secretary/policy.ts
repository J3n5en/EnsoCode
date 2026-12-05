import type { ConversationAuthority, ProjectAuthority } from '../types/agent';
import type {
  DispatchDraft,
  SecretaryDispatchFile,
  SecretaryProposal,
  SecretaryTakeoverScope,
} from '../types/secretary';

export const PROPOSAL_TTL_MS = 24 * 60 * 60 * 1000;

export function canOperate(file: SecretaryDispatchFile, conversationId: string): boolean {
  return Object.hasOwn(file.dispatched, conversationId) || file.named.includes(conversationId);
}

/** 接管范围是否覆盖这个项目。explicit 与空勾选都等价于逐个授权 */
export function inTakeoverScope(
  scope: SecretaryTakeoverScope | undefined,
  projectId: string | undefined
): boolean {
  if (!scope || scope.mode === 'explicit') return false;
  if (scope.mode === 'all') return true;
  return projectId !== undefined && scope.projectIds.includes(projectId);
}

/** 秘书操作一个会话的权限来源：派出的、逐个授权的，或项目在接管范围内 */
export type OperateSource = 'dispatched' | 'granted' | 'scope';

/** 用户在会话界面点过 ×：范围权限不再覆盖它，只有重新逐个授权才恢复 */
export function isUntracked(
  file: Pick<SecretaryDispatchFile, 'untracked'>,
  conversationId: string
): boolean {
  return file.untracked?.includes(conversationId) === true;
}

/**
 * 发消息、停止会话的权限来源；null 表示没有权限。
 * 范围只给权限，不建记录：跟踪与推送从秘书真正用过这个会话开始。
 */
export function operateSource(
  file: SecretaryDispatchFile,
  conversationId: string,
  scope: SecretaryTakeoverScope | undefined,
  projectId: string | undefined
): OperateSource | null {
  const record = file.dispatched[conversationId];
  if (record) return record.takeover ? 'granted' : 'dispatched';
  if (file.named.includes(conversationId)) return 'granted';
  if (isUntracked(file, conversationId)) return null;
  return inTakeoverScope(scope, projectId) ? 'scope' : null;
}

export type TakeoverRefusal =
  | 'not-found'
  | 'bot-session'
  | 'secretary-session'
  | 'child-session'
  | 'archived'
  | 'not-visible'
  | 'already-managed'
  | 'managed-by-other';

export interface TakeoverTarget {
  conversationId: string;
  conversation?: ConversationAuthority;
  project?: ProjectAuthority;
  row?: Record<string, unknown>;
  /** 会话所属项目在秘书可见范围内 */
  visible: boolean;
  /** 另一个秘书正在管这个会话（派出、接管或会话行上的归属） */
  managedElsewhere?: boolean;
}

/**
 * 能否交给秘书接管；null 表示可以。秘书自己的会话、子会话、已归档与已有秘书管着的都不行。
 * 一个会话同一时间只归一个秘书：本秘书已管报 already-managed，别的秘书在管报 managed-by-other。
 */
export function takeoverRefusal(
  file: SecretaryDispatchFile,
  target: TakeoverTarget
): TakeoverRefusal | null {
  const { conversation, project, row } = target;
  if (conversation?.kind !== 'root' || !project || !row) return 'not-found';
  if (conversation.bot || project.kind === 'bot-home') return 'bot-session';
  if (project.kind === 'secretary') return 'secretary-session';
  if (row.parentId !== undefined || row.btwParentId !== undefined) return 'child-session';
  if (row.archived === true) return 'archived';
  if (!target.visible) return 'not-visible';
  if (Object.hasOwn(file.dispatched, target.conversationId)) return 'already-managed';
  if (target.managedElsewhere) return 'managed-by-other';
  if (row.secretaryOrigin !== undefined) return 'already-managed';
  return null;
}

/**
 * 降权回合：可见项目与接管范围都收窄到给定项目集合的交集。
 * 逐个授权（explicit）本来就不靠范围，保持原样。
 */
export function restrictProfileToProjects<
  T extends { visibleProjectIds: 'all' | string[]; takeoverScope: SecretaryTakeoverScope },
>(profile: T, allowed: readonly string[]): T {
  const allow = new Set(allowed);
  const visibleProjectIds =
    profile.visibleProjectIds === 'all'
      ? [...allow]
      : profile.visibleProjectIds.filter((id) => allow.has(id));
  const scope = profile.takeoverScope;
  const takeoverScope: SecretaryTakeoverScope =
    scope.mode === 'explicit'
      ? scope
      : {
          mode: 'projects',
          projectIds:
            scope.mode === 'all' ? [...allow] : scope.projectIds.filter((id) => allow.has(id)),
        };
  return { ...profile, visibleProjectIds, takeoverScope };
}

export type ProposalAction =
  | { type: 'confirm' }
  | { type: 'reject' }
  | { type: 'expire' }
  | {
      type: 'finish';
      ok: boolean;
      error?: string;
      conversationId?: string;
      /** 项目提案确认成功后把登记到的 id 写回卡片 */
      projectId?: string;
      /** 一次动很多条的动作（清理）把结果摘要带回去，秘书才知道到底删了什么 */
      report?: string;
    };

export function transitionProposal(
  proposal: SecretaryProposal,
  action: ProposalAction,
  now: number
): { proposal: SecretaryProposal; changed: boolean } {
  const unchanged = { proposal, changed: false };
  switch (action.type) {
    case 'confirm':
      if (proposal.status !== 'pending') return unchanged;
      return { proposal: { ...proposal, status: 'executing', updatedAt: now }, changed: true };
    case 'reject':
      if (proposal.status !== 'pending') return unchanged;
      return { proposal: { ...proposal, status: 'rejected', updatedAt: now }, changed: true };
    case 'expire':
      if (proposal.status !== 'pending' || now - proposal.createdAt < PROPOSAL_TTL_MS) {
        return unchanged;
      }
      return { proposal: { ...proposal, status: 'expired', updatedAt: now }, changed: true };
    case 'finish': {
      if (proposal.status !== 'executing') return unchanged;
      if (!action.ok) {
        return {
          proposal: { ...proposal, status: 'failed', error: action.error, updatedAt: now },
          changed: true,
        };
      }
      const { error: _stale, ...rest } = proposal;
      const succeeded = {
        ...rest,
        status: 'succeeded' as const,
        updatedAt: now,
        ...(action.report ? { report: action.report } : {}),
      };
      if (succeeded.kind !== 'dispatch' || !action.conversationId) {
        if (succeeded.kind === 'project' && action.projectId) {
          return { proposal: { ...succeeded, projectId: action.projectId }, changed: true };
        }
        return { proposal: succeeded, changed: true };
      }
      return { proposal: { ...succeeded, conversationId: action.conversationId }, changed: true };
    }
  }
}

/** 键序稳定的 JSON：同一份草案换个构造顺序也算同一张卡 */
function stableKey(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(stableKey).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stableKey(item)}`).join(',')}}`;
}

/**
 * 提案的去重指纹：同一类操作、参数一致才算同一张卡。
 * 清理只比 id 集合——大小、路径每次扫都可能变，比进去同一张卡永远对不上。
 */
export function proposalSignature(proposal: SecretaryProposal): string {
  switch (proposal.kind) {
    case 'cleanup':
      return `cleanup:${proposal.draft.items
        .map((item) => item.id)
        .sort()
        .join(',')}`;
    case 'dispatch':
      return `dispatch:${stableKey(proposal.draft)}`;
    case 'takeover':
      return `takeover:${proposal.draft.conversationId}`;
    case 'profile':
      return `profile:${stableKey(proposal.draft)}`;
    case 'skill':
      return `skill:${stableKey(proposal.draft)}`;
    case 'tool':
      return `tool:${stableKey(proposal.draft)}`;
    case 'project': {
      const url = proposal.draft.action === 'clone' ? `:${proposal.draft.url}` : '';
      return `project:${proposal.draft.action}:${proposal.draft.path}${url}`;
    }
  }
}

export interface PendingProposalMatch {
  /** 参数完全一致、还没处理完：复用这张卡，不再新建 */
  same?: SecretaryProposal;
  /** 同类但参数不同：新建一张，但要告诉秘书上一张还没处理 */
  other?: SecretaryProposal;
}

/** 还在处理中的提案：等确认的和正在执行的都算，两者都不能再叠一张 */
const IN_FLIGHT: ReadonlySet<SecretaryProposal['status']> = new Set(['pending', 'executing']);

/** 同一秘书会话里还没处理完的提案：same 复用，other 只用来提示 */
export function pendingProposalMatch(
  proposals: Readonly<Record<string, SecretaryProposal>>,
  secretaryConversationId: string,
  candidate: { kind: SecretaryProposal['kind']; signature: string }
): PendingProposalMatch {
  const match: PendingProposalMatch = {};
  for (const proposal of Object.values(proposals)) {
    if (!IN_FLIGHT.has(proposal.status)) continue;
    if (proposal.secretaryConversationId !== secretaryConversationId) continue;
    if (proposalSignature(proposal) === candidate.signature) {
      match.same = proposal;
      return match;
    }
    if (!match.other && proposal.kind === candidate.kind) match.other = proposal;
  }
  return match;
}

/** 工具结果里给秘书的一句话：卡已经在等，别再提一张 */
export function pendingProposalNote(match: {
  same?: { id: string; status?: SecretaryProposal['status'] };
  other?: { id: string; status?: SecretaryProposal['status'] };
}): string | undefined {
  if (match.same)
    return match.same.status === 'executing'
      ? `The card for this exact request is already running (proposalId=${match.same.id}). Nothing new was created: wait for its result instead of proposing it again.`
      : `A card for this exact request is already waiting for you (proposalId=${match.same.id}). Nothing new was created: tell the user about that card and wait for its result.`;
  if (match.other)
    return `Another card of the same kind is still ${match.other.status === 'executing' ? 'running' : 'waiting for you'} (proposalId=${match.other.id}). This request differs, so it got its own card; mention both to the user.`;
  return undefined;
}

export interface DispatchContext {
  project?: ProjectAuthority;
  visible: boolean;
  running: number;
  max: number;
  /** 全部秘书合计在跑的派发数与合计上限；缺省表示不查合计 */
  runningTotal?: number;
  maxTotal?: number;
  /** 本秘书还在排队（未失败）的派发数：新派发排在它们后面，不插队 */
  queued?: number;
  /** 全部秘书合计在排队的派发数 */
  queuedTotal?: number;
  /** 带 after 的派发先等依赖，不占运行名额；真正开始时再查一次上限 */
  deferred?: boolean;
}

export type DispatchLimit = 'dispatch-limit' | 'dispatch-limit-total';

/** 超过上限不再报错：overLimit 告诉调用方这一条要建成排队会话 */
export function validateDispatch(
  draft: DispatchDraft,
  ctx: DispatchContext
): { ok: true; draft: DispatchDraft; overLimit?: DispatchLimit } | { ok: false; error: string } {
  const { project } = ctx;
  if (!project) return { ok: false, error: 'project-missing' };
  if (project.state !== 'active') return { ok: false, error: 'project-removed' };
  if ((project.kind ?? 'local') !== 'local') return { ok: false, error: 'project-not-local' };
  if (!ctx.visible) return { ok: false, error: 'project-not-visible' };

  const { checkout, baseRef, branch } = draft;
  // 基线只在真的建独立 worktree 时才有意义：否则秘书会以为隔离生效了
  if (!draft.worktree && (checkout || baseRef || branch)) {
    return { ok: false, error: 'base-requires-worktree' };
  }
  const overLimit = ctx.deferred ? undefined : dispatchLimitOf(ctx);
  return { ok: true, draft, ...(overLimit ? { overLimit } : {}) };
}

function dispatchLimitOf(ctx: DispatchContext): DispatchLimit | undefined {
  if (ctx.running + (ctx.queued ?? 0) >= ctx.max) return 'dispatch-limit';
  if (
    ctx.runningTotal !== undefined &&
    ctx.maxTotal !== undefined &&
    ctx.runningTotal + (ctx.queuedTotal ?? 0) >= ctx.maxTotal
  )
    return 'dispatch-limit-total';
  return undefined;
}

/** 派发基线校验用到的既成事实，由 Main 用 git 查出来 */
export interface DispatchBaseFacts {
  /** checkout 是这个项目的一个现有检出：项目目录或它的某个 worktree */
  knownCheckout: boolean;
  /** checkout 与项目是同一个 git 仓库 */
  sameRepo: boolean;
  /** baseRef 能解析成提交 */
  baseRefExists: boolean;
  /** 同名分支已经存在 */
  branchExists: boolean;
  /** 分支名合法 */
  branchValid: boolean;
}

/**
 * checkout / baseRef / branch 的校验：越界、ref 不存在、分支重名一律当场拒绝。
 * 分支重名直接报错，绝不覆盖已有分支。
 */
export function validateDispatchBase(
  draft: DispatchDraft,
  facts: DispatchBaseFacts
): { ok: true } | { ok: false; error: string } {
  const { checkout, baseRef, branch } = draft;
  if (!checkout && !baseRef && !branch) return { ok: true };
  if (checkout) {
    if (!facts.knownCheckout) return { ok: false, error: 'checkout-not-in-project' };
    if (!facts.sameRepo) return { ok: false, error: 'checkout-other-repo' };
  }
  if (baseRef && !facts.baseRefExists) return { ok: false, error: 'base-ref-missing' };
  if (branch) {
    if (!facts.branchValid) return { ok: false, error: 'branch-invalid' };
    if (facts.branchExists) return { ok: false, error: 'branch-exists' };
  }
  return { ok: true };
}
