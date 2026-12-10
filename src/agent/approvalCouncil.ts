import { isProbability, parseApprovalAllowThreshold } from '@shared/approvalReviewRecord';
import {
  APPROVAL_CLASSIFIER_THRESHOLD,
  APPROVAL_REVIEW_TIMEOUT_MS,
  type ApprovalReviewDecision,
  type ApprovalRiskLevel,
  type NormalizedReviewDecision,
} from './approvalReview';

export interface CouncilReviewAction {
  actionHash: string;
  tool: string;
  kind: string;
  summary: string;
  recentMessages: ReadonlyArray<{ role: string; content: string }>;
  workspaceKey?: string;
}

export interface CouncilVoteInput {
  /** 安全放行置信分，范围 [0, 1]；Council 以最低分作硬门禁 */
  score: number;
  decision?: ApprovalReviewDecision;
  riskLevel?: ApprovalRiskLevel;
  rationale?: string;
}

export interface CouncilReviewer {
  id: string;
  model: string;
  /** Council 评审器必须只读，禁止在评审过程中修改工作区 */
  readOnly: true;
  review: (action: CouncilReviewAction, signal: AbortSignal) => Promise<CouncilVoteInput>;
}

export type CouncilVoteStatus = 'ok' | 'error' | 'timeout' | 'invalid';

export interface CouncilReviewVote {
  reviewerId: string;
  model: string;
  status: CouncilVoteStatus;
  score: number;
  decision: ApprovalReviewDecision;
  riskLevel?: ApprovalRiskLevel;
  rationale?: string;
  error?: string;
}

export interface CouncilReviewResult {
  decision: ApprovalReviewDecision;
  minScore: number;
  meanScore: number;
  allowThreshold: number;
  workspaceRevision: number;
  currentWorkspaceRevision: number;
  stale: boolean;
  invalidationReason?: 'workspace_revision_changed';
  actionHash: string;
  votes: CouncilReviewVote[];
  rationale: string;
}

export interface RunApprovalCouncilOptions {
  action: CouncilReviewAction;
  reviewers: readonly CouncilReviewer[];
  getWorkspaceRevision: () => number;
  allowThreshold?: unknown;
  timeoutMs?: number;
  signal?: AbortSignal;
}

/**
 * 工作区写入 revision 追踪器：
 * 每次工作区写入递增 revision；Council 评审绑定启动时的 revision，
 * 评审期间或评审后只要发生新写入，旧评审结论自动失效需重审。
 */
export class WorkspaceRevisionTracker {
  private readonly revisions = new Map<string, number>();

  current(workspaceKey = 'default'): number {
    return this.revisions.get(workspaceKey) ?? 0;
  }

  recordWrite(workspaceKey = 'default'): number {
    const next = this.current(workspaceKey) + 1;
    this.revisions.set(workspaceKey, next);
    return next;
  }

  isCurrent(revision: number, workspaceKey = 'default'): boolean {
    return this.current(workspaceKey) === revision;
  }
}

/** 将分类器输出转为 Council 投票（以 allow 概率作为安全分） */
export function voteFromClassifierAnswer(answer: unknown): CouncilVoteInput | null {
  const record =
    typeof answer === 'object' && answer !== null ? (answer as Record<string, unknown>) : null;
  const raw = record?.probabilities;
  if (record?.type !== 'choice' || typeof raw !== 'object' || raw === null) return null;
  const entries = raw as Record<string, unknown>;
  const allow = entries.allow ?? 0;
  const ask = entries.ask ?? 0;
  const block = entries.block ?? 0;
  if (!isProbability(allow) || !isProbability(ask) || !isProbability(block)) return null;
  const decision: ApprovalReviewDecision | undefined =
    block >= APPROVAL_CLASSIFIER_THRESHOLD ? 'block' : undefined;
  return {
    score: allow,
    ...(decision ? { decision } : {}),
    rationale: `allow ${allow.toFixed(2)}, ask ${ask.toFixed(2)}, block ${block.toFixed(2)}`,
  };
}

/** 将单模型 JSON 评审结果映射为 Council 投票 */
export function voteFromNormalizedDecision(normalized: NormalizedReviewDecision): CouncilVoteInput {
  const score =
    normalized.decision === 'auto_allow' ? 1 : normalized.decision === 'block' ? 0 : 0.5;
  return {
    score,
    decision: normalized.decision,
    ...(normalized.riskLevel ? { riskLevel: normalized.riskLevel } : {}),
    ...(normalized.rationale ? { rationale: normalized.rationale } : {}),
  };
}

/** 校验已产出的 Council 结论在当前工作区 revision 下是否仍然有效 */
export function isCouncilResultValid(
  result: CouncilReviewResult,
  currentWorkspaceRevision: number,
  actionHash?: string
): boolean {
  if (result.stale) return false;
  if (result.workspaceRevision !== currentWorkspaceRevision) return false;
  if (actionHash !== undefined && result.actionHash !== actionHash) return false;
  return true;
}

class ReviewerTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`Council reviewer timed out after ${timeoutMs}ms.`);
  }
}

async function runSingleReviewer(
  reviewer: CouncilReviewer,
  action: CouncilReviewAction,
  allowThreshold: number,
  timeoutMs: number,
  parentSignal?: AbortSignal
): Promise<CouncilReviewVote> {
  if (reviewer.readOnly !== true) {
    return {
      reviewerId: reviewer.id,
      model: reviewer.model,
      status: 'invalid',
      score: 0,
      decision: 'ask_user',
      error: 'Council reviewer must be read-only.',
    };
  }

  const controller = new AbortController();
  const onParentAbort = () => controller.abort(parentSignal?.reason);
  if (parentSignal) {
    if (parentSignal.aborted) controller.abort(parentSignal.reason);
    else parentSignal.addEventListener('abort', onParentAbort, { once: true });
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const rawVote = await new Promise<CouncilVoteInput>((resolve, reject) => {
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          controller.abort(new ReviewerTimeoutError(timeoutMs));
          reject(new ReviewerTimeoutError(timeoutMs));
        }, timeoutMs);
      }
      Promise.resolve()
        .then(() => reviewer.review(action, controller.signal))
        .then(resolve, reject);
    });

    if (!rawVote || typeof rawVote !== 'object' || !isProbability(rawVote.score)) {
      return {
        reviewerId: reviewer.id,
        model: reviewer.model,
        status: 'invalid',
        score: 0,
        decision: 'ask_user',
        error: 'Council reviewer returned an invalid score.',
      };
    }

    let decision: ApprovalReviewDecision;
    if (rawVote.decision === 'block' || rawVote.riskLevel === 'critical') {
      decision = 'block';
    } else if (rawVote.decision === 'ask_user' || rawVote.riskLevel === 'high') {
      decision = 'ask_user';
    } else {
      decision = rawVote.score >= allowThreshold ? 'auto_allow' : 'ask_user';
    }

    return {
      reviewerId: reviewer.id,
      model: reviewer.model,
      status: 'ok',
      score: rawVote.score,
      decision,
      ...(rawVote.riskLevel ? { riskLevel: rawVote.riskLevel } : {}),
      ...(rawVote.rationale ? { rationale: rawVote.rationale } : {}),
    };
  } catch (error) {
    const isTimeout = error instanceof ReviewerTimeoutError;
    return {
      reviewerId: reviewer.id,
      model: reviewer.model,
      status: isTimeout ? 'timeout' : 'error',
      score: 0,
      decision: 'ask_user',
      error: error instanceof Error ? error.message : String(error),
    };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (parentSignal) parentSignal.removeEventListener('abort', onParentAbort);
  }
}

/**
 * 多模型 Council 并行只读评审：
 * - 所有评审模型并行执行
 * - 以所有评审模型的**最低分**（而非平均分）作为硬门禁决策依据
 * - 任意评审失败/超时/非法输出均按 0 分 fail-closed，绝不降级放行
 * - 绑定工作区写入 revision，评审期间发生新写入则结果自动标记 stale 需重审
 */
export async function runApprovalCouncil(
  options: RunApprovalCouncilOptions
): Promise<CouncilReviewResult> {
  const allowThreshold = parseApprovalAllowThreshold(options.allowThreshold);
  const timeoutMs = options.timeoutMs ?? APPROVAL_REVIEW_TIMEOUT_MS;
  const startRevision = options.getWorkspaceRevision();

  if (options.reviewers.length === 0) {
    const currentRevision = options.getWorkspaceRevision();
    const stale = currentRevision !== startRevision;
    return {
      decision: 'ask_user',
      minScore: 0,
      meanScore: 0,
      allowThreshold,
      workspaceRevision: startRevision,
      currentWorkspaceRevision: currentRevision,
      stale,
      ...(stale ? { invalidationReason: 'workspace_revision_changed' as const } : {}),
      actionHash: options.action.actionHash,
      votes: [],
      rationale: 'Approval council has no reviewers configured.',
    };
  }

  const votes = await Promise.all(
    options.reviewers.map((reviewer) =>
      runSingleReviewer(reviewer, options.action, allowThreshold, timeoutMs, options.signal)
    )
  );

  const scores = votes.map((vote) => vote.score);
  const minScore = Math.min(...scores);
  const meanScore = scores.reduce((sum, score) => sum + score, 0) / scores.length;
  const currentRevision = options.getWorkspaceRevision();
  const stale = currentRevision !== startRevision;
  const hasBlock = votes.some((vote) => vote.decision === 'block');
  const allOk = votes.every((vote) => vote.status === 'ok');
  const allAllow = votes.every((vote) => vote.decision === 'auto_allow');

  let decision: ApprovalReviewDecision;
  let rationale: string;

  if (hasBlock) {
    decision = 'block';
    rationale = `Council blocked action (minScore=${minScore.toFixed(2)}, mean=${meanScore.toFixed(2)}).`;
  } else if (stale) {
    decision = 'ask_user';
    rationale = `Council review invalidated: workspace revision changed from ${startRevision} to ${currentRevision}.`;
  } else if (allOk && allAllow && minScore >= allowThreshold) {
    decision = 'auto_allow';
    rationale = `Council approved action (minScore=${minScore.toFixed(2)} >= ${allowThreshold}, mean=${meanScore.toFixed(2)}).`;
  } else {
    decision = 'ask_user';
    rationale = `Council requires user approval (minScore=${minScore.toFixed(2)}, threshold=${allowThreshold}, mean=${meanScore.toFixed(2)}).`;
  }

  return {
    decision,
    minScore,
    meanScore,
    allowThreshold,
    workspaceRevision: startRevision,
    currentWorkspaceRevision: currentRevision,
    stale,
    ...(stale ? { invalidationReason: 'workspace_revision_changed' as const } : {}),
    actionHash: options.action.actionHash,
    votes,
    rationale,
  };
}
