import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import { pluginToolName } from '@shared/extensionPlugins/toolName';
import { normalizeLocale } from '@shared/i18n';
import { isSecretaryToolAllowed, resolveSecretaryOps } from '@shared/secretary/tools';
import type { SecretaryProfile } from '@shared/types/secretary';
import { createAskTool } from '../../agent/ask';
import { createMemoryTools, type MemoryInvoker } from '../../agent/tools/memory';
import { createSecretaryTools } from '../../agent/tools/secretary';
import { createSilenceTurnTool } from '../../agent/tools/silenceTurn';
import { createSkillReadTool } from '../../agent/tools/skills';
import { buildSecretarySystemPrompt } from '../../main/services/secretary/prompt';
import type { ReplayTool } from './types';

/** 默认秘书在 secretary/，其他成员在 secretary/members/<id>/ */
export function secretaryDir(appData: string, member: string): string {
  return member === 'default'
    ? path.join(appData, 'secretary')
    : path.join(appData, 'secretary', 'members', member);
}

function readJson(file: string): unknown {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function readText(file: string): string {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

/** 与 contact/store.ts hasContactRoutes 同口径的只读判断：不碰 token，不引入 Main 的安全存储 */
export function contactBoundFromFile(file: unknown): boolean {
  if (!file || typeof file !== 'object') return false;
  const record = file as Record<string, unknown>;
  if (record.chat) return true;
  const routes = Array.isArray(record.telegramRoutes) ? record.telegramRoutes.length : 0;
  const groups = Array.isArray(record.telegramGroups) ? record.telegramGroups.length : 0;
  return record.ownerId !== undefined && routes + groups > 0;
}

function asTool(definition: ToolDefinition): ReplayTool {
  return {
    name: definition.name,
    description: definition.description,
    parameters: definition.parameters as unknown,
  };
}

/** 模型只看 schema，不会执行；回放的执行走录制与桩 */
const NO_INVOKER = {} as MemoryInvoker<never>;

const WEB_TOOLS: ReplayTool[] = [
  {
    name: 'web_search',
    description: 'Search the web and return result titles, URLs and snippets.',
    parameters: {
      type: 'object',
      properties: { query: { type: 'string' } },
      required: ['query'],
    },
  },
  {
    name: 'web_fetch',
    description: 'Fetch a web page and return its readable text.',
    parameters: {
      type: 'object',
      properties: { url: { type: 'string' } },
      required: ['url'],
    },
  },
];

/** 插件工具 plugin_<id>__<tool> 与秘书自造工具 my_<slug>：名字由 Main 在 spawn 时下发，录制里能看到 */
export function isExtraToolName(name: string): boolean {
  return /^plugin_[\w.-]+__[\w-]+$/u.test(name) || /^my_[a-z0-9_]+$/u.test(name);
}

export interface PluginToolInfo {
  tool: ReplayTool;
  readOnly: boolean;
}

/**
 * 本机已安装插件清单里的 agentTools（extension-plugins/packages/<id>/<版本目录>/enso-plugin.json，
 * 同一插件多个版本目录取最新修改的）：给录制里出现的插件工具真实 schema 与 readOnly 声明。
 * 单个清单读不了就跳过。
 */
export function readPluginTools(appData: string): Map<string, PluginToolInfo> {
  const out = new Map<string, PluginToolInfo>();
  const root = path.join(appData, 'extension-plugins', 'packages');
  let ids: string[] = [];
  try {
    ids = readdirSync(root);
  } catch {
    return out;
  }
  for (const id of ids) {
    let manifests: { file: string; mtime: number }[] = [];
    try {
      manifests = readdirSync(path.join(root, id))
        .map((version) => path.join(root, id, version, 'enso-plugin.json'))
        .filter((file) => existsSync(file))
        .map((file) => ({ file, mtime: statSync(file).mtimeMs }))
        .sort((a, b) => b.mtime - a.mtime);
    } catch {
      continue;
    }
    const manifest = manifests[0] ? readJson(manifests[0].file) : null;
    const record = manifest as {
      id?: unknown;
      contributes?: { agentTools?: unknown };
    } | null;
    const pluginId = typeof record?.id === 'string' ? record.id : id;
    const tools = Array.isArray(record?.contributes?.agentTools)
      ? record.contributes.agentTools
      : [];
    for (const raw of tools) {
      const tool = raw as {
        name?: unknown;
        description?: unknown;
        parameters?: unknown;
        readOnly?: unknown;
      };
      if (typeof tool.name !== 'string') continue;
      const name = pluginToolName(pluginId, tool.name);
      out.set(name, {
        tool: {
          name,
          description: typeof tool.description === 'string' ? tool.description : name,
          parameters: tool.parameters ?? { type: 'object', properties: {} },
        },
        readOnly: tool.readOnly === true,
      });
    }
  }
  return out;
}

/** 录制里出现、但不在秘书白名单里的插件/自造工具：按名字生成占位 schema */
export function placeholderTool(name: string): ReplayTool {
  return {
    name,
    description: `Plugin tool ${name} (replay placeholder schema; arguments are passed through).`,
    parameters: { type: 'object', properties: {}, additionalProperties: true },
  };
}

export interface MemberEnv {
  member: string;
  system: string;
  tools: ReplayTool[];
  /** 插件清单声明 readOnly 的工具 */
  readOnlyTools: ReadonlySet<string>;
}

export function readProfile(dir: string): SecretaryProfile | null {
  const value = readJson(path.join(dir, 'profile.json'));
  return value && typeof value === 'object' ? (value as SecretaryProfile) : null;
}

/**
 * 成员的系统提示与工具表，按 Main（ipc/agent.ts secretarySystemPrompt / spawn）同样的输入现算：
 * 档案、人设、联系方式是否绑定、同事、界面语言、上下文分代（成员目录里有 generation.json 视为开启）。
 */
export function buildMemberEnv(input: {
  appData: string;
  member: string;
  members: readonly string[];
  recordedToolNames: Iterable<string>;
  pluginTools?: ReadonlyMap<string, PluginToolInfo>;
}): MemberEnv {
  const dir = secretaryDir(input.appData, input.member);
  const profile = readProfile(dir);
  const settings = readJson(path.join(input.appData, 'settings.json')) as {
    language?: unknown;
  } | null;
  const language = typeof settings?.language === 'string' ? settings.language : undefined;
  const colleagues = input.members
    .filter((other) => other !== input.member)
    .map((other) => ({
      id: other,
      name: readProfile(secretaryDir(input.appData, other))?.name ?? other,
    }));
  const contactBound = contactBoundFromFile(readJson(path.join(dir, 'contact.json')));
  const contextGenerations = existsSync(path.join(dir, 'generation.json'));
  const system = buildSecretarySystemPrompt({
    profile,
    persona: readText(path.join(dir, 'persona.md')),
    uiLanguage: normalizeLocale(language ?? 'zh'),
    contactBound,
    ...(colleagues.length > 0 ? { colleagues } : {}),
    ...(contextGenerations ? { contextGenerations: true } : {}),
  });
  const ops = resolveSecretaryOps({
    hasColleagues: colleagues.length > 0,
    contactBound,
    historySearchAvailable: contextGenerations,
  });
  const tools: ReplayTool[] = [
    ...createSecretaryTools(NO_INVOKER as never, ops).map(asTool),
    asTool(createSilenceTurnTool()),
    asTool(createAskTool({} as never, { secretary: true })),
    asTool(createSkillReadTool(() => [])),
    ...createMemoryTools(NO_INVOKER as never, { secretary: true }).map(asTool),
    ...WEB_TOOLS,
  ];
  const known = new Set(tools.map((tool) => tool.name));
  const readOnlyTools = new Set<string>();
  for (const name of [...new Set(input.recordedToolNames)].sort()) {
    if (known.has(name)) continue;
    // 白名单里的工具已经在上面；被裁剪掉的秘书 op 与历史上的其他内置工具不补回（当前代码下模型看不到）
    if (isSecretaryToolAllowed(name) || !isExtraToolName(name)) continue;
    const plugin = input.pluginTools?.get(name);
    tools.push(plugin?.tool ?? placeholderTool(name));
    if (plugin?.readOnly) readOnlyTools.add(name);
    known.add(name);
  }
  return { member: input.member, system, tools, readOnlyTools };
}
