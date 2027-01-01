import type { AccentColor } from '@shared/accentColor';
import type { BackgroundCompaction } from '@shared/backgroundCompaction';
import type { ChatTypography } from '@shared/chatTypography';
import type { CompactStrategy } from '@shared/compactStrategy';
import type { ContinuousMemoryTrigger } from '@shared/continuousMemoryTrigger';
import type { DefaultModelRef } from '@shared/defaultModel';
import type { Locale } from '@shared/i18n';
import type { SmartCompactMode } from '@shared/smartCompactMode';
import type { StatusLineSegmentId } from '@shared/statusLine';
import type {
  AgentTypeEntry,
  EditMode,
  InstructionEntry,
  McpServerEntry,
  ModelProvider,
  Preset,
  SessionThinkingLevel,
  SkillEntry,
  SubagentModelEntry,
} from '@shared/types';
import type { PricingTable } from '@shared/usage/pricing';

/** 只属于本机的 provider 字段：不导出，导入时保留本机已有值 */
export const PROVIDER_DEVICE_FIELDS = [
  'autoFetchModels',
  'modelRefreshIntervalHours',
  'knownModelIds',
  'modelRefreshStatus',
  // 与顶层 customProxyUrl 一致：代理是本机网络配置，可能带账密
  'proxy',
] as const;

export const CONFIG_SYNC_PROVIDER_OMISSIONS = [
  'apiKey',
  'oauthAccountKey',
  'oauthAccountPool',
  'baseUrlCredentials',
  'baseUrlQuery',
  'baseUrlFragment',
  'headers',
] as const;
export type ConfigSyncProviderOmission = (typeof CONFIG_SYNC_PROVIDER_OMISSIONS)[number];

export const CONFIG_SYNC_MCP_OMISSIONS = [
  'args',
  'env',
  'headers',
  'urlCredentials',
  'urlQuery',
  'urlFragment',
] as const;
export type ConfigSyncMcpOmission = (typeof CONFIG_SYNC_MCP_OMISSIONS)[number];

/** 可移植 provider；明文包可省略凭证，并通过 omittedFields 记录。 */
export interface ConfigSyncProvider
  extends Omit<
    ModelProvider,
    'apiKey' | 'oauthAccountKey' | 'oauthAccountPool' | (typeof PROVIDER_DEVICE_FIELDS)[number]
  > {
  apiKey?: string;
  oauthAccountKey?: string;
  oauthAccountPool?: ModelProvider['oauthAccountPool'];
  omittedFields?: ConfigSyncProviderOmission[];
}

/** 可移植 MCP；明文包可省略敏感启动参数，并通过 omittedFields 记录。 */
export interface ConfigSyncMcpServer extends Omit<McpServerEntry, 'args' | 'env'> {
  args?: string[];
  env?: Record<string, string>;
  omittedFields?: ConfigSyncMcpOmission[];
}

/** 技能源路径不进入配置包；导入阶段会为 path 写入受控本机路径。 */
export interface ConfigSyncSkill extends Omit<SkillEntry, 'path'> {
  /** 外部输入类型保持可构造；codec 在信任边界强制要求空字符串。 */
  path: string;
}

/** 指令源路径不进入配置包；导入阶段会为 sourcePath 写入受控本机路径。 */
export interface ConfigSyncInstruction extends Omit<InstructionEntry, 'sourcePath'> {
  sourcePath?: '';
}

export interface ConfigSyncState {
  providers: ConfigSyncProvider[];
  skills: ConfigSyncSkill[];
  mcpServers: ConfigSyncMcpServer[];
  instructions: ConfigSyncInstruction[];
  presets: Preset[];
  agentTypes: AgentTypeEntry[];
  subagentModels: SubagentModelEntry[];
  defaultModel?: DefaultModelRef | null;
  defaultModelFollowLast?: boolean;
  titleSummaryModel?: DefaultModelRef | null;
  toolBatchLabelModel?: DefaultModelRef | null;
  intentPredictionModel?: DefaultModelRef | null;
  gitCommitModel?: DefaultModelRef | null;
  imageGenerationModel?: DefaultModelRef | null;
  memoryDistillModel?: DefaultModelRef | null;
  memoryChatModel?: string;
  memoryLanguage?: string;
  smartCompactModel?: DefaultModelRef | null;
  approvalReviewer?: DefaultModelRef | null;
  classifierModel?: DefaultModelRef | null;
  classifierTimeoutMs?: number;
  titleSummaryEnabled?: boolean;
  toolBatchLabelEnabled?: boolean;
  intentPredictionEnabled?: boolean;
  compactStrategy?: CompactStrategy;
  smartCompactEnabled?: boolean;
  smartCompactMode?: SmartCompactMode;
  continuousMemoryTrigger?: ContinuousMemoryTrigger;
  backgroundCompaction?: BackgroundCompaction;
  /** 记忆向量模型注册表 id（`none` / `local:*` / `remote:*`） */
  memoryEmbeddingModel?: string;
  /** 会话结束后是否用 LLM 自动蒸馏长期记忆；缺省关 */
  memoryDistillEnabled?: boolean;
  /** 记忆创建后是否用 LLM 异步抽取实体图谱；缺省关 */
  memoryKgEnabled?: boolean;
  defaultReasoningEnabled?: boolean;
  defaultThinkingLevel?: SessionThinkingLevel;
  defaultPresetId?: string;
  subagentModelsEnabled?: boolean;
  disabledBuiltinAgentTypes?: string[];
  disabledBuiltinTools?: string[];
  /** Exa 兜底 key。空或缺省 = 免 key；明文包会剔除，加密包才带走。 */
  exaApiKey?: string;
  subagentAllowedModes?: ('task' | 'coworker')[];
  theme?: 'light' | 'dark' | 'system' | 'sync-terminal';
  accentColor?: AccentColor;
  language?: Locale;
  terminalTheme?: string;
  terminalFontSize?: number;
  terminalFontFamily?: string;
  terminalFontWeight?:
    | 'normal'
    | 'bold'
    | '100'
    | '200'
    | '300'
    | '400'
    | '500'
    | '600'
    | '700'
    | '800'
    | '900';
  terminalFontWeightBold?:
    | 'normal'
    | 'bold'
    | '100'
    | '200'
    | '300'
    | '400'
    | '500'
    | '600'
    | '700'
    | '800'
    | '900';
  favoriteTerminalThemes?: string[];
  statusLineSegments?: StatusLineSegmentId[];
  loadLocalSkills?: boolean;
  loadHarnessAssets?: boolean;
  exploreFoldEnabled?: boolean;
  rtkEnabled?: boolean;
  bashInterceptEnabled?: boolean;
  editMode?: EditMode;
  /** @deprecated 仅用于读取旧配置包；校验后迁为 editMode。 */
  hashlineEditEnabled?: boolean;
  openChangesOnFileEdit?: boolean;
  filesShowHiddenEntries?: boolean;
  compactReadOnlyTools?: boolean;
  expandLiveEdits?: boolean;
  expandLiveReasoning?: boolean;
  autoExpandImageViews?: boolean;
  autoCollapseTurns?: boolean;
  autoCollapseOldTurns?: boolean;
  autoCollapseOldTurnsHours?: number;
  pureModeEnabled?: boolean;
  pureModeKeepTurns?: number;
  turnCollapseRetentionDays?: number;
  planApprovalFullText?: boolean;
  quoteSelectionButton?: boolean;
  reminderBarVisible?: boolean;
  collapseCompletedActivity?: boolean;
  collapseLiveActivity?: boolean;
  liveActivityFoldDelaySec?: number;
  pinUnfinishedTodos?: boolean;
  chatWide?: boolean;
  navRailSide?: 'left' | 'right' | 'off';
  chatTypography?: ChatTypography;
  /** 粘贴纯文本转 txt 附件的字符门槛 */
  pastedTextFileMinChars?: number;
  notifyMainAgentOnly?: boolean;
  maxActiveCoworkers?: number;
  subagentRequestBudget?: number;
  autoRetryLimit?: number;
  generationStallTimeoutMin?: number;
  autoArchiveIdleDays?: number;
  autoArchiveMergedWorktrees?: boolean;
  autoDeleteArchivedDays?: number;
  activeRetentionMinutes?: number;
  backgroundRandomInterval?: number;
  backgroundOpacity?: number;
  backgroundBlur?: number;
  backgroundBrightness?: number;
  backgroundSaturation?: number;
  backgroundMask?: number;
  borderOpacity?: number;
  backgroundComposerOpacity?: number;
  backgroundCodeOpacity?: number;
  backgroundSizeMode?: 'cover' | 'contain' | 'repeat' | 'center';
  keybindings?: Record<string, string>;
  usageModelPricing?: PricingTable;
}

export interface ConfigSyncSkillFile {
  /** POSIX 相对路径；content 是规范 base64。 */
  path: string;
  content: string;
  executable?: boolean;
}

export interface ConfigSyncSkillResource {
  id: string;
  files: ConfigSyncSkillFile[];
}

export interface ConfigSyncInstructionResource {
  id: string;
  content: string;
}

export interface ConfigSyncSystemPromptResource {
  id: string;
  content: string;
}

export interface ConfigSyncBundle {
  format: 'enso-config';
  version: 1;
  createdAt: string;
  state: ConfigSyncState;
  resources: {
    skills: ConfigSyncSkillResource[];
    instructions: ConfigSyncInstructionResource[];
    /** v1 向后兼容可选；旧包缺省为空 */
    systemPrompts?: ConfigSyncSystemPromptResource[];
  };
  secretsIncluded: boolean;
}
