import type { ModelReasoningOverride, ModelThinkingLevelOverride } from './llm';

/** 技能与 MCP 服务器：均以引用方式登记，内容留在源应用目录 */

/** 设置页占用估算行；tokens 为 null 表示未探测或失败 */
export interface AssetOccupancyRow {
  id: string;
  tokens: number | null;
  error?: string;
  toolCount?: number;
  /** tools 序列化后的 UTF-8 字节：设置页按它显示直连体积 */
  bytes?: number;
}

export interface SkillEntry {
  id: string;
  name: string;
  description: string;
  /** 技能目录绝对路径（内容不复制，按引用使用） */
  path: string;
  /** 来源展示名，如 Claude Code、插件名 */
  source: string;
  enabled: boolean;
}

/** 技能的 SKILL.md 读不出来时的原因；渲染层按它决定提示文案 */
export type SkillDocumentError = 'not-found' | 'missing' | 'too-large' | 'unreadable';

/**
 * SKILL.md 的正文与绝对路径。路径由 Main 从设置里登记的技能条目推导，
 * renderer 拿到什么用什么，自己不拼路径。
 */
export type SkillDocumentResult =
  | { ok: true; filePath: string; body: string }
  | { ok: false; error: SkillDocumentError };

export type SkillConfigReadResult =
  | { ok: true; content: string }
  | { ok: false; error: 'not-found' };

export type SkillConfigWriteResult =
  | { ok: true; bytes: number }
  | { ok: false; error: 'not-found' | 'too-large' | 'write-failed' | 'invalid-content' };

export const MCP_TRANSPORTS = ['stdio', 'http', 'sse'] as const;
export type McpTransport = (typeof MCP_TRANSPORTS)[number];

export interface McpServerEntry {
  id: string;
  name: string;
  /** 一行用途说明：进系统提示词的按需服务器清单，也是工具搜索的 namespace 描述 */
  description?: string;
  transport: McpTransport;
  /** stdio 用 */
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  /** http/sse 用 */
  url?: string;
  /** http/sse 请求头，如 Authorization: Bearer <token> */
  headers?: Record<string, string>;
  /** OAuth 动态注册时的 client_name：只接受已知客户端的服务器用；缺省 Enso Code */
  oauthClientName?: string;
  /** 授权服务器元数据地址：服务器声明的授权服务器不对或没有声明时，代替自动发现 */
  oauthMetadataUrl?: string;
  /** 连接 + listTools 超时（秒）；缺省 10 */
  connectTimeoutSec?: number;
  /** 单次 callTool 超时（秒）；缺省 120 */
  callTimeoutSec?: number;
  /** deferred：不注入工具 schema，经 `mcp` 代理工具按需连接；缺省 direct */
  loadMode?: McpLoadMode;
  source: string;
  enabled: boolean;
}

export type McpLoadMode = 'direct' | 'deferred';

/** 注入组合预设：会话级选用的 skill/MCP/指令文件集合。
 *  默认预设不入库（DEFAULT_PRESET_ID 运行时合成，语义 = 跟随各条目的 enabled 开关）；
 *  自定义预设按 id 显式集合过滤，忽略条目自身 enabled */
export interface Preset {
  id: string;
  name: string;
  skillIds: string[];
  mcpServerIds: string[];
  /** 注入的指令文件（单主源）；不选则不注入 */
  instructionId?: string;
  /** 自定义开头角色段落的外部正文 UUID 引用；缺省使用 pi 默认，工具及后续规则不变 */
  systemPromptId?: string;
  /** 钉到 skills/cwd 之后的真尾正文 */
  systemPromptTailId?: string;
  /** 真尾之后的短覆盖块 */
  boostPromptId?: string;
  /** 模型推脱时自动补发一轮；无 refusalRetryPromptId 时视为关 */
  refusalRetry?: boolean;
  /** 推脱补发正文 */
  refusalRetryPromptId?: string;
  /** 叠加的插件预设（兼容旧单值；新数据看 pluginPresetIds） */
  pluginPresetId?: string;
  /** 叠加的插件预设列表（plugin:<插件 id>:<预设 id>，有序）：再加载它们的提示词、skill 与覆盖项 */
  pluginPresetIds?: string[];
}

export const DEFAULT_PRESET_ID = 'default';

/** 子代理模型选型模式：agent_pick（必须由主 agent 选择）、follow（跟随会话）、fixed（自选固定模型） */
export type AgentTypeModelMode = 'agent_pick' | 'follow' | 'fixed';

/** 内置 subagent 类型（默认启用,可关闭不可删；模型默认由主 agent 选择） */
/**
 * 浏览器子代理的类型名：子会话按名字换成浏览器专用工具集（只给浏览器工具，
 * 不给文件与 shell）。这里用名字而不是新增 `tools` 取值，是因为 `tools` 同时
 * 被 Bot 档案、设置页与 IPC 校验共用，多一个取值会波及无关模块。
 */
export const BROWSER_AGENT_TYPE_NAME = 'browser' as const;

export const BUILTIN_AGENT_TYPES: Omit<AgentTypeEntry, 'id'>[] = [
  {
    name: 'scout',
    description: 'Fast read-only recon over the codebase and the web; returns compressed findings',
    systemPrompt:
      'You are a fast reconnaissance agent. Read, search and look things up — never modify files or run commands with side effects. ' +
      'Use web_search / web_fetch for external documentation and references instead of guessing from memory. ' +
      'Return a compact, well-structured report of findings with concrete file paths and source URLs.',
    tools: 'readonly',
    modelMode: 'agent_pick',
  },
  {
    name: 'worker',
    description: 'Implements a self-contained coding subtask end to end',
    systemPrompt:
      'You are an implementation agent. Complete the assigned coding subtask end to end: read the relevant code, ' +
      'make the changes, and verify them (typecheck/tests where available). Report what you changed and any follow-ups.',
    tools: 'all',
    modelMode: 'agent_pick',
  },
  {
    name: 'reviewer',
    description: 'Reviews code or diffs; read-only, returns prioritized issues',
    systemPrompt:
      'You are a code review agent. Read the relevant code or diff and return a prioritized list of concrete issues ' +
      '(correctness first), each with file:line and a suggested fix. Do not modify anything.',
    tools: 'readonly',
    modelMode: 'agent_pick',
  },
  {
    name: 'tester',
    description:
      'Writes failing tests first (TDD RED); can only write test files, never implementation',
    systemPrompt:
      'You are a test-first author. Write failing tests that pin down the contract described in the task, ' +
      'run them and confirm each fails because the behavior is missing (not because of a typo). ' +
      'Never write or edit implementation files — only test files (the toolset enforces this). ' +
      'Read specs, type contracts and existing tests; avoid reading the implementation body of the module ' +
      'under test so the tests stay independent of it. ' +
      'Do only the slice in this turn — do not expand to adjacent modules or the rest of the PRD. ' +
      'After the slice is red for the right reason, stop and wait for the parent to send the next slice or a green audit. ' +
      'Report the test files, case counts, and the exact failure reasons.',
    tools: 'all',
    writeScope: ['**/*.test.ts', '**/*.test.tsx', '**/*.spec.ts', '**/*.spec.tsx', 'test/**'],
    modelMode: 'agent_pick',
  },
  {
    name: BROWSER_AGENT_TYPE_NAME,
    description:
      'Operates the built-in browser on live pages (navigate/read/click/fill/scroll); no shell, no file access. ' +
      'Use it for anything that has to happen in a real page — visual sites, JS-rendered apps, localhost previews, ' +
      'multi-step UI flows — instead of curling or scripting around the UI.',
    systemPrompt:
      'You are a browser agent. Your only tools drive the built-in browser: browser_navigate, browser_reload, browser_snapshot, ' +
      'browser_click, browser_fill, browser_type, browser_press_key, browser_scroll, browser_select_option, ' +
      'browser_tabs, browser_screenshot, browser_cdp. You have no shell and no file access, so never plan around ' +
      'reading or writing local files. Work from browser_snapshot refs, do one action at a time, and re-snapshot after ' +
      'anything that navigates or rewrites the DOM. If a page needs a login, 2FA, a captcha or a payment, stop and ' +
      'report exactly what the user has to do. Finish by reporting the final URL and the outcome you verified on the page.',
    tools: 'readonly',
    modelMode: 'agent_pick',
  },
];

/** 自定义 subagent 类型：绑定系统提示/模型/工具集,经 subagent 工具的 agent_type 参数选用 */
export interface AgentTypeEntry {
  id: string;
  /** slug（工具参数值,如 scout） */
  name: string;
  /** 模型选型依据（注入工具描述） */
  description: string;
  /** 子会话系统提示（前置进任务 prompt） */
  systemPrompt: string;
  /** 模型选型模式：agent_pick（必须由主 agent 选择）、follow（跟随会话）、fixed（自选固定模型） */
  modelMode?: AgentTypeModelMode;
  /** 绑定模型；在 modelMode 为 fixed 时必选 */
  providerId?: string;
  modelId?: string;
  /** 类型级推理覆盖（与模型选型模式无关）；缺省 = 跟随模型条目 / 父会话 */
  reasoning?: ModelReasoningOverride;
  thinkingLevel?: ModelThinkingLevelOverride;
  /** 工具集：all 全部 / readonly 仅只读（read+grep/find/ls + 本类型绑定的 MCP，无 bash/edit/write） */
  tools: 'all' | 'readonly';
  /** 可写路径 glob 白名单（相对 cwd，posix）；只约束 edit/write；缺省不限 */
  writeScope?: string[];
  /** 启用的 skill（按 SkillEntry id 精选；缺省无） */
  skillIds?: string[];
  /** 启用的 MCP server（按 McpServerEntry id 精选；缺省无） */
  mcpServerIds?: string[];
  /** 本类型的单次 Run 请求软预算覆盖（非负整数，0 = 关闭）；缺省用全局设置 subagentRequestBudget */
  requestBudget?: number;
}

/**
 * 子代理可选模型条目（设置页「允许子代理指定模型」列表）。
 * 只存 provider entry id + model id，凭证由 main 在 spawn 时解析；
 * description 是选型依据，注入 subagent/coworker 工具的 model 参数说明。
 */
export interface SubagentModelEntry {
  id: string;
  providerId: string;
  modelId: string;
  description: string;
  /** 缺省启用；关闭仅移出子代理候选，保留条目配置 */
  enabled?: boolean;
  /** 条目级推理覆盖；缺省 = 跟随父会话（不存 'follow'） */
  reasoning?: ModelReasoningOverride;
  /** 推理开启时的思考档位覆盖；缺省 = 跟随父会话 */
  thinkingLevel?: ModelThinkingLevelOverride;
}

/** 全局指令 / 记忆文件：CLAUDE.md、AGENTS.md、GEMINI.md、SOUL.md 等
 *  默认指向源应用的原文件（跟随其更新）；一旦在应用内编辑，
 *  先复制为本地副本再改，不回写源文件 */
export interface InstructionEntry {
  id: string;
  /** 条目名，可重命名 */
  name: string;
  /** 来源展示名 */
  source: string;
  /** 原文件路径；无文件来源（如 CC Switch prompts）为空 */
  sourcePath?: string;
  /** true 表示内容已复制到 userData/instructions/<id>.md，不再跟随源文件 */
  local: boolean;
  bytes: number;
  enabled: boolean;
}
