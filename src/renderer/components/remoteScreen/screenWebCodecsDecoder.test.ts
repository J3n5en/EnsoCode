import { describe, expect, it } from 'vitest';
import { isIntegerPhysicalScale } from './screenCrispCanvas';
import {
  extractH264Description,
  extractHevcDescription,
  nextKeyframeBackoffMs,
  splitAnnexBNals,
} from './screenWebCodecsDecoder';

describe('screenWebCodecsDecoder & crispCanvas helpers', () => {
  it('splits 3-byte and 4-byte Annex-B start codes cleanly', () => {
    const stream = new Uint8Array([
      0, 0, 0, 1, 0x67, 0x64, 0x00, 0x33, 0, 0, 1, 0x68, 0xee, 0x3c, 0, 0, 0, 1, 0x65, 0x88,
    ]);
    const nals = splitAnnexBNals(stream);
    expect(nals).toHaveLength(3);
    expect(nals[0]?.[0]).toBe(0x67);
    expect(nals[1]?.[0]).toBe(0x68);
    expect(nals[2]?.[0]).toBe(0x65);
  });

  it('builds W3C avcC configuration and AVCC sample from H.264 Annex-B keyframe', () => {
    const annexB = new Uint8Array([
      0, 0, 0, 1, 0x67, 0x64, 0x00, 0x33, 0xac, 0, 0, 0, 1, 0x68, 0xee, 0x3c, 0x80, 0, 0, 0, 1,
      0x65, 0x88, 0x84,
    ]);
    const res = extractH264Description(annexB);
    expect(res).not.toBeNull();
    expect(res?.codec).toBe('avc1.640033');
    expect(res?.description[0]).toBe(1);
    expect(res?.description[1]).toBe(0x64);
    expect(res?.description[3]).toBe(0x33);
    // 4-byte BE length prefix (3 bytes IDR payload)
    expect(Array.from(res?.sample ?? [])).toEqual([0, 0, 0, 3, 0x65, 0x88, 0x84]);
  });

  it('builds W3C hvcC configuration and HVCC sample from HEVC Annex-B keyframe', () => {
    const annexB = new Uint8Array([
      0,
      0,
      0,
      1,
      0x40,
      0x01,
      0x0c,
      0x01, // VPS (type 32)
      0,
      0,
      0,
      1,
      0x42,
      0x01,
      0x01,
      0x01, // SPS (type 33)
      0,
      0,
      0,
      1,
      0x44,
      0x01,
      0xc1,
      0x73, // PPS (type 34)
      0,
      0,
      0,
      1,
      0x26,
      0x01,
      0xaf,
      0x00, // IDR_W_RADL (type 19)
    ]);
    const res = extractHevcDescription(annexB);
    expect(res).not.toBeNull();
    expect(res?.codec).toBe('hvc1.1.6.L120.90');
    expect(res?.description[0]).toBe(1);
    expect(res?.description[22]).toBe(3); // VPS + SPS + PPS
    expect(Array.from(res?.sample ?? [])).toEqual([0, 0, 0, 4, 0x26, 0x01, 0xaf, 0x00]);
  });

  it('backs off repeated keyframe requests up to 2s and resets after 3s idle', () => {
    expect(nextKeyframeBackoffMs(250, 500)).toBe(500);
    expect(nextKeyframeBackoffMs(500, 600)).toBe(1000);
    expect(nextKeyframeBackoffMs(1000, 1100)).toBe(2000);
    expect(nextKeyframeBackoffMs(2000, 1500)).toBe(2000);
    expect(nextKeyframeBackoffMs(2000, 3500)).toBe(250);
  });

  it('selects NEAREST only at integer physical scales and CAS at fractional scales', () => {
    expect(isIntegerPhysicalScale(1920, 1080, 1920, 1080)).toBe(true);
    expect(isIntegerPhysicalScale(1920, 1080, 3840, 2160)).toBe(true);
    expect(isIntegerPhysicalScale(3840, 2160, 2560, 1440)).toBe(false);
    expect(isIntegerPhysicalScale(3840, 2160, 1920, 1080)).toBe(false);
  });
});
