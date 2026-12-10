// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MentionEditor, type MentionEditorHandle } from './MentionEditor';

vi.mock('@/i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));

let root: Root;
let host: HTMLElement;
let editor: MentionEditorHandle | null = null;

function Harness() {
  return (
    <MentionEditor
      ref={(handle) => {
        editor = handle;
      }}
      slashes={[]}
      placeholder="placeholder"
      onStateChange={() => {}}
      onKeyDown={() => {}}
      onPaste={() => {}}
      onCompositionStart={() => {}}
      onCompositionEnd={() => {}}
    />
  );
}

const textbox = () => host.querySelector('[role="textbox"]') as HTMLElement;

/** 把光标放到正文末尾，模拟用户刚敲完查询词 */
function caretAtEnd(node: Text) {
  const selection = document.getSelection();
  if (!selection) throw new Error('jsdom 应当提供 Selection');
  const range = document.createRange();
  range.setStart(node, node.length);
  range.collapse(true);
  selection.removeAllRanges();
  selection.addRange(range);
}

beforeEach(() => {
  editor = null;
  host = document.createElement('div');
  document.body.appendChild(host);
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  document.getSelection()?.removeAllRanges();
  vi.restoreAllMocks();
});

// 缺陷现场：鼠标点候选 → pickSlash → consumeToken 删掉查询词后没把焦点收回编辑器，
// 之后敲 $ 既不入字也不发 input，技能弹窗不再出现；点回输入框立刻恢复。
// jsdom 里 contenteditable 不是可聚焦元素，focus() 只到调用为止，所以断言这一次调用。
describe('MentionEditor consumeToken 收回焦点', () => {
  it('删掉 $ 查询词后 refocus 编辑器', async () => {
    const focus = vi.spyOn(window.HTMLElement.prototype, 'focus');
    await act(async () => root.render(<Harness />));
    await act(async () => editor?.setSegments([{ type: 'text', text: '$pote' }]));
    caretAtEnd(textbox().firstChild as Text);

    focus.mockClear();
    await act(async () => editor?.consumeToken('$'));

    expect(textbox().textContent).toBe('');
    expect(focus.mock.instances).toContain(textbox());
  });

  it('没有查询词可删时不碰焦点', async () => {
    const focus = vi.spyOn(window.HTMLElement.prototype, 'focus');
    await act(async () => root.render(<Harness />));
    await act(async () => editor?.setSegments([{ type: 'text', text: '正文' }]));
    caretAtEnd(textbox().firstChild as Text);

    focus.mockClear();
    await act(async () => editor?.consumeToken('$'));

    expect(textbox().textContent).toBe('正文');
    expect(focus).not.toHaveBeenCalled();
  });
});
