// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));
const { addToast } = vi.hoisted(() => ({ addToast: vi.fn() }));
vi.mock('@/components/ui/toast', () => ({ addToast }));
vi.mock('@/stores/settings', () => {
  const state = { keybindings: {}, privacyMasking: { enabled: false } };
  const useSettingsStore = (selector: (s: unknown) => unknown) => selector(state);
  useSettingsStore.getState = () => state;
  return { useSettingsStore };
});

let root: Root;
let Composer: typeof import('./Composer').Composer;

const editor = () => document.querySelector('[role="combobox"]') as HTMLElement;

/** 在正文末尾敲入查询词并通知编辑器（jsdom 不会真的产生输入事件） */
async function typeQuery(text: string) {
  const node = document.createTextNode(text);
  editor().appendChild(node);
  const selection = document.getSelection();
  if (!selection) throw new Error('jsdom 应当提供 Selection');
  const range = document.createRange();
  range.setStart(node, node.length);
  range.collapse(true);
  selection.removeAllRanges();
  selection.addRange(range);
  await act(async () => {
    editor().dispatchEvent(new Event('input', { bubbles: true }));
  });
  // jsdom 不会像浏览器那样在重渲染中维持 Selection：点击候选前把光标放回查询词末尾，
  // 这也正是真实用户在弹窗打开时的光标位置
  const after = document.createRange();
  after.setStart(node, node.length);
  after.collapse(true);
  selection.removeAllRanges();
  selection.addRange(after);
}

async function render(injectedDraft?: string) {
  await act(async () =>
    root.render(
      <Composer
        focusKey="main"
        commands={[{ name: '/skill:poteto-mode', description: 'Poteto' }]}
        running={false}
        busy={false}
        autoFocus={false}
        onSend={() => true}
        onAbort={() => {}}
        injectedDraft={injectedDraft}
      />
    )
  );
}

/** 正文文本（不含前置胶囊自己的文字） */
const bodyText = () =>
  [...editor().childNodes]
    .filter((node) => node.nodeType === Node.TEXT_NODE)
    .map((node) => node.textContent ?? '')
    .join('');

const pickFirstOption = async () => {
  const option = document.querySelector('[role="option"]') as HTMLElement;
  expect(option.textContent).toContain('$poteto-mode');
  await act(async () => {
    option.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
};

beforeEach(async () => {
  addToast.mockClear();
  // 草稿按 focusKey 存在 localStorage 里：不清掉，上一个用例的 /goal 芯片会漏到下一个
  window.localStorage.clear();
  window.electronAPI = {} as typeof window.electronAPI;
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  Element.prototype.scrollIntoView = vi.fn();
  vi.resetModules();
  ({ Composer } = await import('./Composer'));
  root = createRoot(
    document.getElementById('root') ?? document.body.appendChild(document.createElement('div'))
  );
});

afterEach(async () => {
  await act(async () => root.unmount());
  document.body.innerHTML = '';
  document.getSelection()?.removeAllRanges();
  vi.restoreAllMocks();
});

describe('Composer 选芯片不静默丢掉已有芯片', () => {
  it('已有 /goal 时选技能：拒绝并提示，/goal 芯片留着', async () => {
    await render('/goal');
    expect(document.querySelector('[data-slash="/goal"]')).not.toBeNull();

    await typeQuery('$poteto-mode');
    await pickFirstOption();

    expect(document.querySelector('[data-slash="/goal"]')).not.toBeNull();
    expect(document.querySelector('[data-slash="/skill:poteto-mode"]')).toBeNull();
    expect(bodyText()).toBe('');
    expect(addToast).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'Cannot combine commands and skills' })
    );
  });

  it('没有别的芯片时选技能照常入芯片', async () => {
    await render();
    await typeQuery('$poteto-mode');
    await pickFirstOption();

    expect(addToast).not.toHaveBeenCalled();
    expect(document.querySelector('[data-slash="/skill:poteto-mode"]')).not.toBeNull();
    expect(bodyText()).toBe('');
  });
});
