import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentSession, ToolDefinition } from '@earendil-works/pi-coding-agent';
import { gitCommand } from '@shared/gitExecutable';
import { toolParameters } from '@shared/tools/portableSchema';
import type {
  AgentControlToolRequest,
  AgentControlToolResponse,
  AgentTypeSpawnConfig,
  AgentWaitReceipt,
  SubagentModelOption,
} from '@shared/types/agent';
import {
  AGENT_TASK_MAX_RESUMES,
  AGENT_WAIT_DEFAULT_MS,
  AGENT_WAIT_MAX_MS,
  parseAgentControlToolRequest,
  SUBAGENT_SEED_CONTEXTS,
} from '@shared/types/agent';
import { type BlockingWait, detachedWaitNote } from './backgroundTasks';
import { CHILD_THINKING_LEVELS, resolveChildThinkingInput } from './childReasoning';
import type { WorkspaceClaims } from './workspaceClaims';

export const SUBAGENT_ISOLATION_MODES = ['worktree'] as const;
export type SubagentIsolationMode = (typeof SUBAGENT_ISOLATION_MODES)[number];

export interface SubagentWorktreeHandle {
  repoPath: string;
  path: string;
  branch: string;
  baseBranch: string | null;
  baseCommit: string;
}

export interface SubagentWorktreeReport {
  path: string;
  branch: string;
  baseBranch: string | null;
  baseCommit: string;
  cleanupGuidance: string;
}

export interface SubagentInvokeOptions {
  /** 隔离 worktree 的工作目录覆盖 */
  cwd?: string;
  /** 本次 spawn 创建的隔离 worktree 元信息 */
  worktree?: SubagentWorktreeHandle;
}

export interface SubagentWorktreeIsolation {
  /** 当前工作区路径（请求 isolation:"worktree" 时必须是 git 仓库） */
  cwd: string;
  /** 隔离 worktree 的托管根目录；缺省落在临时目录下独立目录 */
  worktreeRoot?: string;
  /** 可选自定义 worktree 工厂（默认走内置纯 git worktree 辅助函数） */
  createWorktree?: (options: {
    repoPath: string;
    label: string;
    worktreeRoot?: string;
  }) => Promise<SubagentWorktreeHandle>;
  /** 仅在 spawn 失败且 worktree 无任何提交/改动时执行的安全回滚 */
  cleanupUntouchedWorktree?: (handle: SubagentWorktreeHandle) => Promise<void>;
  /** 可选工作区写边界协调器：登记隔离 worktree 边界并在 dismiss 时释放 */
  workspaceClaims?: WorkspaceClaims;
  /** 父会话的 claim owner id */
  parentOwnerId?: string;
}

export interface UnifiedSubagentDeps {
  agentTypes: AgentTypeSpawnConfig[];
  models: SubagentModelOption[];
  invoke(
    request: AgentControlToolRequest,
    signal?: AbortSignal,
    detach?: AbortSignal,
    options?: SubagentInvokeOptions
  ): Promise<AgentControlToolResponse>;
  /** 登记阻塞等待，供插话 / 用户「不等了」提前结束 */
  trackWait?(toolCallId: string): BlockingWait;
  /** 可选工作区隔离配置：启用 spawn isolation:"worktree" */
  worktreeIsolation?: SubagentWorktreeIsolation;
}

function runGit(cwd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(gitCommand(), args, { cwd, encoding: 'utf8' }, (error, stdout, stderr) => {
      if (!error) resolve(stdout.trim());
      else reject(new Error(`git ${args[0]} failed: ${stderr.trim() || error.message}`));
    });
  });
}

function slugifyWorktreeLabel(label: string): string {
  const slug = label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24)
    .replace(/-+$/, '');
  return slug || 'task';
}

/** 为子代理在 git 仓库中创建隔离 worktree 与独立分支，不触碰主工作树 */
export async function createSubagentWorktree(options: {
  repoPath: string;
  label: string;
  worktreeRoot?: string;
}): Promise<SubagentWorktreeHandle> {
  let repoPath: string;
  try {
    repoPath = await runGit(options.repoPath, ['rev-parse', '--show-toplevel']);
  } catch {
    throw new Error(`not a git repository: ${options.repoPath}`);
  }
  let baseCommit: string;
  try {
    baseCommit = await runGit(repoPath, ['rev-parse', 'HEAD^{commit}']);
  } catch {
    throw new Error('repository has no commits; create an initial commit first');
  }
  const baseBranch = (await runGit(repoPath, ['branch', '--show-current']).catch(() => '')) || null;
  const slug = slugifyWorktreeLabel(options.label);
  const root = options.worktreeRoot ?? join(tmpdir(), 'enso-subagent-worktrees');
  await mkdir(root, { recursive: true });

  let branch = '';
  let worktreePath = '';
  for (let attempt = 0; attempt < 8; attempt++) {
    const token = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}${attempt ? `-${attempt}` : ''}`;
    const candidateBranch = `enso/subagent-${slug}-${token}`;
    const candidatePath = join(root, `${slug}-${token}`);
    const existsBranch = Boolean(await runGit(repoPath, ['branch', '--list', candidateBranch]));
    if (!existsBranch && !existsSync(candidatePath)) {
      branch = candidateBranch;
      worktreePath = candidatePath;
      break;
    }
  }
  if (!branch || !worktreePath) {
    throw new Error('failed to allocate a unique worktree branch and directory');
  }
  await runGit(repoPath, ['worktree', 'add', '-b', branch, worktreePath, baseCommit]);
  return {
    repoPath,
    path: worktreePath,
    branch,
    baseBranch,
    baseCommit,
  };
}

/** 仅当 worktree 完全干净且没有任何新提交时才清理，绝不自动销毁未合并提交或改动 */
export async function removeSubagentWorktreeIfUntouched(
  handle: SubagentWorktreeHandle
): Promise<boolean> {
  if (!existsSync(handle.path)) return false;
  try {
    const porcelain = await runGit(handle.path, ['status', '--porcelain']);
    if (porcelain.length > 0) return false;
    const head = await runGit(handle.path, ['rev-parse', 'HEAD']);
    if (head !== handle.baseCommit) return false;
    try {
      await runGit(handle.repoPath, ['worktree', 'remove', handle.path]);
    } catch {
      await rm(handle.path, { recursive: true, force: true });
      await runGit(handle.repoPath, ['worktree', 'prune']).catch(() => undefined);
    }
    await runGit(handle.repoPath, ['branch', '-D', handle.branch]).catch(() => undefined);
    return true;
  } catch {
    return false;
  }
}

export function formatSubagentWorktreeReport(
  handle: SubagentWorktreeHandle
): SubagentWorktreeReport {
  const baseLabel = handle.baseBranch ?? handle.baseCommit.slice(0, 8);
  return {
    path: handle.path,
    branch: handle.branch,
    baseBranch: handle.baseBranch,
    baseCommit: handle.baseCommit,
    cleanupGuidance:
      `Isolated worktree retained at "${handle.path}" on branch "${handle.branch}" (base: ${baseLabel}). ` +
      `Unmerged commits are never auto-deleted. Inspect with \`git -C "${handle.path}" status\` and ` +
      `\`git -C "${handle.path}" log ${baseLabel}..HEAD\`, then merge or cherry-pick before removing with ` +
      `\`git worktree remove "${handle.path}"\`.`,
  };
}

export function buildIsolatedWorktreePrompt(
  prompt: string,
  handle: SubagentWorktreeHandle
): string {
  return (
    `[Isolated Git Worktree]\n` +
    `Working directory: ${handle.path}\n` +
    `Branch: ${handle.branch}\n` +
    `Base: ${handle.baseBranch ?? handle.baseCommit}\n` +
    `Do all file reads, edits, builds, and git commands strictly inside "${handle.path}". ` +
    `Never modify files in the main repository ("${handle.repoPath}"). ` +
    `Keep your changes on branch "${handle.branch}" so the caller can review and merge them safely.\n\n` +
    prompt
  );
}

function appendWorktreeSummary(text: string, report: SubagentWorktreeReport): string {
  if (text.includes(report.branch) && text.includes(report.path)) return text;
  const summary =
    `Isolated worktree: ${report.path}\n` +
    `Branch: ${report.branch}\n` +
    `${report.cleanupGuidance}`;
  return text.trim() ? `${text}\n\n---\n${summary}` : summary;
}

const WAIT_TIMEOUT_NOTE =
  'The wait timed out; this is not a failure. Pending Runs keep going and you will be notified automatically when each finishes — continue other work instead of waiting again.';

/** 后台回执的知识边界：通知到达前模型对结果一无所知 */
const BACKGROUND_RECEIPT_NOTE =
  'The subagent is working in the background. You will be notified automatically when the Run completes. ' +
  'You know nothing about its results until that notification arrives — do not report, assume, or predict them; continue other work or respond to the user in the meantime. ' +
  'If the user asks for progress, say it is still running. Do not duplicate its work on the same files or topics. ' +
  'agentId and runId are internal ids — do not mention them to the user.';

/** 脚本内嵌套 spawn 的句柄纪律：不 await 就拿不到 agentId，子代理变孤儿 */
const CODEMODE_SPAWN_GUIDELINE =
  'When spawning from inside a codemode script (`tools.subagent`), await every spawn and keep the returned agentId/runId: ' +
  'a spawn promise the script never awaits ends with the script and its receipt is lost, leaving an orphan agent you cannot manage. ' +
  'The harness echoes the handles of every nested spawn in the codemode result as a safety net, but awaiting is the only way the script itself can use them.';

/**
 * schema 校验前归一化：漏传 operation 但带 description 与 prompt 视为 spawn，
 * 其余缺失或非法 operation 抛可读错误；超限的 timeoutMs 截到上限，不报错
 */
export function normalizeSubagentArgs(params: unknown): unknown {
  if (!params || typeof params !== 'object' || Array.isArray(params)) return params;
  let record = params as Record<string, unknown>;
  if (record.operation === undefined || record.operation === null) {
    const filled = (value: unknown) => typeof value === 'string' && value.trim() !== '';
    if (!filled(record.description) || !filled(record.prompt)) {
      throw new Error(
        `subagent requires operation. To spawn, pass operation:"spawn" with non-empty description and prompt; other operations: ${SUBAGENT_OPERATIONS.slice(1).join(', ')}`
      );
    }
    record = { ...record, operation: 'spawn' };
  } else if (
    !SUBAGENT_OPERATIONS.includes(record.operation as (typeof SUBAGENT_OPERATIONS)[number])
  ) {
    throw new Error(
      `unknown operation ${JSON.stringify(record.operation)}. Expected one of: ${SUBAGENT_OPERATIONS.join(', ')}`
    );
  }
  if (typeof record.timeoutMs !== 'number' || !Number.isFinite(record.timeoutMs)) return record;
  const timeoutMs = Math.min(AGENT_WAIT_MAX_MS, Math.max(0, Math.round(record.timeoutMs)));
  return timeoutMs === record.timeoutMs ? record : { ...record, timeoutMs };
}

function waitReceiptOf(value: unknown): AgentWaitReceipt | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const record = value as { report?: unknown; timedOut?: unknown };
  if (typeof record.timedOut === 'boolean') return record as unknown as AgentWaitReceipt;
  const report = record.report as { timedOut?: unknown } | undefined;
  return typeof report?.timedOut === 'boolean' ? (report as AgentWaitReceipt) : undefined;
}

/** 把用户为子代理模型填写的选型描述拼成 "name: description"，空白描述跳过 */
export function describeSubagentModels(
  models: readonly Pick<SubagentModelOption, 'name' | 'description'>[]
): string {
  return models
    .filter((model) => model.description?.trim())
    .map((model) => `${model.name}: ${model.description?.trim()}`)
    .join('; ');
}

const SUBAGENT_OPERATIONS = [
  'spawn',
  'send',
  'wait',
  'report',
  'list',
  'message',
  'stop',
  'dismiss',
  'resume',
] as const;

const REQUIRED_FIELDS: Partial<Record<string, string[]>> = {
  send: ['agentId', 'message'],
  report: ['runId'],
  stop: ['runId'],
  dismiss: ['agentId'],
  resume: ['agentId'],
  message: ['to', 'text'],
};

const SCHEMA_GATE_HINT = 'schema: object, gate: {commandRef: string}';
const FIELD_HINTS: Partial<Record<string, string>> = {
  spawn: `mode: task|coworker, name: non-empty string, seed_context: ${SUBAGENT_SEED_CONTEXTS.join('|')}, isolation: ${SUBAGENT_ISOLATION_MODES.join('|')}, wait: boolean, ${SCHEMA_GATE_HINT}`,
  send: `delivery: auto|steer|next, expectedRunId: non-empty string, wait: boolean, ${SCHEMA_GATE_HINT}`,
  wait: `until: all|any, timeoutMs: integer 0-${AGENT_WAIT_MAX_MS}`,
  list: 'status: creating|ready|active|parked|closed, cursor: non-empty string, limit: integer 1-100',
};

/** normalize 返回空时点名缺失或非法的字段 */
function describeInvalidSubagentParams(params: Record<string, unknown>): string {
  const { operation } = params;
  if (!SUBAGENT_OPERATIONS.includes(operation as (typeof SUBAGENT_OPERATIONS)[number])) {
    return `unknown operation ${JSON.stringify(operation)}. Expected one of: ${SUBAGENT_OPERATIONS.join(', ')}`;
  }
  const op = operation as string;
  if (op !== 'spawn' && params.seed_context !== undefined) {
    return 'seed_context is only supported for operation:"spawn"';
  }
  if (op !== 'spawn' && params.isolation !== undefined) {
    return 'isolation is only supported for operation:"spawn"';
  }
  const blank = (value: unknown) => typeof value !== 'string' || !value.trim();
  const missing = (REQUIRED_FIELDS[op] ?? []).filter((key) => blank(params[key]));
  if (op === 'wait') {
    const runIds = Array.isArray(params.runIds)
      ? params.runIds
      : params.runId !== undefined
        ? [params.runId]
        : [];
    if (runIds.length === 0) missing.push('runId or runIds');
    else if (runIds.some(blank) || new Set(runIds).size !== runIds.length) {
      return 'wait requires distinct non-empty run ids in runIds (or a single runId)';
    }
  }
  if (missing.length > 0) return `${op} requires non-empty ${missing.join(' and ')}`;
  return `check ${op} fields (${FIELD_HINTS[op] ?? (REQUIRED_FIELDS[op] ?? []).join(', ')})`;
}

export function createUnifiedSubagentTool(deps: UnifiedSubagentDeps): ToolDefinition {
  const modelNames = deps.models.map((model) => model.name);
  const modelNotes = describeSubagentModels(deps.models);
  const typeNames = deps.agentTypes.map((agentType) => agentType.name);
  const worktreeByAgentId = new Map<string, SubagentWorktreeHandle>();
  const worktreeByRunId = new Map<string, SubagentWorktreeHandle>();
  const normalize = (params: Record<string, unknown>): AgentControlToolRequest | null => {
    const operation = params.operation;
    if (operation === 'spawn') {
      if (
        params.isolation !== undefined &&
        !SUBAGENT_ISOLATION_MODES.includes(params.isolation as SubagentIsolationMode)
      ) {
        return null;
      }
      const agentTypeName = typeof params.agent_type === 'string' ? params.agent_type : undefined;
      const agentType = agentTypeName
        ? deps.agentTypes.find((candidate) => candidate.name === agentTypeName)
        : undefined;
      if (agentTypeName && !agentType) {
        throw new Error(
          `unknown agent_type "${agentTypeName}". Available: [${typeNames.join(', ')}]`
        );
      }
      const modelInput = typeof params.model === 'string' ? params.model : undefined;
      const { modelName: requestedModel, thinking } = resolveChildThinkingInput(
        modelInput,
        typeof params.thinking === 'string' ? params.thinking : undefined
      );
      // agent_pick 漏传时按设置顺序取第一个可选模型，回执注明，省一轮重试
      const modelName =
        requestedModel ?? (agentType?.allowModelOverride ? modelNames[0] : undefined);
      if (modelName && !deps.models.some((model) => model.name === modelName)) {
        throw new Error(`unknown model "${modelName}". Available: [${modelNames.join(', ')}]`);
      }
      if (agentType && agentType.allowModelOverride === false && modelName) {
        throw new Error(`agent_type "${agentType.name}" does not allow custom model selection.`);
      }
      if (agentType?.allowModelOverride && !modelName) {
        throw new Error(
          `agent_type "${agentType.name}" requires a model. Available: [${modelNames.join(', ')}]`
        );
      }
      const description = typeof params.description === 'string' ? params.description.trim() : '';
      const prompt = typeof params.prompt === 'string' ? params.prompt.trim() : '';
      const name = typeof params.name === 'string' ? params.name.trim() : '';
      const label =
        description ||
        name ||
        prompt
          .split('\n')
          .map((line) => line.trim())
          .find(Boolean)
          ?.slice(0, 80) ||
        '';
      if (!label || !prompt) {
        const missing = [label ? '' : 'description', prompt ? '' : 'prompt'].filter(Boolean);
        throw new Error(`spawn requires non-empty ${missing.join(' and ')}`);
      }
      const candidate = {
        operation,
        mode: params.mode ?? 'task',
        ...(typeof params.name === 'string' ? { name: params.name } : {}),
        description: label,
        prompt,
        ...(agentTypeName ? { agentType: agentTypeName } : {}),
        ...(modelName ? { model: modelName } : {}),
        ...(thinking ? { thinking } : {}),
        ...(params.seed_context !== undefined ? { seedContext: params.seed_context } : {}),
        wait: params.wait ?? false,
        ...(params.schema !== undefined ? { schema: params.schema } : {}),
        ...(params.gate !== undefined ? { gate: params.gate } : {}),
      };
      return parseAgentControlToolRequest(candidate);
    }
    if (params.seed_context !== undefined || params.isolation !== undefined) {
      return null;
    }
    if (operation === 'send') {
      return parseAgentControlToolRequest({
        operation,
        agentId: params.agentId,
        message: params.message,
        delivery: params.delivery ?? 'auto',
        ...(params.expectedRunId !== undefined ? { expectedRunId: params.expectedRunId } : {}),
        wait: params.wait ?? false,
        ...(params.schema !== undefined ? { schema: params.schema } : {}),
        ...(params.gate !== undefined ? { gate: params.gate } : {}),
      });
    }
    if (operation === 'wait') {
      const runIds = Array.isArray(params.runIds)
        ? params.runIds
        : params.runId !== undefined
          ? [params.runId]
          : [];
      return parseAgentControlToolRequest({
        operation,
        runIds,
        until: params.until ?? 'all',
        ...(params.timeoutMs !== undefined ? { timeoutMs: params.timeoutMs } : {}),
      });
    }
    if (operation === 'report' || operation === 'stop') {
      return parseAgentControlToolRequest({ operation, runId: params.runId });
    }
    if (operation === 'dismiss' || operation === 'resume') {
      return parseAgentControlToolRequest({ operation, agentId: params.agentId });
    }
    if (operation === 'list') {
      return parseAgentControlToolRequest({
        operation,
        ...(params.status !== undefined ? { status: params.status } : {}),
        ...(params.cursor !== undefined ? { cursor: params.cursor } : {}),
        limit: params.limit ?? 20,
      });
    }
    if (operation === 'message') {
      return parseAgentControlToolRequest({ operation, to: params.to, text: params.text });
    }
    return null;
  };
  return {
    name: 'subagent',
    label: 'Subagent',
    description:
      'Every call must pass operation, including operation:"spawn". Spawn requires non-empty description and prompt parameters; omit both for every other operation. ' +
      'Create and control delegated agents. mode=task is one-shot; mode=coworker preserves context for multiple Runs. ' +
      'All operations are Main-authorized. Spawning and sending are asynchronous unless wait:true; ' +
      'you are notified automatically when a Run finishes. ' +
      'A task interrupted before it finished keeps its progress: continue it with operation:"resume" and its agentId — do not spawn it again.',
    promptSnippet:
      'subagent: always pass operation (operation:"spawn" to spawn). spawn requires non-empty description and prompt. Other operations omit both. ' +
      'Spawn task/coworker agents, list owned agents, send Runs or bound messages, wait/report/stop a Run, dismiss an Agent, or resume an interrupted task. Default spawn mode=task and wait=false; finished Runs notify you automatically.',
    promptGuidelines: [
      'Every subagent call must pass operation; to spawn, pass operation:"spawn". spawn requires non-empty description and prompt. Omit both for every other operation.',
      'On spawn, description is the title the user sees in subagent history. Write a short human-readable label of the work, not an id or slug. name is an optional internal handle and is not the title.',
      'Agent and Run are different identities: use runId for wait/report/stop and agentId for send/dismiss/resume.',
      `When a task Run is interrupted by something recoverable — a network or provider error that persisted through automatic retries, or an agent worker crash — its Agent is parked with its progress saved and the completion notice says so. Call resume with that agentId to continue from where it stopped (at most ${AGENT_TASK_MAX_RESUMES} times per task) — do not spawn the same task again, which starts over from scratch. If you lost the agentId, list with status:"parked" finds it. Failures that retrying cannot fix (bad request, auth, request budget) close the task instead.`,
      "Delegate when the work matches an available agent type, when two independent investigations can run in parallel, when answering needs broad exploration across several files, or when a long-running job can proceed in the background. For a known file, symbol, or single fact, use the direct tool (read for a known path, grep for a specific symbol) instead, and do not repeat work you delegated. Once you've delegated a search, don't also run it yourself.",
      'Treat the delivered report as your source of record: do not re-read files it covered unless you are about to edit them or the report is incomplete.',
      'Default to doing the work yourself in this thread: a few reads, one search, a short edit, or a single check is faster inline than delegating. Do not fan out several subagents for one small task, do not spawn a subagent to review or re-check work you can verify yourself, and keep the count low — one well-briefed subagent beats several thin ones. When independent subagents should run in parallel, spawn them all in the same message.',
      'Brief a subagent like a smart colleague who just walked into the room: it has not seen this conversation. State the goal and why, what you already learned or ruled out, and the expected answer shape and length (e.g. "report in under 200 words").',
      'On spawn, seed_context controls parent context handoff (default "none"): use "prior_reads" when delegating implementation or targeted review after you already read the relevant files; use "fork_compact" to carry multi-turn decisions across models; use "fork" to hand over this conversation verbatim (same model/thinking only); keep "none" for independent or blind review.',
      ...(deps.worktreeIsolation
        ? [
            'On spawn, pass isolation:"worktree" when delegating code changes that should stay isolated from the main working tree: a dedicated git worktree and branch are created, the subagent runs inside that worktree, and receipts/completion reports include the branch name, worktree path, and safe cleanup guidance (unmerged commits are never auto-deleted).',
          ]
        : []),
      'Subagents run in the background and you are notified automatically with a result summary when a Run finishes. Do not wait (wait operation or wait:true) unless your very next step cannot proceed without that result; keep working or reply to the user meanwhile. Do not sleep, poll, or call report/wait on a running Run just to check progress.',
      "Don't race: after launching a background Run you know nothing about its results. Never fabricate or predict them in any form — not as prose, summary, or structured output. The completion notification arrives in a later turn; it is never something you write yourself. If the user asks before it lands, say the subagent is still running — give status, not a guess.",
      'The user may not see the subagent result in full — relay what matters in your own reply.',
      `wait defaults to ${AGENT_WAIT_DEFAULT_MS / 1000} seconds and is capped at ${AGENT_WAIT_MAX_MS / 60_000} minutes. A timeout or a user interruption is not a failure and never stops the Run; the receipt lists each pending Run's progress. Use stop or dismiss explicitly to end a Run.`,
      'Use send delivery=auto to steer a running Run or start an idle coworker Run; delivery=next queues a new coworker Run.',
      'Dismiss a coworker as soon as you no longer need it; an idle coworker keeps its session open until dismissed.',
      CODEMODE_SPAWN_GUIDELINE,
      'gate.commandRef is a Main-authorized command id, not shell text or argv.',
      'Unknown gate ids fail the run and nothing is executed.',
      ...(modelNames.length > 0
        ? [
            `model must be copied exactly from the model enum: ${modelNames.join(', ')}. Short names are rejected.${
              modelNotes ? ` ${modelNotes}.` : ''
            }`,
          ]
        : []),
    ],
    parameters: toolParameters({
      type: 'object',
      properties: {
        operation: {
          type: 'string',
          enum: [...SUBAGENT_OPERATIONS],
        },
        mode: { type: 'string', enum: ['task', 'coworker'] },
        name: {
          type: 'string',
          description: 'Optional internal handle. Not the title shown to the user.',
        },
        description: {
          type: 'string',
          description:
            'Required for spawn: the short title shown in subagent history. A human-readable label of the work, not an id.',
        },
        prompt: {
          type: 'string',
          description: 'Required for spawn: non-empty task instructions.',
        },
        ...(deps.agentTypes.length > 0
          ? {
              agent_type: {
                type: 'string',
                enum: typeNames,
                description: `Agent type: ${deps.agentTypes
                  .map((type) => `${type.name} (${type.description || 'custom'})`)
                  .join('; ')}`,
              },
            }
          : {}),
        ...(deps.models.length > 0
          ? {
              model: {
                type: 'string',
                enum: modelNames,
                description: `Exact model id from the model enum. Short names and guessed ids are rejected.${
                  modelNotes ? ` ${modelNotes}.` : ''
                }`,
              },
            }
          : {}),
        thinking: { type: 'string', enum: [...CHILD_THINKING_LEVELS] },
        seed_context: {
          type: 'string',
          enum: [...SUBAGENT_SEED_CONTEXTS],
          description:
            'Parent context for first turn (spawn only, default "none"): "prior_reads" = fresh file slices you read + recent user constraints/images; "fork_compact" = that + cross-model recap of recent turns; "fork" = this conversation verbatim (same model/thinking only).',
        },
        // 宿主没接隔离时不宣传：否则模型每次照说明传都只会报错
        ...(deps.worktreeIsolation
          ? {
              isolation: {
                type: 'string',
                enum: [...SUBAGENT_ISOLATION_MODES],
                description:
                  'Optional workspace isolation (spawn only): "worktree" creates an isolated git worktree and branch for this subagent so its edits do not collide with the main working tree.',
              },
            }
          : {}),
        wait: { type: 'boolean', description: 'Default false. Only wait for this tool call.' },
        schema: { type: 'object' },
        gate: {
          type: 'object',
          description: 'Main command id, not a shell command. Unknown ids are rejected.',
          properties: { commandRef: { type: 'string' } },
          required: ['commandRef'],
          additionalProperties: false,
        },
        agentId: { type: 'string' },
        runId: { type: 'string' },
        runIds: {
          type: 'array',
          items: { type: 'string' },
          minItems: 1,
          description: 'Distinct run ids. Duplicates are rejected.',
        },
        message: { type: 'string' },
        delivery: { type: 'string', enum: ['auto', 'steer', 'next'] },
        expectedRunId: { type: 'string' },
        until: { type: 'string', enum: ['all', 'any'] },
        timeoutMs: {
          type: 'integer',
          minimum: 0,
          maximum: AGENT_WAIT_MAX_MS,
          description: `Wait timeout in ms. Default ${AGENT_WAIT_DEFAULT_MS}, capped at ${AGENT_WAIT_MAX_MS}.`,
        },
        status: { type: 'string', enum: ['creating', 'ready', 'active', 'parked', 'closed'] },
        cursor: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: 100 },
        to: { type: 'string' },
        text: { type: 'string' },
      },
      required: ['operation'],
      additionalProperties: false,
    }),
    prepareArguments: normalizeSubagentArgs as unknown as ToolDefinition['prepareArguments'],
    async execute(toolCallId, params, signal) {
      const input = normalizeSubagentArgs(params) as Record<string, unknown>;
      const request = normalize(input);
      if (!request) {
        throw new Error(`invalid subagent parameters: ${describeInvalidSubagentParams(input)}`);
      }
      const defaultedModel =
        request.operation === 'spawn' && request.model && typeof input.model !== 'string'
          ? request.model
          : undefined;
      const wantsWorktree = request.operation === 'spawn' && input.isolation === 'worktree';
      let isolatedWorktree: SubagentWorktreeHandle | undefined;
      let effectiveRequest = request;
      if (wantsWorktree) {
        const isolationConfig = deps.worktreeIsolation;
        if (!isolationConfig) {
          throw new Error('isolation:"worktree" requires a configured local git workspace');
        }
        const create = isolationConfig.createWorktree ?? createSubagentWorktree;
        isolatedWorktree = await create({
          repoPath: isolationConfig.cwd,
          label: request.name ?? request.description,
          worktreeRoot: isolationConfig.worktreeRoot,
        });
        effectiveRequest = {
          ...request,
          prompt: buildIsolatedWorktreePrompt(request.prompt, isolatedWorktree),
        };
      }
      const waits =
        effectiveRequest.operation === 'wait' ||
        ((effectiveRequest.operation === 'spawn' || effectiveRequest.operation === 'send') &&
          effectiveRequest.wait);
      const blocking = waits ? deps.trackWait?.(toolCallId) : undefined;
      // spawn/send 被 abort 时 invoker 只让 Main 打断附带的等待，仍等权威 receipt，不丢 agentId/runId
      let response: AgentControlToolResponse;
      try {
        response = isolatedWorktree
          ? await deps.invoke(effectiveRequest, signal, blocking?.signal, {
              cwd: isolatedWorktree.path,
              worktree: isolatedWorktree,
            })
          : blocking
            ? await deps.invoke(effectiveRequest, signal, blocking.signal)
            : await deps.invoke(effectiveRequest, signal);
      } catch (error) {
        if (isolatedWorktree) {
          const cleanup =
            deps.worktreeIsolation?.cleanupUntouchedWorktree ?? removeSubagentWorktreeIfUntouched;
          await cleanup(isolatedWorktree).catch(() => undefined);
        }
        throw error;
      } finally {
        blocking?.untrack();
      }
      if (!response.ok) {
        if (isolatedWorktree) {
          const cleanup =
            deps.worktreeIsolation?.cleanupUntouchedWorktree ?? removeSubagentWorktreeIfUntouched;
          await cleanup(isolatedWorktree).catch(() => undefined);
        }
        throw new Error(`${response.code}: ${response.error}`);
      }
      const valueRecord =
        response.value && typeof response.value === 'object' && !Array.isArray(response.value)
          ? (response.value as Record<string, unknown>)
          : undefined;
      if (isolatedWorktree) {
        const agentId = typeof valueRecord?.agentId === 'string' ? valueRecord.agentId : undefined;
        const runId = typeof valueRecord?.runId === 'string' ? valueRecord.runId : undefined;
        if (agentId) worktreeByAgentId.set(agentId, isolatedWorktree);
        if (runId) worktreeByRunId.set(runId, isolatedWorktree);
        const ownerId = agentId ?? runId ?? `subagent-wt-${toolCallId}`;
        deps.worktreeIsolation?.workspaceClaims?.registerIsolatedWorktree({
          id: ownerId,
          label:
            effectiveRequest.operation === 'spawn'
              ? (effectiveRequest.name ?? effectiveRequest.description)
              : ownerId,
          ancestors: deps.worktreeIsolation.parentOwnerId
            ? [deps.worktreeIsolation.parentOwnerId]
            : [],
          workspaceRoot: isolatedWorktree.path,
        });
      } else if (effectiveRequest.operation === 'send') {
        const tracked = worktreeByAgentId.get(effectiveRequest.agentId);
        const runId = typeof valueRecord?.runId === 'string' ? valueRecord.runId : undefined;
        if (tracked && runId) worktreeByRunId.set(runId, tracked);
      } else if (effectiveRequest.operation === 'dismiss') {
        deps.worktreeIsolation?.workspaceClaims?.forget(effectiveRequest.agentId);
      }
      const receipt = waits ? waitReceiptOf(response.value) : undefined;
      const detachedBy = blocking?.reason();
      const background =
        !waits &&
        (effectiveRequest.operation === 'spawn' ||
          effectiveRequest.operation === 'send' ||
          effectiveRequest.operation === 'resume') &&
        (response.value as { status?: unknown } | undefined)?.status !== undefined;
      const note =
        receipt?.interrupted && detachedBy
          ? detachedWaitNote(detachedBy, 'subagent')
          : receipt?.timedOut
            ? WAIT_TIMEOUT_NOTE
            : background
              ? BACKGROUND_RECEIPT_NOTE
              : undefined;
      const modelNote = defaultedModel
        ? `No model was given; used ${defaultedModel}, the first configured subagent model. Pass model to choose another.`
        : undefined;
      let worktreeExtras: Record<string, unknown> | undefined;
      if (isolatedWorktree) {
        const worktreeReport = formatSubagentWorktreeReport(isolatedWorktree);
        worktreeExtras = {
          worktree: worktreeReport,
          ...(typeof valueRecord?.text === 'string'
            ? { text: appendWorktreeSummary(valueRecord.text, worktreeReport) }
            : {}),
        };
      } else if (effectiveRequest.operation === 'report') {
        const tracked = worktreeByRunId.get(effectiveRequest.runId);
        if (tracked) {
          const worktreeReport = formatSubagentWorktreeReport(tracked);
          worktreeExtras = {
            worktree: worktreeReport,
            ...(typeof valueRecord?.text === 'string'
              ? { text: appendWorktreeSummary(valueRecord.text, worktreeReport) }
              : {}),
          };
        }
      } else if (effectiveRequest.operation === 'wait') {
        const trackedEntries = effectiveRequest.runIds
          .map((runId) => {
            const tracked = worktreeByRunId.get(runId);
            return tracked ? ([runId, formatSubagentWorktreeReport(tracked)] as const) : null;
          })
          .filter((entry): entry is readonly [string, SubagentWorktreeReport] => entry !== null);
        if (trackedEntries.length === 1 && effectiveRequest.runIds.length === 1) {
          worktreeExtras = { worktree: trackedEntries[0][1] };
        } else if (trackedEntries.length > 0) {
          worktreeExtras = { worktrees: Object.fromEntries(trackedEntries) };
        }
      } else if (effectiveRequest.operation === 'dismiss') {
        const tracked = worktreeByAgentId.get(effectiveRequest.agentId);
        if (tracked) {
          worktreeExtras = { worktree: formatSubagentWorktreeReport(tracked) };
        }
      }
      const value =
        (note || modelNote || worktreeExtras) && valueRecord
          ? {
              ...valueRecord,
              ...(worktreeExtras ?? {}),
              ...(note ? { note } : {}),
              ...(modelNote ? { modelNote } : {}),
            }
          : response.value;
      const serialized = JSON.stringify(value, null, 2);
      return {
        content: [{ type: 'text', text: serialized ?? 'null' }],
        details: value,
      };
    },
  };
}

export const COWORKER_IDLE_TOOL_CALLS = 20;

type IdleCoworker = { runIds: Set<string>; idle: number; nextAt: number; seen: boolean };

/**
 * 主 agent 自己用 subagent 雇的 coworker 闲置超过 threshold 次工具调用时提醒解雇。
 * worker 不知道 agentId：登记 spawn 回执，再按 Main 下发给子会话的 runId 找到它、看是否在跑。
 * 提醒后又被使用说明仍要留着，下次间隔翻倍，不再按初始阈值反复打扰。
 */
export class CoworkerIdleReminder {
  private readonly coworkers = new Map<string, IdleCoworker>();

  constructor(private readonly threshold = COWORKER_IDLE_TOOL_CALLS) {}

  /** 每次 subagent 调用返回后调用：spawn 登记、dismiss 注销，其余指向它的操作算使用 */
  observe(request: AgentControlToolRequest, response: AgentControlToolResponse): void {
    if (!response.ok) return;
    const { agentId, runId } = (response.value ?? {}) as { agentId?: unknown; runId?: unknown };
    if (request.operation === 'spawn') {
      if (request.mode === 'coworker' && typeof agentId === 'string' && typeof runId === 'string') {
        this.coworkers.set(agentId, {
          runIds: new Set([runId]),
          idle: 0,
          nextAt: this.threshold,
          seen: false,
        });
      }
      return;
    }
    if (request.operation === 'dismiss') {
      this.coworkers.delete(request.agentId);
      return;
    }
    const target =
      request.operation === 'send'
        ? request.agentId
        : request.operation === 'message'
          ? request.to
          : undefined;
    const runIds =
      request.operation === 'wait'
        ? request.runIds
        : request.operation === 'report' || request.operation === 'stop'
          ? [request.runId]
          : [];
    for (const [id, coworker] of this.coworkers) {
      if (id !== target && !runIds.some((run) => coworker.runIds.has(run))) continue;
      coworker.idle = 0;
      if (id === target && typeof runId === 'string') coworker.runIds.add(runId);
    }
  }

  /** SystemReminderRegistry 在主 agent 每次工具调用后调用；lookup 按 runId 找子会话 */
  take(
    lookup: (runIds: ReadonlySet<string>) => { name: string; running: boolean } | null
  ): string[] {
    const due: string[] = [];
    for (const [agentId, coworker] of this.coworkers) {
      const child = lookup(coworker.runIds);
      if (!child) {
        // 已解雇或会话已结束；子会话还没收到 Run 时先留着
        if (coworker.seen) this.coworkers.delete(agentId);
        continue;
      }
      coworker.seen = true;
      if (child.running) {
        coworker.idle = 0;
        continue;
      }
      coworker.idle += 1;
      if (coworker.idle <= coworker.nextAt) continue;
      coworker.nextAt = coworker.idle * 2;
      due.push(
        `- ${child.name} (agentId ${agentId}): idle for the last ${coworker.idle} tool calls`
      );
    }
    if (due.length === 0) return [];
    return [
      `These coworkers you spawned have not been used for a while:\n${due.join('\n')}\n\n` +
        'An idle coworker keeps its session open until dismissed. ' +
        'If you no longer need one, call subagent with operation=dismiss and its agentId now; ' +
        'if you still plan to use it, ignore this. Do not mention this reminder to the user.',
    ];
  }
}

/** 从 pi 会话消息取最后一条 assistant 文本 */
export function lastAssistantText(session: AgentSession): string {
  const messages = session.messages as { role?: string; content?: unknown }[];
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message?.role !== 'assistant') continue;
    const content = message.content;
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
      const text = content
        .map((part) => (part?.type === 'text' && typeof part.text === 'string' ? part.text : ''))
        .join('');
      if (text.trim()) return text;
    }
  }
  return '';
}
