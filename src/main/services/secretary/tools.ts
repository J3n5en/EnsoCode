import type { SecretaryInvokeOp } from '@shared/secretary/tools';
import type { SecretaryProfile } from '@shared/types/secretary';
import { cleanupHandlersFor } from './cleanup';
import { contactSendFileHandlerFor } from './contactSend';
import { toolHandlersFor } from './customTools';
import { createSecretaryDispatchHandlers, dispatchPortsFor } from './dispatch';
import { githubOpsHandlersFor } from './githubOps';
import { imageViewHandlerFor } from './imageView';
import { peerHandlersFor, turnRestriction } from './peers';
import { profileHandlersFor } from './profile';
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
  return {
    ...createSecretaryReadHandlers(readPortsFor(ctx, profile)),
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
  try {
    return await handler(params as Record<string, unknown>, ctx);
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}
