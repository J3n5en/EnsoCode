import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  systemPreferences: { isTrustedAccessibilityClient: () => true },
  desktopCapturer: {},
  screen: {},
  shell: {},
  clipboard: {},
}));
vi.mock('./axWorkerThread?modulePath', () => ({ default: '/tmp/ax-worker.js' }));

interface Source {
  id: string;
  /** 0-50 号键不按 / 按住 Shift 时打出的字符；输入法自己没有布局。\0 是死键 */
  layout?: [string, string];
}

const US: [string, string] = [
  "asdfghzxcv§bqweryt123465=97-80]ou[ip\rlj'k;\\,/nm.\t `",
  'ASDFGHZXCV±BQWERYT!@#$^%+(&_*)}OU{IP\rLJ"K:|<?NM>\t ~',
];
const FRENCH: [string, string] = [
  'qsdfghwxcv@bazeryt&é"\'§(-çè)!à$ou\0ip\rljùkm\0=;:n,?\t <',
  'QSDFGHWXCV#BAZERYT123465_97°80*OU\0IP\rLJ%KM£+./N\0?\t >',
];
const ABC: Source = { id: 'com.apple.keylayout.ABC', layout: US };
const PINYIN: Source = { id: 'com.tencent.inputmethod.wetype.pinyin' };
const AZERTY: Source = { id: 'com.apple.keylayout.French', layout: FRENCH };

interface Posted {
  code: number;
  down: boolean;
  flags: number;
  unicode?: string;
  /** 投递那一刻的系统输入源 */
  source: string;
}

const os = vi.hoisted(() => ({
  current: undefined as unknown,
  layout: undefined as unknown,
  posted: [] as unknown[],
}));

vi.mock('koffi', () => {
  const source = () => os.current as Source;
  const fns: Record<string, (...args: never[]) => unknown> = {
    TISCopyCurrentKeyboardInputSource: () => os.current,
    TISCopyCurrentKeyboardLayoutInputSource: () => (source().layout ? os.current : os.layout),
    TISCreateInputSourceList: () => [ABC, PINYIN],
    TISSelectInputSource: (next: Source) => {
      os.current = next;
      return 0;
    },
    TISGetInputSourceProperty: (item: Source, key: string) =>
      key === 'kTISPropertyInputSourceID'
        ? item.id
        : key === 'kTISPropertyUnicodeKeyLayoutData'
          ? (item.layout ?? null)
          : null,
    CFArrayGetCount: (list: unknown[]) => list.length,
    CFArrayGetValueAtIndex: (list: unknown[], index: number) => list[index],
    CFRetain: (ref: unknown) => ref,
    CFStringGetLength: (ref: string) => ref.length,
    CFStringGetCString: (ref: string, buf: Buffer) => buf.write(`${ref}\0`),
    CFDataGetBytePtr: (data: unknown) => data,
    UCKeyTranslate: (
      layout: [string, string],
      code: number,
      _action: number,
      state: number,
      _type: number,
      _options: number,
      dead: Buffer,
      _max: number,
      length: Buffer,
      chars: Buffer
    ) => {
      const char = layout[state & 2 ? 1 : 0][code] ?? '';
      if (char === '\0') dead.writeUInt32LE(1);
      else length.writeBigUInt64LE(BigInt(chars.write(char, 'utf16le') / 2));
      return 0;
    },
    CGEventCreateKeyboardEvent: (_source: unknown, code: number, down: boolean) => ({
      code,
      down,
      flags: 0,
    }),
    CGEventCreateMouseEvent: (_source: unknown, type: number, point: object) => ({
      type,
      ...point,
    }),
    CGEventSetFlags: (event: Posted, flags: number) => {
      event.flags = flags;
    },
    CGEventKeyboardSetUnicodeString: (event: Posted, _units: number, buf: Buffer) => {
      event.unicode = buf.toString('utf16le');
    },
    CGEventPost: (_tap: number, event: Posted) => {
      os.posted.push({ ...event, source: source().id });
    },
  };
  const api: Record<string, unknown> = {
    load: () => ({
      func: (name: string) => fns[name] ?? (() => 0),
      symbol: (name: string) => name,
    }),
    decode: (ref: unknown) => ref,
  };
  return {
    default: new Proxy(api, { get: (target, name) => target[name as string] ?? (() => 0) }),
  };
});

import { MacosDesktopBackend } from './macos';

const SHIFT = 0x0002_0000;
const TYPED = { delivery: 'foreground', verify: false, keepInputMethod: true } as const;
const TEXT = { delivery: 'foreground', verify: false } as const;

describe('Mac：人在手机上打的字交给电脑的输入法', () => {
  const desktop = new MacosDesktopBackend();
  const settle = async <T>(work: Promise<T>): Promise<T> => {
    await vi.advanceTimersByTimeAsync(5000);
    return work;
  };
  const type = (text: string) => settle(desktop.typeText('desktop', text, TYPED));
  const downs = () =>
    (os.posted as Posted[])
      .filter((event) => event.down)
      .map(({ code, flags, unicode, source }) => ({
        ...(unicode ? { text: unicode } : { code, shift: (flags & SHIFT) !== 0 }),
        source,
      }));

  beforeEach(() => {
    vi.useFakeTimers();
    os.current = PINYIN;
    os.layout = ABC;
    os.posted = [];
  });
  afterEach(async () => {
    await settle(desktop.endRun());
    vi.useRealTimers();
  });

  it('逐个打出的字母、大写、数字、符号、空格都是真实按键，输入法不被切走', async () => {
    for (const char of 'nN1! ') await type(char);
    const source = PINYIN.id;
    expect(downs()).toEqual([
      { code: 45, shift: false, source },
      { code: 45, shift: true, source },
      { code: 18, shift: false, source },
      { code: 18, shift: true, source },
      { code: 49, shift: false, source },
    ]);
  });

  it('组字时的回车、退格、方向键也不切走输入法', async () => {
    for (const key of ['Backspace', 'ArrowDown', 'Enter']) {
      await settle(
        desktop.keyChord('desktop', [key], { delivery: 'foreground', keepInputMethod: true })
      );
    }
    expect(downs()).toEqual(
      [51, 125, 36].map((code) => ({ code, shift: false, source: PINYIN.id }))
    );
  });

  it('整段文字仍在英文布局下按原文发送；接着打字时先切回输入法', async () => {
    await settle(desktop.typeText('desktop', '你好', TEXT));
    expect(downs()).toEqual([
      { text: '你', source: ABC.id },
      { text: '好', source: ABC.id },
    ]);
    os.posted = [];
    await type('n');
    expect(downs()).toEqual([{ code: 45, shift: false, source: PINYIN.id }]);
  });

  it('刚按的键还没被处理完，不会因为紧跟着的整段文字提前切走输入法', async () => {
    const typed = desktop.typeText('desktop', 'n', TYPED);
    await vi.advanceTimersByTimeAsync(0);
    await typed;
    const pasted = desktop.typeText('desktop', '你好', TEXT);
    await vi.advanceTimersByTimeAsync(100);
    expect((os.current as Source).id).toBe(PINYIN.id);
    await settle(pasted);
    expect(downs().at(-1)).toEqual({ text: '好', source: ABC.id });
  });

  it('法语布局按当前键位找键；死键和要 Option 的字符退回文字', async () => {
    os.current = AZERTY;
    await type('a');
    await type('1');
    expect(downs()).toEqual([
      { code: 12, shift: false, source: AZERTY.id },
      { code: 18, shift: true, source: AZERTY.id },
    ]);
    os.posted = [];
    await type('^');
    await type('~');
    expect(downs()).toEqual([
      { text: '^', source: ABC.id },
      { text: '~', source: ABC.id },
    ]);
  });

  it('不带 keepInputMethod 的调用（锁屏密码、模型打字）照旧先切到英文布局', async () => {
    await settle(desktop.typeText('desktop', 'aB', TEXT));
    await settle(desktop.keyChord('desktop', ['Enter'], { delivery: 'foreground' }));
    expect(downs()).toEqual([
      { code: 0, shift: false, source: ABC.id },
      { code: 11, shift: true, source: ABC.id },
      { code: 36, shift: false, source: ABC.id },
    ]);
  });
});

describe('Mac：按住左键拖动', () => {
  it('按着时发的是「拖动」而不是「移动」，应用才会边拖边选', async () => {
    vi.useFakeTimers();
    os.posted = [];
    const desktop = new MacosDesktopBackend();
    const [MOVED, DOWN, DRAGGED, UP] = [5, 1, 6, 2];
    for (const [step, x] of [
      ['press', 10],
      ['move', 20],
      ['move', 30],
      ['release', 30],
    ] as const) {
      const done = desktop.dragStep(step, x, 40);
      await vi.advanceTimersByTimeAsync(50);
      await done;
    }
    expect(os.posted).toMatchObject([
      { type: MOVED, x: 10, y: 40 },
      { type: DOWN, x: 10, y: 40 },
      { type: DRAGGED, x: 20, y: 40 },
      { type: DRAGGED, x: 30, y: 40 },
      { type: UP, x: 30, y: 40 },
    ]);
    vi.useRealTimers();
  });
});
