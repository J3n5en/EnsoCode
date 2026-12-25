import type { ProjectedMessage } from '@shared/types/agent';

/** 单轮序列里最多连续自动续推 4 次，避免模型反复口头承诺陷入死循环。 */
export const MAX_DEFERRED_CONTINUES = 4;

/** 模型承诺动手却没调工具时的临时续推提示（只进恢复轮请求上下文，不落盘）。 */
export const DEFERRED_CONTINUE_NUDGE = [
  'You stated an intention to take action, but stopped without invoking any tool.',
  'Proceed immediately: invoke the needed tools or complete the work directly instead of announcing what you will do next.',
].join(' ');

export interface DeferredContinueOptions {
  /** Plan 模式下允许只输出规划而不调写工具，禁止自动续推。 */
  isPlanMode?: boolean;
}

/** 尾部问句 / 询问用户确认：不应自动续推 */
const QUESTION_TAIL_PATTERNS: readonly RegExp[] = [
  /[?？]\s*$/,
  /\b(?:would you like|do you want|should i|shall i|can you confirm|please confirm|could you clarify|let me know which|which (?:option|approach|one) (?:would|do) you)\b/i,
  /(?:是否需要|需要我|要不要|请确认|可以吗|好吗|对吗|行吗|你希望|您希望|请问|告诉我是否)/,
];

/** 条件式提议 / 等待用户授权：不应自动续推 */
const CONDITIONAL_PATTERNS: readonly RegExp[] = [
  /\b(?:if you(?:'d| would)?\s+(?:like|want|prefer|need|wish)|if needed|whenever you(?:'re| are) ready|just (?:let me know|say|tell me)|once you confirm|after you confirm|pending your (?:approval|confirmation)|let me know if)\b/i,
  /(?:如果(?:你|您)(?:想|需要|希望|愿意|确认)|若(?:你|您)?需要|如有需要|如需(?:我|进一步)?|等你确认|待你确认|你确认后|您确认后|只要你说|告诉我一声)/,
];

/** 明确收尾 / 移交用户：不应自动续推 */
const WRAPUP_HANDOFF_PATTERNS: readonly RegExp[] = [
  /\b(?:feel free to|happy to help|hope this helps|all done|that(?:'s| is) all|over to you|ready for (?:your )?review|in summary|to summarize|here is (?:a |the )?summary)\b/i,
  /(?:已完成|已经完成|全部完成|总结如下|以上(?:是|就是|为)|如有其他问题|有问题随时|请查看|请验收|请审阅|交给你|交给您)/,
];

/** 明显是总结/列表标题的冒号结尾（不是“我去查一下：”这种行动前导） */
const WRAPUP_COLON_PATTERNS: readonly RegExp[] = [
  /\b(?:summary|conclusion|recap|result|results|changes|notes|next steps|recommendations|options)\s*:\s*$/i,
  /(?:总结|结论|结果|改动|变更|说明|建议|注意|下一步建议|可选方案)\s*[:：]\s*$/,
];

/** 英文“承诺马上执行”尾部表达 */
const EN_INTENT_PATTERNS: readonly RegExp[] = [
  /\b(?:let me|i(?:'ll| will| am going to|'m going to)|now\s+(?:let me|i(?:'ll| will))|next(?:,)?\s+(?:let me|i(?:'ll| will)))\s+(?:first\s+|quickly\s+|now\s+)?(?:check|inspect|look(?:\s+(?:at|into|up))?|read|search|find|examine|investigate|review|verify|run|test|execute|open|fetch|grep|scan|trace|debug|analyze|analyse|explore|dig\s+into|pull\s+up|grab|start|proceed|edit|update|fix|implement|create|write|modify|apply|patch|build|install)\b/i,
  /\b(?:checking|inspecting|looking\s+(?:at|into)|reading|searching|investigating|running|verifying|analyzing|analysing|fetching|opening|debugging|fixing|updating|implementing)\s+(?:the|this|that|your|now|it|them|for\b|into\b)[^.?!\n]{0,100}[.…]*$/i,
  /\b(?:starting|proceeding)\s+(?:now|with|to)\b[^.?!\n]{0,100}[.…]*$/i,
  /\b(?:on it|working on it|taking a look|having a look)\b[.!…]*$/i,
];

/** 中文“承诺马上执行”尾部表达（显式避开过去完成态如“我已经检查了”） */
const ZH_INTENT_PATTERNS: readonly RegExp[] = [
  /(?:接下来|下面|现在|马上|这就|先)(?:我)?(?:来|去)?(?:看|查|检查|查看|检索|搜索|读|阅读|找|排查|分析|调试|测试|运行|执行|验证|核实|核对|打开|获取|改|修改|修复|实现|编写|更新|处理|试一下|跑一下|看一下|查一下|找一下|读一下|测一下|跑一遍)/,
  /(?:我|让我)(?:先|来|这就|马上|现在|接着|继续|再去|去)?(?:来)?(?:看一下|查一下|找一下|读一下|测一下|跑一下|试一下|看下|查下|看看|查查|检查|查看|排查|分析|调试|验证|核实|打开|读取|搜索|检索|修改|修复|实现|运行|执行|处理|跟进)/,
  /正在(?:查看|检查|排查|分析|读取|搜索|检索|运行|测试|验证|调试|修复|修改|处理)/,
];

/** 中文过去完成态守卫：避免把“我已检查完成”误判成即将行动 */
const ZH_COMPLETED_TAIL_RE =
  /(?:已经|已|刚才|刚刚)[^。！？\n]{0,24}(?:检查|查看|排查|分析|修改|修复|运行|测试|验证|处理|读取|搜索)(?:完|完毕|完成|好|过|了)/;

function visibleTextOf(message: ProjectedMessage): string {
  const chunks: string[] = [];
  for (const part of message.content) {
    if (part.type === 'text' && part.text) chunks.push(part.text);
  }
  return chunks.join('\n').trim();
}

function endsWithCodeFence(text: string): boolean {
  return /```[^\n]*\s*$/.test(text);
}

/** 取末尾最后 1-2 个非空行/句，作为判断“停在行动承诺上”的焦点窗口。 */
function trailingFocus(text: string): string {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length === 0) return '';
  const tailLines = lines.slice(-2).join(' ');
  return tailLines.length > 260 ? tailLines.slice(-260) : tailLines;
}

function lastSentence(text: string): string {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const lastLine = lines.at(-1) ?? '';
  const parts = lastLine
    .split(/(?<=[.!?。！？])\s+/)
    .map((part) => part.trim())
    .filter(Boolean);
  return parts.at(-1) ?? lastLine;
}

function endsWithActionColon(text: string): boolean {
  if (!/[:：]\s*$/.test(text)) return false;
  // 排除 URL（https://）与明显总结/列表标题冒号
  if (/:\/\/\s*$/.test(text)) return false;
  if (WRAPUP_COLON_PATTERNS.some((pattern) => pattern.test(text))) return false;
  // 冒号前应有字母、数字、中文或反引号/括号
  return /[\p{L}\p{N}`)\]]\s*[:：]\s*$/u.test(text);
}

/**
 * 判断 assistant 正常收尾但未调用任何工具时，是否属于「承诺马上动手却提前停住」：
 * - 严格排除 Plan 模式、空回复（由 silentTurn 处理）、问句、条件提议、明确收尾/移交、代码块结尾；
 * - 命中尾部冒号或中英文行动承诺短语时返回 true。
 */
export function shouldAutoContinueDeferredTurn(
  message: ProjectedMessage | undefined,
  options: DeferredContinueOptions = {}
): boolean {
  if (options.isPlanMode) return false;
  if (message?.role !== 'assistant') return false;
  if (message.stopReason === 'error' || message.stopReason === 'aborted') return false;
  for (const part of message.content) {
    if (part.type === 'toolCall' || part.type === 'image') return false;
  }

  const text = visibleTextOf(message);
  if (!text) return false;
  if (endsWithCodeFence(text)) return false;

  const focus = trailingFocus(text);
  const sentence = lastSentence(text);

  if (QUESTION_TAIL_PATTERNS.some((pattern) => pattern.test(sentence))) return false;
  if (CONDITIONAL_PATTERNS.some((pattern) => pattern.test(focus))) return false;
  if (WRAPUP_HANDOFF_PATTERNS.some((pattern) => pattern.test(sentence))) return false;

  if (endsWithActionColon(sentence)) return true;

  if (EN_INTENT_PATTERNS.some((pattern) => pattern.test(sentence))) return true;

  if (
    !ZH_COMPLETED_TAIL_RE.test(sentence) &&
    ZH_INTENT_PATTERNS.some((pattern) => pattern.test(sentence))
  ) {
    return true;
  }

  return false;
}
