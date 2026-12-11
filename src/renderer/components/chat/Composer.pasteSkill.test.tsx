// @vitest-environment jsdom
import type { PastedTextFileResult } from '@shared/pastedText';
import type { SlashCommand } from '@shared/types/agent';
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
let execCommand: ReturnType<typeof vi.fn>;

const editor = () => document.querySelector('[role="combobox"]') as HTMLElement;

const skill = (name: string): SlashCommand => ({ name: `/skill:${name}`, description: name });

async function render({
  injectedDraft,
  commands = [skill('poteto-mode')],
  savePastedText,
}: {
  injectedDraft?: string;
  commands?: SlashCommand[];
  savePastedText?: (text: string) => Promise<PastedTextFileResult>;
} = {}) {
  await act(async () =>
    root.render(
      <Composer
        focusKey="main"
        commands={commands}
        running={false}
        busy={false}
        autoFocus={false}
        onSend={() => true}
        onAbort={() => {}}
        injectedDraft={injectedDraft}
        savePastedText={savePastedText}
      />
    )
  );
}

async function paste(text: string) {
  const event = new Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'clipboardData', { value: { files: [], getData: () => text } });
  await act(async () => {
    editor().dispatchEvent(event);
  });
}

const chips = () =>
  [...document.querySelectorAll('[data-slash]')].map((chip) => chip.getAttribute('data-slash'));

/** 正文文本（不含前置胶囊自己的文字） */
const bodyText = () =>
  [...editor().childNodes]
    .filter((node) => node.nodeType === Node.TEXT_NODE)
    .map((node) => node.textContent ?? '')
    .join('');

beforeEach(async () => {
  addToast.mockClear();
  window.localStorage.clear();
  window.electronAPI = {} as typeof window.electronAPI;
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  Element.prototype.scrollIntoView = vi.fn();
  // jsdom 没有真正的 execCommand：替身记下「交给浏览器插入的文本」
  execCommand = vi.fn(() => true);
  Object.assign(document, { execCommand });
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

describe('Composer 粘贴 $技能名 变芯片', () => {
  it('只粘贴 $技能名：变成芯片，正文为空', async () => {
    await render();
    await paste('$poteto-mode');

    expect(chips()).toEqual(['/skill:poteto-mode']);
    expect(bodyText()).toBe('');
    expect(execCommand).not.toHaveBeenCalled();
    expect(addToast).not.toHaveBeenCalled();
  });

  it('句中的 $技能名：变芯片，其余文本照常插入', async () => {
    await render();
    await paste('请帮我用 $poteto-mode 检查这个文件');

    expect(chips()).toEqual(['/skill:poteto-mode']);
    expect(execCommand).toHaveBeenCalledWith('insertText', false, '请帮我用  检查这个文件');
  });

  it('大写也认，芯片用规范名', async () => {
    await render();
    await paste('$POTETO-MODE');

    expect(chips()).toEqual(['/skill:poteto-mode']);
  });

  it('不是技能名的 $ 文本走原有粘贴', async () => {
    await render();
    await paste('$5');

    expect(chips()).toEqual([]);
    expect(execCommand).toHaveBeenCalledWith('insertText', false, '$5');
  });

  it('一次粘贴多个技能：按顺序、去重，未知名字和非技能命令留在正文', async () => {
    await render({
      commands: ['poteto-mode', 'impeccable', 'review', 'deslop', 'unslop']
        .map(skill)
        .concat({ name: '/goal', description: 'goal' }),
    });
    await paste('$poteto-mode $impeccable $review $deslop $unslop $review $nope $goal 开始');

    expect(chips()).toEqual([
      '/skill:poteto-mode',
      '/skill:impeccable',
      '/skill:review',
      '/skill:deslop',
      '/skill:unslop',
    ]);
    // 后 5 个被转换的 $token 各留下它前面的空格，再加上 $nope 前自己的空格
    expect(execCommand).toHaveBeenCalledWith(
      'insertText',
      false,
      `${' '.repeat(6)}$nope $goal 开始`
    );
  });

  it('已有 /goal 芯片时粘贴技能：拒绝并提示，/goal 留着，原文照常插入', async () => {
    await render({ injectedDraft: '/goal' });
    expect(chips()).toEqual(['/goal']);

    await paste('$poteto-mode');

    expect(addToast).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'Cannot combine commands and skills' })
    );
    expect(chips()).toEqual(['/goal']);
    expect(execCommand).toHaveBeenCalledWith('insertText', false, '$poteto-mode');
  });

  it('选中文字后只粘贴 $技能名：选中的文字被替换掉，和普通粘贴一样', async () => {
    await render({ injectedDraft: 'abc foo xyz' });
    // 按 Chromium 语义替身：insertText 用给定文本（可为空）替换当前选区
    execCommand.mockImplementation((command: string, _ui: boolean, value: string) => {
      if (command !== 'insertText') return false;
      const range = document.getSelection()?.getRangeAt(0);
      if (!range) return false;
      range.deleteContents();
      if (value) range.insertNode(document.createTextNode(value));
      return true;
    });
    const text = [...editor().childNodes].find((node) => node.nodeType === Node.TEXT_NODE);
    if (!text) throw new Error('draft text missing');
    const range = document.createRange();
    range.setStart(text, 4);
    range.setEnd(text, 7);
    document.getSelection()?.removeAllRanges();
    document.getSelection()?.addRange(range);

    await paste('$poteto-mode');

    expect(chips()).toEqual(['/skill:poteto-mode']);
    expect(bodyText()).toBe('abc  xyz');
  });

  it('超长文本仍然转成附件，不抽技能', async () => {
    const text = `$poteto-mode ${'x'.repeat(50_000)}`;
    const savePastedText = vi.fn(
      async (): Promise<PastedTextFileResult> => ({
        ok: true,
        path: '/tmp/x/pasted-text.txt',
        chars: text.length,
        lines: 1,
      })
    );
    await render({ savePastedText });
    await paste(text);

    expect(savePastedText).toHaveBeenCalledWith(text);
    expect(chips()).toEqual([]);
    expect(execCommand).not.toHaveBeenCalled();
  });
});
