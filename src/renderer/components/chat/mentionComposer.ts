import { formatUiElementRefLine, parseUiElementRefLine } from '@shared/browser/designMode';
import { splitPastedTextRefs } from '@shared/pastedText';
import { formatQuoteBlock, INLINE_QUOTE_REF, quoteFromMatch } from '@shared/quoteBlock';
import {
  cleanTitleSummarySource,
  extractRepresentativeTitle,
  INLINE_CHAT_REF,
  INLINE_UI_REF,
  mentionDisplayText,
} from '@shared/titleSource';
import type { AttachedImage } from '@shared/types/agent';
import type { AgentTypeMentionCandidate, MentionCandidate } from '@shared/types/mentions';

export { cleanTitleSummarySource, extractRepresentativeTitle, mentionDisplayText };

export interface ComposerPayload {
  text: string;
  images: AttachedImage[];
  mentions: MentionCandidate[];
  recipient?: AgentTypeMentionCandidate;
}

export function extractMentionQuery(text: string, cursor: number): string | null {
  for (let index = cursor - 1; index >= 0; index--) {
    const character = text[index];
    if (character === '@') {
      const previous = index > 0 ? text[index - 1] : ' ';
      return previous === ' ' || previous === '\n' ? text.slice(index + 1, cursor) : null;
    }
    if (character === ' ' || character === '\n') return null;
  }
  return null;
}

export interface MentionPopupLayoutInput {
  /** @ token / 光标相对定位父级的 left */
  anchorLeft: number;
  containerWidth: number;
  popupWidth: number;
  flyoutWidth: number;
  flyoutGap: number;
}

export interface MentionPopupLayout {
  left: number;
  flyoutSide: 'left' | 'right';
}

/** 弹窗跟锚点，夹进容器；右侧放不下 flyout 时翻到左边 */
export function mentionPopupLayout(input: MentionPopupLayoutInput): MentionPopupLayout {
  const maxLeft = Math.max(0, input.containerWidth - input.popupWidth);
  const left = Math.min(Math.max(0, input.anchorLeft), maxLeft);
  const spaceRight = input.containerWidth - left - input.popupWidth - input.flyoutGap;
  return { left, flyoutSide: spaceRight >= input.flyoutWidth ? 'right' : 'left' };
}

export type PopupKeyAction =
  | { type: 'none' }
  | { type: 'move'; index: number }
  | { type: 'move-folder'; index: number }
  | { type: 'open-folder' }
  | { type: 'close-folder' }
  | { type: 'pick' }
  | { type: 'close' };

export function resolvePopupKeyAction(input: {
  key: string;
  shiftKey: boolean;
  isComposing: boolean;
  activeIndex: number;
  itemCount: number;
  folderOpen?: boolean;
  activeIsFolder?: boolean;
  folderIndex?: number;
  folderItemCount?: number;
}): PopupKeyAction {
  if (input.isComposing || input.itemCount === 0) return { type: 'none' };
  const pickKey = (input.key === 'Enter' && !input.shiftKey) || input.key === 'Tab';
  if (input.folderOpen) {
    // 退出判断必须在空列表判断之前：候选异步变空时 Escape 仍要能退出 folder，
    // 否则根级 close 永远走不到（folderOpen 还是 true），弹窗死锁。
    if (input.key === 'Escape' || input.key === 'ArrowLeft') return { type: 'close-folder' };
    const count = input.folderItemCount ?? 0;
    if (count === 0) return { type: 'none' };
    const index = input.folderIndex ?? 0;
    if (input.key === 'ArrowDown') return { type: 'move-folder', index: (index + 1) % count };
    if (input.key === 'ArrowUp') {
      return { type: 'move-folder', index: (index - 1 + count) % count };
    }
    if (pickKey) return { type: 'pick' };
    return { type: 'none' };
  }
  if (input.activeIsFolder && (input.key === 'ArrowRight' || pickKey)) {
    return { type: 'open-folder' };
  }
  if (input.key === 'ArrowDown') {
    return { type: 'move', index: (input.activeIndex + 1) % input.itemCount };
  }
  if (input.key === 'ArrowUp') {
    return {
      type: 'move',
      index: (input.activeIndex - 1 + input.itemCount) % input.itemCount,
    };
  }
  if (pickKey) return { type: 'pick' };
  if (input.key === 'Escape') return { type: 'close' };
  return { type: 'none' };
}

/** chat 引用行格式：发送侧（createEditorPayload/serializeSegments）与渲染侧（splitInlineMentions/splitMentionRefs）共享，两边必须同步改 */
function chatRefLine(label: string, sessionFile: string): string {
  // 标题可能含 "/[/]/换行（旧版污染残留或用户自定义），嵌入前必须净化，
  // 否则惰性 "(.+?)" 会在内层引号提前结束，破坏解析与标题折叠
  const safe =
    label
      .replace(/["[\]\n]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim() || 'untitled';
  return `[Referenced past chat "${safe}" — transcript file: ${sessionFile} (pi session jsonl; read it if relevant)]`;
}
const CHAT_REF_LINE =
  /^\[Referenced past chat "(.+)" — transcript file: (.+) \(pi session jsonl; read it if relevant\)\]$/;
const FILE_REF_LINE = /^@(\S.*)$/;

export interface SentMentionRefs {
  body: string;
  files: string[];
  chats: { label: string; sessionFile: string }[];
}

export type InlineSegment = { type: 'text'; text: string } | { type: 'file'; path: string };

/** 选中文本引用：originalLines 有值表示已截断；sideQuestionId 有值表示支线提问引用 */
export type QuoteSegment = {
  type: 'quote';
  text: string;
  originalLines?: number;
  sideQuestionId?: string;
  sideQuestionTitle?: string;
};

/** 编辑器段模型：文本 / 文件卡片 / 会话卡片 / Design Mode 选区 / 选中文本引用 */
export type MentionSegment =
  | { type: 'text'; text: string }
  | { type: 'file'; path: string; label?: string }
  /** conversationId 只在编辑器里有（wire 文本不携带）：秘书点名授权按它走 */
  | { type: 'chat'; label: string; sessionFile: string; conversationId?: string }
  | { type: 'ui-element'; id: string; label: string; path: string; text: string; imageId: string }
  | QuoteSegment;

/** 编辑器段 → wire text：文件原位 @path（含空白时 @"path"），会话/选区原位内联引用块，
 * 文本引用独占行（卡片后的占位空格不进 wire） */
export function serializeSegments(segments: readonly MentionSegment[]): string {
  let out = '';
  segments.forEach((segment, index) => {
    const previous = segments[index - 1];
    out += (() => {
      if (segment.type === 'text') {
        return previous?.type === 'quote' ? segment.text.replace(/^[\u00a0 ]/, '') : segment.text;
      }
      if (segment.type === 'quote') {
        return `${out && !out.endsWith('\n') ? '\n' : ''}${formatQuoteBlock(segment)}\n`;
      }
      if (segment.type === 'file') {
        return /\s/.test(segment.path) && !segment.path.includes('"')
          ? `@"${segment.path}"`
          : `@${segment.path}`;
      }
      if (segment.type === 'chat') return chatRefLine(segment.label, segment.sessionFile);
      return formatUiElementRefLine(segment);
    })();
  });
  return out;
}

/**
 * wire text → 段：全文扫描内联 chat 引用块与 @文件 token，供气泡原位渲染卡片。
 * 与 serializeSegments 互为逆；旧格式尾部追加的引用块同样能解到（历史消息兼容）。
 */
type InlineRefHit = { index: number; length: number; segment: MentionSegment };

function nextInlineRef(text: string, from: number): InlineRefHit | null {
  INLINE_CHAT_REF.lastIndex = from;
  INLINE_UI_REF.lastIndex = from;
  INLINE_QUOTE_REF.lastIndex = from;
  const chat = INLINE_CHAT_REF.exec(text);
  const ui = INLINE_UI_REF.exec(text);
  const quote = INLINE_QUOTE_REF.exec(text);
  const chatHit: InlineRefHit | null = chat
    ? {
        index: chat.index,
        length: chat[0].length,
        segment: { type: 'chat', label: chat[1], sessionFile: chat[2] },
      }
    : null;
  const parsedUi = ui ? parseUiElementRefLine(ui[0]) : null;
  const uiHit: InlineRefHit | null =
    ui && parsedUi
      ? {
          index: ui.index,
          length: ui[0].length,
          segment: { type: 'ui-element', id: '', ...parsedUi, imageId: '' },
        }
      : null;
  let quoteHit: InlineRefHit | null = null;
  if (quote) {
    // 引用块独占行：连同前后各一个换行一起吃掉，避免气泡里多出空行
    const lead = quote.index > from && text[quote.index - 1] === '\n' ? 1 : 0;
    const tail = text[quote.index + quote[0].length] === '\n' ? 1 : 0;
    quoteHit = {
      index: quote.index - lead,
      length: quote[0].length + lead + tail,
      segment: { type: 'quote', ...quoteFromMatch(quote) },
    };
  }
  return (
    [quoteHit, chatHit, uiHit]
      .filter((hit): hit is InlineRefHit => hit !== null)
      .sort((a, b) => a.index - b.index)[0] ?? null
  );
}

/**
 * wire 文本回填输入框（回退 / 撤回）：只把引用块还原成引用卡片，其余原样当文本。
 * 引用在末尾时补一个占位空格，光标才能落到卡片之后（serializeSegments 会丢掉它）。
 */
export function splitQuoteBlocks(text: string): MentionSegment[] {
  const segments: MentionSegment[] = [];
  let cursor = 0;
  for (const match of text.matchAll(INLINE_QUOTE_REF)) {
    const index = match.index ?? 0;
    const lead = index > cursor && text[index - 1] === '\n' ? 1 : 0;
    if (index - lead > cursor)
      segments.push({ type: 'text', text: text.slice(cursor, index - lead) });
    segments.push({ type: 'quote', ...quoteFromMatch(match) });
    cursor = index + match[0].length;
    if (text[cursor] === '\n') cursor += 1;
  }
  if (cursor < text.length) segments.push({ type: 'text', text: text.slice(cursor) });
  else if (segments.at(-1)?.type === 'quote') segments.push({ type: 'text', text: '\u00a0' });
  return segments;
}

export function splitInlineMentions(text: string): MentionSegment[] {
  const segments: MentionSegment[] = [];
  let cursor = 0;
  let hit = nextInlineRef(text, 0);
  while (hit) {
    const before = text.slice(cursor, hit.index);
    for (const segment of splitInlineFileTokens(before)) {
      if (segment.type === 'text' && segment.text === '') continue;
      segments.push(segment);
    }
    segments.push(hit.segment);
    cursor = hit.index + hit.length;
    hit = nextInlineRef(text, cursor);
  }
  const tail = text.slice(cursor);
  if (tail || segments.length === 0) {
    for (const segment of splitInlineFileTokens(tail)) {
      if (segment.type === 'text' && segment.text === '' && segments.length > 0) continue;
      segments.push(segment);
    }
  }
  return segments;
}

/** 内联文件 token：带扩展名才算（@src/main.ts、@.DS_Store、@.gitignore），
 * 目录以尾 / 识别（@src/、@src/components/）。避免误伤 @types/node 这类 npm scope（无点）。
 * 兼容拖入的 Windows 绝对路径（盘符 + \ 分隔、含中文名） */
const INLINE_FILE_TOKEN =
  /^(?:[A-Za-z]:[\\/])?(?:[\p{L}\p{N}_./\\-]*\.[\w-]{1,16}(?:#L\d+(?:-L\d+)?)?|[\p{L}\p{N}_./\\-]+[\\/])$/u;
/** @"..." 引号形态（含空格的路径）：引号内同样要求带扩展名或尾分隔符 */
const QUOTED_FILE_TOKEN = /^"([^"\n]*(?:\.[\w-]{1,16}(?:#L\d+(?:-L\d+)?)?|[\\/]))"/;
const FILE_LINE_REF = /#L\d+(?:-L\d+)?$/;

export function stripFileLineRef(path: string): string {
  return path.replace(FILE_LINE_REF, '');
}

/** 文件/目录 mention 的显示名：去掉尾 / 后取最后一段 */
export function fileMentionBasename(relativePath: string): string {
  const trimmed = relativePath.replace(/[\\/]+$/, '');
  return trimmed.split(/[\\/]/).filter(Boolean).at(-1) || relativePath;
}

/**
 * 把文本拆成普通段与内联 @文件 段，供发出的气泡原位渲染成 tag（Cursor 式）。
 * 启发式识别（气泡只有文本没有结构化元数据）：@ 前是空白/行首，
 * token 剥掉句尾标点后末段带扩展名或尾 /。邮箱（@ 前非空白）、npm scope 不误伤。
 */
export function splitInlineFileTokens(text: string): InlineSegment[] {
  return splitPastedTextRefs(text).flatMap((segment) =>
    segment.type === 'file' ? [segment] : splitHeuristicFileTokens(segment.text)
  );
}

function splitHeuristicFileTokens(text: string): InlineSegment[] {
  const segments: InlineSegment[] = [];
  let plain = '';
  let index = 0;
  while (index < text.length) {
    const at = text.indexOf('@', index);
    if (at === -1) {
      plain += text.slice(index);
      break;
    }
    const previous = at > 0 ? text[at - 1] : ' ';
    const quoted =
      previous === ' ' || previous === '\n' ? QUOTED_FILE_TOKEN.exec(text.slice(at + 1)) : null;
    if (quoted) {
      plain += text.slice(index, at);
      if (plain) {
        segments.push({ type: 'text', text: plain });
        plain = '';
      }
      segments.push({ type: 'file', path: quoted[1] });
      index = at + 1 + quoted[0].length;
      continue;
    }
    const raw = /^\S*/.exec(text.slice(at + 1))?.[0] ?? '';
    const token = raw.replace(/[),.;!?]+$/, '');
    if ((previous === ' ' || previous === '\n') && token && INLINE_FILE_TOKEN.test(token)) {
      plain += text.slice(index, at);
      if (plain) {
        segments.push({ type: 'text', text: plain });
        plain = '';
      }
      segments.push({ type: 'file', path: token });
      index = at + 1 + token.length;
    } else {
      plain += text.slice(index, at + 1);
      index = at + 1;
    }
  }
  if (plain) segments.push({ type: 'text', text: plain });
  return segments.length > 0 ? segments : [{ type: 'text', text }];
}

/**
 * 从发出的消息里剥出尾部引用块，供气泡把它们渲染回 chip。
 * 只当尾部连续行全部是引用行、且前面有空行分隔时才剥，
 * 避免误伤用户正文里碰巧以 @ 或方括号开头的段落。
 */
export function splitMentionRefs(text: string): SentMentionRefs {
  const none = { body: text, files: [], chats: [] };
  const lines = text.split('\n');
  const files: string[] = [];
  const chats: { label: string; sessionFile: string }[] = [];
  let index = lines.length - 1;
  for (; index >= 0; index--) {
    const line = lines[index];
    const chat = CHAT_REF_LINE.exec(line);
    if (chat) {
      chats.unshift({ label: chat[1], sessionFile: chat[2] });
      continue;
    }
    if (FILE_REF_LINE.test(line)) {
      files.unshift(line.slice(1));
      continue;
    }
    break;
  }
  if (files.length + chats.length === 0) return none;
  // 引用块必须紧跟一个空行分隔符（发送侧用 \n\n 拼接），否则视为正文
  if (index < 0 || lines[index].trim() !== '') return none;
  return { body: lines.slice(0, index).join('\n').trimEnd(), files, chats };
}

/** 编辑器段 → 发送 payload：wire text 内联序列化，mentions 从段派生 */
export function createEditorPayload(input: {
  segments: readonly MentionSegment[];
  slashes: readonly string[];
  images: AttachedImage[];
  recipient?: AgentTypeMentionCandidate;
}): ComposerPayload {
  const content = serializeSegments(input.segments).trim();
  const mentions: MentionCandidate[] = input.segments
    .filter(
      (segment): segment is Exclude<MentionSegment, { type: 'text' | 'quote' }> =>
        segment.type !== 'text' && segment.type !== 'quote'
    )
    .map((segment) => {
      if (segment.type === 'file') {
        return {
          kind: 'file' as const,
          id: segment.path,
          label: fileMentionBasename(segment.path),
          relativePath: stripFileLineRef(segment.path),
        };
      }
      if (segment.type === 'chat') {
        return {
          kind: 'chat' as const,
          // 从 wire 解回的段没有会话 id，退回 jsonl 路径（Main 会拒掉非会话 id）
          id: segment.conversationId ?? segment.sessionFile,
          label: segment.label,
          sessionFile: segment.sessionFile,
        };
      }
      return {
        kind: 'ui-element' as const,
        id: segment.id,
        label: segment.label,
        path: segment.path,
        text: segment.text,
        imageId: segment.imageId,
      };
    });
  if (input.recipient) mentions.push(input.recipient);
  const head = input.slashes.join(' ');
  return {
    text: head ? (content ? `${head} ${content}` : head) : content,
    images: input.images.map(({ data, mimeType }) => ({ data, mimeType })),
    mentions,
    ...(input.recipient ? { recipient: input.recipient } : {}),
  };
}
