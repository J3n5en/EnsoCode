import { describe, expect, it } from 'vitest';
import { type ScreenKeyLayoutOptions, screenKeyRows } from './screenKeyLayout';

const PAGES = [false, true];

function sendable(opts: Omit<ScreenKeyLayoutOptions, 'fn'>): Set<string> {
  const found = new Set<string>();
  for (const fn of PAGES) {
    for (const cap of screenKeyRows({ ...opts, fn }).flat()) {
      if (cap.kind === 'key') found.add(cap.key);
      if (cap.kind === 'modifier') found.add(`+${cap.modifier}`);
      if (cap.kind === 'caps') found.add('caps');
    }
  }
  return found;
}

const COMMON = [
  ...'abcdefghijklmnopqrstuvwxyz0123456789',
  ..."`-=[]\\;',./",
  ...'Escape Tab Space Enter Backspace ForwardDelete Home End PageUp PageDown'
    .replace('Space', 'space')
    .split(' '),
  ...['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'],
  ...Array.from({ length: 12 }, (_, i) => `F${i + 1}`),
  'caps',
];
const WINDOWS_ONLY = ['Insert', 'PrintScreen', 'ScrollLock', 'Pause'];

describe('screenKeyRows', () => {
  for (const wide of [false, true]) {
    const name = wide ? 'wide' : 'phone portrait';

    it(`reaches every key of a Mac keyboard and nothing a Mac cannot use (${name})`, () => {
      expect([...sendable({ platform: 'darwin', wide })].sort()).toEqual(
        [...COMMON, '+ctrl', '+alt', '+shift', '+cmd'].sort()
      );
    });

    it(`reaches every key of a Windows keyboard (${name})`, () => {
      expect([...sendable({ platform: 'win32', wide })].sort()).toEqual(
        [...COMMON, ...WINDOWS_ONLY, '+ctrl', '+alt', '+shift', '+win'].sort()
      );
    });

    it(`keeps modifiers, Fn, Space and Enter in place when Fn is switched (${name})`, () => {
      const places = (fn: boolean) =>
        screenKeyRows({ platform: 'darwin', wide, fn }).flatMap((row, y) => {
          let x = 0;
          return row.flatMap((cap) => {
            const at = `${y}:${x}:${cap.units}`;
            x += cap.units;
            if (cap.kind === 'modifier') return [`${cap.modifier}@${at}`];
            if (cap.kind === 'fn') return [`fn@${at}`];
            return cap.kind === 'key' && (cap.key === 'space' || cap.key === 'Enter')
              ? [`${cap.key}@${at}`]
              : [];
          });
        });
      expect(places(true)).toEqual(places(false));
    });

    it(`lines every row up to the same width (${name})`, () => {
      for (const platform of ['darwin', 'win32']) {
        for (const fn of PAGES) {
          const widths = screenKeyRows({ platform, wide, fn }).map((row) =>
            row.reduce((sum, cap) => sum + cap.units, 0)
          );
          expect(new Set(widths).size).toBe(1);
        }
      }
    });
  }
});
