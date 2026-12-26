import type { RemoteScreenInputCommand, RemoteScreenModifier } from './remoteScreen';

/** 手机上「电脑键盘」的一格；units 是占宽，同一布局里每行总宽相等 */
export type ScreenKeyCap =
  | {
      kind: 'key';
      /** 发给电脑的键名，macKey.ts / winKey.ts 都认得 */
      key: string;
      label: string;
      /** 按住 Shift 时的字符，印在键帽上方 */
      shifted?: string;
      units: number;
    }
  | {
      kind: 'modifier';
      modifier: RemoteScreenModifier;
      label: string;
      symbol?: string;
      units: number;
    }
  | { kind: 'caps'; label: string; units: number }
  | { kind: 'fn'; label: string; units: number }
  | { kind: 'gap'; units: number };

export interface ScreenKeyLayoutOptions {
  platform: string;
  /** 横屏或平板：一屏排下整块键盘，Fn 只换掉数字行 */
  wide: boolean;
  fn: boolean;
}

type ModifierCap = Extract<ScreenKeyCap, { kind: 'modifier' }>;

const MAC_MODIFIERS: ReadonlyArray<Omit<ModifierCap, 'units' | 'kind'>> = [
  { modifier: 'ctrl', label: 'ctrl', symbol: '⌃' },
  { modifier: 'alt', label: 'opt', symbol: '⌥' },
  { modifier: 'shift', label: 'shift', symbol: '⇧' },
  { modifier: 'cmd', label: 'cmd', symbol: '⌘' },
];
const PC_MODIFIERS: typeof MAC_MODIFIERS = [
  { modifier: 'ctrl', label: 'Ctrl' },
  { modifier: 'win', label: 'Win' },
  { modifier: 'alt', label: 'Alt' },
  { modifier: 'shift', label: 'Shift' },
];

export function screenModifierCaps(platform: string, units = 1): ModifierCap[] {
  return (platform === 'darwin' ? MAC_MODIFIERS : PC_MODIFIERS).map((cap) => ({
    kind: 'modifier',
    ...cap,
    units,
  }));
}

const SHIFTED: Readonly<Record<string, string>> = {
  '`': '~',
  '1': '!',
  '2': '@',
  '3': '#',
  '4': '$',
  '5': '%',
  '6': '^',
  '7': '&',
  '8': '*',
  '9': '(',
  '0': ')',
  '-': '_',
  '=': '+',
  '[': '{',
  ']': '}',
  '\\': '|',
  ';': ':',
  "'": '"',
  ',': '<',
  '.': '>',
  '/': '?',
};

/** 这条命令是在键盘上打出哪个字符；组合键、功能键和整段文字返回 null */
export function typedCharacter(command: RemoteScreenInputCommand): string | null {
  if (command.kind === 'text') return command.typed ? command.text : null;
  if (command.kind !== 'key' || command.modifiers?.some((item) => item !== 'shift')) return null;
  const key = command.key.toLowerCase();
  const shift = Boolean(command.modifiers?.length);
  if (key === 'space') return shift ? null : ' ';
  if (/^[a-z]$/.test(key)) return shift ? key.toUpperCase() : key;
  if (!SHIFTED[key]) return null;
  return shift ? SHIFTED[key] : key;
}

const LABELS: Readonly<Record<string, string>> = {
  Escape: 'Esc',
  ForwardDelete: 'Del',
  PageUp: 'PgUp',
  PageDown: 'PgDn',
  Insert: 'Ins',
  PrintScreen: 'PrtSc',
  ScrollLock: 'ScrLk',
  space: 'Space',
};

function key(name: string, units: number): ScreenKeyCap {
  return {
    kind: 'key',
    key: name,
    label: LABELS[name] ?? (name.length === 1 ? name.toUpperCase() : name),
    ...(SHIFTED[name] ? { shifted: SHIFTED[name] } : {}),
    units,
  };
}

const keys = (names: Iterable<string>, units: number) =>
  Array.from(names, (name) => key(name, units));

const functionKeys = (from: number, to: number, units: number) =>
  keys(
    Array.from({ length: to - from + 1 }, (_, i) => `F${from + i}`),
    units
  );

const gap = (units: number): ScreenKeyCap => ({ kind: 'gap', units });
const caps = (units: number): ScreenKeyCap => ({ kind: 'caps', label: 'Caps', units });
const fnKey = (units: number): ScreenKeyCap => ({ kind: 'fn', label: 'Fn', units });

function phoneRows(platform: string, fn: boolean): ScreenKeyCap[][] {
  const mac = platform === 'darwin';
  const bottom = [fnKey(3), ...screenModifierCaps(platform, 3), key('space', 9), key('Enter', 6)];
  if (!fn) {
    return [
      keys(['Escape', ..."`-=[]\\;'", 'Tab'], 3),
      keys('1234567890', 3),
      keys('qwertyuiop', 3),
      keys([...'asdfghjkl', 'Backspace'], 3),
      keys('zxcvbnm,./', 3),
      bottom,
    ];
  }
  return [
    functionKeys(1, 6, 5),
    functionKeys(7, 12, 5),
    [key('Escape', 6), key('Tab', 6), caps(6), key('Backspace', 6), key('ForwardDelete', 6)],
    mac
      ? [...keys(['Home', 'PageUp'], 7.5), gap(5), key('ArrowUp', 5), gap(5)]
      : keys(['Insert', 'Home', 'PageUp', 'PrintScreen', 'ArrowUp', 'ScrollLock'], 5),
    [
      ...(mac ? keys(['End', 'PageDown'], 7.5) : keys(['Pause', 'End', 'PageDown'], 5)),
      ...keys(['ArrowLeft', 'ArrowDown', 'ArrowRight'], 5),
    ],
    bottom,
  ];
}

function wideRows(platform: string, fn: boolean): ScreenKeyCap[][] {
  const modifiers = screenModifierCaps(platform, 1.5);
  const pcExtras = fn && platform !== 'darwin';
  return [
    [
      ...keys(['Escape', '`'], 1),
      ...(fn ? functionKeys(1, 12, 1) : keys('1234567890-=', 1)),
      key('Backspace', 2),
    ],
    [
      key('Tab', 1.5),
      ...keys('qwertyuiop', 1),
      ...keys(pcExtras ? ['PrintScreen', 'ScrollLock', 'Pause'] : '[]\\', 1),
      key(pcExtras ? 'Insert' : 'ForwardDelete', 1.5),
    ],
    [caps(1.75), ...keys("asdfghjkl;'", 1), key('Enter', 3.25)],
    [
      ...modifiers.filter((cap) => cap.modifier === 'shift').map((cap) => ({ ...cap, units: 2 })),
      ...keys([...'zxcvbnm,./', 'PageUp', 'Home', 'ArrowUp', 'End'], 1),
    ],
    [
      fnKey(1),
      ...modifiers.filter((cap) => cap.modifier !== 'shift'),
      key('space', 6.5),
      ...keys(['PageDown', 'ArrowLeft', 'ArrowDown', 'ArrowRight'], 1),
    ],
  ];
}

export function screenKeyRows({ platform, wide, fn }: ScreenKeyLayoutOptions): ScreenKeyCap[][] {
  return wide ? wideRows(platform, fn) : phoneRows(platform, fn);
}
