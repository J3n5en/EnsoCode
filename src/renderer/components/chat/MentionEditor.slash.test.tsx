import { parseHTML } from 'linkedom';
import { act, useEffect, useRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MentionEditor, type MentionEditorHandle, type MentionEditorState } from './MentionEditor';

vi.mock('@/i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));

let root: Root;
let host: HTMLElement;
let editor: MentionEditorHandle | null = null;
let state: MentionEditorState | null = null;

function Harness() {
  const ref = useRef<MentionEditorHandle>(null);
  useEffect(() => {
    editor = ref.current;
  }, []);
  return (
    <MentionEditor
      ref={ref}
      placeholder="placeholder"
      onStateChange={(next) => {
        state = next;
      }}
      onKeyDown={() => {}}
      onPaste={() => {}}
      onCompositionStart={() => {}}
      onCompositionEnd={() => {}}
    />
  );
}

const textbox = () => host.querySelector('[role="textbox"]') as HTMLElement;

/** linkedom 的 Range 没有 setStart/setEnd：按编辑器用到的同一文本节点区间删除补上 */
function installRangeStub() {
  const doc = document as unknown as { createRange: () => unknown };
  let anchor: Text | null = null;
  let start = 0;
  let end = 0;
  doc.createRange = () => ({
    setStart(next: Text, offset: number) {
      anchor = next;
      start = offset;
    },
    setEnd(next: Text, offset: number) {
      anchor = next;
      end = offset;
    },
    collapse() {},
    deleteContents() {
      if (!anchor) return;
      const text = anchor.textContent ?? '';
      anchor.textContent = `${text.slice(0, start)}${text.slice(end)}`;
    },
  });
}

/** 像真人输入那样把光标停在正文末尾：emitState 走 caretContext 读选区 */
function caretAtEnd() {
  const node = [...textbox().childNodes].find(
    (child) => child.nodeType === Node.TEXT_NODE && (child.textContent?.length ?? 0) > 0
  ) as Text;
  Object.assign(window, {
    getSelection: () => ({
      rangeCount: 1,
      isCollapsed: true,
      anchorNode: node,
      anchorOffset: node.length,
      removeAllRanges() {},
      addRange() {},
    }),
  });
}

async function typeInto(text: string) {
  await act(async () => {
    editor?.setSegments([{ type: 'text', text }]);
  });
  caretAtEnd();
  await act(async () => {
    textbox().dispatchEvent(new window.Event('input', { bubbles: true }));
  });
  return state!;
}

beforeEach(() => {
  editor = null;
  state = null;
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

describe('斜杠命令补全识别中文输入法的全角斜杠', () => {
  it.each(['/goal', '／goal', '、goal'])('%s 打开 slash 补全，查询词是 goal', async (text) => {
    await act(async () => root.render(<Harness />));
    expect((await typeInto(text)).slashQuery).toBe('goal');
  });

  it('选中命令后把整段 token 吃掉，不留全角残字进正文', async () => {
    await act(async () => root.render(<Harness />));
    expect((await typeInto('／goal')).slashQuery).toBe('goal');
    installRangeStub();
    await act(async () => {
      editor?.consumeToken('/');
    });
    expect(textbox().textContent).toBe('');
    expect(state?.slashQuery).toBeNull();
  });

  it('正文里的顿号不打开补全', async () => {
    await act(async () => root.render(<Harness />));
    expect((await typeInto('他、她')).slashQuery).toBeNull();
  });

  it('命令后带空格就收起补全，不再当 token', async () => {
    await act(async () => root.render(<Harness />));
    expect((await typeInto('／goal 跑完')).slashQuery).toBeNull();
  });
});
