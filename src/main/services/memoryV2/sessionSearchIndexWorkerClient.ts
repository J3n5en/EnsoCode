import type { Worker } from 'node:worker_threads';
import type { SessionFtsTarget } from './sessionSearchIndex';
import type {
  SessionSearchIndexWorkerRequest,
  SessionSearchIndexWorkerResponse,
} from './sessionSearchIndexWorker';
import spawnSessionSearchIndexWorker from './sessionSearchIndexWorker?nodeWorker';

const MAX_BATCH_TARGETS = 128;

const pendingByDb = new Map<string, Map<string, SessionFtsTarget>>();
const inFlightByDb = new Map<string, Map<string, SessionFtsTarget>>();
const activeJobs = new Map<number, { dbPath: string; targets: SessionFtsTarget[] }>();
let idleWaiters: Array<{
  resolve: (idle: boolean) => void;
  timer?: ReturnType<typeof setTimeout>;
}> = [];
let worker: Worker | null = null;
let nextJobId = 1;
let flushScheduled = false;

function targetSignature(target: SessionFtsTarget): string {
  return `${target.filePath}|${target.spaceId}|${target.mtimeMs}|${target.size}|${target.ino ?? ''}`;
}

function isIdle(): boolean {
  if (activeJobs.size > 0) return false;
  for (const map of pendingByDb.values()) {
    if (map.size > 0) return false;
  }
  for (const map of inFlightByDb.values()) {
    if (map.size > 0) return false;
  }
  return true;
}

function resolveIdleWaiters(idle: boolean): void {
  if (idleWaiters.length === 0) return;
  const waiters = idleWaiters;
  idleWaiters = [];
  for (const waiter of waiters) {
    if (waiter.timer) clearTimeout(waiter.timer);
    waiter.resolve(idle);
  }
}

function maybeResolveIdle(): void {
  if (isIdle()) resolveIdleWaiters(true);
}

function dropPendingIfSame(dbPath: string, target: SessionFtsTarget): void {
  const pending = pendingByDb.get(dbPath);
  if (!pending) return;
  const queued = pending.get(target.sessionId);
  if (queued && targetSignature(queued) === targetSignature(target)) {
    pending.delete(target.sessionId);
  }
  if (pending.size === 0) pendingByDb.delete(dbPath);
}

function onMessage(message: SessionSearchIndexWorkerResponse): void {
  if (!message || typeof message !== 'object') return;
  if (message.type === 'target-done') {
    const job = activeJobs.get(message.id);
    if (!job) return;
    const inFlight = inFlightByDb.get(job.dbPath);
    const sent = inFlight?.get(message.sessionId);
    if (inFlight) {
      inFlight.delete(message.sessionId);
      if (inFlight.size === 0) inFlightByDb.delete(job.dbPath);
    }
    if (sent) dropPendingIfSame(job.dbPath, sent);
    maybeResolveIdle();
    return;
  }
  if (message.type === 'done' || message.type === 'error') {
    const job = activeJobs.get(message.id);
    if (!job) return;
    activeJobs.delete(message.id);
    const inFlight = inFlightByDb.get(job.dbPath);
    if (inFlight) {
      for (const target of job.targets) {
        inFlight.delete(target.sessionId);
        dropPendingIfSame(job.dbPath, target);
      }
      if (inFlight.size === 0) inFlightByDb.delete(job.dbPath);
    }
    if (message.type === 'error') {
      console.warn('[session-search-index] worker batch failed:', message.error);
    }
    maybeResolveIdle();
    scheduleFlush();
  }
}

function handleWorkerFailure(error: unknown): void {
  if (error) console.warn('[session-search-index] worker failed:', error);
  worker = null;
  activeJobs.clear();
  inFlightByDb.clear();
  resolveIdleWaiters(true);
  scheduleFlush();
}

function ensureWorker(): Worker {
  if (worker) return worker;
  const created = spawnSessionSearchIndexWorker({});
  created.unref?.();
  created.on('message', onMessage);
  created.on('error', (error) => handleWorkerFailure(error));
  created.on('exit', (code) => {
    if (worker !== created) return;
    if (code !== 0) handleWorkerFailure(new Error(`worker exited with code ${code}`));
    else worker = null;
  });
  worker = created;
  return created;
}

function scheduleFlush(): void {
  if (flushScheduled) return;
  flushScheduled = true;
  queueMicrotask(() => {
    flushScheduled = false;
    flush();
  });
}

function flush(): void {
  if (activeJobs.size > 0) return;
  for (const [dbPath, pending] of pendingByDb) {
    if (pending.size === 0) continue;
    const inFlight = inFlightByDb.get(dbPath) ?? new Map<string, SessionFtsTarget>();
    const targets: SessionFtsTarget[] = [];
    for (const target of pending.values()) {
      if (inFlight.has(target.sessionId)) continue;
      targets.push(target);
      if (targets.length >= MAX_BATCH_TARGETS) break;
    }
    if (targets.length === 0) continue;
    for (const target of targets) {
      pending.delete(target.sessionId);
      inFlight.set(target.sessionId, target);
    }
    const hasMorePending = pending.size > 0;
    if (pending.size === 0) pendingByDb.delete(dbPath);
    inFlightByDb.set(dbPath, inFlight);
    const id = nextJobId++;
    activeJobs.set(id, { dbPath, targets });
    const request: SessionSearchIndexWorkerRequest = {
      id,
      dbPath,
      targets,
      cleanupMissing: !hasMorePending,
      optimize: targets.length >= 8 && !hasMorePending,
    };
    try {
      ensureWorker().postMessage(request);
    } catch (error) {
      handleWorkerFailure(error);
    }
    return;
  }
}

/** 单会话 single-flight 入队：同一会话已排队/执行中的旧目标不会被重复提交 */
export function enqueueSessionSearchIndexTargets(
  dbPath: string,
  targets: readonly SessionFtsTarget[]
): void {
  if (!dbPath || targets.length === 0) return;
  let pending = pendingByDb.get(dbPath);
  if (!pending) {
    pending = new Map();
    pendingByDb.set(dbPath, pending);
  }
  const inFlight = inFlightByDb.get(dbPath);
  for (const target of targets) {
    const active = inFlight?.get(target.sessionId);
    if (active && targetSignature(active) === targetSignature(target)) continue;
    pending.set(target.sessionId, target);
  }
  if (pending.size === 0) pendingByDb.delete(dbPath);
  scheduleFlush();
}

export function waitForSessionSearchIndexIdle(timeoutMs = 0): Promise<boolean> {
  if (isIdle()) return Promise.resolve(true);
  return new Promise((resolve) => {
    const waiter: { resolve: (idle: boolean) => void; timer?: ReturnType<typeof setTimeout> } = {
      resolve,
    };
    if (timeoutMs > 0) {
      waiter.timer = setTimeout(() => {
        const idx = idleWaiters.indexOf(waiter);
        if (idx >= 0) idleWaiters.splice(idx, 1);
        resolve(false);
      }, timeoutMs);
      waiter.timer.unref?.();
    }
    idleWaiters.push(waiter);
  });
}

export function shutdownSessionSearchIndexWorker(): void {
  const current = worker;
  worker = null;
  pendingByDb.clear();
  inFlightByDb.clear();
  activeJobs.clear();
  resolveIdleWaiters(true);
  if (current) {
    try {
      void current.terminate();
    } catch {}
  }
}

export function hasPendingSessionSearchIndexWork(): boolean {
  return !isIdle();
}
