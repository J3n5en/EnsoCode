import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { REMINDERS_FILE } from '@shared/reminders';
import type { AgentCommand, AgentWorkerEvent, WorkerExitedEvent } from '@shared/types/agent';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const forkState = vi.hoisted(() => ({
  userData: '',
  children: [] as Array<{
    pid: number;
    killed: number;
    posted: unknown[];
    emit(event: string, ...args: unknown[]): void;
  }>,
}));

vi.mock('../../agent/index?modulePath', () => ({ default: '/tmp/agent.js' }));
vi.mock('electron', () => ({
  app: {
    getPath: () => forkState.userData,
    getAppPath: () => forkState.userData,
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
      const posted: unknown[] = [];
      const child = {
        pid: 200 + forkState.children.length,
        killed: 0,
        posted,
        postMessage: (message: unknown) => {
          posted.push(message);
        },
        once: (event: string, handler: (...args: unknown[]) => void) =>
          handlers.set(event, handler),
        on: (event: string, handler: (...args: unknown[]) => void) => handlers.set(event, handler),
        kill() {
          child.killed += 1;
        },
        emit: (event: string, ...args: unknown[]) => handlers.get(event)?.(...args),
      };
      forkState.children.push(child);
      return child;
    },
  },
}));
vi.mock('./processExit', () => ({ killAndWaitExit: vi.fn(async () => {}) }));

import {
  agentWorkerAlive,
  classifyChoice,
  completeText,
  ensureAgentWorker,
  isAgentWorkerReady,
  requestSnapshot,
  sendAgentCommand,
  setAgentEventListener,
  startAgentWorker,
  stopAgentWorker,
  WORKER_IDLE_EXIT_MS,
} from './agentHost';

const NOW = Date.UTC(2026, 11, 5, 4, 0, 0);
const identity = { sessionId: 'session-1', generation: '11111111-1111-4111-8111-111111111111' };
const spawnCommand: AgentCommand = {
  type: 'spawn-parent',
  identity,
  cwd: '/workspace',
  model: {
    api: 'openai-completions',
    baseUrl: 'https://example.test/v1',
    apiKey: 'fixture',
    modelId: 'm',
    settingsProviderId: 'p',
  },
};

function writeReminders(dueAts: number[]): void {
  const dir = path.join(forkState.userData, 'agent', 'sessions');
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    path.join(dir, REMINDERS_FILE),
    JSON.stringify({
      version: 1,
      reminders: dueAts.map((dueAt, index) => ({
        id: `r0000000${index}`,
        sessionId: `session-${index}`,
        dueAt,
        createdAt: NOW - 60_000,
        prompt: 'check CI',
        ifIdle: true,
        chain: 1,
      })),
      chains: {},
    })
  );
}

describe('agentHost on-demand startup and idle auto-exit', () => {
  const events: Array<AgentWorkerEvent | WorkerExitedEvent | { type: string }> = [];

  beforeEach(() => {
    forkState.userData = mkdtempSync(path.join(tmpdir(), 'enso-worker-lifecycle-'));
    forkState.children.length = 0;
    events.length = 0;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    vi.setSystemTime(NOW);
    setAgentEventListener((event) => events.push(event));
  });

  afterEach(() => {
    stopAgentWorker();
    vi.useRealTimers();
    vi.restoreAllMocks();
    rmSync(forkState.userData, { recursive: true, force: true });
  });

  it('defers forking at boot when there is no startup reason and emits empty snapshots without forking', () => {
    expect(requestSnapshot()).toEqual({ ok: true });
    expect(forkState.children).toHaveLength(0);

    startAgentWorker();
    expect(forkState.children).toHaveLength(0);
    expect(agentWorkerAlive()).toBe(false);
    expect(isAgentWorkerReady()).toBe(true);
    expect(events).toEqual([{ type: 'snapshot', sessions: [] }]);

    events.length = 0;
    expect(requestSnapshot('session-1')).toEqual({ ok: true });
    expect(forkState.children).toHaveLength(0);
    expect(events).toEqual([
      { type: 'snapshot', sessions: [], partial: true, sessionId: 'session-1' },
    ]);
  });

  it('forks immediately at boot when a cold-restart checkpoint is present', () => {
    startAgentWorker({ restartCheckpointFile: '/tmp/checkpoint.json' });
    expect(forkState.children).toHaveLength(1);
    expect(agentWorkerAlive()).toBe(true);
  });

  it('schedules reminder revive without eager fork for future reminders, and forks immediately for overdue reminders', async () => {
    writeReminders([NOW + 5 * 60_000]);
    startAgentWorker();
    expect(forkState.children).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(5 * 60_000 - 1);
    expect(forkState.children).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(forkState.children).toHaveLength(1);

    stopAgentWorker();
    forkState.children.length = 0;
    writeReminders([NOW - 1_000]);
    startAgentWorker();
    expect(forkState.children).toHaveLength(1);
  });

  it('forks on first real demand and applies config pushes + queued commands on spawn', async () => {
    startAgentWorker();
    expect(forkState.children).toHaveLength(0);

    expect(sendAgentCommand(spawnCommand)).toEqual({ ok: true });
    expect(forkState.children).toHaveLength(1);

    const child = forkState.children[0];
    child.emit('spawn');
    const types = child.posted.map((msg) => (msg as { type: string }).type);
    expect(types).toContain('set-proxy-env');
    expect(types).toContain('set-shell-limits');
    expect(types).toContain('set-model-directory');
    expect(types).toContain('spawn-parent');
    expect(types.indexOf('set-shell-limits')).toBeLessThan(types.indexOf('spawn-parent'));
  });

  it('lazily forks for completeText and classifyChoice when deferred', async () => {
    startAgentWorker();
    expect(forkState.children).toHaveLength(0);

    const textPromise = completeText({
      requestId: 'req-1',
      systemPrompt: 'sys',
      userText: 'hi',
      candidates: [spawnCommand.model],
      timeoutMs: 5_000,
    });
    expect(forkState.children).toHaveLength(1);
    const child = forkState.children[0];
    child.emit('spawn');
    expect(child.posted.some((m) => (m as { type: string }).type === 'complete-text')).toBe(true);
    child.emit('message', { type: 'text-completed', requestId: 'req-1', text: 'hello' });
    await expect(textPromise).resolves.toBe('hello');

    const seen: string[] = [];
    const streamed = completeText({
      requestId: 'req-2',
      systemPrompt: 'sys',
      userText: 'hi',
      candidates: [spawnCommand.model],
      timeoutMs: 5_000,
      onText: (text) => seen.push(text),
    });
    expect(child.posted.at(-1)).toMatchObject({ requestId: 'req-2', stream: true });
    expect(child.posted.at(-1)).not.toHaveProperty('onText');
    child.emit('message', { type: 'text-delta', requestId: 'req-2', text: 'he' });
    child.emit('message', { type: 'text-delta', requestId: 'someone-else', text: 'x' });
    child.emit('message', { type: 'text-completed', requestId: 'req-2', text: 'hello' });
    await expect(streamed).resolves.toBe('hello');
    expect(seen).toEqual(['he']);

    stopAgentWorker();
    forkState.children.length = 0;
    startAgentWorker();
    const classifyPromise = classifyChoice({
      classifier: {
        provider: 'p',
        modelId: 'm',
        baseUrl: 'https://example.test/v1',
        apiKey: 'fixture',
      },
      state: {},
      instructions: 'pick',
      criteria: { a: 'A' },
      timeoutMs: 5_000,
    });
    expect(forkState.children).toHaveLength(1);
    const child2 = forkState.children[0];
    child2.emit('spawn');
    const cmd = child2.posted.find((m) => (m as { type: string }).type === 'classify-choice') as {
      requestId: string;
    };
    expect(cmd).toBeDefined();
    child2.emit('message', {
      type: 'choice-classified',
      requestId: cmd.requestId,
      probabilities: { a: 0.9 },
    });
    await expect(classifyPromise).resolves.toEqual({ a: 0.9 });
  });

  it('auto-exits after 2 minutes of worker-idle without error or worker-exited, and respawns on next demand', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'info').mockImplementation(() => {});

    expect(ensureAgentWorker()).toBe(true);
    expect(forkState.children).toHaveLength(1);
    const first = forkState.children[0];
    first.emit('spawn');

    // Idle signal arms the 2-minute timer; busy signal cancels it
    first.emit('message', { type: 'worker-idle', idle: true });
    await vi.advanceTimersByTimeAsync(WORKER_IDLE_EXIT_MS - 1_000);
    expect(first.killed).toBe(0);
    first.emit('message', { type: 'worker-idle', idle: false });
    await vi.advanceTimersByTimeAsync(WORKER_IDLE_EXIT_MS);
    expect(first.killed).toBe(0);

    // Idle again for full 2 minutes -> cleanly stopped
    first.emit('message', { type: 'worker-idle', idle: true });
    await vi.advanceTimersByTimeAsync(WORKER_IDLE_EXIT_MS);
    expect(first.killed).toBe(1);
    expect(agentWorkerAlive()).toBe(false);

    // Exit of idle-stopped worker does not emit worker-exited or log error
    first.emit('exit', 15);
    expect(errorSpy).not.toHaveBeenCalled();
    expect(events.some((e) => e.type === 'worker-exited')).toBe(false);

    // Next real command lazily respawns a new worker
    expect(sendAgentCommand(spawnCommand)).toEqual({ ok: true });
    expect(forkState.children).toHaveLength(2);
    expect(agentWorkerAlive()).toBe(true);
  });
});
