import {
  type PlatformPowerSaveBlocker,
  powerSaveBlocker as platformPowerSaveBlocker,
} from '@platform';
import type { AgentWorkerEvent, RendererAgentEvent } from '@shared/types/agent';
import { MacosSystemSleepAssertion } from './macosSystemSleepAssertion';

export type PowerSaveBlockerKind = 'prevent-app-suspension' | 'prevent-display-sleep';

export function powerSaveBlockerKind(preventDisplaySleep: boolean): PowerSaveBlockerKind {
  return preventDisplaySleep ? 'prevent-display-sleep' : 'prevent-app-suspension';
}

export interface PowerKeepAliveHoldOptions {
  reason?: string;
  /** 默认 false：阻止系统空闲休眠、允许熄屏；true 时同时阻止息屏。 */
  preventDisplaySleep?: boolean;
}

export interface PowerKeepAliveLease {
  /** 幂等释放本次持锁；重复调用无副作用。 */
  release(): void;
  readonly released: boolean;
}

export interface PowerKeepAliveSystemSleepAssertion {
  start(reason: string, options?: { preventDisplaySleep?: boolean }): void;
  stop(reason: string): void;
  dispose(): void;
}

export interface PowerKeepAliveServiceOptions {
  powerSaveBlocker?: Pick<PlatformPowerSaveBlocker, 'start' | 'stop'> | null;
  systemSleepAssertion?: PowerKeepAliveSystemSleepAssertion;
  logger?: Pick<Console, 'warn'>;
  defaultReason?: string;
}

interface ActiveLease {
  reason: string;
  preventDisplaySleep: boolean;
  released: boolean;
}

/**
 * 通用引用计数防休眠服务：
 * - 任意活跃 lease 存在时持锁（默认仅阻止系统空闲休眠、允许熄屏）；
 * - 全部释放后归零解锁，空闲时不持锁；
 * - 底层断言被系统拒绝时只告警一次，并在下次状态变化时自动重试。
 */
export class PowerKeepAliveService {
  private readonly blocker: Pick<PlatformPowerSaveBlocker, 'start' | 'stop'> | null;
  private readonly systemSleepAssertion: PowerKeepAliveSystemSleepAssertion;
  private readonly logger: Pick<Console, 'warn'>;
  private readonly defaultReason: string;
  private readonly leases = new Set<ActiveLease>();

  private blockerId: number | null = null;
  private blockerKind: PowerSaveBlockerKind | null = null;
  private assertionActive = false;
  private assertionPreventDisplaySleep = false;
  private blockerWarned = false;
  private assertionWarned = false;
  private disposed = false;

  constructor(options: PowerKeepAliveServiceOptions = {}) {
    this.logger = options.logger ?? console;
    this.defaultReason = options.defaultReason ?? 'power-keep-alive';
    this.blocker =
      options.powerSaveBlocker !== undefined
        ? options.powerSaveBlocker
        : (platformPowerSaveBlocker ?? null);
    this.systemSleepAssertion =
      options.systemSleepAssertion ?? new MacosSystemSleepAssertion({ logger: this.logger });
  }

  get activeCount(): number {
    return this.leases.size;
  }

  get isHolding(): boolean {
    return this.blockerId !== null || this.assertionActive;
  }

  hold(options: PowerKeepAliveHoldOptions = {}): PowerKeepAliveLease {
    if (this.disposed) {
      return {
        released: true,
        release() {},
      };
    }

    const record: ActiveLease = {
      reason: options.reason ?? this.defaultReason,
      preventDisplaySleep: options.preventDisplaySleep === true,
      released: false,
    };
    this.leases.add(record);
    this.sync(record.reason);

    return {
      get released() {
        return record.released;
      },
      release: () => {
        if (record.released) return;
        record.released = true;
        this.leases.delete(record);
        this.sync(record.reason);
      },
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const lease of this.leases) {
      lease.released = true;
    }
    this.leases.clear();
    this.stopBlocker();
    this.assertionActive = false;
    this.assertionPreventDisplaySleep = false;
    try {
      this.systemSleepAssertion.dispose();
    } catch (error) {
      this.warnAssertionOnce('[power-keepalive] failed to dispose system sleep assertion', error);
    }
  }

  private requiresPreventDisplaySleep(): boolean {
    for (const lease of this.leases) {
      if (lease.preventDisplaySleep) return true;
    }
    return false;
  }

  private sync(reason: string): void {
    if (this.leases.size === 0) {
      this.stopBlocker();
      this.stopAssertion(reason);
      return;
    }

    const preventDisplaySleep = this.requiresPreventDisplaySleep();
    const kind = powerSaveBlockerKind(preventDisplaySleep);
    this.syncBlocker(kind);
    this.syncAssertion(reason, preventDisplaySleep);
  }

  private syncBlocker(kind: PowerSaveBlockerKind): void {
    if (!this.blocker || typeof this.blocker.start !== 'function') {
      return;
    }

    if (this.blockerId !== null && this.blockerKind !== kind) {
      this.stopBlocker();
    }

    if (this.blockerId !== null) {
      return;
    }

    try {
      const id = this.blocker.start(kind);
      if (typeof id !== 'number' || !Number.isFinite(id) || id < 0) {
        this.warnBlockerOnce(
          '[power-keepalive] powerSaveBlocker refused sleep assertion',
          new Error(`invalid powerSaveBlocker id: ${String(id)}`)
        );
        return;
      }
      this.blockerId = id;
      this.blockerKind = kind;
      this.blockerWarned = false;
    } catch (error) {
      this.blockerId = null;
      this.blockerKind = null;
      this.warnBlockerOnce('[power-keepalive] failed to start powerSaveBlocker', error);
    }
  }

  private stopBlocker(): void {
    if (this.blockerId === null) {
      return;
    }
    const id = this.blockerId;
    this.blockerId = null;
    this.blockerKind = null;
    if (!this.blocker || typeof this.blocker.stop !== 'function') {
      return;
    }
    try {
      this.blocker.stop(id);
    } catch (error) {
      this.warnBlockerOnce('[power-keepalive] failed to stop powerSaveBlocker', error);
    }
  }

  private syncAssertion(reason: string, preventDisplaySleep: boolean): void {
    if (this.assertionActive && this.assertionPreventDisplaySleep === preventDisplaySleep) {
      return;
    }
    try {
      this.systemSleepAssertion.start(reason, { preventDisplaySleep });
      this.assertionActive = true;
      this.assertionPreventDisplaySleep = preventDisplaySleep;
      this.assertionWarned = false;
    } catch (error) {
      this.assertionActive = false;
      this.assertionPreventDisplaySleep = false;
      this.warnAssertionOnce('[power-keepalive] failed to start system sleep assertion', error);
    }
  }

  private stopAssertion(reason: string): void {
    if (!this.assertionActive) {
      return;
    }
    this.assertionActive = false;
    this.assertionPreventDisplaySleep = false;
    try {
      this.systemSleepAssertion.stop(reason);
    } catch (error) {
      this.warnAssertionOnce('[power-keepalive] failed to stop system sleep assertion', error);
    }
  }

  private warnBlockerOnce(message: string, error: unknown): void {
    if (this.blockerWarned) return;
    this.blockerWarned = true;
    this.logger.warn(message, { error });
  }

  private warnAssertionOnce(message: string, error: unknown): void {
    if (this.assertionWarned) return;
    this.assertionWarned = true;
    this.logger.warn(message, { error });
  }
}

export function createPowerKeepAliveService(
  options?: PowerKeepAliveServiceOptions
): PowerKeepAliveService {
  return new PowerKeepAliveService(options);
}

const turnKey = (sessionId: string): string => `turn:${sessionId}`;
const subagentPrefix = (sessionId: string): string => `subagent:${sessionId}:`;
const subagentKey = (sessionId: string, agentId: string): string =>
  `${subagentPrefix(sessionId)}${agentId}`;

/**
 * 消费本地 Agent 事件流，按活跃轮次与后台子代理维度持有/释放防休眠租约。
 */
export class AgentPowerKeepAliveTracker {
  private readonly leases = new Map<string, PowerKeepAliveLease>();

  constructor(private readonly service: PowerKeepAliveService) {}

  get activeCount(): number {
    return this.leases.size;
  }

  observe(event: AgentWorkerEvent | RendererAgentEvent): void {
    if (event.type === 'worker-exited') {
      this.releaseAll();
      return;
    }

    if (event.type === 'snapshot') {
      this.applySnapshot(event);
      return;
    }

    if (!('identity' in event) || !event.identity) {
      return;
    }

    const sessionId = event.identity.sessionId;
    switch (event.type) {
      case 'status':
        if (event.status === 'running') {
          this.acquire(turnKey(sessionId), `agent-turn:${sessionId}`);
        } else {
          this.release(turnKey(sessionId));
        }
        return;
      case 'turn-failed':
        this.release(turnKey(sessionId));
        return;
      case 'subagent-update': {
        const key = subagentKey(sessionId, event.agent.id);
        if (event.agent.status === 'running') {
          this.acquire(key, `agent-subagent:${sessionId}:${event.agent.id}`);
        } else {
          this.release(key);
        }
        return;
      }
      case 'parent-ready':
      case 'child-ready':
      case 'parent-ended':
      case 'parent-rejected':
      case 'child-ended':
      case 'child-rejected':
        this.releaseSession(sessionId);
        return;
      default:
        return;
    }
  }

  releaseAll(): void {
    if (this.leases.size === 0) return;
    const active = [...this.leases.values()];
    this.leases.clear();
    for (const lease of active) {
      lease.release();
    }
  }

  private applySnapshot(
    event: Extract<AgentWorkerEvent | RendererAgentEvent, { type: 'snapshot' }>
  ): void {
    if (!event.partial) {
      const desired = new Map<string, string>();
      for (const session of event.sessions) {
        const sid = session.identity.sessionId;
        if (session.status === 'running') {
          desired.set(turnKey(sid), `agent-turn:${sid}`);
        }
        for (const subagent of session.subagents ?? []) {
          if (subagent.status === 'running') {
            desired.set(subagentKey(sid, subagent.id), `agent-subagent:${sid}:${subagent.id}`);
          }
        }
      }
      // 先获取新增再释放旧租约，避免快照刷新期间引用计数瞬间跌零触发无谓解锁/重锁。
      for (const [key, reason] of desired) {
        this.acquire(key, reason);
      }
      for (const key of [...this.leases.keys()]) {
        if (!desired.has(key)) {
          this.release(key);
        }
      }
      return;
    }

    for (const session of event.sessions) {
      const sid = session.identity.sessionId;
      const desiredSubagents = new Map<string, string>();
      for (const subagent of session.subagents ?? []) {
        if (subagent.status === 'running') {
          desiredSubagents.set(
            subagentKey(sid, subagent.id),
            `agent-subagent:${sid}:${subagent.id}`
          );
        }
      }

      if (session.status === 'running') {
        this.acquire(turnKey(sid), `agent-turn:${sid}`);
      }
      for (const [key, reason] of desiredSubagents) {
        this.acquire(key, reason);
      }

      if (session.status !== 'running') {
        this.release(turnKey(sid));
      }
      const prefix = subagentPrefix(sid);
      for (const key of [...this.leases.keys()]) {
        if (key.startsWith(prefix) && !desiredSubagents.has(key)) {
          this.release(key);
        }
      }
    }
  }

  private acquire(key: string, reason: string): void {
    if (this.leases.has(key)) return;
    this.leases.set(key, this.service.hold({ reason }));
  }

  private release(key: string): void {
    const lease = this.leases.get(key);
    if (!lease) return;
    this.leases.delete(key);
    lease.release();
  }

  private releaseSession(sessionId: string): void {
    this.release(turnKey(sessionId));
    const prefix = subagentPrefix(sessionId);
    for (const key of [...this.leases.keys()]) {
      if (key.startsWith(prefix)) {
        this.release(key);
      }
    }
  }
}
