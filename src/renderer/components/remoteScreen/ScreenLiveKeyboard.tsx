import type { RemoteScreenInputCommand, RemoteScreenModifier } from '@shared/computer/remoteScreen';
import {
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  CornerDownLeft,
  Delete,
  Keyboard,
} from 'lucide-react';
import {
  type ChangeEvent,
  type CompositionEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react';
import { useI18n } from '@/i18n';
import { cn } from '@/lib/utils';

const SENTINEL = ' ';

const MODIFIER_BUTTONS: ReadonlyArray<{ id: RemoteScreenModifier; label: string }> = [
  { id: 'cmd', label: 'Cmd' },
  { id: 'ctrl', label: 'Ctrl' },
  { id: 'alt', label: 'Alt' },
  { id: 'shift', label: 'Shift' },
];

const SPECIAL_KEY_MAP: Readonly<Record<string, string>> = {
  Escape: 'Escape',
  Tab: 'Tab',
  Backspace: 'Backspace',
  Delete: 'Delete',
  Enter: 'Enter',
  ArrowUp: 'ArrowUp',
  ArrowDown: 'ArrowDown',
  ArrowLeft: 'ArrowLeft',
  ArrowRight: 'ArrowRight',
  Home: 'Home',
  End: 'End',
  PageUp: 'PageUp',
  PageDown: 'PageDown',
  F1: 'F1',
  F2: 'F2',
  F3: 'F3',
  F4: 'F4',
  F5: 'F5',
  F6: 'F6',
  F7: 'F7',
  F8: 'F8',
  F9: 'F9',
  F10: 'F10',
  F11: 'F11',
  F12: 'F12',
};

/** 按住 Shift/Option 时 ev.key 是变形后的字符（{、$、å），组合键要还原成物理键 */
const CODE_BASE_KEYS: Readonly<Record<string, string>> = {
  Minus: '-',
  Equal: '=',
  BracketLeft: '[',
  BracketRight: ']',
  Backslash: '\\',
  Semicolon: ';',
  Quote: "'",
  Backquote: '`',
  Comma: ',',
  Period: '.',
  Slash: '/',
};

function chordKey(key: string, code: string): string {
  if (key === ' ') return 'space';
  const lower = key.toLowerCase();
  if (/^[a-z0-9]$/.test(lower)) return lower;
  return /^(?:Key|Digit)([A-Z0-9])$/.exec(code)?.[1].toLowerCase() ?? CODE_BASE_KEYS[code] ?? lower;
}

/** Safari 在 compositionend 之后才派发确认候选的按键，此时 isComposing 已是 false，只剩 keyCode 229 */
export function isImeKeyEvent(ev: Pick<KeyboardEvent, 'isComposing' | 'keyCode'>): boolean {
  return ev.isComposing || ev.keyCode === 229;
}

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.dataset.enso === 'screen-live-input') return false;
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable;
}

function collectModifiers(
  ev: Pick<KeyboardEvent, 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey'>,
  virtualModifiers: readonly RemoteScreenModifier[]
): RemoteScreenModifier[] {
  const mods: RemoteScreenModifier[] = [];
  const push = (mod: RemoteScreenModifier) => {
    if (!mods.includes(mod)) mods.push(mod);
  };
  for (const mod of virtualModifiers) push(mod);
  if (ev.metaKey) push('cmd');
  if (ev.ctrlKey) push('ctrl');
  if (ev.altKey) push('alt');
  if (ev.shiftKey) push('shift');
  return mods;
}

function mapKeyDownToCommand(
  ev: KeyboardEvent,
  virtualModifiers: readonly RemoteScreenModifier[],
  allowPlainPrintable: boolean
): { command: RemoteScreenInputCommand; consumeVirtualModifiers: boolean } | null {
  if (isImeKeyEvent(ev)) return null;
  const key = ev.key;
  if (
    !key ||
    key === 'Process' ||
    key === 'Unidentified' ||
    key === 'Meta' ||
    key === 'Control' ||
    key === 'Alt' ||
    key === 'Shift' ||
    key === 'CapsLock'
  ) {
    return null;
  }

  const special = SPECIAL_KEY_MAP[key];
  // AltGr 在 Windows 上报成 Ctrl+Alt，但它是在打字符（德语键盘的 @），不是组合键
  const altGraph = key.length === 1 && !ev.metaKey && ev.getModifierState('AltGraph');
  const mods = altGraph ? [...virtualModifiers] : collectModifiers(ev, virtualModifiers);
  const hasChordModifier = mods.some((m) => m === 'cmd' || m === 'ctrl' || m === 'alt');

  if (special) {
    return {
      command: {
        kind: 'key',
        key: special,
        ...(mods.length > 0 ? { modifiers: mods } : {}),
      },
      consumeVirtualModifiers: virtualModifiers.length > 0,
    };
  }

  if (key.length === 1) {
    if (hasChordModifier) {
      return {
        command: { kind: 'key', key: chordKey(key, ev.code), modifiers: mods },
        consumeVirtualModifiers: virtualModifiers.length > 0,
      };
    }
    if (allowPlainPrintable) {
      return {
        command: { kind: 'text', text: key },
        consumeVirtualModifiers: virtualModifiers.length > 0,
      };
    }
  }

  return null;
}

function stripSentinel(value: string): string {
  if (value.startsWith(SENTINEL)) return value.slice(SENTINEL.length);
  if (value.endsWith(SENTINEL)) return value.slice(0, -SENTINEL.length);
  return value;
}

/**
 * Forward physical keyboard events directly to the remote desktop while full-screen live.
 * Ignores events inside other text inputs (e.g. clipboard fallback) or active IME composition.
 */
export function usePhysicalRemoteKeyboard(options: {
  enabled: boolean;
  modifiers: readonly RemoteScreenModifier[];
  onClearModifiers: () => void;
  onSendInput: (command: RemoteScreenInputCommand) => void;
}) {
  const { enabled, modifiers, onClearModifiers, onSendInput } = options;
  const modifiersRef = useRef(modifiers);
  modifiersRef.current = modifiers;
  const clearRef = useRef(onClearModifiers);
  clearRef.current = onClearModifiers;
  const sendRef = useRef(onSendInput);
  sendRef.current = onSendInput;

  useEffect(() => {
    if (!enabled) return;
    const handleKeyDown = (ev: KeyboardEvent) => {
      if (isEditableElement(ev.target)) return;
      // When the live mobile sentinel input itself is focused, its own React handlers
      // handle printable keys + IME composition so we only handle global window events here.
      if (ev.target instanceof HTMLElement && ev.target.dataset.enso === 'screen-live-input') {
        return;
      }
      const mapped = mapKeyDownToCommand(ev, modifiersRef.current, true);
      if (!mapped) return;
      ev.preventDefault();
      // 已转发给桌面的按键不能再触发底下应用自己的快捷键（新会话、关标签……）
      ev.stopImmediatePropagation();
      sendRef.current(mapped.command);
      if (mapped.consumeVirtualModifiers) clearRef.current();
    };
    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [enabled]);
}

/** Measure mobile soft keyboard inset via VisualViewport so accessory bars stay above it. */
export function useSoftKeyboardInset(enabled: boolean): number {
  const [inset, setInset] = useState(0);

  useEffect(() => {
    if (!enabled || typeof window === 'undefined' || !window.visualViewport) {
      setInset(0);
      return;
    }
    const vp = window.visualViewport;
    const update = () => {
      const gap = Math.round(window.innerHeight - vp.height - vp.offsetTop);
      setInset(gap > 40 ? gap : 0);
    };
    update();
    vp.addEventListener('resize', update);
    vp.addEventListener('scroll', update);
    return () => {
      vp.removeEventListener('resize', update);
      vp.removeEventListener('scroll', update);
    };
  }, [enabled]);

  return inset;
}

export interface ScreenLiveKeyboardProps {
  modifiers: readonly RemoteScreenModifier[];
  onToggleModifier: (mod: RemoteScreenModifier) => void;
  onClearModifiers: () => void;
  onSendInput: (command: RemoteScreenInputCommand) => void;
  onSendSpecialKey: (key: string) => void;
}

export function ScreenLiveKeyboard({
  modifiers,
  onToggleModifier,
  onClearModifiers,
  onSendInput,
  onSendSpecialKey,
}: ScreenLiveKeyboardProps) {
  const { t } = useI18n();
  const inputRef = useRef<HTMLInputElement | null>(null);
  const composingRef = useRef(false);
  const [composingText, setComposingText] = useState('');
  const [focused, setFocused] = useState(false);

  const resetSentinel = useCallback((el: HTMLInputElement | null) => {
    if (!el) return;
    el.value = SENTINEL;
    try {
      el.setSelectionRange(SENTINEL.length, SENTINEL.length);
    } catch {}
  }, []);

  const focusLiveInput = useCallback(() => {
    const el = inputRef.current;
    if (!el) return;
    resetSentinel(el);
    el.focus({ preventScroll: true });
  }, [resetSentinel]);

  useEffect(() => {
    focusLiveInput();
  }, [focusLiveInput]);

  const emitInsertedText = useCallback(
    (inserted: string) => {
      if (!inserted) return;
      const hasChordModifier = modifiers.some((m) => m === 'cmd' || m === 'ctrl' || m === 'alt');
      if (hasChordModifier && inserted.length === 1) {
        const key = inserted === ' ' ? 'space' : inserted.toLowerCase();
        onSendInput({ kind: 'key', key, modifiers: [...modifiers] });
        onClearModifiers();
        return;
      }
      onSendInput({ kind: 'text', text: inserted });
      if (modifiers.length > 0) onClearModifiers();
    },
    [modifiers, onClearModifiers, onSendInput]
  );

  const handleCompositionStart = useCallback(() => {
    composingRef.current = true;
    setComposingText('');
  }, []);

  const handleCompositionUpdate = useCallback((ev: CompositionEvent<HTMLInputElement>) => {
    setComposingText(ev.data || stripSentinel(ev.currentTarget.value));
  }, []);

  const handleCompositionEnd = useCallback(
    (ev: CompositionEvent<HTMLInputElement>) => {
      composingRef.current = false;
      const committed = stripSentinel(ev.currentTarget.value) || ev.data;
      setComposingText('');
      resetSentinel(ev.currentTarget);
      if (committed) {
        emitInsertedText(committed);
      }
    },
    [emitInsertedText, resetSentinel]
  );

  const handleChange = useCallback(
    (ev: ChangeEvent<HTMLInputElement>) => {
      const value = ev.currentTarget.value;
      if (composingRef.current) {
        setComposingText(stripSentinel(value));
        return;
      }
      if (value.length === 0) {
        resetSentinel(ev.currentTarget);
        onSendSpecialKey('Backspace');
        return;
      }
      if (value === SENTINEL) return;
      const inserted = stripSentinel(value);
      resetSentinel(ev.currentTarget);
      if (inserted) {
        emitInsertedText(inserted);
      }
    },
    [emitInsertedText, onSendSpecialKey, resetSentinel]
  );

  const handleKeyDown = useCallback(
    (ev: ReactKeyboardEvent<HTMLInputElement>) => {
      if (composingRef.current || ev.nativeEvent.isComposing) return;
      // Let single printable chars without chord modifiers go through onChange so mobile
      // IME / autocorrect / swipe / dictation all flow through one unified path.
      const mapped = mapKeyDownToCommand(ev.nativeEvent, modifiers, false);
      if (!mapped) return;
      ev.preventDefault();
      ev.stopPropagation();
      resetSentinel(ev.currentTarget);
      onSendInput(mapped.command);
      if (mapped.consumeVirtualModifiers) onClearModifiers();
    },
    [modifiers, onClearModifiers, onSendInput, resetSentinel]
  );

  return (
    <div
      data-enso="screen-keyboard-bar"
      onPointerDown={(ev) => ev.stopPropagation()}
      className="border-t border-white/10 bg-neutral-950/95 px-2 py-1.5"
    >
      {/* Hidden/slim real-time soft keyboard sentinel input (no Send button needed) */}
      <div className="flex items-center gap-1 overflow-x-auto pb-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
        <button
          type="button"
          onMouseDown={(ev) => ev.preventDefault()}
          onClick={() => onSendSpecialKey('Escape')}
          className="h-7 shrink-0 rounded bg-white/10 px-2 text-xs font-medium text-white/90 hover:bg-white/20"
        >
          Esc
        </button>
        <button
          type="button"
          onMouseDown={(ev) => ev.preventDefault()}
          onClick={() => onSendSpecialKey('Tab')}
          className="h-7 shrink-0 rounded bg-white/10 px-2 text-xs font-medium text-white/90 hover:bg-white/20"
        >
          Tab
        </button>
        {MODIFIER_BUTTONS.map((mod) => {
          const active = modifiers.includes(mod.id);
          return (
            <button
              key={mod.id}
              type="button"
              onMouseDown={(ev) => ev.preventDefault()}
              onClick={() => onToggleModifier(mod.id)}
              className={cn(
                'h-7 shrink-0 rounded px-2 text-xs font-medium transition-colors',
                active ? 'bg-sky-500 text-white' : 'bg-white/10 text-white/85 hover:bg-white/20'
              )}
            >
              {mod.label}
            </button>
          );
        })}
        <div className="mx-0.5 h-4 w-px shrink-0 bg-white/15" aria-hidden="true" />
        <button
          type="button"
          onMouseDown={(ev) => ev.preventDefault()}
          onClick={() => onSendSpecialKey('ArrowLeft')}
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded bg-white/10 text-white/85 hover:bg-white/20"
          aria-label="ArrowLeft"
        >
          <ArrowLeft className="h-3.5 w-3.5" />
        </button>
        <button
          type="button"
          onMouseDown={(ev) => ev.preventDefault()}
          onClick={() => onSendSpecialKey('ArrowUp')}
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded bg-white/10 text-white/85 hover:bg-white/20"
          aria-label="ArrowUp"
        >
          <ArrowUp className="h-3.5 w-3.5" />
        </button>
        <button
          type="button"
          onMouseDown={(ev) => ev.preventDefault()}
          onClick={() => onSendSpecialKey('ArrowDown')}
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded bg-white/10 text-white/85 hover:bg-white/20"
          aria-label="ArrowDown"
        >
          <ArrowDown className="h-3.5 w-3.5" />
        </button>
        <button
          type="button"
          onMouseDown={(ev) => ev.preventDefault()}
          onClick={() => onSendSpecialKey('ArrowRight')}
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded bg-white/10 text-white/85 hover:bg-white/20"
          aria-label="ArrowRight"
        >
          <ArrowRight className="h-3.5 w-3.5" />
        </button>
        <button
          type="button"
          onMouseDown={(ev) => ev.preventDefault()}
          onClick={() => onSendSpecialKey('Backspace')}
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded bg-white/10 text-white/85 hover:bg-white/20"
          aria-label="Backspace"
        >
          <Delete className="h-3.5 w-3.5" />
        </button>
        <button
          type="button"
          onMouseDown={(ev) => ev.preventDefault()}
          onClick={() => onSendSpecialKey('Enter')}
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded bg-white/10 text-white/85 hover:bg-white/20"
          aria-label="Enter"
        >
          <CornerDownLeft className="h-3.5 w-3.5" />
        </button>
      </div>

      {/* Tap-to-focus real-time input bridge pill */}
      <div className="relative flex items-center gap-2 rounded-md border border-white/10 bg-white/5 px-2.5 py-1">
        <Keyboard
          className={cn('h-3.5 w-3.5 shrink-0', focused ? 'text-sky-400' : 'text-white/45')}
        />
        <span className="min-w-0 flex-1 truncate text-[11px] text-white/70">
          {composingText
            ? composingText
            : focused
              ? t('Live typing active — keystrokes go straight to desktop')
              : t('Tap here to open keyboard for live typing')}
        </span>
        <input
          ref={inputRef}
          type="text"
          data-enso="screen-live-input"
          defaultValue={SENTINEL}
          autoComplete="off"
          autoCorrect="off"
          autoCapitalize="off"
          spellCheck={false}
          enterKeyHint="send"
          aria-label={t('Live keyboard input')}
          onFocus={() => {
            setFocused(true);
            resetSentinel(inputRef.current);
          }}
          onBlur={() => setFocused(false)}
          onCompositionStart={handleCompositionStart}
          onCompositionUpdate={handleCompositionUpdate}
          onCompositionEnd={handleCompositionEnd}
          onChange={handleChange}
          onKeyDown={handleKeyDown}
          className="absolute inset-0 h-full w-full cursor-text opacity-0"
        />
      </div>
    </div>
  );
}
