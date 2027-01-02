import { parseHTML } from 'linkedom';
import { act, useEffect, useRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerComposerInsertQuote } from './composerMentionBridge';
import { MentionEditor, type MentionEditorHandle } from './MentionEditor';
import { createEditorPayload } from './mentionComposer';
import { QuoteSelectionButton } from './QuoteSelectionButton';
import { buildQuoteSegment, formatQuoteMarkdown } from './quoteSelection';

vi.mock('@/i18n', () => ({
  useI18n: () => ({
    t: (key: string, vars?: Record<string, unknown>) =>
      key.replace(/\{\{(\w+)\}\}/g, (_m, name: string) => String(vars?.[name])),
  }),
}));
let enabled = true;
vi.mock('@/stores/settings', () => ({
  useSettingsStore: (select: (state: object) => unknown) =>
    select({ quoteSelectionButton: enabled }),
}));
const { enqueueSideQuestionQuote, openSideQuestionTab, clipboardWrite, addToastMock } = vi.hoisted(
  () => ({
    enqueueSideQuestionQuote: vi.fn(),
    openSideQuestionTab: vi.fn(),
    clipboardWrite: vi.fn((_text: string) => Promise.resolve()),
    addToastMock: vi.fn(),
  })
);
vi.mock('@/stores/sessions', () => ({
  useSessionsStore: {
    getState: () => ({ enqueueSideQuestionQuote }),
  },
}));
vi.mock('@/lib/sidePanelDock', () => ({
  openSideQuestionTab,
}));
vi.mock('@/hooks/useViewport', () => ({ useIsMobile: () => false }));
vi.mock('@/components/ui/toast', () => ({ addToast: addToastMock }));

let selection: Selection | null = null;
let selectionRect = { top: 100, bottom: 120, left: 50, right: 150 };
let root: Root;
let host: HTMLElement;
let editor: MentionEditorHandle | null = null;

class FakeResizeObserver {
  static instances: FakeResizeObserver[] = [];
  readonly targets = new Set<Element>();
  disconnected = false;
  constructor(readonly callback: () => void) {
    FakeResizeObserver.instances.push(this);
  }
  observe(target: Element) {
    this.targets.add(target);
  }
  unobserve(target: Element) {
    this.targets.delete(target);
  }
  disconnect() {
    this.disconnected = true;
    this.targets.clear();
  }
}

function Harness({
  conversationId,
  canSideQuestion,
}: {
  conversationId?: string;
  canSideQuestion?: boolean;
} = {}) {
  const editorRef = useRef<MentionEditorHandle>(null);
  const timelineRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    editor = editorRef.current;
    return registerComposerInsertQuote((quote) => editorRef.current?.insertQuote(quote));
  }, []);
  return (
    <>
      <div ref={timelineRef} data-enso="timeline">
        <div data-nav-key="1">
          <p id="msg">hello world</p>
        </div>
        <div data-nav-key="2">
          <div data-enso="code-block" data-language="ts">
            <pre>
              <code id="code">{'const a = 1;\nconst b = 2;'}</code>
            </pre>
          </div>
        </div>
        <div data-nav-key="3">
          <p id="msg-dup">hello world</p>
        </div>
      </div>
      <QuoteSelectionButton
        containerRef={timelineRef}
        conversationId={conversationId}
        canSideQuestion={canSideQuestion}
      />
      <MentionEditor
        ref={editorRef}
        placeholder=""
        onStateChange={() => {}}
        onKeyDown={() => {}}
        onPaste={() => {}}
        onCompositionStart={() => {}}
        onCompositionEnd={() => {}}
      />
    </>
  );
}

const textNode = (id: string) => host.querySelector(`#${id}`)?.firstChild as Node;

function select(anchor: Node, text: string, focus: Node = anchor) {
  selection = {
    rangeCount: 1,
    isCollapsed: false,
    anchorNode: anchor,
    focusNode: focus,
    toString: () => text,
    getRangeAt: () => ({
      commonAncestorContainer: anchor,
      cloneContents: () => document.createDocumentFragment(),
      getBoundingClientRect: () => selectionRect,
    }),
    removeAllRanges: () => {
      selection = null;
    },
    collapse: () => {},
    addRange: () => {},
  } as unknown as Selection;
  document.dispatchEvent(new window.Event('selectionchange'));
}

const quoteButton = () =>
  document.querySelector('[data-enso="quote-selection"]') as HTMLElement | null;
const quoteToolbar = () =>
  document.querySelector('[data-enso="quote-selection-toolbar"]') as HTMLElement | null;
const copyQuoteButton = () =>
  document.querySelector('[data-enso="copy-quote-selection"]') as HTMLElement | null;
const quoteChip = () => host.querySelector('[data-mention-kind="quote"]') as HTMLElement | null;
const payloadText = () =>
  createEditorPayload({ segments: editor?.getSegments() ?? [], slashes: [], images: [] }).text;

beforeEach(async () => {
  enabled = true;
  selection = null;
  selectionRect = { top: 100, bottom: 120, left: 50, right: 150 };
  FakeResizeObserver.instances = [];
  clipboardWrite.mockReset().mockResolvedValue(undefined);
  addToastMock.mockReset();
  const { window } = parseHTML('<html><body><div id="root"></div></body></html>');
  Object.assign(window, { getSelection: () => selection, innerWidth: 1200, innerHeight: 800 });
  vi.stubGlobal('window', window);
  vi.stubGlobal('document', window.document);
  vi.stubGlobal('navigator', { clipboard: { writeText: clipboardWrite } });
  vi.stubGlobal('Node', window.Node);
  vi.stubGlobal('Element', window.Element);
  vi.stubGlobal('HTMLElement', window.HTMLElement);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('ResizeObserver', FakeResizeObserver);
  host = window.document.getElementById('root') as unknown as HTMLElement;
  root = createRoot(host);
  await act(async () => root.render(<Harness />));
  const timeline = host.querySelector('[data-enso="timeline"]') as HTMLElement;
  Object.defineProperty(timeline, 'getBoundingClientRect', {
    value: () => ({ top: 0, bottom: 800, left: 48, right: 1200 }),
  });
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

describe('选中文本引用到输入框', () => {
  it('选中后出现「引用」按钮，点击后引用块进入输入框，发送带完整上下文', async () => {
    await act(async () => select(textNode('msg'), 'hello world'));
    expect(quoteButton()).not.toBeNull();
    expect(copyQuoteButton()).not.toBeNull();
    await act(async () => quoteButton()?.click());
    expect(quoteChip()?.textContent).toContain('hello world');
    expect(quoteButton()).toBeNull();
    expect(payloadText()).toBe('<quote>\nhello world\n</quote>');
    // 输入框里展示的是引用卡片，不是原始标签
    expect(host.textContent).not.toContain('<quote>');
  });

  it('复制引用与引用写入输入框的引用文本一致，保留选区并显示已复制反馈', async () => {
    await act(async () => select(textNode('msg'), 'hello world'));
    await act(async () => {
      copyQuoteButton()?.click();
      await Promise.resolve();
    });
    expect(clipboardWrite).toHaveBeenCalledWith('> hello world');
    expect(copyQuoteButton()?.dataset.copied).toBe('true');
    expect(copyQuoteButton()?.textContent).toContain('Copied');
    expect(selection).not.toBeNull();
    expect(quoteChip()).toBeNull();
    await act(async () => quoteButton()?.click());
    expect(formatQuoteMarkdown(quoteChip()?.dataset.text ?? '')).toBe(
      clipboardWrite.mock.calls[0][0]
    );
  });

  it('代码块复制引用保留围栏语言，与引用一致', async () => {
    await act(async () => select(textNode('code'), 'const a = 1;'));
    await act(async () => {
      copyQuoteButton()?.click();
      await Promise.resolve();
    });
    expect(clipboardWrite).toHaveBeenCalledWith('> ```ts\n> const a = 1;\n> ```');
    await act(async () => quoteButton()?.click());
    expect(quoteChip()?.dataset.text).toBe('```ts\nconst a = 1;\n```');
  });

  it('超长选区复制引用与引用使用同一截断规则', async () => {
    const long = Array.from({ length: 260 }, (_, i) => `l${i + 1}`).join('\n');
    await act(async () => select(textNode('msg'), long));
    await act(async () => {
      copyQuoteButton()?.click();
      await Promise.resolve();
    });
    const copied = clipboardWrite.mock.calls[0][0] as string;
    expect(copied.split('\n')).toHaveLength(200);
    expect(copied.startsWith('> l1\n> l2')).toBe(true);
    expect(copied.endsWith('> l200')).toBe(true);
    expect(copied).not.toContain('l201');
  });

  it('支持双格式写入时同时写 text/plain 引用块与带标记 text/html（含截断元数据）', async () => {
    class FakeClipboardItem {
      constructor(readonly items: Record<string, Blob>) {}
    }
    const write = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('ClipboardItem', FakeClipboardItem);
    vi.stubGlobal('navigator', { clipboard: { write, writeText: clipboardWrite } });
    const long = Array.from({ length: 260 }, (_, i) => `l${i + 1}`).join('\n');
    await act(async () => select(textNode('msg'), long));
    await act(async () => {
      copyQuoteButton()?.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(clipboardWrite).not.toHaveBeenCalled();
    expect(write).toHaveBeenCalledTimes(1);
    const items = (write.mock.calls[0][0] as FakeClipboardItem[])[0].items;
    const plain = await items['text/plain'].text();
    const html = await items['text/html'].text();
    expect(plain.split('\n')).toHaveLength(200);
    expect(plain.startsWith('> l1\n> l2')).toBe(true);
    expect(plain).not.toContain('l201');
    expect(html).toContain('data-enso-quote="1"');
    expect(html).toContain('data-original-lines="260"');
    expect(html).toContain('l1\nl2');
    expect(copyQuoteButton()?.dataset.copied).toBe('true');
  });

  it('双格式写入失败时回退 writeText 写 Markdown 引用块', async () => {
    class FakeClipboardItem {
      constructor(readonly items: Record<string, Blob>) {}
    }
    const write = vi.fn().mockRejectedValue(new Error('denied'));
    vi.stubGlobal('ClipboardItem', FakeClipboardItem);
    vi.stubGlobal('navigator', { clipboard: { write, writeText: clipboardWrite } });
    await act(async () => select(textNode('msg'), 'hello world'));
    await act(async () => {
      copyQuoteButton()?.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(write).toHaveBeenCalledTimes(1);
    expect(clipboardWrite).toHaveBeenCalledWith('> hello world');
    expect(copyQuoteButton()?.dataset.copied).toBe('true');
    expect(addToastMock).not.toHaveBeenCalled();
  });

  it('复制引用失败时提示 Copy failed', async () => {
    clipboardWrite.mockRejectedValueOnce(new Error('denied'));
    await act(async () => select(textNode('msg'), 'hello world'));
    await act(async () => {
      copyQuoteButton()?.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(addToastMock).toHaveBeenCalledWith({ type: 'error', title: 'Copy failed' });
  });

  it('空 / 纯空白选中不弹按钮', async () => {
    await act(async () => select(textNode('msg'), '   \n  '));
    expect(quoteButton()).toBeNull();
  });

  it('跨消息选中不弹按钮', async () => {
    await act(async () => select(textNode('msg'), 'hello const', textNode('code')));
    expect(quoteButton()).toBeNull();
  });

  it('代码块里选中保留代码块格式', async () => {
    await act(async () => select(textNode('code'), 'const a = 1;'));
    await act(async () => quoteButton()?.click());
    expect(payloadText()).toBe('<quote>\n```ts\nconst a = 1;\n```\n</quote>');
  });

  it('设置关掉后不弹按钮', async () => {
    enabled = false;
    await act(async () => root.render(<Harness />));
    await act(async () => select(textNode('msg'), 'hello world'));
    expect(quoteButton()).toBeNull();
  });

  // 真机：侧栏从 48 展开到 280，选区随主区域右移，窗口没有 resize/scroll 事件，按钮却停在旧坐标盖住侧栏
  it('侧栏展开让时间线重排时，按钮跟着选区移到新位置', async () => {
    selectionRect = { top: 459, bottom: 475, left: 230, right: 288 };
    await act(async () => select(textNode('msg'), 'hello world'));
    expect(quoteToolbar()?.style.left).toBe('167px');
    expect(quoteToolbar()?.style.top).toBe('425px');

    selectionRect = { top: 504, bottom: 520, left: 938, right: 997 };
    await act(async () => FakeResizeObserver.instances.at(-1)?.callback());
    expect(quoteToolbar()?.style.left).toBe('875.5px');
    expect(quoteToolbar()?.style.top).toBe('470px');
  });

  it('关闭设置后断开对时间线的观察', async () => {
    expect(FakeResizeObserver.instances).toHaveLength(1);
    enabled = false;
    await act(async () => root.render(<Harness />));
    expect(FakeResizeObserver.instances[0].disconnected).toBe(true);
  });
});

describe('输入框引用块折叠 / 展开', () => {
  const tenLines = Array.from({ length: 10 }, (_, i) => `row ${i + 1}`).join('\n');

  it('默认折叠只显示前几行，点击展开全文，点外部缩回；折叠时发送仍是全文', async () => {
    await act(async () => editor?.insertQuote(buildQuoteSegment(tenLines)!));
    const chip = quoteChip();
    const body = () => chip?.querySelector('[data-quote-body]')?.textContent ?? '';
    expect(chip?.dataset.expanded).toBeUndefined();
    expect(body()).toContain('row 3');
    expect(body()).not.toContain('row 10');
    expect(chip?.querySelector('[data-quote-toggle]')).not.toBeNull();
    // 折叠态发送的是完整引用
    expect(payloadText()).toContain('row 10');
    expect(payloadText()).toBe(`<quote>\n${tenLines}\n</quote>`);

    await act(async () => chip?.click());
    expect(chip?.dataset.expanded).toBe('true');
    expect(body()).toContain('row 10');
    expect(chip?.querySelector('[data-quote-body]')?.className).toMatch(
      /max-h-\S+ .*overflow-y-auto/
    );

    await act(async () => {
      document.body.dispatchEvent(new window.Event('pointerdown', { bubbles: true }));
    });
    expect(chip?.dataset.expanded).toBeUndefined();
    expect(body()).not.toContain('row 10');
    expect(payloadText()).toBe(`<quote>\n${tenLines}\n</quote>`);
  });

  it('超长引用截断后在卡片上标注原始行数，与折叠提示区分', async () => {
    const long = Array.from({ length: 260 }, (_, i) => `l${i + 1}`).join('\n');
    await act(async () => editor?.insertQuote(buildQuoteSegment(long)!));
    const badge = quoteChip()?.querySelector('[data-quote-truncated]');
    expect(badge?.textContent).toContain('260');
    expect(badge).not.toBe(quoteChip()?.querySelector('[data-quote-toggle]'));
    expect(payloadText()).toContain('<quote truncated="true" original-lines="260">');
    expect(payloadText()).not.toContain('l201');
  });

  it('阈值内的引用卡片不带截断标注', async () => {
    await act(async () => editor?.insertQuote(buildQuoteSegment(tenLines)!));
    expect(quoteChip()?.querySelector('[data-quote-truncated]')).toBeNull();
  });

  // 真机：从 260 行代码块里全选引用，卡片曾标「原文 262 行」「引用 · 201 行」（把包裹的围栏行算进去）
  it('代码块引用的行数按代码行计，不算包裹的围栏行', async () => {
    const code = Array.from({ length: 260 }, (_, i) => `c${i + 1}`).join('\n');
    await act(async () => editor?.insertQuote(buildQuoteSegment(`\`\`\`js\n${code}\n\`\`\``)!));
    const chip = quoteChip();
    expect(chip?.querySelector('[data-quote-truncated]')?.textContent).toContain('260');
    expect(chip?.textContent).toContain('Quote · 200 lines');
    expect(payloadText()).toContain('c200');
    expect(payloadText()).not.toContain('c201');
  });

  it('开启 canSideQuestion 时浮出「侧边提问」按钮并入队引用后打开支线 tab', async () => {
    enqueueSideQuestionQuote.mockClear();
    openSideQuestionTab.mockClear();
    const timelineEl = host.querySelector('[data-enso="timeline"]') as HTMLElement;
    const ref = { current: timelineEl };
    const extraHost = document.createElement('div');
    document.body.appendChild(extraHost);
    const extraRoot = createRoot(extraHost);
    await act(async () => {
      extraRoot.render(
        <QuoteSelectionButton containerRef={ref} conversationId="parent-1" canSideQuestion />
      );
    });
    await act(async () => select(textNode('msg'), 'hello world'));
    const sideBtn = document.querySelector(
      '[data-enso="side-question-selection"]'
    ) as HTMLButtonElement | null;
    expect(sideBtn).not.toBeNull();
    await act(async () => sideBtn?.click());
    expect(enqueueSideQuestionQuote).toHaveBeenCalledWith(
      'parent-1',
      expect.objectContaining({ type: 'quote', text: 'hello world' })
    );
    expect(openSideQuestionTab).toHaveBeenCalledWith('parent-1');
    await act(async () => extraRoot.unmount());
    extraHost.remove();
  });

  it('支线对话使用定向引用目标，复制引用格式一致且不串到主输入框', async () => {
    const scopedInsert = vi.fn();
    const unregister = registerComposerInsertQuote(scopedInsert, 'side-1');
    await act(async () => root.render(<Harness conversationId="side-1" />));
    await act(async () => select(textNode('msg'), 'hello world'));
    expect(document.querySelector('[data-enso="side-question-selection"]')).toBeNull();
    await act(async () => {
      copyQuoteButton()?.click();
      await Promise.resolve();
    });
    expect(clipboardWrite).toHaveBeenCalledWith('> hello world');
    await act(async () => quoteButton()?.click());
    expect(scopedInsert).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'quote', text: 'hello world' })
    );
    expect(quoteChip()).toBeNull();
    unregister();
  });

  it('触屏按下操作条期间保留选区，click 仍可引用', async () => {
    await act(async () => select(textNode('msg'), 'hello world'));
    const bar = document.querySelector('[data-enso="quote-selection-toolbar"]') as HTMLElement;
    const down = new window.Event('pointerdown', { bubbles: true });
    Object.defineProperty(down, 'pointerType', { value: 'touch' });
    await act(async () => bar.dispatchEvent(down));
    selection = null;
    await act(async () => document.dispatchEvent(new window.Event('selectionchange')));
    expect(quoteButton()).not.toBeNull();
    await act(async () => quoteButton()?.click());
    expect(quoteChip()?.textContent).toContain('hello world');
  });

  it('工具栏实测宽度超过估算值时按真实宽度重新贴边，且具备防换行与最大宽度约束', async () => {
    Object.defineProperty(window, 'innerWidth', { value: 390, configurable: true });
    selectionRect = { top: 200, bottom: 220, left: 300, right: 382 };
    const protoRect = window.HTMLElement.prototype.getBoundingClientRect;
    window.HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
      if (this.getAttribute('data-enso') === 'quote-selection-toolbar') {
        return { top: 0, bottom: 28, left: 0, right: 324, width: 324, height: 28 } as DOMRect;
      }
      return protoRect.call(this);
    };
    try {
      await act(async () => root.render(<Harness conversationId="main-1" canSideQuestion />));
      await act(async () => select(textNode('msg'), 'hello world'));
      const bar = quoteToolbar();
      expect(bar).not.toBeNull();
      expect(Number.parseFloat(bar!.style.left) + 324).toBeLessThanOrEqual(390 - 8);
      expect(bar!.className).toContain('max-w-[calc(100vw-16px)]');
      expect(copyQuoteButton()?.className).toContain('whitespace-nowrap');
    } finally {
      window.HTMLElement.prototype.getBoundingClientRect = protoRect;
    }
  });

  it('navigator.clipboard 缺失（如非 HTTPS 局域网）时不抛错，走兜底或提示复制失败', async () => {
    vi.stubGlobal('navigator', {});
    await act(async () => select(textNode('msg'), 'hello world'));
    await act(async () => {
      copyQuoteButton()?.click();
      await Promise.resolve();
    });
    expect(addToastMock).toHaveBeenCalledWith({ type: 'error', title: 'Copy failed' });
  });

  it('触屏 pointerup 到 click 之间隔一帧时仍保留工具栏完成引用', async () => {
    vi.useFakeTimers();
    try {
      await act(async () => select(textNode('msg'), 'hello world'));
      const bar = quoteToolbar()!;
      const down = new window.Event('pointerdown', { bubbles: true });
      Object.defineProperty(down, 'pointerType', { value: 'touch' });
      const up = new window.Event('pointerup', { bubbles: true });
      Object.defineProperty(up, 'pointerType', { value: 'touch' });
      await act(async () => bar.dispatchEvent(down));
      selection = null;
      await act(async () => document.dispatchEvent(new window.Event('selectionchange')));
      await act(async () => bar.dispatchEvent(up));
      await act(async () => vi.advanceTimersByTime(16));
      expect(quoteButton()).not.toBeNull();
      await act(async () => quoteButton()?.click());
      expect(quoteChip()?.textContent).toContain('hello world');
    } finally {
      vi.useRealTimers();
    }
  });

  it('复制后点击引用关闭工具栏，1.2s 内重新选中同一文本不再残留已复制状态', async () => {
    vi.useFakeTimers();
    try {
      await act(async () => select(textNode('msg'), 'hello world'));
      await act(async () => {
        copyQuoteButton()?.click();
        await Promise.resolve();
      });
      expect(copyQuoteButton()?.dataset.copied).toBe('true');
      await act(async () => quoteButton()?.click());
      expect(quoteToolbar()).toBeNull();
      await act(async () => select(textNode('msg'), 'hello world'));
      expect(copyQuoteButton()?.dataset.copied).toBeUndefined();
      expect(copyQuoteButton()?.textContent).toContain('Copy quote');
    } finally {
      vi.useRealTimers();
    }
  });

  it('复制后选中另一条消息里相同文本时，不沿用它处的已复制状态', async () => {
    await act(async () => select(textNode('msg'), 'hello world'));
    await act(async () => {
      copyQuoteButton()?.click();
      await Promise.resolve();
    });
    expect(copyQuoteButton()?.dataset.copied).toBe('true');
    await act(async () => select(textNode('msg-dup'), 'hello world'));
    expect(copyQuoteButton()?.getAttribute('data-copied')).toBeNull();
    expect(copyQuoteButton()?.textContent).toContain('Copy quote');
  });
});
