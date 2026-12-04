import {
  SECRETARY_CREATE_OPS,
  type SecretaryInvokeOp,
  secretaryOpWaitMs,
  secretaryRequestKey,
} from '@shared/secretary/tools';
import type { SecretaryProfile } from '@shared/types/secretary';
import { cleanupHandlersFor } from './cleanup';
import { contactSendFileHandlerFor } from './contactSend';
import { toolHandlersFor } from './customTools';
import { createSecretaryDispatchHandlers, dispatchPortsFor } from './dispatch';
import { githubOpsHandlersFor } from './githubOps';
import { imageViewHandlerFor } from './imageView';
import { peerHandlersFor, turnRestriction } from './peers';
import { profileHandlersFor } from './profile';
import { projectHandlersFor } from './projects';
import { createSecretaryReadHandlers, readPortsFor } from './readers';
import { scheduleHandlersFor } from './schedules';
import { type SecretaryContext, secretaryContext } from './secretaries';
import { skillHandlersFor } from './skills';
import { SecretaryStore } from './store';
import { createSecretaryTriggerHandlers } from './triggers/tools';

export type SecretaryOpResult = { ok: true; result: unknown } | { ok: false; error: string };

/**
 * 调用方由 Main 按 worker 事件身份确定，不从模型参数里取；界面直接发起的写操作为 null。
 * secretaryId 同样只由 Main 按会话权威反推。
 */
export interface SecretaryOpContext {
  secretaryConversationId: string | null;
  secretaryId?: string;
}

export type SecretaryOpHandler = (
  params: Record<string, unknown>,
  ctx: SecretaryOpContext
) => SecretaryOpResult | Promise<SecretaryOpResult>;

type HandlerMap = Record<SecretaryInvokeOp, SecretaryOpHandler>;

const RESTRICTED_OP_ERROR: SecretaryOpResult = {
  ok: false,
  error: 'forbidden in downgraded colleague turn',
};

function denyWhenRestricted(handler: SecretaryOpHandler, restricted: boolean): SecretaryOpHandler {
  if (!restricted) return handler;
  return () => RESTRICTED_OP_ERROR;
}

/**
 * 一个秘书的全部 op。profile 缺省读它自己的档案；降权回合传收窄后的档案，
 * 读写工具看到的可见项目与接管范围就都是交集，且禁止通过同事消息持久化定时、发文件或篡改配置/技能/工具。
 */
export function secretaryHandlersFor(
  ctx: SecretaryContext,
  profile?: () => SecretaryProfile | null
): HandlerMap {
  const restricted = profile !== undefined;
  const dispatchPorts = dispatchPortsFor(ctx);
  const dispatches = createSecretaryDispatchHandlers(
    profile ? { ...dispatchPorts, profile } : dispatchPorts
  );
  const schedules = scheduleHandlersFor(ctx);
  const profiles = profileHandlersFor(ctx);
  const skills = skillHandlersFor(ctx);
  const customTools = toolHandlersFor(ctx);
  const projects = projectHandlersFor(ctx);
  return {
    ...createSecretaryReadHandlers(readPortsFor(ctx, profile)),
    project_open: denyWhenRestricted(projects.project_open, restricted),
    project_create: denyWhenRestricted(projects.project_create, restricted),
    project_clone: denyWhenRestricted(projects.project_clone, restricted),
    image_view: imageViewHandlerFor(ctx.dir),
    contact_send_file: denyWhenRestricted(contactSendFileHandlerFor(ctx.dir), restricted),
    ...cleanupHandlersFor(ctx, profile),
    ...dispatches,
    proposal_cancel: denyWhenRestricted(dispatches.proposal_cancel, restricted),
    todo_item_remove: denyWhenRestricted(dispatches.todo_item_remove, restricted),
    todo_item_reopen: denyWhenRestricted(dispatches.todo_item_reopen, restricted),
    todo_triage: denyWhenRestricted(dispatches.todo_triage, restricted),
    schedule_list: schedules.schedule_list,
    schedule_add: denyWhenRestricted(schedules.schedule_add, restricted),
    schedule_update: denyWhenRestricted(schedules.schedule_update, restricted),
    schedule_remove: denyWhenRestricted(schedules.schedule_remove, restricted),
    schedule_run_now: denyWhenRestricted(schedules.schedule_run_now, restricted),
    ...createSecretaryTriggerHandlers(ctx, { restricted }),
    ...githubOpsHandlersFor(ctx, profile),
    secretary_profile_propose: denyWhenRestricted(profiles.secretary_profile_propose, restricted),
    skill_propose: denyWhenRestricted(skills.skill_propose, restricted),
    tool_list: customTools.tool_list,
    tool_read: customTools.tool_read,
    tool_propose: denyWhenRestricted(customTools.tool_propose, restricted),
    tool_run: customTools.tool_run,
    ...peerHandlersFor(ctx),
  };
}

/** 不降权时的 op 表按秘书复用：派发 handler 里有跨调用的缓存（清理清单） */
const handlerCache = new Map<string, HandlerMap>();

export function forgetSecretaryHandlers(id: string): void {
  handlerCache.delete(id);
}

function handlersFor(ctx: SecretaryContext, secretaryConversationId: string | null): HandlerMap {
  const allowed = secretaryConversationId ? turnRestriction(ctx.id, secretaryConversationId) : null;
  if (allowed) {
    const narrowed = allowed;
    return secretaryHandlersFor(ctx, () => {
      const own = new SecretaryStore(ctx.dir).profile();
      return own ? narrowed(own) : own;
    });
  }
  let cached = handlerCache.get(ctx.id);
  if (!cached) {
    cached = secretaryHandlersFor(ctx);
    handlerCache.set(ctx.id, cached);
  }
  return cached;
}

/**
 * 建会话的请求按（秘书会话, op, 参数）合并：worker 等超时后模型会同参重试，Main 这边多半还在建。
 * 还在建时重试并入同一次；调用方已等超时、之后才建好的结果记一段时间，重试直接拿它。
 * 按时回过结果的不记：同参再调是有意的新派发。失败不记：重试就是真的再试一次。
 */
const LATE_RESULT_TTL_MS = 10 * 60_000;
/** worker 计时从发请求前开始、Main 计时晚一步，留出进程间余量，宁可多记不可漏记 */
const LATE_MARGIN_MS = 1_000;
const runningCreates = new Map<string, Promise<SecretaryOpResult>>();
const lateCreates = new Map<string, { at: number; result: SecretaryOpResult }>();

function replayed(result: SecretaryOpResult): SecretaryOpResult {
  if (!result.ok || !result.result || typeof result.result !== 'object') return result;
  return {
    ok: true,
    result: { ...(result.result as Record<string, unknown>), deduplicated: true },
  };
}

function createOnce(
  key: string,
  waitMs: number,
  run: () => Promise<SecretaryOpResult>
): Promise<SecretaryOpResult> {
  const now = Date.now();
  for (const [stale, entry] of lateCreates) {
    if (now - entry.at >= LATE_RESULT_TTL_MS) lateCreates.delete(stale);
  }
  const late = lateCreates.get(key);
  if (late) return Promise.resolve(replayed(late.result));
  const running = runningCreates.get(key);
  if (running) return running.then(replayed);
  const started = now;
  const task = run().then((result) => {
    const finished = Date.now();
    if (result.ok && finished - started >= waitMs - LATE_MARGIN_MS) {
      lateCreates.set(key, { at: finished, result });
    }
    return result;
  });
  runningCreates.set(key, task);
  void task.finally(() => runningCreates.delete(key));
  return task;
}

export async function invokeSecretaryOp(
  op: SecretaryInvokeOp,
  params: unknown,
  ctx: SecretaryOpContext
): Promise<SecretaryOpResult> {
  if (!params || typeof params !== 'object' || Array.isArray(params))
    return { ok: false, error: 'invalid arguments: arguments must be a JSON object' };
  const secretary = ctx.secretaryId ? secretaryContext(ctx.secretaryId) : null;
  if (!secretary) return { ok: false, error: 'secretary not found' };
  const handler = handlersFor(secretary, ctx.secretaryConversationId)[op];
  if (!handler) return { ok: false, error: `unknown op: ${String(op)}` };
  const run = async (): Promise<SecretaryOpResult> => {
    try {
      return await handler(params as Record<string, unknown>, ctx);
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  };
  if (!SECRETARY_CREATE_OPS.has(op) || !ctx.secretaryConversationId) return run();
  const key = `${ctx.secretaryConversationId}\n${secretaryRequestKey(op, params)}`;
  return createOnce(key, secretaryOpWaitMs(op), run);
}
