import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { IPC_CHANNELS } from '@shared/types/ipc';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  userData: '',
  enabled: false,
  failHost: false,
  hostCreates: 0,
  revives: [] as string[][],
  handlers: new Map<string, (event: { sender: { id: number } }, ...args: unknown[]) => unknown>(),
}));

vi.mock('@platform', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  const app = actual.app as { getPath?: (name: string) => string };
  return {
    ...actual,
    app: {
      ...app,
      getPath: (name: string) =>
        name === 'userData' ? state.userData : `/tmp/enso-secretary-boot/${name}`,
      once: () => {},
      on: () => {},
      getVersion: () => '0.0.0-test',
      getName: () => 'enso-code',
    },
    ipcMain: {
      ...(actual.ipcMain as object),
      handle: (
        channel: string,
        fn: (event: { sender: { id: number } }, ...args: unknown[]) => unknown
      ) => {
        state.handlers.set(channel, fn);
      },
    },
  };
});

vi.mock('../services/secretary/enabled', () => ({
  secretaryEnabled: () => state.enabled,
  secretaryContextGenerationsEnabled: () => false,
}));

vi.mock('../services/renderers', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/renderers')>();
  return { ...actual, isMainRenderer: () => true };
});

vi.mock('../services/secretary/driver', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/secretary/driver')>();
  return {
    ...actual,
    createDispatchDriver: (ports: Parameters<typeof actual.createDispatchDriver>[0]) => {
      const driver = actual.createDispatchDriver(ports);
      const revive = driver.reviveIdleGoals.bind(driver);
      driver.reviveIdleGoals = (ids: string[]) => {
        state.revives.push(ids);
        return revive(ids);
      };
      return driver;
    },
  };
});

vi.mock('../services/secretary/host', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/secretary/host')>();
  return {
    ...actual,
    createSecretaryHost: (...args: Parameters<typeof actual.createSecretaryHost>) => {
      state.hostCreates += 1;
      if (state.failHost) throw new Error('host failed');
      return actual.createSecretaryHost(...args);
    },
  };
});

async function boot() {
  vi.resetModules();
  const secretary = await import('./secretary');
  const plugins = await import('../services/extensionPlugins');
  secretary.registerSecretaryHandlers();
  return { secretary, pluginOwnerBindings: plugins.pluginOwnerBindings };
}

beforeEach(() => {
  state.userData = mkdtempSync(join(tmpdir(), 'secretary-boot-'));
  mkdirSync(join(state.userData, 'secretary'), { recursive: true });
  writeFileSync(
    join(state.userData, 'secretary', 'contact.json'),
    JSON.stringify({ githubLogins: ['Octocat'], externalConfirm: true })
  );
  state.enabled = false;
  state.failHost = false;
  state.hostCreates = 0;
  state.revives = [];
  state.handlers.clear();
});

describe('secretary boot when the feature flag is off', () => {
  it('still starts the driver, revive timer, trigger IPC and owner bindings, and skips secretary hosts', async () => {
    vi.useFakeTimers();
    try {
      const { secretary, pluginOwnerBindings } = await boot();
      expect(secretary.getDispatchDriver()).not.toBeNull();
      expect(state.handlers.has(IPC_CHANNELS.SECRETARY_TRIGGER_CREATE)).toBe(true);
      expect(state.hostCreates).toBe(0);

      await vi.advanceTimersByTimeAsync(60_000);
      expect(state.revives.length).toBeGreaterThan(0);

      await vi.waitFor(() => {
        expect(pluginOwnerBindings().githubLogins?.has('octocat')).toBe(true);
      });
      expect(pluginOwnerBindings().externalConfirm).toBe(true);
      expect(state.hostCreates).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  }, 60_000);

  it('retries a rejected heavy runtime instead of caching the failure', async () => {
    state.enabled = true;
    state.failHost = true;
    await boot();
    const list = state.handlers.get(IPC_CHANNELS.SECRETARY_LIST);
    expect(list).toBeTypeOf('function');
    const event = { sender: { id: 1 } };
    await expect(list?.(event)).rejects.toThrow('host failed');
    await expect(list?.(event)).rejects.toThrow('host failed');
    expect(state.hostCreates).toBe(2);
  }, 60_000);
});
