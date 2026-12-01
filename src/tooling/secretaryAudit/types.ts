/**
 * 秘书通知质量检查的共享数据契约。
 * 抽取（extract.ts）产出 InboundTurn，规则审计、金标评审与决策回放都按此读取。
 */

export type TurnOrigin =
  | 'typed'
  | 'channel-user'
  | 'user-other'
  | 'system'
  | 'plugin-owner'
  | 'plugin-system';

export type Reaction = 'speak' | 'silence' | 'tools-only' | 'none';

export type InboundEventTag =
  | 'session-updates'
  | 'secretary-schedule'
  | 'secretary-todo'
  | 'secretary-message'
  | 'secretary-trigger'
  | 'secretary-flush'
  | 'plugin';

export interface InboundEvent {
  tag: InboundEventTag;
  /** goal-complete / turn-ended / failed / stalled / proposal / leftover / needs-user / ask-relay / flush / todo / pr_ready / ci_failed / pr_merged_closed / poll-failed / telegram ... */
  kind: string;
  session: string | null;
  head: string;
  body: string;
  pluginId: string | null;
  /** 事件正文含宿主「核验：」行 */
  hostVerified: boolean;
}

export interface ToolCall {
  id: string;
  name: string;
  args: unknown;
  resultText: string | null;
  isError: boolean;
  atMs: number;
  /** secretaryRequestKey(op, params)；非秘书 op 为 null */
  requestKey: string | null;
}

export type Step = { type: 'tool'; call: ToolCall } | { type: 'text'; text: string; atMs: number };

export interface TurnUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
  calls: number;
}

export interface InboundTurn {
  /** `${member}:${conversationId}:${entryId}`，稳定唯一 */
  key: string;
  /** 'default' | 's-xxxxxxxx' */
  member: string;
  conversationId: string;
  generation: number;
  sessionFile: string;
  entryId: string;
  tsMs: number;
  endMs: number;
  durationMs: number;
  origin: TurnOrigin;
  role: 'owner' | 'external' | null;
  pluginId: string | null;
  rawText: string;
  events: InboundEvent[];
  steps: Step[];
  finalText: string;
  reaction: Reaction;
  silence: boolean;
  usage: TurnUsage;
  model: string | null;
  /** 分叉会话复制来的重复回合，统计时剔除 */
  forkDuplicate: boolean;
}
