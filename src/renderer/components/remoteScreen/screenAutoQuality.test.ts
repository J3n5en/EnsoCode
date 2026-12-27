import { describe, expect, it } from 'vitest';
import { classifyLinkTier, pickLinkQualityPreset } from './screenAutoQuality';

describe('screenAutoQuality', () => {
  it('classifies LAN, P2P, and relay paths accurately', () => {
    expect(
      classifyLinkTier(
        { kind: 'lan', protocol: 'UDP', desktopIp: '192.168.1.5', phoneIp: null },
        'direct'
      )
    ).toBe('lan');
    expect(
      classifyLinkTier(
        { kind: 'public', protocol: 'UDP', desktopIp: '1.2.3.4', phoneIp: null },
        'direct'
      )
    ).toBe('p2p');
    expect(classifyLinkTier({ kind: 'relay' }, 'relay')).toBe('relay');
    expect(classifyLinkTier(null, 'direct')).toBe('p2p');
    expect(classifyLinkTier(null, null)).toBeNull();
  });

  it('picks 4K@60 for LAN, 2K@30 for P2P, and 1080p@15 for relay', () => {
    expect(pickLinkQualityPreset('lan')).toEqual({
      maxWidth: 3840,
      maxHeight: 2160,
      fps: 60,
      quality: 94,
    });
    expect(pickLinkQualityPreset('p2p')).toEqual({
      maxWidth: 2560,
      maxHeight: 1600,
      fps: 30,
      quality: 90,
    });
    expect(pickLinkQualityPreset('relay')).toEqual({
      maxWidth: 1920,
      maxHeight: 1200,
      fps: 15,
      quality: 82,
    });
  });
});
