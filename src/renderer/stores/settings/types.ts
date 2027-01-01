import type { ChatTypography } from '@shared/chatTypography';
import type { CompactStrategy } from '@shared/compactStrategy';
import type { ComposerToolbarSettings } from '@shared/composerToolbar';
import type {
  DefaultModelRef,
  DeterministicModelUnavailability,
  OauthCredentialBlock,
} from '@shared/defaultModel';
import type { ContextMenuOpen, FileOpenRule } from '@shared/fileOpening';
import type { Locale } from '@shared/i18n';
import type { PrivacyMaskSettings } from '@shared/privacyMask/settings';
import type { ProxyMode } from '@shared/proxy';
import type { ShellLimits } from '@shared/shellLimits';
import type { StatusLineSegmentId } from '@shared/statusLine';
import type { TerminalShell } from '@shared/terminalShell';
import type {
  AgentTypeEntry,
  EditMode,
  InstructionEntry,
  McpLoadMode,
  McpServerEntry,
  ModelProvider,
  Preset,
  Project,
  ProjectGroup,
  SkillEntry,
  SubagentModelEntry,
} from '@shared/types';
import type {
  AgentMode,
  ApprovalMode,
  ModelRef,
  SessionThinkingLevel,
  ThinkingLevel,
} from '@shared/types/agent';
import type { UpdateChannel } from '@shared/updater/channel';
import type { AutoRestartMode } from '@shared/updater/idleRestart';
import type { ModelPricing, PricingTable } from '@shared/usage/pricing';
import type { VirtualClassifierConfig, VirtualModelEntry } from '@shared/virtualModels';
import type { WebSearchChainEntry } from '@shared/webSearchChain';
import type { WindowsLocalShell } from '@shared/windowsLocalShell';
import type { OauthCredentialSnapshot } from '@/stores/oauthCredentials';

export type DefaultModelRevalidation =
  | {
      status: 'unchanged';
      defaultModel: DefaultModelRef | null;
      writeback: false;
    }
  | ({
      status: 'deferred';
      defaultModel: DefaultModelRef | null;
      writeback: false;
    } & OauthCredentialBlock)
  | {
      status: 'stale';
      defaultModel: DefaultModelRef | null;
      writeback: false;
    }
  | {
      /** 默认模型确定不可用：原样保留，只标记原因，从不替换或清空 */
      status: 'unavailable';
      defaultModel: DefaultModelRef;
      reason: DeterministicModelUnavailability;
      writeback: false;
    };

export type Theme = 'light' | 'dark' | 'system' | 'sync-terminal';

export { ACCENT_COLORS, type AccentColor } from '@shared/accentColor';
export { type ExperimentalUiStyle, UI_STYLES, type UiStyle } from '@shared/uiStyle';

export type FontWeight =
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

/** 背景图来源：单张图片 / 本地文件夹随机 / 远程 URL */
export type BackgroundSourceType = 'file' | 'folder' | 'url';

/** 背景图填充方式（映射到 background-size/repeat/position） */
export type BackgroundSizeMode = 'cover' | 'contain' | 'repeat' | 'center';

export interface SettingsState {
  // UI
  theme: Theme;
  /** 界面主题；插件主题暂不可用时按 enso 渲染但保留原值 */
  themeId: import('@shared/theme/types').ThemeKey;
  /** 界面强调色；缺省跟随主题 */
  accentColor: import('@shared/accentColor').AccentColor;
  /** 本机界面风格，缺省液态玻璃；default 是经典界面的持久化标识。 */
  uiStyle: import('@shared/uiStyle').UiStyle;
  /** macOS 26+ 原生液态玻璃窗口材质开关，默认开启；非 macOS 禁用。 */
  nativeLiquidGlass: boolean;
  /** 是否注入 userData/user.css */
  userCssEnabled: boolean;
  /** 全局界面边框相对主题原色的不透明度，0–1；不影响文字与图标 */
  borderOpacity: number;
  language: Locale;

  /**
   * 按扩展名保存本地文件打开方式；空数组使用系统默认策略。
   */
  fileOpenRules: FileOpenRule[];
  contextMenuOpen: ContextMenuOpen;
  /** 文件树与文件搜索是否显示点文件/点目录及默认忽略目录；缺省 false（保持原行为） */
  filesShowHiddenEntries: boolean;

  // 终端外观
  terminalTheme: string;
  terminalFontSize: number;
  terminalFontFamily: string;
  terminalFontWeight: FontWeight;
  terminalFontWeightBold: FontWeight;
  terminalShell: TerminalShell;
  favoriteTerminalThemes: string[];
  /** 模型选择器星标，`providerId/modelId` */
  pinnedModels: string[];
  /** 模型选择器最近使用，最近的在前 */
  recentModels: ModelRef[];

  /**
   * 状态栏开启的段位序列。⚠️ **数组顺序即渲染顺序**（段位支持用户拖拽排序）；
   * 关闭的段位直接不在数组里，重新开启时追加到末尾。
   * 权威 id 全集与预设见 `@shared/statusLine`；「当前是哪个预设」由 `statusLinePresetOf`
   * 按序列反推，不额外持久化 preset 字段。
   * ⚠️ 外部可能手改 settings.json，rehydrate 时会做归一化（见 index.ts 的 onRehydrateStorage）。
   */
  statusLineSegments: StatusLineSegmentId[];

  /** 是否让 agent 加载本机 skill（.agents/skills、.pi/skills）；缺省视为 true */
  loadLocalSkills: boolean;

  /** 是否同时加载项目内 .claude/.codex/.cursor 的 skills 与规则文件（.cursorrules、.cursor/rules）；缺省 false */
  loadHarnessAssets: boolean;

  /** Windows 本地 agent 命令壳；auto=本机 PowerShell。SSH/非 Windows 忽略。 */
  windowsLocalShell: WindowsLocalShell;

  /** 隔离会话 worktree 的根目录（绝对路径）；'' = userData/worktrees。设备本地，不参与 config-sync */
  worktreeRoot: string;

  /** 探后折叠：模型可 explore_mark / explore_fold；缺省关 */
  exploreFoldEnabled: boolean;

  /** RTK 命令压缩；缺省开，新建或冷恢复会话生效。 */
  rtkEnabled: boolean;
  /** 会话请求对 Anthropic Messages 模型用 1h prompt cache；缺省关，下一次请求生效。 */
  longCacheRetention: boolean;
  persistentModeEnabled: boolean;
  /** 本机 agy CLI。binaryPath 空则从 PATH 查找。skipPermissions 默认关。 */
  agy: AgySettings;
  /** 后台操作电脑时显示被操作窗口的画中画（macOS） */
  computerPreview: boolean;
  /** computer 操作任何 app 都不再询问（macOS），缺省关 */
  computerAllowAllApps: boolean;
  /** 允许已配对的手机/远程设备查看并控制本机桌面屏幕，缺省关（仅可在本机开启） */
  remoteScreenEnabled: boolean;
  /** 锁屏时在手机上显示锁屏画面，缺省关（仅可在本机开启；Windows 上等于装着锁屏组件） */
  remoteScreenLockView: boolean;
  /** 锁屏时允许在手机上逐键输入密码，缺省关（仅可在本机开启，且依赖锁屏画面） */
  remoteScreenLockInput: boolean;
  /** 聊天网页链接默认在内置浏览器打开（需启用 browser 工具），Cmd/Ctrl+点击走系统浏览器 */
  openLinksInBuiltinBrowser: boolean;

  /** Code 会话也启用受保护动作底线（Bot 会话恒开）；缺省关，新建或冷恢复会话生效。 */
  protectedActionsInCode: boolean;

  /** dcg 命令守卫：命中危险命令强制真人确认；需先安装二进制，新建或冷恢复会话生效。 */
  dcgEnabled: boolean;

  /** dcg system.processes pack：拦截 pkill/killall/kill -1 等批量杀进程命令；需 dcg 0.17.2+，新建或冷恢复会话生效。 */
  dcgProcessGuard: boolean;

  /** 文件编辑工具模式；缺省 apply_patch，新建或冷恢复会话生效。 */
  editMode: EditMode;

  /** 上下文压缩策略；缺省 standard，新会话生效。 */
  compactStrategy: CompactStrategy;
  /** 旧设置兼容：rehydrate 后由策略选择取代。 */
  smartCompactEnabled: boolean;
  /** 智能压缩独立模型；null = 跟随当前会话模型 */
  smartCompactModel: DefaultModelRef | null;
  /** 验证式压缩档位；缺省 auto */
  smartCompactMode: import('@shared/smartCompactMode').SmartCompactMode;
  /** 持续记忆主动压缩触发点；缺省按窗口 50% */
  continuousMemoryTrigger: import('@shared/continuousMemoryTrigger').ContinuousMemoryTrigger;
  /** 后台压缩：用到压缩阈值的设定比例时提前准备摘要；缺省关，比例 65% */
  backgroundCompaction: import('@shared/backgroundCompaction').BackgroundCompaction;

  /** 记忆向量模型注册表 id（none / local:* / remote:*）；模型文件在 userData，这里只存 id */
  memoryEmbeddingModel: string;
  /** 本地模型未就绪时是否后台下载；设备本地，缺省关 */
  memoryEmbeddingAutoDownload: boolean;
  /** 本地记忆模型空闲卸载分钟数；5/10/30，0 = 永不，缺省 10 */
  memoryModelIdleMinutes: number;
  /** remote:* 模型使用哪个已配置 provider 的 baseUrl/apiKey；设备本地 */
  memoryEmbeddingRemoteProviderId: string | null;
  /** 会话结束后是否用 LLM 自动蒸馏长期记忆；缺省关（只想手动记忆的用户保持关闭） */
  memoryDistillEnabled: boolean;
  /** 深度 Agentic Dream 模式（离线多轮整理 + 只读代码核验，高 Token 消耗）；缺省关 */
  memoryDeepDreamEnabled: boolean;
  /** 会话结束后等多少分钟再提炼，窗口内同项目会话合并成一次；0 = 立即，缺省 5 */
  memoryDistillWindowMinutes: number;
  /** 记忆创建后是否用 LLM 异步抽取实体图谱；缺省关 */
  memoryKgEnabled: boolean;
  /** 记忆写入后是否用 LLM 复核新旧记忆的矛盾（只标 challenges 待审）；缺省关 */
  memoryReconcileEnabled: boolean;
  /** 自动遗忘第一档：衰减进检索排序（只降权，不改状态）。缺省开 */
  memoryDecayEnabled: boolean;
  /** 自动遗忘第二档：把「冷且不重要」的记忆标成归档候选（只标记）。缺省关 */
  memoryDecayArchiveCandidates: boolean;
  /** 自动遗忘第三档：每轮把候选直接归档（只归档不删除）。缺省关 */
  memoryDecayAutoArchive: boolean;
  /** 超过这么多天没被检索命中算「冷」；缺省 90 天 */
  memoryDecayStaleDays: number;
  /** 重要度 <= 这个值算「不重要」；缺省 0.5（提炼允许写库的最低档） */
  memoryDecayMaxImportance: number;
  /** 巡检间隔（天）；缺省 7 */
  memoryDecayIntervalDays: number;
  /** 秘书派发时按任务内容检索并注入相关记忆；缺省开 */
  memoryDispatchRecallEnabled: boolean;
  /** 实验功能：Bot 模式；缺省关，关闭时 Main 不启动 Bot 后台逻辑 */
  botModeEnabled: boolean;
  /** 实验功能：临时会话；缺省关，关闭只藏入口，不删已有会话 */
  scratchSessionsEnabled: boolean;
  /** 实验功能（macOS）：Finder 拖文件时屏幕右上角弹出投放浮窗；缺省关 */
  dropShelfEnabled: boolean;
  /** 实验功能：秘书 Agent；缺省关，关闭时 Main 拒绝全部秘书 IPC、工具执行与会话 spawn */
  secretaryEnabled: boolean;
  /** 实验功能：秘书上下文分代；缺省关，关闭后停止新换代，已有跨代历史照常可读 */
  secretaryContextGenerationsEnabled: boolean;
  /** Bot 群聊智能选人的分类来源；null 走标题模型回退链 judge */
  botRouteClassifier: VirtualClassifierConfig | null;
  /** Bot 辅助任务（自动设置能力等）用的模型；null 跟随默认模型 */
  botAssistantModel: DefaultModelRef | null;
  /** Bot 全局并发上限（私聊/群聊/委派/例行共用）；缺省 4，范围 1–16 */
  botMaxRunningTurns: number;
  /** 实验功能：Bot 群聊讨论模式；缺省关，关闭时群聊路由与 main 一致；只在本机，不参与同步 */
  botDiscussModeEnabled: boolean;

  /** 是否自动检查并下载应用更新；缺省 true */
  autoUpdate: boolean;
  /** 更新下载完成后的自动重启：关 / 空闲时 / 不等空闲；缺省关 */
  autoRestartForUpdate: AutoRestartMode;
  /** 更新渠道：稳定版 / 内测版；缺省稳定版，只在本机 */
  updateChannel: UpdateChannel;
  /** 权限不变的插件市场更新自动安装；缺省开，只在本机 */
  pluginAutoUpdate: boolean;
  /** 记录插件控制台与运行日志到磁盘；缺省关，只在本机 */
  pluginLoggingEnabled: boolean;
  /** 记录应用日志（main.log / agent.log 等）到磁盘；缺省关，只在本机 */
  appLoggingEnabled: boolean;

  /** 网络代理：系统 / 直连 / 自定义；缺省 system */
  proxyMode: ProxyMode;
  /** 自定义代理 URL，仅 custom 模式使用 */
  customProxyUrl: string;
  /** 大请求 HTTP/1.1 降级与按凭据并发自适应；缺省关，下一次请求生效。只在本机。 */
  networkResilience: boolean;
  /** 额外信任的 CA 证书文件路径（NODE_EXTRA_CA_CERTS），只存路径 */
  customCaCertPath: string;

  /**
   * git 可执行文件路径（主进程所有 git 调用都用它）；留空 = 自动探测。
   * Windows 上自动探测会看常见安装目录与注册表，改完不用重启 App。
   */
  gitExecutablePath: string;
  /**
   * Winc 可执行文件路径（默认 `winc` 走 PATH；portable ZIP 可填绝对路径）。
   * 设备本地，不跨机同步；改完立即生效。
   */
  wincExecutablePath: string;

  /** agent 新完成文件改动时打开右侧 Changes；缺省 false */
  openChangesOnFileEdit: boolean;
  /** 只读工具（read/grep/find/ls）一行化 + 进行中的轮也折组；缺省 true */
  compactReadOnlyTools: boolean;
  /** agent 运行中 edit/write 的行到位时自动展开 diff/内容；缺省 true */
  expandLiveEdits: boolean;
  /** 推理流式输出时自动展开思考块，结束后仍收起；缺省 true，与改前行为一致 */
  expandLiveReasoning: boolean;
  /** image_view 工具结果图到位时自动展开；缺省 true，与改前行为一致 */
  autoExpandImageViews: boolean;
  /** 发送新消息后自动折叠历史轮次，只留最后一轮展开；缺省 false */
  autoCollapseTurns: boolean;
  /** 打开会话时默认折叠早于时限的旧轮次；缺省 false，关闭即完全保持现状 */
  autoCollapseOldTurns: boolean;
  /** 旧轮次默认折叠的时限（小时）：1 / 6 / 24 / 72 / 168 / 720，缺省 24 */
  autoCollapseOldTurnsHours: number;
  /** 纯净模式：历史轮次超过阈值后只保留问题、结论、交付物与待交互行；缺省关 */
  pureModeEnabled: boolean;
  /** 纯净模式保留完整的最近轮次数：1 / 2 / 3 / 5 / 10 / 20，缺省 5 */
  pureModeKeepTurns: number;
  /** 持久化轮次折叠覆盖的保留天数：1 / 7 / 30 / 0（永不过期），缺省 30 */
  turnCollapseRetentionDays: number;
  /** 计划待审批时直接展示计划全文而不折叠审批框；缺省 false，关闭即保持现状 */
  planApprovalFullText: boolean;
  /** 会话里选中文字时浮出「引用」按钮；缺省 true */
  quoteSelectionButton: boolean;
  /** 输入框上方的提醒条；缺省 true。只控制这条 UI，不影响提醒到点触发 */
  reminderBarVisible: boolean;
  /** composer 工具行按钮的 pin/排序；默认 preset/分支/权限/模型 pin 在外面，其余折叠进「更多」popover */
  composerToolbar: ComposerToolbarSettings;
  /** 粘贴纯文本达到多少字符转成 txt 附件；缺省 50_000，范围 1_000–100_000 */
  pastedTextFileMinChars: number;
  /** 回答完成后把连续的思考与工具调用折成一行过程摘要 */
  collapseCompletedActivity: boolean;
  /** 回答过程中折叠工作步骤；缺省开 */
  collapseLiveActivity: boolean;
  /** 0 表示即时显示摘要，1–60 表示已完成步骤的等待秒数。 */
  liveActivityFoldDelaySec: number;
  /** 输入框上方固定显示最新 todo 清单（仍有未完成项时）；缺省 true */
  pinUnfinishedTodos: boolean;
  /** 对话区上方顶栏以标签显示活跃中会话；Bot 模式开启时不显示；缺省 false */
  headerSessionTabs: boolean;
  /** 顶栏标签另含这么多分钟内有过消息的会话；0 只显示活跃中；缺省 30 */
  headerRecentMinutes: number;
  /** 聊天列铺满：去掉两侧阶梯 max-w；缺省 false（居中阅读宽度） */
  chatWide: boolean;
  /** 轮次刻度在对话左侧、右侧，或关闭；缺省 left */
  navRailSide: 'left' | 'right' | 'off';
  /** 会话正文排版；标题、表格与行内代码按正文比例 */
  chatTypography: ChatTypography;
  /** 仅主 agent 发送完成/失败通知；coworker 提问/审批仍提醒；缺省 true */
  notifyMainAgentOnly: boolean;
  /** 同一父会话同时在编 coworker 上限；缺省 5，范围 1–20 */
  maxActiveCoworkers: number;
  /** 子代理单次 Run 的模型请求软上限；0 关闭，收到新消息开新 Run 重新计数；缺省 200 */
  subagentRequestBudget: number;
  /** 瞬态错误自动重试次数；0 关闭，-1 无限；缺省 3 */
  autoRetryLimit: number;
  /** 发往模型前的隐私脱敏；缺省关闭，不参与配置同步 */
  privacyMasking: PrivacyMaskSettings;
  /** 命令时限覆盖（让位 / task_output 上限 / 配额等）；只在 settings.json 手改，Main 与 worker 用 resolveShellLimits 解析，坏值回落默认 */
  shell: Partial<ShellLimits>;
  /** SSH 远端单次命令超时（秒）；缺省 30，范围 5–300 */
  sshTimeoutSeconds: number;
  /** 无 token/工具结果超过此时长则中止；0 = 永不；单位分钟 */
  generationStallTimeoutMin: number;
  /** 闲置超过此天数自动归档；0 = 永不；缺省 30 */
  autoArchiveIdleDays: number;
  /** 已合并 worktree 清理并归档；缺省关 */
  autoArchiveMergedWorktrees: boolean;
  /** 归档超过此天数自动删除；0 = 永不；缺省 0 */
  autoDeleteArchivedDays: number;
  /** 侧栏「活跃中」按最后一条消息留存的分钟数；0 = 关（看过即退出）；缺省 0 */
  activeRetentionMinutes: number;

  // 背景图（主窗口生效；渲染见 BackgroundLayer + useBackgroundImage）
  /** 背景图总开关；缺省 false */
  backgroundImageEnabled: boolean;
  backgroundSourceType: BackgroundSourceType;
  /** file 模式：本地图片/视频绝对路径 */
  backgroundImagePath: string;
  /** folder 模式：随机取图的本地目录 */
  backgroundFolderPath: string;
  /** url 模式：http(s) 图片地址（经主进程代理加载） */
  backgroundUrlPath: string;
  /** folder/url 模式下定时自动换图 */
  backgroundRandomEnabled: boolean;
  /** 自动换图间隔（秒），setter 内 clamp 5–86400 */
  backgroundRandomInterval: number;
  /** 背景可见度 0–1；整张壁纸（含遮罩）在画布上统一合成，普通面板不重复叠色 */
  backgroundOpacity: number;
  /** 模糊半径 0–20 px */
  backgroundBlur: number;
  /** 亮度 0–2（1 为原图） */
  backgroundBrightness: number;
  /** 饱和度 0–2（1 为原图） */
  backgroundSaturation: number;
  /** 壁纸遮罩 0–1：主题色盖在图上的比例，0 为原图 */
  backgroundMask: number;
  /** 底部输入框（Composer）的不透明度 0–1，独立于面板 alpha 单独可调 */
  backgroundComposerOpacity: number;
  /** 代码块 / diff 视图的不透明度 0–1，独立可调（保可读性同时透出背景） */
  backgroundCodeOpacity: number;
  backgroundSizeMode: BackgroundSizeMode;
  /**
   * 手动刷新计数器。设置页点「立即刷新」时 +1，
   * 驱动 BackgroundLayer 重新随机选图 / 绕开远程缓存。
   */
  backgroundRefreshNonce: number;

  // 模型供应商
  providers: ModelProvider[];
  /** 尚未自选模型的新会话与 Enso 共用的全局默认；只保存 provider entry id + model id */
  defaultModel: DefaultModelRef | null;
  /** 新会话跟随聊天里最后一次选的模型；缺省关（钉死当前 defaultModel） */
  defaultModelFollowLast: boolean;
  /** 会话标题总结：首条用户消息后用小模型生成短标题；缺省关 */
  titleSummaryEnabled: boolean;
  /** 工具批次一句话标签：每批工具调用完成后用该功能自己的模型生成短标签显示在折叠组头；缺省关 */
  toolBatchLabelEnabled: boolean;
  intentPredictionEnabled: boolean;
  /** 会话标题总结用的模型；null = 跟随全局默认 */
  titleSummaryModel: DefaultModelRef | null;
  /** 工具批次标签用的模型；null = 跟随全局默认 */
  toolBatchLabelModel: DefaultModelRef | null;
  /** 输入框意图预测用的模型；null = 跟随全局默认 */
  intentPredictionModel: DefaultModelRef | null;
  /** Git 提交面板「AI 生成」用的模型；null = 未配置 */
  gitCommitModel: DefaultModelRef | null;
  /** 是否使用自定义提示词；正文存 userData/git-commit-prompt.txt，不进 settings */
  gitCommitPromptCustomized: boolean;
  imageGenerationModel: DefaultModelRef | null;
  /** 记忆提炼模型；null = 跟随标题模型 → 全局默认的既有回退链 */
  memoryDistillModel: DefaultModelRef | null;
  /** 记忆整理/深度整理模型的推理深度；null = 跟随模型默认，'off' = 关闭推理，或指定 ThinkingLevel */
  memoryDistillReasoning: ThinkingLevel | 'off' | null;
  /** 记忆补全走远程还是本地 GGUF；`remote` 或 `local:*` 注册表 id */
  memoryChatModel: string;
  /** 提炼出的记忆用什么语言写；缺省英文（检索与去重都对英文更稳） */
  memoryLanguage: string;
  /** 助手代审模型；null = 该档不可用 */
  approvalReviewer: DefaultModelRef | null;
  /** 全局分类器模型（自动思考档位等分类任务复用）；null = 未配置 */
  classifierModel: DefaultModelRef | null;
  /** 全局分类器超时（毫秒）；缺省 4000 */
  classifierTimeoutMs: number;
  /** 决策模型代审托管：未放行的操作直接拒绝并交回模型，不再问人（受保护动作除外） */
  approvalAutoManage: boolean;
  /** 决策模型代审放行阈值：0.85 / 0.9 / 0.95；其他值按 0.9 */
  approvalAllowThreshold: number;
  /** 上次选的审批档；null = 新会话仍按代审可用性默认 */
  lastApprovalMode: ApprovalMode | null;
  /** 新会话默认是否开启推理；缺省 true */
  defaultReasoningEnabled: boolean;
  /** 新会话默认思考深度；缺省 medium */
  defaultThinkingLevel: SessionThinkingLevel;

  // Skills / MCP servers（按引用登记，内容留在源应用目录）
  skills: SkillEntry[];
  mcpServers: McpServerEntry[];
  instructions: InstructionEntry[];

  // 注入组合预设（默认预设不入库，运行时合成）
  presets: Preset[];
  /** 新会话默认预设；'default' = 内置全局预设（跟随 enabled 开关） */
  defaultPresetId: string;
  agentTypes: AgentTypeEntry[];
  /** 允许主 agent 给 subagent/coworker 指定模型；缺省 false */
  subagentModelsEnabled: boolean;
  /** 子代理可选模型列表（模型 + 选型描述） */
  subagentModels: SubagentModelEntry[];
  /** 虚拟模型：按请求路由到真实成员模型 */
  virtualModels: VirtualModelEntry[];
  /** 被关闭的内置子代理类型（name 集合） */
  disabledBuiltinAgentTypes: string[];
  /** 被关闭的通用内置 skill（id 集合；默认全开） */
  disabledBuiltinSkills: string[];
  /** 被关闭的内置工具（id 集合;默认全开） */
  disabledBuiltinTools: string[];
  /** web_search 全局候选链（空 = 现行行为：会话模型原生 → Exa） */
  webSearchChain: WebSearchChainEntry[];
  /** Exa API key（空 = 免 key 托管兜底）；与供应商 key 同通道保存 */
  exaApiKey: string;
  /** 被关闭的内置工作流预设（id 集合;默认全开） */
  disabledWorkflowPresets: string[];
  /** 统一 subagent 工具允许创建的 Agent 模式。 */
  subagentAllowedModes: AgentMode[];

  /** 是否已完成首次运行引导；老用户（已有配置）视为已完成 */
  onboarded: boolean;
  /** 是否已完成升级后的界面风格选择引导（仅本机生效） */
  uiStyleOnboarded: boolean;

  /** 快捷键覆盖(action → 绑定串);只存与默认不同的项 */
  keybindings: Record<string, string>;

  // Projects（本地目录引用，作为会话工作目录）
  projects: Project[];
  /** 扁平项目组；缺省 []。项目用 groupId 挂靠 */
  projectGroups: ProjectGroup[];

  /** 用量估算覆盖：精确 model id → 四项单价 $/M；缺省 {} */
  usageModelPricing: PricingTable;

  // Setters（此行是文本锚点：configSync 测试按它切分数据字段与 action，勿改写或翻译）
  setTheme: (theme: Theme) => void;
  setThemeId: (themeId: import('@shared/theme/types').ThemeKey) => void;
  setAccentColor: (accent: import('@shared/accentColor').AccentColor) => void;
  setUiStyle: (uiStyle: import('@shared/uiStyle').UiStyle) => void;
  setNativeLiquidGlass: (enabled: boolean) => void;
  setUserCssEnabled: (enabled: boolean) => void;
  setLanguage: (language: Locale) => void;
  setTerminalTheme: (theme: string) => void;
  setTerminalFontSize: (size: number) => void;
  setTerminalFontFamily: (family: string) => void;
  setTerminalFontWeight: (weight: FontWeight) => void;
  setTerminalFontWeightBold: (weight: FontWeight) => void;
  setTerminalShell: (value: TerminalShell) => void;
  setWorktreeRoot: (path: string) => void;
  setFileOpenRules: (rules: unknown) => void;
  setContextMenuOpen: (value: unknown) => void;
  setFilesShowHiddenEntries: (value: boolean) => void;
  toggleFavoriteTerminalTheme: (theme: string) => void;
  togglePinnedModel: (key: string) => void;
  recordRecentModel: (ref: ModelRef) => void;
  removeRecentModel: (ref: ModelRef) => void;
  setLoadLocalSkills: (value: boolean) => void;
  setLoadHarnessAssets: (value: boolean) => void;
  setWindowsLocalShell: (value: WindowsLocalShell) => void;
  setExploreFoldEnabled: (value: boolean) => void;
  setRtkEnabled: (value: boolean) => void;
  setLongCacheRetention: (value: boolean) => void;
  setPersistentModeEnabled: (value: boolean) => void;
  setAgy: (value: AgySettings) => void;
  setComputerPreview: (value: boolean) => void;
  setComputerAllowAllApps: (value: boolean) => void;
  setRemoteScreenEnabled: (value: boolean) => void;
  setRemoteScreenLockView: (value: boolean) => void;
  setRemoteScreenLockInput: (value: boolean) => void;
  setOpenLinksInBuiltinBrowser: (value: boolean) => void;
  setProtectedActionsInCode: (value: boolean) => void;
  setDcgEnabled: (value: boolean) => void;
  setDcgProcessGuard: (value: boolean) => void;
  setMemoryEmbeddingModel: (value: string) => void;
  setMemoryEmbeddingAutoDownload: (value: boolean) => void;
  setMemoryModelIdleMinutes: (value: number) => void;
  setMemoryEmbeddingRemoteProviderId: (value: string | null) => void;
  setMemoryDistillEnabled: (value: boolean) => void;
  setMemoryDeepDreamEnabled: (value: boolean) => void;
  setMemoryDistillWindowMinutes: (value: number) => void;
  setMemoryKgEnabled: (value: boolean) => void;
  setMemoryReconcileEnabled: (value: boolean) => void;
  setMemoryDecayEnabled: (value: boolean) => void;
  setMemoryDecayArchiveCandidates: (value: boolean) => void;
  setMemoryDecayAutoArchive: (value: boolean) => void;
  setMemoryDecayStaleDays: (value: number) => void;
  setMemoryDecayMaxImportance: (value: number) => void;
  setMemoryDecayIntervalDays: (value: number) => void;
  setMemoryDispatchRecallEnabled: (value: boolean) => void;
  setBotModeEnabled: (value: boolean) => void;
  setScratchSessionsEnabled: (value: boolean) => void;
  setDropShelfEnabled: (value: boolean) => void;
  setSecretaryEnabled: (value: boolean) => void;
  setSecretaryContextGenerationsEnabled: (value: boolean) => void;
  setBotRouteClassifier: (value: VirtualClassifierConfig | null) => void;
  setBotAssistantModel: (value: DefaultModelRef | null) => void;
  setBotMaxRunningTurns: (value: number) => void;
  setBotDiscussModeEnabled: (value: boolean) => void;
  setEditMode: (value: EditMode) => void;
  setCompactStrategy: (value: CompactStrategy) => void;
  setSmartCompactEnabled: (value: boolean) => void;
  setSmartCompactModel: (value: DefaultModelRef | null) => void;
  setSmartCompactMode: (value: import('@shared/smartCompactMode').SmartCompactMode) => void;
  setContinuousMemoryTrigger: (
    value: Partial<import('@shared/continuousMemoryTrigger').ContinuousMemoryTrigger>
  ) => void;
  setBackgroundCompaction: (
    value: Partial<import('@shared/backgroundCompaction').BackgroundCompaction>
  ) => void;
  setAutoUpdate: (value: boolean) => void;
  setAutoRestartForUpdate: (value: AutoRestartMode) => void;
  setUpdateChannel: (value: UpdateChannel) => void;
  setPluginAutoUpdate: (value: boolean) => void;
  setPluginLoggingEnabled: (enabled: boolean) => void;
  setAppLoggingEnabled: (enabled: boolean) => void;
  setProxyMode: (mode: ProxyMode) => void;
  setCustomProxyUrl: (url: string) => void;
  setNetworkResilience: (value: boolean) => void;
  setCustomCaCertPath: (path: string) => void;
  setGitExecutablePath: (path: string) => void;
  setWincExecutablePath: (path: string) => void;
  setOpenChangesOnFileEdit: (value: boolean) => void;
  setCompactReadOnlyTools: (value: boolean) => void;
  setExpandLiveEdits: (value: boolean) => void;
  setExpandLiveReasoning: (value: boolean) => void;
  setAutoExpandImageViews: (value: boolean) => void;
  setAutoCollapseTurns: (value: boolean) => void;
  setAutoCollapseOldTurns: (value: boolean) => void;
  setAutoCollapseOldTurnsHours: (value: number) => void;
  setPureModeEnabled: (value: boolean) => void;
  setPureModeKeepTurns: (value: number) => void;
  setTurnCollapseRetentionDays: (value: number) => void;
  setPlanApprovalFullText: (value: boolean) => void;
  setQuoteSelectionButton: (value: boolean) => void;
  setReminderBarVisible: (value: boolean) => void;
  setComposerToolbar: (value: ComposerToolbarSettings) => void;
  setPastedTextFileMinChars: (value: number) => void;
  setCollapseCompletedActivity: (value: boolean) => void;
  setCollapseLiveActivity: (value: boolean) => void;
  setLiveActivityFoldDelaySec: (value: number) => void;
  setPinUnfinishedTodos: (value: boolean) => void;
  setHeaderSessionTabs: (value: boolean) => void;
  setHeaderRecentMinutes: (minutes: number) => void;
  setChatWide: (value: boolean) => void;
  setNavRailSide: (value: 'left' | 'right' | 'off') => void;
  setChatTypography: (next: ChatTypography) => void;
  resetChatTypography: () => void;
  setNotifyMainAgentOnly: (value: boolean) => void;
  setMaxActiveCoworkers: (value: number) => void;
  setSubagentRequestBudget: (value: number) => void;
  setAutoRetryLimit: (value: number) => void;
  setPrivacyMasking: (value: PrivacyMaskSettings) => void;
  setSshTimeoutSeconds: (value: number) => void;
  setGenerationStallTimeoutMin: (minutes: number) => void;
  setAutoArchiveIdleDays: (days: number) => void;
  setAutoArchiveMergedWorktrees: (value: boolean) => void;
  setAutoDeleteArchivedDays: (days: number) => void;
  setActiveRetentionMinutes: (minutes: number) => void;

  // Background image actions（数值 setter 内部 clamp，非法值落回缺省）
  setBackgroundImageEnabled: (value: boolean) => void;
  setBackgroundSourceType: (type: BackgroundSourceType) => void;
  setBackgroundImagePath: (path: string) => void;
  setBackgroundFolderPath: (path: string) => void;
  setBackgroundUrlPath: (url: string) => void;
  setBackgroundRandomEnabled: (value: boolean) => void;
  setBackgroundRandomInterval: (seconds: number) => void;
  setBackgroundOpacity: (opacity: number) => void;
  setBackgroundBlur: (blur: number) => void;
  setBackgroundBrightness: (brightness: number) => void;
  setBackgroundSaturation: (saturation: number) => void;
  setBackgroundMask: (mask: number) => void;
  setBorderOpacity: (opacity: number) => void;
  setBackgroundComposerOpacity: (opacity: number) => void;
  setBackgroundCodeOpacity: (opacity: number) => void;
  setBackgroundSizeMode: (mode: BackgroundSizeMode) => void;
  /** 手动刷新：nonce +1，经多窗口同步触发主窗口重新取图 */
  bumpBackgroundRefresh: () => void;
  setStatusLineSegments: (segments: StatusLineSegmentId[]) => void;
  toggleStatusLineSegment: (id: StatusLineSegmentId, enabled: boolean) => void;

  // Provider 操作
  /** 按端点指纹去重（Custom 单独计）；撞车合并模型。返回新增或合并成功的条数 */
  addProviders: (providers: ModelProvider[]) => number;
  updateProvider: (id: string, updates: Partial<Omit<ModelProvider, 'id'>>) => void;
  removeProvider: (id: string) => void;

  /** 设置全局默认；只持久化 provider entry id + model id */
  setDefaultModel: (defaultModel: DefaultModelRef | null) => void;
  /** 打开后，聊天里换模型会写回全局默认；在设置里再选具体模型则钉死 */
  setDefaultModelFollowLast: (value: boolean) => void;
  /** 仅 follow-last 开启时写回默认模型，不把模式切回钉死 */
  rememberDefaultModelFromSelection: (selection: DefaultModelRef) => void;
  /** 用当前 OAuth 真凭证快照重校验；非 ready/stale 时绝不写回 */
  revalidateDefaultModel: (snapshot: OauthCredentialSnapshot) => DefaultModelRevalidation;
  setDefaultReasoningEnabled: (value: boolean) => void;
  setDefaultThinkingLevel: (level: SessionThinkingLevel) => void;
  // 标题总结操作
  setTitleSummaryEnabled: (value: boolean) => void;
  setToolBatchLabelEnabled: (value: boolean) => void;
  setIntentPredictionEnabled: (value: boolean) => void;
  /** 设置标题总结独立模型；null = 回到跟随全局默认 */
  setTitleSummaryModel: (model: DefaultModelRef | null) => void;
  setToolBatchLabelModel: (model: DefaultModelRef | null) => void;
  setIntentPredictionModel: (model: DefaultModelRef | null) => void;
  setGitCommitModel: (model: DefaultModelRef | null) => void;
  setGitCommitPromptCustomized: (value: boolean) => void;
  setImageGenerationModel: (model: DefaultModelRef | null) => void;
  /** 记忆提炼独立模型；null = 回落到标题模型 → 全局默认 */
  setMemoryDistillModel: (model: DefaultModelRef | null) => void;
  setMemoryDistillReasoning: (reasoning: ThinkingLevel | 'off' | null) => void;
  setMemoryChatModel: (modelId: string) => void;
  setMemoryLanguage: (language: string) => void;
  setApprovalReviewer: (model: DefaultModelRef | null) => void;
  setClassifierModel: (model: DefaultModelRef | null) => void;
  setClassifierTimeoutMs: (ms: number) => void;
  setApprovalAutoManage: (enabled: boolean) => void;
  setApprovalAllowThreshold: (threshold: number) => void;
  setLastApprovalMode: (mode: ApprovalMode) => void;
  // 技能操作
  /** 按技能目录路径去重，返回实际新增数量 */
  addSkills: (skills: SkillEntry[]) => number;
  updateSkill: (id: string, updates: Partial<Omit<SkillEntry, 'id'>>) => void;
  /** 一次写入筛选结果的 enabled，避免逐条 persist */
  setSkillsEnabled: (ids: string[], enabled: boolean) => void;
  removeSkill: (id: string) => void;
  toggleBuiltinSkill: (id: string, enabled: boolean) => void;

  // MCP 操作
  /** 按启动命令或 URL 去重，返回实际新增数量 */
  addMcpServers: (servers: McpServerEntry[]) => number;
  updateMcpServer: (id: string, updates: Partial<Omit<McpServerEntry, 'id'>>) => void;
  /** 一次写入筛选结果的 enabled，避免逐条 persist */
  setMcpServersEnabled: (ids: string[], enabled: boolean) => void;
  /** 一次把一批服务器改成常驻或按需，避免逐条 persist */
  setMcpServersLoadMode: (ids: string[], loadMode: McpLoadMode) => void;
  removeMcpServer: (id: string) => void;

  // 指令文件操作
  /** 按文件路径去重，返回实际新增数量 */
  addInstructions: (instructions: InstructionEntry[]) => number;
  updateInstruction: (id: string, updates: Partial<Omit<InstructionEntry, 'id'>>) => void;
  removeInstruction: (id: string) => void;

  // 预设操作
  addPreset: (preset: Omit<Preset, 'id'>) => Preset;
  updatePreset: (id: string, updates: Partial<Omit<Preset, 'id'>>) => void;
  removePreset: (id: string) => void;
  setDefaultPresetId: (id: string) => void;

  // 子代理模型操作
  setSubagentModelsEnabled: (value: boolean) => void;
  addSubagentModel: (entry: Omit<SubagentModelEntry, 'id'>) => SubagentModelEntry;
  updateSubagentModel: (id: string, updates: Partial<Omit<SubagentModelEntry, 'id'>>) => void;
  removeSubagentModel: (id: string) => void;
  /** 原子替换整张列表（向导确认）；条目 id 由调用方生成 */
  setSubagentModels: (entries: SubagentModelEntry[]) => void;
  /** 与同一启用状态的最近邻居交换；到边界或 id 不存在时不变 */
  moveSubagentModel: (id: string, direction: 'up' | 'down') => void;
  addVirtualModel: (entry: Omit<VirtualModelEntry, 'id'>) => VirtualModelEntry;
  updateVirtualModel: (id: string, updates: Partial<Omit<VirtualModelEntry, 'id'>>) => void;
  removeVirtualModel: (id: string) => void;

  // Agent 类型操作
  addAgentType: (entry: Omit<AgentTypeEntry, 'id'>) => AgentTypeEntry;
  updateAgentType: (id: string, updates: Partial<Omit<AgentTypeEntry, 'id'>>) => void;
  removeAgentType: (id: string) => void;
  toggleBuiltinAgentType: (name: string, enabled: boolean) => void;
  toggleBuiltinTool: (id: string, enabled: boolean) => void;
  setWebSearchChain: (entries: WebSearchChainEntry[]) => void;
  setExaApiKey: (key: string) => void;
  toggleWorkflowPreset: (id: string, enabled: boolean) => void;
  setSubagentAllowedModes: (modes: AgentMode[]) => void;

  // 首次运行引导
  setOnboarded: (value: boolean) => void;
  setUiStyleOnboarded: (value: boolean) => void;

  // 快捷键操作
  setKeybinding: (action: string, binding: string) => void;
  resetKeybinding: (action: string) => void;

  // 项目操作
  /** Main authority创建project并返回canonical projection。 */
  /** remote 传入时创建 ssh 远程项目;创建被拒(含远端探测失败)时抛 Error(message 可直接展示) */
  addProject: (
    path: string,
    remote?: { sshConnectionId: string },
    groupId?: string
  ) => Promise<Project | null>;
  removeProject: (id: string) => Promise<boolean>;
  createProjectGroup: (input: {
    name: string;
    emoji?: string;
    color?: string;
    defaultModel?: DefaultModelRef | null;
    defaultReasoningEnabled?: boolean | null;
    defaultThinkingLevel?: SessionThinkingLevel | null;
  }) => ProjectGroup;
  updateProjectGroup: (
    id: string,
    patch: {
      name?: string;
      emoji?: string;
      color?: string;
      defaultModel?: DefaultModelRef | null;
      defaultReasoningEnabled?: boolean | null;
      defaultThinkingLevel?: SessionThinkingLevel | null;
    }
  ) => void;
  removeProjectGroup: (id: string) => void;
  reorderProjectGroups: (activeId: string, overId: string) => void;
  setProjectGroupId: (projectId: string, groupId: string | null) => void;
  /** 空串或纯空白视为清除别名 */
  setProjectAlias: (projectId: string, alias: string | null) => void;
  setProjectDefaultModel: (
    projectId: string,
    model: DefaultModelRef | null,
    reasoning?: { reasoningEnabled: boolean; thinkingLevel: SessionThinkingLevel } | null
  ) => void;
  /** null = 跟随全局；数组覆盖全局（空 = 本项目全开） */
  setProjectDisabledBuiltinTools: (projectId: string, disabled: string[] | null) => void;
  /** null = 跟随全局；数组是项目级显式权限掩码。 */
  setProjectSubagentAllowedModes: (projectId: string, modes: AgentMode[] | null) => void;
  /** 记下用户确认过的项目代码来源；null = 撤销信任 */
  setProjectTrustedCode: (projectId: string, sources: string[] | null) => void;

  /** 非法条目不写入，返回 false */
  setUsageModelPricing: (modelId: string, pricing: ModelPricing) => boolean;
  removeUsageModelPricing: (modelId: string) => void;
}

import type { AgySettings } from '@shared/agy/types';
