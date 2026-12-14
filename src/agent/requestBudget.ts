import { DEFAULT_SUBAGENT_REQUEST_BUDGET } from '@shared/subagentRequestBudget';

// 子代理单次 Run 的模型请求软预算。
// 只数这次 Run 里子代理自己发出的模型请求（assistant 回合）；coworker 每次新 Run 重新计数。
// 主会话和 Bot 成员不走这里。实际数值由设置 subagentRequestBudget 决定（可被子代理类型覆盖），
// 这里的常量只是缺省值；0 表示关闭。
export const SOFT_REQUEST_BUDGET = DEFAULT_SUBAGENT_REQUEST_BUDGET;

/** 到达 1.5 倍强制交出后，再留这么多次请求让交出那一步落地，用完仍不交就硬停。 */
export const BUDGET_STOP_GRACE_REQUESTS = 5;

export function budgetStopThreshold(soft: number = SOFT_REQUEST_BUDGET): number {
  return Math.ceil(soft * 1.5);
}

export type BudgetPhase = 'idle' | 'running' | 'stopping' | 'wrapup' | 'done';

/** notice：到软预算，注入一次收尾提示；stop：到 1.5 倍，中止自由回合并强制交出；hard：宽限耗尽，硬停。 */
export type BudgetAction = 'notice' | 'stop' | 'hard';

export function budgetNoticeText(requests: number, budget: number): string {
  return (
    `[request budget] You have used ${requests} of ${budget} model requests in this run. ` +
    `This budget is per-run, not a permanent limit: your context, your worktree and any uncommitted ` +
    `changes are kept, and when the coordinator sends you another message a new run starts with a ` +
    `fresh budget of ${budget} and the count resets. This is not your last report. ` +
    `So wrap up this run: commit or stash your work in progress, write down what is done, what is ` +
    `left and the exact next step, then end the run and wait to be continued. ` +
    `At ${budgetStopThreshold(budget)} requests the run is force-stopped and whatever you have is ` +
    `handed back.`
  );
}

/** 强制交出时发给子代理的最后一条提示：不许再调工具，马上交已有结论。 */
export function budgetWrapUpPrompt(): string {
  return (
    '[request budget] This run reached its request limit and was stopped. ' +
    'Do not use any more tools. Reply now with what you have: what is done, what is left and the ' +
    'exact next step, plus anything unfinished. Reaching the budget is not a failure and not your ' +
    'last report: the coordinator can continue you with one more message, which starts a new run ' +
    'with a fresh budget, resets the count and keeps your context, worktree and uncommitted changes.'
  );
}

/**
 * 一次 Run 的请求计数与阶段。arm() 开始一个预算 Run（重新计数），disarm() 退出预算。
 * observe() 每见到一次模型请求调用一次，返回这一次该做的动作。
 */
export class RequestBudget {
  private count = 0;
  private phase: BudgetPhase = 'idle';
  private noticeSent = false;
  private pendingNotice: string | undefined;
  private softLimit: number;

  constructor(soft: number = SOFT_REQUEST_BUDGET) {
    this.softLimit = soft;
  }

  get soft(): number {
    return this.softLimit;
  }

  get requests(): number {
    return this.count;
  }

  get phaseNow(): BudgetPhase {
    return this.phase;
  }

  /**
   * 预算 Run 开始；used 是续跑前已用的请求数，接着累计。
   * soft 是本次 Run 的上限（缺省沿用构造时的值）；soft<=0 视为关闭，保持 idle，不计不拦。
   */
  arm(used = 0, soft?: number): void {
    if (soft !== undefined) this.softLimit = soft;
    this.count = used;
    this.noticeSent = false;
    this.pendingNotice = undefined;
    this.phase = this.softLimit > 0 ? 'running' : 'idle';
  }

  /** 非预算回合（主会话、Bot 成员）或 Run 已结束：清零并停止计数。 */
  disarm(): void {
    this.count = 0;
    this.noticeSent = false;
    this.phase = 'idle';
    this.pendingNotice = undefined;
  }

  /** final：这次请求本身就是不带工具调用的最终回答，Run 随之结束，不再打断。 */
  observe(final = false): BudgetAction | undefined {
    if (this.phase === 'idle' || this.phase === 'done') return undefined;
    this.count += 1;
    if (final) return undefined;
    const stop = budgetStopThreshold(this.soft);
    if (this.phase === 'wrapup') {
      if (this.count >= stop + BUDGET_STOP_GRACE_REQUESTS) {
        this.phase = 'done';
        return 'hard';
      }
      return undefined;
    }
    if (this.phase === 'stopping') return undefined;
    if (this.count >= stop) {
      this.phase = 'stopping';
      return 'stop';
    }
    if (!this.noticeSent && this.count >= this.soft) {
      this.noticeSent = true;
      return 'notice';
    }
    return undefined;
  }

  /** 把这次的收尾提示排队，下一次工具结果取走。只在 observe() 返回 notice 时调用。 */
  queueNotice(): void {
    this.pendingNotice = budgetNoticeText(this.count, this.soft);
  }

  /** 取走并清除排队的提示；没有则返回 undefined。重复取只得到一次。 */
  takeNotice(): string | undefined {
    const notice = this.pendingNotice;
    this.pendingNotice = undefined;
    return notice;
  }

  markWrapup(): void {
    if (this.phase === 'stopping') this.phase = 'wrapup';
  }

  markDone(): void {
    this.phase = 'done';
  }
}
