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

/** 关键事件：首次到达（非重复）的 CRITICAL_KINDS；已被用户直接回答的转交提问不算 */
export function criticalEventKinds(turn: InboundTurn, history: readonly InboundTurn[]): string[] {
  const kinds: string[] = [];
  for (const event of turn.events) {
    if (!CRITICAL_KIND_SET.has(event.kind)) continue;
    if (event.kind === 'ask-relay' && ASK_ANSWERED.test(event.head)) continue;
    if (isDuplicateEvent(turn, event, history)) continue;
    kinds.push(event.kind);
  }
  return kinds;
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
  /** 用户回合没有任何回复（多半报错或中止）：不是秘书的静默决策，不计漏报，单列 */
  noResponse: boolean;
}

/**
 * 关键事件是否漏报：没让用户知道即漏报。
 * 应用内打字的回合只要没被静默、有任何反应（工具卡片在对话里可见）就算让用户知道了；
 * 渠道消息（Telegram 等）要真的回了话或调了渠道发送工具。
 * 用户回合完全没有回复（reaction=none）记为「无回复（异常）」，不计漏报。
 * 例外：只有 failed 时调了处理类工具算处理过；只有 needs-user / ask-relay 时 session_answer 代答单独计数。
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
    ...extra,
  });
  if (!isCriticalTurn(turn, history)) {
    return { critical: false, reasons: [], missed: false, selfAnswered: false, noResponse: false };
  }
  const userTurn = isUserTurn(turn);
  const reasons = userTurn ? ['user'] : [...new Set(criticalEventKinds(turn, history))];
  if (reachedUser(turn)) return result(false);
  if (userTurn && turn.reaction === 'none') return result(false, { noResponse: true });
  if (turn.origin === 'typed' && turn.reaction === 'tools-only') return result(false);
  if (reasons.every((reason) => reason === 'failed') && calledTool(turn, HANDLING_TOOLS)) {
    return result(false);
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
    const silenced = calledSilence(turn);
    hits.push({
      rule: 'user-not-silenced',
      expect: exempt ? null : 'speak',
      violated: silenced && !exempt,
      eventIndex: null,
      ...(exempt ? { exempt: true, note: 'user-asked-no-reply' } : {}),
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
      hits.push({ rule: 'repeat-silent', expect: 'silent', violated: false, eventIndex });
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
        } else {
          hits.push({ rule: 'failed-first-act', expect: 'speak', violated: !didSpeak, eventIndex });
        }
        return;
      }
      case 'leftover':
        hits.push({ rule: 'leftover-speak', expect: 'speak', violated: !reached, eventIndex });
        return;
      case 'goal-blocked':
      case 'needs-user':
      case 'ask-relay': {
        if (event.kind === 'ask-relay' && ASK_ANSWERED.test(event.head)) return;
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
          const prior = priorSameEvent(turn, event, history);
          if (prior && spoke(prior)) {
            hits.push({
              rule: 'cleanup-done-once',
              expect: 'silent',
              violated: false,
              eventIndex,
              note: 'already-spoken',
            });
          } else {
            hits.push({
              rule: 'cleanup-done-once',
              expect: 'speak',
              violated: !didSpeak,
              eventIndex,
            });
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
    const claim = firstClaim(turn, (text) => (DONE_CLAIM.test(text) ? true : null));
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
