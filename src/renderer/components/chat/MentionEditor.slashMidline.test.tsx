// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MentionEditor, type MentionEditorHandle, type MentionEditorState } from './MentionEditor';

vi.mock('@/i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));

let root: Root;
let host: HTMLElement;
let editor: MentionEditorHandle | null = null;
let latest: MentionEditorState | null = null;

/** 输入回调会改 latest。单独读，避免「先置空」把类型收窄成永远是 null。 */
function snapshot(): MentionEditorState | null {
  return latest;
}

function Harness() {
  return (
    <MentionEditor
      ref={(handle) => {
        editor = handle;
      }}
      slashes={[]}
      placeholder="placeholder"
      onStateChange={(state) => {
        latest = state;
      }}
      onKeyDown={() => {}}
      onPaste={() => {}}
      onCompositionStart={() => {}}
      onCompositionEnd={() => {}}
    />
  );
}

const textbox = () => host.querySelector('[role="textbox"]') as HTMLElement;

function placeCaret(node: Text, offset: number) {
  const selection = document.getSelection();
  if (!selection) throw new Error('jsdom 应当提供 Selection');
  const range = document.createRange();
  range.setStart(node, offset);
  range.collapse(true);
  selection.removeAllRanges();
  selection.addRange(range);
}

async function renderEditor() {
  latest = null;
  await act(async () => root.render(<Harness />));
}

/** 把正文换成一段文本，光标放在 offset，再发 input，返回编辑器报出的状态 */
async function typeText(text: string, offset = text.length) {
  await act(async () => editor?.setSegments([{ type: 'text', text }]));
  const node = textbox().firstChild as Text;
  placeCaret(node, offset);
  latest = null;
  await act(async () => {
    textbox().dispatchEvent(new Event('input', { bubbles: true }));
  });
  const state = snapshot();
  if (!state) throw new Error('input 后应当报出编辑器状态');
  return state;
}

beforeEach(() => {
  editor = null;
  latest = null;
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

describe('MentionEditor 中间的 / 补全', () => {
  it('正文开头的 / 仍是全部命令', async () => {
    await renderEditor();
    const state = await typeText('/review');
    expect(state.slash).toEqual({ query: 'review', scope: 'all' });
    expect(state.skillQuery).toBeNull();
  });

  it('同一行中间的 / 只补技能', async () => {
    await renderEditor();
    const state = await typeText('帮我看下 /sk');
    expect(state.slash).toEqual({ query: 'sk', scope: 'skills' });
  });

  it('换行后的 / 只补技能', async () => {
    await renderEditor();
    const state = await typeText('帮我看下\n/sk');
    expect(state.slash).toEqual({ query: 'sk', scope: 'skills' });
  });

  it('新块里的 / 只补技能', async () => {
    await renderEditor();
    await act(async () => editor?.setSegments([{ type: 'text', text: '帮我看下' }]));
    const block = document.createElement('div');
    const line = document.createTextNode('/sk');
    block.appendChild(line);
    textbox().appendChild(block);
    placeCaret(line, line.length);
    latest = null;
    await act(async () => {
      textbox().dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(snapshot()?.slash).toEqual({ query: 'sk', scope: 'skills' });
  });

  it('路径、URL 和粘在词上的斜杠不触发', async () => {
    await renderEditor();
    for (const text of ['a/b', 'src/foo', 'https://x/y']) {
      const state = await typeText(text);
      expect(state.slash).toBeNull();
    }
  });

  it('行内卡片后面的 / 只补技能', async () => {
    await renderEditor();
    await act(async () =>
      editor?.setSegments([
        { type: 'file', path: 'src/foo.ts' },
        { type: 'text', text: '/sk' },
      ])
    );
    const node = [...textbox().childNodes].find((item) => item.nodeType === Node.TEXT_NODE) as Text;
    placeCaret(node, node.length);
    latest = null;
    await act(async () => {
      textbox().dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(snapshot()?.slash).toEqual({ query: 'sk', scope: 'skills' });
  });

  it('选中只删掉当前 / 查询，前后正文还在', async () => {
    await renderEditor();
    const text = '前面 /sk 后面';
    const offset = '前面 /sk'.length;
    await typeText(text, offset);
    await act(async () => editor?.consumeToken('/'));
    expect(textbox().textContent).toBe('前面  后面');
  });

  it('Esc 关掉后继续打字不重新弹出，删掉触发符再输入会弹出', async () => {
    await renderEditor();
    await typeText('看下 /sk');
    await act(async () => editor?.dismissToken());
    expect(snapshot()?.slash).toBeNull();
    expect(textbox().textContent).toBe('看下 /sk');

    const node = textbox().firstChild as Text;
    node.textContent = '看下 /skk';
    placeCaret(node, node.length);
    latest = null;
    await act(async () => {
      textbox().dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(snapshot()?.slash).toBeNull();

    node.textContent = '看下 ';
    placeCaret(node, node.length);
    await act(async () => {
      textbox().dispatchEvent(new Event('input', { bubbles: true }));
    });
    node.textContent = '看下 /s';
    placeCaret(node, node.length);
    latest = null;
    await act(async () => {
      textbox().dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(snapshot()?.slash).toEqual({ query: 's', scope: 'skills' });
  });

  it('光标离开这段再回来会重新弹出', async () => {
    await renderEditor();
    const text = '看下 /sk 后面';
    const atSlash = '看下 /sk'.length;
    await typeText(text, atSlash);
    expect(snapshot()?.slash).toEqual({ query: 'sk', scope: 'skills' });
    await act(async () => editor?.dismissToken());
    expect(snapshot()?.slash).toBeNull();
    expect(textbox().textContent).toBe(text);

    const node = textbox().firstChild as Text;
    placeCaret(node, node.length);
    latest = null;
    await act(async () => {
      textbox().dispatchEvent(new KeyboardEvent('keyup', { key: 'ArrowRight', bubbles: true }));
    });
    expect(snapshot()?.slash).toBeNull();

    placeCaret(node, atSlash);
    latest = null;
    await act(async () => {
      textbox().dispatchEvent(new KeyboardEvent('keyup', { key: 'ArrowLeft', bubbles: true }));
    });
    expect(snapshot()?.slash).toEqual({ query: 'sk', scope: 'skills' });
  });

  it.each([
    ['看下 @file', 'mentionQuery', 'file'],
    ['看下 $review', 'skillQuery', 'review'],
    ['看下 #plug', 'pluginQuery', 'plug'],
  ] as const)('%s 仍只激活原来的触发符', async (text, field, query) => {
    await renderEditor();
    const state = await typeText(text);
    expect(state.slash).toBeNull();
    expect(state[field]).toBe(query);
  });

  it.each(['@', '$', '#'] as const)(
    'Esc 同样抑制 %s，删掉触发符后再输入会恢复',
    async (trigger) => {
      await renderEditor();
      await typeText(`看下 ${trigger}ab`);
      await act(async () => editor?.dismissToken());
      const field =
        trigger === '@' ? 'mentionQuery' : trigger === '$' ? 'skillQuery' : 'pluginQuery';
      expect(snapshot()?.[field]).toBeNull();

      const node = textbox().firstChild as Text;
      node.textContent = `看下 ${trigger}abc`;
      placeCaret(node, node.length);
      latest = null;
      await act(async () => {
        textbox().dispatchEvent(new Event('input', { bubbles: true }));
      });
      expect(snapshot()?.[field]).toBeNull();

      node.textContent = '看下 ';
      placeCaret(node, node.length);
      await act(async () => {
        textbox().dispatchEvent(new Event('input', { bubbles: true }));
      });
      node.textContent = `看下 ${trigger}z`;
      placeCaret(node, node.length);
      latest = null;
      await act(async () => {
        textbox().dispatchEvent(new Event('input', { bubbles: true }));
      });
      expect(snapshot()?.[field]).toBe('z');
    }
  );
});
