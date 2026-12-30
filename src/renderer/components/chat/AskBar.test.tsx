import { parseHTML } from 'linkedom';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { AskBar } from './AskBar';
import {
  askFocusMove,
  askFocusStart,
  askOptionShortcut,
  askOptionShortcutCount,
} from './askOptions';

vi.mock('@/i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));

const ask = {
  requestId: 'q',
  question: 'Which?',
  options: ['Keep it', 'Drop it'],
};
const render = (asks: unknown[], props?: Record<string, unknown>) =>
  renderToStaticMarkup(
    createElement(AskBar, { asks: asks as never, onAnswer: () => {}, ...props })
  );

describe('提问选项快捷键', () => {
  it('前 9 个选项对应 1-9，第 10 个没有', () => {
    expect(askOptionShortcut(0)).toBe('1');
    expect(askOptionShortcut(8)).toBe('9');
    expect(askOptionShortcut(9)).toBeNull();
    expect(askOptionShortcutCount(['a', 'b', 'c'])).toBe(3);
  });
});

describe('提问条键盘焦点', () => {
  it('打开时落在推荐项，没有推荐落第一项，没有选项落输入框', () => {
    expect(askFocusStart(['a', 'b'], 'b')).toBe(1);
    expect(askFocusStart(['a', 'b'], undefined)).toBe(0);
    expect(askFocusStart(undefined, undefined)).toBe(0);
    expect(askFocusStart([], undefined)).toBe(0);
  });

  it('↑↓ 在选项与末尾输入框之间移动，到头不循环；其它键不动', () => {
    // 两个选项 + 输入框 = 3 个位置
    expect(askFocusMove(0, 3, 'ArrowDown')).toBe(1);
    expect(askFocusMove(1, 3, 'ArrowDown')).toBe(2);
    expect(askFocusMove(2, 3, 'ArrowDown')).toBe(2);
    expect(askFocusMove(2, 3, 'ArrowUp')).toBe(1);
    expect(askFocusMove(0, 3, 'ArrowUp')).toBe(0);
    expect(askFocusMove(1, 3, 'Tab')).toBeNull();
  });
});

describe('AskBar', () => {
  it('每个选项带序号，推荐标在 recommended 指定的那一项', () => {
    const html = render([{ ...ask, recommended: 'Drop it' }]);
    expect(html).toContain('>1<');
    expect(html).toContain('>2<');
    expect(html).toContain('>Keep it<');
    expect(html).toContain('>Recommended<');
    expect(html.indexOf('>Recommended<')).toBeGreaterThan(html.indexOf('>Drop it<'));
  });

  it('没有指定推荐或没有选项时不标推荐', () => {
    expect(render([ask])).not.toContain('Recommended');
    expect(render([{ requestId: 'q', question: 'Why?' }])).not.toContain('Recommended');
  });

  it('多于一个提问时显示 1/N', () => {
    expect(render([ask, { ...ask, requestId: 'q2' }])).toContain('>1/2<');
  });

  it('长正文限高并在自身内部滚动，标题行、选项、输入框不在正文滚动区里', () => {
    const question = Array.from({ length: 30 }, (_, i) => `第 ${i + 1} 行`).join('\n');
    const options = ['甲', '乙', '丙'];
    const { document } = parseHTML(
      render([{ ...ask, question, options, relay: { name: '爱酱' } }])
    );
    const card = document.querySelector('[data-enso="ask"]');
    const body = document.querySelector('[data-enso="ask-question"]');
    const optionList = document.querySelector('[data-enso="ask-options"]');
    expect(card?.className).toMatch(/(^|\s)max-h-\[/);
    expect(card?.className.split(/\s+/)).toContain('select-text');
    expect(body?.textContent).toBe(question);
    expect(body?.className.split(/\s+/)).toEqual(
      expect.arrayContaining(['overflow-y-auto', 'overscroll-contain', 'min-w-0'])
    );
    expect(optionList?.className.split(/\s+/)).toEqual(
      expect.arrayContaining(['shrink-0', 'overflow-y-auto', 'overscroll-contain'])
    );
    expect(optionList?.className).toMatch(/(^|\s)max-h-\[/);
    const optionButtons = [...(optionList?.querySelectorAll('button') ?? [])];
    expect(optionButtons.map((button) => button.textContent)).toEqual(['1甲', '2乙', '3丙']);
    const input = card?.querySelector('input');
    expect(input).toBeTruthy();
    expect(input?.parentElement?.className.split(/\s+/)).toContain('shrink-0');
    for (const kept of [
      input,
      optionList,
      document.querySelector('[data-enso="ask-relay"]'),
      ...optionButtons,
    ]) {
      expect(kept && body?.contains(kept)).toBe(false);
    }
  });

  it('正文独占卡片整宽：不和「已转给 / 稍后 / 剩余时间」挤在同一横排，长串可断行', () => {
    const question = `分支 chore/${'a'.repeat(200)} 要删吗？`;
    const { document } = parseHTML(
      render([{ ...ask, question, relay: { name: '爱酱' }, expiresAt: Date.now() + 590_000 }])
    );
    const card = document.querySelector('[data-enso="ask"]');
    const body = document.querySelector('[data-enso="ask-question"]');
    const relay = document.querySelector('[data-enso="ask-relay"]');
    const later = [...(card?.querySelectorAll('button') ?? [])].find(
      (button) => button.textContent === 'Later'
    );
    const countdown = [...(card?.querySelectorAll('span') ?? [])].find((span) =>
      span.textContent?.includes('left')
    );
    expect(relay && later && countdown).toBeTruthy();
    // 正文与每个头部元素最近的公共祖先只能是纵向排列的卡片本身
    for (const head of [relay, later, countdown]) {
      let common = body?.parentElement ?? null;
      while (common && !common.contains(head ?? null)) common = common.parentElement;
      expect(common).toBe(card);
    }
    expect(card?.className.split(/\s+/)).toContain('flex-col');
    expect(body?.parentElement).toBe(card);
    expect(body?.className).toContain('[overflow-wrap:anywhere]');
  });

  it('普通提问不带取消按钮，照旧有输入框', () => {
    const { document } = parseHTML(render([ask]));
    expect(document.querySelector('[data-enso="ask-cancel"]')).toBeNull();
    expect(document.querySelector('[data-enso="ask"] input')).toBeTruthy();
  });

  it('已收尾提问列表允许划选复制', () => {
    const { document } = parseHTML(
      render([
        {
          ...ask,
          answered: { by: 'user', answer: 'Keep it' },
        },
      ])
    );
    expect(document.querySelector('[data-enso="ask-settled"]')?.className.split(/\s+/)).toContain(
      'select-text'
    );
  });
});

describe('AskBar 扩展提问', () => {
  const confirm = {
    requestId: 'c',
    question: 'Delete?',
    options: ['Yes', 'No'],
    extension: { kind: 'confirm' },
  };

  /** 真挂载一次：点按钮、敲输入框，看 onAnswer 收到什么 */
  async function mount(asks: unknown[]) {
    const { window } = parseHTML('<html><body><div id="root"></div></body></html>');
    vi.stubGlobal('window', window);
    vi.stubGlobal('document', window.document);
    vi.stubGlobal('HTMLInputElement', window.HTMLInputElement);
    vi.stubGlobal('HTMLButtonElement', window.HTMLButtonElement);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        disconnect() {}
      }
    );
    const onAnswer = vi.fn();
    const container = window.document.getElementById('root') as unknown as HTMLElement;
    const root = createRoot(container);
    await act(async () =>
      root.render(createElement(AskBar, { asks: asks as never, onAnswer, autoFocus: false }))
    );
    const button = (text: string) => {
      const found = [...container.querySelectorAll('button')].find(
        (node) => node.textContent?.endsWith(text) ?? false
      );
      if (!found) throw new Error(`Missing button ${text}`);
      return found;
    };
    const click = (node: Element) =>
      act(async () => {
        node.dispatchEvent(new window.Event('click', { bubbles: true }));
      });
    const cleanup = async () => {
      await act(async () => root.unmount());
      vi.unstubAllGlobals();
    };
    return { container, onAnswer, button, click, cleanup, window };
  }

  it('confirm：只有 Yes / No / Cancel，没有输入框', () => {
    const { document } = parseHTML(render([confirm]));
    const card = document.querySelector('[data-enso="ask"]');
    expect(card?.querySelector('input')).toBeNull();
    const labels = [...(card?.querySelectorAll('button') ?? [])].map((node) => node.textContent);
    expect(labels).toEqual(['Later', '1Yes', '2No', 'Cancel']);
  });

  it('Cancel 答空串；选项逐字回传不去空白', async () => {
    const cancel = await mount([confirm]);
    try {
      await cancel.click(cancel.button('Cancel'));
      expect(cancel.onAnswer.mock.calls).toEqual([['c', '']]);
    } finally {
      await cancel.cleanup();
    }
    const select = await mount([
      { requestId: 's', question: 'Pick', options: [' a ', 'b'], extension: { kind: 'select' } },
    ]);
    try {
      expect(select.container.querySelector('input')).toBeNull();
      await select.click(select.button(' a '));
      expect(select.onAnswer.mock.calls).toEqual([['s', ' a ']]);
    } finally {
      await select.cleanup();
    }
  });

  it('input：占位提示取自扩展，空输入发不出去，Cancel 答空串', async () => {
    const h = await mount([
      { requestId: 'i', question: 'Name?', extension: { kind: 'input', placeholder: 'your name' } },
    ]);
    try {
      const input = h.container.querySelector('input');
      expect(input?.getAttribute('placeholder')).toBe('your name');
      const enter = () =>
        act(async () => {
          const event = new h.window.Event('keydown', { bubbles: true, cancelable: true });
          Object.defineProperties(event, {
            key: { value: 'Enter' },
            isComposing: { value: false },
          });
          input?.dispatchEvent(event);
        });
      await enter();
      expect(h.onAnswer).not.toHaveBeenCalled();
      await h.click(h.button('Cancel'));
      expect(h.onAnswer.mock.calls).toEqual([['i', '']]);
    } finally {
      await h.cleanup();
    }
  });
});
