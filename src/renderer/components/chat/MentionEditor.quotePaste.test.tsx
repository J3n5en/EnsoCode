// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MentionEditor, type MentionEditorHandle } from './MentionEditor';
import { createEditorPayload } from './mentionComposer';
import { buildQuoteSegment, encodeQuoteHtml } from './quoteSelection';

vi.mock('@/i18n', () => ({
  useI18n: () => ({
    t: (key: string, vars?: Record<string, unknown>) =>
      key.replace(/\{\{(\w+)\}\}/g, (_m, name: string) => String(vars?.[name])),
  }),
}));

let root: Root;
let host: HTMLElement;
let editor: MentionEditorHandle | null = null;
let execCommand: ReturnType<typeof vi.fn>;

function Harness({ onPasteText }: { onPasteText?: (text: string) => boolean }) {
  return (
    <MentionEditor
      ref={(handle) => {
        editor = handle;
      }}
      slashes={[]}
      placeholder=""
      onStateChange={() => {}}
      onKeyDown={() => {}}
      onPaste={() => {}}
      onPasteText={onPasteText}
      onCompositionStart={() => {}}
      onCompositionEnd={() => {}}
    />
  );
}

const textbox = () => host.querySelector('[role="textbox"]') as HTMLElement;
const quoteChip = () => host.querySelector<HTMLElement>('[data-mention-kind="quote"]');
const payloadText = () =>
  createEditorPayload({ segments: editor?.getSegments() ?? [], slashes: [], images: [] }).text;

async function render(onPasteText?: (text: string) => boolean) {
  await act(async () => root.render(<Harness onPasteText={onPasteText} />));
}

function selectRange(start: number, end: number) {
  const node = textbox().firstChild as Text;
  const selection = document.getSelection();
  if (!selection) throw new Error('jsdom 应当提供 Selection');
  const range = document.createRange();
  range.setStart(node, start);
  range.setEnd(node, end);
  selection.removeAllRanges();
  selection.addRange(range);
}

async function paste({ plain = '', html = '' }: { plain?: string; html?: string }) {
  const event = new Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'clipboardData', {
    value: {
      files: [],
      getData: (type: string) => (type === 'text/html' ? html : type === 'text/plain' ? plain : ''),
    },
  });
  await act(async () => {
    textbox().dispatchEvent(event);
  });
}

beforeEach(() => {
  editor = null;
  host = document.createElement('div');
  document.body.appendChild(host);
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  execCommand = vi.fn(() => true);
  Object.assign(document, { execCommand });
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  document.getSelection()?.removeAllRanges();
  vi.restoreAllMocks();
});

describe('MentionEditor 粘贴带内部标记的引用 HTML', () => {
  it('命中标记时直接插入 quote chip，保留截断徽标，不走 onPasteText / execCommand', async () => {
    const onPasteText = vi.fn(() => true);
    await render(onPasteText);
    const long = Array.from({ length: 260 }, (_, i) => `line ${i + 1}`).join('\n');
    const quote = buildQuoteSegment(long)!;
    await paste({ plain: '> plain fallback', html: encodeQuoteHtml(quote) });
    const chip = quoteChip();
    expect(chip).not.toBeNull();
    expect(chip?.dataset.text).toBe(quote.text);
    expect(chip?.dataset.originalLines).toBe('260');
    expect(chip?.querySelector('[data-quote-truncated]')?.textContent).toContain('260');
    expect(payloadText()).toContain('<quote truncated="true" original-lines="260">');
    expect(payloadText()).not.toContain('line 201');
    expect(onPasteText).not.toHaveBeenCalled();
    expect(execCommand).not.toHaveBeenCalled();
  });

  it('带标记 HTML 里的特殊字符解析为文本再建 chip，不注入标签', async () => {
    await render();
    const raw = '```html\n<img src=x onerror=alert(1)> & "quoted"\n```';
    const quote = buildQuoteSegment(raw)!;
    await paste({ html: encodeQuoteHtml(quote) });
    expect(quoteChip()?.dataset.text).toBe(raw);
    expect(host.querySelector('img')).toBeNull();
    expect(host.querySelector('script')).toBeNull();
    expect(payloadText()).toBe(`<quote>\n${raw}\n</quote>`);
  });

  it('普通 HTML 与普通 > 文本走原纯文本粘贴路径，不误判为引用卡片', async () => {
    const onPasteText = vi.fn(() => false);
    await render(onPasteText);
    await act(async () => editor?.setSegments([{ type: 'text', text: '前面 ' }]));
    selectRange(3, 3);
    await paste({ html: '<p>&gt; hello</p>', plain: '> hello' });
    expect(quoteChip()).toBeNull();
    expect(onPasteText).toHaveBeenCalledWith('> hello');
    expect(execCommand).toHaveBeenCalledWith('insertText', false, '> hello');

    onPasteText.mockClear();
    execCommand.mockClear();
    await paste({ plain: '> hello' });
    expect(quoteChip()).toBeNull();
    expect(onPasteText).toHaveBeenCalledWith('> hello');
    expect(execCommand).toHaveBeenCalledWith('insertText', false, '> hello');
  });

  it('带标记但正文为空的 HTML 降级到纯文本路径', async () => {
    const onPasteText = vi.fn(() => false);
    await render(onPasteText);
    await paste({ html: encodeQuoteHtml({ text: '   \n\t' }), plain: '> fallback' });
    expect(quoteChip()).toBeNull();
    expect(onPasteText).toHaveBeenCalledWith('> fallback');
    expect(execCommand).toHaveBeenCalledWith('insertText', false, '> fallback');
  });

  it('有选区时替换选区插入 quote chip', async () => {
    await render();
    await act(async () => editor?.setSegments([{ type: 'text', text: 'abc' }]));
    selectRange(1, 2);
    await paste({ html: encodeQuoteHtml(buildQuoteSegment('Q')!) });
    expect(quoteChip()?.dataset.text).toBe('Q');
    const segments = editor?.getSegments() ?? [];
    expect(segments[0]).toEqual({ type: 'text', text: 'a' });
    expect(segments[1]).toMatchObject({ type: 'quote', text: 'Q' });
    expect(segments[2]).toMatchObject({ type: 'text' });
    expect((segments[2] as { text: string }).text).toContain('c');
    expect((segments[2] as { text: string }).text).not.toContain('b');
  });

  it('光标在文本中间时在光标处插入 chip，前后文字保留', async () => {
    await render();
    await act(async () => editor?.setSegments([{ type: 'text', text: '前后' }]));
    selectRange(1, 1);
    await paste({ html: encodeQuoteHtml(buildQuoteSegment('中')!) });
    const segments = editor?.getSegments() ?? [];
    expect(segments[0]).toEqual({ type: 'text', text: '前' });
    expect(segments[1]).toMatchObject({ type: 'quote', text: '中' });
    expect((segments[2] as { text: string }).text).toContain('后');
  });
});
