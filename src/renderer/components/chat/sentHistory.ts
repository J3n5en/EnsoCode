/**
 * 已发送用户文本，最新在前。
 * 与时间线同一口径：整段 `<background-task-update>` / 开头的 `<system-reminder>` 是注入，不是用户打的字。
 * 时间线里的判定没有导出，这里复用同一条正则，避免 Composer 去依赖 timeline。
 */
const LEADING_NOTICE = /^\s*<(system-reminder|background-task-update)>[\s\S]*?<\/\1>/;

export interface SentHistoryMessage {
  role: string;
  content?: readonly { type: string; text?: string }[];
}

export interface SentHistorySource {
  messages?: readonly SentHistoryMessage[];
  queuedMessages?: readonly { text: string }[];
}

export type HistoryCursor =
  | { kind: 'idle' }
  | { kind: 'browsing'; index: number; overrides: Map<number, string> };

export type HistoryCaret = 'start' | 'end' | 'middle';

export type HistoryKeyResult =
  | { type: 'ignore' }
  | { type: 'stay' }
  | { type: 'show'; text: string; caret: 'start' | 'end'; cursor: HistoryCursor }
  | { type: 'exit' };

function typedText(raw: string): string | null {
  let rest = raw.trim();
  if (!rest) return null;
  let sawNotice = false;
  for (let block = LEADING_NOTICE.exec(rest); block; block = LEADING_NOTICE.exec(rest)) {
    sawNotice = true;
    rest = rest.slice(block[0].length).trimStart();
  }
  rest = rest.trim();
  if (!rest) return null;
  return sawNotice ? rest : raw.trim();
}

function messageText(message: SentHistoryMessage): string | null {
  if (message.role !== 'user') return null;
  const raw = (message.content ?? [])
    .map((part) => (part.type === 'text' ? (part.text ?? '') : ''))
    .join('');
  return typedText(raw);
}

function collapseConsecutive(items: readonly string[]): readonly string[] {
  const out: string[] = [];
  for (const item of items) {
    if (out[out.length - 1] === item) continue;
    out.push(item);
  }
  return out;
}

/** 最新在前。排队中、尚未写入 messages 的文本算最新。 */
export function sentHistory(source: SentHistorySource | null | undefined): readonly string[] {
  if (!source) return [];
  const queued = source.queuedMessages ?? [];
  const newestFirst: string[] = [];
  for (let index = queued.length - 1; index >= 0; index -= 1) {
    const text = typedText(queued[index]?.text ?? '');
    if (text) newestFirst.push(text);
  }
  const messages = source.messages ?? [];
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const text = messageText(messages[index]);
    if (text) newestFirst.push(text);
  }
  return collapseConsecutive(newestFirst);
}

export function nextHistoryCursor(input: {
  key: 'ArrowUp' | 'ArrowDown';
  cursor: HistoryCursor;
  history: readonly string[];
  canEnter: boolean;
  caret: HistoryCaret;
  singleLine: boolean;
  draft: string;
}): HistoryKeyResult {
  const { key, history, caret, singleLine, draft } = input;
  if (input.cursor.kind === 'idle') {
    if (key !== 'ArrowUp' || !input.canEnter || history.length === 0) return { type: 'ignore' };
    return {
      type: 'show',
      text: history[0],
      caret: 'start',
      cursor: { kind: 'browsing', index: 0, overrides: new Map() },
    };
  }
  if (input.cursor.index >= history.length) return { type: 'exit' };
  const canUp = caret === 'start' || (caret === 'end' && singleLine);
  const canDown = caret === 'end' || (caret === 'start' && singleLine);
  if (key === 'ArrowUp' && !canUp) return { type: 'ignore' };
  if (key === 'ArrowDown' && !canDown) return { type: 'ignore' };
  const overrides = new Map(input.cursor.overrides);
  overrides.set(input.cursor.index, draft);
  if (key === 'ArrowUp') {
    if (input.cursor.index + 1 >= history.length) return { type: 'stay' };
    const index = input.cursor.index + 1;
    return {
      type: 'show',
      text: overrides.get(index) ?? history[index],
      caret: 'start',
      cursor: { kind: 'browsing', index, overrides },
    };
  }
  if (input.cursor.index === 0) return { type: 'exit' };
  const index = input.cursor.index - 1;
  return {
    type: 'show',
    text: overrides.get(index) ?? history[index],
    caret: 'end',
    cursor: { kind: 'browsing', index, overrides },
  };
}
