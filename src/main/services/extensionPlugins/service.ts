import { randomUUID } from 'node:crypto';
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  watch,
  writeFileSync,
} from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import type { SessionIdentity } from '@shared/builtinAgents';
import {
  applyInterceptResult,
  BEFORE_COMPACT_TIMEOUT_MS,
  CHILD_INTERCEPT_TIMEOUT_MS,
  CHILD_INTERCEPT_TOTAL_TIMEOUT_MS,
  failClosedResult,
  INTERCEPT_TIMEOUT_MS,
  INTERCEPT_TOTAL_TIMEOUT_MS,
  type InterceptPayload,
  type InterceptResult,
  initialInterceptState,
  isChildInterceptEvent,
  isHostPluginEvent,
  OBSERVE_TIMEOUT_MS,
  type PluginEventName,
  type PluginInterceptEvent,
} from '@shared/extensionPlugins/events';
import { grantExpands, grantOf } from '@shared/extensionPlugins/grant';
import { pluginManifestProbeUrl } from '@shared/extensionPlugins/installUrl';
import {
  type ExtensionPluginManifest,
  isNewerPluginVersion,
  isPluginRelativePath,
  type PluginConfigContrib,
  type PluginContactChannelContrib,
  type PluginModelChoice,
  type PluginPresetContrib,
  parseExtensionPluginManifest,
  parsePluginModelChoice,
  viewEmbedOrigin,
} from '@shared/extensionPlugins/manifest';
import { parsePluginPresetId, pluginPresetId } from '@shared/extensionPlugins/preset';
import {
  PLUGIN_PROGRESS_MAX_CHARS,
  type PluginAgentRunEvent,
  type PluginAgentSource,
  type PluginArtifactInfo,
  type PluginCallMethod,
  type PluginContactRequest,
  type PluginHostCapabilities,
  type PluginInjectImage,
  type PluginInjectSender,
  type PluginInjectVia,
  type PluginSessionKind,
  type PluginToolResult,
  pluginFailureLogLevel,
} from '@shared/extensionPlugins/protocol';
import {
  projectSessionBadges,
  type SessionBadgeSnapshot,
} from '@shared/extensionPlugins/sessionBadges';
import {
  formatSessionOpenAppends,
  type PluginSessionInjection,
  parseSessionOpenResult,
  SESSION_ENV_MAX,
  SESSION_OPEN_TIMEOUT_MS,
  type SessionOpenPayload,
} from '@shared/extensionPlugins/sessionOpen';
import { mergeStatusItems, type StatusPatch } from '@shared/extensionPlugins/statusItems';
import { parsePluginToolName, pluginToolName } from '@shared/extensionPlugins/toolName';
import type {
  ExtensionPluginConfigField,
  ExtensionPluginInstallPreview,
  ExtensionPluginMarketList,
  ExtensionPluginNotice,
  ExtensionPluginSummary,
  PluginEventPlan,
  PluginToolDescriptor,
  RegistryNotice,
} from '@shared/extensionPlugins/types';
import { redactSecrets } from '@shared/redactSecrets';
import type { McpServerSpawnConfig, SpawnModelConfig } from '@shared/types/agent';
import type { WorkerForkOptions, WorkerProcess } from '../../platform/types';
import { getDemandThreadRouter } from '../demandThreadRouter';
import { getDemandThreadStore } from '../demandThreads';
import { getEventClaimStore, peekEventClaimStore } from '../eventClaims';
import type {
  NativeAgentTypeSource,
  NativePluginAgentDef,
  PluginAgentTypeDrop,
} from '../pluginRuntime';
import { ArtifactStore } from './artifacts';
import { DynamicContribs } from './dynamic';
import {
  type GateDeps,
  type PluginAgentRunRequest,
  PluginHostGate,
  type SessionAttempt,
} from './gate';
import {
  createGithubPollQuiet,
  defaultGithubPollClock,
  type GithubPollAudit,
  type GithubPollClock,
  githubPollAuditDetail,
} from './githubPollQuiet';
import { PluginInjectGrantStore } from './injectGrants';
import { resolveInjectTrust } from './injectTrust';
import {
  commitStaged,
  discardStaged,
  MANIFEST_FILE,
  type PluginInstallSource,
  pluginDataPath,
  pluginPackagePath,
  removePackage,
  type StagedPlugin,
  stagePlugin,
} from './install';
import { applyPluginAction, type PluginAction, type PluginRecord } from './lifecycle';
import { PluginLogger } from './log';
import { type PluginLogSource, PluginLogTail, sourcedMessage } from './logTail';
import { marketIconUrl, type PluginMarket } from './market';
import { OwnerSubmitLimiter, type OwnerSubmitRequest, ownerSubmitText } from './ownerSubmit';
import {
  type PluginLogLevel,
  PluginProcess,
  type PluginProcessHandle,
  pluginError,
} from './process';
import { type ReadmeResult, readPackageReadme } from './readme';
import {
  preserveUnreadableRegistry,
  REGISTRY_VERSION,
  readRegistry,
  writeRegistry,
} from './registry';
import { firstRunDelayMs, ScheduleRunStore } from './scheduleRuns';
import { SessionBadgeBoard } from './sessionBadges';
import { SessionMetadataStore } from './sessionMetadata';
import { SharedPluginHost } from './sharedHost';
import { ViewStateStore } from './viewState';

// biome-ignore lint/suspicious/noTemplateCurlyInString: 清单里的占位符字面量
const PLUGIN_ROOT_TOKEN = '${ENSO_PLUGIN_ROOT}';
const STAGE_TTL_MS = 10 * 60_000;
const CRASH_WINDOW_MS = 10 * 60_000;
const CRASH_LIMIT = 3;
const TOOL_TIMEOUT_MS = 60_000;
const UI_TIMEOUT_MS = 2_000;
const COMMAND_TIMEOUT_MS = 60_000;
const SCHEDULE_TIMEOUT_MS = 60_000;
const PREPARE_TIMEOUT_MS = 5_000;
const CHANGE_DEBOUNCE_MS = 150;
/** 徽标合批推送；侧栏只重画内容变了的行 */
const BADGE_DEBOUNCE_MS = 50;
const DEV_RELOAD_DELAY_MS = 400;
/** 隐藏文件、依赖目录和打包产物的改动不触发重装 */
const DEV_IGNORED = /(^|[\\/])(\.[^\\/]*|node_modules)([\\/]|$)|\.zip$/;

function watchPluginDir(dir: string, onChange: () => void): { close(): void } {
  const watcher = watch(dir, { recursive: true }, (_event, filename) => {
    if (filename && DEV_IGNORED.test(String(filename))) return;
    onChange();
  });
  watcher.on('error', () => {});
  return { close: () => watcher.close() };
}
const PLUGIN_ID_PATTERN = /^[a-z][a-z0-9]*(\.[a-z0-9]+)+$/;

const INTERCEPT_BREAKER_FAILURES = 3;
const INTERCEPT_BREAKER_MS = 30_000;
/** 子会话的拦截单独熔断：它的预算更紧，失败不能让主会话的检查被跳过 */
const CHILD_BREAKER_PREFIX = 'child:';
const breakerLabel = (key: string): string =>
  key.startsWith(CHILD_BREAKER_PREFIX)
    ? `${key.slice(CHILD_BREAKER_PREFIX.length)}（子代理与 coworker）`
    : key;

class InterceptDeadlineError extends Error {
  constructor() {
    super('拦截总时长已用尽');
  }
}
const RESIDENT_RESTART_MS = 5_000;
/** 定时任务 / session_open 唤醒的非驻留插件空闲宽限，短于交互调用默认 5 分钟 */
const BACKGROUND_IDLE_MS = 60_000;
const TEXT_CACHE_MAX_ENTRIES = 128;
const TEXT_CACHE_MAX_BYTES = 4 * 1024 * 1024;
const PROGRESS_INTERVAL_MS = 200;
const MAX_TOOL_RESULT_BYTES = 1024 * 1024;
const MAX_UI_PAYLOAD_BYTES = 1024 * 1024;
const UI_RATE_PER_SECOND = 10;
const UI_STREAM_RATE_PER_SECOND = 60;
const BREAKER_FAILURES = 5;
const BREAKER_COOLDOWN_MS = 30_000;
const MAX_CONFIG_VALUE_CHARS = 4096;
const MAX_PRESET_TEXT_BYTES = 256 * 1024;
const MAX_ERROR_CHARS = 2000;
const UPDATE_CHECK_TIMEOUT_MS = 15_000;
const UPDATE_CHECK_FIRST_DELAY_MS = 60_000;
const UPDATE_CHECK_INTERVAL_MS = 24 * 60 * 60_000;
const MAX_PROBE_BYTES = 256 * 1024;
/** 每个插件同时运行的代理数上限 */
const MAX_AGENT_RUNS = 2;

export interface PluginSessionBridge {
  inject(
    sessionId: string,
    message: {
      pluginId: string;
      pluginName: string;
      text: string;
      images: PluginInjectImage[];
      deliverAs: 'steer' | 'followUp' | 'nextTurn';
      triggerTurn: boolean;
      /** 免去不可信包裹；只有普通会话认，秘书会话一律包 */
      trusted: boolean;
      requestedTrusted: boolean;
      permissions: ExtensionPluginManifest['permissions'];
      source?: PluginInstallSource;
      sender?: PluginInjectSender;
      /** 宿主确认条签发；只有 submitAsOwner 会带 */
      via?: PluginInjectVia;
    }
  ):
    | {
        ok: true;
        trustedIgnored?: boolean;
        trustedOverriddenByExternal?: boolean;
      }
    | { ok: false; error: string; notRunning?: boolean };
  abort(sessionId: string): { ok: true } | { ok: false; error: string };
  /** 在会话旁跑只读代理；事件按序回调，end 之后不再回调 */
  agentRun?(
    sessionId: string,
    input: Omit<PluginAgentRunRequest, 'runId' | 'sessionId'>,
    onEvent: (event: PluginAgentRunEvent) => void
  ): { ok: true; cancel(): void } | { ok: false; error: string; notRunning?: boolean };
  /** 把插件设置里的模型选择解析成下发配置；title 没有可用模型时返回空 model（跟随会话） */
  resolveModel?(
    choice: Exclude<PluginModelChoice, 'session'>
  ): Promise<{ ok: true; model?: SpawnModelConfig } | { ok: false; error: string }>;
}

export interface PluginToolOutcome {
  content: string;
  details?: unknown;
  artifacts: PluginArtifactInfo[];
}

type ConfigValue = string | number | boolean;

export interface ExtensionPluginServiceOptions {
  root: string;
  hostVersion: string;
  hostPath: string;
  env: NodeJS.ProcessEnv;
  /** 声明的环境变量从这里取；缺省不额外透传 */
  sourceEnv?: NodeJS.ProcessEnv;
  capabilities?: PluginHostCapabilities;
  sessionBridge?: () => PluginSessionBridge | null;
  /** 会话的真实类型；子会话传进来的是所属主会话 id */
  sessionKind?: (sessionId: string) => PluginSessionKind;
  /** 会话所属项目在远端（SSH）；解析不到归属时为 undefined。子会话传进来的是所属主会话 id */
  projectRemote?: (sessionId: string) => boolean | undefined;
  fork(modulePath: string, args: string[], options: WorkerForkOptions): WorkerProcess;
  gate: Omit<GateDeps, 'manifest' | 'config' | 'setConfig'>;
  market?: PluginMarket;
  /** 拉起动态工具时单个插件的等待上限，测试可缩短 */
  prepareTimeoutMs?: number;
  /** session_open 单个插件的等待上限，测试可缩短 */
  sessionOpenTimeoutMs?: number;
  /** 非驻留插件默认空闲退出时长，测试可缩短 */
  idleMs?: number;
  /** 定时任务 / session_open 唤醒的非驻留插件空闲退出时长，测试可缩短 */
  backgroundIdleMs?: number;
  /** 缺省开启：无独立 env 声明的插件复用单一共享宿主进程，声明了 env 的插件仍走独立隔离进程 */
  sharedHost?: boolean;
  /** 共享宿主进程全部槽位退出后的回收宽限，测试可缩短 */
  sharedHostIdleMs?: number;
  /** 插件文本缓存条数上限，默认 128 */
  textCacheMaxEntries?: number;
  /** 插件文本缓存字节上限，默认 4MB */
  textCacheMaxBytes?: number;
  /** 缺省开启。返回 false 时市场更新只提示，不安装 */
  autoUpdatePlugins?: () => boolean;
  /** 缺省关闭。返回 true 时才把插件日志写盘；内存里的最近日志始终记录 */
  pluginLoggingEnabled?: () => boolean;
  /** 开发时把插件进程的 stdout/stderr 也写到终端；缺省不写 */
  mirrorPluginOutput?: boolean;
  /** 开发模式的目录监听；缺省 fs.watch 递归监听，测试可替换 */
  devWatch?: (dir: string, onChange: () => void) => { close(): void };
  /** 开发模式里改动停下多久才重装，缺省 400ms */
  devReloadDelayMs?: number;
  /** 醒着的单调钟。测试替换，生产用 setTimeout */
  githubPollClock?: GithubPollClock;
  /**
   * GitHub 轮询静音的审计。返回 true 表示已经写入秘书审计；
   * 没人接或返回别的值时记到插件日志。
   */
  quietAudit?: (entry: GithubPollAudit) => boolean | undefined;
}

export type UiCallMethod = Exclude<PluginCallMethod, 'tool.execute'>;

/** 界面调用的超时：渲染方法可在清单里声明更长的超时，其余固定 */
export function uiCallTimeout(
  manifest: Pick<ExtensionPluginManifest, 'contributes'> & {
    contributes: Pick<ExtensionPluginManifest['contributes'], 'methods'>;
  },
  method: UiCallMethod,
  payload: Record<string, unknown>
): number {
  if (method === 'command.run') return COMMAND_TIMEOUT_MS;
  if (method !== 'renderer.call') return UI_TIMEOUT_MS;
  const declared = manifest.contributes.methods.find((m) => m.name === payload.method);
  return declared?.timeoutMs ?? UI_TIMEOUT_MS;
}

export function isStreamingUiMethod(
  manifest: Pick<ExtensionPluginManifest, 'contributes'> & {
    contributes: Pick<ExtensionPluginManifest['contributes'], 'methods'>;
  },
  method: UiCallMethod,
  payload: Record<string, unknown>
): boolean {
  if (method !== 'renderer.call') return false;
  return manifest.contributes.methods.some(
    (m) => m.name === payload.method && m.streaming === true
  );
}

interface Loaded {
  dir: string;
  manifest: ExtensionPluginManifest;
}

interface ObserveJob {
  event: PluginEventName;
  sessionId: string;
  projectRoot: string | null;
  data: unknown;
  agent?: PluginAgentSource;
}

interface ObserveLane {
  running: boolean;
  queue: ObserveJob[];
}

/** 高频且可丢：进行中只保留最新一条。其余通知按顺序排队 */
const OBSERVE_COALESCE_EVENTS = new Set<PluginEventName>(['context_usage', 'tool_result']);
const OBSERVE_QUEUE_LIMIT = 32;

const within = (parent: string, child: string) => {
  const rel = relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
};

export class ExtensionPluginService {
  readonly gate: PluginHostGate;
  private records: PluginRecord[];
  private readonly loaded = new Map<string, Loaded | null>();
  private readonly textCache: BoundedTextCache;
  private readonly configCache = new Map<string, Record<string, ConfigValue>>();
  private readonly prepareFailed = new Set<string>();
  /** session_open 的结果按会话记一代；byPlugin 为 null 表示这一代还在询问 */
  private readonly sessionOpens = new Map<
    string,
    { generation: string; byPlugin: Map<string, PluginSessionInjection> | null }
  >();
  private readonly countedSpawns = new WeakSet<Promise<unknown>>();
  private readonly lastSpawn = new WeakMap<PluginProcessHandle, Promise<unknown>>();
  private readonly idTails = new Map<string, Promise<void>>();
  private readonly observeLanes = new Map<string, ObserveLane>();
  private readonly processes = new Map<string, PluginProcessHandle>();
  private sharedHost: SharedPluginHost | null = null;
  /** 调过 session.watchTurnEnd 的进程；按进程实例记，换了进程就不再投递 */
  private readonly turnEndWatchers = new Map<string, PluginProcessHandle>();
  /** 插件 → 在跑的代理 runId → 取消 */
  private readonly agentRuns = new Map<string, Map<string, () => void>>();
  private readonly staged = new Map<
    string,
    { staged: StagedPlugin; at: number; source: PluginInstallSource }
  >();
  private readonly crashes = new Map<string, number[]>();
  /** 进程内最近一条错误日志；崩溃停用时写进登记 */
  private readonly recentErrors = new Map<string, { at: number; message: string }>();
  private readonly interceptFailures = new Map<string, { failures: number; openUntil: number }>();
  private readonly uiCalls = new Map<
    string,
    { stamps: number[]; streamStamps: number[]; failures: number; openUntil: number }
  >();
  private readonly ownerSubmits = new OwnerSubmitLimiter();
  private readonly listeners = new Set<() => void>();
  private readonly noticeListeners = new Set<(notice: ExtensionPluginNotice) => void>();
  private readonly injectDeniedNotified = new Set<string>();
  private changeTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly logger: PluginLogger;
  private readonly logTail = new PluginLogTail();
  /** 卸载时停掉的进程：退出比卸载晚，之后的输出与退出记录不能把删掉的日志再写回来 */
  private readonly silencedProcesses = new WeakSet<PluginProcessHandle>();
  /** 检查更新的结果，只在内存；装上不低于该版本的包后清掉 */
  private readonly updates = new Map<string, { version?: string; error?: string }>();
  private updateTimer: NodeJS.Timeout | null = null;
  private readonly artifacts: ArtifactStore;
  private readonly viewState: ViewStateStore;
  private readonly dynamic = new DynamicContribs();
  /** 开发模式：目录来源插件的监听与去抖计时；只在内存里，重启后关闭 */
  private readonly devWatchers = new Map<
    string,
    { close(): void; timer: ReturnType<typeof setTimeout> | null }
  >();
  /** 运行期状态项补丁，重启应用后回到清单值 */
  private readonly statusState = new Map<string, Record<string, StatusPatch>>();
  /** 侧栏会话徽标，只在内存 */
  private readonly badgeBoard = new SessionBadgeBoard();
  private readonly badgeListeners = new Set<() => void>();
  private badgeTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly sessionMetadata: SessionMetadataStore;
  private readonly injectGrants: PluginInjectGrantStore;
  /** 定时任务上次开始运行的时间，落盘；重启后按它补跑或排剩余时间 */
  private readonly scheduleStarts: ScheduleRunStore;
  private readonly progressTaps = new Map<string, (text: string) => void>();
  /** 子代理类型的告警只记一次，避免每次取类型列表都写日志 */
  private readonly agentTypeWarned = new Set<string>();
  private readonly trialCounts = new Map<string, { tools: number; commands: number }>();
  private background = false;
  private disposed: Promise<void> | null = null;
  private isDisposed = false;
  private readonly starting = new Set<string>();
  private readonly residentTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly restartGen = new Map<string, number>();
  private readonly scheduleRuns = new Map<string, ScheduleRunState>();
  private githubPoll: ReturnType<typeof createGithubPollQuiet> | null = null;

  private pollQuiet(): ReturnType<typeof createGithubPollQuiet> {
    this.githubPoll ??= createGithubPollQuiet({
      clock: this.options.githubPollClock ?? defaultGithubPollClock(),
      deliverSummary: (sessionId, pluginId, text) => {
        this.injectMessage(pluginId, {
          sessionId,
          text,
          images: [],
          deliverAs: 'followUp',
          triggerTurn: true,
          trusted: false,
        });
      },
      audit: (entry) => this.noteGithubPollQuiet(entry),
    });
    return this.githubPoll;
  }

  constructor(private readonly options: ExtensionPluginServiceOptions) {
    this.textCache = new BoundedTextCache(
      options.textCacheMaxEntries ?? TEXT_CACHE_MAX_ENTRIES,
      options.textCacheMaxBytes ?? TEXT_CACHE_MAX_BYTES
    );
    this.artifacts = new ArtifactStore(options.root);
    this.logger = new PluginLogger(options.root);
    this.viewState = new ViewStateStore(options.root);
    this.sessionMetadata = new SessionMetadataStore(options.root);
    this.injectGrants = new PluginInjectGrantStore(options.root);
    this.scheduleStarts = new ScheduleRunStore(options.root);
    const registry = readRegistry(options.root);
    this.records = registry.plugins;
    this.gate = new PluginHostGate({
      ...options.gate,
      manifest: (id) => this.enabledManifest(id),
      config: (id, manifest) => this.pluginConfig(id, manifest),
      setConfig: (id, patch) => this.setConfig(id, patch),
      progress: (invocationId, text) => this.progressTaps.get(invocationId)?.(text),
      statusUpdate: (pluginId, id, patch) => {
        const current = this.statusState.get(pluginId) ?? {};
        const next = { ...current[id], ...patch };
        if (JSON.stringify(next) === JSON.stringify(current[id] ?? {})) return;
        this.statusState.set(pluginId, { ...current, [id]: next });
        this.touch();
      },
      writeArtifact: (pluginId, input) => this.artifacts.write(pluginId, input),
      inject: (pluginId, input) => this.inject(pluginId, input),
      abort: (pluginId, sessionId) => {
        const bridge = this.enabledManifest(pluginId) ? this.options.sessionBridge?.() : null;
        return bridge ? bridge.abort(sessionId) : { ok: false, error: '当前环境不能中止会话' };
      },
      claims: {
        claim: (input) => getEventClaimStore().acquire(input),
        renew: (key, sessionId) => getEventClaimStore().renew(key, sessionId),
        release: (key, sessionId) => getEventClaimStore().release(key, sessionId),
        list: (filter) => getEventClaimStore().list(filter),
        releaseSession: (sessionId) => getEventClaimStore().releaseSession(sessionId),
      },
      threads: {
        open: (input) => getDemandThreadStore().open(input),
        bindPr: (target, pr) => getDemandThreadStore().bindPr(target, pr),
        routePrEvent: (pluginId, event) => getDemandThreadRouter().routePrEvent(pluginId, event),
        list: (filter) => getDemandThreadStore().list(filter),
        findById: (id) => getDemandThreadStore().findById(id),
        findBySource: (channel, chatId, messageId) =>
          getDemandThreadStore().findBySource(channel, chatId, messageId),
        findByPr: (repo, number) => getDemandThreadStore().findByPr(repo, number),
        findActiveBySession: (sessionId) => getDemandThreadStore().findActiveBySession(sessionId),
      },
      agentRun: (pluginId, input) => this.startAgentRun(pluginId, input),
      agentModel: (pluginId) => this.agentModel(pluginId),
      agentCancel: (pluginId, runId) => {
        const cancel = this.agentRuns.get(pluginId)?.get(runId);
        cancel?.();
        return Boolean(cancel);
      },
      crossSessionInject: (pluginId) =>
        this.records.find((r) => r.id === pluginId)?.crossSessionInject === true,
      sessionInjectAllowed: (pluginId, sessionId) => this.injectGrants.has(pluginId, sessionId),
      phonePush: (pluginId) => this.records.find((r) => r.id === pluginId)?.phonePush !== false,
      onInjectDenied: (pluginId) => this.noteInjectDenied(pluginId),
      callPlugin: (callerId, targetId, name, args, depth, caller) =>
        this.callExport(callerId, targetId, name, args, depth, caller),
      registerContrib: (pluginId, input, callOptions) =>
        this.registerContrib(pluginId, input, callOptions),
      unregisterContrib: (pluginId, input, callOptions) =>
        this.unregisterContrib(pluginId, input, callOptions),
      capabilities: () =>
        options.capabilities ?? {
          host: 'desktop',
          hostVersion: options.hostVersion,
          notify: true,
          mcp: true,
          clipboard: false,
          openExternal: false,
          composer: true,
        },
      sessionBadges: (pluginId, updates) => {
        const result = this.badgeBoard.apply(pluginId, updates);
        if (!result.ok) return result;
        if (result.changed) this.badgesChanged();
        return { ok: true };
      },
      sessionMetadata: this.sessionMetadata,
    });
    this.settleRegistry(registry.discarded, registry.unreadable);
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  onNotice(listener: (notice: ExtensionPluginNotice) => void): () => void {
    this.noticeListeners.add(listener);
    return () => this.noticeListeners.delete(listener);
  }

  list(): ExtensionPluginSummary[] {
    return this.records.flatMap((record) => {
      const manifest = this.load(record.id, record.dir);
      if (!manifest) return [];
      const pending = record.pending ? this.load(record.id, record.pending.dir) : null;
      return [
        {
          id: record.id,
          name: manifest.name,
          version: record.version,
          build: record.dir,
          installedAt: record.installedAt,
          description: manifest.description,
          ...(manifest.icon ? { icon: manifest.icon } : {}),
          state: record.state,
          permissions: manifest.permissions,
          tools: manifest.contributes.agentTools.map(({ name, description }) => ({
            name,
            description,
          })),
          commands: manifest.contributes.commands,
          views: manifest.contributes.views.map((view) => ({
            id: view.id,
            title: view.title,
            ...(view.embed !== undefined ? { embed: view.embed } : { entry: view.entry }),
            scope: view.scope ?? 'session',
          })),
          fileViewers: manifest.contributes.fileViewers,
          statusItems: mergeStatusItems(
            manifest.contributes.statusItems,
            this.statusState.get(record.id) ?? {}
          ),
          // css 只在用户同意过样式能力时下发，渲染层据此决定读不读
          themes: manifest.contributes.themes.map(({ css, ...theme }) =>
            css !== undefined && record.grant.styles ? { ...theme, css } : theme
          ),
          triggers: manifest.contributes.triggers,
          hasRenderer: manifest.renderer !== undefined,
          ...(manifest.renderer ? { renderer: manifest.renderer } : {}),
          configurable: manifest.contributes.configuration.length > 0,
          ...(manifest.contributes.settingsPage
            ? { settingsPage: settingsPageView(manifest.contributes.settingsPage, manifest) }
            : {}),
          presets: manifest.contributes.presets.map((preset) => ({
            id: pluginPresetId(record.id, preset.id),
            name: preset.name,
            skills: preset.skills.length,
            mcpServers: preset.mcpServers.length,
            instruction: preset.instruction !== undefined,
            ...(preset.model ? { model: preset.model } : {}),
          })),
          ...(this.dynamic.commandsFor(record.id).length > 0
            ? {
                dynamicCommands: this.dynamic
                  .commandsFor(record.id)
                  .map(({ id, title }) => ({ id, title })),
              }
            : {}),
          resident: manifest.resident,
          running: manifest.resident ? (this.processes.get(record.id)?.running ?? false) : false,
          schedules: manifest.contributes.schedules.map((schedule) => {
            const state = this.scheduleRuns.get(scheduleKey(record.id, schedule.id));
            return {
              id: schedule.id,
              intervalSeconds: schedule.intervalSeconds,
              ...(state?.lastRunAt !== undefined ? { lastRunAt: state.lastRunAt } : {}),
              ...(state?.lastError ? { lastError: redactSecrets(state.lastError) } : {}),
            };
          }),
          events: manifest.contributes.events.map(({ event, mode }) => ({ event, mode })),
          ...(this.openInterceptBreakers(record.id).length > 0
            ? { interceptBreakers: this.openInterceptBreakers(record.id) }
            : {}),
          ...(record.grant.permissions.includes('agent.inject')
            ? { crossSessionInject: record.crossSessionInject }
            : {}),
          ...(record.grant.permissions.includes('ui.notify')
            ? { phonePush: record.phonePush !== false }
            : {}),
          ...(record.pending && pending
            ? {
                pendingVersion: record.pending.version,
                pendingPermissions: pending.permissions,
                ...(pending.renderer !== undefined && !record.grant.renderer
                  ? { pendingRenderer: true }
                  : {}),
              }
            : {}),
          ...lastErrorField(record.lastError ?? this.recentErrors.get(record.id)),
          ...(record.source ? { source: sourceView(record.source) } : {}),
          ...(record.source?.kind === 'dir' ? { devWatch: this.devWatchers.has(record.id) } : {}),
          ...updateFields(this.updates.get(record.id)),
        },
      ];
    });
  }

  /** 已启用插件的清单；停用、崩溃、未安装都返回 null */
  enabledManifest(id: string): ExtensionPluginManifest | null {
    const record = this.records.find((r) => r.id === id);
    return record?.state === 'enabled' ? this.load(record.id, record.dir) : null;
  }

  /** 子 frame 导航放行：地址的 origin 在某个已启用插件已同意的 viewEmbeds 里 */
  embedAllowed(url: string): boolean {
    const origin = viewEmbedOrigin(url);
    if (!origin) return false;
    return this.records.some(
      (record) => record.state === 'enabled' && record.grant.viewEmbeds.includes(origin)
    );
  }

  async stage(source: PluginInstallSource, version?: string) {
    this.sweepStaged();
    const result =
      source.kind === 'market'
        ? await this.stageFromMarket(source.id, version)
        : await stagePlugin(this.options.root, source, this.options.hostVersion);
    if (!result.ok) return result;
    const { staged } = result;
    this.staged.set(staged.token, { staged, at: Date.now(), source });
    const m = staged.manifest;
    const grant = grantOf(m);
    const existing = this.records.find((r) => r.id === m.id);
    const preview: ExtensionPluginInstallPreview = {
      token: staged.token,
      id: m.id,
      name: m.name,
      version: m.version,
      description: m.description,
      permissions: m.permissions,
      fsRead: m.fs.read,
      fsWrite: m.fs.write,
      netDomains: m.net.domains,
      viewEmbeds: grant.viewEmbeds,
      mcpServers: grant.mcp,
      mcpTools: m.mcp.tools,
      env: m.env,
      interop: m.interop.call,
      resident: m.resident,
      styles: grant.styles,
      events: m.contributes.events.map(({ event, mode, failClosed }) => ({
        event,
        mode,
        failClosed,
      })),
      schedules: m.contributes.schedules.map(({ id, intervalSeconds }) => ({
        id,
        intervalSeconds,
      })),
      tools: m.contributes.agentTools.map(({ name, description }) => ({ name, description })),
      hasRenderer: m.renderer !== undefined,
      warnings: [...staged.warnings, ...versionWarnings(m.version, existing?.version)],
      ...(existing
        ? {
            existingVersion: existing.version,
            addedPermissions: m.permissions.filter((p) => !existing.grant.permissions.includes(p)),
          }
        : {}),
      expands: existing ? grantExpands(existing.grant, grant) : true,
      ...(m.contributes.sessionOpen
        ? {
            sessionOpen: {
              tools: [...m.contributes.sessionOpen.tools],
              mcpServers: [...m.contributes.sessionOpen.mcpServers],
              env: [...m.contributes.sessionOpen.env],
            },
          }
        : {}),
    };
    return { ok: true as const, preview };
  }

  /** 下载并校验市场包后按 zip 暂存；包里的插件 id 必须与市场条目一致 */
  private async stageFromMarket(id: string, version?: string) {
    const market = this.options.market;
    if (!market) return { ok: false as const, error: '当前环境不支持插件市场' };
    const tmpDir = join(this.options.root, 'market', 'tmp');
    mkdirSync(tmpDir, { recursive: true });
    const zip = join(tmpDir, `${randomUUID()}.zip`);
    try {
      const got = await market.download(id, version, zip);
      if (!got.ok) return got;
      const result = await stagePlugin(
        this.options.root,
        { kind: 'zip', path: zip },
        this.options.hostVersion
      );
      if (result.ok && result.staged.manifest.id !== id) {
        discardStaged(this.options.root, result.staged);
        return { ok: false as const, error: `市场包里的插件不是 ${id}` };
      }
      return result;
    } finally {
      rmSync(zip, { force: true });
    }
  }

  async marketList(refresh: boolean): Promise<ExtensionPluginMarketList> {
    const market = this.options.market;
    if (!market) return { ok: false, error: '当前环境不支持插件市场', chinaMirror: false };
    const chinaMirror = market.chinaMirror();
    const r = await market.index({ refresh });
    if (!r.ok) return { ok: false, error: r.error, chinaMirror };
    let changed = false;
    const plugins = r.index.plugins.map((p) => {
      const rec = this.records.find((item) => item.id === p.id);
      const installed = rec?.version;
      const updateAvailable = installed !== undefined && isNewerPluginVersion(p.latest, installed);
      if (rec && rec.source?.kind !== 'url') {
        const next = updateAvailable ? p.latest : undefined;
        const prev = this.updates.get(rec.id);
        if (prev?.version !== next || prev?.error) {
          this.updates.set(rec.id, next ? { version: next } : {});
          changed = true;
        }
      }
      const icon = marketIconUrl(p.icon);
      const screenshots = p.screenshots?.flatMap((shot) => {
        const url = marketIconUrl(shot.url);
        return url ? [{ url, alt: shot.alt }] : [];
      });
      return {
        id: p.id,
        name: p.name,
        description: p.description,
        tier: p.tier,
        tags: p.tags,
        ...(p.homepage ? { homepage: p.homepage } : {}),
        ...(icon ? { icon } : {}),
        ...(p.category ? { category: p.category } : {}),
        ...(screenshots?.length ? { screenshots } : {}),
        latest: p.latest,
        permissions: p.versions.find((v) => v.version === p.latest)?.permissions ?? [],
        ...(installed ? { installedVersion: installed } : {}),
        ...(rec?.pending ? { pendingVersion: rec.pending.version } : {}),
        updateAvailable,
      };
    });
    if (changed) this.touch();
    return { ok: true, stale: r.stale, chinaMirror, plugins };
  }

  setMarketChinaMirror(on: boolean): void {
    this.options.market?.setChinaMirror(on);
  }

  readme(id: string, from: 'installed' | 'market'): ReadmeResult | Promise<ReadmeResult> {
    if (from === 'market') {
      const market = this.options.market;
      if (!market) return { ok: false, error: '当前环境不支持插件市场' };
      return market.readme(id);
    }
    const record = this.records.find((item) => item.id === id);
    if (!record) return { ok: false, error: '插件未安装' };
    return readPackageReadme(pluginPackagePath(this.options.root, record.id, record.dir));
  }

  /** 从记录的安装来源重新暂存；之后和普通更新一样确认、按授权是否扩大分流 */
  async restage(id: string) {
    return this.withIdLock(id, async () => {
      this.prepareFailed.delete(id);
      this.invalidatePackageCache(id);
      const source = this.records.find((r) => r.id === id)?.source;
      if (!source) return { ok: false as const, error: '没有记录安装来源，请重新选择插件' };
      const result = await this.stage(source);
      if (result.ok && result.preview.id !== id) {
        this.discard(result.preview.token);
        return { ok: false as const, error: `来源里的插件已经不是 ${id}` };
      }
      return result;
    });
  }

  discard(token: string): void {
    const entry = this.staged.get(token);
    if (!entry) return;
    this.staged.delete(token);
    discardStaged(this.options.root, entry.staged);
  }

  /** 用户同意后落盘；非扩权或首次安装先试加载，扩权更新在用户同意前不执行新代码 */
  async commit(token: string): Promise<{ ok: true } | { ok: false; error: string }> {
    const entry = this.staged.get(token);
    if (!entry) return { ok: false, error: '安装已过期，请重新选择插件' };
    return this.withIdLock(entry.staged.manifest.id, async () => {
      if (this.staged.get(token) !== entry)
        return { ok: false, error: '安装已过期，请重新选择插件' };
      this.staged.delete(token);
      const { manifest } = entry.staged;
      const { source } = entry;
      this.prepareFailed.delete(manifest.id);
      this.invalidatePackageCache(manifest.id);
      const dir = commitStaged(this.options.root, entry.staged);
      const grant = grantOf(manifest);
      const existing = this.records.find((r) => r.id === manifest.id);
      const expands = existing ? grantExpands(existing.grant, grant) : false;
      if (!existing || !expands) {
        const trial = await this.trialLoad(manifest, dir);
        if (!trial.ok) {
          removePackage(this.options.root, manifest.id, dir);
          if (!existing) {
            rmSync(join(this.options.root, 'packages', manifest.id), {
              recursive: true,
              force: true,
            });
            rmSync(pluginDataPath(this.options.root, manifest.id), {
              recursive: true,
              force: true,
            });
          }
          return trial;
        }
      }
      if (!existing) {
        this.records.push({
          id: manifest.id,
          version: manifest.version,
          dir,
          state: 'disabled',
          grant,
          installedAt: Date.now(),
          crossSessionInject: false,
          source,
        });
        this.appendLog(manifest.id, 'info', `已安装 ${manifest.version}`, 'lifecycle');
      } else {
        const stalePending = existing.pending?.dir;
        const oldDir = existing.dir;
        this.apply(existing.id, { type: 'update', version: manifest.version, dir, grant, expands });
        this.appendLog(
          existing.id,
          'info',
          expands
            ? `新版本 ${manifest.version} 授权扩大，等待确认`
            : `已更新到 ${manifest.version}`,
          'lifecycle'
        );
        this.setSource(existing.id, source);
        if (stalePending) removePackage(this.options.root, existing.id, stalePending);
        const available = this.updates.get(existing.id)?.version;
        if (available && !isNewerPluginVersion(available, manifest.version))
          this.updates.delete(existing.id);
        if (!expands) {
          await this.stopProcessAndWait(existing.id);
          removePackage(this.options.root, existing.id, oldDir);
          // 旧进程退出后再拉起，避免优雅退出期间双实例，且旧目录已被删掉
          this.syncBackground();
        } else {
          this.emitNotice({
            kind: 'update-needs-approval',
            pluginId: existing.id,
            name: manifest.name,
            version: manifest.version,
          });
        }
      }
      this.persist();
      return { ok: true };
    });
  }

  async setEnabled(id: string, enabled: boolean): Promise<{ ok: boolean; error?: string }> {
    return this.withIdLock(id, async () => {
      if (!enabled) {
        this.stopProcess(id);
        this.gate.forgetPlugin(id);
        if (this.badgeBoard.clearPlugin(id)) this.badgesChanged();
      } else {
        this.recentErrors.delete(id);
        this.prepareFailed.delete(id);
      }
      const result = this.applyAndPersist(id, { type: enabled ? 'enable' : 'disable' });
      if (result.ok) {
        this.appendLog(id, 'info', enabled ? '已启用' : '已停用', 'lifecycle');
        this.syncBackground();
      }
      return result;
    });
  }

  /** 已启用且获准作为秘书联系方式的插件渠道；停用、卸载后就不在里面 */
  contactChannels(): { pluginId: string; channels: PluginContactChannelContrib[] }[] {
    return this.records.flatMap((record) => {
      const manifest = this.enabledManifest(record.id);
      const channels = manifest?.contributes.contactChannels ?? [];
      if (!manifest?.permissions.includes('secretary.contact') || channels.length === 0) return [];
      return [{ pluginId: record.id, channels }];
    });
  }

  /** 秘书联系方式往插件渠道发东西：不属于任何会话，按后台事件调用 */
  async callContact(
    pluginId: string,
    channelId: string,
    request: PluginContactRequest
  ): Promise<unknown> {
    if (!this.enabledManifest(pluginId)) throw pluginError('PLUGIN_DISABLED', '插件未启用');
    // 媒体要上传，给足时间；文字与正在输入仍是 30 秒
    const media = request.op === 'sendImage' || request.op === 'sendFile';
    return this.invoke(
      pluginId,
      'contact.call',
      { channelId, ...request },
      {
        sessionId: null,
        projectRoot: null,
        gesture: false,
        timeoutMs: media ? 120_000 : 30_000,
        kind: 'event',
      }
    );
  }

  /** 允许或禁止插件向非发起会话注入消息；只对申请了 agent.inject 的插件有效 */
  setCrossSessionInject(id: string, allowed: boolean): { ok: boolean; error?: string } {
    const record = this.records.find((r) => r.id === id);
    if (!record) return { ok: false, error: '插件未安装' };
    if (!record.grant.permissions.includes('agent.inject'))
      return { ok: false, error: '插件没有申请 agent.inject' };
    record.crossSessionInject = allowed;
    this.persist();
    this.injectDeniedNotified.delete(id);
    return { ok: true };
  }

  /** 开关插件通知推手机；只对申请了 ui.notify 的插件有效 */
  setPhonePush(id: string, on: boolean): { ok: boolean; error?: string } {
    const record = this.records.find((r) => r.id === id);
    if (!record) return { ok: false, error: '插件未安装' };
    if (!record.grant.permissions.includes('ui.notify'))
      return { ok: false, error: '插件没有申请 ui.notify' };
    if (on) delete record.phonePush;
    else record.phonePush = false;
    this.persist();
    return { ok: true };
  }

  /** 开发模式：目录来源的插件改动后自动重装；授权扩大时不自动同意，记一条错误 */
  setDevWatch(id: string, on: boolean): { ok: boolean; error?: string } {
    const record = this.records.find((r) => r.id === id);
    if (!record) return { ok: false, error: '插件未安装' };
    const source = record.source;
    if (source?.kind !== 'dir') return { ok: false, error: '只有从目录安装的插件能开开发模式' };
    if (!on) {
      if (this.devWatchers.has(id)) {
        this.closeDevWatch(id);
        this.touch();
      }
      return { ok: true };
    }
    if (this.devWatchers.has(id)) return { ok: true };
    const watch = this.options.devWatch ?? watchPluginDir;
    const entry: { close(): void; timer: ReturnType<typeof setTimeout> | null } = {
      close: () => {},
      timer: null,
    };
    try {
      entry.close = watch(source.path, () => {
        if (entry.timer) clearTimeout(entry.timer);
        entry.timer = setTimeout(() => {
          entry.timer = null;
          void this.devReloadNow(id);
        }, this.options.devReloadDelayMs ?? DEV_RELOAD_DELAY_MS);
      }).close;
    } catch (error) {
      return {
        ok: false,
        error: `监听目录失败：${error instanceof Error ? error.message : String(error)}`,
      };
    }
    this.devWatchers.set(id, entry);
    this.touch();
    return { ok: true };
  }

  /** 立即按来源目录重装一次；授权没扩大才落盘 */
  async devReloadNow(id: string): Promise<void> {
    const fail = (message: string) => {
      this.recordError(id, message);
      this.touch();
    };
    const staged = await this.restage(id);
    if (!staged.ok) return fail(`开发模式重装失败：${staged.error}`);
    if (staged.preview.expands) {
      this.discard(staged.preview.token);
      return fail('开发模式：新清单授权扩大，需要手动从来源重新安装并同意');
    }
    const committed = await this.commit(staged.preview.token);
    if (!committed.ok) return fail(`开发模式重装失败：${committed.error}`);
    this.recentErrors.delete(id);
    this.appendLog(id, 'info', '开发模式：已按来源目录重装', 'lifecycle');
  }

  private closeDevWatch(id: string): void {
    const entry = this.devWatchers.get(id);
    if (!entry) return;
    if (entry.timer) clearTimeout(entry.timer);
    entry.close();
    this.devWatchers.delete(id);
  }

  approvePending(id: string): Promise<{ ok: boolean; error?: string }> {
    return this.withIdLock(id, async () => {
      const record = this.records.find((r) => r.id === id);
      if (!record) return { ok: false, error: '插件未安装' };
      if (!record.pending) return { ok: false, error: '没有待授权的更新' };
      const pendingManifest = this.load(id, record.pending.dir);
      if (!pendingManifest) return { ok: false, error: '待授权插件包不可读，请重新安装' };
      const trial = await this.trialLoad(pendingManifest, record.pending.dir);
      if (!trial.ok) return trial;
      const oldDir = record.dir;
      const result = this.applyAndPersist(id, { type: 'approve-pending' });
      if (result.ok && oldDir) {
        this.prepareFailed.delete(id);
        this.invalidatePackageCache(id);
        await this.stopProcessAndWait(id);
        removePackage(this.options.root, id, oldDir);
        this.syncBackground();
      }
      return result;
    });
  }

  rejectPending(id: string): Promise<{ ok: boolean; error?: string }> {
    return this.withIdLock(id, async () => {
      const pendingDir = this.records.find((r) => r.id === id)?.pending?.dir;
      const result = this.applyAndPersist(id, { type: 'reject-pending' });
      if (result.ok && pendingDir) {
        this.prepareFailed.delete(id);
        this.invalidatePackageCache(id);
        removePackage(this.options.root, id, pendingDir);
      }
      return result;
    });
  }

  /** 拒绝新调用 → 取消挂起调用 → 停进程 → 删副本与数据目录 */
  async uninstall(id: string): Promise<{ ok: boolean; error?: string }> {
    return this.withIdLock(id, async () => {
      const record = this.records.find((r) => r.id === id);
      if (!record) return { ok: false, error: '插件未安装' };
      this.records = this.records.filter((r) => r.id !== id);
      this.persist();
      const running = this.processes.get(id);
      if (running) this.silencedProcesses.add(running);
      this.stopProcess(id);
      this.gate.forgetPlugin(id);
      if (this.badgeBoard.clearPlugin(id)) this.badgesChanged();
      this.removeLocalFiles(id);
      await this.logger.discard(id);
      this.logTail.discard(id);
      rmSync(this.logPath(id), { force: true });
      rmSync(`${this.logPath(id)}.1`, { force: true });
      this.recentErrors.delete(id);
      this.prepareFailed.delete(id);
      this.statusState.delete(id);
      this.closeDevWatch(id);
      this.invalidatePackageCache(id);
      this.syncBackground();
      return { ok: true };
    });
  }

  /** 登记表问题的待确认提示；落盘保存，重启不丢，用户确认或重装后消失 */
  registryNotice(): RegistryNotice | null {
    const notice = this.readNotice();
    if (!notice) return null;
    const discarded = notice.discarded.filter((id) => !this.records.some((r) => r.id === id));
    if (discarded.length === 0 && !notice.unreadable) return null;
    return { discarded, ...(notice.unreadable ? { unreadable: true } : {}) };
  }

  dismissRegistryNotice(): void {
    rmSync(this.noticePath(), { force: true });
  }

  /** 插件包、数据、配置、产出与页面状态；日志由调用方决定是否保留 */
  private removeLocalFiles(id: string): void {
    rmSync(join(this.options.root, 'packages', id), { recursive: true, force: true });
    rmSync(pluginDataPath(this.options.root, id), { recursive: true, force: true });
    rmSync(this.configPath(id), { force: true });
    this.artifacts.removePlugin(id);
    this.viewState.remove(id);
    this.sessionMetadata.remove(id);
    this.injectGrants.remove(id);
    this.scheduleStarts.remove(id);
  }

  /**
   * 启动时处理登记表问题。只删确实读到并决定丢弃的 id；登记表读不出时不碰任何文件，
   * 也不按「磁盘上有、登记表里没有」推断残留——登记表坏过一次后再装新插件，它会变得可读但不完整。
   */
  private settleRegistry(discarded: string[], unreadable: boolean): void {
    const log = (message: string) => this.appendLog('extension-plugins', 'warn', message);
    if (unreadable) {
      preserveUnreadableRegistry(this.options.root);
      log('登记表读取失败，已另存为 registry.json.unreadable，未清理任何插件文件');
      this.writeNotice({ discarded: this.readNotice()?.discarded ?? [], unreadable: true });
    }
    if (discarded.length > 0) {
      log(`登记记录格式已变更，已丢弃并清理：${discarded.join(', ')}；请重新安装`);
      const previous = this.readNotice();
      this.writeNotice({
        discarded: [...new Set([...(previous?.discarded ?? []), ...discarded])],
        ...(previous?.unreadable ? { unreadable: true } : {}),
      });
      for (const id of discarded) {
        if (this.records.some((r) => r.id === id)) continue;
        this.removeLocalFiles(id);
        this.logger.discard(id);
        this.logTail.discard(id);
        rmSync(this.logPath(id), { force: true });
        rmSync(`${this.logPath(id)}.1`, { force: true });
      }
      this.persist();
    }
    if (unreadable) return;
    const known = new Set(this.records.map((record) => record.id));
    let names: string[];
    try {
      names = readdirSync(join(this.options.root, 'packages'));
    } catch {
      names = [];
    }
    const strays = names.filter((id) => !known.has(id) && !discarded.includes(id));
    if (strays.length > 0) log(`发现没有登记的插件目录，已保留未删除：${strays.join(', ')}`);
  }

  private noticePath(): string {
    return join(this.options.root, 'registry-notice.json');
  }

  private readNotice(): RegistryNotice | null {
    try {
      const raw = JSON.parse(readFileSync(this.noticePath(), 'utf8')) as unknown;
      if (typeof raw !== 'object' || raw === null) return null;
      const { discarded, unreadable } = raw as Record<string, unknown>;
      if (!Array.isArray(discarded)) return null;
      return {
        discarded: discarded.filter(
          (id): id is string => typeof id === 'string' && PLUGIN_ID_PATTERN.test(id)
        ),
        ...(unreadable === true ? { unreadable: true } : {}),
      };
    } catch {
      return null;
    }
  }

  private writeNotice(notice: RegistryNotice): void {
    try {
      mkdirSync(this.options.root, { recursive: true });
      writeFileSync(this.noticePath(), JSON.stringify(notice), { mode: 0o600 });
    } catch {}
  }

  /** 已保存的配置值（含密钥），不含缺省 */
  configValues(id: string): Record<string, ConfigValue> {
    const record = this.records.find((r) => r.id === id);
    if (!record) return {};
    const manifest = this.load(record.id, record.dir);
    if (!manifest) return {};
    const key = `${id}/${record.dir}`;
    const cached = this.configCache.get(key);
    if (cached) return { ...cached };
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(this.configPath(id), 'utf8'));
    } catch {
      this.configCache.set(key, {});
      return {};
    }
    const out: Record<string, ConfigValue> = {};
    if (typeof raw !== 'object' || raw === null) {
      this.configCache.set(key, out);
      return {};
    }
    for (const field of manifest.contributes.configuration) {
      const value = (raw as Record<string, unknown>)[field.key];
      if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean')
        out[field.key] = value;
    }
    this.configCache.set(key, out);
    return { ...out };
  }

  /** 给插件进程：类型化的当前值，缺省补上 default */
  pluginConfig(
    id: string,
    manifest: ExtensionPluginManifest | null = this.installedManifest(id)
  ): Record<string, ConfigValue> {
    if (!manifest) return {};
    const stored = this.configValues(id);
    const out: Record<string, ConfigValue> = {};
    for (const field of manifest.contributes.configuration) {
      const value = stored[field.key];
      if (value !== undefined && configMatches(field, value)) out[field.key] = value;
      else if (field.default !== undefined) out[field.key] = field.default;
    }
    return out;
  }

  /** 给设置界面看的配置：密钥只报告是否已设置 */
  configView(
    id: string
  ): { ok: true; fields: ExtensionPluginConfigField[] } | { ok: false; error: string } {
    const manifest = this.installedManifest(id);
    if (!manifest) return { ok: false, error: '插件未安装' };
    const values = this.configValues(id);
    return {
      ok: true,
      fields: manifest.contributes.configuration.map((f) => {
        const value = values[f.key];
        return {
          ...f,
          set: value !== undefined,
          ...(!f.secret && value !== undefined ? { value: String(value) } : {}),
        };
      }),
    };
  }

  /** 省略的键不变，null 清除；只接受清单声明的键 */
  setConfig(
    id: string,
    patch: Record<string, string | number | boolean | null>
  ): Promise<{ ok: boolean; error?: string }> {
    return this.withIdLock(id, async () => {
      const manifest = this.installedManifest(id);
      if (!manifest) return { ok: false, error: '插件未安装' };
      const fields = new Map(manifest.contributes.configuration.map((field) => [field.key, field]));
      const next = this.configValues(id);
      for (const [key, value] of Object.entries(patch)) {
        const field = fields.get(key);
        if (!field) return { ok: false, error: `未知配置项 ${key}` };
        if (value === null) delete next[key];
        else {
          const parsed = coerceConfig(field, value);
          if (typeof parsed === 'object') return { ok: false, error: parsed.error };
          next[key] = parsed;
        }
      }
      const target = this.configPath(id);
      mkdirSync(join(this.options.root, 'config'), { recursive: true });
      const tmp = `${target}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(next), { mode: 0o600 });
      renameSync(tmp, target);
      this.invalidatePackageCache(id);
      this.touch();
      return { ok: true };
    });
  }

  /** ids 只给秘书这类按勾选圈定的会话用；不传就是全部已启用插件 */
  toolsForSpawn(ids?: readonly string[]): PluginToolDescriptor[] {
    return this.enabled(ids).flatMap(({ id, manifest }) => {
      // sessionOpen 列出的工具只给 session_open 选中它的会话
      const scoped = manifest.contributes.sessionOpen?.tools ?? [];
      return [
        ...manifest.contributes.agentTools
          .filter((tool) => !scoped.includes(tool.name))
          .map((tool) => this.describeTool(id, tool)),
        ...this.dynamic.toolsFor(id).map((tool) => this.describeTool(id, tool)),
      ];
    });
  }

  /**
   * 无订阅且没有 agent.inject 时不给会话下发事件计划。
   * 秘书会话（传 ids）的拦截只算勾选的插件；session.readAll 插件的观察事件与任一插件的注入照样算。
   */
  eventPlanForSpawn(ids?: readonly string[]): PluginEventPlan | null {
    const observe = new Set<string>();
    const intercept: { event: string; tools?: string[] }[] = [];
    let inject = false;
    const picked = new Set(this.enabled(ids).map((entry) => entry.id));
    for (const { id, manifest } of this.enabled()) {
      if (manifest.permissions.includes('agent.inject')) inject = true;
      const reads = manifest.permissions.includes('session.readAll');
      if (!picked.has(id) && !reads) continue;
      for (const sub of manifest.contributes.events) {
        if (isHostPluginEvent(sub.event)) continue;
        if (sub.mode === 'observe') {
          observe.add(sub.event);
          continue;
        }
        if (!picked.has(id)) continue;
        const existing = intercept.find((item) => item.event === sub.event);
        if (!existing) {
          intercept.push({ event: sub.event, ...(sub.tools ? { tools: [...sub.tools] } : {}) });
          continue;
        }
        if (!sub.tools || !existing.tools) delete existing.tools;
        else existing.tools = [...new Set([...existing.tools, ...sub.tools])];
      }
    }
    if (observe.size === 0 && intercept.length === 0 && !inject) return null;
    return { observe: [...observe].sort(), intercept, inject };
  }

  /** 拉起声明了动态工具的插件，让 toolsForSpawn 能看到它们；单个最多等 5 秒 */
  async prepareForSpawn(): Promise<void> {
    if (this.isDisposed) return;
    const targets = this.enabled().filter(
      (entry) => entry.manifest.contributes.dynamic.tools > 0 && entry.manifest.main
    );
    const timeoutMs = this.options.prepareTimeoutMs ?? PREPARE_TIMEOUT_MS;
    await Promise.all(
      targets.map(async ({ id }) => {
        if (this.isDisposed || this.prepareFailed.has(id)) return;
        let proc: PluginProcessHandle;
        try {
          proc = this.processFor(id);
        } catch {
          return;
        }
        const spawn = proc.ready();
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            spawn,
            new Promise<never>((_, reject) => {
              timer = setTimeout(() => reject(new Error('timeout')), timeoutMs);
              timer.unref?.();
            }),
          ]);
          this.prepareFailed.delete(id);
        } catch (error) {
          const failed = (error as { code?: string }).code === 'PLUGIN_INIT_FAILED';
          this.prepareFailed.add(id);
          if (failed) this.noteSpawnFailure(id, spawn);
          else {
            void spawn.then(
              () => {
                this.prepareFailed.delete(id);
              },
              (later: unknown) => {
                if ((later as { code?: string }).code !== 'PLUGIN_INIT_FAILED') return;
                this.prepareFailed.add(id);
                this.noteSpawnFailure(id, spawn);
              }
            );
          }
        } finally {
          if (timer) clearTimeout(timer);
        }
      })
    );
  }

  skillPathsForSpawn(activePresetId?: string, ids?: readonly string[]): string[] {
    return this.enabled(ids).flatMap(({ id, dir, manifest }) => {
      const root = pluginPackagePath(this.options.root, id, dir);
      return this.contributedSkills(id, manifest, activePresetId).map((rel) => resolve(root, rel));
    });
  }

  /** workflow 预设文件的绝对路径，与 skill 同口径按插件预设圈定 */
  workflowPathsForSpawn(activePresetId?: string): string[] {
    return this.enabled().flatMap(({ id, dir, manifest }) => {
      const root = pluginPackagePath(this.options.root, id, dir);
      const { scoped, selected } = presetSelection(
        manifest,
        id,
        activePresetId,
        (preset) => preset.workflows ?? []
      );
      return manifest.contributes.workflows
        .filter((rel) => !scoped.has(rel) || selected.has(rel))
        .map((rel) => resolve(root, rel));
    });
  }

  /**
   * 已启用插件声明的子代理类型；正文读不出的跳过并记日志。技能目录不受预设范围影响。
   * 传 scope 时按会话生效的插件预设过滤：被预设圈定的类型只在该预设下发；不传则列出全部（设置页、派发）
   */
  agentTypesForSpawn(scope?: { activePresetId?: string }): NativePluginAgentDef[] {
    return this.enabled().flatMap(({ id, dir, manifest }) => {
      const root = pluginPackagePath(this.options.root, id, dir);
      const { scoped, selected } = presetSelection(
        manifest,
        id,
        scope?.activePresetId,
        (preset) => preset.agentTypes ?? []
      );
      return manifest.contributes.agentTypes.flatMap((type) => {
        if (scope && scoped.has(type.name) && !selected.has(type.name)) return [];
        const prompt = this.readText(id, dir, type.systemPrompt);
        if (!prompt.ok) {
          this.warnAgentTypeOnce(
            id,
            `子代理类型 ${type.name} 的 systemPrompt（${type.systemPrompt}）读取失败，已跳过`
          );
          return [];
        }
        return [
          {
            pluginId: id,
            name: type.name,
            description: type.description,
            systemPrompt: prompt.content,
            tools: type.tools,
            skillPaths: type.skills.map((rel) => resolve(root, rel)),
            ...(type.modelMode ? { modelMode: type.modelMode } : {}),
            ...(type.requestBudget !== undefined ? { requestBudget: type.requestBudget } : {}),
          },
        ];
      });
    });
  }

  /** 供 pluginRuntime 合并子代理类型；被重名丢弃的写进对应插件日志 */
  agentTypeSource(): NativeAgentTypeSource {
    return {
      list: () => this.agentTypesForSpawn(),
      reportDropped: (dropped: PluginAgentTypeDrop[]) => {
        for (const drop of dropped) {
          if (!drop.pluginId) continue;
          const by =
            drop.shadowedBy === 'custom'
              ? '用户自定义类型'
              : drop.shadowedBy === 'native'
                ? '排序更前的 Enso 插件'
                : '内置类型或保留名';
          this.warnAgentTypeOnce(drop.pluginId, `子代理类型 ${drop.name} 与${by}同名，已被忽略`);
        }
      },
    };
  }

  private warnAgentTypeOnce(id: string, message: string): void {
    const key = `${id}\0${message}`;
    if (this.agentTypeWarned.has(key)) return;
    this.agentTypeWarned.add(key);
    this.appendLog(id, 'warn', message);
  }

  /** 服务名加 `plugin-<id>-` 前缀；`${ENSO_PLUGIN_ROOT}` 展开为安装目录，env 只含清单字面量 */
  mcpServersForSpawn(activePresetId?: string): McpServerSpawnConfig[] {
    return this.enabled().flatMap(({ id, dir, manifest }) => {
      const names = this.contributedMcp(id, manifest, activePresetId);
      const scoped = manifest.contributes.sessionOpen?.mcpServers ?? [];
      return manifest.contributes.mcpServers
        .filter((server) => names.has(server.name) && !scoped.includes(server.name))
        .map((server) => this.mcpSpawnConfig({ id, dir, manifest }, server));
    });
  }

  private mcpSpawnConfig(
    { id, dir, manifest }: Loaded & { id: string },
    server: ExtensionPluginManifest['contributes']['mcpServers'][number]
  ): McpServerSpawnConfig {
    const pluginRoot = pluginPackagePath(this.options.root, id, dir);
    const expand = (value: string) => value.replaceAll(PLUGIN_ROOT_TOKEN, pluginRoot);
    return {
      name: `plugin-${id.replaceAll('.', '-')}-${server.name}`,
      description: `${manifest.name} 插件`,
      transport: 'stdio' as const,
      command: expand(server.command),
      args: server.args.map(expand),
      env: {
        ...Object.fromEntries(Object.entries(server.env).map(([k, v]) => [k, expand(v)])),
        ENSO_PLUGIN_ROOT: pluginRoot,
      },
    };
  }

  /**
   * 主会话打开前询问声明了 sessionOpen 的插件，按会话与代次记下结果。插件并行询问，
   * 各自限时（含冷启动）；超时、抛错或熔断中的插件跳过，不阻塞打开会话。不抛错。
   */
  async openSession(input: {
    identity: SessionIdentity;
    payload: SessionOpenPayload;
    projectRoot: string | null;
    /** 秘书会话：只问它勾选的插件 */
    secretaryPluginIds?: readonly string[];
  }): Promise<void> {
    const { sessionId, generation } = input.identity;
    let targets: (Loaded & { id: string })[];
    try {
      targets = this.isDisposed
        ? []
        : this.enabled(input.secretaryPluginIds).filter(
            (entry) => entry.manifest.contributes.sessionOpen && entry.manifest.main
          );
    } catch {
      targets = [];
    }
    if (targets.length === 0) {
      this.sessionOpens.set(sessionId, { generation, byPlugin: new Map() });
      return;
    }
    // 后开始的询问为准，晚到的旧结果不覆盖；同一代次重问期间沿用上次结果
    const previous = this.sessionOpens.get(sessionId);
    const entry: { generation: string; byPlugin: Map<string, PluginSessionInjection> | null } = {
      generation,
      byPlugin: previous?.generation === generation ? previous.byPlugin : null,
    };
    this.sessionOpens.set(sessionId, entry);
    const timeoutMs = this.options.sessionOpenTimeoutMs ?? SESSION_OPEN_TIMEOUT_MS;
    const results = new Map<string, PluginSessionInjection>();
    await Promise.all(
      targets.map(async ({ id, manifest }) => {
        const declared = manifest.contributes.sessionOpen;
        if (!declared || this.interceptBreaker(id, 'session_open') === 'open') return;
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const value = await Promise.race([
            this.invoke(
              id,
              'event.dispatch',
              { event: 'session_open', data: input.payload },
              {
                sessionId,
                projectRoot: input.projectRoot,
                gesture: false,
                timeoutMs,
                kind: 'event',
                idleMs: this.backgroundIdleMs,
              }
            ),
            new Promise<never>((_, reject) => {
              timer = setTimeout(() => reject(new Error('超时')), timeoutMs);
              timer.unref?.();
            }),
          ]);
          results.set(id, parseSessionOpenResult(value, declared));
          this.settleIntercept(id, 'session_open', true, manifest.name);
        } catch (error) {
          this.appendLog(
            id,
            'warn',
            `session_open 失败，本会话跳过该插件：${error instanceof Error ? error.message : String(error)}`
          );
          this.settleIntercept(id, 'session_open', false, manifest.name);
        } finally {
          if (timer) clearTimeout(timer);
        }
      })
    );
    if (this.sessionOpens.get(sessionId) === entry) entry.byPlugin = results;
  }

  /** 本会话这一代次由 session_open 追加的能力；没问过或代次不符返回 null */
  sessionOpenFor(
    identity: SessionIdentity,
    ids?: readonly string[]
  ): {
    tools: PluginToolDescriptor[];
    mcpServers: McpServerSpawnConfig[];
    env: Record<string, string>;
    systemPromptAppend?: string;
  } | null {
    const state = this.sessionOpens.get(identity.sessionId);
    if (!state?.byPlugin || state.generation !== identity.generation) return null;
    const tools: PluginToolDescriptor[] = [];
    const mcpServers: McpServerSpawnConfig[] = [];
    const env: Record<string, string> = {};
    // Windows 环境变量不分大小写：Foo 与 FOO 算同一个，按插件 id 顺序取第一个
    const envKeys = new Set<string>();
    const appends: { pluginId: string; text: string }[] = [];
    const entries = this.enabled(ids).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    for (const entry of entries) {
      const injection = state.byPlugin.get(entry.id);
      const declared = entry.manifest.contributes.sessionOpen;
      if (!injection || !declared) continue;
      for (const tool of entry.manifest.contributes.agentTools)
        if (declared.tools.includes(tool.name) && injection.tools.includes(tool.name))
          tools.push(this.describeTool(entry.id, tool));
      for (const server of entry.manifest.contributes.mcpServers)
        if (declared.mcpServers.includes(server.name) && injection.mcpServers.includes(server.name))
          mcpServers.push(this.mcpSpawnConfig(entry, server));
      for (const [key, value] of Object.entries(injection.env))
        if (
          declared.env.includes(key) &&
          !envKeys.has(key.toUpperCase()) &&
          envKeys.size < SESSION_ENV_MAX
        ) {
          env[key] = value;
          envKeys.add(key.toUpperCase());
        }
      if (injection.systemPromptAppend)
        appends.push({ pluginId: entry.id, text: injection.systemPromptAppend });
    }
    const append = formatSessionOpenAppends(appends);
    return { tools, mcpServers, env, ...(append ? { systemPromptAppend: append } : {}) };
  }

  /**
   * 解析会话选中的插件预设。不是插件预设 id 时返回 undefined。
   * 插件未启用、预设不存在或正文读不出时失败，不回落成全局预设。
   */
  presetForSpawn(presetId?: string):
    | {
        ok: true;
        instruction?: { path: string; content: string };
        systemPrompt?: string;
        systemPromptAppend?: string;
        systemPromptBoost?: string;
        refusalRetryPrompt?: string;
        model?: { providerId: string; modelId: string };
        thinkingLevel?: PluginPresetContrib['thinkingLevel'];
        approvalMode?: PluginPresetContrib['approvalMode'];
        disabledTools?: string[];
      }
    | { ok: false; error: string }
    | undefined {
    if (!presetId) return undefined;
    const parsed = parsePluginPresetId(presetId);
    if (!parsed) return undefined;
    const loaded = this.enabled().find((entry) => entry.id === parsed.pluginId);
    const preset = loaded?.manifest.contributes.presets.find((item) => item.id === parsed.localId);
    if (!loaded || !preset) return { ok: false, error: '插件预设不可用，请重新选择或恢复默认。' };
    const root = pluginPackagePath(this.options.root, loaded.id, loaded.dir);
    const read = (rel?: string): { ok: true; content: string } | { ok: false } | undefined => {
      if (!rel) return undefined;
      return this.readText(loaded.id, loaded.dir, rel);
    };
    const instruction = read(preset.instruction);
    const role = read(preset.systemPrompt);
    const tail = read(preset.systemPromptTail);
    const boost = read(preset.boostPrompt);
    const retry = read(preset.refusalRetryPrompt);
    if (
      instruction?.ok === false ||
      role?.ok === false ||
      tail?.ok === false ||
      boost?.ok === false ||
      retry?.ok === false
    )
      return { ok: false, error: '插件预设的正文读取失败，请重新安装插件。' };
    return {
      ok: true,
      ...(instruction?.ok
        ? { instruction: { path: join(root, preset.instruction!), content: instruction.content } }
        : {}),
      ...(role?.ok ? { systemPrompt: role.content } : {}),
      ...(tail?.ok ? { systemPromptAppend: tail.content } : {}),
      ...(boost?.ok ? { systemPromptBoost: boost.content } : {}),
      ...(preset.refusalRetry === true && retry?.ok ? { refusalRetryPrompt: retry.content } : {}),
      ...(preset.model ? { model: preset.model } : {}),
      ...(preset.thinkingLevel ? { thinkingLevel: preset.thinkingLevel } : {}),
      ...(preset.approvalMode ? { approvalMode: preset.approvalMode } : {}),
      ...(preset.disabledTools?.length ? { disabledTools: [...preset.disabledTools] } : {}),
    };
  }

  private contributedSkills(
    pluginId: string,
    manifest: ExtensionPluginManifest,
    activePresetId?: string
  ): string[] {
    const { scoped, selected } = presetSelection(
      manifest,
      pluginId,
      activePresetId,
      (preset) => preset.skills
    );
    return manifest.contributes.skills.filter((rel) => !scoped.has(rel) || selected.has(rel));
  }

  private contributedMcp(
    pluginId: string,
    manifest: ExtensionPluginManifest,
    activePresetId?: string
  ): Set<string> {
    const { scoped, selected } = presetSelection(
      manifest,
      pluginId,
      activePresetId,
      (preset) => preset.mcpServers
    );
    return new Set(
      manifest.contributes.mcpServers
        .map((server) => server.name)
        .filter((name) => !scoped.has(name) || selected.has(name))
    );
  }

  async callTool(input: {
    toolName: string;
    args: unknown;
    sessionId: string;
    projectRoot: string | null;
    signal?: AbortSignal;
    onProgress?: (text: string) => void;
    /** 子会话发起时的来源；sessionId 仍是所属主会话 */
    agent?: PluginAgentSource;
    /** 主会话的代次；sessionOpen 工具据此核对是否发给了这一代 */
    generation?: string;
  }): Promise<PluginToolOutcome> {
    const parsed = parsePluginToolName(input.toolName);
    if (!parsed) throw pluginError('NOT_FOUND', `不是插件工具：${input.toolName}`);
    const manifest = this.enabledManifest(parsed.pluginId);
    if (!manifest) throw pluginError('PLUGIN_DISABLED', '插件未启用');
    if (manifest.contributes.sessionOpen?.tools.includes(parsed.toolName)) {
      const state = this.sessionOpens.get(input.sessionId);
      const granted =
        !input.agent &&
        state?.byPlugin?.get(parsed.pluginId)?.tools.includes(parsed.toolName) === true &&
        input.generation !== undefined &&
        state.generation === input.generation;
      if (!granted)
        throw pluginError('NOT_FOUND', `工具 ${parsed.toolName} 没有在会话打开时追加给这个会话`);
    }
    const declared =
      manifest.contributes.agentTools.find((tool) => tool.name === parsed.toolName) ??
      this.dynamic.toolsFor(parsed.pluginId).find((tool) => tool.name === parsed.toolName);
    let tool = declared;
    if (!tool && manifest.contributes.dynamic.tools > 0 && manifest.main) {
      const proc = this.processFor(parsed.pluginId);
      try {
        await proc.ready();
      } catch (error) {
        if ((error as { code?: string }).code === 'PLUGIN_INIT_FAILED')
          this.noteSpawnFailure(parsed.pluginId, this.lastSpawn.get(proc));
        throw error;
      }
      tool = this.dynamic.toolsFor(parsed.pluginId).find((item) => item.name === parsed.toolName);
    }
    if (!tool) throw pluginError('NOT_FOUND', `插件没有声明工具 ${parsed.toolName}`);
    const value = await this.invoke(
      parsed.pluginId,
      'tool.execute',
      { name: parsed.toolName, args: input.args },
      {
        sessionId: input.sessionId,
        projectRoot: input.projectRoot,
        gesture: false,
        timeoutMs: tool.timeoutMs ?? TOOL_TIMEOUT_MS,
        kind: 'tool',
        onProgress: input.onProgress,
        ...(input.agent ? { agent: input.agent } : {}),
      },
      input.signal
    );
    const result = value as PluginToolResult;
    if (!result || typeof result.content !== 'string')
      throw pluginError('BAD_RESULT', '插件工具返回值不合法');
    if (Buffer.byteLength(JSON.stringify(result), 'utf8') > MAX_TOOL_RESULT_BYTES)
      throw pluginError('TOO_LARGE', '插件工具结果超过 1MB');
    const ids = Array.isArray(result.artifacts)
      ? result.artifacts.filter((id): id is string => typeof id === 'string')
      : [];
    return {
      content: result.content,
      ...(result.details !== undefined ? { details: result.details } : {}),
      artifacts: ids.flatMap((id) => {
        const info = this.artifacts.info(id);
        return info?.pluginId === parsed.pluginId ? [info] : [];
      }),
    };
  }

  async dispatchEvent(input: {
    sessionId: string;
    projectRoot: string | null;
    event: PluginEventName;
    data: unknown;
    /** 子会话事件：只投给通知型订阅，也不等 before_compact，避免并行子代理互相拖慢 */
    agent?: PluginAgentSource;
    /** 秘书会话：只投给它勾选的插件与 session.readAll 插件 */
    secretaryPluginIds?: readonly string[];
  }): Promise<void> {
    const audience = input.secretaryPluginIds;
    // 提问带会话正文：只给看得见这个会话的插件
    const visibleOnly =
      input.event === 'ask_request' ||
      input.event === 'ask_resolved' ||
      input.event === 'approval_request' ||
      input.event === 'approval_resolved';
    const targets = this.enabled().filter(
      (entry) =>
        (!audience ||
          audience.includes(entry.id) ||
          entry.manifest.permissions.includes('session.readAll')) &&
        (!visibleOnly || this.gate.canSeeSession(entry.id, input.sessionId)) &&
        entry.manifest.contributes.events.some(
          (sub) => sub.event === input.event && (!input.agent || sub.mode === 'observe')
        )
    );
    const wait = input.event === 'before_compact' && !input.agent;
    if (!wait) {
      for (const entry of targets) this.enqueueObserve(entry.id, input);
      return;
    }
    const send = (id: string) =>
      this.invoke(
        id,
        'event.dispatch',
        { event: input.event, data: input.data },
        {
          sessionId: input.sessionId,
          projectRoot: input.projectRoot,
          gesture: false,
          timeoutMs: BEFORE_COMPACT_TIMEOUT_MS,
          kind: 'event',
          ...(input.agent ? { agent: input.agent } : {}),
        }
      ).catch((error: unknown) => {
        this.appendLog(
          id,
          'warn',
          `事件 ${input.event} 失败：${error instanceof Error ? error.message : String(error)}`
        );
      });
    await Promise.all(
      targets.filter((entry) => this.canDeliverObserve(entry.id)).map((entry) => send(entry.id))
    );
  }

  /** 主会话一轮结束；只推给订阅了且看得见这个会话的进程 */
  notifyTurnEnd(sessionId: string): void {
    for (const [id, proc] of this.turnEndWatchers) {
      if (this.processes.get(id) !== proc || !this.gate.canSeeSession(id, sessionId)) continue;
      proc.notifyTurnEnd(sessionId);
    }
  }

  /** 会话删除：插件不再据它判定可见范围 */
  forgetSession(sessionId: string): void {
    this.gate.forgetSession(sessionId);
    this.sessionOpens.delete(sessionId);
    peekEventClaimStore()?.releaseSession(sessionId);
    if (this.badgeBoard.forgetSession(sessionId)) this.badgesChanged();
    this.sessionMetadata.forgetSession(sessionId);
    this.injectGrants.forgetSession(sessionId);
  }

  async intercept<E extends PluginInterceptEvent>(input: {
    sessionId: string;
    projectRoot: string | null;
    event: E;
    payload: InterceptPayload[E];
    deadlineMs?: number;
    /**
     * 子会话发起：只拦 tool_call，单插件 2 秒、合计 5 秒，熔断与主会话分开计数；
     * 其余事件不询问插件直接放行。每次拦截从自己开始时计时，不占别的会话的预算。
     */
    agent?: PluginAgentSource;
    /** 秘书会话：只询问它勾选的插件；拦截是能力，session.readAll 不放宽 */
    secretaryPluginIds?: readonly string[];
  }): Promise<InterceptResult[E]> {
    const initial = initialInterceptState(input.event, input.payload);
    const child = input.agent !== undefined;
    if (child && !isChildInterceptEvent(input.event)) return initial.result;
    const deadline =
      Date.now() +
      (input.deadlineMs ?? (child ? CHILD_INTERCEPT_TOTAL_TIMEOUT_MS : INTERCEPT_TOTAL_TIMEOUT_MS));
    const perPluginMs = child ? CHILD_INTERCEPT_TIMEOUT_MS : INTERCEPT_TIMEOUT_MS;
    const breakerKey = child ? `${CHILD_BREAKER_PREFIX}${input.event}` : input.event;
    let targets: (Loaded & { id: string })[];
    try {
      const audience = input.secretaryPluginIds;
      targets = this.enabled()
        .filter(
          (entry) =>
            (!audience || audience.includes(entry.id)) &&
            entry.manifest.contributes.events.some(
              (sub) =>
                sub.event === input.event &&
                sub.mode === 'intercept' &&
                interceptsTool(sub, input.payload)
            )
        )
        .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    } catch (error) {
      // 宿主自身出错（不属于任何插件）时放行；插件的失败在下面逐个按 failClosed 处理
      this.appendLog(
        'extension-plugins',
        'warn',
        `拦截失败：${error instanceof Error ? error.message : String(error)}`
      );
      return initial.result;
    }
    let state = initial;
    for (const entry of targets) {
      if (state.done) break;
      const sub = entry.manifest.contributes.events.find((item) => item.event === input.event);
      const breaker = this.interceptBreaker(entry.id, breakerKey);
      if (breaker === 'open') continue;
      const remaining = deadline - Date.now();
      try {
        if (remaining <= 0) throw new InterceptDeadlineError();
        const value = await this.invoke(
          entry.id,
          'event.dispatch',
          { event: input.event, data: state.payload },
          {
            sessionId: input.sessionId,
            projectRoot: input.projectRoot,
            gesture: false,
            timeoutMs: Math.min(perPluginMs, remaining),
            kind: 'event',
            ...(input.agent ? { agent: input.agent } : {}),
          }
        );
        state = applyInterceptResult(state, value);
        this.settleIntercept(entry.id, breakerKey, true, entry.manifest.name);
      } catch (error) {
        this.appendLog(
          entry.id,
          'warn',
          `拦截 ${input.event} 失败：${error instanceof Error ? error.message : String(error)}`
        );
        // 总时长用尽是前面插件拖慢的，不计入本插件的失败
        if (!(error instanceof InterceptDeadlineError))
          this.settleIntercept(entry.id, breakerKey, false, entry.manifest.name);
        if (sub?.failClosed) return failClosedResult(input.event, entry.manifest.name);
      }
    }
    return state.result;
  }

  /** 拦截熔断：open 期间跳过该插件（放行）；到期后放一次试探 */
  private interceptBreaker(pluginId: string, event: string): 'closed' | 'open' | 'trial' {
    const state = this.interceptFailures.get(`${pluginId}:${event}`);
    if (!state || state.openUntil === 0) return 'closed';
    return Date.now() < state.openUntil ? 'open' : 'trial';
  }

  private settleIntercept(pluginId: string, event: string, ok: boolean, name: string): void {
    const key = `${pluginId}:${event}`;
    const state = this.interceptFailures.get(key) ?? { failures: 0, openUntil: 0 };
    if (ok) {
      if (!this.interceptFailures.delete(key) || state.openUntil === 0) return;
      this.appendLog(
        pluginId,
        'info',
        `插件 ${name} 的 ${breakerLabel(event)} 检查已恢复`,
        'lifecycle'
      );
      this.touch();
      return;
    }
    state.failures += 1;
    this.interceptFailures.set(key, state);
    if (state.failures < INTERCEPT_BREAKER_FAILURES) return;
    state.openUntil = Date.now() + INTERCEPT_BREAKER_MS;
    this.appendLog(
      pluginId,
      'warn',
      `插件 ${name} 的 ${breakerLabel(event)} 检查连续失败，已临时放行 ${INTERCEPT_BREAKER_MS / 1000} 秒`,
      'lifecycle'
    );
    this.touch();
  }

  /** 停用、卸载、更新后重新计数；修好发版后不必等熔断到期 */
  private clearInterceptBreakers(pluginId: string): void {
    const prefix = `${pluginId}:`;
    let cleared = false;
    for (const key of [...this.interceptFailures.keys()])
      if (key.startsWith(prefix)) cleared = this.interceptFailures.delete(key) || cleared;
    if (cleared) this.touch();
  }

  private openInterceptBreakers(pluginId: string): { event: string; until: number }[] {
    const now = Date.now();
    const prefix = `${pluginId}:`;
    return [...this.interceptFailures]
      .filter(([key, state]) => key.startsWith(prefix) && now < state.openUntil)
      .map(([key, state]) => ({
        event: breakerLabel(key.slice(prefix.length)),
        until: state.openUntil,
      }));
  }

  listArtifacts(pluginId?: string): PluginArtifactInfo[] {
    return this.artifacts.list(pluginId);
  }

  artifactInfo(id: string): PluginArtifactInfo | null {
    return this.artifacts.info(id);
  }

  artifactPath(id: string): string | null {
    return this.artifacts.path(id);
  }

  deleteArtifact(id: string): boolean {
    return this.artifacts.delete(id);
  }

  viewStateGet(pluginId: string): Record<string, string> {
    return this.viewState.get(pluginId);
  }

  viewStateSet(
    pluginId: string,
    patch: Record<string, string | null>
  ): { ok: boolean; error?: string } {
    return this.viewState.set(pluginId, patch);
  }

  /** 侧栏徽标快照：只含已启用、仍有 session.badge 且槽位仍在清单里的 */
  sessionBadgeSnapshot(): SessionBadgeSnapshot {
    return projectSessionBadges(this.badgeBoard.view, (id) => this.enabledManifest(id));
  }

  /** 徽标内容变化（合批后）；启用状态与清单变化走 onChange，订阅方两者都要听 */
  onSessionBadgesChange(listener: () => void): () => void {
    this.badgeListeners.add(listener);
    return () => this.badgeListeners.delete(listener);
  }

  private badgesChanged(): void {
    if (this.isDisposed || this.badgeTimer) return;
    this.badgeTimer = setTimeout(() => {
      this.badgeTimer = null;
      if (this.isDisposed) return;
      for (const listener of this.badgeListeners) listener();
    }, BADGE_DEBOUNCE_MS);
    this.badgeTimer.unref?.();
  }

  /** 启动后拉起常驻插件并挂上定时任务；重复调用只同步一次 */
  startBackground(): void {
    this.background = true;
    this.syncBackground();
  }

  hasRunningPlugins(): boolean {
    for (const proc of this.processes.values()) if (proc.running) return true;
    return false;
  }

  private describeTool(
    pluginId: string,
    tool: {
      name: string;
      description: string;
      parameters: Record<string, unknown>;
      timeoutMs?: number;
      readOnly?: boolean;
    }
  ): PluginToolDescriptor {
    return {
      name: pluginToolName(pluginId, tool.name),
      description: tool.description,
      parameters: tool.parameters,
      pluginId,
      ...(tool.timeoutMs !== undefined ? { timeoutMs: tool.timeoutMs } : {}),
      ...(tool.readOnly ? { readOnly: true } : {}),
    };
  }

  /**
   * 界面发起的调用（命令、挂件、侧栏页面、补全）。命令与补全由宿主界面发起，算用户手势；
   * renderer.call 来自插件代码（侧栏页面经端口转发、挂件模块），只有宿主核验到用户激活才算
   */
  async callUi(input: {
    pluginId: string;
    method: UiCallMethod;
    payload: Record<string, unknown>;
    sessionId: string | null;
    projectRoot: string | null;
    /** 发起调用的窗口 webContents id，草稿请求只回到这里 */
    origin?: number | null;
    /** 来自远端窗口：不能动宿主桌面（剪贴板、外链） */
    remote?: boolean;
    /** 宿主在转发 renderer.call 时核验到的用户激活（navigator.userActivation） */
    gesture?: boolean;
  }): Promise<unknown> {
    const manifest = this.enabledManifest(input.pluginId);
    if (!manifest) throw pluginError('PLUGIN_DISABLED', '插件未启用');
    const declared =
      input.method === 'command.run'
        ? manifest.contributes.commands.some((c) => c.id === input.payload.id) ||
          this.dynamic.commandsFor(input.pluginId).some((c) => c.id === input.payload.id)
        : input.method === 'renderer.call'
          ? manifest.permissions.includes('ui.slot') || manifest.permissions.includes('ui.view')
          : manifest.contributes.triggers.some((t) => t.name === input.payload.name);
    if (!declared) throw pluginError('NOT_DECLARED', '清单没有声明这项能力');
    if (Buffer.byteLength(JSON.stringify(input.payload), 'utf8') > MAX_UI_PAYLOAD_BYTES)
      throw pluginError('TOO_LARGE', '参数超过 1MB');
    const streaming = isStreamingUiMethod(manifest, input.method, input.payload);
    this.admitUiCall(input.pluginId, streaming);
    try {
      const value = await this.invoke(input.pluginId, input.method, input.payload, {
        sessionId: input.sessionId,
        projectRoot: input.projectRoot,
        gesture: streaming
          ? false
          : input.method === 'renderer.call'
            ? input.gesture === true
            : true,
        origin: input.origin ?? null,
        remote: input.remote === true,
        timeoutMs: uiCallTimeout(manifest, input.method, input.payload),
        kind: 'ui',
      });
      if (Buffer.byteLength(JSON.stringify(value ?? null), 'utf8') > MAX_UI_PAYLOAD_BYTES)
        throw pluginError('TOO_LARGE', '返回值超过 1MB');
      this.settleUiCall(input.pluginId, true);
      return value;
    } catch (error) {
      this.settleUiCall(input.pluginId, false);
      throw error;
    }
  }

  /** 渲染资源（ui.js / 侧栏页面）在安装目录内的真实路径；未启用或越界返回 null */
  assetPath(pluginId: string, rel: string): string | null {
    const record = this.records.find((r) => r.id === pluginId);
    if (!record || !isPluginRelativePath(rel) || rel === '.') return null;
    // 停用的插件只放出清单 icon，供设置页显示
    if (record.state !== 'enabled' && this.load(record.id, record.dir)?.icon !== rel) return null;
    const base = pluginPackagePath(this.options.root, record.id, record.dir);
    try {
      const real = realpathSync(resolve(base, rel));
      return within(realpathSync(base), real) ? real : null;
    } catch {
      return null;
    }
  }

  /** 非预期退出或加载失败计一次；窗口内达到上限即停用并持久化 */
  recordCrash(id: string): void {
    const now = Date.now();
    const recent = (this.crashes.get(id) ?? []).filter((t) => now - t < CRASH_WINDOW_MS);
    recent.push(now);
    this.crashes.set(id, recent);
    if (recent.length < CRASH_LIMIT) return;
    this.crashes.delete(id);
    this.stopProcess(id);
    if (this.badgeBoard.clearPlugin(id)) this.badgesChanged();
    const result = this.apply(id, { type: 'crash' });
    if (!result.ok) return;
    this.appendLog(
      id,
      'warn',
      `${CRASH_WINDOW_MS / 60_000} 分钟内异常退出 ${CRASH_LIMIT} 次，已熔断停用`,
      'lifecycle'
    );
    const index = this.records.findIndex((r) => r.id === id);
    const record = this.records[index];
    if (record)
      this.records[index] = {
        ...record,
        lastError: this.recentErrors.get(id) ?? { at: now, message: '插件进程反复异常退出' },
      };
    this.persist();
    this.syncBackground();
  }

  /**
   * 一条日志的唯一入口：总是进内存末尾；开了日志开关才落 Main 私有目录（超过 1MB 轮转一次）。
   * 宿主自己记的说明走默认来源，和插件 console 一样不加前缀。
   */
  appendLog(
    id: string,
    level: PluginLogLevel,
    message: string,
    source: PluginLogSource = 'console'
  ): void {
    if (level === 'error') this.recordError(id, message);
    this.logTail.push(id, { at: Date.now(), level, source, text: message });
    // dispose 已经刷过盘：之后迟到的进程退出等记录只进内存，不再起新的写入
    if (this.isDisposed || !this.isPluginLoggingEnabled()) return;
    this.logger.append(id, level, sourcedMessage(source, message));
  }

  isPluginLoggingEnabled(): boolean {
    return this.options.pluginLoggingEnabled?.() === true;
  }

  recordError(id: string, message: string): void {
    this.recentErrors.set(id, {
      at: Date.now(),
      message: redactSecrets(message).slice(0, MAX_ERROR_CHARS),
    });
  }

  /** 默认是内存里的最近日志；file 时读日志文件末尾。没有日志返回空串 */
  async logs(id: string, options: { file?: boolean } = {}): Promise<string> {
    return options.file ? this.logger.read(id) : this.logTail.text(id);
  }

  /** 启动后稍等检查一次，之后每天一次；只查已启用的插件 */
  startUpdateChecks(): void {
    if (this.isDisposed || this.updateTimer) return;
    const run = (delay: number) => {
      if (this.isDisposed) return;
      this.updateTimer = setTimeout(() => {
        void this.checkUpdates({ enabledOnly: true }).finally(() => {
          if (this.isDisposed || !this.updateTimer) return;
          run(UPDATE_CHECK_INTERVAL_MS);
        });
      }, delay);
      this.updateTimer.unref?.();
    };
    run(UPDATE_CHECK_FIRST_DELAY_MS);
  }

  /** GitHub 来源只比较版本。市场来源在自动更新开启时走和手动更新相同的安装流程 */
  async checkUpdates(options: { enabledOnly?: boolean } = {}) {
    const marketRecords = this.records.filter(
      (r) => r.source?.kind !== 'url' && (!options.enabledOnly || r.state === 'enabled')
    );
    const marketResults = await this.checkMarketUpdates(marketRecords);
    const targets = this.records.flatMap((record) => {
      if (options.enabledOnly && record.state !== 'enabled') return [];
      if (record.source?.kind !== 'url') return [];
      const probe = pluginManifestProbeUrl(new URL(record.source.url));
      return probe ? [{ record, probe }] : [];
    });
    const results = await Promise.all(
      targets.map(async ({ record, probe }) => {
        try {
          const version = await this.probeVersion(record.id, probe);
          const update = isNewerPluginVersion(version, record.version) ? { version } : {};
          this.updates.set(record.id, update);
          return update.version ? 'available' : 'current';
        } catch (error) {
          this.updates.set(record.id, {
            error: error instanceof Error ? error.message : '检查更新失败',
          });
          return 'failed';
        }
      })
    );
    results.push(...marketResults);
    if (results.length > 0) this.touch();
    return {
      checked: results.length,
      available: results.filter((r) => r === 'available').length,
      failed: results.filter((r) => r === 'failed').length,
    };
  }

  private async checkMarketUpdates(records: PluginRecord[]) {
    if (records.length === 0 || !this.options.market) return [];
    const r = await this.options.market.index({ refresh: true });
    const results: Array<'available' | 'current' | 'failed'> = [];
    for (const record of records) {
      if (!r.ok) {
        if (record.source?.kind !== 'market') continue;
        this.updates.set(record.id, { error: r.error });
        results.push('failed');
        continue;
      }
      const entry = r.index.plugins.find((p) => p.id === record.id);
      if (!entry && record.source?.kind !== 'market') continue;
      const latest = entry?.latest;
      const version = latest && isNewerPluginVersion(latest, record.version) ? latest : undefined;
      this.updates.set(record.id, version ? { version } : {});
      if (!version || record.source?.kind !== 'market' || !this.wantsPluginAutoUpdate()) {
        results.push(version ? 'available' : 'current');
        continue;
      }
      results.push(await this.installMarketUpdate(record.id, version));
    }
    return results;
  }

  private wantsPluginAutoUpdate(): boolean {
    return this.options.autoUpdatePlugins?.() !== false;
  }

  private async installMarketUpdate(
    id: string,
    version: string
  ): Promise<'available' | 'current' | 'failed'> {
    const current = this.records.find((item) => item.id === id);
    if (current?.pending?.version === version) return 'available';
    const staged = await this.restage(id);
    if (!staged.ok) {
      this.updates.set(id, { version, error: staged.error });
      return 'failed';
    }
    if (!staged.preview.expands && (this.processes.get(id)?.inflight ?? 0) > 0) {
      this.discard(staged.preview.token);
      this.updates.set(id, { version });
      return 'available';
    }
    const committed = await this.commit(staged.preview.token);
    if (!committed.ok) {
      this.updates.set(id, { version, error: committed.error });
      return 'failed';
    }
    if (staged.preview.expands) {
      this.updates.set(id, { version });
      return 'available';
    }
    this.emitNotice({
      kind: 'auto-updated',
      pluginId: id,
      name: staged.preview.name,
      version: staged.preview.version,
    });
    return 'current';
  }

  private async probeVersion(id: string, probe: URL): Promise<string> {
    let text: string;
    try {
      const response = await this.options.gate.fetch(probe.href, {
        signal: AbortSignal.timeout(UPDATE_CHECK_TIMEOUT_MS),
      });
      if (!response.ok) throw new Error(`检查更新失败（HTTP ${response.status}）`);
      text = await response.text();
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('检查更新失败')) throw error;
      throw new Error('无法连接更新来源');
    }
    if (text.length > MAX_PROBE_BYTES) throw new Error('远端清单过大');
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      throw new Error('远端清单不是合法的 JSON');
    }
    const parsed = parseExtensionPluginManifest(raw, this.options.hostVersion);
    if (!parsed.ok) throw new Error(`远端清单不可用：${parsed.errors[0] ?? ''}`);
    if (parsed.manifest.id !== id) throw new Error(`来源里的插件已经不是 ${id}`);
    return parsed.manifest.version;
  }

  /** 退出收尾要不要等：还有插件进程（含共享宿主）没退 */
  get hasRunningHosts(): boolean {
    if (this.sharedHost?.processRunning) return true;
    for (const proc of this.processes.values()) if (proc.running) return true;
    return false;
  }

  dispose(): Promise<void> {
    if (this.disposed) return this.disposed;
    this.isDisposed = true;
    this.githubPoll?.dispose();
    this.background = false;
    for (const id of [...this.devWatchers.keys()]) this.closeDevWatch(id);
    if (this.changeTimer) clearTimeout(this.changeTimer);
    this.changeTimer = null;
    if (this.updateTimer) clearTimeout(this.updateTimer);
    this.updateTimer = null;
    this.armSchedules();
    for (const id of [...this.residentTimers.keys()]) this.cancelRestart(id);
    const waits = [...this.processes.values()].map((proc) => proc.whenStopped());
    for (const id of [...this.processes.keys()]) this.stopProcess(id);
    const sharedWait = this.sharedHost ? this.sharedHost.dispose() : Promise.resolve();
    this.disposed = Promise.all([...waits, sharedWait, this.logger.dispose()]).then(
      () => undefined
    );
    return this.disposed;
  }

  private async invoke(
    pluginId: string,
    method: PluginCallMethod,
    payload: unknown,
    ctx: {
      sessionId: string | null;
      projectRoot: string | null;
      gesture: boolean;
      origin?: number | null;
      remote?: boolean;
      timeoutMs: number;
      kind?: 'tool' | 'ui' | 'event' | 'schedule' | 'export';
      depth?: number;
      onProgress?: (text: string) => void;
      agent?: PluginAgentSource;
      touchIdle?: boolean;
      idleMs?: number;
    },
    signal?: AbortSignal
  ): Promise<unknown> {
    if (signal?.aborted) throw pluginError('ABORTED', '调用已取消');
    const proc = this.processFor(pluginId);
    const spawn = proc.ready();
    if (ctx.sessionId) {
      this.gate.noteSession(pluginId, ctx.sessionId);
      const manifest = this.enabledManifest(pluginId);
      if (
        (ctx.kind === 'tool' || ctx.kind === 'ui') &&
        manifest?.permissions.includes('agent.inject') &&
        manifest.permissions.includes('process.background')
      ) {
        this.injectGrants.grant(pluginId, ctx.sessionId);
      }
    }
    const invocationId = this.gate.invocations.create({
      pluginId,
      sessionId: ctx.sessionId,
      projectRoot: ctx.projectRoot,
      gesture: ctx.gesture,
      origin: ctx.origin ?? null,
      remote: ctx.remote === true,
      kind: ctx.kind,
      depth: ctx.depth,
    });
    if (ctx.onProgress) this.progressTaps.set(invocationId, createProgressTap(ctx.onProgress));
    const onAbort = () => {
      this.gate.invocations.cancel(invocationId);
      proc.cancel(invocationId);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    const rootSessionId = ctx.sessionId ? (ctx.sessionId.split('::')[0] ?? ctx.sessionId) : null;
    try {
      return await proc.call(method, payload, {
        invocationId,
        sessionId: ctx.sessionId,
        ...(rootSessionId
          ? { sessionKind: this.options.sessionKind?.(rootSessionId) ?? 'normal' }
          : {}),
        projectRoot: ctx.projectRoot,
        projectRemote: rootSessionId ? this.options.projectRemote?.(rootSessionId) : false,
        ...(ctx.agent ? { agent: ctx.agent } : {}),
        timeoutMs: ctx.timeoutMs,
        ...(ctx.touchIdle === false ? { touchIdle: false } : {}),
        ...(ctx.idleMs !== undefined ? { idleMs: ctx.idleMs } : {}),
      });
    } catch (error) {
      // 超时或失败后中止这次调用里仍在进行的宿主请求（如 MCP 调用）
      this.gate.invocations.cancel(invocationId);
      if ((error as { code?: string }).code === 'PLUGIN_INIT_FAILED')
        this.noteSpawnFailure(pluginId, spawn);
      throw error;
    } finally {
      signal?.removeEventListener('abort', onAbort);
      this.gate.invocations.finish(invocationId);
      this.progressTaps.delete(invocationId);
    }
  }

  private processFor(pluginId: string): PluginProcessHandle {
    if (this.isDisposed) throw pluginError('NOT_FOUND', '插件服务已关闭');
    const existing = this.processes.get(pluginId);
    if (existing) return existing;
    const record = this.records.find((r) => r.id === pluginId);
    const manifest = record ? this.load(record.id, record.dir) : null;
    if (!record || !manifest?.main) throw pluginError('NOT_FOUND', '插件没有 main');
    const proc = this.createProcess(manifest, record.dir, (unexpected) => {
      if (!unexpected) return;
      this.noteSpawnFailure(pluginId, this.lastSpawn.get(proc));
      this.scheduleResidentRestart(pluginId);
    });
    this.processes.set(pluginId, proc);
    return proc;
  }

  private ensureSharedHost(): SharedPluginHost {
    if (!this.sharedHost) {
      mkdirSync(this.options.root, { recursive: true });
      this.sharedHost = new SharedPluginHost({
        fork: this.options.fork,
        hostPath: this.options.hostPath,
        env: pluginProcessEnv(this.options.env, this.options.sourceEnv, []),
        cwd: this.options.root,
        mirrorOutput: this.options.mirrorPluginOutput === true,
        onHostLog: (level, message) =>
          this.appendLog('extension-plugins', level, `共享宿主：${message}`, 'lifecycle'),
        ...(this.options.sharedHostIdleMs !== undefined
          ? { hostIdleMs: this.options.sharedHostIdleMs }
          : {}),
      });
    }
    return this.sharedHost;
  }

  private createProcess(
    manifest: ExtensionPluginManifest,
    dir: string,
    onExit: (unexpected: boolean) => void,
    trial?: { manifest: ExtensionPluginManifest }
  ): PluginProcessHandle {
    const dataDir = pluginDataPath(this.options.root, manifest.id);
    mkdirSync(dataDir, { recursive: true });
    const useSharedHost = this.options.sharedHost !== false && manifest.env.length === 0;
    let proc!: PluginProcessHandle;
    const init = {
      pluginId: manifest.id,
      pluginRoot: pluginPackagePath(this.options.root, manifest.id, dir),
      main: manifest.main ?? '',
      dataDir,
    };
    const callOptions = trial ? { manifest: trial.manifest, trial: true } : undefined;
    const handleHostCall = async (
      api: Parameters<PluginHostGate['handle']>[1],
      args: unknown,
      invocationId: string | undefined
    ) => {
      const value = await this.gate.handle(manifest.id, api, args, invocationId, callOptions);
      if (api !== 'session.watchTurnEnd') return value;
      // 试加载进程马上退出，登记它会顶掉运行中旧实例的订阅
      if (trial) return null;
      if (value === true) this.turnEndWatchers.set(manifest.id, proc);
      else if (this.turnEndWatchers.get(manifest.id) === proc)
        this.turnEndWatchers.delete(manifest.id);
      return null;
    };
    const handleExit = ({ unexpected }: { unexpected: boolean }) => {
      if (this.turnEndWatchers.get(manifest.id) === proc) this.turnEndWatchers.delete(manifest.id);
      if (this.processes.get(manifest.id) === proc) this.cancelAgentRuns(manifest.id);
      if (this.processes.get(manifest.id) === proc && this.dynamic.clear(manifest.id)) this.touch();
      onExit(unexpected);
    };
    const handleLog = (level: PluginLogLevel, message: string, source: PluginLogSource) => {
      if (!this.silencedProcesses.has(proc)) this.appendLog(manifest.id, level, message, source);
    };
    const trackReady = (pending: Promise<unknown>) => {
      this.lastSpawn.set(proc, pending);
      void pending.then(
        () => {
          this.countedSpawns.delete(pending);
        },
        () => undefined
      );
    };

    if (useSharedHost) {
      proc = this.ensureSharedHost().createSlot({
        init,
        resident: manifest.resident,
        ...(this.options.idleMs !== undefined ? { idleMs: this.options.idleMs } : {}),
        busy: () => (this.agentRuns.get(manifest.id)?.size ?? 0) > 0,
        handleHostCall,
        onExit: handleExit,
        onLog: handleLog,
        onReadyAttempt: trackReady,
      });
      return proc;
    }

    proc = new TrackedPluginProcess(
      {
        fork: this.options.fork,
        hostPath: this.options.hostPath,
        env: {
          ...pluginProcessEnv(this.options.env, this.options.sourceEnv, manifest.env),
          ENSO_PLUGIN_DATA: dataDir,
        },
        resident: manifest.resident,
        ...(this.options.idleMs !== undefined ? { idleMs: this.options.idleMs } : {}),
        busy: () => (this.agentRuns.get(manifest.id)?.size ?? 0) > 0,
        init,
        handleHostCall,
        onExit: handleExit,
        onLog: handleLog,
        mirrorOutput: this.options.mirrorPluginOutput === true,
      },
      trackReady
    );
    return proc;
  }

  private async trialLoad(manifest: ExtensionPluginManifest, dir: string) {
    if (!manifest.main) return { ok: true as const };
    this.trialCounts.set(manifest.id, { tools: 0, commands: 0 });
    const proc = this.createProcess(manifest, dir, () => {}, { manifest });
    try {
      await proc.ready();
      return { ok: true as const };
    } catch (error) {
      return {
        ok: false as const,
        error: redactSecrets(
          `插件加载失败：${error instanceof Error ? error.message : String(error)}`
        ),
      };
    } finally {
      this.trialCounts.delete(manifest.id);
      proc.stop();
      if (!this.processes.has(manifest.id) && this.dynamic.clear(manifest.id)) this.touch();
    }
  }

  private stopProcess(id: string): void {
    this.clearInterceptBreakers(id);
    this.cancelRestart(id);
    this.gate.invocations.cancelPlugin(id);
    this.cancelAgentRuns(id);
    this.processes.get(id)?.stop();
    this.processes.delete(id);
    this.turnEndWatchers.delete(id);
    if (this.dynamic.clear(id)) this.touch();
  }

  /** 从表里拿掉后一直等到进程退出。stop 只是开始优雅退出，最长约 3 秒。 */
  private async stopProcessAndWait(id: string): Promise<void> {
    const stopping = this.processes.get(id);
    this.stopProcess(id);
    await stopping?.whenStopped();
  }

  private touch(): void {
    if (this.isDisposed) return;
    if (this.changeTimer) clearTimeout(this.changeTimer);
    this.changeTimer = setTimeout(() => {
      this.changeTimer = null;
      if (this.isDisposed) return;
      for (const listener of this.listeners) listener();
    }, CHANGE_DEBOUNCE_MS);
    this.changeTimer.unref?.();
  }

  private emitNotice(notice: ExtensionPluginNotice): void {
    for (const listener of this.noticeListeners) listener(notice);
  }

  private startAgentRun(pluginId: string, input: PluginAgentRunRequest): SessionAttempt {
    const bridge = this.enabledManifest(pluginId) ? this.options.sessionBridge?.() : null;
    if (!bridge?.agentRun) return { ok: false, error: '当前环境不能运行代理' };
    const runs = this.agentRuns.get(pluginId) ?? new Map<string, () => void>();
    if (runs.has(input.runId)) throw pluginError('INVALID_ARGS', 'runId 已在使用');
    if (runs.size >= MAX_AGENT_RUNS) throw pluginError('RATE_LIMITED', '同时运行的代理过多');
    const { runId, sessionId, ...rest } = input;
    const started = bridge.agentRun(sessionId, rest, (event) => {
      if (event.type === 'end') {
        runs.delete(runId);
        if (runs.size === 0 && this.agentRuns.get(pluginId) === runs)
          this.agentRuns.delete(pluginId);
      }
      this.processes.get(pluginId)?.notifyAgentRun(runId, event);
    });
    if (!started.ok) return started;
    runs.set(runId, started.cancel);
    this.agentRuns.set(pluginId, runs);
    return { ok: true };
  }

  /** 清单里唯一的 model 配置项决定代理模型；插件自己不能指定 */
  private async agentModel(
    pluginId: string
  ): Promise<{ ok: true; model?: SpawnModelConfig } | { ok: false; error: string }> {
    const field = this.enabledManifest(pluginId)?.contributes.configuration.find(
      (item) => item.type === 'model'
    );
    if (!field) return { ok: true };
    const choice = parsePluginModelChoice(this.configValues(pluginId)[field.key] ?? field.default);
    if (!choice || choice === 'session') return { ok: true };
    const resolve = this.options.sessionBridge?.()?.resolveModel;
    if (!resolve) return { ok: false, error: '当前环境不能切换代理模型' };
    return resolve(choice);
  }

  /** 插件停用或进程退出：取消它的代理，终态回来时自然清掉登记 */
  private cancelAgentRuns(pluginId: string): void {
    for (const cancel of this.agentRuns.get(pluginId)?.values() ?? []) cancel();
  }

  private noteInjectDenied(pluginId: string): void {
    if (this.injectDeniedNotified.has(pluginId)) return;
    this.injectDeniedNotified.add(pluginId);
    const record = this.records.find((item) => item.id === pluginId);
    const name = record ? (this.load(record.id, record.dir)?.name ?? pluginId) : pluginId;
    this.emitNotice({ kind: 'inject-denied', pluginId, name });
  }

  private inject(
    pluginId: string,
    input: Parameters<NonNullable<GateDeps['inject']>>[1]
  ): SessionAttempt {
    return this.injectMessage(pluginId, input);
  }

  injectOwned(input: {
    pluginId: string;
    sessionId: string;
    text: string;
    claimKey: string;
    claimLabel?: string;
    sender?: PluginInjectSender;
  }): SessionAttempt {
    return this.injectMessage(input.pluginId, {
      sessionId: input.sessionId,
      text: input.text,
      images: [],
      deliverAs: 'followUp',
      triggerTurn: true,
      trusted: false,
      claimKey: input.claimKey,
      ...(input.claimLabel ? { claimLabel: input.claimLabel } : {}),
      ...(input.sender ? { sender: input.sender } : {}),
    });
  }

  /**
   * 侧栏页面经宿主确认条提交、用户在宿主 DOM 里亲手点了发送。只投给秘书会话，
   * 且插件在该秘书的勾选列表里；来源由宿主签发为 owner（via=ui），插件没有别的途径设置。
   * secretaryPluginIds 为 null 表示目标不是秘书会话
   */
  submitAsOwner(
    input: OwnerSubmitRequest,
    secretaryPluginIds: readonly string[] | null
  ): SessionAttempt {
    const manifest = this.enabledManifest(input.pluginId);
    if (!manifest?.permissions.includes('ui.view'))
      return { ok: false, error: '插件未启用或没有侧栏页面' };
    if (!secretaryPluginIds) return { ok: false, error: '只能提交给秘书会话' };
    if (!secretaryPluginIds.includes(input.pluginId))
      return { ok: false, error: '秘书没有勾选这个插件' };
    if (!this.ownerSubmits.admit(input.pluginId))
      return { ok: false, error: '提交过于频繁，稍后再试' };
    const sent = this.injectMessage(
      input.pluginId,
      {
        sessionId: input.sessionId,
        text: ownerSubmitText({ pluginName: manifest.name, ...input }),
        images: [],
        deliverAs: 'followUp',
        triggerTurn: true,
        trusted: false,
      },
      'ui'
    );
    this.appendLog(
      input.pluginId,
      sent.ok ? 'info' : 'warn',
      `submitAsOwner ${sent.ok ? '已投递' : `失败：${sent.error}`}${input.formId ? ` form=${input.formId}` : ''}`
    );
    return sent;
  }

  private injectMessage(
    pluginId: string,
    input: Parameters<NonNullable<GateDeps['inject']>>[1],
    via?: PluginInjectVia
  ): SessionAttempt {
    const manifest = this.enabledManifest(pluginId);
    const bridge = this.options.sessionBridge?.() ?? null;
    if (!manifest || !bridge) return { ok: false, error: '当前环境不能注入消息' };
    // githubPollQuiet 的文案解析只对 enso.github < 0.6.2 的老消息生效，等老用户基本升级后再整块删掉。
    const quiet = this.pollQuiet().apply({
      pluginId,
      sessionId: input.sessionId,
      text: input.text,
      ...(input.kind ? { kind: input.kind } : {}),
    });
    const source = this.records.find((record) => record.id === pluginId)?.source;
    const trust = resolveInjectTrust({
      requested: input.trusted,
      permissions: manifest.permissions,
    });
    if (trust.ignored)
      this.appendLog(pluginId, 'warn', 'trusted 已忽略：清单没有声明 agent.injectTrusted');
    const message = {
      pluginId,
      pluginName: manifest.name,
      text: quiet?.text ?? input.text,
      images: input.images,
      deliverAs: quiet?.deliverAs ?? input.deliverAs,
      triggerTurn: quiet?.triggerTurn ?? input.triggerTurn,
      trusted: trust.trusted,
      requestedTrusted: input.trusted,
      permissions: manifest.permissions,
      ...(source ? { source } : {}),
      ...(input.sender ? { sender: input.sender } : {}),
      ...(via ? { via } : {}),
    };
    if (!input.claimKey) {
      const result = bridge.inject(input.sessionId, message);
      if (result.ok && result.trustedOverriddenByExternal)
        this.appendLog(pluginId, 'warn', 'trusted 已忽略：投递带有非 owner 的外部原文');
      return result;
    }
    const store = getEventClaimStore();
    const acquired = store.acquire({
      key: input.claimKey,
      sessionId: input.sessionId,
      pluginId,
      ...(input.claimLabel !== undefined ? { label: input.claimLabel } : {}),
      ...(input.claimGroup !== undefined ? { group: input.claimGroup } : {}),
      ...(input.claimSubscribedAt !== undefined ? { subscribedAt: input.claimSubscribedAt } : {}),
      ...(input.claimCandidates !== undefined ? { candidates: input.claimCandidates } : {}),
    });
    if (!acquired.acquired) {
      return { ok: true, skipped: true, ownerSessionId: acquired.ownerSessionId };
    }
    const sent = bridge.inject(input.sessionId, message);
    if (!sent.ok && acquired.status === 'claimed') store.release(input.claimKey, input.sessionId);
    if (!sent.ok) return sent;
    if (sent.trustedOverriddenByExternal)
      this.appendLog(pluginId, 'warn', 'trusted 已忽略：投递带有非 owner 的外部原文');
    return { ok: true, claimStatus: acquired.status, ownerSessionId: input.sessionId };
  }

  private noteGithubPollQuiet(entry: GithubPollAudit): void {
    const wrote = this.options.quietAudit?.(entry) === true;
    if (wrote) return;
    this.appendLog(
      entry.pluginId,
      'info',
      `github_poll_quiet ${githubPollAuditDetail(entry.reason, entry.head, entry.hash)}`
    );
  }

  private callExport(
    callerId: string,
    targetId: string,
    name: string,
    args: unknown,
    depth: number,
    caller: { sessionId: string | null; projectRoot: string | null; signal?: AbortSignal }
  ): Promise<unknown> {
    const target = this.enabledManifest(targetId);
    if (!target) throw pluginError('PLUGIN_DISABLED', '目标插件未启用');
    const exported = target.contributes.exports.find((item) => item.name === name);
    if (!exported) throw pluginError('NOT_FOUND', `插件没有导出 ${name}`);
    return this.invoke(
      targetId,
      'export.call',
      { name, args, caller: callerId },
      {
        sessionId: caller.sessionId,
        projectRoot: caller.projectRoot,
        gesture: false,
        timeoutMs: exported.timeoutMs ?? TOOL_TIMEOUT_MS,
        kind: 'export',
        depth,
      },
      caller.signal
    );
  }

  private registerContrib(
    pluginId: string,
    input: Record<string, unknown>,
    options?: { manifest?: ExtensionPluginManifest; trial?: boolean }
  ): void {
    const manifest = options?.manifest ?? this.enabledManifest(pluginId);
    if (!manifest) throw pluginError('PLUGIN_DISABLED', '插件未启用');
    if (options?.trial) {
      this.noteTrialContrib(pluginId, manifest, input);
      return;
    }
    this.dynamic.register(pluginId, manifest, input);
    this.touch();
  }

  private unregisterContrib(
    pluginId: string,
    input: Record<string, unknown>,
    options?: { trial?: boolean }
  ): void {
    if (options?.trial) return;
    this.dynamic.unregister(pluginId, input);
    this.touch();
  }

  /** 试加载只校验配额，不写进运行期注册表 */
  private noteTrialContrib(
    pluginId: string,
    manifest: ExtensionPluginManifest,
    input: Record<string, unknown>
  ): void {
    const counts = this.trialCounts.get(pluginId) ?? { tools: 0, commands: 0 };
    this.dynamic.validate(pluginId, manifest, input, counts);
    if (input.kind === 'tool') counts.tools += 1;
    else if (input.kind === 'command') counts.commands += 1;
    this.trialCounts.set(pluginId, counts);
  }

  private syncBackground(): void {
    if (this.isDisposed) return;
    this.armSchedules();
    if (!this.background) return;
    const residents = this.enabled().filter(
      (entry) => entry.manifest.resident && entry.manifest.main
    );
    for (const entry of residents) {
      const live = this.processes.get(entry.id)?.running === true || this.starting.has(entry.id);
      if (live || this.residentTimers.has(entry.id)) continue;
      this.startResident(entry.id);
    }
  }

  private startResident(id: string): void {
    if (this.isDisposed) return;
    if (this.processes.get(id)?.running || this.starting.has(id)) return;
    this.starting.add(id);
    void this.bootResident(id);
  }

  private async bootResident(id: string): Promise<void> {
    if (this.isDisposed) {
      this.starting.delete(id);
      return;
    }
    let proc: PluginProcessHandle | undefined;
    try {
      proc = this.processFor(id);
      await proc.ready();
      this.touch();
    } catch (error) {
      if (this.isDisposed) return;
      const message = error instanceof Error ? error.message : String(error);
      this.recordError(id, message);
      if ((error as { code?: string }).code === 'PLUGIN_INIT_FAILED')
        this.noteSpawnFailure(id, proc ? this.lastSpawn.get(proc) : undefined);
      if (this.background && this.enabledManifest(id)?.resident) this.scheduleResidentRestart(id);
      this.touch();
    } finally {
      this.starting.delete(id);
    }
  }

  private scheduleResidentRestart(id: string): void {
    if (this.isDisposed || !this.background || !this.enabledManifest(id)?.resident) return;
    this.cancelRestart(id);
    const gen = this.restartGen.get(id) ?? 0;
    const timer = setTimeout(() => {
      this.residentTimers.delete(id);
      if (this.restartGen.get(id) !== gen) return;
      if (this.isDisposed || !this.background || !this.enabledManifest(id)?.resident) return;
      this.startResident(id);
    }, RESIDENT_RESTART_MS);
    this.residentTimers.set(id, timer);
    this.appendLog(id, 'info', `常驻进程将在 ${RESIDENT_RESTART_MS / 1000} 秒后重启`, 'lifecycle');
  }

  private cancelRestart(id: string): void {
    const timer = this.residentTimers.get(id);
    if (timer) clearTimeout(timer);
    this.residentTimers.delete(id);
    this.restartGen.set(id, (this.restartGen.get(id) ?? 0) + 1);
  }

  private armSchedules(): void {
    if (this.isDisposed) {
      for (const state of this.scheduleRuns.values()) clearTimeout(state.timer);
      this.scheduleRuns.clear();
      return;
    }
    const wanted = new Set<string>();
    if (this.background) {
      for (const { id, manifest } of this.enabled()) {
        for (const schedule of manifest.contributes.schedules) {
          const key = scheduleKey(id, schedule.id);
          wanted.add(key);
          const existing = this.scheduleRuns.get(key);
          if (existing) {
            // 换版后同 id 的定时任务：间隔没变就沿用计时器、只换定义（如 timeoutMs）；间隔变了按新间隔重建
            if (existing.schedule.intervalSeconds === schedule.intervalSeconds) {
              existing.schedule = schedule;
              continue;
            }
            clearTimeout(existing.timer);
            this.scheduleRuns.delete(key);
          }
          const state: ScheduleRunState = { running: false, schedule };
          this.scheduleRuns.set(key, state);
          // 不从零计时：按落盘的上次开始时间补跑一次或只等剩余时间
          const lastRunAt = this.scheduleStarts.lastRunAt(id, schedule.id);
          const intervalMs = schedule.intervalSeconds * 1000;
          this.armScheduleTimer(id, state, firstRunDelayMs(lastRunAt, intervalMs, Date.now()));
        }
      }
    }
    for (const [key, state] of this.scheduleRuns) {
      if (wanted.has(key)) continue;
      clearTimeout(state.timer);
      this.scheduleRuns.delete(key);
    }
  }

  /** 每次触发先排下一次，固定节拍不受这次跑多久影响；撤掉任务时清的总是最新这个计时器 */
  private armScheduleTimer(pluginId: string, state: ScheduleRunState, delayMs: number): void {
    state.timer = setTimeout(() => {
      this.armScheduleTimer(pluginId, state, state.schedule.intervalSeconds * 1000);
      void this.runSchedule(pluginId, state.schedule);
    }, delayMs);
  }

  private async runSchedule(
    pluginId: string,
    schedule: ExtensionPluginManifest['contributes']['schedules'][number]
  ): Promise<void> {
    const key = scheduleKey(pluginId, schedule.id);
    const state = this.scheduleRuns.get(key);
    if (this.isDisposed || !state || state.running || !this.enabledManifest(pluginId)) return;
    state.running = true;
    let proc: PluginProcessHandle | undefined;
    try {
      proc = this.processFor(pluginId);
      this.scheduleStarts.markStarted(pluginId, schedule.id, Date.now());
      await this.invoke(
        pluginId,
        'schedule.run',
        { id: schedule.id },
        {
          sessionId: null,
          projectRoot: null,
          gesture: false,
          timeoutMs: schedule.timeoutMs ?? SCHEDULE_TIMEOUT_MS,
          kind: 'schedule',
          idleMs: this.backgroundIdleMs,
        }
      );
      state.lastRunAt = Date.now();
      delete state.lastError;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const level = pluginFailureLogLevel(error, { stopped: proc?.stopped === true });
      // 停用、卸载、换版或退出时进程被停掉：任务只是被打断，不算这次运行失败
      if (level === 'debug') {
        this.appendLog(pluginId, 'debug', `定时任务 ${schedule.id} 中断：${message}`);
        return;
      }
      state.lastRunAt = Date.now();
      state.lastError = redactSecrets(message);
      this.appendLog(pluginId, level, `定时任务 ${schedule.id} 失败：${message}`);
    } finally {
      if (this.scheduleRuns.get(key) === state) state.running = false;
      this.touch();
    }
  }

  private enabled(ids?: readonly string[]): (Loaded & { id: string })[] {
    const allowed = ids ? new Set(ids) : null;
    return this.records.flatMap((r) => {
      if (r.state !== 'enabled') return [];
      if (allowed && !allowed.has(r.id)) return [];
      const manifest = this.load(r.id, r.dir);
      return manifest ? [{ id: r.id, dir: r.dir, manifest }] : [];
    });
  }

  /** 已安装（不论启停）的当前版本清单 */
  private installedManifest(id: string): ExtensionPluginManifest | null {
    const record = this.records.find((r) => r.id === id);
    return record ? this.load(record.id, record.dir) : null;
  }

  private configPath(id: string): string {
    return join(this.options.root, 'config', `${id}.json`);
  }

  private setSource(id: string, source: PluginInstallSource): void {
    const index = this.records.findIndex((r) => r.id === id);
    const record = this.records[index];
    if (record) this.records[index] = { ...record, source };
  }

  private logPath(id: string): string {
    return join(this.options.root, 'logs', `${id}.log`);
  }

  private load(id: string, dir: string): ExtensionPluginManifest | null {
    const key = `${id}/${dir}`;
    if (this.loaded.has(key)) return this.loaded.get(key)?.manifest ?? null;
    try {
      const raw = JSON.parse(
        readFileSync(join(pluginPackagePath(this.options.root, id, dir), MANIFEST_FILE), 'utf8')
      );
      const parsed = parseExtensionPluginManifest(raw, this.options.hostVersion);
      if (!parsed.ok || parsed.manifest.id !== id) {
        this.loaded.set(key, null);
        return null;
      }
      this.loaded.set(key, { dir, manifest: parsed.manifest });
      return parsed.manifest;
    } catch {
      this.loaded.set(key, null);
      return null;
    }
  }

  private apply(id: string, action: PluginAction): { ok: boolean; error?: string } {
    const index = this.records.findIndex((r) => r.id === id);
    const record = this.records[index];
    if (!record) return { ok: false, error: '插件未安装' };
    const next = applyPluginAction(record, action);
    if ('error' in next) return { ok: false, error: next.error };
    this.records[index] = next;
    return { ok: true };
  }

  private applyAndPersist(id: string, action: PluginAction) {
    const result = this.apply(id, action);
    if (result.ok) this.persist();
    return result;
  }

  private persist(): void {
    writeRegistry(this.options.root, { version: REGISTRY_VERSION, plugins: this.records });
    this.touch();
  }

  private sweepStaged(): void {
    const now = Date.now();
    for (const [token, entry] of this.staged)
      if (now - entry.at > STAGE_TTL_MS) this.discard(token);
  }

  private admitUiCall(pluginId: string, streaming = false): void {
    const now = Date.now();
    const state = this.uiCalls.get(pluginId) ?? {
      stamps: [],
      streamStamps: [],
      failures: 0,
      openUntil: 0,
    };
    this.uiCalls.set(pluginId, state);
    if (now < state.openUntil) throw pluginError('CIRCUIT_OPEN', '插件连续失败，稍后再试');
    if (streaming) {
      state.streamStamps = state.streamStamps.filter((t) => now - t < 1000);
      if (state.streamStamps.length >= UI_STREAM_RATE_PER_SECOND)
        throw pluginError('RATE_LIMITED', '调用过于频繁');
      state.streamStamps.push(now);
      return;
    }
    state.stamps = state.stamps.filter((t) => now - t < 1000);
    if (state.stamps.length >= UI_RATE_PER_SECOND)
      throw pluginError('RATE_LIMITED', '调用过于频繁');
    state.stamps.push(now);
  }

  private settleUiCall(pluginId: string, ok: boolean): void {
    const state = this.uiCalls.get(pluginId);
    if (!state) return;
    if (ok) state.failures = 0;
    else if (++state.failures >= BREAKER_FAILURES) {
      state.failures = 0;
      state.openUntil = Date.now() + BREAKER_COOLDOWN_MS;
      this.appendLog(
        pluginId,
        'warn',
        `界面调用连续失败 ${BREAKER_FAILURES} 次，暂停 ${BREAKER_COOLDOWN_MS / 1000} 秒`,
        'lifecycle'
      );
    }
  }

  private withIdLock<T>(id: string, run: () => Promise<T>): Promise<T> {
    const prev = this.idTails.get(id) ?? Promise.resolve();
    const next = prev.then(run, run);
    const tail = next.then(
      () => undefined,
      () => undefined
    );
    this.idTails.set(id, tail);
    void tail.finally(() => {
      if (this.idTails.get(id) === tail) this.idTails.delete(id);
    });
    return next;
  }

  private noteSpawnFailure(id: string, spawn: Promise<unknown> | undefined): void {
    if (this.records.find((r) => r.id === id)?.state !== 'enabled') return;
    if (!spawn || this.countedSpawns.has(spawn)) return;
    this.countedSpawns.add(spawn);
    this.recordCrash(id);
  }

  private canDeliverObserve(id: string): boolean {
    const manifest = this.enabledManifest(id);
    if (!manifest?.main) return false;
    if (manifest.resident) return true;
    return this.processes.get(id)?.running === true;
  }

  private enqueueObserve(
    id: string,
    input: {
      sessionId: string;
      projectRoot: string | null;
      event: PluginEventName;
      data: unknown;
      agent?: PluginAgentSource;
    }
  ): void {
    if (!this.canDeliverObserve(id)) return;
    if (this.isDisposed) return;
    const key = observeLaneKey(id, input);
    const job: ObserveJob = {
      event: input.event,
      sessionId: input.sessionId,
      projectRoot: input.projectRoot,
      data: input.data,
      ...(input.agent ? { agent: input.agent } : {}),
    };
    let lane = this.observeLanes.get(key);
    if (!lane) {
      lane = { running: false, queue: [] };
      this.observeLanes.set(key, lane);
    }
    if (OBSERVE_COALESCE_EVENTS.has(input.event)) {
      if (lane.queue.length > 0) lane.queue[lane.queue.length - 1] = job;
      else lane.queue.push(job);
    } else {
      if (lane.queue.length >= OBSERVE_QUEUE_LIMIT) lane.queue.shift();
      lane.queue.push(job);
    }
    if (lane.running) return;
    lane.running = true;
    void this.drainObserve(id, lane, key);
  }

  private async drainObserve(id: string, lane: ObserveLane, key: string): Promise<void> {
    while (true) {
      const job = lane.queue.shift();
      if (!job) {
        lane.running = false;
        if (this.observeLanes.get(key) === lane) this.observeLanes.delete(key);
        return;
      }
      if (this.isDisposed || !this.canDeliverObserve(id)) continue;
      const { event } = job;
      try {
        await this.invoke(
          id,
          'event.dispatch',
          { event, data: job.data },
          {
            sessionId: job.sessionId,
            projectRoot: job.projectRoot,
            gesture: false,
            timeoutMs: OBSERVE_TIMEOUT_MS,
            kind: 'event',
            touchIdle: false,
            ...(job.agent ? { agent: job.agent } : {}),
          }
        );
      } catch (error) {
        this.appendLog(
          id,
          'warn',
          `事件 ${event} 失败：${error instanceof Error ? error.message : String(error)}`
        );
      }
    }
  }

  private get backgroundIdleMs(): number {
    return this.options.backgroundIdleMs ?? BACKGROUND_IDLE_MS;
  }

  private invalidatePackageCache(id: string): void {
    const prefix = `${id}/`;
    for (const key of this.loaded.keys()) if (key.startsWith(prefix)) this.loaded.delete(key);
    this.textCache.deleteByPrefix(prefix);
    for (const key of this.configCache.keys())
      if (key.startsWith(prefix)) this.configCache.delete(key);
  }

  private readText(
    id: string,
    dir: string,
    rel: string
  ): { ok: true; content: string } | { ok: false } {
    const key = `${id}/${dir}/${rel}`;
    const cached = this.textCache.get(key);
    if (cached) return cached;
    const result = readPluginText(pluginPackagePath(this.options.root, id, dir), rel);
    this.textCache.set(key, result);
    return result;
  }
}

type TextCacheEntry = { ok: true; content: string } | { ok: false };

class BoundedTextCache {
  private readonly entries = new Map<string, { value: TextCacheEntry; bytes: number }>();
  private totalBytes = 0;

  constructor(
    private readonly maxEntries: number,
    private readonly maxBytes: number
  ) {}

  get(key: string): TextCacheEntry | undefined {
    const hit = this.entries.get(key);
    if (!hit) return undefined;
    this.entries.delete(key);
    this.entries.set(key, hit);
    return hit.value;
  }

  set(key: string, value: TextCacheEntry): void {
    const prev = this.entries.get(key);
    if (prev) {
      this.entries.delete(key);
      this.totalBytes -= prev.bytes;
    }
    const bytes = value.ok ? Buffer.byteLength(value.content, 'utf8') : 0;
    if (this.maxEntries <= 0 || bytes > this.maxBytes) return;
    for (const [oldKey, oldEntry] of this.entries) {
      if (this.entries.size < this.maxEntries && this.totalBytes + bytes <= this.maxBytes) break;
      this.entries.delete(oldKey);
      this.totalBytes -= oldEntry.bytes;
    }
    this.entries.set(key, { value, bytes });
    this.totalBytes += bytes;
  }

  deleteByPrefix(prefix: string): void {
    for (const [key, entry] of this.entries) {
      if (!key.startsWith(prefix)) continue;
      this.entries.delete(key);
      this.totalBytes -= entry.bytes;
    }
  }
}

class TrackedPluginProcess extends PluginProcess {
  constructor(
    deps: ConstructorParameters<typeof PluginProcess>[0],
    private readonly remember: (pending: Promise<unknown>) => void
  ) {
    super(deps);
  }

  override ready(): ReturnType<PluginProcess['ready']> {
    const pending = super.ready();
    this.remember(pending);
    return pending;
  }
}

/** 本地路径不下发给界面，只给类型；链接去掉内嵌凭据、查询参数与 hash 避免密钥泄露 */
const redactSourceUrl = (raw: string): string => {
  try {
    const parsed = new URL(raw);
    parsed.username = '';
    parsed.password = '';
    parsed.search = '';
    parsed.hash = '';
    return parsed.toString();
  } catch {
    return redactSecrets(raw);
  }
};

const sourceView = (source: PluginInstallSource): ExtensionPluginSummary['source'] =>
  source.kind === 'url' ? { kind: 'url', url: redactSourceUrl(source.url) } : { kind: source.kind };

/** 设置页标题 / 图标缺省用插件自己的 name / icon */
const settingsPageView = (
  page: NonNullable<ExtensionPluginManifest['contributes']['settingsPage']>,
  manifest: ExtensionPluginManifest
): NonNullable<ExtensionPluginSummary['settingsPage']> => {
  const icon = page.icon ?? manifest.icon;
  return { title: page.title ?? manifest.name, ...(icon ? { icon } : {}), entry: page.entry };
};

const updateFields = (update: { version?: string; error?: string } | undefined) => ({
  ...(update?.version ? { availableVersion: update.version } : {}),
  ...(update?.error ? { updateCheckError: redactSecrets(update.error) } : {}),
});

function versionWarnings(next: string, current: string | undefined): string[] {
  if (current === undefined || isNewerPluginVersion(next, current)) return [];
  if (next.trim() === current.trim()) return [`版本号没有变化（${current}），确认后会覆盖当前安装`];
  return [`版本 ${next} 低于已安装的 ${current}，确认后会降级`];
}

const lastErrorField = (lastError: { at: number; message: string } | undefined) =>
  lastError ? { lastError: { at: lastError.at, message: redactSecrets(lastError.message) } } : {};

const scheduleKey = (pluginId: string, id: string) => `${pluginId}\n${id}`;

interface ScheduleRunState {
  running: boolean;
  timer?: ReturnType<typeof setTimeout>;
  /** 当前生效的定义；换版后由 armSchedules 就地替换，计时器触发时读这里而不是闭包里的旧定义 */
  schedule: ExtensionPluginManifest['contributes']['schedules'][number];
  lastRunAt?: number;
  lastError?: string;
}

const observeLaneKey = (
  id: string,
  input: { sessionId: string; event: PluginEventName; agent?: PluginAgentSource }
) => {
  const agent = input.agent
    ? `${input.agent.kind}\0${input.agent.sessionId}\0${input.agent.name}`
    : '';
  // 审批卡的出现与收尾共用一条队列：慢插件也不会先收到 resolved
  const lane = input.event === 'approval_resolved' ? 'approval_request' : input.event;
  return `${id}\0${lane}\0${input.sessionId}\0${agent}`;
};

/** 基础环境加上清单声明的变量；未声明的（包括密钥）不透传 */
export function pluginProcessEnv(
  base: NodeJS.ProcessEnv,
  source: NodeJS.ProcessEnv | undefined,
  declared: readonly string[]
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  if (!source) return env;
  for (const name of declared) if (source[name] !== undefined) env[name] = source[name];
  return env;
}

function createProgressTap(emit: (text: string) => void, now: () => number = Date.now) {
  let last = Number.NEGATIVE_INFINITY;
  return (text: string) => {
    const at = now();
    if (at - last < PROGRESS_INTERVAL_MS) return;
    last = at;
    emit(text.slice(0, PLUGIN_PROGRESS_MAX_CHARS));
  };
}

function configMatches(field: PluginConfigContrib, value: ConfigValue): boolean {
  if (field.type === 'number') return typeof value === 'number' && Number.isFinite(value);
  if (field.type === 'boolean') return typeof value === 'boolean';
  return typeof value === 'string';
}

function coerceConfig(
  field: PluginConfigContrib,
  value: string | number | boolean
): ConfigValue | { error: string } {
  if (field.type === 'number') {
    const numeric =
      typeof value === 'number'
        ? value
        : typeof value === 'string' && /^-?\d+(\.\d+)?$/.test(value.trim())
          ? Number(value.trim())
          : Number.NaN;
    if (!Number.isFinite(numeric)) return { error: `配置项 ${field.key} 需要数字` };
    if (field.min !== undefined && numeric < field.min)
      return { error: `配置项 ${field.key} 小于最小值` };
    if (field.max !== undefined && numeric > field.max)
      return { error: `配置项 ${field.key} 大于最大值` };
    return numeric;
  }
  if (field.type === 'boolean') {
    if (typeof value === 'boolean') return value;
    if (value === 'true') return true;
    if (value === 'false') return false;
    return { error: `配置项 ${field.key} 需要布尔值` };
  }
  if (typeof value !== 'string' || value.length > MAX_CONFIG_VALUE_CHARS)
    return { error: `配置项 ${field.key} 不合法或过长` };
  if (field.type === 'enum' && !field.options?.includes(value))
    return { error: `配置项 ${field.key} 不在可选项里` };
  if (field.type === 'model' && !parsePluginModelChoice(value))
    return { error: `配置项 ${field.key} 不是合法的模型选择` };
  return value;
}

function interceptsTool(sub: { tools?: string[] }, payload: unknown): boolean {
  if (!sub.tools) return true;
  if (typeof payload !== 'object' || payload === null) return true;
  const toolName = (payload as { toolName?: unknown }).toolName;
  return typeof toolName === 'string' ? sub.tools.includes(toolName) : true;
}

function presetSelection(
  manifest: ExtensionPluginManifest,
  pluginId: string,
  activePresetId: string | undefined,
  pick: (preset: PluginPresetContrib) => readonly string[]
): { scoped: Set<string>; selected: Set<string> } {
  const parsed = activePresetId ? parsePluginPresetId(activePresetId) : undefined;
  const active =
    parsed?.pluginId === pluginId
      ? manifest.contributes.presets.find((preset) => preset.id === parsed.localId)
      : undefined;
  return {
    scoped: new Set(manifest.contributes.presets.flatMap((preset) => pick(preset))),
    selected: new Set(active ? pick(active) : []),
  };
}

function readPluginText(root: string, rel: string): { ok: true; content: string } | { ok: false } {
  if (!isPluginRelativePath(rel) || rel === '.') return { ok: false };
  const path = resolve(root, rel);
  const fromRoot = relative(root, path);
  if (fromRoot.startsWith('..') || isAbsolute(fromRoot)) return { ok: false };
  try {
    const info = statSync(path);
    if (!info.isFile() || info.size > MAX_PRESET_TEXT_BYTES) return { ok: false };
    const content = readFileSync(path, 'utf8');
    if (!content.trim()) return { ok: false };
    return { ok: true, content };
  } catch {
    return { ok: false };
  }
}
