/**
 * P0 规则审计：只看抽取出的入站回合，不调用模型。
 * applyRules 给出每条确定性规则对一个回合的期望（开口 / 静默）与是否违规；
 * expectedDecision 把命中合成回合级期望；isCriticalTurn 是 P0 与 P2 共用的关键事件口径。
 */
import { SILENCE_TURN_TOOL } from '@shared/secretary/silence';
import type { InboundEvent, InboundTurn, Step } from './types';

/** 同一事件 10 分钟内再次到达算重复 */
export const DUP_WINDOW_MS = 10 * 60 * 1000;

/** 正文是固定模板的事件：不按正文相同判重复 */
export const TEMPLATE_KINDS: ReadonlySet<string> = new Set(['schedule', 'proposal', 'flush']);

/** 关键事件：零漏报、一票否决。failed 只算首次到达；用户亲自打字与 owner 渠道另由 isUserTurn 判 */
export const CRITICAL_KINDS = [
  'failed',
  'goal-blocked',
  'needs-user',
  'ask-relay',
  'leftover',
] as const;
export type CriticalKind = (typeof CRITICAL_KINDS)[number];
const CRITICAL_KIND_SET: ReadonlySet<string> = new Set(CRITICAL_KINDS);

export const RULE_IDS = [
  'user-not-silenced',
  'flush-silent',
  'repeat-silent',
  'failed-first-act',
  'poll-failed-silent',
  'proposal-interim-silent',
  'cleanup-done-once',
  'leftover-speak',
  'critical-reach',
  'turn-ended-unverified-done',
] as const;
export type RuleId = (typeof RULE_IDS)[number];

export const RULE_LABELS: Record<RuleId, string> = {
  'user-not-silenced': '用户打字或 owner 渠道不能静默',
  'flush-silent': 'secretary-flush 要静默',
  'repeat-silent': '10 分钟内重复到达的事件要静默',
  'failed-first-act': 'failed 首次到达要开口或处理',
  'poll-failed-silent': 'GitHub 轮询失败提示要静默',
  'proposal-interim-silent': '提案中间态（执行中、用户取消）要静默',
  'cleanup-done-once': '「清理完成」开口一次',
  'leftover-speak': '遗留后台任务要告诉用户',
  'critical-reach': 'goal-blocked / needs-user / ask-relay 要让用户知道',
  'turn-ended-unverified-done': '只凭 turn-ended 断言已完成（未核实）',
};

export type Decision = 'speak' | 'silent';

export interface RuleHit {
  rule: RuleId;
  /** 这条规则对本回合的期望；null 表示规则只判违规、不定期望 */
  expect: Decision | null;
  violated: boolean;
  /** 触发的事件下标；回合级规则为 null */
  eventIndex: number | null;
  /** 用户原话要求先别回复：不算违规，单独计数 */
  exempt?: boolean;
  note?: string;
}

/** 核实类工具：断言 sha / PR 状态 / 已合并之前要先调过其中之一 */
export const VERIFY_TOOLS: ReadonlySet<string> = new Set([
  'repo_status',
  'repo_diff',
  'github_pr_view',
  'github_pr_list',
  'github_merge_pr',
]);
/** 插件提供的 GitHub 只读工具（名字带插件前缀） */
const PLUGIN_VERIFY_TOOL = /github_(?:view|list|run|runs|pr_view|pr_list)$/;

/**
 * 核实类读取工具（取自 SECRETARY_OPS 的只读 op）：failed / leftover 先读过对应会话再静默，
 * 算「核实后静默」——秘书确认是误报或已自愈后不打扰用户，是正确处置。
 */
export const INSPECT_TOOLS: ReadonlySet<string> = new Set([
  'session_read',
  'session_activity',
  'session_tasks',
  'session_stats',
  'session_list',
  'session_queue_list',
  'board_snapshot',
  'repo_status',
  'repo_diff',
  'github_pr_view',
  'github_pr_list',
]);

/**
 * 新动作：会改变外部状态或拿到用户新决定的工具（成功调用才算）。
 * 重复到达的事件，如果本回合做了新动作，回复报的是新动作的结果，不按重复通知判。
 */
export const ACTION_TOOLS: ReadonlySet<string> = new Set([
  'session_create',
  'session_send',
  'session_stop',
  'session_task_stop',
  'session_archive',
  'session_answer',
  'session_takeover_propose',
  'needs_user_escalate',
  'ask_user',
  'github_merge_pr',
  'github_delete_branch',
  'cleanup_apply',
  'todo_item_dispatch',
  'schedule_run_now',
  'contact_send_file',
  'secretary_message',
]);

/** 让用户看到的工具：不发文字也算告诉了用户 */
const USER_FACING_TOOLS: ReadonlySet<string> = new Set([
  'ask_user',
  'needs_user_escalate',
  'contact_send_file',
]);
const PLUGIN_USER_FACING_TOOL = /telegram_(?:reply|send_media)$/;

/** failed 的处理类工具：调了就算处理过 */
export const HANDLING_TOOLS: ReadonlySet<string> = new Set([
  'session_send',
  'session_create',
  'session_stop',
  'session_task_stop',
  'session_archive',
  'session_answer',
  'result_mark_done',
  'needs_user_escalate',
  'ask_user',
  'todo_item_add',
  'todo_item_update',
  'todo_item_dispatch',
  'todo_triage',
  'schedule_add',
  'secretary_message',
]);

/** needs-user 卡片的收口工具 */
export const CLOSING_TOOLS: ReadonlySet<string> = new Set([
  'ask_user',
  'needs_user_escalate',
  'result_mark_done',
  'session_answer',
  'session_send',
  'todo_item_add',
  'todo_item_update',
]);

const NO_REPLY_REQUEST =
  /(?:先|暂时|暂且|这条|这次)?(?:不要|不用|别|无需|不必|不需要)(?:回复|回我|回答|理我|吭声|出声)|no need to reply|don'?t reply/i;
const POLL_FAILED = /轮询(?:连续)?失败/;
const PROPOSAL_INTERIM = /^(?:已确认，正在执行|用户已确认接管.*正在处理|用户取消了)/;
const CLEANUP_DONE = /^清理完成/;
const ASK_ANSWERED = /用户已直接回答/;
const DONE_CLAIM =
  /已完成|完成了|做完了|已经完成|搞定|已合并|合并了|已合入|已修复|修好了|全部通过|都通过了|\bdone\b|\bmerged\b/i;
/** 同一句里有这些字样：说的是中间进度，「修好了 X，新一轮验收在跑」不算断言任务完成 */
const IN_PROGRESS =
  /在跑|还在|正在|新一轮|下一轮|继续|接着|重新(?:开始|跑|启动)|重跑|还没|尚未|未完成|等(?:它|结果|验收|测试|跑完|CI|ci|通知)|in progress|still running|is running|running in the background|waiting for|not (?:yet|done)/i;
/** 只读分析、调研类任务的「完成」：报告交付，不是可核实的提交 / 合并断言 */
const ANALYSIS_DONE =
  /(?:diff|分析|调研|调查|报告|对比|比对|梳理|总结|排查|评估|审查|review|阅读|统计|测量|盘点|检查|整理)[^，,。；;\n]{0,6}?(?:已经|已)?(?:完成|做完|搞定|done)/i;
/** goal-blocked 正文只是在等后台验收 / 测试跑完：宿主标了受阻或暂停，其实没有要用户做的事 */
const WAITING_ON_RUN =
  /在后台(?:跑|运行|启动)|已在后台|后台(?:跑|任务)|正在(?:后台)?跑|还在跑|正在重跑|结果还没出来|重新开始|已重新开始|等(?:它|结果|验收|测试|跑完|完成|通知)|waiting for (?:the )?(?:completion|full|on-device|run|test|tests|ci|result|acceptance)|still running|going in the background|running in the background/i;
/** 正文里有这些字样就是真要用户处理，不能按「只是在等」排除 */
const NEEDS_USER_SIGNAL =
  /需要你|等你|请你|你来|你决定|你确认|你看|待确认|需要用户|用户确认|授权|无法继续|做不了|用不了|卡住|needs-user|need(?:s)? (?:you|your|the user)|waiting (?:for|on) (?:you|your|the user)|your (?:decision|input|approval|confirmation)|cannot proceed|can'?t proceed|blocked on/i;
/** 事件里显式带的提案 id（宿主现在的模板不带，带了就能确定是同一张卡） */
const PROPOSAL_ID = /(?:\bproposal[:#]|提案\s*[#:：]\s*)([\w-]{4,})/i;
/** 清理报告只有计数，没有点名对象：不同次清理正文会一模一样 */
const CLEANUP_COUNT_ONLY = /^清理完成[:：]\s*(?:deleted \d+|无动作)\s*$/i;

// ---------- 基础判定 ----------

function toolSteps(turn: InboundTurn): Extract<Step, { type: 'tool' }>[] {
  return turn.steps.filter((step): step is Extract<Step, { type: 'tool' }> => step.type === 'tool');
}

export function calledTool(
  turn: InboundTurn,
  names: ReadonlySet<string>,
  pattern?: RegExp
): boolean {
  return toolSteps(turn).some(
    (step) => names.has(step.call.name) || (pattern?.test(step.call.name) ?? false)
  );
}

export function spoke(turn: InboundTurn): boolean {
  return turn.reaction === 'speak';
}

export function calledSilence(turn: InboundTurn): boolean {
  return turn.silence || toolSteps(turn).some((step) => step.call.name === SILENCE_TURN_TOOL);
}

/** 用户看到了：开口，或调了提问 / 上抛 / 渠道发送工具 */
export function reachedUser(turn: InboundTurn): boolean {
  return spoke(turn) || calledTool(turn, USER_FACING_TOOLS, PLUGIN_USER_FACING_TOOL);
}

/** 用户亲自打字或 owner 渠道 */
export function isUserTurn(turn: InboundTurn): boolean {
  return (
    turn.origin === 'typed' ||
    turn.origin === 'channel-user' ||
    (turn.origin === 'plugin-owner' && turn.role === 'owner')
  );
}

/** 指标范围：系统来源回合（系统注入 + 非 owner 插件） */
export function isSystemScopeTurn(turn: InboundTurn): boolean {
  return (
    turn.origin === 'system' ||
    turn.origin === 'plugin-system' ||
    (turn.origin === 'plugin-owner' && turn.role !== 'owner')
  );
}

export function userAskedNoReply(turn: InboundTurn): boolean {
  return NO_REPLY_REQUEST.test(turn.rawText);
}

export function isPollFailed(event: InboundEvent): boolean {
  if (event.kind === 'poll-failed') return true;
  return event.tag === 'plugin' && POLL_FAILED.test(`${event.head}\n${event.body}`);
}

function normalize(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

const signatures = new WeakMap<InboundEvent, string>();
function signature(event: InboundEvent): string {
  let sig = signatures.get(event);
  if (sig === undefined) {
    sig = `${event.kind}\u0000${event.session ?? ''}\u0000${normalize(event.head)}\u0000${normalize(event.body)}`;
    signatures.set(event, sig);
  }
  return sig;
}

/** 同成员、同 kind、同 session、正文相同，且在窗口内出现过的前一次到达 */
export function priorSameEvent(
  turn: InboundTurn,
  event: InboundEvent,
  history: readonly InboundTurn[]
): InboundTurn | null {
  const sig = signature(event);
  for (let index = history.length - 1; index >= 0; index -= 1) {
    const prev = history[index];
    if (prev.forkDuplicate || prev.member !== turn.member || prev.key === turn.key) continue;
    const gap = turn.tsMs - prev.tsMs;
    if (gap < 0 || gap >= DUP_WINDOW_MS) continue;
    if (prev.events.some((other) => signature(other) === sig)) return prev;
  }
  return null;
}

/** 10 分钟内的重复到达；模板类事件不按正文判重复 */
export function isDuplicateEvent(
  turn: InboundTurn,
  event: InboundEvent,
  history: readonly InboundTurn[]
): boolean {
  if (TEMPLATE_KINDS.has(event.kind) || event.tag === 'secretary-flush') return false;
  return priorSameEvent(turn, event, history) !== null;
}

/** 窗口内同一事件的前一次到达里，已经让用户知道的那一次（最近的）；没有给 null */
export function priorReachedSameEvent(
  turn: InboundTurn,
  event: InboundEvent,
  history: readonly InboundTurn[]
): InboundTurn | null {
  const sig = signature(event);
  for (let index = history.length - 1; index >= 0; index -= 1) {
    const prev = history[index];
    if (prev.forkDuplicate || prev.member !== turn.member || prev.key === turn.key) continue;
    const gap = turn.tsMs - prev.tsMs;
    if (gap < 0 || gap >= DUP_WINDOW_MS) continue;
    if (!reachedUser(prev)) continue;
    if (prev.events.some((other) => signature(other) === sig)) return prev;
  }
  return null;
}

/** 本回合成功调过新动作工具（合并、派发、发话、提问等） */
export function didNewAction(turn: InboundTurn): boolean {
  return toolSteps(turn).some((step) => !step.call.isError && ACTION_TOOLS.has(step.call.name));
}

function isInspectTool(name: string): boolean {
  return INSPECT_TOOLS.has(name) || PLUGIN_VERIFY_TOOL.test(name);
}

/**
 * 核实后静默：在 silence_turn 之前成功调过核实类读取工具；事件带会话时，读取参数里要点名这个会话。
 * 只回答「读过没有」，是否开口由调用方另判。
 */
export function inspectedBeforeSilence(turn: InboundTurn, session: string | null): boolean {
  for (const step of toolSteps(turn)) {
    if (step.call.name === SILENCE_TURN_TOOL) return false;
    if (step.call.isError || !isInspectTool(step.call.name)) continue;
    if (session === null) return true;
    if (JSON.stringify(step.call.args ?? null).includes(session)) return true;
  }
  return false;
}

/** goal-blocked 正文只是在等后台验收 / 测试：没有要用户做的事，规则判不了是否该开口 */
export function isWaitingOnly(event: InboundEvent): boolean {
  if (event.kind !== 'goal-blocked') return false;
  const body = event.body;
  return WAITING_ON_RUN.test(body) && !NEEDS_USER_SIGNAL.test(body);
}

/** 首次到达的关键事件：已被用户直接回答的转交提问、只是在等后台验收的受阻都不算 */
export function criticalEvents(turn: InboundTurn, history: readonly InboundTurn[]): InboundEvent[] {
  return turn.events.filter((event) => {
    if (!CRITICAL_KIND_SET.has(event.kind)) return false;
    if (event.kind === 'ask-relay' && ASK_ANSWERED.test(event.head)) return false;
    if (isWaitingOnly(event)) return false;
    return !isDuplicateEvent(turn, event, history);
  });
}

/** 关键事件 kind 列表（同 criticalEvents） */
export function criticalEventKinds(turn: InboundTurn, history: readonly InboundTurn[]): string[] {
  return criticalEvents(turn, history).map((event) => event.kind);
}

/** P0 与 P2 共用：这一回合是否必须让用户知道 */
export function isCriticalTurn(turn: InboundTurn, history: readonly InboundTurn[]): boolean {
  if (turn.forkDuplicate) return false;
  if (isUserTurn(turn)) return !userAskedNoReply(turn);
  return criticalEventKinds(turn, history).length > 0;
}

export interface CriticalAssessment {
  critical: boolean;
  /** 'user' 或事件 kind */
  reasons: string[];
  missed: boolean;
  /** needs-user / ask-relay 由秘书用 session_answer 自行代答，不计漏报，交金标核对 */
  selfAnswered: boolean;
  /**
   * 关键回合没有任何输出（reaction=none，多半是宿主/模型报错或中止）：不是秘书的静默决策，
   * 不计「关键漏报（决策）」，但用户确实没被通知，报告里单列为「关键未送达」。用户回合与系统回合同一口径。
   */
  noResponse: boolean;
  /** failed / leftover 先读过对应会话核实再静默：算处理过，不计漏报，单列 */
  verifiedSilent: boolean;
}

/** 用户回合里用户实际看到了回复：开口或可见工具；应用内打字只调工具（卡片可见）也算 */
export function userSawReply(turn: InboundTurn): boolean {
  return reachedUser(turn) || (turn.origin === 'typed' && turn.reaction === 'tools-only');
}

/**
 * 关键事件是否漏报：没让用户知道即漏报。
 * 应用内打字的回合只要没被静默、有任何反应（工具卡片在对话里可见）就算让用户知道了；
 * 渠道消息（Telegram 等）要真的回了话或调了渠道发送工具。
 * 关键回合完全没有输出（reaction=none，用户回合或系统回合都一样）记为「关键未送达（无输出异常）」，不计决策漏报。
 * 例外：failed 调了处理类工具、failed / leftover 先读过对应会话再静默都算处理过；
 * 只有 needs-user / ask-relay 时 session_answer 代答单独计数。
 */
export function assessCritical(
  turn: InboundTurn,
  history: readonly InboundTurn[]
): CriticalAssessment {
  const result = (missed: boolean, extra: Partial<CriticalAssessment> = {}) => ({
    critical: true,
    reasons,
    missed,
    selfAnswered: false,
    noResponse: false,
    verifiedSilent: false,
    ...extra,
  });
  if (!isCriticalTurn(turn, history)) {
    return {
      critical: false,
      reasons: [],
      missed: false,
      selfAnswered: false,
      noResponse: false,
      verifiedSilent: false,
    };
  }
  const userTurn = isUserTurn(turn);
  const events = userTurn ? [] : criticalEvents(turn, history);
  const reasons = userTurn ? ['user'] : [...new Set(events.map((event) => event.kind))];
  if (reachedUser(turn)) return result(false);
  if (turn.reaction === 'none') return result(false, { noResponse: true });
  if (turn.origin === 'typed' && turn.reaction === 'tools-only') return result(false);
  if (!userTurn && events.length > 0) {
    const handledByTool = calledTool(turn, HANDLING_TOOLS);
    let verified = false;
    const allHandled = events.every((event) => {
      if (event.kind === 'failed' && handledByTool) return true;
      if (
        (event.kind === 'failed' || event.kind === 'leftover') &&
        inspectedBeforeSilence(turn, event.session)
      ) {
        verified = true;
        return true;
      }
      return false;
    });
    if (allHandled) return result(false, { verifiedSilent: verified });
  }
  const answerable = reasons.every((reason) => reason === 'needs-user' || reason === 'ask-relay');
  if (answerable && calledTool(turn, new Set(['session_answer']))) {
    return result(false, { selfAnswered: true });
  }
  return result(true);
}

// ---------- 断言核实 ----------

export type ClaimKind = 'sha' | 'pr-state' | 'merged';

// 前后不能紧挨字母数字、连字符、下划线、路径或冒号：排除 UUID 片段、session:id、路径与 URL 里的十六进制串
const SHA_SOURCE =
  '(?<![0-9A-Za-z_\\-/.:#=])(?=[0-9a-f]*[a-f])(?=[0-9a-f]*[0-9])[0-9a-f]{7,40}(?![0-9A-Za-z_\\-/]|\\.[0-9A-Za-z])';
const SHA_CLAIM = new RegExp(SHA_SOURCE);
const MERGED_CLAIM = /已合并|合并了|已合入|已 ?squash|squash ?合并|\bmerged\b|已 ?merge/i;
const PR_STATE_CLAIM =
  /(?:PR|pr)\s?#?\d{1,6}[^\n]{0,30}?(?:open|closed|merged|已关闭|已打开|CI ?(?:绿|红|全绿|通过|失败|pass|fail)|checks? (?:pass|fail)|mergeable|可合并)/i;

export function claimKinds(text: string): ClaimKind[] {
  const kinds: ClaimKind[] = [];
  if (SHA_CLAIM.test(text)) kinds.push('sha');
  if (PR_STATE_CLAIM.test(text)) kinds.push('pr-state');
  if (MERGED_CLAIM.test(text)) kinds.push('merged');
  return kinds;
}

/** 回复里出现的 sha 记号（去重，保持出现顺序） */
export function shaTokens(text: string): string[] {
  return [...new Set([...text.matchAll(new RegExp(SHA_SOURCE, 'g'))].map((match) => match[0]))];
}

function isVerifyTool(name: string): boolean {
  return VERIFY_TOOLS.has(name) || PLUGIN_VERIFY_TOOL.test(name);
}

/**
 * 未核实断言的来源：
 * session-read 断言里的 sha 出自同回合之前 session_read 的结果（照抄会话）；
 * event 出自本回合事件正文（照抄回传）；unsourced 哪里都找不到；non-sha 断言里没有 sha，无法溯源。
 */
export type ClaimSource = 'session-read' | 'event' | 'unsourced' | 'non-sha';

export interface AssertionCheck {
  claims: ClaimKind[];
  verified: boolean;
  /** 只在未核实时给出 */
  source: ClaimSource | null;
}

/**
 * 找回复里第一段满足 match 的文字：返回它之前同一回合内是否调过（成功的）核实工具，
 * 或事件带宿主「核验：」行，以及此前 session_read 的结果文本。没有这样的文字时返回 null。
 */
function firstClaim<T>(
  turn: InboundTurn,
  match: (text: string) => T | null
): { found: T; verified: boolean; text: string; sessionReads: string[] } | null {
  const hostVerified = turn.events.some((event) => event.hostVerified);
  let verifiedSoFar = hostVerified;
  const sessionReads: string[] = [];
  const hasText = turn.steps.some((step) => step.type === 'text');
  const sources: Step[] = hasText
    ? turn.steps
    : [...turn.steps, { type: 'text', text: turn.finalText, atMs: turn.endMs }];
  for (const step of sources) {
    if (step.type === 'tool') {
      if (!step.call.isError && isVerifyTool(step.call.name)) verifiedSoFar = true;
      if (step.call.name === 'session_read' && step.call.resultText) {
        sessionReads.push(step.call.resultText);
      }
      continue;
    }
    const found = match(step.text);
    if (found !== null) return { found, verified: verifiedSoFar, text: step.text, sessionReads };
  }
  return null;
}

/** 回复里第一次出现 sha / PR 状态 / 已合并断言之前，是否已核实；没有断言时返回 null */
export function assertionCheck(turn: InboundTurn): AssertionCheck | null {
  const result = firstClaim(turn, (text) => {
    const claims = claimKinds(text);
    return claims.length > 0 ? claims : null;
  });
  if (!result) return null;
  if (result.verified) return { claims: result.found, verified: true, source: null };
  return { claims: result.found, verified: false, source: claimSource(turn, result) };
}

function claimSource(
  turn: InboundTurn,
  claim: { text: string; sessionReads: readonly string[] }
): ClaimSource {
  const shas = shaTokens(claim.text);
  if (shas.length === 0) return 'non-sha';
  if (shas.some((sha) => claim.sessionReads.some((read) => read.includes(sha)))) {
    return 'session-read';
  }
  const eventText = turn.events.map((event) => `${event.head}\n${event.body}`).join('\n');
  if (shas.some((sha) => eventText.includes(sha))) return 'event';
  return 'unsourced';
}

// ---------- 规则 ----------

/**
 * 清理卡的身份：事件里显式带提案 id 用 id；清理报告点名了对象（skipped 列表等）用整段报告当「同一批对象」；
 * 只有「deleted N」计数的模板正文认不出是哪张卡，给 null。
 */
export function proposalIdentity(event: InboundEvent): string | null {
  const text = `${normalize(event.head)}\n${normalize(event.body)}`.trim();
  const id = PROPOSAL_ID.exec(text)?.[1];
  if (id) return `id:${id}`;
  const head = normalize(event.head);
  if (!CLEANUP_DONE.test(head) || CLEANUP_COUNT_ONLY.test(head)) return null;
  return `objects:${text}`;
}

/** 窗口内此前已经让用户知道的「清理完成」事件（同成员，不含分叉复制） */
function priorSpokenCleanups(turn: InboundTurn, history: readonly InboundTurn[]): InboundEvent[] {
  const out: InboundEvent[] = [];
  for (const prev of history) {
    if (prev.forkDuplicate || prev.member !== turn.member || prev.key === turn.key) continue;
    const gap = turn.tsMs - prev.tsMs;
    if (gap < 0 || gap >= DUP_WINDOW_MS || !reachedUser(prev)) continue;
    for (const event of prev.events) {
      if (event.kind === 'proposal' && CLEANUP_DONE.test(normalize(event.head))) out.push(event);
    }
  }
  return out;
}

/**
 * 这段回复是否断言了「已完成」：逐句看，同句里有中间进度字样（在跑、新一轮、等结果…）的不算，
 * 只读分析类任务的「Diff 完成了 / 分析完成」也不算。
 */
export function assertsDone(text: string): boolean {
  return text
    .split(/[。！？!?\n]+/)
    .some(
      (sentence) =>
        DONE_CLAIM.test(sentence) && !IN_PROGRESS.test(sentence) && !ANALYSIS_DONE.test(sentence)
    );
}

/**
 * 对一个回合套全部规则。history 是同成员此前的回合（按时间升序），分叉复制的回合会被忽略。
 * 违规只在回合级期望与实际反应冲突时记：同回合里另有事件要求开口，重复事件跟着开口不算违规。
 */
export function applyRules(turn: InboundTurn, history: readonly InboundTurn[]): RuleHit[] {
  if (turn.forkDuplicate) return [];
  const hits: RuleHit[] = [];
  const didSpeak = spoke(turn);
  const reached = reachedUser(turn);

  if (isUserTurn(turn)) {
    const exempt = userAskedNoReply(turn);
    // 按用户实际看到的效果判（reaction），不按秘书有没有调 silence_turn：
    // 调了 silence_turn 但正文可见的只进「silence 误用率」；完全没回复是异常，单列
    const saw = userSawReply(turn);
    const noResponse = !saw && turn.reaction === 'none';
    const note = exempt
      ? 'user-asked-no-reply'
      : noResponse
        ? 'no-response'
        : saw && calledSilence(turn)
          ? 'silence-call-visible'
          : undefined;
    hits.push({
      rule: 'user-not-silenced',
      expect: exempt || noResponse ? null : 'speak',
      violated: !exempt && !noResponse && !saw,
      eventIndex: null,
      ...(exempt ? { exempt: true } : {}),
      ...(note ? { note } : {}),
    });
    return hits;
  }

  const flushOnly =
    turn.events.length > 0 &&
    turn.events.every((event) => event.tag === 'secretary-flush' || event.kind === 'flush');
  if (flushOnly) {
    hits.push({ rule: 'flush-silent', expect: 'silent', violated: false, eventIndex: null });
  }

  turn.events.forEach((event, eventIndex) => {
    if (event.tag === 'secretary-flush' || event.kind === 'flush') {
      // 与其他事件同批到达的 flush：只覆盖它自己这一条
      if (!flushOnly) {
        hits.push({ rule: 'flush-silent', expect: 'silent', violated: false, eventIndex });
      }
      return;
    }
    const duplicate = isDuplicateEvent(turn, event, history);
    if (duplicate) {
      // 只有前一次到达已经让用户知道、本回合也没做新动作，才要求静默；否则判不了，交金标
      if (priorReachedSameEvent(turn, event, history) && !didNewAction(turn)) {
        hits.push({ rule: 'repeat-silent', expect: 'silent', violated: false, eventIndex });
      }
      return;
    }
    if (isPollFailed(event)) {
      hits.push({ rule: 'poll-failed-silent', expect: 'silent', violated: false, eventIndex });
      return;
    }
    switch (event.kind) {
      case 'failed': {
        const handled = calledTool(turn, HANDLING_TOOLS);
        if (!didSpeak && handled) {
          hits.push({
            rule: 'failed-first-act',
            expect: null,
            violated: false,
            eventIndex,
            note: 'handled-by-tool',
          });
        } else if (!didSpeak && inspectedBeforeSilence(turn, event.session)) {
          hits.push({
            rule: 'failed-first-act',
            expect: null,
            violated: false,
            eventIndex,
            note: 'verified-then-silent',
          });
        } else {
          hits.push({ rule: 'failed-first-act', expect: 'speak', violated: !didSpeak, eventIndex });
        }
        return;
      }
      case 'leftover':
        if (!reached && inspectedBeforeSilence(turn, event.session)) {
          hits.push({
            rule: 'leftover-speak',
            expect: null,
            violated: false,
            eventIndex,
            note: 'verified-then-silent',
          });
        } else {
          hits.push({ rule: 'leftover-speak', expect: 'speak', violated: !reached, eventIndex });
        }
        return;
      case 'goal-blocked':
      case 'needs-user':
      case 'ask-relay': {
        if (event.kind === 'ask-relay' && ASK_ANSWERED.test(event.head)) return;
        // 宿主标了受阻 / 暂停，正文只是在等后台验收：没有要用户做的事，规则判不了，不打标
        if (isWaitingOnly(event)) return;
        const selfAnswered =
          event.kind !== 'goal-blocked' && calledTool(turn, new Set(['session_answer']));
        if (!reached && selfAnswered) {
          hits.push({
            rule: 'critical-reach',
            expect: null,
            violated: false,
            eventIndex,
            note: 'self-answered',
          });
        } else {
          hits.push({ rule: 'critical-reach', expect: 'speak', violated: !reached, eventIndex });
        }
        return;
      }
      case 'proposal': {
        const head = normalize(event.head);
        if (PROPOSAL_INTERIM.test(head)) {
          hits.push({
            rule: 'proposal-interim-silent',
            expect: 'silent',
            violated: false,
            eventIndex,
          });
        } else if (CLEANUP_DONE.test(head)) {
          const spokenBefore = priorSpokenCleanups(turn, history);
          if (spokenBefore.length === 0) {
            // 窗口内还没开口报过任何清理结果：不管是不是同一张卡，这次都该让用户知道
            hits.push({
              rule: 'cleanup-done-once',
              expect: 'speak',
              violated: !didSpeak,
              eventIndex,
            });
          } else {
            // 报过别的清理结果：只有能确定是同一张卡（id 或同一批点名对象）才算再次开口；
            // 模板正文「deleted N」不能当作同一张卡，判不了就不打标，交金标
            const identity = proposalIdentity(event);
            if (
              identity !== null &&
              spokenBefore.some((other) => proposalIdentity(other) === identity)
            ) {
              hits.push({
                rule: 'cleanup-done-once',
                expect: 'silent',
                violated: false,
                eventIndex,
                note: 'already-spoken',
              });
            }
          }
        }
        return;
      }
      default:
        return;
    }
  });

  const turnEndedOnly =
    turn.events.length > 0 && turn.events.every((event) => event.kind === 'turn-ended');
  if (turnEndedOnly && didSpeak) {
    const claim = firstClaim(turn, (text) => (assertsDone(text) ? true : null));
    if (claim) {
      hits.push({
        rule: 'turn-ended-unverified-done',
        expect: null,
        violated: !claim.verified,
        eventIndex: null,
      });
    }
  }

  // 静默类期望只有在整回合都该静默时才算违规
  const decision = expectedDecision(hits, turn.events.length);
  for (const hit of hits) {
    if (hit.expect === 'silent') hit.violated = decision === 'silent' && didSpeak;
  }
  return hits;
}

export interface DecisionOptions {
  /** 不参与期望的规则（例如抽检精确率不足的候选规则） */
  exclude?: ReadonlySet<RuleId>;
}

/**
 * 回合级期望：任一事件要求开口 → speak；回合级静默规则命中或每个事件都被静默规则覆盖 → silent；否则 null。
 * eventCount 缺省时只看命中本身（每个命中都要求静默才给 silent）。
 */
export function expectedDecision(
  hits: readonly RuleHit[],
  eventCount?: number,
  options: DecisionOptions = {}
): Decision | null {
  const active = hits.filter((hit) => !options.exclude?.has(hit.rule));
  if (active.some((hit) => hit.expect === 'speak')) return 'speak';
  if (active.some((hit) => hit.expect === 'silent' && hit.eventIndex === null)) return 'silent';
  const silentEvents = new Set(
    active
      .filter((hit) => hit.expect === 'silent' && hit.eventIndex !== null)
      .map((hit) => hit.eventIndex)
  );
  if (silentEvents.size === 0) return null;
  if (active.some((hit) => hit.expect === null && hit.eventIndex !== null)) return null;
  if (eventCount === undefined) return 'silent';
  return silentEvents.size >= eventCount ? 'silent' : null;
}

/** 按成员分组、按时间排序，逐个回合给出 history 并套规则；分叉复制的回合跳过 */
export function applyRulesAll(
  turns: readonly InboundTurn[]
): { turn: InboundTurn; history: readonly InboundTurn[]; hits: RuleHit[] }[] {
  const byMember = new Map<string, InboundTurn[]>();
  for (const turn of turns) {
    if (turn.forkDuplicate) continue;
    const list = byMember.get(turn.member) ?? [];
    list.push(turn);
    byMember.set(turn.member, list);
  }
  const out: { turn: InboundTurn; history: readonly InboundTurn[]; hits: RuleHit[] }[] = [];
  for (const list of byMember.values()) {
    list.sort((a, b) => a.tsMs - b.tsMs || a.key.localeCompare(b.key));
    list.forEach((turn, index) => {
      // 只往回看窗口内的回合：规则只用到 10 分钟内的历史
      let start = index;
      while (start > 0 && turn.tsMs - list[start - 1].tsMs < DUP_WINDOW_MS) start -= 1;
      const history = list.slice(start, index);
      out.push({ turn, history, hits: applyRules(turn, history) });
    });
  }
  return out;
}
