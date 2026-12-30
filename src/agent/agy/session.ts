import { readFileSync, realpathSync } from 'node:fs';
import {
  isSignedOutError,
  modelsFromSessionResult,
  modelToSet,
  nearestThinking,
} from '@shared/agy/catalog';
import { AGY_SESSION_STARTUP_TIMEOUT_MS } from '@shared/agy/constants';
import { fsReadAllowed } from '@shared/agy/fsAllow';
import {
  type AgySessionMode,
  decidePermission,
  permissionOutcome,
  sessionModeFor,
  sessionPermissionKey,
} from '@shared/agy/permission';
import {
  agyPriorHistoryFingerprint,
  buildAgyPrompt,
  runtimeInfoText,
  stripInjectedUserContext,
  trailingUserMessages,
  userImages,
  userText,
} from '@shared/agy/promptBuilder';
import { initialAgySession, transitionAgySession } from '@shared/agy/sessionPhase';
import { shortenAgyToolNames } from '@shared/agy/toolBudget';
import {
  emptyTranslatorState,
  holdsTurn,
  reduceAgyUpdate,
  stopFromPrompt,
} from '@shared/agy/translator';
import {
  FLOW_TIMER_MS,
  type FlowEvent,
  initialTurnFlow,
  stepTurnFlow,
  type TurnFlow,
} from '@shared/agy/turnFlow';
import type {
  AgyInteractionMode,
  AgyPermissionRequest,
  AgySessionPhase,
  PermissionResponse,
  PiStopReason,
  PromptMessage,
  TranslatorEffect,
  TranslatorState,
  UserPermissionDecision,
} from '@shared/agy/types';
import { agyVersionAtLeast } from '@shared/agy/version';
import type { ApprovalMode } from '@shared/types/agentConstants';
import { AgyRpcError } from './connection';
import { type AcpHttpMcpServer, ENSO_MCP_SERVER_NAME, type HostMcpGrant } from './hostMcp';
import { startAgyProcess } from './process';
import {
  type AgyTurnUsage,
  agyTurnUsage,
  configValue,
  parseInitialize,
  parsePermissionRequest,
  parseSessionSetup,
  thinkingValues,
} from './protocol';
import {
  AgyTurnOutcomeError,
  diagnoseAgyTurnOutcome,
  resolveAgyCliDirFromArgs,
  snapshotAgyStepBaseline,
} from './turnOutcome';

const CANCEL_GRACE_MS = 5_000;
/** 流式回合完全无进展（无 session/update、不在等人工审批、不在跑宿主 MCP 工具）的看门狗上限 */
export const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 4 * 60_000;
/** agy 从这一版起把轮中的第二个 session/prompt 当插话（t3 PROMPT_STEERING_RELEASE） */
const PROMPT_STEERING_RELEASE = '1.5.0';
/** agy 1.5.26+ 默认把客户端传入的 MCP 置为懒加载（仅经 call_mcp_tool 可调），需在 _meta.antigravity.eagerMcpServers 显式声明直挂 */
export const EAGER_MCP_SERVERS_RELEASE = '1.5.26';

export function buildAgySessionMeta(input: {
  version: string;
  canAppendSystemPrompt: boolean;
  systemAppend?: string;
  hasHostMcp: boolean;
}): { meta?: { antigravity: Record<string, unknown> }; appendedPrompt: boolean } {
  const append = input.systemAppend?.trim() ?? '';
  const appendedPrompt = Boolean(input.canAppendSystemPrompt && append);
  const eagerMcp = input.hasHostMcp && agyVersionAtLeast(input.version, EAGER_MCP_SERVERS_RELEASE);
  const antigravity: Record<string, unknown> = {
    ...(appendedPrompt ? { systemPrompt: { append } } : {}),
    ...(eagerMcp ? { eagerMcpServers: [ENSO_MCP_SERVER_NAME] } : {}),
  };
  return {
    ...(Object.keys(antigravity).length > 0 ? { meta: { antigravity } } : {}),
    appendedPrompt,
  };
}

export interface AgyTurnInput {
  messages: readonly PromptMessage[];
  planMode: boolean;
  approvalMode: ApprovalMode;
  workspaceRoot: string;
  modelId: string;
  thinkingLevel: string;
  modelLabel: string;
  /** 本轮交给 agy 的 Enso 段（自有说明、人设、技能目录）；和已发给 agy 的不同时随指令重发 */
  systemAppend?: string;
  /** 新建或历史分叉重开会话时带入的 Enso 既有对话历史上下文 */
  replayHistory?: string;
  signal?: AbortSignal;
  ask: (request: AgyPermissionRequest, signal: AbortSignal) => Promise<UserPermissionDecision>;
  onEvent?: (event: TranslatorEffect) => void;
}

export interface AgyTurnResult {
  stopReason: PiStopReason;
  text: string;
  thinking: string;
  tools: TranslatorState['tools'];
  sessionId: string;
  usage: AgyTurnUsage;
  /** agy usage_update.size 上报的当前模型真实上下文窗口容量 */
  contextWindow?: number;
}

export interface AgySession {
  phase(): AgySessionPhase;
  sessionId(): string | undefined;
  resumed: boolean;
  /** 传了 resumeSessionId 但服务端恢复失败回落到了 session/new */
  resumeFailed?: boolean;
  /** 挂到 Host MCP 上的 Enso 工具名；agy 不支持 HTTP MCP 或没有可挂的工具时为空 */
  ensoTools: readonly string[];
  turn(input: AgyTurnInput): Promise<AgyTurnResult>;
  /**
   * 轮中插话：本轮还在流时，把这条 user 消息原样作为新的 session/prompt 发给 agy（不取消重来）。
   * 返回 false 表示没有在跑的轮或 agy 太旧，调用方照常排到下一轮。pi 随后送来这条消息时，
   * `turn()` 认出它并接上已经在流的回答，不再发 prompt。
   */
  steer(messages: readonly PromptMessage[]): boolean;
  /** 是否存在已向 agy 发出、尚未被 pi 下一轮 `turn()` 认领的在途插话段；传入 messages 时进一步校验本轮消息是否真能认领 */
  hasPendingSteer?(messages?: readonly PromptMessage[]): boolean;
  /** 整轮结束后清理从未被 pi 认领的孤儿插话段（如已撤回的插话），释放缓冲并复位空闲阶段 */
  discardPendingSteers?(): void;
  /** 清空当前会话的内存级 allowSession 白名单 */
  clearSessionPermissions?(): void;
  close(): Promise<void>;
}

/** 会话打开时的 Host MCP：要挂的工具名快照，和发 bearer 的入口（只在 agy 接得住时才调用）。 */
export interface AgyHostMcp {
  tools: readonly string[];
  issue(): Promise<HostMcpGrant>;
}

/** pi 这一轮在等哪段回复：事件、权限询问、取消都走它 */
interface Sink {
  signal?: AbortSignal;
  ask: AgyTurnInput['ask'];
  onEvent?: AgyTurnInput['onEvent'];
  approvalMode: ApprovalMode;
  workspaceRoot: string;
}

/**
 * 一次 session/prompt 在 Enso 里对应的那段回复（一条 assistant）。agy 的 update 不带 prompt 标识，
 * 按顺序归给最早一段还没收尾的；收尾时机由 turnFlow 决定。插话发出的段在 pi 接上之前先缓存事件。
 */
interface SteerMatch {
  text: string;
  imageCount: number;
  timestamp?: number;
}

interface SentUserPrefix {
  priorFingerprint: string;
  users: SteerMatch[];
}

interface Segment {
  /** 插话发出的段：按剥离动态块后的用户文本与附件图片数认领 pi 随后送达的 user 消息 */
  steerMatch?: SteerMatch;
  flow: TurnFlow;
  state: TranslatorState;
  sink?: Sink;
  buffered: TranslatorEffect[];
  sinkWaiters: Array<(sink: Sink | undefined) => void>;
  response?: unknown;
  error?: unknown;
  aborted: boolean;
  timer?: ReturnType<typeof setTimeout>;
  done: Promise<void>;
  finish: () => void;
}

export async function openAgySession(options: {
  command: string;
  args: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  clientVersion: string;
  /** fs/read_text_file 放行的根（兼容旧版或测试桩回调；默认通告 readTextFile: false 让 agy 走原生读文件） */
  readRoots: () => readonly string[];
  takeoverTools?: boolean;
  resumeSessionId?: string;
  /** 会话分支时优先尝试官方 ACP session/fork 的源会话 ID */
  forkFromSessionId?: string;
  hostMcp?: AgyHostMcp;
  /** EnsoCode 自有系统提示词段：agy 通告能 append 时放进 session/new、session/resume 的 _meta */
  systemAppend?: string;
  timeoutMs?: number;
  /** 流式无进展超时（毫秒）；<= 0 时关闭看门狗 */
  streamIdleTimeoutMs?: number;
  /** 查询宿主侧是否有在途 Host MCP 工具正在执行（执行期间看门狗不计无进展超时） */
  isHostActivityBusy?: () => boolean;
  /** 会话进入 failed 或子进程意外退出时通知注册表立即摘除缓存 */
  onInvalidate?: () => void;
  /** 每轮正常结束时刷新注册表的空闲计时器 */
  onTouch?: () => void;
}): Promise<AgySession> {
  const cwd = realpathSync(options.cwd);
  const proc = startAgyProcess({
    command: options.command,
    args: options.args,
    cwd,
    env: options.env ?? process.env,
  });
  let phase = transitionAgySession(initialAgySession(), { type: 'spawn' });
  let closing = false;
  let invalidated = false;
  let pendingPermissions = 0;
  let lastActivityAt = Date.now();
  let segments: Segment[] = [];
  const served: string[] = [];
  /** 本会话内存级「本会话允许」作用域：只影响本会话并以 allow_once 回复，绝不透传 allow_always */
  const sessionAllowed = new Set<string>();
  let sentMode: AgyInteractionMode | undefined;
  let sentRuntime: string | undefined;
  /** agy 这个会话已经拿到的 append：session 级 _meta 或某轮指令里发过的 */
  let sentAppend: string | undefined;
  let lastSentPrefix: SentUserPrefix | undefined;
  let resumed = false;
  let resumeFailed = false;
  let replayDelivered = false;
  let grant: HostMcpGrant | undefined;
  let ensoTools: readonly string[] = [];
  let allowedEnsoToolNames: readonly string[] = [];
  const dynamicSlashCommands = new Set<string>();
  let steerable = false;
  const timeout = options.timeoutMs ?? AGY_SESSION_STARTUP_TIMEOUT_MS;
  const idleLimitMs = options.streamIdleTimeoutMs ?? DEFAULT_STREAM_IDLE_TIMEOUT_MS;

  const notifyInvalidated = () => {
    if (invalidated) return;
    invalidated = true;
    options.onInvalidate?.();
  };
  const noteActivity = () => {
    lastActivityAt = Date.now();
  };
  const fail = (message: string) => {
    phase = transitionAgySession(phase, { type: 'fail', message });
    notifyInvalidated();
  };
  const owner = () => segments.find((segment) => !segment.flow.closed);

  const settleIdle = () => {
    if (phase.phase === 'prompting' && !segments.some((segment) => !segment.flow.closed)) {
      phase = transitionAgySession(phase, { type: 'prompt-finished' });
    }
  };
  const finish = (segment: Segment) => {
    if (segment.timer) clearTimeout(segment.timer);
    segment.timer = undefined;
    if (!segment.flow.closed) segment.flow = { ...segment.flow, closed: true };
    for (const waiter of segment.sinkWaiters.splice(0)) waiter(segment.sink);
    segment.finish();
    if (!segment.sink) settleIdle();
  };
  const step = (segment: Segment, event: FlowEvent) => {
    // 已中止的段只等 agy 回 cancelled 或宽限期满，不再按流程挂计时器
    if (segment.aborted) return;
    const next = stepTurnFlow(segment.flow, event);
    segment.flow = next.flow;
    if (segment.timer) clearTimeout(segment.timer);
    segment.timer = undefined;
    if (next.flow.closed) {
      finish(segment);
      return;
    }
    if (next.timer === 'none') return;
    segment.timer = setTimeout(() => step(segment, { type: 'quiet' }), FLOW_TIMER_MS[next.timer]);
  };
  const newSegment = (steerMatch?: SteerMatch): Segment => {
    let resolve: () => void = () => {};
    const done = new Promise<void>((settle) => {
      resolve = settle;
    });
    return {
      ...(steerMatch !== undefined ? { steerMatch } : {}),
      flow: initialTurnFlow(),
      state: emptyTranslatorState(),
      buffered: [],
      sinkWaiters: [],
      aborted: false,
      done,
      finish: resolve,
    };
  };
  const attach = (segment: Segment, sink: Sink) => {
    segment.sink = sink;
    for (const effect of segment.buffered.splice(0)) sink.onEvent?.(effect);
    for (const waiter of segment.sinkWaiters.splice(0)) waiter(sink);
  };
  const sendPrompt = (segment: Segment, sessionId: string, prompt: unknown) => {
    // 答复和 update 必须按线上顺序处理：被插话的段要在答复之后的第一个 usage_update 收尾
    proc.rpc.requestInOrder('session/prompt', { sessionId, prompt }, (outcome) => {
      if ('error' in outcome) {
        segment.error = outcome.error;
        finish(segment);
        return;
      }
      const result = outcome.result;
      segment.response = result;
      // 后发的 prompt 都返回了，前面的段不会再有输出
      for (const earlier of segments.slice(0, segments.indexOf(segment))) finish(earlier);
      if (segment.aborted) {
        finish(segment);
        return;
      }
      step(segment, {
        type: 'response',
        stopReason: record(result)?.stopReason,
        withUsage: record(record(result)?.usage) !== undefined,
        background: holdsTurn(segment.state.tools),
      });
    });
  };
  /** Stop：只有用户中止才发 session/cancel；已返回的段立刻收尾，没返回的等 agy 回 cancelled 或宽限期满 */
  const abortAll = (sessionId: string) => {
    proc.rpc.notify('session/cancel', { sessionId });
    for (const segment of segments) {
      if (segment.flow.closed) continue;
      segment.aborted = true;
      if (segment.response !== undefined) finish(segment);
      else segment.timer = setTimeout(() => finish(segment), CANCEL_GRACE_MS);
    }
  };
  const release = (done: readonly Segment[]) => {
    segments = segments.filter((segment) => !done.includes(segment));
    settleIdle();
  };

  let setupState: SetupState | undefined;
  proc.onExit(() => {
    if (closing) return;
    const message = enrichErrorMessage('agy process exited unexpectedly', proc.stderr());
    fail(message);
    for (const segment of segments) {
      if (segment.flow.closed) continue;
      segment.error ??= new Error(message);
      finish(segment);
    }
  });
  proc.rpc.setNotificationHandler((method, params) => {
    if (method !== 'session/update') return;
    noteActivity();
    const update = record(params)?.update;
    if (setupState) noteConfigUpdate(setupState, update);
    noteAvailableCommands(dynamicSlashCommands, update);
    const segment = owner();
    if (!segment) return;
    const reduced = reduceAgyUpdate(segment.state, update, served, {
      hideRedirectedSubagents: ensoTools.includes('subagent'),
      hideRedirectedAskQuestion: ensoTools.includes('ask_user'),
      takeoverTools: options.takeoverTools === true,
      hasWebSearch: ensoTools.includes('web_search') || ensoTools.includes('web_search_exa'),
    });
    segment.state = reduced.state;
    for (const effect of reduced.effects) {
      if (segment.sink) segment.sink.onEvent?.(effect);
      else segment.buffered.push(effect);
    }
    const kind = record(update)?.sessionUpdate;
    if (typeof kind === 'string') {
      step(segment, { type: 'update', kind, background: holdsTurn(segment.state.tools) });
    }
  });
  proc.rpc.setRequestHandler(async (method, params) => {
    noteActivity();
    if (method === 'fs/read_text_file') return readAllowed(params, options.readRoots(), served);
    if (method === 'session/request_permission' || method === 'request_permission') {
      pendingPermissions += 1;
      try {
        const roots = options.readRoots().flatMap((root) => {
          const real = resolveWorkspaceRoot(root);
          return real === root ? [root] : [root, real];
        });
        return await answerPermission(
          params,
          await sinkFor(owner()),
          allowedEnsoToolNames.length > 0 ? allowedEnsoToolNames : ensoTools,
          sessionAllowed,
          roots
        );
      } finally {
        pendingPermissions = Math.max(0, pendingPermissions - 1);
        noteActivity();
      }
    }
    throw new AgyRpcError(-32601, method);
  });
  /** 插话段在 pi 接上前就可能来权限请求：等它接上；段被丢掉或收尾了就当取消 */
  const sinkFor = (segment: Segment | undefined): Promise<Sink | undefined> => {
    if (!segment) return Promise.resolve(undefined);
    if (segment.sink || segment.flow.closed) return Promise.resolve(segment.sink);
    return new Promise((resolve) => segment.sinkWaiters.push(resolve));
  };

  try {
    const init = await proc.rpc.request(
      'initialize',
      initializeParams(options.clientVersion),
      AbortSignal.timeout(timeout)
    );
    const parsedInit = parseInitialize(init);
    if (!parsedInit) throw new Error('agy initialize returned no version');
    steerable = agyVersionAtLeast(parsedInit.version, PROMPT_STEERING_RELEASE);
    phase = transitionAgySession(phase, {
      type: 'initialized',
      version: parsedInit.version,
      canAppendSystemPrompt: parsedInit.canAppendSystemPrompt,
    });
    const hostMcp = options.hostMcp;
    if (parsedInit.httpMcp && hostMcp && hostMcp.tools.length > 0) {
      grant = await hostMcp.issue();
      ensoTools = [...hostMcp.tools];
      const shortened = shortenAgyToolNames(
        hostMcp.tools.map((name) => ({ name, description: '' }))
      );
      allowedEnsoToolNames = [
        ...new Set([...hostMcp.tools, ...shortened.tools.map((item) => item.name)]),
      ];
    }
    const append = options.systemAppend?.trim() ?? '';
    const { meta, appendedPrompt } = buildAgySessionMeta({
      version: parsedInit.version,
      canAppendSystemPrompt: parsedInit.canAppendSystemPrompt,
      systemAppend: append,
      hasHostMcp: Boolean(grant),
    });
    const opened = await openProtocolSession(
      proc.rpc,
      cwd,
      options.resumeSessionId,
      parsedInit.canForkSession ? options.forkFromSessionId : undefined,
      timeout,
      grant ? [grant.server] : [],
      meta
    );
    resumed = opened.resumed;
    resumeFailed = opened.resumeFailed;
    if (appendedPrompt) sentAppend = append;
    const setup = parseSessionSetup(opened.result);
    if (!setup) throw new Error('agy session returned no sessionId');
    phase = transitionAgySession(phase, {
      type: 'session-ready',
      sessionId: setup.sessionId,
      version: parsedInit.version,
      canAppendSystemPrompt: parsedInit.canAppendSystemPrompt,
      configOptions: setup.configOptions,
      modes: setup.modes,
    });
    setupState = {
      ...setup,
      version: parsedInit.version,
      canAppendSystemPrompt: parsedInit.canAppendSystemPrompt,
    };
    const state: SetupState = setupState;
    const sessionId = setup.sessionId;
    const cliDir = resolveAgyCliDirFromArgs(options.args);

    /** pi 接上若干段（一段新 prompt，或之前插话发出的几段），等它们都收尾 */
    const follow = async (
      taken: Segment[],
      input: AgyTurnInput,
      onResponse?: () => void,
      stepBaselineIdx?: number
    ): Promise<AgyTurnResult> => {
      const sink: Sink = {
        signal: input.signal,
        ask: input.ask,
        onEvent: input.onEvent,
        approvalMode: input.approvalMode,
        workspaceRoot: resolveWorkspaceRoot(input.workspaceRoot),
      };
      noteActivity();
      let stalledError: Error | undefined;
      let watchdog: ReturnType<typeof setTimeout> | undefined;
      const armWatchdog = () => {
        if (!(idleLimitMs > 0)) return;
        const checkInterval = Math.min(idleLimitMs, 5_000);
        watchdog = setTimeout(() => {
          if (pendingPermissions > 0 || options.isHostActivityBusy?.() === true) {
            noteActivity();
            armWatchdog();
            return;
          }
          if (Date.now() - lastActivityAt >= idleLimitMs) {
            const msg = enrichErrorMessage(
              `agy turn timed out after ${Math.round(idleLimitMs / 1_000)}s with no progress`,
              proc.stderr()
            );
            stalledError = new Error(msg);
            proc.rpc.notify('session/cancel', { sessionId });
            for (const segment of taken) {
              if (segment.flow.closed) continue;
              segment.error ??= stalledError;
              finish(segment);
            }
            return;
          }
          armWatchdog();
        }, checkInterval);
        watchdog.unref?.();
      };
      armWatchdog();
      const onAbort = () => abortAll(sessionId);
      input.signal?.addEventListener('abort', onAbort, { once: true });
      try {
        for (const segment of taken) attach(segment, sink);
        if (input.signal?.aborted) onAbort();
        await Promise.all(taken.map((segment) => segment.done));
        if (stalledError && !input.signal?.aborted) {
          fail(stalledError.message);
          throw stalledError;
        }
        const aborted = input.signal?.aborted === true || taken.some((segment) => segment.aborted);
        const failed = taken.find((segment) => segment.error !== undefined);
        if (failed && !aborted) {
          const wrapped = attachStderrToError(failed.error, proc.stderr());
          fail(wrapped instanceof Error ? wrapped.message : String(wrapped));
          throw wrapped;
        }
        const combined = combine(taken, sessionId, aborted);
        if (!aborted && stepBaselineIdx !== undefined) {
          const diagnosis = diagnoseAgyTurnOutcome({
            cliDir,
            sessionId,
            baselineIdx: stepBaselineIdx,
            hasStreamedReply: combined.text.trim().length > 0,
          });
          if (diagnosis) {
            if (diagnosis.brokenSession) notifyInvalidated();
            throw new AgyTurnOutcomeError(diagnosis);
          }
        }
        if (!aborted) {
          onResponse?.();
          options.onTouch?.();
        }
        return combined;
      } finally {
        if (watchdog) clearTimeout(watchdog);
        input.signal?.removeEventListener('abort', onAbort);
        release(taken);
      }
    };

    const sendPromptTurn = async (
      input: AgyTurnInput,
      sentPrefix?: SentUserPrefix
    ): Promise<AgyTurnResult> => {
      // 没被 pi 送进上下文的插话段（比如被撤回）不再等，也不再收它们的输出
      const orphans = segments.filter((segment) => !segment.sink);
      for (const segment of orphans) finish(segment);
      if (orphans.length > 0) release(orphans);
      if (phase.phase !== 'session-ready') throw new Error(`agy session is ${phase.phase}`);
      phase = transitionAgySession(phase, { type: 'prompt-started' });
      const flags = instructionFlags(input, sentMode, sentRuntime, sentAppend);
      const replayHistory = !replayDelivered ? input.replayHistory : undefined;
      const extraSlash = dynamicSlashCommands.size > 0 ? [...dynamicSlashCommands] : undefined;
      const blocks = buildAgyPrompt({
        messages: input.messages,
        interactionMode: flags.mode,
        includeInstructions: flags.includeInstructions,
        includeRuntimeInfo: flags.includeRuntimeInfo,
        modelLabel: input.modelLabel,
        ensoTools,
        takeoverTools: options.takeoverTools === true,
        ...(flags.includeAppend ? { systemAppend: flags.append } : {}),
        ...(replayHistory ? { replayHistory } : {}),
        ...(extraSlash ? { extraSlashCommands: extraSlash } : {}),
      });
      try {
        await alignSession(proc.rpc, sessionId, state, input);
      } catch (error) {
        const wrapped = attachStderrToError(error, proc.stderr());
        fail(wrapped instanceof Error ? wrapped.message : String(wrapped));
        throw wrapped;
      }
      if (input.signal?.aborted) {
        proc.rpc.notify('session/cancel', { sessionId });
        phase = transitionAgySession(phase, { type: 'prompt-finished' });
        return emptyTurn(sessionId, 'aborted');
      }
      const stepBaselineIdx = snapshotAgyStepBaseline(cliDir, sessionId);
      const segment = newSegment();
      segments.push(segment);
      lastSentPrefix = sentPrefix ?? sentUserPrefix(input.messages);
      sendPrompt(segment, sessionId, blocks);
      return follow(
        [segment],
        input,
        () => {
          if (replayHistory) replayDelivered = true;
          if (slashCommand(input.messages)) return;
          if (flags.includeInstructions) sentMode = flags.mode;
          if (flags.includeRuntimeInfo) sentRuntime = flags.runtime;
          if (flags.includeAppend) sentAppend = flags.append;
        },
        stepBaselineIdx
      );
    };

    return {
      phase: () => phase,
      sessionId: () =>
        phase.phase === 'session-ready' || phase.phase === 'prompting'
          ? phase.sessionId
          : undefined,
      resumed,
      resumeFailed,
      ensoTools,
      async turn(input) {
        const { adopted, unmatched, alreadySent } = adoptSteered(
          segments,
          input.messages,
          lastSentPrefix
        );
        if (adopted.length > 0) {
          // 已被跳过的早期未认领插话段（如已撤回）立刻收口摘除，防止占住 owner()
          const lastAdoptedIndex = segments.indexOf(adopted.at(-1)!);
          const skippedOrphans = segments.filter(
            (segment, idx) => idx < lastAdoptedIndex && !segment.sink && !adopted.includes(segment)
          );
          for (const segment of skippedOrphans) finish(segment);
          if (skippedOrphans.length > 0) release(skippedOrphans);

          lastSentPrefix = sentUserPrefix(input.messages, alreadySent);
          const firstResult = await follow(adopted, input);
          if (unmatched.length === 0 || firstResult.stopReason === 'aborted') return firstResult;
          // 混合批次中尚未发给 agy 的尾部 user 消息继续顺序发出，绝不静默丢弃
          const restResult = await sendPromptTurn(
            { ...input, messages: unmatched },
            sentUserPrefix(input.messages)
          );
          return mergeTurnResults(firstResult, restResult);
        }
        return sendPromptTurn(input);
      },
      steer(messages) {
        if (!steerable || phase.phase !== 'prompting') return false;
        const latest = segments
          .filter((segment) => !segment.flow.closed && !segment.aborted)
          .at(-1);
        if (!latest) return false;
        const blocks = buildAgyPrompt({
          messages,
          interactionMode: 'default',
          includeInstructions: false,
          includeRuntimeInfo: false,
          modelLabel: '',
        });
        if (blocks.length === 0) return false;
        const steeredUsers = trailingUserMessages(messages);
        const matchText = steeredUsers
          .map((msg) => stripInjectedUserContext(userText(msg)))
          .filter(Boolean)
          .join('\n\n');
        const matchImageCount = steeredUsers.reduce((sum, msg) => sum + userImages(msg).length, 0);
        const singleTimestamp =
          steeredUsers.length === 1 && typeof steeredUsers[0]?.timestamp === 'number'
            ? steeredUsers[0].timestamp
            : undefined;
        const segment = newSegment({
          text: matchText,
          imageCount: matchImageCount,
          ...(singleTimestamp !== undefined ? { timestamp: singleTimestamp } : {}),
        });
        segments.push(segment);
        step(latest, { type: 'steer' });
        sendPrompt(segment, sessionId, blocks);
        return true;
      },
      hasPendingSteer: (messages) => {
        if (phase.phase === 'closed' || phase.phase === 'failed') return false;
        if (messages !== undefined) {
          return adoptSteered(segments, messages, lastSentPrefix).adopted.length > 0;
        }
        return segments.some(
          (segment) => segment.steerMatch !== undefined && !segment.sink && !segment.aborted
        );
      },
      discardPendingSteers: () => {
        const orphans = segments.filter(
          (segment) => segment.steerMatch !== undefined && !segment.sink
        );
        if (orphans.length === 0) return;
        const hasOpen = orphans.some((segment) => !segment.flow.closed && !segment.aborted);
        if (hasOpen && (phase.phase === 'session-ready' || phase.phase === 'prompting')) {
          proc.rpc.notify('session/cancel', { sessionId });
        }
        for (const segment of orphans) {
          segment.aborted = true;
          segment.buffered.length = 0;
          finish(segment);
        }
        release(orphans);
      },
      clearSessionPermissions: () => {
        sessionAllowed.clear();
      },
      close: async () => {
        closing = true;
        sessionAllowed.clear();
        grant?.revoke();
        for (const segment of segments) {
          segment.aborted = true;
          finish(segment);
        }
        phase = transitionAgySession(phase, { type: 'close' });
        await proc.kill();
      },
    };
  } catch (error) {
    closing = true;
    sessionAllowed.clear();
    grant?.revoke();
    const wrapped = attachStderrToError(startupTimeoutError(error, timeout), proc.stderr());
    fail(wrapped instanceof Error ? wrapped.message : String(wrapped));
    await proc.kill();
    throw wrapped;
  }
}

const TRAILING_PI_IMAGE_HINT_RE =
  /(?:^|\r?\n)(\[Image(?:: original \d+x\d+, displayed at \d+x\d+\. Multiply coordinates by [\d.]+ to map to original image\.| converted from [^\]]+\.| omitted: [^\]]+\.)\])$/;

function stripSteerTransformations(text: string): { text: string; omittedImages: number } {
  let current = stripInjectedUserContext(text);
  let omittedImages = 0;
  if (!current.includes('[Image')) return { text: current, omittedImages };

  let strippedAny = false;
  for (;;) {
    const match = TRAILING_PI_IMAGE_HINT_RE.exec(current);
    if (!match) break;
    if (match[1]?.startsWith('[Image omitted:')) omittedImages += 1;
    current = current.slice(0, match.index);
    strippedAny = true;
  }
  // pi 在原文与 hint 块之间固定插入 `\n\n`，上面循环剥掉了每个 hint 前的单个 `\n`，此处再剥离分隔用的第二个 `\n`
  if (strippedAny && current.endsWith('\n')) {
    current = current.slice(0, current.endsWith('\r\n') ? -2 : -1);
  }
  return { text: current, omittedImages };
}

function toUserMatch(message: PromptMessage): SteerMatch {
  const { text, omittedImages } = stripSteerTransformations(userText(message));
  return {
    text,
    imageCount: userImages(message).length + omittedImages,
    ...(typeof message.timestamp === 'number' ? { timestamp: message.timestamp } : {}),
  };
}

function sentUserPrefix(
  messages: readonly PromptMessage[],
  users: readonly PromptMessage[] = trailingUserMessages(messages)
): SentUserPrefix {
  return {
    priorFingerprint: agyPriorHistoryFingerprint(messages),
    users: users.map(toUserMatch),
  };
}

function matchesSteeredMessage(message: PromptMessage, expected: SteerMatch): boolean {
  if (
    expected.timestamp !== undefined &&
    typeof message.timestamp === 'number' &&
    message.timestamp !== expected.timestamp
  ) {
    return false;
  }
  const { text: stripped, omittedImages } = stripSteerTransformations(userText(message));
  if (userImages(message).length + omittedImages !== expected.imageCount) return false;
  if (expected.text === '') return stripped.trim() === '';
  return stripped === expected.text;
}

/** pi 在这个边界送进来的 user 消息里，按顺序认出之前插话发出、还没人接的段 */
function adoptSteered(
  segments: readonly Segment[],
  messages: readonly PromptMessage[],
  sentPrefix?: SentUserPrefix
): { adopted: Segment[]; unmatched: PromptMessage[]; alreadySent: PromptMessage[] } {
  const queued = segments.filter(
    (segment) => segment.steerMatch !== undefined && !segment.sink && !segment.aborted
  );
  const trailing = trailingUserMessages(messages);
  if (queued.length === 0) return { adopted: [], unmatched: trailing, alreadySent: [] };

  // 若上一轮未落盘 assistant 就收口，本轮 trailing 会以之前已发出的 user 消息开头：
  // 先跳过该已发送前缀再做插话认领，避免同文原消息抢配插话段（导致真插话被重复补发或误认领已撤回插话）。
  let startIdx = 0;
  if (
    sentPrefix &&
    sentPrefix.users.length > 0 &&
    trailing.length > sentPrefix.users.length &&
    agyPriorHistoryFingerprint(messages) === sentPrefix.priorFingerprint &&
    sentPrefix.users.every((expected, idx) => matchesSteeredMessage(trailing[idx]!, expected))
  ) {
    startIdx = sentPrefix.users.length;
  }

  const adopted: Segment[] = [];
  const unmatchedWithIndex: Array<{ index: number; message: PromptMessage }> = [];
  let firstMatchedIndex = -1;
  let qIdx = 0;
  for (let msgIdx = startIdx; msgIdx < trailing.length; msgIdx += 1) {
    const message = trailing[msgIdx]!;
    let matched: Segment | undefined;
    for (let i = qIdx; i < queued.length; i += 1) {
      const candidate = queued[i]!;
      if (
        candidate.steerMatch !== undefined &&
        matchesSteeredMessage(message, candidate.steerMatch)
      ) {
        matched = candidate;
        qIdx = i + 1;
        break;
      }
    }
    if (matched) {
      if (firstMatchedIndex < 0) firstMatchedIndex = msgIdx;
      adopted.push(matched);
    } else {
      unmatchedWithIndex.push({ index: msgIdx, message });
    }
  }
  if (adopted.length === 0) return { adopted: [], unmatched: trailing, alreadySent: [] };
  // 排在首个已认领插话之前的 user 消息属于上一轮已发出的原消息（例如原轮未落盘 assistant 就被 steer 提前收口），
  // 绝不能当作尾部未发送消息重发给 agy；仅保留排在已认领插话之后的未匹配消息顺序补发。
  const unmatchedEntries = unmatchedWithIndex.filter((entry) => entry.index > firstMatchedIndex);
  const unmatchedIndices = new Set(unmatchedEntries.map((entry) => entry.index));
  const unmatched = unmatchedEntries.map((entry) => entry.message);
  const alreadySent = trailing.filter((_, idx) => !unmatchedIndices.has(idx));
  return { adopted, unmatched, alreadySent };
}

function mergeTurnResults(first: AgyTurnResult, second: AgyTurnResult): AgyTurnResult {
  return {
    stopReason: second.stopReason,
    text: `${first.text}${second.text}`,
    thinking: `${first.thinking}${second.thinking}`,
    tools: [...first.tools, ...second.tools],
    sessionId: second.sessionId,
    usage: second.usage,
    ...(second.contextWindow !== undefined
      ? { contextWindow: second.contextWindow }
      : first.contextWindow !== undefined
        ? { contextWindow: first.contextWindow }
        : {}),
  };
}

function combine(taken: readonly Segment[], sessionId: string, aborted: boolean): AgyTurnResult {
  const last = taken.at(-1);
  // 占用取这几段里最后一个 usage_update，不把各段的 PromptResponse.usage 相加
  const context = taken.findLast((segment) => segment.state.context)?.state.context;
  const windowSize =
    typeof context?.size === 'number' && Number.isFinite(context.size) && context.size > 0
      ? context.size
      : undefined;
  return {
    stopReason: aborted ? 'aborted' : stopFromPrompt(record(last?.response)?.stopReason),
    text: taken.map((segment) => segment.state.text).join(''),
    thinking: taken.map((segment) => segment.state.thinking).join(''),
    tools: taken.flatMap((segment) => segment.state.tools),
    sessionId,
    usage: agyTurnUsage(
      context,
      taken.map((segment) => segment.response)
    ),
    ...(windowSize !== undefined ? { contextWindow: windowSize } : {}),
  };
}

function initializeParams(version: string) {
  return {
    protocolVersion: 1,
    clientCapabilities: {
      // 不劫持 agy 的读文件：交由 agy 原生 read_file 处理工作区外文件、PDF、图片与大文件分片
      fs: { readTextFile: false, writeTextFile: false },
      terminal: false,
    },
    clientInfo: { name: 'enso-code', title: 'EnsoCode', version },
  };
}

async function openProtocolSession(
  rpc: ReturnType<typeof startAgyProcess>['rpc'],
  cwd: string,
  resumeSessionId: string | undefined,
  forkFromSessionId: string | undefined,
  timeoutMs: number,
  mcpServers: AcpHttpMcpServer[],
  meta: Record<string, unknown> | undefined
) {
  const signal = AbortSignal.timeout(timeoutMs);
  const extra = meta ? { _meta: meta } : {};
  if (!resumeSessionId && forkFromSessionId) {
    try {
      return {
        resumed: true,
        resumeFailed: false,
        result: await rpc.request(
          'session/fork',
          { sessionId: forkFromSessionId, cwd, mcpServers, ...extra },
          signal
        ),
      };
    } catch (error) {
      if (error instanceof AgyRpcError && (error.code === -32000 || error.code === -32603)) {
        throw error;
      }
      return {
        resumed: false,
        resumeFailed: true,
        result: await rpc.request('session/new', { cwd, mcpServers, ...extra }, signal),
      };
    }
  }
  if (!resumeSessionId) {
    return {
      resumed: false,
      resumeFailed: false,
      result: await rpc.request('session/new', { cwd, mcpServers, ...extra }, signal),
    };
  }
  try {
    return {
      resumed: true,
      resumeFailed: false,
      result: await rpc.request(
        'session/resume',
        { sessionId: resumeSessionId, cwd, mcpServers, ...extra },
        signal
      ),
    };
  } catch (error) {
    if (error instanceof AgyRpcError && (error.code === -32000 || error.code === -32603))
      throw error;
    return {
      resumed: false,
      resumeFailed: true,
      result: await rpc.request('session/new', { cwd, mcpServers, ...extra }, signal),
    };
  }
}

type SetupState = NonNullable<ReturnType<typeof parseSessionSetup>> & {
  version: string;
  canAppendSystemPrompt: boolean;
  /** agy 冷启动/恢复时上报的 currentValue 可能尚未在内部绑定：新进程首次指定具体模型时显式发送一次 */
  modelBound?: boolean;
};

/** set_config_option 的答复和 config_option_update 都带全量 configOptions：记下来，下一轮不重发。 */
function noteConfigOptions(setup: SetupState, value: unknown) {
  const parsed = parseSessionSetup({
    sessionId: setup.sessionId,
    configOptions: record(value)?.configOptions,
  });
  if (parsed && parsed.configOptions.length > 0) setup.configOptions = parsed.configOptions;
}

function noteConfigUpdate(setup: SetupState, update: unknown) {
  const row = record(update);
  if (row?.sessionUpdate === 'config_option_update') noteConfigOptions(setup, row);
  if (row?.sessionUpdate === 'current_mode_update' && typeof row.currentModeId === 'string') {
    setup.currentModeId = row.currentModeId;
  }
}

function noteAvailableCommands(target: Set<string>, update: unknown) {
  const row = record(update);
  if (row?.sessionUpdate !== 'available_commands_update') return;
  if (!Array.isArray(row.availableCommands)) return;
  for (const item of row.availableCommands) {
    const cmd = record(item);
    if (typeof cmd?.name === 'string' && cmd.name.trim()) {
      target.add(cmd.name.trim().replace(/^\/+/, ''));
    }
  }
}

function availableModeIds(setup: SetupState): string[] {
  const ids = new Set<string>();
  for (const mode of setup.modes) {
    if (mode.id) ids.add(mode.id);
  }
  const modeOption = setup.configOptions.find(
    (option) => option.id === 'mode' || option.category === 'mode'
  );
  if (modeOption) {
    for (const entry of modeOption.options) {
      if (entry.value) ids.add(entry.value);
    }
  }
  return [...ids];
}

async function alignSession(
  rpc: ReturnType<typeof startAgyProcess>['rpc'],
  sessionId: string,
  setup: SetupState,
  input: AgyTurnInput
) {
  const setOption = async (configId: string, value: string) => {
    noteConfigOptions(
      setup,
      await rpc.request('session/set_config_option', { sessionId, configId, value })
    );
  };
  const model = modelToSet(input.modelId, modelsFromSessionResult(setup));
  if (model && (!setup.modelBound || model !== configValue(setup.configOptions, 'model'))) {
    await setOption('model', model);
    setup.modelBound = true;
  }
  const thinking = nearestThinking(input.thinkingLevel, thinkingValues(setup.configOptions));
  if (thinking && thinking !== configValue(setup.configOptions, 'thought_level')) {
    await setOption('thought_level', thinking);
  }
  const mode: AgySessionMode = sessionModeFor(
    input.planMode,
    input.approvalMode,
    availableModeIds(setup)
  );
  const current = configValue(setup.configOptions, 'mode') ?? setup.currentModeId ?? 'default';
  if (current === mode) return;
  try {
    noteConfigOptions(setup, await rpc.request('session/set_mode', { sessionId, modeId: mode }));
    setup.currentModeId = mode;
  } catch (error) {
    if (error instanceof AgyRpcError && error.code === -32601) {
      try {
        await setOption('mode', mode);
        setup.currentModeId = mode;
        return;
      } catch (innerError) {
        if (mode === 'auto' || mode === 'accept-edits') return;
        throw innerError;
      }
    }
    // 某些企业环境或无沙箱主机可能拒绝切换到 auto / accept-edits：回落保持当前模式，由 Enso 审批兜底
    if (mode === 'auto' || mode === 'accept-edits') return;
    throw error;
  }
}

function enrichErrorMessage(base: string, stderr: string): string {
  const tail = stderr.trim().slice(-600);
  if (!tail || base.includes(tail)) return base;
  return `${base} (${tail})`;
}

function attachStderrToError(error: unknown, stderr: string): unknown {
  if (error instanceof AgyRpcError && isSignedOutError(error.code, error.message)) {
    return error;
  }
  const tail = stderr.trim().slice(-600);
  if (!tail) return error;
  if (error instanceof AgyRpcError) {
    if (error.message.includes(tail)) return error;
    return new AgyRpcError(error.code, `${error.message} (${tail})`, error.data);
  }
  if (error instanceof Error) {
    if (error.message.includes(tail)) return error;
    const next = new Error(`${error.message} (${tail})`);
    next.name = error.name;
    return next;
  }
  return new Error(enrichErrorMessage(String(error), tail));
}

function startupTimeoutError(error: unknown, timeoutMs: number): unknown {
  if (error instanceof Error && error.name === 'TimeoutError') {
    const seconds = Math.round(timeoutMs / 100) / 10;
    return new Error(
      `agy session startup timed out after ${seconds}s: initialize/session/new got no response`
    );
  }
  return error;
}

function instructionFlags(
  input: AgyTurnInput,
  sentMode: AgyInteractionMode | undefined,
  sentRuntime: string | undefined,
  sentAppend: string | undefined
) {
  const mode: AgyInteractionMode = input.planMode ? 'plan' : 'default';
  const runtime = runtimeInfoText(input.modelLabel);
  const append = input.systemAppend?.trim() ?? '';
  // 能 append 的 agy 在 session 级就有了；没给过或中途变了（预设、插件尾段），随下一轮指令发一次
  const includeAppend = append !== '' && append !== sentAppend;
  return {
    mode,
    runtime,
    append,
    includeAppend,
    includeInstructions: sentMode !== mode || includeAppend,
    includeRuntimeInfo: sentRuntime !== runtime,
  };
}

function slashCommand(messages: readonly PromptMessage[]): boolean {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role !== 'user') continue;
    const text = typeof message.content === 'string' ? message.content : '';
    return text.trimStart().startsWith('/');
  }
  return false;
}

function readAllowed(params: unknown, roots: readonly string[], served: string[]) {
  const row = record(params);
  const target = typeof row?.path === 'string' ? row.path : '';
  if (!fsReadAllowed(target, roots)) throw new AgyRpcError(-32602, 'path not allowed');
  const line = typeof row?.line === 'number' ? row.line : undefined;
  const limit = typeof row?.limit === 'number' ? row.limit : undefined;
  const content = sliceText(readFileSync(target, 'utf8'), line, limit);
  served.push(target);
  return { content };
}

function sliceText(text: string, line: number | undefined, limit: number | undefined): string {
  if (line === undefined && limit === undefined) return text;
  const lines = text.split('\n');
  const start = Math.max(0, (line ?? 1) - 1);
  const end = limit === undefined ? lines.length : start + limit;
  return lines.slice(start, end).join('\n');
}

async function answerPermission(
  params: unknown,
  active: Sink | undefined,
  ensoTools: readonly string[],
  sessionAllowed: Set<string>,
  readRoots?: readonly string[]
) {
  const request = parsePermissionRequest(params);
  if (!request || !active) return wire({ outcome: 'cancelled' });
  const decided = decidePermission({
    approvalMode: active.approvalMode,
    request,
    workspaceRoot: active.workspaceRoot,
    readRoots,
    ensoTools,
    sessionAllowed,
  });
  if (decided.kind === 'selected') return wire({ outcome: 'selected', optionId: decided.optionId });
  const signal = active.signal ?? new AbortController().signal;
  const decision = await active.ask(request, signal);
  const outcome = permissionOutcome(decision, request.options);
  if (decision === 'allowSession' && outcome.outcome === 'selected') {
    const scope = sessionPermissionKey(request, active.workspaceRoot);
    if (scope) sessionAllowed.add(scope);
  }
  return wire(outcome);
}

function wire(response: PermissionResponse) {
  if (response.outcome === 'cancelled') return { outcome: { outcome: 'cancelled' } };
  return { outcome: { outcome: 'selected', optionId: response.optionId } };
}

function emptyTurn(
  sessionId: string,
  stopReason: PiStopReason,
  state: TranslatorState = emptyTranslatorState()
): AgyTurnResult {
  return {
    stopReason,
    text: state.text,
    thinking: state.thinking,
    tools: state.tools,
    sessionId,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
  };
}

function resolveWorkspaceRoot(root: string): string {
  try {
    return realpathSync(root);
  } catch {
    return root;
  }
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
