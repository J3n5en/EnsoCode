import type {
  AgentTypeMentionCandidate,
  ChatMentionCandidate,
  FileMentionCandidate,
  UiElementMentionCandidate,
} from '@shared/types/mentions';
import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
} from 'react';
import { useI18n } from '@/i18n';
import { cn } from '@/lib/utils';
import { extractTriggerQuery } from '../../plugins/triggers';
import { mentionChipClass } from './MentionChip';
import {
  extractMentionQuery,
  fileMentionBasename,
  type MentionSegment,
  type QuoteSegment,
} from './mentionComposer';
import { quoteFromClipboardHtml, quoteLineCount, quotePreview } from './quoteSelection';
import { type SlashKind, slashChipClass, slashKind, slashLabel } from './SlashChip';
import { extractSkillQuery, type SlashCompletion, slashCompletionFrom } from './skillCompletion';

/**
 * contentEditable 提及编辑器:文件/会话以原子卡片(contenteditable=false)内联,
 * 浏览器原生把 cE=false 岛当单个单位——Backspace 整块删除、光标不可进入。
 * DOM 是编辑期唯一事实源,发送/存草稿时序列化为段列表。
 */

export const MENTION_EDITOR_TEXT_METRICS_CLASS = 'pt-0.5 text-sm leading-5';

export interface MentionEditorState {
  /** 纯文本投影(卡片折叠为占位),驱动 hasContent/slash 检测 */
  plainText: string;
  /** 是否含提及卡片 */
  hasMentions: boolean;
  segments: MentionSegment[];
  /** 光标处的 @query(null = 无活动 token) */
  mentionQuery: string | null;
  /** 光标处的 / 补全。null = 没有活动 token。scope all 只在正文开头 */
  slash: SlashCompletion | null;
  /** 光标处的 $query(null = 无活动技能 token) */
  skillQuery: string | null;
  /** 光标处的 #query，给插件补全(null = 无) */
  pluginQuery: string | null;
}

export interface MentionEditorHandle {
  focus(): void;
  /** 聚焦并把光标放到正文末尾（预填开场白后接着写） */
  focusAtEnd(): void;
  isEmpty(): boolean;
  getSegments(): MentionSegment[];
  setSegments(segments: readonly MentionSegment[]): void;
  clear(): void;
  /** 用卡片替换光标处的 @token(无 token 则插在光标处),尾随一个空格 */
  insertMention(
    candidate: FileMentionCandidate | ChatMentionCandidate | UiElementMentionCandidate
  ): void;
  /** 仅移除光标处的 @token、/token、$token 或 #token */
  consumeToken(prefix: '@' | '/' | '$' | '#'): void;
  /** 关掉当前光标处的补全，直到这个 token 的锚点变了才再出现 */
  dismissToken(): void;
  /** 在光标处插入文件卡片(拖拽文件用,无 token 语义) */
  insertFileChip(path: string, label?: string): void;
  /** 在光标处插入纯文本 */
  insertText(text: string): void;
  /** 在光标处创建或原位更新一段流式文本（保留 @ 引用与光标，定稿前由 token 追踪） */
  setLiveText(token: string, text: string): boolean;
  /** 结束流式文本并解包为普通纯文本；传入 text 时用它定稿，空串则移除 */
  commitLiveText(token: string, text?: string): void;
  /** 在末尾追加选中文本引用块（默认折叠），光标落到其后 */
  insertQuote(quote: QuoteSegment): void;
  /** 活动 @ token 首字符的视口矩形，给 mention 弹窗锚点用 */
  getMentionAnchorRect(): DOMRect | null;
  placeCaret(edge: 'start' | 'end'): void;
  /** 折叠光标相对正文的位置；没有可用选区时当作中间，避免误翻历史 */
  caretEdge(): 'start' | 'end' | 'middle';
  /** 含换行，或量到了不同行的矩形。不排版的环境只认换行符 */
  singleLine(): boolean;
}

interface MentionEditorProps {
  placeholder: string;
  disabled?: boolean;
  className?: string;
  slashes?: readonly string[];
  recipient?: AgentTypeMentionCandidate;
  onRemoveSlash?: (name: string) => void;
  onRemoveRecipient?: () => void;
  /** 原生编辑（全选删除、剪切、撤销/重做）增删了前置胶囊后，DOM 里剩下的就是新的前置状态 */
  onPrefixChange?: (prefix: { slashes: string[]; recipient?: AgentTypeMentionCandidate }) => void;
  onStateChange: (state: MentionEditorState) => void;
  onKeyDown: (event: React.KeyboardEvent) => void;
  onPaste: (event: React.ClipboardEvent) => void;
  /** 纯文本粘贴拦截:返回 true 表示已接管,不再插入正文 */
  onPasteText?: (text: string) => boolean;
  onCompositionStart: () => void;
  onCompositionEnd: () => void;
  onFocus?: () => void;
  onBlur?: () => void;
  onPointerDown?: () => void;
  onChipActivate?: (segment: MentionSegment) => void;
  ariaProps?: React.AriaAttributes & { role?: string };
}

/** lucide FileText / History 的静态 path(卡片是命令式 DOM,不走 React 渲染) */
const ICON_SVG: Record<'file' | 'chat' | 'ui-element', string> = {
  file: '<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/><path d="M10 9H8"/><path d="M16 13H8"/><path d="M16 17H8"/></svg>',
  chat: '<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/><path d="M12 7v5l4 2"/></svg>',
  'ui-element':
    '<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 3a2 2 0 0 0-2 2"/><path d="M19 3a2 2 0 0 1 2 2"/><path d="M21 19a2 2 0 0 1-2 2"/><path d="M5 21a2 2 0 0 1-2-2"/><path d="M9 3h1"/><path d="M9 21h1"/><path d="M14 3h1"/><path d="M14 21h1"/><path d="M3 9v1"/><path d="M21 9v1"/><path d="M3 14v1"/><path d="M21 14v1"/></svg>',
};

const FOLDER_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/></svg>';

const SLASH_ICON_SVG: Record<SlashKind, string> = {
  skill:
    '<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M11.017 2.814a1 1 0 0 1 1.966 0l1.051 5.558a2 2 0 0 0 1.594 1.594l5.558 1.051a1 1 0 0 1 0 1.966l-5.558 1.051a2 2 0 0 0-1.594 1.594l-1.051 5.558a1 1 0 0 1-1.966 0l-1.051-5.558a2 2 0 0 0-1.594-1.594l-5.558-1.051a1 1 0 0 1 0-1.966l5.558-1.051a2 2 0 0 0 1.594-1.594z"/><path d="M20 2v4"/><path d="M22 4h-4"/><circle cx="4" cy="20" r="2"/></svg>',
  goal: '<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><circle cx="12" cy="12" r="6"/><circle cx="12" cy="12" r="2"/></svg>',
  command:
    '<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="18" height="18" x="3" y="3" rx="2"/><line x1="9" x2="15" y1="15" y2="9"/></svg>',
};

const BOT_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 8V4H8"/><rect width="16" height="12" x="4" y="8" rx="2"/><path d="M2 14h2"/><path d="M20 14h2"/><path d="M15 13v2"/><path d="M9 13v2"/></svg>';

const X_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>';

const CHIP_CLASS: Record<'file' | 'chat' | 'ui-element', string> = {
  file: 'bg-success/15 text-success',
  chat: 'bg-warning/25 text-warning-foreground dark:bg-warning/15 dark:text-warning',
  'ui-element': 'bg-purple-500/15 text-purple-600 dark:text-purple-400',
};

const QUOTE_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M16 3a2 2 0 0 0-2 2v6a2 2 0 0 0 2 2 1 1 0 0 1 1 1v1a2 2 0 0 1-2 2 1 1 0 0 0-1 1v2a1 1 0 0 0 1 1 6 6 0 0 0 6-6V5a2 2 0 0 0-2-2z"/><path d="M5 3a2 2 0 0 0-2 2v6a2 2 0 0 0 2 2 1 1 0 0 1 1 1v1a2 2 0 0 1-2 2 1 1 0 0 0-1 1v2a1 1 0 0 0 1 1 6 6 0 0 0 6-6V5a2 2 0 0 0-2-2z"/></svg>';

interface QuoteLabels {
  title: (lines: number) => string;
  sideQuestionTitle: (title?: string) => string;
  truncated: (lines: number) => string;
  expand: string;
  remove: string;
}

/** 引用块卡片的正文：折叠只显示前几行，展开显示全文并在限高内滚动；发送一律取 data-text 全文 */
function renderQuoteBody(chip: HTMLElement, labels: QuoteLabels): void {
  const text = chip.dataset.text ?? '';
  const expanded = chip.dataset.expanded === 'true';
  const { preview, clipped } = quotePreview(text);
  const body = chip.querySelector<HTMLElement>('[data-quote-body]');
  if (body) {
    body.textContent = expanded ? text : clipped ? `${preview}\n…` : preview;
    body.className = cn(
      'mt-0.5 block whitespace-pre-wrap break-words text-foreground/80',
      expanded ? 'max-h-32 overflow-y-auto overscroll-contain' : 'max-h-16 overflow-hidden'
    );
  }
  chip.querySelector('[data-quote-toggle]')?.remove();
  if (!expanded && clipped) {
    const toggle = document.createElement('span');
    toggle.dataset.quoteToggle = '';
    toggle.className = 'shrink-0 text-muted-foreground/80';
    toggle.textContent = labels.expand;
    chip.querySelector('[data-quote-remove]')?.before(toggle);
  }
}

function buildQuoteChip(segment: QuoteSegment, labels: QuoteLabels): HTMLSpanElement {
  const chip = document.createElement('span');
  chip.contentEditable = 'false';
  chip.dataset.mentionKind = 'quote';
  chip.dataset.text = segment.text;
  if (segment.originalLines) chip.dataset.originalLines = String(segment.originalLines);
  if (segment.sideQuestionId) chip.dataset.sideQuestionId = segment.sideQuestionId;
  if (segment.sideQuestionTitle) chip.dataset.sideQuestionTitle = segment.sideQuestionTitle;
  chip.className =
    'my-1 block cursor-pointer rounded-md border-l-2 border-brand/50 bg-muted/60 px-2 py-1 text-xs select-none';
  const head = document.createElement('span');
  head.className = 'flex items-center gap-1.5 text-muted-foreground';
  const icon = document.createElement('span');
  icon.className = 'shrink-0 inline-flex';
  icon.innerHTML = QUOTE_SVG;
  const title = document.createElement('span');
  title.className = 'min-w-0 flex-1 truncate';
  title.textContent = segment.sideQuestionId
    ? labels.sideQuestionTitle(segment.sideQuestionTitle)
    : labels.title(quoteLineCount(segment.text));
  head.append(icon, title);
  if (segment.originalLines) {
    const badge = document.createElement('span');
    badge.dataset.quoteTruncated = '';
    badge.className =
      'shrink-0 rounded bg-warning/20 px-1 text-warning-foreground dark:text-warning';
    badge.textContent = labels.truncated(segment.originalLines);
    head.appendChild(badge);
  }
  const remove = document.createElement('button');
  remove.type = 'button';
  remove.dataset.quoteRemove = '';
  remove.setAttribute('aria-label', labels.remove);
  remove.className = 'shrink-0 rounded-sm px-1 opacity-70 hover:opacity-100';
  remove.textContent = '×';
  head.appendChild(remove);
  const body = document.createElement('span');
  body.dataset.quoteBody = '';
  chip.append(head, body);
  renderQuoteBody(chip, labels);
  return chip;
}

function buildChip(
  segment: Exclude<MentionSegment, { type: 'text' }>,
  labels: QuoteLabels
): HTMLSpanElement {
  if (segment.type === 'quote') return buildQuoteChip(segment, labels);
  const chipText =
    segment.type === 'file' ? (segment.label ?? fileMentionBasename(segment.path)) : segment.label;
  const chip = document.createElement('span');
  chip.contentEditable = 'false';
  chip.dataset.mentionKind = segment.type;
  if (segment.type === 'file') {
    chip.dataset.path = segment.path;
    if (segment.label) chip.dataset.label = segment.label;
    chip.title =
      chipText === fileMentionBasename(segment.path)
        ? segment.path
        : `${chipText} · ${segment.path}`;
  } else if (segment.type === 'chat') {
    chip.dataset.label = segment.label;
    chip.dataset.sessionFile = segment.sessionFile;
    if (segment.conversationId) chip.dataset.conversationId = segment.conversationId;
  } else {
    chip.dataset.id = segment.id;
    chip.dataset.label = segment.label;
    chip.dataset.path = segment.path;
    chip.dataset.text = segment.text;
    chip.dataset.imageId = segment.imageId;
    chip.title = `${segment.path}${segment.text ? ` · ${segment.text}` : ''}`;
  }
  chip.className = cn(
    // align-middle + leading-4：与正文（含 CJK）光学居中，与气泡侧 InlineMentionCard 同参数
    'mx-0.5 inline-flex max-w-52 items-center gap-1 rounded-md px-1.5 py-0.5 align-middle text-xs font-medium leading-4 select-none',
    CHIP_CLASS[segment.type]
  );
  const icon = document.createElement('span');
  icon.className = 'shrink-0 inline-flex';
  icon.innerHTML =
    segment.type === 'file' && /[\\/]$/.test(segment.path) ? FOLDER_SVG : ICON_SVG[segment.type];
  chip.appendChild(icon);
  const label = document.createElement('span');
  label.className = 'truncate';
  label.textContent = chipText;
  chip.appendChild(label);
  return chip;
}

function segmentFromChip(chip: HTMLElement): MentionSegment | null {
  if (chip.dataset.mentionKind === 'quote' && chip.dataset.text) {
    const originalLines = Number(chip.dataset.originalLines);
    return {
      type: 'quote',
      text: chip.dataset.text,
      ...(originalLines > 0 ? { originalLines } : {}),
      ...(chip.dataset.sideQuestionId ? { sideQuestionId: chip.dataset.sideQuestionId } : {}),
      ...(chip.dataset.sideQuestionTitle
        ? { sideQuestionTitle: chip.dataset.sideQuestionTitle }
        : {}),
    };
  }
  if (chip.dataset.mentionKind === 'file' && chip.dataset.path) {
    return {
      type: 'file',
      path: chip.dataset.path,
      ...(chip.dataset.label ? { label: chip.dataset.label } : {}),
    };
  }
  if (chip.dataset.mentionKind === 'chat' && chip.dataset.label && chip.dataset.sessionFile) {
    return {
      type: 'chat',
      label: chip.dataset.label,
      sessionFile: chip.dataset.sessionFile,
      ...(chip.dataset.conversationId ? { conversationId: chip.dataset.conversationId } : {}),
    };
  }
  if (
    chip.dataset.mentionKind === 'ui-element' &&
    chip.dataset.label &&
    chip.dataset.path &&
    chip.dataset.text
  ) {
    return {
      type: 'ui-element',
      id: chip.dataset.id ?? '',
      label: chip.dataset.label,
      path: chip.dataset.path,
      text: chip.dataset.text,
      imageId: chip.dataset.imageId ?? '',
    };
  }
  return null;
}

function isPrefixChip(node: Node | null | undefined): node is HTMLElement {
  return node instanceof HTMLElement && Boolean(node.dataset.prefixKind);
}

function prefixChipKey(chip: HTMLElement): string {
  return chip.dataset.prefixKind === 'recipient'
    ? `recipient:${chip.dataset.recipientKey ?? ''}:${chip.dataset.recipientLabel ?? ''}`
    : `slash:${chip.dataset.slash ?? ''}`;
}

function recipientPrefixKey(recipient: AgentTypeMentionCandidate): string {
  return `recipient:${recipient.typeKey}:${recipient.label}`;
}

function prefixChildCount(root: HTMLElement): number {
  let count = 0;
  let node = root.firstChild;
  while (node && isPrefixChip(node)) {
    count += 1;
    node = node.nextSibling;
  }
  return count;
}

/** 选区锚点是否落在节点内部（含节点自身） */
function selectionAnchorInside(node: Node): boolean {
  const anchor = window.getSelection()?.anchorNode;
  return anchor != null && (anchor === node || node.contains(anchor));
}

/** 光标放到节点之后，保持块级结构不把后续内容卷进节点 */
function placeCaretAfterNode(node: Node): void {
  const selection = window.getSelection();
  if (!selection) return;
  const range = document.createRange();
  range.setStartAfter(node);
  range.collapse(true);
  selection.removeAllRanges();
  selection.addRange(range);
}

/** 多个流式 token 都应是输入框顶层的兄弟节点，避免更新一个把另一个覆盖掉 */
function outermostLiveSpan(node: HTMLElement, root: HTMLElement): HTMLElement {
  let current = node;
  let parent = node.parentElement?.closest<HTMLElement>('[data-plugin-live]');
  while (parent && root.contains(parent)) {
    current = parent;
    parent = current.parentElement?.closest<HTMLElement>('[data-plugin-live]');
  }
  return current;
}

function closestNonEditable(node: Node, root: HTMLElement): HTMLElement | null {
  const el = node instanceof HTMLElement ? node : node.parentElement;
  const chip = el?.closest<HTMLElement>(
    '[contenteditable="false"], [data-mention-kind], [data-prefix-kind]'
  );
  return chip && root.contains(chip) ? chip : null;
}

function firstContentChild(root: HTMLElement): ChildNode | null {
  let node = root.firstChild;
  while (node && isPrefixChip(node)) node = node.nextSibling;
  return node;
}

function clearContentNodes(root: HTMLElement): void {
  let node = root.firstChild;
  while (node) {
    const next = node.nextSibling;
    if (!isPrefixChip(node)) node.remove();
    node = next;
  }
}

function hasContentNodes(root: HTMLElement): boolean {
  for (const node of root.childNodes) {
    if (isPrefixChip(node)) continue;
    if (node.nodeType !== Node.TEXT_NODE || (node.textContent ?? '').length > 0) return true;
  }
  return false;
}

function buildRemoveButton(ariaLabel: string): HTMLButtonElement {
  const button = document.createElement('button');
  button.type = 'button';
  button.dataset.prefixRemove = '';
  button.setAttribute('aria-label', ariaLabel);
  button.className = 'shrink-0 rounded-sm opacity-70 transition-opacity hover:opacity-100';
  button.innerHTML = X_SVG;
  return button;
}

function buildSlashPrefixChip(name: string, removeLabel: string): HTMLSpanElement {
  const kind = slashKind(name);
  const chip = document.createElement('span');
  chip.setAttribute('contenteditable', 'false');
  chip.dataset.prefixKind = 'slash';
  chip.dataset.slash = name;
  chip.className = cn(slashChipClass(kind), 'mr-1.5 leading-4 select-none');
  const icon = document.createElement('span');
  icon.className = 'shrink-0 inline-flex';
  icon.innerHTML = SLASH_ICON_SVG[kind];
  chip.appendChild(icon);
  chip.appendChild(document.createTextNode(slashLabel(name)));
  chip.appendChild(buildRemoveButton(removeLabel));
  return chip;
}

function buildRecipientPrefixChip(
  recipient: AgentTypeMentionCandidate,
  removeLabel: string
): HTMLSpanElement {
  const chip = document.createElement('span');
  chip.setAttribute('contenteditable', 'false');
  chip.dataset.prefixKind = 'recipient';
  chip.dataset.recipientKey = recipient.typeKey;
  chip.dataset.recipientLabel = recipient.label;
  chip.className = cn(mentionChipClass('agent-type'), 'mr-1.5 leading-4 select-none');
  const icon = document.createElement('span');
  icon.className = 'shrink-0 inline-flex';
  icon.innerHTML = BOT_SVG;
  const label = document.createElement('span');
  label.className = 'truncate';
  label.textContent = recipient.label;
  const srOnly = document.createElement('span');
  srOnly.className = 'sr-only';
  srOnly.textContent = recipient.typeKey;
  chip.append(icon, label, buildRemoveButton(removeLabel), srOnly);
  return chip;
}

function walkSegments(root: HTMLElement): MentionSegment[] {
  const segments: MentionSegment[] = [];
  const pushText = (text: string) => {
    if (!text) return;
    const last = segments.at(-1);
    if (last?.type === 'text') last.text += text;
    else segments.push({ type: 'text', text });
  };
  const visit = (node: Node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      pushText(node.textContent ?? '');
      return;
    }
    if (!(node instanceof HTMLElement)) return;
    if (node.dataset.prefixKind) return;
    if (node.dataset.mentionKind) {
      const segment = segmentFromChip(node);
      if (segment) segments.push(segment);
      return;
    }
    if (node.tagName === 'BR') {
      pushText('\n');
      return;
    }
    // 意外包裹层(粘贴残留等):按块级换行降级
    const isBlock = node.tagName === 'DIV' || node.tagName === 'P';
    if (isBlock && segments.length > 0) pushText('\n');
    for (const child of node.childNodes) visit(child);
  };
  for (const child of root.childNodes) visit(child);
  return segments;
}

/** 光标所在 text node 与其前缀文本(卡片是节点边界,token 不会跨卡片) */
function caretContext(root: HTMLElement): { node: Text; offset: number } | null {
  const selection = window.getSelection();
  if (!selection || selection.rangeCount === 0 || !selection.isCollapsed) return null;
  const { anchorNode, anchorOffset } = selection;
  if (!anchorNode || !root.contains(anchorNode)) return null;
  if (anchorNode.nodeType !== Node.TEXT_NODE) return null;
  return { node: anchorNode as Text, offset: anchorOffset };
}

type CaretTrigger = '@' | '/' | '$' | '#';

interface CaretToken {
  trigger: CaretTrigger;
  node: Text;
  start: number;
  end: number;
  query: string;
  slash: SlashCompletion | null;
}

interface DismissedToken {
  node: Text;
  start: number;
  trigger: CaretTrigger;
}

function caretTokenFrom(
  caret: { node: Text; offset: number },
  before: string,
  trigger: CaretTrigger,
  query: string,
  slash: SlashCompletion | null
): CaretToken {
  return {
    trigger,
    node: caret.node,
    start: before.length - query.length - 1,
    end: caret.offset,
    query,
    slash,
  };
}

function readCaretToken(root: HTMLElement): CaretToken | null {
  const caret = caretContext(root);
  if (!caret) return null;
  const before = caret.node.textContent?.slice(0, caret.offset) ?? '';
  const mentionQuery = extractMentionQuery(before, before.length);
  if (mentionQuery !== null) return caretTokenFrom(caret, before, '@', mentionQuery, null);
  const skillQuery = extractSkillQuery(before, before.length);
  if (skillQuery !== null) return caretTokenFrom(caret, before, '$', skillQuery, null);
  const pluginQuery = extractTriggerQuery(before);
  if (pluginQuery !== null) return caretTokenFrom(caret, before, '#', pluginQuery, null);
  const slash = slashCompletionFrom(before, caret.node === firstContentChild(root));
  if (!slash) return null;
  return caretTokenFrom(caret, before, '/', slash.query, slash);
}

function sameAnchor(anchor: DismissedToken | null, token: CaretToken | null): boolean {
  return (
    anchor !== null &&
    token !== null &&
    token.node === anchor.node &&
    token.start === anchor.start &&
    token.trigger === anchor.trigger
  );
}

function placeCaretAtContentStart(root: HTMLElement): void {
  const selection = window.getSelection();
  if (!selection) return;
  const first = firstContentChild(root);
  const range = document.createRange();
  if (first?.nodeType === Node.TEXT_NODE) {
    range.setStart(first, 0);
  } else {
    range.setStart(root, prefixChildCount(root));
  }
  range.collapse(true);
  selection.removeAllRanges();
  selection.addRange(range);
}

function placeCaretAtContentEnd(root: HTMLElement): void {
  const selection = window.getSelection();
  if (!selection) return;
  let last: ChildNode | null = null;
  for (let node = firstContentChild(root); node; node = node.nextSibling) last = node;
  const range = document.createRange();
  if (last?.nodeType === Node.TEXT_NODE) {
    range.setStart(last, last.textContent?.length ?? 0);
  } else if (last) {
    range.setStartAfter(last);
  } else {
    range.setStart(root, prefixChildCount(root));
  }
  range.collapse(true);
  selection.removeAllRanges();
  selection.addRange(range);
}

function caretPoint(root: HTMLElement, edge: 'start' | 'end'): { node: Node; offset: number } {
  if (edge === 'start') {
    const first = firstContentChild(root);
    if (first?.nodeType === Node.TEXT_NODE) return { node: first, offset: 0 };
    return { node: root, offset: prefixChildCount(root) };
  }
  let last: ChildNode | null = null;
  for (let node = firstContentChild(root); node; node = node.nextSibling) last = node;
  if (last?.nodeType === Node.TEXT_NODE) {
    return { node: last, offset: last.textContent?.length ?? 0 };
  }
  if (last?.parentNode) {
    return {
      node: last.parentNode,
      offset: Array.prototype.indexOf.call(last.parentNode.childNodes, last) + 1,
    };
  }
  return { node: root, offset: prefixChildCount(root) };
}

function sameCaretPoint(selection: Selection, point: { node: Node; offset: number }): boolean {
  const probe = document.createRange();
  try {
    probe.setStart(point.node, point.offset);
  } catch {
    return false;
  }
  probe.collapse(true);
  return selection.getRangeAt(0).compareBoundaryPoints(Range.START_TO_START, probe) === 0;
}

function readCaretEdge(root: HTMLElement): 'start' | 'end' | 'middle' {
  const selection = window.getSelection();
  if (!selection || selection.rangeCount === 0 || !selection.isCollapsed) return 'middle';
  const anchor = selection.anchorNode;
  if (!anchor || (anchor !== root && !root.contains(anchor))) return 'middle';
  const atStart = sameCaretPoint(selection, caretPoint(root, 'start'));
  const atEnd = sameCaretPoint(selection, caretPoint(root, 'end'));
  if (atStart) return 'start';
  if (atEnd) return 'end';
  return 'middle';
}

function readSingleLine(root: HTMLElement): boolean {
  const text = walkSegments(root)
    .map((segment) => (segment.type === 'text' ? segment.text : ''))
    .join('');
  if (text.includes('\n')) return false;
  const first = firstContentChild(root);
  if (!first) return true;
  let last: ChildNode = first;
  for (let node: ChildNode | null = first; node; node = node.nextSibling) last = node;
  const range = document.createRange();
  try {
    if (first.nodeType === Node.TEXT_NODE) range.setStart(first, 0);
    else range.setStart(root, prefixChildCount(root));
    if (last.nodeType === Node.TEXT_NODE) range.setEnd(last, last.textContent?.length ?? 0);
    else range.setEndAfter(last);
  } catch {
    return true;
  }
  const rects = typeof range.getClientRects === 'function' ? range.getClientRects() : [];
  let top: number | null = null;
  for (const rect of rects) {
    if (rect.width === 0 && rect.height === 0) continue;
    const y = Math.round(rect.top);
    if (top === null) top = y;
    else if (Math.abs(y - top) > 1) return false;
  }
  return true;
}

/**
 * iOS 第三方键盘（搜狗等）的光标移动键不发 KeyEvent，走 UITextInput 的
 * setSelectedTextRange，到达边界后再按会越界，有两种形态：
 * a) 折叠选区从文本节点挪到元素节点锚点（如 (root, 0)），WebKit 不绘制光标；
 * b) 选区直接被推出编辑器到周围 DOM（光标「滑出输入框」）。
 * 形态 a 由本函数规范回相邻文本节点的等价位置；形态 b 在 selectionchange
 * 监听里拉回最近一次编辑器内的位置。
 */
function normalizedCaretRange(root: HTMLElement, selection: Selection): Range | null {
  if (selection.rangeCount === 0 || !selection.isCollapsed) return null;
  const { anchorNode, anchorOffset } = selection;
  if (!anchorNode || anchorNode.nodeType === Node.TEXT_NODE) return null;
  if (anchorNode !== root && !root.contains(anchorNode)) return null;
  const prefixCount = anchorNode === root ? prefixChildCount(root) : 0;
  if (anchorNode === root && anchorOffset < prefixCount) {
    const first = firstContentChild(root);
    const range = document.createRange();
    if (first?.nodeType === Node.TEXT_NODE) range.setStart(first, 0);
    else range.setStart(root, prefixCount);
    range.collapse(true);
    return range;
  }
  const children = anchorNode.childNodes;
  const after = children[anchorOffset];
  const before = anchorOffset > prefixCount ? children[anchorOffset - 1] : undefined;
  const target =
    after?.nodeType === Node.TEXT_NODE
      ? { node: after as Text, offset: 0 }
      : before?.nodeType === Node.TEXT_NODE
        ? { node: before as Text, offset: (before as Text).length }
        : null;
  if (!target) return null;
  const range = document.createRange();
  range.setStart(target.node, target.offset);
  range.collapse(true);
  return range;
}

function prefixChipBesideCaret(root: HTMLElement): HTMLElement | null {
  const selection = window.getSelection();
  if (!selection || selection.rangeCount === 0 || !selection.isCollapsed) return null;
  const { anchorNode, anchorOffset } = selection;
  if (!anchorNode || (anchorNode !== root && !root.contains(anchorNode))) return null;
  if (anchorNode.nodeType === Node.TEXT_NODE) {
    if (anchorOffset !== 0) return null;
    let current: Node | null = anchorNode.previousSibling;
    while (current instanceof Text && current.length === 0) current = current.previousSibling;
    return isPrefixChip(current) ? current : null;
  }
  if (anchorNode !== root) return null;
  let index = anchorOffset - 1;
  while (index >= 0) {
    const node = root.childNodes[index];
    if (node instanceof Text && node.length === 0) {
      index -= 1;
      continue;
    }
    return isPrefixChip(node) ? node : null;
  }
  return null;
}

function isMentionChip(node: Node | null | undefined): node is HTMLElement {
  return node instanceof HTMLElement && Boolean(node.dataset.mentionKind);
}

function isIgnorableText(node: Node | null | undefined): node is Text {
  return node instanceof Text && !/[^\s\u00a0]/.test(node.textContent ?? '');
}

function chipBesideCaret(root: HTMLElement, side: 'before' | 'after'): HTMLElement | null {
  const selection = window.getSelection();
  if (!selection || selection.rangeCount === 0 || !selection.isCollapsed) return null;
  const { anchorNode, anchorOffset } = selection;
  if (!anchorNode || !root.contains(anchorNode)) return null;

  if (anchorNode.nodeType === Node.TEXT_NODE) {
    const text = anchorNode.textContent ?? '';
    if (side === 'before') {
      if (/[^\s\u00a0]/.test(text.slice(0, anchorOffset))) return null;
      let current: Node | null = anchorNode.previousSibling;
      while (isIgnorableText(current)) current = current.previousSibling;
      return isMentionChip(current) ? current : null;
    }
    if (/[^\s\u00a0]/.test(text.slice(anchorOffset))) return null;
    let current: Node | null = anchorNode.nextSibling;
    while (isIgnorableText(current)) current = current.nextSibling;
    return isMentionChip(current) ? current : null;
  }

  const children = anchorNode.childNodes;
  if (side === 'before') {
    let index = anchorOffset - 1;
    while (index >= 0 && isIgnorableText(children[index])) index -= 1;
    const node = index >= 0 ? children[index] : null;
    return isMentionChip(node) ? node : null;
  }
  let index = anchorOffset;
  while (index < children.length && isIgnorableText(children[index])) index += 1;
  const node = children[index];
  return isMentionChip(node) ? node : null;
}

function removeMentionChip(chip: HTMLElement, root: HTMLElement): void {
  const next = chip.nextSibling;
  if (isIgnorableText(next)) next.remove();
  const prev = chip.previousSibling;
  chip.remove();
  if (prev) {
    placeCaretAfter(prev);
    return;
  }
  const selection = window.getSelection();
  if (!selection) return;
  const range = document.createRange();
  range.setStart(root, 0);
  range.collapse(true);
  selection.removeAllRanges();
  selection.addRange(range);
}

function placeCaretAfter(node: Node): void {
  const selection = window.getSelection();
  if (!selection) return;
  const range = document.createRange();
  range.setStartAfter(node);
  range.collapse(true);
  selection.removeAllRanges();
  selection.addRange(range);
}

const EMPTY_SLASHES: readonly string[] = [];

export const MentionEditor = forwardRef<MentionEditorHandle, MentionEditorProps>(
  function MentionEditor(
    {
      placeholder,
      disabled,
      className,
      slashes = EMPTY_SLASHES,
      recipient,
      onRemoveSlash,
      onRemoveRecipient,
      onPrefixChange,
      onStateChange,
      onKeyDown,
      onPaste,
      onPasteText,
      onCompositionStart,
      onCompositionEnd,
      onFocus,
      onBlur,
      onPointerDown,
      onChipActivate,
      ariaProps,
    },
    ref
  ) {
    const { t } = useI18n();
    const rootRef = useRef<HTMLDivElement>(null);
    const labels: QuoteLabels = {
      title: (count) => t('Quote · {{count}} lines', { count }),
      sideQuestionTitle: (title) =>
        title ? t('Side Question: {{title}}', { title }) : t('Side Question'),
      truncated: (count) => t('Truncated · original {{count}} lines', { count }),
      expand: t('Click to expand'),
      remove: t('Remove quote'),
    };
    const labelsRef = useRef(labels);
    labelsRef.current = labels;
    const prefixRef = useRef({ slashes, recipient, placeholder, onPrefixChange });
    prefixRef.current = { slashes, recipient, placeholder, onPrefixChange };
    /** 撤销会把已删的收件人胶囊放回 DOM，凭键找回完整候选项 */
    const knownRecipientsRef = useRef(new Map<string, AgentTypeMentionCandidate>());
    const removeSlashLabel = t('Remove');
    const removeRecipientLabel = t('Remove Agent recipient');
    /** 最近一次落在编辑器内文本节点上的光标，选区被 IME 推出去时用它拉回 */
    const lastCaretRef = useRef<{ node: Text; offset: number } | null>(null);
    const dismissedRef = useRef<DismissedToken | null>(null);
    /** 插件流式上屏的活跃锚点，按 token 原位更新而不破坏周边 @ 卡片 */
    const liveSpansRef = useRef(new Map<string, HTMLSpanElement>());

    const syncEmptyAttr = useCallback((root: HTMLElement) => {
      root.dataset.empty =
        !hasContentNodes(root) && prefixRef.current.placeholder ? 'true' : 'false';
    }, []);

    // 将前置收件人与斜杠/技能胶囊同步为编辑器首部 cE=false 原子块，使正文同流内联、换行贴左
    useLayoutEffect(() => {
      const root = rootRef.current;
      if (!root) return;
      const desiredKeys = [
        ...(recipient ? [recipientPrefixKey(recipient)] : []),
        ...slashes.map((name) => `slash:${name}`),
      ];
      if (recipient) knownRecipientsRef.current.set(recipientPrefixKey(recipient), recipient);
      const existing = Array.from(root.childNodes).filter(isPrefixChip);
      const leadingMatch =
        existing.length === desiredKeys.length &&
        desiredKeys.every((key, index) => {
          const child = root.childNodes[index];
          return isPrefixChip(child) && prefixChipKey(child) === key;
        });

      if (!leadingMatch) {
        const selection = window.getSelection();
        const hadFocus = document.activeElement === root;
        const oldPrefixCount = prefixChildCount(root);
        const caretInContent =
          hadFocus &&
          selection !== null &&
          selection.rangeCount > 0 &&
          selection.anchorNode !== null &&
          selection.anchorNode !== root &&
          root.contains(selection.anchorNode) &&
          !existing.some((chip) => chip.contains(selection.anchorNode));
        const caretAtContentSlot =
          hadFocus &&
          selection !== null &&
          selection.rangeCount > 0 &&
          selection.anchorNode === root &&
          selection.anchorOffset > oldPrefixCount;
        const caretOffsetAfterPrefix = caretAtContentSlot
          ? selection.anchorOffset - oldPrefixCount
          : null;

        for (const chip of existing) chip.remove();
        if (desiredKeys.length > 0) {
          const fragment = document.createDocumentFragment();
          if (recipient) {
            fragment.appendChild(buildRecipientPrefixChip(recipient, removeRecipientLabel));
          }
          for (const name of slashes) {
            fragment.appendChild(buildSlashPrefixChip(name, removeSlashLabel));
          }
          root.insertBefore(fragment, root.firstChild);
        }

        if (hadFocus && !caretInContent && selection) {
          if (caretOffsetAfterPrefix !== null) {
            const range = document.createRange();
            const targetOffset = Math.min(
              desiredKeys.length + caretOffsetAfterPrefix,
              root.childNodes.length
            );
            range.setStart(root, targetOffset);
            range.collapse(true);
            selection.removeAllRanges();
            selection.addRange(range);
          } else {
            placeCaretAtContentStart(root);
          }
        }
      }

      root.dataset.empty = !hasContentNodes(root) && placeholder ? 'true' : 'false';
    }, [slashes, recipient, placeholder, removeSlashLabel, removeRecipientLabel]);

    // 展开的引用块：点它以外的任何地方就缩回
    useEffect(() => {
      const handler = (event: Event) => {
        const target = event.target as Node | null;
        for (const chip of rootRef.current?.querySelectorAll<HTMLElement>(
          '[data-mention-kind="quote"][data-expanded]'
        ) ?? []) {
          if (target && chip.contains(target)) continue;
          delete chip.dataset.expanded;
          renderQuoteBody(chip, labelsRef.current);
        }
      };
      document.addEventListener('pointerdown', handler);
      return () => document.removeEventListener('pointerdown', handler);
    }, []);

    // 修复 iOS IME 光标键的两种越界形态（见 normalizedCaretRange 注释）。
    // 用户点击编辑器外会先转移焦点，activeElement 守卫保证不干扰正常交互。
    useEffect(() => {
      const handler = () => {
        const root = rootRef.current;
        if (!root || document.activeElement !== root) return;
        const selection = window.getSelection();
        if (!selection || selection.rangeCount === 0 || !selection.isCollapsed) return;
        const anchor = selection.anchorNode;
        if (anchor && (anchor === root || root.contains(anchor))) {
          const normalized = normalizedCaretRange(root, selection);
          if (normalized) {
            selection.removeAllRanges();
            selection.addRange(normalized);
          } else if (anchor.nodeType === Node.TEXT_NODE) {
            lastCaretRef.current = { node: anchor as Text, offset: selection.anchorOffset };
          }
          return;
        }
        // 焦点还在编辑器而选区已在外面：IME 把光标推出去了，拉回最近位置
        const last = lastCaretRef.current;
        if (last?.node.isConnected && root.contains(last.node)) {
          const range = document.createRange();
          range.setStart(last.node, Math.min(last.offset, last.node.length));
          range.collapse(true);
          selection.removeAllRanges();
          selection.addRange(range);
        } else {
          placeCaretAtContentStart(root);
        }
      };
      document.addEventListener('selectionchange', handler);
      return () => document.removeEventListener('selectionchange', handler);
    }, []);

    const emitState = useCallback(() => {
      const root = rootRef.current;
      if (!root) return;
      syncEmptyAttr(root);
      const segments = walkSegments(root);
      const plainText = segments
        .map((segment) => (segment.type === 'text' ? segment.text : '\uFFFC'))
        .join('');
      const hasMentions = segments.some((segment) => segment.type !== 'text');
      const token = readCaretToken(root);
      if (!sameAnchor(dismissedRef.current, token)) dismissedRef.current = null;
      const suppressed = dismissedRef.current !== null;
      onStateChange({
        plainText,
        hasMentions,
        segments,
        mentionQuery: !suppressed && token?.trigger === '@' ? token.query : null,
        slash: !suppressed && token?.trigger === '/' && token.slash ? token.slash : null,
        skillQuery: !suppressed && token?.trigger === '$' ? token.query : null,
        pluginQuery: !suppressed && token?.trigger === '#' ? token.query : null,
      });
    }, [onStateChange, syncEmptyAttr]);

    const handleInput = useCallback(() => {
      const root = rootRef.current;
      if (root) {
        // 原生编辑只会整块删掉或（撤销时）放回前置胶囊：以 DOM 为准回写，看到的胶囊就是会发送的胶囊
        const { slashes: expected, recipient: expectedRecipient } = prefixRef.current;
        const slashes: string[] = [];
        let recipientKey: string | undefined;
        for (const node of root.childNodes) {
          if (!isPrefixChip(node)) continue;
          if (node.dataset.prefixKind === 'recipient') recipientKey = prefixChipKey(node);
          else if (node.dataset.slash) slashes.push(node.dataset.slash);
        }
        const changed =
          recipientKey !== (expectedRecipient && recipientPrefixKey(expectedRecipient)) ||
          slashes.length !== expected.length ||
          slashes.some((name, index) => name !== expected[index]);
        if (changed) {
          prefixRef.current.onPrefixChange?.({
            slashes,
            recipient: recipientKey ? knownRecipientsRef.current.get(recipientKey) : undefined,
          });
        }
      }
      emitState();
    }, [emitState]);

    /** 光标处活动 token 的范围(@、/、$ 或 #) */
    const activeTokenRange = useCallback(
      (prefix: '@' | '/' | '$' | '#'): { node: Text; start: number; end: number } | null => {
        const root = rootRef.current;
        if (!root) return null;
        const token = readCaretToken(root);
        if (!token || token.trigger !== prefix || sameAnchor(dismissedRef.current, token))
          return null;
        return { node: token.node, start: token.start, end: token.end };
      },
      []
    );

    const insertNodeAtCaret = useCallback(
      (build: () => Node, replaceToken: boolean) => {
        const root = rootRef.current;
        if (!root) return;
        const range = document.createRange();
        const token = replaceToken ? activeTokenRange('@') : null;
        const selection = window.getSelection();
        const selected =
          selection &&
          selection.rangeCount > 0 &&
          root.contains(selection.getRangeAt(0).commonAncestorContainer)
            ? selection.getRangeAt(0).cloneRange()
            : null;
        root.focus();
        if (token) {
          range.setStart(token.node, token.start);
          range.setEnd(token.node, token.end);
          range.deleteContents();
        } else if (selected && root.contains(selected.commonAncestorContainer)) {
          const startChip = closestNonEditable(selected.startContainer, root);
          const endChip = closestNonEditable(selected.endContainer, root);
          if (selected.collapsed) {
            const startEl =
              selected.startContainer instanceof HTMLElement
                ? selected.startContainer
                : selected.startContainer.parentElement;
            const liveEl = startEl?.closest<HTMLElement>('[data-plugin-live]');
            if (startChip) {
              range.setStartAfter(startChip);
              range.collapse(true);
            } else if (liveEl && root.contains(liveEl)) {
              range.setStartAfter(outermostLiveSpan(liveEl, root));
              range.collapse(true);
            } else if (selected.startContainer.nodeType === Node.TEXT_NODE) {
              const textNode = selected.startContainer as Text;
              range.setStart(textNode, Math.min(selected.startOffset, textNode.length));
              range.collapse(true);
            } else {
              const minOffset = selected.startContainer === root ? prefixChildCount(root) : 0;
              const offset = Math.min(
                Math.max(selected.startOffset, minOffset),
                selected.startContainer.childNodes.length
              );
              range.setStart(selected.startContainer, offset);
              range.collapse(true);
            }
          } else if (startChip && startChip === endChip) {
            range.setStartAfter(startChip);
            range.collapse(true);
          } else {
            if (startChip) range.setStartBefore(startChip);
            else range.setStart(selected.startContainer, selected.startOffset);
            if (endChip) range.setEndAfter(endChip);
            else range.setEnd(selected.endContainer, selected.endOffset);
            range.deleteContents();
            if (range.startContainer === root) {
              const minOffset = prefixChildCount(root);
              if (range.startOffset < minOffset) {
                range.setStart(root, minOffset);
                range.collapse(true);
              }
            }
          }
        } else {
          const caret = caretContext(root);
          if (caret && !closestNonEditable(caret.node, root)) {
            range.setStart(caret.node, Math.min(caret.offset, caret.node.length));
            range.collapse(true);
          } else {
            range.selectNodeContents(root);
            range.collapse(false);
          }
        }
        const node = build();
        range.insertNode(node);
        const space = document.createTextNode('\u00a0');
        node.parentNode?.insertBefore(space, node.nextSibling);
        placeCaretAfter(space);
        handleInput();
      },
      [activeTokenRange, handleInput]
    );

    useImperativeHandle(
      ref,
      () => ({
        focus: () => {
          const root = rootRef.current;
          if (!root) return;
          root.focus();
          const selection = window.getSelection();
          const prefixCount = prefixChildCount(root);
          if (!selection || prefixCount === 0) return;
          const inRoot =
            selection.rangeCount > 0 &&
            selection.anchorNode !== null &&
            (selection.anchorNode === root || root.contains(selection.anchorNode));
          if (!inRoot) {
            const range = document.createRange();
            range.selectNodeContents(root);
            range.collapse(false);
            selection.removeAllRanges();
            selection.addRange(range);
          } else if (selection.anchorNode === root && selection.anchorOffset < prefixCount) {
            placeCaretAtContentStart(root);
          }
        },
        focusAtEnd: () => {
          const root = rootRef.current;
          if (!root) return;
          root.focus();
          placeCaretAtContentEnd(root);
        },
        isEmpty: () => {
          const root = rootRef.current;
          if (!root) return true;
          const segments = walkSegments(root);
          return !segments.some(
            (segment) => segment.type !== 'text' || segment.text.trim().length > 0
          );
        },
        getSegments: () => (rootRef.current ? walkSegments(rootRef.current) : []),
        setSegments: (segments) => {
          const root = rootRef.current;
          if (!root) return;
          liveSpansRef.current.clear();
          clearContentNodes(root);
          for (const segment of segments) {
            if (segment.type === 'text') {
              root.appendChild(document.createTextNode(segment.text));
            } else {
              root.appendChild(buildChip(segment, labelsRef.current));
            }
          }
          emitState();
        },
        clear: () => {
          const root = rootRef.current;
          if (!root) return;
          liveSpansRef.current.clear();
          clearContentNodes(root);
          emitState();
        },
        insertMention: (candidate) => {
          const segment =
            candidate.kind === 'file'
              ? { type: 'file' as const, path: candidate.relativePath, label: candidate.label }
              : candidate.kind === 'chat'
                ? {
                    type: 'chat' as const,
                    label: candidate.label,
                    sessionFile: candidate.sessionFile,
                    conversationId: candidate.id,
                  }
                : {
                    type: 'ui-element' as const,
                    id: candidate.id,
                    label: candidate.label,
                    path: candidate.path,
                    text: candidate.text,
                    imageId: candidate.imageId,
                  };
          insertNodeAtCaret(
            () => buildChip(segment, labelsRef.current),
            candidate.kind !== 'ui-element'
          );
        },
        dismissToken: () => {
          const root = rootRef.current;
          if (!root) return;
          const token = readCaretToken(root);
          if (!token) return;
          dismissedRef.current = { node: token.node, start: token.start, trigger: token.trigger };
          emitState();
        },
        consumeToken: (prefix) => {
          const token = activeTokenRange(prefix);
          if (!token) return;
          const root = rootRef.current;
          if (!root) return;
          const range = document.createRange();
          range.setStart(token.node, token.start);
          range.setEnd(token.node, token.end);
          range.deleteContents();
          // 候选是 <button role="option">：点它时焦点可能已经离开编辑器，删掉查询词后
          // 按钮跟着卸载，焦点掉回 body，之后敲 $ / @ 都不入字也不发 input。
          // 与 insertNodeAtCaret 一致，改完 DOM 把焦点收回编辑器（前置胶囊的
          // caret 复位也只在 activeElement===root 时才做）。
          root.focus();
          emitState();
        },
        insertFileChip: (path, label) => {
          insertNodeAtCaret(
            () => buildChip({ type: 'file', path, ...(label ? { label } : {}) }, labelsRef.current),
            false
          );
        },
        insertText: (text) => {
          insertNodeAtCaret(() => document.createTextNode(text), false);
        },
        setLiveText: (token, text) => {
          const root = rootRef.current;
          if (!root) return false;
          const existing = liveSpansRef.current.get(token);
          if (existing?.isConnected && root.contains(existing)) {
            const caretInside = selectionAnchorInside(existing);
            existing.textContent = text;
            // 光标原本在流式文本里时挪到文本之后，后续输入与组字不落进会被覆盖的节点
            if (caretInside) placeCaretAfterNode(existing);
            emitState();
            return true;
          }
          liveSpansRef.current.delete(token);
          if (!text) return false;
          const span = document.createElement('span');
          span.dataset.pluginLive = '1';
          span.appendChild(document.createTextNode(text));
          const selection = window.getSelection();
          let inserted = false;
          if (selection && selection.rangeCount > 0) {
            const selRange = selection.getRangeAt(0);
            const container = selRange.startContainer;
            if (container === root || root.contains(container)) {
              const range = selRange.cloneRange();
              const chipEl =
                container instanceof HTMLElement
                  ? container.closest<HTMLElement>('[contenteditable="false"]')
                  : container.parentElement?.closest<HTMLElement>('[contenteditable="false"]');
              const liveEl =
                container instanceof HTMLElement
                  ? container.closest<HTMLElement>('[data-plugin-live]')
                  : container.parentElement?.closest<HTMLElement>('[data-plugin-live]');
              if (chipEl && root.contains(chipEl)) {
                range.setStartAfter(chipEl);
                range.collapse(true);
              } else if (liveEl && root.contains(liveEl)) {
                range.setStartAfter(outermostLiveSpan(liveEl, root));
                range.collapse(true);
              } else if (container === root && range.startOffset < prefixChildCount(root)) {
                range.setStart(root, prefixChildCount(root));
                range.collapse(true);
              } else if (!range.collapsed) {
                range.deleteContents();
              }
              range.insertNode(span);
              inserted = true;
            }
          }
          if (!inserted) root.appendChild(span);
          liveSpansRef.current.set(token, span);
          if (inserted) placeCaretAfterNode(span);
          emitState();
          return true;
        },
        commitLiveText: (token, text) => {
          const root = rootRef.current;
          if (!root) return;
          const existing = liveSpansRef.current.get(token);
          liveSpansRef.current.delete(token);
          // 输入框清空、切会话或用户删掉锚点后迟到的定稿不再写回草稿
          if (!existing?.isConnected || !root.contains(existing)) return;
          const finalText = text !== undefined ? text : (existing.textContent ?? '');
          const selection = window.getSelection();
          const anchor = selection?.anchorNode ?? null;
          const caretInside = anchor !== null && (anchor === existing || existing.contains(anchor));
          const parent = existing.parentNode;
          const childIndex = parent
            ? (Array.prototype.indexOf.call(parent.childNodes, existing) as number)
            : -1;
          const caretAtBoundary =
            anchor === parent && childIndex >= 0 && selection?.anchorOffset === childIndex + 1;
          if (!finalText) {
            existing.remove();
            if (selection && (caretInside || caretAtBoundary)) {
              const range = document.createRange();
              if (parent && childIndex >= 0) {
                range.setStart(parent, Math.min(childIndex, parent.childNodes.length));
              } else {
                range.selectNodeContents(root);
                range.collapse(false);
              }
              range.collapse(true);
              selection.removeAllRanges();
              selection.addRange(range);
            }
            emitState();
            return;
          }
          const textNode = document.createTextNode(finalText);
          existing.replaceWith(textNode);
          if (selection && (caretInside || caretAtBoundary)) {
            const range = document.createRange();
            range.setStart(textNode, textNode.length);
            range.collapse(true);
            selection.removeAllRanges();
            selection.addRange(range);
            lastCaretRef.current = { node: textNode, offset: textNode.length };
          }
          emitState();
        },
        insertQuote: (quote) => {
          const root = rootRef.current;
          if (!root) return;
          // 焦点已在时间线上，原光标不可靠：统一追加到末尾，接着就能写追问
          const space = document.createTextNode('\u00a0');
          root.append(buildChip(quote, labelsRef.current), space);
          root.focus();
          window.getSelection()?.collapse(space, space.length);
          root.scrollTop = root.scrollHeight;
          emitState();
        },
        getMentionAnchorRect: () => {
          const token = activeTokenRange('@');
          if (!token) return null;
          const range = document.createRange();
          range.setStart(token.node, token.start);
          range.setEnd(token.node, Math.min(token.start + 1, token.node.length));
          return range.getBoundingClientRect();
        },
        placeCaret: (edge) => {
          const root = rootRef.current;
          if (!root) return;
          root.focus();
          if (edge === 'start') placeCaretAtContentStart(root);
          else placeCaretAtContentEnd(root);
        },
        caretEdge: () => {
          const root = rootRef.current;
          return root ? readCaretEdge(root) : 'middle';
        },
        singleLine: () => {
          const root = rootRef.current;
          return root ? readSingleLine(root) : true;
        },
      }),
      [activeTokenRange, emitState, insertNodeAtCaret]
    );

    return (
      // biome-ignore lint/a11y/useAriaPropsSupportedByRole: contentEditable 输入必须是 textbox，aria-placeholder 无原生等价
      <div
        ref={rootRef}
        contentEditable={!disabled}
        role={ariaProps?.role ?? 'textbox'}
        aria-placeholder={placeholder}
        data-placeholder={placeholder}
        {...ariaProps}
        onInput={handleInput}
        onFocus={onFocus}
        onBlur={onBlur}
        onPointerDown={onPointerDown}
        onMouseDown={(event) => {
          const target = event.target;
          if (target instanceof Element && target.closest('[data-prefix-remove]')) {
            event.preventDefault();
          }
        }}
        onKeyDown={(event) => {
          if (
            !event.nativeEvent.isComposing &&
            (event.key === 'Backspace' || event.key === 'Delete')
          ) {
            const root = rootRef.current;
            const chip =
              root && chipBesideCaret(root, event.key === 'Backspace' ? 'before' : 'after');
            if (chip && root) {
              event.preventDefault();
              removeMentionChip(chip, root);
              emitState();
              return;
            }
            if (event.key === 'Backspace' && root) {
              const prefixChip = prefixChipBesideCaret(root);
              if (prefixChip) {
                event.preventDefault();
                if (prefixChip.dataset.prefixKind === 'recipient') {
                  onRemoveRecipient?.();
                } else if (prefixChip.dataset.slash) {
                  onRemoveSlash?.(prefixChip.dataset.slash);
                }
                return;
              }
            }
          }
          // Shift+Enter 不拦截：浏览器原生 insertLineBreak 会处理末尾双 <br> 占位等
          // 边界（手工插 \n/<br> 后尾部光标会被折回，后续输入位置错乱）；
          // 序列化端 walkSegments 已把 <br>/块元素降级为 '\n'
          onKeyDown(event);
        }}
        onClick={(event) => {
          const target = event.target;
          if (!(target instanceof Element)) return;
          const prefixRemove = target.closest('[data-prefix-remove]');
          if (prefixRemove) {
            const prefixChip = prefixRemove.closest('[data-prefix-kind]');
            if (prefixChip instanceof HTMLElement && rootRef.current?.contains(prefixChip)) {
              if (prefixChip.dataset.prefixKind === 'recipient') {
                onRemoveRecipient?.();
              } else if (prefixChip.dataset.slash) {
                onRemoveSlash?.(prefixChip.dataset.slash);
              }
              rootRef.current.focus();
            }
            return;
          }
          const chip = target.closest('[data-mention-kind]');
          if (!(chip instanceof HTMLElement) || !rootRef.current?.contains(chip)) return;
          if (chip.dataset.mentionKind === 'quote') {
            if (target.closest('[data-quote-remove]')) {
              removeMentionChip(chip, rootRef.current);
              emitState();
            } else if (chip.dataset.expanded !== 'true') {
              chip.dataset.expanded = 'true';
              renderQuoteBody(chip, labelsRef.current);
            }
            return;
          }
          if (!onChipActivate) return;
          const segment = segmentFromChip(chip);
          if (segment) onChipActivate(segment);
        }}
        onKeyUp={(event) => {
          if (event.key !== 'Escape') emitState();
        }}
        onMouseUp={emitState}
        onPaste={(event) => {
          if (disabled) {
            event.preventDefault();
            return;
          }
          if (event.clipboardData.files.length > 0) {
            onPaste(event);
            return;
          }
          // 强制纯文本粘贴,防止外来 HTML 污染段模型
          event.preventDefault();
          const quote = quoteFromClipboardHtml(event.clipboardData.getData('text/html'));
          if (quote) {
            insertNodeAtCaret(() => buildChip(quote, labelsRef.current), false);
            return;
          }
          const text = event.clipboardData.getData('text/plain');
          if (!text) return;
          if (onPasteText?.(text)) return;
          document.execCommand('insertText', false, text);
        }}
        onCompositionStart={onCompositionStart}
        onCompositionEnd={() => {
          onCompositionEnd();
          emitState();
        }}
        className={cn(
          // min-h-10 对齐旧 textarea rows={2}（text-sm 行高 20px × 2）
          'max-h-40 min-h-10 min-w-0 flex-1 overflow-y-auto break-words whitespace-pre-wrap outline-none',
          MENTION_EDITOR_TEXT_METRICS_CLASS,
          'data-[empty=true]:after:pointer-events-none data-[empty=true]:after:text-muted-foreground data-[empty=true]:after:content-[attr(data-placeholder)]',
          disabled && 'opacity-60',
          className
        )}
      />
    );
  }
);
