// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ComposerPayload } from './mentionComposer';

vi.mock('@/i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock('@/components/ui/toast', () => ({ addToast: vi.fn() }));
vi.mock('@/stores/settings', () => {
  const state = { keybindings: {}, privacyMasking: { enabled: false } };
  const useSettingsStore = (selector: (s: unknown) => unknown) => selector(state);
  useSettingsStore.getState = () => state;
  return { useSettingsStore };
});

let root: Root;
let Composer: typeof import('./Composer').Composer;

const COMMANDS = [
  { name: '/new', description: 'New' },
  { name: '/review', description: 'Review' },
  { name: '/skill:review', description: 'Review skill' },
  { name: '/skill:poteto-mode', description: 'Poteto' },
];

const editor = () => document.querySelector('[role="combobox"]') as HTMLElement;

const commandNames = () =>
  [
    ...document.querySelectorAll('[aria-label="Command suggestions"] [role="option"] .font-mono'),
  ].map((node) => node.textContent);

const bodyText = () =>
  [...editor().childNodes]
    .filter((node) => node.nodeType === Node.TEXT_NODE)
    .map((node) => node.textContent ?? '')
    .join('');

function placeCaret(node: Text, offset: number) {
  const selection = document.getSelection();
  if (!selection) throw new Error('jsdom 应当提供 Selection');
  const range = document.createRange();
  range.setStart(node, offset);
  range.collapse(true);
  selection.removeAllRanges();
  selection.addRange(range);
}

async function setText(text: string, offset = text.length) {
  const el = editor();
  el.textContent = text;
  const node = el.firstChild as Text;
  placeCaret(node, offset);
  await act(async () => {
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
  placeCaret(node, Math.min(offset, node.length));
}

async function render(
  onSend: (payload: ComposerPayload) => boolean = () => true,
  commands: { name: string; description: string }[] = COMMANDS,
  onPersistent?: () => void
) {
  await act(async () =>
    root.render(
      <Composer
        focusKey="main"
        commands={commands}
        onPersistent={onPersistent}
        running={false}
        busy={false}
        autoFocus={false}
        onSend={onSend}
        onAbort={() => {}}
        chatCandidates={[
          { kind: 'chat', id: 'c1', label: 'Old chat', sessionFile: '/tmp/old.jsonl' },
        ]}
      />
    )
  );
}

async function press(key: string) {
  let event: KeyboardEvent | undefined;
  await act(async () => {
    event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
    editor().dispatchEvent(event);
  });
  return event;
}

beforeEach(async () => {
  window.localStorage.clear();
  window.electronAPI = {
    agentRegistry: { list: async () => null },
  } as unknown as typeof window.electronAPI;
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  Element.prototype.scrollIntoView = vi.fn();
  // jsdom 的 Range 没有布局矩形。提及弹窗锚点会读它，补一个空矩形即可。
  Range.prototype.getBoundingClientRect = () =>
    ({
      x: 0,
      y: 0,
      width: 0,
      height: 0,
      top: 0,
      left: 0,
      right: 0,
      bottom: 0,
      toJSON() {
        return {};
      },
    }) as DOMRect;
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

describe('Composer 中间 / 补全', () => {
  it('选中 /persistent 只切模式，保留正文且不发送命令', async () => {
    const onSend = vi.fn(() => true);
    const activate = vi.fn();
    await render(onSend, [{ name: '/persistent', description: 'Persistent' }], activate);
    await setText('/per keep this draft', 4);
    expect(commandNames()).toEqual(['/persistent']);
    await press('Enter');
    expect(activate).toHaveBeenCalledOnce();
    expect(onSend).not.toHaveBeenCalled();
    expect(bodyText().trim()).toBe('keep this draft');
    await press('Enter');
    expect(onSend).toHaveBeenCalledWith(expect.objectContaining({ text: 'keep this draft' }));
  });

  it('开头的 / 仍列出全部命令，上下键和回车可选中', async () => {
    await render();
    await setText('/');
    expect(commandNames()).toEqual(['/new', '/review', '/skill:review', '/skill:poteto-mode']);

    await press('ArrowDown');
    const options = [...document.querySelectorAll('[role="option"]')];
    expect(options[1]?.getAttribute('aria-selected')).toBe('true');
    await press('Enter');
    expect(document.querySelector('[data-slash="/review"]')).not.toBeNull();
    expect(bodyText()).toBe('');
  });

  it('文本中间只列出技能，显示名仍是 /skill:name', async () => {
    await render();
    await setText('看下 /re');
    expect(commandNames()).toEqual(['/skill:review']);
  });

  it('开头写过命令后再输入斜杠，只列出技能', async () => {
    await render();
    await setText('/new /re');
    expect(commandNames()).toEqual(['/skill:review']);
  });

  it('路径和 URL 里的斜杠不弹出', async () => {
    await render();
    await setText('看下 src/foo');
    expect(commandNames()).toEqual([]);
    await setText('https://x/y');
    expect(commandNames()).toEqual([]);
  });

  it('Escape 关掉联想且不冒泡，接着打字不重新弹出，删掉触发符再输入会弹出', async () => {
    await render();
    await setText('看下 /po');
    expect(commandNames()).toContain('/skill:poteto-mode');

    const seen: string[] = [];
    const onWindow = (event: Event) => {
      if (event instanceof KeyboardEvent) seen.push(`window:${event.key}`);
    };
    window.addEventListener('keydown', onWindow);
    const escaped = await press('Escape');
    window.removeEventListener('keydown', onWindow);

    expect(seen).toEqual([]);
    expect(escaped?.defaultPrevented).toBe(true);
    expect(commandNames()).toEqual([]);
    expect(bodyText()).toBe('看下 /po');

    const node = editor().firstChild as Text;
    node.textContent = '看下 /pot';
    placeCaret(node, node.length);
    await act(async () => {
      editor().dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(commandNames()).toEqual([]);
    expect(bodyText()).toBe('看下 /pot');

    node.textContent = '看下 ';
    placeCaret(node, node.length);
    await act(async () => {
      editor().dispatchEvent(new Event('input', { bubbles: true }));
    });
    node.textContent = '看下 /po';
    placeCaret(node, node.length);
    await act(async () => {
      editor().dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(commandNames()).toContain('/skill:poteto-mode');
  });

  it('中间选中技能后发送的正文以 /skill:name 开头', async () => {
    const onSend = vi.fn(() => true);
    await render(onSend);
    await setText('前面 /poteto');
    const option = [...document.querySelectorAll('[role="option"]')].find((item) =>
      item.textContent?.includes('/skill:poteto-mode')
    );
    if (!(option instanceof HTMLElement)) throw new Error('应当出现技能候选');
    await act(async () => {
      option.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(document.querySelector('[data-slash="/skill:poteto-mode"]')).not.toBeNull();
    expect(bodyText()).toBe('前面 ');
    await press('Enter');
    expect(onSend).toHaveBeenCalledWith(
      expect.objectContaining({
        text: expect.stringMatching(/^\/skill:poteto-mode\b[\s\S]*前面/),
      })
    );
  });

  it('@ 提及不受中间斜杠规则影响', async () => {
    await render();
    await setText('看下 @');
    expect(document.querySelector('[aria-label="Mention suggestions"]')).not.toBeNull();
    expect(commandNames()).toEqual([]);
  });

  it('提及文件夹里的 Escape 不冒泡，并且只关文件夹', async () => {
    await render();
    await setText('@');
    expect(document.querySelector('[aria-label="Mention suggestions"]')).not.toBeNull();
    await press('ArrowRight');
    expect(document.querySelector('[data-slot="mention-flyout"]')).not.toBeNull();

    const seen: string[] = [];
    const onWindow = () => seen.push('window');
    window.addEventListener('keydown', onWindow);
    const escaped = await press('Escape');
    window.removeEventListener('keydown', onWindow);

    expect(seen).toEqual([]);
    expect(escaped?.defaultPrevented).toBe(true);
    expect(document.querySelector('[data-slot="mention-flyout"]')).toBeNull();
    expect(document.querySelector('[aria-label="Mention suggestions"]')).not.toBeNull();
    expect(bodyText()).toBe('@');
  });

  it('联想没打开时 Escape 冒泡，正文不变', async () => {
    await render();
    await setText('hello');
    expect(commandNames()).toEqual([]);

    const seen: KeyboardEvent[] = [];
    const onWindow = (event: Event) => {
      if (event instanceof KeyboardEvent) seen.push(event);
    };
    window.addEventListener('keydown', onWindow);
    const escaped = await press('Escape');
    window.removeEventListener('keydown', onWindow);

    expect(seen.map((event) => event.key)).toEqual(['Escape']);
    expect(seen[0]?.defaultPrevented).toBe(false);
    expect(escaped?.defaultPrevented).toBe(false);
    expect(bodyText()).toBe('hello');
    expect(commandNames()).toEqual([]);
  });
});

describe('Composer /goal 子命令联想', () => {
  const goalCommands = [...COMMANDS, { name: '/goal', description: 'Goal' }];

  async function pickGoal() {
    await setText('/goal');
    expect(commandNames()).toEqual(['/goal']);
    await press('Enter');
    expect(document.querySelector('[data-slash="/goal"]')).not.toBeNull();
  }

  it('Escape 关掉子命令联想且不冒泡，接着打前缀不重新弹出，删掉芯片再选回会弹出', async () => {
    await render(() => true, goalCommands);
    await pickGoal();
    expect(commandNames()).toEqual(['pause', 'resume', 'clear']);

    const seen: string[] = [];
    const onWindow = (event: Event) => {
      if (event instanceof KeyboardEvent) seen.push(`window:${event.key}`);
    };
    window.addEventListener('keydown', onWindow);
    const escaped = await press('Escape');
    window.removeEventListener('keydown', onWindow);

    expect(seen).toEqual([]);
    expect(escaped?.defaultPrevented).toBe(true);
    expect(commandNames()).toEqual([]);
    expect(bodyText()).toBe('');
    expect(document.querySelector('[data-slash="/goal"]')).not.toBeNull();

    const node = document.createTextNode('p');
    editor().appendChild(node);
    placeCaret(node, node.length);
    await act(async () => {
      editor().dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(commandNames()).toEqual([]);
    expect(bodyText()).toBe('p');

    const remove = document.querySelector('[data-slash="/goal"] [data-prefix-remove]');
    if (!(remove instanceof HTMLElement)) throw new Error('应当能删掉 /goal 芯片');
    await act(async () => {
      remove.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(document.querySelector('[data-slash="/goal"]')).toBeNull();

    await setText('/goal');
    expect(commandNames()).toEqual(['/goal']);
    await press('Enter');
    expect(document.querySelector('[data-slash="/goal"]')).not.toBeNull();
    expect(commandNames()).toEqual(['pause', 'resume', 'clear']);
  });
});
