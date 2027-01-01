import { type AccentColor, resolveAccentColor } from '@shared/accentColor';
import { normalizeAutoCollapseOldTurnsHours } from '@shared/autoCollapseOldTurns';
import { normalizeChatTypography } from '@shared/chatTypography';
import { resolveCompactStrategy } from '@shared/compactStrategy';
import { normalizeContextMenuOpen, normalizeFileOpenRules } from '@shared/fileOpening';
import { extractModelOverrides, referencedModelIds } from '@shared/modelDirectory';
import { normalizePastedTextFileMinChars } from '@shared/pastedText';
import { normalizePureModeKeepTurns } from '@shared/pureMode';
import { STATUS_LINE_PRESETS, STATUS_LINE_SEGMENT_IDS } from '@shared/statusLine';
import { DEFAULT_THEME_KEY } from '@shared/theme/builtinThemes';
import { parseThemeKey } from '@shared/theme/themeKey';
import { normalizeTurnCollapseRetentionDays } from '@shared/turnCollapseRetention';
import type { EditMode, ModelEntry } from '@shared/types';
import {
  addComputerDefaultOff,
  COMPUTER_DEFAULT_OFF_SETTINGS_VERSION,
  effectiveSubagentAllowedModes,
} from '@shared/types/builtinTools';
import { resolveEditMode } from '@shared/types/editMode';
import { resolveNativeLiquidGlass, resolveUiStyle } from '@shared/uiStyle';
import { resolveAutoRestartMode } from '@shared/updater/idleRestart';
import { normalizeExaApiKey, parseWebSearchChain } from '@shared/webSearchChain';
import { normalizeWincExecutablePath } from '@shared/winc';

/**
 * 持久化数据的版本迁移。
 *
 * 为什么用 zustand persist 的 `migrate` 而不是 `onRehydrateStorage`：
 * `migrate` 只在持久版本落后时跑一次，结果随下一次落盘写回磁盘，旧字段就此消失
 * （persist 紧随 migrate 的那次回写发生在水合闸门打开前，会被 storage.ts 丢弃；
 * 因此 migrate 必须幂等，落盘前每次启动都会重跑一遍）；
 * `onRehydrateStorage` 每次 rehydrate（含多窗口同步广播）都会执行，且不触发回写，
 * 等于把一次性的形状迁移变成永久的读侧补丁。
 */

/** 当前持久化数据版本；改数据形状时 +1 并在 `migrateSettings` 里加一段 */
export const SETTINGS_VERSION = 20;

/** 已移除的语音输入字段：旧 settings.json 里还有就忽略，不进 store */
const REMOVED_VOICE_FIELDS = [
  'voiceInputEnabled',
  'voiceInputDevice',
  'voiceModel',
  'voiceCorrectionEnabled',
  'voiceCorrectionModel',
  'voiceCorrectionRemoteModel',
  'voiceVocabulary',
  'voiceGeminiApiKey',
];

/** 提醒条显示开关：只认布尔，落盘被改成字符串等坏值时按默认（开）处理 */
export function normalizeReminderBarVisible(value: unknown): boolean {
  return typeof value === 'boolean' ? value : true;
}

export function mergeSettingsState<T extends { editMode: EditMode; accentColor: AccentColor }>(
  persisted: unknown,
  current: T
): T {
  if (!persisted || typeof persisted !== 'object' || Array.isArray(persisted)) return current;
  const source = persisted as Record<string, unknown>;
  // plugins：已移除的 Claude Code 插件条目，旧设置残留时丢弃
  const { hashlineEditEnabled, bashInterceptEnabled, plugins, ...rest } = source;
  for (const key of REMOVED_VOICE_FIELDS) delete rest[key];
  const editMode =
    'editMode' in source || 'hashlineEditEnabled' in source
      ? resolveEditMode(source.editMode, hashlineEditEnabled)
      : current.editMode;
  // 外部手改 settings.json 可能写进未知强调色，非法值落回默认
  const accentColor =
    'accentColor' in source ? resolveAccentColor(source.accentColor) : current.accentColor;
  const theme =
    'themeId' in source ? { themeId: parseThemeKey(source.themeId) ?? DEFAULT_THEME_KEY } : {};
  const uiStyle = 'uiStyle' in source ? { uiStyle: resolveUiStyle(source.uiStyle) } : {};
  const nativeLiquidGlass =
    'nativeLiquidGlass' in source
      ? { nativeLiquidGlass: resolveNativeLiquidGlass(source.nativeLiquidGlass) }
      : {};
  const search =
    'webSearchChain' in source
      ? { webSearchChain: parseWebSearchChain(source.webSearchChain) }
      : {};
  const exaApiKey =
    'exaApiKey' in source ? { exaApiKey: normalizeExaApiKey(source.exaApiKey) } : {};
  void bashInterceptEnabled;
  void plugins;
  const fileOpening =
    'fileOpenRules' in source || 'fileOpenRules' in current
      ? { fileOpenRules: normalizeFileOpenRules(source.fileOpenRules) }
      : {};
  const contextMenuOpening =
    'contextMenuOpen' in source || 'contextMenuOpen' in current
      ? { contextMenuOpen: normalizeContextMenuOpen(source.contextMenuOpen) }
      : {};
  const wincExecutablePath =
    'wincExecutablePath' in source
      ? { wincExecutablePath: normalizeWincExecutablePath(source.wincExecutablePath) }
      : {};
  const chatTypography =
    'chatTypography' in source || 'chatTypography' in current
      ? { chatTypography: normalizeChatTypography(source.chatTypography) }
      : {};
  // 提醒条显示开关只认布尔：手改 settings.json 写进字符串等坏值时落回默认（开）
  const reminderBar =
    'reminderBarVisible' in source
      ? { reminderBarVisible: normalizeReminderBarVisible(source.reminderBarVisible) }
      : {};
  const pastedText =
    'pastedTextFileMinChars' in source
      ? { pastedTextFileMinChars: normalizePastedTextFileMinChars(source.pastedTextFileMinChars) }
      : {};
  const autoCollapseOldTurns =
    'autoCollapseOldTurns' in source
      ? { autoCollapseOldTurns: source.autoCollapseOldTurns === true }
      : {};
  const autoCollapseOldTurnsHours =
    'autoCollapseOldTurnsHours' in source
      ? {
          autoCollapseOldTurnsHours: normalizeAutoCollapseOldTurnsHours(
            source.autoCollapseOldTurnsHours
          ),
        }
      : {};
  const pureMode = {
    ...('pureModeEnabled' in source ? { pureModeEnabled: source.pureModeEnabled === true } : {}),
    ...('pureModeKeepTurns' in source
      ? { pureModeKeepTurns: normalizePureModeKeepTurns(source.pureModeKeepTurns) }
      : {}),
  };
  const turnCollapseRetention =
    'turnCollapseRetentionDays' in source
      ? {
          turnCollapseRetentionDays: normalizeTurnCollapseRetentionDays(
            source.turnCollapseRetentionDays
          ),
        }
      : {};
  const planApprovalFullText =
    'planApprovalFullText' in source
      ? { planApprovalFullText: source.planApprovalFullText === true }
      : {};
  const filesShowHiddenEntries =
    'filesShowHiddenEntries' in source
      ? { filesShowHiddenEntries: source.filesShowHiddenEntries === true }
      : {};
  return {
    ...current,
    ...rest,
    ...search,
    ...exaApiKey,
    ...fileOpening,
    ...contextMenuOpening,
    ...wincExecutablePath,
    ...chatTypography,
    ...reminderBar,
    ...pastedText,
    ...autoCollapseOldTurns,
    ...autoCollapseOldTurnsHours,
    ...pureMode,
    ...turnCollapseRetention,
    ...planApprovalFullText,
    ...filesShowHiddenEntries,
    ...theme,
    ...uiStyle,
    ...nativeLiquidGlass,
    ...('borderOpacity' in source
      ? {
          borderOpacity:
            typeof source.borderOpacity === 'number' && Number.isFinite(source.borderOpacity)
              ? Math.min(1, Math.max(0, source.borderOpacity))
              : 1,
        }
      : {}),
    editMode,
    accentColor,
  } as T;
}

/**
 * v0 → v1：`ModelProvider.oauthProviderId` 改名为 `oauthAccountKey`。
 * v1 → v2：新增必填 `defaultModel`，旧设置明确迁为 null，不把数组第一项冒充用户选择。
 * v2 → v3：新增标题总结：缺省关闭（不让升级用户静默多烧 token）、无独立模型。
 * v3 → v4：新增助手代审模型，缺省未选（该档禁用）。
 * v4 → v5：记住上次审批档；缺省未选，新会话仍走代审可用性默认。
 * v5/v6 → v7：移除项目记忆配置，兼容曾保存独立记忆模型的开发版。
 * v7 → v8：旧落盘的空 `disabledBuiltinTools` 不是「用户打开了 memory」——
 * 只是 memory 加进默认关名单之前就写下的「全开」。补上 memory，缺字段不动（initialState 已是关）。
 * v8 → v9：压缩策略改为互斥枚举；旧 `smartCompactEnabled` 布尔迁为 `compactStrategy`，缺字段不动。
 * v9 → v10：文件编辑模式改为互斥枚举；旧 hashline 开关迁移后删除。
 * v10 → v11：移除 Hashline 与 bash 拦截；hashline 回落 replace。
 * v11 → v12：默认编辑模式改为 apply_patch，已有 replace 一并切过去。
 * v12 → v13：subagent/coworker 合并；旧开关迁为 mode 掩码。
 * v15 → v16：OAuth 条目的 models 从登录时冻结的全量拷贝收缩为稀疏覆盖表
 * （只留禁用/别名/能力覆盖及选型引用行）；清单改由 Main 侧统一模型目录派生，
 * 老账号不再错过新版本静态表里的新模型（gemini-3.8-flash 事故的根修）。
 * 幂等：对已是稀疏表的条目重跑 extractModelOverrides 结果不变。
 * v16 → v17：强调色新增「跟随主题」并成为默认；旧版把默认 violet 也落了盘，
 * 无法区分是否主动选择，统一迁为 theme（Enso 主题的强调色同为紫，视觉不变）。
 * v19 → v20：标题总结、工具批次标签、输入框意图预测各自有模型。
 * 已开启且还没有自己模型字段的功能，继承当时的 titleSummaryModel；关掉的不继承。
 * 字段已存在（含 null）保持原值。再跑一遍结果相同。
 */
export function migrateSettings(persisted: unknown, version: number): unknown {
  if (version >= SETTINGS_VERSION) return persisted;
  if (!persisted || typeof persisted !== 'object' || Array.isArray(persisted)) return persisted;

  let state = { ...(persisted as Record<string, unknown>) };
  if (version < 1 && Array.isArray(state.providers)) {
    state = {
      ...state,
      providers: state.providers.map((entry) => {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return entry;
        const provider = entry as Record<string, unknown>;
        if (typeof provider.oauthProviderId !== 'string') return provider;
        const { oauthProviderId, ...rest } = provider;
        return { ...rest, oauthAccountKey: oauthProviderId };
      }),
    };
  }

  if (version < 2) {
    state = { ...state, defaultModel: null };
  }

  if (version < 3) {
    state = { ...state, titleSummaryEnabled: false, titleSummaryModel: null };
  }
  if (version < 4) {
    state = { ...state, approvalReviewer: null };
  }
  if (version < 5) {
    state = { ...state, lastApprovalMode: null };
  }
  if (version < 7) {
    const { localMemoryEnabled, memoryModel, memoryConcurrency, ...rest } = state;
    state = rest;
  }
  if (version < 8 && Array.isArray(state.disabledBuiltinTools)) {
    const list = state.disabledBuiltinTools.filter((id): id is string => typeof id === 'string');
    if (!list.includes('memory')) {
      state = { ...state, disabledBuiltinTools: [...list, 'memory'] };
    }
  }
  if (
    version < 9 &&
    (typeof state.smartCompactEnabled === 'boolean' || 'compactStrategy' in state)
  ) {
    state = {
      ...state,
      compactStrategy: resolveCompactStrategy(state.compactStrategy, state.smartCompactEnabled),
    };
  }
  if (version < 10) {
    const { hashlineEditEnabled, ...rest } = state;
    state = {
      ...rest,
      editMode: resolveEditMode(state.editMode, hashlineEditEnabled),
    };
  }
  if (version < 11) {
    const { bashInterceptEnabled, ...rest } = state;
    state = {
      ...rest,
      editMode: resolveEditMode(state.editMode),
    };
    void bashInterceptEnabled;
  }
  if (version < 12) {
    state = { ...state, editMode: 'apply_patch' };
  }
  if (version < 13) {
    state = migrateAgentToolModes(state);
  }
  if (version < COMPUTER_DEFAULT_OFF_SETTINGS_VERSION) {
    state = addComputerDefaultOff(state);
  }
  if (version < 15 && Array.isArray(state.statusLineSegments)) {
    const segments = state.statusLineSegments;
    const oldDefault = [
      'model',
      'tokens',
      'cache',
      'context',
      'turns',
      'speed',
      'duration',
      'sessionTime',
    ];
    const oldFull = STATUS_LINE_SEGMENT_IDS.filter((id) => id !== 'requestBody');
    const matches = (preset: readonly string[]) =>
      segments.length === preset.length && preset.every((id, i) => segments[i] === id);
    if (matches(oldDefault))
      state = { ...state, statusLineSegments: [...STATUS_LINE_PRESETS.default] };
    else if (matches(oldFull))
      state = { ...state, statusLineSegments: [...STATUS_LINE_PRESETS.full] };
  }
  if (version < 16 && Array.isArray(state.providers)) {
    state = {
      ...state,
      providers: state.providers.map((entry) => {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return entry;
        const provider = entry as Record<string, unknown>;
        if (typeof provider.oauthAccountKey !== 'string') return provider;
        if (!Array.isArray(provider.models)) return provider;
        return {
          ...provider,
          models: extractModelOverrides(
            provider.models as ModelEntry[],
            undefined,
            referencedModelIds(state, provider.id)
          ),
        };
      }),
    };
  }
  if (version < 17 && state.accentColor === 'violet') {
    state = { ...state, accentColor: 'theme' };
  }
  if (version < 18 && 'autoRestartWhenIdle' in state) {
    // 自动重启从开关改成三选一：开着的成「空闲时」，关着的成「关」；没存过的用缺省「关」
    const { autoRestartWhenIdle, ...rest } = state;
    state = { ...rest, autoRestartForUpdate: resolveAutoRestartMode(state) };
    void autoRestartWhenIdle;
  }
  if (version < 19 && Array.isArray(state.presets)) {
    // 叠加插件预设从单选改多选：旧单值 pluginPresetId 并入 pluginPresetIds 数组首元素后清除
    state = {
      ...state,
      presets: state.presets.map((entry) => {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return entry;
        const preset = entry as Record<string, unknown>;
        if (typeof preset.pluginPresetId !== 'string') return preset;
        const { pluginPresetId, ...rest } = preset;
        const existing = Array.isArray(rest.pluginPresetIds)
          ? rest.pluginPresetIds.filter((id): id is string => typeof id === 'string')
          : [];
        const pluginPresetIds = existing.includes(pluginPresetId)
          ? existing
          : [pluginPresetId, ...existing];
        return { ...rest, pluginPresetIds };
      }),
    };
  }
  if (version < 20) {
    const inherited = plainModelRef(state.titleSummaryModel);
    if (inherited) {
      let next = state;
      const copyWhenEnabled = (enabledKey: string, modelKey: string) => {
        if (state[enabledKey] !== true || state[modelKey] !== undefined) return;
        if (next === state) next = { ...state };
        next[modelKey] = { ...inherited };
      };
      copyWhenEnabled('toolBatchLabelEnabled', 'toolBatchLabelModel');
      copyWhenEnabled('intentPredictionEnabled', 'intentPredictionModel');
      state = next;
    }
  }
  return state;
}

function plainModelRef(value: unknown): { providerId: string; modelId: string } | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const { providerId, modelId } = value as { providerId?: unknown; modelId?: unknown };
  if (typeof providerId !== 'string' || providerId.length === 0) return null;
  if (typeof modelId !== 'string' || modelId.length === 0) return null;
  return { providerId, modelId };
}

function migrateAgentToolModes(state: Record<string, unknown>): Record<string, unknown> {
  const migrateEntry = (entry: Record<string, unknown>): Record<string, unknown> => {
    if (!Array.isArray(entry.disabledBuiltinTools)) return entry;
    const legacy = entry.disabledBuiltinTools.filter((id): id is string => typeof id === 'string');
    const modes = effectiveSubagentAllowedModes(entry.subagentAllowedModes, legacy);
    const disabled = legacy.filter((id) => id !== 'coworker' && id !== 'subagent');
    if (modes.length === 0) disabled.push('subagent');
    return {
      ...entry,
      disabledBuiltinTools: [...new Set(disabled)],
      subagentAllowedModes: modes,
    };
  };
  const migrated = migrateEntry(state);
  if (!Array.isArray(migrated.projects)) return migrated;
  return {
    ...migrated,
    projects: migrated.projects.map((project) =>
      project && typeof project === 'object' && !Array.isArray(project)
        ? migrateEntry(project as Record<string, unknown>)
        : project
    ),
  };
}
