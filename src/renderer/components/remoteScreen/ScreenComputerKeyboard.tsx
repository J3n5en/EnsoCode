import type { RemoteScreenInputCommand, RemoteScreenModifier } from '@shared/computer/remoteScreen';
import { type ScreenKeyCap, screenKeyRows } from '@shared/computer/screenKeyLayout';
import {
  ArrowDown,
  ArrowDownToLine,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  ArrowUpToLine,
  ChevronDown,
  ChevronUp,
  CornerDownLeft,
  Delete,
  Keyboard,
  Languages,
  Lock,
  type LucideIcon,
} from 'lucide-react';
import {
  type ReactNode,
  type PointerEvent as ReactPointerEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react';
import { useI18n } from '@/i18n';
import { cn } from '@/lib/utils';
import type { StickyModifiers } from './stickyModifiers';

export type ScreenKeyboardMode = 'ime' | 'computer';

/** 电脑做完这个键时返回，false 表示没送到或被拒绝 */
export type SendScreenInput = (command: RemoteScreenInputCommand) => Promise<boolean>;

const REPEAT_DELAY_MS = 400;
const REPEAT_INTERVAL_MS = 60;

// 只有这些键按住连发：字母和 ⌘W 之类多按一会儿不该重复
const REPEATABLE = new Set([
  'Backspace',
  'ForwardDelete',
  'space',
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  'PageUp',
  'PageDown',
]);

const KEY_ICONS: Readonly<Record<string, LucideIcon>> = {
  ArrowUp,
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  Backspace: Delete,
  Enter: CornerDownLeft,
};

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const PLAIN_KEY = 'bg-white/15 text-white group-active:bg-white/35';
const SIDE_KEY = 'bg-white/[0.07] text-white/85 group-active:bg-white/25';
const LIT_KEY = 'bg-sky-500 text-white';

interface KeyButtonProps {
  name: string;
  label: string;
  className?: string;
  faceClassName: string;
  units?: number;
  state?: string;
  pressed?: boolean;
  onPress: () => void;
  onRelease?: () => void;
  children: ReactNode;
}

/** 按下即触发；按钮占满整格，键帽之间的缝也能点到 */
function KeyButton({
  name,
  label,
  className,
  faceClassName,
  units,
  state,
  pressed,
  onPress,
  onRelease,
  children,
}: KeyButtonProps) {
  return (
    <button
      type="button"
      data-enso={name}
      data-state={state}
      aria-label={label}
      aria-pressed={pressed}
      onPointerDown={(ev: ReactPointerEvent<HTMLButtonElement>) => {
        ev.stopPropagation();
        if (ev.button > 0) return;
        try {
          ev.currentTarget.setPointerCapture(ev.pointerId);
        } catch {}
        onPress();
      }}
      onPointerUp={onRelease}
      onPointerCancel={onRelease}
      onLostPointerCapture={onRelease}
      // 不抢焦点，输入法模式下软键盘不会被收掉
      onMouseDown={(ev) => ev.preventDefault()}
      onContextMenu={(ev) => ev.preventDefault()}
      onClick={(ev) => {
        // 读屏等辅助功能只派发 click（detail 为 0），手指点按已经在按下时处理过
        if (ev.detail !== 0) return;
        onPress();
        onRelease?.();
      }}
      style={units === undefined ? undefined : { flex: `${units} 1 0` }}
      className={cn('group h-full min-w-0 touch-none select-none', className)}
    >
      <span
        className={cn(
          'relative flex h-full w-full flex-col items-center justify-center overflow-hidden rounded-md leading-none',
          faceClassName
        )}
      >
        {children}
      </span>
    </button>
  );
}

export interface ScreenModifierKeyProps {
  modifier: RemoteScreenModifier;
  label: string;
  symbol?: string;
  units?: number;
  className?: string;
  /** stacked：符号在上名称在下；inline：并排；symbol：只有符号 */
  face: 'stacked' | 'inline' | 'symbol';
  sticky: StickyModifiers;
}

/** 选中是描边，锁定是实底加锁形图标 */
export function ScreenModifierKey({
  modifier,
  label,
  symbol,
  units,
  className,
  face,
  sticky,
}: ScreenModifierKeyProps) {
  const state = sticky.stateOf(modifier);
  return (
    <KeyButton
      name={`screen-modifier-${modifier}`}
      label={label}
      units={units}
      state={state}
      pressed={state !== 'off'}
      onPress={() => sticky.press(modifier)}
      onRelease={() => sticky.release(modifier)}
      className={className}
      faceClassName={
        state === 'locked'
          ? LIT_KEY
          : state === 'once'
            ? 'bg-sky-500/20 text-sky-200 ring-2 ring-sky-400 ring-inset'
            : SIDE_KEY
      }
    >
      <span className={cn('flex items-center', face === 'inline' ? 'gap-1.5' : 'flex-col gap-0.5')}>
        {symbol && <span className={face === 'symbol' ? 'text-sm' : 'text-base'}>{symbol}</span>}
        {!(symbol && face === 'symbol') && (
          <span className={symbol && face === 'stacked' ? 'text-[10px]' : 'text-xs font-medium'}>
            {label}
          </span>
        )}
      </span>
      {state === 'locked' && <Lock className="absolute top-0.5 right-0.5 h-2.5 w-2.5" />}
    </KeyButton>
  );
}

export interface ScreenKeyboardSwitchProps {
  mode: ScreenKeyboardMode;
  onModeChange: (mode: ScreenKeyboardMode) => void;
  /** 只留图标，和快捷键挤在一行 */
  compact?: boolean;
}

export function ScreenKeyboardSwitch({ mode, onModeChange, compact }: ScreenKeyboardSwitchProps) {
  const { t } = useI18n();
  const tabs = [
    { id: 'ime', label: t('Input method'), icon: Languages },
    { id: 'computer', label: t('Computer keyboard'), icon: Keyboard },
  ] as const;
  return (
    <div className={cn('flex shrink-0 rounded-lg bg-white/10', !compact && 'p-0.5')}>
      {tabs.map(({ id, label, icon: Icon }) => (
        <button
          key={id}
          type="button"
          data-enso={`screen-keyboard-tab-${id}`}
          aria-pressed={mode === id}
          aria-label={compact ? label : undefined}
          title={compact ? label : undefined}
          onMouseDown={(ev) => ev.preventDefault()}
          onClick={() => onModeChange(id)}
          className={cn(
            'touch-manipulation rounded-md text-xs font-medium whitespace-nowrap transition-colors',
            compact ? 'flex h-[40px] w-[40px] items-center justify-center' : 'h-7 px-3',
            mode === id ? 'bg-sky-500 text-white' : 'text-white/75 hover:text-white'
          )}
        >
          {compact ? <Icon className="h-4 w-4" /> : label}
        </button>
      ))}
    </div>
  );
}

export function ScreenKeyboardClose({
  onClose,
  compact,
  position = 'bottom',
}: {
  onClose: () => void;
  compact?: boolean;
  position?: 'top' | 'bottom';
}) {
  const { t } = useI18n();
  const Icon = position === 'top' ? ChevronUp : ChevronDown;
  return (
    <button
      type="button"
      data-enso="screen-keyboard-close"
      onMouseDown={(ev) => ev.preventDefault()}
      onClick={onClose}
      className={cn(
        'flex shrink-0 touch-manipulation items-center justify-center rounded-md bg-white/10 text-white/80 transition-colors hover:bg-white/15',
        compact ? 'h-[40px] w-[40px]' : 'h-8 w-8'
      )}
      aria-label={t('Close keyboard')}
      title={t('Close keyboard')}
    >
      <Icon className="h-4 w-4" />
    </button>
  );
}

export interface ScreenKeyboardTabsProps {
  mode: ScreenKeyboardMode;
  onModeChange: (mode: ScreenKeyboardMode) => void;
  onClose: () => void;
  position?: 'top' | 'bottom';
  onTogglePosition?: () => void;
  className?: string;
}

export function ScreenKeyboardTabs({
  mode,
  onModeChange,
  onClose,
  position = 'bottom',
  onTogglePosition,
  className,
}: ScreenKeyboardTabsProps) {
  const { t } = useI18n();
  const PositionIcon = position === 'top' ? ArrowDownToLine : ArrowUpToLine;
  const positionLabel = position === 'top' ? t('Move to bottom') : t('Move to top');
  return (
    <div
      data-enso="screen-keyboard-tabs"
      data-position={position}
      className={cn(
        'flex shrink-0 items-center justify-between gap-2 bg-neutral-950/95 px-2 py-1.5',
        position === 'top' ? 'border-b border-white/10' : 'border-t border-white/10',
        className
      )}
    >
      <ScreenKeyboardSwitch mode={mode} onModeChange={onModeChange} />
      <div className="flex shrink-0 items-center gap-1.5">
        {mode === 'ime' && onTogglePosition && (
          <button
            type="button"
            data-enso="screen-keyboard-position"
            onMouseDown={(ev) => ev.preventDefault()}
            onClick={onTogglePosition}
            className="flex h-8 shrink-0 touch-manipulation items-center gap-1 rounded-md bg-white/10 px-2 text-xs text-white/80 transition-colors hover:bg-white/15 hover:text-white"
            aria-label={positionLabel}
            title={positionLabel}
          >
            <PositionIcon className="h-3.5 w-3.5 shrink-0" />
            <span>{positionLabel}</span>
          </button>
        )}
        <ScreenKeyboardClose onClose={onClose} position={position} />
      </div>
    </div>
  );
}

export interface ScreenComputerKeyboardProps {
  platform: string;
  wide: boolean;
  rowHeight: number;
  sticky: StickyModifiers;
  onSendInput: SendScreenInput;
}

export function ScreenComputerKeyboard({
  platform,
  wide,
  rowHeight,
  sticky,
  onSendInput,
}: ScreenComputerKeyboardProps) {
  const { t } = useI18n();
  const [fn, setFn] = useState(false);
  // 只在手机上记大写：系统的大写锁定没法可靠地远程切换，断线后还会留在电脑上
  const [capsOn, setCapsOn] = useState(false);
  const heldRef = useRef<string | null>(null);

  const stopRepeat = useCallback(() => {
    heldRef.current = null;
  }, []);

  useEffect(() => {
    document.addEventListener('visibilitychange', stopRepeat);
    return () => {
      document.removeEventListener('visibilitychange', stopRepeat);
      stopRepeat();
    };
  }, [stopRepeat]);

  const repeat = async (key: string, command: RemoteScreenInputCommand, sent: Promise<boolean>) => {
    const token = `${key}:${performance.now()}`;
    heldRef.current = token;
    await sleep(REPEAT_DELAY_MS);
    // 等电脑处理完上一个再发，否则松手后还会接着删
    let last = sent;
    while ((await last) && heldRef.current === token) {
      last = onSendInput(command);
      await sleep(REPEAT_INTERVAL_MS);
    }
  };

  const press = (key: string) => {
    const shortcut = sticky.active.some((modifier) => modifier !== 'shift');
    const upper = capsOn && !shortcut && /^[a-z]$/.test(key);
    const modifiers: RemoteScreenModifier[] = upper ? ['shift'] : sticky.active;
    const command: RemoteScreenInputCommand = {
      kind: 'key',
      key,
      ...(modifiers.length > 0 ? { modifiers } : {}),
    };
    stopRepeat();
    const sent = onSendInput(command);
    sticky.consume();
    if (REPEATABLE.has(key)) void repeat(key, command, sent);
  };

  const renderCap = (cap: ScreenKeyCap, index: number) => {
    switch (cap.kind) {
      case 'gap':
        return <div key={`gap-${index}`} style={{ flex: `${cap.units} 1 0` }} />;
      case 'modifier':
        return (
          <ScreenModifierKey
            key={cap.modifier}
            modifier={cap.modifier}
            label={cap.label}
            symbol={cap.symbol}
            units={cap.units}
            className="p-0.5"
            face={wide ? 'inline' : 'stacked'}
            sticky={sticky}
          />
        );
      case 'fn':
      case 'caps': {
        const on = cap.kind === 'fn' ? fn : capsOn;
        const toggle = cap.kind === 'fn' ? setFn : setCapsOn;
        return (
          <KeyButton
            key={cap.kind}
            name={`screen-key-${cap.kind}`}
            label={cap.label}
            units={cap.units}
            pressed={on}
            onPress={() => toggle((v) => !v)}
            className="p-0.5"
            faceClassName={on ? LIT_KEY : SIDE_KEY}
          >
            <span className="text-xs font-medium">{cap.label}</span>
          </KeyButton>
        );
      }
      case 'key': {
        const Icon = KEY_ICONS[cap.key];
        const character = cap.key.length === 1;
        return (
          <KeyButton
            key={cap.key}
            name={`screen-key-${cap.key}`}
            label={cap.key === 'space' ? cap.label : cap.key}
            units={cap.units}
            onPress={() => press(cap.key)}
            onRelease={stopRepeat}
            className="p-0.5"
            faceClassName={character || cap.key === 'space' ? PLAIN_KEY : SIDE_KEY}
          >
            {cap.shifted && <span className="text-[10px] text-white/60">{cap.shifted}</span>}
            {Icon ? (
              <Icon className="h-4 w-4" />
            ) : (
              <span className={character ? 'text-base' : 'text-xs font-medium'}>{cap.label}</span>
            )}
          </KeyButton>
        );
      }
    }
  };

  return (
    <fieldset
      data-enso="screen-computer-keyboard"
      aria-label={t('Computer keyboard')}
      onPointerDown={(ev) => ev.stopPropagation()}
      className="m-0 min-w-0 touch-none border-0 bg-neutral-950/95 px-1 pt-0.5 pb-1.5"
    >
      {screenKeyRows({ platform, wide, fn }).map((row, y) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: 行按位置固定，切 Fn 时复用同一行
        <div key={y} className="flex" style={{ height: rowHeight }}>
          {row.map(renderCap)}
        </div>
      ))}
    </fieldset>
  );
}
