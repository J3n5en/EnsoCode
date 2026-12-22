// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock('@/stores/settings', () => {
  const state = { keybindings: {}, privacyMasking: { enabled: false } };
  const useSettingsStore = (selector: (s: unknown) => unknown) => selector(state);
  useSettingsStore.getState = () => state;
  return { useSettingsStore };
});

let root: Root;
let Composer: typeof import('./Composer').Composer;

const editor = () => document.querySelector('[role="combobox"]') as HTMLElement;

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
  // flush mcp.listTools / files.search / agentRegistry.list 的异步结果
  await act(async () => {});
  const after = document.createRange();
  after.setStart(node, node.length);
  after.collapse(true);
  selection.removeAllRanges();
  selection.addRange(after);
}

const bodyText = () =>
  [...editor().childNodes]
    .filter((node) => node.nodeType === Node.TEXT_NODE)
    .map((node) => node.textContent ?? '')
    .join('');

beforeEach(async () => {
  window.localStorage.clear();
  window.electronAPI = {
    mcp: {
      listTools: vi.fn().mockResolvedValue([
        {
          kind: 'mcp-tool',
          id: 'mcp__search__find',
          label: 'find',
          server: 'search',
          tool: 'find',
          wireName: 'mcp__search__find',
        },
      ]),
    },
    agentRegistry: { list: vi.fn().mockResolvedValue(null) },
    files: { search: vi.fn().mockResolvedValue([]) },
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

describe('Composer MCP 工具提及', () => {
  it('选中 mcp-tool 后消费 @token 并插入纯文本 wireName，不加 chip', async () => {
    await act(async () =>
      root.render(
        <Composer
          focusKey="main"
          commands={[]}
          running={false}
          busy={false}
          autoFocus={false}
          onSend={() => true}
          onAbort={() => {}}
        />
      )
    );
    await typeQuery('@mcp');
    const option = [...document.querySelectorAll('[role="option"]')].find((el) =>
      el.textContent?.includes('find')
    ) as HTMLElement | undefined;
    expect(option).toBeDefined();
    await act(async () => {
      option?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    // insertText 在插入文本后补一个 nbsp 占位空格，光标落在它之后
    expect(bodyText().replaceAll('\u00a0', ' ')).toBe('mcp__search__find ');
    expect(bodyText()).not.toContain('@');
    expect(document.querySelector('[data-mention-kind]')).toBeNull();
    expect(document.querySelector('[data-slot="mention-picker"]')).toBeNull();
  });
});
