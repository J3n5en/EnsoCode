import { stripNoOutputInstruction } from '../noOutputSentinel';
import { INJECTED_BLOCK_TAGS, unescapeUntrusted } from './transcript';

/** 聊天里系统注入的整块标签。不是通用 XML 解析器。 */
const TAG = INJECTED_BLOCK_TAGS.join('|');
const BLOCK_OPEN = new RegExp(`<(${TAG})>`, 'g');
const UNTRUSTED_OPEN = '<untrusted-content';
const UNTRUSTED_CLOSE = '</untrusted-content>';
const INSTRUCTIONS = /\n(?=Work toward this goal autonomously\.|Continue working toward it\.)/;

export type InjectedSegment =
  | { kind: 'text'; text: string }
  | { kind: 'goal'; goal: string; instructions: string }
  | { kind: 'updates'; raw: string }
  | { kind: 'schedule'; raw: string }
  | { kind: 'todo'; raw: string }
  | { kind: 'trigger'; raw: string }
  | { kind: 'generation'; step: 'flush' | 'brief'; body: string }
  | { kind: 'notice'; tag: string; body: string };

export function goalHeadline(goal: string): string {
  const line = goal
    .split('\n')
    .map((part) => part.trim())
    .find(Boolean);
  const sentence = (line ?? '').split(/(?<=[。！？.!?])\s*/)[0]?.trim() ?? '';
  if (sentence.length <= 72) return sentence;
  return `${sentence.slice(0, 72)}…`;
}

function parseGoal(body: string): { goal: string; instructions: string } {
  const trimmed = body.trim();
  const head = /^(?:Session goal(?: resumed)?:[ \t]*)([\s\S]*)$/.exec(trimmed);
  const rest = (head ? head[1] : trimmed).trim();
  const split = rest.search(INSTRUCTIONS);
  if (split < 0) return { goal: rest, instructions: '' };
  return { goal: rest.slice(0, split).trim(), instructions: rest.slice(split).trim() };
}

interface BlockMatch {
  index: number;
  raw: string;
  tag: string;
  body: string;
}

/** 不可信正文所占的区间：里面的块标签是第三方打的字，既不能开块也不能闭块 */
function untrustedSpans(text: string): [number, number][] {
  const spans: [number, number][] = [];
  let from = 0;
  for (;;) {
    const open = text.indexOf(UNTRUSTED_OPEN, from);
    if (open < 0) break;
    const close = text.indexOf(UNTRUSTED_CLOSE, open);
    if (close < 0) break;
    spans.push([open, close + UNTRUSTED_CLOSE.length]);
    from = close + UNTRUSTED_CLOSE.length;
  }
  return spans;
}

function findBlocks(text: string): BlockMatch[] {
  const spans = untrustedSpans(text);
  const inside = (at: number) => spans.some(([start, end]) => at >= start && at < end);
  const blocks: BlockMatch[] = [];
  let cursor = 0;
  for (const open of text.matchAll(new RegExp(BLOCK_OPEN.source, 'g'))) {
    const index = open.index ?? 0;
    if (index < cursor || inside(index)) continue;
    const tag = open[1] ?? '';
    const closeTag = `</${tag}>`;
    let close = text.indexOf(closeTag, index + open[0].length);
    while (close >= 0 && inside(close)) close = text.indexOf(closeTag, close + 1);
    if (close < 0) continue;
    let body = text.slice(index + open[0].length, close);
    if (body.startsWith('\n')) body = body.slice(1);
    if (body.endsWith('\n')) body = body.slice(0, -1);
    const end = close + closeTag.length;
    blocks.push({ index, raw: text.slice(index, end), tag, body });
    cursor = end;
  }
  return blocks;
}

/** 没有这些块时返回 null，调用方按普通正文渲染。 */
export function splitInjectedBlocks(text: string): InjectedSegment[] | null {
  const segments: InjectedSegment[] = [];
  let cursor = 0;
  let found = false;
  for (const { index, raw, tag, body } of findBlocks(text)) {
    found = true;
    if (index > cursor) segments.push({ kind: 'text', text: text.slice(cursor, index) });
    if (tag === 'goal-continuation') segments.push({ kind: 'goal', ...parseGoal(body) });
    else if (tag === 'secretary-schedule') segments.push({ kind: 'schedule', raw });
    else if (tag === 'secretary-todo') segments.push({ kind: 'todo', raw });
    else if (tag === 'secretary-trigger') segments.push({ kind: 'trigger', raw });
    else if (tag === 'session-updates') segments.push({ kind: 'updates', raw });
    else if (tag === 'secretary-flush' || tag === 'secretary-brief')
      segments.push({
        kind: 'generation',
        step: tag === 'secretary-flush' ? 'flush' : 'brief',
        body: unwrapUntrusted(body).trim(),
      });
    else segments.push({ kind: 'notice', tag, body });
    cursor = index + raw.length;
  }
  if (!found) return null;
  if (cursor < text.length) segments.push({ kind: 'text', text: text.slice(cursor) });
  return segments;
}

const WRAPPER_LINE = new RegExp(`^</?(?:${TAG})>$`);

function unwrapUntrusted(text: string): string {
  return text.replace(
    /<untrusted-content source="[^"\n]*">([\s\S]*?)<\/untrusted-content>/g,
    (_, innerText: string) => unescapeUntrusted(innerText)
  );
}

export interface FoldedInjected {
  summary: string;
  body: string;
}

/** 去掉系统标签行。调用方不该把 `<secretary-schedule>` 这种外壳画出来。 */
export function stripInjectedWrapperLines(text: string): string {
  return text
    .split('\n')
    .filter((line) => !WRAPPER_LINE.test(line.trim()))
    .join('\n')
    .trim();
}

function clipLine(line: string): string {
  if (line.length <= 72) return line;
  return `${line.slice(0, 72)}…`;
}

/**
 * 冒号前不超过 8 个字当作定时名称，标题用后面的提示词；
 * 更长的前半本身就是那句人话，不再切开。
 */
function scheduleText(text: string): FoldedInjected {
  const trimmed = stripNoOutputInstruction(text).trim();
  const breakAt = trimmed.indexOf('\n');
  const first = (breakAt < 0 ? trimmed : trimmed.slice(0, breakAt)).trim();
  const colon = first.indexOf('：');
  if (colon > 0 && colon <= 8) {
    const rest = first.slice(colon + 1).trim();
    if (rest) {
      const tail = breakAt < 0 ? '' : trimmed.slice(breakAt + 1);
      return { summary: clipLine(rest), body: tail ? `${rest}\n${tail.trim()}` : rest };
    }
  }
  return { summary: clipLine(first), body: trimmed };
}

/** 一条定时块收成若干张卡片：默认一行人话，正文是完整提示词。 */
export function scheduleFolds(raw: string): FoldedInjected[] {
  const inner = stripInjectedWrapperLines(raw);
  if (!inner) return [];
  return inner
    .split(/\n(?=- \[schedule\])/)
    .map((chunk) => scheduleText(unwrapUntrusted(chunk.replace(/^- \[schedule\][ \t]?/, ''))))
    .filter((fold) => fold.body.length > 0);
}

/** 一条待办事件块（<secretary-todo>）收成折叠卡片 */
export function todoFolds(raw: string): FoldedInjected[] {
  const inner = stripInjectedWrapperLines(raw);
  if (!inner) return [];
  return inner
    .split(/\n(?=- \[todo )/)
    .map((chunk) => {
      const rest = chunk.replace(/^- \[todo [^\]]*\][ \t]?\n?/u, '');
      const cleaned = unwrapUntrusted(rest).trim();
      const first = cleaned
        .split('\n')
        .map((line) => line.trim())
        .find(Boolean);
      return { summary: clipLine(first ?? ''), body: cleaned };
    })
    .filter((fold) => fold.body.length > 0);
}

/** 提取巡检注入块里的批次 id：[batch:sweep:YYYY-MM-DD:HHMM] */
export function extractSweepBatchId(raw: string): string | undefined {
  const match = /\[batch:(sweep:\d{4}-\d{2}-\d{2}:\d{4})\]/u.exec(raw);
  return match?.[1];
}

/** 判断定时注入块是不是每日简报或待办巡检，用于在虚线框下挂接秘书处置结果卡片 */
export function scheduleTodoResultKind(
  raw: string
): { kind: 'daily-brief' } | { kind: 'todo-sweep'; batchId?: string; catchup: boolean } | null {
  const batchId = extractSweepBatchId(raw);
  if (batchId || raw.includes('每日待办巡检')) {
    return {
      kind: 'todo-sweep',
      ...(batchId ? { batchId } : {}),
      catchup: raw.includes('今日开机补跑'),
    };
  }
  if (raw.includes('每日简报：')) {
    return { kind: 'daily-brief' };
  }
  return null;
}

/** 一条触发器块收成若干张卡片：标题取触发器名与来源，正文展开原始事件内容（去掉不可信外壳）。 */
export function triggerFolds(raw: string): FoldedInjected[] {
  const inner = stripInjectedWrapperLines(raw);
  if (!inner) return [];
  const chunks = inner.split(/\n(?=- \[trigger )/);
  const folds: FoldedInjected[] = [];
  for (const chunk of chunks) {
    const head = /^- \[trigger [^\]]*name="([^"]*)"[^\]]*\](?: \(([^)\n]*)\))?/.exec(chunk);
    const name = head?.[1]?.trim() ?? '';
    const source = head?.[2]?.trim() ?? '';
    const rest = head ? chunk.slice(head[0].length).trim() : chunk.trim();
    const cleaned = unwrapUntrusted(rest).trim();
    const summaryBase = [name, source].filter(Boolean).join(' · ');
    const firstBodyLine = cleaned
      .split('\n')
      .map((line) => line.trim())
      .find(Boolean);
    const summary = clipLine(summaryBase || firstBodyLine || '');
    const body = cleaned || summary;
    if (body) folds.push({ summary, body });
  }
  return folds;
}

/** 解析不了的回传：去掉标签和列表标记，避免虚线框里只剩标签名。 */
export function updatesFold(raw: string): FoldedInjected {
  const body = stripInjectedWrapperLines(raw)
    .replace(/^- \[[a-z-]+(?: session:[^\]]+)?\][ \t]?/gm, '')
    .trim();
  const first = body
    .split('\n')
    .map((line) => line.trim())
    .find(Boolean);
  return { summary: clipLine(first ?? ''), body };
}
