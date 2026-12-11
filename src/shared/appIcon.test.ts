import { describe, expect, it } from 'vitest';
import {
  APP_ICON_MAX_SOURCE_BYTES,
  APP_ICON_MIN_SOURCE_EDGE,
  applyRoundedSquareAlpha,
  centerCropRect,
  cornerRadiusFor,
  resolveAppIconTargets,
  roundedSquareAlpha,
  sniffImageFormat,
  validateIconSource,
} from './appIcon';

const PNG_HEAD = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d];
const JPEG_HEAD = [0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46];

describe('sniffImageFormat', () => {
  it('recognizes PNG and JPEG by magic bytes', () => {
    expect(sniffImageFormat(Uint8Array.from(PNG_HEAD))).toBe('png');
    expect(sniffImageFormat(Uint8Array.from(JPEG_HEAD))).toBe('jpeg');
  });

  it('rejects garbage, other formats and truncated headers', () => {
    expect(sniffImageFormat(new Uint8Array())).toBeNull();
    expect(sniffImageFormat(new TextEncoder().encode('icon.png'))).toBeNull();
    expect(sniffImageFormat(new TextEncoder().encode('GIF89a'))).toBeNull();
    expect(sniffImageFormat(Uint8Array.from(PNG_HEAD.slice(0, 7)))).toBeNull();
    expect(sniffImageFormat(Uint8Array.from([0xff, 0xd8]))).toBeNull();
  });
});

describe('validateIconSource', () => {
  const good = { byteLength: 2048, format: 'png' as const, width: 256, height: 128 };

  it('accepts a decodable image at the limits', () => {
    expect(validateIconSource(good)).toEqual({ ok: true });
    expect(
      validateIconSource({
        byteLength: APP_ICON_MAX_SOURCE_BYTES,
        format: 'jpeg',
        width: APP_ICON_MIN_SOURCE_EDGE,
        height: APP_ICON_MIN_SOURCE_EDGE,
      })
    ).toEqual({ ok: true });
  });

  it('names the first failed rule', () => {
    expect(validateIconSource({ ...good, byteLength: 0 })).toEqual({ ok: false, reason: 'empty' });
    expect(validateIconSource({ ...good, byteLength: APP_ICON_MAX_SOURCE_BYTES + 1 })).toEqual({
      ok: false,
      reason: 'too-large',
    });
    expect(validateIconSource({ ...good, format: null })).toEqual({
      ok: false,
      reason: 'unsupported-format',
    });
    expect(validateIconSource({ ...good, height: APP_ICON_MIN_SOURCE_EDGE - 1 })).toEqual({
      ok: false,
      reason: 'too-small',
    });
  });
});

describe('centerCropRect', () => {
  const cases = [
    { width: 512, height: 512, expected: { x: 0, y: 0, size: 512 } },
    { width: 1920, height: 1080, expected: { x: 420, y: 0, size: 1080 } },
    { width: 300, height: 1000, expected: { x: 0, y: 350, size: 300 } },
    { width: 101, height: 64, expected: { x: 18, y: 0, size: 64 } },
    { width: 65, height: 66, expected: { x: 0, y: 0, size: 65 } },
  ];

  it.each(cases)('$width x $height', ({ width, height, expected }) => {
    const rect = centerCropRect({ width, height });
    expect(rect).toEqual(expected);
    expect(rect.x + rect.size).toBeLessThanOrEqual(width);
    expect(rect.y + rect.size).toBeLessThanOrEqual(height);
    const leftover = { x: width - rect.size - 2 * rect.x, y: height - rect.size - 2 * rect.y };
    expect(leftover.x === 0 || leftover.x === 1).toBe(true);
    expect(leftover.y === 0 || leftover.y === 1).toBe(true);
  });
});

describe('roundedSquareAlpha', () => {
  const size = 512;

  it('covers the center and edge midpoints fully and the corner not at all', () => {
    expect(roundedSquareAlpha(256, 256, size)).toBe(1);
    expect(roundedSquareAlpha(0, 256, size)).toBe(1);
    expect(roundedSquareAlpha(256, size - 1, size)).toBe(1);
    expect(roundedSquareAlpha(0, 0, size)).toBe(0);
    expect(roundedSquareAlpha(size - 1, size - 1, size)).toBe(0);
  });

  it('falls off monotonically along the diagonal with antialiased pixels in between', () => {
    const diagonal = Array.from({ length: 128 }, (_, i) => roundedSquareAlpha(i, i, size));
    for (let i = 1; i < diagonal.length; i++) {
      expect(diagonal[i]).toBeGreaterThanOrEqual(diagonal[i - 1]);
    }
    expect(diagonal.some((c) => c > 0 && c < 1)).toBe(true);
  });

  it('is symmetric across both axes', () => {
    expect(roundedSquareAlpha(10, 40, size)).toBe(roundedSquareAlpha(size - 11, 40, size));
    expect(roundedSquareAlpha(10, 40, size)).toBe(roundedSquareAlpha(10, size - 41, size));
  });

  it('is a plain square with radius 0', () => {
    expect(roundedSquareAlpha(0, 0, 16, 0)).toBe(1);
  });
});

describe('applyRoundedSquareAlpha', () => {
  it('masks only corner pixels, scaling every channel alike, and keeps the rest', () => {
    const size = 64;
    const pixels = new Uint8Array(size * size * 4).fill(200);
    applyRoundedSquareAlpha(pixels, size);
    const at = (x: number, y: number) =>
      Array.from(pixels.slice((y * size + x) * 4, (y * size + x) * 4 + 4));

    expect(at(32, 32)).toEqual([200, 200, 200, 200]);
    expect(at(0, 32)).toEqual([200, 200, 200, 200]);
    expect(at(0, 0)).toEqual([0, 0, 0, 0]);
    expect(at(size - 1, size - 1)).toEqual([0, 0, 0, 0]);

    const radius = cornerRadiusFor(size);
    const inCorner = (v: number) => v < radius || v >= size - radius;
    const violations: string[] = [];
    let partial = 0;
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const [b, g, r, a] = at(x, y);
        if (b !== a || g !== a || r !== a) violations.push(`uneven ${x},${y}`);
        if (!(inCorner(x) && inCorner(y)) && a !== 200) violations.push(`changed ${x},${y}`);
        if (a > 0 && a < 200) partial++;
      }
    }
    expect(violations).toEqual([]);
    expect(partial).toBeGreaterThan(0);
  });
});

describe('resolveAppIconTargets', () => {
  it('uses the Dock on macOS only', () => {
    expect(resolveAppIconTargets({ platform: 'darwin', isPackaged: true })).toEqual({
      dock: true,
      windows: false,
    });
    expect(resolveAppIconTargets({ platform: 'darwin', isPackaged: false })).toEqual({
      dock: true,
      windows: false,
    });
  });

  it('sets window icons on Linux and on unpackaged Windows', () => {
    expect(resolveAppIconTargets({ platform: 'linux', isPackaged: true })).toEqual({
      dock: false,
      windows: true,
    });
    expect(resolveAppIconTargets({ platform: 'win32', isPackaged: false })).toEqual({
      dock: false,
      windows: true,
    });
  });

  it('never touches window icons on packaged Windows', () => {
    expect(resolveAppIconTargets({ platform: 'win32', isPackaged: true })).toEqual({
      dock: false,
      windows: false,
    });
  });
});
