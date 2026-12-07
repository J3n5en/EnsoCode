import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { AGENT_WORKER_CRASH_FILE, AGENT_WORKER_EXIT_LOG } from '@shared/agentWorkerExit';
import { classifyWorkerExitLevel, parseStampedLog } from '@shared/appLog';
import { setAppLoggingEnabled } from '@shared/appLogFile';
import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('../../agent/index?modulePath', () => ({ default: '/tmp/agent.js' }));
const fork = vi.hoisted(() => ({
  userData: '',
  children: [] as Array<{ emit(event: string, ...args: unknown[]): void }>,
}));
vi.mock('electron', () => ({
  app: {
    getPath: () => fork.userData,
    getAppPath: () => fork.userData,
    isPackaged: false,
    getVersion: () => '0.0.0',
    on: () => {},
  },
  notification: { isSupported: () => false },
  clipboard: { writeText: () => {} },
  shell: { openExternal: () => Promise.resolve() },
  utilityProcess: {
    fork: () => {
      const handlers = new Map<string, (...args: unknown[]) => void>();
      const child = {
        pid: 100 + fork.children.length,
        postMessage: () => {},
        once: (event: string, handler: (...args: unknown[]) => void) =>
          handlers.set(event, handler),
        on: (event: string, handler: (...args: unknown[]) => void) => handlers.set(event, handler),
        kill() {},
        emit: (event: string, ...args: unknown[]) => handlers.get(event)?.(...args),
      };
      fork.children.push(child);
      return child;
    },
  },
}));
vi.mock('./processExit', () => ({ killAndWaitExit: vi.fn(async () => {}) }));

import { startAgentWorker, stopAgentWorker, stopAgentWorkerForQuit } from './agentHost';

fork.userData = mkdtempSync(path.join(tmpdir(), 'enso-exitlog-'));
mkdirSync(path.join(fork.userData, 'agent'));
setAppLoggingEnabled(true);
afterAll(() => rmSync(fork.userData, { recursive: true, force: true }));

let error: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  error = vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'info').mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  stopAgentWorker();
});

const exitEntries = () =>
  parseStampedLog(
    readFileSync(path.join(fork.userData, 'agent', AGENT_WORKER_EXIT_LOG), 'utf8'),
    'agent',
    classifyWorkerExitLevel
  ).filter((entry) => entry.message.startsWith('exit pid='));

it('worker code=0 退出不打 console.error，退出日志判 info', () => {
  startAgentWorker({ eager: true });
  fork.children.at(-1)?.emit('exit', 0);
  expect(error).not.toHaveBeenCalled();
  expect(exitEntries().at(-1)?.level).toBe('info');
});

it('worker 非 0 退出照旧打 console.error，退出日志判 error', () => {
  startAgentWorker({ eager: true });
  fork.children.at(-1)?.emit('exit', 1);
  expect(error.mock.calls.flat().join(' ')).toContain('worker exited');
  expect(exitEntries().at(-1)?.level).toBe('error');
});

it('退出应用 / 安装更新时终止 worker 的非 0 退出不算错误', async () => {
  startAgentWorker({ eager: true });
  const child = fork.children.at(-1);
  await stopAgentWorkerForQuit(1_000);
  child?.emit('exit', 15);
  expect(error).not.toHaveBeenCalled();
  expect(exitEntries().at(-1)?.level).toBe('info');
});

// worker-crash.json 只留一份且会被下次崩溃覆盖:应用日志关着还把栈丢掉,现场就彻底没了
it('应用日志关着时崩溃栈照样落盘,并出现在那一行里', () => {
  const dataDir = path.join(fork.userData, 'agent');
  rmSync(path.join(dataDir, AGENT_WORKER_EXIT_LOG), { force: true });
  setAppLoggingEnabled(false);
  try {
    startAgentWorker({ eager: true });
    const child = fork.children.at(-1);
    const pid = (child as unknown as { pid: number }).pid;
    writeFileSync(
      path.join(dataDir, AGENT_WORKER_CRASH_FILE),
      JSON.stringify({
        pid,
        at: Date.now(),
        origin: 'uncaughtException',
        message: 'RangeError: Invalid string length',
        stack: 'RangeError: Invalid string length\n    at Socket.<anonymous> (core.js:103:13)',
        rss: 909 * 1024 ** 2,
      })
    );
    child?.emit('spawn');
    child?.emit('exit', 1);
    const logged = readFileSync(path.join(dataDir, AGENT_WORKER_EXIT_LOG), 'utf8');
    expect(logged).toContain('RangeError: Invalid string length');
    expect(logged).toContain('at Socket.<anonymous> (core.js:103:13)');
    expect(error.mock.calls.flat().join(' ')).toContain('Socket.<anonymous>');
  } finally {
    setAppLoggingEnabled(true);
  }
});
