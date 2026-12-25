import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { resolvesInside } from './containedPath';

export const PLAN_GRAPH_VERSION = 1 as const;
export const PLAN_GRAPH_DIR_SEGMENTS = ['.enso', 'plans'] as const;

const SAFE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const MAX_BLOCKS = 128;
const MAX_TITLE_CHARS = 160;
const MAX_GOAL_CHARS = 4000;
const MAX_DESCRIPTION_CHARS = 8000;
const MAX_CRITERIA_ITEMS = 32;
const MAX_CRITERION_CHARS = 500;
const MAX_OWNER_CHARS = 80;
const MAX_REPORT_CHARS = 64 * 1024;
const MAX_FEEDBACK_CHARS = 8000;

export type PlanBlockStatus =
  | 'pending'
  | 'claimed'
  | 'submitted'
  | 'review_passed'
  | 'rework_required'
  | 'done';

export type PlanReviewDecision = 'approve' | 'rework';

export interface PlanBlockSpec {
  id: string;
  title: string;
  description: string;
  dependsOn: string[];
  reviewGate: boolean;
  acceptanceCriteria: string[];
}

export interface PlanManifest {
  version: typeof PLAN_GRAPH_VERSION;
  planId: string;
  title: string;
  goal: string;
  createdAt: string;
  updatedAt: string;
  blocks: PlanBlockSpec[];
}

export interface PlanBlockReviewEntry {
  attempt: number;
  decision: PlanReviewDecision;
  reviewer: string;
  feedback: string;
  at: string;
}

export interface PlanBlockState {
  id: string;
  status: PlanBlockStatus;
  owner?: string;
  attempt: number;
  reviewFeedback?: string;
  reviewHistory: PlanBlockReviewEntry[];
  claimedAt?: string;
  submittedAt?: string;
  reviewedAt?: string;
  completedAt?: string;
  updatedAt: string;
}

export interface PlanGraphState {
  version: typeof PLAN_GRAPH_VERSION;
  planId: string;
  updatedAt: string;
  blocks: Record<string, PlanBlockState>;
}

export interface LoadedPlanGraph {
  manifest: PlanManifest;
  state: PlanGraphState;
  planDir: string;
}

export interface PlanSummary {
  planId: string;
  title: string;
  goal: string;
  createdAt: string;
  updatedAt: string;
  totalBlocks: number;
  counts: Record<PlanBlockStatus, number>;
  completed: boolean;
}

export interface ReadyPlanBlock {
  spec: PlanBlockSpec;
  state: PlanBlockState;
}

export interface CreatePlanBlockInput {
  id: string;
  title: string;
  description?: string;
  dependsOn?: readonly string[];
  reviewGate?: boolean;
  acceptanceCriteria?: readonly string[];
}

export interface CreatePlanInput {
  planId?: string;
  title: string;
  goal: string;
  blocks: readonly CreatePlanBlockInput[];
}

export interface SubmitBlockInput {
  owner?: string;
  report: string;
  evidence?: readonly string[];
  /** When false on a reviewGate:false block, leaves status at 'submitted' instead of auto-completing to 'done'. */
  autoComplete?: boolean;
}

export interface ReviewBlockInput {
  decision: PlanReviewDecision;
  reviewer?: string;
  feedback?: string;
  /** When true (default), an approved block transitions through review_passed to done immediately. */
  finalize?: boolean;
}

export interface PlanGraphOptions {
  now?: () => Date;
}

export type PlanGraphErrorCode =
  | 'INVALID_ID'
  | 'INVALID_INPUT'
  | 'MISSING_DEPENDENCY'
  | 'CYCLE_DETECTED'
  | 'PLAN_ALREADY_EXISTS'
  | 'PLAN_NOT_FOUND'
  | 'BLOCK_NOT_FOUND'
  | 'DEPENDENCIES_NOT_MET'
  | 'INVALID_TRANSITION'
  | 'CORRUPT_STORE';

export class PlanGraphError extends Error {
  readonly code: PlanGraphErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(code: PlanGraphErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'PlanGraphError';
    this.code = code;
    this.details = details;
  }
}

const VALID_STATUSES = new Set<PlanBlockStatus>([
  'pending',
  'claimed',
  'submitted',
  'review_passed',
  'rework_required',
  'done',
]);

export const PLAN_BLOCK_TRANSITIONS: Readonly<Record<PlanBlockStatus, readonly PlanBlockStatus[]>> =
  {
    pending: ['claimed'],
    claimed: ['submitted', 'done'],
    submitted: ['review_passed', 'rework_required', 'done'],
    review_passed: ['done'],
    rework_required: ['claimed'],
    done: [],
  };

export function canTransitionBlockStatus(from: PlanBlockStatus, to: PlanBlockStatus): boolean {
  return PLAN_BLOCK_TRANSITIONS[from].includes(to);
}

export function isValidPlanGraphId(id: string): boolean {
  return SAFE_ID_RE.test(id);
}

export function slugifyPlanId(title: string, fallback = 'plan'): string {
  const base = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+/, '')
    .slice(0, 48)
    .replace(/-+$/, '');
  return base && isValidPlanGraphId(base) ? base : fallback;
}

function assertValidId(id: string, label: string): string {
  if (typeof id !== 'string' || !isValidPlanGraphId(id)) {
    throw new PlanGraphError(
      'INVALID_ID',
      `Invalid ${label} "${String(id)}": must match ${SAFE_ID_RE.source}`,
      { label, id }
    );
  }
  return id;
}

function plansRoot(workspaceDir: string): string {
  if (typeof workspaceDir !== 'string' || !workspaceDir.trim()) {
    throw new PlanGraphError('INVALID_INPUT', 'workspaceDir must be a non-empty path');
  }
  return path.resolve(workspaceDir, ...PLAN_GRAPH_DIR_SEGMENTS);
}

function ensureInside(root: string, target: string, label: string): string {
  const resolvedRoot = path.resolve(root);
  const resolvedTarget = path.resolve(target);
  const rel = path.relative(resolvedRoot, resolvedTarget);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new PlanGraphError('INVALID_ID', `${label} escapes storage root`, {
      label,
      target: resolvedTarget,
    });
  }
  return resolvedTarget;
}

/** .enso、plans 或计划目录可能是仓库里带来的符号链接：读写都不能跟着它走出工作区 */
function assertInWorkspace(workspaceDir: string, target: string, label: string): string {
  if (!resolvesInside(workspaceDir, target)) {
    throw new PlanGraphError('INVALID_ID', `${label} resolves outside the workspace`, { label });
  }
  return target;
}

export function resolvePlanDir(workspaceDir: string, planId: string): string {
  assertValidId(planId, 'planId');
  const root = plansRoot(workspaceDir);
  const planDir = ensureInside(root, path.join(root, planId), 'planId');
  return assertInWorkspace(workspaceDir, planDir, 'planId');
}

export function resolveBlockReportPath(
  workspaceDir: string,
  planId: string,
  blockId: string
): string {
  const planDir = resolvePlanDir(workspaceDir, planId);
  assertValidId(blockId, 'blockId');
  const blocksDir = path.join(planDir, 'blocks');
  const reportPath = ensureInside(blocksDir, path.join(blocksDir, `${blockId}.md`), 'blockId');
  return assertInWorkspace(workspaceDir, reportPath, 'blockId');
}

function isoNow(options?: PlanGraphOptions): string {
  return (options?.now?.() ?? new Date()).toISOString();
}

function atomicWriteFile(filePath: string, content: string): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpName = `.${path.basename(filePath)}.tmp.${process.pid}.${crypto.randomBytes(6).toString('hex')}`;
  const tmpPath = path.join(dir, tmpName);
  try {
    fs.writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o644 });
    fs.renameSync(tmpPath, filePath);
  } catch (error) {
    try {
      if (fs.existsSync(tmpPath)) fs.rmSync(tmpPath, { force: true });
    } catch {
      /* best effort cleanup */
    }
    throw error;
  }
}

function boundedText(value: unknown, label: string, max: number, required: boolean): string {
  if (typeof value !== 'string') {
    if (!required && value === undefined) return '';
    throw new PlanGraphError('INVALID_INPUT', `${label} must be a string`);
  }
  const trimmed = value.trim();
  if (required && !trimmed) {
    throw new PlanGraphError('INVALID_INPUT', `${label} must not be empty`);
  }
  if (trimmed.length > max) {
    throw new PlanGraphError('INVALID_INPUT', `${label} exceeds ${max} characters`);
  }
  return trimmed;
}

/**
 * Validates block IDs, references, and acyclicity (DAG invariant).
 * Returns normalized block specs preserving caller order.
 */
export function validatePlanBlocks(rawBlocks: readonly CreatePlanBlockInput[]): PlanBlockSpec[] {
  if (!Array.isArray(rawBlocks) || rawBlocks.length === 0) {
    throw new PlanGraphError('INVALID_INPUT', 'Plan must contain at least one block');
  }
  if (rawBlocks.length > MAX_BLOCKS) {
    throw new PlanGraphError('INVALID_INPUT', `Plan cannot exceed ${MAX_BLOCKS} blocks`);
  }

  const specs: PlanBlockSpec[] = [];
  const byId = new Map<string, PlanBlockSpec>();

  for (const raw of rawBlocks) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new PlanGraphError('INVALID_INPUT', 'Each block must be an object');
    }
    const id = assertValidId(raw.id, 'blockId');
    if (byId.has(id)) {
      throw new PlanGraphError('INVALID_INPUT', `Duplicate block id "${id}"`, { blockId: id });
    }
    const title = boundedText(raw.title, `block "${id}" title`, MAX_TITLE_CHARS, true);
    const description = boundedText(
      raw.description ?? '',
      `block "${id}" description`,
      MAX_DESCRIPTION_CHARS,
      false
    );
    const rawDeps = raw.dependsOn ?? [];
    if (!Array.isArray(rawDeps)) {
      throw new PlanGraphError('INVALID_INPUT', `block "${id}" dependsOn must be an array`);
    }
    const dependsOn: string[] = [];
    const depSeen = new Set<string>();
    for (const dep of rawDeps) {
      const depId = assertValidId(dep, `dependency of "${id}"`);
      if (depSeen.has(depId)) continue;
      depSeen.add(depId);
      dependsOn.push(depId);
    }

    const rawCriteria = raw.acceptanceCriteria ?? [];
    if (!Array.isArray(rawCriteria) || rawCriteria.length > MAX_CRITERIA_ITEMS) {
      throw new PlanGraphError(
        'INVALID_INPUT',
        `block "${id}" acceptanceCriteria must be an array of up to ${MAX_CRITERIA_ITEMS} items`
      );
    }
    const acceptanceCriteria = rawCriteria.map((item, idx) =>
      boundedText(item, `block "${id}" acceptanceCriteria[${idx}]`, MAX_CRITERION_CHARS, true)
    );

    const spec: PlanBlockSpec = {
      id,
      title,
      description,
      dependsOn,
      reviewGate: raw.reviewGate === true,
      acceptanceCriteria,
    };
    specs.push(spec);
    byId.set(id, spec);
  }

  // 1. Validate all dependencies exist
  for (const spec of specs) {
    const missing = spec.dependsOn.filter((dep) => !byId.has(dep));
    if (missing.length > 0) {
      throw new PlanGraphError(
        'MISSING_DEPENDENCY',
        `Block "${spec.id}" depends on unknown block(s): ${missing.join(', ')}`,
        { blockId: spec.id, missingIds: missing }
      );
    }
  }

  // 2. Validate DAG acyclicity via 3-color DFS (0=unvisited, 1=visiting, 2=visited)
  const color = new Map<string, 0 | 1 | 2>();
  const stack: string[] = [];
  for (const spec of specs) color.set(spec.id, 0);

  const dfs = (id: string): void => {
    color.set(id, 1);
    stack.push(id);
    const spec = byId.get(id)!;
    for (const dep of spec.dependsOn) {
      const depColor = color.get(dep) ?? 0;
      if (depColor === 1) {
        const start = stack.indexOf(dep);
        const cycle = [...stack.slice(start), dep];
        throw new PlanGraphError(
          'CYCLE_DETECTED',
          `Dependency cycle detected: ${cycle.join(' -> ')}`,
          { cycle }
        );
      }
      if (depColor === 0) dfs(dep);
    }
    stack.pop();
    color.set(id, 2);
  };

  for (const spec of specs) {
    if (color.get(spec.id) === 0) dfs(spec.id);
  }

  return specs;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function parseManifest(raw: unknown, expectedPlanId: string): PlanManifest {
  if (!isRecord(raw) || raw.version !== PLAN_GRAPH_VERSION) {
    throw new PlanGraphError('CORRUPT_STORE', `Corrupt manifest.json for plan "${expectedPlanId}"`);
  }
  const planId = assertValidId(String(raw.planId ?? ''), 'planId');
  if (planId !== expectedPlanId) {
    throw new PlanGraphError(
      'CORRUPT_STORE',
      `Manifest planId "${planId}" does not match directory "${expectedPlanId}"`
    );
  }
  const title = boundedText(raw.title, 'title', MAX_TITLE_CHARS, true);
  const goal = boundedText(raw.goal, 'goal', MAX_GOAL_CHARS, true);
  const createdAt = boundedText(raw.createdAt, 'createdAt', 64, true);
  const updatedAt = boundedText(raw.updatedAt, 'updatedAt', 64, true);
  if (!Array.isArray(raw.blocks)) {
    throw new PlanGraphError('CORRUPT_STORE', `Manifest blocks missing in "${expectedPlanId}"`);
  }
  const blocks = validatePlanBlocks(raw.blocks as CreatePlanBlockInput[]);
  return { version: PLAN_GRAPH_VERSION, planId, title, goal, createdAt, updatedAt, blocks };
}

function parseBlockState(raw: unknown, expectedId: string): PlanBlockState {
  if (!isRecord(raw) || raw.id !== expectedId) {
    throw new PlanGraphError('CORRUPT_STORE', `Corrupt block state for "${expectedId}"`);
  }
  const status = raw.status as PlanBlockStatus;
  if (!VALID_STATUSES.has(status)) {
    throw new PlanGraphError('CORRUPT_STORE', `Invalid status "${String(raw.status)}"`);
  }
  if (typeof raw.attempt !== 'number' || !Number.isInteger(raw.attempt) || raw.attempt < 0) {
    throw new PlanGraphError('CORRUPT_STORE', `Invalid attempt for "${expectedId}"`);
  }
  const updatedAt = boundedText(raw.updatedAt, 'updatedAt', 64, true);
  const reviewHistory: PlanBlockReviewEntry[] = [];
  if (Array.isArray(raw.reviewHistory)) {
    for (const item of raw.reviewHistory) {
      if (!isRecord(item)) continue;
      const decision =
        item.decision === 'approve' || item.decision === 'rework' ? item.decision : null;
      if (!decision || typeof item.attempt !== 'number') continue;
      reviewHistory.push({
        attempt: item.attempt,
        decision,
        reviewer: typeof item.reviewer === 'string' ? item.reviewer : 'reviewer',
        feedback: typeof item.feedback === 'string' ? item.feedback : '',
        at: typeof item.at === 'string' ? item.at : updatedAt,
      });
    }
  }
  return {
    id: expectedId,
    status,
    attempt: raw.attempt,
    reviewHistory,
    updatedAt,
    ...(typeof raw.owner === 'string' && raw.owner ? { owner: raw.owner } : {}),
    ...(typeof raw.reviewFeedback === 'string' ? { reviewFeedback: raw.reviewFeedback } : {}),
    ...(typeof raw.claimedAt === 'string' ? { claimedAt: raw.claimedAt } : {}),
    ...(typeof raw.submittedAt === 'string' ? { submittedAt: raw.submittedAt } : {}),
    ...(typeof raw.reviewedAt === 'string' ? { reviewedAt: raw.reviewedAt } : {}),
    ...(typeof raw.completedAt === 'string' ? { completedAt: raw.completedAt } : {}),
  };
}

function parseState(raw: unknown, manifest: PlanManifest): PlanGraphState {
  if (
    !isRecord(raw) ||
    raw.version !== PLAN_GRAPH_VERSION ||
    raw.planId !== manifest.planId ||
    !isRecord(raw.blocks)
  ) {
    throw new PlanGraphError('CORRUPT_STORE', `Corrupt state.json for plan "${manifest.planId}"`);
  }
  const updatedAt = boundedText(raw.updatedAt, 'updatedAt', 64, true);
  const blocks: Record<string, PlanBlockState> = {};
  for (const spec of manifest.blocks) {
    blocks[spec.id] = parseBlockState(raw.blocks[spec.id], spec.id);
  }
  return { version: PLAN_GRAPH_VERSION, planId: manifest.planId, updatedAt, blocks };
}

function readJsonFile(filePath: string, planId: string): unknown {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
      throw new PlanGraphError('PLAN_NOT_FOUND', `Plan "${planId}" not found`, { planId });
    }
    throw error;
  }
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    throw new PlanGraphError('CORRUPT_STORE', `Invalid JSON in ${path.basename(filePath)}`, {
      planId,
    });
  }
}

function nextUniquePlanId(workspaceDir: string, title: string): string {
  const root = plansRoot(workspaceDir);
  const base = slugifyPlanId(title, 'plan');
  let candidate = base;
  for (let i = 2; fs.existsSync(path.join(root, candidate)); i++) {
    candidate = `${base.slice(0, 56)}-${i}`;
  }
  return candidate;
}

function initialBlockReportMarkdown(spec: PlanBlockSpec): string {
  const lines = [
    `# Block: ${spec.title} (\`${spec.id}\`)`,
    '',
    spec.description || '_No description provided._',
  ];
  if (spec.dependsOn.length > 0) {
    lines.push('', `**Depends on:** ${spec.dependsOn.map((id) => `\`${id}\``).join(', ')}`);
  }
  lines.push('', `**Review gate:** ${spec.reviewGate ? 'required' : 'none'}`);
  if (spec.acceptanceCriteria.length > 0) {
    lines.push('', '## Acceptance Criteria', '');
    for (const criterion of spec.acceptanceCriteria) {
      lines.push(`- ${criterion}`);
    }
  }
  lines.push('');
  return lines.join('\n');
}

function formatSubmissionEntry(
  attempt: number,
  owner: string,
  at: string,
  report: string,
  evidence: readonly string[]
): string {
  const lines = ['', `## Attempt ${attempt} — Submitted by ${owner} (${at})`, '', report];
  if (evidence.length > 0) {
    lines.push('', '### Evidence', '');
    for (const item of evidence) {
      lines.push(`- ${item}`);
    }
  }
  lines.push('');
  return lines.join('\n');
}

function formatReviewEntry(entry: PlanBlockReviewEntry): string {
  const verdict = entry.decision === 'approve' ? 'APPROVED' : 'REWORK REQUIRED';
  const lines = [
    '',
    `### Review (Attempt ${entry.attempt}) — ${verdict} by ${entry.reviewer} (${entry.at})`,
    '',
    entry.feedback || '_No additional feedback._',
    '',
  ];
  return lines.join('\n');
}

function appendBlockReport(
  workspaceDir: string,
  planId: string,
  spec: PlanBlockSpec,
  section: string
): void {
  const reportPath = resolveBlockReportPath(workspaceDir, planId, spec.id);
  const existing = fs.existsSync(reportPath)
    ? fs.readFileSync(reportPath, 'utf8')
    : initialBlockReportMarkdown(spec);
  atomicWriteFile(reportPath, `${existing.trimEnd()}\n${section}`);
}

export function createPlan(
  workspaceDir: string,
  input: CreatePlanInput,
  options?: PlanGraphOptions
): LoadedPlanGraph {
  const title = boundedText(input.title, 'title', MAX_TITLE_CHARS, true);
  const goal = boundedText(input.goal, 'goal', MAX_GOAL_CHARS, true);
  const blocks = validatePlanBlocks(input.blocks);
  const planId = input.planId
    ? assertValidId(input.planId, 'planId')
    : nextUniquePlanId(workspaceDir, title);
  const planDir = resolvePlanDir(workspaceDir, planId);
  if (fs.existsSync(path.join(planDir, 'manifest.json'))) {
    throw new PlanGraphError('PLAN_ALREADY_EXISTS', `Plan "${planId}" already exists`, { planId });
  }

  const now = isoNow(options);
  const manifest: PlanManifest = {
    version: PLAN_GRAPH_VERSION,
    planId,
    title,
    goal,
    createdAt: now,
    updatedAt: now,
    blocks,
  };
  const blockStates: Record<string, PlanBlockState> = {};
  for (const spec of blocks) {
    blockStates[spec.id] = {
      id: spec.id,
      status: 'pending',
      attempt: 0,
      reviewHistory: [],
      updatedAt: now,
    };
  }
  const state: PlanGraphState = {
    version: PLAN_GRAPH_VERSION,
    planId,
    updatedAt: now,
    blocks: blockStates,
  };

  fs.mkdirSync(path.join(planDir, 'blocks'), { recursive: true });
  atomicWriteFile(path.join(planDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  atomicWriteFile(path.join(planDir, 'state.json'), `${JSON.stringify(state, null, 2)}\n`);
  for (const spec of blocks) {
    const reportPath = resolveBlockReportPath(workspaceDir, planId, spec.id);
    atomicWriteFile(reportPath, initialBlockReportMarkdown(spec));
  }

  return { manifest, state, planDir };
}

export function loadPlan(workspaceDir: string, planId: string): LoadedPlanGraph {
  const planDir = resolvePlanDir(workspaceDir, planId);
  const manifestRaw = readJsonFile(path.join(planDir, 'manifest.json'), planId);
  const manifest = parseManifest(manifestRaw, planId);
  const stateRaw = readJsonFile(path.join(planDir, 'state.json'), planId);
  const state = parseState(stateRaw, manifest);
  return { manifest, state, planDir };
}

export function summarizePlan(plan: LoadedPlanGraph): PlanSummary {
  const counts: Record<PlanBlockStatus, number> = {
    pending: 0,
    claimed: 0,
    submitted: 0,
    review_passed: 0,
    rework_required: 0,
    done: 0,
  };
  for (const spec of plan.manifest.blocks) {
    const blockState = plan.state.blocks[spec.id];
    if (blockState) counts[blockState.status] += 1;
  }
  const totalBlocks = plan.manifest.blocks.length;
  return {
    planId: plan.manifest.planId,
    title: plan.manifest.title,
    goal: plan.manifest.goal,
    createdAt: plan.manifest.createdAt,
    updatedAt: plan.state.updatedAt,
    totalBlocks,
    counts,
    completed: totalBlocks > 0 && counts.done === totalBlocks,
  };
}

export function listPlans(workspaceDir: string): PlanSummary[] {
  const root = plansRoot(workspaceDir);
  if (!fs.existsSync(root)) return [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const plans: PlanSummary[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !isValidPlanGraphId(entry.name)) continue;
    try {
      plans.push(summarizePlan(loadPlan(workspaceDir, entry.name)));
    } catch {
      /* Skip unreadable or partial plan directories so listing stays resilient */
    }
  }
  return plans.sort(
    (a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.planId.localeCompare(b.planId)
  );
}

function unmetDependencies(spec: PlanBlockSpec, state: PlanGraphState): string[] {
  return spec.dependsOn.filter((depId) => state.blocks[depId]?.status !== 'done');
}

export function getReadyBlocks(workspaceDir: string, planId: string): ReadyPlanBlock[] {
  const plan = loadPlan(workspaceDir, planId);
  return getReadyBlocksFromLoaded(plan);
}

export function getReadyBlocksFromLoaded(plan: LoadedPlanGraph): ReadyPlanBlock[] {
  const ready: ReadyPlanBlock[] = [];
  for (const spec of plan.manifest.blocks) {
    const blockState = plan.state.blocks[spec.id];
    if (!blockState) continue;
    if (blockState.status !== 'pending' && blockState.status !== 'rework_required') continue;
    if (unmetDependencies(spec, plan.state).length === 0) {
      ready.push({ spec, state: blockState });
    }
  }
  return ready;
}

function getSpecAndState(
  plan: LoadedPlanGraph,
  blockId: string
): { spec: PlanBlockSpec; blockState: PlanBlockState } {
  assertValidId(blockId, 'blockId');
  const spec = plan.manifest.blocks.find((item) => item.id === blockId);
  const blockState = plan.state.blocks[blockId];
  if (!spec || !blockState) {
    throw new PlanGraphError(
      'BLOCK_NOT_FOUND',
      `Block "${blockId}" not found in plan "${plan.manifest.planId}"`,
      { planId: plan.manifest.planId, blockId }
    );
  }
  return { spec, blockState };
}

function writeState(plan: LoadedPlanGraph, now: string): LoadedPlanGraph {
  const nextState: PlanGraphState = {
    ...plan.state,
    updatedAt: now,
  };
  atomicWriteFile(path.join(plan.planDir, 'state.json'), `${JSON.stringify(nextState, null, 2)}\n`);
  return { ...plan, state: nextState };
}

export function claimBlock(
  workspaceDir: string,
  planId: string,
  blockId: string,
  owner: string,
  options?: PlanGraphOptions
): { plan: LoadedPlanGraph; block: PlanBlockState } {
  const cleanOwner = boundedText(owner, 'owner', MAX_OWNER_CHARS, true);
  const plan = loadPlan(workspaceDir, planId);
  const { spec, blockState } = getSpecAndState(plan, blockId);
  if (!canTransitionBlockStatus(blockState.status, 'claimed')) {
    throw new PlanGraphError(
      'INVALID_TRANSITION',
      `Cannot claim block "${blockId}" from status "${blockState.status}"`,
      { planId, blockId, status: blockState.status }
    );
  }
  const unmet = unmetDependencies(spec, plan.state);
  if (unmet.length > 0) {
    throw new PlanGraphError(
      'DEPENDENCIES_NOT_MET',
      `Block "${blockId}" is waiting on incomplete dependencies: ${unmet.join(', ')}`,
      { planId, blockId, unmet }
    );
  }
  const now = isoNow(options);
  const updated: PlanBlockState = {
    ...blockState,
    status: 'claimed',
    owner: cleanOwner,
    attempt: blockState.attempt + 1,
    claimedAt: now,
    updatedAt: now,
  };
  plan.state.blocks[blockId] = updated;
  const saved = writeState(plan, now);
  return { plan: saved, block: updated };
}

export function submitBlock(
  workspaceDir: string,
  planId: string,
  blockId: string,
  input: SubmitBlockInput,
  options?: PlanGraphOptions
): { plan: LoadedPlanGraph; block: PlanBlockState; reportPath: string } {
  const report = boundedText(input.report, 'report', MAX_REPORT_CHARS, true);
  const evidence = (input.evidence ?? []).map((item, idx) =>
    boundedText(item, `evidence[${idx}]`, 2000, true)
  );
  const plan = loadPlan(workspaceDir, planId);
  const { spec, blockState } = getSpecAndState(plan, blockId);
  if (blockState.status !== 'claimed') {
    throw new PlanGraphError(
      'INVALID_TRANSITION',
      `Cannot submit block "${blockId}" from status "${blockState.status}" (must be claimed first)`,
      { planId, blockId, status: blockState.status }
    );
  }
  const owner = input.owner
    ? boundedText(input.owner, 'owner', MAX_OWNER_CHARS, true)
    : (blockState.owner ?? 'agent');
  if (input.owner && blockState.owner && owner !== blockState.owner) {
    throw new PlanGraphError(
      'INVALID_TRANSITION',
      `Block "${blockId}" is claimed by "${blockState.owner}", cannot submit as "${owner}"`,
      { planId, blockId, currentOwner: blockState.owner, owner }
    );
  }

  const now = isoNow(options);
  const autoComplete = !spec.reviewGate && input.autoComplete !== false;
  const nextStatus: PlanBlockStatus = autoComplete ? 'done' : 'submitted';
  const updated: PlanBlockState = {
    ...blockState,
    status: nextStatus,
    owner,
    submittedAt: now,
    ...(autoComplete ? { completedAt: now } : {}),
    updatedAt: now,
  };

  appendBlockReport(
    workspaceDir,
    planId,
    spec,
    formatSubmissionEntry(updated.attempt, owner, now, report, evidence)
  );
  plan.state.blocks[blockId] = updated;
  const saved = writeState(plan, now);
  return {
    plan: saved,
    block: updated,
    reportPath: resolveBlockReportPath(workspaceDir, planId, blockId),
  };
}

export function reviewBlock(
  workspaceDir: string,
  planId: string,
  blockId: string,
  input: ReviewBlockInput,
  options?: PlanGraphOptions
): { plan: LoadedPlanGraph; block: PlanBlockState; reportPath: string } {
  if (input.decision !== 'approve' && input.decision !== 'rework') {
    throw new PlanGraphError('INVALID_INPUT', 'review decision must be "approve" or "rework"');
  }
  const reviewer = boundedText(input.reviewer ?? 'reviewer', 'reviewer', MAX_OWNER_CHARS, true);
  const feedback = boundedText(
    input.feedback ?? '',
    'feedback',
    MAX_FEEDBACK_CHARS,
    input.decision === 'rework'
  );
  const plan = loadPlan(workspaceDir, planId);
  const { spec, blockState } = getSpecAndState(plan, blockId);
  if (blockState.status !== 'submitted') {
    throw new PlanGraphError(
      'INVALID_TRANSITION',
      `Cannot review block "${blockId}" from status "${blockState.status}" (must be submitted)`,
      { planId, blockId, status: blockState.status }
    );
  }

  const now = isoNow(options);
  const reviewEntry: PlanBlockReviewEntry = {
    attempt: blockState.attempt,
    decision: input.decision,
    reviewer,
    feedback,
    at: now,
  };

  let nextStatus: PlanBlockStatus;
  if (input.decision === 'rework') {
    nextStatus = 'rework_required';
  } else {
    nextStatus = input.finalize === false ? 'review_passed' : 'done';
  }

  const updated: PlanBlockState = {
    ...blockState,
    status: nextStatus,
    reviewFeedback: feedback || blockState.reviewFeedback,
    reviewHistory: [...blockState.reviewHistory, reviewEntry],
    reviewedAt: now,
    ...(nextStatus === 'done' ? { completedAt: now } : {}),
    updatedAt: now,
  };

  appendBlockReport(workspaceDir, planId, spec, formatReviewEntry(reviewEntry));
  plan.state.blocks[blockId] = updated;
  const saved = writeState(plan, now);
  return {
    plan: saved,
    block: updated,
    reportPath: resolveBlockReportPath(workspaceDir, planId, blockId),
  };
}

export function completeBlock(
  workspaceDir: string,
  planId: string,
  blockId: string,
  options?: PlanGraphOptions
): { plan: LoadedPlanGraph; block: PlanBlockState } {
  const plan = loadPlan(workspaceDir, planId);
  const { blockState } = getSpecAndState(plan, blockId);
  if (
    !canTransitionBlockStatus(blockState.status, 'done') ||
    blockState.status !== 'review_passed'
  ) {
    throw new PlanGraphError(
      'INVALID_TRANSITION',
      `Cannot complete block "${blockId}" from status "${blockState.status}" (must be review_passed)`,
      { planId, blockId, status: blockState.status }
    );
  }
  const now = isoNow(options);
  const updated: PlanBlockState = {
    ...blockState,
    status: 'done',
    completedAt: now,
    updatedAt: now,
  };
  plan.state.blocks[blockId] = updated;
  const saved = writeState(plan, now);
  return { plan: saved, block: updated };
}

export function readBlockReport(workspaceDir: string, planId: string, blockId: string): string {
  loadPlan(workspaceDir, planId);
  const reportPath = resolveBlockReportPath(workspaceDir, planId, blockId);
  if (!fs.existsSync(reportPath)) {
    throw new PlanGraphError('BLOCK_NOT_FOUND', `Report for block "${blockId}" not found`, {
      planId,
      blockId,
    });
  }
  return fs.readFileSync(reportPath, 'utf8');
}
