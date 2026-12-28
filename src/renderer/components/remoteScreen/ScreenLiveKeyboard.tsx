import {
  isTypedCharacter,
  type RemoteScreenInputCommand,
  type RemoteScreenModifier,
  type RemoteScreenModifierMapMode,
} from '@shared/computer/remoteScreen';
import { screenModifierCaps } from '@shared/computer/screenKeyLayout';
import {
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  CornerDownLeft,
  Delete,
  Keyboard,
  type LucideIcon,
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
import { ScreenModifierKey } from './ScreenComputerKeyboard';
import { detectLocalPlatform, remapKeyboardModifiers } from './screenModifierMap';
import { type NativeKeyEvent, subscribeNativeKey } from './screenNativeHost';
import type { StickyModifiers } from './stickyModifiers';

const SENTINEL = ' ';

const SPECIAL_KEY_MAP: Readonly<Record<string, string>> = {
  Escape: 'Escape',
  Tab: 'Tab',
  Backspace: 'Backspace',
  // 电脑端的 Delete 在 Mac 上是退格
  Delete: 'ForwardDelete',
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

function typedText(text: string): RemoteScreenInputCommand {
  return isTypedCharacter(text) ? { kind: 'text', text, typed: true } : { kind: 'text', text };
}

function mapKeyDownToCommand(
  ev: KeyboardEvent,
  virtualModifiers: readonly RemoteScreenModifier[],
  allowPlainPrintable: boolean,
  modifierMap?: {
    mode: RemoteScreenModifierMapMode;
    localPlatform: 'darwin' | 'win32' | 'other';
    remotePlatform: string;
  }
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
  const rawMods = altGraph ? [...virtualModifiers] : collectModifiers(ev, virtualModifiers);
  const mappedKey = special ?? chordKey(key, ev.code);
  const mods = modifierMap ? remapKeyboardModifiers(rawMods, mappedKey, modifierMap) : rawMods;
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
        command: typedText(key),
        consumeVirtualModifiers: virtualModifiers.length > 0,
      };
    }
  }

  return null;
}

/** 将原生外壳拦截的物理键盘事件（Escape、F1-F12、组合键等）映射为远端输入指令 */
export function mapNativeKeyToCommand(
  ev: NativeKeyEvent,
  virtualModifiers: readonly RemoteScreenModifier[],
  modifierMap?: {
    mode: RemoteScreenModifierMapMode;
    localPlatform: 'darwin' | 'win32' | 'other';
    remotePlatform: string;
  }
): { command: RemoteScreenInputCommand; consumeVirtualModifiers: boolean } | null {
  if (ev.type !== 'down') return null;
  const key = ev.key;
  const code = ev.code;
  if (
    key === 'Process' ||
    key === 'Meta' ||
    key === 'Control' ||
    key === 'Alt' ||
    key === 'Shift' ||
    key === 'CapsLock'
  ) {
    return null;
  }

  const special = SPECIAL_KEY_MAP[key] ?? SPECIAL_KEY_MAP[code];
  const rawMods = collectModifiers(
    { metaKey: ev.meta, ctrlKey: ev.ctrl, altKey: ev.alt, shiftKey: ev.shift },
    virtualModifiers
  );

  if (special) {
    const mods = modifierMap ? remapKeyboardModifiers(rawMods, special, modifierMap) : rawMods;
    return {
      command: {
        kind: 'key',
        key: special,
        ...(mods.length > 0 ? { modifiers: mods } : {}),
      },
      consumeVirtualModifiers: virtualModifiers.length > 0,
    };
  }

  const resolvedKey = key === 'Unidentified' || !key ? (code === 'Space' ? ' ' : '') : key;
  const baseKey = chordKey(resolvedKey, code);
  const mods = modifierMap ? remapKeyboardModifiers(rawMods, baseKey, modifierMap) : rawMods;
  const hasChordModifier = mods.some((m) => m === 'cmd' || m === 'ctrl' || m === 'alt');

  if (hasChordModifier && baseKey && baseKey !== 'unidentified') {
    return {
      command: { kind: 'key', key: baseKey, modifiers: mods },
      consumeVirtualModifiers: virtualModifiers.length > 0,
    };
  }

  if (resolvedKey.length === 1) {
    return {
      command: typedText(resolvedKey),
      consumeVirtualModifiers: virtualModifiers.length > 0,
    };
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
  modifierMapMode?: RemoteScreenModifierMapMode;
  remotePlatform?: string;
  onClearModifiers: () => void;
  onSendInput: (command: RemoteScreenInputCommand) => void;
}) {
  const {
    enabled,
    modifiers,
    modifierMapMode = 'smart',
    remotePlatform = '',
    onClearModifiers,
    onSendInput,
  } = options;
  const modifiersRef = useRef(modifiers);
  modifiersRef.current = modifiers;
  const modifierMapModeRef = useRef(modifierMapMode);
  modifierMapModeRef.current = modifierMapMode;
  const remotePlatformRef = useRef(remotePlatform);
  remotePlatformRef.current = remotePlatform;
  const localPlatformRef = useRef(detectLocalPlatform());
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
      const mapped = mapKeyDownToCommand(
        ev,
        modifiersRef.current,
        true,
        remotePlatformRef.current
          ? {
              mode: modifierMapModeRef.current,
              localPlatform: localPlatformRef.current,
              remotePlatform: remotePlatformRef.current,
            }
          : undefined
      );
      if (!mapped) return;
      ev.preventDefault();
      // 已转发给桌面的按键不能再触发底下应用自己的快捷键（新会话、关标签……）
      ev.stopImmediatePropagation();
      sendRef.current(mapped.command);
      if (mapped.consumeVirtualModifiers) clearRef.current();
    };
    window.addEventListener('keydown', handleKeyDown, true);
    const offNativeKey = subscribeNativeKey((ev) => {
      if (isEditableElement(document.activeElement)) return;
      const mapped = mapNativeKeyToCommand(
        ev,
        modifiersRef.current,
        remotePlatformRef.current
          ? {
              mode: modifierMapModeRef.current,
              localPlatform: localPlatformRef.current,
              remotePlatform: remotePlatformRef.current,
            }
          : undefined
      );
      if (!mapped) return;
      sendRef.current(mapped.command);
      if (mapped.consumeVirtualModifiers) clearRef.current();
    });
    return () => {
      window.removeEventListener('keydown', handleKeyDown, true);
      offNativeKey();
    };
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

const ARROW_KEYS: ReadonlyArray<{ key: string; icon: LucideIcon }> = [
  { key: 'ArrowLeft', icon: ArrowLeft },
  { key: 'ArrowUp', icon: ArrowUp },
  { key: 'ArrowDown', icon: ArrowDown },
  { key: 'ArrowRight', icon: ArrowRight },
];

export interface ScreenAccessoryKeysProps {
  platform: string;
  sticky: StickyModifiers;
  onSendSpecialKey: (key: string) => void;
  compact?: boolean;
  /** 电脑键盘上已经有别的键，只补方向键（手机上它们藏在 Fn 里） */
  arrowsOnly?: boolean;
}

/** 手机/平板输入法上没有的键：Esc、Tab、修饰键、方向键；删除与回车留出防误触间距 */
export function ScreenAccessoryKeys({
  platform,
  sticky,
  onSendSpecialKey,
  compact,
  arrowsOnly,
}: ScreenAccessoryKeysProps) {
  const keyClass = cn(
    'flex shrink-0 touch-manipulation items-center justify-center rounded bg-white/10 text-white/85 hover:bg-white/20',
    compact
      ? 'h-[40px] min-w-[40px] rounded-lg'
      : 'h-8 min-w-8 [@media(pointer:coarse)]:h-10 [@media(pointer:coarse)]:min-w-10 [@media(pointer:coarse)]:rounded-lg'
  );
  const iconClass = compact
    ? 'h-4 w-4'
    : 'h-3.5 w-3.5 [@media(pointer:coarse)]:h-4 [@media(pointer:coarse)]:w-4';
  const textKeys = [
    { key: 'Escape', label: 'Esc' },
    { key: 'Tab', label: 'Tab' },
  ];
  return (
    <>
      {!arrowsOnly && (
        <>
          {textKeys.map(({ key, label }) => (
            <button
              key={key}
              type="button"
              data-enso={`screen-accessory-${key}`}
              onMouseDown={(ev) => ev.preventDefault()}
              onClick={() => onSendSpecialKey(key)}
              className={cn(keyClass, 'px-2.5 text-xs font-medium text-white/90')}
            >
              {label}
            </button>
          ))}
          {screenModifierCaps(platform).map((cap) => (
            <ScreenModifierKey
              key={cap.modifier}
              modifier={cap.modifier}
              label={cap.label}
              symbol={cap.symbol}
              face="symbol"
              sticky={sticky}
              className={cn(
                'shrink-0',
                compact
                  ? 'h-[40px] w-[40px]'
                  : 'h-8 w-10 [@media(pointer:coarse)]:h-10 [@media(pointer:coarse)]:w-11'
              )}
            />
          ))}
          <div className="mx-0.5 h-4 w-px shrink-0 bg-white/15" aria-hidden="true" />
        </>
      )}
      {ARROW_KEYS.map(({ key, icon: Icon }) => (
        <button
          key={key}
          type="button"
          data-enso={`screen-accessory-${key}`}
          onMouseDown={(ev) => ev.preventDefault()}
          onClick={() => onSendSpecialKey(key)}
          className={keyClass}
          aria-label={key}
        >
          <Icon className={iconClass} />
        </button>
      ))}
      {!arrowsOnly && (
        <>
          <div className="mx-1 h-4 w-px shrink-0 bg-white/15" aria-hidden="true" />
          <button
            type="button"
            data-enso="screen-accessory-Backspace"
            onMouseDown={(ev) => ev.preventDefault()}
            onClick={() => onSendSpecialKey('Backspace')}
            className={cn(
              keyClass,
              compact
                ? 'min-w-[46px] px-2.5'
                : 'min-w-10 px-2.5 [@media(pointer:coarse)]:min-w-[46px]'
            )}
            aria-label="Backspace"
          >
            <Delete className={iconClass} />
          </button>
          <div
            data-enso="screen-accessory-enter-divider"
            className={cn(
              'h-4 w-px shrink-0 bg-white/15',
              compact ? 'mx-2' : 'mx-2.5 [@media(pointer:coarse)]:mx-3'
            )}
            aria-hidden="true"
          />
          <button
            type="button"
            data-enso="screen-accessory-Enter"
            onMouseDown={(ev) => ev.preventDefault()}
            onClick={() => onSendSpecialKey('Enter')}
            className={cn(
              keyClass,
              'border border-sky-400/25 bg-sky-500/20 text-sky-200 hover:bg-sky-500/30',
              compact
                ? 'min-w-[50px] px-3'
                : 'min-w-[44px] px-3 [@media(pointer:coarse)]:min-w-[52px]'
            )}
            aria-label="Enter"
          >
            <CornerDownLeft className={iconClass} />
          </button>
        </>
      )}
    </>
  );
}

export interface ScreenLiveKeyboardProps {
  platform: string;
  sticky: StickyModifiers;
  onSendInput: (command: RemoteScreenInputCommand) => void;
  onSendSpecialKey: (key: string) => void;
  /** 只留输入框：按键在辅助条里，提示浮在它上方，准备好了就不显示 */
  compact?: boolean;
  /** 宽屏/平板实时输入栏停靠在顶部还是底部 */
  position?: 'top' | 'bottom';
  /** 锁屏密码：逐键发送，不回显、不保留任何输入内容 */
  lockMode?: boolean;
}

export function ScreenLiveKeyboard({
  platform,
  sticky,
  onSendInput,
  onSendSpecialKey,
  compact,
  position = 'bottom',
  lockMode = false,
}: ScreenLiveKeyboardProps) {
  const { active: modifiers, consume: onClearModifiers } = sticky;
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
    (inserted: string, typed = false) => {
      if (!inserted) return;
      // 一次来好几个字的是自动填充，不是用户按的
      if (lockMode && [...inserted].length !== 1) return;
      const hasChordModifier = modifiers.some((m) => m === 'cmd' || m === 'ctrl' || m === 'alt');
      if (hasChordModifier && inserted.length === 1) {
        const key = inserted === ' ' ? 'space' : inserted.toLowerCase();
        onSendInput({ kind: 'key', key, modifiers: [...modifiers] });
        onClearModifiers();
        return;
      }
      onSendInput(typed && !lockMode ? typedText(inserted) : { kind: 'text', text: inserted });
      if (modifiers.length > 0) onClearModifiers();
    },
    [lockMode, modifiers, onClearModifiers, onSendInput]
  );

  const handleCompositionStart = useCallback(() => {
    composingRef.current = true;
    setComposingText('');
  }, []);

  const handleCompositionUpdate = useCallback(
    (ev: CompositionEvent<HTMLInputElement>) => {
      if (lockMode) {
        resetSentinel(ev.currentTarget);
        setComposingText('');
        return;
      }
      setComposingText(ev.data || stripSentinel(ev.currentTarget.value));
    },
    [lockMode, resetSentinel]
  );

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
        if (lockMode) {
          resetSentinel(ev.currentTarget);
          return;
        }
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
        // 粘贴、听写、更正替换各有自己的 inputType，只有逐字输入是 insertText
        emitInsertedText(inserted, (ev.nativeEvent as InputEvent).inputType === 'insertText');
      }
    },
    [emitInsertedText, lockMode, onSendSpecialKey, resetSentinel]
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

  const hint = lockMode
    ? t('Lock screen password goes straight to the computer')
    : composingText ||
      (focused
        ? t('Live typing active — keystrokes go straight to the remote computer')
        : t('Tap here to open keyboard for live typing'));
  const showHint = !compact || !focused || composingText !== '';

  return (
    <div
      data-enso="screen-keyboard-bar"
      data-position={compact ? undefined : position}
      onPointerDown={(ev) => ev.stopPropagation()}
      className={cn(
        compact
          ? 'absolute bottom-full left-1/2 mb-2 w-max max-w-[60%] -translate-x-1/2'
          : cn(
              'bg-neutral-950/95 px-2 py-1.5',
              position === 'top' ? 'border-b border-white/10' : 'border-t border-white/10'
            ),
        !showHint && 'pointer-events-none opacity-0'
      )}
    >
      {!compact && (
        <div className="flex items-center gap-1 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
          <ScreenAccessoryKeys
            platform={platform}
            sticky={sticky}
            onSendSpecialKey={onSendSpecialKey}
          />
        </div>
      )}

      {/* Tap-to-focus real-time input bridge pill */}
      <div
        className={cn(
          'relative flex items-center gap-2 border border-white/10',
          compact
            ? 'min-h-[40px] rounded-full bg-neutral-950/90 px-4 shadow-lg'
            : 'mt-1 rounded-md bg-white/5 px-2.5 py-1'
        )}
      >
        <Keyboard
          className={cn('h-3.5 w-3.5 shrink-0', focused ? 'text-sky-400' : 'text-white/45')}
        />
        {showHint && (
          <span
            data-enso="screen-live-hint"
            className={cn(
              'min-w-0 flex-1 truncate text-white/70',
              compact ? 'text-xs' : 'text-[11px]'
            )}
          >
            {hint}
          </span>
        )}
        <input
          ref={inputRef}
          // 密码框没有联想和组字，系统也不回显；安卓只有这样才会逐键上报
          type={lockMode ? 'password' : 'text'}
          data-enso="screen-live-input"
          defaultValue={SENTINEL}
          autoComplete="off"
          autoCorrect="off"
          autoCapitalize="off"
          spellCheck={false}
          enterKeyHint={lockMode ? 'go' : 'send'}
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
