import type { InterruptedTurn } from '@shared/exitInterrupt';
import { useEffect, useRef } from 'react';
import { addToast } from '@/components/ui/toast';
import { useI18n } from '@/i18n';
import { isLeaderRenderer } from '@/lib/rendererRole';
import { useOauthCredentialStore } from '@/stores/oauthCredentials';
import { useSessionsStore } from '@/stores/sessions';
import { interruptedStateOf, shouldMarkInterrupted } from '@/stores/sessions/interrupted';
import { useSettingsStore } from '@/stores/settings';

const READY_TIMEOUT_MS = 30_000;

/** 仅自动续跑 2 小时内因异常崩溃/退出被打断的生成中会话 */
export const CRASH_AUTO_RESUME_WINDOW_MS = 2 * 60 * 60 * 1000;
/** 启动就绪后短暂静置 10 秒再自动续跑，避免与启动期初始化抢占资源 */
export const CRASH_AUTO_RESUME_SETTLE_DELAY_MS = 10_000;
/** 崩溃循环防护窗口：10 分钟 */
export const CRASH_LOOP_WINDOW_MS = 10 * 60 * 1000;
/** 同一会话 10 分钟内恢复 >= 2 次即熔断，不再自动续跑，改为暴露 interrupted 状态 */
export const CRASH_LOOP_MAX_RECOVERIES = 2;
/** 渲染层持久化的崩溃恢复时间戳键 */
export const CRASH_RECOVERY_STORAGE_KEY = 'enso:crash-recovery-history:v1';

export type CrashRecoveryHistoryMap = Record<string, number[]>;

function pruneRecent(timestamps: readonly number[], now: number): number[] {
  const cutoff = now - CRASH_LOOP_WINDOW_MS;
  return timestamps.filter(
    (ts) => typeof ts === 'number' && Number.isFinite(ts) && ts >= cutoff && ts <= now
  );
}

export function readCrashRecoveryHistory(now = Date.now()): CrashRecoveryHistoryMap {
  try {
    const storage = globalThis.localStorage;
    if (!storage) return {};
    const raw = storage.getItem(CRASH_RECOVERY_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const result: CrashRecoveryHistoryMap = {};
    for (const [id, list] of Object.entries(parsed as Record<string, unknown>)) {
      if (!id || !Array.isArray(list)) continue;
      const recent = pruneRecent(
        list.filter((item): item is number => typeof item === 'number'),
        now
      );
      if (recent.length > 0) result[id] = recent;
    }
    return result;
  } catch {
    return {};
  }
}

export function writeCrashRecoveryHistory(history: CrashRecoveryHistoryMap): void {
  try {
    globalThis.localStorage?.setItem(CRASH_RECOVERY_STORAGE_KEY, JSON.stringify(history));
  } catch {}
}

export interface CrashRecoveryPlan {
  /** 允许在启动静置延迟后自动续跑的会话 id */
  autoResumeIds: string[];
  /** 仅保持 interrupted 提示、不自动续跑的会话 id */
  manualOnlyIds: string[];
  /** 更新后的崩溃恢复历史（已把本次即将自动续跑的会话登记入账） */
  nextHistory: CrashRecoveryHistoryMap;
}

/**
 * 评估哪些被异常中断的会话可以自动续跑：
 * 1. 中断时间必须在 2 小时窗口内；
 * 2. 会话必须具备 sessionFile 且不由 main 驱动、未处于 running；
 * 3. 最后一条回复不是被中止的（用户按过停止的不替他重新跑起来）；
 * 4. 同一会话在最近 10 分钟内自动恢复次数必须 < 2（>= 2 触发防循环熔断，直接停留在 interrupted 状态）。
 */
export function planInterruptedTurnRecovery(
  turns: readonly InterruptedTurn[],
  conversations: Record<
    string,
    { status: string; sessionFile?: string; driver?: 'main' } | undefined
  >,
  history: CrashRecoveryHistoryMap,
  now = Date.now()
): CrashRecoveryPlan {
  const nextHistory: CrashRecoveryHistoryMap = {};
  for (const [id, list] of Object.entries(history)) {
    const recent = pruneRecent(list, now);
    if (recent.length > 0) nextHistory[id] = recent;
  }

  const autoResumeIds: string[] = [];
  const manualOnlyIds: string[] = [];
  const seen = new Set<string>();

  for (const turn of turns) {
    const id = turn.conversationId;
    if (seen.has(id)) continue;
    seen.add(id);

    const conversation = conversations[id];
    if (!conversation || conversation.status === 'running') continue;

    const age = now - turn.exitAt;
    const withinWindow =
      Number.isFinite(turn.exitAt) && age >= 0 && age <= CRASH_AUTO_RESUME_WINDOW_MS;
    const resumableSession = Boolean(conversation.sessionFile) && conversation.driver !== 'main';
    const recentAttempts = pruneRecent(nextHistory[id] ?? [], now);
    const loopTripped = recentAttempts.length >= CRASH_LOOP_MAX_RECOVERIES;

    if (withinWindow && resumableSession && !turn.replyAborted && !loopTripped) {
      nextHistory[id] = [...recentAttempts, now];
      autoResumeIds.push(id);
    } else {
      manualOnlyIds.push(id);
    }
  }

  return { autoResumeIds, manualOnlyIds, nextHistory };
}

function waitUntil(check: () => boolean, timeoutMs = READY_TIMEOUT_MS): Promise<boolean> {
  if (check()) return Promise.resolve(true);
  return new Promise((resolve) => {
    const finish = (value: boolean) => {
      clearTimeout(timer);
      for (const unsub of unsubs) unsub();
      resolve(value);
    };
    const onChange = () => check() && finish(true);
    const unsubs = [
      useSessionsStore.subscribe(onChange),
      useOauthCredentialStore.subscribe(onChange),
      useSettingsStore.subscribe(onChange),
    ];
    const timer = setTimeout(() => finish(check()), timeoutMs);
  });
}

function hydrated(): boolean {
  const credentials = useOauthCredentialStore.getState().snapshot.availability.status;
  return (
    useSessionsStore.persist.hasHydrated() &&
    useSettingsStore.persist.hasHydrated() &&
    credentials !== 'unloaded' &&
    credentials !== 'loading'
  );
}

/**
 * 主窗启动时取走上次应用异常退出/崩溃打断的回合：
 * - 先把符合条件的会话标成 interrupted，确保用户始终看到中断原因；
 * - 对 2 小时内中断且未触发 10 分钟 >= 2 次防崩溃循环保护的会话，在短暂静置（默认 10s）后自动续跑；
 * - 超过 2 小时或触发防循环熔断的会话停留在 interrupted 状态，由用户手动重试。
 */
export function useRecoverInterruptedTurns(options?: { settleDelayMs?: number }): void {
  const { t } = useI18n();
  const settleDelayMs = options?.settleDelayMs ?? CRASH_AUTO_RESUME_SETTLE_DELAY_MS;
  // Main 只交一次中断事实：语言就绪时 t 会换引用，不能因此重跑 effect 把取到的事实丢掉
  const tRef = useRef(t);
  tRef.current = t;

  useEffect(() => {
    if (!isLeaderRenderer()) return;
    let cancelled = false;
    let resumeTimer: ReturnType<typeof setTimeout> | undefined;

    void (async () => {
      const turns = await window.electronAPI.agent.takeInterruptedTurns().catch(() => []);
      if (cancelled || turns.length === 0 || !(await waitUntil(hydrated)) || cancelled) return;

      const conversations = useSessionsStore.getState().conversations;
      const marked = new Set<string>();
      for (const turn of turns) {
        if (!shouldMarkInterrupted(conversations[turn.conversationId])) continue;
        marked.add(turn.conversationId);
        useSessionsStore.setState((state) => {
          const conversation = state.conversations[turn.conversationId];
          if (!conversation || conversation.status === 'running') return state;
          return {
            conversations: {
              ...state.conversations,
              [turn.conversationId]: {
                ...conversation,
                status: 'interrupted',
                interrupted: interruptedStateOf(turn),
                error: undefined,
              },
            },
          };
        });
      }
      if (marked.size === 0) return;

      const now = Date.now();
      const history = readCrashRecoveryHistory(now);
      const plan = planInterruptedTurnRecovery(
        turns.filter((turn) => marked.has(turn.conversationId)),
        useSessionsStore.getState().conversations,
        history,
        now
      );
      if (plan.autoResumeIds.length > 0) {
        // 先落盘恢复计数，再等静置延迟后触发续跑：若续跑途中再次崩溃，下次启动可立即触发防循环熔断
        writeCrashRecoveryHistory(plan.nextHistory);
      }

      if (plan.manualOnlyIds.length > 0) {
        addToast({
          type: 'info',
          title: tRef.current('{{count}} conversation(s) interrupted by app exit', {
            count: plan.manualOnlyIds.length,
          }),
        });
      }

      if (plan.autoResumeIds.length === 0) return;

      resumeTimer = setTimeout(
        () => {
          if (cancelled) return;
          for (const conversationId of plan.autoResumeIds) {
            const current = useSessionsStore.getState().conversations[conversationId];
            if (current?.status !== 'interrupted' || current.spawning || current.abortRequested) {
              continue;
            }
            void useSessionsStore.getState().retryInterrupted(conversationId);
          }
        },
        Math.max(0, settleDelayMs)
      );
    })();

    return () => {
      cancelled = true;
      if (resumeTimer !== undefined) clearTimeout(resumeTimer);
    };
  }, [settleDelayMs]);
}
