import { WORKSPACE_WRITE_TOOL_ID } from '../childProfileTools';
import { BUILTIN_TOOLS } from '../types/builtinTools';
import { SILENCE_TURN_TOOL } from './silence';

export const SECRETARY_OPS = [
  'project_list',
  'project_info',
  'project_open',
  'project_create',
  'project_clone',
  'model_list',
  'preset_list',
  'board_snapshot',
  'repo_status',
  'repo_diff',
  'session_list',
  'claims_list',
  'threads_list',
  'session_read',
  'history_search',
  'session_tasks',
  'session_activity',
  'session_stats',
  'session_create',
  'session_send',
  'session_queue_list',
  'session_queue_cancel',
  'session_stop',
  'session_task_stop',
  'session_archive',
  'session_unarchive',
  'result_mark_done',
  'result_mark_undo',
  'needs_user_escalate',
  'session_answer',
  'session_takeover_propose',
  'proposal_cancel',
  'image_view',
  'contact_send_file',
  'cleanup_list',
  'cleanup_apply',
  'todo_list',
  'todo_item_add',
  'todo_item_update',
  'todo_item_remove',
  'todo_item_reopen',
  'todo_item_dispatch',
  'todo_triage',
  'schedule_add',
  'schedule_update',
  'schedule_list',
  'schedule_remove',
  'schedule_run_now',
  'trigger_list',
  'trigger_create',
  'trigger_update',
  'trigger_remove',
  'trigger_rotate_token',
  'trigger_test',
  'secretary_profile_propose',
  'skill_propose',
  'tool_list',
  'tool_read',
  'tool_propose',
  'secretary_list',
  'secretary_message',
  'github_pr_list',
  'github_pr_view',
  'github_merge_pr',
  'github_delete_branch',
] as const;

export type SecretaryOp = (typeof SECRETARY_OPS)[number];

const SECRETARY_OP_SET: ReadonlySet<string> = new Set(SECRETARY_OPS);

export function isSecretaryOp(value: unknown): value is SecretaryOp {
  return typeof value === 'string' && SECRETARY_OP_SET.has(value);
}

/** 按当前秘书环境条件裁剪无关工具，降低固定前缀 token 开销并减少误选 */
export interface SecretaryOpsContext {
  hasColleagues: boolean;
  contactBound: boolean;
  historySearchAvailable: boolean;
}

export function resolveSecretaryOps(ctx: SecretaryOpsContext): SecretaryOp[] {
  const hidden = new Set<SecretaryOp>();
  if (!ctx.hasColleagues) {
    hidden.add('secretary_list');
    hidden.add('secretary_message');
  }
  if (!ctx.contactBound) hidden.add('contact_send_file');
  if (!ctx.historySearchAvailable) hidden.add('history_search');
  return SECRETARY_OPS.filter((op) => !hidden.has(op));
}

/**
 * session_send 的投递方式：queue 排在目标会话当前回合之后（默认），
 * steer 在目标会话当前这次工具调用结束后立刻注入，不等整轮结束。
 */
export const SECRETARY_SEND_MODES = ['queue', 'steer'] as const;

export type SecretarySendMode = (typeof SECRETARY_SEND_MODES)[number];

/**
 * 模型为了「填满」可选参数会塞占位符：GPT 系在 openai-responses 上常填 "_"，
 * 于是没图也带上 attachments: ["_"]，整次调用铺在「路径必须是绝对路径」上。
 * 空白和单个下划线都当作「没传」。只认这两个：none、- 这类可能是真实内容
 * （标题、待办选项），别替调用方删掉。
 */
export function isPlaceholderArg(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  return trimmed === '' || trimmed === '_';
}

/**
 * 模型看不见的内部 op：秘书自造工具的执行入口由 worker 按工具名逐个生成，
 * 参数里带工具名，所以它不能出现在模型可调用的工具表里。
 */
export const SECRETARY_INTERNAL_OPS = ['tool_run'] as const;

export type SecretaryInternalOp = (typeof SECRETARY_INTERNAL_OPS)[number];

export type SecretaryInvokeOp = SecretaryOp | SecretaryInternalOp;

/**
 * worker 等 Main 回包的上限。缺省 10s 够本地读写；下表的 op 在 Main 里跑 git / gh / 建 worktree / 上传，
 * 上限取 Main 已有的内部超时，加一点进程间余量。tool_run 由调用方按工具自己的 timeoutSec 传入。
 */
export const SECRETARY_DEFAULT_WAIT_MS = 10_000;
const SECRETARY_SLOW_OP_WAIT_MS: Partial<Record<SecretaryInvokeOp, number>> = {
  // 建 worktree 的依赖播种与 include 拷贝各自 60s（worktree/seed.ts、worktree/include.ts），整体没有上限：
  // 等满一段仍没回包就回 creating，同参重试由 Main 并入同一次请求
  session_create: 60_000,
  todo_item_dispatch: 60_000,
  // 扫描截止 10s + du 1.5s（cleanup.ts CLEANUP_SCAN_DEADLINE_MS / CLEANUP_SIZE_BUDGET_MS）
  cleanup_list: 20_000,
  // 先扫描（≤10s），跳过确认时每个 worktree 再 git status 10s + 移除 30s（worktree/trash.ts）
  cleanup_apply: 60_000,
  // 每次 gh 15s（githubOps.ts GH_TIMEOUT_MS）：列表 / 查看一次，合并与删分支要串行三次网络调用
  github_pr_list: 30_000,
  github_pr_view: 30_000,
  github_merge_pr: 60_000,
  github_delete_branch: 60_000,
  // 每次 git 10s（repoStatus.ts GIT_TIMEOUT_MS），要串行跑多条
  repo_status: 30_000,
  repo_diff: 30_000,
  // 停止后最多再等 10s 确认 worker 真停了（dispatch.ts STOP_CONFIRM_TIMEOUT_MS）
  session_stop: 20_000,
  // 上传 120s + 失败补发说明 15s（contact/client.ts）
  contact_send_file: 150_000,
};

export function secretaryOpWaitMs(op: SecretaryInvokeOp): number {
  return SECRETARY_SLOW_OP_WAIT_MS[op] ?? SECRETARY_DEFAULT_WAIT_MS;
}

/** 会建会话的 op：等超时时 Main 多半还在建，不能报失败；同参重试由 Main 并入同一次请求 */
export const SECRETARY_CREATE_OPS: ReadonlySet<SecretaryInvokeOp> = new Set([
  'session_create',
  'todo_item_dispatch',
]);

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/**
 * 同一个请求的标识：op + 键序无关的参数。worker 在 creating 结果里回给模型，
 * Main 拿它（再加秘书会话）合并重试；两边算法必须一致，所以放在 shared。
 */
export function secretaryRequestKey(op: SecretaryInvokeOp, params: unknown): string {
  const text = `${op}\n${canonicalJson(params)}`;
  // cyrb53：纯 JS、renderer 也能 import，不碰 node:crypto
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ code, 2654435761);
    h2 = Math.imul(h2 ^ code, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  const hex = (n: number) => (n >>> 0).toString(16).padStart(8, '0');
  return `${op}:${hex(h2)}${hex(h1)}`;
}

/** 模型侧 schema 与 Main 校验共用的上限：两边各写一份会漂移 */
export const SECRETARY_ID_MAX = 200;
export const SECRETARY_SESSION_MESSAGE_MAX = 8000;
/** session_send 一次最多转发几张图；路径上限与 image_view 一致 */
export const SECRETARY_ATTACHMENT_MAX = 5;
export const SECRETARY_ATTACHMENT_PATH_MAX = 1024;
/** contact_send_file 的说明文字上限；超过渠道自己的 caption 上限时由渠道另发一条 */
export const SECRETARY_CONTACT_CAPTION_MAX = 2000;
/** 待办详情上限：工具 schema、界面输入框与 IPC 校验共用，派发时整段拼进首条消息 */
export const SECRETARY_TODO_DETAIL_MAX = 4000;

/**
 * 秘书会话可见工具的唯一来源：worker 装配时按名字做允许列表，白名单外的一律不可见。
 * 新增内置工具不会自动进入秘书会话。
 */
export const SECRETARY_TOOL_ALLOWLIST: ReadonlySet<string> = new Set([
  ...SECRETARY_OPS,
  // worker 本地只读工具：按 spawn 时实际加载的 skill 表读 SKILL.md，不碰任意路径
  'skill_read',
  'ask_user',
  SILENCE_TURN_TOOL,
  'web_search',
  'web_fetch',
  'memory_read',
  'memory_search',
  'memory_write',
  'session_search',
]);

/**
 * 插件工具与秘书自造工具的名字由 Main 在 spawn 时明确下发，worker 不按前缀放行：
 * 前缀能被任何名字伪造，只有本次真的装上的工具才算数。
 */
export function isSecretaryToolAllowed(
  name: string,
  extraToolNames?: ReadonlySet<string>
): boolean {
  return SECRETARY_TOOL_ALLOWLIST.has(name) || extraToolNames?.has(name) === true;
}

/** 白名单覆盖到的内置工具分组；其余分组对秘书一律关闭，含 codemode 所在的 isolated_sandbox */
const ALLOWED_BUILTIN_GROUPS: ReadonlySet<string> = new Set(['ask_user', 'web', 'memory']);

/** Main 下发给秘书会话的强制禁用列表：白名单外的全部分组，加上不走分组的 workspace_write 与 goal */
export const SECRETARY_FORCED_DISABLED_TOOLS: readonly string[] = [
  ...BUILTIN_TOOLS.map((tool) => tool.id).filter((id) => !ALLOWED_BUILTIN_GROUPS.has(id)),
  WORKSPACE_WRITE_TOOL_ID,
  'goal',
];

/** 记忆是秘书的核心能力：全局"禁用内置工具"对秘书会话不生效（默认关 memory，秘书始终开着） */
export const SECRETARY_ALWAYS_ENABLED_TOOLS: readonly string[] = ['memory'];
