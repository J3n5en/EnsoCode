import type { ApprovalReviewRecord } from '@shared/approvalReviewRecord';
import { normalizeArtifactRelPath, resolveUrlArtifactPath } from '@shared/artifacts';
import type { ExitKind } from '@shared/exitInterrupt';
import type { PluginArtifactInfo } from '@shared/extensionPlugins/protocol';
import { liveActivityFoldDelayMs } from '@shared/liveActivityFoldDelay';
import { IMAGE_EXTENSIONS, mediaExtension } from '@shared/localImage';
import { memoryWriteDiffId } from '@shared/memory/trust';
import { type MaskReport, mergeMaskReports } from '@shared/privacyMask/report';
import { firstProgram, isReadOnlyCommand } from '@shared/readOnlyCommand';
import {
  type InjectedReminder,
  parseReminderInjection,
  type ReminderInjection,
  reminderInjectionKey,
} from '@shared/reminders';
import type { RtkToolStats } from '@shared/rtk';
import {
  isNoOutputUpdateTurn,
  isPureSessionUpdate,
  isSilentMarker,
  SILENCE_TURN_TOOL,
} from '@shared/secretary/silence';
import { unwrapUntrustedForDisplay } from '@shared/secretary/transcript';
import { splitSkillBlocks } from '@shared/skillCommands';
import { nestedToolCallParent } from '@shared/toolCallId';
import { leadingTaskWrapUp, TASK_WRAP_UP_TAG, withoutTaskWrapUp } from '@shared/turnNotes';
import type {
  AgentSessionCustomEntry,
  ApprovalRequestInfo,
  PriorGenerationEntry,
  ProjectedCodemodeCall,
  ProjectedMessage,
  ShellFailure,
  TodoItem,
  TurnPerf,
} from '@shared/types/agent';
import type { DcgWarning } from '@shared/types/dcg';
import type { ProjectedApplyPatchOutcome, ProjectedFileChange } from '@shared/types/fileChanges';
import { unwrapMcpProxyCall } from '@/lib/mcpToolName';
import { mergeRuns, usesToolCard } from '@/lib/toolCards';
import { type ToolImage, toolImageOf } from '@/lib/toolImage';
import type { TurnCollapseOverride } from '@/stores/turnCollapse';
import { isTurnInput } from './conversationRewind';
import type { TimelineMessage } from './reducer';

/** edit 工具的单个替换块（pi edit 工具参数 edits[] 的元素） */
export interface EditBlock {
  oldText: string;
  newText: string;
  /** 文本被投影截断，只能当预览，不能逆推会话基线 */
  truncated?: true;
}

export type TimelineItem = (
  | {
      kind: 'user';
      key: string;
      text: string;
      images: ToolImage[];
      timestamp?: number;
      turnDurationMs?: number;
      deliveryState?: 'pending' | 'rejected' | 'stuck';
      collapsed?: boolean;
      canCollapse?: boolean;
      /**
       * 折叠态的身份：用已落盘 user entry 的 entryId。
       * 行 key 是位置性的（老代轮次随上滑翻页重新编号），折叠态不能按下标记。
       */
      turnId?: string;
      /** 本轮首个 assistant 回复的模型与时间，供回复身份头显示 */
      replyModel?: string;
      replyAt?: number;
      /** 本轮各次请求的脱敏报告合计 */
      replyPrivacyMask?: MaskReport;
      /** 正文前那段收尾清单是宿主在收尾提醒后搭上的，按系统卡片显示 */
      hostTaskWrapUp?: true;
      /** 纯净模式：该轮落在阈值外，由纯裁剪接管（不可再被自动折叠收成折叠条） */
      pureManaged?: true;
      /** 纯净模式：该轮被裁掉过程行，只保留问题、结论、交付物与待交互行 */
      pureTrimmed?: true;
      /** 纯净模式：该轮在阈值外但被显式展开，完整保留并跳过自动折叠 */
      pureExpanded?: true;
      /** 纯净模式：跳转临时展开（不持久化，不参与显式展开判定） */
      pureJumpExpanded?: true;
    }
  | {
      kind: 'text';
      key: string;
      text: string;
      streaming: boolean;
      timestamp?: number;
      perf?: TurnPerf;
      /** 本轮已结束的最后一条正文：可从这里开平行会话 */
      turnEnd?: boolean;
      /** 本轮完结时的整轮活跃用时（毫秒） */
      turnDurationMs?: number;
    }
  | {
      kind: 'thinking';
      key: string;
      text: string;
      streaming: boolean;
      /** 思考耗时（结束后显示）；无打点为 null */
      durationMs: number | null;
      /** 思考起点（流式计时用）；无打点则缺省 */
      startedAt?: number;
    }
  | {
      kind: 'tool';
      key: string;
      /**
       * 这次工具调用的 id，用户在这一行上做的选择（如收起带图行）按它记。
       * 行 key 是位置性的（老代随上滑翻页重新编号），不能当身份。
       */
      toolCallId?: string;
      name: string;
      summary: string;
      output: string | null;
      state: 'running' | 'reviewing' | 'ok' | 'error';
      /** read 到图片时的绝对路径，展开后按原文件渲染（含 svg / 动图）；其它缺省 */
      imagePath?: string;
      /** 工具结果里的图片块（原对象引用，展开时才解码）；read 走 imagePath、生成图走 generatedImages，均缺省 */
      image?: ToolImage;
      /** 生成图片是回复产物，独立于折叠的工具详情展示。 */
      generatedImages?: string[];
      /** edit 工具的替换块，用于渲染 diff；非 edit 为 null */
      edits: EditBlock[] | null;
      /** write 工具写入的文件内容,展开即可查看;非 write 为 null */
      writeContent: string | null;
      /** apply_patch 实际落盘的多文件操作；失败结果也可能非空 */
      fileChanges?: ProjectedFileChange[] | null;
      /** todo 工具的清单快照；非 todo 为 null */
      todos: TodoItem[] | null;
      /** 工具执行耗时（完成后显示）；未知为 null */
      durationMs: number | null;
      /** 真正开始执行的 wall clock；null = 已跟踪但未开跑；缺省 = 这条链路不打点 */
      startedAt?: number | null;
      /** subagent 工具的执行元数据（模型/token/步数）；非 subagent 为 null */
      agentMeta: { modelId?: string; outputTokens?: number; steps?: number } | null;
      /** exec / 隔离沙箱的 JS 源码；其它工具缺省 */
      source?: string | null;
      /** 嵌套审批未决数（codemode 脚本内 write 等） */
      nestedPending?: number;
      /** exec / codemode 沙箱卡片：结果、嵌套调用摘要；其它工具缺省 */
      sandbox?: SandboxView | null;
      /** RTK 对本次工具调用的真实处理结果；无元数据时缺省 */
      rtk?: RtkToolStats;
      /** 托管代审判定（放行或拒绝）；非托管缺省 */
      approvalReview?: ApprovalReviewRecord;
      /** 运行中的 bash/powershell 调用 id（转后台用），或阻塞等待的调用 id（不等了）；其它缺省 */
      callId?: string;
      /** 运行中的阻塞等待（子代理 wait / wait:true、task_output 带时限）：可「不等了」；其它缺省 */
      waiting?: 'subagent' | 'task';
      /** 前台命令被移交为后台任务时的任务 id；其它缺省 */
      backgroundTaskId?: string;
      /** bash / powershell 结果的结构化失败分类；其它缺省 */
      shellFailure?: ShellFailure;
      /** dcg warn 档命中（不拦，只提示）；其它缺省 */
      dcgWarning?: DcgWarning;
      /** submit_plan 提交的计划；其它工具缺省 */
      plan?: { title: string; text: string } | null;
      /** artifact 工具产出卡片（create / update / patch / url / restore_version） */
      artifactCard?: {
        action: string;
        path: string;
        title?: string;
        summary?: string;
      } | null;
      /** 联系主 agent / 队员、子代理 send 发出的正文，或子代理 spawn 交代的任务；其它工具缺省 */
      sentMessage?: string;
      /** memory_capture 记下的正文（写入回执不带正文）；其它工具缺省 */
      memoryContent?: string;
      /** ask_user 当时的问题、选项与用户的回答；其它工具缺省 */
      ask?: AskUserView;
      /** 子代理按 runId / agentId 指代目标的操作（summary 为 spawn 时起的标题）；其它缺省 */
      subagentOp?: SubagentOp;
      /** wait / list 行：agentId → spawn 时起的名字，展开后逐个标注；其它缺省 */
      subagentTitles?: Record<string, string>;
      /** 插件工具写出的产出文件；其它缺省 */
      pluginArtifacts?: PluginArtifactInfo[];
      /** 本行是工具批次首个调用且已生成一句话标签时的标签；其它缺省 */
      batchLabel?: string;
      /** 卡片渲染用的原始参数；其它工具缺省 */
      args?: unknown;
      /** 连续同名卡片调用并进来的后续几次；首条就是本行 */
      cardPeers?: {
        key: string;
        args: unknown;
        output: string | null;
        state: 'running' | 'reviewing' | 'ok' | 'error';
        image?: ToolImage;
      }[];
    }
  | {
      kind: 'tool-group';
      key: string;
      expanded: boolean;
      /** 组内工具数（不含 edit——它平铺在组外） */
      count: number;
      stats: ToolGroupStats;
      /** compact 模式下组外仍有 running 的只读行：组头显示 Exploring */
      exploring: boolean;
      /** 这一轮还在跑、尾段已折进过程组：组头继续呼吸；结束后或缺省 */
      live?: boolean;
      /** 工作过程摘要。即时折叠时另列失败数，展开可查看每次调用的原始结果。 */
      activity?: { thinking: number; workedMs: number; failed?: number };
      /** 成对的 explore_mark → explore_fold 探索组：组头展开只给目标与结果，steps 时才平铺过程；其它组缺省 */
      explore?: { goal: string; report: string; steps: boolean };
      /** 组内工具批次的一句话标签（按出现顺序去重拼接）；没有标签时缺省 */
      summary?: string;
      /** 静默的系统回传：组头用这句，而不是「已工作」 */
      notice?: 'patrol' | 'seen';
      /** 组内原始行（tool + 夹在其间的 thinking），展开时平铺为顶层行 */
      children: TimelineItem[];
    }
  | { kind: 'error'; key: string; text: string }
  /** 一轮末尾的记忆卡片：本轮成功写入的变更 id，没写的轮次没有这一行 */
  | { kind: 'memory-receipt'; key: string; diffIds: string[] }
  /** pi 的 compaction 摘要：之前的历史已被压缩出 LLM 上下文，渲染为分隔行 */
  | {
      kind: 'compaction';
      key: string;
      summary: string;
      tokensBefore: number | null;
      /** 只有最近一次压缩才有：压缩刚结束时的估算用量 */
      tokensAfter?: number;
      verified?: boolean;
      memory?: boolean;
    }
  /** 压缩进行中 / 排队：钉在时间线底部，不依赖占用面板 */
  | { kind: 'compaction-progress'; key: string; state: 'queued' | 'running' }
  /** 摘要不在末尾时，底部再钉一条可展开提示 */
  | {
      kind: 'compaction-notice';
      key: string;
      summary: string;
      tokensBefore: number | null;
      tokensAfter?: number;
      verified?: boolean;
      memory?: boolean;
    }
  /** 后台任务完成的合成注入消息（<background-task-update>），渲染为系统通知行 */
  | { kind: 'task-note'; key: string; summary: string; detail: string }
  /** 应用退出打断的一轮：系统提示，说明原因并引导重试（不是模型错误） */
  | {
      kind: 'interrupted';
      key: string;
      /** 应用关闭时刻 */
      at: number;
      exitKind: ExitKind;
      /** 中断时没有结果的工具调用名 */
      unfinishedTools: readonly string[];
    }
  /** 不进入 LLM context 的 parent/child SessionManager custom entry。 */
  | { kind: 'session-custom'; key: string; entry: AgentSessionCustomEntry }
  /** 带字分隔线（委派子会话的「第 N 次执行」） */
  | { kind: 'divider'; key: string; text: string }
  /** 上下文分代分隔线：标明此行之下开启了新一代上下文 */
  | { kind: 'generation'; key: string; at: number }
  /** 插件经 session.inject 写入的消息；必须标明来源 */
  | { kind: 'plugin-message'; key: string; text: string; pluginId: string; pluginName: string }
  /** 应用重启时写到一半被中止、新进程已在下方接着写的回复：收成一行，展开看原文 */
  | {
      kind: 'resumed-reply';
      key: string;
      thinking: string;
      text: string;
      tools: { name: string; summary: string }[];
      expanded: boolean;
    }
  /**
   * 同一个提醒连续触发的历史轮次：默认一行（label · 触发时间 · 次数），
   * 点开才逐次平铺注入原文与那一轮的回复。最新一轮不折，与自动折叠轮次的约定一致。
   */
  | {
      kind: 'reminder-turns';
      key: string;
      label?: string;
      expanded: boolean;
      /** 每次触发：原用户行 key（回退/复制用）、触发时间、整轮用时、注入原文、这一轮的回复行 */
      turns: {
        key: string;
        turnId?: string;
        messageIndex?: number;
        at?: number;
        durationMs?: number;
        text: string;
        rows: TimelineItem[];
      }[];
    }
  /** 聚合行展开后的一次触发：触发时间、整轮用时、完整注入原文，下面跟这一轮的回复行 */
  | {
      kind: 'reminder-turn';
      /** 就是那一轮的原始行 key：导航条与搜索都按消息行 key 定位，展开后要落回同一行 */
      key: string;
      messageIndex?: number;
      at?: number;
      durationMs?: number;
      text: string;
    }
  /** 插件投递被 turn_discard 丢弃的一轮：收成一行，展开看投递原文 */
  | {
      kind: 'discarded-turn';
      key: string;
      reason: string;
      pluginId: string;
      pluginName: string;
      messages: string[];
      /** 丢弃前用过的只读工具 */
      tools: { name: string; summary: string }[];
      expanded: boolean;
    }
) & {
  /** 消息在 messages 数组中的绝对下标；行 key 稳定后回退/分叉/锚点仍按它定位 */
  messageIndex?: number;
};

export function formatApplyPatchOutcome(outcome: ProjectedApplyPatchOutcome): string {
  const list = (label: string, paths: string[]): string =>
    `${label}:\n${paths.length > 0 ? paths.map((path) => `- ${path}`).join('\n') : '(none)'}`;
  return [
    `Patch ${outcome.status}.`,
    list('Applied', outcome.applied),
    list('Failed paths', outcome.failed),
    ...(outcome.error ? [`Error: ${outcome.error}`] : []),
    list('Unattempted', outcome.unattempted),
    list('Uncertain', outcome.uncertain),
    ...(outcome.status === 'success' ? [] : ['Re-read failed or uncertain paths before retrying.']),
    ...(outcome.input ? [`Input:\n${outcome.input}`] : []),
  ].join('\n');
}

export function shouldAutoExpandAppliedFileChanges(
  item: TimelineItem,
  previouslyHadFileChanges: boolean
): boolean {
  return (
    !previouslyHadFileChanges &&
    item.kind === 'tool' &&
    item.name === 'apply_patch' &&
    Boolean(item.fileChanges?.length)
  );
}

/** 推理行是否展开：手动点击优先；否则仅在开启自动展开且仍在流式时展开 */
export function thinkingRowExpanded(
  userToggled: boolean | null,
  streaming: boolean,
  expandLiveReasoning: boolean
): boolean {
  if (userToggled !== null) return userToggled;
  return expandLiveReasoning && streaming;
}

export function shouldShowToolOutputAfterFileChanges(item: TimelineItem): boolean {
  return (
    item.kind === 'tool' &&
    item.name === 'apply_patch' &&
    Boolean(item.fileChanges?.length) &&
    Boolean(item.output)
  );
}

export interface ToolGroupStats {
  commands: number;
  reads: number;
  searches: number;
  others: number;
}

/** 从工具参数里挑一个最能说明「对什么操作」的字段做摘要 */
const SUMMARY_KEYS = [
  'path',
  'file_path',
  'command',
  'pattern',
  'query',
  'url',
  'description',
  'summary',
  'reason',
  'goal',
];

const PATH_SUMMARY_KEYS = new Set(['path', 'file_path']);
const HASHLINE_HEADER = /^\[(.+)#([0-9A-Fa-f]{4})\]$/;
const PATCH_FILE_HEADER = /^\*\*\* (?:(?:Add|Delete|Update) File|Move to): (.+)$/;

/** Windows 盘符根路径还原成 POSIX，便于远程 SSH 工具路径和项目 cwd 对齐 */
function posixifyPath(value: string): string {
  const normalized = value.replaceAll('\\', '/');
  const drive = /^[A-Za-z]:(\/.*)?$/.exec(normalized);
  if (drive) return drive[1] && drive[1].length > 0 ? drive[1] : '/';
  return normalized;
}

/** 项目内绝对路径收成相对路径；前缀碰巧相同的目录不误切 */
export function toProjectRelativePath(value: string, cwd?: string): string {
  if (!cwd) return value;
  const root = posixifyPath(cwd).replace(/\/+$/, '');
  const posixValue = posixifyPath(value);
  if (!root) return posixValue;
  if (posixValue === root) return '.';
  const prefix = root.endsWith('/') ? root : `${root}/`;
  if (posixValue.startsWith(prefix)) return posixValue.slice(prefix.length);
  return posixValue === value ? value : posixValue;
}

const IMAGE_EXTENSION_SET = new Set<string>(IMAGE_EXTENSIONS);

function isAbsolutePath(value: string): boolean {
  return value.startsWith('/') || /^[A-Za-z]:[\\/]/.test(value);
}

/**
 * read 的目标若是图片，返回可交给 local-image:// 的绝对路径。
 * 用原文件而不是工具结果里的文本/缩放后的附件，svg 和动图才能原样播放。
 * 相对路径没有 cwd 时无法定位，返回 null。
 */
export function readImagePreviewPath(args: unknown, cwd?: string): string | null {
  if (!args || typeof args !== 'object') return null;
  const record = args as Record<string, unknown>;
  let raw = '';
  for (const key of ['path', 'file_path'] as const) {
    const value = record[key];
    if (typeof value === 'string' && value) {
      raw = value;
      break;
    }
  }
  if (!raw) return null;
  if (!IMAGE_EXTENSION_SET.has(mediaExtension(raw))) return null;
  // UNC 会让主进程去连网络共享，不拿来做预览
  if (raw.startsWith('\\\\') || raw.startsWith('//')) return null;
  if (isAbsolutePath(raw)) return raw;
  if (!cwd) return null;
  const sep = cwd.includes('\\') && !cwd.includes('/') ? '\\' : '/';
  return `${cwd.replace(/[\\/]+$/, '')}${sep}${raw.replace(/^[\\/]+/, '')}`;
}

function hashlinePathFromInput(input: unknown): string | undefined {
  if (typeof input !== 'string') return undefined;
  for (const line of input.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    return HASHLINE_HEADER.exec(trimmed)?.[1];
  }
  return undefined;
}

/** apply_patch 尚无落盘结果时从补丁头取目标文件（move 计入新路径，与落盘结果口径一致） */
function patchPathsFromArgs(args: unknown): string[] | null {
  if (!args || typeof args !== 'object') return null;
  const input = (args as Record<string, unknown>).input;
  if (typeof input !== 'string') return null;
  const paths = new Set<string>();
  for (const line of input.split('\n')) {
    const path = PATCH_FILE_HEADER.exec(line.trim())?.[1];
    if (path) paths.add(path);
  }
  return [...paths];
}

function summarizeArgs(args: unknown, cwd?: string): string {
  if (!args || typeof args !== 'object') return '';
  const record = args as Record<string, unknown>;
  for (const key of SUMMARY_KEYS) {
    const value = record[key];
    if (typeof value === 'string' && value) {
      return PATH_SUMMARY_KEYS.has(key) ? toProjectRelativePath(value, cwd) : value;
    }
  }
  const hashlinePath = hashlinePathFromInput(record.input);
  if (hashlinePath) return toProjectRelativePath(hashlinePath, cwd);
  const json = JSON.stringify(record);
  return json === '{}' ? '' : json.slice(0, 80);
}

/** 时间线顶部：翻页在途 / 已到第 0 条 / 不占文案 */
export type HistoryPageChrome = 'none' | 'loading' | 'start' | 'more';

/** 到头提示只给「曾经有更早、现已翻完」的会话；刚开场 / 一页就完的短会话不显示 */
export function historyPageChrome(
  hasItems: boolean,
  loading: boolean,
  hasOlder: boolean | undefined,
  everHadOlder = false,
  offerLoadMore = false
): HistoryPageChrome {
  if (!hasItems) return 'none';
  if (loading) return 'loading';
  if (hasOlder && offerLoadMore) return 'more';
  if (hasOlder === false && everHadOlder) return 'start';
  return 'none';
}

/**
 * 非虚拟化时间线（PWA）：探索组收拢后内容往往撑不满一屏，
 * 用户滚不到顶。撑不满时只展示可点的加载入口，避免一进会话就拉一整页历史。
 */
export function shouldPrefetchOlderHistory(
  hasOlder: boolean,
  loading: boolean,
  scrollHeight: number,
  clientHeight: number,
  slack = 80
): boolean {
  return hasOlder && !loading && scrollHeight <= clientHeight + slack;
}

export function execSourceFromArgs(args: unknown): string | null {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return null;
  const record = args as Record<string, unknown>;
  const code = [record.code, record.command].find(
    (value) => typeof value === 'string' && value.trim()
  );
  return typeof code === 'string' ? code : null;
}

export function summarizeExecSource(code: string): string {
  const line =
    code
      .split('\n')
      .map((part) => part.trim())
      .find(Boolean) ?? '';
  return line.length > 72 ? `${line.slice(0, 72)}…` : line;
}

export interface SandboxCallView {
  name: string;
  ok: boolean;
  error?: string;
  summary?: string;
}

export interface SandboxView {
  status: 'completed' | 'failed';
  value?: unknown;
  error?: string;
  /** codemode 的 console.* 输出，已去掉 <console_output> 标签 */
  console?: string;
  calls: SandboxCallView[];
}

export function summarizeSandboxCalls(calls: SandboxCallView[]): string {
  const counts = new Map<string, number>();
  for (const call of calls) counts.set(call.name, (counts.get(call.name) ?? 0) + 1);
  return [...counts].map(([name, count]) => `${name} ×${count}`).join(' ');
}

/** exec（历史）与 codemode 共用沙箱卡片 */
export const isSandboxTool = (name: string): boolean => name === 'exec' || name === 'codemode';

const CODEMODE_HEADER = /^Script (?:completed|failed)\nWall time [^\n]*\nOutput:\n/;

export function stripCodemodeHeader(output: string | null): string | null {
  if (output === null) return null;
  return output.replace(CODEMODE_HEADER, '') || null;
}

const CONSOLE_BLOCK = /(?:^|\n)<console_output>\n([\s\S]*?)\n<\/console_output>(?:\n|$)/;

function splitConsoleOutput(text: string): { body: string; console?: string } {
  const match = CONSOLE_BLOCK.exec(text);
  if (!match) return { body: text };
  const before = text.slice(0, match.index);
  const after = text.slice(match.index + match[0].length);
  return { body: [before, after].filter(Boolean).join('\n'), console: match[1] };
}

export function codemodeView(
  body: string | null,
  isError: boolean,
  calls: readonly SandboxCallView[] | null
): SandboxView {
  const { body: text, console: logs } = splitConsoleOutput(body ?? '');
  const extra = logs === undefined ? {} : { console: logs };
  return isError
    ? { status: 'failed', error: text, ...extra, calls: [...(calls ?? [])] }
    : { status: 'completed', value: text, ...extra, calls: [...(calls ?? [])] };
}

export function parseSandboxOutput(output: string | null): SandboxView | null {
  if (!output?.trim()) return null;
  try {
    const parsed: unknown = JSON.parse(output);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const record = parsed as Record<string, unknown>;
    if (record.status !== 'completed' && record.status !== 'failed') return null;
    const calls = Array.isArray(record.calls)
      ? record.calls.flatMap((entry) => {
          if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return [];
          const call = entry as Record<string, unknown>;
          if (typeof call.name !== 'string' || !call.name) return [];
          return [
            {
              name: call.name,
              ok: call.ok === true,
              ...(typeof call.error === 'string' ? { error: call.error } : {}),
              ...(typeof call.summary === 'string' ? { summary: call.summary } : {}),
            },
          ];
        })
      : [];
    return {
      status: record.status,
      ...(record.status === 'failed' && typeof record.error === 'string'
        ? { error: record.error }
        : {}),
      ...(record.status === 'completed' ? { value: record.value } : {}),
      calls,
    };
  } catch {
    return null;
  }
}

/** write 工具参数里取出写入内容 */
export function extractSubmittedPlan(
  name: string,
  args: unknown
): { title: string; text: string } | null {
  if (name !== 'submit_plan' || !args || typeof args !== 'object') return null;
  const { title, plan } = args as Record<string, unknown>;
  return typeof title === 'string' && typeof plan === 'string' && plan.trim()
    ? { title: title.trim(), text: plan.trim() }
    : null;
}

/** 待审批计划对应的唯一时间线行：匹配最后一个提交的同内容 submit_plan 工具项 */
export function pendingPlanRowKey(
  items: readonly TimelineItem[],
  pending?: { title: string; text: string }
): string | null {
  if (!pending) return null;
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    if (
      item?.kind === 'tool' &&
      item.name === 'submit_plan' &&
      item.state !== 'error' &&
      item.plan?.title === pending.title &&
      item.plan.text === pending.text
    ) {
      return item.key;
    }
  }
  return null;
}

export function extractWriteContent(name: string, args: unknown): string | null {
  if (name !== 'write' || !args || typeof args !== 'object') return null;
  const content = (args as Record<string, unknown>).content;
  return typeof content === 'string' && content ? content : null;
}

/** 消息类工具的 [正文, 收件人]；子代理收件人只认本时间线 spawn 过的名字，查不到不显示 UUID */
const MESSAGE_PARTS = new Map<
  string,
  (args: Record<string, unknown>, agents: ReadonlyMap<string, string>) => unknown[]
>([
  ['message_main_agent', (args) => [args.message]],
  ['message_coworker', (args) => [args.text, args.to]],
  [
    'subagent',
    (args, agents) =>
      args.operation === 'send'
        ? [args.message, agents.get(String(args.agentId))]
        : args.operation === 'message'
          ? [args.text, agents.get(String(args.to))]
          : [],
  ],
]);
/** 投递成功回执只给模型看；失败回执与前面捎带的系统提醒不匹配，照常显示 */
const DELIVERY_RECEIPT =
  /(?:^|\n)\((?:delivered to |the main agent is blocked waiting )[^\n]*\)\s*$/;
/** 子代理 send 的纯投递回执；带 report（wait）等其它内容时整段保留 */
const SEND_RECEIPT_KEYS = new Set(['agentId', 'runId', 'delivery', 'status']);

function extractSentMessage(
  name: string,
  args: unknown,
  agents: ReadonlyMap<string, string>
): { text: string; summary: string } | null {
  const parts = MESSAGE_PARTS.get(name);
  if (!parts || !args || typeof args !== 'object') return null;
  const [body, to] = parts(args as Record<string, unknown>, agents);
  if (typeof body !== 'string' || !body.trim()) return null;
  const text = body.trim();
  return { text, summary: typeof to === 'string' && to.trim() ? `${to.trim()} · ${text}` : text };
}

/** 子代理 spawn 交代的任务；行头仍是 spawn 起的标题 */
function extractSpawnTask(name: string, args: unknown): string | null {
  if (name !== 'subagent' || !args || typeof args !== 'object') return null;
  const { operation, prompt } = args as Record<string, unknown>;
  return operation === 'spawn' && typeof prompt === 'string' && prompt.trim()
    ? prompt.trim()
    : null;
}

/** 子代理结果是末尾一段 JSON，前面可能被捎带的系统提醒顶开 */
export function splitTrailingJson(
  output: string | null | undefined
): { head: string; value: Record<string, unknown> } | null {
  if (!output) return null;
  const start = output.startsWith('{') ? 0 : output.lastIndexOf('\n{') + 1;
  try {
    const value: unknown = JSON.parse(output.slice(start));
    return value && typeof value === 'object' && !Array.isArray(value)
      ? { head: output.slice(0, start).trimEnd(), value: value as Record<string, unknown> }
      : null;
  } catch {
    return null;
  }
}

function stripDeliveryReceipt(output: string | null): string | null {
  const json = splitTrailingJson(output);
  const rest =
    json && Object.keys(json.value).every((key) => SEND_RECEIPT_KEYS.has(key))
      ? json.head
      : output?.replace(DELIVERY_RECEIPT, '');
  return rest?.trimEnd() || null;
}

/** 回执顶层带 agentId / runId 的操作；report / wait 的大段结果不在建时间线时解析 */
const RECEIPT_OPS = new Set<unknown>(['spawn', 'send', 'message', 'resume']);

/** spawn 回执里的 agentId → 派活时起的名字；回执里的 runId → agentId，供后续按 id 指代的行显示标题 */
function recordSubagent(
  agents: Map<string, string>,
  runs: Map<string, string>,
  args: unknown,
  output: string | undefined
): void {
  if (!args || typeof args !== 'object') return;
  const { operation, name, description } = args as Record<string, unknown>;
  if (!RECEIPT_OPS.has(operation)) return;
  const { agentId, runId } = splitTrailingJson(output)?.value ?? {};
  if (typeof agentId !== 'string') return;
  if (typeof runId === 'string') runs.set(runId, agentId);
  if (operation !== 'spawn') return;
  const label = [name, description].find((value) => typeof value === 'string' && value.trim());
  if (typeof label === 'string') agents.set(agentId, label.trim());
}

export type SubagentOp = 'report' | 'wait' | 'stop' | 'dismiss' | 'list' | 'resume';
const SUBAGENT_OPS = new Set<unknown>(['report', 'wait', 'stop', 'dismiss', 'list', 'resume']);

/** 会阻塞到对方结束的调用：子代理 wait、spawn / send 带 wait:true、task_output 带正时限 */
function blockingWaitKind(name: string, args: unknown): 'subagent' | 'task' | null {
  if (!args || typeof args !== 'object') return null;
  const record = args as Record<string, unknown>;
  if (name === 'task_output') {
    return typeof record.timeout_ms === 'number' && record.timeout_ms > 0 ? 'task' : null;
  }
  if (name !== 'subagent') return null;
  return record.operation === 'wait' ||
    ((record.operation === 'spawn' || record.operation === 'send') && record.wait === true)
    ? 'subagent'
    : null;
}

/**
 * 子代理行头：spawn 起了名字时带上名字（后续行的标题就是它）；
 * 按 runId / agentId 指代的操作带上动作，标题只认本时间线 spawn 过的名字，查不到留空也不显示 id
 */
function extractSubagentHeader(
  args: unknown,
  agents: ReadonlyMap<string, string>,
  runs: ReadonlyMap<string, string>
): { op?: SubagentOp; title: string; titles?: Record<string, string> } | null {
  if (!args || typeof args !== 'object') return null;
  const { operation, name, description, agentId, runId, runIds } = args as Record<string, unknown>;
  if (operation === 'spawn') {
    if (typeof name !== 'string' || !name.trim()) return null;
    const parts = [name, description].flatMap((part) =>
      typeof part === 'string' && part.trim() ? [part.trim()] : []
    );
    return { title: [...new Set(parts)].join(' · ') };
  }
  if (!SUBAGENT_OPS.has(operation)) return null;
  // list 结果只有 agentId，展开后按此前 spawn 过的名字逐个标注
  if (operation === 'list') {
    return agents.size > 0
      ? { op: 'list', title: '', titles: Object.fromEntries(agents) }
      : { op: 'list', title: '' };
  }
  const ids =
    operation === 'dismiss' || operation === 'resume'
      ? [agentId]
      : [runId, ...(Array.isArray(runIds) ? runIds : [])].map((id) =>
          typeof id === 'string' ? runs.get(id) : undefined
        );
  const titles: Record<string, string> = {};
  for (const id of ids) {
    if (typeof id !== 'string') continue;
    const title = agents.get(id);
    if (title) titles[id] = title;
  }
  const title = [...new Set(Object.values(titles))].join(', ');
  // wait 可能等多个 run，展开后要逐个标注是哪个子代理
  return operation === 'wait' && title
    ? { op: 'wait', title, titles }
    : { op: operation as SubagentOp, title };
}

/** memory_capture（v1）与 memory_write（v2）的标题与正文 */
function extractCapturedMemory(
  name: string,
  args: unknown
): { title: string; content?: string } | null {
  if ((name !== 'memory_capture' && name !== 'memory_write') || !args || typeof args !== 'object') {
    return null;
  }
  const { action, path: rawPath, title, content, body } = args as Record<string, unknown>;
  const relPath = typeof rawPath === 'string' ? rawPath.trim() : '';
  const heading = typeof title === 'string' ? title.trim() : '';

  if (name === 'memory_write' && action === 'delete') {
    return relPath ? { title: relPath } : null;
  }

  const rawText = typeof content === 'string' ? content : typeof body === 'string' ? body : '';
  const text = rawText.trim();
  if (!text) {
    return name === 'memory_write' && (heading || relPath) ? { title: heading || relPath } : null;
  }
  return { title: heading || relPath || text.split('\n', 1)[0].trim(), content: text };
}

export interface AskUserView {
  question: string;
  /** 当时展示的选项（ask_user 最多展示前 4 个）；自由问答为空 */
  options: string[];
  /** 用户的回答；等待中、已取消或超时失败为 null */
  answer: string | null;
  /** 超时无人回答，按 default_option 自动选择 */
  autoSelected: boolean;
}

/** 工具结果前捎带的系统提醒块（withSystemReminders 注入），不是回答的一部分 */
const LEADING_NOTICE = /^\s*<(system-reminder|background-task-update)>[\s\S]*?<\/\1>/;
const AUTO_SELECTED = / \(auto-selected: no response in time\)$/;

/** ask_user 的问题与选项取自参数，回答取自回执；回执里捎带的提醒留给调用方照常显示 */
function extractAsk(
  name: string,
  args: unknown,
  output: string | null,
  answered: boolean
): { ask: AskUserView; output: string | null } | null {
  if (name !== 'ask_user' || !args || typeof args !== 'object') return null;
  const { question, options } = args as Record<string, unknown>;
  if (typeof question !== 'string' || !question.trim()) return null;
  const shown = Array.isArray(options)
    ? options
        .slice(0, 4)
        .flatMap((option) => (typeof option === 'string' && option.trim() ? [option.trim()] : []))
    : [];
  const ask = { question: question.trim(), options: shown, answer: null, autoSelected: false };
  if (!answered || !output) return { ask, output };
  let rest = output;
  const notices: string[] = [];
  for (let block = LEADING_NOTICE.exec(rest); block; block = LEADING_NOTICE.exec(rest)) {
    notices.push(block[0].trim());
    rest = rest.slice(block[0].length);
  }
  const reply = rest.trim();
  const answer = reply.replace(AUTO_SELECTED, '');
  return {
    ask: { ...ask, answer: answer || null, autoSelected: answer !== reply },
    output: notices.join('\n\n') || null,
  };
}

/** edit 工具参数里取出替换块（保持同一数组引用，供 memo 做引用比较） */
export function extractEdits(name: string, args: unknown): EditBlock[] | null {
  if (name !== 'edit' || !args || typeof args !== 'object') return null;
  const record = args as Record<string, unknown>;
  // legacy 单块 {path, oldText, newText}（Hashline 松 schema 下模型常用）
  if (
    !('edits' in record) &&
    typeof record.oldText === 'string' &&
    typeof record.newText === 'string'
  ) {
    return singleBlock(record, record.oldText, record.newText);
  }
  let edits = record.edits;
  // 部分模型把 edits 数组双重编码成 JSON 字符串（worker 执行侧已归一化，渲染侧同样兜底）
  if (typeof edits === 'string') {
    try {
      edits = JSON.parse(edits);
    } catch {
      return null;
    }
  }
  if (!Array.isArray(edits) || edits.length === 0) return null;
  const ok = edits.every(
    (e) =>
      e &&
      typeof e === 'object' &&
      typeof (e as EditBlock).oldText === 'string' &&
      typeof (e as EditBlock).newText === 'string'
  );
  return ok ? (edits as EditBlock[]) : null;
}

/** Hashline edit 无 edits[] 时，用 toolResult 前后全文合成一块可渲 diff */
function extractHashlineDiff(
  name: string,
  editDiff: { oldText: string; newText: string; truncated?: true } | null | undefined
): EditBlock[] | null {
  if (name !== 'edit' || !editDiff) return null;
  if (typeof editDiff.oldText !== 'string' || typeof editDiff.newText !== 'string') return null;
  return singleBlock(editDiff, editDiff.oldText, editDiff.newText, editDiff.truncated);
}

/** 合成的单块按来源对象缓存，保持引用稳定供行 memo 比较 */
const singleBlockCache = new WeakMap<object, EditBlock[]>();
function singleBlock(key: object, oldText: string, newText: string, truncated?: true): EditBlock[] {
  let blocks = singleBlockCache.get(key);
  if (!blocks) {
    blocks = [{ oldText, newText, ...(truncated ? { truncated: true as const } : {}) }];
    singleBlockCache.set(key, blocks);
  }
  return blocks;
}

const partText = (message: ProjectedMessage): string =>
  message.content.map((part) => (part.type === 'text' ? part.text : '')).join('');

/** agent 的 withSourceReference 在工具结果文字末尾追加的引用标记：只给模型看，详情里不显示 */
const SOURCE_REFERENCE_TAIL =
  /(?:^|\n)<source_reference type="(?:file|web)" (?:path|url)="[^"\n]*" \/>(?:\n<source_reference type="(?:file|web)" (?:path|url)="[^"\n]*" \/>)*$/;

const toolResultText = (message: ProjectedMessage): string =>
  message.content
    .map((part) => (part.type === 'text' ? part.text.replace(SOURCE_REFERENCE_TAIL, '') : ''))
    .join('');

/** content 中最后一个「有内容」的 part（空白 text / unknown 不算）；全空返回 -1 */
function findLastActivePartIndex(content: ProjectedMessage['content']): number {
  for (let i = content.length - 1; i >= 0; i--) {
    const part = content[i];
    if (part.type === 'text' && part.text.trim()) return i;
    if (part.type === 'thinking' && part.text) return i;
    if (part.type === 'toolCall' || part.type === 'image') return i;
  }
  return -1;
}

/** 已完成 step 的模型活跃耗时；优先采用 pi 的整段请求 duration。 */
function completedStepRunMs(message: ProjectedMessage): number | undefined {
  const timing = message.timing;
  if (!timing?.completedMs) return undefined;
  return typeof message.duration === 'number' && message.duration > 0
    ? message.duration
    : Math.max(0, timing.completedMs - timing.stepStartMs);
}

/** 从该 step 的计时打点算 hover 操作条读数；打点不全则无对应字段。
 * turnActiveMs 仅在「多 step 轮次的末 step」传入，排除用户回答与审批等等待时间。 */
function perfFromTiming(message: ProjectedMessage, turnActiveMs?: number): TurnPerf | undefined {
  const timing = message.timing;
  const runMs = completedStepRunMs(message);
  if (!timing || runMs === undefined) return undefined;
  const { stepStartMs, firstTokenMs } = timing;
  const out = message.usage?.output ?? 0;
  const ttftMs =
    typeof message.ttft === 'number' && message.ttft > 0
      ? message.ttft
      : firstTokenMs !== undefined
        ? Math.max(0, firstTokenMs - stepStartMs)
        : undefined;
  return {
    runMs,
    ...(turnActiveMs !== undefined ? { turnMs: turnActiveMs } : {}),
    ...(ttftMs !== undefined ? { ttftMs } : {}),
    ...(out > 0 && runMs > 0 ? { tps: out / (runMs / 1000) } : {}),
  };
}

const THINKING_OPEN = '<thinking>';
const THINKING_CLOSE = '</thinking>';

/** Gemini 无签名思考会降级成 <thinking> 正文；拆成 thinking/text 片段，标签本身丢掉 */
function splitThinkingTaggedText(text: string): Array<{ kind: 'text' | 'thinking'; text: string }> {
  const pieces: Array<{ kind: 'text' | 'thinking'; text: string }> = [];
  const push = (kind: 'text' | 'thinking', raw: string): void => {
    const trimmed = raw.trim();
    if (trimmed) pieces.push({ kind, text: trimmed });
  };
  let i = 0;
  while (i < text.length) {
    const openAt = text.indexOf(THINKING_OPEN, i);
    if (openAt === -1) {
      push('text', text.slice(i));
      break;
    }
    if (openAt > i) push('text', text.slice(i, openAt));
    const contentStart = openAt + THINKING_OPEN.length;
    const closeAt = text.indexOf(THINKING_CLOSE, contentStart);
    if (closeAt === -1) {
      push('thinking', text.slice(contentStart));
      break;
    }
    push('thinking', text.slice(contentStart, closeAt));
    i = closeAt + THINKING_CLOSE.length;
  }
  return pieces;
}

/**
 * assistant 的最后一块内容是否仍处于流式中间态。
 * pi 流式消息的 stopReason 是 "pending"（非空）；provider 提前写 "stop" 时以 worker 计时为准：
 * live 消息从 message_start 起带 timing，message_end 才打上 completedMs，历史消息没有 timing。
 * 不能只看会话 running：压缩、收尾和刚发出新消息时，上一条回复早已写完。
 */
function isUnsettledAssistant(message: ProjectedMessage): boolean {
  const { stopReason, timing } = message;
  if (!stopReason || stopReason === 'pending') return true;
  return stopReason === 'stop' && timing !== undefined && timing.completedMs === undefined;
}

/**
 * 把消息投影聚合为渲染时间线：
 * - toolResult 不单独成行，折进对应 toolCall 条目（按 toolCallId 关联）
 * - assistant 的 text/thinking 各自成块，未完结（isLast 且会话 running）的块标 streaming
 * 纯函数，输入不被修改。
 */
function reviewingToolCallIds(
  pendingApprovals: readonly ApprovalRequestInfo[] | undefined
): Set<string> {
  const ids = new Set<string>();
  for (const request of pendingApprovals ?? []) {
    if (request.phase === 'reviewing' && request.toolCallId) {
      ids.add(request.toolCallId);
      const parent = nestedToolCallParent(request.toolCallId);
      if (parent) ids.add(parent);
    }
  }
  return ids;
}

function nestedPendingCount(
  toolCallId: string,
  pendingApprovals: readonly ApprovalRequestInfo[] | undefined
): number {
  return (pendingApprovals ?? []).filter(
    (request) => request.toolCallId && nestedToolCallParent(request.toolCallId) === toolCallId
  ).length;
}

/** 一条工具结果里成功写入记忆的变更 id；脚本里嵌套写的由 worker 随结果带出 */
function writtenMemoryDiffIds(message: ProjectedMessage): string[] {
  if (message.memoryDiffIds) return message.memoryDiffIds;
  if (message.toolName !== 'memory_write' || message.isError) return [];
  const diffId = memoryWriteDiffId(partText(message));
  return diffId ? [diffId] : [];
}

/** 运行中，末条权威消息是否已经收口本轮：刚发出的新消息还没落地时，上一轮不能退回「进行中」 */
function isTurnClosedBy(message: TimelineMessage | undefined): boolean {
  return (
    message?.role === 'assistant' &&
    !isUnsettledAssistant(message) &&
    message.stopReason !== 'toolUse' &&
    message.stopReason !== 'error'
  );
}

function buildMessageTimeline(
  messages: TimelineMessage[],
  running: boolean,
  cwd?: string,
  toolOutputs?: Record<string, string>,
  pendingApprovals?: readonly ApprovalRequestInfo[],
  toolStartedAt?: Record<string, number>,
  historyBaseIndex = 0,
  batchLabels?: ReadonlyMap<string, string>,
  secretarySession = false,
  /** 被判定为「退出导致」的模型错误原文：这是应用退出，不是模型出错，不渲染成红行 */
  suppressedError?: string,
  toolEnded?: Record<string, 'ok' | 'error'>,
  toolTodos?: Record<string, TodoItem[]>,
  toolFileChanges?: Record<string, ProjectedFileChange[]>
): TimelineItem[] {
  const reviewingIds = reviewingToolCallIds(pendingApprovals);
  const results = new Map<
    string,
    {
      output: string;
      isError: boolean;
      todos: TodoItem[] | null;
      durationMs: number | null;
      agentMeta: { modelId?: string; outputTokens?: number; steps?: number } | null;
      editDiff: { oldText: string; newText: string; truncated?: true } | null;
      fileChanges: ProjectedFileChange[] | null;
      applyPatchOutcome: ProjectedApplyPatchOutcome | null;
      codemodeCalls: ProjectedCodemodeCall[] | null;
      generatedImages?: string[];
      image?: ToolImage;
      rtk?: RtkToolStats;
      approvalReview?: ApprovalReviewRecord;
      backgroundTaskId?: string;
      shellFailure?: ShellFailure;
      dcgWarning?: DcgWarning;
      pluginArtifacts?: PluginArtifactInfo[];
    }
  >();
  for (const message of messages) {
    if (message.role === 'toolResult' && message.toolCallId) {
      results.set(message.toolCallId, {
        output: toolResultText(message),
        isError: message.isError === true,
        todos: message.todos ?? null,
        durationMs: message.toolDurationMs ?? null,
        agentMeta: message.subagentMeta ?? null,
        editDiff: message.editDiff ?? null,
        fileChanges: message.fileChanges ?? null,
        applyPatchOutcome: message.applyPatchOutcome ?? null,
        codemodeCalls: message.codemodeCalls ?? null,
        rtk: message.rtk,
        approvalReview: message.approvalReview,
        backgroundTaskId: message.backgroundTaskId,
        shellFailure: message.shellFailure,
        dcgWarning: message.dcgWarning,
        pluginArtifacts: message.pluginArtifacts,
        generatedImages: message.generatedImages,
        image: toolImageOf(message.content),
      });
    }
  }

  // 工具只可能在最后一轮运行：它所在的 assistant 消息之后只会紧跟 toolResult。
  // 更晚出现 user/assistant = 轮次已推进，缺结果只是 abort 残留或同步未齐（手机端
  // 分帧同步），不得标 running——否则 ToolRow 会把历史 diff 自动展开。
  let lastTurnIndex = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (!messages[i].optimistic && messages[i].role !== 'toolResult') {
      lastTurnIndex = i;
      break;
    }
  }
  const items: TimelineItem[] = [];
  const spawnedAgents = new Map<string, string>();
  const subagentRuns = new Map<string, string>();
  // 每条消息之后的首个轮次输入或 assistant（反向一次扫完）：用于判定「本轮末 step」；
  // toolResult、压缩摘要、隐藏 custom、system、乐观回显都不打断轮次
  const nextTurnRole: ('user' | 'assistant' | undefined)[] = new Array(messages.length);
  for (let i = messages.length - 1, seen: 'user' | 'assistant' | undefined; i >= 0; i--) {
    nextTurnRole[i] = seen;
    if (isTurnInput(messages[i])) seen = 'user';
    else if (messages[i].role === 'assistant' && !messages[i].optimistic) seen = 'assistant';
  }
  const lastUserMessageIndex = messages.findLastIndex((m) => m.role === 'user' && !m.optimistic);
  const lastMessageIndex = messages.findLastIndex((m) => !m.optimistic);
  // 整轮计时只累计模型请求与非交互工具的真实执行耗时；用户回答、审批、排队等空档不计。
  let turnActiveMs = 0;
  let turnSteps = 0;
  // 本轮回复头是否已认领：谁渲染出本轮第一条回复行，谁就是标签上的模型
  let replyHeadClaimed = false;
  let turnUserTimestamp: number | undefined;
  let turnHadAskUser = false;
  let currentTurnUserItem: Extract<TimelineItem, { kind: 'user' }> | undefined;
  const turnMemoryDiffIds = new Set<string>();
  let turnEndIndex = -1;
  const closeTurnMemory = () => {
    if (turnMemoryDiffIds.size === 0) return;
    items.push({
      kind: 'memory-receipt',
      key: `${turnEndIndex}-memory`,
      diffIds: [...turnMemoryDiffIds],
    });
    turnMemoryDiffIds.clear();
  };
  messages.forEach((message, messageIndex) => {
    const isLastMessage = messageIndex === lastMessageIndex;
    const absIndex = historyBaseIndex + messageIndex;
    if (isTurnInput(message)) closeTurnMemory();
    else if (message.role === 'assistant' || message.role === 'toolResult') turnEndIndex = absIndex;
    // 本地气泡不是 worker 的新轮次，不能截断前一轮的计时、流式和工具状态。
    if (message.role === 'user' && message.optimistic) {
      items.push({
        kind: 'user',
        key: `${absIndex}`,
        text: partText(message),
        images: message.content.filter((part) => part.type === 'image'),
        timestamp: message.timestamp,
        canCollapse: false,
        deliveryState: message.deliveryRejected
          ? message.rejectedReason === 'turn-stuck'
            ? 'stuck'
            : 'rejected'
          : 'pending',
      });
      return;
    }
    if (message.role === 'user') {
      turnUserTimestamp = message.timestamp;
      turnHadAskUser = false;
      turnActiveMs = 0;
      turnSteps = 0;
      replyHeadClaimed = false;
      const text = partText(message);
      const images = message.content.filter((part) => part.type === 'image');
      // 后台任务完成的合成注入：不按用户气泡渲染，转为系统通知行
      const noteMatch =
        /^<background-task-update>\n?([\s\S]*?)\n?<\/background-task-update>\s*$/.exec(text.trim());
      if (noteMatch && images.length === 0) {
        const detail = noteMatch[1].trim();
        items.push({
          kind: 'task-note',
          key: `${absIndex}`,
          summary: detail.split('\n', 1)[0] ?? detail,
          detail,
        });
        // 注入消息不是用户轮次：后续回复的耗时不能回写到上一条真实 user 消息
        currentTurnUserItem = undefined;
        return;
      }
      if (text || images.length > 0) {
        let next = messageIndex + 1;
        while (messages[next]?.role === 'system' || messages[next]?.optimistic) next++;
        const hasNextReply = next < messages.length && !isTurnInput(messages[next]);
        const isLastTurn = messageIndex === lastUserMessageIndex;
        const canCollapse = hasNextReply && !(running && isLastTurn);
        const userItem: Extract<TimelineItem, { kind: 'user' }> = {
          kind: 'user',
          key: `${absIndex}`,
          text,
          images,
          timestamp: message.timestamp,
          canCollapse,
          ...(message.entryId ? { turnId: message.entryId } : {}),
        };
        items.push(userItem);
        currentTurnUserItem = userItem;
      }
      return;
    }
    if (message.role === 'custom') {
      if (message.pluginSource) {
        // 插件投递开新一轮：之后回复的计时不能回写到上一条真实 user 消息
        turnUserTimestamp = message.timestamp;
        turnHadAskUser = false;
        turnActiveMs = 0;
        turnSteps = 0;
        replyHeadClaimed = false;
        currentTurnUserItem = undefined;
        items.push({
          kind: 'plugin-message',
          key: `${absIndex}`,
          text: unwrapUntrustedForDisplay(partText(message)),
          ...message.pluginSource,
        });
      }
      return;
    }
    if (message.role === 'compactionSummary') {
      items.push({
        kind: 'compaction',
        key: `${absIndex}`,
        summary: partText(message),
        tokensBefore: message.tokensBefore ?? null,
        ...(message.verified ? { verified: true } : {}),
        ...(message.memory ? { memory: true } : {}),
      });
      return;
    }
    if (message.role === 'toolResult') {
      for (const id of writtenMemoryDiffIds(message)) turnMemoryDiffIds.add(id);
      // ask_user 的执行期本质是等用户，不属于任务活跃用时；其余工具采用 worker 实测时长。
      if (message.toolName === 'ask_user') turnHadAskUser = true;
      if (
        turnSteps > 0 &&
        message.toolName !== 'ask_user' &&
        typeof message.toolDurationMs === 'number' &&
        Number.isFinite(message.toolDurationMs) &&
        message.toolDurationMs > 0
      ) {
        turnActiveMs += message.toolDurationMs;
      }
      return;
    }
    if (message.role !== 'assistant') return;

    // 本轮末 step（后面只剩 toolResult 或已到新一轮 user）且轮内有多个 step 时，正文读数附带活跃总耗时。
    turnSteps += 1;
    // 回复时间取本轮第一次请求的时间戳：重试换了模型也不改，标的是这一轮什么时候开始的。
    if (turnSteps === 1 && currentTurnUserItem && message.timestamp !== undefined) {
      currentTurnUserItem.replyAt = message.timestamp;
    }
    if (currentTurnUserItem && message.privacyMask) {
      currentTurnUserItem.replyPrivacyMask = mergeMaskReports(
        currentTurnUserItem.replyPrivacyMask,
        message.privacyMask
      );
    }
    const stepRunMs = completedStepRunMs(message);
    if (stepRunMs !== undefined) turnActiveMs += stepRunMs;
    const isLastStepOfTurn =
      nextTurnRole[messageIndex] === undefined || nextTurnRole[messageIndex] === 'user';
    const perfTurnActive = isLastStepOfTurn && turnSteps > 1 ? turnActiveMs : undefined;
    const isLatestTurn = nextTurnRole[messageIndex] === undefined;
    const turnSettled = !(isLatestTurn && (running || message.stopReason === 'pending'));
    let turnDurationMs: number | undefined;
    if (isLastStepOfTurn && turnSettled) {
      if (turnActiveMs > 0) {
        turnDurationMs = turnActiveMs;
      } else if (!turnHadAskUser) {
        // 缺 step 计时才用墙钟差；有 ask_user 时墙钟含等待，不能兜底
        const endTimestamp = message.timing?.completedMs ?? message.timestamp;
        if (
          typeof turnUserTimestamp === 'number' &&
          typeof endTimestamp === 'number' &&
          endTimestamp > turnUserTimestamp
        ) {
          turnDurationMs = endTimestamp - turnUserTimestamp;
        }
      }
      if (currentTurnUserItem && turnDurationMs !== undefined) {
        currentTurnUserItem.turnDurationMs = turnDurationMs;
      }
    }
    if (message.restartResumed) {
      items.push(resumedReplyItem(message, absIndex, cwd));
      return;
    }
    // 「流式中」= 最后一个有内容的 part：pi 流式时 thinking/text 后面常已跟着
    // 空占位 part，按「最后一个 part」判会把正在生成的块误判为已完结
    const replyRowsBefore = items.length;
    const lastActiveIndex = findLastActivePartIndex(message.content);
    let seenNonThinkingPart = false;
    message.content.forEach((part, partIndex) => {
      const key = `${absIndex}-${partIndex}`;
      const isStreamingPart = isLastMessage && partIndex === lastActiveIndex;
      const streaming = running && isStreamingPart && isUnsettledAssistant(message);
      switch (part.type) {
        case 'text': {
          // trim：纯空白正文（工具轮的空 text part）不产出——否则显示为幽灵空行
          if (!part.text.trim()) return;
          const pieces = splitThinkingTaggedText(part.text);
          if (pieces.length === 0) return;
          // 无标签：保持原文（含首尾空白），避免改已有 text 行形态
          if (pieces.length === 1 && pieces[0].kind === 'text') {
            seenNonThinkingPart = true;
            const isTurnEnd = isLastStepOfTurn && !streaming;
            items.push({
              kind: 'text',
              key,
              text: part.text,
              streaming,
              timestamp: message.timestamp,
              perf: perfFromTiming(message, perfTurnActive),
              ...(isTurnEnd
                ? {
                    turnEnd: true,
                    ...(turnDurationMs !== undefined ? { turnDurationMs } : {}),
                  }
                : {}),
            });
            return;
          }
          pieces.forEach((piece, i) => {
            const pieceKey = pieces.length === 1 ? key : `${key}-${i}`;
            const pieceStreaming = streaming && i === pieces.length - 1;
            if (piece.kind === 'thinking') {
              items.push({
                kind: 'thinking',
                key: pieceKey,
                text: piece.text,
                streaming: pieceStreaming,
                durationMs: null,
              });
              return;
            }
            seenNonThinkingPart = true;
            const isTurnEnd = isLastStepOfTurn && !pieceStreaming && i === pieces.length - 1;
            items.push({
              kind: 'text',
              key: pieceKey,
              text: piece.text,
              streaming: pieceStreaming,
              timestamp: message.timestamp,
              perf: perfFromTiming(message, perfTurnActive),
              ...(isTurnEnd
                ? {
                    turnEnd: true,
                    ...(turnDurationMs !== undefined ? { turnDurationMs } : {}),
                  }
                : {}),
            });
          });
          return;
        }
        case 'thinking':
          if (part.text) {
            // 思考耗时：step 起点到首个非 thinking 输出（无则到 step 完成）。
            // agy 轮内多步会暂存在同一条流式 assistant 里（thinking -> toolCall -> thinking -> ...），
            // message.timing 只对应首个前导思考段，后续思考段不复用首段耗时。
            const timing = seenNonThinkingPart ? undefined : message.timing;
            const end = timing?.thinkingEndMs ?? timing?.completedMs;
            items.push({
              kind: 'thinking',
              key,
              text: part.text,
              streaming,
              durationMs:
                timing && end !== undefined ? Math.max(0, end - timing.stepStartMs) : null,
              ...(timing ? { startedAt: timing.stepStartMs } : {}),
            });
          }
          return;
        case 'toolCall': {
          seenNonThinkingPart = true;
          const result = results.get(part.id);
          // 已收口但 toolResult 还没落地（agy / Cursor 轮末才落盘）：按收口结果显示，不再转圈
          const ended = result ? undefined : toolEnded?.[part.id];
          // 未完成时退而用执行中的输出快照（空串不算，否则行会变“可展开但空”）
          const partial = toolOutputs?.[part.id];
          const sandboxTool = isSandboxTool(part.name);
          const execSource = sandboxTool ? execSourceFromArgs(part.arguments) : null;
          const rawOutput = result
            ? result.applyPatchOutcome
              ? formatApplyPatchOutcome(result.applyPatchOutcome)
              : result.output
            : (partial ?? null) || null;
          const output = part.name === 'codemode' ? stripCodemodeHeader(rawOutput) : rawOutput;
          const sandboxView =
            part.name === 'exec'
              ? parseSandboxOutput(output)
              : part.name === 'codemode' && result
                ? codemodeView(output, result.isError, result.codemodeCalls)
                : null;
          const call = unwrapMcpProxyCall(part.name, part.arguments);
          if (part.name === 'subagent') {
            recordSubagent(spawnedAgents, subagentRuns, part.arguments, result?.output);
          }
          const subagent =
            part.name === 'subagent'
              ? extractSubagentHeader(part.arguments, spawnedAgents, subagentRuns)
              : null;
          const sent = extractSentMessage(part.name, part.arguments, spawnedAgents);
          const sentMessage = sent?.text ?? extractSpawnTask(part.name, part.arguments);
          const captured = extractCapturedMemory(part.name, part.arguments);
          const asked = extractAsk(
            part.name,
            part.arguments,
            output,
            Boolean(result && !result.isError)
          );
          const artifactCard = (() => {
            if (part.name !== 'artifact' || !part.arguments || typeof part.arguments !== 'object') {
              return null;
            }
            const a = part.arguments as Record<string, unknown>;
            const action = typeof a.action === 'string' ? a.action : '';
            if (
              action !== 'create' &&
              action !== 'update' &&
              action !== 'patch' &&
              action !== 'url' &&
              action !== 'restore_version'
            ) {
              return null;
            }
            if (a.userFacing === false) return null;
            const title =
              typeof a.title === 'string' && a.title.trim() ? a.title.trim() : undefined;
            const rawPath = typeof a.path === 'string' ? a.path.trim() : '';
            const candidate =
              action === 'url'
                ? resolveUrlArtifactPath(title ?? 'bookmark', rawPath || undefined)
                : rawPath;
            const rel = normalizeArtifactRelPath(candidate);
            if (!rel) return null;
            const summary =
              typeof a.summary === 'string' && a.summary.trim() ? a.summary.trim() : undefined;
            return {
              action,
              path: rel,
              ...(title ? { title } : {}),
              ...(summary ? { summary } : {}),
            };
          })();
          const fileChanges =
            part.name !== 'apply_patch'
              ? (result?.fileChanges ?? null)
              : result
                ? (result.fileChanges ?? null)
                : (toolFileChanges?.[part.id] ?? null);
          const patchPaths =
            part.name !== 'apply_patch'
              ? null
              : fileChanges?.length
                ? fileChanges.map((change) => change.path)
                : patchPathsFromArgs(part.arguments);
          const live = !result && !ended && running && messageIndex === lastTurnIndex;
          const liveCommand = live && (part.name === 'bash' || part.name === 'powershell');
          const waiting = live ? blockingWaitKind(part.name, part.arguments) : null;
          const imagePath =
            part.name === 'read' && !result?.isError
              ? readImagePreviewPath(part.arguments, cwd)
              : null;
          items.push({
            kind: 'tool',
            key,
            ...(part.id ? { toolCallId: part.id } : {}),
            name: call.name,
            ...(usesToolCard(call.name, secretarySession) ? { args: call.args ?? null } : {}),
            summary: execSource
              ? summarizeExecSource(execSource)
              : patchPaths
                ? patchPaths.length > 1
                  ? `${patchPaths.length} files`
                  : toProjectRelativePath(patchPaths[0] ?? '', cwd)
                : (sent?.summary ??
                  captured?.title ??
                  asked?.ask.question ??
                  subagent?.title ??
                  call.summary ??
                  summarizeArgs(call.args, cwd)),
            source: execSource,
            output: sent ? stripDeliveryReceipt(output) : asked ? asked.output : output,
            nestedPending: nestedPendingCount(part.id, pendingApprovals) || undefined,
            ...(imagePath ? { imagePath } : {}),
            ...(part.name !== 'read' &&
            !result?.generatedImages?.length &&
            result?.image &&
            !result.isError
              ? { image: result.image }
              : {}),
            ...(result?.generatedImages?.length ? { generatedImages: result.generatedImages } : {}),
            ...(sandboxTool ? { sandbox: sandboxView } : {}),
            state: result
              ? result.isError || sandboxView?.status === 'failed'
                ? 'error'
                : 'ok'
              : ended
                ? ended === 'error' || sandboxView?.status === 'failed'
                  ? 'error'
                  : 'ok'
                : running && messageIndex === lastTurnIndex
                  ? reviewingIds.has(part.id)
                    ? 'reviewing'
                    : 'running'
                  : running
                    ? 'ok'
                    : 'error',
            // 执行失败 = 文件没改，参数里的意图 diff 不能显示成已应用
            edits:
              result?.isError || ended === 'error'
                ? null
                : (extractEdits(part.name, part.arguments) ??
                  extractHashlineDiff(part.name, result?.editDiff)),
            writeContent: extractWriteContent(part.name, part.arguments),
            fileChanges,
            // toolResult 未落地时用收口事件带来的清单（agy 轮末才落盘）
            todos: result ? result.todos : (toolTodos?.[part.id] ?? null),
            durationMs: result?.durationMs ?? null,
            agentMeta: result?.agentMeta ?? null,
            ...(result?.rtk ? { rtk: result.rtk } : {}),
            ...(result?.approvalReview ? { approvalReview: result.approvalReview } : {}),
            ...(liveCommand || waiting ? { callId: part.id } : {}),
            ...(waiting ? { waiting } : {}),
            ...(result?.backgroundTaskId ? { backgroundTaskId: result.backgroundTaskId } : {}),
            ...(result?.shellFailure ? { shellFailure: result.shellFailure } : {}),
            ...(result?.dcgWarning ? { dcgWarning: result.dcgWarning } : {}),
            ...(part.name === 'submit_plan'
              ? { plan: extractSubmittedPlan(part.name, part.arguments) }
              : {}),
            ...(artifactCard ? { artifactCard } : {}),
            ...(sentMessage ? { sentMessage } : {}),
            ...(captured?.content ? { memoryContent: captured.content } : {}),
            ...(asked ? { ask: asked.ask } : {}),
            ...(subagent?.op ? { subagentOp: subagent.op } : {}),
            ...(subagent?.titles ? { subagentTitles: subagent.titles } : {}),
            ...(result?.pluginArtifacts ? { pluginArtifacts: result.pluginArtifacts } : {}),
            ...(batchLabels?.has(part.id) ? { batchLabel: batchLabels.get(part.id) } : {}),
            ...(result || !toolStartedAt ? {} : { startedAt: toolStartedAt[part.id] ?? null }),
          });
          return;
        }
        default:
          seenNonThinkingPart = true;
          return;
      }
    });
    // 回复头画在本轮第一条回复行上方，标签认产出那一行的请求。没产出任何回复行的请求
    // （失败 / 取消且没有内容）不占标签，否则换模型重试后标签会停在一个没人看见的模型上。
    if (items.length > replyRowsBefore && currentTurnUserItem && !replyHeadClaimed) {
      replyHeadClaimed = true;
      if (message.model) currentTurnUserItem.replyModel = message.model;
    }
    if (message.errorMessage) {
      // 瞬态错误不渲染：后面紧跟另一条 assistant = 已重试过（覆盖 resume 回放；重启续跑前可能插了 system）；
      // 末条且 running = 重试倒计时中（错误文本展示在 RetryBar 上，先渲染再删会抽搐）。
      // 只有真正的终态错误（非 running 的末次尝试）才落红。
      let next = messageIndex + 1;
      while (messages[next]?.role === 'system') next++;
      const retried = messages[next]?.role === 'assistant';
      const pendingRetry = running && messageIndex === messages.length - 1;
      const exitCaused = suppressedError !== undefined && message.errorMessage === suppressedError;
      if (!retried && !pendingRetry && !exitCaused) {
        items.push({ kind: 'error', key: `${absIndex}-err`, text: message.errorMessage });
      }
    }
  });
  if (!running || isTurnClosedBy(messages[turnEndIndex - historyBaseIndex])) closeTurnMemory();
  return items;
}

/** 被重启中止、已续跑的半截回复：折叠行只带原文，不进正文 / 工具卡片 / 错误行 */
function resumedReplyItem(
  message: ProjectedMessage,
  absIndex: number,
  cwd: string | undefined
): TimelineItem {
  const join = (type: 'text' | 'thinking') =>
    message.content
      .flatMap((part) => (part.type === type && part.text.trim() ? [part.text.trim()] : []))
      .join('\n\n');
  return {
    kind: 'resumed-reply',
    key: `${absIndex}-resumed`,
    thinking: join('thinking'),
    text: join('text'),
    tools: message.content.flatMap((part) =>
      part.type === 'toolCall'
        ? [{ name: part.name, summary: summarizeArgs(part.arguments, cwd) }]
        : []
    ),
    expanded: false,
  };
}

/**
 * 底部终态错误行的去重：turn-failed 的 error 与末条错误消息同文本时（503 等），
 * 时间线里已有带图标的错误项，不再重复渲染；spawn 失败等没有消息载体的错误照常显示。
 */
export function terminalErrorText(
  messages: readonly ProjectedMessage[],
  error: string | undefined
): string | undefined {
  if (!error) return undefined;
  const lastErrored = [...messages].reverse().find((message) => message.errorMessage);
  return lastErrored?.errorMessage === error ? undefined : error;
}

const customEntryTime = (entry: AgentSessionCustomEntry): number =>
  entry.kind === 'capability-receipt' ? entry.receipt.occurredAt : entry.at;

const WRAP_UP_OPEN = `<${TASK_WRAP_UP_TAG}>`;

function messageText(message: ProjectedMessage): string {
  return message.content
    .map((part) => (part.type === 'text' ? part.text : ''))
    .join('\n')
    .trim();
}

function carriesTaskWrapUp(text: string): boolean {
  if (!text.includes(WRAP_UP_OPEN)) return false;
  if (leadingTaskWrapUp(text)) return true;
  const skills = splitSkillBlocks(text);
  return Boolean(skills && leadingTaskWrapUp(skills.rest));
}

/**
 * 消息本身没有来源字段，以宿主落盘的收尾提醒条目为准：每条提醒之后，
 * 第一条带清单的进模型消息（用户消息或工具结果）才是宿主搭上的。返回绝对下标。
 */
function hostTaskWrapUpIndexes(
  messages: readonly TimelineMessage[],
  entries: readonly AgentSessionCustomEntry[],
  historyBaseIndex: number
): Set<number> {
  const hosts = new Set<number>();
  const nudges = entries
    .filter((entry) => entry.kind === 'task-wrap-up-nudge')
    .map((entry) => entry.at)
    .sort((left, right) => left - right);
  if (nudges.length === 0) return hosts;
  let next = 0;
  let armed = false;
  messages.forEach((message, index) => {
    if (message.optimistic) return;
    const at = message.timestamp ?? Number.NEGATIVE_INFINITY;
    while (next < nudges.length && (nudges[next] ?? 0) <= at) {
      armed = true;
      next += 1;
    }
    if (!armed || (message.role !== 'user' && message.role !== 'toolResult')) return;
    const text = messageText(message);
    if (message.role === 'toolResult') {
      if (text.includes(WRAP_UP_OPEN)) armed = false;
      return;
    }
    if (!carriesTaskWrapUp(text)) return;
    hosts.add(historyBaseIndex + index);
    armed = false;
  });
  return hosts;
}

/** 消息行的稳定 key 基座：优先用 messageId，压缩插入摘要不改变保留消息的 key。 */
const messageStableKeyBase = (message: ProjectedMessage, absIndex: number): string => {
  const id =
    typeof message.messageId === 'string' && message.messageId.trim()
      ? message.messageId
      : undefined;
  if (message.role === 'compactionSummary') return `compaction:${id ?? absIndex}`;
  return id ? `m:${id}` : `${absIndex}`;
};

/** 把旧的位置 key（`3` / `3-1`）改写为稳定 key，并把绝对消息下标保留到 messageIndex。 */
function withStableMessageKeys(
  items: readonly TimelineItem[],
  messages: readonly ProjectedMessage[],
  historyBaseIndex: number
): TimelineItem[] {
  const bases = new Map<number, string>();
  const usedBases = new Set<string>();
  messages.forEach((message, index) => {
    const absIndex = historyBaseIndex + index;
    const candidate = messageStableKeyBase(message, absIndex);
    const base = usedBases.has(candidate) ? `${candidate}#${absIndex}` : candidate;
    usedBases.add(base);
    bases.set(absIndex, base);
  });
  return items.map((item) => {
    const separator = item.key.indexOf('-');
    const head = separator === -1 ? item.key : item.key.slice(0, separator);
    if (!/^\d+$/.test(head)) return item;
    const index = Number(head);
    const base = bases.get(index);
    if (base === undefined) return item;
    const key = `${base}${separator === -1 ? '' : item.key.slice(separator)}`;
    if (key === item.key) return item;
    return {
      ...item,
      key,
      messageIndex: index,
    };
  });
}

/** 行 key 的消息下标（优先 messageIndex，兼容旧位置 key `3` / `3-1`）；非消息行返回 -1 */
const messageItemIndex = (item: TimelineItem): number => {
  if (typeof item.messageIndex === 'number' && Number.isInteger(item.messageIndex)) {
    return item.messageIndex;
  }
  const separator = item.key.indexOf('-');
  const index = Number.parseInt(separator === -1 ? item.key : item.key.slice(0, separator), 10);
  return Number.isInteger(index) ? index : -1;
};

const messageItemTime = (
  item: TimelineItem,
  messages: readonly ProjectedMessage[],
  historyBaseIndex = 0
): number => {
  const index = messageItemIndex(item) - historyBaseIndex;
  return index >= 0
    ? (messages[index]?.timestamp ?? Number.NEGATIVE_INFINITY)
    : Number.NEGATIVE_INFINITY;
};

/**
 * 压完提示锚定在「压缩结束那一刻的消息数」上，而不是算到时间线末尾——
 * 后者会让提示永远贴底、新消息被顶到它上方。锚点之后的消息一律排它下面。
 */
function insertCompactionNotice(items: TimelineItem[], noticeAt: number): TimelineItem[] {
  const lastSummary = items.findLast((item) => item.kind === 'compaction');
  if (!lastSummary) return items;
  // 锚点必须在它提示的那次摘要之后；更早说明锚点已失效（如冷缓存清空时记成 0）。
  // 否则提示会顶成首行，上滑分页的前置行对不上，翻一页就停
  if (noticeAt <= messageItemIndex(lastSummary)) return items;
  let at = items.length;
  for (let i = 0; i < items.length; i++) {
    const index = messageItemIndex(items[i]);
    if (index >= noticeAt) {
      at = i;
      break;
    }
  }
  // 锚点比消息还靠后：投影尚未追上或已被回退，宁可不显示
  if (at === items.length && messageItemIndex(items.at(-1) ?? items[0]) + 1 < noticeAt)
    return items;
  // 整段都被压掉：摘要行本身就在锚点位置，不重复
  if (items[at - 1]?.kind === 'compaction') return items;
  const notice: TimelineItem = {
    kind: 'compaction-notice',
    key: `compaction-notice:${lastSummary.key}`,
    summary: lastSummary.summary,
    tokensBefore: lastSummary.tokensBefore,
    ...(lastSummary.tokensAfter !== undefined ? { tokensAfter: lastSummary.tokensAfter } : {}),
    ...(lastSummary.verified ? { verified: true } : {}),
    ...(lastSummary.memory ? { memory: true } : {}),
  };
  return [...items.slice(0, at), notice, ...items.slice(at)];
}

/** 压缩后用量只属于最近一次压缩：挂到最后一条摘要行上（提示从它复制） */
function withTokensAfter(items: TimelineItem[], tokensAfter?: number): TimelineItem[] {
  if (tokensAfter === undefined) return items;
  const at = items.findLastIndex((item) => item.kind === 'compaction');
  const last = items[at];
  if (last?.kind !== 'compaction') return items;
  const next = [...items];
  next[at] = { ...last, tokensAfter };
  return next;
}

function appendCompactionChrome(
  source: TimelineItem[],
  compaction?: 'queued' | 'running',
  noticeAt?: number,
  tokensAfter?: number
): TimelineItem[] {
  const items = withTokensAfter(source, tokensAfter);
  const withNotice = noticeAt === undefined ? items : insertCompactionNotice(items, noticeAt);
  if (!compaction) return withNotice;
  return [
    ...withNotice,
    { kind: 'compaction-progress', key: 'compaction-progress', state: compaction },
  ];
}

/** Messages 与 custom entries 仅在展示层按时间合并；custom entries 从不进入 messages。 */
/**
 * 末条 assistant 仍在流式思考/正文变长：复用前缀行对象，只替换那一行。
 * 结构对不上（新 part、工具结果、非 running）返回 null，调用方全量重建。
 */
export function patchStreamingTimeline(
  previous: readonly TimelineItem[],
  messages: readonly ProjectedMessage[],
  running: boolean,
  historyBaseIndex = 0
): TimelineItem[] | null {
  if (!running || previous.length === 0) return null;
  const last = messages.at(-1);
  if (last?.role !== 'assistant') return null;
  if (!isUnsettledAssistant(last)) return null;
  const lastActive = findLastActivePartIndex(last.content);
  if (lastActive < 0) return null;
  const part = last.content[lastActive];
  if (!part || (part.type !== 'thinking' && part.type !== 'text')) return null;
  if (part.type === 'text') {
    const pieces = splitThinkingTaggedText(part.text);
    if (pieces.length !== 1 || pieces[0].kind !== 'text') return null;
  }
  const key = `${messageStableKeyBase(last, historyBaseIndex + messages.length - 1)}-${lastActive}`;
  let hit = -1;
  for (let i = previous.length - 1; i >= 0; i--) {
    const item = previous[i];
    if (item.key !== key) continue;
    if (item.kind === 'thinking' || item.kind === 'text') {
      hit = i;
      break;
    }
  }
  if (hit < 0) return null;
  const item = previous[hit];
  if (item.kind === 'thinking') {
    if (part.type !== 'thinking' || item.streaming !== true) return null;
    if (item.text === part.text) return previous as TimelineItem[];
    const next = previous.slice();
    next[hit] = { ...item, text: part.text };
    return next;
  }
  if (item.kind !== 'text' || part.type !== 'text' || item.streaming !== true) return null;
  if (item.text === part.text) return previous as TimelineItem[];
  const next = previous.slice();
  next[hit] = { ...item, text: part.text };
  return next;
}

/** 已完成的 edit/write 身份；思考/正文流式变长时保持不变，供 Files/Changes 跳过重渲染。 */
export function completedEditWriteFingerprint(
  messages: readonly ProjectedMessage[],
  toolFileChanges?: Readonly<Record<string, ProjectedFileChange[]>>
): string {
  const failed = new Map<string, boolean>();
  const appliedPatches = new Map<string, ProjectedFileChange[]>();
  for (const message of messages) {
    if (message.role === 'toolResult' && message.toolCallId) {
      failed.set(message.toolCallId, message.isError === true);
      if (message.toolName === 'apply_patch' && message.fileChanges?.length) {
        appliedPatches.set(message.toolCallId, message.fileChanges);
      }
    }
  }
  const parts: string[] = [];
  for (const message of messages) {
    if (message.role !== 'assistant') continue;
    for (const part of message.content) {
      if (part.type !== 'toolCall') continue;
      if (part.name === 'apply_patch') {
        const settled = failed.has(part.id);
        const changes = settled ? appliedPatches.get(part.id) : toolFileChanges?.[part.id];
        if (!changes?.length) continue;
        parts.push(
          part.id,
          part.name,
          settled ? 'r' : 'l',
          changes
            .map(
              (change) =>
                `${change.path}:${change.type}:${change.oldText.length}:${change.newText.length}:${change.truncated === true}:${change.hunks?.length ?? 0}`
            )
            .join('|')
        );
        continue;
      }
      if (part.name !== 'edit' && part.name !== 'write') continue;
      const isError = failed.get(part.id);
      if (isError === undefined || isError) continue;
      parts.push(part.id, part.name, JSON.stringify(part.arguments));
    }
  }
  return parts.join('\0');
}

export function buildTimeline(
  messages: TimelineMessage[],
  running: boolean,
  customEntries: readonly AgentSessionCustomEntry[] = [],
  cwd?: string,
  options?: {
    compaction?: 'queued' | 'running';
    compactionNoticeAt?: number;
    /** 最近一次压缩后的估算用量（来自占用上报） */
    compactionTokensAfter?: number;
    /** 当前权威消息对应的 worker 绝对起点；尾窗分页时行 key 用绝对下标 */
    historyBaseIndex?: number;
    /** 运行中工具的输出快照（toolCallId → 文本）；真实 toolResult 到位后优先用后者 */
    toolOutputs?: Record<string, string>;
    /** 已收口但 toolResult 未落地的工具结果（toolCallId → ok / error） */
    toolEnded?: Record<string, 'ok' | 'error'>;
    /** 已收口但 toolResult 未落地的 todo 清单（toolCallId → 清单） */
    toolTodos?: Record<string, TodoItem[]>;
    /** 已收口但 toolResult 未落地的 apply_patch 变更（toolCallId → 变更列表） */
    toolFileChanges?: Record<string, ProjectedFileChange[]>;
    pendingApprovals?: readonly ApprovalRequestInfo[];
    toolStartedAt?: Record<string, number>;
    /** 按时间插入的分隔线，at 升序 */
    runDividers?: readonly { key: string; at: number; text: string }[];
    /** 秘书会话才给可读卡片留下参数；普通会话的工具行不需要 */
    secretarySession?: boolean;
    /** 换代前的旧代消息段（含 kind:'generation' 分隔项），拼在当前代时间线前面 */
    priorGenerations?: readonly PriorGenerationEntry[];
    /**
     * 应用退出打断的一轮：正文里被判定为「退出导致」的模型错误不再渲染，
     * 底部改钉一条系统提示说明原因。
     */
    interrupted?: {
      at: number;
      kind: ExitKind;
      unfinishedTools: readonly string[];
      suppressedError?: string;
    };
  }
): TimelineItem[] {
  const historyBaseIndex = options?.historyBaseIndex ?? 0;
  // 工具批次标签与支线分叉边界标记不单独成行
  const batchLabels = new Map<string, string>();
  const rowEntries: Exclude<
    AgentSessionCustomEntry,
    { kind: 'tool-batch-label' | 'side-question-boundary' }
  >[] = [];
  for (const entry of customEntries) {
    if (entry.kind === 'tool-batch-label') batchLabels.set(entry.callId, entry.label);
    else if (entry.kind === 'side-question-boundary') continue;
    else rowEntries.push(entry);
  }
  const builtItems = buildMessageTimeline(
    messages,
    running,
    cwd,
    options?.toolOutputs,
    options?.pendingApprovals,
    options?.toolStartedAt,
    historyBaseIndex,
    batchLabels,
    options?.secretarySession === true,
    options?.interrupted?.suppressedError,
    options?.toolEnded,
    options?.toolTodos,
    options?.toolFileChanges
  );
  const hostWrapUps = hostTaskWrapUpIndexes(messages, rowEntries, historyBaseIndex);
  const messageItems =
    hostWrapUps.size === 0
      ? builtItems
      : builtItems.map((item) =>
          item.kind === 'user' && !item.deliveryState && hostWrapUps.has(messageItemIndex(item))
            ? { ...item, hostTaskWrapUp: true as const }
            : item
        );
  const merged =
    rowEntries.length === 0
      ? messageItems
      : [
          ...messageItems.map((item, order) => ({
            item,
            at: messageItemTime(item, messages, historyBaseIndex),
            order,
          })),
          ...rowEntries.map((entry, index) => ({
            item: {
              kind: 'session-custom' as const,
              key:
                entry.kind === 'capability-receipt'
                  ? `custom:receipt:${entry.receipt.receiptId}`
                  : entry.kind === 'oauth-account-selected'
                    ? `custom:${entry.kind}:${entry.accountKey}:${entry.at}:${index}`
                    : entry.kind === 'task-wrap-up-nudge'
                      ? `custom:${entry.kind}:${entry.at}:${index}`
                      : `custom:${entry.kind}:${entry.child.generation}:${entry.at}:${index}`,
              entry,
            },
            at: customEntryTime(entry),
            order: messageItems.length + index,
          })),
        ]
          .sort((left, right) => left.at - right.at || left.order - right.order)
          .map(({ item }) => item);
  // reducer 必须保持「权威前缀 + 乐观尾巴」。只移动展示行，保留绝对 key 和权威轮次顺序。
  const localUsers = messageItems.filter((item) => item.kind === 'user' && item.deliveryState);
  const ordered = localUsers.length
    ? merged.filter((item) => !(item.kind === 'user' && item.deliveryState))
    : merged;
  for (const local of localUsers) {
    const at = local.kind === 'user' ? local.timestamp : undefined;
    const before =
      at !== undefined && Number.isFinite(at)
        ? ordered.findIndex(
            (item) =>
              item.kind === 'user' &&
              !item.deliveryState &&
              item.timestamp !== undefined &&
              Number.isFinite(item.timestamp) &&
              item.timestamp > at
          )
        : -1;
    ordered.splice(before < 0 ? ordered.length : before, 0, local);
  }
  const withDividers = options?.runDividers?.length
    ? insertDividers(
        ordered,
        options.runDividers,
        (item) =>
          item.kind === 'session-custom'
            ? customEntryTime(item.entry)
            : messageItemTime(item, messages, historyBaseIndex),
        historyBaseIndex === 0
      )
    : ordered;
  const stableItems = withStableMessageKeys(withDividers, messages, historyBaseIndex);
  const withChrome = appendCompactionChrome(
    stableItems,
    options?.compaction,
    options?.compactionNoticeAt,
    options?.compactionTokensAfter
  );
  const indexedItems: TimelineItem[] = options?.interrupted
    ? [
        ...withChrome,
        {
          kind: 'interrupted' as const,
          key: 'interrupted',
          at: options.interrupted.at,
          exitKind: options.interrupted.kind,
          unfinishedTools: options.interrupted.unfinishedTools,
        },
      ]
    : withChrome;

  if (!options?.priorGenerations?.length) return indexedItems;
  const priorItems = buildPriorGenerationItems(
    options.priorGenerations,
    cwd,
    options.secretarySession
  );
  return priorItems.length > 0 ? [...priorItems, ...indexedItems] : indexedItems;
}

function stripMessageIndex(item: TimelineItem): TimelineItem {
  if (item.messageIndex === undefined) return item;
  const next = { ...item };
  delete next.messageIndex;
  return next;
}

function prefixTimelineKeys(items: TimelineItem[], prefix: string): TimelineItem[] {
  return items.map((item) => {
    const base = stripMessageIndex(item);
    if (base.kind === 'tool-group') {
      return {
        ...base,
        key: `${prefix}${base.key}`,
        children: prefixTimelineKeys(base.children, prefix),
      };
    }
    return { ...base, key: `${prefix}${base.key}` };
  });
}

function isGenerationDivider(
  entry: PriorGenerationEntry
): entry is Extract<PriorGenerationEntry, { kind: 'generation' }> {
  return 'kind' in entry && entry.kind === 'generation';
}

function buildPriorGenerationItems(
  entries: readonly PriorGenerationEntry[],
  cwd: string | undefined,
  secretarySession: boolean | undefined
): TimelineItem[] {
  const out: TimelineItem[] = [];
  let segment: ProjectedMessage[] = [];
  let segmentIndex = 0;

  const flushSegment = (): void => {
    if (segment.length === 0) return;
    const built = buildTimeline(segment, false, [], cwd, { secretarySession });
    out.push(...prefixTimelineKeys(built, `prior-${segmentIndex}-`));
    segment = [];
    segmentIndex += 1;
  };

  for (const entry of entries) {
    if (isGenerationDivider(entry)) {
      flushSegment();
      out.push({
        kind: 'generation',
        key: `prior-gen-${entry.generationIndex ?? segmentIndex}-${entry.at}`,
        at: entry.at,
      });
      segmentIndex += 1;
    } else {
      segment.push(entry);
    }
  }
  flushSegment();
  return out;
}

const DIVIDER_LEAD_MS = 10_000;

/**
 * 分隔线放在 at 之后的第一行前；紧挨着、开工前 10 秒内的任务消息若在上一条分隔线之后，也归入本段
 * （任务消息比开工时间早落盘）。尾窗没加载到 at 之前的行时，开工点在更早的页里，不画。
 */
function insertDividers(
  items: TimelineItem[],
  dividers: readonly { key: string; at: number; text: string }[],
  timeOf: (item: TimelineItem) => number,
  complete: boolean
): TimelineItem[] {
  const result = [...items];
  // 上一条分隔线之后的首行下标；该行已归上一段
  let floor = -1;
  for (const divider of dividers) {
    let index = result.findIndex((item, i) => i > floor && timeOf(item) >= divider.at);
    if (index < 0) index = result.length;
    if (!complete && !result.slice(0, index).some((item) => timeOf(item) < divider.at)) continue;
    const prev = result[index - 1];
    if (index - 1 > floor && prev.kind === 'user' && divider.at - timeOf(prev) <= DIVIDER_LEAD_MS)
      index -= 1;
    result.splice(index, 0, { kind: 'divider', key: divider.key, text: divider.text });
    floor = index + 1;
  }
  return result;
}

/** 折叠门槛：段内非 edit 工具数达到该值才收拢 */
const FOLD_MIN_TOOLS = 3;

/** 轮次折叠时可被隐藏的行：回复正文与工具；压缩标记、错误等会话状态行必须保留 */
function isTurnSwallowable(item: TimelineItem): boolean {
  switch (item.kind) {
    case 'compaction':
    case 'compaction-notice':
    case 'compaction-progress':
    case 'error':
    case 'divider':
    case 'plugin-message':
    case 'discarded-turn':
    case 'interrupted':
      return false;
    default:
      return true;
  }
}

/** 纯净模式可保留的交付物/待交互/失败工具行；与自动折叠的 isTurnSwallowable 分开判断 */
function isShellToolName(name: string): boolean {
  return name === 'bash' || name === 'powershell';
}

const SHELL_ANNOTATION_LINE = /^\[[^\]]+\]/;
const SHELL_EXIT_STATUS_LINE =
  /^(?:Command exited with code|Exit code|退出码)\s*[:：]?\s*(-?\d+)\.?$/;
const SHELL_END_STATUS_LINE =
  /^Command (?:aborted|timed out after \d+(?:\.\d+)? seconds|terminated without an exit code)\b/;

/** 命令输出末尾的独立非零退出 / 失败结局行（兼容 pi 状态行与 renderer 徽章文本，避免误匹配正文） */
function shellOutputFailed(output: string | null | undefined): boolean {
  if (!output) return false;
  const lines = output.split(/\r?\n/);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index].trim();
    if (!line || SHELL_ANNOTATION_LINE.test(line)) continue;
    const exit = line.match(SHELL_EXIT_STATUS_LINE);
    if (exit) {
      const code = Number(exit[1]);
      return Number.isFinite(code) && code !== 0;
    }
    return SHELL_END_STATUS_LINE.test(line);
  }
  return false;
}

function isFailedShellTool(item: Extract<TimelineItem, { kind: 'tool' }>): boolean {
  if (!isShellToolName(item.name)) return false;
  if (item.state === 'error' || item.shellFailure) return true;
  return shellOutputFailed(item.output);
}

function isPureKeptTool(
  item: Extract<TimelineItem, { kind: 'tool' }>,
  pendingPlanKey: string | null
): boolean {
  // 纯净裁剪不保留任何 error / 失败 / 警告类工具行：
  // tool/sandbox/apply_patch/edit/write/subagent 失败、shell 失败分类、dcg 守卫警告、
  // 托管代审拒绝、nested 待审批、goal blocked/failed 信号、缺少有效内容的 submit_plan
  if (item.state === 'error') return false;
  if (item.shellFailure) return false;
  if (item.dcgWarning) return false;
  // bash / powershell 的失败行（含非零退出码与错误输出）一律裁掉；命令过程不是交付物
  if (isShellToolName(item.name)) return false;
  if (item.nestedPending) return false;
  if (item.sandbox?.status === 'failed') return false;
  if (item.sandbox?.calls?.some((call) => !call.ok || call.error)) return false;
  if (item.approvalReview?.verdict === 'deny') return false;
  if (item.name === 'goal_blocked' || item.name === 'goal_failed') return false;
  if (item.name === 'submit_plan' && !item.plan) return false;
  return Boolean(
    item.artifactCard ||
      item.plan ||
      item.ask ||
      item.name === 'ask_user' ||
      item.name === 'submit_plan' ||
      item.name.startsWith('goal_') ||
      item.generatedImages?.length ||
      item.pluginArtifacts?.length ||
      item.state === 'running' ||
      item.state === 'reviewing' ||
      (pendingPlanKey !== null && item.key === pendingPlanKey)
  );
}

/** 本轮最后一条非流式、非静默标记的正文作为最终结论 */
function pureFinalTextKey(rows: readonly TimelineItem[]): string | null {
  let key: string | null = null;
  for (const row of rows) {
    if (row.kind === 'text' && !row.streaming && isSubstantialReply(row)) key = row.key;
  }
  return key;
}

/** 纯净模式保留谓词：会话状态行、用户行、本轮最后结论、交付物与待交互行 */
function isPureKeptRow(
  item: TimelineItem,
  pendingPlanKey: string | null,
  finalTextKey: string | null
): boolean {
  // 纯净裁剪不保留 error / 警告类行（会话错误、应用打断提示等一律裁掉）
  if (item.kind === 'error' || item.kind === 'interrupted') return false;
  // 后台任务收尾提醒 / 完成通知（session-custom、task-note）等系统提示不是保留行
  if (item.kind === 'session-custom' || item.kind === 'task-note') return false;
  // 工作过程折叠摘要行（tool-group）不是保留行
  if (item.kind === 'tool-group') return false;
  // 上下文分代分隔线不属于过程行，纯净裁剪也要保留（这里只影响纯净路径，不改普通折叠）
  if (item.kind === 'generation') return true;
  if (!isTurnSwallowable(item)) return true;
  if (item.kind === 'user') return true;
  if (item.kind === 'text') return item.key === finalTextKey;
  if (item.kind === 'tool') return isPureKeptTool(item, pendingPlanKey);
  return false;
}

/** 去掉宿主搭在消息正文里的后台任务收尾清单（含 /skill 块之后的写法） */
function withoutHostTaskWrapUp(text: string): string {
  const direct = withoutTaskWrapUp(text);
  if (direct !== text) return direct;
  const trimmedStart = text.trimStart();
  if (trimmedStart !== text) {
    const directTrimmed = withoutTaskWrapUp(trimmedStart);
    if (directTrimmed !== trimmedStart) return directTrimmed;
  }
  const skills = splitSkillBlocks(trimmedStart);
  if (!skills) return text;
  const rest = withoutTaskWrapUp(skills.rest);
  if (rest === skills.rest) return text;
  const start = trimmedStart.lastIndexOf(skills.rest);
  if (start < 0) return text;
  const head = trimmedStart.slice(0, start);
  if (!rest) return head.trimEnd();
  return `${head}${rest}${trimmedStart.slice(start + skills.rest.length)}`;
}

/** 纯净裁剪旧轮次时，用户行上由宿主注入的后台任务收尾卡片不属于保留画面 */
function stripPureHostTaskWrapUp(
  item: Extract<TimelineItem, { kind: 'user' }>
): Extract<TimelineItem, { kind: 'user' }> {
  if (item.hostTaskWrapUp !== true) return item;
  const { hostTaskWrapUp: _hostTaskWrapUp, ...rest } = item;
  return { ...rest, text: withoutHostTaskWrapUp(item.text) };
}

/**
 * 纯净裁剪：只作用于阈值之外的完整历史轮次。
 * 已由现有轮次折叠收起的轮次仍去掉错误/打断等可见状态行；最近 N 轮原样保留；
 * 开关关闭时不调用。
 */
function trimPureTurns(
  items: TimelineItem[],
  keepTurns: number,
  pendingPlanKey: string | null,
  options: {
    expandedTurnIds?: ReadonlySet<string>;
    temporaryExpandedTurnIds?: ReadonlySet<string>;
    trimStartTurnId?: string | null;
    pinTrimBoundary?: boolean;
  } = {}
): {
  items: TimelineItem[];
  keptKeys: ReadonlySet<string> | null;
  trimStartTurnId: string | null;
  managedTurnIds: ReadonlySet<string>;
} | null {
  type PureTurnEntry =
    | {
        kind: 'user';
        start: number;
        end: number;
        item: Extract<TimelineItem, { kind: 'user' }>;
        identity: string;
      }
    | {
        kind: 'plugin';
        start: number;
        bodyStart: number;
        end: number;
        identity: string;
      }
    | {
        kind: 'reminder';
        groupIndex: number;
        turnIndex: number;
        identity: string;
      };
  const allTurns: PureTurnEntry[] = [];
  const isPureBoundary = (item: TimelineItem): boolean =>
    item.kind === 'user' || item.kind === 'reminder-turns' || item.kind === 'plugin-message';
  for (let index = 0; index < items.length; ) {
    const item = items[index];
    if (item.kind === 'reminder-turns') {
      for (let turnIndex = 0; turnIndex < item.turns.length; turnIndex += 1) {
        const turn = item.turns[turnIndex];
        allTurns.push({
          kind: 'reminder',
          groupIndex: index,
          turnIndex,
          identity: turn.turnId ?? turn.key,
        });
      }
      index += 1;
      continue;
    }
    if (item.kind === 'plugin-message') {
      let bodyStart = index + 1;
      while (bodyStart < items.length && items[bodyStart].kind === 'plugin-message') bodyStart += 1;
      let end = bodyStart;
      while (end < items.length && !isPureBoundary(items[end])) end += 1;
      allTurns.push({
        kind: 'plugin',
        start: index,
        bodyStart,
        end,
        identity: item.key,
      });
      index = end;
      continue;
    }
    if (item.kind !== 'user' || item.deliveryState) {
      index += 1;
      continue;
    }
    let end = index + 1;
    while (end < items.length && !isPureBoundary(items[end])) end += 1;
    allTurns.push({ kind: 'user', start: index, end, item, identity: item.turnId ?? item.key });
    index = end;
  }
  if (allTurns.length === 0) return null;
  const keep = Math.max(1, Math.floor(keepTurns));
  const naturalTrimBefore = Math.max(0, allTurns.length - keep);
  let trimBefore = naturalTrimBefore;
  if (options.pinTrimBoundary && !options.trimStartTurnId) return null;
  if (options.trimStartTurnId) {
    const frozen = allTurns.findIndex((turn) => turn.identity === options.trimStartTurnId);
    if (frozen >= 0) trimBefore = Math.min(naturalTrimBefore, frozen);
  }
  const trimStartTurnId = allTurns[trimBefore]?.identity ?? null;
  const firstTurnStart =
    allTurns[0].kind === 'reminder' ? allTurns[0].groupIndex : allTurns[0].start;
  const trimStrayPrefix = firstTurnStart > 0 && allTurns.length >= keep;
  if (trimBefore <= 0 && !trimStrayPrefix) {
    return { items, keptKeys: null, trimStartTurnId, managedTurnIds: new Set() };
  }
  const oldUserTurns = new Map<number, Extract<PureTurnEntry, { kind: 'user' }>>();
  const oldPluginTurns = new Map<number, Extract<PureTurnEntry, { kind: 'plugin' }>>();
  const oldReminderIndices = new Map<number, Set<number>>();
  const managedTurnIds = new Set<string>();
  for (let ordinal = 0; ordinal < trimBefore; ordinal += 1) {
    const entry = allTurns[ordinal];
    managedTurnIds.add(entry.identity);
    if (entry.kind === 'user') {
      oldUserTurns.set(entry.start, entry);
    } else if (entry.kind === 'plugin') {
      oldPluginTurns.set(entry.start, entry);
    } else {
      let set = oldReminderIndices.get(entry.groupIndex);
      if (!set) {
        set = new Set<number>();
        oldReminderIndices.set(entry.groupIndex, set);
      }
      set.add(entry.turnIndex);
    }
  }
  const out: TimelineItem[] = [];
  const keptKeys = new Set<string>();
  let index = 0;
  if (trimStrayPrefix) {
    // 尾窗首读等场景下排在首轮之前、且已落在最近 N 轮阈值外的游离前缀行，沿用同一纯净谓词；
    // 遇到 plugin-message / discarded-turn 停止，不擅自裁剪插件轮次。
    let prefixEnd = 0;
    while (
      prefixEnd < firstTurnStart &&
      items[prefixEnd].kind !== 'plugin-message' &&
      items[prefixEnd].kind !== 'discarded-turn'
    ) {
      prefixEnd += 1;
    }
    const prefixRows = items.slice(0, prefixEnd);
    const prefixFinalTextKey = pureFinalTextKey(prefixRows);
    for (const row of prefixRows) {
      if (!isPureKeptRow(row, pendingPlanKey, prefixFinalTextKey)) continue;
      if (row.kind === 'tool') keptKeys.add(row.key);
      out.push(row);
    }
    index = prefixEnd;
  }
  while (index < items.length) {
    const item = items[index];
    if (item.kind === 'reminder-turns') {
      const oldIndices = oldReminderIndices.get(index);
      if (!oldIndices) {
        out.push(item);
        index += 1;
        continue;
      }
      const droppedFlatKeys = item.expanded ? new Set<string>() : null;
      let itemChanged = false;
      const turns = item.turns.map((turn, turnIndex) => {
        if (!oldIndices.has(turnIndex)) return turn;
        const identity = turn.turnId ?? turn.key;
        const expanded =
          options.expandedTurnIds?.has(identity) || options.temporaryExpandedTurnIds?.has(identity);
        if (expanded) {
          const rows: TimelineItem[] = [];
          let turnChanged = false;
          for (const row of turn.rows) {
            if (row.kind === 'tool' && isFailedShellTool(row)) {
              droppedFlatKeys?.add(row.key);
              itemChanged = true;
              turnChanged = true;
              continue;
            }
            if (row.kind === 'tool') keptKeys.add(row.key);
            rows.push(row);
          }
          return turnChanged ? { ...turn, rows } : turn;
        }
        const finalTextKey = pureFinalTextKey(turn.rows);
        const rows: TimelineItem[] = [];
        let turnChanged = false;
        for (const row of turn.rows) {
          if (!isPureKeptRow(row, pendingPlanKey, finalTextKey)) {
            droppedFlatKeys?.add(row.key);
            itemChanged = true;
            turnChanged = true;
            continue;
          }
          if (row.kind === 'tool') keptKeys.add(row.key);
          rows.push(row);
        }
        return turnChanged ? { ...turn, rows } : turn;
      });
      out.push(itemChanged ? { ...item, turns } : item);
      index += 1;
      if (item.expanded) {
        const flatEnd = Math.min(
          items.length,
          index + item.turns.reduce((sum, turn) => sum + 1 + turn.rows.length, 0)
        );
        while (index < flatEnd && !isTurnBoundary(items[index])) {
          const flatRow = items[index];
          if (flatRow.kind === 'reminder-turn' || !droppedFlatKeys?.has(flatRow.key))
            out.push(flatRow);
          index += 1;
        }
      }
      if (oldIndices.has(item.turns.length - 1)) {
        // 聚合行末轮被 REMINDER_RUN_BREAKERS（如 error/interrupted）打断时，紧跟聚合行后的残留错误/提醒行一并裁掉
        while (index < items.length && !isTurnBoundary(items[index])) {
          const tail = items[index];
          if (tail.kind === 'plugin-message' || tail.kind === 'discarded-turn') break;
          if (
            tail.kind === 'error' ||
            tail.kind === 'interrupted' ||
            tail.kind === 'session-custom' ||
            tail.kind === 'task-note'
          ) {
            index += 1;
            continue;
          }
          out.push(tail);
          index += 1;
        }
      }
      continue;
    }
    const turn = oldUserTurns.get(index);
    if (turn) {
      const end = turn.end;
      const turnRows = items.slice(index + 1, end);
      const finalTextKey = pureFinalTextKey(turnRows);
      const pureTurnItem = stripPureHostTaskWrapUp(turn.item);
      if (options.expandedTurnIds?.has(turn.identity)) {
        const hasTrimmable = turnRows.some(
          (row) => !isPureKeptRow(row, pendingPlanKey, finalTextKey)
        );
        out.push(
          hasTrimmable
            ? { ...turn.item, pureManaged: true, pureExpanded: true }
            : { ...turn.item, pureManaged: true }
        );
        for (const row of turnRows) {
          // 显式展开的旧轮次仍不显示失败 bash 行，也不把过程重新折成「工作过程」摘要
          if (row.kind === 'tool' && isFailedShellTool(row)) continue;
          keptKeys.add(row.key);
          out.push(row);
        }
        index = end;
        continue;
      }
      if (options.temporaryExpandedTurnIds?.has(turn.identity)) {
        const hasTrimmable = turnRows.some(
          (row) => !isPureKeptRow(row, pendingPlanKey, finalTextKey)
        );
        out.push(
          hasTrimmable
            ? { ...turn.item, pureManaged: true, pureJumpExpanded: true }
            : { ...turn.item, pureManaged: true }
        );
        for (const row of turnRows) {
          if (row.kind === 'tool' && isFailedShellTool(row)) continue;
          keptKeys.add(row.key);
          out.push(row);
        }
        index = end;
        continue;
      }
      let removed = false;
      const keptRows: TimelineItem[] = [];
      for (const row of turnRows) {
        if (!isPureKeptRow(row, pendingPlanKey, finalTextKey)) {
          removed = true;
          continue;
        }
        if (row.kind === 'tool') keptKeys.add(row.key);
        keptRows.push(row);
      }
      out.push(
        removed
          ? { ...pureTurnItem, pureManaged: true, pureTrimmed: true }
          : { ...pureTurnItem, pureManaged: true }
      );
      out.push(...keptRows);
      index = end;
      continue;
    }
    const pluginTurn = oldPluginTurns.get(index);
    if (!pluginTurn) {
      out.push(item);
      index += 1;
      continue;
    }
    const end = pluginTurn.end;
    const turnRows = items.slice(pluginTurn.bodyStart, end);
    const expanded =
      options.expandedTurnIds?.has(pluginTurn.identity) ||
      options.temporaryExpandedTurnIds?.has(pluginTurn.identity);
    if (expanded) {
      const rows: TimelineItem[] = [];
      for (const row of turnRows) {
        if (row.kind === 'tool' && isFailedShellTool(row)) continue;
        if (row.kind === 'tool') keptKeys.add(row.key);
        rows.push(row);
      }
      out.push(...items.slice(pluginTurn.start, pluginTurn.bodyStart));
      out.push(...rows);
      index = end;
      continue;
    }
    const finalTextKey = pureFinalTextKey(turnRows);
    const keptRows: TimelineItem[] = [];
    for (const row of turnRows) {
      if (!isPureKeptRow(row, pendingPlanKey, finalTextKey)) continue;
      if (row.kind === 'tool') keptKeys.add(row.key);
      keptRows.push(row);
    }
    out.push(...items.slice(pluginTurn.start, pluginTurn.bodyStart));
    out.push(...keptRows);
    index = end;
  }
  return {
    items: out,
    keptKeys: keptKeys.size ? keptKeys : null,
    trimStartTurnId,
    managedTurnIds,
  };
}

const SEARCH_TOOLS = new Set(['grep', 'find', 'glob', 'ls']);

function classifyTool(
  name: string,
  summary: string,
  stats: ToolGroupStats,
  compact: boolean
): void {
  if (name === 'read') stats.reads += 1;
  else if (SEARCH_TOOLS.has(name)) stats.searches += 1;
  else if (name === 'bash') {
    if (!compact || !isReadOnlyCommand(summary)) stats.commands += 1;
    else if (READ_FILE_PROGRAMS.has(firstProgram(summary))) stats.reads += 1;
    else stats.searches += 1;
  } else stats.others += 1;
}

const READ_ONLY_TOOLS = new Set(['read', ...SEARCH_TOOLS]);

/** 组内工具批次标签：含嵌套组的子行，按出现顺序去重拼接；一条都没有时 undefined */
export function toolGroupSummary(rows: readonly TimelineItem[]): string | undefined {
  const labels: string[] = [];
  const visit = (row: TimelineItem) => {
    if (row.kind === 'tool-group') row.children.forEach(visit);
    else if (row.kind === 'tool' && row.batchLabel && !labels.includes(row.batchLabel))
      labels.push(row.batchLabel);
  };
  rows.forEach(visit);
  return labels.length > 0 ? labels.join(' · ') : undefined;
}

const READ_FILE_PROGRAMS = new Set(['cat', 'bat', 'head', 'tail', 'less', 'more', 'nl', 'tac']);

/** 精简模式下按「探索」处理的工具行：只读工具，或只读的 bash 命令 */
export function isReadOnlyTool(item: { name: string; summary: string }): boolean {
  return (
    READ_ONLY_TOOLS.has(item.name) || (item.name === 'bash' && isReadOnlyCommand(item.summary))
  );
}

/** 仅展示层合并同一消息的相邻思考；保留原始 part 行供流式补丁定位。 */
function mergeAdjacentThinking(items: TimelineItem[]): TimelineItem[] {
  const result: TimelineItem[] = [];
  for (const item of items) {
    const previous = result.at(-1);
    if (
      item.kind === 'thinking' &&
      previous?.kind === 'thinking' &&
      messageItemIndex(item) >= 0 &&
      messageItemIndex(previous) === messageItemIndex(item)
    ) {
      result[result.length - 1] = {
        ...previous,
        text: `${previous.text}\n\n${item.text}`,
        streaming: previous.streaming || item.streaming,
        // 各 part 共用 step 计时，不能累加；标签思考可能没有打点。
        durationMs: previous.durationMs ?? item.durationMs,
        startedAt: previous.startedAt ?? item.startedAt,
      };
    } else {
      result.push(item);
    }
  }
  return result;
}

const EXPLORE_TOOLS = new Set(['explore_mark', 'explore_fold']);
const EXPLORE_FOLD_HEAD = /^Explore folded\.[^\n]*\n*/;

/** 探索组「过程」展开态的 key：须与组头同时展开才平铺原始行 */
export const exploreStepsKey = (key: string): string => `${key}:steps`;

/** 成功的 explore_mark 到 explore_fold（含两端与其间正文/思考）收成探索组；其它行断开配对 */
function pairExploreFolds(
  items: TimelineItem[],
  expandedKeys: ReadonlySet<string>,
  compact: boolean
): TimelineItem[] {
  const result: TimelineItem[] = [];
  let start = -1;
  for (const item of items) {
    if (item.kind !== 'tool' && item.kind !== 'thinking' && item.kind !== 'text') start = -1;
    else if (item.kind === 'tool' && item.state === 'ok') {
      if (item.name === 'explore_fold' && start >= 0) {
        const children = [...result.splice(start), item];
        const mark = children[0] as Extract<TimelineItem, { kind: 'tool' }>;
        const stats: ToolGroupStats = { commands: 0, reads: 0, searches: 0, others: 0 };
        let count = 0;
        for (const row of children) {
          if (row.kind !== 'tool' || EXPLORE_TOOLS.has(row.name)) continue;
          classifyTool(row.name, row.summary, stats, compact);
          count += 1;
        }
        const key = `explore-${mark.key}`;
        const expanded = expandedKeys.has(key);
        result.push({
          kind: 'tool-group',
          key,
          expanded,
          count,
          stats,
          exploring: false,
          explore: {
            goal: mark.summary,
            report: (item.output ?? '').replace(EXPLORE_FOLD_HEAD, '').trim(),
            steps: expanded && expandedKeys.has(exploreStepsKey(key)),
          },
          children,
        });
        start = -1;
        continue;
      }
      if (item.name === 'explore_mark' && start < 0) start = result.length;
    }
    result.push(item);
  }
  return result;
}

const TURN_DISCARD_HEAD = /^Turn discarded[:.]?\s*/;

/** 连续插件投递到成功的 turn_discard（其间只有思考/正文/只读工具）收成一行 */
function pairTurnDiscards(
  items: TimelineItem[],
  expandedKeys: ReadonlySet<string>
): TimelineItem[] {
  const result: TimelineItem[] = [];
  for (const item of items) {
    if (item.kind === 'tool' && item.name === 'turn_discard' && item.state === 'ok') {
      let start = result.length;
      while (
        start > 0 &&
        (result[start - 1].kind === 'thinking' ||
          result[start - 1].kind === 'text' ||
          result[start - 1].kind === 'tool')
      )
        start--;
      const first = start;
      while (start > 0 && result[start - 1].kind === 'plugin-message') start--;
      if (start < first) {
        const rows = result.splice(start);
        const plugins = rows.filter(
          (row): row is Extract<TimelineItem, { kind: 'plugin-message' }> =>
            row.kind === 'plugin-message'
        );
        const key = `discard-${plugins[0].key}`;
        result.push({
          kind: 'discarded-turn',
          key,
          reason:
            item.output != null ? item.output.replace(TURN_DISCARD_HEAD, '').trim() : item.summary,
          pluginId: plugins[0].pluginId,
          pluginName: plugins[0].pluginName,
          messages: plugins.map((row) => row.text),
          tools: rows.flatMap((row) =>
            row.kind === 'tool' ? [{ name: row.name, summary: row.summary }] : []
          ),
          expanded: expandedKeys.has(key),
        });
        continue;
      }
    }
    result.push(item);
  }
  return result;
}

/** 探索组展开过程时其原始行紧随组头 */
function withExploreChildren(item: TimelineItem): TimelineItem[] {
  return item.kind === 'tool-group' && item.explore?.steps ? [item, ...item.children] : [item];
}

function activitySegment(
  segment: TimelineItem[],
  expandedKeys: ReadonlySet<string>,
  live = false,
  immediate = false
): TimelineItem[] {
  if (!segment.length || (!immediate && segment.length < 2))
    return segment.flatMap(withExploreChildren);
  const stats: ToolGroupStats = { commands: 0, reads: 0, searches: 0, others: 0 };
  let thinking = 0;
  let workedMs = 0;
  let count = 0;
  let failed = 0;
  for (const row of segment.flatMap((s) => (s.kind === 'tool-group' ? s.children : [s]))) {
    if (row.kind === 'thinking') thinking += 1;
    else if (row.kind === 'tool') {
      classifyTool(row.name, row.summary, stats, false);
      count += 1;
      if (row.state === 'error') failed += 1;
    }
    if (row.kind === 'thinking' || row.kind === 'tool') workedMs += row.durationMs ?? 0;
  }
  const key = `group-${immediate ? activityAnchor(segment[0]) : segment[0].key}`;
  const expanded = expandedKeys.has(key);
  const summary = toolGroupSummary(segment);
  const group: TimelineItem = {
    kind: 'tool-group',
    key,
    expanded,
    count,
    stats,
    exploring: false,
    activity: { thinking, workedMs, ...(failed && { failed }) },
    ...(live ? { live: true } : {}),
    ...(summary ? { summary } : {}),
    children: segment,
  };
  return expanded ? [group, ...segment.flatMap(withExploreChildren)] : [group];
}

export interface ActivityWitness {
  /** 还没折进去的后缀。后缀一变就重新计时，已经折起的前缀不重开。 */
  readonly signature: string;
  readonly closedAt: number | null;
  /** 这条活尾段里已经等满、可以留在过程组里的成员 anchor，按出现顺序 */
  readonly held: readonly string[];
}

export const EMPTY_ACTIVITY_WITNESS: ActivityWitness = {
  signature: '',
  closedAt: null,
  held: [],
};

export interface ActivityRelease {
  readonly witness: ActivityWitness;
  readonly released: ReadonlySet<string>;
  readonly wakeAt: number | null;
}

export interface TimelinePrep {
  compact?: boolean;
  /** 用户显式操作过的轮次：轮次身份 → 覆盖值（含来源与更新时间）；优先于自动折叠默认值 */
  turnOverrides?: ReadonlyMap<string, TurnCollapseOverride>;
  /** 跳转临时展开的轮次身份：只影响本次挂载的渲染，不算纯模式显式展开 */
  temporaryExpandedTurnIds?: ReadonlySet<string>;
  autoCollapseCompletedTurns?: boolean;
  /** 早于这个时间戳（毫秒）的轮次默认折叠；页签打开/切会话时算一次快照，不做实时计时 */
  oldTurnCutoff?: number;
  /** 纯净模式：最近 N 轮保持完整，更早的轮次只留问题、结论、交付物与待交互行；缺省不裁剪 */
  pureModeKeepTurns?: number;
  /** 用户离底阅读时暂缓纯净裁剪边界前移，避免抽走视口里的行 */
  pureModeHoldTrimBoundary?: boolean;
  /** 暂缓边界时固定最早完整保留的轮次身份，由 useFoldedTimeline 维护 */
  pureModeTrimStartTurnId?: string | null;
  /** 待审批计划对应行 key：含该行的轮次不自动折叠，避免审批框最小化后正文被吞；手动覆盖仍优先 */
  pendingPlanKey?: string | null;
  collapseCompletedActivity?: boolean;
  /** 这一轮还在跑时，也把已经结束的尾段收成过程组 */
  collapseLiveActivity?: boolean;
  /** 0 表示普通会话从第一步起只显示工作摘要，1–60 表示尾段结束后的等待秒数。 */
  liveActivityFoldDelaySec?: number;
  /** 用户展开了、并且这行还在视窗里。这些工具留在过程组外面。 */
  heldOpenTools?: ReadonlySet<string>;
  /** 秘书会话：没有实质回复的一轮，把工具卡片也收成「已工作」一行 */
  foldToolOnlyTurns?: boolean;
  /** 秘书会话：秘书/插件/自造工具画可读卡片，不进过程组；普通会话一律按工具行折叠 */
  readableToolCards?: boolean;
}

export type TimelineFoldOptions = TimelinePrep & {
  /** collapseLiveActivity 打开时，这些 anchor 才可以折进行中的尾段 */
  releasedLiveActivity?: ReadonlySet<string>;
};

/** foldTimeline 的附带产物：纯净裁剪代码需要读回实际生效的边界轮次 */
export interface TimelineFoldMeta {
  pureTrimStartTurnId: string | null;
}

/** 探索组取配对前的第一行，mark 收进 explore- 组后身份不变。 */
function activityAnchor(row: TimelineItem): string {
  return row.kind === 'tool-group' && row.children[0] ? row.children[0].key : row.key;
}

/** 直接摆在时间线上的图（生成图、工具结果里的图）不折进过程组 */
function showsImageInline(item: TimelineItem): boolean {
  return item.kind === 'tool' && Boolean(item.generatedImages?.length || item.image);
}

function isActivityMember(item: TimelineItem, readableCards: boolean): boolean {
  if (showsImageInline(item)) return false;
  if (item.kind === 'tool' && usesToolCard(item.name, readableCards)) return false;
  if (item.kind === 'thinking' || item.kind === 'tool-group') return true;
  if (item.kind !== 'tool') return false;
  return (
    item.state === 'ok' &&
    !item.name.startsWith('goal_') &&
    item.name !== 'submit_plan' &&
    !item.artifactCard
  );
}

/** 查看图片是工作步骤，生成的图片和文件是交付物。操作请求和风险提示始终可见。 */
function isWorkStep(item: TimelineItem): boolean {
  if (item.kind === 'thinking') return true;
  if (item.kind === 'tool-group') return !!item.explore;
  return (
    item.kind === 'tool' &&
    item.state !== 'reviewing' &&
    !item.nestedPending &&
    !item.ask &&
    item.name !== 'ask_user' &&
    item.name !== 'submit_plan' &&
    !item.name.startsWith('goal_') &&
    !item.plan &&
    !item.dcgWarning &&
    !item.generatedImages?.length &&
    !item.pluginArtifacts?.length
  );
}

function usesImmediateActivitySummary(prep: TimelinePrep): boolean {
  return (
    !prep.readableToolCards &&
    prep.collapseLiveActivity === true &&
    liveActivityFoldDelayMs(prep.liveActivityFoldDelaySec) === 0
  );
}

/** 工具之间的进度说明跟随下一步折叠，流式正文、最后一条答复与纯文字对话始终可见。 */
function isSummaryRow(
  rows: TimelineItem[],
  index: number,
  isPureKept?: (row: TimelineItem) => boolean
): boolean {
  const item = rows[index];
  if (isPureKept?.(item)) return false;
  if (item.kind !== 'text') return isWorkStep(item);
  const next = rows[index + 1];
  return !item.streaming && !item.turnEnd && !!next && !isPureKept?.(next) && isWorkStep(next);
}

/** 整条消息都是 worker 拼的到点注入（没有别的正文，也没和别的通知合批）才算提醒轮次 */
function reminderInjectionOf(item: TimelineItem): ReminderInjection | null {
  if (item.kind !== 'user' || item.deliveryState || item.images.length > 0) return null;
  return item.text ? parseReminderInjection(item.text) : null;
}

const REMINDER_TURNS_PREFIX = 'reminder-turns:';

/** 会话状态行：提醒轮次不跨过它们合并，也不收进聚合行里藏起来 */
const REMINDER_RUN_BREAKERS = new Set<TimelineItem['kind']>([
  'generation',
  'divider',
  'compaction',
  'compaction-notice',
  'compaction-progress',
  'error',
  'interrupted',
  'plugin-message',
  'discarded-turn',
]);

/**
 * 同一个提醒连续触发的历史轮次合成一行（半小时巡检一晚上能刷几十块，正常对话被淹）。
 * - 身份用 reminderSeriesKey（label，没 label 退回 note 原文）：自动续期的重复提醒 id 不变，
 *   但会话手动重新 remind_me 挂的那条 id 每次都换，拿 id 分组会把同一件事拆成一堆。
 * - 只合并相邻轮次：别的用户轮次一来就断开，不同提醒不混。
 * - 最新一轮不折，和自动折叠轮次的约定一致：刚跑完那轮的回复不能在看的时候被收走；
 *   下一次触发时它才并进聚合行、计数 +1。单次触发同理保持原样。
 * - 聚合行默认收起，展开才逐次平铺原文与那一轮的回复。
 * 纯函数。
 */
function foldReminderTurns(
  items: TimelineItem[],
  expandedKeys: ReadonlySet<string>
): TimelineItem[] {
  const lastUserIndex = items.findLastIndex((item) => item.kind === 'user' && !item.deliveryState);
  const result: TimelineItem[] = [];
  let index = 0;
  while (index < items.length) {
    const injection = reminderInjectionOf(items[index]);
    const first: InjectedReminder | undefined = injection?.reminders[0];
    if (!injection || !first) {
      result.push(items[index]);
      index += 1;
      continue;
    }
    const seriesKey = reminderInjectionKey(injection);
    const flat: TimelineItem[] = [];
    const turns: Extract<TimelineItem, { kind: 'reminder-turns' }>['turns'] = [];
    let end = index;
    while (end < items.length) {
      const row = items[end];
      if (row.kind === 'user') {
        if (end === lastUserIndex) break;
        const own = reminderInjectionOf(row);
        const ownFirst = own?.reminders[0];
        if (!own || !ownFirst || reminderInjectionKey(own) !== seriesKey) break;
        turns.push({
          key: row.key,
          ...(row.turnId ? { turnId: row.turnId } : {}),
          ...(row.messageIndex !== undefined ? { messageIndex: row.messageIndex } : {}),
          ...(row.timestamp !== undefined ? { at: row.timestamp } : {}),
          ...(row.turnDurationMs !== undefined ? { durationMs: row.turnDurationMs } : {}),
          text: own.body,
          rows: [],
        });
      } else if (REMINDER_RUN_BREAKERS.has(row.kind)) {
        break;
      } else {
        turns.at(-1)?.rows.push(row);
      }
      flat.push(row);
      end += 1;
    }
    if (turns.length < 2) {
      // 单次触发就是现在这一块，别为它多造一层；也是「最新一轮」的出口
      if (flat.length === 0) {
        result.push(items[index] as TimelineItem);
        index += 1;
      } else {
        result.push(...flat);
        index = end;
      }
      continue;
    }
    // key 取最后一条触发：往前加载历史只在这串前面续，key 不变才不会整段重挂
    const key = `${REMINDER_TURNS_PREFIX}${turns[turns.length - 1]?.key}`;
    const expanded = expandedKeys.has(key);
    const { label } = first;
    result.push({
      kind: 'reminder-turns',
      key,
      ...(label ? { label } : {}),
      expanded,
      turns,
    });
    if (expanded)
      for (const turn of turns) {
        result.push({
          kind: 'reminder-turn',
          key: turn.key,
          ...(turn.messageIndex !== undefined ? { messageIndex: turn.messageIndex } : {}),
          ...(turn.at !== undefined ? { at: turn.at } : {}),
          ...(turn.durationMs !== undefined ? { durationMs: turn.durationMs } : {}),
          text: turn.text,
        });
        result.push(...turn.rows);
      }
    index = end;
  }
  return result;
}

function prepareTimeline(
  rawItems: TimelineItem[],
  running: boolean,
  expandedKeys: ReadonlySet<string>,
  prep: TimelinePrep
): {
  sourceItems: TimelineItem[];
  lastUserIndex: number;
  liveFrom: number;
  pureKeptKeys: ReadonlySet<string> | null;
  pureTrimStartTurnId: string | null;
} {
  // 先于轮次折叠配对：折叠会吞掉 turn_discard 而留下投递行
  const items = pairTurnDiscards(rawItems, expandedKeys);
  const autoCollapse = prep.autoCollapseCompletedTurns === true;
  const oldTurnCutoff = prep.oldTurnCutoff;
  const turnOverrides = prep.turnOverrides;
  const pendingPlanKey = prep.pendingPlanKey ?? null;
  // 提醒轮次先聚合：聚合行本身就是「一轮已经收好了」，轮次折叠既不碰它也吞不掉它
  let sourceItems: TimelineItem[] = foldReminderTurns(items, expandedKeys);
  let pureKeptKeys: ReadonlySet<string> | null = null;
  let pureTrimStartTurnId: string | null = null;
  let pureManagedTurnIds: ReadonlySet<string> = new Set();
  if (prep.pureModeKeepTurns !== undefined && prep.pureModeKeepTurns > 0) {
    const expandedTurnIds = new Set<string>();
    if (turnOverrides) {
      for (const [turnId, override] of turnOverrides) {
        if (override.collapsed === false && override.source === 'manual') {
          expandedTurnIds.add(turnId);
        }
      }
    }
    const trimmed = trimPureTurns(sourceItems, prep.pureModeKeepTurns, pendingPlanKey, {
      expandedTurnIds,
      temporaryExpandedTurnIds: prep.temporaryExpandedTurnIds,
      trimStartTurnId: prep.pureModeTrimStartTurnId ?? null,
      pinTrimBoundary: prep.pureModeHoldTrimBoundary === true,
    });
    if (trimmed) {
      sourceItems = trimmed.items;
      pureKeptKeys = trimmed.keptKeys;
      pureTrimStartTurnId = trimmed.trimStartTurnId;
      pureManagedTurnIds = trimmed.managedTurnIds;
    }
  }
  // 正在生成的最新一轮不折叠。自动折叠只作用于历史轮次。压缩标记和错误行不随轮次隐藏。
  // 纯净模式开启时，阈值外的旧轮已由纯裁剪接管：自动折叠不再给这些轮生成冲突的收起条。
  if (autoCollapse || oldTurnCutoff !== undefined || (turnOverrides && turnOverrides.size > 0)) {
    const lastUserIndex = sourceItems.findLastIndex(
      (item) => item.kind === 'user' && !item.deliveryState
    );
    const nextItems: TimelineItem[] = [];
    let idx = 0;
    while (idx < sourceItems.length) {
      const item = sourceItems[idx];
      if (item.kind === 'user') {
        const isLastUser = idx === lastUserIndex;
        let containsPendingPlan = false;
        if (pendingPlanKey) {
          for (
            let scan = idx + 1;
            scan < sourceItems.length && !isTurnBoundary(sourceItems[scan]);
            scan += 1
          ) {
            if (sourceItems[scan]?.key === pendingPlanKey) {
              containsPendingPlan = true;
              break;
            }
          }
        }
        const defaultCollapsed =
          item.canCollapse === true &&
          !containsPendingPlan &&
          ((autoCollapse && !isLastUser) ||
            (oldTurnCutoff !== undefined &&
              item.timestamp !== undefined &&
              item.timestamp < oldTurnCutoff));
        const isPureManaged = pureManagedTurnIds.has(item.turnId ?? item.key);
        const isCollapsed =
          !isPureManaged &&
          !item.deliveryState &&
          !(running && isLastUser) &&
          // 按轮次身份查，不按行 key：老代轮次的行 key 会随上滑翻页重新编号
          (turnOverrides?.get(item.turnId ?? item.key)?.collapsed ?? defaultCollapsed);
        nextItems.push(isCollapsed ? { ...item, collapsed: true } : item);
        idx += 1;
        if (isCollapsed) {
          while (idx < sourceItems.length && !isTurnBoundary(sourceItems[idx])) {
            const hidden = sourceItems[idx];
            if (!isTurnSwallowable(hidden)) nextItems.push(hidden);
            idx += 1;
          }
        }
      } else {
        nextItems.push(item);
        idx += 1;
      }
    }
    sourceItems = nextItems;
  }
  sourceItems = pairExploreFolds(sourceItems, expandedKeys, prep.compact === true);
  const lastUserIndex = sourceItems.findLastIndex(
    (item) => item.kind === 'user' && !item.deliveryState
  );
  // 步骤之间还没有新正文时，尾段仍算进行中。
  const liveFrom = Math.max(
    lastUserIndex,
    sourceItems.findLastIndex((item) => item.kind === 'text')
  );
  return { sourceItems, lastUserIndex, liveFrom, pureKeptKeys, pureTrimStartTurnId };
}

/**
 * 活尾段里已经停下的成员，按段分开。
 * 正在流的思考从这里截断，它前面已经安静的前缀仍然算数。
 */
function quietLiveSegments(
  items: TimelineItem[],
  running: boolean,
  prep: TimelinePrep
): { segments: string[][]; blocked: boolean } | null {
  if (prep.collapseLiveActivity !== true || !running || usesImmediateActivitySummary(prep))
    return null;
  const { sourceItems, liveFrom } = prepareTimeline(items, running, new Set(), prep);
  const readableCards = prep.readableToolCards === true;
  const segments: string[][] = [];
  let blocked = false;
  let i = 0;
  while (i < sourceItems.length) {
    if (!(i > liveFrom) || !isActivityMember(sourceItems[i], readableCards)) {
      i += 1;
      continue;
    }
    const keys: string[] = [];
    let end = i;
    while (end < sourceItems.length && isActivityMember(sourceItems[end], readableCards)) {
      const row = sourceItems[end];
      if (row.kind === 'thinking' && row.streaming) {
        blocked = true;
        break;
      }
      keys.push(activityAnchor(row));
      end += 1;
    }
    if (keys.length > 0) segments.push(keys);
    while (end < sourceItems.length && isActivityMember(sourceItems[end], readableCards)) end += 1;
    i = end;
  }
  if (segments.length === 0) return null;
  return { segments, blocked };
}

export function nextActivityRelease(
  items: TimelineItem[],
  running: boolean,
  prep: TimelinePrep,
  prev: ActivityWitness,
  now: number
): ActivityRelease {
  const plan = quietLiveSegments(items, running, prep);
  if (!plan) return { witness: EMPTY_ACTIVITY_WITNESS, released: new Set(), wakeAt: null };
  const { segments, blocked } = plan;
  const prevHeld = new Set(prev.held);
  const held: string[] = [];
  const pending: string[] = [];
  let releasing = true;
  for (const segment of segments) {
    for (const key of segment) {
      if (releasing && prevHeld.has(key)) held.push(key);
      else {
        releasing = false;
        pending.push(key);
      }
    }
  }
  const releasedNow = new Set(held);
  if (blocked) {
    return {
      witness: { signature: '', closedAt: null, held },
      released: releasedNow,
      wakeAt: null,
    };
  }
  const canGrow = segments.some((segment) => {
    const pendingCount = segment.filter((key) => !releasedNow.has(key)).length;
    return pendingCount > 0 && segment.length >= 2;
  });
  if (pending.length === 0 || !canGrow) {
    return {
      witness: { signature: '', closedAt: null, held },
      released: releasedNow,
      wakeAt: null,
    };
  }
  const signature = pending.join('\0');
  const same = prev.signature === signature && prev.closedAt !== null;
  const at = same ? prev.closedAt : now;
  const due = at + liveActivityFoldDelayMs(prep.liveActivityFoldDelaySec);
  if (now < due) {
    return { witness: { signature, closedAt: at, held }, released: releasedNow, wakeAt: due };
  }
  const nextHeld = [...held, ...pending];
  return {
    witness: { signature: '', closedAt: null, held: nextHeld },
    released: new Set(nextHeld),
    wakeAt: null,
  };
}

function foldPrepared(
  sourceItems: TimelineItem[],
  running: boolean,
  expandedKeys: ReadonlySet<string>,
  compact: boolean,
  collapseCompleted: boolean,
  releasedLive: ReadonlySet<string> | null,
  lastUserIndex: number,
  liveFrom: number,
  heldOpenTools: ReadonlySet<string> | null,
  readableCards: boolean,
  immediate: boolean,
  pureKeptKeys: ReadonlySet<string> | null = null
): TimelineItem[] {
  const pureKept = pureKeptKeys ? (row: TimelineItem): boolean => pureKeptKeys.has(row.key) : null;
  const heldOpen = (row: TimelineItem): boolean =>
    row.kind === 'tool' && heldOpenTools?.has(row.key) === true;
  const cardTool = (row: TimelineItem): boolean =>
    row.kind === 'tool' && usesToolCard(row.name, readableCards);
  const activityAt = (index: number): boolean =>
    collapseCompleted && !(running && index > liveFrom);
  const summarizeAt = (index: number) =>
    immediate && (collapseCompleted || (running && index > liveFrom));
  const releasedPrefixEnd = (index: number): number => {
    if (
      !releasedLive ||
      !running ||
      !(index > liveFrom) ||
      !isActivityMember(sourceItems[index], readableCards)
    ) {
      return index;
    }
    if (heldOpen(sourceItems[index])) return index;
    if (!releasedLive.has(activityAnchor(sourceItems[index]))) return index;
    let end = index;
    while (
      end < sourceItems.length &&
      isActivityMember(sourceItems[end], readableCards) &&
      !heldOpen(sourceItems[end]) &&
      releasedLive.has(activityAnchor(sourceItems[end]))
    ) {
      end += 1;
    }
    return end - index >= 2 ? end : index;
  };
  const inSegment = (s: TimelineItem, index: number): boolean =>
    !pureKept?.(s) &&
    !cardTool(s) &&
    !heldOpen(s) &&
    !showsImageInline(s) &&
    (s.kind === 'thinking' ||
      // 静默行自成一行，不并进「已工作」过程组
      (s.kind === 'tool-group' && !s.notice && activityAt(index)) ||
      (s.kind === 'tool' &&
        (activityAt(index)
          ? s.state === 'ok' &&
            !s.name.startsWith('goal_') &&
            s.name !== 'submit_plan' &&
            !s.artifactCard
          : !compact || isReadOnlyTool(s))));
  const result: TimelineItem[] = [];
  let i = 0;
  while (i < sourceItems.length) {
    const item = sourceItems[i];
    if (summarizeAt(i)) {
      if (!isSummaryRow(sourceItems, i, pureKept ?? undefined)) {
        result.push(...withExploreChildren(item));
        i += 1;
        continue;
      }
      // 同一个组从第一步保持到回答完成。点击组内工具只展开详情，不改变组边界。
      let end = i + 1;
      while (end < sourceItems.length && isSummaryRow(sourceItems, end, pureKept ?? undefined))
        end += 1;
      const segment = mergeAdjacentThinking(sourceItems.slice(i, end));
      result.push(...activitySegment(segment, expandedKeys, running && end - 1 > liveFrom, true));
      i = end;
      continue;
    }
    const prefixEnd = releasedPrefixEnd(i);
    if (prefixEnd > i) {
      result.push(
        ...activitySegment(
          mergeAdjacentThinking(sourceItems.slice(i, prefixEnd)),
          expandedKeys,
          true
        )
      );
      i = prefixEnd;
      continue;
    }
    if (!inSegment(item, i)) {
      result.push(...withExploreChildren(item));
      i += 1;
      continue;
    }
    let end = i;
    while (
      end < sourceItems.length &&
      inSegment(sourceItems[end], end) &&
      releasedPrefixEnd(end) === end
    ) {
      end += 1;
    }
    const segment = mergeAdjacentThinking(sourceItems.slice(i, end));
    if (activityAt(i)) {
      result.push(...activitySegment(segment, expandedKeys));
      i = end;
      continue;
    }
    const liveSegment = !compact && running && lastUserIndex >= 0 && i > lastUserIndex;
    // edit / write / 图片 / todo 是产物，钉在组外。compact 下 running 的只读行仍进组，避免完成后抽动。
    const pinned = (s: TimelineItem): boolean => {
      if (s.kind !== 'tool') return false;
      if (pureKept?.(s)) return true;
      if (
        s.edits !== null ||
        s.writeContent ||
        s.fileChanges?.length ||
        (s.imagePath && s.state !== 'error') ||
        s.name === 'todo' ||
        s.name === 'submit_plan' ||
        s.artifactCard
      )
        return true;
      if (s.state !== 'running' && s.state !== 'reviewing') return false;
      return !(compact && isReadOnlyTool(s));
    };
    const editRows = segment.filter(pinned);
    const groupRows = segment.filter((s) => !pinned(s));
    const toolCount = groupRows.filter((s) => s.kind === 'tool').length;
    if (liveSegment || toolCount < FOLD_MIN_TOOLS) {
      result.push(...segment);
    } else {
      const stats: ToolGroupStats = { commands: 0, reads: 0, searches: 0, others: 0 };
      for (const row of groupRows) {
        if (row.kind === 'tool') classifyTool(row.name, row.summary, stats, compact);
      }
      const key = `group-${segment[0].key}`;
      const expanded = expandedKeys.has(key);
      const summary = toolGroupSummary(groupRows);
      result.push({
        kind: 'tool-group',
        key,
        expanded,
        count: toolCount,
        stats,
        // 运行中的尾段在两次调用之间也算探索中，避免组头在「探索了 / 探索中」间来回跳
        exploring:
          compact &&
          ((running && end === sourceItems.length) ||
            groupRows.some(
              (s) => s.kind === 'tool' && (s.state === 'running' || s.state === 'reviewing')
            )),
        ...(summary ? { summary } : {}),
        children: groupRows,
      });
      // 展开：原始顺序全量平铺；收拢：仅钉住的行跟在组头后
      if (expanded) result.push(...segment);
      else result.push(...editRows);
    }
    i = end;
  }
  // 一轮里只有最后一个过程组仍在进行，被失败工具隔开的已释放段是历史
  let liveKept = false;
  for (let index = result.length - 1; index >= 0; index -= 1) {
    const item = result[index];
    if (item.kind !== 'tool-group' || !item.live) continue;
    if (liveKept) {
      const { live: _live, ...rest } = item;
      result[index] = rest;
    } else liveKept = true;
  }
  return result;
}

/**
 * 工具行分组折叠（折中方案）：
 * - 段 = 连续的 tool/thinking 行（text/user/error 打断）；thinking 收进段内，门槛只数 tool。
 * - 带 diff 的 edit 行不进组，紧跟组头之后平铺（改动是核心产物，不折）。
 * - 默认：running 时最后一个 user 之后的段不折（进行中的轮实时展示）。
 * - compact（对齐 Cursor 的 Explored）：段只收只读工具（read/grep/find/ls/glob），
 *   bash 等其它工具打断段并平铺；live 也折，running 只读行进组，组头标 exploring。
 * - collapseCompletedActivity：已离开活尾段的思考 + 成功工具（含 edit/write/todo）≥2 立刻折成过程组。
 *   失败工具与目标信号打断段。running 且在 liveFrom 之后的尾段不进这个开关。
 * - collapseLiveActivity + 0 秒：普通会话从第一步起折叠，点击摘要按原顺序展开。
 * - 正数延迟：上面那条尾段在工具和思考都结束后再等一段时间，anchor 进入
 *   releasedLiveActivity 才折。已经折起的前缀留在组里，新完成的调用单独再等一段时间。
 *   heldOpenTools 里的工具不进过程组或只读组，左右邻行仍按原规则折。
 *   正在流的思考从安静前缀后面截断，不把前面已经折起的部分重新打开。
 * - 成功配对的 explore_mark → explore_fold 先收成探索组：平时独立成行，完成后并入过程组。
 * - expandedKeys 含组 key 时组头后平铺 children（参与虚拟化）。
 * - 系统回传或插件投递上调用了 silence_turn（或旧静默标记）时，整轮收成一行，默认收起。
 *   插件投递和 buildTimeline 一样开新一轮，连续几条投递算同一轮。
 * - foldToolOnlyTurns：秘书会话里没有实质回复的一轮，工具卡片也收成「已工作」一行。有回复或失败则保持展开。
 * 纯函数。
 */
/** 轮次边界：user 行开始一轮；提醒聚合行与插件投递同样是一轮边界，不被上一轮连坐吞掉 */
function isTurnBoundary(item: TimelineItem): boolean {
  return item.kind === 'user' || item.kind === 'reminder-turns' || item.kind === 'plugin-message';
}

function isTurnStart(item: TimelineItem, previous: TimelineItem | undefined): boolean {
  if (item.kind === 'plugin-message') return previous?.kind !== 'plugin-message';
  return item.kind === 'user' && !item.deliveryState;
}

function isMarkerText(item: TimelineItem): boolean {
  return item.kind === 'text' && isSilentMarker(item.text);
}

function isSubstantialReply(item: TimelineItem): boolean {
  return item.kind === 'text' && item.text.trim().length > 0 && !isSilentMarker(item.text);
}

function visitTools(
  items: readonly TimelineItem[],
  visit: (tool: Extract<TimelineItem, { kind: 'tool' }>) => void
): void {
  for (const item of items) {
    if (item.kind === 'tool') visit(item);
    else if (item.kind === 'tool-group') visitTools(item.children, visit);
  }
}

function toolOnlyGroup(
  rows: TimelineItem[],
  expandedKeys: ReadonlySet<string>,
  notice?: 'patrol' | 'seen'
): TimelineItem[] {
  if (rows.length === 0) return [];
  const stats: ToolGroupStats = { commands: 0, reads: 0, searches: 0, others: 0 };
  let count = 0;
  let thinking = 0;
  let workedMs = 0;
  visitTools(rows, (tool) => {
    classifyTool(tool.name, tool.summary, stats, false);
    count += 1;
    workedMs += tool.durationMs ?? 0;
  });
  for (const row of rows) {
    if (row.kind === 'thinking') {
      thinking += 1;
      workedMs += row.durationMs ?? 0;
    }
  }
  const key = `${notice ? 'silent' : 'group'}-${rows[0].key}`;
  const expanded = expandedKeys.has(key);
  const summary = toolGroupSummary(rows);
  const group: TimelineItem = {
    kind: 'tool-group',
    key,
    expanded,
    count,
    stats,
    exploring: false,
    activity: { thinking, workedMs },
    ...(notice ? { notice } : {}),
    ...(summary && !notice ? { summary } : {}),
    children: rows,
  };
  return expanded ? [group, ...rows] : [group];
}

function silenceNotice(text: string): 'patrol' | 'seen' {
  return /<secretary-schedule>/.test(text) && !/<session-updates>/.test(text) ? 'patrol' : 'seen';
}

function turnCalledSilence(items: readonly TimelineItem[]): boolean {
  let called = false;
  visitTools(items, (tool) => {
    if (tool.name === SILENCE_TURN_TOOL) called = true;
  });
  return called || items.some(isMarkerText);
}

/** 静默回合整轮收起，相邻几轮静默合成一行；秘书的纯工具回合收成过程组。进行中的最后一轮保持展开。 */
function foldSecretarySurface(
  items: TimelineItem[],
  running: boolean,
  expandedKeys: ReadonlySet<string>,
  foldToolOnly: boolean
): TimelineItem[] {
  const result: TimelineItem[] = [];
  let silent: { rows: TimelineItem[]; notice: 'patrol' | 'seen' } | null = null;
  const flushSilent = () => {
    if (silent) result.push(...toolOnlyGroup(silent.rows, expandedKeys, silent.notice));
    silent = null;
  };
  let index = 0;
  while (index < items.length) {
    if (!isTurnStart(items[index], items[index - 1])) {
      flushSilent();
      result.push(items[index]);
      index += 1;
      continue;
    }
    let end = index + 1;
    while (end < items.length && !isTurnStart(items[end], items[end - 1])) end += 1;
    const turn = items.slice(index, end);
    const live = running && end === items.length;
    const quiet = live ? null : silentTurn(turn);
    if (quiet) {
      silent = silent
        ? {
            rows: [...silent.rows, ...quiet.rows],
            notice: silent.notice === 'patrol' && quiet.notice === 'patrol' ? 'patrol' : 'seen',
          }
        : quiet;
    } else {
      flushSilent();
      result.push(...foldSecretaryTurn(turn, live, expandedKeys, foldToolOnly));
    }
    index = end;
  }
  flushSilent();
  return result;
}

/** 系统回传或插件投递开头、本轮调用了 silence_turn（或旧静默标记 / 无输出哨兵收口）的一轮 */
function silentTurn(
  turn: TimelineItem[]
): { rows: TimelineItem[]; notice: 'patrol' | 'seen' } | null {
  const head = turn[0];
  const rest = turn.slice(1);
  const reply = rest.findLast((item) => item.kind === 'text' && item.text.trim().length > 0);
  const noOutput =
    head?.kind === 'user' && reply?.kind === 'text' && isNoOutputUpdateTurn(head.text, reply.text);
  if (!noOutput && !turnCalledSilence(rest)) return null;
  const rows = rest.filter((item) => !isMarkerText(item) && !(noOutput && item === reply));
  if (head?.kind === 'plugin-message') return { rows: [head, ...rows], notice: 'seen' };
  if (head?.kind !== 'user' || !isPureSessionUpdate(head.text)) return null;
  return { rows: [{ ...head, canCollapse: false }, ...rows], notice: silenceNotice(head.text) };
}

function foldSecretaryTurn(
  turn: TimelineItem[],
  live: boolean,
  expandedKeys: ReadonlySet<string>,
  foldToolOnly: boolean
): TimelineItem[] {
  const user = turn[0];
  if (live || user?.kind !== 'user') return turn;
  const rest = turn.slice(1).filter((item) => !isMarkerText(item));
  if (!foldToolOnly || rest.some(isSubstantialReply)) return turn;
  // 后台轮次的记忆卡片随组收起；用户自己发起的留在组外
  const keepReceipts = !isPureSessionUpdate(user.text);
  const isKept = (item: TimelineItem) => keepReceipts && item.kind === 'memory-receipt';
  let failed = false;
  let viewedImage = false;
  let count = 0;
  visitTools(rest, (tool) => {
    count += 1;
    if (tool.state !== 'ok') failed = true;
    if (tool.image) viewedImage = true;
  });
  // 看过的图要留在时间线上给用户看，这一轮不收成纯工具组
  if (failed || viewedImage || count < 1) return turn;
  const foreign = rest.some(
    (item) =>
      item.kind !== 'tool' &&
      item.kind !== 'thinking' &&
      item.kind !== 'tool-group' &&
      item.kind !== 'memory-receipt'
  );
  if (foreign) return turn;
  return [
    { ...user, canCollapse: false },
    ...toolOnlyGroup(
      rest.filter((item) => !isKept(item)),
      expandedKeys
    ),
    ...rest.filter(isKept),
  ];
}

export function foldTimeline(
  items: TimelineItem[],
  running: boolean,
  expandedKeys: ReadonlySet<string>,
  options: TimelineFoldOptions = {},
  meta?: TimelineFoldMeta
): TimelineItem[] {
  const surfaced = foldSecretarySurface(
    items.map((item) =>
      item.kind === 'resumed-reply' ? { ...item, expanded: expandedKeys.has(item.key) } : item
    ),
    running,
    expandedKeys,
    options.foldToolOnlyTurns === true
  );
  const { sourceItems, lastUserIndex, liveFrom, pureKeptKeys, pureTrimStartTurnId } =
    prepareTimeline(surfaced, running, expandedKeys, options);
  if (meta) meta.pureTrimStartTurnId = pureTrimStartTurnId;
  const readableCards = options.readableToolCards === true;
  const merged = mergeRuns(
    sourceItems,
    (name) => usesToolCard(name, readableCards),
    (head, rest) => {
      if (head.kind !== 'tool') return head;
      return {
        ...head,
        cardPeers: rest.flatMap((item) =>
          item.kind === 'tool'
            ? [
                {
                  key: item.key,
                  args: item.args ?? null,
                  output: item.output,
                  state: item.state,
                  ...(item.image ? { image: item.image } : {}),
                },
              ]
            : []
        ),
      };
    }
  );
  const releasedLive =
    options.collapseLiveActivity === true ? (options.releasedLiveActivity ?? null) : null;
  return foldPrepared(
    merged,
    running,
    expandedKeys,
    options.compact === true,
    options.collapseCompletedActivity === true,
    releasedLive,
    lastUserIndex,
    liveFrom,
    options.heldOpenTools ?? null,
    readableCards,
    usesImmediateActivitySummary(options),
    pureKeptKeys
  );
}
