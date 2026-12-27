import { describe, expect, it } from 'vitest';
import { codecHint, offerHasH264 } from './screenCodecHint';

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

describe('remote screen codec hint', () => {
  it('spots H.264 in the offer and does not confuse it with H.265', () => {
    expect(offerHasH264(BOTH)).toBe(true);
    expect(offerHasH264(VP8_ONLY)).toBe(false);
    expect(offerHasH264(H265_ONLY)).toBe(false);
    // 没有视频行的占位报价：什么也说明不了
    expect(offerHasH264('v=0')).toBeNull();
  });

  it('says nothing when the picture is H.264 or no offer has arrived', () => {
    expect(codecHint('H264', true)).toBeNull();
    expect(codecHint(undefined, true)).toBeNull();
    expect(codecHint('VP8', null)).toBeNull();
  });

  it('tells a computer that cannot encode H.264 from one that dropped it', () => {
    expect(codecHint('VP8', false)).toBe('H.264 encoder unavailable');
    expect(codecHint('VP8', true)).toBe('H.264 was dropped');
  });
});
