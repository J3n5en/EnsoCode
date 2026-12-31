import {
  buildSessionContext,
  type ExtensionAPI,
  type ExtensionContext,
  estimateTokens,
  type InlineExtension,
  type SessionBeforeCompactEvent,
  type SessionCompactEvent,
  type SessionEntry,
  type TurnEndEvent,
} from '@earendil-works/pi-coding-agent';
import type { CompactGate } from './compactGate';
import { calculateContextTokens, calculatePromptTokens, type UsageLike } from './contextUsage';
import { auditSummaryGaps, extractCompactFacts } from './ensoCompact/extract';
import { normalizeMessages, textOf, toolCallBlocks } from './ensoCompact/serialize';
import { appendGapAuditToSummary } from './ensoCompact/summarize';
import type {
  AgentMessage,
  ArtifactStore,
  CompactBranchEntry,
  CompactFacts,
  FileOpsLike,
} from './ensoCompact/types';
import { systemReminderBlock } from './systemReminder';
import { ARTIFACT_URI_SCHEME } from './toolOutputBudget';

export type { ArtifactStore } from './ensoCompact/types';

export const ARCHIVE_SECTION_HEADING = '## Transcript Archive';
const ARCHIVE_ID_PREFIX = 'compact-archive-';
/** 补齐后的摘要：pi 先落盘压缩条目再发 session_compact，改内存条目写不回 jsonl，另记一条供重开时还原 */
const ENRICHED_SUMMARY_ENTRY = 'enso-compact-enriched-summary';
const MAX_RESUME_ITEMS = 5;
const MAX_OPEN_LOOP_ITEMS = 3;

export interface PreparedContinuity {
  archiveUri?: string;
  facts: CompactFacts;
  sourceText: string;
  tokensBefore: number;
  threshold?: number;
}

export interface CompactContinuityOptions {
  /** 复用现有 ToolOutputBudget 落盘，支持延迟 getter 以便与 supervisor 初始化顺序解耦 */
  artifactStore?: ArtifactStore | (() => ArtifactStore | undefined);
  /** 可选门控实例：挂载时自动接入 turn_end 校准、model_select 重置与防抖动门控 */
  gate?: CompactGate;
  /** 仅测试注入时钟 */
  now?: () => number;
}

const preparedByPreparation = new WeakMap<object, PreparedContinuity>();

export function getPreparedContinuity(
  preparation: object | undefined
): PreparedContinuity | undefined {
  return preparation ? preparedByPreparation.get(preparation) : undefined;
}

function resolveArtifactStore(
  store: ArtifactStore | (() => ArtifactStore | undefined) | undefined
): ArtifactStore | undefined {
  if (!store) return undefined;
  return typeof store === 'function' ? store() : store;
}

/** 将压缩前的原始轮次格式化为无损可读归档文本，供模型后续通过 grep/read 按需查证 */
export function formatVerbatimTranscript(messages: readonly AgentMessage[]): string {
  const sections: string[] = [];
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i] as {
      role?: string;
      content?: unknown;
      toolName?: string;
      toolCallId?: string;
      isError?: boolean;
    };
    const role = msg.role ?? 'unknown';
    const parts: string[] = [];
    const text = textOf(msg.content).trim();
    if (text) parts.push(text);
    for (const call of toolCallBlocks(msg.content)) {
      const args = call.arguments ? JSON.stringify(call.arguments) : '{}';
      parts.push(`[toolCall ${call.name}#${call.id}] ${args}`);
    }
    if (parts.length === 0) continue;
    const header =
      role === 'toolResult'
        ? `[${i + 1}] toolResult(${msg.toolName ?? 'tool'}${msg.isError ? ', error' : ''})`
        : `[${i + 1}] ${role}`;
    sections.push(`${header}\n${parts.join('\n')}`);
  }
  return sections.join('\n\n---\n\n');
}

let archiveCounter = 0;

/** 通过 ToolOutputBudget 兼容接口归档压缩前原文，返回 enso-artifact:// URI；失败时静默返回 undefined */
export function archivePreCompactionTranscript(
  messages: readonly AgentMessage[],
  store: ArtifactStore | undefined,
  now: () => number = Date.now,
  /** 上次压缩没成时留下的归档：直接覆盖，卡在阈值上反复失败也只占一份 */
  reuseUri?: string
): { uri?: string; text: string } {
  const text = formatVerbatimTranscript(messages);
  if (!text || !store) return { text };
  archiveCounter = (archiveCounter + 1) % 1_000_000;
  const id =
    reuseUri?.slice(ARTIFACT_URI_SCHEME.length) ?? `${ARCHIVE_ID_PREFIX}${now()}-${archiveCounter}`;
  try {
    const uri = store.write(id, text);
    return uri.startsWith(ARTIFACT_URI_SCHEME) ? { uri, text } : { text };
  } catch {
    return { text };
  }
}

/**
 * 在摘要末尾追加无损原文归档指针（同一归档幂等）。摘要模型会把上一次的归档段落抄过来，
 * 那指向更早的一段原文，不能当成本次已有指针。
 */
export function appendArchivePointer(summary: string, archiveUri: string | undefined): string {
  const trimmed = summary.trim();
  if (!archiveUri || trimmed.includes(`${archiveUri}\``)) return trimmed;
  const pointer = [
    ARCHIVE_SECTION_HEADING,
    `This summary is lossy. The verbatim pre-compaction transcript is archived at \`${archiveUri}\`.`,
    `Recover exact details with \`grep(path="${archiveUri}", pattern)\` or \`read(path="${archiveUri}", offset, limit)\`.`,
  ].join('\n');
  return trimmed ? `${trimmed}\n\n${pointer}` : pointer;
}

function extractSectionBullets(summary: string, heading: string): string[] {
  const target = heading.trim().toLowerCase();
  const lines = summary.split('\n');
  let inside = false;
  const items: string[] = [];
  for (const rawLine of lines) {
    const headingMatch = /^##\s+(.+)$/.exec(rawLine.trim());
    if (headingMatch) {
      if (inside) break;
      inside = headingMatch[1].trim().toLowerCase().startsWith(target);
      continue;
    }
    if (!inside) continue;
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const cleaned = line.replace(/^(?:[-*+]\s*(?:\[[ xX]\]\s*)?|\d+[.)]\s*)/, '').trim();
    if (
      cleaned &&
      !/^\(none/i.test(cleaned) &&
      !/^none$/i.test(cleaned) &&
      !/^\(maintained in working state\)$/i.test(cleaned)
    ) {
      items.push(cleaned);
    }
  }
  return items;
}

function uniqueBounded(items: string[], max: number): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    const trimmed = item.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
    if (out.length >= max) break;
  }
  return out;
}

/** 构造压缩后的一次性续作提示（standard 与 smart 共用） */
export function buildPostCompactionResumeHint(input: {
  facts?: CompactFacts;
  summary?: string;
  archiveUri?: string;
  /** 下一次请求回应的是用户刚发的话：旧任务只作背景，不能把模型从新要求上拉走 */
  answeringUser?: boolean;
}): string {
  const lines: string[] = [
    input.answeringUser
      ? 'Context was compacted. Follow the latest user message; the items below are background from earlier work. Do not redo completed work.'
      : 'Context was compacted. Continue the active unfinished task; do not restart from scratch or redo completed work.',
  ];
  const fromTodos = input.facts?.activeTodos ?? [];
  const fromSummary = input.summary
    ? [
        ...extractSectionBullets(input.summary, 'Active Work'),
        ...extractSectionBullets(input.summary, 'Next Steps'),
      ]
    : [];
  const nextItems = uniqueBounded([...fromTodos, ...fromSummary], MAX_RESUME_ITEMS);
  if (nextItems.length > 0) {
    lines.push('Active work / next steps:');
    for (const item of nextItems) lines.push(`- ${item}`);
  }
  const loops = uniqueBounded(input.facts?.openLoops ?? [], MAX_OPEN_LOOP_ITEMS);
  if (loops.length > 0) {
    lines.push('Open loops:');
    for (const loop of loops) lines.push(`- ${loop}`);
  }
  if (input.archiveUri) {
    lines.push(
      `Lossy summary archive: \`${input.archiveUri}\` (use grep/read if exact pre-compaction details are needed).`
    );
  }
  return lines.join('\n');
}

/**
 * 将压缩后续作提示作为一次性 `<system-reminder>` 注入当前上下文视图（不改写持久历史），
 * 根据尾消息类型选择安全落点，避免破坏 user/assistant 交替约束。
 */
export function injectResumeHintIntoContext(
  messages: readonly AgentMessage[],
  hint: string,
  now: () => number = Date.now
): AgentMessage[] {
  if (!hint.trim() || messages.length === 0) return [...messages];
  const reminder = systemReminderBlock(hint.trim());
  const copy = [...messages];
  const lastIndex = copy.length - 1;
  const last = copy[lastIndex] as unknown as Record<string, unknown>;
  const role = typeof last?.role === 'string' ? last.role : '';

  if (role === 'compactionSummary' && typeof last.summary === 'string') {
    copy[lastIndex] = {
      ...last,
      summary: `${last.summary.trimEnd()}\n\n${reminder}`,
    } as unknown as AgentMessage;
    return copy;
  }

  if (role === 'user' || role === 'toolResult') {
    if (typeof last.content === 'string') {
      copy[lastIndex] = {
        ...last,
        content: `${last.content}\n\n${reminder}`,
      } as unknown as AgentMessage;
      return copy;
    }
    if (Array.isArray(last.content)) {
      copy[lastIndex] = {
        ...last,
        content: [...last.content, { type: 'text', text: reminder }],
      } as unknown as AgentMessage;
      return copy;
    }
  }

  // 尾消息是 assistant 或其它非 user/toolResult 类型时，附加非展示 custom 消息（convertToLlm 会转为 user）
  copy.push({
    role: 'custom',
    customType: 'compaction-resume-hint',
    content: reminder,
    display: false,
    timestamp: now(),
  } as unknown as AgentMessage);
  return copy;
}

/** 对已生成的摘要做代码校验缺口审计并补齐无损归档指针（对 standard / smart 均幂等） */
export function enrichCompactedSummary(summary: string, continuity: PreparedContinuity): string {
  // smart 自己审计并挂过本次归档：再审一遍会把首轮上限之外的标识符又补成第二段
  if (continuity.archiveUri && summary.includes(`${continuity.archiveUri}\``)) return summary;
  let enriched = summary.trim();
  const audit = auditSummaryGaps(enriched, continuity.facts, {
    sourceText: continuity.sourceText,
  });
  if (audit.hasGaps) {
    enriched = appendGapAuditToSummary(enriched, audit);
  }
  enriched = appendArchivePointer(enriched, continuity.archiveUri);
  return enriched;
}

function messagesBeingCompacted(event: SessionBeforeCompactEvent): AgentMessage[] {
  const prep = event.preparation as typeof event.preparation & {
    messagesToSummarize?: unknown[];
    turnPrefixMessages?: unknown[];
  };
  if (Array.isArray(prep.messagesToSummarize)) {
    // 切点落在一轮中间时，这一轮的前半段单独放在 turnPrefixMessages，同样会被压掉
    return normalizeMessages([...prep.messagesToSummarize, ...(prep.turnPrefixMessages ?? [])]);
  }
  const branch = Array.isArray(event.branchEntries)
    ? (event.branchEntries as unknown as CompactBranchEntry[])
    : [];
  const cut = branch.findIndex((entry) => entry.id === prep.firstKeptEntryId);
  const head = cut > 0 ? branch.slice(0, cut) : branch;
  return normalizeMessages(head);
}

/** 按 pi 的投影估算当前上下文：分支里已被压掉的旧条目不计入 */
function estimateContextTokens(ctx: ExtensionContext): number {
  const branch = ctx.sessionManager.getBranch();
  return buildSessionContext(branch, branch.at(-1)?.id ?? null).messages.reduce(
    (total, message) => total + estimateTokens(message),
    0
  );
}

/** 重开会话后把补齐过的摘要还原到内存条目，与压缩当时一致 */
function restoreEnrichedSummaries(entries: readonly SessionEntry[]): Map<string, string> {
  const restored = new Map<string, string>();
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  for (const entry of entries) {
    if (entry.type !== 'custom' || entry.customType !== ENRICHED_SUMMARY_ENTRY) continue;
    const data = entry.data as { compactionId?: unknown; summary?: unknown } | undefined;
    if (typeof data?.compactionId !== 'string' || typeof data.summary !== 'string') continue;
    const target = byId.get(data.compactionId);
    if (target?.type !== 'compaction' || target.summary === data.summary) continue;
    restored.set(target.summary, data.summary);
    target.summary = data.summary;
  }
  return restored;
}

function measuredTokensFromTurn(event: TurnEndEvent): number | undefined {
  const msg = event.message as
    | { role?: string; stopReason?: string; usage?: UsageLike }
    | undefined;
  if (msg?.role !== 'assistant' || msg.stopReason === 'error' || msg.stopReason === 'aborted') {
    return undefined;
  }
  if (!msg.usage) return undefined;
  const prompt = calculatePromptTokens(msg.usage);
  return prompt > 0 ? prompt : calculateContextTokens(msg.usage);
}

function positiveWindow(ctx: ExtensionContext): number {
  const fromUsage = ctx.getContextUsage?.()?.contextWindow;
  if (typeof fromUsage === 'number' && Number.isFinite(fromUsage) && fromUsage > 0)
    return fromUsage;
  const fromModel = (ctx.model as { contextWindow?: unknown } | undefined)?.contextWindow;
  return typeof fromModel === 'number' && Number.isFinite(fromModel) && fromModel > 0
    ? fromModel
    : 0;
}

/**
 * 覆盖默认 standard 与 smart 两种策略的压缩连续性扩展：
 * 1. 压缩前归档无损原文至 enso-artifact:// 并提取扩展标识符与事实；
 * 2. 压缩后补齐代码校验缺口审计 + 有损摘要原文归档指针，重开会话后还原；
 * 3. 压后下一轮上下文注入一次性续作提示（不落盘、不重复）；
 * 4. 可选挂载 CompactGate，完成 wireToEstimateRatio 校准、跨家族重置与防抖动门控。
 */
export function compactContinuityExtension(
  options: CompactContinuityOptions = {}
): InlineExtension {
  const now = options.now ?? Date.now;
  return {
    name: 'enso-compact-continuity',
    hidden: true,
    factory: (pi: ExtensionAPI) => {
      let pendingContinuity: PreparedContinuity | undefined;
      let pendingResumeHint: Parameters<typeof buildPostCompactionResumeHint>[0] | undefined;
      let unusedArchiveUri: string | undefined;
      let restored = false;
      let estimatedAtCompaction: number | undefined;

      /** 返回 原摘要 -> 补齐后摘要；只在本次会话打开后做一次 */
      const restoreOnce = (ctx: ExtensionContext): Map<string, string> => {
        if (restored) return new Map();
        restored = true;
        return restoreEnrichedSummaries(ctx.sessionManager?.getEntries?.() ?? []);
      };

      pi.on('turn_end', (event, ctx) => {
        if (!options.gate) return;
        const measured = measuredTokensFromTurn(event);
        if (measured === undefined) return;
        const estimated = estimateContextTokens(ctx);
        if (measured > 0 && estimated > 0) {
          options.gate.observeUsage(measured, estimated, ctx.model);
        }
        // 门控只在触线时才被询问，压后是否真的降下来要在这里看；供应商不报用量时用估算
        const added = Math.max(0, estimated - (estimatedAtCompaction ?? estimated));
        estimatedAtCompaction = undefined;
        options.gate.observeContext(measured > 0 ? measured : estimated, added);
      });

      pi.on('model_select', (_event, ctx) => {
        options.gate?.onModelChange(ctx.model);
      });

      pi.on('session_before_compact', (event: SessionBeforeCompactEvent, ctx: ExtensionContext) => {
        // 重开后还没发过请求就压缩：pi 备料时用的是未补齐的旧摘要
        const previous = event.preparation.previousSummary;
        const enrichedPrevious = previous && restoreOnce(ctx).get(previous);
        if (enrichedPrevious) event.preparation.previousSummary = enrichedPrevious;

        const contextWindow = positiveWindow(ctx);
        const reserveTokens = event.preparation.settings?.reserveTokens;
        // pi 的触发线：窗口减去用户设置的预留
        const threshold =
          contextWindow > 0 && reserveTokens !== undefined
            ? Math.max(0, contextWindow - reserveTokens)
            : undefined;

        if (options.gate && contextWindow > 0) {
          const measuredTokens =
            event.preparation.tokensBefore > 0 ? event.preparation.tokensBefore : undefined;
          const decision = options.gate.evaluate({
            reason: event.reason,
            contextWindow,
            estimatedTokens: measuredTokens ?? estimateContextTokens(ctx),
            measuredTokens,
            calibrate: false,
            model: ctx.model,
            threshold,
          });
          // 何时该压由 pi 按用户的 reserveTokens 判定，门控只负责拦下压了也降不下来的重复压缩
          if (!decision.allow && decision.reason === 'thrash_suspended') {
            pendingContinuity = undefined;
            return { cancel: true };
          }
        }

        const prep = event.preparation as typeof event.preparation & { fileOps?: FileOpsLike };
        const messages = messagesBeingCompacted(event);
        const facts = extractCompactFacts(messages, prep.fileOps);
        const store = resolveArtifactStore(options.artifactStore);
        const archived = archivePreCompactionTranscript(messages, store, now, unusedArchiveUri);
        unusedArchiveUri = archived.uri;
        const prepared: PreparedContinuity = {
          archiveUri: archived.uri,
          facts,
          sourceText: archived.text,
          tokensBefore: event.preparation.tokensBefore,
          threshold,
        };
        pendingContinuity = prepared;
        preparedByPreparation.set(event.preparation as object, prepared);
        return undefined;
      });

      pi.on('session_compact', (event: SessionCompactEvent, ctx: ExtensionContext) => {
        const continuity = pendingContinuity;
        pendingContinuity = undefined;
        unusedArchiveUri = undefined;

        if (continuity && event.compactionEntry) {
          const enriched = enrichCompactedSummary(event.compactionEntry.summary, continuity);
          if (enriched !== event.compactionEntry.summary) {
            event.compactionEntry.summary = enriched;
            try {
              pi.appendEntry(ENRICHED_SUMMARY_ENTRY, {
                compactionId: event.compactionEntry.id,
                summary: enriched,
              });
            } catch (error) {
              console.warn('[compact-continuity] failed to persist the enriched summary:', error);
            }
          }
        }

        pendingResumeHint = {
          facts: continuity?.facts,
          summary: event.compactionEntry?.summary,
          archiveUri: continuity?.archiveUri,
        };

        if (options.gate) {
          estimatedAtCompaction = estimateContextTokens(ctx);
          options.gate.recordOutcome({
            succeeded: true,
            tokensBefore: continuity?.tokensBefore ?? event.compactionEntry?.tokensBefore ?? 0,
            threshold: continuity?.threshold,
          });
        }
      });

      // 摘要请求失败、用户取消或压缩策略自己放弃：不挂起门控，下次触线照常再试
      pi.on('session_compact_failed', () => {
        pendingContinuity = undefined;
      });

      pi.on('context', (event, ctx) => {
        let messages = event.messages;
        const summaries = restoreOnce(ctx);
        if (summaries.size > 0) {
          messages = messages.map((message) =>
            message.role === 'compactionSummary' && summaries.has(message.summary)
              ? { ...message, summary: summaries.get(message.summary) ?? message.summary }
              : message
          );
        }
        const hint = pendingResumeHint;
        pendingResumeHint = undefined;
        if (hint) {
          // 插件可能在用户消息后面再附消息，按最近一条对话消息判断
          const latest = messages.findLast((message) =>
            ['user', 'assistant', 'toolResult'].includes(message.role)
          );
          messages = injectResumeHintIntoContext(
            messages as unknown as AgentMessage[],
            buildPostCompactionResumeHint({ ...hint, answeringUser: latest?.role === 'user' }),
            now
          ) as unknown as typeof event.messages;
        }
        return messages === event.messages ? undefined : { messages };
      });

      pi.on('session_shutdown', () => {
        pendingContinuity = undefined;
        pendingResumeHint = undefined;
      });
    },
  };
}
