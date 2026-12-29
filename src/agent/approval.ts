import nodePath from 'node:path';
import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import type {
  ApprovalDecider,
  ApprovalDecisionCategory,
  ApprovalDecisionLogEntry,
} from '@shared/approvalDecisionLog';
import type { ApprovalReviewFallback, ApprovalReviewRecord } from '@shared/approvalReviewRecord';
import { APPROVAL_TIMEOUT_ERROR } from '@shared/humanRequestTimeout';
import type {
  ApprovalDecision,
  ApprovalKind,
  ApprovalMode,
  ApprovalOutcome,
  ApprovalRequestInfo,
  ProtectedActionCategory,
} from '@shared/types/agent';
import { rememberApprovalReview } from './approvalReviewRecords';
import { readCurrentBranch } from './currentBranch';
import {
  type CommandGuard,
  type CommandGuardHit,
  type DcgDialect,
  isBlockingGuardHit,
  isTempSubpathExemptibleHit,
  mcpCommandDialect,
  stripSafeTempSubpathDeletes,
  TEMP_ROOT_RULE_ID,
} from './dcg';
import { classifyProtectedTool, implicitPushDirs, mcpCommandText } from './protectedActions';
import { extractWriteTargetPaths } from './writeScope';

/** no-approver：需要确认但本会话没人能确认（无人值守），不是用户拒绝 */
type ApprovalResult = ApprovalOutcome;

const APPROVAL_REVISE_ERROR =
  'User asked for a safer command; this one was not run. Do not retry the same command. Use a safer command that still accomplishes the task, and say what you changed.';

const NO_APPROVER_TAIL =
  'Do not retry the same call, and do not ask in prose and wait. ' +
  'Use an action that needs no approval, or make the most reasonable assumption and continue. ' +
  'Stop only if the action is unavoidable and irreversible — then say what is blocked and why.';

const FULL_MODE_TAIL =
  ' Full access is on: nearly all actions run without confirmation, only always-confirm ' +
  'or high-risk actions still require approval, and those are auto-denied here.';

/**
 * 无人值守下的拒绝文案（对齐 factory 的 delegatedToolDenied）：点名动作、说明没人能批准、
 * 要求不要重试、并给出替代做法——否则模型会原地重试同一条调用。
 */
export function approvalNoUserMessage(
  label: string,
  mode: ApprovalMode,
  guard?: CommandGuardHit
): string {
  const blockingGuard = guard && isBlockingGuardHit(guard) ? guard : undefined;
  const guardDetail = blockingGuard
    ? ` (guard rule ${blockingGuard.ruleId}: ${blockingGuard.reason})`
    : '';
  const tempHint =
    blockingGuard?.ruleId === TEMP_ROOT_RULE_ID
      ? ' Target a specific subdirectory or the session temp folder instead of the shared Temp root.'
      : '';
  const base =
    `Blocked: ${label} requires approval${guardDetail}, but this session has no user available to approve it. ` +
    `${NO_APPROVER_TAIL}${tempHint}`;
  if (mode !== 'full') return base;
  return `${base}${FULL_MODE_TAIL}`;
}

export type ApprovalReviewNoUserVerdict = 'block' | 'deny' | 'undecided';

/**
 * 无人值守 + 代审没通过时的拒绝文案：说清是代审拒的（带判定类别）还是代审拿不准，
 * 再说清没人可问。判定只写类别与概率（分类器原始输出），不转述模型的自由文本理由。
 */
export function approvalReviewNoUserMessage(params: {
  tool: string;
  mode: ApprovalMode;
  verdict: ApprovalReviewNoUserVerdict;
  record?: ApprovalReviewRecord;
  fallback?: ApprovalReviewFallback;
}): string {
  const { tool, mode, verdict, record, fallback } = params;
  const verdictText =
    verdict === 'block'
      ? `was blocked by assistant auto-review (verdict: block)`
      : verdict === 'deny'
        ? `was denied by managed auto-review (verdict: deny)`
        : `was not approved by assistant auto-review (${fallback ?? 'needs human judgment'})`;
  const detail = record
    ? ` Reviewer ${record.model}: allow ${record.allow.toFixed(2)}, ask ${record.ask.toFixed(2)}, block ${record.block.toFixed(2)}${record.reason ? `, impact ${record.reason}` : ''}.`
    : '';
  const base =
    `Blocked: ${tool} ${verdictText}.${detail} ` +
    `This session has no user available to approve it. ${NO_APPROVER_TAIL}`;
  if (mode !== 'full') return base;
  return `${base}${FULL_MODE_TAIL}`;
}

interface PendingApproval {
  info: ApprovalRequestInfo;
  settle(result: ApprovalResult, denial?: Error): void;
  /** 真人把这一条交给助手代审 */
  startReview(): void;
  /** 代审放行记忆的键；null / 缺省表示这次调用不可记忆 */
  memoKey?: string | null;
  /** 会话白名单的作用域键：未传沿用 info.tool，null 表示禁止记入会话白名单 */
  sessionKey?: string | null;
  /** 真人点「本会话允许」且允许记入会话白名单时通知调用方 */
  onAllowSession?: () => void;
}

function hasBlockingCommandGuard(info: ApprovalRequestInfo): boolean {
  return Boolean(info.guard && isBlockingGuardHit(info.guard));
}

/** 受保护动作、强制审批与阻断型命令守卫只能单次真人放行：不随档位、不随会话白名单 */
function alwaysHuman(info: ApprovalRequestInfo): boolean {
  return Boolean(info.protected) || info.mandatory === true || hasBlockingCommandGuard(info);
}

function decisionCategory(
  protectedCategory: ProtectedActionCategory | undefined,
  mandatory: boolean
): ApprovalDecisionCategory {
  if (protectedCategory) return protectedCategory;
  return mandatory ? 'mandatory' : 'none';
}

/** 记忆条目上限：会话级，不持久化，超出按写入顺序淘汰最旧的 */
const MEMO_MAX_ENTRIES = 200;
/** 没有命令时退到参数序列化做签名，过长的参数不记忆 */
const MEMO_SIGNATURE_MAX = 2048;

function commandParam(params: unknown): string | null {
  const command = (params as { command?: unknown } | undefined)?.command;
  return typeof command === 'string' ? command : null;
}

/** 命令签名：超长的命令不记账，避免记忆把内存吃满 */
function commandMemoKey(tool: string, command: string | null): string | null {
  if (!command || command.trim() === '' || command.length > MEMO_SIGNATURE_MAX) return null;
  return `${tool}\u0000${command}`;
}

/**
 * 代审放行记忆的键：工具 + 这一次调用的签名。
 *
 * 只按工具名记账等于「这个工具被放行过一次就永远放行」，换一条危险命令也会被吃掉；
 * 所以 bash / powershell 签名取这一次的命令原文；MCP 的 cwd / env / args 同样决定
 * 实际行为，签名取整份入参。file-edit 每次内容都不同，返回 null 不记忆 ——
 * 拿不准就不记，宁可多问一次。
 */
function approvalMemoKey(tool: string, kind: ApprovalKind, params: unknown): string | null {
  if (kind === 'command') return commandMemoKey(tool, commandParam(params));
  if (kind !== 'mcp') return null;
  let signature: string | undefined;
  try {
    signature = JSON.stringify(params ?? null);
  } catch {
    return null;
  }
  if (typeof signature !== 'string' || signature.length > MEMO_SIGNATURE_MAX) return null;
  return `${tool}\u0000${signature}`;
}

/** 交给 dcg 的命令：bash / powershell 取 command 参数，MCP 取命令类入参 */
function guardCommand(kind: ApprovalKind, params: unknown): string | null {
  if (kind === 'command') return commandParam(params);
  return kind === 'mcp' ? mcpCommandText(params) : null;
}

/** MCP 命令没有自己的方言：显式给 dcg 指定本机默认方言，规则本身不复制 */
function guardDialect(kind: ApprovalKind): DcgDialect | undefined {
  return kind === 'mcp' ? mcpCommandDialect() : undefined;
}

/**
 * 受保护类别，加上分类器看不出的一条：目标由当前分支决定的 git push（裸 `git push`、
 * `git push origin HEAD`）在 main/master 上执行时算外发。分支按会话 cwd 现读；
 * 读不到（不是仓库、分离 HEAD、超时、MCP 不知道 cwd）按受保护处理：
 * 派出的会话都在特性分支 worktree 上能读到分支，不会因此被拦，被拦时写明目标分支即可。
 */
async function protectedCategoryAt(
  tool: string,
  kind: ApprovalKind,
  params: unknown,
  cwd: string | undefined
): Promise<ProtectedActionCategory | null> {
  const category = classifyProtectedTool(tool, kind, params);
  if (category) return category;
  const command = guardCommand(kind, params);
  if (!command) return null;
  const sessionCwd = kind === 'command' ? cwd : undefined;
  for (const parts of implicitPushDirs(command)) {
    const dir = parts && sessionCwd ? nodePath.resolve(sessionCwd, ...parts) : null;
    const branch = dir ? await readCurrentBranch(dir) : null;
    if (!branch || /^(main|master)$/i.test(branch)) return 'external-send';
  }
  return null;
}

function contextCwd(ctx: unknown): string | undefined {
  const cwd = (ctx as { cwd?: unknown } | undefined)?.cwd;
  return typeof cwd === 'string' && cwd ? cwd : undefined;
}

export type ApprovalReviewResult =
  | { decision: 'auto_allow' | 'block'; rationale?: string; record?: ApprovalReviewRecord }
  /** 托管拒绝：只拒这一条，message 作为工具错误交回模型 */
  | { decision: 'deny'; message: string; record?: ApprovalReviewRecord }
  /** fallback：托管判定无效，退回人工并在卡片上说明 */
  | { decision: 'ask_user'; rationale?: string; fallback?: ApprovalReviewFallback };

export type ApprovalReviewFn = (
  info: ApprovalRequestInfo,
  signal: AbortSignal | undefined
) => Promise<ApprovalReviewResult>;

export interface ApprovalGateOptions {
  /** 可选会话标识：传入时自动登记到按 sessionId 查找的索引，供外部 redirect / 撤销调用 */
  sessionId?: string;
  review?: ApprovalReviewFn;
  /**
   * 代审模型是否可用：宿主可能在会话中途改设置，所以每次判定时取值。
   * 省略时按「给了 review 就有代审」处理（旧调用方与测试）。
   */
  reviewerAvailable?: () => boolean;
  /** 审批判定日志：谁批的、批的哪个工具。宿主落盘；不传就不记 */
  onDecision?: (entry: ApprovalDecisionLogEntry) => void;
  /** 无人值守：需要人工确认的请求不建卡片、不等真人，直接按「没人能批准」拒绝 */
  autoReject?: boolean;
  /** 受保护动作底线：开启时对外发送 / 删除 / 付款 / 部署 / 密钥类动作无视档位与会话白名单，强制真人确认 */
  protectedFloor?: boolean;
  /** bot 模式：档位为 full 时底线不生效（完全放行即真放行），按当前档位实时判断 */
  exemptFull?: boolean;
  /** 等真人处理的时限：真人阶段的请求带 expiresAt，由 Main 到期发 request-timeout */
  humanTimeoutMs?: number;
  /** dcg 命令守卫：命中即按 destructive 强制真人确认；豁免规则同底线 */
  commandGuard?: CommandGuard;
  /** 会话专属临时目录：完全放行模式下允许删除其内部或本身，不因 dcg 通用删除规则误拦 */
  sessionTempDir?: string | null;
}

export interface ApprovalAskFlags {
  /** 每次都要真人：不走代审、不随切档放行、不记「本会话总是允许」 */
  mandatory?: boolean;
  /** 代审放行记忆的键：工具 + 这一次调用的签名，由 withApproval 计算 */
  memoKey?: string | null;
  /** 自定义会话级白名单键；传 null 表示本次调用不可记入会话白名单 */
  sessionKey?: string | null;
  /** 用户点击「本会话允许」并生效时的回调 */
  onAllowSession?: () => void;
}

const sessionApprovalGates = new Map<string, ApprovalGate>();

/** 登记会话审批门，返回注销函数；同一 sessionId 再次登记会覆盖旧门 */
export function registerApprovalGate(sessionId: string, gate: ApprovalGate): () => void {
  sessionApprovalGates.set(sessionId, gate);
  return () => {
    if (sessionApprovalGates.get(sessionId) === gate) {
      sessionApprovalGates.delete(sessionId);
    }
  };
}

/**
 * 用户在待审批期间发来新消息重定向：拒绝目标会话中全部挂起审批，并将用户指令作为拒绝反馈交回模型。
 * 支持传入 sessionId（从登记表查找）或直接传入 ApprovalGate 实例。返回被拒绝的挂起数。
 */
export function rejectPendingForRedirect(target: string | ApprovalGate, feedback: string): number {
  const gate = typeof target === 'string' ? sessionApprovalGates.get(target) : target;
  if (!gate) return 0;
  return gate.rejectPendingForRedirect(feedback);
}

/**
 * 撤销会话级「本会话总是允许」授权，无需重启会话。
 * 传 tool 仅撤销该工具；省略 tool 则清空全部会话级授权。返回是否有条目被移除。
 */
export function revokeSessionAllowance(target: string | ApprovalGate, tool?: string): boolean {
  const gate = typeof target === 'string' ? sessionApprovalGates.get(target) : target;
  if (!gate) return false;
  return tool === undefined ? gate.clearSessionAllowed() > 0 : gate.revokeSessionAllowed(tool);
}

/**
 * 会话级审批门：worker 侧持有 pending 与「本会话总是允许」记忆。
 * fail-closed：cancelAll / abort 一律按取消收尾，绝不放行。
 */
export class ApprovalGate {
  private sessionAllowed = new Set<string>();
  /** 代审放行记忆：工具 + 调用签名 → 已由代审判定为安全的那一次调用。会话级，不持久化 */
  private autoAllowed = new Set<string>();
  private pending = new Map<string, PendingApproval>();
  private counter = 0;
  private unregisterSession?: () => void;
  /** 与 mode 一样可运行期切换：切换后 reconsider() 立即重判挂起请求 */
  autoReject: boolean;

  constructor(
    public mode: ApprovalMode,
    private readonly onRequest: (info: ApprovalRequestInfo) => void,
    private readonly onResolve: (requestId: string, outcome: ApprovalOutcome) => void,
    private readonly options?: ApprovalGateOptions
  ) {
    this.autoReject = options?.autoReject === true;
    if (options?.sessionId) {
      this.unregisterSession = registerApprovalGate(options.sessionId, this);
    }
  }

  hasPendingApprovals(): boolean {
    return this.pending.size > 0;
  }

  dispose(): void {
    this.unregisterSession?.();
    this.unregisterSession = undefined;
  }

  /** 当前已授予「本会话总是允许」的工具列表快照 */
  listSessionAllowed(): string[] {
    return [...this.sessionAllowed];
  }

  /** 检查工具是否已授予会话级白名单 */
  isSessionAllowed(tool: string): boolean {
    return this.sessionAllowed.has(tool);
  }

  /** 撤销单个工具的会话级授权（后续调用立即重新触发审批，无需重启会话） */
  revokeSessionAllowed(tool: string): boolean {
    return this.sessionAllowed.delete(tool);
  }

  /** 清空全部会话级授权，返回撤销条目数 */
  clearSessionAllowed(): number {
    const count = this.sessionAllowed.size;
    this.sessionAllowed.clear();
    return count;
  }

  /**
   * 用户发消息重定向：拒绝全部挂起审批，将用户消息作为反馈错误返回给阻塞的工具调用，
   * 使模型放弃被阻塞的调用并按新指令继续。
   */
  rejectPendingForRedirect(feedback: string): number {
    const entries = [...this.pending.values()];
    if (entries.length === 0) return 0;
    const trimmed = feedback.trim();
    const message = trimmed
      ? `User redirected with new instructions; this action was not run. Do not retry it. Follow the user's feedback instead: ${trimmed}`
      : 'User redirected with new instructions; this action was not run. Do not retry it.';
    for (const entry of entries) {
      this.logDecision(entry.info, 'human', 'deny');
      entry.settle('deny', new Error(message));
    }
    return entries.length;
  }

  get protectedFloor(): boolean {
    if (this.options?.protectedFloor !== true) return false;
    return !(this.options.exemptFull === true && this.mode === 'full');
  }

  /**
   * 子会话沿用底线配置，再按自身档位判断。
   * 无人值守时一并沿用父会话的代审：否则「代审优先」只在父会话成立，子代理里照样一律拒绝。
   * 有人值守时不沿用——子会话该按父会话的档位问真人。
   */
  get floorOptions(): Pick<
    ApprovalGateOptions,
    | 'protectedFloor'
    | 'exemptFull'
    | 'humanTimeoutMs'
    | 'commandGuard'
    | 'autoReject'
    | 'sessionTempDir'
    | 'review'
    | 'reviewerAvailable'
  > {
    return {
      protectedFloor: this.options?.protectedFloor === true,
      exemptFull: this.options?.exemptFull === true,
      humanTimeoutMs: this.options?.humanTimeoutMs,
      commandGuard: this.options?.commandGuard,
      // 子会话沿用父会话的无人值守状态：否则子会话里仍会弹卡片等人
      autoReject: this.autoReject,
      sessionTempDir: this.options?.sessionTempDir,
      ...(this.autoReject && this.canReview
        ? { review: this.options?.review, reviewerAvailable: this.options?.reviewerAvailable }
        : {}),
    };
  }

  get commandGuard(): CommandGuard | undefined {
    if (this.options?.exemptFull === true && this.mode === 'full') return undefined;
    return this.options?.commandGuard;
  }

  get sessionTempDir(): string | null | undefined {
    return this.options?.sessionTempDir;
  }

  get humanTimeoutMs(): number | undefined {
    return this.options?.humanTimeoutMs;
  }

  private get canReview(): boolean {
    if (!this.options?.review) return false;
    return this.options.reviewerAvailable?.() ?? true;
  }

  /**
   * 无人值守的非 assistant 档：代审顶替的是本该看每一张卡的真人。底线关着时真人自己会看到
   * 受保护动作，代审顶上来就没人看了，所以这时受保护类别照判，交回「只认真人」。
   */
  get reviewerReplacesHuman(): boolean {
    return this.autoReject && this.mode !== 'assistant';
  }

  needsApproval(kind: ApprovalKind, tool: string, params?: unknown): boolean {
    if (this.mode === 'full') return false;
    if (this.mode === 'auto-edits' && (kind === 'file-edit' || kind === 'file-write')) return false;
    if (this.sessionAllowed.has(tool)) return false;
    // 代审记忆是代审的结论，只在 assistant 档替代审免审；切到真人档后不能替真人放行
    if (this.mode !== 'assistant') return true;
    const memoKey = approvalMemoKey(tool, kind, params);
    if (!memoKey || !this.autoAllowed.has(memoKey)) return true;
    // 记忆命中也重跑一遍受保护判定：底线在记忆写入之后才生效时，旧记忆不能绕过它
    return this.protectedFloor && classifyProtectedTool(tool, kind, params) !== null;
  }

  /**
   * 代审 auto_allow 之后记账：受保护动作与强制审批永远不记账（单次放行）。
   * 记忆只在 assistant 档被查，也只在 assistant 档写：别的档位里代审是顶替真人，那次放行不能留到切档之后
   */
  private rememberAutoAllowed(info: ApprovalRequestInfo, memoKey: string | null): void {
    if (!memoKey || alwaysHuman(info) || this.mode !== 'assistant') return;
    this.autoAllowed.add(memoKey);
    if (this.autoAllowed.size > MEMO_MAX_ENTRIES) {
      const oldest = this.autoAllowed.values().next().value;
      if (oldest !== undefined) this.autoAllowed.delete(oldest);
    }
  }

  /** 挂起等待用户决策；signal abort → cancel */
  ask(
    tool: string,
    kind: ApprovalKind,
    summary: string,
    signal: AbortSignal | undefined,
    toolCallId?: string,
    filePaths?: string[],
    protectedCategory?: ProtectedActionCategory,
    guard?: CommandGuardHit,
    flags?: ApprovalAskFlags
  ): Promise<ApprovalResult> {
    const mandatory = flags?.mandatory === true;
    const humanOnly = Boolean(protectedCategory) || mandatory;
    // 代审优先：assistant 档本来就把代审放在真人前面；无人值守时它顶替「不存在的真人」。
    // 受保护/强制动作永远不交给代审。
    const review =
      !humanOnly && (this.mode === 'assistant' || this.autoReject) && this.canReview
        ? this.options?.review
        : undefined;
    // 没人能批、也没有代审兜底：受保护/强制动作，或压根没配代审模型 —— 维持 fail-closed
    if (this.autoReject && !review) {
      this.logDecision(
        { tool, kind, protected: protectedCategory, mandatory },
        'auto-reject',
        'no-approver'
      );
      return Promise.resolve('no-approver');
    }
    const requestId = `apr-${++this.counter}-${Date.now()}`;
    const info: ApprovalRequestInfo = {
      requestId,
      tool,
      kind,
      summary,
      ...(filePaths?.length ? { filePaths: [...filePaths] } : {}),
      ...(toolCallId ? { toolCallId } : {}),
      ...(protectedCategory ? { protected: protectedCategory } : {}),
      ...(guard ? { guard: { ...guard } } : {}),
      ...(mandatory ? { mandatory: true } : {}),
    };
    return new Promise((resolve, reject) => {
      let settled = false;
      let entry!: PendingApproval;
      const settle = (result: ApprovalResult, denial?: Error) => {
        if (settled) return;
        settled = true;
        this.pending.delete(requestId);
        signal?.removeEventListener('abort', onAbort);
        this.onResolve(requestId, result);
        if (denial) reject(denial);
        else resolve(result);
      };
      const onAbort = () => {
        if (settled) return;
        this.logDecision(entry.info, 'system', 'cancel');
        settle('cancel');
      };
      const askHuman = (fallback?: ApprovalReviewFallback) => {
        const {
          phase: _phase,
          expiresAt: _expiresAt,
          reviewFallback: _previous,
          ...rest
        } = entry.info;
        const timeoutMs = this.options?.humanTimeoutMs;
        entry.info = {
          ...rest,
          ...(fallback ? { reviewFallback: fallback } : {}),
          ...(timeoutMs ? { expiresAt: Date.now() + timeoutMs } : {}),
        };
        this.pending.set(requestId, entry);
        this.onRequest(entry.info);
      };
      const startReview = (source: 'auto' | 'explicit') => {
        if (settled) return;
        if (source === 'explicit' && entry.info.phase === 'reviewing') return;
        const reviewFn = this.options?.review;
        if (!reviewFn) return;
        const { expiresAt: _expiresAt, reviewFallback: _fallback, ...rest } = entry.info;
        entry.info = { ...rest, phase: 'reviewing' };
        this.pending.set(requestId, entry);
        this.onRequest(entry.info);
        void Promise.resolve()
          .then(() => reviewFn(entry.info, signal))
          .then((result) => {
            if (settled) return;
            this.applyReviewResult(entry, result, source, askHuman);
          })
          .catch(() => {
            if (settled) return;
            if (this.autoReject) {
              this.logDecision(entry.info, 'reviewer', 'no-approver');
              settle(
                'no-approver',
                this.unattendedReviewDenial(entry, 'undecided', undefined, 'error')
              );
              return;
            }
            askHuman(source === 'explicit' ? 'error' : undefined);
          });
      };
      entry = {
        info,
        settle,
        startReview: () => startReview('explicit'),
        memoKey: flags?.memoKey ?? null,
        sessionKey: flags?.sessionKey,
        onAllowSession: flags?.onAllowSession,
      };
      this.pending.set(requestId, entry);
      signal?.addEventListener('abort', onAbort, { once: true });
      if (signal?.aborted) {
        onAbort();
        return;
      }
      if (!review) {
        askHuman();
        return;
      }
      startReview('auto');
    });
  }

  /** 代审结论：自动路径在档位被改走后作废；真人点的代审按结论收尾 */
  private applyReviewResult(
    entry: PendingApproval,
    result: ApprovalReviewResult,
    source: 'auto' | 'explicit',
    askHuman: (fallback?: ApprovalReviewFallback) => void
  ): void {
    // 档位在代审期间被改走：旧结论不再算数，回到档位判定。
    // 无人值守下不存在「改回真人」这回事，代审结论照用。
    if (source === 'auto' && !this.autoReject && this.mode !== 'assistant') {
      if (!alwaysHuman(entry.info) && !this.needsApproval(entry.info.kind, entry.info.tool)) {
        this.logDecision(entry.info, 'system', 'allow');
        entry.settle('allow');
        return;
      }
      askHuman();
      return;
    }
    if (result.decision !== 'ask_user' && result.record && entry.info.toolCallId) {
      rememberApprovalReview(entry.info.toolCallId, result.record);
    }
    if (result.decision === 'auto_allow') {
      this.rememberAutoAllowed(entry.info, entry.memoKey ?? null);
      this.logDecision(entry.info, 'reviewer', 'allow');
      entry.settle('allow');
      return;
    }
    if (result.decision === 'block') {
      this.logDecision(entry.info, 'reviewer', 'block');
      entry.settle('block', this.unattendedReviewDenial(entry, 'block', result.record));
      return;
    }
    if (result.decision === 'deny') {
      this.logDecision(entry.info, 'reviewer', 'block');
      entry.settle(
        'block',
        this.unattendedReviewDenial(entry, 'deny', result.record) ?? new Error(result.message)
      );
      return;
    }
    if (this.autoReject) {
      this.logDecision(entry.info, 'reviewer', 'no-approver');
      entry.settle(
        'no-approver',
        this.unattendedReviewDenial(
          entry,
          'undecided',
          undefined,
          result.decision === 'ask_user' ? result.fallback : undefined
        )
      );
      return;
    }
    askHuman(result.decision === 'ask_user' ? result.fallback : undefined);
  }

  /**
   * 无人值守 + 代审没通过：交回模型的错误要说清是代审拒的（带判定类别）还是没人可问。
   * 有人值守时返回 undefined，由调用方走原有路径（转人工 / 既有拒绝文案）。
   */
  private unattendedReviewDenial(
    entry: PendingApproval,
    verdict: ApprovalReviewNoUserVerdict,
    record?: ApprovalReviewRecord,
    fallback?: ApprovalReviewFallback
  ): Error | undefined {
    if (!this.autoReject) return undefined;
    return new Error(
      approvalReviewNoUserMessage({
        tool: entry.info.tool,
        mode: this.mode,
        verdict,
        ...(record ? { record } : {}),
        ...(fallback ? { fallback } : {}),
      })
    );
  }

  private logDecision(
    target: {
      requestId?: string;
      tool: string;
      kind: ApprovalKind;
      protected?: ProtectedActionCategory;
      mandatory?: boolean;
    },
    decider: ApprovalDecider,
    verdict: ApprovalOutcome
  ): void {
    this.options?.onDecision?.({
      ...(target.requestId ? { requestId: target.requestId } : {}),
      tool: target.tool,
      kind: target.kind,
      category: decisionCategory(target.protected, target.mandatory === true),
      decider,
      verdict,
    });
  }

  /** 渲染层决策入口 */
  respond(requestId: string, decision: ApprovalDecision): void {
    const entry = this.pending.get(requestId);
    if (!entry) return;
    switch (decision) {
      case 'review':
        entry.startReview();
        return;
      case 'revise':
        this.logDecision(entry.info, 'human', 'revise');
        entry.settle('revise');
        return;
      case 'deny':
        this.logDecision(entry.info, 'human', 'deny');
        entry.settle('deny');
        return;
      case 'allowSession': {
        this.logDecision(entry.info, 'human', 'allow');
        const scopeKey = entry.sessionKey === undefined ? entry.info.tool : entry.sessionKey;
        const allowForSession = !alwaysHuman(entry.info) && scopeKey !== null && scopeKey !== '';
        if (allowForSession && scopeKey) {
          this.sessionAllowed.add(scopeKey);
          entry.onAllowSession?.();
        }
        entry.settle('allow');
        if (allowForSession && scopeKey) {
          // 同步放行队列中同一作用域的其余非受保护/非危险守卫挂起卡片
          for (const sibling of [...this.pending.values()]) {
            const siblingScope =
              sibling.sessionKey === undefined ? sibling.info.tool : sibling.sessionKey;
            if (siblingScope !== scopeKey) continue;
            if (alwaysHuman(sibling.info)) continue;
            this.logDecision(sibling.info, 'human', 'allow');
            sibling.onAllowSession?.();
            sibling.settle('allow');
          }
        }
        return;
      }
      case 'allow':
        this.logDecision(entry.info, 'human', 'allow');
        entry.settle('allow');
        return;
    }
  }

  /** Main 判定等人超时：按超时拒绝（区别于用户主动拒绝） */
  expire(requestId: string): void {
    const entry = this.pending.get(requestId);
    if (!entry) return;
    this.logDecision(entry.info, 'human', 'timeout');
    entry.settle('timeout');
  }

  /** abort / 会话终止：全部按取消收尾 */
  cancelAll(): void {
    for (const entry of [...this.pending.values()]) {
      this.logDecision(entry.info, 'system', 'cancel');
      entry.settle('cancel');
    }
  }

  /** 档位变更后重判挂起请求：切档即时生效，不让卡片一直等到超时 */
  reconsider(): void {
    for (const entry of [...this.pending.values()]) {
      // 受保护动作与强制审批永远要真人，不随档位放行
      if (!alwaysHuman(entry.info) && !this.needsApproval(entry.info.kind, entry.info.tool)) {
        this.logDecision(entry.info, 'system', 'allow');
        entry.settle('allow');
      } else if (this.autoReject) {
        this.logDecision(entry.info, 'auto-reject', 'no-approver');
        entry.settle('no-approver');
      }
    }
  }

  snapshot(): ApprovalRequestInfo[] {
    return [...this.pending.values()].map((entry) => entry.info);
  }
}

/** 从工具参数提取审批展示文本：命令全文 / 文件路径 / 参数预览 */
export function summarizeApproval(kind: ApprovalKind, params: unknown, toolName = 'edit'): string {
  const record = (params ?? {}) as Record<string, unknown>;
  if (kind === 'command' && typeof record.command === 'string') return record.command;
  if (kind === 'file-edit' || kind === 'file-write') {
    const targets = extractWriteTargetPaths(toolName, params);
    if (targets.length > 0) return targets.join('\n');
  }
  try {
    return JSON.stringify(record).slice(0, 300);
  } catch {
    return '';
  }
}

export function throwUnlessAllowed(result: ApprovalResult): void {
  if (result === 'no-approver') throw new Error('No user available to approve this action');
  if (result === 'block') throw new Error('Assistant approval blocked this operation');
  if (result === 'deny') throw new Error('User denied this operation');
  if (result === 'revise') throw new Error(APPROVAL_REVISE_ERROR);
  if (result === 'cancel') throw new Error('Approval cancelled');
  if (result === 'timeout') throw new Error(APPROVAL_TIMEOUT_ERROR);
}

/** 给工具包一道审批门：deny/cancel 抛错（pi 转 isError 工具结果，轮继续） */
export function withApproval(
  gate: ApprovalGate,
  kind: ApprovalKind,
  definition: ToolDefinition
): ToolDefinition {
  return {
    ...definition,
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      const floorCategory = gate.protectedFloor
        ? await protectedCategoryAt(definition.name, kind, params, contextCwd(ctx))
        : null;
      // MCP 工具的命令入参走同一条 dcg 判定，只是方言由本机决定
      const command = guardCommand(kind, params);
      const dialect = guardDialect(kind);
      let hit: CommandGuardHit | null | undefined =
        command === null
          ? undefined
          : dialect
            ? await gate.commandGuard?.(definition.name, command, signal, { dialect })
            : await gate.commandGuard?.(definition.name, command, signal);
      if (gate.mode === 'full' && hit && command !== null && command.length > 0) {
        const exemptScope = isTempSubpathExemptibleHit(hit);
        if (exemptScope) {
          const stripped = stripSafeTempSubpathDeletes(definition.name, command, {
            sessionTempDir: gate.sessionTempDir,
            sessionOnly: exemptScope === 'session-only',
          });
          if (stripped) {
            if (!stripped.remaining) {
              hit = null;
            } else {
              try {
                hit = await gate.commandGuard?.(definition.name, stripped.remaining, signal, {
                  failClosedOnError: true,
                });
              } catch {
                // 复检异常时 fail-closed，保留原命中
              }
            }
          }
        }
      }
      // warn 只提示：不升级为受保护动作，卡片本来要弹时顺带展示
      const guard = hit && isBlockingGuardHit(hit) ? hit : undefined;
      const warning = hit && !guard ? hit : undefined;
      let protectedCategory = floorCategory ?? (guard ? 'destructive' : null);
      if (protectedCategory || gate.needsApproval(kind, definition.name, params)) {
        if (!protectedCategory && gate.reviewerReplacesHuman) {
          protectedCategory = await protectedCategoryAt(
            definition.name,
            kind,
            params,
            contextCwd(ctx)
          );
        }
        const filePaths =
          kind === 'file-edit' || kind === 'file-write'
            ? extractWriteTargetPaths(definition.name, params)
            : undefined;
        const result = await gate.ask(
          definition.name,
          kind,
          summarizeApproval(kind, params, definition.name),
          signal,
          toolCallId,
          filePaths,
          protectedCategory ?? undefined,
          hit ?? undefined,
          { memoKey: approvalMemoKey(definition.name, kind, params) }
        );
        // 无人值守的拒绝要点名动作，让模型知道是哪一条被拦、别原样重试
        if (result === 'no-approver') {
          throw new Error(
            approvalNoUserMessage(definition.label || definition.name, gate.mode, guard)
          );
        }
        throwUnlessAllowed(result);
      }
      const result = await definition.execute(toolCallId, params, signal, onUpdate, ctx);
      return warning ? withDcgWarning(result, warning) : result;
    },
  };
}

/**
 * 有的调用只读、有的写文件的工具：targetOf 给出写到哪里时按写文件审批，返回 null 直接放行。
 * 审批卡显示的是目标路径，不是整份参数。
 */
export function withWriteApproval(
  gate: ApprovalGate,
  definition: ToolDefinition,
  targetOf: (params: unknown) => string | null
): ToolDefinition {
  return {
    ...definition,
    execute(toolCallId, params, signal, onUpdate, ctx) {
      const target = targetOf(params);
      if (target === null) return definition.execute(toolCallId, params, signal, onUpdate, ctx);
      const write = withApproval(gate, 'file-write', {
        ...definition,
        execute: (id, _shown, ...rest) => definition.execute(id, params, ...rest),
      });
      return write.execute(toolCallId, { path: target }, signal, onUpdate, ctx);
    },
  };
}

/** warn 命中写进结果 details，时间线工具行据此显示淡色提示；details 非对象时不写 */
function withDcgWarning<T extends { details?: unknown }>(result: T, hit: CommandGuardHit): T {
  const details = result.details ?? {};
  if (typeof details !== 'object' || Array.isArray(details)) return result;
  const { ruleId, reason, severity } = hit;
  return {
    ...result,
    details: { ...details, dcgWarning: { ruleId, reason, ...(severity ? { severity } : {}) } },
  };
}

/**
 * 秘书会话的插件工具：作者没声明只读的每次都要真人确认，不受会话档位与
 * 「本会话总是允许」影响——插件能以用户身份往外发消息，一次放行不能代表下一次。
 *
 * 例外：owner 在秘书资料里信任了这个插件（trusted），且档位是 full 时，不论本轮由谁触发都
 * 改走常规审批：full 档本身免审，受保护动作底线与命令守卫照常拦。切出 full 档立即回到逐次确认。
 */
export function withMandatoryApproval(
  gate: ApprovalGate,
  kind: ApprovalKind,
  definition: ToolDefinition,
  trusted = false
): ToolDefinition {
  if (definition.annotations?.readOnlyHint === true) return definition;
  const regular = trusted ? withApproval(gate, kind, definition) : undefined;
  return {
    ...definition,
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      if (regular && gate.mode === 'full') {
        return regular.execute(toolCallId, params, signal, onUpdate, ctx);
      }
      const result = await gate.ask(
        definition.name,
        kind,
        summarizeApproval(kind, params, definition.name),
        signal,
        toolCallId,
        undefined,
        undefined,
        undefined,
        { mandatory: true }
      );
      if (result === 'no-approver') {
        throw new Error(approvalNoUserMessage(definition.label || definition.name, gate.mode));
      }
      throwUnlessAllowed(result);
      return definition.execute(toolCallId, params, signal, onUpdate, ctx);
    },
  };
}

/** 平时免审的只读工具：只在底线开启且读取密钥文件时要求确认 */
export function withProtectedFloor(
  gate: ApprovalGate,
  kind: 'read',
  definition: ToolDefinition
): ToolDefinition {
  return {
    ...definition,
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      const protectedCategory = gate.protectedFloor
        ? classifyProtectedTool(definition.name, kind, params)
        : null;
      if (protectedCategory) {
        const record = (params ?? {}) as Record<string, unknown>;
        const target = record.path ?? record.file_path;
        // grep 可能只靠 glob 点名密钥文件，卡片里要带出来，否则看不出要读什么
        const glob = typeof record.glob === 'string' && record.glob ? `--glob ${record.glob}` : '';
        const result = await gate.ask(
          definition.name,
          'command',
          [definition.name, target === undefined ? '' : String(target), glob]
            .filter(Boolean)
            .join(' '),
          signal,
          toolCallId,
          undefined,
          protectedCategory
        );
        if (result === 'no-approver') {
          throw new Error(approvalNoUserMessage(definition.label || definition.name, gate.mode));
        }
        throwUnlessAllowed(result);
      }
      return definition.execute(toolCallId, params, signal, onUpdate, ctx);
    },
  };
}
