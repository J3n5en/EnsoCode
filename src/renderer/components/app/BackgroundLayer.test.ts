import { describe, expect, it, vi } from 'vitest';
import type { EffectiveBackground } from '@/lib/effectiveBackground';

vi.mock('@/hooks/useBackgroundImage', () => ({ useEffectiveBackground: () => null }));
vi.mock('@/stores/settings', () => ({ useSettingsStore: () => undefined }));
vi.mock('@/stores/sidePanel', () => ({ useSidePanelStore: () => ({}) }));

import { lookFilter } from './BackgroundLayer';

const baseLook: EffectiveBackground = {
  source: 'user',
  opacity: 1,
  size: 'cover',
  blur: 0,
  brightness: 1,
  saturation: 1,
  mask: 0,
  codeOpacity: 1,
  composerOpacity: 1,
};

describe('BackgroundLayer lookFilter', () => {
  it('returns undefined for default filter values to avoid an idle GPU RenderPass', () => {
    expect(lookFilter(baseLook)).toBeUndefined();
  });

  it('returns CSS filter string when blur, brightness, or saturation is non-default', () => {
    expect(lookFilter({ ...baseLook, blur: 4 })).toBe('blur(4px) brightness(1) saturate(1)');
    expect(lookFilter({ ...baseLook, brightness: 0.8 })).toBe(
      'blur(0px) brightness(0.8) saturate(1)'
    );
    expect(lookFilter({ ...baseLook, saturation: 1.2 })).toBe(
      'blur(0px) brightness(1) saturate(1.2)'
    );
  });
});
