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
const liveSpans = () => [...textbox().querySelectorAll<HTMLElement>('[data-plugin-live]')];
const plain = () =>
  (editor?.getSegments() ?? [])
    .map((segment) => (segment.type === 'text' ? segment.text : ''))
    .join('');

function setCaret(node: Node, offset: number) {
  const selection = document.getSelection();
  if (!selection) throw new Error('jsdom 应当提供 Selection');
  const range = document.createRange();
  range.setStart(node, offset);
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
});

describe('MentionEditor 流式文本边界', () => {
  it('多个流式 token 互不嵌套，更新或定稿一个不影响另一个', async () => {
    await act(async () => root.render(<Harness />));
    await act(async () => editor?.setSegments([{ type: 'text', text: '正文 ' }]));
    setCaret(textbox().firstChild as Text, 3);

    await act(async () => {
      editor?.setLiveText('p:1', '第一');
    });
    await act(async () => {
      editor?.setLiveText('p:2', '第二');
    });
    expect(liveSpans()).toHaveLength(2);
    expect(textbox().querySelectorAll('[data-plugin-live] [data-plugin-live]')).toHaveLength(0);
    expect(liveSpans().map((span) => span.textContent)).toEqual(['第一', '第二']);

    await act(async () => {
      editor?.setLiveText('p:1', '第一段');
    });
    expect(liveSpans()).toHaveLength(2);
    expect(liveSpans().map((span) => span.textContent)).toEqual(['第一段', '第二']);
    expect(plain()).toBe('正文 第一段第二');

    await act(async () => {
      editor?.commitLiveText('p:1', '第一段');
    });
    expect(liveSpans()).toHaveLength(1);
    expect(plain()).toBe('正文 第一段第二');
    expect(liveSpans()[0]?.textContent).toBe('第二');

    await act(async () => {
      editor?.commitLiveText('p:2', '第二段。');
    });
    expect(liveSpans()).toHaveLength(0);
    expect(plain()).toBe('正文 第一段第二段。');
  });

  it('插入后光标在流式文本之外；更新不抢走用户别处的光标', async () => {
    await act(async () => root.render(<Harness />));
    await act(async () => editor?.setSegments([{ type: 'text', text: '用户输入' }]));
    const userText = textbox().firstChild as Text;
    setCaret(userText, 4);
    await act(async () => {
      editor?.setLiveText('p:1', '流式');
    });
    const span = liveSpans()[0]!;
    const selection = document.getSelection();
    expect(selection?.anchorNode).not.toBeNull();
    expect(span.contains(selection?.anchorNode ?? null)).toBe(false);

    setCaret(userText, 2);
    await act(async () => {
      editor?.setLiveText('p:1', '流式更新');
    });
    const after = document.getSelection();
    expect(after?.anchorNode).toBe(userText);
    expect(after?.anchorOffset).toBe(2);
    expect(span.textContent).toBe('流式更新');
  });

  it('清空输入框或切会话后，迟到的定稿不再写回草稿', async () => {
    await act(async () => root.render(<Harness />));
    await act(async () => editor?.setSegments([{ type: 'text', text: '会话一草稿' }]));
    setCaret(textbox().firstChild as Text, 2);
    await act(async () => {
      editor?.setLiveText('p:1', '旧流式');
    });
    await act(async () => editor?.setSegments([{ type: 'text', text: '会话二草稿' }]));
    await act(async () => {
      editor?.commitLiveText('p:1', '会话一定稿');
    });
    expect(plain()).toBe('会话二草稿');
    expect(liveSpans()).toHaveLength(0);

    setCaret(textbox().firstChild as Text, 3);
    await act(async () => {
      editor?.setLiveText('p:2', '临时');
    });
    await act(async () => editor?.clear());
    await act(async () => {
      editor?.commitLiveText('p:2', '迟到的定稿');
    });
    expect(plain()).toBe('');
    expect(liveSpans()).toHaveLength(0);
  });
});
