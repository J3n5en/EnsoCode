import { afterEach, describe, expect, it, vi } from 'vitest';
import { createAppQuitDrain } from '../appQuitDrain';
import { pluginQuitDrainStep } from './quitDrain';

afterEach(() => {
  vi.useRealTimers();
});

function quitHarness(plugins: { hasRunningHosts: boolean; dispose(): Promise<void> } | null) {
  const drain = createAppQuitDrain([pluginQuitDrainStep(() => plugins, 3_000)]);
  let quits = 0;
  let prevented = 0;
  const willQuit = () =>
    drain.onWillQuit({ preventDefault: () => prevented++ }, () => {
      quits++;
    });
  return { willQuit, quits: () => quits, prevented: () => prevented };
}

describe('pluginQuitDrainStep', () => {
  it('holds the quit until running plugin hosts have shut down', async () => {
    let finish!: () => void;
    const app = quitHarness({
      hasRunningHosts: true,
      dispose: () => new Promise<void>((resolve) => (finish = resolve)),
    });

    app.willQuit();
    expect(app.prevented()).toBe(1);
    await Promise.resolve();
    expect(app.quits()).toBe(0);

    finish();
    await vi.waitFor(() => expect(app.quits()).toBe(1));
  });

  it('releases the quit after the limit when a plugin never finishes', async () => {
    vi.useFakeTimers();
    const app = quitHarness({ hasRunningHosts: true, dispose: () => new Promise<void>(() => {}) });

    app.willQuit();
    await vi.advanceTimersByTimeAsync(2_999);
    expect(app.quits()).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(app.quits()).toBe(1);
  });

  it('does not hold the quit when no plugin host is running', () => {
    const idle = quitHarness({
      hasRunningHosts: false,
      dispose: () => new Promise<void>(() => {}),
    });
    idle.willQuit();
    expect(idle.prevented()).toBe(0);

    const never = quitHarness(null);
    never.willQuit();
    expect(never.prevented()).toBe(0);
  });
});
