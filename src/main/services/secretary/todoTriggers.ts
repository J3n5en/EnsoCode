import { type DependencyFacts, dependencyState } from '@shared/secretary/pending';
import type { SecretaryTodo, TodoWait } from '@shared/types/secretary';
import type { GithubOpsCommandResult } from './githubOps';

export const GH_TRIGGER_POLL_MS = 5 * 60 * 1000;
export const GH_TRIGGER_MAX_BACKOFF_MS = 60 * 60 * 1000;

export interface TodoTriggerHit {
  todoId: string;
  firedText: string;
  detail?: string;
  /** 异步轮询开始时的等待条件；落盘前与最新待办核对，期间被换掉就丢弃这次命中 */
  waitFor?: TodoWait;
}

export interface PrSnapshot {
  state?: string;
  mergedAt?: string | null;
  statusCheckRollup?: unknown[];
}

export interface ReleaseSnapshot {
  tagName?: string;
  publishedAt?: string | null;
}

const PASSING_CONCLUSIONS = new Set(['SUCCESS', 'NEUTRAL', 'SKIPPED']);
const PASSING_STATES = new Set(['SUCCESS']);

function isCheckPassing(entry: unknown): 'pass' | 'pending' | 'fail' {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return 'pending';
  const rec = entry as Record<string, unknown>;
  // CheckRun: status + conclusion
  if (typeof rec.status === 'string') {
    const status = rec.status.toUpperCase();
    if (status !== 'COMPLETED') return 'pending';
    const conclusion = typeof rec.conclusion === 'string' ? rec.conclusion.toUpperCase() : '';
    return PASSING_CONCLUSIONS.has(conclusion) ? 'pass' : 'fail';
  }
  // StatusContext: state
  if (typeof rec.state === 'string') {
    const state = rec.state.toUpperCase();
    if (state === 'PENDING' || state === 'EXPECTED') return 'pending';
    return PASSING_STATES.has(state) ? 'pass' : 'fail';
  }
  return 'pending';
}

/** 纯函数：根据 gh pr view 的 JSON 判定 pr_merged / ci_passed 是否命中 */
export function evaluatePrSnapshot(
  kind: 'pr_merged' | 'ci_passed',
  repo: string,
  pr: number,
  snapshot: PrSnapshot
): { hit: false } | { hit: true; firedText: string } {
  const state = (snapshot.state ?? '').toUpperCase();
  const merged =
    state === 'MERGED' || (typeof snapshot.mergedAt === 'string' && snapshot.mergedAt.length > 0);

  if (kind === 'pr_merged') {
    if (merged) return { hit: true, firedText: `${repo} PR #${pr} 已合并` };
    if (state === 'CLOSED') return { hit: true, firedText: `${repo} PR #${pr} 已关闭（未合并）` };
    return { hit: false };
  }

  // ci_passed
  if (merged) return { hit: true, firedText: `${repo} PR #${pr} 已合并` };
  if (state === 'CLOSED') return { hit: true, firedText: `${repo} PR #${pr} 已关闭` };
  const checks = Array.isArray(snapshot.statusCheckRollup) ? snapshot.statusCheckRollup : [];
  if (checks.length === 0) return { hit: false };
  let passed = 0;
  for (const check of checks) {
    const verdict = isCheckPassing(check);
    if (verdict !== 'pass') return { hit: false };
    passed += 1;
  }
  if (passed === 0) return { hit: false };
  return { hit: true, firedText: `${repo} PR #${pr} CI 已全部通过（${passed} 项）` };
}

/** 纯函数：根据 gh release list（及可选 tag ref 命中）判定 release 事件 */
export function evaluateReleaseSnapshot(
  repo: string,
  tag: string | undefined,
  since: number,
  releases: readonly ReleaseSnapshot[],
  tagRefFound = false
): { hit: false } | { hit: true; firedText: string } {
  if (tag) {
    const matched = releases.find((item) => item.tagName === tag);
    if (matched) return { hit: true, firedText: `${repo} 已发布 ${tag}` };
    if (tagRefFound) return { hit: true, firedText: `${repo} 已打标签 ${tag}` };
    return { hit: false };
  }
  const newer = releases.find((item) => {
    if (!item.tagName || !item.publishedAt) return false;
    const ts = Date.parse(item.publishedAt);
    return !Number.isNaN(ts) && ts > since;
  });
  if (newer?.tagName) {
    return { hit: true, firedText: `${repo} 发布了新版本 ${newer.tagName}` };
  }
  return { hit: false };
}

/** 纯函数：复用 dependencyState 判定 session_end 事件 */
export function evaluateSessionEndTodo(
  todo: SecretaryTodo,
  facts: DependencyFacts,
  sessionTitle?: string
): TodoTriggerHit | null {
  if (todo.doneAt !== undefined || todo.waitingOn || todo.firedAt !== undefined) return null;
  if (todo.waitFor?.event?.kind !== 'session_end') return null;
  const state = dependencyState(facts);
  if (state === 'waiting') return null;
  const name = sessionTitle?.trim() ? `「${sessionTitle.trim()}」` : `(${facts.conversationId})`;
  const label =
    state === 'done'
      ? `会话${name}已结束`
      : state === 'failed'
        ? `会话${name}已失败`
        : state === 'stopped'
          ? `会话${name}已被停止`
          : `会话${name}已被删除`;
  return { todoId: todo.id, firedText: label };
}

function classifyGhError(result: GithubOpsCommandResult | null): string {
  if (!result) return '无法检查：gh 不可用或超时';
  const combined = `${result.stderr}\n${result.stdout}`.toLowerCase();
  if (
    combined.includes('not logged') ||
    combined.includes('auth login') ||
    combined.includes('authentication')
  ) {
    return '无法检查：gh 未登录';
  }
  if (combined.includes('rate limit') || combined.includes('403')) {
    return '无法检查：GitHub 接口限流';
  }
  if (
    combined.includes('could not resolve') ||
    combined.includes('network') ||
    combined.includes('timed out')
  ) {
    return '无法检查：网络不可达';
  }
  return '无法检查：仓库或 PR 不可访问';
}

export interface TodoTriggerEvaluatorPorts {
  gh(args: readonly string[]): Promise<GithubOpsCommandResult | null>;
  now(): number;
}

/**
 * 负责带节流与退避的 GitHub 待办事件轮询（异步单飞）：
 * - 每 5 分钟批量查询未触发的 pr_merged / ci_passed / release 待办；
 * - 同 repo/pr 去重合并查询，减少 API 消耗；
 * - gh 失败时指数退避至 1 小时，并输出卡片弱提示 triggerErrors。
 */
export class TodoGhTriggerPoller {
  private inflight = false;
  private nextAllowedAt = 0;
  private failStreak = 0;
  private errors: Record<string, string> = {};

  currentErrors(): Readonly<Record<string, string>> {
    return { ...this.errors };
  }

  async poll(
    todos: readonly SecretaryTodo[],
    ports: TodoTriggerEvaluatorPorts
  ): Promise<{ hits: TodoTriggerHit[]; errorsChanged: boolean }> {
    const now = ports.now();
    const pending = todos.filter(
      (todo) =>
        todo.doneAt === undefined &&
        !todo.waitingOn &&
        todo.firedAt === undefined &&
        todo.waitFor?.event &&
        todo.waitFor.event.kind !== 'session_end'
    );
    if (pending.length === 0) {
      const had = Object.keys(this.errors).length > 0;
      this.errors = {};
      return { hits: [], errorsChanged: had };
    }
    if (this.inflight || now < this.nextAllowedAt) {
      return { hits: [], errorsChanged: false };
    }
    this.inflight = true;
    const prevErrors = JSON.stringify(this.errors);
    const nextErrors: Record<string, string> = {};
    const hits: TodoTriggerHit[] = [];
    let anyGhError = false;
    try {
      const prCache = new Map<string, PrSnapshot | string>();
      const releaseCache = new Map<string, ReleaseSnapshot[] | string>();
      const tagRefCache = new Map<string, boolean>();

      for (const todo of pending) {
        const event = todo.waitFor?.event;
        if (!event || event.kind === 'session_end') continue;

        if (event.kind === 'pr_merged' || event.kind === 'ci_passed') {
          const cacheKey = `${event.repo}#${event.pr}`;
          let cached = prCache.get(cacheKey);
          if (cached === undefined) {
            const res = await ports.gh([
              'pr',
              'view',
              String(event.pr),
              '-R',
              event.repo,
              '--json',
              'state,mergedAt,statusCheckRollup',
            ]);
            if (res?.code !== 0) {
              cached = classifyGhError(res);
              anyGhError = true;
            } else {
              try {
                cached = JSON.parse(res.stdout) as PrSnapshot;
              } catch {
                cached = '无法检查：gh 返回格式异常';
                anyGhError = true;
              }
            }
            prCache.set(cacheKey, cached);
          }
          if (typeof cached === 'string') {
            nextErrors[todo.id] = cached;
            continue;
          }
          const verdict = evaluatePrSnapshot(event.kind, event.repo, event.pr, cached);
          if (verdict.hit)
            hits.push({ todoId: todo.id, firedText: verdict.firedText, waitFor: todo.waitFor });
          continue;
        }

        if (event.kind === 'release') {
          let cached = releaseCache.get(event.repo);
          if (cached === undefined) {
            const res = await ports.gh([
              'release',
              'list',
              '-R',
              event.repo,
              '--limit',
              '10',
              '--json',
              'tagName,publishedAt',
            ]);
            if (res?.code !== 0) {
              cached = classifyGhError(res);
              anyGhError = true;
            } else {
              try {
                const parsed = JSON.parse(res.stdout);
                cached = Array.isArray(parsed) ? (parsed as ReleaseSnapshot[]) : [];
              } catch {
                cached = '无法检查：gh 返回格式异常';
                anyGhError = true;
              }
            }
            releaseCache.set(event.repo, cached);
          }
          if (typeof cached === 'string') {
            nextErrors[todo.id] = cached;
            continue;
          }
          let tagRefFound = false;
          if (event.tag && !cached.some((item) => item.tagName === event.tag)) {
            const tagKey = `${event.repo}@${event.tag}`;
            const known = tagRefCache.get(tagKey);
            if (known === undefined) {
              const tagRes = await ports.gh([
                'api',
                `repos/${event.repo}/git/ref/tags/${encodeURIComponent(event.tag)}`,
              ]);
              tagRefFound = Boolean(tagRes && tagRes.code === 0);
              tagRefCache.set(tagKey, tagRefFound);
            } else {
              tagRefFound = known;
            }
          }
          const since = todo.waitFor?.since ?? todo.updatedAt;
          const verdict = evaluateReleaseSnapshot(
            event.repo,
            event.tag,
            since,
            cached,
            tagRefFound
          );
          if (verdict.hit)
            hits.push({ todoId: todo.id, firedText: verdict.firedText, waitFor: todo.waitFor });
        }
      }

      this.errors = nextErrors;
      if (anyGhError) {
        this.failStreak += 1;
        const backoff = Math.min(
          GH_TRIGGER_MAX_BACKOFF_MS,
          GH_TRIGGER_POLL_MS * 2 ** (this.failStreak - 1)
        );
        this.nextAllowedAt = ports.now() + backoff;
      } else {
        this.failStreak = 0;
        this.nextAllowedAt = ports.now() + GH_TRIGGER_POLL_MS;
      }
      return { hits, errorsChanged: JSON.stringify(this.errors) !== prevErrors };
    } finally {
      this.inflight = false;
    }
  }
}
