import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import {
  type CreatePlanBlockInput,
  claimBlock,
  createPlan,
  getReadyBlocks,
  listPlans,
  loadPlan,
  PlanGraphError,
  type PlanReviewDecision,
  reviewBlock,
  slugifyPlanId,
  submitBlock,
  summarizePlan,
} from '../planGraph';

export interface PlanGraphToolDeps {
  workspaceDir: string | (() => string);
  defaultOwner?: string;
  now?: () => Date;
}

const ACTIONS = ['create', 'status', 'ready', 'claim', 'submit', 'review', 'list'] as const;
type PlanGraphAction = (typeof ACTIONS)[number];
const READONLY_ACTIONS: ReadonlySet<unknown> = new Set(['status', 'ready', 'list']);

/** 会改动计划文件时给出计划目录，只读操作返回 null */
export function planGraphWriteTarget(params: unknown): string | null {
  const record = isRecord(params) ? params : {};
  if (READONLY_ACTIONS.has(record.action)) return null;
  const planId = stringParam(record, 'plan_id', 'planId');
  return `.enso/plans/${planId || slugifyPlanId(stringParam(record, 'title'))}`;
}

const PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  required: ['action'],
  properties: {
    action: {
      type: 'string',
      enum: [...ACTIONS],
      description:
        'Operation to perform: create a DAG plan, inspect status, list ready blocks, claim a block, submit work + report, review (approve/rework), or list plans.',
    },
    plan_id: {
      type: 'string',
      description:
        'Plan identifier (lowercase slug). Optional for create (auto-generated from title if omitted); required for status, ready, claim, submit, review.',
    },
    title: {
      type: 'string',
      description: 'Plan title (required for action="create").',
    },
    goal: {
      type: 'string',
      description: 'High-level goal of the plan (required for action="create").',
    },
    blocks: {
      type: 'array',
      description: 'DAG task blocks (required for action="create").',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'title'],
        properties: {
          id: { type: 'string', description: 'Unique block id (lowercase slug).' },
          title: { type: 'string', description: 'Short block title.' },
          description: { type: 'string', description: 'Detailed work description.' },
          depends_on: {
            type: 'array',
            items: { type: 'string' },
            description:
              'IDs of prerequisite blocks that must reach done before this block is ready.',
          },
          review_gate: {
            type: 'boolean',
            description:
              'When true, submitted work requires explicit review approval before reaching done.',
          },
          acceptance_criteria: {
            type: 'array',
            items: { type: 'string' },
            description: 'Concrete acceptance criteria for verifying completion.',
          },
        },
      },
    },
    block_id: {
      type: 'string',
      description: 'Target block id (required for claim, submit, review).',
    },
    owner: {
      type: 'string',
      description: 'Agent or worker identifier claiming/submitting the block.',
    },
    report: {
      type: 'string',
      description:
        'Markdown execution report written to blocks/<block-id>.md (required for submit).',
    },
    evidence: {
      type: 'array',
      items: { type: 'string' },
      description:
        'Optional list of verification commands, outputs, or artifact references for submit.',
    },
    decision: {
      type: 'string',
      enum: ['approve', 'rework'],
      description: 'Review verdict (required for review).',
    },
    reviewer: {
      type: 'string',
      description: 'Reviewer identifier (optional for review).',
    },
    feedback: {
      type: 'string',
      description: 'Review notes (required when decision="rework").',
    },
  },
} as unknown as ToolDefinition['parameters'];

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function normalizeBlockInput(raw: unknown): CreatePlanBlockInput {
  if (!isRecord(raw)) {
    throw new PlanGraphError('INVALID_INPUT', 'Each block must be an object');
  }
  const dependsOn = Array.isArray(raw.depends_on)
    ? (raw.depends_on as string[])
    : Array.isArray(raw.dependsOn)
      ? (raw.dependsOn as string[])
      : [];
  const acceptanceCriteria = Array.isArray(raw.acceptance_criteria)
    ? (raw.acceptance_criteria as string[])
    : Array.isArray(raw.acceptanceCriteria)
      ? (raw.acceptanceCriteria as string[])
      : [];
  const reviewGate =
    typeof raw.review_gate === 'boolean'
      ? raw.review_gate
      : typeof raw.reviewGate === 'boolean'
        ? raw.reviewGate
        : false;
  return {
    id: typeof raw.id === 'string' ? raw.id.trim() : '',
    title: typeof raw.title === 'string' ? raw.title : '',
    description: typeof raw.description === 'string' ? raw.description : '',
    dependsOn,
    reviewGate,
    acceptanceCriteria,
  };
}

function stringParam(record: Record<string, unknown>, ...keys: string[]): string {
  for (const key of keys) {
    const val = record[key];
    if (typeof val === 'string' && val.trim()) return val.trim();
  }
  return '';
}

function okResult(payload: unknown): Awaited<ReturnType<ToolDefinition['execute']>> {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
    details: payload,
  };
}

function errorResult(error: unknown): Awaited<ReturnType<ToolDefinition['execute']>> {
  const payload =
    error instanceof PlanGraphError
      ? {
          error: error.message,
          code: error.code,
          ...(error.details ? { details: error.details } : {}),
        }
      : { error: error instanceof Error ? error.message : String(error) };
  return {
    content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
    details: payload,
    isError: true,
  };
}

export function createPlanGraphTool(deps: PlanGraphToolDeps): ToolDefinition {
  const resolveWorkspace = () =>
    typeof deps.workspaceDir === 'function' ? deps.workspaceDir() : deps.workspaceDir;
  const opts = deps.now ? { now: deps.now } : undefined;

  return {
    name: 'plan_graph',
    label: 'Plan Graph',
    description:
      'Manage file-backed persistent DAG task plans under .enso/plans/<plan-id>/. ' +
      'Supports creating validated acyclic task graphs with optional review gates, checking status and ready blocks, ' +
      'claiming independent blocks, submitting execution reports to blocks/<block-id>.md, and approving or requesting rework.',
    promptSnippet:
      'plan_graph: persist and advance multi-step DAG task plans with dependencies and review gates under .enso/plans/',
    parameters: PARAMETERS,
    async execute(_toolCallId, params) {
      try {
        const record = isRecord(params) ? params : {};
        const action = stringParam(record, 'action') as PlanGraphAction;
        if (!ACTIONS.includes(action)) {
          return errorResult(
            new PlanGraphError(
              'INVALID_INPUT',
              `Unsupported action "${String(record.action)}". Expected one of: ${ACTIONS.join(', ')}`
            )
          );
        }

        const workspaceDir = resolveWorkspace();

        if (action === 'list') {
          const plans = listPlans(workspaceDir);
          return okResult({ plans });
        }

        if (action === 'create') {
          const planId = stringParam(record, 'plan_id', 'planId') || undefined;
          const title = stringParam(record, 'title');
          const goal = stringParam(record, 'goal');
          const rawBlocks = Array.isArray(record.blocks) ? record.blocks : [];
          const blocks = rawBlocks.map(normalizeBlockInput);
          const created = createPlan(workspaceDir, { planId, title, goal, blocks }, opts);
          return okResult({
            summary: summarizePlan(created),
            manifest: created.manifest,
            readyBlocks: getReadyBlocks(workspaceDir, created.manifest.planId).map(
              (item) => item.spec.id
            ),
          });
        }

        const planId = stringParam(record, 'plan_id', 'planId');
        if (!planId) {
          return errorResult(
            new PlanGraphError('INVALID_INPUT', `action "${action}" requires plan_id`)
          );
        }

        if (action === 'status') {
          const loaded = loadPlan(workspaceDir, planId);
          return okResult({
            summary: summarizePlan(loaded),
            blocks: loaded.manifest.blocks.map((spec) => ({
              ...spec,
              state: loaded.state.blocks[spec.id],
            })),
          });
        }

        if (action === 'ready') {
          const ready = getReadyBlocks(workspaceDir, planId);
          return okResult({
            planId,
            ready: ready.map(({ spec, state }) => ({
              id: spec.id,
              title: spec.title,
              description: spec.description,
              reviewGate: spec.reviewGate,
              acceptanceCriteria: spec.acceptanceCriteria,
              status: state.status,
              attempt: state.attempt,
              ...(state.reviewFeedback ? { reviewFeedback: state.reviewFeedback } : {}),
            })),
          });
        }

        const blockId = stringParam(record, 'block_id', 'blockId');
        if (!blockId) {
          return errorResult(
            new PlanGraphError('INVALID_INPUT', `action "${action}" requires block_id`)
          );
        }

        if (action === 'claim') {
          const owner = stringParam(record, 'owner') || deps.defaultOwner || 'agent';
          const result = claimBlock(workspaceDir, planId, blockId, owner, opts);
          return okResult({
            planId,
            block: result.block,
            summary: summarizePlan(result.plan),
          });
        }

        if (action === 'submit') {
          const report = stringParam(record, 'report');
          const owner = stringParam(record, 'owner') || undefined;
          const evidence = Array.isArray(record.evidence)
            ? record.evidence.filter((item): item is string => typeof item === 'string')
            : undefined;
          const result = submitBlock(
            workspaceDir,
            planId,
            blockId,
            { owner, report, evidence },
            opts
          );
          return okResult({
            planId,
            block: result.block,
            reportPath: result.reportPath,
            summary: summarizePlan(result.plan),
          });
        }

        const decision = stringParam(record, 'decision') as PlanReviewDecision;
        const reviewer = stringParam(record, 'reviewer') || 'reviewer';
        const feedback = typeof record.feedback === 'string' ? record.feedback : '';
        const result = reviewBlock(
          workspaceDir,
          planId,
          blockId,
          { decision, reviewer, feedback },
          opts
        );
        return okResult({
          planId,
          block: result.block,
          reportPath: result.reportPath,
          summary: summarizePlan(result.plan),
          readyBlocks: getReadyBlocks(workspaceDir, planId).map((item) => item.spec.id),
        });
      } catch (error) {
        return errorResult(error);
      }
    },
  };
}
