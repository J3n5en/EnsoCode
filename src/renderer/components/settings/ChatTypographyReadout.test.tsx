import { CHAT_TYPOGRAPHY_SPEC } from '@shared/chatTypography';
import { parseHTML } from 'linkedom';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ChatTypographyReadout } from './ChatTypographyReadout';

type ReadoutProps = {
  value: number;
  unit: 'px' | '%';
  bodySize: number;
  max: number;
  step: number;
};

function renderReadout(props: ReadoutProps) {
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

function stepValues({ min, max, step }: { min: number; max: number; step: number }): number[] {
  const count = Math.round((max - min) / step);
  return Array.from({ length: count + 1 }, (_, i) => Number((min + i * step).toFixed(6)));
}

describe('会话排版字号读数', () => {
  it('像素字号显示当前值，占位宽度不随当前值变化', () => {
    const half = renderReadout({ value: 12.5, unit: 'px', bodySize: 14, max: 20, step: 0.5 });
    const whole = renderReadout({ value: 14, unit: 'px', bodySize: 14, max: 20, step: 0.5 });
    expect(half.visible).toBe('12.5px');
    expect(whole.visible).toBe('14px');
    expect(whole.reserved).toBe(half.reserved);
    expect(whole.reservedHidden).toBe(true);
  });

  it('百分比字号显示换算后的像素值，占位宽度不随数值或正文字号变化', () => {
    const small = renderReadout({ value: 130, unit: '%', bodySize: 14, max: 250, step: 5 });
    const large = renderReadout({ value: 250, unit: '%', bodySize: 20, max: 250, step: 5 });
    expect(small.visible).toBe('130% · 18.2px');
    expect(large.visible).toBe('250% · 50.0px');
    expect(large.reserved).toBe(small.reserved);
  });

  // 读数用等宽数字（tabular-nums），字符数相同即宽度相同，所以占位字符数不小于每个可达读数就不会撑宽。
  it.each([
    ...Object.entries(CHAT_TYPOGRAPHY_SPEC),
    ['更细步长的像素档', { unit: 'px', min: 9, max: 20, step: 0.25 }] as const,
    ['更细步长的百分比档', { unit: '%', min: 80, max: 120, step: 2.5 }] as const,
  ])('%s：拖到任何档位读数都不比占位宽，占位也不变', (_name, spec) => {
    // 换算像素随正文字号单调增，正文取两端即覆盖最窄和最宽。
    const bodySizes = [CHAT_TYPOGRAPHY_SPEC.body.min, CHAT_TYPOGRAPHY_SPEC.body.max];
    const reservedTexts = new Set<string>();
    for (const value of stepValues(spec)) {
      for (const bodySize of spec.unit === '%' ? bodySizes : [14]) {
        const readout = renderReadout({
          value,
          unit: spec.unit,
          bodySize,
          max: spec.max,
          step: spec.step,
        });
        reservedTexts.add(readout.reserved);
        expect(readout.visible.length, readout.visible).toBeLessThanOrEqual(
          readout.reserved.length
        );
      }
    }
    expect(reservedTexts.size).toBe(1);
  });
});
