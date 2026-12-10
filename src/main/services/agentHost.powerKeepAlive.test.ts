import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AgentWorkerEvent } from '@shared/types/agent';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  userData: '',
  nextBlockerId: 1,
  failBlockerStart: false,
  blockerStart: vi.fn(),
  blockerStop: vi.fn(),
  assertionStart: vi.fn(),
  assertionStop: vi.fn(),
  assertionDispose: vi.fn(),
  children: [] as Array<{
    pid: number;
    emit(event: string, ...args: unknown[]): void;
  }>,
}));

vi.mock('../../agent/index?modulePath', () => ({ default: '/tmp/agent.js' }));
vi.mock('electron', () => ({
  app: {
    getPath: () => state.userData,
    getAppPath: () => state.userData,
    isPackaged: false,
    getVersion: () => '0.0.0',
    on: () => {},
  },
  notification: { isSupported: () => false },
  clipboard: { writeText: () => {} },
  shell: { openExternal: () => Promise.resolve() },
  powerSaveBlocker: {
    start: (kind: 'prevent-app-suspension' | 'prevent-display-sleep') => {
      state.blockerStart(kind);
      if (state.failBlockerStart) throw new Error('system refused powerSaveBlocker');
      return state.nextBlockerId++;
    },
    stop: (id: number) => {
      state.blockerStop(id);
    },
  },
  utilityProcess: {
    fork: () => {
      const handlers = new Map<string, (...args: unknown[]) => void>();
      const child = {
        pid: 400 + state.children.length,
        postMessage: () => {},
        once: (event: string, handler: (...args: unknown[]) => void) =>
          handlers.set(event, handler),
        on: (event: string, handler: (...args: unknown[]) => void) => handlers.set(event, handler),
        kill: () => {},
        emit: (event: string, ...args: unknown[]) => handlers.get(event)?.(...args),
      };
      state.children.push(child);
      return child;
    },
  },
}));
vi.mock('./macosSystemSleepAssertion', () => ({
  MacosSystemSleepAssertion: class {
    start(reason: string, options?: { preventDisplaySleep?: boolean }): void {
      state.assertionStart(reason, options);
    }
    stop(reason: string): void {
      state.assertionStop(reason);
    }
    dispose(): void {
      state.assertionDispose();
    }
  },
}));
vi.mock('./processExit', () => ({ killAndWaitExit: vi.fn(async () => {}) }));

import {
  ensureAgentWorker,
  setAgentEventListener,
  startAgentWorker,
  stopAgentWorker,
} from './agentHost';

const identity = (sessionId: string) => ({
  sessionId,
  generation: '11111111-1111-4111-8111-111111111111',
});

describe('agentHost power keep-alive integration', () => {
  beforeEach(() => {
    state.userData = mkdtempSync(path.join(tmpdir(), 'ensocode-agent-power-'));
    state.children.length = 0;
    state.nextBlockerId = 1;
    state.failBlockerStart = false;
    state.blockerStart.mockClear();
    state.blockerStop.mockClear();
    state.assertionStart.mockClear();
    state.assertionStop.mockClear();
    state.assertionDispose.mockClear();
    setAgentEventListener(() => {});
  });

  afterEach(() => {
    stopAgentWorker();
    setAgentEventListener(() => {});
    vi.restoreAllMocks();
    rmSync(state.userData, { recursive: true, force: true });
  });

  it('本地运行态轮次与后台子代理活跃期间持锁（允许熄屏），全部结束后释放', () => {
    startAgentWorker();
    ensureAgentWorker();
    const child = state.children[0]!;
    child.emit('spawn');

    expect(state.blockerStart).not.toHaveBeenCalled();
    expect(state.assertionStart).not.toHaveBeenCalled();

    // 轮次开始 -> 持锁
    child.emit('message', {
      type: 'status',
      identity: identity('s1'),
      seq: 1,
      status: 'running',
    } satisfies AgentWorkerEvent);
    expect(state.blockerStart).toHaveBeenCalledTimes(1);
    expect(state.blockerStart).toHaveBeenCalledWith('prevent-app-suspension');
    expect(state.assertionStart).toHaveBeenCalledTimes(1);
    expect(state.assertionStart).toHaveBeenCalledWith('agent-turn:s1', {
      preventDisplaySleep: false,
    });

    // 后台子代理启动，主轮次随后回到 idle -> 仍持锁
    child.emit('message', {
      type: 'subagent-update',
      identity: identity('s1'),
      seq: 2,
      agent: {
        id: 'sub-1',
        description: 'background check',
        status: 'running',
        steps: 1,
        currentActivity: 'running',
        startedAt: 1,
      },
    } satisfies AgentWorkerEvent);
    child.emit('message', {
      type: 'status',
      identity: identity('s1'),
      seq: 3,
      status: 'idle',
    } satisfies AgentWorkerEvent);
    expect(state.blockerStop).not.toHaveBeenCalled();

    // 子代理结束 -> 解锁；重复结束保持幂等
    child.emit('message', {
      type: 'subagent-update',
      identity: identity('s1'),
      seq: 4,
      agent: {
        id: 'sub-1',
        description: 'background check',
        status: 'done',
        steps: 2,
        currentActivity: 'done',
        startedAt: 1,
      },
    } satisfies AgentWorkerEvent);
    child.emit('message', {
      type: 'subagent-update',
      identity: identity('s1'),
      seq: 5,
      agent: {
        id: 'sub-1',
        description: 'background check',
        status: 'done',
        steps: 2,
        currentActivity: 'done',
        startedAt: 1,
      },
    } satisfies AgentWorkerEvent);
    expect(state.blockerStop).toHaveBeenCalledTimes(1);
    expect(state.blockerStop).toHaveBeenCalledWith(1);
    expect(state.assertionStop).toHaveBeenCalledTimes(1);
  });

  it('worker 意外退出时释放持有的防休眠锁', () => {
    startAgentWorker();
    ensureAgentWorker();
    const child = state.children[0]!;
    child.emit('spawn');

    child.emit('message', {
      type: 'status',
      identity: identity('s1'),
      seq: 1,
      status: 'running',
    } satisfies AgentWorkerEvent);
    expect(state.blockerStart).toHaveBeenCalledTimes(1);

    child.emit('exit', 1);
    expect(state.blockerStop).toHaveBeenCalledTimes(1);
    expect(state.assertionStop).toHaveBeenCalledTimes(1);
  });

  it('系统拒绝 powerSaveBlocker 时单次告警并在下次状态变化重试成功', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    state.failBlockerStart = true;

    startAgentWorker();
    ensureAgentWorker();
    const child = state.children[0]!;
    child.emit('spawn');

    child.emit('message', {
      type: 'status',
      identity: identity('s1'),
      seq: 1,
      status: 'running',
    } satisfies AgentWorkerEvent);
    expect(state.blockerStart).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledTimes(1);

    // 第二会话启动触发重试：仍失败但不重复刷告警
    child.emit('message', {
      type: 'status',
      identity: identity('s2'),
      seq: 1,
      status: 'running',
    } satisfies AgentWorkerEvent);
    expect(state.blockerStart).toHaveBeenCalledTimes(2);
    expect(warnSpy).toHaveBeenCalledTimes(1);

    // 系统恢复后，下次状态变化重试成功
    state.failBlockerStart = false;
    child.emit('message', {
      type: 'status',
      identity: identity('s2'),
      seq: 2,
      status: 'idle',
    } satisfies AgentWorkerEvent);
    expect(state.blockerStart).toHaveBeenCalledTimes(3);
    expect(warnSpy).toHaveBeenCalledTimes(1);

    child.emit('message', {
      type: 'status',
      identity: identity('s1'),
      seq: 2,
      status: 'idle',
    } satisfies AgentWorkerEvent);
    expect(state.blockerStop).toHaveBeenCalledWith(1);
  });
});
