import { parseHTML } from 'linkedom';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { DraftSlider } from './AppearanceSettings';
import { SliderReadout, widestSliderReadout } from './SliderReadout';

vi.mock('@/i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock('@/stores/settings', () => ({
  ACCENT_COLORS: {},
  useSettingsStore: (selector: (state: Record<string, unknown>) => unknown) => selector({}),
}));
vi.mock('@/stores/pluginThemes', () => ({
  usePluginThemesStore: (selector: (state: Record<string, unknown>) => unknown) => selector({}),
}));
vi.mock('@/hooks/useBackgroundImage', () => ({ useEffectiveBackground: () => null }));
vi.mock('@/hooks/useColorScheme', () => ({ useColorScheme: () => 'light' }));
vi.mock('@/lib/themeStyles', () => ({ availableThemes: () => [] }));
vi.mock('./ThemeGallery', () => ({ ThemeGallery: () => null }));

function readout(html: string) {
  const dom = parseHTML(`<html><body><div id="root">${html}</div></body></html>`);
  const node = dom.document.querySelector('[data-slot=slider-readout]');
  if (!node) throw new Error('readout missing');
  const [reserved, visible] = [...node.children];
  return {
    reserved: reserved.textContent ?? '',
    reservedHidden: reserved.getAttribute('aria-hidden') === 'true',
    visible: visible.textContent ?? '',
  };
}

const draftReadout = (props: Parameters<typeof DraftSlider>[0]) =>
  readout(renderToStaticMarkup(<DraftSlider {...props} />));

describe('外观设置滑块读数', () => {
  it('占位取区间里最长的一档，不随当前值变化', () => {
    const widest = widestSliderReadout(0, 100, '%');
    expect(widest).toBe('100%');
    const rows = [0, 9, 99, 100].map((value) =>
      readout(renderToStaticMarkup(<SliderReadout text={`${value}%`} widest={widest} />))
    );
    expect(rows.map((row) => row.visible)).toEqual(['0%', '9%', '99%', '100%']);
    expect(new Set(rows.map((row) => row.reserved))).toEqual(new Set(['100%']));
    expect(rows[0].reservedHidden).toBe(true);
  });

  it('DraftSlider 的占位宽度不随数值变化，可见读数仍是数值加单位', () => {
    const rows = [0, 9, 99, 100].map((value) =>
      draftReadout({ label: 'Border opacity', value, onCommit: () => {} })
    );
    expect(rows.map((row) => row.visible)).toEqual(['0%', '9%', '99%', '100%']);
    expect(new Set(rows.map((row) => row.reserved))).toEqual(new Set(['100%']));
  });

  it('像素单位、负下界与小数步长同样按最长的一档占位', () => {
    expect(widestSliderReadout(0, 20, 'px')).toBe('20px');
    expect(widestSliderReadout(-100, 100, '%')).toBe('-100%');
    expect(widestSliderReadout(0, 20, 'px', 0.5)).toBe('20.0px');
    const rows = [0, 7, 20].map((value) =>
      draftReadout({ label: 'Blur', value, max: 20, unit: 'px', onCommit: () => {} })
    );
    expect(new Set(rows.map((row) => row.reserved))).toEqual(new Set(['20px']));
  });
});
