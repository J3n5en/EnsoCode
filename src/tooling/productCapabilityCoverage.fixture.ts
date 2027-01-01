import type { SettingsState } from '../renderer/stores/settings/types';
import type { JsonSchema } from '../shared/capabilities/types';
import type { ProductSurfaceId } from '../shared/productSurfaces';
import type { IPC_CHANNELS } from '../shared/types';
import { BUILTIN_AGENT_TYPES } from '../shared/types/assets';
import { BUILTIN_TOOLS } from '../shared/types/builtinTools';

export type CoverageDisposition =
  | { kind: 'surface'; surfaceIds: readonly [ProductSurfaceId, ...ProductSurfaceId[]] }
  | { kind: 'excluded'; reason: string };

const surfaces = (
  ...surfaceIds: readonly [ProductSurfaceId, ...ProductSurfaceId[]]
): CoverageDisposition => ({ kind: 'surface', surfaceIds });

const excluded = (reason: string): CoverageDisposition => ({ kind: 'excluded', reason });
type SettingsActionKey = {
  [Key in keyof SettingsState]-?: SettingsState[Key] extends (...args: never[]) => unknown
    ? Key
    : never;
}[keyof SettingsState];

type SettingsDataKey = Exclude<keyof SettingsState, SettingsActionKey>;

/** SettingsState 新增持久字段时，此 Record 会在编译期要求说明对应产品面。 */
export const SETTINGS_DATA_COVERAGE = {
  theme: surfaces('appearance.theme'),
  accentColor: surfaces('appearance.accent'),
  themeId: excluded('Theme gallery choice may reference a device-local plugin theme.'),
  uiStyle: excluded('Experimental desktop UI style toggle in Settings → Appearance.'),
  nativeLiquidGlass: excluded(
    'Device-local macOS native Liquid Glass toggle in Settings → Appearance.'
  ),
  userCssEnabled: excluded('User CSS injects a device-local user.css file.'),
  language: surfaces('general.language'),
  terminalTheme: surfaces('appearance.terminal-theme'),
  terminalFontSize: surfaces('appearance.terminal-font-size'),
  terminalFontFamily: surfaces('appearance.terminal-font-family'),
  terminalFontWeight: surfaces('appearance.terminal-font-weight'),
  terminalFontWeightBold: surfaces('appearance.terminal-bold-weight'),
  terminalShell: surfaces('general.terminal-shell'),
  worktreeRoot: surfaces('general.worktree-root'),
  favoriteTerminalThemes: surfaces('appearance.favorite-terminal-themes'),
  statusLineSegments: surfaces('appearance.status-line-segments'),
  loadLocalSkills: surfaces('general.load-local-skills'),
  loadHarnessAssets: surfaces('general.load-harness-assets'),
  windowsLocalShell: surfaces('general.windows-local-shell'),
  exploreFoldEnabled: excluded(
    'Explore-fold is a desktop session preference, not an Enso capability.'
  ),
  rtkEnabled: excluded('RTK command compression is a desktop session preference.'),
  longCacheRetention: excluded('Prompt cache TTL is a device-local request cost preference.'),
  persistentModeEnabled: excluded('Device-local opt-in to long-running reasoning.'),
  agy: excluded('Device-local Antigravity CLI path and permission skip.'),
  computerPreview: excluded('Computer picture-in-picture is a desktop display preference.'),
  computerAllowAllApps: excluded('Computer app trust is a device-local security preference.'),
  remoteScreenEnabled: excluded(
    'Remote screen control trust is a device-local security preference.'
  ),
  remoteScreenLockView: excluded(
    'Lock screen picture while the computer is locked is a device-local security preference.'
  ),
  remoteScreenLockInput: excluded(
    'Lock screen password input is a device-local security preference.'
  ),
  openLinksInBuiltinBrowser: excluded(
    'Chat link opening target is a desktop UI preference, not an Enso capability.'
  ),
  memoryEmbeddingModel: excluded('Memory embedding model choice is a desktop preference.'),
  memoryEmbeddingAutoDownload: excluded('Memory model download policy is a device preference.'),
  memoryModelIdleMinutes: excluded('Memory model idle unloading policy is a device preference.'),
  memoryEmbeddingRemoteProviderId: excluded(
    'Memory remote embedding provider is a device-local reference.'
  ),
  memoryDistillEnabled: excluded('Memory auto-distillation preference; not an Enso capability.'),
  memoryDeepDreamEnabled: excluded(
    'Deep agentic memory dreaming preference; not an Enso capability.'
  ),
  memoryDistillReasoning: excluded(
    'Memory consolidation reasoning depth preference; not an Enso capability.'
  ),
  memoryDistillWindowMinutes: excluded(
    'Memory distillation batching window; not an Enso capability.'
  ),
  memoryDecayEnabled: excluded('Memory forgetting preference; not an Enso capability.'),
  memoryDecayArchiveCandidates: excluded('Memory forgetting preference; not an Enso capability.'),
  memoryDecayAutoArchive: excluded('Memory forgetting preference; not an Enso capability.'),
  memoryDecayStaleDays: excluded('Memory forgetting preference; not an Enso capability.'),
  memoryDecayMaxImportance: excluded('Memory forgetting preference; not an Enso capability.'),
  memoryDecayIntervalDays: excluded('Memory forgetting preference; not an Enso capability.'),
  memoryKgEnabled: excluded('Memory entity-graph extraction preference; not an Enso capability.'),
  memoryReconcileEnabled: excluded('Memory conflict review preference; not an Enso capability.'),
  memoryDispatchRecallEnabled: excluded(
    'Secretary dispatch memory recall preference; not an Enso capability.'
  ),
  protectedActionsInCode: excluded(
    'Protected-action confirmation floor for Code sessions; desktop safety preference.'
  ),
  dcgEnabled: excluded('dcg command guard depends on a device-local binary.'),
  dcgProcessGuard: excluded('dcg command guard depends on a device-local binary.'),
  botModeEnabled: excluded('Experimental Bot mode toggle; device-local, not an Enso capability.'),
  scratchSessionsEnabled: excluded(
    'Experimental temporary chats toggle; device-local, not an Enso capability.'
  ),
  dropShelfEnabled: excluded('Experimental macOS drop shelf toggle; device-local window.'),
  secretaryEnabled: excluded(
    'Experimental secretary agent toggle; device-local, not an Enso capability.'
  ),
  secretaryContextGenerationsEnabled: excluded(
    'Experimental secretary context generations toggle; device-local, not an Enso capability.'
  ),
  botMaxRunningTurns: excluded('Device-local Bot concurrency limit; not an Enso capability.'),
  botDiscussModeEnabled: excluded(
    'Experimental Bot group discussion toggle; device-local, not an Enso capability.'
  ),
  botRouteClassifier: excluded('Bot group smart-routing model preference; not an Enso capability.'),
  botAssistantModel: excluded('Bot helper-task model preference; not an Enso capability.'),
  editMode: excluded('File edit mode is a desktop session preference, not an Enso capability.'),
  compactStrategy: excluded('Context compaction is a desktop session preference.'),
  smartCompactEnabled: excluded(
    'Verified smart compaction is a desktop session preference, not an Enso capability.'
  ),
  smartCompactModel: excluded(
    'Verified smart compaction model is a desktop session preference, not an Enso capability.'
  ),
  smartCompactMode: excluded(
    'Verified smart compaction mode is a desktop session preference, not an Enso capability.'
  ),
  continuousMemoryTrigger: excluded(
    'Continuous memory compaction trigger is a desktop session preference, not an Enso capability.'
  ),
  backgroundCompaction: excluded(
    'Background compaction is a desktop session preference, not an Enso capability.'
  ),
  autoUpdate: surfaces('general.automatic-updates'),
  autoRestartForUpdate: excluded('Device auto-restart update policy; not an Enso capability.'),
  updateChannel: excluded('Device update channel policy; not an Enso capability.'),
  pluginAutoUpdate: excluded(
    'Automatic Enso plugin updates are a device-local preference, not an Enso capability.'
  ),
  pluginLoggingEnabled: excluded(
    'Device-local plugin logging diagnostics switch, not an Enso capability.'
  ),
  appLoggingEnabled: excluded(
    'Device-local app logging diagnostics switch, not an Enso capability.'
  ),
  proxyMode: surfaces('general.proxy-mode'),
  customProxyUrl: surfaces('general.custom-proxy-url'),
  networkResilience: excluded(
    'Device-local HTTP transport resilience (concurrency and HTTP/1.1 downgrade).'
  ),
  customCaCertPath: excluded('Device-local CA certificate file path for TLS trust.'),
  gitExecutablePath: excluded('Device-local git executable path; not an Enso capability.'),
  wincExecutablePath: excluded('Device-local Winc executable path; not an Enso capability.'),
  openChangesOnFileEdit: excluded('Renderer side-panel preference; not an Enso capability.'),
  filesShowHiddenEntries: excluded(
    'Device-local file tree and search visibility preference; not an Enso capability.'
  ),
  fileOpenRules: excluded('Device-local user file opening preferences; not an Enso capability.'),
  contextMenuOpen: excluded('Device-local preference for right-clicking chat file links.'),
  compactReadOnlyTools: excluded('Renderer timeline density preference; not an Enso capability.'),
  pinnedModels: excluded('Renderer model picker starred list; not an Enso capability.'),
  recentModels: excluded('Renderer model picker recently used list; not an Enso capability.'),
  expandLiveEdits: excluded('Renderer timeline expansion preference; not an Enso capability.'),
  expandLiveReasoning: excluded(
    'Renderer timeline reasoning expansion preference; not an Enso capability.'
  ),
  autoExpandImageViews: excluded(
    'Renderer image_view expansion preference; not an Enso capability.'
  ),
  autoCollapseTurns: excluded('Renderer timeline collapse preference; not an Enso capability.'),
  autoCollapseOldTurns: excluded('Renderer timeline collapse preference; not an Enso capability.'),
  autoCollapseOldTurnsHours: excluded(
    'Renderer timeline collapse preference; not an Enso capability.'
  ),
  pureModeEnabled: excluded('Renderer timeline density preference; not an Enso capability.'),
  pureModeKeepTurns: excluded('Renderer timeline density preference; not an Enso capability.'),
  turnCollapseRetentionDays: excluded(
    'Renderer timeline density preference; not an Enso capability.'
  ),
  planApprovalFullText: excluded(
    'Renderer plan review display preference; not an Enso capability.'
  ),
  quoteSelectionButton: excluded(
    'Renderer floating quote button preference; not an Enso capability.'
  ),
  reminderBarVisible: excluded(
    'Renderer reminder bar visibility preference; scheduling is unaffected.'
  ),
  composerToolbar: excluded(
    'Renderer composer toolbar pin/order preference; not an Enso capability.'
  ),
  pastedTextFileMinChars: excluded(
    'Renderer paste-to-file threshold preference; not an Enso capability.'
  ),
  collapseCompletedActivity: excluded(
    'Renderer timeline collapse preference; not an Enso capability.'
  ),
  collapseLiveActivity: excluded('Renderer timeline collapse preference; not an Enso capability.'),
  liveActivityFoldDelaySec: excluded(
    'Renderer timeline collapse delay preference; not an Enso capability.'
  ),
  pinUnfinishedTodos: excluded('Renderer pinned todo bar preference; not an Enso capability.'),
  headerSessionTabs: excluded(
    'Renderer title bar session tabs preference; not an Enso capability.'
  ),
  headerRecentMinutes: excluded(
    'Renderer title bar session tabs preference; not an Enso capability.'
  ),
  chatWide: excluded('Renderer chat column width preference; not an Enso capability.'),
  navRailSide: excluded('Renderer turn-mark position preference; not an Enso capability.'),
  chatTypography: excluded('Renderer conversation typography preference; not an Enso capability.'),
  notifyMainAgentOnly: excluded(
    'Desktop/phone completion notification preference; not an Enso capability.'
  ),
  maxActiveCoworkers: excluded('Desktop coworker capacity preference; not an Enso capability.'),
  subagentRequestBudget: excluded(
    'Desktop subagent run budget preference; not an Enso capability.'
  ),
  autoRetryLimit: excluded('Desktop transient-error retry preference; not an Enso capability.'),
  privacyMasking: excluded('Device-local privacy masking rules; must not be agent-editable.'),
  shell: excluded('Device-local command time limits and rollback switch; edited in settings.json.'),
  sshTimeoutSeconds: excluded('Device SSH network preference; not an Enso capability.'),
  generationStallTimeoutMin: excluded('Renderer stall-abort preference; not an Enso capability.'),
  autoArchiveIdleDays: excluded('Renderer sidebar archive preference; not an Enso capability.'),
  autoArchiveMergedWorktrees: excluded(
    'Renderer sidebar archive preference; not an Enso capability.'
  ),
  autoDeleteArchivedDays: excluded('Renderer sidebar archive preference; not an Enso capability.'),
  activeRetentionMinutes: excluded('Renderer sidebar Active preference; not an Enso capability.'),
  providers: surfaces('providers.list'),
  defaultModel: surfaces('providers.default-model'),
  defaultModelFollowLast: surfaces('providers.default-model'),
  defaultReasoningEnabled: surfaces('providers.default-model'),
  defaultThinkingLevel: surfaces('providers.default-model'),
  titleSummaryEnabled: excluded('Conversation title summary preference; not an Enso capability.'),
  toolBatchLabelEnabled: excluded('Tool batch label summary preference; not an Enso capability.'),
  intentPredictionEnabled: excluded(
    'Composer intent prediction ghost-text preference; not an Enso capability.'
  ),
  titleSummaryModel: excluded('Conversation title summary preference; not an Enso capability.'),
  toolBatchLabelModel: excluded('Tool batch label model preference; not an Enso capability.'),
  intentPredictionModel: excluded(
    'Composer intent prediction model preference; not an Enso capability.'
  ),
  gitCommitModel: excluded('Changes panel AI commit message model; not an Enso capability.'),
  gitCommitPromptCustomized: excluded(
    'Changes panel AI commit message prompt flag; not an Enso capability.'
  ),
  imageGenerationModel: excluded(
    'Independent image generation model preference; not an Enso capability.'
  ),
  memoryDistillModel: excluded('Memory distillation model preference; not an Enso capability.'),
  memoryLanguage: excluded('Memory output language preference; not an Enso capability.'),
  memoryChatModel: excluded('Memory local/remote chat model preference; not an Enso capability.'),
  approvalReviewer: excluded('Assistant approval reviewer model; desktop settings only.'),
  classifierModel: excluded('Global classifier model preference; desktop settings only.'),
  classifierTimeoutMs: excluded('Global classifier timeout preference; desktop settings only.'),
  approvalAutoManage: excluded('Assistant approval auto-manage opt-in; desktop settings only.'),
  approvalAllowThreshold: excluded('Assistant approval allow threshold; desktop settings only.'),
  lastApprovalMode: excluded('Last used approval mode is a desktop session preference.'),
  skills: surfaces('skills.list'),
  disabledBuiltinSkills: excluded('Built-in skill toggles in Settings → Skills.'),
  mcpServers: surfaces('mcp.list'),
  instructions: surfaces('instructions.list'),
  presets: surfaces('presets.list'),
  defaultPresetId: surfaces('presets.set-default'),
  agentTypes: surfaces('agent-types.list'),
  subagentModelsEnabled: surfaces('providers.subagent-models.toggle'),
  subagentModels: surfaces('providers.subagent-models'),
  virtualModels: excluded('virtual model routing is configured in the settings UI only'),
  disabledBuiltinAgentTypes: surfaces('agent-types.toggle-builtin'),
  disabledBuiltinTools: surfaces('tools.toggle-builtin'),
  webSearchChain: surfaces('tools.toggle-builtin'),
  exaApiKey: surfaces('tools.toggle-builtin'),
  disabledWorkflowPresets: excluded('Built-in workflow preset toggles in the settings page.'),
  subagentAllowedModes: surfaces('tools.toggle-builtin'),
  onboarded: surfaces('onboarding.complete'),
  uiStyleOnboarded: excluded('Device-local post-upgrade UI style onboarding state.'),
  keybindings: surfaces('general.keybindings.list'),
  projects: surfaces('projects.list'),
  projectGroups: surfaces('projects.list'),
  usageModelPricing: excluded(
    'Local usage cost override for Settings → Usage; desktop-only estimate, not an Enso capability.'
  ),
  // 背景图属纯外观装饰，目前未开放为面向 Enso 的产品能力（需要时再建 catalog 条目）。
  backgroundImageEnabled: excluded('Appearance-only background decoration.'),
  backgroundSourceType: excluded('Appearance-only background decoration.'),
  backgroundImagePath: excluded('Appearance-only background decoration.'),
  backgroundFolderPath: excluded('Appearance-only background decoration.'),
  backgroundUrlPath: excluded('Appearance-only background decoration.'),
  backgroundRandomEnabled: excluded('Appearance-only background decoration.'),
  backgroundRandomInterval: excluded('Appearance-only background decoration.'),
  backgroundOpacity: excluded('Appearance-only background decoration.'),
  backgroundBlur: excluded('Appearance-only background decoration.'),
  backgroundBrightness: excluded('Appearance-only background decoration.'),
  backgroundSaturation: excluded('Appearance-only background decoration.'),
  backgroundMask: excluded('Appearance-only background decoration.'),
  borderOpacity: excluded('Appearance-only border decoration.'),
  backgroundComposerOpacity: excluded('Appearance-only background decoration.'),
  backgroundCodeOpacity: excluded('Appearance-only background decoration.'),
  backgroundSizeMode: excluded('Appearance-only background decoration.'),
  backgroundRefreshNonce: excluded('Internal repaint nonce; not user-facing state.'),
} satisfies Record<SettingsDataKey, CoverageDisposition>;

/** SettingsState 新增 action 时，此 Record 会在编译期要求登记或明确排除。 */
export const SETTINGS_ACTION_COVERAGE = {
  setTheme: surfaces('appearance.theme'),
  setThemeId: excluded('Theme gallery choice may reference a device-local plugin theme.'),
  setAccentColor: surfaces('appearance.accent'),
  setUiStyle: excluded('Experimental desktop UI style toggle in Settings → Appearance.'),
  setNativeLiquidGlass: excluded(
    'Device-local macOS native Liquid Glass toggle in Settings → Appearance.'
  ),
  setUserCssEnabled: excluded('User CSS injects a device-local user.css file.'),
  setLanguage: surfaces('general.language'),
  setTerminalTheme: surfaces('appearance.terminal-theme'),
  setTerminalFontSize: surfaces('appearance.terminal-font-size'),
  setTerminalFontFamily: surfaces('appearance.terminal-font-family'),
  setTerminalFontWeight: surfaces('appearance.terminal-font-weight'),
  setTerminalFontWeightBold: surfaces('appearance.terminal-bold-weight'),
  setTerminalShell: surfaces('general.terminal-shell'),
  setWorktreeRoot: surfaces('general.worktree-root'),
  toggleFavoriteTerminalTheme: surfaces('appearance.favorite-terminal-themes'),
  setLoadLocalSkills: surfaces('general.load-local-skills'),
  setLoadHarnessAssets: surfaces('general.load-harness-assets'),
  setWindowsLocalShell: surfaces('general.windows-local-shell'),
  setExploreFoldEnabled: excluded(
    'Explore-fold is a desktop session preference, not an Enso capability.'
  ),
  setRtkEnabled: excluded('RTK command compression is a desktop session preference.'),
  setLongCacheRetention: excluded('Prompt cache TTL is a device-local request cost preference.'),
  setPersistentModeEnabled: excluded('Device-local opt-in to long-running reasoning.'),
  setAgy: excluded('Device-local Antigravity CLI path and permission skip.'),
  setComputerPreview: excluded('Computer picture-in-picture is a desktop display preference.'),
  setComputerAllowAllApps: excluded('Computer app trust is a device-local security preference.'),
  setRemoteScreenEnabled: excluded(
    'Remote screen control trust is a device-local security preference.'
  ),
  setRemoteScreenLockView: excluded(
    'Lock screen picture while the computer is locked is a device-local security preference.'
  ),
  setRemoteScreenLockInput: excluded(
    'Lock screen password input is a device-local security preference.'
  ),
  setOpenLinksInBuiltinBrowser: excluded(
    'Chat link opening target is a desktop UI preference, not an Enso capability.'
  ),
  setProtectedActionsInCode: excluded(
    'Protected-action confirmation floor for Code sessions; desktop safety preference.'
  ),
  setDcgEnabled: excluded('dcg command guard depends on a device-local binary.'),
  setDcgProcessGuard: excluded('dcg command guard depends on a device-local binary.'),
  setMemoryEmbeddingModel: excluded('Memory embedding model choice is a desktop preference.'),
  setMemoryEmbeddingAutoDownload: excluded('Memory model download policy is a device preference.'),
  setMemoryModelIdleMinutes: excluded('Memory model idle unloading policy is a device preference.'),
  setMemoryEmbeddingRemoteProviderId: excluded(
    'Memory remote embedding provider is a device-local reference.'
  ),
  setMemoryDistillEnabled: excluded('Memory auto-distillation preference; not an Enso capability.'),
  setMemoryDeepDreamEnabled: excluded(
    'Deep agentic memory dreaming preference; not an Enso capability.'
  ),
  setMemoryDistillReasoning: excluded(
    'Memory consolidation reasoning depth preference; not an Enso capability.'
  ),
  setMemoryDistillWindowMinutes: excluded(
    'Memory distillation batching window; not an Enso capability.'
  ),
  setMemoryDecayEnabled: excluded('Memory forgetting preference; not an Enso capability.'),
  setMemoryDecayArchiveCandidates: excluded(
    'Memory forgetting preference; not an Enso capability.'
  ),
  setMemoryDecayAutoArchive: excluded('Memory forgetting preference; not an Enso capability.'),
  setMemoryDecayStaleDays: excluded('Memory forgetting preference; not an Enso capability.'),
  setMemoryDecayMaxImportance: excluded('Memory forgetting preference; not an Enso capability.'),
  setMemoryDecayIntervalDays: excluded('Memory forgetting preference; not an Enso capability.'),
  setMemoryKgEnabled: excluded(
    'Memory entity-graph extraction preference; not an Enso capability.'
  ),
  setMemoryReconcileEnabled: excluded('Memory conflict review preference; not an Enso capability.'),
  setMemoryDispatchRecallEnabled: excluded(
    'Secretary dispatch memory recall preference; not an Enso capability.'
  ),
  setBotModeEnabled: excluded(
    'Experimental Bot mode toggle; device-local, not an Enso capability.'
  ),
  setScratchSessionsEnabled: excluded(
    'Experimental temporary chats toggle; device-local, not an Enso capability.'
  ),
  setDropShelfEnabled: excluded('Experimental macOS drop shelf toggle; device-local window.'),
  setSecretaryEnabled: excluded(
    'Experimental secretary agent toggle; device-local, not an Enso capability.'
  ),
  setSecretaryContextGenerationsEnabled: excluded(
    'Experimental secretary context generations toggle; device-local, not an Enso capability.'
  ),
  setBotRouteClassifier: excluded(
    'Bot group smart-routing model preference; not an Enso capability.'
  ),
  setBotAssistantModel: excluded('Bot helper-task model preference; not an Enso capability.'),
  setBotMaxRunningTurns: excluded('Device-local Bot concurrency limit; not an Enso capability.'),
  setBotDiscussModeEnabled: excluded(
    'Experimental Bot group discussion toggle; device-local, not an Enso capability.'
  ),
  setEditMode: excluded('File edit mode is a desktop session preference, not an Enso capability.'),
  setCompactStrategy: excluded('Context compaction is a desktop session preference.'),
  setSmartCompactEnabled: excluded(
    'Verified smart compaction is a desktop session preference, not an Enso capability.'
  ),
  setSmartCompactModel: excluded(
    'Verified smart compaction model is a desktop session preference, not an Enso capability.'
  ),
  setSmartCompactMode: excluded(
    'Verified smart compaction mode is a desktop session preference, not an Enso capability.'
  ),
  setContinuousMemoryTrigger: excluded(
    'Continuous memory compaction trigger is a desktop session preference, not an Enso capability.'
  ),
  setBackgroundCompaction: excluded(
    'Background compaction is a desktop session preference, not an Enso capability.'
  ),
  setAutoUpdate: surfaces('general.automatic-updates'),
  setAutoRestartForUpdate: excluded('Device auto-restart update policy; not an Enso capability.'),
  setUpdateChannel: excluded('Device update channel policy; not an Enso capability.'),
  setPluginAutoUpdate: excluded(
    'Automatic Enso plugin updates are a device-local preference, not an Enso capability.'
  ),
  setPluginLoggingEnabled: excluded(
    'Device-local plugin logging diagnostics switch, not an Enso capability.'
  ),
  setAppLoggingEnabled: excluded(
    'Device-local app logging diagnostics switch, not an Enso capability.'
  ),
  setProxyMode: surfaces('general.proxy-mode'),
  setCustomProxyUrl: surfaces('general.custom-proxy-url'),
  setNetworkResilience: excluded(
    'Device-local HTTP transport resilience (concurrency and HTTP/1.1 downgrade).'
  ),
  setCustomCaCertPath: excluded('Device-local CA certificate file path for TLS trust.'),
  setGitExecutablePath: excluded('Device-local git executable path; not an Enso capability.'),
  setWincExecutablePath: excluded('Device-local Winc executable path; not an Enso capability.'),
  setOpenChangesOnFileEdit: excluded('Renderer side-panel preference; not an Enso capability.'),
  setFileOpenRules: excluded('Device-local user file opening preferences; not an Enso capability.'),
  setContextMenuOpen: excluded('Device-local preference for right-clicking chat file links.'),
  setFilesShowHiddenEntries: excluded(
    'Device-local file tree and search visibility preference; not an Enso capability.'
  ),
  setCompactReadOnlyTools: excluded(
    'Renderer timeline density preference; not an Enso capability.'
  ),
  togglePinnedModel: excluded('Renderer model picker starred list; not an Enso capability.'),
  recordRecentModel: excluded('Renderer model picker recently used list; not an Enso capability.'),
  removeRecentModel: excluded('Renderer model picker recently used list; not an Enso capability.'),
  setExpandLiveEdits: excluded('Renderer timeline expansion preference; not an Enso capability.'),
  setExpandLiveReasoning: excluded(
    'Renderer timeline reasoning expansion preference; not an Enso capability.'
  ),
  setAutoExpandImageViews: excluded(
    'Renderer image_view expansion preference; not an Enso capability.'
  ),
  setAutoCollapseTurns: excluded('Renderer timeline collapse preference; not an Enso capability.'),
  setAutoCollapseOldTurns: excluded(
    'Renderer timeline collapse preference; not an Enso capability.'
  ),
  setAutoCollapseOldTurnsHours: excluded(
    'Renderer timeline collapse preference; not an Enso capability.'
  ),
  setPureModeEnabled: excluded('Renderer timeline density preference; not an Enso capability.'),
  setPureModeKeepTurns: excluded('Renderer timeline density preference; not an Enso capability.'),
  setTurnCollapseRetentionDays: excluded(
    'Renderer timeline density preference; not an Enso capability.'
  ),
  setPlanApprovalFullText: excluded(
    'Renderer plan review display preference; not an Enso capability.'
  ),
  setQuoteSelectionButton: excluded(
    'Renderer floating quote button preference; not an Enso capability.'
  ),
  setReminderBarVisible: excluded(
    'Renderer reminder bar visibility preference; scheduling is unaffected.'
  ),
  setComposerToolbar: excluded(
    'Renderer composer toolbar pin/order preference; not an Enso capability.'
  ),
  setPastedTextFileMinChars: excluded(
    'Renderer paste-to-file threshold preference; not an Enso capability.'
  ),
  setCollapseCompletedActivity: excluded(
    'Renderer timeline collapse preference; not an Enso capability.'
  ),
  setCollapseLiveActivity: excluded(
    'Renderer timeline collapse preference; not an Enso capability.'
  ),
  setLiveActivityFoldDelaySec: excluded(
    'Renderer timeline collapse delay preference; not an Enso capability.'
  ),
  setPinUnfinishedTodos: excluded('Renderer pinned todo bar preference; not an Enso capability.'),
  setHeaderSessionTabs: excluded(
    'Renderer title bar session tabs preference; not an Enso capability.'
  ),
  setHeaderRecentMinutes: excluded(
    'Renderer title bar session tabs preference; not an Enso capability.'
  ),
  setChatWide: excluded('Renderer chat column width preference; not an Enso capability.'),
  setNavRailSide: excluded('Renderer turn-mark position preference; not an Enso capability.'),
  setChatTypography: excluded(
    'Renderer conversation typography preference; not an Enso capability.'
  ),
  resetChatTypography: excluded(
    'Renderer conversation typography preference; not an Enso capability.'
  ),
  setNotifyMainAgentOnly: excluded(
    'Desktop/phone completion notification preference; not an Enso capability.'
  ),
  setMaxActiveCoworkers: excluded('Desktop coworker capacity preference; not an Enso capability.'),
  setSubagentRequestBudget: excluded(
    'Desktop subagent run budget preference; not an Enso capability.'
  ),
  setAutoRetryLimit: excluded('Desktop transient-error retry preference; not an Enso capability.'),
  setPrivacyMasking: excluded('Device-local privacy masking rules; must not be agent-editable.'),
  setSshTimeoutSeconds: excluded('Device SSH network preference; not an Enso capability.'),
  setGenerationStallTimeoutMin: excluded(
    'Renderer stall-abort preference; not an Enso capability.'
  ),
  setAutoArchiveIdleDays: excluded('Renderer sidebar archive preference; not an Enso capability.'),
  setAutoArchiveMergedWorktrees: excluded(
    'Renderer sidebar archive preference; not an Enso capability.'
  ),
  setAutoDeleteArchivedDays: excluded(
    'Renderer sidebar archive preference; not an Enso capability.'
  ),
  setActiveRetentionMinutes: excluded(
    'Renderer sidebar Active preference; not an Enso capability.'
  ),
  setStatusLineSegments: surfaces('appearance.status-line-segments'),
  toggleStatusLineSegment: surfaces('appearance.status-line-segments'),
  setDefaultModel: surfaces('providers.default-model'),
  setDefaultModelFollowLast: surfaces('providers.default-model'),
  rememberDefaultModelFromSelection: excluded(
    'Follow-last default model is updated from the chat picker.'
  ),
  setDefaultReasoningEnabled: surfaces('providers.default-model'),
  setDefaultThinkingLevel: surfaces('providers.default-model'),
  setTitleSummaryEnabled: excluded(
    'Conversation title summary preference; not an Enso capability.'
  ),
  setToolBatchLabelEnabled: excluded(
    'Tool batch label summary preference; not an Enso capability.'
  ),
  setIntentPredictionEnabled: excluded(
    'Composer intent prediction ghost-text preference; not an Enso capability.'
  ),
  setTitleSummaryModel: excluded('Conversation title summary preference; not an Enso capability.'),
  setToolBatchLabelModel: excluded('Tool batch label model preference; not an Enso capability.'),
  setIntentPredictionModel: excluded(
    'Composer intent prediction model preference; not an Enso capability.'
  ),
  setGitCommitModel: excluded('Changes panel AI commit message model; not an Enso capability.'),
  setGitCommitPromptCustomized: excluded(
    'Changes panel AI commit message prompt flag; not an Enso capability.'
  ),
  setImageGenerationModel: excluded('Default image generation model; desktop settings only.'),
  setMemoryDistillModel: excluded('Memory distillation model preference; not an Enso capability.'),
  setMemoryLanguage: excluded('Memory output language preference; not an Enso capability.'),
  setMemoryChatModel: excluded(
    'Memory local/remote chat model preference; not an Enso capability.'
  ),
  setApprovalReviewer: excluded('Assistant approval reviewer model; desktop settings only.'),
  setClassifierModel: excluded('Global classifier model preference; desktop settings only.'),
  setClassifierTimeoutMs: excluded('Global classifier timeout preference; desktop settings only.'),
  setApprovalAutoManage: excluded('Assistant approval auto-manage opt-in; desktop settings only.'),
  setApprovalAllowThreshold: excluded('Assistant approval allow threshold; desktop settings only.'),
  setLastApprovalMode: excluded('Last used approval mode is a desktop session preference.'),
  revalidateDefaultModel: surfaces('providers.default-model'),
  addProviders: surfaces('providers.add', 'providers.import-local'),
  updateProvider: surfaces(
    'providers.update',
    'providers.toggle-provider',
    'providers.toggle-model'
  ),
  removeProvider: surfaces('providers.remove'),
  addSkills: surfaces('skills.import-local'),
  updateSkill: surfaces('skills.toggle'),
  setSkillsEnabled: surfaces('skills.toggle'),
  removeSkill: surfaces('skills.remove'),
  addMcpServers: surfaces('mcp.import-local'),
  updateMcpServer: surfaces('mcp.edit', 'mcp.toggle'),
  setMcpServersEnabled: surfaces('mcp.toggle'),
  setMcpServersLoadMode: surfaces('mcp.toggle'),
  removeMcpServer: surfaces('mcp.remove'),
  addInstructions: surfaces('instructions.import-local'),
  updateInstruction: surfaces('instructions.toggle', 'instructions.edit-local-copy'),
  removeInstruction: surfaces('instructions.remove'),
  addPreset: surfaces('presets.create'),
  updatePreset: surfaces('presets.edit'),
  removePreset: surfaces('presets.delete'),
  setDefaultPresetId: surfaces('presets.set-default'),
  setSubagentModelsEnabled: surfaces('providers.subagent-models.toggle'),
  addSubagentModel: surfaces('providers.subagent-models.add'),
  updateSubagentModel: surfaces('providers.subagent-models.update'),
  removeSubagentModel: surfaces('providers.subagent-models.remove'),
  setSubagentModels: surfaces('providers.subagent-models.add'),
  moveSubagentModel: surfaces('providers.subagent-models.update'),
  addVirtualModel: excluded('virtual model routing is configured in the settings UI only'),
  updateVirtualModel: excluded('virtual model routing is configured in the settings UI only'),
  removeVirtualModel: excluded('virtual model routing is configured in the settings UI only'),
  addAgentType: surfaces('agent-types.create'),
  updateAgentType: surfaces('agent-types.edit'),
  removeAgentType: surfaces('agent-types.delete'),
  toggleBuiltinAgentType: surfaces('agent-types.toggle-builtin'),
  toggleBuiltinTool: surfaces('tools.toggle-builtin'),
  setWebSearchChain: surfaces('tools.toggle-builtin'),
  setExaApiKey: surfaces('tools.toggle-builtin'),
  toggleWorkflowPreset: excluded('Built-in workflow preset toggles in the settings page.'),
  setSubagentAllowedModes: surfaces('tools.toggle-builtin'),
  setOnboarded: surfaces('onboarding.complete'),
  setUiStyleOnboarded: excluded('Device-local post-upgrade UI style onboarding state.'),
  setKeybinding: surfaces('general.keybindings.set'),
  resetKeybinding: surfaces('general.keybindings.reset'),
  addProject: surfaces('projects.add'),
  createProjectGroup: surfaces('projects.list'),
  updateProjectGroup: surfaces('projects.list'),
  removeProjectGroup: surfaces('projects.list'),
  reorderProjectGroups: surfaces('projects.list'),
  setProjectGroupId: surfaces('projects.list'),
  setProjectAlias: surfaces('projects.list'),
  setProjectDefaultModel: surfaces('projects.list'),
  setProjectDisabledBuiltinTools: surfaces('projects.list'),
  setProjectSubagentAllowedModes: surfaces('projects.list'),
  setProjectTrustedCode: excluded(
    'Trusting project pi extensions is a desktop-only security review.'
  ),
  removeProject: surfaces('projects.remove'),
  setUsageModelPricing: excluded(
    'Local usage cost override for Settings → Usage; desktop-only estimate, not an Enso capability.'
  ),
  removeUsageModelPricing: excluded(
    'Local usage cost override for Settings → Usage; desktop-only estimate, not an Enso capability.'
  ),
  setBackgroundImageEnabled: excluded('Appearance-only background decoration.'),
  setBackgroundSourceType: excluded('Appearance-only background decoration.'),
  setBackgroundImagePath: excluded('Appearance-only background decoration.'),
  setBackgroundFolderPath: excluded('Appearance-only background decoration.'),
  setBackgroundUrlPath: excluded('Appearance-only background decoration.'),
  setBackgroundRandomEnabled: excluded('Appearance-only background decoration.'),
  setBackgroundRandomInterval: excluded('Appearance-only background decoration.'),
  setBackgroundOpacity: excluded('Appearance-only background decoration.'),
  setBackgroundBlur: excluded('Appearance-only background decoration.'),
  setBackgroundBrightness: excluded('Appearance-only background decoration.'),
  setBackgroundSaturation: excluded('Appearance-only background decoration.'),
  setBackgroundMask: excluded('Appearance-only background decoration.'),
  setBorderOpacity: excluded('Appearance-only border decoration.'),
  setBackgroundComposerOpacity: excluded('Appearance-only background decoration.'),
  setBackgroundCodeOpacity: excluded('Appearance-only background decoration.'),
  setBackgroundSizeMode: excluded('Appearance-only background decoration.'),
  toggleBuiltinSkill: excluded('Built-in skill toggle in Settings → Skills.'),
  bumpBackgroundRefresh: excluded('Internal repaint nonce; not user-facing state.'),
} satisfies Record<SettingsActionKey, CoverageDisposition>;

export const BUILTIN_TOOL_COVERAGE: Readonly<Record<string, CoverageDisposition>> = {
  image_generation: excluded(
    'ImageGen uses its dedicated default model; not an Enso app capability.'
  ),
  subagent: surfaces('coding-tools.subagent'),
  workflow: surfaces('coding-tools.workflow'),
  todo: surfaces('coding-tools.todo'),
  ask_user: surfaces('coding-tools.ask-user'),
  background_tasks: surfaces('coding-tools.background-task'),
  browser: surfaces('coding-tools.browser'),
  web: surfaces('coding-tools.web'),
  isolated_sandbox: surfaces('coding-tools.isolated-sandbox'),
  memory: surfaces('coding-tools.memory'),
  computer: surfaces('coding-tools.computer'),
  plan: surfaces('coding-tools.plan'),
  turn_discard: excluded('Context bookkeeping inside the coding agent; not an Enso capability.'),
};

export const BUILTIN_AGENT_TYPE_COVERAGE: Readonly<Record<string, CoverageDisposition>> = {
  scout: surfaces('agent-types.list', 'team.list-agent-types'),
  worker: surfaces('agent-types.list', 'team.list-agent-types'),
  reviewer: surfaces('agent-types.list', 'team.list-agent-types'),
  tester: surfaces('agent-types.list', 'team.list-agent-types'),
  browser: surfaces('agent-types.list', 'team.list-agent-types'),
};

/** 每条 IPC 单独登记；传输/lifecycle 必须逐项给出排除理由，不按目录 blanket 排除。 */
export const IPC_PRODUCT_COVERAGE = {
  SETTINGS_READ: excluded('Internal persistence read; Enso uses typed domain handlers.'),
  SETTINGS_WRITE: excluded('Raw whole-settings write is forbidden to Enso.'),
  SETTINGS_WRITE_KEY: excluded('Raw store-key write is replaced by controlled field patches.'),
  SETTINGS_CHANGED: excluded('Cross-window persistence notification transport.'),
  CONVERSATIONS_PATCH: excluded('Cross-renderer conversation persistence transport.'),
  CONVERSATIONS_READ: excluded('Conversation persistence read; Enso uses typed domain handlers.'),
  CONVERSATIONS_REMOVE: excluded('Conversation persistence delete transport for user removal.'),
  CONVERSATIONS_REGISTER: excluded('Conversation persistence insert for a newly created root.'),
  CONVERSATIONS_MOVE: excluded('Conversation persistence move between projects.'),
  CONVERSATIONS_IMPORT_PROJECT: excluded(
    'Conversation persistence move or copy of a whole project into another.'
  ),
  CONVERSATIONS_IMPORT_PROJECT_PREVIEW: excluded(
    'Read-only preview for the whole-project conversation import dialog.'
  ),
  PROJECT_REMOVE_EMPTY: excluded('Drops an emptied project from the list after a move.'),
  CONVERSATIONS_RESYNC: excluded('Conversation persistence resync notification transport.'),
  SECRETARY_GET_STATE: excluded('Experimental secretary agent; not an Enso capability.'),
  SECRETARY_STATE_CHANGED: excluded('Experimental secretary agent; not an Enso capability.'),
  SECRETARY_RESOLVE_PROPOSAL: excluded('Experimental secretary agent; not an Enso capability.'),
  SECRETARY_REFERENCE_CONVERSATIONS: excluded(
    'Experimental secretary agent; not an Enso capability.'
  ),
  SECRETARY_TODO_MUTATE: excluded('Experimental secretary agent; not an Enso capability.'),
  SECRETARY_DISMISS_RESULT: excluded('Experimental secretary agent; not an Enso capability.'),
  SECRETARY_DISMISS_PENDING: excluded('Experimental secretary agent; not an Enso capability.'),
  SECRETARY_MARK_RESULT: excluded('Experimental secretary agent; not an Enso capability.'),
  SECRETARY_STOP_TASKS: excluded('Experimental secretary agent; not an Enso capability.'),
  SECRETARY_GOAL_ACTION: excluded('Experimental secretary agent; not an Enso capability.'),
  SECRETARY_QUEUED_START: excluded('Experimental secretary agent; not an Enso capability.'),
  SECRETARY_QUEUED_CANCEL: excluded('Experimental secretary agent; not an Enso capability.'),
  SECRETARY_SCHEDULES_LIST: excluded('Experimental secretary agent; not an Enso capability.'),
  SECRETARY_SCHEDULE_REMOVE: excluded('Experimental secretary agent; not an Enso capability.'),
  SECRETARY_GET_PROFILE: excluded('Experimental secretary agent; not an Enso capability.'),
  SECRETARY_SAVE_PROFILE: excluded('Experimental secretary agent; not an Enso capability.'),
  SECRETARY_RESET_PROFILE: excluded('Experimental secretary agent; not an Enso capability.'),
  SECRETARY_SET_AVATAR: excluded('Experimental secretary agent; not an Enso capability.'),
  SECRETARY_SKILLS_LIST: excluded('Experimental secretary agent; not an Enso capability.'),
  SECRETARY_SKILL_DELETE: excluded('Experimental secretary agent; not an Enso capability.'),
  SECRETARY_SKILL_SET_ENABLED: excluded('Experimental secretary agent; not an Enso capability.'),
  SECRETARY_SKILL_READ: excluded('Experimental secretary agent; not an Enso capability.'),
  SECRETARY_TOOLS_LIST: excluded('Experimental secretary agent; not an Enso capability.'),
  SECRETARY_TOOL_DELETE: excluded('Experimental secretary agent; not an Enso capability.'),
  SECRETARY_TOOL_TEST: excluded('Experimental secretary agent; not an Enso capability.'),
  SECRETARY_TAKEOVER_REVOKE: excluded('Experimental secretary agent; not an Enso capability.'),
  SECRETARY_TAKEOVERS_LIST: excluded('Experimental secretary agent; not an Enso capability.'),
  SECRETARY_UNTRACKED_LIST: excluded('Experimental secretary agent; not an Enso capability.'),
  SECRETARY_UNTRACKED_REMOVE: excluded('Experimental secretary agent; not an Enso capability.'),
  SECRETARY_FEED: excluded('Experimental secretary agent; not an Enso capability.'),
  SECRETARY_DAILY: excluded('Experimental secretary agent; not an Enso capability.'),
  SECRETARY_DONE_REPORT: excluded('Experimental secretary agent; not an Enso capability.'),
  SECRETARY_CONTACT_STATE: excluded('Experimental secretary agent; not an Enso capability.'),
  SECRETARY_CONTACT_CHANGED: excluded('Experimental secretary agent; not an Enso capability.'),
  SECRETARY_CONTACT_BIND: excluded('Experimental secretary agent; not an Enso capability.'),
  SECRETARY_CONTACT_CANCEL: excluded('Experimental secretary agent; not an Enso capability.'),
  SECRETARY_CONTACT_UNBIND: excluded('Experimental secretary agent; not an Enso capability.'),
  SECRETARY_CONTACT_FORGET_BOT: excluded('Experimental secretary agent; not an Enso capability.'),
  SECRETARY_CONTACT_TEST: excluded('Experimental secretary agent; not an Enso capability.'),
  SECRETARY_CONTACT_SETTINGS: excluded('Experimental secretary agent; not an Enso capability.'),
  SECRETARY_CONTACT_GITHUB_SUGGEST: excluded(
    'Experimental secretary agent; not an Enso capability.'
  ),
  SECRETARY_CONTACT_FOLLOWING: excluded('Experimental secretary agent; not an Enso capability.'),
  SECRETARY_CONTACT_TELEGRAM_TOPICS: excluded(
    'Experimental secretary agent; not an Enso capability.'
  ),
  SECRETARY_LIST: excluded('Experimental secretary agent; not an Enso capability.'),
  SECRETARY_LIST_CHANGED: excluded('Experimental secretary agent; not an Enso capability.'),
  SECRETARY_CREATE: excluded('Experimental secretary agent; not an Enso capability.'),
  SECRETARY_REORDER: excluded('Experimental secretary agent; not an Enso capability.'),
  SECRETARY_DELETE_PREVIEW: excluded('Experimental secretary agent; not an Enso capability.'),
  SECRETARY_DELETE: excluded('Experimental secretary agent; not an Enso capability.'),
  SECRETARY_TRANSFER: excluded('Experimental secretary agent; not an Enso capability.'),
  SECRETARY_OVERVIEW: excluded('Experimental secretary agent; not an Enso capability.'),
  SECRETARY_OPEN_CONVERSATION: excluded('Experimental secretary agent; not an Enso capability.'),
  SECRETARY_TRIGGERS_LIST: excluded('Experimental secretary agent; not an Enso capability.'),
  SECRETARY_TRIGGERS_CHANGED: excluded('Experimental secretary agent; not an Enso capability.'),
  SECRETARY_TRIGGER_CREATE: excluded('Experimental secretary agent; not an Enso capability.'),
  SECRETARY_TRIGGER_UPDATE: excluded('Experimental secretary agent; not an Enso capability.'),
  SECRETARY_TRIGGER_REMOVE: excluded('Experimental secretary agent; not an Enso capability.'),
  SECRETARY_TRIGGER_ROTATE_TOKEN: excluded('Experimental secretary agent; not an Enso capability.'),
  SECRETARY_TRIGGER_REVEAL_TOKEN: excluded('Experimental secretary agent; not an Enso capability.'),
  SECRETARY_TRIGGER_SET_PORT: excluded('Experimental secretary agent; not an Enso capability.'),
  SECRETARY_TRIGGER_TEST: excluded('Experimental secretary agent; not an Enso capability.'),
  REMOTE_LEADER_CHANGED: excluded('Remote desktop renderer coordination transport.'),
  REMOTE_UPLOAD: excluded('Remote desktop browser upload transport.'),
  CONFIG_SYNC_EXPORT: excluded('Settings-only portable configuration export flow.'),
  CONFIG_SYNC_OPEN_IMPORT: excluded('Settings-only native package picker.'),
  CONFIG_SYNC_PREVIEW_IMPORT: excluded('Settings-only configuration import preview.'),
  CONFIG_SYNC_COMMIT_IMPORT: excluded('Settings-only destructive configuration import commit.'),
  CONFIG_SYNC_CANCEL_IMPORT: excluded('Settings-only import token cleanup.'),
  WINDOW_MINIMIZE: surfaces('window.minimize'),
  WINDOW_MAXIMIZE: surfaces('window.maximize'),
  WINDOW_CLOSE: surfaces('window.close'),
  WINDOW_IS_MAXIMIZED: excluded('Renderer window-state query, not a user product action.'),
  WINDOW_IS_FULLSCREEN: excluded('Renderer window-state query, not a user product action.'),
  WINDOW_SET_TITLE_BAR_APPEARANCE: excluded(
    'Native Windows caption controls follow the renderer theme.'
  ),
  WINDOW_MAXIMIZED_CHANGED: excluded('Renderer window-state event transport.'),
  WINDOW_FULLSCREEN_CHANGED: excluded('Renderer fullscreen-state event transport.'),
  WINDOW_SET_TRAFFIC_LIGHTS_VISIBLE: excluded('macOS title-bar implementation detail.'),
  WINDOW_TOGGLE_FULLSCREEN: excluded(
    'Window fullscreen toggle for the standalone remote desktop window; the product action is remote screen chrome.'
  ),
  WINDOW_REMOTE_SCREEN_OPEN: excluded(
    'Opens or focuses the standalone remote desktop window; the capability is the remote screen itself.'
  ),
  WINDOW_REMOTE_SCREEN_CLOSE: excluded(
    'Closes the standalone remote desktop window from the remote client UI.'
  ),
  WINDOW_REMOTE_SCREEN_IS_OPEN: excluded(
    'Renderer window-state query for the standalone remote desktop window.'
  ),
  WINDOW_REMOTE_SCREEN_CLOSED: excluded(
    'Main-to-remote-client event: the standalone remote desktop window closed.'
  ),
  WINDOW_SET_WORKBENCH_TRANSPARENT: excluded(
    'Desktop workbench transparency toggle for embedded browser holes; not a user product action.'
  ),
  WINDOW_REFRESH_DRAG_REGIONS: excluded(
    'macOS window-shape refresh after a layout change; not a user product action.'
  ),
  WINDOW_RESET_ZOOM: excluded(
    'Desktop window Chromium zoom reset via Main webContents so persisted per-host zoom is cleared.'
  ),
  WINDOW_OPEN_DEV_TOOLS: excluded(
    'Host-only troubleshooting action that opens Chromium DevTools for the local main window.'
  ),
  WINDOW_TOGGLE_SIDEBAR: excluded(
    'Main-to-renderer transport for the macOS View menu; the toggle itself stays in the renderer.'
  ),
  SETTINGS_DEEP_LINK: excluded(
    'Main-to-renderer push for tray, app menu and enso:// settings requests.'
  ),
  SETTINGS_DEEP_LINK_CONSUME: excluded('Main-window handshake for pending settings requests.'),
  WINDOW_POPUP_MENU: excluded('Native application menu popup; renderer chrome only.'),
  WINDOW_TAKE_OPEN_FOLDERS: excluded(
    'Startup handoff that opens a folder chosen in the Windows shell.'
  ),
  WINDOW_OPEN_FOLDER_REQUESTED: excluded(
    'Renderer wake-up for a Windows shell open-folder request.'
  ),
  WINDOW_INSTALL_SHELL_INTEGRATION: excluded(
    'Host-only installer that writes outside userData and may ask for an admin password.'
  ),
  WINDOW_SHELL_INTEGRATION_STATUS: excluded(
    'Host-only read of whether the macOS shell integrations exist on disk.'
  ),
  APP_CLOSE_REQUEST: excluded('Main-to-renderer quit confirm handshake.'),
  APP_CLOSE_RESPONSE: excluded('Renderer-to-main quit confirm handshake.'),
  APP_FLUSH_PERSIST_REQUEST: excluded(
    'Main-to-renderer persist flush before destroying the window.'
  ),
  APP_FLUSH_PERSIST_RESPONSE: excluded('Renderer-to-main persist flush ack.'),
  APP_RESTART_WAITING: excluded(
    'Main-to-renderer overlay: restart, update install or quit waiting for commands, restarting, or resuming sessions.'
  ),
  APP_RESTART_WAITING_GET: excluded(
    'Local main window reads the current restart overlay on mount.'
  ),
  APP_RESTART_FORCE: excluded('Renderer-to-main force quit from the restart wait overlay.'),
  APP_SET_BADGE_COUNT: excluded('Renderer-to-main Dock badge count for waiting conversations.'),
  SYSTEM_RESUMED: excluded(
    'Main-to-renderer system wake broadcast; renderers reset stall heartbeats on it.'
  ),
  DROP_SHELF_STATE: excluded('Main-to-shelf window visual state for the macOS drop shelf.'),
  DROP_SHELF_DROP: excluded('Drop shelf window hands dropped Finder paths to main.'),
  DROP_SHELF_PENDING: excluded('Main-to-renderer ping that drop shelf paths are waiting.'),
  DROP_SHELF_TAKE: excluded('Local main renderer takes paths dropped on the shelf.'),
  PROVIDERS_SCAN_LOCAL: surfaces('providers.import-local'),
  PROVIDERS_COLLECT_IMPORT: excluded('Second phase of the reviewed provider import flow.'),
  PROVIDERS_LIST_MODELS: surfaces('providers.fetch-models'),
  PROVIDERS_TEST: surfaces('providers.test-connection'),
  PROVIDERS_MODEL_META: surfaces('providers.model-meta'),
  PROVIDERS_REFRESH_MODEL_CATALOG: excluded(
    'Settings button refreshes the models.dev snapshot; not an agent capability.'
  ),
  PROVIDERS_CLASSIFIER_MODELS: excluded(
    'classifier models are listed only by the virtual model settings UI'
  ),
  MODEL_DIRECTORY_GET: excluded(
    'Renderer bootstrap for the derived model directory snapshot; settings keep sparse overrides only.'
  ),
  MODEL_DIRECTORY_CHANGED: excluded(
    'Cross-window model directory snapshot transport; not a standalone product capability.'
  ),
  OAUTH_PROVIDERS_LIST: surfaces('providers.oauth.list'),
  OAUTH_LOGIN: surfaces('providers.oauth.login'),
  OAUTH_LOGIN_RESPOND: excluded(
    'Protected OAuth flow prompt transport, not a standalone capability.'
  ),
  OAUTH_LOGIN_CANCEL: surfaces('providers.oauth.cancel-login'),
  OAUTH_LOGIN_REOPEN: surfaces('providers.oauth.reopen-login'),
  OAUTH_LOGOUT: surfaces('providers.oauth.logout'),
  OAUTH_IMPORT_CODEX: excluded(
    'Copies the local Codex ChatGPT login into auth.json; only reachable from the provider wizard UI.'
  ),
  OAUTH_LOGIN_EVENT: excluded('Protected OAuth flow progress transport.'),
  OAUTH_ACCOUNT_INFO: surfaces('providers.oauth.usage'),
  OAUTH_CREDENTIAL_KEYS_LIST: excluded(
    'Renderer bootstrap for public OAuth account keys; no credential values are exposed.'
  ),
  OAUTH_CREDENTIALS_CHANGED: excluded(
    'Cross-window OAuth credential invalidation transport; refresh resolves the product state.'
  ),
  ASSETS_SCAN_LOCAL: surfaces(
    'skills.import-local',
    'mcp.import-local',
    'instructions.import-local'
  ),
  ASSETS_COLLECT_IMPORT: excluded('Second phase of the reviewed asset import flow.'),
  ASSETS_LIST_PROJECT_SKILLS: surfaces('skills.list'),
  ASSETS_LIST_WORKFLOW_PRESETS: excluded(
    'Side panel workflow preset list; runs go through conversations.send.'
  ),
  ASSETS_SKILL_OCCUPANCY: excluded('Settings occupancy estimate from local skill files.'),
  ASSETS_SKILL_READ: surfaces('skills.read-document'),
  ASSETS_SKILL_CONFIG_READ: surfaces('skills.config'),
  ASSETS_SKILL_CONFIG_WRITE: surfaces('skills.config'),
  ASSETS_SKILL_REVEAL: surfaces('skills.reveal'),
  ASSETS_INSTRUCTION_OCCUPANCY: excluded('Settings occupancy estimate from instruction files.'),
  ASSETS_MCP_OCCUPANCY: excluded('Settings occupancy estimate from MCP listTools.'),
  ASSETS_BUILTIN_TOOL_OCCUPANCY: excluded('Settings occupancy estimate from builtin tool schemas.'),
  INSTRUCTIONS_READ: surfaces('instructions.read'),
  INSTRUCTIONS_WRITE: surfaces('instructions.edit-local-copy'),
  INSTRUCTIONS_WRITE_SOURCE: surfaces('instructions.overwrite-source'),
  INSTRUCTIONS_DELETE: surfaces('instructions.remove'),
  WORKFLOW_PRESETS_LIST: excluded('Settings workflow preset editor list.'),
  WORKFLOW_PRESETS_READ: excluded('Settings workflow preset editor load.'),
  WORKFLOW_PRESETS_SAVE: excluded('Settings workflow preset editor save.'),
  WORKFLOW_PRESETS_DELETE: excluded('Settings workflow preset editor delete.'),
  PRESETS_SYSTEM_PROMPT_READ: excluded('Settings-only preset editor content read.'),
  PRESETS_SYSTEM_PROMPT_WRITE: excluded('Settings-only preset editor content write.'),
  PRESETS_FETCH_IMPORT: excluded('Settings-only preset URL import draft fetch.'),
  AGENT_SPAWN: excluded('Lazy worker lifecycle command behind conversation send.'),
  AGENT_PROMPT: surfaces('conversations.send'),
  AGENT_STEER: surfaces('conversations.queue.send-now'),
  AGENT_WITHDRAW_STEER: surfaces('conversations.queue.remove'),
  AGENT_ABORT: surfaces('conversations.abort'),
  AGENT_ABORT_RETRY: surfaces('conversations.abort'),
  AGENT_RETRY: surfaces('conversations.retry-turn'),
  AGENT_UPSTREAM_REPORT_FAILURE: excluded(
    'Internal upstream health gate failure report from renderer.'
  ),
  AGENT_UPSTREAM_RETRY_NOW: surfaces('conversations.retry-turn'),
  AGENT_UPSTREAM_CANCEL: surfaces('conversations.abort'),
  AGENT_UPSTREAM_HEALTH_LIST: excluded('Read-only upstream provider health snapshot query.'),
  AGENT_UPSTREAM_HEALTH_EVENT: excluded('Main-to-renderer upstream provider health push stream.'),
  AGENT_UPSTREAM_WAKE_EVENT: excluded('Main-to-renderer upstream recovery wake signal.'),
  AGENT_EVENT: excluded('Worker-to-renderer event stream transport.'),
  AGENT_SNAPSHOT: excluded('Worker recovery/debug snapshot transport.'),
  AGENT_TAKE_INTERRUPTED_TURNS: excluded(
    'Read-only startup handoff of turns interrupted by app exit; no spawn, no execution rights.'
  ),
  AGENT_CHILD_HISTORY_READ: excluded(
    'Read-only replay of an ended child safe journal; no product capability, no execution rights.'
  ),
  AGENT_CHILD_RUNS_LIST: excluded(
    'Read-only list of a parent conversation child runs; summaries only, no paths, no execution rights.'
  ),
  AGENT_CHILD_RUN_READ: excluded(
    'Read-only replay of one registered child run; path stays in Main, no execution rights.'
  ),
  AGENT_CONVERSATION_RELOAD: excluded(
    'Manual read-only reload of a conversation (live snapshot or safe journal); no spawn, no execution rights.'
  ),
  AGENT_PARENT_HISTORY_TAIL: excluded(
    'Read-only parent jsonl tail/page for cold-open UI; no spawn, no execution rights.'
  ),
  AGENT_PRIOR_GENERATION_PAGE: excluded(
    'Read-only prior generation jsonl page for cross-generation UI timeline; path stays in Main.'
  ),
  AGENT_SUMMARIZE_TITLE: excluded(
    'Fire-and-forget conversation title summarization; single LLM completion, no execution rights.'
  ),
  AGENT_SET_MODEL: surfaces('conversations.set-model'),
  AGENT_SET_THINKING: surfaces('conversations.set-thinking'),
  AGENT_SET_REASONING: surfaces('conversations.set-reasoning'),
  AGENT_APPROVAL_RESPOND: surfaces('conversations.approval.respond'),
  AGENT_SET_APPROVAL_MODE: surfaces('conversations.set-approval-mode'),
  AGENT_SET_PLAN_MODE: excluded(
    'Desktop composer Plan toggle; only restricts tools further, never grants execution rights.'
  ),
  AGENT_PLAN_RESPOND: excluded(
    'Desktop plan review bar decision (approve/revise/discard/finish) for the pending plan of this conversation.'
  ),
  NOTIFICATION_FOCUS_SESSION: surfaces('window.focus-conversation-notification'),
  NOTIFICATION_ACTIVE_SESSION: excluded(
    'Renderer reports the currently viewed conversation id so Main can suppress redundant system notifications; no execution rights.'
  ),
  NOTIFICATION_SHOW: excluded(
    'Host forwards a system notification to remote desktop views; the guest main shows it; no execution rights.'
  ),
  AGENT_SESSION_MUTED: excluded(
    'Renderer reports a conversation mute toggle so Main stops system notifications and paired-device pushes immediately; no execution rights.'
  ),
  AGENT_TASK_STOP: surfaces('conversations.background-task.stop'),
  AGENT_TASK_KEEP: excluded(
    'Desktop task-bar control that marks a running background task as kept (or unkept) so idle hints are suppressed for an hour; no execution rights.'
  ),
  AGENT_TASK_LOG_READ: excluded(
    'Read-only paginated byte-range reader for background task disk logs shown in the desktop/remote task log viewer; no execution rights.'
  ),
  AGENT_TASK_LOG_SEARCH: excluded(
    'Read-only streaming full-log search for background task disk logs shown in the desktop/remote task log viewer; no execution rights.'
  ),
  AGENT_TOOL_BACKGROUND: excluded(
    'Desktop tool-row control that moves a running foreground shell command into a background task; renderer-only, not an Enso capability.'
  ),
  AGENT_SUBAGENT_PROGRESS: excluded(
    'Read-only progress of running subagents shown in the desktop wait row; renderer-only, not an Enso capability.'
  ),
  AGENT_SUBAGENT_PROGRESS_CHANGED: excluded(
    'Main-to-renderer push of running subagent progress snapshots for the desktop wait row.'
  ),
  AGENT_REMINDERS_LIST: excluded(
    'Read-only snapshot of pending session reminders shown in the desktop sidebar and GoalBar; renderer-only, not an Enso capability.'
  ),
  AGENT_REMINDERS_CANCEL: excluded(
    'Desktop ReminderBar, GoalBar and /goal clear control to cancel pending session reminders; renderer-only, not an Enso capability.'
  ),
  AGENT_REMINDERS_SAVE: excluded(
    'Desktop Settings control to create or edit a session reminder; renderer-only, not an Enso capability.'
  ),
  AGENT_REMINDERS_PAUSE: excluded(
    'Desktop Settings and ReminderBar control to pause or resume a session reminder; renderer-only, not an Enso capability.'
  ),
  AGENT_REMINDERS_RUN_NOW: excluded(
    'Desktop Settings control to deliver a session reminder once without changing its schedule; renderer-only, not an Enso capability.'
  ),
  AGENT_REMINDERS_DETAIL: excluded(
    'Read-only full reminder records (including prompts) for the desktop Settings editor; renderer-only, not an Enso capability.'
  ),
  AGENT_REMINDERS_CHANGED: excluded(
    'Main-to-renderer push of pending session reminder updates for the desktop sidebar and GoalBar.'
  ),
  AGENT_WORKFLOW_STOP: excluded('Side panel control to stop a running workflow run.'),
  AGENT_SUBAGENT_STOP: excluded(
    'Desktop TaskBar control to abort a stuck or running subagent; renderer-only, not an Enso capability.'
  ),
  AGENT_REWIND: surfaces('conversations.rewind', 'conversations.rewind-files'),
  AGENT_COMPACT: excluded(
    'Desktop context-window maintenance (/compact and the context panel button); renderer-only, not an Enso capability.'
  ),
  AGENT_FORK: excluded(
    'Desktop parallel-session fork; renderer Command/Timeline only, not an Enso capability.'
  ),
  AGENT_DISMISS_COWORKER: surfaces('team.dismiss-coworker'),
  AGENT_HIRE_COWORKER: surfaces('team.hire-coworker'),
  AGENT_ASK_RESPOND: surfaces('conversations.ask.respond'),
  AGENT_RELEASE: surfaces('conversations.worktree.release'),
  WORKTREE_CREATE: surfaces('conversations.worktree.create'),
  WORKTREE_BIND: excluded(
    'Desktop workspace selection for a fresh conversation; no Enso capability.'
  ),
  WORKTREE_RENAME: excluded('Desktop worktree display name; no Enso capability.'),
  WORKTREE_BRANCHES: excluded('Desktop local branch picker; no Enso capability.'),
  WORKTREE_SWITCH_BRANCH: excluded(
    'Desktop workspace branch mutation with worker freeze; no Enso capability.'
  ),
  WORKTREE_GET: surfaces('conversations.worktree.status'),
  WORKTREE_LIST: surfaces('conversations.worktree.status'),
  WORKTREE_STATUS: surfaces('conversations.worktree.status'),
  WORKTREE_STATUSES: surfaces('conversations.worktree.status'),
  WORKTREE_REMOVE: surfaces('conversations.worktree.remove'),
  WORKTREE_REBUILD: surfaces('conversations.worktree.rebuild'),
  WORKTREE_REPO_CLEAN: surfaces('conversations.worktree.status'),
  AGENT_TYPES_REGISTRY_LIST: surfaces('agent-types.list'),
  AGENT_MODEL_SELECTION_REGISTER: excluded(
    'Renderer submits only model selector ids; Main validates and signs selection binding.'
  ),
  AGENT_DISPATCH_BIND_SOURCE: excluded('One-time sender-bound dispatch authorization transport.'),
  AGENT_DISPATCH: surfaces('team.hire-coworker'),
  AGENT_DISPATCH_EVENT: excluded('Main-owned dispatch phase and terminal event transport.'),
  SOURCE_AUTHORITY_READ: excluded('Main-owned source authority projection read transport.'),
  SOURCE_AUTHORITY_CHANGED: excluded('Main-owned source authority projection broadcast.'),
  SOURCE_PROJECT_CREATE: surfaces('projects.add'),
  SOURCE_PROJECT_SELECT: excluded('Main-owned active project selection transport.'),
  SOURCE_PROJECT_REMOVE: surfaces('projects.remove'),
  SOURCE_CONVERSATION_CREATE: surfaces('conversations.create'),
  SOURCE_CONVERSATION_SELECT: surfaces('conversations.select'),
  SOURCE_CONVERSATION_END: surfaces('conversations.delete'),
  SOURCE_CONVERSATION_REMOVE: surfaces('conversations.delete'),
  SOURCE_CONVERSATION_UPDATE_SELECTION: surfaces('conversations.set-model'),
  SOURCE_CONVERSATION_SET_MEMORY_HIDDEN: surfaces('conversations.memory-hidden'),
  DIALOG_SELECT_DIRECTORY: surfaces('projects.add'),
  PROJECTS_GET_RECENT: surfaces('projects.recent'),
  PROJECTS_LIST_HOST_DIRS: surfaces('projects.add'),
  PROJECTS_CREATE_HOST_DIR: surfaces('projects.add'),
  PROJECTS_SEARCH_HOST_DIRS: surfaces('projects.add'),
  PROJECTS_GIT_CLONE: surfaces('projects.add'),
  PROJECTS_SEARCH_GITHUB_REPOS: surfaces('projects.add'),
  PROJECTS_REVEAL: surfaces('projects.list'),
  PROJECTS_OPEN_IN_APPS: surfaces('projects.list'),
  PROJECTS_GET_ICON: surfaces('projects.list'),
  PROJECTS_GET_ICONS: surfaces('projects.list'),
  PROJECTS_SET_ICON: surfaces('projects.list'),
  PROJECTS_CODE_SOURCES: excluded(
    'Desktop-only review of project pi extensions before trusting them.'
  ),
  FILES_SEARCH: surfaces('conversations.file-mention.attach'),
  FILES_READ: excluded('Internal bounded file reader used by reviewed UI flows.'),
  GIT_DIFF_HEAD: excluded('Internal git working-tree reader for the Changes panel.'),
  GIT_STATUS: excluded('Desktop Changes panel Git status; no Enso capability.'),
  GIT_FILE_DIFF: excluded(
    'Desktop Changes panel staged/unstaged file preview; no Enso capability.'
  ),
  GIT_HISTORY: excluded('Desktop Changes panel commit history pagination; no Enso capability.'),
  GIT_GRAPH_HISTORY: excluded(
    'Desktop Changes panel graph history with remote/base refs; no Enso capability.'
  ),
  GIT_COMMIT_FILES: excluded('Desktop Changes panel historical file list; no Enso capability.'),
  GIT_COMMIT_DIFF: excluded('Desktop Changes panel historical file preview; no Enso capability.'),
  GIT_STAGE: excluded('Desktop Changes panel explicit file staging; no Enso capability.'),
  GIT_UNSTAGE: excluded('Desktop Changes panel explicit file unstaging; no Enso capability.'),
  GIT_DISCARD: excluded('Desktop Changes panel confirmed unstaged discard; no Enso capability.'),
  GIT_COMMIT: excluded('Desktop Changes panel user-authored staged commit; no Enso capability.'),
  GIT_FETCH: excluded('Desktop Changes panel remote fetch; no Enso capability.'),
  GIT_PULL: excluded('Desktop Changes panel fast-forward-only pull; no Enso capability.'),
  GIT_PUSH: excluded('Desktop Changes panel non-forced upstream push; no Enso capability.'),
  GIT_GENERATE_COMMIT_MESSAGE: excluded(
    'Desktop Changes panel AI commit message draft; the user still commits manually.'
  ),
  GIT_GENERATE_COMMIT_MESSAGE_ABORT: excluded(
    'Desktop Changes panel AI commit message draft cancel; no Enso capability.'
  ),
  INTENT_PREDICT: excluded(
    'Desktop composer inline ghost-text intent prediction; no Enso capability.'
  ),
  INTENT_PREDICT_ABORT: excluded(
    'Desktop composer inline ghost-text intent prediction cancel; no Enso capability.'
  ),
  GIT_COMMIT_PROMPT_READ: excluded('Model center Git commit prompt editor; no Enso capability.'),
  GIT_COMMIT_PROMPT_WRITE: excluded('Model center Git commit prompt editor; no Enso capability.'),
  GIT_COMMIT_PROMPT_RESET: excluded('Model center Git commit prompt editor; no Enso capability.'),
  CHANGES_SNAPSHOTS_READ: excluded(
    'Internal per-conversation snapshot store for the Changes panel.'
  ),
  CHANGES_SNAPSHOTS_WRITE: excluded(
    'Internal per-conversation snapshot store for the Changes panel.'
  ),
  SESSIONS_SCAN_EXTERNAL: surfaces('conversations.import-external'),
  SESSIONS_READ_EXTERNAL: excluded('Preview phase of the external conversation import flow.'),
  SESSIONS_IMPORT_EXTERNAL: surfaces('conversations.import-external'),
  UPDATER_CHECK: surfaces('updates.check'),
  UPDATER_DOWNLOAD_UPDATE: surfaces('updates.download'),
  UPDATER_QUIT_AND_INSTALL: surfaces('updates.install'),
  UPDATER_SET_AUTO_UPDATE_ENABLED: surfaces('general.automatic-updates'),
  UPDATER_SET_AUTO_RESTART_MODE: excluded(
    'Device auto-restart update policy; not an Enso capability.'
  ),
  COMPOSER_UNSENT_DRAFT: excluded(
    'Renderer reports unsent composer drafts so auto-restart for updates can wait.'
  ),
  COMPOSER_INPUT_ACTIVITY: excluded(
    'Renderer reports active typing/input so auto-restart for updates can defer.'
  ),
  UPDATER_SET_CHANNEL: excluded('Device update channel policy; not an Enso capability.'),
  PROXY_APPLY: surfaces('general.proxy-mode', 'general.custom-proxy-url'),
  CA_CERT_STATUS: excluded('Device-local CA certificate status for TLS trust.'),
  CA_CERT_APPLY: excluded('Device-local CA certificate file path for TLS trust.'),
  APPEARANCE_USER_CSS_GET: excluded('User CSS injects a device-local user.css file.'),
  APPEARANCE_USER_CSS_OPEN: excluded('Opens user.css in the host default editor.'),
  APPEARANCE_USER_CSS_CHANGED: excluded('user.css change notification transport.'),
  APP_ICON_GET: excluded('Custom app icon is a device-local runtime Dock/window icon.'),
  APP_ICON_SET: excluded('Custom app icon reads a host-local image path.'),
  APP_ICON_RESET: excluded('Custom app icon is a device-local runtime Dock/window icon.'),
  APP_ICON_CHANGED: excluded('Custom app icon change notification transport.'),
  COMPACTION_RESERVE_TOKENS_GET: excluded('Context compaction is a desktop session preference.'),
  COMPACTION_RESERVE_TOKENS_SET: excluded('Context compaction is a desktop session preference.'),
  UPDATER_STATUS: surfaces('updates.status'),
  UPDATER_GET_STATE: surfaces('updates.status'),
  UPDATER_RESTART: excluded(
    'Headless server process restart; host operation, not an Enso capability.'
  ),
  DIALOG_SELECT_FILE: excluded('Native file picker; user-driven OS dialog.'),
  FILES_LIST_MEDIA: excluded('Renderer media listing for background picker.'),
  FILES_SAVE_PASTED_TEXT: excluded('Composer long paste saved as a conversation-scoped txt.'),
  FILES_LIST_DIR: excluded('Side panel Files tree listing.'),
  FILES_READ_REL: excluded('Side panel Files read scoped to conversation cwd.'),
  FILES_READ_IMAGE: excluded('Side panel Files Markdown preview image resolved to a data URL.'),
  FILES_FETCH_REMOTE_IMAGE: excluded(
    'Side panel Files Markdown preview remote image proxied with SSRF guards to a data URL.'
  ),
  FILES_WRITE: excluded('Side panel Files save scoped to conversation cwd.'),
  FILES_WATCH_START: excluded('Side panel Files open-file watch.'),
  FILES_WATCH_STOP: excluded('Side panel Files open-file watch.'),
  FILES_WATCH_EVENT: excluded('Side panel Files open-file watch events.'),
  FILES_TREE_WATCH_START: excluded('Side panel Files tree directory watch.'),
  FILES_TREE_WATCH_STOP: excluded('Side panel Files tree directory watch.'),
  FILES_TREE_WATCH_EVENT: excluded('Side panel Files tree directory watch events.'),
  FILES_MKDIR: excluded('Side panel Files mkdir scoped to conversation cwd.'),
  FILES_CREATE: excluded('Side panel Files create scoped to conversation cwd.'),
  FILES_RENAME: excluded('Side panel Files rename scoped to conversation cwd.'),
  FILES_REMOVE: excluded('Side panel Files delete scoped to conversation cwd.'),
  FILES_ABS: excluded('Side panel Files resolve abs path for copy/open.'),
  FILES_COPY_PATH: excluded('Side panel Files copy path text to clipboard.'),
  FILES_COPY_FILE: excluded('Side panel Files copy local file to OS clipboard.'),
  FILES_REVEAL: excluded('Side panel Files reveal in system file manager.'),
  FILES_REVEAL_EXTERNAL: excluded(
    'Chat link reveal of out-of-workspace files in the local file manager.'
  ),
  FILES_OPEN: excluded('User-clicked workspace file opening; not an autonomous model capability.'),
  FILES_OPEN_CONTEXT: excluded('User right-clicks a chat file link; not a model capability.'),
  FILES_SEARCH_WORKSPACE: excluded(
    'Side panel Files name/content search scoped to conversation cwd.'
  ),
  FILES_RESOLVE_LINKS: excluded(
    'Chat file link rendering checks which workspace paths exist; not a model capability.'
  ),
  PAIR_CANCEL: excluded('Phone second-screen pairing transport; not an Enso capability.'),
  PAIR_REVOKE: excluded('Phone second-screen pairing transport; not an Enso capability.'),
  PAIR_RENAME: excluded('Phone second-screen pairing transport; not an Enso capability.'),
  PAIR_SET_RELAY: excluded('Phone second-screen pairing transport; not an Enso capability.'),
  PAIR_SET_RELAY_TRUST: excluded('Phone second-screen pairing transport; not an Enso capability.'),
  PAIR_START: excluded('Phone second-screen pairing transport; not an Enso capability.'),
  PAIR_STATUS: excluded('Phone second-screen pairing transport; not an Enso capability.'),
  PAIR_STATUS_CHANGED: excluded('Phone second-screen pairing transport; not an Enso capability.'),
  NODES_LIST: excluded('Remote node (desktop guest) pairing transport; not an Enso capability.'),
  NODES_PAIR: excluded('Remote node (desktop guest) pairing transport; not an Enso capability.'),
  NODES_REQUEST_PAIR: excluded(
    'Remote node (desktop guest) pairing transport; not an Enso capability.'
  ),
  NODES_PAIR_REQUESTED: excluded(
    'Remote node (desktop guest) pairing transport; not an Enso capability.'
  ),
  NODES_REMOVE: excluded('Remote node (desktop guest) pairing transport; not an Enso capability.'),
  NODES_RENAME: excluded('Remote node (desktop guest) pairing transport; not an Enso capability.'),
  NODES_SWITCH: excluded('Remote node (desktop guest) view switching; not an Enso capability.'),
  NODES_ACTIVE: excluded('Remote node (desktop guest) view switching; not an Enso capability.'),
  NODES_ACTIVE_CHANGED: excluded(
    'Remote node (desktop guest) view switching; not an Enso capability.'
  ),
  NODE_REMOTE_INIT: excluded('Remote node settings window transport; not an Enso capability.'),
  NODE_REMOTE_ATTACH: excluded('Remote node settings window transport; not an Enso capability.'),
  NODE_REMOTE_INVOKE: excluded('Remote node settings window transport; not an Enso capability.'),
  NODE_REMOTE_SEND: excluded('Remote node settings window transport; not an Enso capability.'),
  NODE_REMOTE_DETACH: excluded('Remote node settings window transport; not an Enso capability.'),
  NODE_REMOTE_CLOSE: excluded('Remote node settings window transport; not an Enso capability.'),
  NODE_REMOTE_EVENT: excluded('Remote node settings window transport; not an Enso capability.'),
  NODE_REMOTE_LOCAL_INVOKE: excluded(
    'Remote node view bridge to the guest main process; not an Enso capability.'
  ),
  NODE_REMOTE_LOCAL_SEND: excluded(
    'Remote node view bridge to the guest main process; not an Enso capability.'
  ),
  NODE_REMOTE_LOCAL_EVENT: excluded(
    'Remote node view bridge to the guest main process; not an Enso capability.'
  ),
  NODES_STATUS_CHANGED: excluded(
    'Remote node (desktop guest) pairing transport; not an Enso capability.'
  ),
  TERMINAL_CREATE: excluded('Side panel terminal pty transport; renderer UI only.'),
  TERMINAL_WRITE: excluded('Side panel terminal pty transport; renderer UI only.'),
  TERMINAL_RESIZE: excluded('Side panel terminal pty transport; renderer UI only.'),
  TERMINAL_DISPOSE: excluded('Side panel terminal pty transport; renderer UI only.'),
  TERMINAL_DATA: excluded('Side panel terminal pty transport; renderer UI only.'),
  TERMINAL_EXIT: excluded('Side panel terminal pty transport; renderer UI only.'),
  BROWSER_SET_VIEWPORT: excluded('Side panel browser overlay geometry; renderer UI only.'),
  BROWSER_SET_OVERLAY_ACTIVE: excluded('Side panel browser overlay guard; renderer UI only.'),
  BROWSER_NAVIGATE: excluded('Side panel browser address bar; renderer UI only.'),
  BROWSER_GO_BACK: excluded('Side panel browser history; renderer UI only.'),
  BROWSER_GO_FORWARD: excluded('Side panel browser history; renderer UI only.'),
  BROWSER_RELOAD: excluded('Side panel browser reload; renderer UI only.'),
  BROWSER_CLEAR_DATA: excluded('Side panel browser data reset; renderer UI only.'),
  BROWSER_LIST_COOKIE_SOURCES: excluded(
    'Side panel cookie import source list; user-initiated only, never exposed to agents.'
  ),
  BROWSER_IMPORT_COOKIES: excluded(
    'Side panel cookie import; user-initiated only, never exposed to agents.'
  ),
  BROWSER_WAKE_TAB: excluded('Side panel browser tab wake; renderer UI only.'),
  BROWSER_SET_LOCKED: excluded('Side panel browser take-control; renderer UI only.'),
  BROWSER_STATE: excluded('Side panel browser state push; renderer UI only.'),
  BROWSER_REVEAL: excluded('Side panel browser auto-open; renderer UI only.'),
  BROWSER_RESTORE_TABS: excluded('Side panel browser session restore; renderer UI only.'),
  BROWSER_LIST_SEARCHABLE_TABS: excluded('Search Anything tab list; renderer UI only.'),
  BROWSER_CLOSE_TAB: excluded('Side panel browser tab close; renderer UI only.'),
  BROWSER_CLOSE_SESSION: excluded('Close all browser tabs when a conversation is deleted.'),
  BROWSER_SET_DEVTOOLS: excluded('Side panel browser native DevTools toggle; renderer UI only.'),
  BROWSER_SET_DEVTOOLS_VIEWPORT: excluded(
    'Side panel browser DevTools overlay geometry; renderer UI only.'
  ),
  BROWSER_TAB_CLOSED: excluded('Side panel browser tab closed push; renderer UI only.'),
  BROWSER_SET_DESIGN_MODE: excluded('Side panel browser Design Mode toggle; renderer UI only.'),
  BROWSER_DESIGN_MODE_EVENT: excluded(
    'Side panel browser Design Mode pick event; renderer UI only.'
  ),
  BROWSER_DESCRIBE_SELECTION: excluded(
    'Side panel browser Design Mode selection inspection; renderer UI only.'
  ),
  BROWSER_MOVE_SELECTION: excluded(
    'Side panel browser Design Mode DOM traversal; renderer UI only.'
  ),
  BROWSER_CLEAR_SELECTION: excluded(
    'Side panel browser Design Mode selection reset; renderer UI only.'
  ),
  BROWSER_SET_ANNOTATION_PINS: excluded(
    'Side panel browser Design Mode annotation pin sync; renderer UI only.'
  ),
  BROWSER_OPEN_ANNOTATION_PIN: excluded(
    'Side panel browser Design Mode annotation pin open/scroll; renderer UI only.'
  ),
  BROWSER_READ_DESIGN_CSS: excluded(
    'Side panel browser Design Mode CSS inspector read; renderer UI only.'
  ),
  BROWSER_PREVIEW_DESIGN_CSS: excluded(
    'Side panel browser Design Mode CSS live preview; renderer UI only.'
  ),
  BROWSER_LIVE_SUBSCRIBE: excluded(
    'Remote browser live stream subscription; renderer UI transport.'
  ),
  BROWSER_LIVE_UNSUBSCRIBE: excluded(
    'Remote browser live stream unsubscribe; renderer UI transport.'
  ),
  BROWSER_LIVE_ACK: excluded(
    'Remote browser live stream frame backpressure ack; renderer UI transport.'
  ),
  BROWSER_LIVE_INPUT: excluded(
    'Remote browser live stream normalized input and takeover; renderer UI transport.'
  ),
  BROWSER_LIVE_LIST_TABS: excluded(
    'Remote browser live stream tab listing; renderer UI transport.'
  ),
  BROWSER_LIVE_FRAME: excluded(
    'Remote browser live stream JPEG frame push; renderer UI transport.'
  ),
  BROWSER_LIVE_STATUS: excluded(
    'Remote browser live stream status/stop push; renderer UI transport.'
  ),
  SSH_CONNECTIONS_LIST: surfaces('projects.ssh-connections'),
  SSH_CONNECTIONS_UPSERT: surfaces(
    'projects.ssh-connections.add',
    'projects.ssh-connections.update'
  ),
  SSH_CONNECTIONS_DELETE: surfaces('projects.ssh-connections.remove'),
  SSH_CONNECTIONS_TEST: surfaces('projects.ssh-connections.test'),
  SSH_CONNECTIONS_LIST_DIRS: excluded(
    'Remote directory browsing helper for the add-project picker.'
  ),
  SSH_CONNECTIONS_TRUST_HOST: excluded(
    'Writes a user-confirmed SSH host key to ~/.ssh/known_hosts; Settings / add-project UI only.'
  ),
  MCP_AUTHORIZE: excluded('Desktop-only MCP OAuth flow; needs system browser and keychain.'),
  MCP_REVOKE: excluded('Clears locally stored MCP OAuth credentials; Settings panel only.'),
  MCP_AUTH_STATE: excluded('Read-only MCP authorization flags for the Settings panel.'),
  MCP_STATUS_EVENT: excluded(
    'MCP connection status push for the Settings panel; renderer UI only.'
  ),
  MCP_STATUS_SNAPSHOT: excluded('Read-only MCP connection status snapshot for the Settings panel.'),
  MCP_LIST_TOOLS: excluded('Read-only MCP tool list for the composer @ mention picker.'),
  WORKSPACE_SEARCH_QUERY: excluded(
    'Desktop workspace search over local session projections; renderer Command Dialog only.'
  ),
  USAGE_SUMMARY: excluded(
    'Read-only local token usage aggregation for the Settings → Usage panel.'
  ),
  YEAR_IN_REVIEW_NUDGE: excluded(
    'Desktop Year in Review seasonal nudge eligibility over local usage ledger.'
  ),
  YEAR_IN_REVIEW_OVERVIEW: excluded(
    'Read-only calendar-year usage overview and cached review loader for the desktop modal.'
  ),
  YEAR_IN_REVIEW_GENERATE: excluded(
    'Read-only archivist story generator for the desktop Year in Review modal.'
  ),
  YEAR_IN_REVIEW_ABORT: excluded('Cancels an in-flight Year in Review archivist run.'),
  YEAR_IN_REVIEW_PROGRESS: excluded(
    'Read-only tool-call progress push channel for the Year in Review modal.'
  ),
  PRIVACY_MASK_RECORDS: excluded(
    'Read-only local privacy masking records for the Settings → Privacy panel.'
  ),
  ELEVATION_PENDING: excluded(
    'Human-only sudo password prompt; restricted to the desktop main window and full-mode remote UI.'
  ),
  ELEVATION_ANSWER: excluded(
    'Human-only sudo password answer; must never be reachable by agents or plugins.'
  ),
  ELEVATION_CHANGED: excluded('Main → renderer push for the sudo password prompt.'),
  RESOURCES_SAMPLE: excluded('Read-only local process sampling for Settings → Resources.'),
  RESOURCES_STORAGE_SCAN: excluded('Read-only userData disk scan for Settings → Resources.'),
  RESOURCES_STORAGE_CLEAN: excluded('Local cache/log cleanup for Settings → Resources.'),
  RESOURCES_STORAGE_REVEAL: excluded('Reveal a userData path in the OS file manager.'),
  RESOURCES_STORAGE_CANCEL: excluded('Cancel the running storage scan.'),
  RESOURCES_STORAGE_LAST: excluded('Last storage scan snapshot for instant display.'),
  RESOURCES_STORAGE_PROGRESS: excluded('Main-to-renderer storage scan progress event.'),
  RESOURCES_SESSIONS_CLEAN: excluded(
    'Settings → Resources session cleanup, relayed to the main window removeConversation.'
  ),
  RESOURCES_SESSIONS_CLEAN_REQUEST: excluded('Main-to-renderer session cleanup relay event.'),
  RESOURCES_SESSIONS_CLEAN_DONE: excluded('Main window acknowledgement of a session cleanup.'),
  LOGS_ERRORS: excluded('Read-only redacted error summary for Settings → Logs.'),
  LOGS_EXPORT: excluded('Human-only save dialog exporting redacted logs for Settings → Logs.'),
  LOGS_REVEAL_EXPORT: excluded('Reveal the last log export in the OS file manager.'),
  MEMORY_LIST: excluded('Memory desktop UI; not an Enso capability.'),
  MEMORY_DETAIL: excluded('Memory desktop UI; not an Enso capability.'),
  MEMORY_ARCHIVE: excluded('Memory desktop UI; not an Enso capability.'),
  MEMORY_RESTORE: excluded('Memory desktop UI; not an Enso capability.'),
  MEMORY_FORGETTING_RUN: excluded('Memory desktop UI; not an Enso capability.'),
  MEMORY_RECONCILE_RUN: excluded('Memory desktop UI; not an Enso capability.'),
  MEMORY_ARCHIVE_CANDIDATES: excluded('Memory desktop UI; not an Enso capability.'),
  MEMORY_ARCHIVE_CANDIDATES_CONFIRM: excluded('Memory desktop UI; not an Enso capability.'),
  MEMORY_DELETE: excluded('Memory desktop UI; not an Enso capability.'),
  MEMORY_DELETE_PREVIEW: excluded('Memory desktop UI; not an Enso capability.'),
  MEMORY_UPDATE: excluded('Memory desktop UI; not an Enso capability.'),
  MEMORY_STATS: excluded('Memory desktop UI; not an Enso capability.'),
  MEMORY_JOBS: excluded('Memory desktop UI; not an Enso capability.'),
  MEMORY_JOBS_CLEAR: excluded('Memory desktop UI; not an Enso capability.'),
  MEMORY_KG_RETRY_FAILED: excluded('Memory desktop UI; not an Enso capability.'),
  MEMORY_EVOLVES_PENDING: excluded('Memory desktop UI; not an Enso capability.'),
  MEMORY_EVOLVES_REVIEW: excluded('Memory desktop UI; not an Enso capability.'),
  MEMORY_PENDING_WRITES: excluded('Memory desktop UI; not an Enso capability.'),
  MEMORY_PENDING_WRITE_REVIEW: excluded('Memory desktop UI; not an Enso capability.'),
  MEMORY_MODELS: excluded('Memory desktop UI; not an Enso capability.'),
  MEMORY_MODEL_DOWNLOAD: excluded('Memory desktop UI; not an Enso capability.'),
  MEMORY_MODEL_CANCEL: excluded('Memory desktop UI; not an Enso capability.'),
  MEMORY_MODEL_DELETE: excluded('Memory desktop UI; not an Enso capability.'),
  MEMORY_MODEL_PROGRESS: excluded('Memory desktop UI; not an Enso capability.'),
  MEMORY_CHAT_MODELS: excluded('Memory desktop UI; not an Enso capability.'),
  MEMORY_CHAT_MODEL_DOWNLOAD: excluded('Memory desktop UI; not an Enso capability.'),
  MEMORY_CHAT_MODEL_CANCEL: excluded('Memory desktop UI; not an Enso capability.'),
  MEMORY_CHAT_MODEL_DELETE: excluded('Memory desktop UI; not an Enso capability.'),
  MEMORY_CHAT_MODEL_PROGRESS: excluded('Memory desktop UI; not an Enso capability.'),
  DCG_STATUS: excluded('dcg install settings UI; not an Enso capability.'),
  DCG_INSTALL: excluded('dcg install settings UI; not an Enso capability.'),
  DCG_UNINSTALL: excluded('dcg install settings UI; not an Enso capability.'),
  DCG_CHECK_UPDATE: excluded('dcg install settings UI; not an Enso capability.'),
  CURSOR_SDK_STATUS: excluded('Cursor SDK runtime install settings UI; not an Enso capability.'),
  CURSOR_SDK_INSTALL: excluded('Cursor SDK runtime install settings UI; not an Enso capability.'),
  CURSOR_SDK_UNINSTALL: excluded('Cursor SDK runtime install settings UI; not an Enso capability.'),
  DCG_RULE_STATE: excluded('dcg approval card rule memory; not an Enso capability.'),
  DCG_RULE_ALLOWED: excluded('dcg approval card rule memory; not an Enso capability.'),
  DCG_RULE_EXEMPT: excluded('dcg approval card rule memory; not an Enso capability.'),
  DCG_RULE_REVOKE: excluded('dcg settings exemption revoke; not an Enso capability.'),
  DCG_EXEMPTIONS_LIST: excluded('dcg settings exemption list; not an Enso capability.'),
  DCG_EXEMPTIONS_CLEAR: excluded('dcg install settings UI; not an Enso capability.'),
  MEMORY_REEMBED: excluded('Memory desktop UI; not an Enso capability.'),
  MEMORY_CHANGED: excluded('Memory desktop UI; not an Enso capability.'),
  MEMORY_GRAPH: excluded('Memory desktop UI; not an Enso capability.'),
  MEMORY_GRAPH_ENTITY: excluded('Memory desktop UI; not an Enso capability.'),
  MEMORY_TREE: excluded('Memory desktop UI; not an Enso capability.'),
  MEMORY_INSIGHT: excluded('Memory desktop UI; not an Enso capability.'),
  MEMORY_CRYSTALLIZE: excluded('Memory desktop UI; not an Enso capability.'),
  MEMORY_DISTILLABLE_SESSIONS: excluded('Memory desktop UI; not an Enso capability.'),
  MEMORY_DISTILL_SESSION: excluded('Memory desktop UI; not an Enso capability.'),
  BTW_PROMPT: excluded('Desktop side-panel aside chat; not an Enso capability.'),
  BTW_ABORT: excluded('Desktop side-panel aside chat abort; not an Enso capability.'),
  BTW_SPAWN: excluded('Desktop side-panel aside chat spawn; not an Enso capability.'),
  BTW_DISPOSE: excluded('Desktop side-panel aside chat dispose; not an Enso capability.'),
  BOTS_LIST: excluded('Experimental Bot mode desktop UI; not an Enso capability.'),
  BOT_GET: excluded('Experimental Bot mode desktop UI; not an Enso capability.'),
  BOT_CREATE: excluded('Experimental Bot mode desktop UI; not an Enso capability.'),
  BOT_UPDATE: excluded('Experimental Bot mode desktop UI; not an Enso capability.'),
  BOT_ARCHIVE: excluded('Experimental Bot mode desktop UI; not an Enso capability.'),
  BOT_DELETE: excluded('Experimental Bot mode desktop UI; not an Enso capability.'),
  BOT_SET_AVATAR: excluded('Experimental Bot mode desktop UI; not an Enso capability.'),
  BOT_CHATS_LIST: excluded('Experimental Bot mode desktop UI; not an Enso capability.'),
  BOT_CHAT_CREATE: excluded('Experimental Bot mode desktop UI; not an Enso capability.'),
  BOT_CHAT_UPDATE: excluded('Experimental Bot mode desktop UI; not an Enso capability.'),
  BOT_CHAT_DELETE: excluded('Experimental Bot mode desktop UI; not an Enso capability.'),
  BOT_CHAT_NEW_SESSION: excluded('Experimental Bot mode desktop UI; not an Enso capability.'),
  BOT_CHAT_CLONE: excluded('Experimental Bot mode desktop UI; not an Enso capability.'),
  BOT_THREAD_CREATE: excluded('Experimental Bot mode desktop UI; not an Enso capability.'),
  BOT_THREAD_SELECT: excluded('Experimental Bot mode desktop UI; not an Enso capability.'),
  BOT_THREAD_UPDATE: excluded('Experimental Bot mode desktop UI; not an Enso capability.'),
  BOT_THREAD_DELETE: excluded('Experimental Bot mode desktop UI; not an Enso capability.'),
  BOT_CHAT_SWITCH_SESSION: excluded('Experimental Bot mode desktop UI; not an Enso capability.'),
  BOT_CHAT_STOP: excluded('Experimental Bot mode desktop UI; not an Enso capability.'),
  BOT_CHAT_INTERJECT_QUEUED: excluded('Experimental Bot mode desktop UI; not an Enso capability.'),
  BOT_CHAT_STATE: excluded('Experimental Bot mode desktop UI; not an Enso capability.'),
  BOT_CHAT_SESSIONS: excluded('Experimental Bot mode desktop UI; not an Enso capability.'),
  BOT_CHAT_TIMELINE: excluded('Experimental Bot mode desktop UI; not an Enso capability.'),
  BOT_SEND: excluded('Experimental Bot mode desktop UI; not an Enso capability.'),
  BOT_OPEN_WORKSPACE: excluded('Experimental Bot mode desktop UI; not an Enso capability.'),
  BOT_SESSION_HISTORY: excluded('Experimental Bot mode desktop UI; not an Enso capability.'),
  BOT_EVENT: excluded('Bot mode change notification transport.'),
  BOT_USAGE_SUMMARY: excluded('Bot mode per-member usage ranking UI.'),
  BOT_USAGE: excluded('Bot mode member usage overview and budget status UI.'),
  BOT_INBOX_LIST: excluded('Bot mode inbox UI.'),
  BOT_INBOX_UPDATE: excluded('Bot mode inbox dismiss / reopen UI.'),
  BOT_DELEGATIONS_LIST: excluded('Bot mode delegation projection UI.'),
  BOT_DELEGATION_CANCEL: excluded('Bot mode delegation UI action.'),
  BOT_DELEGATION_RETRY: excluded('Bot mode delegation UI action.'),
  BOT_ROUTINES_LIST: excluded('Bot mode routine UI.'),
  BOT_ROUTINE_SAVE: excluded('Bot mode routine UI.'),
  BOT_ROUTINE_DELETE: excluded('Bot mode routine UI.'),
  BOT_ROUTINE_RUN_NOW: excluded('Bot mode routine UI.'),
  BOT_ROUTINE_REVIEW: excluded('Bot mode routine UI.'),
  BOT_ROUTINE_RUNS: excluded('Bot mode routine UI.'),
  BOT_NOTES_GET: excluded('Bot mode member / group notes editor.'),
  BOT_NOTES_SAVE: excluded('Bot mode member / group notes editor.'),
  BOT_TASKS_LIST: excluded('Bot mode group task board UI.'),
  BOT_TASK_SAVE: excluded('Bot mode group task board UI.'),
  BOT_TASK_ASSIGN: excluded('Bot mode group task board UI.'),
  BOT_TASK_COMPLETE: excluded('Bot mode group task board UI.'),
  BOT_TASK_CANCEL: excluded('Bot mode group task board UI.'),
  BOT_TASK_DELETE: excluded('Bot mode group task board UI.'),
  BOT_TASK_REVIEW: excluded('Bot mode group task board UI.'),
  BOT_TASK_REPLY: excluded('Bot mode group task board UI.'),
  BOT_SUGGEST_ABILITIES: excluded('Bot mode member editor helper; returns suggestions only.'),
  BOT_SUGGEST_PERSONA: excluded('Bot mode member editor helper; returns suggestions only.'),
  BOT_SUGGEST_GOAL: excluded('Bot mode goal onboarding helper; returns suggestions only.'),
  BOT_TEAM_PREVIEW: excluded('Bot mode team template / import preview UI.'),
  BOT_TEAM_CREATE: excluded('Bot mode team creation from template or import.'),
  BOT_SEARCH: excluded('Bot mode chat search UI.'),
  BOT_ARTIFACTS_LIST: excluded('Bot mode artifact cards UI.'),
  BOT_ARTIFACT_READ: excluded('Bot mode artifact preview UI.'),
  BOT_ARTIFACT_OPEN: excluded('Bot mode artifact reveal / open UI.'),
  BOT_FILE_SEARCH: excluded('Bot mode composer @file completion.'),
  BOT_CHAT_SAVE_PASTED_TEXT: excluded('Bot mode composer long paste saved as a chat-scoped txt.'),
  BOT_REWIND: excluded('Bot mode direct chat rewind UI.'),
  BOT_RETRY: excluded('Bot mode direct chat retry UI.'),
  BOT_TEMPLATES_GET: excluded('Bot mode member / team template library settings UI.'),
  BOT_TEMPLATES_SAVE: excluded('Bot mode member / team template library settings UI.'),
  BOT_TEMPLATES_CHANGED: excluded('Bot mode template library change notification transport.'),
  COMPUTER_CAPABILITIES: surfaces('coding-tools.computer'),
  COMPUTER_OPEN_PERMISSIONS: surfaces('coding-tools.computer'),
  COMPUTER_ALLOWED_APPS: surfaces('coding-tools.computer'),
  COMPUTER_REVOKE_APP: surfaces('coding-tools.computer'),
  REMOTE_SCREEN_LIST_SOURCES: excluded('Remote screen live viewing display and window discovery.'),
  REMOTE_SCREEN_START: excluded('Remote screen live streaming session lifecycle.'),
  REMOTE_SCREEN_STOP: excluded('Remote screen live streaming session lifecycle.'),
  REMOTE_SCREEN_SWITCH_SOURCE: excluded('Remote screen live display/window source switching.'),
  REMOTE_SCREEN_UPDATE_OPTIONS: excluded(
    'Remote screen live resolution, frame rate, and quality adjustment.'
  ),
  REMOTE_SCREEN_CLIPBOARD_READ: excluded(
    'Remote screen live session host clipboard read for remote copy.'
  ),
  REMOTE_SCREEN_NUDGE: excluded('Remote screen live stream freeze-watch recovery frame nudge.'),
  REMOTE_SCREEN_FIT_WINDOW: excluded(
    'Remote screen portrait/mobile window auto-fit and optional dev app font zoom.'
  ),
  REMOTE_SCREEN_RESTORE_WINDOWS: excluded(
    'Remote screen crash-safe restoration of fitted desktop window bounds and font zoom.'
  ),
  REMOTE_SCREEN_LIST_APPS: excluded(
    'Remote screen desktop installed and running app discovery for remote app library.'
  ),
  REMOTE_SCREEN_LAUNCH_APP: excluded(
    'Remote screen desktop app launcher guarded by sensitive target checks.'
  ),
  REMOTE_SCREEN_CLOSE_WINDOW: excluded(
    'Remote screen graceful desktop window close guarded by sensitive target checks.'
  ),
  REMOTE_SCREEN_VIRTUAL_DISPLAY_ENSURE: excluded(
    'Remote screen macOS dedicated virtual display creation and reshape.'
  ),
  REMOTE_SCREEN_VIRTUAL_DISPLAY_DESTROY: excluded(
    'Remote screen macOS dedicated virtual display evacuation and teardown.'
  ),
  REMOTE_SCREEN_VIRTUAL_DISPLAY_MOVE_WINDOW: excluded(
    'Remote screen move target window onto dedicated virtual display.'
  ),
  REMOTE_SCREEN_ACK: excluded('Remote screen JPEG frame flow-control acknowledgement.'),
  REMOTE_SCREEN_TAPPED_INPUT: excluded('Remote screen yes/no check for the open-keyboard hint.'),
  REMOTE_SCREEN_INPUT: excluded('Remote screen normalized pointer and keyboard control.'),
  REMOTE_SCREEN_LOCK_INPUT: excluded(
    'Remote screen single-key password input during a locked screen preview.'
  ),
  REMOTE_SCREEN_LOCK_SERVICE_STATUS: excluded(
    'Windows lock screen component state for the local settings page.'
  ),
  REMOTE_SCREEN_LOCK_SERVICE_CHANGE: excluded(
    'Installs or removes the Windows lock screen component behind a UAC prompt; local user only.'
  ),
  REMOTE_SCREEN_VD_DRIVER_STATUS: excluded(
    'Windows virtual display driver (SudoVDA) state for the local settings page.'
  ),
  REMOTE_SCREEN_VD_DRIVER_CHANGE: excluded(
    'Installs or removes the Windows virtual display driver behind a UAC prompt; local user only.'
  ),
  REMOTE_SCREEN_SIGNAL: excluded('Remote screen WebRTC signaling channel.'),
  REMOTE_SCREEN_FRAME: excluded('Remote screen ephemeral JPEG frame delivery.'),
  REMOTE_SCREEN_EVENT: excluded('Remote screen session status and WebRTC signaling push.'),
  EXTENSION_PLUGINS_LIST: excluded('Enso 插件管理页：列出已安装插件。'),
  EXTENSION_PLUGINS_REGISTRY_NOTICE: excluded(
    'Enso 插件管理页：登记表丢弃或读取失败的待确认提示。'
  ),
  EXTENSION_PLUGINS_DISMISS_REGISTRY_NOTICE: excluded('Enso 插件管理页：确认登记表提示。'),
  EXTENSION_PLUGINS_CHANGED: excluded('Enso 插件登记变更的跨窗口通知。'),
  EXTENSION_PLUGINS_NOTICE: excluded('Enso 插件拦截、待授权与自动更新的跨窗口通知。'),
  EXTENSION_PLUGINS_COMMIT: excluded('Enso 插件安装确认：用户同意权限后落盘。'),
  EXTENSION_PLUGINS_DISCARD: excluded('Enso 插件安装取消：丢弃暂存。'),
  EXTENSION_PLUGINS_SET_ENABLED: excluded('Enso 插件启用 / 停用开关。'),
  EXTENSION_PLUGINS_SET_CROSS_SESSION_INJECT: excluded('Enso 插件跨会话注入消息的授权开关。'),
  EXTENSION_PLUGINS_SET_PHONE_PUSH: excluded('Enso 插件通知是否推到手机的开关。'),
  EXTENSION_PLUGINS_SET_DEV_WATCH: excluded('Enso 插件开发模式：目录来源改动后自动重装。'),
  EXTENSION_PLUGINS_APPROVE_PENDING: excluded('Enso 插件更新扩大授权后的重新同意。'),
  EXTENSION_PLUGINS_REJECT_PENDING: excluded('Enso 插件更新扩大授权后的拒绝，保留旧版本。'),
  EXTENSION_PLUGINS_UNINSTALL: excluded('Enso 插件卸载。'),
  EXTENSION_PLUGINS_PICK_AND_STAGE: excluded('桌面专用：弹系统对话框选择插件目录或 zip。'),
  EXTENSION_PLUGINS_STAGE_URL: excluded('Enso 插件从 http(s) zip 链接暂存，渲染层只传链接。'),
  EXTENSION_PLUGINS_CHECK_UPDATES: excluded('Enso 插件检查更新，只拉 GitHub 清单比较版本。'),
  EXTENSION_PLUGINS_MARKET_LIST: excluded('Enso 插件市场列表：签名索引与本机安装状态。'),
  EXTENSION_PLUGINS_MARKET_STAGE: excluded('Enso 插件从市场暂存，渲染层只传 id 与版本。'),
  EXTENSION_PLUGINS_MARKET_SET_MIRROR: excluded('Enso 插件市场国内镜像开关。'),
  EXTENSION_PLUGINS_README: excluded('Enso 插件使用说明。渲染层只传插件 id 和来源。'),
  EXTENSION_PLUGINS_RESTAGE: excluded('Enso 插件从记录的安装来源重新暂存，渲染层只传 id。'),
  EXTENSION_PLUGINS_CALL: excluded('Enso 插件运行期调用：命令、挂件、侧栏页面与补全。'),
  EXTENSION_PLUGINS_SUBMIT_AS_OWNER: excluded(
    'Enso 插件侧栏页面经宿主确认条、用户亲手点击后以 owner 身份提交给秘书。'
  ),
  EXTENSION_PLUGINS_ASSET: excluded('Enso 插件渲染资源读取：只收插件 id 与相对路径。'),
  EXTENSION_PLUGINS_DRAFT_REQUEST: excluded('Enso 插件草稿请求：Main 推给发起手势的窗口。'),
  EXTENSION_PLUGINS_VIEW_EVENT: excluded('Enso 插件侧栏事件：Main 推给已打开的侧栏页面。'),
  EXTENSION_PLUGINS_DRAFT_RESPONSE: excluded('Enso 插件草稿请求的回包。'),
  EXTENSION_PLUGINS_CONFIG_GET: excluded('Enso 插件配置项读取：密钥只报告是否已设置。'),
  EXTENSION_PLUGINS_CONFIG_SET: excluded('Enso 插件配置项写入，Main 私有文件保存。'),
  EXTENSION_PLUGINS_LOGS: excluded('Enso 插件进程日志末尾，只给本机界面。'),
  EXTENSION_PLUGINS_ARTIFACTS_LIST: excluded('Enso 插件产出文件列表，渲染层只传插件 id。'),
  EXTENSION_PLUGINS_ARTIFACT_READ: excluded('Enso 插件产出预览，只收产出 id，路径由 Main 推导。'),
  EXTENSION_PLUGINS_ARTIFACT_DELETE: excluded('Enso 插件产出删除，只收产出 id。'),
  EXTENSION_PLUGINS_ARTIFACT_SAVE: excluded(
    '桌面专用：把产出另存到用户选择的位置，渲染层只传产出 id。'
  ),
  EXTENSION_PLUGINS_VIEW_STATE_GET: excluded('Enso 插件侧栏页面状态读取，替代 localStorage。'),
  EXTENSION_PLUGINS_VIEW_STATE_SET: excluded('Enso 插件侧栏页面状态写入，按插件 id 存在 Main。'),
  EXTENSION_PLUGINS_PICK_PATH: excluded('桌面专用：插件配置项选择文件或目录。'),
  EXTENSION_PLUGINS_SESSION_BADGES: excluded('Enso 插件侧栏会话徽标快照读取，不收参数。'),
  EXTENSION_PLUGINS_SESSION_BADGES_CHANGED: excluded(
    'Enso 插件侧栏会话徽标变化的跨窗口推送，带全量快照。'
  ),
  AGY_AUTH_STATUS: excluded('本机 agy 登录探测，只在设置页打开或重新检测时调用。'),
  AGY_CACHED_MODELS: excluded('本机 agy 模型清单的只读缓存，启动时填 picker，不探测。'),
  AGY_AUTH_CHANGED: excluded('本机 agy 登录态或模型清单变化的跨窗口推送。'),
  MEMORY_V2_SPACES: excluded('Memory v2 双栏记忆本：列出各空间及语义目录树。'),
  MEMORY_V2_READ: excluded('Memory v2 双栏记忆本：读取单篇 Markdown 笔记。'),
  MEMORY_V2_WRITE: excluded('Memory v2 双栏记忆本：保存/编辑单篇 Markdown 笔记。'),
  MEMORY_V2_DELETE: excluded('Memory v2 双栏记忆本：删除笔记并写入 Tombstone。'),
  MEMORY_V2_SEARCH: excluded('Memory v2 双栏记忆本：本地 BM25F 全文搜索。'),
  MEMORY_V2_STATS: excluded('Memory v2 设置页：极简统计（笔记数/空间数/体积/待整理数）。'),
  MEMORY_V2_DREAM_NOW: excluded('Memory v2 设置页：手动触发两阶段睡眠整理。'),
  MEMORY_V2_DIFFS: excluded('Memory v2 双栏记忆本：查看最近 Dreaming/迁移 Diff 审计记录。'),
  MEMORY_V2_UNDO_DIFF: excluded('Memory v2 双栏记忆本：一键撤回某次整理或迁移变更。'),
  MEMORY_V2_REPAIR_BROKEN_LINKS: excluded(
    'Memory v2 静态健康体检：零 Token 一键脱链清理失效断链并记录可撤回 Diff。'
  ),
  MEMORY_V2_MIGRATION_STATUS: excluded('Memory v2 设置页：检测旧版 v1 SQLite 迁移状态。'),
  MEMORY_V2_MIGRATE: excluded('Memory v2 设置页：一键无损备份并迁移旧版记忆库。'),
  MEMORY_V2_CLEANUP_LEGACY_MODELS: excluded(
    'Memory v2 设置页：清理旧版 v1 遗留的本地向量与提炼离线模型释放磁盘空间。'
  ),
  MEMORY_V2_OPEN_FOLDER: excluded('桌面专用：打开本地 Markdown 记忆目录。'),
  ARTIFACTS_LIST: excluded('会话产物目录快照列表，按会话 id 实时读取。'),
  ARTIFACTS_READ: excluded('读取单份会话产物（支持历史版本对比）。'),
  ARTIFACTS_WATCH: excluded('订阅会话产物目录 fs.watch 变更。'),
  ARTIFACTS_UNWATCH: excluded('取消订阅会话产物目录监听。'),
  ARTIFACTS_CHANGED: excluded('Main → 渲染层广播会话产物快照更新。'),
  ARTIFACTS_SAVE_EDIT: excluded('产物查看器内轻量直编或 HTML 参数微调落盘新版本。'),
  ARTIFACTS_VERSIONS: excluded('列出单份产物的不可变版本历史。'),
  ARTIFACTS_RESTORE_VERSION: excluded('将历史版本非破坏性恢复为最新版本号。'),
  ARTIFACTS_DELETE: excluded('删除会话产物及其关联版本与评论。'),
  ARTIFACTS_EXPORT: excluded('桌面专用：弹出保存对话框导出产物文件。'),
  ARTIFACTS_OPEN_WINDOW: excluded('桌面专用：在新窗口或系统默认程序打开产物。'),
  ARTIFACTS_COMMENTS_LIST: excluded('读取产物双向评论线程列表。'),
  ARTIFACTS_COMMENTS_CREATE: excluded('在文本/图片/HTML 元素/整篇范围创建评论线程。'),
  ARTIFACTS_COMMENTS_REPLY: excluded('在已有产物评论线程追加回复。'),
  ARTIFACTS_COMMENTS_RESOLVE: excluded('由用户标记评论线程已解决或重新打开。'),
  ARTIFACTS_COMMENTS_DELETE: excluded('删除产物评论线程。'),
  ARTIFACTS_REVIEW_SUBMIT: excluded('批量提交草稿评论并生成带定位的审阅消息。'),
  ARTIFACTS_PROCEED: excluded('批准待审产物并生成继续执行消息。'),
} satisfies Record<keyof typeof IPC_CHANNELS, CoverageDisposition>;

export const AUTHORITATIVE_COVERAGE_SOURCES = {
  settingsData: SETTINGS_DATA_COVERAGE,
  settingsActions: SETTINGS_ACTION_COVERAGE,
  builtinTools: BUILTIN_TOOL_COVERAGE,
  builtinAgentTypes: BUILTIN_AGENT_TYPE_COVERAGE,
  ipc: IPC_PRODUCT_COVERAGE,
} as const;

export const BUILTIN_TOOL_IDS = BUILTIN_TOOLS.map((tool) => tool.id);
export const BUILTIN_AGENT_TYPE_IDS = BUILTIN_AGENT_TYPES.map((agentType) => agentType.name);

export function matchesJsonSchema(schema: JsonSchema, value: unknown): boolean {
  if (schema.enum && !schema.enum.some((entry) => entry === value)) return false;
  switch (schema.type) {
    case undefined:
      return true;
    case 'string':
      return (
        typeof value === 'string' &&
        (schema.minLength === undefined || value.length >= schema.minLength)
      );
    case 'number':
      return (
        typeof value === 'number' &&
        Number.isFinite(value) &&
        (schema.minimum === undefined || value >= schema.minimum)
      );
    case 'integer':
      return (
        typeof value === 'number' &&
        Number.isInteger(value) &&
        (schema.minimum === undefined || value >= schema.minimum)
      );
    case 'boolean':
      return typeof value === 'boolean';
    case 'null':
      return value === null;
    case 'array': {
      if (!Array.isArray(value)) return false;
      if (
        schema.uniqueItems &&
        new Set(value.map((item) => JSON.stringify(item))).size !== value.length
      ) {
        return false;
      }
      if (!schema.items) return true;
      const itemSchema = schema.items;
      return value.every((item) => matchesJsonSchema(itemSchema, item));
    }
    case 'object': {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
      const candidate = value as Record<string, unknown>;
      const properties = schema.properties ?? {};
      if (schema.required?.some((key) => !Object.hasOwn(candidate, key))) return false;
      if (
        schema.additionalProperties === false &&
        Object.keys(candidate).some((key) => !Object.hasOwn(properties, key))
      ) {
        return false;
      }
      for (const [key, propertySchema] of Object.entries(properties)) {
        if (Object.hasOwn(candidate, key) && !matchesJsonSchema(propertySchema, candidate[key])) {
          return false;
        }
      }
      for (const [key, dependents] of Object.entries(schema.dependentRequired ?? {})) {
        if (
          Object.hasOwn(candidate, key) &&
          dependents.some((dependent) => !Object.hasOwn(candidate, dependent))
        ) {
          return false;
        }
      }
      return true;
    }
  }
}

export function auditAuthorityCoverage(
  authorityIds: readonly string[],
  coverage: Readonly<Record<string, CoverageDisposition>>
): string[] {
  const issues: string[] = [];
  for (const id of authorityIds) {
    if (!coverage[id]) issues.push(`missing authority coverage: ${id}`);
  }
  for (const id of Object.keys(coverage)) {
    if (!authorityIds.includes(id)) issues.push(`coverage outside authority: ${id}`);
  }
  return issues;
}
