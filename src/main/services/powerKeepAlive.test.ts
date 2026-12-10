import type { SessionIdentity } from '@shared/builtinAgents';
import type { RendererAgentEvent, SessionSnapshot, SubagentInfo } from '@shared/types/agent';
import { describe, expect, it, vi } from 'vitest';
import {
  AgentPowerKeepAliveTracker,
  PowerKeepAliveService,
  type PowerKeepAliveSystemSleepAssertion,
  powerSaveBlockerKind,
} from './powerKeepAlive';

function createFakeBlocker() {
  let nextId = 1;
  const start = vi.fn(() => nextId++);
  const stop = vi.fn();
  return { start, stop };
}

function createFakeAssertion() {
  return {
    start: vi.fn<PowerKeepAliveSystemSleepAssertion['start']>(),
    stop: vi.fn<PowerKeepAliveSystemSleepAssertion['stop']>(),
    dispose: vi.fn<PowerKeepAliveSystemSleepAssertion['dispose']>(),
  };
}

const identity = (sessionId: string): SessionIdentity => ({
  sessionId,
  generation: '11111111-1111-4111-8111-111111111111',
});

const subagent = (id: string, status: SubagentInfo['status']): SubagentInfo => ({
  id,
  description: `subagent ${id}`,
  status,
  steps: 1,
  currentActivity: 'working',
  startedAt: 1,
});

const snapshot = (
  sessionId: string,
  status: SessionSnapshot['status'],
  subagents?: SubagentInfo[]
): SessionSnapshot =>
  ({
    identity: identity(sessionId),
    status,
    messages: [],
    commands: [],
    ...(subagents ? { subagents } : {}),
  }) as SessionSnapshot;

describe('PowerKeepAliveService', () => {
  it('空闲时不持锁；默认 hold 仅阻止系统空闲休眠（允许熄屏）', () => {
    const blocker = createFakeBlocker();
    const assertion = createFakeAssertion();
    const service = new PowerKeepAliveService({
      powerSaveBlocker: blocker,
      systemSleepAssertion: assertion,
    });

    expect(service.activeCount).toBe(0);
    expect(service.isHolding).toBe(false);
    expect(blocker.start).not.toHaveBeenCalled();
    expect(assertion.start).not.toHaveBeenCalled();

    const lease = service.hold({ reason: 'agent-turn:s1' });
    expect(service.activeCount).toBe(1);
    expect(service.isHolding).toBe(true);
    expect(blocker.start).toHaveBeenCalledTimes(1);
    expect(blocker.start).toHaveBeenCalledWith('prevent-app-suspension');
    expect(assertion.start).toHaveBeenCalledTimes(1);
    expect(assertion.start).toHaveBeenCalledWith('agent-turn:s1', { preventDisplaySleep: false });

    lease.release();
    expect(lease.released).toBe(true);
    expect(service.activeCount).toBe(0);
    expect(service.isHolding).toBe(false);
    expect(blocker.stop).toHaveBeenCalledTimes(1);
    expect(blocker.stop).toHaveBeenCalledWith(1);
    expect(assertion.stop).toHaveBeenCalledTimes(1);
  });

  it('引用计数：多个 lease 共享底层锁，最后一个释放才解锁，且 release 幂等', () => {
    const blocker = createFakeBlocker();
    const assertion = createFakeAssertion();
    const service = new PowerKeepAliveService({
      powerSaveBlocker: blocker,
      systemSleepAssertion: assertion,
    });

    const lease1 = service.hold({ reason: 'turn-1' });
    const lease2 = service.hold({ reason: 'turn-2' });

    expect(service.activeCount).toBe(2);
    expect(blocker.start).toHaveBeenCalledTimes(1);
    expect(assertion.start).toHaveBeenCalledTimes(1);

    // 重复释放 lease1 不应扣减 lease2 的计数
    lease1.release();
    lease1.release();
    lease1.release();

    expect(service.activeCount).toBe(1);
    expect(service.isHolding).toBe(true);
    expect(blocker.stop).not.toHaveBeenCalled();
    expect(assertion.stop).not.toHaveBeenCalled();

    lease2.release();
    lease2.release();

    expect(service.activeCount).toBe(0);
    expect(service.isHolding).toBe(false);
    expect(blocker.stop).toHaveBeenCalledTimes(1);
    expect(assertion.stop).toHaveBeenCalledTimes(1);
  });

  it('任一 lease 要求阻止息屏时升级模式，释放后降级回允许熄屏', () => {
    const blocker = createFakeBlocker();
    const assertion = createFakeAssertion();
    const service = new PowerKeepAliveService({
      powerSaveBlocker: blocker,
      systemSleepAssertion: assertion,
    });

    const idleLease = service.hold({ reason: 'agent-turn' });
    expect(blocker.start).toHaveBeenLastCalledWith(powerSaveBlockerKind(false));
    expect(assertion.start).toHaveBeenLastCalledWith('agent-turn', { preventDisplaySleep: false });

    const displayLease = service.hold({ reason: 'pair-display', preventDisplaySleep: true });
    expect(blocker.stop).toHaveBeenCalledWith(1);
    expect(blocker.start).toHaveBeenLastCalledWith(powerSaveBlockerKind(true));
    expect(assertion.start).toHaveBeenLastCalledWith('pair-display', { preventDisplaySleep: true });

    displayLease.release();
    expect(blocker.stop).toHaveBeenCalledWith(2);
    expect(blocker.start).toHaveBeenLastCalledWith(powerSaveBlockerKind(false));
    expect(assertion.start).toHaveBeenLastCalledWith('pair-display', {
      preventDisplaySleep: false,
    });

    idleLease.release();
    expect(blocker.stop).toHaveBeenCalledWith(3);
    expect(assertion.stop).toHaveBeenCalledTimes(1);
  });

  it('powerSaveBlocker 被系统拒绝时只告警一次，并在下次状态变化时自动重试', () => {
    let shouldFail = true;
    const blocker = {
      start: vi.fn(() => {
        if (shouldFail) throw new Error('assertion denied');
        return 42;
      }),
      stop: vi.fn(),
    };
    const assertion = createFakeAssertion();
    const logger = { warn: vi.fn() };
    const service = new PowerKeepAliveService({
      powerSaveBlocker: blocker,
      systemSleepAssertion: assertion,
      logger,
    });

    const lease1 = service.hold({ reason: 'turn-1' });
    expect(blocker.start).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    // macOS assertion 独立工作不受 blocker 失败阻断
    expect(assertion.start).toHaveBeenCalledTimes(1);

    // 再次状态变化时重试，仍失败但不重复刷告警
    const lease2 = service.hold({ reason: 'turn-2' });
    expect(blocker.start).toHaveBeenCalledTimes(2);
    expect(logger.warn).toHaveBeenCalledTimes(1);

    // 下次状态变化时系统恢复正常，自动重试并成功持锁
    shouldFail = false;
    lease2.release();
    expect(blocker.start).toHaveBeenCalledTimes(3);
    expect(logger.warn).toHaveBeenCalledTimes(1);

    lease1.release();
    expect(blocker.stop).toHaveBeenCalledWith(42);
  });

  it('systemSleepAssertion 抛出时单次告警并在下次状态变化重试', () => {
    let shouldFail = true;
    const blocker = createFakeBlocker();
    const assertion = createFakeAssertion();
    assertion.start.mockImplementation(() => {
      if (shouldFail) throw new Error('caffeinate denied');
    });
    const logger = { warn: vi.fn() };
    const service = new PowerKeepAliveService({
      powerSaveBlocker: blocker,
      systemSleepAssertion: assertion,
      logger,
    });

    const lease1 = service.hold({ reason: 'turn-1' });
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(blocker.start).toHaveBeenCalledTimes(1);

    const lease2 = service.hold({ reason: 'turn-2' });
    expect(assertion.start).toHaveBeenCalledTimes(2);
    expect(logger.warn).toHaveBeenCalledTimes(1);

    shouldFail = false;
    lease2.release();
    expect(assertion.start).toHaveBeenCalledTimes(3);
    expect(logger.warn).toHaveBeenCalledTimes(1);

    lease1.release();
    expect(assertion.stop).toHaveBeenCalledTimes(1);
  });

  it('dispose 会释放所有活跃租约，之后再 hold 返回已释放的空租约', () => {
    const blocker = createFakeBlocker();
    const assertion = createFakeAssertion();
    const service = new PowerKeepAliveService({
      powerSaveBlocker: blocker,
      systemSleepAssertion: assertion,
    });

    const lease = service.hold({ reason: 'turn-1' });
    service.dispose();

    expect(lease.released).toBe(true);
    expect(service.activeCount).toBe(0);
    expect(blocker.stop).toHaveBeenCalledTimes(1);
    expect(assertion.dispose).toHaveBeenCalledTimes(1);

    const afterDispose = service.hold({ reason: 'after' });
    expect(afterDispose.released).toBe(true);
    expect(blocker.start).toHaveBeenCalledTimes(1);
  });
});

describe('AgentPowerKeepAliveTracker', () => {
  it('跟踪运行态轮次与后台子代理，主轮次结束后只要子代理还在跑就继续持锁', () => {
    const blocker = createFakeBlocker();
    const assertion = createFakeAssertion();
    const service = new PowerKeepAliveService({
      powerSaveBlocker: blocker,
      systemSleepAssertion: assertion,
    });
    const tracker = new AgentPowerKeepAliveTracker(service);

    tracker.observe({ type: 'status', identity: identity('s1'), seq: 1, status: 'running' });
    // 同会话重复 running 不重复增加计数
    tracker.observe({ type: 'status', identity: identity('s1'), seq: 2, status: 'running' });
    expect(tracker.activeCount).toBe(1);
    expect(blocker.start).toHaveBeenCalledTimes(1);

    // 后台子代理启动
    tracker.observe({
      type: 'subagent-update',
      identity: identity('s1'),
      seq: 3,
      agent: subagent('sub-1', 'running'),
    });
    expect(tracker.activeCount).toBe(2);

    // 主会话轮次结束，子代理仍在运行 -> 保持持锁
    tracker.observe({ type: 'status', identity: identity('s1'), seq: 4, status: 'idle' });
    expect(tracker.activeCount).toBe(1);
    expect(blocker.stop).not.toHaveBeenCalled();

    // 子代理结束 -> 归零解锁
    tracker.observe({
      type: 'subagent-update',
      identity: identity('s1'),
      seq: 5,
      agent: subagent('sub-1', 'done'),
    });
    expect(tracker.activeCount).toBe(0);
    expect(blocker.stop).toHaveBeenCalledTimes(1);
    expect(assertion.stop).toHaveBeenCalledTimes(1);
  });

  it('全量 snapshot 重建活跃集时先加后减，不触发无谓解锁重锁；局部 snapshot 不影响其他会话', () => {
    const blocker = createFakeBlocker();
    const assertion = createFakeAssertion();
    const service = new PowerKeepAliveService({
      powerSaveBlocker: blocker,
      systemSleepAssertion: assertion,
    });
    const tracker = new AgentPowerKeepAliveTracker(service);

    tracker.observe({ type: 'status', identity: identity('s1'), seq: 1, status: 'running' });
    expect(blocker.start).toHaveBeenCalledTimes(1);

    // 全量 snapshot 切换为 s2 在跑 + s3 有后台子代理在跑
    tracker.observe({
      type: 'snapshot',
      sessions: [
        snapshot('s1', 'idle'),
        snapshot('s2', 'running'),
        snapshot('s3', 'idle', [subagent('sub-a', 'running'), subagent('sub-b', 'done')]),
      ],
    });
    expect(tracker.activeCount).toBe(2);
    expect(blocker.stop).not.toHaveBeenCalled();
    expect(blocker.start).toHaveBeenCalledTimes(1);

    // 局部 snapshot 仅更新 s2 为 idle，不影响 s3 的后台子代理
    tracker.observe({
      type: 'snapshot',
      partial: true,
      sessionId: 's2',
      sessions: [snapshot('s2', 'idle')],
    });
    expect(tracker.activeCount).toBe(1);
    expect(blocker.stop).not.toHaveBeenCalled();

    // worker-exited 释放全部
    tracker.observe({ type: 'worker-exited' });
    expect(tracker.activeCount).toBe(0);
    expect(blocker.stop).toHaveBeenCalledTimes(1);
  });

  it('会话结束事件同时释放该会话的轮次与子代理租约', () => {
    const blocker = createFakeBlocker();
    const assertion = createFakeAssertion();
    const service = new PowerKeepAliveService({
      powerSaveBlocker: blocker,
      systemSleepAssertion: assertion,
    });
    const tracker = new AgentPowerKeepAliveTracker(service);

    tracker.observe({ type: 'status', identity: identity('s1'), seq: 1, status: 'running' });
    tracker.observe({
      type: 'subagent-update',
      identity: identity('s1'),
      seq: 2,
      agent: subagent('sub-1', 'running'),
    });
    expect(tracker.activeCount).toBe(2);

    tracker.observe({
      type: 'parent-ended',
      identity: identity('s1'),
      seq: 3,
      reason: 'released',
    } as RendererAgentEvent);
    expect(tracker.activeCount).toBe(0);
    expect(blocker.stop).toHaveBeenCalledTimes(1);
  });
});
