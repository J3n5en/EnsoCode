// @vitest-environment jsdom
import type {
  RemoteScreenEvent,
  RemoteScreenInputCommand,
  RemoteScreenSourceList,
} from '@shared/computer/remoteScreen';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/i18n', () => ({
  useI18n: () => ({ t: (key: string) => key, locale: 'en' }),
}));
vi.mock('@/components/ui/toast', () => ({ addToast: vi.fn() }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

import { ScreenLiveView } from './ScreenLiveView';

const SOURCES: RemoteScreenSourceList = {
  enabled: true,
  platform: 'darwin',
  permissionGranted: true,
  inputEnabled: true,
  displays: [
    {
      kind: 'display',
      id: 'display:1',
      name: 'Display 1',
      width: 1600,
      height: 900,
      x: 0,
      y: 0,
      scaleFactor: 2,
      primary: true,
    },
  ],
  windows: [],
};

type InputResult = { ok: boolean; error?: string };

describe('computer keyboard on the phone', () => {
  let container: HTMLDivElement;
  let root: Root;
  let inputs: RemoteScreenInputCommand[];
  let reply: () => Promise<InputResult>;
  let emitEvent: (event: RemoteScreenEvent) => void;
  let hidden: boolean;
  let platform: string;

  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
    inputs = [];
    reply = async () => ({ ok: true });
    hidden = false;
    platform = 'darwin';
    const ok = { ok: true };
    window.electronAPI = {
      env: { platform: 'darwin' },
      remoteScreen: {
        listSources: vi.fn(async () => ({ ...SOURCES, platform })),
        start: vi.fn(async () => ({
          ok: true,
          sessionId: 's1',
          sourceId: 'display:1',
          width: 1280,
          height: 720,
        })),
        stop: vi.fn(async () => ok),
        updateOptions: vi.fn(async () => ({ ok: true, width: 1280, height: 720 })),
        nudge: vi.fn(async () => ok),
        ack: vi.fn(),
        signal: vi.fn(async () => ok),
        input: vi.fn((_sid: string, command: RemoteScreenInputCommand) => {
          inputs.push(command);
          return reply();
        }),
        onFrame: vi.fn(() => () => {}),
        onEvent: vi.fn((cb: typeof emitEvent) => {
          emitEvent = cb;
          return () => {};
        }),
      },
    } as unknown as Window['electronAPI'];
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    vi.spyOn(window, 'innerWidth', 'get').mockReturnValue(440);
    vi.spyOn(window, 'innerHeight', 'get').mockReturnValue(956);
    vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden);
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(
      new DOMRect(0, 0, 440, 956)
    );
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const settle = (ms = 0) =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });

  const render = (minimized = false) =>
    act(() => {
      root.render(
        <ScreenLiveView
          minimized={minimized}
          onMinimize={() => {}}
          onExpand={() => {}}
          onClose={() => {}}
        />
      );
    });

  const find = (name: string) => container.querySelector<HTMLElement>(`[data-enso="${name}"]`);
  const get = (name: string) => {
    const el = find(name);
    if (!el) throw new Error(`missing ${name}`);
    return el;
  };
  const fire = (name: string, type: string, clientY = 800) =>
    act(() => {
      get(name).dispatchEvent(
        new MouseEvent(type, { clientX: 220, clientY, bubbles: true, detail: 1 })
      );
    });
  const down = (name: string) => fire(name, 'pointerdown');
  const up = (name: string) => {
    fire(name, 'pointerup');
    fire(name, 'click');
  };
  const tap = (name: string) => {
    down(name);
    up(name);
  };
  const click = (name: string) => act(() => get(name).click());
  const state = (modifier: string) => find(`screen-modifier-${modifier}`)?.dataset.state;

  async function open() {
    render();
    await settle();
    click('screen-keyboard-toggle');
    click('screen-keyboard-tab-computer');
    inputs.length = 0;
  }

  it('sends any key with any mix of modifiers, then lets go of them', async () => {
    await open();
    tap('screen-modifier-cmd');
    tap('screen-modifier-shift');
    tap('screen-key-4');
    tap('screen-modifier-ctrl');
    tap('screen-modifier-alt');
    tap('screen-key-fn');
    tap('screen-key-ArrowRight');
    tap('screen-key-F5');
    expect(inputs).toEqual([
      { kind: 'key', key: '4', modifiers: ['cmd', 'shift'] },
      { kind: 'key', key: 'ArrowRight', modifiers: ['ctrl', 'alt'] },
      { kind: 'key', key: 'F5' },
    ]);
  });

  it('locks a modifier on the second tap or a long press and frees it on the next tap', async () => {
    await open();
    tap('screen-modifier-cmd');
    expect(state('cmd')).toBe('once');
    tap('screen-modifier-cmd');
    expect(state('cmd')).toBe('locked');
    tap('screen-key-c');
    tap('screen-key-v');
    tap('screen-modifier-cmd');
    tap('screen-key-x');

    down('screen-modifier-alt');
    await settle(600);
    up('screen-modifier-alt');
    expect(state('alt')).toBe('locked');
    tap('screen-key-1');
    tap('screen-key-2');
    expect(inputs).toEqual([
      { kind: 'key', key: 'c', modifiers: ['cmd'] },
      { kind: 'key', key: 'v', modifiers: ['cmd'] },
      { kind: 'key', key: 'x' },
      { kind: 'key', key: '1', modifiers: ['alt'] },
      { kind: 'key', key: '2', modifiers: ['alt'] },
    ]);
  });

  it('works like a real keyboard when a modifier is held with another finger', async () => {
    await open();
    down('screen-modifier-cmd');
    tap('screen-key-c');
    await settle(600);
    tap('screen-key-v');
    up('screen-modifier-cmd');
    tap('screen-key-x');
    expect(inputs).toEqual([
      { kind: 'key', key: 'c', modifiers: ['cmd'] },
      { kind: 'key', key: 'v', modifiers: ['cmd'] },
      { kind: 'key', key: 'x' },
    ]);
  });

  it('repeats Backspace and arrows while held, never faster than the desktop answers', async () => {
    await open();
    down('screen-key-Backspace');
    expect(inputs).toHaveLength(1);
    await settle(1000);
    const held = inputs.length;
    expect(held).toBeGreaterThan(4);
    up('screen-key-Backspace');
    await settle(1000);
    expect(inputs).toHaveLength(held);

    inputs.length = 0;
    reply = () => new Promise(() => {});
    down('screen-key-Backspace');
    await settle(3000);
    expect(inputs).toHaveLength(1);
    up('screen-key-Backspace');
  });

  it('does not repeat letters or shortcuts such as Cmd+W', async () => {
    await open();
    tap('screen-modifier-cmd');
    down('screen-key-w');
    await settle(2000);
    up('screen-key-w');
    expect(inputs).toEqual([{ kind: 'key', key: 'w', modifiers: ['cmd'] }]);
  });

  it('stops repeating once the desktop refuses the key', async () => {
    await open();
    reply = async () => ({ ok: false, error: 'blocked' });
    down('screen-key-Backspace');
    await settle(2000);
    expect(inputs).toHaveLength(1);
  });

  const interruptions: Array<[string, () => void | Promise<void>]> = [
    [
      'the session drops',
      () => act(() => emitEvent({ kind: 'stopped', sessionId: 's1', reason: 'idle' })),
    ],
    [
      'the app goes to the background',
      () =>
        act(() => {
          hidden = true;
          document.dispatchEvent(new Event('visibilitychange'));
        }),
    ],
    ['the keyboard is closed', () => click('screen-keyboard-close')],
    ['the other keyboard tab is chosen', () => click('screen-keyboard-tab-ime')],
    ['the view is minimized', () => render(true)],
  ];
  for (const [name, interrupt] of interruptions) {
    it(`stops a held key and forgets locked modifiers when ${name}`, async () => {
      await open();
      tap('screen-modifier-cmd');
      tap('screen-modifier-cmd');
      expect(state('cmd')).toBe('locked');
      down('screen-key-Backspace');
      await settle(800);
      await interrupt();
      const sent = inputs.length;
      await settle(2000);
      expect(inputs).toHaveLength(sent);

      hidden = false;
      render();
      if (name === 'the session drops') {
        const reconnect = [...container.querySelectorAll('button')].find(
          (b) => b.textContent === 'Reconnect'
        );
        act(() => reconnect?.click());
        await settle();
      }
      if (!find('screen-keyboard-tab-computer')) click('screen-keyboard-toggle');
      if (!find('screen-computer-keyboard')) click('screen-keyboard-tab-computer');
      expect(state('cmd')).toBe('off');
      inputs.length = 0;
      tap('screen-key-q');
      expect(inputs).toEqual([{ kind: 'key', key: 'q' }]);
    });
  }

  it('keeps a locked modifier across a click on the picture', async () => {
    await open();
    tap('screen-modifier-cmd');
    tap('screen-modifier-cmd');
    fire('screen-stage', 'pointerdown', 478);
    fire('screen-stage', 'pointerup', 478);
    await settle(400);
    tap('screen-key-a');
    expect(inputs.map((c) => ('modifiers' in c ? c.modifiers : undefined))).toEqual([
      ['cmd'],
      ['cmd'],
    ]);
    expect(inputs.map((c) => c.kind)).toEqual(['tap', 'key']);
  });

  it('never clicks or drags the desktop from the keyboard area', async () => {
    await open();
    fire('screen-key-a', 'pointerdown');
    fire('screen-key-a', 'pointermove');
    fire('screen-key-a', 'pointerup');
    fire('screen-computer-keyboard', 'pointerdown');
    fire('screen-computer-keyboard', 'pointerup');
    await settle(600);
    expect(inputs).toEqual([{ kind: 'key', key: 'a' }]);
  });

  it('puts the phone keyboard away on the computer tab and brings it back on the other one', async () => {
    await open();
    expect(find('screen-live-input')).toBeNull();
    expect(document.activeElement?.tagName).not.toBe('INPUT');
    click('screen-keyboard-tab-ime');
    expect(document.activeElement).toBe(find('screen-live-input'));
    expect(find('screen-computer-keyboard')).toBeNull();
    const input = get('screen-live-input') as HTMLInputElement;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(
        input,
        ' 你好'
      );
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(inputs).toEqual([{ kind: 'text', text: '你好' }]);
  });

  it('capitalizes letters only while Caps is on, and leaves shortcuts alone', async () => {
    await open();
    tap('screen-key-fn');
    tap('screen-key-caps');
    tap('screen-key-fn');
    tap('screen-key-a');
    tap('screen-key-1');
    tap('screen-modifier-cmd');
    tap('screen-key-a');
    expect(inputs).toEqual([
      { kind: 'key', key: 'a', modifiers: ['shift'] },
      { kind: 'key', key: '1' },
      { kind: 'key', key: 'a', modifiers: ['cmd'] },
    ]);
  });

  it('stays open when the toolbars are collapsed', async () => {
    await open();
    click('screen-toolbars-hide');
    await settle(500);
    tap('screen-key-a');
    expect(inputs).toEqual([{ kind: 'key', key: 'a' }]);
  });

  it('shows the Windows key instead of Command for a Windows desktop', async () => {
    platform = 'win32';
    await open();
    expect(find('screen-modifier-cmd')).toBeNull();
    tap('screen-modifier-win');
    tap('screen-key-e');
    expect(inputs).toEqual([{ kind: 'key', key: 'e', modifiers: ['win'] }]);
  });
});
