/**
 * 电脑的报价里有没有 H.264：它能编 H.264 时这条一定在，排在 VP8 前面。
 * 报价里根本没有视频行（测试里的占位）时返回 null，不能当成编不了。
 */
export function offerHasH264(sdp: string): boolean | null {
  if (/a=rtpmap:\d+\s+H264\/90000/i.test(sdp)) return true;
  return /^m=video\s/m.test(sdp) ? false : null;
}

export type CodecHint = 'H.264 was dropped' | 'H.264 encoder unavailable';

/**
 * 面板上编码后面那句「为什么不是 H.264」。
 * 电脑从没在报价里给出 H.264，就是这台机器编不了；给过又换掉，是为了兼容重谈成 VP8。
 */
export function codecHint(
  codec: string | null | undefined,
  h264Offered: boolean | null
): CodecHint | null {
  if (!codec || /^(AV1|HEVC|H265|H264(?:\s+4:4:4)?|JPEG)$/i.test(codec)) return null;
  if (h264Offered === true) return 'H.264 was dropped';
  if (h264Offered === false) return 'H.264 encoder unavailable';
  return null;
}
