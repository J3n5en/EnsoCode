/**
 * 电脑的报价里有没有 H.264：它能编 H.264 时这条一定在，排在 VP8 前面。
 * 报价里根本没有视频行（测试里的占位）时返回 null，不能当成编不了。
 */
export function offerHasH264(sdp: string): boolean | null {
  if (/a=rtpmap:\d+\s+H264\/90000/i.test(sdp)) return true;
  return /^m=video\s/m.test(sdp) ? false : null;
}

export function offerHasAv1(sdp: string): boolean {
  return /a=rtpmap:\d+\s+AV1\/90000/i.test(sdp);
}

/** 把指定编码（及配对的 rtx）挪到 m=video 末尾；不存在或本就在末尾时原样返回 */
export function demoteCodecInSdp(sdp: string, codecName: string): string {
  const target = codecName.toUpperCase();
  const lines = sdp.split('\r\n');
  let videoLine = -1;
  const nameOf: Record<string, string> = {};
  const rtxOf: Record<string, string> = {};
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.startsWith('m=video ')) videoLine = i;
    if (line.startsWith('a=rtpmap:')) {
      const rest = line.slice(9).split(' ');
      if (rest.length >= 2) nameOf[rest[0]] = rest[1].split('/')[0].toUpperCase();
    } else if (line.startsWith('a=fmtp:')) {
      const rest = line.slice(7).split(' ');
      const apt = /apt=(\d+)/.exec(rest.slice(1).join(' '));
      if (rest.length >= 2 && apt) rtxOf[rest[0]] = apt[1];
    }
  }
  if (videoLine < 0) return sdp;
  const parts = lines[videoLine].split(' ');
  const head = parts.slice(0, 3);
  const payloads = parts.slice(3);
  const isTarget = (pt: string): boolean => {
    const name = nameOf[pt];
    if (name === 'RTX' && rtxOf[pt]) return nameOf[rtxOf[pt]] === target;
    return name === target;
  };
  const demoted = payloads.filter(isTarget);
  if (demoted.length === 0) return sdp;
  const kept = payloads.filter((pt) => !isTarget(pt));
  const ordered = kept.concat(demoted);
  if (ordered.every((pt, i) => pt === payloads[i])) return sdp;
  lines[videoLine] = head.concat(ordered).join(' ');
  return lines.join('\r\n');
}

interface MediaCapabilitiesLike {
  decodingInfo(
    configuration: MediaDecodingConfiguration
  ): Promise<Pick<MediaCapabilitiesInfo, 'supported' | 'powerEfficient' | 'smooth'>>;
}

let av1DecodeProbe: Promise<boolean> | null = null;
/** 硬解 AV1 探测卡住时不能把应答挂住：到点当成没有硬解 */
const AV1_PROBE_TIMEOUT_MS = 1_000;

/** 仅当观看端明确支持高能效（硬件）AV1 解码时才接受优先 AV1，避免 4K 软解卡顿发热 */
export function probeAv1HardwareDecode(
  capabilities?: MediaCapabilitiesLike | null
): Promise<boolean> {
  const custom = capabilities !== undefined;
  if (!custom && av1DecodeProbe) return av1DecodeProbe;
  const mc = custom
    ? capabilities
    : typeof navigator !== 'undefined'
      ? navigator.mediaCapabilities
      : null;
  if (!mc || typeof mc.decodingInfo !== 'function') {
    const result = Promise.resolve(false);
    if (!custom) av1DecodeProbe = result;
    return result;
  }
  // 应答要等探测结果，但探测不响应时不能一直等：到点当成没有硬解
  const probe = new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (value: boolean) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const timer = setTimeout(() => finish(false), AV1_PROBE_TIMEOUT_MS);
    Promise.resolve()
      .then(() =>
        mc.decodingInfo({
          type: 'webrtc',
          video: {
            contentType: 'video/AV1',
            width: 3840,
            height: 2160,
            bitrate: 25_000_000,
            framerate: 30,
          },
        })
      )
      .then((info) =>
        finish(Boolean(info?.supported && info.powerEfficient && info.smooth !== false))
      )
      .catch(() => finish(false))
      .then(() => clearTimeout(timer));
  });
  if (!custom) av1DecodeProbe = probe;
  return probe;
}

export type CodecHint = 'H.264 was dropped' | 'H.264 encoder unavailable';

/**
 * 面板上编码后面那句「为什么不是硬编优先编码」。
 * 已经跑到 AV1 / H.265 / H.264 或 JPEG 时无需提示；退到 VP8/VP9 时再区分电脑编不了还是被放弃。
 */
export function codecHint(
  codec: string | null | undefined,
  h264Offered: boolean | null
): CodecHint | null {
  // 原生硬编的 4:4:4 标签是「H264 4:4:4」，同样算已用上 H.264
  if (!codec || /^(AV1|H265|HEVC|H264(?:\s+4:4:4)?|JPEG)$/i.test(codec)) return null;
  if (h264Offered === true) return 'H.264 was dropped';
  if (h264Offered === false) return 'H.264 encoder unavailable';
  return null;
}
