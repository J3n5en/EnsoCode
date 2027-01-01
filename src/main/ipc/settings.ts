import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { app, ipcMain, type RendererContents } from '@platform';
import { parseAgySettings } from '@shared/agy/settings';
import { isAppLoggingEnabled, setAppLoggingEnabled } from '@shared/appLogFile';
import { isAutoCollapseOldTurnsHours } from '@shared/autoCollapseOldTurns';
import { parseBackgroundCompaction } from '@shared/backgroundCompaction';
import { diffConversations, isEmptyConversationsStore } from '@shared/conversationsPatch';
import {
  type ContextMenuOpen,
  type FileOpenRule,
  normalizeContextMenuOpen,
  normalizeFileOpenRules,
  parseContextMenuOpen,
  parseFileOpenRules,
} from '@shared/fileOpening';
import { type Locale, normalizeLocale } from '@shared/i18n';
import { normalizePastedTextFileMinChars } from '@shared/pastedText';
import { collectPresetPromptIds } from '@shared/presetPrompts';
import { isPureModeKeepTurns } from '@shared/pureMode';
import { normalizeSshTimeoutSeconds } from '@shared/sshTimeout';
import { isTurnCollapseRetentionDays } from '@shared/turnCollapseRetention';
import { isEditMode, resolveEditMode } from '@shared/types/editMode';
import { IPC_CHANNELS } from '@shared/types/ipc';
import { parseWincExecutablePath } from '@shared/winc';
import { setGitExecutablePath } from '../../shared/gitExecutable';
import { appDesktop } from '../services/desktopHooks';
import { readStoredOauthCredentialKeys } from '../services/oauthProviders';
import {
  parseTrayPreventDisplaySleep,
  parseTraySleepPolicy,
  type TraySleepPolicy,
} from '../services/pairPowerKeepAlive';
import {
  createProviderModelRefresh,
  keepRefreshedProviderModels,
} from '../services/providerModelRefresh';
import {
  applyMainConversationsPatch,
  CONVERSATIONS_KEY,
  mergeConversationsWrite,
  noteConversationsRead,
  orphanedHolds,
  readConversationsFor,
} from '../services/remoteRenderer/conversationSync';
import { remoteSenderById, sendToRemoteRenderers } from '../services/remoteRenderer/senders';
import {
  mergeSettingsWrite,
  noteSettingsRead,
  SETTINGS_KEY,
  SETTINGS_REV_FIELD,
  syncCurrentSettings,
} from '../services/remoteRenderer/settingsSync';
import { broadcastToRenderers, isMainRenderer } from '../services/renderers';
import { deleteSkillConfig } from '../services/skillConfigStore';
import { deleteSystemPrompt } from '../services/systemPromptStore';
import { localUi } from '../services/uiHost';
import { setWincExecutablePath } from '../services/winc';
import type { ConversationsMovePorts, ImportProjectSessionsPorts } from './conversationsMove';

function getSettingsPath(): string {
  return join(app.getPath('userData'), 'settings.json');
}

// 内存缓存和防抖配置
let cachedSettings: Record<string, unknown> | null = null;
let settingsRev = 0;

export function settingsRevision(): number {
  return settingsRev;
}
let pendingWrite: NodeJS.Timeout | null = null;
let maxWaitTimer: NodeJS.Timeout | null = null;
let isDirty = false;
let providerModelRefresh: ReturnType<typeof createProviderModelRefresh> | undefined;
const pendingSystemPromptDeletes = new Set<string>();
const pendingSkillConfigDeletes = new Set<string>();

const DEBOUNCE_MS = 500;
const MAX_WAIT_MS = 5000;

export const SETTINGS_STATE_FIELDS = [
  'theme',
  'themeId',
  'accentColor',
  'uiStyle',
  'nativeLiquidGlass',
  'userCssEnabled',
  'language',
  'terminalTheme',
  'terminalFontSize',
  'terminalFontFamily',
  'terminalFontWeight',
  'terminalFontWeightBold',
  'terminalShell',
  'worktreeRoot',
  'favoriteTerminalThemes',
  'statusLineSegments',
  'loadLocalSkills',
  'loadHarnessAssets',
  'windowsLocalShell',
  'exploreFoldEnabled',
  'rtkEnabled',
  'longCacheRetention',
  'persistentModeEnabled',
  'agy',
  'computerPreview',
  'computerAllowAllApps',
  'remoteScreenEnabled',
  'remoteScreenLockView',
  'remoteScreenLockInput',
  'editMode',
  'openLinksInBuiltinBrowser',
  'hashlineEditEnabled',
  'compactStrategy',
  'smartCompactEnabled',
  'smartCompactModel',
  'smartCompactMode',
  'continuousMemoryTrigger',
  'backgroundCompaction',
  'autoUpdate',
  'autoRestartForUpdate',
  'updateChannel',
  'pluginAutoUpdate',
  'pluginLoggingEnabled',
  'appLoggingEnabled',
  'proxyMode',
  'customProxyUrl',
  'networkResilience',
  'customCaCertPath',
  'gitExecutablePath',
  'wincExecutablePath',
  'openChangesOnFileEdit',
  'fileOpenRules',
  'contextMenuOpen',
  'filesShowHiddenEntries',
  'compactReadOnlyTools',
  'expandLiveEdits',
  'expandLiveReasoning',
  'autoExpandImageViews',
  'autoCollapseTurns',
  'autoCollapseOldTurns',
  'autoCollapseOldTurnsHours',
  'pureModeEnabled',
  'pureModeKeepTurns',
  'turnCollapseRetentionDays',
  'planApprovalFullText',
  'quoteSelectionButton',
  'reminderBarVisible',
  'composerToolbar',
  'pastedTextFileMinChars',
  'collapseCompletedActivity',
  'collapseLiveActivity',
  'liveActivityFoldDelaySec',
  'pinUnfinishedTodos',
  'pinnedModels',
  'recentModels',
  'headerSessionTabs',
  'headerRecentMinutes',
  'chatWide',
  'navRailSide',
  'chatTypography',
  'notifyMainAgentOnly',
  'maxActiveCoworkers',
  'subagentRequestBudget',
  'autoRetryLimit',
  'privacyMasking',
  'shell',
  'sshTimeoutSeconds',
  'generationStallTimeoutMin',
  'autoArchiveIdleDays',
  'autoArchiveMergedWorktrees',
  'autoDeleteArchivedDays',
  'activeRetentionMinutes',
  'backgroundImageEnabled',
  'backgroundSourceType',
  'backgroundImagePath',
  'backgroundFolderPath',
  'backgroundUrlPath',
  'backgroundRandomEnabled',
  'backgroundRandomInterval',
  'backgroundOpacity',
  'backgroundBlur',
  'backgroundBrightness',
  'backgroundSaturation',
  'backgroundMask',
  'borderOpacity',
  'backgroundComposerOpacity',
  'backgroundCodeOpacity',
  'backgroundSizeMode',
  'backgroundRefreshNonce',
  'providers',
  'defaultModel',
  'defaultModelFollowLast',
  'titleSummaryEnabled',
  'toolBatchLabelEnabled',
  'intentPredictionEnabled',
  'titleSummaryModel',
  'toolBatchLabelModel',
  'intentPredictionModel',
  'gitCommitModel',
  'gitCommitPromptCustomized',
  'imageGenerationModel',
  'memoryDistillModel',
  'memoryChatModel',
  'memoryLanguage',
  'approvalReviewer',
  'classifierModel',
  'classifierTimeoutMs',
  'approvalAutoManage',
  'approvalAllowThreshold',
  'lastApprovalMode',
  'defaultReasoningEnabled',
  'defaultThinkingLevel',
  'subagentModelsEnabled',
  'subagentModels',
  'virtualModels',
  'skills',
  'disabledBuiltinSkills',
  'mcpServers',
  'instructions',
  'presets',
  'defaultPresetId',
  'agentTypes',
  'disabledBuiltinAgentTypes',
  'disabledBuiltinTools',
  'webSearchChain',
  'exaApiKey',
  'disabledWorkflowPresets',
  'subagentAllowedModes',
  'memoryEmbeddingModel',
  'memoryEmbeddingAutoDownload',
  'memoryModelIdleMinutes',
  'memoryEmbeddingRemoteProviderId',
  'memoryDistillEnabled',
  'memoryDeepDreamEnabled',
  'memoryDistillReasoning',
  'memoryDistillWindowMinutes',
  'memoryDispatchRecallEnabled',
  'botModeEnabled',
  'scratchSessionsEnabled',
  'dropShelfEnabled',
  'secretaryEnabled',
  'secretaryContextGenerationsEnabled',
  'botMaxRunningTurns',
  'botDiscussModeEnabled',
  'botRouteClassifier',
  'botAssistantModel',
  'protectedActionsInCode',
  'dcgEnabled',
  'dcgProcessGuard',
  'memoryKgEnabled',
  'memoryReconcileEnabled',
  'memoryDecayEnabled',
  'memoryDecayArchiveCandidates',
  'memoryDecayAutoArchive',
  'memoryDecayStaleDays',
  'memoryDecayMaxImportance',
  'memoryDecayIntervalDays',
  'onboarded',
  'uiStyleOnboarded',
  'keybindings',
  'projects',
  'projectGroups',
  'usageModelPricing',
] as const;

export type SettingsStateField = (typeof SETTINGS_STATE_FIELDS)[number];

/** 仅限本机的字段：config-sync 绝不计入指纹，也绝不回写。 */
const CONFIG_SYNC_EXCLUDED_STATE_FIELDS = new Set<SettingsStateField>([
  'hashlineEditEnabled',
  // 自定义提示词正文是本机 userData 下的独立文件，标记跨机同步会悬空
  'gitCommitPromptCustomized',
  'pinnedModels',
  'recentModels',
  'approvalAutoManage',
  'approvalAllowThreshold',
  'privacyMasking',
  'shell',
  'virtualModels',
  'windowsLocalShell',
  'computerPreview',
  'computerAllowAllApps',
  'remoteScreenEnabled',
  'remoteScreenLockView',
  'remoteScreenLockInput',
  'terminalShell',
  'openLinksInBuiltinBrowser',
  'worktreeRoot',
  'fileOpenRules',
  'contextMenuOpen',
  'autoUpdate',
  'autoRestartForUpdate',
  'updateChannel',
  'longCacheRetention',
  'persistentModeEnabled',
  'agy',
  'pluginAutoUpdate',
  'pluginLoggingEnabled',
  'appLoggingEnabled',
  'proxyMode',
  'customProxyUrl',
  'networkResilience',
  'customCaCertPath',
  // 本机 git 安装位置：同一台机器上的绝对路径，跨机同步没有意义
  'gitExecutablePath',
  'wincExecutablePath',
  'sshTimeoutSeconds',
  'backgroundImageEnabled',
  'backgroundSourceType',
  'backgroundImagePath',
  'backgroundFolderPath',
  'backgroundUrlPath',
  'backgroundRandomEnabled',
  'backgroundRefreshNonce',
  'themeId',
  'uiStyle',
  'nativeLiquidGlass',
  'userCssEnabled',
  'lastApprovalMode',
  'memoryEmbeddingAutoDownload',
  'memoryModelIdleMinutes',
  'memoryEmbeddingRemoteProviderId',
  // 记忆库每台机器一份（userData/memory/memory.db），遗忘 / 矛盾复核策略作用于本机库，不跨机同步
  'memoryReconcileEnabled',
  'memoryDecayEnabled',
  'memoryDecayArchiveCandidates',
  'memoryDecayAutoArchive',
  'memoryDecayStaleDays',
  'memoryDecayMaxImportance',
  'memoryDecayIntervalDays',
  // 聚合待办排在本机库的队列里，窗口只影响本机的提炼时机
  'memoryDistillWindowMinutes',
  // 深度 Agentic Dream 模式为本机高消耗策略，不跨机复制
  'memoryDeepDreamEnabled',
  'memoryDistillReasoning',
  // 派发注入读的是本机记忆库，跨机同步到另一台机器没有意义
  'memoryDispatchRecallEnabled',
  'botModeEnabled',
  'scratchSessionsEnabled',
  'dropShelfEnabled',
  'secretaryEnabled',
  'secretaryContextGenerationsEnabled',
  'botMaxRunningTurns',
  'botDiscussModeEnabled',
  'botRouteClassifier',
  'botAssistantModel',
  'protectedActionsInCode',
  'dcgEnabled',
  'dcgProcessGuard',
  'onboarded',
  'uiStyleOnboarded',
  'headerSessionTabs',
  'headerRecentMinutes',
  'projects',
  'projectGroups',
  'disabledWorkflowPresets',
  'disabledBuiltinSkills',
  // 与 CONFIG_SYNC_FIELD_POLICY 的 excluded 一致：引用本机 provider 条目，跨机悬空
  'webSearchChain',
]);

export const CONFIG_SYNC_COMMIT_FIELDS = SETTINGS_STATE_FIELDS.filter(
  (field) => !CONFIG_SYNC_EXCLUDED_STATE_FIELDS.has(field)
);

// 记忆 embedding 配置只存 id/开关，模型文件在 userData/memory/models；切换立即作用于之后的写入与查询
function notifyMemoryEmbeddingSettings(settings: Record<string, unknown>): void {
  void import('../services/memoryHost')
    .then(
      ({
        syncMemoryEmbeddingFromSettings,
        syncMemoryDistillFromSettings,
        syncMemoryForgettingFromSettings,
        syncMemoryKgFromSettings,
        syncMemoryReconcileFromSettings,
      }) => {
        const state = settingsStateOf(settings);
        syncMemoryEmbeddingFromSettings(state);
        syncMemoryDistillFromSettings(state);
        syncMemoryKgFromSettings(state);
        syncMemoryReconcileFromSettings(state);
        syncMemoryForgettingFromSettings(state);
      }
    )
    .catch(() => {});
}

function notifyTrayToggleShortcut(settings: Record<string, unknown>): void {
  const keybindings = settingsStateOf(settings).keybindings;
  appDesktop().syncTrayToggleShortcut(keybindings);
}

function notifyDropShelf(settings: Record<string, unknown>): void {
  appDesktop().syncDropShelf(settingsStateOf(settings).dropShelfEnabled === true);
}

function notifyAppLanguage(
  previous: Record<string, unknown> | null,
  next: Record<string, unknown>
): void {
  if (settingsStateOf(previous).language !== settingsStateOf(next).language) {
    appDesktop().syncAppLanguage();
  }
}

function settingsStateOf(settings: Record<string, unknown> | null): Record<string, unknown> {
  const store = settings?.['enso-settings'];
  if (!store || typeof store !== 'object') return {};
  const state = (store as Record<string, unknown>).state;
  return state && typeof state === 'object' ? (state as Record<string, unknown>) : {};
}

export interface SettingsPatchResult {
  ok: boolean;
  previous?: unknown;
  value?: unknown;
  error?: string;
}

function systemPromptIds(settings: Record<string, unknown> | null): Set<string> {
  const presets = settingsStateOf(settings).presets;
  const ids = new Set<string>();
  for (const preset of Array.isArray(presets) ? presets : []) {
    for (const id of collectPresetPromptIds(preset)) ids.add(id);
  }
  return ids;
}

function skillPathsOf(settings: Record<string, unknown> | null): Set<string> {
  const raw = settingsStateOf(settings).skills;
  const paths = new Set<string>();
  if (!Array.isArray(raw)) return paths;
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const value = (item as { path?: unknown }).path;
    if (typeof value === 'string' && value) paths.add(value);
  }
  return paths;
}

export function readSettings(): Record<string, unknown> | null {
  if (cachedSettings !== null) {
    return cachedSettings;
  }

  try {
    const settingsPath = getSettingsPath();
    if (existsSync(settingsPath)) {
      cachedSettings = JSON.parse(readFileSync(settingsPath, 'utf-8'));
      settingsRev++;
      syncCurrentSettings(cachedSettings?.[SETTINGS_KEY]);
      return cachedSettings;
    }
  } catch {}
  cachedSettings = null;
  settingsRev++;
  syncCurrentSettings(undefined);
  return null;
}

// 原子写入：先写临时文件再重命名，避免崩溃导致文件损坏
function atomicWriteSettings(data: Record<string, unknown>): boolean {
  try {
    const settingsPath = getSettingsPath();
    const tempPath = `${settingsPath}.tmp`;
    // 含供应商 apiKey、MCP env 明文：只给本人读写，rename 后 settings.json 沿用这个权限
    writeFileSync(tempPath, JSON.stringify(data), { encoding: 'utf-8', mode: 0o600 });
    renameSync(tempPath, settingsPath);
    tightenOwnerOnly(settingsPath);
    // 正文只能在引用成功落盘后回收；失败/防抖窗口内必须保留旧磁盘配置的正文。
    if (pendingSystemPromptDeletes.size > 0) {
      const referenced = systemPromptIds(data);
      for (const id of pendingSystemPromptDeletes) {
        if (referenced.has(id) || deleteSystemPrompt(id).ok) pendingSystemPromptDeletes.delete(id);
      }
    }
    if (pendingSkillConfigDeletes.size > 0) {
      const referenced = skillPathsOf(data);
      for (const skillPath of pendingSkillConfigDeletes) {
        if (referenced.has(skillPath)) {
          pendingSkillConfigDeletes.delete(skillPath);
          continue;
        }
        deleteSkillConfig(skillPath);
        pendingSkillConfigDeletes.delete(skillPath);
      }
    }
    return true;
  } catch {
    return false;
  }
}

/** mode 只在新建时生效；残留的 0644 .tmp 被 rename 上来后这里再收紧。失败不挡住落盘。 */
function tightenOwnerOnly(file: string): void {
  if (process.platform === 'win32') return;
  try {
    chmodSync(file, 0o600);
  } catch {
    // 权限收紧失败不让设置写盘失败
  }
}

export function flushSettings(): boolean {
  if (pendingWrite) {
    clearTimeout(pendingWrite);
    pendingWrite = null;
  }
  if (maxWaitTimer) {
    clearTimeout(maxWaitTimer);
    maxWaitTimer = null;
  }

  if (isDirty && cachedSettings !== null) {
    const written = atomicWriteSettings(cachedSettings);
    // 写入失败时保留 dirty 状态，之后的事务或退出时可再次尝试 flush。
    if (written) isDirty = false;
    return written;
  }
  return true;
}

export type SettingsBroadcast = 'exclude-sender' | 'all-renderers';

/** 一次写入把这些字段从非空写成空，视为破坏性：写前把上一份文件快照下来，给用户留恢复余地。 */
const PROTECTED_FIELDS = ['providers', 'skills', 'mcpServers', 'instructions'] as const;
const MAX_BACKUPS = 5;

function settingsState(data: Record<string, unknown> | null): Record<string, unknown> {
  const store = data?.['enso-settings'];
  const state =
    store && typeof store === 'object' ? (store as Record<string, unknown>).state : null;
  return state && typeof state === 'object' ? (state as Record<string, unknown>) : {};
}

function destructiveFields(prev: Record<string, unknown> | null, next: Record<string, unknown>) {
  const before = settingsState(prev);
  const after = settingsState(next);
  const fields: string[] = PROTECTED_FIELDS.filter((field) => {
    const was = before[field];
    const now = after[field];
    return Array.isArray(was) && was.length > 0 && (!Array.isArray(now) || now.length === 0);
  });
  if (
    !isEmptyConversationsStore(prev?.[CONVERSATIONS_KEY]) &&
    isEmptyConversationsStore(next[CONVERSATIONS_KEY])
  ) {
    fields.push(CONVERSATIONS_KEY);
  }
  return fields;
}

/** 快照当前磁盘文件为 settings.backup-<ts>.json，只留最近 MAX_BACKUPS 份。失败不影响写入。 */
function snapshotBeforeDestructiveWrite(fields: string[]): void {
  try {
    const settingsPath = getSettingsPath();
    if (!existsSync(settingsPath)) return;
    const dir = join(settingsPath, '..');
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    copyFileSync(settingsPath, join(dir, `settings.backup-${stamp}.json`));
    const stale = readdirSync(dir)
      .filter((f) => f.startsWith('settings.backup-') && f.endsWith('.json'))
      .sort()
      .slice(0, -MAX_BACKUPS);
    for (const f of stale) rmSync(join(dir, f), { force: true });
    console.warn(`[settings] destructive write empties ${fields.join(', ')}; snapshot saved`);
  } catch {}
}

/** 更新缓存、广播窗口、debounce 落盘（SETTINGS_WRITE / WRITE_KEY / Gateway 共用） */
function scheduleWrite(
  data: Record<string, unknown>,
  sender?: RendererContents,
  broadcast: SettingsBroadcast = 'exclude-sender',
  /** 只改了会话表：主界面已经通过会话补丁拿到这次变化，设置 store 不消费会话表，任何窗口都不必整份重读 */
  conversationsOnly = false,
  /** reload 在清缓存之后才读盘，调用方把清缓存前的副本传进来，闸门变化才比较得出来 */
  remoteScreenBaseline?: Record<string, unknown> | null
): boolean {
  try {
    const store = objectRecord(data['enso-settings']);
    const state = objectRecord(store?.state);
    if (state) {
      let normalized = state;
      if ('fileOpenRules' in state) {
        const rules = parseFileOpenRules(state.fileOpenRules);
        if (!rules) return false;
        normalized = { ...normalized, fileOpenRules: rules };
      }
      if ('contextMenuOpen' in state) {
        const config = parseContextMenuOpen(state.contextMenuOpen);
        if (!config) return false;
        normalized = { ...normalized, contextMenuOpen: config };
      }
      if ('wincExecutablePath' in state) {
        const wincPath = parseWincExecutablePath(state.wincExecutablePath);
        if (wincPath === null) return false;
        normalized = { ...normalized, wincExecutablePath: wincPath };
      }
      data = { ...data, 'enso-settings': { ...store, state: normalized } };
    }
    const previous = readSettings();
    notifyRemoteScreenFlags(
      remoteScreenBaseline !== undefined ? remoteScreenBaseline : previous,
      data
    );
    const destructive = destructiveFields(previous, data);
    if (destructive.length > 0) {
      flushSettings();
      snapshotBeforeDestructiveWrite(destructive);
    }
    if (settingsStateOf(previous).presets !== settingsStateOf(data).presets) {
      const nextPromptIds = systemPromptIds(data);
      for (const id of systemPromptIds(previous)) {
        if (!nextPromptIds.has(id)) pendingSystemPromptDeletes.add(id);
      }
    }
    const nextSkillPaths = skillPathsOf(data);
    for (const skillPath of skillPathsOf(previous)) {
      if (!nextSkillPaths.has(skillPath)) pendingSkillConfigDeletes.add(skillPath);
    }
    cachedSettings = data;
    settingsRev++;
    syncCurrentSettings(data[SETTINGS_KEY]);
    syncWincExecutablePath(data[SETTINGS_KEY]);
    isDirty = true;
    providerModelRefresh?.sync();
    notifyMemoryEmbeddingSettings(data);
    notifyTrayToggleShortcut(data);
    notifyDropShelf(data);
    notifyAppLanguage(previous, data);
    if (
      settingsStateOf(previous).botModeEnabled !== settingsStateOf(data).botModeEnabled ||
      settingsStateOf(previous).botMaxRunningTurns !== settingsStateOf(data).botMaxRunningTurns
    ) {
      void import('./bots')
        .then(({ syncBotModeServices }) => syncBotModeServices())
        .catch(() => {});
    }
    // 讨论模式开关不能走 syncBotModeServices：后者在 Bot 模式关闭时会销毁整套服务
    if (
      (settingsStateOf(previous).botDiscussModeEnabled === true) !==
      (settingsStateOf(data).botDiscussModeEnabled === true)
    ) {
      void import('./bots').then(({ syncBotDiscussMode }) => syncBotDiscussMode()).catch(() => {});
    }
    const nextAppLogging = settingsStateOf(data).appLoggingEnabled === true;
    if (isAppLoggingEnabled() !== nextAppLogging) {
      setAppLoggingEnabled(nextAppLogging);
      void import('../services/agentHost')
        .then(({ pushAppLogging }) => pushAppLogging())
        .catch(() => {});
    }

    // 普通 store 写排除 sender；Gateway 写显式选择 all-renderers。
    // 会话表写入不广播：SETTINGS_CHANGED 只让设置 store 整份重读（含 2MB+ 会话表），它不消费会话；
    // 主界面的会话变化走 CONVERSATIONS_PATCH，远端 settings:read 也已剥离 enso-conversations
    if (!conversationsOnly) {
      for (const contents of localUi()?.allContents() ?? []) {
        if (broadcast === 'all-renderers' || !sender || contents !== sender) {
          contents.send(IPC_CHANNELS.SETTINGS_CHANGED);
        }
      }
      sendToRemoteRenderers(
        IPC_CHANNELS.SETTINGS_CHANGED,
        [],
        broadcast === 'all-renderers' ? undefined : sender?.id
      );
    }

    if (pendingWrite) {
      clearTimeout(pendingWrite);
    }

    if (!maxWaitTimer) {
      maxWaitTimer = setTimeout(() => {
        if (cachedSettings !== null) {
          const written = atomicWriteSettings(cachedSettings);
          if (written) isDirty = false;
        }
        maxWaitTimer = null;
        pendingWrite = null;
      }, MAX_WAIT_MS);
    }

    pendingWrite = setTimeout(() => {
      if (maxWaitTimer) {
        clearTimeout(maxWaitTimer);
        maxWaitTimer = null;
      }
      if (cachedSettings !== null) {
        const written = atomicWriteSettings(cachedSettings);
        if (written) isDirty = false;
      }
      pendingWrite = null;
    }, DEBOUNCE_MS);

    void import('../services/agentHost')
      .then(
        async ({
          pushApprovalReviewer,
          pushClassifier,
          pushCompactRoute,
          pushContinuousMemoryTrigger,
          pushBackgroundCompaction,
          pushMaxActiveCoworkers,
          pushAutoRetryLimit,
          pushLongCacheRetention,
          pushNetworkResilience,
          pushAgyConfig,
          pushPrivacyMasking,
          pushShellLimits,
          pushDisabledWorkflowPresets,
          pushBuiltinTools,
          pushModelDirectory,
          pushWebSearchConfig,
          pushImageGenerationConfig,
        }) => {
          pushApprovalReviewer(await readStoredOauthCredentialKeys());
          pushClassifier(await readStoredOauthCredentialKeys());
          pushCompactRoute(await readStoredOauthCredentialKeys());
          pushContinuousMemoryTrigger();
          pushBackgroundCompaction();
          pushMaxActiveCoworkers();
          pushAutoRetryLimit();
          pushLongCacheRetention();
          pushNetworkResilience();
          pushAgyConfig();
          pushPrivacyMasking();
          pushShellLimits();
          pushDisabledWorkflowPresets();
          pushBuiltinTools();
          pushModelDirectory();
          pushWebSearchConfig();
          pushImageGenerationConfig();
        }
      )
      .catch(() => {});
    // 目录只重合成自定义分区；动态 import 避免 settings ↔ modelDirectory 静态环。
    void import('../services/modelDirectory')
      .then(({ notifyModelDirectorySettingsChanged }) => notifyModelDirectorySettingsChanged())
      .catch(() => {});
    return true;
  } catch {
    return false;
  }
}

/** 只对导入预览用到的可迁移设置字段计算指纹。 */
export function settingsFingerprint(settings: Record<string, unknown> | null): string {
  const state = settingsStateOf(settings);
  const portable: Record<string, unknown> = {};
  for (const field of CONFIG_SYNC_COMMIT_FIELDS) {
    if (field in state) portable[field] = state[field];
  }
  return JSON.stringify(portable);
}

export interface SettingsTransactionResult {
  ok: boolean;
  backupPath?: string;
  error?: string;
}

/**
 * 把完整的同步白名单补丁作为一次持久化设置事务应用。
 * 这段临界区刻意不含 await：备份和原子 rename 都成功之前，
 * 调用方不能观察到缓存更新或广播。
 */
export function commitSettingsTransaction(
  expectedFingerprint: string,
  statePatch: Record<string, unknown>
): SettingsTransactionResult {
  const current = readSettings() ?? {};
  if (settingsFingerprint(current) !== expectedFingerprint) {
    return { ok: false, error: 'Settings changed since preview; preview again.' };
  }
  if (!flushSettings()) {
    return { ok: false, error: 'Unable to flush pending settings writes.' };
  }

  const latest = readSettings() ?? {};
  const settingsPath = getSettingsPath();
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupPath = join(
    app.getPath('userData'),
    `settings.config-sync-backup-${stamp}-${randomUUID()}.json`
  );
  try {
    // 导入前必须先做完整快照，包括所有不相关的 store。
    if (existsSync(settingsPath)) copyFileSync(settingsPath, backupPath);
    else writeFileSync(backupPath, JSON.stringify(latest), 'utf8');
    chmodSync(backupPath, 0o600);
  } catch {
    return { ok: false, error: 'Unable to create settings backup.' };
  }
  try {
    const dir = app.getPath('userData');
    const stale = readdirSync(dir)
      .filter((file) => file.startsWith('settings.config-sync-backup-') && file.endsWith('.json'))
      .sort()
      .slice(0, -MAX_BACKUPS);
    for (const file of stale) rmSync(join(dir, file), { force: true });
  } catch {
    // 轮转尽力而为；多留下一份旧备份不能导致导入失败。
  }

  const persisted =
    latest['enso-settings'] && typeof latest['enso-settings'] === 'object'
      ? (latest['enso-settings'] as Record<string, unknown>)
      : {};
  const currentState =
    persisted.state && typeof persisted.state === 'object'
      ? { ...(persisted.state as Record<string, unknown>) }
      : {};
  for (const field of CONFIG_SYNC_COMMIT_FIELDS) {
    if (field in statePatch) currentState[field] = statePatch[field];
  }
  if ('editMode' in statePatch) delete currentState.hashlineEditEnabled;
  const next = {
    ...latest,
    'enso-settings': {
      ...persisted,
      state: currentState,
    },
  };
  const nextSkillPaths = skillPathsOf(next);
  for (const skillPath of skillPathsOf(latest)) {
    if (!nextSkillPaths.has(skillPath)) pendingSkillConfigDeletes.add(skillPath);
  }
  if (!atomicWriteSettings(next)) {
    return { ok: false, error: 'Unable to write settings.' };
  }

  cachedSettings = next;
  settingsRev++;
  syncCurrentSettings(next[SETTINGS_KEY]);
  isDirty = false;
  providerModelRefresh?.sync();
  notifyMemoryEmbeddingSettings(next);
  notifyTrayToggleShortcut(next);
  notifyDropShelf(next);
  notifyAppLanguage(latest, next);
  try {
    broadcastToRenderers(IPC_CHANNELS.SETTINGS_CHANGED);
  } catch {
    // 持久化写入已成功；renderer 已失效也不能让导入失败。
  }
  void import('../services/agentHost')
    .then(
      async ({
        pushApprovalReviewer,
        pushClassifier,
        pushCompactRoute,
        pushContinuousMemoryTrigger,
        pushBackgroundCompaction,
        pushMaxActiveCoworkers,
        pushAutoRetryLimit,
        pushLongCacheRetention,
        pushNetworkResilience,
        pushAgyConfig,
        pushPrivacyMasking,
        pushShellLimits,
        pushDisabledWorkflowPresets,
        pushBuiltinTools,
        pushModelDirectory,
        pushWebSearchConfig,
        pushImageGenerationConfig,
      }) => {
        pushApprovalReviewer(await readStoredOauthCredentialKeys());
        pushClassifier(await readStoredOauthCredentialKeys());
        pushCompactRoute(await readStoredOauthCredentialKeys());
        pushContinuousMemoryTrigger();
        pushBackgroundCompaction();
        pushMaxActiveCoworkers();
        pushAutoRetryLimit();
        pushLongCacheRetention();
        pushNetworkResilience();
        pushAgyConfig();
        pushPrivacyMasking();
        pushShellLimits();
        pushDisabledWorkflowPresets();
        pushBuiltinTools();
        pushModelDirectory();
        pushWebSearchConfig();
        pushImageGenerationConfig();
      }
    )
    .catch(() => {});
  return { ok: true, backupPath };
}

/**
 * Gateway 的唯一设置写入口：只允许登记字段，保留 zustand 容器与其它字段，
 * 并复用现有缓存、原子写和多窗口广播。
 */
export function patchSettingsState(
  field: string,
  value: unknown,
  sender?: RendererContents,
  broadcast: SettingsBroadcast = 'all-renderers'
): SettingsPatchResult {
  if (!SETTINGS_STATE_FIELDS.includes(field as SettingsStateField)) {
    return { ok: false, error: `Unregistered settings field: ${field}` };
  }
  let targetField = field as SettingsStateField;
  let targetValue = value;
  if (targetField === 'hashlineEditEnabled') {
    if (typeof value !== 'boolean') return { ok: false, error: 'Invalid legacy edit mode' };
    targetField = 'editMode';
    targetValue = resolveEditMode(undefined, value);
  } else if (targetField === 'editMode' && !isEditMode(value)) {
    return { ok: false, error: 'Invalid edit mode' };
  } else if (targetField === 'fileOpenRules') {
    const rules = parseFileOpenRules(value);
    if (!rules) return { ok: false, error: 'Invalid file open rules' };
    targetValue = rules;
  } else if (targetField === 'contextMenuOpen') {
    const config = parseContextMenuOpen(value);
    if (!config) return { ok: false, error: 'Invalid context menu opening' };
    targetValue = config;
  } else if (targetField === 'agy') {
    targetValue = parseAgySettings(value);
  } else if (targetField === 'gitExecutablePath') {
    if (typeof value !== 'string') return { ok: false, error: 'Invalid git executable path' };
    // 留空 = 自动探测；有值就是个命令路径，解析见 shared/gitExecutable
    targetValue = value.trim();
  } else if (targetField === 'wincExecutablePath') {
    const path = parseWincExecutablePath(value);
    if (path === null) return { ok: false, error: 'Invalid Winc executable path' };
    targetValue = path;
  } else if (targetField === 'backgroundCompaction') {
    const settings = parseBackgroundCompaction(value);
    if (!settings) return { ok: false, error: 'Invalid background compaction' };
    targetValue = settings;
  } else if (targetField === 'remoteScreenLockView' || targetField === 'remoteScreenLockInput') {
    if (typeof value !== 'boolean') return { ok: false, error: 'Invalid lock screen switch' };
  } else if (targetField === 'autoCollapseOldTurns') {
    if (typeof value !== 'boolean') return { ok: false, error: 'Invalid old turn collapse switch' };
  } else if (targetField === 'autoCollapseOldTurnsHours') {
    if (!isAutoCollapseOldTurnsHours(value)) {
      return { ok: false, error: 'Invalid old turn collapse age' };
    }
  } else if (targetField === 'pureModeEnabled') {
    if (typeof value !== 'boolean') return { ok: false, error: 'Invalid pure mode switch' };
  } else if (targetField === 'pureModeKeepTurns') {
    if (!isPureModeKeepTurns(value)) {
      return { ok: false, error: 'Invalid pure mode keep turns' };
    }
  } else if (targetField === 'turnCollapseRetentionDays') {
    if (!isTurnCollapseRetentionDays(value)) {
      return { ok: false, error: 'Invalid turn collapse retention' };
    }
  } else if (targetField === 'planApprovalFullText') {
    if (typeof value !== 'boolean') {
      return { ok: false, error: 'Invalid plan approval full text switch' };
    }
  } else if (targetField === 'filesShowHiddenEntries') {
    if (typeof value !== 'boolean') {
      return { ok: false, error: 'Invalid files show hidden entries switch' };
    }
  }
  const current = readSettings() ?? {};
  const persisted =
    current['enso-settings'] && typeof current['enso-settings'] === 'object'
      ? (current['enso-settings'] as Record<string, unknown>)
      : {};
  const state =
    persisted.state && typeof persisted.state === 'object'
      ? (persisted.state as Record<string, unknown>)
      : {};
  const previous = state[targetField];
  if (
    targetField === 'remoteScreenLockInput' &&
    targetValue === true &&
    state.remoteScreenLockView !== true
  ) {
    return { ok: false, error: 'Turn on the lock screen picture switch first' };
  }
  const nextState = { ...state, [targetField]: targetValue };
  if (targetField === 'remoteScreenLockView' && targetValue === false) {
    nextState.remoteScreenLockInput = false;
  }
  if (targetField === 'editMode') delete nextState.hashlineEditEnabled;
  const next = {
    ...current,
    'enso-settings': {
      ...persisted,
      state: nextState,
    },
  };
  if (!scheduleWrite(next, sender, broadcast)) {
    return { ok: false, error: `Failed to write settings field: ${field}` };
  }
  // 路径改了立刻生效：git 调用点每次都用当前的解析结果，用户不用重启 App
  if (targetField === 'gitExecutablePath') setGitExecutablePath(targetValue);
  return { ok: true, previous, value: targetValue };
}

function objectRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * 需要即时生效的本机副作用。renderer 的整份设置写走 SETTINGS_WRITE_KEY，不经
 * patchSettingsState，所以两条路都要同步一次，否则用户改完路径得重启 App 才生效。
 * 字段缺席（局部写）时不动，避免把已设置的值清掉。
 */
let remoteScreenEnabledListener: ((enabled: boolean) => void) | undefined;

export function setRemoteScreenEnabledListener(listener: (enabled: boolean) => void): void {
  remoteScreenEnabledListener = listener;
}

let remoteScreenLockViewListener: ((enabled: boolean) => void) | undefined;

export function setRemoteScreenLockViewListener(listener: (enabled: boolean) => void): void {
  remoteScreenLockViewListener = listener;
}

let remoteScreenLockInputListener: ((enabled: boolean) => void) | undefined;

export function setRemoteScreenLockInputListener(listener: (enabled: boolean) => void): void {
  remoteScreenLockInputListener = listener;
}

function readRemoteScreenFlag(settingsValue: unknown): boolean {
  const state = objectRecord(objectRecord(settingsValue)?.state);
  return state?.remoteScreenEnabled === true;
}

function readRemoteScreenLockFlag(
  settingsValue: unknown,
  field: 'remoteScreenLockView' | 'remoteScreenLockInput'
): boolean {
  const state = objectRecord(objectRecord(settingsValue)?.state);
  return state?.[field] === true;
}

/**
 * 远端设备不能自己把 remoteScreenEnabled 或两个锁屏开关打开；若宿主原本为 false，强制维持 false。
 * 本机写入时锁屏输入依赖锁屏画面：画面关掉时输入一起关。
 */
function enforceRemoteScreenGate(
  currentStore: unknown,
  candidateStore: unknown,
  remote: boolean
): unknown {
  const record = objectRecord(candidateStore);
  const state = objectRecord(record?.state);
  if (!record || !state) return candidateStore;
  let nextState = state;
  if (remote) {
    const currentState = objectRecord(objectRecord(currentStore)?.state);
    const keepEnabled = readRemoteScreenFlag(currentStore) || !readRemoteScreenFlag(candidateStore);
    const lockView = currentState?.remoteScreenLockView === true;
    const lockInput = currentState?.remoteScreenLockInput === true;
    const updates: Record<string, unknown> = {};
    if (!keepEnabled) updates.remoteScreenEnabled = false;
    if ((nextState.remoteScreenLockView === true) !== lockView) {
      updates.remoteScreenLockView = lockView;
    }
    if ((nextState.remoteScreenLockInput === true) !== lockInput) {
      updates.remoteScreenLockInput = lockInput;
    }
    if (Object.keys(updates).length > 0) nextState = { ...nextState, ...updates };
  }
  if (nextState.remoteScreenLockInput === true && nextState.remoteScreenLockView !== true) {
    nextState = { ...nextState, remoteScreenLockInput: false };
  }
  if (nextState === state) return candidateStore;
  return { ...record, state: nextState };
}

function syncGitExecutablePath(settingsValue: unknown): void {
  const state = objectRecord(objectRecord(settingsValue)?.state);
  if (!state || !('gitExecutablePath' in state)) return;
  setGitExecutablePath(state.gitExecutablePath);
}

function syncWincExecutablePath(settingsValue: unknown): void {
  const state = objectRecord(objectRecord(settingsValue)?.state);
  if (!state || !('wincExecutablePath' in state)) return;
  setWincExecutablePath(state.wincExecutablePath);
}

function notifyRemoteScreenFlags(
  previous: Record<string, unknown> | null,
  next: Record<string, unknown>
): void {
  const prev = readRemoteScreenFlag(previous?.[SETTINGS_KEY]);
  const nextFlag = readRemoteScreenFlag(next[SETTINGS_KEY]);
  if (prev !== nextFlag) remoteScreenEnabledListener?.(nextFlag);
  const prevLockView = readRemoteScreenLockFlag(previous?.[SETTINGS_KEY], 'remoteScreenLockView');
  const nextLockView = readRemoteScreenLockFlag(next[SETTINGS_KEY], 'remoteScreenLockView');
  if (prevLockView !== nextLockView) remoteScreenLockViewListener?.(nextLockView);
  const prevLockInput = readRemoteScreenLockFlag(previous?.[SETTINGS_KEY], 'remoteScreenLockInput');
  const nextLockInput = readRemoteScreenLockFlag(next[SETTINGS_KEY], 'remoteScreenLockInput');
  if (prevLockInput !== nextLockInput) remoteScreenLockInputListener?.(nextLockInput);
}

/** reload 不能把关着的远程屏幕与锁屏开关打开：手机可以直接改 settings.json，再 reload 不得生效 */
function forceRemoteScreenOff(
  data: Record<string, unknown>,
  previous: { enabled: boolean; view: boolean; input: boolean }
): void {
  const store = objectRecord(data[SETTINGS_KEY]);
  const state = objectRecord(store?.state);
  if (!store || !state) return;
  let nextState = state;
  if (state.remoteScreenEnabled === true && !previous.enabled) {
    nextState = { ...nextState, remoteScreenEnabled: false };
  }
  if (!previous.view && nextState.remoteScreenLockView === true) {
    nextState = { ...nextState, remoteScreenLockView: false };
  }
  if (!previous.input && nextState.remoteScreenLockInput === true) {
    nextState = { ...nextState, remoteScreenLockInput: false };
  }
  if (nextState.remoteScreenLockInput === true && nextState.remoteScreenLockView !== true) {
    nextState = { ...nextState, remoteScreenLockInput: false };
  }
  if (nextState === state) return;
  data[SETTINGS_KEY] = { ...store, state: nextState };
}

/** 当前设置 state 快照（本机配置 CLI 读取用） */
export function readSettingsState(): Record<string, unknown> {
  return settingsStateOf(readSettings());
}

/**
 * 桌面与无头宿主在代理初始化后各调用一次，所有窗口共用同一调度服务。
 *
 * Desktop and headless hosts call this once after proxy initialization. All windows share the scheduling service.
 */
export function startProviderModelRefresh(): void {
  providerModelRefresh ??= createProviderModelRefresh({
    readSettingsState,
    writeProviders: (providers) => {
      if (!patchSettingsState('providers', providers).ok) {
        console.warn('[provider-model-refresh] could not save models');
      }
    },
    async fetchModels(config, signal) {
      const { listModels } = await import('../services/providerApi');
      return listModels(config, signal);
    },
  });
  providerModelRefresh.sync();
}

/** 渲染端写 enso-settings 时补回其快照之后 Main 后台追加的模型；无需修正返回 undefined */
function withRefreshedProviderModels(
  current: Record<string, unknown> | null,
  value: unknown
): Record<string, unknown> | undefined {
  const store = objectRecord(value);
  const state = objectRecord(store?.state);
  if (!store || !state) return;
  const providers = keepRefreshedProviderModels(
    settingsStateOf(current).providers,
    state.providers
  );
  return providers && { ...store, state: { ...state, providers } };
}

/** 丢弃内存副本并以磁盘为准重读，再走与普通写入相同的通知与广播（本机配置 CLI 的 reload） */
export function reloadSettingsFromDisk(): boolean {
  const previous = readSettings();
  const wasEnabled = readRemoteScreenFlag(previous?.[SETTINGS_KEY]);
  const wasLockView = readRemoteScreenLockFlag(previous?.[SETTINGS_KEY], 'remoteScreenLockView');
  const wasLockInput = readRemoteScreenLockFlag(previous?.[SETTINGS_KEY], 'remoteScreenLockInput');
  if (pendingWrite) clearTimeout(pendingWrite);
  if (maxWaitTimer) clearTimeout(maxWaitTimer);
  pendingWrite = null;
  maxWaitTimer = null;
  isDirty = false;
  cachedSettings = null;
  settingsRev++;
  const data = readSettings();
  if (data !== null) {
    forceRemoteScreenOff(data, { enabled: wasEnabled, view: wasLockView, input: wasLockInput });
    return scheduleWrite(data, undefined, 'all-renderers', false, previous);
  }
  providerModelRefresh?.sync();
  return false;
}

const TRAY_SETTINGS_KEY = 'enso-tray';

export function readTraySleepPolicy(): TraySleepPolicy {
  return parseTraySleepPolicy(objectRecord(readSettings()?.[TRAY_SETTINGS_KEY])?.sleepPolicy);
}

export function writeTraySleepPolicy(policy: TraySleepPolicy): boolean {
  return writeTrayState({ sleepPolicy: policy });
}

export function readTrayPreventDisplaySleep(): boolean {
  return parseTrayPreventDisplaySleep(
    objectRecord(readSettings()?.[TRAY_SETTINGS_KEY])?.preventDisplaySleep
  );
}

export function readSshTimeoutSeconds(): number {
  return normalizeSshTimeoutSeconds(settingsStateOf(readSettings()).sshTimeoutSeconds);
}

export function readPastedTextFileMinChars(): number {
  return normalizePastedTextFileMinChars(settingsStateOf(readSettings()).pastedTextFileMinChars);
}

/**
 * 从 Main 持久化设置读取本机打开规则，坏配置只回退默认行为，绝不采信请求中的动作或应用路径。
 */
export function readFileOpenRules(): FileOpenRule[] {
  return normalizeFileOpenRules(settingsStateOf(readSettings()).fileOpenRules);
}

export function readLocale(): Locale {
  const language = settingsStateOf(readSettings()).language;
  return normalizeLocale(typeof language === 'string' ? language : undefined);
}

export function readContextMenuOpen(): ContextMenuOpen {
  return normalizeContextMenuOpen(settingsStateOf(readSettings()).contextMenuOpen);
}

/** 文件树与文件搜索是否放开默认忽略清单和点前缀过滤（仅 .git 始终隐藏） */
export function readFilesShowHiddenEntries(): boolean {
  return settingsStateOf(readSettings()).filesShowHiddenEntries === true;
}

export function writeTrayPreventDisplaySleep(enabled: boolean): boolean {
  return writeTrayState({ preventDisplaySleep: enabled });
}

function trayState(): Record<string, unknown> {
  return objectRecord(readSettings()?.[TRAY_SETTINGS_KEY]) ?? {};
}

function writeTrayState(patch: Record<string, unknown>): boolean {
  const current = readSettings() ?? {};
  return scheduleWrite({
    ...current,
    [TRAY_SETTINGS_KEY]: { ...trayState(), ...patch },
  });
}

export function writeTrayReenterAfterUpdate(reenter: boolean): boolean {
  return writeTrayState({ reenterAfterUpdate: reenter });
}

export function consumeTrayReenterAfterUpdate(): boolean {
  if (trayState().reenterAfterUpdate !== true) return false;
  writeTrayReenterAfterUpdate(false);
  return true;
}

let conversationsRemoved: ((ids: string[]) => void) | undefined;

/** 用户明确删除会话时回调（子代理台账据此不再等它） */
export function onConversationsRemoved(listener: (ids: string[]) => void): void {
  conversationsRemoved = listener;
}

/** 无 renderer 时由 Main 改会话元数据；形状与 zustand persist 的 enso-conversations 一致。 */
export function patchConversationsState(
  mutate: (state: {
    conversations: Record<string, Record<string, unknown>>;
    order: string[];
    activeId: unknown;
  }) => void,
  exceptSenderId?: number
): boolean {
  const current = readSettings() ?? {};
  const store = objectRecord(current['enso-conversations']) ?? {};
  const state = objectRecord(store.state) ?? {};
  const conversations: Record<string, Record<string, unknown>> = {};
  for (const [id, value] of Object.entries(objectRecord(state.conversations) ?? {})) {
    const row = objectRecord(value);
    if (row) conversations[id] = row;
  }
  const order = Array.isArray(state.order)
    ? state.order.filter((id): id is string => typeof id === 'string')
    : [];
  const nextState = { conversations, order, activeId: state.activeId };
  mutate(nextState);
  const patch = diffConversations(current[CONVERSATIONS_KEY], {
    ...store,
    state: { ...state, ...nextState },
  });
  return scheduleWrite({
    ...current,
    [CONVERSATIONS_KEY]: applyMainConversationsPatch(
      current[CONVERSATIONS_KEY],
      patch,
      exceptSenderId
    ),
  });
}

/**
 * 编辑排队消息的页面已经不在（重启、刷新、关窗、手机断开）：解除它留下的 held，
 * 否则各队列 runner 永远跳过这条，目标也被非空队列挡住。原文不变。
 */
export function releaseOrphanedHolds(): void {
  const orphans = Object.entries(readPersistedConversations())
    .map(([id, row]) => [id, new Set(orphanedHolds(id, row))] as const)
    .filter(([, ids]) => ids.size > 0);
  if (orphans.length === 0) return;
  patchConversationsState((state) => {
    for (const [id, ids] of orphans) {
      const row = state.conversations[id];
      const queued = row.queuedMessages as { id: string; held?: boolean }[];
      state.conversations[id] = {
        ...row,
        queuedMessages: queued.map((item) => {
          if (!ids.has(item?.id)) return item;
          const { held: _held, ...rest } = item;
          return rest;
        }),
      };
    }
  });
}

/** 磁盘上的会话行；Main 侧派活、巡检都从这份权威值读 */
export function readPersistedConversations(): Record<string, Record<string, unknown>> {
  const conversations = objectRecord(
    objectRecord(objectRecord(readSettings()?.[CONVERSATIONS_KEY])?.state)?.conversations
  );
  const rows: Record<string, Record<string, unknown>> = {};
  for (const [id, value] of Object.entries(conversations ?? {})) {
    const row = objectRecord(value);
    if (row) rows[id] = row;
  }
  return rows;
}

export function readPersistedConversation(sessionId: string): Record<string, unknown> | null {
  const store = objectRecord(readSettings()?.['enso-conversations']);
  const conversations = objectRecord(objectRecord(store?.state)?.conversations);
  return conversations ? objectRecord(conversations[sessionId]) : null;
}

/** 删除项目及其会话元数据；两个 zustand store 在同一次顶层按键合并中原子更新。 */
export function removeProjectAndConversations(
  projectId: string,
  sender?: RendererContents,
  broadcast: SettingsBroadcast = 'all-renderers'
): SettingsPatchResult {
  const current = readSettings() ?? {};
  const settingsStore =
    current['enso-settings'] && typeof current['enso-settings'] === 'object'
      ? (current['enso-settings'] as Record<string, unknown>)
      : {};
  const settingsState =
    settingsStore.state && typeof settingsStore.state === 'object'
      ? (settingsStore.state as Record<string, unknown>)
      : {};
  const projects = Array.isArray(settingsState.projects) ? settingsState.projects : [];
  const project = projects.find(
    (entry) =>
      entry && typeof entry === 'object' && (entry as Record<string, unknown>).id === projectId
  );
  if (!project) return { ok: false, error: `Project not found: ${projectId}` };

  const conversationStore =
    current['enso-conversations'] && typeof current['enso-conversations'] === 'object'
      ? (current['enso-conversations'] as Record<string, unknown>)
      : {};
  const conversationState =
    conversationStore.state && typeof conversationStore.state === 'object'
      ? (conversationStore.state as Record<string, unknown>)
      : {};
  const conversations =
    conversationState.conversations && typeof conversationState.conversations === 'object'
      ? (conversationState.conversations as Record<string, unknown>)
      : {};
  const removedIds = Object.entries(conversations)
    .filter(([, entry]) => {
      const conversation =
        entry && typeof entry === 'object' ? (entry as Record<string, unknown>) : null;
      return conversation?.projectId === projectId;
    })
    .map(([id]) => id);
  const removedSet = new Set(removedIds);
  const nextConversations = Object.fromEntries(
    Object.entries(conversations).filter(([id]) => !removedSet.has(id))
  );
  const nextOrder = Array.isArray(conversationState.order)
    ? conversationState.order.filter((id) => typeof id !== 'string' || !removedSet.has(id))
    : conversationState.order;
  const next = {
    ...current,
    'enso-settings': {
      ...settingsStore,
      state: {
        ...settingsState,
        projects: projects.filter((entry) => entry !== project),
      },
    },
    'enso-conversations': {
      ...conversationStore,
      state: {
        ...conversationState,
        conversations: nextConversations,
        ...(nextOrder === undefined ? {} : { order: nextOrder }),
        ...(typeof conversationState.activeId === 'string' &&
        removedSet.has(conversationState.activeId)
          ? { activeId: undefined }
          : {}),
      },
    },
  };
  return scheduleWrite(next, sender, broadcast)
    ? { ok: true, previous: { project, conversationIds: removedIds }, value: null }
    : { ok: false, error: `Failed to remove project: ${projectId}` };
}

/** renderer 上报的确认号：非负整数以外一律按 0（等于没确认任何补丁） */
function normalizeAckSeq(value: unknown): number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : 0;
}

/** renderer 上报的设置基线版本号：非负整数才视为显式版本（0 表示乐观缓存未校对） */
function normalizeSettingsBaseRev(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : undefined;
}

export function registerSettingsHandlers(): void {
  ipcMain.handle(IPC_CHANNELS.SETTINGS_READ, async (event) => {
    const data = readSettings();
    noteConversationsRead(event.sender, data?.[CONVERSATIONS_KEY]);
    const rev = noteSettingsRead(event.sender, data?.[SETTINGS_KEY]);
    return data ? { ...data, [SETTINGS_REV_FIELD]: rev } : data;
  });

  ipcMain.handle(IPC_CHANNELS.CONVERSATIONS_READ, async (event) => {
    releaseOrphanedHolds();
    const data = readSettings() ?? {};
    return readConversationsFor(event.sender, data[CONVERSATIONS_KEY]);
  });

  // 用户明确删除：先在 Main 删行并推补丁，随后该窗口的空表写回已无可删，不触发整表守卫
  ipcMain.handle(IPC_CHANNELS.CONVERSATIONS_REMOVE, async (_event, ids: unknown) => {
    if (!Array.isArray(ids)) return false;
    const targets = new Set(ids.filter((id): id is string => typeof id === 'string'));
    if (targets.size === 0) return true;
    conversationsRemoved?.([...targets]);
    return patchConversationsState((state) => {
      for (const id of targets) delete state.conversations[id];
      state.order = state.order.filter((id) => !targets.has(id));
    });
  });

  // 远端主界面的整表写回经中继，丢一帧就整条写回链卡住；新建的根会话在这里直接落盘并推给其它主界面
  ipcMain.handle(IPC_CHANNELS.CONVERSATIONS_REGISTER, async (event, row: unknown) => {
    if (!isMainRenderer(event.sender.id)) return false;
    const record = objectRecord(row);
    const id = record?.id;
    if (
      !record ||
      typeof id !== 'string' ||
      typeof record.projectId !== 'string' ||
      record.parentId !== undefined ||
      record.btwParentId !== undefined
    ) {
      return false;
    }
    const { getSourceAuthorityRegistry } = await import('./agent');
    const authority = getSourceAuthorityRegistry()?.conversation(id);
    if (
      authority?.kind !== 'root' ||
      authority.projectId !== record.projectId ||
      authority.lifecycle === 'ended' ||
      authority.bot
    ) {
      return false;
    }
    if (readPersistedConversation(id)) return true;
    return patchConversationsState((state) => {
      if (state.conversations[id]) return;
      state.conversations[id] = record;
      state.order = [id, ...state.order.filter((item) => item !== id)];
    }, event.sender.id);
  });

  const conversationsMovePorts = async (): Promise<
    (ConversationsMovePorts & ImportProjectSessionsPorts) | null
  > => {
    const { projectRootConversationIds } = await import('./conversationsMove');
    const { getSourceAuthorityRegistry, hasPendingWorktreeFork, releaseRootFromMain } =
      await import('./agent');
    const { agentSessionIndex } = await import('./sessionIndex');
    const { sessionWorktreeInUse, unbindSessionWorktree } = await import('./worktree');
    const { removeScratchWorkspace } = await import('../services/sessionFileCleanup');
    const registry = getSourceAuthorityRegistry();
    if (!registry) return null;
    const persistedRows = readPersistedConversations;
    return {
      sessionDir: join(app.getPath('userData'), 'agent', 'sessions'),
      durableFiles: [
        join(app.getPath('userData'), 'agent', 'source-registry.json'),
        join(app.getPath('userData'), 'worktrees.json'),
        getSettingsPath(),
      ],
      project: (projectId) => registry.project(projectId),
      projectKind: (projectId) => registry.project(projectId)?.kind,
      conversation: (conversationId) => registry.conversation(conversationId),
      projectHasConversations: (projectId) =>
        registry
          .projection()
          .conversations.some(
            (conversation) =>
              conversation.projectId === projectId && conversation.lifecycle !== 'ended'
          ) ||
        Object.values(persistedRows()).some(
          (row) => row.projectId === projectId && !row.parentId && !row.btwParentId
        ),
      insertConversations: (targetProjectId, records) =>
        registry.insertConversations(targetProjectId, records),
      discardConversations: (conversationIds) => registry.discardConversations(conversationIds),
      removeProject: (request) => registry.removeProject(request),
      randomUuid: () => randomUUID(),
      addConversations: (rows, placeBefore) =>
        patchConversationsState((state) => {
          Object.assign(state.conversations, rows);
          for (const [id, before] of Object.entries(placeBefore)) {
            const at = state.order.indexOf(before);
            state.order.splice(at < 0 ? 0 : at, 0, id);
          }
        }) && flushSettings(),
      rootConversationIds: (projectId) =>
        projectRootConversationIds(registry.rendererProjection().conversations, projectId),
      moveConversation: (conversationId, targetProjectId, options) =>
        registry.moveConversation(conversationId, targetProjectId, options),
      moveConversations: (requests, targetProjectId) =>
        registry.moveConversations(requests, targetProjectId),
      isRunning: (conversationId) =>
        agentSessionIndex.workspaceTreeRunning(conversationId) ||
        agentSessionIndex.btwTreeRunning(conversationId),
      worktreeBusy: sessionWorktreeInUse,
      forkPending: hasPendingWorktreeFork,
      source: (conversationId) => {
        const conversation = registry.conversation(conversationId);
        if (!conversation) return undefined;
        const project = registry.project(conversation.projectId);
        return {
          projectId: conversation.projectId,
          ...(project?.kind === 'scratch' ? { scratchRoot: project.canonicalPath } : {}),
        };
      },
      readConversations: persistedRows,
      patchProjectIds: (ids, targetProjectId, rootIds) => {
        patchConversationsState((state) => {
          for (const id of ids) {
            const row = state.conversations[id];
            if (row) row.projectId = targetProjectId;
          }
          for (const rootId of rootIds) {
            const root = state.conversations[rootId];
            if (root) {
              delete root.worktree;
              delete root.worktreeMissing;
            }
          }
        });
        flushSettings();
      },
      unbindWorktree: unbindSessionWorktree,
      releaseSessions: async (conversationId) => {
        const ids = [conversationId, ...agentSessionIndex.btwSessionIds(conversationId)].filter(
          (id) => agentSessionIndex.isAlive(id)
        );
        const results = await Promise.all(ids.map((id) => releaseRootFromMain(id)));
        return results.every((result) => result.ok);
      },
      removeScratchWorkspace,
    };
  };

  // 上次中途死掉的整项目导入：启动后在后台收尾，不挡冷启动
  setTimeout(() => {
    void (async () => {
      const ports = await conversationsMovePorts();
      if (!ports) return;
      const { recoverProjectImports } = await import('./conversationsMove');
      await recoverProjectImports(ports);
    })().catch((error) => console.warn('[project-import] 启动恢复失败', error));
  }, 3_000).unref();

  ipcMain.handle(IPC_CHANNELS.CONVERSATIONS_MOVE, async (_event, input: unknown) => {
    const { handleConversationsMove } = await import('./conversationsMove');
    const ports = await conversationsMovePorts();
    if (!ports) return { ok: false, error: 'unavailable' };
    return handleConversationsMove(input, ports);
  });

  ipcMain.handle(IPC_CHANNELS.CONVERSATIONS_IMPORT_PROJECT, async (_event, input: unknown) => {
    const { handleImportProjectSessions } = await import('./conversationsMove');
    const ports = await conversationsMovePorts();
    if (!ports) return { ok: false, error: 'unavailable' };
    return handleImportProjectSessions(input, ports);
  });

  ipcMain.handle(
    IPC_CHANNELS.CONVERSATIONS_IMPORT_PROJECT_PREVIEW,
    async (_event, input: unknown) => {
      const { handleImportProjectSessionsPreview } = await import('./conversationsMove');
      const ports = await conversationsMovePorts();
      if (!ports) return { ok: false, error: 'unavailable' };
      return handleImportProjectSessionsPreview(input, ports);
    }
  );

  ipcMain.handle(IPC_CHANNELS.PROJECT_REMOVE_EMPTY, async (event, input: unknown) => {
    if (!isMainRenderer(event.sender.id)) return { ok: false, error: 'invalid' };
    const { handleRemoveEmptyProject } = await import('./conversationsMove');
    const ports = await conversationsMovePorts();
    if (!ports) return { ok: false, error: 'unavailable' };
    return handleRemoveEmptyProject(input, ports);
  });

  // 按键合并写：只更新单个顶层键,避免多 store 并发 read-modify-write 互相覆盖
  ipcMain.handle(
    IPC_CHANNELS.SETTINGS_WRITE_KEY,
    async (event, name: unknown, value: unknown, ackSeq: unknown) => {
      if (typeof name !== 'string') return false;
      const isRemoteSender = Boolean(remoteSenderById(event.sender.id));
      const current = readSettings() ?? {};
      const next = { ...current };
      const settingsSync =
        name === SETTINGS_KEY
          ? mergeSettingsWrite(
              event.sender,
              current[name],
              value,
              normalizeSettingsBaseRev(ackSeq),
              { remote: isRemoteSender }
            )
          : undefined;
      if (settingsSync?.rejected) {
        event.sender.send(IPC_CHANNELS.SETTINGS_CHANGED);
        return true;
      }
      const rawCandidate = settingsSync ? settingsSync.value : value;
      const candidate =
        name === SETTINGS_KEY
          ? enforceRemoteScreenGate(current[name], rawCandidate, isRemoteSender)
          : rawCandidate;
      const gateDiverged = candidate !== rawCandidate;
      const kept =
        name === SETTINGS_KEY ? withRefreshedProviderModels(current, candidate) : undefined;
      const merged =
        name === CONVERSATIONS_KEY
          ? mergeConversationsWrite(event.sender, current[name], value, normalizeAckSeq(ackSeq))
          : (kept ?? candidate);
      if (merged === undefined) delete next[name];
      else next[name] = merged;
      // 内容没变（流式中 renderer 的确认号写回、同值重写）：不重写整份 settings.json、不广播
      if (!kept && !gateDiverged && isDeepStrictEqual(merged, current[name])) {
        if (settingsSync?.mergedConcurrent) {
          settingsSync.commit(current[name]);
          event.sender.send(IPC_CHANNELS.SETTINGS_CHANGED);
        }
        return true;
      }
      if (name === SETTINGS_KEY) {
        syncGitExecutablePath(kept ?? merged);
      }
      // 补回了后台模型或触发了并发三路合并时 sender 也要重读，否则它的旧快照下次又会写回
      const written = scheduleWrite(
        next,
        event.sender,
        kept || gateDiverged || settingsSync?.mergedConcurrent ? 'all-renderers' : 'exclude-sender',
        name === CONVERSATIONS_KEY && value !== undefined
      );
      if (written && settingsSync) {
        settingsSync.commit(cachedSettings?.[SETTINGS_KEY], {
          diverged: Boolean(kept || gateDiverged),
        });
      }
      return written;
    }
  );

  ipcMain.handle(IPC_CHANNELS.SETTINGS_WRITE, async (event, data: unknown) => {
    const record = objectRecord(data);
    if (!record) return false;
    const isRemoteSender = Boolean(remoteSenderById(event.sender.id));
    let nextRecord = record;
    if (SETTINGS_KEY in record) {
      const current = readSettings() ?? {};
      const gated = enforceRemoteScreenGate(
        current[SETTINGS_KEY],
        record[SETTINGS_KEY],
        isRemoteSender
      );
      if (gated !== record[SETTINGS_KEY]) {
        nextRecord = { ...record, [SETTINGS_KEY]: gated };
      }
    }
    syncGitExecutablePath(nextRecord[SETTINGS_KEY]);
    const kept = withRefreshedProviderModels(readSettings(), nextRecord[SETTINGS_KEY]);
    return kept
      ? scheduleWrite({ ...nextRecord, [SETTINGS_KEY]: kept }, event.sender, 'all-renderers')
      : scheduleWrite(nextRecord, event.sender);
  });

  app.on('before-quit', () => {
    flushSettings();
  });
  app.on('will-quit', () => {
    providerModelRefresh?.stop();
    providerModelRefresh = undefined;
    flushSettings();
  });
}
