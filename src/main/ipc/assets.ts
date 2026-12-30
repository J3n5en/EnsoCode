import path from 'node:path';
import { ipcMain, shell } from '@platform';
import { fetchPresetImport } from '@shared/presetImport';
import type { InstructionEntry, McpServerEntry, SkillEntry } from '@shared/types';
import { IPC_CHANNELS } from '@shared/types/ipc';
import { projectTrustedCode } from '@shared/types/project';
import {
  deleteCustomWorkflowPreset,
  listBuiltinWorkflowPresets,
  listCustomWorkflowPresets,
  listWorkflowPresets,
  parseWorkflowPresetDraft,
  readCustomWorkflowPreset,
  saveCustomWorkflowPreset,
  workflowPresetRoots,
} from '../../agent/workflowPresets';
import {
  agentDataDir,
  customWorkflowPresetDir,
  menuPluginSkillPaths,
  menuPluginWorkflowPaths,
  readSettingsState,
} from '../services/agentHost';
import {
  instructionReader,
  occupancyForBuiltinTools,
  occupancyForInstructions,
  occupancyForMcp,
  occupancyForSkills,
  parseOccupancyIds,
} from '../services/assetOccupancy';
import { collectAssetImport, scanLocalAssets } from '../services/assetScan';
import { resolveLocalCwdForBrowser } from '../services/browserFileRoot';
import { resolveBuiltinSkillEntry, visibleBuiltinSkillEntries } from '../services/builtinSkills';
import {
  deleteInstruction,
  readInstruction,
  readRegisteredInstruction,
  writeInstruction,
  writeInstructionSource,
} from '../services/instructionStore';
import { listMcpOccupancyTools } from '../services/mcpOccupancy';
import { getMcpToolCatalog } from '../services/mcpToolCatalog';
import { readSkillConfig, writeSkillConfig } from '../services/skillConfigStore';
import {
  readSkillDocument,
  resolveSkillFile,
  SKILL_DOCUMENT_FILE,
} from '../services/skillDocument';
import { readSystemPrompt, writeSystemPrompt } from '../services/systemPromptStore';
import { readSettings } from './settings';

function settingsState(): Record<string, unknown> {
  const packed = readSettings()?.['enso-settings'];
  if (!packed || typeof packed !== 'object') return {};
  const state = (packed as { state?: unknown }).state;
  return state && typeof state === 'object' && !Array.isArray(state)
    ? (state as Record<string, unknown>)
    : {};
}

function asSkills(value: unknown): SkillEntry[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (entry): entry is SkillEntry =>
      Boolean(entry) &&
      typeof entry === 'object' &&
      typeof (entry as SkillEntry).id === 'string' &&
      typeof (entry as SkillEntry).path === 'string'
  );
}

function asMcp(value: unknown): McpServerEntry[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (entry): entry is McpServerEntry =>
      Boolean(entry) &&
      typeof entry === 'object' &&
      typeof (entry as McpServerEntry).id === 'string' &&
      typeof (entry as McpServerEntry).name === 'string'
  );
}

/**
 * 按 id 取技能条目：设置里登记的用户技能优先，其次是内置技能。
 * 渲染层只传 id，读取位置全部由这里推导。
 */
function skillEntryById(id: unknown): SkillEntry | null {
  if (typeof id !== 'string' || !id) return null;
  const own = asSkills(settingsState().skills).find((skill) => skill.id === id);
  return own ?? resolveBuiltinSkillEntry(id);
}

function asInstructions(value: unknown): InstructionEntry[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (entry): entry is InstructionEntry =>
      Boolean(entry) &&
      typeof entry === 'object' &&
      typeof (entry as InstructionEntry).id === 'string'
  );
}

export function registerAssetHandlers(): void {
  ipcMain.handle(IPC_CHANNELS.ASSETS_SCAN_LOCAL, () => scanLocalAssets());

  ipcMain.handle(
    IPC_CHANNELS.ASSETS_COLLECT_IMPORT,
    (_event, scanId: unknown, candidateIds: unknown) => {
      if (typeof scanId !== 'string' || !Array.isArray(candidateIds)) return [];
      return collectAssetImport(
        scanId,
        candidateIds.filter((id): id is string => typeof id === 'string')
      );
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.ASSETS_LIST_PROJECT_SKILLS,
    async (_event, cwd: unknown, presetId: unknown) => {
      const { listProjectSkills, listSkillsAt } = await import('../services/assetScan/menuSkills');
      const agentDir = path.join(agentDataDir(), 'pi-agent');
      // 插件 skill 只在 spawn 时进会话命令；新对话发送前按所选预设预览，与 spawn 同口径
      const plugin = listSkillsAt(
        menuPluginSkillPaths(typeof presetId === 'string' && presetId ? presetId : undefined),
        agentDir
      );
      if (typeof cwd !== 'string' || !cwd) return plugin;
      // 与 spawn 同一来源读开关、agentDir 与项目信任：菜单预览与实际注入的 skill 集合保持一致
      const state = readSettingsState();
      const projects: unknown[] = Array.isArray(state?.projects) ? state.projects : [];
      const project = projects.find(
        (entry): entry is { id: string } =>
          Boolean(entry) &&
          typeof entry === 'object' &&
          (entry as { path?: unknown }).path === cwd &&
          typeof (entry as { id?: unknown }).id === 'string'
      );
      return listProjectSkills(cwd, {
        agentDir,
        trustedProjectCode: projectTrustedCode(projects, project?.id),
        includeHarness: state?.loadHarnessAssets === true,
      })
        .catch((error: unknown) => {
          console.error('[assets] list project skills failed:', error);
          return [];
        })
        .then((local) => [...plugin, ...local]);
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.ASSETS_LIST_WORKFLOW_PRESETS,
    (_event, conversationId: unknown, presetId: unknown) => {
      if (typeof conversationId !== 'string' || !conversationId) return [];
      // 与 worker 执行同口径：本地会话含项目根（worktree 感知），远程只列设置、全局、插件与内置
      const cwd = resolveLocalCwdForBrowser(conversationId) ?? undefined;
      const pluginFiles = menuPluginWorkflowPaths(
        typeof presetId === 'string' && presetId ? presetId : undefined
      );
      // 禁用的内置预设由侧边栏按设置即时过滤，worker 执行时再拦
      return listWorkflowPresets(
        workflowPresetRoots(cwd, { customDir: customWorkflowPresetDir(), pluginFiles })
      );
    }
  );

  // 设置页：自定义 + 全部内置（含已禁用，开关状态在渲染侧设置里）
  ipcMain.handle(IPC_CHANNELS.WORKFLOW_PRESETS_LIST, () => [
    ...listCustomWorkflowPresets(customWorkflowPresetDir()),
    ...listBuiltinWorkflowPresets(),
  ]);

  ipcMain.handle(IPC_CHANNELS.WORKFLOW_PRESETS_READ, (_event, id: unknown) =>
    typeof id === 'string' ? readCustomWorkflowPreset(customWorkflowPresetDir(), id) : null
  );

  ipcMain.handle(IPC_CHANNELS.WORKFLOW_PRESETS_SAVE, (_event, draft: unknown, id: unknown) => {
    const parsed = parseWorkflowPresetDraft(draft);
    if (!parsed || (id !== undefined && typeof id !== 'string')) {
      return { ok: false, error: 'Invalid workflow preset' };
    }
    return saveCustomWorkflowPreset(customWorkflowPresetDir(), parsed, id);
  });

  ipcMain.handle(IPC_CHANNELS.WORKFLOW_PRESETS_DELETE, (_event, id: unknown) =>
    typeof id === 'string' ? deleteCustomWorkflowPreset(customWorkflowPresetDir(), id) : false
  );

  ipcMain.handle(IPC_CHANNELS.ASSETS_SKILL_OCCUPANCY, (_event, ids: unknown) => {
    const userSkills = asSkills(settingsState().skills);
    const allSkills = [
      ...userSkills,
      ...visibleBuiltinSkillEntries(userSkills.map((skill) => skill.name)),
    ];
    return occupancyForSkills(parseOccupancyIds(ids), allSkills, (dir) =>
      readSkillConfig(dir, agentDataDir())
    );
  });

  // 设置 → Skills 右键菜单：正文与路径都按登记的技能条目推导，renderer 不传路径
  ipcMain.handle(IPC_CHANNELS.ASSETS_SKILL_READ, (_event, id: unknown) => {
    const entry = skillEntryById(id);
    return entry ? readSkillDocument(entry.path) : { ok: false, error: 'not-found' };
  });

  ipcMain.handle(IPC_CHANNELS.ASSETS_SKILL_CONFIG_READ, (_event, id: unknown) => {
    const entry = skillEntryById(id);
    if (!entry) return { ok: false, error: 'not-found' };
    return { ok: true, content: readSkillConfig(entry.path, agentDataDir()) ?? '' };
  });

  ipcMain.handle(
    IPC_CHANNELS.ASSETS_SKILL_CONFIG_WRITE,
    (_event, id: unknown, content: unknown) => {
      const entry = skillEntryById(id);
      if (!entry) return { ok: false, error: 'not-found' };
      if (typeof content !== 'string') return { ok: false, error: 'invalid-content' };
      return writeSkillConfig(entry.path, content, agentDataDir());
    }
  );

  // rel 只在技能目录内取值：SKILL.md 本身，或与其同层之外的一层文件
  ipcMain.handle(IPC_CHANNELS.ASSETS_SKILL_REVEAL, (_event, id: unknown, rel: unknown) => {
    const entry = skillEntryById(id);
    if (!entry) return { ok: false, error: 'not-found' };
    const target = resolveSkillFile(entry.path, rel === undefined ? SKILL_DOCUMENT_FILE : rel);
    if (!target.ok) return target;
    // 定位登记的路径（与「复制路径」一致）；越界判定已在 resolveSkillFile 里按词法与真实路径各做一次
    shell.showItemInFolder(target.filePath);
    return { ok: true };
  });

  ipcMain.handle(IPC_CHANNELS.ASSETS_INSTRUCTION_OCCUPANCY, (_event, ids: unknown) =>
    occupancyForInstructions(
      parseOccupancyIds(ids),
      instructionReader(asInstructions(settingsState().instructions), readInstruction)
    )
  );

  ipcMain.handle(IPC_CHANNELS.ASSETS_MCP_OCCUPANCY, (_event, ids: unknown) => {
    const servers = asMcp(settingsState().mcpServers);
    getMcpToolCatalog().retain(servers.map((server) => server.id));
    return occupancyForMcp(parseOccupancyIds(ids), servers, listMcpOccupancyTools);
  });

  ipcMain.handle(IPC_CHANNELS.ASSETS_BUILTIN_TOOL_OCCUPANCY, async () => {
    const { snapshotBuiltinOccupancyTools } = await import('../../agent/builtinOccupancy');
    return occupancyForBuiltinTools(snapshotBuiltinOccupancyTools());
  });

  // 只收 id：读取位置由 Main 按登记条目推导，旧调用方多传的 local / sourcePath 不再采信
  ipcMain.handle(IPC_CHANNELS.INSTRUCTIONS_READ, (_event, id: unknown) => {
    if (typeof id !== 'string') return { ok: false, content: '', error: 'Invalid id' };
    return readRegisteredInstruction(id);
  });

  ipcMain.handle(IPC_CHANNELS.INSTRUCTIONS_WRITE, (_event, id: unknown, content: unknown) => {
    if (typeof id !== 'string' || typeof content !== 'string') return { ok: false, bytes: 0 };
    return writeInstruction(id, content);
  });

  ipcMain.handle(
    IPC_CHANNELS.INSTRUCTIONS_WRITE_SOURCE,
    (_event, id: unknown, sourcePath: unknown, content: unknown) => {
      if (typeof id !== 'string' || typeof sourcePath !== 'string' || typeof content !== 'string') {
        return { ok: false, bytes: 0, error: 'Invalid arguments' };
      }
      return writeInstructionSource(id, sourcePath, content);
    }
  );

  ipcMain.handle(IPC_CHANNELS.INSTRUCTIONS_DELETE, (_event, id: unknown) => {
    if (typeof id === 'string') deleteInstruction(id);
  });

  ipcMain.handle(IPC_CHANNELS.PRESETS_SYSTEM_PROMPT_READ, (_event, id: unknown) => {
    if (id !== undefined && typeof id !== 'string') {
      return { ok: false, content: '', error: 'Invalid id' };
    }
    return readSystemPrompt(id);
  });

  ipcMain.handle(
    IPC_CHANNELS.PRESETS_SYSTEM_PROMPT_WRITE,
    (_event, id: unknown, content: unknown) => {
      if (typeof id !== 'string' || typeof content !== 'string') {
        return { ok: false, error: 'Invalid arguments' };
      }
      return writeSystemPrompt(id, content);
    }
  );

  ipcMain.handle(IPC_CHANNELS.PRESETS_FETCH_IMPORT, (_event, url: unknown) =>
    fetchPresetImport(url)
  );
}
