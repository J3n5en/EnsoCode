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

/**
 * 要等别的事发生才动手（后台任务、CI、用户操作、某个条件）：这一轮就该停在这里，续推只会让模型空转轮询。
 */
const WAITING_PATTERNS: readonly RegExp[] = [
  /\b(?:when|once|after|until|as soon as|whenever|if|unless|later|tomorrow|in the background|on request|tell me|say the word|let me know|you\s+(?:point|give|send|share|name|pick|choose))\b/i,
  /(?:等|待)[^。！？\n]{0,30}(?:后|再|就)|(?:完成|结束|通过|合并|部署|上线|跑完|出来)(?:之|以)?后|后(?:再|就|告诉|通知|汇报)|才(?:能|可以|会)|明天|稍后|改天|以后|下次|后台|如果|若|一旦|的话|有(?:问题|需要)/,
];

const EN_ACTION =
  '(?:check|inspect|look(?:\\s+(?:at|into|up))?|read|search|find|examine|investigate|review|verify|run|test|execute|open|fetch|grep|scan|trace|debug|analy[sz]e|explore|dig\\s+into|pull\\s+up|grab|start|proceed|edit|update(?!\\s+you\\b)|fix|implement|create|write|modify|apply|patch|build|install)';

/** 英文“承诺马上执行”：必须是第一人称将来式开头的分句，或整句就是进行时播报 */
const EN_INTENT_PATTERNS: readonly RegExp[] = [
  new RegExp(
    `(?:^|[,.;:!—–-]\\s*|\\b(?:now|next|first|then|so|and|ok(?:ay)?|sure|great|alright)\\s+)(?:let me|i(?:['’]ll| will| am going to|['’]m going to))\\s+(?:(?:first|quickly|now|then|also|just)\\s+)*${EN_ACTION}\\b`,
    'i'
  ),
  /^(?:ok(?:ay)?[,.]?\s+|sure[,.]?\s+|got it[,.]?\s+)?(?:on it|working on it|(?:i['’]?m\s+)?(?:taking|having) a look)[.!…]*$/i,
];

const EN_PROGRESS_RE =
  /^(?:now\s+)?(?:checking|inspecting|looking\s+(?:at|into)|reading|searching|investigating|running|verifying|analy[sz]ing|fetching|opening|debugging|fixing|updating|implementing|starting|proceeding)\s+\S[^.?!\n]{0,100}[.…]*$/i;
/** 动名词作主语的陈述句（Fixing this requires …）不是进行时播报 */
const EN_FINITE_VERB_RE =
  /\b(?:is|are|was|were|will|would|should|can|could|may|might|must|has|have|had|does|did|\w+(?:[^s\W]s|sses|ishes|ches))\b\s+\S/i;
const EN_PROGRESS_TAIL_RE = /(?:\bnow[.…]*|…|\.{3})$/i;

// 长词在前：后面的否定前瞻要看完整动词之后（「读取的」不能退成「读」+「取的」）
const ZH_ACTION =
  '(?:检查|查看|检索|搜索|阅读|读取|排查|分析|调试|测试|运行|执行|验证|核实|核对|打开|获取|修改|修复|实现|编写|更新|处理|跟进|看|查|读|找|改|试|跑|测)';

const ZH_SOON = '(?:现在|马上|这就|就|接着|继续|需要|要|会|先|来|再|去)';

/** 中文“承诺马上执行”：必须是第一人称，且带将来 / 即刻标记（我来、我先、让我…）或「一下 / 看看」 */
const ZH_INTENT_PATTERNS: readonly RegExp[] = [
  new RegExp(`(?:让我(?!们)|我(?:们)?${ZH_SOON})${ZH_SOON}*(?=(${ZH_ACTION}))\\1(?!的)`),
  new RegExp(`我(?:们)?${ZH_ACTION}(?:一下|下|看|查)`),
  /^(?:我)?正在(?:查看|检查|排查|分析|读取|搜索|检索)/,
];

/** 中文完成态：「我修复了…」「我已检查…」「…全部通过」是汇报结果，不是即将行动 */
const ZH_COMPLETED_TAIL_RE = new RegExp(
  `已|刚才|刚刚|${ZH_ACTION}(?:一下|一遍|一次)?(?:了|过|完|好|到)|(?:全部|都|均)(?:通过|正常|成功)`
);

function isEnglishProgress(sentence: string): boolean {
  if (!EN_PROGRESS_RE.test(sentence)) return false;
  return EN_PROGRESS_TAIL_RE.test(sentence) || !EN_FINITE_VERB_RE.test(sentence);
}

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
    // 中文句号后通常没有空格，也要断句，否则前文的「我修改了…」会混进末句
    .split(/(?<=[.!?])\s+|(?<=[。！？])\s*/)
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

  if (WAITING_PATTERNS.some((pattern) => pattern.test(sentence))) return false;

  if (endsWithActionColon(sentence)) return true;

  if (EN_INTENT_PATTERNS.some((pattern) => pattern.test(sentence))) return true;
  if (isEnglishProgress(sentence)) return true;

  return (
    !ZH_COMPLETED_TAIL_RE.test(sentence) &&
    ZH_INTENT_PATTERNS.some((pattern) => pattern.test(sentence))
  );
}
