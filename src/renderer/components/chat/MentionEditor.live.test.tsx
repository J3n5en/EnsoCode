import { parseHTML } from 'linkedom';
import { act, useEffect, useRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MentionEditor, type MentionEditorHandle } from './MentionEditor';

vi.mock('@/i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));

let root: Root;
let host: HTMLElement;
let editor: MentionEditorHandle | null = null;

function Harness() {
  const ref = useRef<MentionEditorHandle>(null);
  useEffect(() => {
    editor = ref.current;
  }, []);
  return (
    <MentionEditor
      ref={ref}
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

beforeEach(() => {
  editor = null;
  const dom = parseHTML('<html><body><div id="root"></div></body></html>');
  Object.assign(dom.window, { getSelection: () => null });
  vi.stubGlobal('window', dom.window);
  vi.stubGlobal('document', dom.document);
  vi.stubGlobal('Node', dom.window.Node);
  vi.stubGlobal('Element', dom.window.Element);
  vi.stubGlobal('HTMLElement', dom.window.HTMLElement);
  vi.stubGlobal('Text', dom.window.Text);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  host = dom.document.getElementById('root') as unknown as HTMLElement;
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

describe('MentionEditor 流式局部上屏', () => {
  it('原位更新流式文本并定稿为普通文本，保留已有的 @ 文件卡片', async () => {
    await act(async () => root.render(<Harness />));
    expect(editor).not.toBeNull();

    act(() => {
      editor?.setSegments([
        { type: 'file', path: 'src/app.ts' },
        { type: 'text', text: ' 帮我看看' },
      ]);
      editor?.setLiveText('p:1', '这个');
    });
    expect(textbox().querySelectorAll('[data-plugin-live="1"]')).toHaveLength(1);
    expect(editor?.getSegments()).toEqual([
      { type: 'file', path: 'src/app.ts' },
      { type: 'text', text: ' 帮我看看这个' },
    ]);

    act(() => {
      editor?.setLiveText('p:1', '这个函数的问题');
    });
    expect(textbox().querySelectorAll('[data-plugin-live="1"]')).toHaveLength(1);
    expect(editor?.getSegments()).toEqual([
      { type: 'file', path: 'src/app.ts' },
      { type: 'text', text: ' 帮我看看这个函数的问题' },
    ]);

    act(() => {
      editor?.commitLiveText('p:1', '这个函数的问题。');
    });
    expect(textbox().querySelectorAll('[data-plugin-live="1"]')).toHaveLength(0);
    expect(editor?.getSegments()).toEqual([
      { type: 'file', path: 'src/app.ts' },
      { type: 'text', text: ' 帮我看看这个函数的问题。' },
    ]);
  });

  it('传空串定稿时移除流式锚点，不留空节点', async () => {
    await act(async () => root.render(<Harness />));
    act(() => {
      editor?.setLiveText('p:2', '临时');
      editor?.commitLiveText('p:2', '');
    });
    expect(textbox().querySelectorAll('[data-plugin-live="1"]')).toHaveLength(0);
    expect(editor?.getSegments()).toEqual([]);
  });
});
