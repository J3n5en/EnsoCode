// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { composerDrafts } from '@/lib/composerDrafts';
import { Composer } from './Composer';
import { type SentHistorySource, sentHistory } from './sentHistory';

vi.mock('@/i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock('@/stores/settings', () => {
  const state = { keybindings: {}, privacyMasking: { enabled: false } };
  const useSettingsStore = (selector: (s: unknown) => unknown) => selector(state);
  useSettingsStore.getState = () => state;
  return { useSettingsStore };
});

const local = new Map<string, string>();

let container: HTMLDivElement;
let root: Root;

const user = (text: string) => ({ role: 'user', content: [{ type: 'text', text }] });

beforeEach(() => {
  Object.assign(window, {
    electronAPI: {},
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  });
  Element.prototype.scrollIntoView = () => {};
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  local.clear();
  vi.stubGlobal('localStorage', {
    get length() {
      return local.size;
    },
    key: (index: number) => [...local.keys()][index] ?? null,
    getItem: (key: string) => local.get(key) ?? null,
    setItem: (key: string, value: string) => void local.set(key, value),
    removeItem: (key: string) => void local.delete(key),
  });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  composerDrafts.delete('c1');
  composerDrafts.delete('c2');
  vi.unstubAllGlobals();
});

async function render(
  source: SentHistorySource,
  extra: Partial<Parameters<typeof Composer>[0]> = {}
) {
  const props = {
    focusKey: 'c1',
    commands: [],
    running: false,
    busy: false,
    autoFocus: false,
    onSend: vi.fn(() => true),
    onAbort: () => {},
    getSentHistory: () => sentHistory(source),
    ...extra,
  };
  await act(async () => root.render(<Composer {...props} />));
  return props;
}

const editor = () => container.querySelector('[role="combobox"]') as HTMLElement;
const text = () => editor().textContent ?? '';

async function typeInto(value: string, caret = value.length) {
  await act(async () => {
    const el = editor();
    el.focus();
    el.textContent = value;
    const node = el.firstChild;
    if (node && node.nodeType === Node.TEXT_NODE) {
      const range = document.createRange();
      range.setStart(node, Math.min(caret, node.textContent?.length ?? 0));
      range.collapse(true);
      const selection = window.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
    }
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function press(key: string, init: KeyboardEventInit = {}) {
  let prevented = false;
  await act(async () => {
    const event = new KeyboardEvent('keydown', {
      key,
      bubbles: true,
      cancelable: true,
      ...init,
    });
    editor().dispatchEvent(event);
    prevented = event.defaultPrevented;
  });
  return prevented;
}

function caretOffset(): number | null {
  const selection = window.getSelection();
  if (!selection || selection.rangeCount === 0 || !selection.isCollapsed) return null;
  const node = selection.anchorNode;
  if (!node || !editor().contains(node)) return null;
  if (node.nodeType !== Node.TEXT_NODE) return selection.anchorOffset;
  return selection.anchorOffset;
}

function placeCaret(offset: number) {
  const node = editor().firstChild;
  if (!node || node.nodeType !== Node.TEXT_NODE) throw new Error('expected a text node');
  const range = document.createRange();
  range.setStart(node, offset);
  range.collapse(true);
  const selection = window.getSelection();
  selection?.removeAllRanges();
  selection?.addRange(range);
}

describe('Composer 空输入时 ↑/↓ 翻已发送消息', () => {
  const source: SentHistorySource = {
    messages: [user('第一句'), user('第二句'), user('第三句')],
  };

  it('空输入 ↑ 填入最新一条且光标在开头，再 ↑ 更旧，↓ 回到更新', async () => {
    await render(source);
    expect(await press('ArrowUp')).toBe(true);
    expect(text()).toBe('第三句');
    expect(caretOffset()).toBe(0);

    expect(await press('ArrowUp')).toBe(true);
    expect(text()).toBe('第二句');
    expect(caretOffset()).toBe(0);

    expect(await press('ArrowDown')).toBe(true);
    expect(text()).toBe('第三句');
    expect(caretOffset()).toBe('第三句'.length);
  });

  it('↓ 越过最新一条后回到空输入', async () => {
    await render(source);
    await press('ArrowUp');
    expect(text()).toBe('第三句');
    expect(await press('ArrowDown')).toBe(true);
    expect(text()).toBe('');
    expect(await press('ArrowUp')).toBe(true);
    expect(text()).toBe('第三句');
  });

  it('浏览时改过的文本离开再回来仍然保留', async () => {
    await render(source);
    await press('ArrowUp');
    await typeInto('改过的第三句');
    await press('ArrowUp');
    expect(text()).toBe('第二句');
    expect(await press('ArrowDown')).toBe(true);
    expect(text()).toBe('改过的第三句');
  });

  it('浏览中把内容改空后回到空闲，再 ↑ 仍是最新一条', async () => {
    await render(source);
    await press('ArrowUp');
    await press('ArrowUp');
    expect(text()).toBe('第二句');
    await typeInto('');
    expect(await press('ArrowUp')).toBe(true);
    expect(text()).toBe('第三句');
  });

  it('斜杠弹窗打开时 ↑ 不换成历史', async () => {
    await render(source, { commands: [{ name: '/plan', description: 'plan' }] });
    await typeInto('/');
    expect(container.querySelector('[role="listbox"]')).not.toBeNull();
    await press('ArrowUp');
    expect(text()).toBe('/');
  });

  it('IME 组字期间 ↑ 不拦截', async () => {
    await render(source);
    await act(async () => {
      editor().dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    });
    expect(await press('ArrowUp')).toBe(false);
    expect(text()).toBe('');
  });

  it('按住修饰键时 ↑ 不拦截', async () => {
    await render(source);
    for (const init of [
      { shiftKey: true },
      { altKey: true },
      { ctrlKey: true },
      { metaKey: true },
    ]) {
      expect(await press('ArrowUp', init)).toBe(false);
      expect(text()).toBe('');
    }
  });

  it('多行历史在中间按 ↑ 不拦截，到开头才翻更旧', async () => {
    const multiline = 'one\ntwo\nthree';
    await render({ messages: [user('更旧'), user(multiline)] });
    await press('ArrowUp');
    expect(text()).toBe(multiline);
    expect(caretOffset()).toBe(0);
    expect(await press('ArrowDown')).toBe(false);
    expect(text()).toBe(multiline);

    const middle = multiline.indexOf('two') + 1;
    placeCaret(middle);
    expect(await press('ArrowUp')).toBe(false);
    expect(text()).toBe(multiline);

    placeCaret(0);
    expect(await press('ArrowUp')).toBe(true);
    expect(text()).toBe('更旧');
  });

  it('输入框已有内容时 ↑ 不拦截', async () => {
    await render(source);
    await typeInto('还在写');
    expect(await press('ArrowUp')).toBe(false);
    expect(text()).toBe('还在写');
  });

  it('连续重复折叠，合成注入和空消息不进入历史', async () => {
    await render({
      queuedMessages: [{ text: '排队最新' }, { text: '排队最新' }],
      messages: [
        user('真正的旧消息'),
        user('<background-task-update>\n后台完成\n</background-task-update>'),
        user('<system-reminder>\n噪声\n</system-reminder>'),
        { role: 'user', content: [{ type: 'image' }] },
        user('   '),
        { role: 'assistant', content: [{ type: 'text', text: '助手' }] },
        user('同一句'),
        user('同一句'),
        user('<system-reminder>\n噪声\n</system-reminder>\n\n尾巴'),
      ],
    });
    expect(await press('ArrowUp')).toBe(true);
    expect(text()).toBe('排队最新');
    expect(await press('ArrowUp')).toBe(true);
    expect(text()).toBe('尾巴');
    expect(await press('ArrowUp')).toBe(true);
    expect(text()).toBe('同一句');
    expect(await press('ArrowUp')).toBe(true);
    expect(text()).toBe('真正的旧消息');
    expect(await press('ArrowUp')).toBe(true);
    expect(text()).toBe('真正的旧消息');
  });

  it('发送或切换会话后丢掉浏览位置', async () => {
    const props = await render(source);
    await press('ArrowUp');
    await press('ArrowUp');
    expect(text()).toBe('第二句');
    await press('Enter');
    expect(props.onSend).toHaveBeenCalledTimes(1);
    expect(text()).toBe('');
    expect(await press('ArrowUp')).toBe(true);
    expect(text()).toBe('第三句');

    await act(async () =>
      root.render(
        <Composer
          {...props}
          focusKey="c2"
          getSentHistory={() => sentHistory({ messages: [user('另一会话'), user('另一会话最新')] })}
        />
      )
    );
    expect(text()).toBe('');
    expect(await press('ArrowUp')).toBe(true);
    expect(text()).toBe('另一会话最新');
  });
});
