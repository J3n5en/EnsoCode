import { tmpdir } from 'node:os';
import type { AgentCommand } from '@shared/types/agent';
import { expect, it, vi } from 'vitest';

vi.mock('../../agent/index?modulePath', () => ({ default: '/tmp/agent.js' }));
const fork = vi.hoisted(() => ({
  posted: [] as Array<{ worker: number; message: unknown }>,
  envs: [] as Array<Record<string, string | undefined>>,
  children: [] as Array<{ emit(event: string, ...args: unknown[]): void; killed: number }>,
}));
vi.mock('electron', () => ({
  app: {
    getPath: () => tmpdir(),
    getAppPath: () => tmpdir(),
    isPackaged: false,
    getVersion: () => '0.0.0',
    on: () => {},
  },
  notification: { isSupported: () => false },
  clipboard: { writeText: () => {} },
  shell: { openExternal: () => Promise.resolve() },
  utilityProcess: {
    fork: (_path: string, _args: string[], options: { env: Record<string, string> }) => {
      const index = fork.children.length;
      const handlers = new Map<string, (...args: unknown[]) => void>();
      const child = {
        killed: 0,
        postMessage: (message: unknown) => fork.posted.push({ worker: index, message }),
        once: (event: string, handler: (...args: unknown[]) => void) =>
          handlers.set(event, handler),
        on: (event: string, handler: (...args: unknown[]) => void) => handlers.set(event, handler),
        kill() {
          child.killed++;
        },
        emit: (event: string, ...args: unknown[]) => handlers.get(event)?.(...args),
      };
      fork.envs.push(options.env);
      fork.children.push(child);
      return child;
    },
  },
}));
vi.mock('./processExit', () => ({
  killAndWaitExit: vi.fn(async (child: { kill(): void }) => child.kill()),
}));

import {
  releaseParentSessionIfIdle,
  requestGracefulWorkerRestart,
  sendAgentCommand,
  startAgentWorker,
} from './agentHost';

const identity = { sessionId: 'session-1', generation: '11111111-1111-4111-8111-111111111111' };
const spawn: AgentCommand = {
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
const checkpoint = {
  version: 1,
  pid: 100,
  writtenAt: 1,
  sessions: [
    {
      sessionId: identity.sessionId,
      generation: identity.generation,
      sessionFile: '/data/sessions/session-1.jsonl',
      seq: 12,
      nextStep: 'model-request',
      turnId: 'turn-1',
      lastCompletedToolCallId: 'call-1',
      messageCount: 3,
      toolsInFlight: [],
    },
  ],
};
const commandsTo = (worker: number) =>
  fork.posted
    .filter((entry) => entry.worker === worker)
    .map((entry) => entry.message as AgentCommand);

// 优雅换代时会话按断点在下一代重建（仍挂着 spawn 时定死的旧技能/工具）：
// 仅空闲释放不能因换代就报「已释放」，否则秘书侧丢掉待释放标记，新技能永远不生效
it('优雅换代：等待中的仅空闲释放不按 released=true 收口；换代窗口内的释放排给下一代，不当场报已释放', async () => {
  startAgentWorker({ eager: true });
  fork.children[0].emit('spawn');
  expect(sendAgentCommand(spawn)).toEqual({ ok: true });
  expect(requestGracefulWorkerRestart()).toBe('requested');

  // 旧 worker 收到但没回执就落断点退出
  const inFlight = releaseParentSessionIfIdle(identity);
  expect(commandsTo(0).at(-1)).toMatchObject({ type: 'release-parent', ifIdle: true });
  fork.children[0].emit('message', { type: 'graceful-restart-ready', checkpoint });

  // 断点已落、旧进程未退：命令只能排给下一代
  let windowResult: unknown = 'pending';
  void releaseParentSessionIfIdle(identity).then((value) => {
    windowResult = value;
  });
  await Promise.resolve();
  expect(windowResult).toBe('pending');

  fork.children[0].emit('exit', 0);
  expect(await inFlight).toMatchObject({ released: false });
  await Promise.resolve();
  expect(windowResult).toMatchObject({ released: false });

  fork.children[1].emit('spawn');
  const replayed = commandsTo(1).filter(
    (command) => command.type === 'spawn-parent' || command.type === 'release-parent'
  );
  expect(replayed.map((command) => command.type)).toEqual(['spawn-parent', 'release-parent']);
  expect(replayed[1]).toMatchObject({ identity, ifIdle: true });
});
