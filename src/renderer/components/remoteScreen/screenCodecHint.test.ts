import { describe, expect, it, vi } from 'vitest';
import {
  codecHint,
  demoteCodecInSdp,
  offerHasAv1,
  offerHasH264,
  probeAv1HardwareDecode,
} from './screenCodecHint';

const BOTH = [
  'v=0',
  'm=video 9 UDP/TLS/RTP/SAVPF 96 97 102 103',
  'a=rtpmap:96 VP8/90000',
  'a=rtpmap:102 H264/90000',
  '',
].join('\r\n');
const VP8_ONLY = ['v=0', 'm=video 9 UDP/TLS/RTP/SAVPF 96 97', 'a=rtpmap:96 VP8/90000', ''].join(
  '\r\n'
);
const H265_ONLY = ['v=0', 'm=video 9 UDP/TLS/RTP/SAVPF 49 50', 'a=rtpmap:49 H265/90000', ''].join(
  '\r\n'
);
const AV1_FIRST = [
  'v=0',
  'm=video 9 UDP/TLS/RTP/SAVPF 45 46 49 50 102 103',
  'a=rtpmap:45 AV1/90000',
  'a=rtpmap:46 rtx/90000',
  'a=fmtp:46 apt=45',
  'a=rtpmap:49 H265/90000',
  'a=rtpmap:50 rtx/90000',
  'a=fmtp:50 apt=49',
  'a=rtpmap:102 H264/90000',
  'a=rtpmap:103 rtx/90000',
  'a=fmtp:103 apt=102',
  '',
].join('\r\n');

describe('remote screen codec hint', () => {
  it('spots H.264 in the offer and does not confuse it with H.265', () => {
    expect(offerHasH264(BOTH)).toBe(true);
    expect(offerHasH264(VP8_ONLY)).toBe(false);
    expect(offerHasH264(H265_ONLY)).toBe(false);
    // 没有视频行的占位报价：什么也说明不了
    expect(offerHasH264('v=0')).toBeNull();
  });

  it('says nothing when the picture is AV1/H.265/H.264/JPEG or no offer has arrived', () => {
    expect(codecHint('AV1', true)).toBeNull();
    expect(codecHint('H265', true)).toBeNull();
    expect(codecHint('HEVC', true)).toBeNull();
    expect(codecHint('H264', true)).toBeNull();
    expect(codecHint('H264 4:4:4', true)).toBeNull();
    expect(codecHint('JPEG', true)).toBeNull();
    expect(codecHint(undefined, true)).toBeNull();
    expect(codecHint('VP8', null)).toBeNull();
  });

  it('tells a computer that cannot encode H.264 from one that dropped it', () => {
    expect(codecHint('VP8', false)).toBe('H.264 encoder unavailable');
    expect(codecHint('VP8', true)).toBe('H.264 was dropped');
  });

  it('detects AV1 and demotes it with its paired RTX behind H.265 and H.264', () => {
    expect(offerHasAv1(AV1_FIRST)).toBe(true);
    expect(offerHasAv1(BOTH)).toBe(false);
    const demoted = demoteCodecInSdp(AV1_FIRST, 'AV1');
    const line = /^m=video [^\r\n]*$/m.exec(demoted)?.[0] ?? '';
    expect(line.split(' ').slice(3)).toEqual(['49', '50', '102', '103', '45', '46']);
    expect(demoteCodecInSdp(BOTH, 'AV1')).toBe(BOTH);
  });

  it('accepts AV1 decode only when mediaCapabilities reports power-efficient decoding', async () => {
    expect(await probeAv1HardwareDecode(null)).toBe(false);
    expect(
      await probeAv1HardwareDecode({
        decodingInfo: async () => ({
          supported: true,
          powerEfficient: false,
          smooth: true,
        }),
      })
    ).toBe(false);
    expect(
      await probeAv1HardwareDecode({
        decodingInfo: async () => ({
          supported: true,
          powerEfficient: true,
          smooth: true,
        }),
      })
    ).toBe(true);
  });

  it('stops waiting for a decoding probe that never answers', async () => {
    vi.useFakeTimers();
    try {
      let settled: boolean | null = null;
      const pending = probeAv1HardwareDecode({
        decodingInfo: () => new Promise(() => {}),
      });
      void pending.then((value) => {
        settled = value;
      });
      await Promise.resolve();
      await Promise.resolve();
      expect(settled).toBe(null);
      // 探测不响应时不能把应答一直挂在这里：到点当成没有硬解
      await vi.advanceTimersByTimeAsync(1_000);
      expect(settled).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});
