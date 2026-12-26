import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  settings: { sleepPolicy: 'when-agent-running', preventDisplaySleep: false },
  /** 眼下还没释放的系统锁 */
  held: new Map<number, string>(),
  caffeinate: null as { preventDisplaySleep?: boolean } | null,
  nextId: 0,
}));

vi.mock('electron', () => ({
  app: { getVersion: () => 'test', getPath: () => '/tmp/enso-code-test' },
  powerMonitor: { on: vi.fn() },
  powerSaveBlocker: {
    start: (kind: string) => {
      mocks.nextId += 1;
      mocks.held.set(mocks.nextId, kind);
      return mocks.nextId;
    },
    stop: (id: number) => mocks.held.delete(id),
  },
}));
vi.mock('./macosSystemSleepAssertion', () => ({
  MacosSystemSleepAssertion: class {
    start(_reason: string, options: { preventDisplaySleep?: boolean }): void {
      mocks.caffeinate = options;
    }
    stop(): void {
      mocks.caffeinate = null;
    }
  },
}));
vi.mock('../ipc/settings', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../ipc/settings')>()),
  readTraySleepPolicy: () => mocks.settings.sleepPolicy,
  readTrayPreventDisplaySleep: () => mocks.settings.preventDisplaySleep,
}));

import { refreshPowerKeepAlive, setRemoteScreenAwake } from './pairHost';

const held = () => [...mocks.held.values()];

describe('display sleep during remote control', () => {
  beforeEach(() => {
    setRemoteScreenAwake(false);
    mocks.settings = { sleepPolicy: 'when-agent-running', preventDisplaySleep: false };
    refreshPowerKeepAlive();
  });

  it('keeps the display on during a session and lets go afterwards', () => {
    expect(held()).toEqual([]);
    setRemoteScreenAwake(true);
    refreshPowerKeepAlive();
    expect(held()).toEqual(['prevent-display-sleep']);
    expect(mocks.caffeinate).toEqual({ preventDisplaySleep: true });
    setRemoteScreenAwake(false);
    expect(held()).toEqual([]);
    expect(mocks.caffeinate).toBeNull();
  });

  it.each([
    [false, 'prevent-app-suspension'],
    [true, 'prevent-display-sleep'],
  ])('goes back to "never sleep" with display option %s', (preventDisplaySleep, kind) => {
    mocks.settings = { sleepPolicy: 'never', preventDisplaySleep };
    refreshPowerKeepAlive();
    setRemoteScreenAwake(true);
    expect(held()).toEqual(['prevent-display-sleep']);
    setRemoteScreenAwake(false);
    expect(held()).toEqual([kind]);
    expect(mocks.caffeinate).toEqual({ preventDisplaySleep });
  });
});
