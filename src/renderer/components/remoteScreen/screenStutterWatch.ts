const RTP_TICKS_PER_MS = 90;
const RTP_WRAP = 2 ** 32;
/** 刚换上的视频先看这么久再算数：起步、换画质时本来就会停一下 */
const START_MS = 5_000;
/** 电脑隔这么久才发下一帧，说明画面没在动，晚一点也看不出卡 */
const MOVING_GAP_MS = 150;
/**
 * 一帧比该到的时间晚多少算卡一下。这几个数用 scripts/bench-remote-screen-latency.mjs 定：
 * 任意 10 秒里，局域网和 5G 最多 1 次，每半秒停 90 毫秒的 Wi-Fi 至少 5 次。
 */
const LATE_MS = 60;
/** 比这还久就不是攒点缓冲能盖住的，关掉低延迟也没用 */
const TOO_LATE_MS = 500;
/** 整屏滚动时一帧几十 KB，网络再好也要传上近百毫秒，那时的迟到不算网络的 */
const SMALL_FRAME_BYTES = 10 * 1024;
const WINDOW_MS = 10_000;
const STALLS = 5;

export interface StutterWatch {
  /** 每放一帧喂一次：电脑发出它时的 RTP 时间戳，和它到手机的时刻（毫秒） */
  onFrame(rtpTimestamp: number | undefined, arrivedAt: number | undefined): void;
  /**
   * 隔一两秒结一次账，传从连接开始累计的字节数和帧数。画面持续因为网络而卡时返回 true。
   * 浏览器少给哪个数都一直是 false。
   */
  settle(bytesReceived: number | undefined, framesDecoded: number | undefined): boolean;
}

const isNumber = (value: number | undefined): value is number => Number.isFinite(value);

/** 只看两帧到达的间隔比发出的间隔长多少：画面静止、电脑没出帧时两个间隔一样长 */
export function createStutterWatch(): StutterWatch {
  let startedAt: number | null = null;
  let last: { rtp: number; at: number } | null = null;
  /** 上次结账后的，还不知道是不是画面太大造成的 */
  let fresh: number[] = [];
  let stalls: number[] = [];
  let traffic: { bytes: number; frames: number } | null = null;

  return {
    onFrame(rtp, at) {
      if (!isNumber(rtp) || !isNumber(at)) return;
      const prev = last;
      last = { rtp, at };
      startedAt ??= at;
      if (!prev || at - startedAt < START_MS) return;

      const sentGap = ((rtp - prev.rtp + RTP_WRAP) % RTP_WRAP) / RTP_TICKS_PER_MS;
      const late = at - prev.at - sentGap;
      if (sentGap <= MOVING_GAP_MS && late >= LATE_MS && late <= TOO_LATE_MS) fresh.push(at);
    },

    settle(bytes, frames) {
      const before = traffic;
      const found = fresh;
      fresh = [];
      traffic = isNumber(bytes) && isNumber(frames) ? { bytes, frames } : null;
      if (!before || !traffic || !last) return false;
      const perFrame = (traffic.bytes - before.bytes) / (traffic.frames - before.frames);
      if (!(perFrame <= SMALL_FRAME_BYTES)) return false;
      const { at } = last;
      stalls = [...stalls, ...found].filter((stall) => at - stall < WINDOW_MS);
      return stalls.length >= STALLS;
    },
  };
}
