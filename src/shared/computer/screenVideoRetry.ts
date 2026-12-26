/** 停在 JPEG 时何时再试 WebRTC。只管时机，不碰连接 */
export interface ScreenVideoRetry {
  /** 会话没了：忘掉一切，下一个会话从头来 */
  reset(): void;
  started(now: number): void;
  /** 看到这次尝试的首帧；同一次只有第一回返回 true */
  playing(now: number): boolean;
  /** 尝试失败，或已经在播的视频断了 */
  ended(now: number): void;
  /** 网络变了、回到前台、用户点刷新：之前的失败不再作数 */
  trigger(now: number): void;
  /** 该开始一次新尝试了；网络在尝试途中变过时，旧的那次还没结束也算 */
  due(now: number): boolean;
}

/** 第 n 次失败后等多久；用完就不再定时试，等下一次 trigger */
const RETRY_DELAYS_MS = [2_000, 10_000, 30_000, 60_000, 120_000, 300_000] as const;
/** 视频至少稳住这么久才算恢复，否则刚连上就断会一直按最短间隔重试 */
const STABLE_VIDEO_MS = 60_000;
/** 网络来回抖时，相邻两次尝试至少隔这么久 */
const MIN_GAP_MS = 3_000;
const BUDGET_WINDOW_MS = 600_000;
const BUDGET_ATTEMPTS = 12;

type State =
  | { kind: 'idle' }
  | { kind: 'trying'; retrigger: boolean }
  | { kind: 'playing'; since: number }
  /** at 为 null：定时重试已用完 */
  | { kind: 'waiting'; at: number | null };

export function createScreenVideoRetry(): ScreenVideoRetry {
  let state: State = { kind: 'idle' };
  let failures = 0;
  let starts: number[] = [];

  const soon = (now: number): State => {
    failures = 0;
    return { kind: 'waiting', at: Math.max(now, (starts.at(-1) ?? now - MIN_GAP_MS) + MIN_GAP_MS) };
  };

  return {
    reset() {
      state = { kind: 'idle' };
      failures = 0;
      starts = [];
    },
    started(now) {
      if (state.kind === 'trying') return;
      state = { kind: 'trying', retrigger: false };
      starts = [...starts.filter((at) => now - at < BUDGET_WINDOW_MS), now];
    },
    playing(now) {
      if (state.kind !== 'trying') return false;
      state = { kind: 'playing', since: now };
      return true;
    },
    ended(now) {
      if (state.kind !== 'trying' && state.kind !== 'playing') return;
      if (state.kind === 'trying' && state.retrigger) {
        state = soon(now);
        return;
      }
      if (state.kind === 'playing' && now - state.since >= STABLE_VIDEO_MS) failures = 0;
      const delay = RETRY_DELAYS_MS[failures];
      failures += 1;
      state = { kind: 'waiting', at: delay === undefined ? null : now + delay };
    },
    trigger(now) {
      if (state.kind === 'trying') state.retrigger = true;
      else if (state.kind === 'waiting') state = soon(now);
    },
    due(now) {
      // 途中换了网，旧地址上的尝试多半连不上，不等它超时
      const at =
        state.kind === 'waiting'
          ? state.at
          : state.kind === 'trying' && state.retrigger
            ? (starts.at(-1) ?? now) + MIN_GAP_MS
            : null;
      if (at === null || now < at) return false;
      return starts.filter((at) => now - at < BUDGET_WINDOW_MS).length < BUDGET_ATTEMPTS;
    },
  };
}
