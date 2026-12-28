// @vitest-environment jsdom
import type { RemoteScreenInputCommand } from '@shared/computer/remoteScreen';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/i18n', () => ({
  useI18n: () => ({ t: (key: string) => key, locale: 'en' }),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

import {
  mapNativeKeyToCommand,
  ScreenLiveKeyboard,
  usePhysicalRemoteKeyboard,
} from './ScreenLiveKeyboard';
import type { NativeKeyEvent } from './screenNativeHost';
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

/** 浏览器收到输入时的样子：先改值，再带着 inputType 发 input 事件 */
function insert(input: HTMLInputElement, text: string, inputType = 'insertText') {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  setter?.call(input, input.value + text);
  input.dispatchEvent(new InputEvent('input', { bubbles: true, data: text, inputType }));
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
    delete (window as { __ensoNative?: unknown }).__ensoNative;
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
      { kind: 'text', text: 'h', typed: true },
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
    expect(sent).toEqual([{ kind: 'text', text: '@', typed: true }]);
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

  function renderLive(lockMode = false) {
    const sent: RemoteScreenInputCommand[] = [];
    act(() =>
      root.render(
        <ScreenLiveKeyboard
          platform="win32"
          sticky={NO_MODIFIERS}
          lockMode={lockMode}
          onSendInput={(cmd) => sent.push(cmd)}
          onSendSpecialKey={(key) => sent.push({ kind: 'key', key })}
        />
      )
    );
    const input = container.querySelector('[data-enso="screen-live-input"]') as HTMLInputElement;
    return { sent, input };
  }
  const typed = (text: string) => ({ kind: 'text', text, typed: true });

  it('marks characters typed one by one so the computer can press real keys, in order', () => {
    const { sent, input } = renderLive();
    act(() => {
      for (const char of 'niHao1! ') insert(input, char);
    });
    expect(sent).toEqual([...'niHao1! '].map(typed));
  });

  it('leaves pasted, dictated, swiped and non-ASCII text unmarked', () => {
    const { sent, input } = renderLive();
    act(() => {
      insert(input, 'hello');
      insert(input, 'a', 'insertFromPaste');
      insert(input, 'b', 'insertFromDictation');
      insert(input, 'c', 'insertReplacementText');
      insert(input, '，');
      insert(input, '😀');
    });
    expect(sent).toEqual(
      ['hello', 'a', 'b', 'c', '，', '😀'].map((text) => ({ kind: 'text', text }))
    );
  });

  it('sends only what the phone IME commits, even when that is a single letter', () => {
    const { sent, input } = renderLive();
    act(() => {
      input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      insert(input, 'a', 'insertCompositionText');
      input.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: 'a' }));
    });
    expect(sent).toEqual([{ kind: 'text', text: 'a' }]);
  });

  it('replays an autocorrect as Backspaces followed by the replacement as text', () => {
    const { sent, input } = renderLive();
    act(() => {
      for (const char of 'teh') insert(input, char);
      for (let i = 0; i < 3; i++) setInputValue(input, '');
      insert(input, 'the', 'insertReplacementText');
    });
    const back = { kind: 'key', key: 'Backspace' };
    expect(sent).toEqual([
      ...[...'teh'].map(typed),
      back,
      back,
      back,
      { kind: 'text', text: 'the' },
    ]);
  });

  it('keeps lock screen characters as they were', () => {
    const { sent, input } = renderLive(true);
    act(() => insert(input, 'P'));
    expect(sent).toEqual([{ kind: 'text', text: 'P' }]);
  });

  it('separates Backspace and Enter with a divider to reduce accidental taps', () => {
    const { sent } = renderLive();
    const back = container.querySelector('[data-enso="screen-accessory-Backspace"]') as HTMLElement;
    const divider = container.querySelector(
      '[data-enso="screen-accessory-enter-divider"]'
    ) as HTMLElement;
    const enter = container.querySelector('[data-enso="screen-accessory-Enter"]') as HTMLElement;
    expect(back).not.toBeNull();
    expect(divider).not.toBeNull();
    expect(enter).not.toBeNull();
    expect(back.nextElementSibling).toBe(divider);
    expect(divider.nextElementSibling).toBe(enter);
    act(() => back.click());
    act(() => enter.click());
    expect(sent).toEqual([
      { kind: 'key', key: 'Backspace' },
      { kind: 'key', key: 'Enter' },
    ]);
  });

  it('forwards native hardware keys (Escape, F1-F12, and modifier chords) through usePhysicalRemoteKeyboard', () => {
    let emitNativeKey: ((ev: NativeKeyEvent) => void) | null = null;
    (window as { __ensoNative?: unknown }).__ensoNative = {
      platform: 'android',
      remoteScreen: true,
      onNativeKey: (cb: (ev: NativeKeyEvent) => void) => {
        emitNativeKey = cb;
      },
    };

    const sent: RemoteScreenInputCommand[] = [];
    function Harness() {
      usePhysicalRemoteKeyboard({
        enabled: true,
        modifiers: [],
        modifierMapMode: 'smart',
        remotePlatform: 'darwin',
        onClearModifiers: () => {},
        onSendInput: (cmd) => sent.push(cmd),
      });
      return <input data-testid="other-input" type="text" />;
    }

    act(() => root.render(<Harness />));

    act(() => {
      emitNativeKey?.({
        type: 'down',
        code: 'Escape',
        key: 'Escape',
        ctrl: false,
        alt: false,
        shift: false,
        meta: false,
      });
      emitNativeKey?.({
        type: 'up',
        code: 'Escape',
        key: 'Escape',
        ctrl: false,
        alt: false,
        shift: false,
        meta: false,
      });
      emitNativeKey?.({
        type: 'down',
        code: 'F12',
        key: 'F12',
        ctrl: false,
        alt: false,
        shift: false,
        meta: false,
      });
      emitNativeKey?.({
        type: 'down',
        code: 'KeyC',
        key: 'c',
        ctrl: true,
        alt: false,
        shift: false,
        meta: false,
      });
      emitNativeKey?.({
        type: 'down',
        code: 'Tab',
        key: 'Tab',
        ctrl: false,
        alt: true,
        shift: false,
        meta: false,
      });
    });

    expect(sent).toEqual([
      { kind: 'key', key: 'Escape' },
      { kind: 'key', key: 'F12' },
      { kind: 'key', key: 'c', modifiers: ['cmd'] },
      { kind: 'key', key: 'Tab', modifiers: ['alt'] },
    ]);

    // When another text input is focused, native key forwarding yields to it
    const other = container.querySelector('[data-testid="other-input"]') as HTMLInputElement;
    act(() => {
      other.focus();
      emitNativeKey?.({
        type: 'down',
        code: 'Escape',
        key: 'Escape',
        ctrl: false,
        alt: false,
        shift: false,
        meta: false,
      });
    });
    expect(sent).toHaveLength(4);

    // Pure mapper handles Delete -> ForwardDelete and code-only Space chords
    expect(
      mapNativeKeyToCommand(
        {
          type: 'down',
          code: 'Delete',
          key: 'Delete',
          ctrl: false,
          alt: false,
          shift: false,
          meta: false,
        },
        []
      )?.command
    ).toEqual({ kind: 'key', key: 'ForwardDelete' });
    expect(
      mapNativeKeyToCommand(
        {
          type: 'down',
          code: 'Space',
          key: 'Unidentified',
          ctrl: false,
          alt: false,
          shift: false,
          meta: true,
        },
        []
      )?.command
    ).toEqual({ kind: 'key', key: 'space', modifiers: ['cmd'] });
  });
});
