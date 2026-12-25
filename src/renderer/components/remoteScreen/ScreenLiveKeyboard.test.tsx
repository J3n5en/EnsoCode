// @vitest-environment jsdom
import type { RemoteScreenInputCommand } from '@shared/computer/remoteScreen';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/i18n', () => ({
  useI18n: () => ({ t: (key: string) => key, locale: 'en' }),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

import { ScreenLiveKeyboard, usePhysicalRemoteKeyboard } from './ScreenLiveKeyboard';
import { type StickyModifiers, useStickyModifiers } from './stickyModifiers';

const NO_MODIFIERS: StickyModifiers = {
  active: [],
  stateOf: () => 'off',
  press: () => {},
  release: () => {},
  consume: () => {},
};

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

describe('ScreenLiveKeyboard', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.restoreAllMocks();
  });

  it('streams typed text, empty-box Backspace, IME composition, and sticky modifier chords in real time without a Send button', () => {
    const sent: RemoteScreenInputCommand[] = [];

    function Harness() {
      const sticky = useStickyModifiers('ime');
      return (
        <ScreenLiveKeyboard
          platform="darwin"
          sticky={sticky}
          onSendInput={(cmd) => sent.push(cmd)}
          onSendSpecialKey={(key) => sent.push({ kind: 'key', key })}
        />
      );
    }

    act(() => root.render(<Harness />));

    const input = container.querySelector('[data-enso="screen-live-input"]') as HTMLInputElement;
    expect(input).not.toBeNull();
    expect(container.querySelector('button[type="submit"]')).toBeNull();

    // Direct ASCII typing streams immediately without pressing Send
    act(() => setInputValue(input, ' a'));
    expect(sent).toEqual([{ kind: 'text', text: 'a' }]);
    expect(input.value).toBe(' ');

    // Deleting the sentinel character emits Backspace immediately
    act(() => setInputValue(input, ''));
    expect(sent.at(-1)).toEqual({ kind: 'key', key: 'Backspace' });
    expect(input.value).toBe(' ');

    // Chinese IME composition waits until compositionend, then commits once
    act(() => {
      input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      setInputValue(input, ' ni');
    });
    expect(sent).toHaveLength(2);
    expect(container.textContent).toContain('ni');

    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setter?.call(input, ' 你好');
      input.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '你好' }));
    });
    expect(sent.at(-1)).toEqual({ kind: 'text', text: '你好' });
    expect(input.value).toBe(' ');

    // Sticky Cmd modifier + typing 'c' emits key chord Cmd+C and clears modifier
    const cmdBtn = container.querySelector(
      '[data-enso="screen-modifier-cmd"]'
    ) as HTMLButtonElement;
    act(() => cmdBtn.click());
    act(() => setInputValue(input, ' c'));
    expect(sent.at(-1)).toEqual({ kind: 'key', key: 'c', modifiers: ['cmd'] });

    // Next plain letter goes through as text without cmd modifier
    act(() => setInputValue(input, ' x'));
    expect(sent.at(-1)).toEqual({ kind: 'text', text: 'x' });
  });

  it('forwards physical keyboard keystrokes globally when active and ignores other inputs', () => {
    const sent: RemoteScreenInputCommand[] = [];

    function Harness() {
      usePhysicalRemoteKeyboard({
        enabled: true,
        modifiers: [],
        onClearModifiers: () => {},
        onSendInput: (cmd) => sent.push(cmd),
      });
      return <input data-testid="other-input" type="text" />;
    }

    act(() => root.render(<Harness />));

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'h', bubbles: true }));
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      window.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'c', metaKey: true, bubbles: true })
      );
    });
    expect(sent).toEqual([
      { kind: 'text', text: 'h' },
      { kind: 'key', key: 'Enter' },
      { kind: 'key', key: 'c', modifiers: ['cmd'] },
    ]);

    // Typing inside another input (e.g. clipboard fallback) is not intercepted
    const other = container.querySelector('[data-testid="other-input"]') as HTMLInputElement;
    act(() => {
      other.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', bubbles: true }));
    });
    expect(sent).toHaveLength(3);
  });

  function renderPhysical() {
    const sent: RemoteScreenInputCommand[] = [];
    function Harness() {
      usePhysicalRemoteKeyboard({
        enabled: true,
        modifiers: [],
        onClearModifiers: () => {},
        onSendInput: (cmd) => sent.push(cmd),
      });
      return null;
    }
    act(() => root.render(<Harness />));
    return sent;
  }

  it('keeps a forwarded shortcut away from the app shortcuts underneath', () => {
    const localShortcut = vi.fn();
    window.addEventListener('keydown', localShortcut);
    try {
      const sent = renderPhysical();
      act(() => {
        document.body.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'n', metaKey: true, bubbles: true })
        );
      });
      expect(sent).toEqual([{ kind: 'key', key: 'n', modifiers: ['cmd'] }]);
      expect(localShortcut).not.toHaveBeenCalled();

      act(() =>
        root.render(
          <ScreenLiveKeyboard
            platform="darwin"
            sticky={NO_MODIFIERS}
            onSendInput={(cmd) => sent.push(cmd)}
            onSendSpecialKey={() => {}}
          />
        )
      );
      const input = container.querySelector('[data-enso="screen-live-input"]') as HTMLInputElement;
      act(() => {
        input.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'w', metaKey: true, bubbles: true, cancelable: true })
        );
      });
      expect(sent.at(-1)).toEqual({ kind: 'key', key: 'w', modifiers: ['cmd'] });
      expect(localShortcut).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener('keydown', localShortcut);
    }
  });

  it('sends the base key of a chord when Shift or Option changes the character', () => {
    const sent = renderPhysical();
    const press = (init: KeyboardEventInit) =>
      act(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, ...init }));
      });
    press({ key: '{', code: 'BracketLeft', metaKey: true, shiftKey: true });
    press({ key: '$', code: 'Digit4', metaKey: true, shiftKey: true });
    press({ key: 'å', code: 'KeyA', altKey: true });
    // 非 QWERTY 布局：字符本身是字母时以字符为准
    press({ key: 'a', code: 'KeyQ', ctrlKey: true });
    expect(sent).toEqual([
      { kind: 'key', key: '[', modifiers: ['cmd', 'shift'] },
      { kind: 'key', key: '4', modifiers: ['cmd', 'shift'] },
      { kind: 'key', key: 'a', modifiers: ['alt'] },
      { kind: 'key', key: 'a', modifiers: ['ctrl'] },
    ]);
  });

  it('forwards the physical Delete key as forward delete, not Backspace', () => {
    const sent = renderPhysical();
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true }));
    });
    expect(sent).toEqual([{ kind: 'key', key: 'ForwardDelete' }]);
  });

  it('types AltGr characters as text instead of a Ctrl+Alt chord', () => {
    const sent = renderPhysical();
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: '@',
          code: 'KeyQ',
          ctrlKey: true,
          altKey: true,
          modifierAltGraph: true,
          bubbles: true,
        })
      );
    });
    expect(sent).toEqual([{ kind: 'text', text: '@' }]);
  });

  it('does not send Enter when it only confirms an IME candidate (Safari reports keyCode 229 after compositionend)', () => {
    const sent: RemoteScreenInputCommand[] = [];
    act(() =>
      root.render(
        <ScreenLiveKeyboard
          platform="darwin"
          sticky={NO_MODIFIERS}
          onSendInput={(cmd) => sent.push(cmd)}
          onSendSpecialKey={() => {}}
        />
      )
    );
    const input = container.querySelector('[data-enso="screen-live-input"]') as HTMLInputElement;
    act(() => {
      input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setter?.call(input, ' 你好');
      input.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '你好' }));
      input.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', keyCode: 229, bubbles: true })
      );
    });
    expect(sent).toEqual([{ kind: 'text', text: '你好' }]);
  });
});
