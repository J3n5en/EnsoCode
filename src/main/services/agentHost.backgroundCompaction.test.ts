import { tmpdir } from 'node:os';
import { expect, it, vi } from 'vitest';

vi.mock('../../agent/index?modulePath', () => ({ default: '/tmp/agent.js' }));
const fork = vi.hoisted(() => ({
  posted: [] as unknown[],
  children: [] as Array<{ emit(event: string, ...args: unknown[]): void }>,
}));
const held = vi.hoisted(() => ({
  backgroundCompaction: { enabled: 'on', ratio: 2, extra: true } as unknown,
}));
vi.mock('electron', () => ({
  app: { getPath: () => tmpdir(), getAppPath: () => tmpdir(), isPackaged: false },
  utilityProcess: {
    fork: () => {
      const handlers = new Map<string, (...args: unknown[]) => void>();
      const child = {
        postMessage: (message: unknown) => fork.posted.push(message),
        once: (event: string, handler: (...args: unknown[]) => void) =>
          handlers.set(event, handler),
        on: (event: string, handler: (...args: unknown[]) => void) => handlers.set(event, handler),
        kill: () => {},
        emit: (event: string, ...args: unknown[]) => handlers.get(event)?.(...args),
      };
      fork.children.push(child);
      return child;
    },
  },
}));
vi.mock('../ipc/settings', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../ipc/settings')>()),
  readSettings: () => ({
    'enso-settings': { version: 1, state: { backgroundCompaction: held.backgroundCompaction } },
  }),
}));

import { pushBackgroundCompaction, startAgentWorker } from './agentHost';

function backgroundCommands() {
  return fork.posted.filter(
    (message) =>
      typeof message === 'object' &&
      message !== null &&
      (message as { type?: string }).type === 'set-background-compaction'
  );
}

it('worker 就绪时下发归一化后的后台压缩，设置再变时重推新值', () => {
  startAgentWorker({ eager: true });
  fork.children[0].emit('spawn');
  expect(backgroundCommands()).toEqual([
    {
      type: 'set-background-compaction',
      settings: { enabled: false, ratio: 0.65, claudeNative: false },
    },
  ]);

  held.backgroundCompaction = { enabled: true, ratio: 0.8, claudeNative: true };
  pushBackgroundCompaction();
  expect(backgroundCommands()).toEqual([
    {
      type: 'set-background-compaction',
      settings: { enabled: false, ratio: 0.65, claudeNative: false },
    },
    {
      type: 'set-background-compaction',
      settings: { enabled: true, ratio: 0.8, claudeNative: true },
    },
  ]);
});
