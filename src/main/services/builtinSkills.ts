import { chmodSync, existsSync, readFileSync, readlinkSync } from 'node:fs';
import path from 'node:path';
import { app, resourcesPath } from '@platform';
import {
  activeBuiltinSkills,
  type BuiltinSkillDefinition,
  ENSO_CONFIG_SKILL_ID,
  ENSO_PLUGIN_SKILL_ID,
  findBuiltinSkill,
  isBuiltinSkillId,
  visibleBuiltinSkills,
} from '@shared/builtinSkills';
import { ENSO_COMMAND_TARGET } from '@shared/shellIntegration';
import type { SkillEntry } from '@shared/types';
import ensoCliSource from '../../../scripts/enso-cli.mjs?raw';
// 类型声明文本随 main 产物内联：electron-builder 默认丢弃 **/*.d.ts（asar 里没有这份文件），
// 运行时再去 appRoot 读会给整份 enso-plugin 技能带来一个装不上就消失的依赖。
import ensoPluginTypes from '../../../types/enso-plugin.d.ts?raw';
import { writeAtomic } from './bots/files';
import ensoPluginSkillTemplate from './enso-plugin.skill.md?raw';

const BUILTIN_SKILLS_DIR = 'builtin-skills';
const SKILL_FILE = 'SKILL.md';
const CLI_RELATIVE_PATH = path.join('scripts', 'enso-cli.mjs');
const PLUGIN_AUTHOR_REL = 'plugin-author.mjs';
const PLUGIN_AUTHOR_BUNDLE = path.join('out', 'plugin-author', 'plugin-author.mjs');
const PLUGIN_TYPES_REL = path.join('types', 'enso-plugin.d.ts');

function defaultUserDataDir(): string {
  return app.getPath('userData');
}

function skillRootDir(userDataDir: string, name: string): string {
  return path.join(userDataDir, BUILTIN_SKILLS_DIR, name);
}

function writeIfChanged(filePath: string, content: string, executable = false): void {
  const existing = existsSync(filePath) ? readFileSync(filePath, 'utf8') : null;
  if (existing !== content) {
    writeAtomic(filePath, content);
    if (executable && process.platform !== 'win32') {
      try {
        chmodSync(filePath, 0o755);
      } catch {
        // 忽略权限设置失败；调用方用 enso 或打包运行时执行，不依赖脚本可执行位
      }
    }
  }
}

export function ensoCliCommand(
  scriptPath: string,
  env: { link: string; shim: string; execPath: string } = {
    link: ENSO_COMMAND_TARGET,
    shim: path.join(resourcesPath, 'bin', 'enso'),
    execPath: process.execPath,
  }
): string {
  let linked: string | null = null;
  try {
    linked = readlinkSync(env.link);
  } catch {
    linked = null;
  }
  if (linked === env.shim) return 'enso';
  return `ELECTRON_RUN_AS_NODE=1 ${JSON.stringify(env.execPath)} ${JSON.stringify(scriptPath)}`;
}

function renderEnsoConfigSkill(skill: BuiltinSkillDefinition, cli: string): string {
  const runtimeNote = cli.startsWith('ELECTRON_RUN_AS_NODE=1 ')
    ? "\nThe `ELECTRON_RUN_AS_NODE=1` prefix runs EnsoCode's bundled runtime as Node and must be kept."
    : '';
  return `---
name: ${skill.name}
description: ${skill.description}
---

# Programmatic EnsoCode Configuration

Use this skill whenever the user asks to inspect, change, or automate live EnsoCode settings, or to manage loopback (127.0.0.1) HTTP POST / WebSocket local trigger channels for a secretary.

## Bundled CLI

Run the EnsoCode CLI below (it connects to this running EnsoCode instance via its local socket and \`cli-token\`). It needs no system Node.js.${runtimeNote}

\`\`\`bash
${cli} config help --json
\`\`\`

If you need to target another EnsoCode instance, pass \`--data-dir <dir>\` (or set \`ENSO_USER_DATA_DIR\`) or \`--dev\`.
Never edit \`settings.json\` directly while EnsoCode is running — Main holds the authoritative copy in memory and will overwrite direct file edits.

## Recommended Workflow

1. **Discover keys and rules first**:
   - Run \`${cli} config help --json\` (or \`config schema\`) to inspect every live setting path, JSON type, \`writable\`, \`requiresRestart\`, and \`secret\` flag.
   - Or inspect a specific subtree with \`${cli} config list [prefix]\` and \`${cli} config get <key>\`.
2. **Apply live changes**:
   - Run \`${cli} config set <key> <value>\`.
   - \`<value>\` is parsed as JSON (\`true\`, \`15\`, \`{"providerId":"...","modelId":"..."}\`), falling back to a plain string when JSON parsing fails.
   - Key format: \`<field>[.<subkey>...]\`. Array segments match element \`id\` first, then numeric index (e.g. \`providers.<id>.autoFetchModels\`, \`mcpServers.<id>.callTimeoutSec\`, \`skills.<id>.enabled\`).
   - All commands return JSON (\`{"ok":true,...}\` on success, \`{"ok":false,"error":"..."}\` with non-zero exit code on failure).
3. **Verify the result**:
   - Check the returned JSON and confirm the live value with \`config get <key>\` when needed.
   - Use \`${cli} config reload\` only if the user explicitly asks to reload \`settings.json\` from disk.

## Safety Boundaries (Enforced by Main)

Do not attempt to bypass these restrictions; if the user wants to change a restricted setting, tell them to update it in EnsoCode Settings:

- **Secrets & credentials** (\`apiKey\`, \`secret\`, \`password\`, \`credential\`, \`authorization\`, \`cookie\`, \`*token\`, \`env\`): hidden as \`***\` on read, rejected on write.
- **File paths & executables** (\`worktreeRoot\`, \`backgroundImagePath\`, \`backgroundFolderPath\`, \`terminalShell\`, \`windowsLocalShell\`, \`fileOpenRules\`, \`contextMenuOpen\`, \`agy\`, and any \`path\`/\`dir\`/\`root\`/\`cwd\`/\`command\`/\`args\` key): readable, rejected on write.
- **Provider endpoints** (\`providers.<id>.api\`, \`baseUrl\`, \`headers\`, \`proxy\`): readable (redacted), rejected on write.
- **Skill / instruction installation** (adding, removing, or replacing \`skills\` / \`instructions\` arrays): rejected; leaf fields like \`skills.<id>.enabled\` remain writable.
- **Project authority records** (\`projects\`, \`projectGroups\`): neither readable nor writable.
- **Startup-only updater fields** (\`autoUpdate\`, \`autoRestartForUpdate\`, \`updateChannel\`): \`set\` returns \`requiresRestart: true\` without writing.

## Local Secretary Triggers (\`trigger\`)

Manage loopback-only (\`127.0.0.1\`) HTTP POST and WebSocket trigger channels that wake a secretary:

\`\`\`bash
${cli} trigger help
${cli} trigger list [--secretary <id|name>]
${cli} trigger create --name "<label>" [--secretary <id|name>] [--instruction "<rule>"] [--coalesce-ms 3000]
${cli} trigger update <triggerId> [--secretary <id|name>] [--enabled true|false] [--name "<label>"] [--instruction "<rule>"] [--coalesce-ms <ms>]
${cli} trigger rotate-token <triggerId> [--secretary <id|name>]
${cli} trigger remove <triggerId> [--secretary <id|name>]
${cli} trigger port <1024-65535|0>
${cli} trigger test <triggerId> [--secretary <id|name>] [--text "ping"]
\`\`\`

- Omit \`--secretary\` when only one secretary exists; otherwise pass its id or name.
- \`trigger create\` and \`trigger rotate-token\` return a one-time Bearer token — handle it carefully and never log or transmit it externally unless the user asked.
`;
}

interface BuiltinSkillFile {
  relPath: string;
  content: string;
  executable?: boolean;
}

function readBundled(relPath: string): string {
  return readFileSync(path.join(app.getAppPath(), relPath), 'utf8');
}

function pluginAuthorCommand(scriptPath: string): string {
  return `ELECTRON_RUN_AS_NODE=1 ${JSON.stringify(process.execPath)} ${JSON.stringify(scriptPath)}`;
}

function renderEnsoPluginSkill(skill: BuiltinSkillDefinition, cli: string): string {
  return ensoPluginSkillTemplate
    .replaceAll('{{NAME}}', skill.name)
    .replaceAll('{{DESCRIPTION}}', skill.description)
    .replaceAll('{{CLI}}', cli);
}

const BUILTIN_SKILL_FILES: Record<
  string,
  (skill: BuiltinSkillDefinition, skillDir: string) => BuiltinSkillFile[]
> = {
  [ENSO_CONFIG_SKILL_ID](skill, skillDir) {
    const scriptPath = path.join(skillDir, CLI_RELATIVE_PATH);
    return [
      { relPath: CLI_RELATIVE_PATH, content: ensoCliSource, executable: true },
      { relPath: SKILL_FILE, content: renderEnsoConfigSkill(skill, ensoCliCommand(scriptPath)) },
    ];
  },
  [ENSO_PLUGIN_SKILL_ID](skill, skillDir) {
    const scriptPath = path.join(skillDir, PLUGIN_AUTHOR_REL);
    return [
      {
        relPath: PLUGIN_AUTHOR_REL,
        content: readBundled(PLUGIN_AUTHOR_BUNDLE),
        executable: true,
      },
      { relPath: PLUGIN_TYPES_REL, content: ensoPluginTypes },
      {
        relPath: SKILL_FILE,
        content: renderEnsoPluginSkill(skill, pluginAuthorCommand(scriptPath)),
      },
    ];
  },
};

/**
 * 将指定内置 skill 惰性物化到 `<userData>/builtin-skills/<name>/`，返回目录路径。
 */
export function materializeBuiltinSkill(
  id: string,
  userDataDir: string = defaultUserDataDir()
): string | null {
  const skill = findBuiltinSkill(id);
  if (!skill) return null;
  const skillDir = skillRootDir(userDataDir, skill.name);
  try {
    const filesFor = BUILTIN_SKILL_FILES[skill.id];
    if (!filesFor) return null;
    for (const file of filesFor(skill, skillDir)) {
      writeIfChanged(path.join(skillDir, file.relPath), file.content, file.executable === true);
    }
    return skillDir;
  } catch (error) {
    console.warn(`[builtin-skills] failed to materialize ${skill.id}:`, error);
    return null;
  }
}

export function resolveBuiltinSkillEntry(
  id: string,
  userDataDir: string = defaultUserDataDir()
): SkillEntry | null {
  if (!isBuiltinSkillId(id)) return null;
  const skill = findBuiltinSkill(id);
  if (!skill) return null;
  const skillDir = materializeBuiltinSkill(skill.id, userDataDir);
  if (!skillDir) return null;
  return {
    id: skill.id,
    name: skill.name,
    description: skill.description,
    path: skillDir,
    source: 'Built-in',
    enabled: true,
  };
}

function readDisabledBuiltinSkillIds(state: Record<string, unknown> | null | undefined): string[] {
  const raw = state?.disabledBuiltinSkills;
  if (!Array.isArray(raw)) return [];
  return raw.filter((item): item is string => isBuiltinSkillId(item));
}

function readUserSkillNames(state: Record<string, unknown> | null | undefined): string[] {
  const raw = state?.skills;
  if (!Array.isArray(raw)) return [];
  const names: string[] = [];
  for (const item of raw) {
    if (item && typeof item === 'object' && typeof (item as { name?: unknown }).name === 'string') {
      names.push((item as { name: string }).name);
    }
  }
  return names;
}

/**
 * 返回当前会话应挂载的内置 skill 目录列表：
 * - 缺省：挂载所有未停用且未被用户同名 skill 覆盖的内置 skill（默认预设与自定义预设、
 *   指定类型子代理同口径；预设不圈定内置 skill，停用开关是关掉它的唯一方式）
 * - pickedIds：只挂载其中的内置 skill（Bot 按成员档案勾选圈定）
 */
export function enabledBuiltinSkillPaths(
  state: Record<string, unknown> | null | undefined,
  pickedIds?: readonly string[],
  userDataDir: string = defaultUserDataDir()
): string[] {
  const targetIds = pickedIds
    ? pickedIds.filter((id) => isBuiltinSkillId(id))
    : activeBuiltinSkills(readDisabledBuiltinSkillIds(state), readUserSkillNames(state)).map(
        (skill) => skill.id
      );

  const dirs: string[] = [];
  for (const id of targetIds) {
    const dir = materializeBuiltinSkill(id, userDataDir);
    if (dir) dirs.push(dir);
  }
  return dirs;
}

/**
 * 返回未被用户同名 skill 覆盖的内置 skill 条目（供秘书全局 skill 列表与占用统计使用）。
 */
export function visibleBuiltinSkillEntries(
  userSkillNames: Iterable<string>,
  userDataDir: string = defaultUserDataDir()
): SkillEntry[] {
  const entries: SkillEntry[] = [];
  for (const skill of visibleBuiltinSkills(userSkillNames)) {
    const entry = resolveBuiltinSkillEntry(skill.id, userDataDir);
    if (entry) entries.push(entry);
  }
  return entries;
}
