// @vitest-environment jsdom
// 真 Composer + 真可视化渲染器：内层脚本发来的跟进只能停在草稿里，不能借用户还没松开的按键发出去。

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { composerDrafts } from '@/lib/composerDrafts';
import { Composer } from './Composer';
import { HtmlVizRenderer } from './HtmlVizRenderer';
import { sentHistory } from './sentHistory';

vi.mock('@/i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock('@/hooks/useColorScheme', () => ({ useColorScheme: () => 'light' }));
vi.mock('@/components/app/WindowChrome', () => ({ useWindowChromeKind: () => 'mac' }));
vi.mock('./CodeBlock', () => ({ CodeBlock: () => null }));
vi.mock('./CopyButton', () => ({ CopyButton: () => null }));
vi.mock('@/stores/settings', () => {
  const state = { keybindings: {}, privacyMasking: { enabled: false } };
  const useSettingsStore = (selector: (s: unknown) => unknown) => selector(state);
  useSettingsStore.getState = () => state;
  return { useSettingsStore };
});

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  Object.assign(window, {
    electronAPI: {},
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  });
  Element.prototype.scrollIntoView = () => {};
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  composerDrafts.delete('c1');
  vi.unstubAllGlobals();
});

it('在可视化里按住回车触发跟进：草稿填好，但按键不会落进输入框把它发出去', async () => {
  const onSend = vi.fn(() => true);
  await act(async () =>
    root.render(
      <>
        <HtmlVizRenderer code="<p>x</p>" />
        <Composer
          focusKey="c1"
          commands={[]}
          running={false}
          busy={false}
          autoFocus={false}
          onSend={onSend}
          onAbort={() => {}}
          getSentHistory={() => sentHistory({ messages: [] })}
        />
      </>
    )
  );
  const frame = container.querySelector('iframe') as HTMLIFrameElement;
  const editor = container.querySelector('[role="combobox"]') as HTMLElement;
  frame.focus();
  expect(document.activeElement).toBe(frame);
  await act(async () => {
    window.dispatchEvent(
      new MessageEvent('message', {
        source: frame.contentWindow,
        data: { type: 'enso-viz-followup', prompt: 'do something the page wrote', mode: 'send' },
      })
    );
  });
  expect(editor.textContent).toContain('do something the page wrote');
  expect(document.activeElement).not.toBe(editor);
  await act(async () => {
    document.activeElement?.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', repeat: true, bubbles: true, cancelable: true })
    );
  });
  expect(onSend).not.toHaveBeenCalled();
});
