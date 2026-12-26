const RTP_TICKS_PER_MS = 90;
const RTP_WRAP = 2 ** 32;
/** 刚换上的视频先看这么久再算数：起步、换画质时本来就会停一下 */
const SETTLE_MS = 5_000;
/** 电脑隔这么久才发下一帧，说明画面没在动，晚一点也看不出卡 */
const MOVING_GAP_MS = 150;
/**
 * 一帧比该到的时间晚多少算卡一下。下面四个数用 scripts/bench-remote-screen-latency.mjs 定：
 * 任意 10 秒里，局域网最多 2 次，周期停顿 90 毫秒的 Wi-Fi 最少的一档（15 帧）也有 5 次。
 */
const LATE_MS = 60;
/** 比这还久就不是攒点缓冲能盖住的，关掉低延迟也没用 */
const TOO_LATE_MS = 500;
const WINDOW_MS = 10_000;
const STALLS = 5;

export interface StutterWatch {
  /**
   * 每放一帧喂一次：电脑发出它时的 RTP 时间戳，和它到手机的时刻（毫秒）。
   * 画面持续因为网络而卡时返回 true。浏览器不给这两个数就一直是 false。
   */
  onFrame(rtpTimestamp: number | undefined, arrivedAt: number | undefined): boolean;
}

/** 只看两帧到达的间隔比发出的间隔长多少：画面静止、电脑没出帧时两个间隔一样长 */
export function createStutterWatch(): StutterWatch {
  let startedAt: number | null = null;
  let last: { rtp: number; at: number } | null = null;
  let stalls: number[] = [];

  return {
    onFrame(rtp, at) {
      if (!Number.isFinite(rtp) || !Number.isFinite(at)) return false;
      const frame = { rtp: rtp as number, at: at as number };
      const prev = last;
      last = frame;
      startedAt ??= frame.at;
      if (!prev || frame.at - startedAt < SETTLE_MS) return false;

      const sentGap = ((frame.rtp - prev.rtp + RTP_WRAP) % RTP_WRAP) / RTP_TICKS_PER_MS;
      const late = frame.at - prev.at - sentGap;
      if (sentGap > MOVING_GAP_MS || late < LATE_MS || late > TOO_LATE_MS) return false;
      stalls = [...stalls.filter((stall) => frame.at - stall < WINDOW_MS), frame.at];
      return stalls.length >= STALLS;
    },
  };
}
