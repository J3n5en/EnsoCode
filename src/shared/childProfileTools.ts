import { BROWSER_AGENT_TYPE_NAME } from './types/assets';
import { parseWindowsLocalShell } from './windowsLocalShell';

export type ChildProfileShell = 'bash' | 'powershell';

/** 父会话 disabledTools 里的伪 id：命中时不挂 shell 与文件写工具（与 readonly 子代理同档） */
export const WORKSPACE_WRITE_TOOL_ID = 'workspace_write';

/** 联网工具名（web 分组）。只读档也会挂：调研通常先要查文档。 */
export const WEB_TOOL_IDS = ['web_search', 'web_fetch'] as const;

/**
 * 浏览器子代理挂的工具名。与 `agent/tools/browser.ts` 的 createBrowserTools 一一对应，
 * 由 `agent/tools/browser.test.ts` 的一致性测试守住。
 */
export const BROWSER_AGENT_TOOL_IDS = [
  'browser_navigate',
  'browser_reload',
  'browser_snapshot',
  'browser_click',
  'browser_type',
  'browser_tabs',
  'browser_lock',
  'browser_fill',
  'browser_press_key',
  'browser_scroll',
  'browser_select_option',
  'browser_mouse_click_xy',
  'browser_drag',
  'browser_highlight',
  'browser_get_bounding_box',
  'browser_screenshot',
  'browser_cdp',
] as const;

/**
 * 子会话工具集档位（worker 装配与 Main 的 exact proof 共用这一份判定）：
 * - browser：内置浏览器类型只拿浏览器工具，绝不给文件与 shell；
 * - readonly：只读档（类型声明只读，或全局关掉了工作区写）；
 * - full：其余。
 */
export type ChildToolTier = 'browser' | 'readonly' | 'full';

export interface ChildToolTierInput {
  /** 类型生效的工具档：typed-spawn 取 resolved.tools，直雇取 agentType.tools */
  agentTypeTools?: 'all' | 'readonly' | undefined;
  /** 内置类型名（由 typeKey 推出）；自定义类型不传，重名 browser 时按它自己的档走 */
  agentTypeName?: string | undefined;
  /** 父会话是否开着工作区写 */
  workspaceWrite: boolean;
}

export function childToolTier(input: ChildToolTierInput): ChildToolTier {
  if (input.agentTypeName === BROWSER_AGENT_TYPE_NAME && input.agentTypeTools === 'readonly') {
    return 'browser';
  }
  if (!input.workspaceWrite || input.agentTypeTools === 'readonly') return 'readonly';
  return 'full';
}

export interface ChildProfileToolOptions {
  /** 缺省 apply_patch：只挂 apply_patch，不挂 edit/write */
  editMode?: 'replace' | 'apply_patch';
  /** 缺省 bash。调用方应按平台 / 远程 / Windows shell 偏好传入 */
  shell?: ChildProfileShell;
  exploreFold?: boolean;
  /** 缺省开启，与「disabledBuiltinTools 不含 isolated_sandbox」一致 */
  isolatedSandbox?: boolean;
  workspaceWrite?: boolean;
  /** 内置类型名（见 childToolTier）；自定义类型与缺省都按无名类型算 */
  agentTypeName?: string;
  /** 联网分组是否可用；缺省可用 */
  web?: boolean;
  /** 浏览器分组是否可用；缺省可用 */
  browserTools?: boolean;
}

/**
 * 普通 typed child 实际会挂上的工具名（不含 MCP）。
 * Main 的 exact profile proof 与 worker 装配必须共用这份推导。
 */
export function childProfileToolIds(
  tools: 'all' | 'readonly',
  options: ChildProfileToolOptions = {}
): readonly string[] {
  const editMode = options.editMode ?? 'apply_patch';
  const shell = options.shell ?? 'bash';
  const tier = childToolTier({
    agentTypeTools: tools,
    agentTypeName: options.agentTypeName,
    workspaceWrite: options.workspaceWrite !== false,
  });
  const ids: string[] = [];
  if (tier === 'browser') {
    if (options.browserTools !== false) ids.push(...BROWSER_AGENT_TOOL_IDS);
  } else {
    ids.push('read', 'grep', 'find', 'ls');
  }
  if (tier === 'full') {
    ids.push(shell);
    if (editMode === 'apply_patch') ids.push('apply_patch');
    else ids.push('edit', 'write');
    ids.push('task_output', 'task_stop', 'task_settle');
    ids.push('remind_me', 'reminder_list', 'reminder_cancel');
  } else if (tier === 'readonly' && options.web !== false) {
    ids.push(...WEB_TOOL_IDS);
  }
  ids.push('message_main_agent', 'message_coworker');
  if (options.exploreFold) ids.push('explore_mark', 'explore_fold');
  if (options.isolatedSandbox !== false) ids.push('codemode');
  return ids;
}

/** 与 worker createSessionCommandTool 的 shell 选择一致。 */
export function childProfileShell(input: {
  platform: string;
  remote?: boolean;
  preference?: unknown;
}): ChildProfileShell {
  if (input.remote) return 'bash';
  if (input.platform !== 'win32') return 'bash';
  return parseWindowsLocalShell(input.preference) === 'bash' ? 'bash' : 'powershell';
}
