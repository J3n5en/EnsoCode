// @vitest-environment jsdom
import type {
  RemoteScreenClipboardReadResult,
  RemoteScreenModifier,
} from '@shared/computer/remoteScreen';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/i18n', () => ({
  useI18n: () => ({
    t: (key: string, params?: Record<string, string | number>) => {
      if (!params) return key;
      return key.replace(/\{\{(\w+)\}\}/g, (_m, token: string) =>
        params[token] !== undefined ? String(params[token]) : `{{${token}}}`
      );
    },
    locale: 'en',
  }),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

import { ScreenQuickRow, type ScreenQuickRowProps } from './ScreenQuickRow';

function setTextareaValue(el: HTMLTextAreaElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
  setter?.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

describe('ScreenQuickRow', () => {
  let container: HTMLDivElement;
  let root: Root;
  const origClipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, 'clipboard');

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    if (origClipboardDescriptor) {
      Object.defineProperty(navigator, 'clipboard', origClipboardDescriptor);
    } else {
      Reflect.deleteProperty(navigator, 'clipboard');
    }
    vi.restoreAllMocks();
  });

  function mockClipboard(impl: Partial<Clipboard> | undefined): void {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: impl,
    });
  }

  function renderRow(overrides: Partial<ScreenQuickRowProps> = {}, parentPointerDown?: () => void) {
    const onSendKey = vi.fn<(key: string, modifiers?: RemoteScreenModifier[]) => void>();
    const onClipboardPaste = vi.fn<(text: string, paste: boolean) => Promise<boolean> | boolean>(
      async () => true
    );
    const onClipboardRead = vi.fn<() => Promise<RemoteScreenClipboardReadResult>>(async () => ({
      ok: true,
      text: 'desktop clip',
    }));

    const props: ScreenQuickRowProps = {
      platform: 'darwin',
      onSendKey,
      onClipboardPaste,
      onClipboardRead,
      ...overrides,
    };

    act(() => {
      root.render(
        <div onPointerDown={parentPointerDown}>
          <ScreenQuickRow {...props} />
        </div>
      );
    });

    return { onSendKey, onClipboardPaste, onClipboardRead };
  }

  it('stops pointerdown propagation so touching the quick row never triggers stage gestures', () => {
    const parentPointerDown = vi.fn();
    renderRow({}, parentPointerDown);

    const row = container.querySelector('[data-enso="screen-quick-row"]') as HTMLDivElement;
    expect(row).not.toBeNull();

    act(() => {
      row.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
    });
    expect(parentPointerDown).not.toHaveBeenCalled();

    const escBtn = container.querySelector(
      '[data-enso="screen-quick-key-esc"]'
    ) as HTMLButtonElement;
    act(() => {
      escBtn.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
    });
    expect(parentPointerDown).not.toHaveBeenCalled();
  });

  it('renders macOS shortcuts and sends darwin key chords', () => {
    const { onSendKey } = renderRow({ platform: 'darwin' });

    const cases: Array<{ id: string; label: string; expected: [string, RemoteScreenModifier[]?] }> =
      [
        { id: 'esc', label: 'Esc', expected: ['Escape'] },
        { id: 'tab', label: 'Tab', expected: ['Tab'] },
        { id: 'copy', label: '⌘C', expected: ['c', ['cmd']] },
        { id: 'paste', label: '⌘V', expected: ['v', ['cmd']] },
        { id: 'undo', label: '⌘Z', expected: ['z', ['cmd']] },
        { id: 'search', label: '⌘Space', expected: ['space', ['cmd']] },
        { id: 'interrupt', label: '⌃C', expected: ['c', ['ctrl']] },
        { id: 'back', label: '⌘[', expected: ['[', ['cmd']] },
        { id: 'forward', label: '⌘]', expected: [']', ['cmd']] },
        { id: 'reload', label: '⌘R', expected: ['r', ['cmd']] },
      ];

    for (const c of cases) {
      const btn = container.querySelector(
        `[data-enso="screen-quick-key-${c.id}"]`
      ) as HTMLButtonElement;
      expect(btn).not.toBeNull();
      expect(btn.textContent).toBe(c.label);
      onSendKey.mockClear();
      act(() => btn.click());
      expect(onSendKey).toHaveBeenCalledTimes(1);
      expect(onSendKey).toHaveBeenCalledWith(...c.expected);
    }
  });

  it('adapts primary modifier and navigation chords for non-darwin platforms', () => {
    const { onSendKey } = renderRow({ platform: 'win32' });

    const cases: Array<{ id: string; label: string; expected: [string, RemoteScreenModifier[]?] }> =
      [
        { id: 'copy', label: 'Ctrl+C', expected: ['c', ['ctrl']] },
        { id: 'paste', label: 'Ctrl+V', expected: ['v', ['ctrl']] },
        { id: 'undo', label: 'Ctrl+Z', expected: ['z', ['ctrl']] },
        { id: 'search', label: 'Ctrl+Esc', expected: ['Escape', ['ctrl']] },
        { id: 'interrupt', label: '⌃C', expected: ['c', ['ctrl']] },
        { id: 'back', label: 'Alt+←', expected: ['ArrowLeft', ['alt']] },
        { id: 'forward', label: 'Alt+→', expected: ['ArrowRight', ['alt']] },
        { id: 'reload', label: 'Ctrl+R', expected: ['r', ['ctrl']] },
      ];

    for (const c of cases) {
      const btn = container.querySelector(
        `[data-enso="screen-quick-key-${c.id}"]`
      ) as HTMLButtonElement;
      expect(btn).not.toBeNull();
      expect(btn.textContent).toBe(c.label);
      onSendKey.mockClear();
      act(() => btn.click());
      expect(onSendKey).toHaveBeenCalledWith(...c.expected);
    }
  });

  it('pastes directly from browser clipboard when readText returns text', async () => {
    const readText = vi.fn(async () => 'hello from phone');
    mockClipboard({ readText });
    const { onClipboardPaste } = renderRow();

    const pasteBtn = container.querySelector(
      '[data-enso="screen-clipboard-paste"]'
    ) as HTMLButtonElement;
    await act(async () => {
      pasteBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(readText).toHaveBeenCalledTimes(1);
    expect(onClipboardPaste).toHaveBeenCalledWith('hello from phone', true);
    expect(container.querySelector('[data-enso="screen-clipboard-fallback"]')).toBeNull();
    expect(container.querySelector('[data-enso="screen-clipboard-status"]')?.textContent).toContain(
      'Pasted to remote computer'
    );
  });

  it('opens inline paste fallback when clipboard read is denied and supports Paste & ⌘V or Copy only', async () => {
    mockClipboard({
      readText: vi.fn(async () => {
        throw new DOMException('Denied', 'NotAllowedError');
      }),
    });
    const { onClipboardPaste } = renderRow({ platform: 'darwin' });

    const pasteBtn = container.querySelector(
      '[data-enso="screen-clipboard-paste"]'
    ) as HTMLButtonElement;
    await act(async () => {
      pasteBtn.click();
      await Promise.resolve();
    });

    const fallback = container.querySelector(
      '[data-enso="screen-clipboard-fallback"]'
    ) as HTMLFormElement;
    expect(fallback).not.toBeNull();

    const modePaste = container.querySelector(
      '[data-enso="screen-clipboard-mode-paste"]'
    ) as HTMLButtonElement;
    const modeCopy = container.querySelector(
      '[data-enso="screen-clipboard-mode-copy"]'
    ) as HTMLButtonElement;
    expect(modePaste.textContent).toBe('Paste & ⌘V');
    expect(modeCopy.textContent).toBe('Copy only');

    const textarea = container.querySelector(
      '[data-enso="screen-clipboard-fallback-input"]'
    ) as HTMLTextAreaElement;
    const sendBtn = container.querySelector(
      '[data-enso="screen-clipboard-fallback-send"]'
    ) as HTMLButtonElement;
    expect(sendBtn.disabled).toBe(true);

    act(() => {
      setTextareaValue(textarea, 'manual paste text');
    });
    expect(sendBtn.disabled).toBe(false);

    await act(async () => {
      fallback.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      await Promise.resolve();
    });

    expect(onClipboardPaste).toHaveBeenCalledWith('manual paste text', true);
    expect(container.querySelector('[data-enso="screen-clipboard-fallback"]')).toBeNull();

    // Re-open with empty clipboard, switch to Copy only, and send
    mockClipboard({ readText: vi.fn(async () => '') });
    await act(async () => {
      pasteBtn.click();
      await Promise.resolve();
    });
    const fallback2 = container.querySelector(
      '[data-enso="screen-clipboard-fallback"]'
    ) as HTMLFormElement;
    expect(fallback2).not.toBeNull();

    const copyOnlyBtn = container.querySelector(
      '[data-enso="screen-clipboard-mode-copy"]'
    ) as HTMLButtonElement;
    const textarea2 = container.querySelector(
      '[data-enso="screen-clipboard-fallback-input"]'
    ) as HTMLTextAreaElement;
    act(() => {
      copyOnlyBtn.click();
      setTextareaValue(textarea2, 'copy only payload');
    });
    await act(async () => {
      fallback2.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      await Promise.resolve();
    });

    expect(onClipboardPaste).toHaveBeenLastCalledWith('copy only payload', false);
    expect(container.querySelector('[data-enso="screen-clipboard-status"]')?.textContent).toContain(
      'Copied to remote clipboard'
    );

    // Tapping Paste local clipboard toggles fallback closed when already open
    await act(async () => {
      pasteBtn.click();
      await Promise.resolve();
    });
    expect(container.querySelector('[data-enso="screen-clipboard-fallback"]')).not.toBeNull();
    await act(async () => {
      pasteBtn.click();
      await Promise.resolve();
    });
    expect(container.querySelector('[data-enso="screen-clipboard-fallback"]')).toBeNull();
  });

  it('keeps fallback draft open and shows error notice when onClipboardPaste returns false', async () => {
    mockClipboard(undefined);
    const onClipboardPaste = vi.fn(async () => false);
    renderRow({ onClipboardPaste });

    const pasteBtn = container.querySelector(
      '[data-enso="screen-clipboard-paste"]'
    ) as HTMLButtonElement;
    await act(async () => {
      pasteBtn.click();
      await Promise.resolve();
    });

    const textarea = container.querySelector(
      '[data-enso="screen-clipboard-fallback-input"]'
    ) as HTMLTextAreaElement;
    const fallback = container.querySelector(
      '[data-enso="screen-clipboard-fallback"]'
    ) as HTMLFormElement;
    act(() => {
      setTextareaValue(textarea, 'keep me');
    });
    await act(async () => {
      fallback.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      await Promise.resolve();
    });

    expect(onClipboardPaste).toHaveBeenCalledWith('keep me', true);
    expect(container.querySelector('[data-enso="screen-clipboard-fallback"]')).not.toBeNull();
    expect(textarea.value).toBe('keep me');
    expect(container.querySelector('[data-enso="screen-clipboard-status"]')?.textContent).toContain(
      'Clipboard transfer failed'
    );
  });

  it('pulls desktop clipboard, writes to phone clipboard, and allows dismissing preview', async () => {
    const writeText = vi.fn(async () => undefined);
    mockClipboard({ writeText });
    renderRow({
      onClipboardRead: vi.fn(async () => ({ ok: true as const, text: 'from desktop host' })),
    });

    const pullBtn = container.querySelector(
      '[data-enso="screen-clipboard-pull"]'
    ) as HTMLButtonElement;
    await act(async () => {
      pullBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(writeText).toHaveBeenCalledWith('from desktop host');
    const preview = container.querySelector('[data-enso="screen-clipboard-preview"]');
    expect(preview).not.toBeNull();
    expect(preview?.textContent).toContain('Copied to local clipboard');
    expect(
      container.querySelector('[data-enso="screen-clipboard-preview-text"]')?.textContent
    ).toBe('from desktop host');
    expect(container.querySelector('[data-enso="screen-clipboard-preview-copy"]')).toBeNull();

    const dismissBtn = container.querySelector(
      '[data-enso="screen-clipboard-preview-dismiss"]'
    ) as HTMLButtonElement;
    act(() => dismissBtn.click());
    expect(container.querySelector('[data-enso="screen-clipboard-preview"]')).toBeNull();
  });

  it('shows copy fallback button when browser clipboard write is blocked on pull', async () => {
    const writeText = vi
      .fn<Clipboard['writeText']>()
      .mockRejectedValueOnce(new DOMException('Blocked', 'NotAllowedError'))
      .mockResolvedValueOnce(undefined);
    mockClipboard({ writeText });
    renderRow({
      onClipboardRead: vi.fn(async () => ({ ok: true as const, text: 'api-token-123' })),
    });

    const pullBtn = container.querySelector(
      '[data-enso="screen-clipboard-pull"]'
    ) as HTMLButtonElement;
    await act(async () => {
      pullBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    const preview = container.querySelector('[data-enso="screen-clipboard-preview"]');
    expect(preview?.textContent).toContain('Tap Copy to save on this device');
    const copyFallbackBtn = container.querySelector(
      '[data-enso="screen-clipboard-preview-copy"]'
    ) as HTMLButtonElement;
    expect(copyFallbackBtn).not.toBeNull();

    await act(async () => {
      copyFallbackBtn.click();
      await Promise.resolve();
    });

    expect(writeText).toHaveBeenCalledTimes(2);
    expect(preview?.textContent).toContain('Copied to local clipboard');
    expect(container.querySelector('[data-enso="screen-clipboard-preview-copy"]')).toBeNull();
  });

  it('shows error feedback when desktop clipboard read fails or is empty', async () => {
    renderRow({
      onClipboardRead: vi.fn(async () => ({ ok: false as const, error: 'Host denied clipboard' })),
    });

    const pullBtn = container.querySelector(
      '[data-enso="screen-clipboard-pull"]'
    ) as HTMLButtonElement;
    await act(async () => {
      pullBtn.click();
      await Promise.resolve();
    });
    expect(container.querySelector('[data-enso="screen-clipboard-status"]')?.textContent).toContain(
      'Host denied clipboard'
    );

    renderRow({
      onClipboardRead: vi.fn(async () => ({ ok: true as const, text: '' })),
    });
    const pullBtn2 = container.querySelector(
      '[data-enso="screen-clipboard-pull"]'
    ) as HTMLButtonElement;
    await act(async () => {
      pullBtn2.click();
      await Promise.resolve();
    });
    expect(container.querySelector('[data-enso="screen-clipboard-status"]')?.textContent).toContain(
      'Remote clipboard is empty'
    );
  });

  it('does not submit the paste draft when Enter confirms an IME candidate', async () => {
    mockClipboard(undefined);
    const { onClipboardPaste } = renderRow();
    await act(async () => {
      (
        container.querySelector('[data-enso="screen-clipboard-paste"]') as HTMLButtonElement
      ).click();
    });
    const input = container.querySelector(
      '[data-enso="screen-clipboard-fallback-input"]'
    ) as HTMLTextAreaElement;
    act(() => setTextareaValue(input, '你好'));
    await act(async () => {
      input.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true })
      );
      input.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', keyCode: 229, bubbles: true })
      );
    });
    expect(onClipboardPaste).not.toHaveBeenCalled();
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    expect(onClipboardPaste).toHaveBeenCalledWith('你好', true);
  });
});
