import type { AgySession } from './session';

/** 空闲超过 15 分钟且不在回合中时自动回收常驻 agy 进程；下次发言经 session/resume 接回。 */
export const AGY_SESSION_IDLE_TTL_MS = 15 * 60_000;

interface Entry {
  key: string;
  session: Promise<AgySession>;
  resolved?: AgySession;
  idleTimer?: ReturnType<typeof setTimeout>;
  idleTtlMs: number;
}

const sessions = new Map<string, Entry>();

function clearIdleTimer(entry: Entry): void {
  if (!entry.idleTimer) return;
  clearTimeout(entry.idleTimer);
  entry.idleTimer = undefined;
}

function isDeadSession(session: AgySession | undefined): boolean {
  return session?.phase().phase === 'failed';
}

function armIdleTimer(ensoSessionId: string, entry: Entry): void {
  clearIdleTimer(entry);
  if (!(entry.idleTtlMs > 0)) return;
  const timer = setTimeout(() => {
    if (sessions.get(ensoSessionId) !== entry) return;
    const live = entry.resolved;
    if (!live) return;
    // 正在流式回合中的会话绝不按空闲杀掉；延后一轮再看
    if (live.phase().phase === 'prompting') {
      armIdleTimer(ensoSessionId, entry);
      return;
    }
    sessions.delete(ensoSessionId);
    clearIdleTimer(entry);
    void live.close().catch(() => {});
  }, entry.idleTtlMs);
  timer.unref?.();
  entry.idleTimer = timer;
}

export function touchAgySession(ensoSessionId: string): void {
  const existing = sessions.get(ensoSessionId);
  if (existing?.resolved && !isDeadSession(existing.resolved)) {
    armIdleTimer(ensoSessionId, existing);
  }
}

export function evictAgySessionIfMatch(ensoSessionId: string, target: AgySession): void {
  const existing = sessions.get(ensoSessionId);
  if (!existing || existing.resolved !== target) return;
  clearIdleTimer(existing);
  sessions.delete(ensoSessionId);
}

export function agySessionFor(
  ensoSessionId: string,
  configKey: string,
  open: () => Promise<AgySession>,
  idleTtlMs = AGY_SESSION_IDLE_TTL_MS
): Promise<AgySession> {
  const existing = sessions.get(ensoSessionId);
  if (existing?.key === configKey && !isDeadSession(existing.resolved)) {
    if (existing.resolved) armIdleTimer(ensoSessionId, existing);
    return existing.session;
  }
  if (existing) clearIdleTimer(existing);
  // 换配置或旧会话已失效：先关旧进程再开新的，避免两个进程同时占着同一个 agy sessionId
  const closed = existing
    ? existing.session.then((session) => session.close()).catch(() => {})
    : Promise.resolve();
  const entry: Entry = {
    key: configKey,
    session: Promise.resolve(undefined as never),
    idleTtlMs,
  };
  const session = closed
    .then(open)
    .then((opened) => {
      entry.resolved = opened;
      if (sessions.get(ensoSessionId) === entry) {
        if (isDeadSession(opened)) {
          sessions.delete(ensoSessionId);
        } else {
          armIdleTimer(ensoSessionId, entry);
        }
      }
      return opened;
    })
    .catch((error: unknown) => {
      if (sessions.get(ensoSessionId) === entry) {
        clearIdleTimer(entry);
        sessions.delete(ensoSessionId);
      }
      throw error;
    });
  entry.session = session;
  sessions.set(ensoSessionId, entry);
  return session;
}

export async function closeAgySession(ensoSessionId: string): Promise<void> {
  const existing = sessions.get(ensoSessionId);
  sessions.delete(ensoSessionId);
  if (!existing) return;
  clearIdleTimer(existing);
  await existing.session.then((session) => session.close()).catch(() => {});
}

export async function closeAllAgySessions(): Promise<void> {
  const pending = [...sessions.values()];
  sessions.clear();
  for (const entry of pending) clearIdleTimer(entry);
  await Promise.all(
    pending.map((entry) => entry.session.then((session) => session.close()).catch(() => {}))
  );
}
