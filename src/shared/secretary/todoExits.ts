import type { SecretaryTodo, TodoEvent, TodoTriageEntry, TodoWait } from '../types/secretary';

export const TODO_IDLE_DAYS = 7;
export const TODO_IDLE_MS = TODO_IDLE_DAYS * 24 * 60 * 60 * 1000;
export const TODO_DEFER_MAX_DAYS = 30;
export const TODO_DEFER_MAX_MS = TODO_DEFER_MAX_DAYS * 24 * 60 * 60 * 1000;
/** 连续推迟达到第 3 次（已有 2 次连续 defer，再 defer 即第 3 次）时系统强制转 ask_user */
export const TODO_DEFER_LIMIT = 3;
export const TODO_SWEEP_MAX_ITEMS = 15;
export const TODO_SWEEP_MAX_DISPATCH = 3;
export const TODO_TRIAGE_HISTORY_LIMIT = 20;
export const TODO_RECENT_TRIAGE_WINDOW_MS = 48 * 60 * 60 * 1000;
export const TODO_QUESTION_MAX = 500;
export const TODO_OPTION_MAX = 60;
export const TODO_OPTIONS_MAX = 4;
export const TODO_NOTE_MAX = 500;
export const TODO_WAIT_TEXT_MAX = 200;

export const REPO_SLUG_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u;

/** dueAt 到点时记下的触发说明；区分「到点」和事件命中 / 用户答复这几种触发 */
export const TODO_DUE_FIRED_TEXT = '已到点';

export const DEFER_LIMIT_OPTIONS = ['继续等', '现在派发', '关掉'] as const;

export function localDateKey(ts: number): string {
  const date = new Date(ts);
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/** 从最近一条非 defer 处理往后数连续 defer 次数；秘书自己 obsolete 再重开不算打断 */
export function consecutiveDeferCount(triage: readonly TodoTriageEntry[] | undefined): number {
  if (!triage || triage.length === 0) return 0;
  let count = 0;
  for (let i = triage.length - 1; i >= 0; i -= 1) {
    if (triage[i].outcome === 'defer') count += 1;
    else if (triage[i].outcome !== 'obsolete' || triage[i].by === 'user') break;
  }
  return count;
}

export function appendTriage(
  existing: readonly TodoTriageEntry[] | undefined,
  entry: TodoTriageEntry
): TodoTriageEntry[] {
  const next = [...(existing ?? []), entry];
  return next.length > TODO_TRIAGE_HISTORY_LIMIT ? next.slice(-TODO_TRIAGE_HISTORY_LIMIT) : next;
}

/** 是否有尚未到点/尚未触发的明确出口（有出口不算「没动」） */
export function todoHasPendingExit(todo: SecretaryTodo, now: number): boolean {
  if (todo.waitingOn) return true;
  if (todo.dueAt !== undefined && todo.dueAt > now) return true;
  if (todo.waitFor && todo.firedAt === undefined) {
    if (todo.dueAt === undefined || todo.dueAt > now) return true;
  }
  return false;
}

export function todoIsOverdue(todo: SecretaryTodo, now: number): boolean {
  if (todo.doneAt !== undefined || todo.waitingOn) return false;
  return todo.dueAt !== undefined && todo.dueAt <= now;
}

export function todoIdleDays(todo: SecretaryTodo, now: number): number {
  if (now <= todo.updatedAt) return 0;
  return Math.floor((now - todo.updatedAt) / (24 * 60 * 60 * 1000));
}

export type TodoSweepReason = 'fired' | 'overdue' | 'idle';

export function todoSweepCheck(
  todo: SecretaryTodo,
  phase: 'todo' | 'active' | 'problem' | 'done',
  now: number
): { needed: false } | { needed: true; priority: 1 | 2; reason: TodoSweepReason } {
  if (phase === 'done' || phase === 'active' || todo.doneAt !== undefined || todo.waitingOn) {
    return { needed: false };
  }
  if (todo.firedAt !== undefined) {
    return { needed: true, priority: 1, reason: 'fired' };
  }
  if (todo.dueAt !== undefined && todo.dueAt <= now) {
    return { needed: true, priority: 1, reason: 'overdue' };
  }
  if (!todoHasPendingExit(todo, now) && now - todo.updatedAt >= TODO_IDLE_MS) {
    return { needed: true, priority: 2, reason: 'idle' };
  }
  return { needed: false };
}

/** 连续推迟触顶时的默认问题与选项 */
export function buildDeferLimitQuestion(
  todo: SecretaryTodo,
  nextWaitText: string
): { question: string; options: string[] } {
  const prevDefers: string[] = [];
  const entries = todo.triage ?? [];
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    if (entries[i].outcome !== 'defer') break;
    prevDefers.unshift(entries[i].note);
  }
  const history = prevDefers.length > 0 ? prevDefers.join('；') : '之前的等待条件';
  const count = prevDefers.length;
  const question =
    `秘书已经推迟 ${count} 次（${history}），这次又想等「${nextWaitText}」。还要不要做？`.slice(
      0,
      TODO_QUESTION_MAX
    );
  return { question, options: [...DEFER_LIMIT_OPTIONS] };
}

export function formatTodoEventLabel(event: TodoEvent): string {
  if (event.kind === 'pr_merged') return `PR #${event.pr} 合并后 · ${event.repo}`;
  if (event.kind === 'ci_passed') return `PR #${event.pr} CI 通过后 · ${event.repo}`;
  if (event.kind === 'release') {
    return event.tag ? `${event.tag} 发版后 · ${event.repo}` : `下个版本发版后 · ${event.repo}`;
  }
  return `会话结束后`;
}

export function formatTodoWaitSummary(wait: TodoWait): string {
  const trimmed = wait.text.trim();
  if (trimmed) return trimmed;
  return wait.event ? formatTodoEventLabel(wait.event) : '等待条件';
}

/** 从 "owner/repo#123" 或 GitHub PR URL 中解析 repo + pr */
export function parsePrReference(raw: string): { repo?: string; pr: number } | null {
  const trimmed = raw.trim();
  const urlMatch =
    /^https?:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/(\d+)/iu.exec(trimmed);
  if (urlMatch) {
    const pr = Number(urlMatch[2]);
    if (Number.isInteger(pr) && pr > 0) return { repo: urlMatch[1], pr };
  }
  const slugMatch = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(\d+)$/u.exec(trimmed);
  if (slugMatch) {
    const pr = Number(slugMatch[2]);
    if (Number.isInteger(pr) && pr > 0) return { repo: slugMatch[1], pr };
  }
  const numMatch = /^#?(\d+)$/u.exec(trimmed);
  if (numMatch) {
    const pr = Number(numMatch[1]);
    if (Number.isInteger(pr) && pr > 0) return { pr };
  }
  return null;
}

/** 构造巡检批次 id，供日报/巡检结果卡精确绑定 */
export function makeSweepBatchId(now: number): string {
  const date = new Date(now);
  const ymd = localDateKey(now);
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  return `sweep:${ymd}:${hh}${mm}`;
}
