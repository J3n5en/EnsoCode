import { isReservedAgentTypeName } from '../builtinAgents';
import { parseSubagentRequestBudget } from '../subagentRequestBudget';
import type { ApprovalMode, ThinkingLevel } from '../types/agent';
import { THINKING_LEVELS } from '../types/agentConstants';
import { BUILTIN_AGENT_TYPES } from '../types/assets';
import { isWorkflowPresetId } from '../types/workflow';
import {
  APPEND_ONLY_INTERCEPT_EVENTS,
  isInterceptEvent,
  PLUGIN_EVENTS,
  type PluginEventName,
  type PluginEventSubscription,
} from './events';
import {
  MAX_SESSION_BADGE_SLOTS,
  MAX_SESSION_BADGE_TITLE,
  type PluginSessionBadgeContrib,
} from './sessionBadges';
import {
  isSessionEnvNameAllowed,
  type PluginSessionOpenContrib,
  SESSION_ENV_MAX,
} from './sessionOpen';
import {
  MAX_STATUS_ITEMS,
  MAX_STATUS_TEXT,
  MAX_STATUS_TOOLTIP,
  type PluginStatusItemContrib,
} from './statusItems';
import { pluginToolName } from './toolName';

export const EXTENSION_PLUGIN_PERMISSIONS = [
  'agent.tool',
  'ui.slot',
  'ui.view',
  'ui.embed',
  'ui.notify',
  'composer.draft',
  'fs.read',
  'fs.write',
  'net.fetch',
  'mcp.server',
  'mcp.call',
  'agent.observe',
  'agent.intercept',
  'agent.inject',
  'agent.injectTrusted',
  'process.background',
  'plugin.call',
  'ui.clipboard',
  'ui.openExternal',
  'session.read',
  'session.readAll',
  'session.focus',
  'session.create',
  'agent.run',
  'secretary.contact',
  'session.open',
  'session.badge',
  'session.metadata',
] as const;
export type ExtensionPluginPermission = (typeof EXTENSION_PLUGIN_PERMISSIONS)[number];

/** @ 与 / 归宿主（文件提及、命令），插件补全只占 # */
export const PLUGIN_TRIGGER_SYMBOLS = ['#'] as const;
export type PluginTriggerSymbol = (typeof PLUGIN_TRIGGER_SYMBOLS)[number];

export interface PluginAgentToolContrib {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  /** 单次调用上限；缺省 60 秒 */
  timeoutMs?: number;
  /** 作者声明不改动环境（同 MCP readOnlyHint，不核实）；turn_discard 据此放行 */
  readOnly?: boolean;
}
export interface PluginCommandContrib {
  id: string;
  title: string;
  /** 默认快捷键，形如 mod+shift+k；用户可在设置里改 */
  key?: string;
}

const KEY_NAME =
  /^(?:[a-z0-9]|f(?:[1-9]|1[0-2])|[,./;'[\]\\=`-]|arrow(?:up|down|left|right)|enter|space|tab|backspace|delete|home|end|pageup|pagedown)$/;

/** 快捷键串：修饰键按 mod、ctrl、alt、shift 顺序，至少一个非 shift 修饰键 */
export function isPluginKeyBinding(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const parts = value.split('+');
  const key = parts.pop() ?? '';
  const order = ['mod', 'ctrl', 'alt', 'shift'];
  let last = -1;
  for (const part of parts) {
    const at = order.indexOf(part);
    if (at <= last) return false;
    last = at;
  }
  return parts.some((part) => part !== 'shift') && KEY_NAME.test(key);
}
interface PluginViewBase {
  id: string;
  title: string;
  /** global：所有会话共用一个常驻实例；不写或非法值按 session */
  scope?: PluginViewScope;
}
/** 插件自带的 HTML 页面，跑在沙箱 srcdoc iframe 里 */
export interface PluginEntryViewContrib extends PluginViewBase {
  entry: string;
  embed?: never;
  origin?: never;
}
/** 宿主直接嵌入的外部页面（如本机 noVNC）；按 origin 授权 */
export interface PluginEmbedViewContrib extends PluginViewBase {
  /** 规范化后的 http(s) 绝对地址 */
  embed: string;
  /** scheme://host[:port]，授权与导航放行都按它比较 */
  origin: string;
  entry?: never;
}
export type PluginViewContrib = PluginEntryViewContrib | PluginEmbedViewContrib;
export type PluginViewScope = 'global' | 'session';
/** 按扩展名打开文件的查看器；页面和侧栏页面一样跑在沙箱 iframe 里 */
export interface PluginFileViewerContrib {
  id: string;
  title: string;
  entry: string;
  /** 小写、带点的后缀，如 .csv、.excalidraw.json */
  extensions: string[];
  /** 匹配的文件默认用它打开，否则只出现在切换按钮里 */
  default: boolean;
}
/** 秘书联系方式渠道：设置里多一张渠道卡片，登录页嵌 settingsView */
export interface PluginContactChannelContrib {
  id: string;
  title: string;
  /** 插件内图片相对路径 */
  icon?: string;
  /** 插件内 .html 相对路径：设置卡片里嵌的登录页（如扫码） */
  settingsView?: string;
}
/** 设置页：设置侧栏「Enso 插件」下多一项，页面跑在侧栏页面同款沙箱里 */
export interface PluginSettingsPageContrib {
  /** 侧栏标签，缺省用插件 name；最长 40 */
  title?: string;
  /** 插件内图片相对路径（svg/png/jpg/webp），缺省用插件 icon */
  icon?: string;
  /** 插件内 .html 相对路径 */
  entry: string;
}
/** 主题：path 是调色板 JSON，css 可选且可改任意界面（grant.styles） */
export interface PluginThemeContrib {
  id: string;
  name: string;
  path: string;
  css?: string;
}
export interface PluginTriggerContrib {
  symbol: PluginTriggerSymbol;
  name: string;
}
export interface PluginMcpContrib {
  name: string;
  command: string;
  args: string[];
  env: Record<string, string>;
}
/** 渲染层可调方法的声明；未声明的方法按默认 2 秒、每秒 10 次限流 */
export interface PluginMethodContrib {
  name: string;
  timeoutMs: number;
  /** 高频流式方法（如音频分片）：独立放宽到每秒 60 次，且不带用户手势 */
  streaming?: boolean;
}
export const PLUGIN_CONFIG_TYPES = [
  'string',
  'number',
  'boolean',
  'enum',
  'path',
  'model',
] as const;
export type PluginConfigType = (typeof PLUGIN_CONFIG_TYPES)[number];

/** model 配置项的值：跟随发起会话、跟随标题模型，或用户指定的 `<providerId>::<modelId>` */
export type PluginModelChoice = 'session' | 'title' | { providerId: string; modelId: string };

export function parsePluginModelChoice(value: unknown): PluginModelChoice | null {
  if (value === 'session' || value === 'title') return value;
  if (typeof value !== 'string' || value.length > 512) return null;
  const cut = value.indexOf('::');
  if (cut <= 0 || cut + 2 >= value.length) return null;
  return { providerId: value.slice(0, cut), modelId: value.slice(cut + 2) };
}

export function formatPluginModelChoice(choice: PluginModelChoice): string {
  return typeof choice === 'string' ? choice : `${choice.providerId}::${choice.modelId}`;
}
export interface PluginConfigContrib {
  key: string;
  title: string;
  description: string;
  secret: boolean;
  type: PluginConfigType;
  default?: string | number | boolean;
  options?: string[];
  min?: number;
  max?: number;
  multiline?: boolean;
  pathKind?: 'file' | 'directory';
}
export interface PluginScheduleContrib {
  id: string;
  intervalSeconds: number;
  timeoutMs?: number;
}
/** 允许其他插件调用的方法 */
export interface PluginExportContrib {
  name: string;
  timeoutMs?: number;
}
/** 插件自带的会话预设。skill / MCP 只能引用本插件已声明的贡献 */
export interface PluginPresetContrib {
  id: string;
  name: string;
  skills: string[];
  mcpServers: string[];
  /** 圈定的子代理类型：被任一预设列出的类型只在该预设生效时下发 */
  agentTypes?: string[];
  /** 圈定的 workflow 预设文件：被任一预设列出的只在该预设生效时可用 */
  workflows?: string[];
  instruction?: string;
  systemPrompt?: string;
  systemPromptTail?: string;
  boostPrompt?: string;
  refusalRetry?: boolean;
  refusalRetryPrompt?: string;
  model?: { providerId: string; modelId: string };
  thinkingLevel?: ThinkingLevel;
  /** 只能比用户默认更严：supervised / auto-edits */
  approvalMode?: Extract<ApprovalMode, 'supervised' | 'auto-edits'>;
  disabledTools?: string[];
}
/** 插件自带的子代理类型。systemPrompt 是插件内 Markdown；skills 只能引用本插件已声明的 skill 目录 */
export interface PluginAgentTypeContrib {
  name: string;
  description: string;
  systemPrompt: string;
  tools: 'all' | 'readonly';
  skills: string[];
  /** agent_pick：主 agent 派生时可选模型；缺省跟随会话 */
  modelMode?: 'agent_pick';
  /** 本类型的单次 Run 请求软预算覆盖（非负整数，0 = 关闭）；缺省用全局设置 subagentRequestBudget */
  requestBudget?: number;
}

export interface ExtensionPluginManifest {
  schemaVersion: 1;
  id: string;
  name: string;
  version: string;
  description: string;
  /** 插件内图片相对路径（svg/png/jpg/webp） */
  icon?: string;
  ensoRange?: string;
  main?: string;
  renderer?: string;
  permissions: ExtensionPluginPermission[];
  fs: { read: string[]; write: string[] };
  net: { domains: string[] };
  /** 允许调用的宿主 MCP 工具名（不限服务） */
  mcp: { tools: string[] };
  /** 常驻：启用即拉起，不因空闲退出 */
  resident: boolean;
  /** 额外透传给插件进程的环境变量名 */
  env: string[];
  /** 允许调用的其他插件 */
  interop: { call: string[] };
  contributes: {
    agentTools: PluginAgentToolContrib[];
    commands: PluginCommandContrib[];
    views: PluginViewContrib[];
    fileViewers: PluginFileViewerContrib[];
    /** 输入框底栏状态项；纯数据，由宿主渲染 */
    statusItems: PluginStatusItemContrib[];
    triggers: PluginTriggerContrib[];
    skills: string[];
    mcpServers: PluginMcpContrib[];
    /** workflow 预设文件（`<id>.js`），文件名即预设 id */
    workflows: string[];
    methods: PluginMethodContrib[];
    configuration: PluginConfigContrib[];
    presets: PluginPresetContrib[];
    agentTypes: PluginAgentTypeContrib[];
    events: PluginEventSubscription[];
    schedules: PluginScheduleContrib[];
    exports: PluginExportContrib[];
    themes: PluginThemeContrib[];
    /** 秘书联系方式渠道；没声明时缺省 */
    contactChannels?: PluginContactChannelContrib[];
    /** 插件设置页；没声明时缺省 */
    settingsPage?: PluginSettingsPageContrib;
    /** 会话打开时按会话追加的工具、MCP 服务与环境变量名；没声明时缺省 */
    sessionOpen?: PluginSessionOpenContrib;
    /** 侧栏会话行徽标槽位；没声明时缺省 */
    sessionBadges?: PluginSessionBadgeContrib[];
    /** 运行期可额外注册的工具 / 命令上限 */
    dynamic: { tools: number; commands: number };
  };
}

export type ManifestParseResult =
  | { ok: true; manifest: ExtensionPluginManifest; warnings: string[] }
  | { ok: false; errors: string[] };

const ID = /^[a-z][a-z0-9]*(\.[a-z0-9]+)+$/;
const TOOL = /^[a-z][a-z0-9_]*$/;
const LOCAL_ID = /^[a-z][a-z0-9-]{0,31}$/;
const FILE_SUFFIX = /^\.[a-z0-9][a-z0-9_-]*(\.[a-z0-9][a-z0-9_-]*)*$/;
const DOMAIN = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
/** `*.example.com`：只匹配子域，不含 example.com 本身；至少两级，不能写 `*.com` */
const WILDCARD_DOMAIN = /^\*\.(?=.{1,251}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

/** net.domains 是否放行这个主机名：精确匹配，或 `*.` 通配的任意子域 */
export function pluginDomainAllowed(domains: readonly string[], hostname: string): boolean {
  const host = hostname.toLowerCase();
  return domains.some((domain) =>
    domain.startsWith('*.') ? host.endsWith(domain.slice(1)) : domain === host
  );
}

export const MAX_VIEW_EMBED_URL = 2048;

/**
 * 侧栏外部页面地址：http(s) 绝对地址，不带账号密码，不含空白与控制字符，最长 2048。
 * 返回规范化地址和 origin（scheme://host[:port]，默认端口省略，无结尾斜杠）；不合法返回 null。
 */
export function parseViewEmbedUrl(value: unknown): { url: string; origin: string } | null {
  if (typeof value !== 'string' || value.length > MAX_VIEW_EMBED_URL) return null;
  if (!/^https?:\/\/[^/]/i.test(value) || /[\s\p{Cc}]/u.test(value)) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (!url.hostname || url.username || url.password) return null;
  if (url.href.length > MAX_VIEW_EMBED_URL) return null;
  return { url: url.href, origin: url.origin };
}

/** 任意地址的 http(s) origin；其它协议或解析不了返回 null */
export function viewEmbedOrigin(value: string): string | null {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.origin : null;
  } catch {
    return null;
  }
}
const ENGINE = /^>=(\d+)\.(\d+)\.(\d+)$/;
const METHOD = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;
const MCP_TOOL = /^[A-Za-z0-9_.-]{1,64}$/;
const CONFIG_KEY = /^[A-Za-z][A-Za-z0-9_]{0,31}$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const TOOL_NAME_REF = /^[A-Za-z0-9_.-]{1,64}$/;
/** 子代理类型名：小写 slug，可带一个 `前缀:` 命名空间，总长 ≤ 64 */
const AGENT_TYPE_NAME = /^[a-z][a-z0-9_-]*(:[a-z][a-z0-9_-]*)?$/;
const MAX_AGENT_TYPE_NAME = 64;
/** 会改变 Node / Electron 行为或冒充宿主注入值的变量不能声明 */
const RESERVED_ENV = /^(ENSO_|ELECTRON_|NODE_OPTIONS$|NODE_PATH$|NODE_EXTRA_CA_CERTS$|LD_|DYLD_)/;
export const MAX_METHOD_TIMEOUT_MS = 120_000;
export const MAX_TOOL_TIMEOUT_MS = 600_000;
export const MIN_SCHEDULE_SECONDS = 60;
export const MAX_SCHEDULE_SECONDS = 86_400;
export const MAX_DYNAMIC_TOOLS = 50;
export const MAX_DYNAMIC_COMMANDS = 20;
const MAX_CONFIG_ITEMS = 20;
const MAX_PRESETS = 20;
export const MAX_PLUGIN_AGENT_TYPES = 20;
const MAX_SCHEDULES = 10;
const MAX_ENV = 20;
const TOP_LEVEL = new Set([
  'schemaVersion',
  'id',
  'name',
  'version',
  'description',
  'icon',
  'engines',
  'main',
  'renderer',
  'permissions',
  'fs',
  'net',
  'mcp',
  'resident',
  'env',
  'interop',
  'contributes',
]);

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const isNonEmptyString = (v: unknown, max = 200): v is string =>
  typeof v === 'string' && v.trim().length > 0 && v.length <= max;
const isTimeout = (v: unknown, max: number): v is number =>
  Number.isInteger(v) && (v as number) >= 1000 && (v as number) <= max;

/** 插件目录内的相对路径（`.` 表示根）；只做字符串层判定，符号链接由 Main 安装时校验 */
export function isPluginRelativePath(path: unknown): path is string {
  if (typeof path !== 'string' || path.length === 0 || path.length > 256) return false;
  if (path.includes('\\') || path.includes('\0') || path.startsWith('/') || /^[a-zA-Z]:/.test(path))
    return false;
  return path.split('/').every((segment) => segment !== '..');
}

function compareVersion(a: number[], b: number[]): number {
  for (let i = 0; i < 3; i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

const SEMVER = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+.*)?$/;

function comparePrerelease(a: string | undefined, b: string | undefined): number {
  if (a === b) return 0;
  if (a === undefined) return 1;
  if (b === undefined) return -1;
  const x = a.split('.');
  const y = b.split('.');
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const p = x[i];
    const q = y[i];
    if (p === undefined) return -1;
    if (q === undefined) return 1;
    if (p === q) continue;
    const pn = /^\d+$/.test(p);
    const qn = /^\d+$/.test(q);
    if (pn && qn) return Number(p) - Number(q);
    if (pn !== qn) return pn ? -1 : 1;
    return p < q ? -1 : 1;
  }
  return 0;
}

/** 按 semver 判断 candidate 是否比 current 新；任一方不是 semver 时只看字面是否不同 */
export function isNewerPluginVersion(candidate: string, current: string): boolean {
  const a = SEMVER.exec(candidate.trim());
  const b = SEMVER.exec(current.trim());
  if (!a || !b) return candidate.trim() !== current.trim();
  const core = compareVersion(a.slice(1, 4).map(Number), b.slice(1, 4).map(Number));
  return core !== 0 ? core > 0 : comparePrerelease(a[4], b[4]) > 0;
}

export const isPluginId = (v: unknown): v is string =>
  typeof v === 'string' && v.length <= 40 && ID.test(v);

/** `>=x.y.z` 是否被宿主版本满足；格式不对返回 false */
export function enginesAllow(range: unknown, hostVersion: string): boolean {
  const match = typeof range === 'string' ? ENGINE.exec(range) : null;
  if (!match) return false;
  const host = hostVersion.split(/[.-]/).slice(0, 3).map(Number);
  return compareVersion(host, match.slice(1, 4).map(Number)) >= 0;
}

export function parseExtensionPluginManifest(
  raw: unknown,
  hostVersion: string
): ManifestParseResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  if (!isRecord(raw)) return { ok: false, errors: ['清单必须是 JSON 对象'] };

  for (const key of Object.keys(raw)) if (!TOP_LEVEL.has(key)) warnings.push(`忽略未知字段 ${key}`);
  if (raw.schemaVersion !== 1) errors.push('schemaVersion 必须为 1');
  const id = raw.id;
  if (typeof id !== 'string' || !ID.test(id) || id.length > 40) errors.push('id 不合法');
  if (!isNonEmptyString(raw.name, 60)) errors.push('name 不合法');
  if (!isNonEmptyString(raw.version, 40)) errors.push('version 不合法');
  if (raw.description !== undefined && typeof raw.description !== 'string')
    errors.push('description 不合法');

  let ensoRange: string | undefined;
  if (raw.engines !== undefined) {
    const range = isRecord(raw.engines) ? raw.engines.enso : undefined;
    const match = typeof range === 'string' ? ENGINE.exec(range) : null;
    if (!match) errors.push('engines.enso 只支持 >=x.y.z');
    else {
      ensoRange = range as string;
      const host = hostVersion.split(/[.-]/).slice(0, 3).map(Number);
      if (compareVersion(host, match.slice(1, 4).map(Number)) < 0)
        errors.push(`需要 Enso ${ensoRange}`);
    }
  }

  const optionalPath = (key: 'main' | 'renderer'): string | undefined => {
    const value = raw[key];
    if (value === undefined) return undefined;
    if (!isPluginRelativePath(value) || value === '.') errors.push(`${key} 路径不合法`);
    return typeof value === 'string' ? value : undefined;
  };
  const main = optionalPath('main');
  const renderer = optionalPath('renderer');
  let icon: string | undefined;
  if (raw.icon !== undefined) {
    if (isPluginRelativePath(raw.icon) && /\.(svg|png|jpe?g|webp)$/i.test(raw.icon))
      icon = raw.icon;
    else errors.push('icon 路径不合法');
  }

  const permissions: ExtensionPluginPermission[] = [];
  if (!Array.isArray(raw.permissions)) errors.push('permissions 必须是数组');
  else
    for (const p of raw.permissions) {
      if ((EXTENSION_PLUGIN_PERMISSIONS as readonly unknown[]).includes(p)) {
        if (!permissions.includes(p as ExtensionPluginPermission))
          permissions.push(p as ExtensionPluginPermission);
      } else errors.push(`未知权限 ${String(p)}`);
    }

  const stringList = (value: unknown, label: string, check: (v: unknown) => boolean): string[] => {
    if (value === undefined) return [];
    if (!Array.isArray(value) || !value.every(check)) {
      errors.push(`${label} 不合法`);
      return [];
    }
    return [...new Set(value as string[])];
  };
  const fsRaw = raw.fs === undefined ? {} : raw.fs;
  if (!isRecord(fsRaw)) errors.push('fs 不合法');
  const fs = {
    read: stringList(isRecord(fsRaw) ? fsRaw.read : undefined, 'fs.read', isPluginRelativePath),
    write: stringList(isRecord(fsRaw) ? fsRaw.write : undefined, 'fs.write', isPluginRelativePath),
  };
  const netRaw = raw.net === undefined ? {} : raw.net;
  if (!isRecord(netRaw)) errors.push('net 不合法');
  const net = {
    domains: stringList(
      isRecord(netRaw) ? netRaw.domains : undefined,
      'net.domains',
      (d) => typeof d === 'string' && (DOMAIN.test(d) || WILDCARD_DOMAIN.test(d))
    ),
  };
  const mcpRaw = raw.mcp === undefined ? {} : raw.mcp;
  if (!isRecord(mcpRaw)) errors.push('mcp 不合法');
  const mcp = {
    tools: stringList(
      isRecord(mcpRaw) ? mcpRaw.tools : undefined,
      'mcp.tools',
      (t) => typeof t === 'string' && MCP_TOOL.test(t)
    ),
  };

  if (raw.resident !== undefined && typeof raw.resident !== 'boolean')
    errors.push('resident 不合法');
  const resident = raw.resident === true;
  const env = stringList(
    raw.env,
    'env',
    (name) => typeof name === 'string' && ENV_NAME.test(name) && !RESERVED_ENV.test(name)
  );
  if (env.length > MAX_ENV) errors.push(`env 最多 ${MAX_ENV} 项`);
  const interopRaw = raw.interop === undefined ? {} : raw.interop;
  if (!isRecord(interopRaw)) errors.push('interop 不合法');
  const interop = {
    call: stringList(
      isRecord(interopRaw) ? interopRaw.call : undefined,
      'interop.call',
      (target) => typeof target === 'string' && ID.test(target) && target !== id
    ),
  };

  const c = raw.contributes === undefined ? {} : raw.contributes;
  if (!isRecord(c)) errors.push('contributes 不合法');
  const contrib = isRecord(c) ? c : {};
  const list = (key: string): unknown[] => {
    const value = contrib[key];
    if (value === undefined) return [];
    if (!Array.isArray(value)) {
      errors.push(`contributes.${key} 必须是数组`);
      return [];
    }
    return value;
  };
  const uniqueIds = (items: { id?: string; name?: string }[], label: string) => {
    const seen = new Set<string>();
    for (const item of items) {
      const key = item.id ?? item.name ?? '';
      if (seen.has(key)) errors.push(`${label} 重复：${key}`);
      seen.add(key);
    }
  };

  const agentTools: PluginAgentToolContrib[] = [];
  for (const t of list('agentTools')) {
    const name = isRecord(t) ? t.name : undefined;
    const valid =
      typeof name === 'string' &&
      TOOL.test(name) &&
      !name.includes('__') &&
      typeof id === 'string' &&
      pluginToolName(id, name).length <= 64;
    if (!isRecord(t) || !valid) {
      errors.push(`工具名不合法：${String(name)}`);
      continue;
    }
    if (!isNonEmptyString(t.description, 1024)) errors.push(`工具 ${name} 缺少 description`);
    if (t.timeoutMs !== undefined && !isTimeout(t.timeoutMs, MAX_TOOL_TIMEOUT_MS))
      errors.push(`工具 ${name} 的 timeoutMs 不合法（1000–${MAX_TOOL_TIMEOUT_MS} 毫秒的整数）`);
    if (t.readOnly !== undefined && typeof t.readOnly !== 'boolean')
      errors.push(`工具 ${name} 的 readOnly 只能是布尔值`);
    if (!isRecord(t.parameters) || t.parameters.type !== 'object')
      errors.push(`工具 ${name} 的 parameters 必须是 type=object 的 JSON Schema`);
    else
      agentTools.push({
        name: name as string,
        description: String(t.description ?? ''),
        parameters: t.parameters,
        ...(isTimeout(t.timeoutMs, MAX_TOOL_TIMEOUT_MS) ? { timeoutMs: t.timeoutMs } : {}),
        ...(t.readOnly === true ? { readOnly: true } : {}),
      });
  }
  uniqueIds(agentTools, '工具');

  const commands: PluginCommandContrib[] = [];
  for (const cmd of list('commands')) {
    if (
      !isRecord(cmd) ||
      typeof cmd.id !== 'string' ||
      !LOCAL_ID.test(cmd.id) ||
      !isNonEmptyString(cmd.title, 60) ||
      (cmd.key !== undefined && !isPluginKeyBinding(cmd.key))
    )
      errors.push('命令不合法');
    else
      commands.push({
        id: cmd.id,
        title: cmd.title as string,
        ...(cmd.key !== undefined ? { key: cmd.key as string } : {}),
      });
  }
  uniqueIds(commands, '命令');

  const views: PluginViewContrib[] = [];
  for (const v of list('views')) {
    if (
      !isRecord(v) ||
      typeof v.id !== 'string' ||
      !LOCAL_ID.test(v.id) ||
      !isNonEmptyString(v.title, 40)
    ) {
      errors.push('侧栏页面不合法');
      continue;
    }
    const scope = v.scope === 'global' ? 'global' : 'session';
    if (v.embed !== undefined) {
      const embed = parseViewEmbedUrl(v.embed);
      if (v.entry !== undefined) errors.push(`侧栏页面 ${v.id} 只能声明 entry 或 embed 其中之一`);
      else if (!embed)
        errors.push(
          `侧栏页面 ${v.id} 的 embed 不合法：须为 http(s) 绝对地址，不含账号密码，最长 ${MAX_VIEW_EMBED_URL} 字符`
        );
      else
        views.push({
          id: v.id,
          title: v.title as string,
          embed: embed.url,
          origin: embed.origin,
          scope,
        });
      continue;
    }
    if (!isPluginRelativePath(v.entry) || !v.entry.endsWith('.html')) errors.push('侧栏页面不合法');
    else
      views.push({
        id: v.id,
        title: v.title as string,
        entry: v.entry,
        scope,
      });
  }
  uniqueIds(views, '侧栏页面');

  const contactChannels: PluginContactChannelContrib[] = [];
  for (const v of list('contactChannels')) {
    if (
      !isRecord(v) ||
      typeof v.id !== 'string' ||
      !LOCAL_ID.test(v.id) ||
      !isNonEmptyString(v.title, 40) ||
      (v.icon !== undefined && !isPluginRelativePath(v.icon)) ||
      (v.settingsView !== undefined &&
        (!isPluginRelativePath(v.settingsView) || !v.settingsView.endsWith('.html')))
    )
      errors.push('联系方式渠道不合法');
    else
      contactChannels.push({
        id: v.id,
        title: (v.title as string).trim(),
        ...(typeof v.icon === 'string' ? { icon: v.icon } : {}),
        ...(typeof v.settingsView === 'string' ? { settingsView: v.settingsView } : {}),
      });
  }
  uniqueIds(contactChannels, '联系方式渠道');

  let settingsPage: PluginSettingsPageContrib | undefined;
  const sp = contrib.settingsPage;
  if (sp !== undefined) {
    if (
      !isRecord(sp) ||
      (sp.title !== undefined && !isNonEmptyString(sp.title, 40)) ||
      (sp.icon !== undefined &&
        (!isPluginRelativePath(sp.icon) || !/\.(svg|png|jpe?g|webp)$/i.test(sp.icon))) ||
      !isPluginRelativePath(sp.entry) ||
      !sp.entry.endsWith('.html')
    )
      errors.push('设置页不合法');
    else
      settingsPage = {
        ...(typeof sp.title === 'string' ? { title: sp.title.trim() } : {}),
        ...(typeof sp.icon === 'string' ? { icon: sp.icon } : {}),
        entry: sp.entry,
      };
  }

  const fileViewers: PluginFileViewerContrib[] = [];
  for (const v of list('fileViewers')) {
    if (
      !isRecord(v) ||
      typeof v.id !== 'string' ||
      !LOCAL_ID.test(v.id) ||
      !isNonEmptyString(v.title, 40) ||
      !isPluginRelativePath(v.entry) ||
      !v.entry.endsWith('.html') ||
      !Array.isArray(v.extensions) ||
      v.extensions.length === 0 ||
      v.extensions.length > 32 ||
      !v.extensions.every(
        (ext) => typeof ext === 'string' && ext.length <= 32 && FILE_SUFFIX.test(ext)
      ) ||
      (v.default !== undefined && typeof v.default !== 'boolean')
    )
      errors.push('文件查看器不合法');
    else
      fileViewers.push({
        id: v.id,
        title: v.title as string,
        entry: v.entry,
        extensions: [...new Set(v.extensions as string[])],
        default: v.default === true,
      });
  }
  uniqueIds(fileViewers, '文件查看器');

  const statusItems: PluginStatusItemContrib[] = [];
  const statusRaw = list('statusItems');
  if (statusRaw.length > MAX_STATUS_ITEMS) errors.push(`statusItems 最多 ${MAX_STATUS_ITEMS} 个`);
  for (const s of statusRaw.slice(0, MAX_STATUS_ITEMS)) {
    if (
      !isRecord(s) ||
      typeof s.id !== 'string' ||
      !LOCAL_ID.test(s.id) ||
      !isNonEmptyString(s.text, MAX_STATUS_TEXT) ||
      (s.tooltip !== undefined && !isNonEmptyString(s.tooltip, MAX_STATUS_TOOLTIP)) ||
      (s.command !== undefined &&
        (typeof s.command !== 'string' || !commands.some((c) => c.id === s.command)))
    )
      errors.push('状态项不合法');
    else
      statusItems.push({
        id: s.id,
        text: s.text as string,
        ...(s.tooltip !== undefined ? { tooltip: s.tooltip as string } : {}),
        ...(s.command !== undefined ? { command: s.command as string } : {}),
      });
  }
  uniqueIds(statusItems, '状态项');

  const sessionBadges: PluginSessionBadgeContrib[] = [];
  const badgeRaw = list('sessionBadges');
  if (badgeRaw.length > MAX_SESSION_BADGE_SLOTS)
    errors.push(`sessionBadges 最多 ${MAX_SESSION_BADGE_SLOTS} 个`);
  for (const b of badgeRaw.slice(0, MAX_SESSION_BADGE_SLOTS)) {
    if (
      !isRecord(b) ||
      typeof b.id !== 'string' ||
      !LOCAL_ID.test(b.id) ||
      !isNonEmptyString(b.title, MAX_SESSION_BADGE_TITLE) ||
      (b.view !== undefined && (typeof b.view !== 'string' || !views.some((v) => v.id === b.view)))
    )
      errors.push('会话徽标不合法');
    else
      sessionBadges.push({
        id: b.id,
        title: (b.title as string).trim(),
        ...(b.view !== undefined ? { view: b.view as string } : {}),
      });
  }
  uniqueIds(sessionBadges, '会话徽标');

  const themes: PluginThemeContrib[] = [];
  for (const theme of list('themes')) {
    if (
      !isRecord(theme) ||
      typeof theme.id !== 'string' ||
      !LOCAL_ID.test(theme.id) ||
      !isNonEmptyString(theme.name, 40) ||
      !isPluginRelativePath(theme.path) ||
      !theme.path.endsWith('.json') ||
      (theme.css !== undefined && (!isPluginRelativePath(theme.css) || !theme.css.endsWith('.css')))
    )
      errors.push(`主题不合法：${String(isRecord(theme) ? theme.id : theme)}`);
    else
      themes.push({
        id: theme.id,
        name: (theme.name as string).trim(),
        path: theme.path,
        ...(theme.css !== undefined ? { css: theme.css as string } : {}),
      });
  }
  uniqueIds(themes, '主题');

  const triggers: PluginTriggerContrib[] = [];
  for (const t of list('triggers')) {
    if (
      !isRecord(t) ||
      !(PLUGIN_TRIGGER_SYMBOLS as readonly unknown[]).includes(t.symbol) ||
      typeof t.name !== 'string' ||
      !LOCAL_ID.test(t.name)
    )
      errors.push('补全来源不合法');
    else triggers.push({ symbol: t.symbol as PluginTriggerSymbol, name: t.name });
  }
  uniqueIds(triggers, '补全来源');

  const skills = stringList(
    contrib.skills,
    'contributes.skills',
    (p) => isPluginRelativePath(p) && p !== '.'
  );

  const workflows = stringList(
    contrib.workflows,
    'contributes.workflows',
    (p) => isPluginRelativePath(p) && isWorkflowPresetId(workflowFileId(p))
  );
  uniqueIds(
    workflows.map((p) => ({ id: workflowFileId(p) })),
    'workflow 预设'
  );

  const mcpServers: PluginMcpContrib[] = [];
  for (const s of list('mcpServers')) {
    const env = isRecord(s) && s.env !== undefined ? s.env : {};
    const args = isRecord(s) && s.args !== undefined ? s.args : [];
    if (
      !isRecord(s) ||
      typeof s.name !== 'string' ||
      !LOCAL_ID.test(s.name) ||
      !isNonEmptyString(s.command, 512) ||
      !Array.isArray(args) ||
      !args.every((a) => typeof a === 'string') ||
      !isRecord(env) ||
      !Object.values(env).every((v) => typeof v === 'string')
    )
      errors.push('MCP 服务不合法');
    else
      mcpServers.push({
        name: s.name,
        command: s.command as string,
        args: args as string[],
        env: env as Record<string, string>,
      });
  }
  uniqueIds(mcpServers, 'MCP 服务');

  const promptPath = (value: unknown, label: string): string | undefined => {
    if (value === undefined) return undefined;
    if (typeof value !== 'string' || !isPluginRelativePath(value) || value === '.') {
      errors.push(`${label} 路径不合法`);
      return undefined;
    }
    return value;
  };
  const agentTypes: PluginAgentTypeContrib[] = [];
  const agentTypeRaw = list('agentTypes');
  if (agentTypeRaw.length > MAX_PLUGIN_AGENT_TYPES)
    errors.push(`子代理类型最多 ${MAX_PLUGIN_AGENT_TYPES} 个`);
  for (const item of agentTypeRaw) {
    const name = isRecord(item) ? item.name : undefined;
    if (
      !isRecord(item) ||
      typeof name !== 'string' ||
      name.length > MAX_AGENT_TYPE_NAME ||
      !AGENT_TYPE_NAME.test(name) ||
      isReservedAgentTypeName(name) ||
      BUILTIN_AGENT_TYPES.some((builtin) => builtin.name === name)
    ) {
      errors.push(`子代理类型名不合法：${String(name)}`);
      continue;
    }
    if (!isNonEmptyString(item.description, 1024))
      errors.push(`子代理类型 ${name} 缺少 description`);
    const systemPrompt = promptPath(item.systemPrompt, `子代理类型 ${name} 的 systemPrompt`);
    if (item.systemPrompt === undefined) errors.push(`子代理类型 ${name} 缺少 systemPrompt`);
    const tools = item.tools ?? 'all';
    if (tools !== 'all' && tools !== 'readonly')
      errors.push(`子代理类型 ${name} 的 tools 只能是 all 或 readonly`);
    if (
      item.modelMode !== undefined &&
      item.modelMode !== 'follow' &&
      item.modelMode !== 'agent_pick'
    )
      errors.push(`子代理类型 ${name} 的 modelMode 只能是 follow 或 agent_pick`);
    const requestBudget = parseSubagentRequestBudget(item.requestBudget);
    if (item.requestBudget !== undefined && requestBudget === null)
      errors.push(`子代理类型 ${name} 的 requestBudget 只能是非负整数，0 表示关闭`);
    const typeSkills = stringList(
      item.skills,
      `子代理类型 ${name} 的 skills`,
      (p) => typeof p === 'string' && skills.includes(p)
    );
    if (Array.isArray(item.skills) && item.skills.some((p) => !skills.includes(p)))
      errors.push(`子代理类型 ${name} 引用了未声明的 skill`);
    agentTypes.push({
      name,
      description: typeof item.description === 'string' ? item.description.trim() : '',
      systemPrompt: systemPrompt ?? '',
      tools: tools === 'readonly' ? 'readonly' : 'all',
      skills: typeSkills,
      ...(item.modelMode === 'agent_pick' ? { modelMode: 'agent_pick' as const } : {}),
      ...(requestBudget !== null ? { requestBudget } : {}),
    });
  }
  uniqueIds(agentTypes, '子代理类型');

  const presets: PluginPresetContrib[] = [];
  const presetRaw = list('presets');
  if (presetRaw.length > MAX_PRESETS) errors.push(`预设最多 ${MAX_PRESETS} 个`);
  for (const item of presetRaw) {
    if (!isRecord(item) || typeof item.id !== 'string' || !LOCAL_ID.test(item.id)) {
      errors.push('预设不合法');
      continue;
    }
    if (!isNonEmptyString(item.name, 60)) errors.push(`预设 ${item.id} 的名称不合法`);
    const presetSkills = stringList(
      item.skills,
      `预设 ${item.id} 的 skills`,
      (p) => typeof p === 'string' && skills.includes(p)
    );
    if (Array.isArray(item.skills) && item.skills.some((p) => !skills.includes(p)))
      errors.push(`预设 ${item.id} 引用了未声明的 skill`);
    const presetMcp = stringList(
      item.mcpServers,
      `预设 ${item.id} 的 mcpServers`,
      (name) => typeof name === 'string' && mcpServers.some((server) => server.name === name)
    );
    if (
      Array.isArray(item.mcpServers) &&
      item.mcpServers.some(
        (name) => typeof name !== 'string' || !mcpServers.some((server) => server.name === name)
      )
    )
      errors.push(`预设 ${item.id} 引用了未声明的 MCP 服务`);
    const presetAgentTypes = stringList(
      item.agentTypes,
      `预设 ${item.id} 的 agentTypes`,
      (name) => typeof name === 'string' && agentTypes.some((type) => type.name === name)
    );
    if (
      Array.isArray(item.agentTypes) &&
      item.agentTypes.some((name) => !agentTypes.some((type) => type.name === name))
    )
      errors.push(`预设 ${item.id} 引用了未声明的子代理类型`);
    const presetWorkflows = stringList(
      item.workflows,
      `预设 ${item.id} 的 workflows`,
      (p) => typeof p === 'string' && workflows.includes(p)
    );
    const instruction = promptPath(item.instruction, `预设 ${item.id} 的指令`);
    const systemPrompt = promptPath(item.systemPrompt, `预设 ${item.id} 的角色描述`);
    const systemPromptTail = promptPath(item.systemPromptTail, `预设 ${item.id} 的真尾`);
    const boostPrompt = promptPath(item.boostPrompt, `预设 ${item.id} 的 boost`);
    const refusalRetryPrompt = promptPath(item.refusalRetryPrompt, `预设 ${item.id} 的推脱补发`);
    if (item.refusalRetry !== undefined && typeof item.refusalRetry !== 'boolean')
      errors.push(`预设 ${item.id} 的 refusalRetry 不合法`);
    if (item.refusalRetry === true && !refusalRetryPrompt)
      errors.push(`预设 ${item.id} 开启了推脱补发但没有正文`);
    const model = item.model;
    const modelOk =
      model === undefined ||
      (isRecord(model) &&
        isNonEmptyString(model.providerId, 120) &&
        isNonEmptyString(model.modelId, 200));
    if (!modelOk) errors.push(`预设 ${item.id} 的 model 不合法`);
    if (
      item.thinkingLevel !== undefined &&
      !(THINKING_LEVELS as readonly unknown[]).includes(item.thinkingLevel)
    )
      errors.push(`预设 ${item.id} 的 thinkingLevel 不合法`);
    if (
      item.approvalMode !== undefined &&
      item.approvalMode !== 'supervised' &&
      item.approvalMode !== 'auto-edits'
    )
      errors.push(`预设 ${item.id} 的 approvalMode 只能是 supervised 或 auto-edits`);
    const disabledTools = stringList(
      item.disabledTools,
      `预设 ${item.id} 的 disabledTools`,
      (t) => typeof t === 'string' && TOOL_NAME_REF.test(t)
    );
    presets.push({
      id: item.id,
      name: typeof item.name === 'string' ? item.name.trim() : '',
      skills: presetSkills,
      mcpServers: presetMcp,
      ...(presetAgentTypes.length > 0 ? { agentTypes: presetAgentTypes } : {}),
      ...(presetWorkflows.length > 0 ? { workflows: presetWorkflows } : {}),
      ...(instruction ? { instruction } : {}),
      ...(systemPrompt ? { systemPrompt } : {}),
      ...(systemPromptTail ? { systemPromptTail } : {}),
      ...(boostPrompt ? { boostPrompt } : {}),
      ...(item.refusalRetry === true ? { refusalRetry: true } : {}),
      ...(refusalRetryPrompt ? { refusalRetryPrompt } : {}),
      ...(modelOk && isRecord(model)
        ? { model: { providerId: model.providerId as string, modelId: model.modelId as string } }
        : {}),
      ...((THINKING_LEVELS as readonly unknown[]).includes(item.thinkingLevel)
        ? { thinkingLevel: item.thinkingLevel as ThinkingLevel }
        : {}),
      ...(item.approvalMode === 'supervised' || item.approvalMode === 'auto-edits'
        ? { approvalMode: item.approvalMode }
        : {}),
      ...(disabledTools.length > 0 ? { disabledTools } : {}),
    });
  }
  uniqueIds(presets, '预设');

  const methods: PluginMethodContrib[] = [];
  for (const m of list('methods')) {
    if (!isRecord(m) || typeof m.name !== 'string' || !METHOD.test(m.name)) {
      errors.push('方法超时声明不合法（1000–120000 毫秒的整数）');
      continue;
    }
    if (m.streaming !== undefined && typeof m.streaming !== 'boolean') {
      errors.push('方法 streaming 声明必须是布尔值');
      continue;
    }
    const streaming = m.streaming === true;
    const rawTimeout = m.timeoutMs === undefined && streaming ? 2000 : m.timeoutMs;
    if (
      !Number.isInteger(rawTimeout) ||
      (rawTimeout as number) < 1000 ||
      (rawTimeout as number) > MAX_METHOD_TIMEOUT_MS
    ) {
      errors.push('方法超时声明不合法（1000–120000 毫秒的整数）');
      continue;
    }
    methods.push({
      name: m.name,
      timeoutMs: rawTimeout as number,
      ...(streaming ? { streaming: true } : {}),
    });
  }
  uniqueIds(methods, '方法');

  const configuration: PluginConfigContrib[] = [];
  const configRaw = list('configuration');
  if (configRaw.length > MAX_CONFIG_ITEMS) errors.push(`配置项最多 ${MAX_CONFIG_ITEMS} 个`);
  for (const c of configRaw) {
    const reasons: string[] = [];
    const field = parseConfigField(c, reasons);
    if (!field) {
      const name = isRecord(c) ? String(c.key) : '';
      errors.push(`配置项不合法：${name}${reasons.length > 0 ? `（${reasons.join('；')}）` : ''}`);
    } else configuration.push(field);
  }
  uniqueIds(
    configuration.map((c) => ({ id: c.key })),
    '配置项'
  );
  if (configuration.filter((c) => c.type === 'model').length > 1)
    errors.push('model 类型的配置项最多一个');

  const events: PluginEventSubscription[] = [];
  for (const e of list('events')) {
    const sub = parseEventSubscription(e);
    if (!sub) {
      errors.push(`事件订阅不合法：${isRecord(e) ? String(e.event) : ''}`);
      continue;
    }
    if (events.some((x) => x.event === sub.event)) errors.push(`事件重复：${sub.event}`);
    events.push(sub);
  }

  const schedules: PluginScheduleContrib[] = [];
  const scheduleRaw = list('schedules');
  if (scheduleRaw.length > MAX_SCHEDULES) errors.push(`定时任务最多 ${MAX_SCHEDULES} 个`);
  for (const s of scheduleRaw) {
    if (
      !isRecord(s) ||
      typeof s.id !== 'string' ||
      !LOCAL_ID.test(s.id) ||
      !Number.isInteger(s.intervalSeconds) ||
      (s.intervalSeconds as number) < MIN_SCHEDULE_SECONDS ||
      (s.intervalSeconds as number) > MAX_SCHEDULE_SECONDS ||
      (s.timeoutMs !== undefined && !isTimeout(s.timeoutMs, MAX_TOOL_TIMEOUT_MS))
    )
      errors.push(
        `定时任务不合法（间隔 ${MIN_SCHEDULE_SECONDS}–${MAX_SCHEDULE_SECONDS} 秒的整数）`
      );
    else
      schedules.push({
        id: s.id,
        intervalSeconds: s.intervalSeconds as number,
        ...(s.timeoutMs !== undefined ? { timeoutMs: s.timeoutMs as number } : {}),
      });
  }
  uniqueIds(schedules, '定时任务');

  const exportsList: PluginExportContrib[] = [];
  for (const x of list('exports')) {
    if (
      !isRecord(x) ||
      typeof x.name !== 'string' ||
      !METHOD.test(x.name) ||
      (x.timeoutMs !== undefined && !isTimeout(x.timeoutMs, MAX_METHOD_TIMEOUT_MS))
    )
      errors.push('导出方法不合法');
    else
      exportsList.push({
        name: x.name,
        ...(x.timeoutMs !== undefined ? { timeoutMs: x.timeoutMs as number } : {}),
      });
  }
  uniqueIds(exportsList, '导出方法');

  const dynamicRaw = contrib.dynamic === undefined ? {} : contrib.dynamic;
  const count = (value: unknown, max: number, label: string): number => {
    if (value === undefined) return 0;
    if (!Number.isInteger(value) || (value as number) < 0 || (value as number) > max) {
      errors.push(`contributes.dynamic.${label} 必须是 0–${max} 的整数`);
      return 0;
    }
    return value as number;
  };
  if (!isRecord(dynamicRaw)) errors.push('contributes.dynamic 不合法');
  const dynamic = {
    tools: count(isRecord(dynamicRaw) ? dynamicRaw.tools : undefined, MAX_DYNAMIC_TOOLS, 'tools'),
    commands: count(
      isRecord(dynamicRaw) ? dynamicRaw.commands : undefined,
      MAX_DYNAMIC_COMMANDS,
      'commands'
    ),
  };

  let sessionOpen: PluginSessionOpenContrib | undefined;
  if (contrib.sessionOpen !== undefined) {
    const so = contrib.sessionOpen;
    if (!isRecord(so)) errors.push('contributes.sessionOpen 不合法');
    else {
      const names = (key: string, max: number, check: (name: string) => boolean): string[] => {
        const value = so[key];
        if (value === undefined) return [];
        if (
          !Array.isArray(value) ||
          value.length > max ||
          !value.every((name) => typeof name === 'string' && check(name))
        ) {
          errors.push(`contributes.sessionOpen.${key} 不合法`);
          return [];
        }
        if (new Set(value).size !== value.length)
          errors.push(`contributes.sessionOpen.${key} 有重复项`);
        return [...new Set(value as string[])];
      };
      sessionOpen = {
        tools: names('tools', 50, (name) => agentTools.some((tool) => tool.name === name)),
        mcpServers: names('mcpServers', 50, (name) =>
          mcpServers.some((server) => server.name === name)
        ),
        env: names('env', SESSION_ENV_MAX, isSessionEnvNameAllowed),
      };
    }
  }

  const need = (present: boolean, permission: ExtensionPluginPermission, label: string) => {
    if (present && !permissions.includes(permission))
      errors.push(`${label} 需要权限 ${permission}`);
  };
  need(agentTools.length > 0, 'agent.tool', 'agentTools');
  need(dynamic.tools > 0, 'agent.tool', 'contributes.dynamic.tools');
  need(
    events.some((e) => e.mode === 'observe'),
    'agent.observe',
    'events'
  );
  need(
    events.some((e) => e.mode === 'intercept'),
    'agent.intercept',
    '拦截型 events'
  );
  need(resident, 'process.background', 'resident');
  need(schedules.length > 0, 'process.background', 'schedules');
  need(interop.call.length > 0, 'plugin.call', 'interop.call');
  if (permissions.includes('plugin.call') && interop.call.length === 0)
    errors.push('plugin.call 需要在 interop.call 里列出要调用的插件');
  need(renderer !== undefined, 'ui.slot', 'renderer');
  need(triggers.length > 0, 'ui.slot', 'triggers');
  need(views.length > 0, 'ui.view', 'views');
  need(
    views.some((view) => view.embed !== undefined),
    'ui.embed',
    'views.embed'
  );
  need(fileViewers.length > 0, 'ui.view', 'fileViewers');
  need(contactChannels.length > 0, 'secretary.contact', 'contactChannels');
  need(
    contactChannels.some((channel) => channel.settingsView !== undefined),
    'ui.view',
    'contactChannels.settingsView'
  );
  need(settingsPage !== undefined, 'ui.view', 'settingsPage');
  if (permissions.includes('secretary.contact') && !main)
    errors.push('secretary.contact 需要 main 来收发消息');
  need(sessionBadges.length > 0, 'session.badge', 'sessionBadges');
  if (sessionBadges.length > 0 && !main) errors.push('sessionBadges 需要 main 来更新徽标');
  need(mcpServers.length > 0, 'mcp.server', 'mcpServers');
  need(fs.read.length > 0, 'fs.read', 'fs.read');
  need(fs.write.length > 0, 'fs.write', 'fs.write');
  need(net.domains.length > 0, 'net.fetch', 'net.domains');
  need(mcp.tools.length > 0, 'mcp.call', 'mcp.tools');
  if (permissions.includes('mcp.call') && mcp.tools.length === 0)
    errors.push('mcp.call 需要在 mcp.tools 里列出要调用的工具');
  need(sessionOpen !== undefined, 'session.open', 'contributes.sessionOpen');
  if (permissions.includes('session.open') && contrib.sessionOpen === undefined)
    errors.push('session.open 需要声明 contributes.sessionOpen');
  if (contrib.sessionOpen !== undefined && !main)
    errors.push('contributes.sessionOpen 需要 main 来响应 session_open');
  if (
    !main &&
    (agentTools.length > 0 ||
      commands.length > 0 ||
      triggers.length > 0 ||
      methods.length > 0 ||
      configuration.length > 0 ||
      events.length > 0 ||
      schedules.length > 0 ||
      exportsList.length > 0 ||
      resident ||
      dynamic.tools > 0 ||
      dynamic.commands > 0)
  )
    errors.push('声明了工具、命令、补全来源、方法、配置项、事件、定时或常驻时必须提供 main');

  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    warnings,
    manifest: {
      schemaVersion: 1,
      id: id as string,
      name: (raw.name as string).trim(),
      version: raw.version as string,
      description: typeof raw.description === 'string' ? raw.description : '',
      ...(icon ? { icon } : {}),
      ...(ensoRange ? { ensoRange } : {}),
      ...(main ? { main } : {}),
      ...(renderer ? { renderer } : {}),
      permissions,
      fs,
      net,
      mcp,
      resident,
      env,
      interop,
      contributes: {
        agentTools,
        commands,
        views,
        fileViewers,
        statusItems,
        triggers,
        skills,
        mcpServers,
        workflows,
        methods,
        configuration,
        presets,
        agentTypes,
        events,
        schedules,
        exports: exportsList,
        themes,
        ...(contactChannels.length > 0 ? { contactChannels } : {}),
        ...(settingsPage ? { settingsPage } : {}),
        ...(sessionOpen ? { sessionOpen } : {}),
        ...(sessionBadges.length > 0 ? { sessionBadges } : {}),
        dynamic,
      },
    },
  };
}

/** `workflows/triage.js` → `triage`；非 `.js` 返回空串 */
export function workflowFileId(path: string): string {
  const name = path.slice(path.lastIndexOf('/') + 1);
  return name.endsWith('.js') ? name.slice(0, -3) : '';
}

function parseEventSubscription(raw: unknown): PluginEventSubscription | null {
  if (!isRecord(raw) || !(PLUGIN_EVENTS as readonly unknown[]).includes(raw.event)) return null;
  // session_open 由 contributes.sessionOpen 声明，不走 events
  if (raw.event === 'session_open') return null;
  const event = raw.event as PluginEventName;
  const mode = raw.mode ?? 'observe';
  if (mode !== 'observe' && mode !== 'intercept') return null;
  if (mode === 'intercept' && !isInterceptEvent(event)) return null;
  if (raw.failClosed !== undefined && (typeof raw.failClosed !== 'boolean' || mode !== 'intercept'))
    return null;
  if (
    raw.failClosed === true &&
    (APPEND_ONLY_INTERCEPT_EVENTS as readonly string[]).includes(event)
  )
    return null;
  let tools: string[] | undefined;
  if (raw.tools !== undefined) {
    if (event !== 'tool_call' && event !== 'tool_result') return null;
    if (
      !Array.isArray(raw.tools) ||
      raw.tools.length === 0 ||
      raw.tools.length > 50 ||
      !raw.tools.every((t) => typeof t === 'string' && TOOL_NAME_REF.test(t))
    )
      return null;
    tools = [...new Set(raw.tools as string[])];
  }
  return { event, mode, failClosed: raw.failClosed === true, ...(tools ? { tools } : {}) };
}

function parseConfigField(c: unknown, reasons: string[] = []): PluginConfigContrib | null {
  if (!isRecord(c)) {
    reasons.push('必须是对象');
    return null;
  }
  if (typeof c.key !== 'string') {
    reasons.push('key 必须是字符串');
    return null;
  }
  if (!CONFIG_KEY.test(c.key)) {
    reasons.push('key 必须以字母开头，只含字母数字下划线，最长 32');
    return null;
  }
  if (!isNonEmptyString(c.title, 60)) {
    reasons.push('title 必须是非空字符串，最长 60');
    return null;
  }
  if (c.description !== undefined && !isNonEmptyString(c.description, 500)) {
    reasons.push('description 必须是非空字符串，最长 500');
    return null;
  }
  if (c.secret !== undefined && typeof c.secret !== 'boolean') {
    reasons.push('secret 必须是布尔值');
    return null;
  }
  const type = c.type ?? 'string';
  if (!(PLUGIN_CONFIG_TYPES as readonly unknown[]).includes(type)) {
    reasons.push(`type 只能是 ${PLUGIN_CONFIG_TYPES.join('、')}`);
    return null;
  }
  const secret = c.secret === true;
  if (secret && type !== 'string') {
    reasons.push('secret 只能用在 string 类型上');
    return null;
  }
  if (c.multiline !== undefined && typeof c.multiline !== 'boolean') {
    reasons.push('multiline 必须是布尔值');
    return null;
  }
  const field: PluginConfigContrib = {
    key: c.key,
    title: c.title,
    description: typeof c.description === 'string' ? c.description : '',
    secret,
    type: type as PluginConfigType,
  };
  const has = (k: string) => c[k] !== undefined;
  const only = (...allowed: string[]) => {
    const extra = ['default', 'options', 'min', 'max', 'pathKind', 'multiline'].filter(
      (k) => !allowed.includes(k) && has(k)
    );
    if (extra.length === 0) return true;
    reasons.push(`${String(type)} 类型不支持 ${extra.join('、')}`);
    return false;
  };
  switch (type) {
    case 'string':
      if (!only('default', 'multiline')) return null;
      if (has('default') && !isNonEmptyString(c.default, 4096)) {
        reasons.push('default 必须是非空字符串，最长 4096');
        return null;
      }
      if (has('default')) field.default = c.default as string;
      if (c.multiline === true) field.multiline = true;
      return field;
    case 'number': {
      if (!only('default', 'min', 'max')) return null;
      const finite = (v: unknown) => typeof v === 'number' && Number.isFinite(v);
      if ((has('min') && !finite(c.min)) || (has('max') && !finite(c.max))) {
        reasons.push('min 和 max 必须是有限数字');
        return null;
      }
      if (has('min') && has('max') && (c.min as number) > (c.max as number)) {
        reasons.push('min 不能大于 max');
        return null;
      }
      if (has('default')) {
        if (!finite(c.default)) {
          reasons.push('default 必须是有限数字');
          return null;
        }
        const d = c.default as number;
        if ((has('min') && d < (c.min as number)) || (has('max') && d > (c.max as number))) {
          reasons.push('default 必须落在 min 和 max 之间');
          return null;
        }
        field.default = d;
      }
      if (has('min')) field.min = c.min as number;
      if (has('max')) field.max = c.max as number;
      return field;
    }
    case 'boolean':
      if (!only('default')) return null;
      if (has('default') && typeof c.default !== 'boolean') {
        reasons.push('default 必须是布尔值');
        return null;
      }
      if (has('default')) field.default = c.default as boolean;
      return field;
    case 'enum': {
      if (!only('default', 'options')) return null;
      const options = c.options;
      if (!Array.isArray(options) || options.length === 0 || options.length > 50) {
        reasons.push('options 必须是 1 到 50 项的数组');
        return null;
      }
      if (!options.every((o) => isNonEmptyString(o, 200))) {
        reasons.push('options 每一项都必须是非空字符串，最长 200');
        return null;
      }
      if (new Set(options).size !== options.length) {
        reasons.push('options 不能有重复项');
        return null;
      }
      if (has('default') && !(options as unknown[]).includes(c.default)) {
        reasons.push('default 必须是 options 里的一项');
        return null;
      }
      field.options = options as string[];
      if (has('default')) field.default = c.default as string;
      return field;
    }
    case 'model':
      if (!only('default')) return null;
      if (has('default') && c.default !== 'session' && c.default !== 'title') {
        reasons.push('default 只能是 session 或 title');
        return null;
      }
      if (has('default')) field.default = c.default as string;
      return field;
    default:
      if (!only('pathKind')) return null;
      if (has('pathKind') && c.pathKind !== 'file' && c.pathKind !== 'directory') {
        reasons.push('pathKind 只能是 file 或 directory');
        return null;
      }
      field.pathKind = c.pathKind === 'directory' ? 'directory' : 'file';
      return field;
  }
}
