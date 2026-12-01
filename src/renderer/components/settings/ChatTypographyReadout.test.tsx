import { parseHTML } from 'linkedom';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ChatTypographyReadout } from './ChatTypographyReadout';

function renderReadout(props: { value: number; unit: 'px' | '%'; bodySize: number; max: number }) {
  const html = renderToStaticMarkup(<ChatTypographyReadout {...props} />);
  const dom = parseHTML(`<html><body><div id="root">${html}</div></body></html>`);
  const readout = dom.document.querySelector('[data-slot=slider-readout]');
  if (!readout) throw new Error('readout missing');
  const [reserved, visible] = [...readout.children];
  return {
    reserved: reserved.textContent ?? '',
    reservedHidden: reserved.getAttribute('aria-hidden') === 'true',
    visible: visible.textContent ?? '',
  };
}

describe('会话排版字号读数', () => {
  it('像素字号显示当前值，占位宽度不随当前值变化', () => {
    const half = renderReadout({ value: 12.5, unit: 'px', bodySize: 14, max: 20 });
    const whole = renderReadout({ value: 14, unit: 'px', bodySize: 14, max: 20 });
    expect(half.visible).toBe('12.5px');
    expect(whole.visible).toBe('14px');
    expect(whole.reserved).toBe('20.0px');
    expect(whole.reserved).toBe(half.reserved);
    expect(whole.reservedHidden).toBe(true);
  });

  it('百分比字号显示换算后的像素值，占位宽度不随数值或正文字号变化', () => {
    const small = renderReadout({ value: 130, unit: '%', bodySize: 14, max: 250 });
    const large = renderReadout({ value: 250, unit: '%', bodySize: 20, max: 250 });
    expect(small.visible).toBe('130% · 18.2px');
    expect(large.visible).toBe('250% · 50.0px');
    expect(small.reserved).toBe('250% · 50.0px');
    expect(large.reserved).toBe(small.reserved);
  });
});
